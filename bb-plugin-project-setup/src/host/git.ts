import { execFile } from "node:child_process";

export class GitError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(command: string, exitCode: number | null, stderr: string) {
    super(`git ${command} failed: ${stderr.trim() || `exit code ${exitCode}`}`);
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface GitOptions {
  cwd: string;
  env?: Record<string, string>;
  input?: string | Buffer;
  timeoutMs?: number;
}

export interface GitResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
}

/** Never prompts, and never follows a GIT_* variable aimed at another repo. */
function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const pointsElsewhere =
      /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|LITERAL_PATHSPECS|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS)$/u;
    if (!pointsElsewhere.test(name)) env[name] = value;
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -oBatchMode=yes",
    LC_ALL: "C",
    ...extra,
  };
}

export function tryGit(args: string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd: options.cwd,
        env: gitEnv(options.env),
        encoding: "buffer",
        maxBuffer: 256 * 1024 * 1024,
        timeout: options.timeoutMs ?? 60_000,
      },
      (error, stdout, stderr) => {
        const text = stderr.toString("utf8");
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr: text });
        } else if (typeof error.code === "number") {
          resolve({ exitCode: error.code, stdout, stderr: text });
        } else {
          const why = error.killed ? "timed out" : error.message;
          reject(new GitError(args[0] ?? "", null, text || why));
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

export async function git(args: string[], options: GitOptions): Promise<string> {
  const result = await tryGit(args, options);
  if (result.exitCode !== 0) {
    throw new GitError(args[0] ?? "", result.exitCode, result.stderr);
  }
  return result.stdout.toString("utf8");
}

export async function gitLine(
  args: string[],
  options: GitOptions,
): Promise<string | null> {
  const result = await tryGit(args, options);
  const line = result.stdout.toString("utf8").trim();
  return result.exitCode === 0 && line !== "" ? line : null;
}

export function splitNul(text: string): string[] {
  return text.split("\0").filter((part) => part !== "");
}

export async function repoRoot(path: string): Promise<string> {
  const result = await tryGit(["rev-parse", "--show-toplevel"], { cwd: path });
  if (result.exitCode !== 0) {
    throw new Error(`${path} is not inside a git checkout`);
  }
  return result.stdout.toString("utf8").replace(/\r?\n$/u, "");
}
