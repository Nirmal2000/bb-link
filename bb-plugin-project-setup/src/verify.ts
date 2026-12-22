// Runs setup/verify.sh on a machine in a bb terminal. A terminal gets the
// person's shell and the project's environment variables from bb, which the
// plugin's own host process does not.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 700;
const TAIL_BYTES = 24_000;
const TAIL_LINES = 40;

export interface VerifyOutcome {
  passed: boolean;
  exitCode: number | null;
  output: string;
}

export async function runVerify(
  bb: BbPluginApi,
  args: { projectId: string; hostId: string; path: string },
): Promise<VerifyOutcome> {
  const { projectId, hostId, path } = args;
  const environments = await bb.sdk.environments.list({
    projectId,
    hostId,
    path,
    limit: 20,
  });
  const environment = environments.find((candidate) => candidate.status === "ready");
  const terminal = await bb.sdk.terminals.create({
    cols: 120,
    rows: 40,
    title: "setup/verify.sh",
    scope:
      environment === undefined
        ? { kind: "host_path", hostId, cwd: path }
        : { kind: "environment", environmentId: environment.id },
    start: {
      mode: "command",
      command:
        'cd "$(git rev-parse --show-toplevel)" && exec bash setup/verify.sh </dev/null 2>&1',
    },
  });
  const deadline = Date.now() + TIMEOUT_MS;
  try {
    for (;;) {
      const now = await bb.sdk.terminals.output({
        terminalId: terminal.id,
        tailBytes: TAIL_BYTES,
      });
      const output = plainTail(now.chunks.map((chunk) => chunk.dataBase64));
      if (now.status === "exited") {
        return { passed: now.exitCode === 0, exitCode: now.exitCode, output };
      }
      if (now.status === "disconnected") {
        return { passed: false, exitCode: null, output: `${output}\nThe machine disconnected.` };
      }
      if (Date.now() > deadline) {
        return { passed: false, exitCode: null, output: `${output}\nStopped after 30 minutes.` };
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    await bb.sdk.terminals
      .close({ terminalId: terminal.id, mode: "force" })
      .catch(() => undefined);
  }
}

/** Terminal bytes as text: no escape codes, and only the last lines. */
export function plainTail(chunksBase64: readonly string[]): string {
  const raw = Buffer.concat(
    chunksBase64.map((chunk) => Buffer.from(chunk, "base64")),
  ).toString("utf8");
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b[@-Z\\-_=>]/gu, "")
    .replace(/\r+\n/gu, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1).trimEnd())
    .join("\n")
    .trim()
    .split("\n")
    .slice(-TAIL_LINES)
    .join("\n");
}
