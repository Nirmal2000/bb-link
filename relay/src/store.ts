import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { RelayChannel, RelayUser, ShareKind } from "../../bb-plugin-link/src/protocol/messages.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  login TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS nodes_user ON nodes(user_id);
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  project_name TEXT NOT NULL,
  git_remote_url TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_owner ON shares(owner_id);
-- Everyone invited to a share. The owner is not in here.
CREATE TABLE IF NOT EXISTS invitees (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  accepted INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (share_id, user_id)
);
CREATE INDEX IF NOT EXISTS invitees_user ON invitees(user_id);
-- Who has ever invited whom. Outlives the shares: drives contacts and auto-accept.
CREATE TABLE IF NOT EXISTS relations (
  owner_id TEXT NOT NULL REFERENCES users(id),
  invitee_id TEXT NOT NULL REFERENCES users(id),
  accepted INTEGER NOT NULL,
  PRIMARY KEY (owner_id, invitee_id)
);
CREATE INDEX IF NOT EXISTS relations_invitee ON relations(invitee_id);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  host_node_id TEXT NOT NULL REFERENCES nodes(id),
  host_user_id TEXT NOT NULL REFERENCES users(id),
  host_thread_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channels_share ON channels(share_id);
CREATE TABLE IF NOT EXISTS blobs (
  share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  to_node_id TEXT NOT NULL REFERENCES nodes(id),
  name TEXT NOT NULL,
  from_node_id TEXT NOT NULL REFERENCES nodes(id),
  updated_at INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  PRIMARY KEY (share_id, to_node_id, name)
);
CREATE INDEX IF NOT EXISTS blobs_to ON blobs(to_node_id);
-- The people a share is visible to: its owner and accepted members. Every access check goes through this.
CREATE VIEW IF NOT EXISTS people AS
  SELECT id AS share_id, owner_id AS user_id FROM shares
  UNION ALL
  SELECT share_id, user_id FROM invitees WHERE accepted = 1;
`;

export interface NodeRow {
  id: string;
  userId: string;
  name: string;
  publicKey: string;
}

export interface ShareRow {
  id: string;
  kind: ShareKind;
  ownerId: string;
  title: string;
  projectName: string;
  gitRemoteUrl: string | null;
  createdAt: number;
}

export interface BlobInfo {
  name: string;
  fromNodeId: string;
  updatedAt: number;
}

const USER = "u.id, u.login, u.name, u.avatar_url AS avatarUrl";
const NODE = "n.id, n.user_id AS userId, n.name, n.public_key AS publicKey";
const SHARE =
  "s.id, s.kind, s.owner_id AS ownerId, s.title, s.project_name AS projectName, s.git_remote_url AS gitRemoteUrl, s.created_at AS createdAt";
const CHANNEL =
  "c.id, c.share_id AS shareId, c.host_node_id AS hostNodeId, c.host_user_id AS hostUserId, c.host_thread_id AS hostThreadId, c.title, c.created_at AS createdAt";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** All SQL lives here. Methods do not check permissions; the hub does. */
export class Store {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  transaction<T>(run: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) this.#statements.set(sql, (statement = this.#db.prepare(sql)));
    return statement;
  }
  #all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    // node:sqlite rows have a null prototype; copy them into plain objects.
    return this.#prepare(sql).all(...args).map((row) => ({ ...row }) as T);
  }
  #get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    const row = this.#prepare(sql).get(...args);
    return row === undefined ? undefined : ({ ...row } as T);
  }
  #run(sql: string, ...args: SQLInputValue[]): boolean {
    return Number(this.#prepare(sql).run(...args).changes) > 0;
  }

  // Users and tokens

  upsertUser(user: RelayUser): RelayUser {
    return this.transaction(() => {
      // Logins can change hands on GitHub. The id is the identity, so whoever held this login before loses it.
      this.#run("UPDATE users SET login = login || '~' || id WHERE login = ? AND id <> ?", user.login, user.id);
      this.#run(
        `INSERT INTO users (id, login, name, avatar_url, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET login = excluded.login, name = excluded.name, avatar_url = excluded.avatar_url`,
        user.id, user.login, user.name, user.avatarUrl, Date.now(),
      );
      return user;
    });
  }
  user(id: string): RelayUser | undefined {
    return this.#get(`SELECT ${USER} FROM users u WHERE u.id = ?`, id);
  }
  userByLogin(login: string): RelayUser | undefined {
    return this.#get(`SELECT ${USER} FROM users u WHERE u.login = ?`, login);
  }
  issueToken(userId: string): string {
    const token = `rly_${randomBytes(32).toString("base64url")}`;
    this.#run("INSERT INTO tokens (hash, user_id, created_at) VALUES (?, ?, ?)", hashToken(token), userId, Date.now());
    return token;
  }
  /** False if there was no such token. */
  revokeToken(token: string): boolean {
    return this.#run("DELETE FROM tokens WHERE hash = ?", hashToken(token));
  }
  userByToken(token: string): RelayUser | undefined {
    return this.#get(`SELECT ${USER} FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?`, hashToken(token));
  }
  contacts(userId: string): RelayUser[] {
    return this.#all(
      `SELECT ${USER} FROM users u WHERE u.id IN (
         SELECT invitee_id FROM relations WHERE owner_id = ?
         UNION SELECT owner_id FROM relations WHERE invitee_id = ? AND accepted = 1
       ) ORDER BY u.login`,
      userId, userId,
    );
  }
  hasAcceptedFrom(ownerId: string, inviteeId: string): boolean {
    return this.#get("SELECT 1 FROM relations WHERE owner_id = ? AND invitee_id = ? AND accepted = 1", ownerId, inviteeId) !== undefined;
  }

  // Nodes

  node(id: string): NodeRow | undefined {
    return this.#get(`SELECT ${NODE} FROM nodes n WHERE n.id = ?`, id);
  }
  saveNode(node: NodeRow): void {
    this.transaction(() => {
      // Blobs sealed to a key the node no longer has can never be opened.
      this.#run(
        "DELETE FROM blobs WHERE to_node_id = ? AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND public_key <> ?)",
        node.id, node.id, node.publicKey,
      );
      this.#run(
        `INSERT INTO nodes (id, user_id, name, public_key, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, public_key = excluded.public_key`,
        node.id, node.userId, node.name, node.publicKey, Date.now(),
      );
    });
  }
  shareNodes(shareId: string): NodeRow[] {
    return this.#all(
      `SELECT ${NODE} FROM people p JOIN nodes n ON n.user_id = p.user_id WHERE p.share_id = ? ORDER BY n.created_at`,
      shareId,
    );
  }

  // Shares and the people on them

  createShare(share: Omit<ShareRow, "id" | "createdAt">): ShareRow {
    const row = { ...share, id: randomUUID(), createdAt: Date.now() };
    this.#run(
      "INSERT INTO shares (id, kind, owner_id, title, project_name, git_remote_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      row.id, row.kind, row.ownerId, row.title, row.projectName, row.gitRemoteUrl, row.createdAt,
    );
    return row;
  }
  updateShare(id: string, title: string, projectName: string): void {
    this.#run("UPDATE shares SET title = ?, project_name = ? WHERE id = ?", title, projectName, id);
  }
  deleteShare(id: string): void {
    this.#run("DELETE FROM shares WHERE id = ?", id);
  }
  share(id: string): ShareRow | undefined {
    return this.#get(`SELECT ${SHARE} FROM shares s WHERE s.id = ?`, id);
  }
  /** The share, only if this user is its owner or an accepted member. */
  shareFor(id: string, userId: string): ShareRow | undefined {
    return this.#get(
      `SELECT ${SHARE} FROM shares s WHERE s.id = ? AND EXISTS (SELECT 1 FROM people p WHERE p.share_id = s.id AND p.user_id = ?)`,
      id, userId,
    );
  }
  sharesFor(userId: string): ShareRow[] {
    return this.#all(
      `SELECT ${SHARE} FROM shares s WHERE s.id IN (SELECT share_id FROM people WHERE user_id = ?) ORDER BY s.created_at, s.id`,
      userId,
    );
  }
  invitees(shareId: string, accepted: boolean): RelayUser[] {
    return this.#all(
      `SELECT ${USER} FROM invitees i JOIN users u ON u.id = i.user_id WHERE i.share_id = ? AND i.accepted = ? ORDER BY i.created_at, u.login`,
      shareId, accepted ? 1 : 0,
    );
  }
  inviteStatus(shareId: string, userId: string): "none" | "pending" | "accepted" {
    const row = this.#get<{ accepted: number }>("SELECT accepted FROM invitees WHERE share_id = ? AND user_id = ?", shareId, userId);
    return row === undefined ? "none" : row.accepted ? "accepted" : "pending";
  }
  pendingInvites(userId: string): { shareId: string; createdAt: number }[] {
    return this.#all(
      "SELECT share_id AS shareId, created_at AS createdAt FROM invitees WHERE user_id = ? AND accepted = 0 ORDER BY created_at",
      userId,
    );
  }
  invite(share: ShareRow, userId: string, accepted: boolean): number {
    return this.transaction(() => {
      const now = Date.now();
      this.#run("INSERT INTO invitees (share_id, user_id, accepted, created_at) VALUES (?, ?, ?, ?)", share.id, userId, accepted ? 1 : 0, now);
      this.#run("INSERT INTO relations (owner_id, invitee_id, accepted) VALUES (?, ?, 0) ON CONFLICT DO NOTHING", share.ownerId, userId);
      return now;
    });
  }
  acceptInvite(share: ShareRow, userId: string): void {
    this.transaction(() => {
      this.#run("UPDATE invitees SET accepted = 1 WHERE share_id = ? AND user_id = ?", share.id, userId);
      this.#run("UPDATE relations SET accepted = 1 WHERE owner_id = ? AND invitee_id = ?", share.ownerId, userId);
    });
  }
  /** Removes a member or invitee with everything that gave them a stake. Returns the channels that closed. */
  removePerson(shareId: string, userId: string): RelayChannel[] {
    return this.transaction(() => {
      const closed = this.#all<RelayChannel>(`SELECT ${CHANNEL} FROM channels c WHERE c.share_id = ? AND c.host_user_id = ?`, shareId, userId);
      this.#run("DELETE FROM channels WHERE share_id = ? AND host_user_id = ?", shareId, userId);
      this.#run("DELETE FROM blobs WHERE share_id = ? AND to_node_id IN (SELECT id FROM nodes WHERE user_id = ?)", shareId, userId);
      this.#run("DELETE FROM invitees WHERE share_id = ? AND user_id = ?", shareId, userId);
      return closed;
    });
  }
  /** Ids of the owner and accepted members. */
  people(shareId: string): string[] {
    return this.#all<{ userId: string }>("SELECT user_id AS userId FROM people WHERE share_id = ?", shareId).map((r) => r.userId);
  }
  /** Ids of everyone on at least one share with this user, the user included (if on any share). */
  peers(userId: string): string[] {
    return this.#all<{ userId: string }>(
      "SELECT DISTINCT user_id AS userId FROM people WHERE share_id IN (SELECT share_id FROM people WHERE user_id = ?)",
      userId,
    ).map((r) => r.userId);
  }

  // Channels

  channel(id: string): RelayChannel | undefined {
    return this.#get(`SELECT ${CHANNEL} FROM channels c WHERE c.id = ?`, id);
  }
  channels(shareId: string): RelayChannel[] {
    return this.#all(`SELECT ${CHANNEL} FROM channels c WHERE c.share_id = ? ORDER BY c.created_at, c.id`, shareId);
  }
  addChannel(channel: RelayChannel): void {
    this.#run(
      "INSERT INTO channels (id, share_id, host_node_id, host_user_id, host_thread_id, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      channel.id, channel.shareId, channel.hostNodeId, channel.hostUserId, channel.hostThreadId, channel.title, channel.createdAt,
    );
  }
  setChannelTitle(id: string, title: string): void {
    this.#run("UPDATE channels SET title = ? WHERE id = ?", title, id);
  }
  deleteChannel(id: string): void {
    this.#run("DELETE FROM channels WHERE id = ?", id);
  }

  // Blobs

  putBlob(shareId: string, toNodeId: string, name: string, fromNodeId: string, ciphertext: string): void {
    this.#run(
      `INSERT INTO blobs (share_id, to_node_id, name, from_node_id, updated_at, ciphertext) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (share_id, to_node_id, name) DO UPDATE SET
         from_node_id = excluded.from_node_id, updated_at = excluded.updated_at, ciphertext = excluded.ciphertext`,
      shareId, toNodeId, name, fromNodeId, Date.now(), ciphertext,
    );
  }
  blobs(shareId: string, toNodeId: string): BlobInfo[] {
    return this.#all(
      "SELECT name, from_node_id AS fromNodeId, updated_at AS updatedAt FROM blobs WHERE share_id = ? AND to_node_id = ? ORDER BY name",
      shareId, toNodeId,
    );
  }
  blob(shareId: string, toNodeId: string, name: string): { ciphertext: string; fromNodeId: string; updatedAt: number } | undefined {
    return this.#get(
      "SELECT ciphertext, from_node_id AS fromNodeId, updated_at AS updatedAt FROM blobs WHERE share_id = ? AND to_node_id = ? AND name = ?",
      shareId, toNodeId, name,
    );
  }
}
