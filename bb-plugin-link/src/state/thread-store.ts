/**
 * What the mirroring data plane remembers across restarts, in the plugin's own
 * SQLite database. Account, contacts and shares are kept elsewhere.
 */
import type BetterSqlite3 from "better-sqlite3";
import type { Person } from "../protocol/channel.ts";

/** Append-only: a released statement is never edited. */
export const THREAD_MIGRATIONS: string[] = [
  `CREATE TABLE hosted_threads (
     thread_id TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL UNIQUE,
     intro_sent INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE host_messages (
     message_id TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     person TEXT NOT NULL,
     node_id TEXT NOT NULL,
     label TEXT NOT NULL,
     text TEXT NOT NULL,
     state TEXT NOT NULL,
     queued_id TEXT,
     seq INTEGER,
     row_id TEXT,
     error TEXT,
     created_at INTEGER NOT NULL
   )`,
  `CREATE INDEX host_messages_thread ON host_messages (thread_id, row_id)`,
  `CREATE TABLE mirrors (
     thread_id TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL UNIQUE,
     host_user TEXT NOT NULL,
     title TEXT NOT NULL,
     project_name TEXT NOT NULL,
     turn_open INTEGER NOT NULL DEFAULT 0,
     host_turn_id TEXT
   )`,
  `CREATE TABLE mirror_rows (
     thread_id TEXT NOT NULL,
     row_id TEXT NOT NULL,
     phase TEXT NOT NULL,
     generation INTEGER NOT NULL DEFAULT 0,
     base INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (thread_id, row_id)
   ) WITHOUT ROWID`,
  `CREATE TABLE local_messages (
     message_id TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     request_id TEXT NOT NULL,
     state TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE mirror_authors (
     thread_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     person TEXT NOT NULL,
     PRIMARY KEY (thread_id, seq)
   ) WITHOUT ROWID`,
  `CREATE TABLE mirror_requests (
     thread_id TEXT NOT NULL,
     interaction_id TEXT NOT NULL,
     local_id TEXT NOT NULL,
     PRIMARY KEY (thread_id, interaction_id)
   ) WITHOUT ROWID`,
];

export interface HostedThread {
  threadId: string;
  channelId: string;
  introSent: boolean;
}

/** sending: handed to bb, outcome unknown. sent: in the thread. */
export type HostMessageState = "sending" | "sent" | "queued" | "failed" | "dropped";

export interface HostMessageRecord {
  messageId: string;
  threadId: string;
  person: Person;
  nodeId: string;
  label: string;
  text: string;
  state: HostMessageState;
  queuedId: string | null;
  seq: number | null;
  rowId: string | null;
  error: string | null;
}

export interface MirrorRecord {
  threadId: string;
  channelId: string;
  hostUser: Person;
  title: string;
  projectName: string;
  /** Whether the mirror's own thread has a turn open, and for which host turn. */
  turnOpen: boolean;
  hostTurnId: string | null;
}

/**
 * How far a host row has got into the mirror. inserting: another person's
 * message was handed to bb and is not confirmed. open: begun, more may follow.
 */
export type MirrorRowPhase = "inserting" | "open" | "done";
export interface MirrorRowRecord {
  phase: MirrorRowPhase;
  /** Raised when the local turn ended under an open row: the rest needs a new item. */
  generation: number;
  /** Characters already shown by earlier generations of a text row. */
  base: number;
}

/** sending: waiting for the host. accepted: the host has it. shown: its host row came back. */
export type LocalMessageState = "sending" | "accepted" | "shown" | "failed";
export interface LocalMessageRecord {
  messageId: string;
  threadId: string;
  requestId: string;
  state: LocalMessageState;
}

type Row = Record<string, string | number | null>;

function hostMessage(row: Row): HostMessageRecord {
  return {
    messageId: String(row.message_id),
    threadId: String(row.thread_id),
    person: JSON.parse(String(row.person)) as Person,
    nodeId: String(row.node_id),
    label: String(row.label),
    text: String(row.text),
    state: row.state as HostMessageState,
    queuedId: row.queued_id as string | null,
    seq: row.seq as number | null,
    rowId: row.row_id as string | null,
    error: row.error as string | null,
  };
}

function mirror(row: Row): MirrorRecord {
  return {
    threadId: String(row.thread_id),
    channelId: String(row.channel_id),
    hostUser: JSON.parse(String(row.host_user)) as Person,
    title: String(row.title),
    projectName: String(row.project_name),
    turnOpen: row.turn_open === 1,
    hostTurnId: row.host_turn_id as string | null,
  };
}

function localMessage(row: Row): LocalMessageRecord {
  return {
    messageId: String(row.message_id),
    threadId: String(row.thread_id),
    requestId: String(row.request_id),
    state: row.state as LocalMessageState,
  };
}

export type ThreadStore = ReturnType<typeof createThreadStore>;

export function createThreadStore(db: BetterSqlite3.Database) {
  const get = (sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as Row | undefined;
  const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args) as Row[];
  const run = (sql: string, ...args: unknown[]) => void db.prepare(sql).run(...args);

  return {
    /* ── host side ── */
    hosted(): HostedThread[] {
      return all("SELECT * FROM hosted_threads").map((row) => ({
        threadId: String(row.thread_id),
        channelId: String(row.channel_id),
        introSent: row.intro_sent === 1,
      }));
    },
    addHosted(threadId: string, channelId: string): void {
      run(
        `INSERT INTO hosted_threads (thread_id, channel_id) VALUES (?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET channel_id = excluded.channel_id`,
        threadId,
        channelId,
      );
    },
    removeHosted(threadId: string): void {
      run("DELETE FROM hosted_threads WHERE thread_id = ?", threadId);
    },
    markIntroSent(threadId: string): void {
      run("UPDATE hosted_threads SET intro_sent = 1 WHERE thread_id = ?", threadId);
    },
    hostMessage(messageId: string): HostMessageRecord | null {
      const row = get("SELECT * FROM host_messages WHERE message_id = ?", messageId);
      return row === undefined ? null : hostMessage(row);
    },
    addHostMessage(message: Pick<HostMessageRecord, "messageId" | "threadId" | "person" | "nodeId" | "label" | "text">): void {
      run(
        `INSERT INTO host_messages (message_id, thread_id, person, node_id, label, text, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'sending', ?)`,
        message.messageId,
        message.threadId,
        JSON.stringify(message.person),
        message.nodeId,
        message.label,
        message.text,
        Date.now(),
      );
    },
    settleHostMessage(
      messageId: string,
      outcome: { state: HostMessageState; seq?: number | null; queuedId?: string | null; error?: string | null },
    ): void {
      run(
        `UPDATE host_messages SET state = ?, seq = COALESCE(?, seq), queued_id = COALESCE(?, queued_id), error = ?
         WHERE message_id = ?`,
        outcome.state,
        outcome.seq ?? null,
        outcome.queuedId ?? null,
        outcome.error ?? null,
        messageId,
      );
    },
    /** Remote messages whose row in the timeline has not been found, oldest first. */
    unplacedHostMessages(threadId: string): HostMessageRecord[] {
      return all(
        `SELECT * FROM host_messages WHERE thread_id = ? AND row_id IS NULL AND state IN ('sending', 'sent', 'queued')
         ORDER BY created_at, rowid`,
        threadId,
      ).map(hostMessage);
    },
    placeHostMessage(messageId: string, rowId: string, seq: number): void {
      run("UPDATE host_messages SET row_id = ?, seq = ?, state = 'sent' WHERE message_id = ?", rowId, seq, messageId);
    },
    hostMessageByRow(threadId: string, rowId: string): HostMessageRecord | null {
      const row = get("SELECT * FROM host_messages WHERE thread_id = ? AND row_id = ?", threadId, rowId);
      return row === undefined ? null : hostMessage(row);
    },
    hostMessageByQueuedId(queuedId: string): HostMessageRecord | null {
      const row = get("SELECT * FROM host_messages WHERE queued_id = ?", queuedId);
      return row === undefined ? null : hostMessage(row);
    },
    hostAuthors(threadId: string): { seq: number; person: Person }[] {
      return all("SELECT seq, person FROM host_messages WHERE thread_id = ? AND seq IS NOT NULL", threadId).map((row) => ({
        seq: Number(row.seq),
        person: JSON.parse(String(row.person)) as Person,
      }));
    },

    /* ── mirror side ── */
    mirrors(): MirrorRecord[] {
      return all("SELECT * FROM mirrors").map(mirror);
    },
    mirror(threadId: string): MirrorRecord | null {
      const row = get("SELECT * FROM mirrors WHERE thread_id = ?", threadId);
      return row === undefined ? null : mirror(row);
    },
    addMirror(record: Pick<MirrorRecord, "threadId" | "channelId" | "hostUser" | "title" | "projectName">): void {
      run(
        "INSERT INTO mirrors (thread_id, channel_id, host_user, title, project_name) VALUES (?, ?, ?, ?, ?)",
        record.threadId,
        record.channelId,
        JSON.stringify(record.hostUser),
        record.title,
        record.projectName,
      );
    },
    removeMirror(threadId: string): void {
      db.transaction(() => {
        for (const table of ["mirrors", "mirror_rows", "local_messages", "mirror_authors", "mirror_requests"]) {
          run(`DELETE FROM ${table} WHERE thread_id = ?`, threadId);
        }
      })();
    },
    setMirrorTurn(threadId: string, open: boolean, hostTurnId: string | null): void {
      run("UPDATE mirrors SET turn_open = ?, host_turn_id = ? WHERE thread_id = ?", open ? 1 : 0, hostTurnId, threadId);
    },
    setMirrorTitle(threadId: string, title: string): void {
      run("UPDATE mirrors SET title = ? WHERE thread_id = ?", title, threadId);
    },
    mirrorRows(threadId: string): Map<string, MirrorRowRecord> {
      return new Map(
        all("SELECT * FROM mirror_rows WHERE thread_id = ?", threadId).map((row) => [
          String(row.row_id),
          { phase: row.phase as MirrorRowPhase, generation: Number(row.generation), base: Number(row.base) },
        ]),
      );
    },
    setMirrorRow(threadId: string, rowId: string, record: MirrorRowRecord): void {
      run(
        `INSERT INTO mirror_rows (thread_id, row_id, phase, generation, base) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (thread_id, row_id) DO UPDATE SET
           phase = excluded.phase, generation = excluded.generation, base = excluded.base`,
        threadId,
        rowId,
        record.phase,
        record.generation,
        record.base,
      );
    },
    addLocalMessage(record: Pick<LocalMessageRecord, "messageId" | "threadId" | "requestId">): void {
      run(
        "INSERT INTO local_messages (message_id, thread_id, request_id, state, created_at) VALUES (?, ?, ?, 'sending', ?)",
        record.messageId,
        record.threadId,
        record.requestId,
        Date.now(),
      );
    },
    setLocalMessage(messageId: string, state: LocalMessageState): void {
      run("UPDATE local_messages SET state = ? WHERE message_id = ?", state, messageId);
    },
    localMessage(messageId: string): LocalMessageRecord | null {
      const row = get("SELECT * FROM local_messages WHERE message_id = ?", messageId);
      return row === undefined ? null : localMessage(row);
    },
    /** Typed here, on their way through the host, not yet back as a row. */
    waitingLocalMessages(threadId: string): LocalMessageRecord[] {
      return all(
        "SELECT * FROM local_messages WHERE thread_id = ? AND state IN ('sending', 'accepted') ORDER BY created_at, rowid",
        threadId,
      ).map(localMessage);
    },
    /** The local approval or question that stands for one of the host's. */
    localRequest(threadId: string, interactionId: string): string | null {
      const row = get("SELECT local_id FROM mirror_requests WHERE thread_id = ? AND interaction_id = ?", threadId, interactionId);
      return row === undefined ? null : String(row.local_id);
    },
    setLocalRequest(threadId: string, interactionId: string, localId: string): void {
      run(
        "INSERT OR REPLACE INTO mirror_requests (thread_id, interaction_id, local_id) VALUES (?, ?, ?)",
        threadId,
        interactionId,
        localId,
      );
    },
    setMirrorAuthor(threadId: string, seq: number, person: Person): void {
      run("INSERT OR REPLACE INTO mirror_authors (thread_id, seq, person) VALUES (?, ?, ?)", threadId, seq, JSON.stringify(person));
    },
    mirrorAuthors(threadId: string): { seq: number; person: Person }[] {
      return all("SELECT seq, person FROM mirror_authors WHERE thread_id = ?", threadId).map((row) => ({
        seq: Number(row.seq),
        person: JSON.parse(String(row.person)) as Person,
      }));
    },
  };
}
