import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { MAX_MESSAGE_BYTES, PROTOCOL_VERSION, type RelayUser } from "../../bb-plugin-link/src/protocol/messages.ts";
import { GitHubSignIn, type Fetch, type GitHubUrls } from "./github.ts";
import { Hub, type Connection } from "./hub.ts";
import type { Log } from "./log.ts";
import { Store } from "./store.ts";

const MAX_HTTP_BODY = 16 * 1024;
const DEV_LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}$/;
const DEV_USER_PREFIX = "dev_";

export interface RelayOptions {
  dbPath: string;
  port: number;
  host?: string;
  /** Enables POST /auth/dev, which signs anyone in as anyone. */
  devAuth?: boolean;
  /** Enables GitHub sign-in. */
  githubClientId?: string;
  githubUrls?: Partial<GitHubUrls>;
  /** Replaces the HTTP calls to GitHub in tests. */
  githubFetch?: Fetch;
  /** Only these logins may sign in and connect. Unset: anyone. */
  allowedLogins?: readonly string[];
  log?: Log;
  /** How often to ping. A connection that sends nothing for 2.5 intervals is cut. */
  pingIntervalMs?: number;
  helloTimeoutMs?: number;
}

export interface Relay {
  port: number;
  url: string;
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function startRelay(options: RelayOptions): Promise<Relay> {
  const { devAuth = false, githubClientId, host = "127.0.0.1", log = () => {}, pingIntervalMs = 30_000, helloTimeoutMs = 10_000 } = options;
  if (devAuth && githubClientId) {
    throw new Error("RELAY_AUTH=dev lets anyone sign in as anyone, so it cannot be combined with GITHUB_CLIENT_ID");
  }
  const store = new Store(options.dbPath);
  const hub = new Hub(store, log);
  const github = githubClientId ? new GitHubSignIn(githubClientId, options.githubFetch, options.githubUrls) : null;

  const allowed = options.allowedLogins ? new Set(options.allowedLogins.map((login) => login.toLowerCase())) : null;
  const mayUse = (login: string) => allowed === null || allowed.has(login.toLowerCase());

  const signIn = (user: RelayUser) => {
    if (!mayUse(user.login)) {
      log("sign_in_refused", { user: user.id });
      throw new HttpError(403, `${user.login} is not on this relay's list of people`);
    }
    const token = store.issueToken(store.upsertUser(user).id);
    log("signed_in", { user: user.id });
    return { token, user };
  };

  const live = new Set<{ socket: WebSocket; token: string }>();

  async function route(request: IncomingMessage): Promise<unknown> {
    const path = (request.url ?? "/").split("?")[0];
    const call = `${request.method} ${path}`;
    if (call === "GET /healthz") {
      return { ok: true, protocolVersion: PROTOCOL_VERSION, auth: { dev: devAuth, github: github !== null } };
    }
    if (call === "POST /auth/signout") {
      const token = bearerToken(request);
      if (!token || !store.revokeToken(token)) throw new HttpError(401, "Not signed in");
      for (const connection of live) if (connection.token === token) connection.socket.close(1008, "signed out");
      log("signed_out");
      return {};
    }
    if (call === "POST /auth/dev" && devAuth) {
      const { login, name } = await readBody(request);
      if (typeof login !== "string" || !DEV_LOGIN.test(login)) throw new HttpError(400, `"login" must match ${DEV_LOGIN.source}`);
      const displayName = typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 200) : login;
      return signIn({ id: DEV_USER_PREFIX + login.toLowerCase(), login, name: displayName, avatarUrl: null });
    }
    if (call === "POST /auth/github/start" && github) {
      return upstream(() => github.start());
    }
    if (call === "POST /auth/github/poll" && github) {
      const { handle } = await readBody(request);
      if (typeof handle !== "string") throw new HttpError(400, `"handle" must be a string`);
      const outcome = await upstream(() => github.poll(handle));
      return outcome.status === "done" ? { status: "done", ...signIn(outcome.user) } : outcome;
    }
    throw new HttpError(404, "Not found");
  }

  async function upstream<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      log("github_failed", { error: error instanceof Error ? error.message : "unknown" });
      throw new HttpError(502, "GitHub sign-in is not answering; try again");
    }
  }

  const http = createServer((request, response) => {
    route(request).then(
      (body) => reply(response, 200, body),
      (error: unknown) => {
        const known = error instanceof HttpError;
        if (!known) log("http_failed", { error: error instanceof Error ? error.name : "unknown" });
        reply(response, known ? error.status : 500, { error: known ? error.message : "Internal error" });
      },
    );
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    if ((request.url ?? "").split("?")[0] !== "/ws") return refuse(socket, "404 Not Found");
    const token = bearerToken(request);
    const user = token ? store.userByToken(token) : undefined;
    // Dev sign-ins left in a database must not work once the relay runs with real sign-in,
    // nor those of people since taken off the list.
    if (!token || !user || !mayUse(user.login) || (!devAuth && user.id.startsWith(DEV_USER_PREFIX))) return refuse(socket, "401 Unauthorized");
    sockets.handleUpgrade(request, socket, head, (ws) => connected(ws, request, user, token));
  });

  function connected(socket: WebSocket, request: IncomingMessage, user: RelayUser, token: string): void {
    const connection: Connection = { socket, user, nodeId: null };
    const session = { socket, token };
    live.add(session);
    log("connected", { user: user.id });

    const helloTimer = setTimeout(() => {
      if (connection.nodeId === null) socket.close(1008, "no hello");
    }, helloTimeoutMs);
    // Counting bytes instead of pongs keeps a slow, large upload from looking like a dead connection.
    let bytes = 0;
    let lastHeard = Date.now();
    const pingTimer = setInterval(() => {
      if (request.socket.bytesRead !== bytes) {
        bytes = request.socket.bytesRead;
        lastHeard = Date.now();
      }
      if (Date.now() - lastHeard > pingIntervalMs * 2.5) {
        log("dead_connection_cut", { user: user.id, node: connection.nodeId });
        socket.terminate();
      } else if (socket.readyState === socket.OPEN) {
        socket.ping();
      }
    }, pingIntervalMs);

    socket.on("message", (data, isBinary) => hub.receive(connection, isBinary ? "" : data.toString()));
    socket.on("error", (error) => log("socket_error", { user: user.id, node: connection.nodeId, error: (error as NodeJS.ErrnoException).code ?? error.name }));
    socket.on("close", (code) => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      live.delete(session);
      hub.disconnected(connection);
      log("disconnected", { user: user.id, node: connection.nodeId, code });
    });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(options.port, host, () => {
        http.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    store.close();
    throw error;
  }
  const { port } = http.address() as AddressInfo;
  log("listening", { host, port, devAuth, github: github !== null });

  let closing: Promise<void> | null = null;
  async function close(): Promise<void> {
    hub.stop();
    const stopped = new Promise<void>((resolve) => http.close(() => resolve()));
    const gone = [...sockets.clients].map((client) => new Promise<void>((resolve) => client.once("close", () => resolve())));
    for (const client of sockets.clients) client.close(1001, "relay is shutting down");
    const force = setTimeout(() => {
      for (const client of sockets.clients) client.terminate();
      http.closeAllConnections();
    }, 2_000);
    http.closeIdleConnections();
    await Promise.all([stopped, ...gone]);
    clearTimeout(force);
    store.close();
    log("stopped");
  }
  return { port, url: `http://${host}:${port}`, close: () => (closing ??= close()) };
}

function bearerToken(request: IncomingMessage): string | undefined {
  return /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
}

function refuse(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop early must not destroy the request, or the error answer is lost with it.
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_HTTP_BODY) throw new HttpError(413, "Body too large");
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Falls through to the same answer as any other malformed body.
  }
  throw new HttpError(400, "Body must be a JSON object");
}
