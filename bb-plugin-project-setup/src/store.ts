// The plugin's own database: one row per project and machine, and the steps
// that wait for a person. Holds paths, never file contents.
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RunKind, StepState, StoredState } from "./status.ts";

export interface MachineRecord {
  projectId: string;
  hostId: string;
  state: StoredState;
  kind: RunKind;
  threadId: string | null;
  /** What the agent says it is doing. */
  note: string | null;
  failure: string | null;
  verifiedVersion: string | null;
  verifiedAt: number | null;
  lastCheck: LastCheck | null;
  /** The agent was reminded once that it stopped without reporting. */
  reminded: boolean;
}

export interface LastCheck {
  at: number;
  passed: boolean;
  exitCode: number | null;
  /** Last lines of verify.sh, with secret values removed. */
  output: string;
}

export interface Step {
  id: string;
  projectId: string;
  hostId: string;
  kind: "person" | "secret";
  title: string;
  instructions: string;
  check: string | null;
  /** The missing file, for kind "secret". */
  secretPath: string | null;
  state: StepState;
  createdAt: number;
}

interface MachineRow {
  project_id: string;
  host_id: string;
  state: StoredState;
  kind: RunKind;
  thread_id: string | null;
  note: string | null;
  failure: string | null;
  verified_version: string | null;
  verified_at: number | null;
  last_check: string | null;
  reminded: number;
}

interface StepRow {
  id: string;
  project_id: string;
  host_id: string;
  kind: "person" | "secret";
  title: string;
  instructions: string;
  check_command: string | null;
  secret_path: string | null;
  state: StepState;
  created_at: number;
}

// Append only: each statement runs once per install.
const MIGRATIONS = [
  `CREATE TABLE machines (
    project_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    kind TEXT NOT NULL,
    thread_id TEXT,
    note TEXT,
    failure TEXT,
    verified_version TEXT,
    verified_at INTEGER,
    last_check TEXT,
    reminded INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, host_id)
  )`,
  `CREATE TABLE steps (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    instructions TEXT NOT NULL,
    check_command TEXT,
    secret_path TEXT,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX steps_by_title ON steps (project_id, host_id, kind, title)`,
];

export type Store = ReturnType<typeof createStore>;

export function createStore(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);

  function get(projectId: string, hostId: string): MachineRecord {
    const row = db
      .prepare("SELECT * FROM machines WHERE project_id = ? AND host_id = ?")
      .get(projectId, hostId) as MachineRow | undefined;
    return row === undefined ? emptyRecord(projectId, hostId) : toRecord(row);
  }

  return {
    get,
    byThread(threadId: string): MachineRecord | null {
      const row = db
        .prepare("SELECT * FROM machines WHERE thread_id = ?")
        .get(threadId) as MachineRow | undefined;
      return row === undefined ? null : toRecord(row);
    },
    running(): MachineRecord[] {
      const rows = db
        .prepare("SELECT * FROM machines WHERE state = 'running'")
        .all() as MachineRow[];
      return rows.map(toRecord);
    },
    update(
      projectId: string,
      hostId: string,
      patch: Partial<Omit<MachineRecord, "projectId" | "hostId">>,
    ): MachineRecord {
      const next = { ...get(projectId, hostId), ...patch };
      db.prepare(
        `INSERT OR REPLACE INTO machines (project_id, host_id, state, kind,
          thread_id, note, failure, verified_version, verified_at, last_check,
          reminded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        projectId,
        hostId,
        next.state,
        next.kind,
        next.threadId,
        next.note,
        next.failure,
        next.verifiedVersion,
        next.verifiedAt,
        next.lastCheck === null ? null : JSON.stringify(next.lastCheck),
        next.reminded ? 1 : 0,
      );
      return next;
    },
    forgetHost(hostId: string): void {
      db.prepare("DELETE FROM steps WHERE host_id = ?").run(hostId);
      db.prepare("DELETE FROM machines WHERE host_id = ?").run(hostId);
    },
    step(id: string): Step | null {
      const row = db.prepare("SELECT * FROM steps WHERE id = ?").get(id) as
        | StepRow
        | undefined;
      return row === undefined ? null : toStep(row);
    },
    /** Steps that are not cleared yet, oldest first. */
    steps(projectId: string, hostId: string): Step[] {
      const rows = db
        .prepare(
          `SELECT * FROM steps WHERE project_id = ? AND host_id = ?
           AND state != 'cleared' ORDER BY created_at, rowid`,
        )
        .all(projectId, hostId) as StepRow[];
      return rows.map(toStep);
    },
    /** Reporting a step with the same title again reopens it. */
    openStep(
      step: Omit<Step, "id" | "state" | "createdAt">,
    ): Step {
      const row = db
        .prepare(
          `INSERT INTO steps (id, project_id, host_id, kind, title,
            instructions, check_command, secret_path, state, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
           ON CONFLICT (project_id, host_id, kind, title) DO UPDATE SET
             instructions = excluded.instructions,
             check_command = excluded.check_command,
             state = 'open'
           RETURNING *`,
        )
        .get(
          `step_${randomUUID().slice(0, 8)}`,
          step.projectId,
          step.hostId,
          step.kind,
          step.title,
          step.instructions,
          step.check,
          step.secretPath,
          Date.now(),
        ) as StepRow;
      return toStep(row);
    },
    setStepState(id: string, state: StepState): void {
      db.prepare("UPDATE steps SET state = ? WHERE id = ?").run(state, id);
    },
    clearSteps(projectId: string, hostId: string): void {
      db.prepare(
        "UPDATE steps SET state = 'cleared' WHERE project_id = ? AND host_id = ?",
      ).run(projectId, hostId);
    },
  };
}

function emptyRecord(projectId: string, hostId: string): MachineRecord {
  return {
    projectId,
    hostId,
    state: "none",
    kind: "setup",
    threadId: null,
    note: null,
    failure: null,
    verifiedVersion: null,
    verifiedAt: null,
    lastCheck: null,
    reminded: false,
  };
}

function toRecord(row: MachineRow): MachineRecord {
  return {
    projectId: row.project_id,
    hostId: row.host_id,
    state: row.state,
    kind: row.kind,
    threadId: row.thread_id,
    note: row.note,
    failure: row.failure,
    verifiedVersion: row.verified_version,
    verifiedAt: row.verified_at,
    lastCheck:
      row.last_check === null ? null : (JSON.parse(row.last_check) as LastCheck),
    reminded: row.reminded === 1,
  };
}

function toStep(row: StepRow): Step {
  return {
    id: row.id,
    projectId: row.project_id,
    hostId: row.host_id,
    kind: row.kind,
    title: row.title,
    instructions: row.instructions,
    check: row.check_command,
    secretPath: row.secret_path,
    state: row.state,
    createdAt: row.created_at,
  };
}
