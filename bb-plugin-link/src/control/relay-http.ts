/** The relay's HTTP calls, used for signing in and out. */
import type { LinkPerson } from "../rpc-contract.ts";
import { LinkError } from "./errors.ts";

const TIMEOUT_MS = 10_000;

export interface SignInMethods {
  dev: boolean;
  github: boolean;
}
export interface SignedIn {
  token: string;
  user: LinkPerson;
}
export interface DeviceCode {
  handle: string;
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  expiresAt: number;
}
export type PollResult = { status: "pending" | "expired" | "denied" } | ({ status: "done" } & SignedIn);

export interface RelayHttp {
  methods(relayUrl: string): Promise<SignInMethods>;
  signInDev(relayUrl: string, login: string, name?: string): Promise<SignedIn>;
  startGitHub(relayUrl: string): Promise<DeviceCode>;
  pollGitHub(relayUrl: string, handle: string): Promise<PollResult>;
  signOut(relayUrl: string, token: string): Promise<void>;
}

/** What people type or paste, as the address everything else uses. */
export function normalizeRelayUrl(input: string): string {
  const typed = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(typed) ? typed : `https://${typed}`);
  } catch {
    throw new LinkError("Enter the relay's address, like https://relay.example.com.", "invalid");
  }
  if (typed === "" || !/^https?:$/u.test(url.protocol)) {
    throw new LinkError("Enter the relay's address, like https://relay.example.com.", "invalid");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

export function createRelayHttp(fetcher: typeof fetch = fetch): RelayHttp {
  async function call<T>(relayUrl: string, method: string, path: string, options: { body?: object; token?: string } = {}): Promise<T> {
    let response: Response;
    let body: unknown;
    try {
      response = await fetcher(relayUrl + path, {
        method,
        headers: options.token === undefined ? {} : { authorization: `Bearer ${options.token}` },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      body = await response.json();
    } catch {
      throw new LinkError(`There is no relay answering at ${relayUrl}.`);
    }
    if (response.ok) return body as T;
    const said = (body as { error?: unknown } | null)?.error;
    throw new LinkError(typeof said === "string" ? said : `The relay answered ${response.status}.`, response.status === 404 ? "not_found" : response.status === 403 ? "forbidden" : "conflict");
  }
  const orNotOffered = (kind: string) => (error: unknown) => {
    throw error instanceof LinkError && error.code === "not_found" ? new LinkError(`This relay does not offer ${kind} sign-in.`) : error;
  };

  return {
    async methods(relayUrl) {
      const { auth } = await call<{ auth?: Partial<SignInMethods> }>(relayUrl, "GET", "/healthz");
      return { dev: auth?.dev === true, github: auth?.github === true };
    },
    signInDev: (relayUrl, login, name) =>
      call<SignedIn>(relayUrl, "POST", "/auth/dev", { body: { login, name } }).catch(orNotOffered("developer")),
    startGitHub: (relayUrl) => call<DeviceCode>(relayUrl, "POST", "/auth/github/start", { body: {} }).catch(orNotOffered("GitHub")),
    pollGitHub: (relayUrl, handle) => call<PollResult>(relayUrl, "POST", "/auth/github/poll", { body: { handle } }),
    async signOut(relayUrl, token) {
      await call(relayUrl, "POST", "/auth/signout", { token });
    },
  };
}
