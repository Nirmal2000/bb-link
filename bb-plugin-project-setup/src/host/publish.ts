// Commits a change to setup/ onto the default branch without touching anything
// else. The commit is built in a temporary index on top of the remote branch,
// so unpushed commits and unrelated edits in the checkout can never ride along.
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PublishResult } from "../host-contract.ts";
import { git, gitLine, repoRoot, splitNul, tryGit } from "./git.ts";
import { listSecretFiles, readSecretValues } from "./secret-files.ts";
import { askDefaultBranch, currentBranch, fetchBranch, remoteName } from "./setup-tree.ts";

const PUSH_ATTEMPTS = 3;

export async function publishSetup(
  path: string,
  message: string,
): Promise<PublishResult> {
  const root = await repoRoot(path);
  await refuseSecretsInSetup(root);
  const scratch = await fs.mkdtemp(join(tmpdir(), "bb-setup-publish-"));
  try {
    return await publish(root, message, join(scratch, "index"));
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

async function publish(
  root: string,
  message: string,
  index: string,
): Promise<PublishResult> {
  const cwd = root;
  const env = { GIT_INDEX_FILE: index, ...(await identity(root)) };
  const remote = await remoteName(root);
  const branch = await askDefaultBranch(root, remote);
  const result = (
    outcome: PublishResult["outcome"],
    detail: string,
    extra: Partial<PublishResult> = {},
  ): PublishResult => ({
    outcome,
    detail,
    commit: null,
    defaultBranch: branch,
    files: [],
    ...extra,
  });
  const keepLocal = async (why: string): Promise<PublishResult> => {
    const local = await commitLocally(root, message);
    if (!local.ok) return result("failed", `${why} ${local.detail}`);
    if (local.commit === null) return result("nothing", `${why} ${local.detail}`);
    return result("local", `${why} ${local.detail}`, { commit: local.commit });
  };

  if (remote === null) return keepLocal("This repository has no remote.");
  if (branch === null) {
    return keepLocal("The remote's default branch could not be determined.");
  }
  try {
    await fetchBranch(root, remote, branch);
  } catch (error) {
    return keepLocal(`Could not fetch ${remote}/${branch}: ${text(error)}.`);
  }

  // The change to publish: what this checkout did to setup/, not its whole
  // state. On a feature branch that is only the uncommitted part, because
  // committed differences are the branch's own work.
  await git(["read-tree", "HEAD"], { cwd, env });
  await git(["add", "-A", "--", "setup"], { cwd, env });
  const here = (await git(["write-tree"], { cwd, env })).trim();
  const onDefault = (await currentBranch(root)) === branch;
  const tracking = `refs/remotes/${remote}/${branch}`;
  const base = onDefault
    ? ((await gitLine(["merge-base", "HEAD", tracking], { cwd })) ?? "HEAD")
    : "HEAD";
  const patch = (
    await tryGit(["diff", "--binary", "--full-index", base, here, "--", "setup"], {
      cwd,
    })
  ).stdout;
  if (patch.length === 0) {
    return result(
      "nothing",
      onDefault
        ? "setup/ has no changes to publish."
        : "setup/ has no uncommitted changes. Committed changes on this branch stay on this branch.",
    );
  }

  for (let attempt = 1; ; attempt += 1) {
    const parent = (await git(["rev-parse", tracking], { cwd })).trim();
    await git(["read-tree", parent], { cwd, env });
    const applied = await tryGit(["apply", "--cached", "--3way", "-"], {
      cwd,
      env,
      input: patch,
    });
    if (applied.exitCode !== 0) {
      return result(
        "failed",
        `The change conflicts with setup/ on ${remote}/${branch}. Bring this checkout's setup/ up to date with it, redo the change and publish again.`,
      );
    }
    const tree = (await git(["write-tree"], { cwd, env })).trim();
    const files = splitNul(
      await git(["diff-tree", "-r", "-z", "--name-only", parent, tree], { cwd }),
    );
    if (files.some((file) => !file.startsWith("setup/"))) {
      throw new Error("Refused to publish: the commit would change files outside setup/");
    }
    if (files.length === 0) {
      const local = await syncCheckout(root, message, parent, onDefault);
      return result("nothing", `${remote}/${branch} already has this change. ${local}`);
    }
    const commit = (
      await git(["commit-tree", tree, "-p", parent, "-F", "-"], {
        cwd,
        env,
        input: message,
      })
    ).trim();
    const pushed = await tryGit(
      ["push", "--quiet", remote, `${commit}:refs/heads/${branch}`],
      { cwd, timeoutMs: 10 * 60_000 },
    );
    if (pushed.exitCode === 0) {
      const local = await syncCheckout(root, message, commit, onDefault);
      return result("pushed", local, { commit, files });
    }
    const raced = /fetch first|non-fast-forward|cannot lock ref/u.test(pushed.stderr);
    if (!raced || attempt === PUSH_ATTEMPTS) {
      return keepLocal(
        `The push to ${remote}/${branch} was refused: ${lastLines(pushed.stderr)}`,
      );
    }
    await fetchBranch(root, remote, branch);
  }
}

/** Leaves the checkout with the published change committed, where it can. */
async function syncCheckout(
  root: string,
  message: string,
  published: string,
  onDefault: boolean,
): Promise<string> {
  const cwd = root;
  if (onDefault) {
    const behind = await tryGit(["merge-base", "--is-ancestor", "HEAD", published], {
      cwd,
    });
    if (behind.exitCode === 0) {
      await git(["add", "-A", "--", "setup"], { cwd });
      const merged = await tryGit(["merge", "--ff-only", "--quiet", published], { cwd });
      return merged.exitCode === 0
        ? "This checkout was fast-forwarded to it."
        : `This checkout could not be fast-forwarded: ${lastLines(merged.stderr)}`;
    }
  }
  return (await commitLocally(root, message)).detail;
}

// --no-verify: hooks installed by the project's own dependencies would run
// before setup is finished. A push still runs the pre-push hook.
async function commitLocally(
  root: string,
  message: string,
): Promise<{ ok: boolean; commit: string | null; detail: string }> {
  const cwd = root;
  await git(["add", "-A", "--", "setup"], { cwd });
  const clean = await tryGit(["diff", "--cached", "--quiet", "HEAD", "--", "setup"], {
    cwd,
  });
  if (clean.exitCode === 0) {
    return { ok: true, commit: null, detail: "This checkout has no setup/ change to commit." };
  }
  const committed = await tryGit(
    [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "-F",
      "-",
      "--",
      "setup",
    ],
    { cwd, input: message, env: await identity(root) },
  );
  if (committed.exitCode !== 0) {
    return {
      ok: false,
      commit: null,
      detail: `The commit in this checkout failed: ${lastLines(committed.stderr)}`,
    };
  }
  const commit = await gitLine(["rev-parse", "HEAD"], { cwd });
  const branch = (await currentBranch(root)) ?? "a detached HEAD";
  return { ok: true, commit, detail: `The change is committed locally on ${branch}.` };
}

/** Only for machines where git has no user configured yet. */
async function identity(root: string): Promise<Record<string, string>> {
  const known = await tryGit(["var", "GIT_COMMITTER_IDENT"], { cwd: root });
  if (known.exitCode === 0) return {};
  const name = "bb project setup";
  const email = "project-setup@localhost";
  return {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
}

/**
 * setup/ is pushed, so a secret copied into it would leak. Refuses when a
 * value from a secret file appears in setup/, unless the repo already has that
 * value in a tracked file (such as .env.example).
 */
async function refuseSecretsInSetup(root: string): Promise<void> {
  if ((await listSecretFiles(root)).files.length === 0) return;
  const values = (await readSecretValues(root)).filter(
    (value) => value.length >= 12 && !/localhost|127\.0\.0\.1/u.test(value),
  );
  const files = splitNul(
    await git(
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "setup"],
      { cwd: root },
    ),
  );
  for (const file of files) {
    const content = await fs.readFile(join(root, file), "utf8").catch(() => "");
    for (const value of values) {
      if (!content.includes(value)) continue;
      const known = await tryGit(
        ["grep", "-q", "-F", "-f", "-", "--cached", "--", ".", ":(exclude)setup"],
        { cwd: root, input: value },
      );
      if (known.exitCode === 0) continue;
      throw new Error(
        `Refused to publish: ${file} contains a value from one of the secret files. Write paths and variable names only.`,
      );
    }
  }
}

function lastLines(stderr: string): string {
  return stderr.trim().split("\n").slice(-4).join(" ").trim() || "no reason given";
}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
