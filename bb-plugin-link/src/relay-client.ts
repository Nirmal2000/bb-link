import type { Socket } from "node:net";
import { WebSocket } from "ws";
import {
  CLOSE_REPLACED,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  type NodeToRelay,
  type RelayErrorCode,
  type RelayResults,
  type RelayToNode,
} from "./protocol/messages.js";

/** `connecting`: trying now. `online`: hello accepted. `offline`: waiting to retry, stopped, or not started. */
export type RelayState = "connecting" | "online" | "offline";

/** Relay error codes, plus the ones that arise on this side. */
export type RelayClientErrorCode = RelayErrorCode | "offline" | "timeout";

export class RelayClientError extends Error {
  override readonly name = "RelayClientError";
  readonly code: RelayClientErrorCode;
  constructor(code: RelayClientErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type RelayRequestType = Exclude<Extract<NodeToRelay, { rid: string }>["t"], "hello">;
export type RelayRequestParams<T extends RelayRequestType> = Omit<Extract<NodeToRelay, { t: T }>, "t" | "rid">;
export type RelayPushType = Exclude<RelayToNode["t"], "ok" | "error">;
export type RelayPush<T extends RelayPushType> = Extract<RelayToNode, { t: T }>;

export interface RelayClientOptions {
  /** The relay's address, e.g. `https://relay.example.com`. http(s) and ws(s) both work. */
  url: string;
  token: string;
  nodeId: string;
  nodeName: string;
  /** Base64 X25519 public key, from `generateKeyPair` in protocol/crypto. */
  publicKey: string;
  /** Called when one of your listeners throws. Defaults to console.error. */
  onListenerError?: (error: unknown) => void;
  requestTimeoutMs?: number;
  /** Delay before the first retry; doubles up to maxBackoffMs. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** How often to ping. A relay that sends nothing for 2.5 intervals counts as gone. */
  pingIntervalMs?: number;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: RelayClientError) => void;
  timer: NodeJS.Timeout;
}

const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A connection must last this long before the retry delay starts over from the minimum. */
const STABLE_AFTER_MS = 10_000;
/** Retrying cannot fix these; they need a new sign-in, an update, or a new node id. */
const FATAL: ReadonlySet<RelayClientErrorCode> = new Set(["unauthorized", "unsupported_version", "forbidden", "bad_request"]);

/**
 * One node's connection to the relay. Reconnects by itself until `close()` or an error that retrying
 * cannot fix (see `lastError`). Pushes sent while offline are lost: resync whenever the state turns online.
 */
export class RelayClient {
  readonly #options: Required<RelayClientOptions>;
  readonly #listeners = new Map<string, Set<(push: never) => void>>();
  readonly #stateListeners = new Set<(state: RelayState, error: RelayClientError | null) => void>();
  readonly #pending = new Map<string, PendingRequest>();
  #socket: WebSocket | null = null;
  #retryTimer: NodeJS.Timeout | null = null;
  #state: RelayState = "offline";
  #lastError: RelayClientError | null = null;
  #attempts = 0;
  #nextRid = 1;

  constructor(options: RelayClientOptions) {
    this.#options = {
      onListenerError: (error) => console.error("relay client listener failed", error),
      requestTimeoutMs: 30_000,
      minBackoffMs: 500,
      maxBackoffMs: 30_000,
      pingIntervalMs: 30_000,
      ...options,
    };
  }

  get state(): RelayState {
    return this.#state;
  }
  /** Why the client is offline. Null once online. */
  get lastError(): RelayClientError | null {
    return this.#lastError;
  }
  /** True if the client gave up, or was never started: only connect() will bring it online. */
  get stopped(): boolean {
    return this.#socket === null && this.#retryTimer === null;
  }

  /** Starts connecting and returns at once. Does nothing if already started. */
  connect(): void {
    if (!this.stopped) return;
    this.#attempts = 0;
    this.#open();
  }

  /** Resolves when online. Rejects if the client stops first. */
  whenOnline(): Promise<void> {
    if (this.#state === "online") return Promise.resolve();
    if (this.stopped) return Promise.reject(this.#lastError ?? new RelayClientError("offline", "The relay client is not started"));
    return new Promise((resolve, reject) => {
      const off = this.onStateChange((state, error) => {
        if (state === "online") {
          off();
          resolve();
        } else if (this.stopped) {
          off();
          reject(error ?? new RelayClientError("offline", "The relay client was closed"));
        }
      });
    });
  }

  /**
   * Rejects with RelayClientError. `offline` and `timeout` leave it unknown whether the relay acted on it.
   */
  request<T extends RelayRequestType>(
    type: T,
    ...[params]: Record<string, never> extends RelayRequestParams<T> ? [params?: RelayRequestParams<T>] : [params: RelayRequestParams<T>]
  ): Promise<RelayResults[T]> {
    if (this.#state !== "online" || !this.#socket) {
      return Promise.reject(new RelayClientError("offline", "Not connected to the relay"));
    }
    return this.#request(this.#socket, type, params ?? {}) as Promise<RelayResults[T]>;
  }

  /**
   * Sends channel traffic. Returns false if it was dropped because the client is offline; true does not
   * mean it arrived. Throws `too_large` for a frame over MAX_MESSAGE_BYTES: split it.
   */
  sendFrame(channelId: string, payload: unknown, toNodeId?: string): boolean {
    if (this.#state !== "online" || !this.#socket) return false;
    this.#socket.send(encode({ t: "frame", channelId, toNodeId, payload }));
    return true;
  }

  /** Listens for one kind of push. Returns the function that stops listening. */
  on<T extends RelayPushType>(type: T, listener: (push: RelayPush<T>) => void): () => void {
    const listeners = this.#listeners.get(type) ?? new Set();
    this.#listeners.set(type, listeners);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /** Returns the function that stops listening. */
  onStateChange(listener: (state: RelayState, error: RelayClientError | null) => void): () => void {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  /** Disconnects and stops retrying. Resolves when the socket is gone. connect() starts again. */
  async close(): Promise<void> {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    const socket = this.#socket;
    this.#socket = null;
    this.#lastError = null;
    this.#failPending("The relay client was closed");
    // Always announced, so that whenOnline() stops waiting even if we were already offline between retries.
    this.#announceState("offline");
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => socket.terminate(), 2_000);
      socket.once("close", () => {
        clearTimeout(force);
        resolve();
      });
      socket.close(1000);
    });
  }

  #open(): void {
    const { token, pingIntervalMs } = this.#options;
    let socket: WebSocket;
    try {
      socket = new WebSocket(webSocketUrl(this.#options.url), {
        headers: { authorization: `Bearer ${token}` },
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: MAX_MESSAGE_BYTES * 2,
        // Lets code awaiting a request run before the next push is delivered.
        allowSynchronousEvents: false,
      });
    } catch (error) {
      this.#lastError = new RelayClientError("bad_request", `Cannot connect to the relay: ${messageOf(error)}`);
      this.#setState("offline");
      return;
    }
    this.#socket = socket;
    let failure: RelayClientError | null = null;
    let onlineSince = 0;
    let pingTimer: NodeJS.Timeout | undefined;

    socket.on("upgrade", (response) => {
      pingTimer = keepAlive(socket, response.socket, pingIntervalMs);
    });
    socket.on("open", () => {
      const { nodeId, nodeName, publicKey } = this.#options;
      this.#request(socket, "hello", { protocolVersion: PROTOCOL_VERSION, nodeId, nodeName, publicKey }).then(
        () => {
          if (this.#socket !== socket || socket.readyState !== WebSocket.OPEN) return;
          onlineSince = Date.now();
          this.#lastError = null;
          this.#setState("online");
        },
        (error: RelayClientError) => {
          failure ??= error;
          socket.close();
        },
      );
    });
    socket.on("message", (data) => {
      if (this.#socket === socket) this.#receive(data.toString());
    });
    socket.on("error", (error) => {
      failure ??= /Unexpected server response: 401\b/.test(error.message)
        ? new RelayClientError("unauthorized", "The relay did not accept the token; sign in again")
        : new RelayClientError("offline", messageOf(error));
    });
    socket.on("close", (code, reason) => {
      clearInterval(pingTimer);
      // close() or a later connection has taken over.
      if (this.#socket !== socket) return;
      this.#socket = null;
      const why = reason.toString() || `connection closed (${code})`;
      this.#lastError = failure ?? new RelayClientError("offline", why);
      if (onlineSince > 0 && Date.now() - onlineSince >= STABLE_AFTER_MS) this.#attempts = 0;
      if (!FATAL.has(this.#lastError.code)) this.#retryLater(code === CLOSE_REPLACED);
      this.#failPending(why);
      this.#setState("offline");
    });
    this.#setState("connecting");
  }

  /** Two bb processes with one node id would push each other out in a tight loop, so a replaced one waits the maximum. */
  #retryLater(replaced: boolean): void {
    const { minBackoffMs, maxBackoffMs } = this.#options;
    const ceiling = replaced ? maxBackoffMs : Math.min(maxBackoffMs, minBackoffMs * 2 ** this.#attempts);
    this.#attempts = Math.min(this.#attempts + 1, 30);
    // Random spread, so that a restarted relay is not hit by everyone at once.
    const delay = ceiling * (0.5 + Math.random() / 2);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#open();
    }, delay);
  }

  #request(socket: WebSocket, type: string, params: object): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const rid = String(this.#nextRid++);
      const data = encode({ ...params, t: type, rid });
      const timer = setTimeout(() => {
        this.#pending.delete(rid);
        reject(new RelayClientError("timeout", `The relay did not answer ${type} in time`));
      }, this.#options.requestTimeoutMs);
      this.#pending.set(rid, { resolve, reject, timer });
      socket.send(data);
    });
  }

  #receive(data: string): void {
    let message: RelayToNode;
    try {
      message = JSON.parse(data) as RelayToNode;
    } catch {
      return;
    }
    if (message.t === "ok" || message.t === "error") {
      const pending = this.#pending.get(message.rid);
      if (!pending) return;
      this.#pending.delete(message.rid);
      clearTimeout(pending.timer);
      if (message.t === "ok") pending.resolve(message.result);
      else pending.reject(new RelayClientError(message.code, message.message));
      return;
    }
    for (const listener of [...(this.#listeners.get(message.t) ?? [])]) this.#call(() => listener(message as never));
  }

  #failPending(reason: string): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const { reject, timer } of pending) {
      clearTimeout(timer);
      reject(new RelayClientError("offline", reason));
    }
  }

  #setState(state: RelayState): void {
    if (this.#state !== state) this.#announceState(state);
  }

  #announceState(state: RelayState): void {
    this.#state = state;
    for (const listener of [...this.#stateListeners]) this.#call(() => listener(state, this.#lastError));
  }

  #call(run: () => void): void {
    try {
      run();
    } catch (error) {
      this.#options.onListenerError(error);
    }
  }
}

function webSocketUrl(address: string): URL {
  const url = new URL(address);
  if (!/^(https?|wss?):$/.test(url.protocol)) throw new Error(`unsupported address ${address}`);
  url.protocol = url.protocol.replace(/^http/, "ws");
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws`;
  return url;
}

function encode(message: object): string {
  const data = JSON.stringify(message);
  const bytes = Buffer.byteLength(data);
  if (bytes > MAX_MESSAGE_BYTES) {
    throw new RelayClientError("too_large", `Message is ${bytes} bytes; the relay accepts ${MAX_MESSAGE_BYTES}`);
  }
  return data;
}

/** Counting bytes instead of pongs keeps a slow, large transfer from looking like a dead connection. */
function keepAlive(socket: WebSocket, stream: Socket, intervalMs: number): NodeJS.Timeout {
  let bytes = 0;
  let lastHeard = Date.now();
  return setInterval(() => {
    if (stream.bytesRead !== bytes) {
      bytes = stream.bytesRead;
      lastHeard = Date.now();
    }
    if (Date.now() - lastHeard > intervalMs * 2.5) socket.terminate();
    else if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, intervalMs);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
