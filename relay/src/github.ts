import { randomBytes } from "node:crypto";
import type { RelayUser } from "../../bb-plugin-link/src/protocol/messages.ts";

const MAX_FLOWS = 10_000;

export type Fetch = (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => Promise<Response>;

/** Where GitHub is. Another address is for GitHub Enterprise Server and for tests. */
export interface GitHubUrls {
  web: string;
  api: string;
}
const GITHUB: GitHubUrls = { web: "https://github.com", api: "https://api.github.com" };

interface Flow {
  deviceCode: string;
  intervalMs: number;
  expiresAt: number;
  nextPollAt: number;
  /** Kept only between GitHub approving and us reading the profile. */
  accessToken: string | null;
}

export type PollOutcome = { status: "pending" | "expired" | "denied" } | { status: "done"; user: RelayUser };

/** GitHub OAuth device flow. Needs only a client id: device-flow apps use no secret. */
export class GitHubSignIn {
  readonly #clientId: string;
  readonly #fetch: Fetch;
  readonly #urls: GitHubUrls;
  readonly #flows = new Map<string, Flow>();

  constructor(clientId: string, fetch: Fetch = globalThis.fetch, urls: Partial<GitHubUrls> = {}) {
    this.#clientId = clientId;
    this.#fetch = fetch;
    this.#urls = { ...GITHUB, ...urls };
  }

  async start() {
    for (const [handle, flow] of this.#flows) if (flow.expiresAt <= Date.now()) this.#flows.delete(handle);
    if (this.#flows.size >= MAX_FLOWS) throw new Error("too many sign-ins in progress");
    const reply = await this.#post(`${this.#urls.web}/login/device/code`, { client_id: this.#clientId, scope: "read:user" });
    const { device_code, user_code, verification_uri, expires_in, interval } = reply;
    if (typeof device_code !== "string" || typeof user_code !== "string" || typeof verification_uri !== "string" || typeof expires_in !== "number") {
      throw new Error("GitHub did not start the device flow");
    }
    const intervalSeconds = typeof interval === "number" ? interval : 5;
    const flow: Flow = {
      deviceCode: device_code,
      intervalMs: intervalSeconds * 1000,
      expiresAt: Date.now() + expires_in * 1000,
      nextPollAt: 0,
      accessToken: null,
    };
    const handle = randomBytes(24).toString("base64url");
    this.#flows.set(handle, flow);
    return { handle, userCode: user_code, verificationUri: verification_uri, intervalSeconds, expiresAt: flow.expiresAt };
  }

  async poll(handle: string): Promise<PollOutcome> {
    const flow = this.#flows.get(handle);
    if (!flow) return { status: "expired" };
    if (flow.expiresAt <= Date.now()) return this.#end(handle, "expired");
    // GitHub punishes fast polling, so callers that poll too fast are answered from here.
    if (Date.now() < flow.nextPollAt) return { status: "pending" };
    flow.nextPollAt = Date.now() + flow.intervalMs;

    if (flow.accessToken === null) {
      const reply = await this.#post(`${this.#urls.web}/login/oauth/access_token`, {
        client_id: this.#clientId,
        device_code: flow.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
      if (typeof reply.access_token === "string") {
        flow.accessToken = reply.access_token;
      } else if (reply.error === "authorization_pending") {
        return { status: "pending" };
      } else if (reply.error === "slow_down") {
        flow.intervalMs = typeof reply.interval === "number" ? reply.interval * 1000 : flow.intervalMs + 5000;
        flow.nextPollAt = Date.now() + flow.intervalMs;
        return { status: "pending" };
      } else if (reply.error === "expired_token") {
        return this.#end(handle, "expired");
      } else if (reply.error === "access_denied") {
        return this.#end(handle, "denied");
      } else {
        throw new Error("GitHub refused the device flow");
      }
    }

    const response = await this.#fetch(`${this.#urls.api}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${flow.accessToken}`,
        "user-agent": "bb-link-relay",
      },
    });
    if (!response.ok) throw new Error(`GitHub user request failed with ${response.status}`);
    const profile = (await response.json()) as Record<string, unknown>;
    if (typeof profile.id !== "number" || typeof profile.login !== "string") throw new Error("GitHub returned no user");
    this.#flows.delete(handle);
    return {
      status: "done",
      user: {
        id: `gh_${profile.id}`,
        login: profile.login,
        name: typeof profile.name === "string" && profile.name !== "" ? profile.name : profile.login,
        avatarUrl: typeof profile.avatar_url === "string" ? profile.avatar_url : null,
      },
    };
  }

  #end(handle: string, status: "expired" | "denied"): PollOutcome {
    this.#flows.delete(handle);
    return { status };
  }

  async #post(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await this.#fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "bb-link-relay" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  }
}
