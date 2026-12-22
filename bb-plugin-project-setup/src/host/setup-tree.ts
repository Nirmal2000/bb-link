// Reads the state of a checkout's setup/ folder.
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import type { Inspection } from "../host-contract.ts";
import { git, gitLine, repoRoot, splitNul, tryGit } from "./git.ts";
import { listSecretFiles } from "./secret-files.ts";

export async function inspectSetup(path: string): Promise<Inspection> {
  const root = await repoRoot(path);
  const remote = await remoteName(root);
  const { version, dirty } = await setupVersion(root);
  return {
    root,
    branch: await currentBranch(root),
    defaultBranch: await defaultBranch(root, remote),
    hasRemote: remote !== null,
    prepared:
      (await exists(join(root, "setup/setup.sh"))) &&
      (await exists(join(root, "setup/verify.sh"))),
    version,
    dirty,
    missingSecrets: (await listSecretFiles(root)).missing,
    hasBbEnvSetup: await exists(join(root, ".bb-env-setup.sh")),
  };
}

/**
 * The git tree hash of setup/ at HEAD. With uncommitted changes it is a hash
 * of the files on disk instead, so a changed checkout never passes for the
 * committed version.
 */
export async function setupVersion(
  root: string,
): Promise<{ version: string | null; dirty: boolean }> {
  const committed = await gitLine(["rev-parse", "-q", "--verify", "HEAD:setup"], {
    cwd: root,
  });
  const changes = await git(
    ["status", "--porcelain", "-z", "--untracked-files=all", "--", "setup"],
    { cwd: root },
  );
  if (changes === "") return { version: committed, dirty: false };

  const listed = await git(
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "setup"],
    { cwd: root },
  );
  const digest = createHash("sha256");
  let found = false;
  for (const file of [...new Set(splitNul(listed))].sort()) {
    const full = join(root, file);
    let content: Buffer | string;
    let mode: number;
    try {
      const stat = await fs.lstat(full);
      mode = stat.isSymbolicLink() ? 0o120000 : stat.mode & 0o111;
      content = stat.isSymbolicLink()
        ? await fs.readlink(full)
        : await fs.readFile(full);
    } catch {
      continue;
    }
    found = true;
    const hash = createHash("sha256").update(content).digest("hex");
    digest.update(JSON.stringify([file, mode, hash]));
  }
  return {
    version: found ? `dirty-${digest.digest("hex").slice(0, 40)}` : null,
    dirty: true,
  };
}

export async function readNotes(
  path: string,
): Promise<{ source: string; fetched: boolean; text: string | null }> {
  const root = await repoRoot(path);
  const remote = await remoteName(root);
  const branch = await askDefaultBranch(root, remote);
  if (remote === null || branch === null) {
    const text = await fs
      .readFile(join(root, "setup/SETUP.md"), "utf8")
      .catch(() => null);
    return { source: remote === null ? "this checkout (no remote)" : "this checkout (the remote has no default branch yet)", fetched: false, text };
  }
  const fetched = await fetchBranch(root, remote, branch).then(
    () => true,
    () => false,
  );
  const shown = await tryGit(
    ["show", `refs/remotes/${remote}/${branch}:setup/SETUP.md`],
    { cwd: root },
  );
  return {
    source: `${remote}/${branch}`,
    fetched,
    text: shown.exitCode === 0 ? shown.stdout.toString("utf8") : null,
  };
}

export async function remoteName(root: string): Promise<string | null> {
  const remotes = (await git(["remote"], { cwd: root })).split("\n").filter(Boolean);
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
}

export function currentBranch(root: string): Promise<string | null> {
  return gitLine(["symbolic-ref", "-q", "--short", "HEAD"], { cwd: root });
}

/** Local refs only, so it is cheap and works offline. */
export async function defaultBranch(
  root: string,
  remote: string | null,
): Promise<string | null> {
  if (remote !== null) {
    const head = await gitLine(
      ["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`],
      { cwd: root },
    );
    if (head !== null) return head.slice(remote.length + 1);
  }
  const prefix = remote === null ? "refs/heads" : `refs/remotes/${remote}`;
  for (const name of ["main", "master"]) {
    const found = await tryGit(["show-ref", "-q", "--verify", `${prefix}/${name}`], {
      cwd: root,
    });
    if (found.exitCode === 0) return name;
  }
  return remote === null ? currentBranch(root) : null;
}

/** Asks the remote; falls back to local refs when it cannot be reached. */
export async function askDefaultBranch(
  root: string,
  remote: string | null,
): Promise<string | null> {
  if (remote !== null) {
    const answer = await tryGit(["ls-remote", "--symref", remote, "HEAD"], {
      cwd: root,
      timeoutMs: 60_000,
    }).catch(() => null);
    const named = /^ref: refs\/heads\/(\S+)\tHEAD$/mu.exec(
      answer?.stdout.toString("utf8") ?? "",
    );
    if (named !== null) return named[1]!;
  }
  return defaultBranch(root, remote);
}

export async function fetchBranch(
  root: string,
  remote: string,
  branch: string,
): Promise<void> {
  await git(
    ["fetch", "--quiet", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
    { cwd: root, timeoutMs: 120_000 },
  );
}

async function exists(path: string): Promise<boolean> {
  return fs.access(path).then(
    () => true,
    () => false,
  );
}
