/**
 * This bb's key pair and its sign-in, in files only the user's account can read
 * (`<dataDir>/plugins/link/files`, directory 0700, files 0600).
 *
 * bb's secret settings are files of the same kind, but each one is also an
 * editable field on the settings page, which is wrong for values the plugin
 * makes itself.
 */
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPair, type NodeKeyPair } from "../protocol/crypto.ts";
import type { LinkPerson } from "../rpc-contract.ts";

export interface Session {
  /** The relay that issued the token. It is never sent to another one. */
  relayUrl: string;
  token: string;
  user: LinkPerson;
}

export interface Vault {
  keys(): NodeKeyPair;
  session(): Session | null;
  setSession(session: Session | null): void;
}

export function createVault(directory: () => string): Vault {
  function read<T>(name: string): T | null {
    let text: string;
    try {
      text = readFileSync(join(directory(), name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return JSON.parse(text) as T;
  }
  function write(name: string, value: unknown): void {
    const path = join(directory(), name);
    writeFileSync(`${path}.new`, JSON.stringify(value), { mode: 0o600 });
    chmodSync(`${path}.new`, 0o600);
    renameSync(`${path}.new`, path);
  }

  return {
    keys() {
      const known = read<NodeKeyPair>("node-key.json");
      if (known !== null) return known;
      const keys = generateKeyPair();
      write("node-key.json", keys);
      return keys;
    },
    session: () => read<Session>("session.json"),
    setSession(session) {
      if (session === null) rmSync(join(directory(), "session.json"), { force: true });
      else write("session.json", session);
    },
  };
}
