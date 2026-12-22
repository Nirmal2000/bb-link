/** Who is signed in, to which relay, and the one connection that follows from it. */
import type { LinkAccountStatus, LinkPerson } from "../rpc-contract.ts";
import { createSerial, errorText } from "../serial.ts";
import { LinkError, relayCode } from "./errors.ts";
import { normalizeRelayUrl, type RelayHttp, type SignedIn, type SignInMethods } from "./relay-http.ts";
import type { RelayConnection } from "./relay-transport.ts";
import type { Session, Vault } from "./vault.ts";

const METHODS_FRESH_MS = 10_000;
const FIRST_CONNECT_MS = 5_000;
const CLOSE_MS = 1_000;

export interface AccountDeps {
  vault: Vault;
  http: RelayHttp;
  /** The relay's address; "" when none was given yet. */
  relayUrl: { get(): string; set(url: string): Promise<void> };
  nodeId(relayUrl: string, userId: string): string;
  nodeName: string;
  openClient(options: { url: string; token: string; nodeId: string; nodeName: string; publicKey: string }): RelayConnection;
  /** The connection was replaced. Null: signed out, or stopping. */
  onClient(client: RelayConnection | null, self: { user: LinkPerson; nodeId: string } | null): void;
  onChanged(): void;
  warn(message: string): void;
}

interface GitHubFlow {
  userCode: string;
  verificationUri: string;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export type Account = ReturnType<typeof createAccount>;

export function createAccount(deps: AccountDeps) {
  const serial = createSerial();
  let session: Session | null = deps.vault.session();
  let running = false;
  let open: { client: RelayConnection; session: Session } | null = null;
  let flow: GitHubFlow | null = null;
  /** Raised by every sign-in and sign-out; an older one that is still under way gives up. */
  let attempt = 0;
  let signInError: string | null = null;
  let methods: { relayUrl: string; at: number; found: SignInMethods } | null = null;

  /** The address may point to another relay than the one signed in to; then nobody is signed in there. */
  const current = () => (session !== null && session.relayUrl === deps.relayUrl.get() ? session : null);
  const connected = () => open?.client.state === "online";

  function status(): LinkAccountStatus {
    const relayUrl = deps.relayUrl.get() || null;
    const me = current()?.user ?? null;
    if (me === null && relayUrl !== null) void lookUpMethods(relayUrl);
    return {
      relayUrl,
      signedIn: me !== null,
      connected: connected(),
      me,
      pendingSignIn: flow === null ? null : { userCode: flow.userCode, verificationUri: flow.verificationUri },
      devSignInAvailable: methods?.relayUrl === relayUrl && methods.found.dev,
      githubSignInAvailable: methods?.relayUrl === relayUrl && methods.found.github,
      signInError,
    };
  }

  async function lookUpMethods(relayUrl: string): Promise<void> {
    if (methods?.relayUrl === relayUrl && Date.now() - methods.at < METHODS_FRESH_MS) return;
    const before = methods?.relayUrl === relayUrl ? methods.found : { dev: false, github: false };
    const looking = { relayUrl, at: Date.now(), found: before };
    methods = looking;
    // An unreachable relay keeps the last answer and is asked again later.
    looking.found = await deps.http.methods(relayUrl).catch(() => before);
    if (methods === looking && (looking.found.dev !== before.dev || looking.found.github !== before.github)) deps.onChanged();
  }

  /** Makes the connection match who is signed in. */
  const connect = () =>
    serial(async () => {
      const wanted = running ? current() : null;
      if (open !== null && open.session === wanted) return;
      if (open !== null) {
        const { client } = open;
        open = null;
        deps.onClient(null, null);
        // A relay that does not say goodbye must not hold up a reload.
        await Promise.race([client.close(), new Promise((resolve) => setTimeout(resolve, CLOSE_MS).unref())]);
      }
      if (wanted === null || !running || current() !== wanted) return;
      const nodeId = deps.nodeId(wanted.relayUrl, wanted.user.id);
      const client = deps.openClient({
        url: wanted.relayUrl,
        token: wanted.token,
        nodeId,
        nodeName: deps.nodeName,
        publicKey: deps.vault.keys().publicKey,
      });
      open = { client, session: wanted };
      client.onStateChange(() => {
        if (open?.client !== client) return;
        if (relayCode(client.lastError) === "unauthorized") {
          deps.warn("the relay no longer accepts this sign-in");
          signInError = "You were signed out by the relay. Sign in again.";
          setSession(null);
        } else if (client.stopped && client.lastError !== null) {
          deps.warn(`stopped connecting to the relay: ${client.lastError.message}`);
        }
        deps.onChanged();
      });
      deps.onClient(client, { user: wanted.user, nodeId });
      client.connect();
    });

  function setSession(next: Session | null): void {
    session = next;
    deps.vault.setSession(next);
    void connect().catch((error: unknown) => deps.warn(`could not connect: ${errorText(error)}`));
  }

  function stopFlow(): void {
    if (flow !== null) clearTimeout(flow.timer);
    flow = null;
  }

  /** Ends whatever sign-in was going on and remembers the address. */
  async function begin(input: string): Promise<{ relayUrl: string; mine: number }> {
    const relayUrl = normalizeRelayUrl(input);
    attempt += 1;
    const mine = attempt;
    stopFlow();
    signInError = null;
    await deps.relayUrl.set(relayUrl);
    return { relayUrl, mine };
  }

  async function signedIn(relayUrl: string, { token, user }: SignedIn): Promise<void> {
    const previous = session;
    stopFlow();
    signInError = null;
    setSession({ relayUrl, token, user });
    if (previous !== null) void revoke(previous);
    await connect();
    await untilOnline(open?.client ?? null);
    deps.onChanged();
  }

  const revoke = ({ relayUrl, token }: Session) =>
    deps.http.signOut(relayUrl, token).catch((error: unknown) => deps.warn(`the relay was not told about the sign-out: ${errorText(error)}`));

  function poll(relayUrl: string, handle: string, intervalMs: number, expiresAt: number, mine: number): void {
    if (flow === null) return;
    const failed = (reason: string) => {
      stopFlow();
      signInError = reason;
      deps.onChanged();
    };
    flow.timer = setTimeout(async () => {
      let result;
      try {
        result = await deps.http.pollGitHub(relayUrl, handle);
      } catch (error) {
        if (attempt !== mine) return;
        // A refusal is final; a relay or GitHub that does not answer is asked again until the code expires.
        if (error instanceof LinkError && error.code === "forbidden") return failed(error.message);
        if (Date.now() > expiresAt) return failed("The code expired. Sign in again.");
        return poll(relayUrl, handle, intervalMs, expiresAt, mine);
      }
      if (attempt !== mine) {
        if (result.status === "done") void revoke({ relayUrl, ...result });
        return;
      }
      switch (result.status) {
        case "pending":
          return poll(relayUrl, handle, intervalMs, expiresAt, mine);
        case "done":
          return void signedIn(relayUrl, result);
        case "expired":
          return failed("The code expired. Sign in again.");
        case "denied":
          return failed("The sign-in was refused on GitHub.");
      }
    }, intervalMs);
    flow.timer.unref();
  }

  return {
    status,
    connected,
    me: () => current()?.user ?? null,

    async signInDev(relayUrlInput: string, login: string, name?: string): Promise<LinkAccountStatus> {
      const { relayUrl, mine } = await begin(relayUrlInput);
      const result = await deps.http.signInDev(relayUrl, login.trim().replace(/^@/u, ""), name);
      if (attempt !== mine) {
        void revoke({ relayUrl, ...result });
        throw new LinkError("The sign-in was cancelled.");
      }
      await signedIn(relayUrl, result);
      return status();
    },

    async signInStart(relayUrlInput: string): Promise<LinkAccountStatus> {
      const { relayUrl, mine } = await begin(relayUrlInput);
      let code;
      try {
        code = await deps.http.startGitHub(relayUrl);
      } catch (error) {
        // Now that the address is saved, the page can offer the sign-in this relay does have.
        await lookUpMethods(relayUrl);
        deps.onChanged();
        throw error;
      }
      if (attempt !== mine) return status();
      flow = { userCode: code.userCode, verificationUri: code.verificationUri, timer: undefined };
      poll(relayUrl, code.handle, code.intervalSeconds * 1000, code.expiresAt, mine);
      deps.onChanged();
      return status();
    },

    async signOut(): Promise<LinkAccountStatus> {
      attempt += 1;
      stopFlow();
      signInError = null;
      const previous = session;
      setSession(null);
      await connect();
      if (previous !== null) await revoke(previous);
      deps.onChanged();
      return status();
    },

    /** Checks that a relay answers at the address before it is remembered. */
    async setRelay(relayUrlInput: string): Promise<LinkAccountStatus> {
      const typed = normalizeRelayUrl(relayUrlInput);
      const found = await deps.http.methods(typed);
      if (!found.dev && !found.github) throw new LinkError("This relay offers no way to sign in. Ask the person who runs it.", "invalid");
      const { relayUrl } = await begin(typed);
      methods = { relayUrl, at: Date.now(), found };
      await connect();
      deps.onChanged();
      return status();
    },

    /** Stays connected until the signal aborts. */
    async run(signal: AbortSignal): Promise<void> {
      if (signal.aborted) return;
      const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      running = true;
      await connect();
      await aborted;
      running = false;
      attempt += 1;
      stopFlow();
      await connect();
    },
  };
}

async function untilOnline(client: RelayConnection | null): Promise<void> {
  if (client === null || client.state === "online") return;
  await new Promise<void>((resolve) => {
    const done = () => {
      off();
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, FIRST_CONNECT_MS);
    const off = client.onStateChange((state) => {
      if (state === "online" || client.stopped) done();
    });
  });
}
