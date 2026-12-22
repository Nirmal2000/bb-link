import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { publishSetup } from "../src/host/publish.ts";
import { inspectSetup, readNotes } from "../src/host/setup-tree.ts";
import { deriveStatus, type StatusFacts } from "../src/status.ts";
import { plainTail } from "../src/verify.ts";
import { read, repo, sh, withRemote, write } from "./repo.ts";

const SETUP = {
  "setup/setup.sh": "echo one\n",
  "setup/verify.sh": "true\n",
  "setup/SETUP.md": "notes\n",
  "app.js": "1\n",
};
const version = async (root: string) => (await inspectSetup(root)).version;

test("the version is the setup/ tree, not the branch or commit", async () => {
  const root = repo(SETUP);
  const first = await version(root);
  assert.equal(first, sh(root, "rev-parse", "HEAD:setup"));
  sh(root, "checkout", "-qb", "feature");
  write(root, "app.js", "2\n");
  sh(root, "commit", "-qam", "work");
  assert.equal(await version(root), first);
  write(root, "setup/setup.sh", "echo two\n");
  sh(root, "commit", "-qam", "setup");
  assert.notEqual(await version(root), first);
  sh(root, "checkout", "-q", "main");
  assert.equal(await version(root), first);
});

test("a worktree reports its own version", async () => {
  const root = repo(SETUP);
  const tree = `${root}-tree`;
  sh(root, "worktree", "add", "-q", "-b", "other", tree);
  try {
    assert.equal(await version(tree), await version(root));
    write(tree, "setup/setup.sh", "changed\n");
    sh(tree, "commit", "-qam", "x");
    assert.notEqual(await version(tree), await version(root));
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
});

test("uncommitted edits, new files and mode changes alter the version", async () => {
  const root = repo(SETUP);
  const clean = await version(root);
  write(root, "setup/setup.sh", "echo edited\n");
  const edited = await inspectSetup(root);
  assert.equal(edited.dirty, true);
  assert.match(edited.version!, /^dirty-/u);
  assert.equal(await version(root), edited.version, "stable");
  sh(root, "checkout", "-q", "--", ".");
  assert.equal(await version(root), clean);
  write(root, "setup/extra", "x");
  assert.notEqual(await version(root), clean);
  fs.rmSync(join(root, "setup/extra"));
  fs.chmodSync(join(root, "setup/setup.sh"), 0o755);
  assert.notEqual(await version(root), clean);
});

test("no setup/ folder has no version", async () => {
  const root = repo();
  const found = await inspectSetup(root);
  assert.equal(found.version, null);
  assert.equal(found.prepared, false);
});

test("status is derived from the stored facts", () => {
  const base: StatusFacts = {
    state: "ready",
    verifiedVersion: "a",
    currentVersion: "a",
    steps: [],
  };
  const status = (patch: Partial<StatusFacts>) => deriveStatus({ ...base, ...patch });
  assert.equal(status({}), "ready");
  assert.equal(status({ currentVersion: "b" }), "setup changed");
  assert.equal(status({ currentVersion: null }), "ready", "offline machine");
  assert.equal(status({ state: "none" }), "not set up");
  assert.equal(status({ state: "failed", currentVersion: "b" }), "failed");
  assert.equal(status({ state: "running" }), "setting up");
  assert.equal(status({ state: "running", steps: [{ state: "open" }] }), "needs you");
  assert.equal(status({ state: "running", steps: [{ state: "claimed" }] }), "setting up");
});

test("publish pushes only setup/ and fast-forwards the checkout", async () => {
  const { remote, clone } = withRemote(SETUP);
  const root = clone();
  write(root, "setup/setup.sh", "fixed\n");
  write(root, "setup/new.txt", "n\n");
  write(root, "app.js", "unfinished work\n");
  write(root, "stray.txt", "untracked\n");
  const result = await publishSetup(root, "Fix setup");
  assert.equal(result.outcome, "pushed");
  assert.deepEqual(result.files, ["setup/new.txt", "setup/setup.sh"]);
  assert.equal(sh(remote, "rev-parse", "main"), result.commit);
  assert.equal(sh(remote, "diff", "--name-only", "main~1", "main"), "setup/new.txt\nsetup/setup.sh");
  assert.equal(sh(root, "rev-parse", "HEAD"), result.commit);
  assert.equal(read(root, "app.js"), "unfinished work\n");
  assert.equal(sh(root, "status", "--porcelain"), "M app.js\n?? stray.txt");
  assert.equal((await publishSetup(root, "again")).outcome, "nothing");
});

test("unpushed commits on main never ride along", async () => {
  const { remote, clone } = withRemote(SETUP);
  const root = clone();
  write(root, "app.js", "private\n");
  sh(root, "commit", "-qam", "private work");
  write(root, "setup/setup.sh", "fixed\n");
  const result = await publishSetup(root, "Fix setup");
  assert.equal(result.outcome, "pushed");
  assert.equal(sh(remote, "show", "main:app.js"), "1");
  assert.equal(sh(remote, "show", "main:setup/setup.sh"), "fixed");
  assert.equal((await inspectSetup(root)).version, sh(remote, "rev-parse", "main:setup"));
});

test("a setup change already committed on main is still published", async () => {
  const { remote, clone } = withRemote(SETUP);
  const root = clone();
  write(root, "setup/setup.sh", "fixed\n");
  sh(root, "commit", "-qam", "agent committed by hand");
  assert.equal((await publishSetup(root, "Fix")).outcome, "pushed");
  assert.equal(sh(remote, "show", "main:setup/setup.sh"), "fixed");
});

test("from a feature branch only the fix goes to main, not the branch's setup", async () => {
  const { remote, clone } = withRemote({ ...SETUP, "setup/setup.sh": "a\nb\nc\nd\ne\nf\ng\n" });
  const root = clone();
  sh(root, "checkout", "-qb", "feature");
  write(root, "setup/setup.sh", "a\nb\nc\nd\ne\nf\ng\nfeature needs redis\n");
  sh(root, "commit", "-qam", "feature setup");
  assert.equal((await publishSetup(root, "x")).outcome, "nothing");
  write(root, "setup/setup.sh", "a fixed\nb\nc\nd\ne\nf\ng\nfeature needs redis\n");
  assert.equal((await publishSetup(root, "Fix")).outcome, "pushed");
  assert.equal(sh(remote, "show", "main:setup/setup.sh"), "a fixed\nb\nc\nd\ne\nf\ng");
  assert.equal((await inspectSetup(root)).dirty, false);
  assert.equal((await inspectSetup(root)).branch, "feature");
});

test("a remote that moved on is picked up; a conflict is reported", async () => {
  const { remote, clone } = withRemote(SETUP);
  const other = clone();
  const root = clone();
  write(other, "app.js", "newer\n");
  sh(other, "commit", "-qam", "newer");
  sh(other, "push", "-q");
  write(root, "setup/setup.sh", "fixed\n");
  assert.equal((await publishSetup(root, "Fix")).outcome, "pushed");
  assert.equal(sh(remote, "show", "main:app.js"), "newer");
  assert.equal(read(root, "app.js"), "newer\n");

  write(other, "setup/setup.sh", "different\n");
  const conflict = await publishSetup(other, "Clash");
  assert.equal(conflict.outcome, "failed");
  assert.match(conflict.detail, /conflicts/u);
  assert.equal(sh(remote, "show", "main:setup/setup.sh"), "fixed");
});

test("a default branch that is not main is found, also without origin/HEAD", async () => {
  const { remote, clone } = withRemote(SETUP);
  sh(remote, "branch", "-m", "main", "trunk");
  sh(remote, "symbolic-ref", "HEAD", "refs/heads/trunk");
  const root = clone();
  sh(root, "symbolic-ref", "-d", "refs/remotes/origin/HEAD");
  write(root, "setup/setup.sh", "fixed\n");
  const result = await publishSetup(root, "Fix");
  assert.deepEqual([result.outcome, result.defaultBranch], ["pushed", "trunk"]);
  assert.equal(sh(remote, "show", "trunk:setup/setup.sh"), "fixed");
  assert.equal((await readNotes(root)).source, "origin/trunk");
});

test("no remote, or a refused push, leaves the commit local and says so", async () => {
  const alone = repo(SETUP);
  write(alone, "setup/setup.sh", "fixed\n");
  const local = await publishSetup(alone, "Fix");
  assert.equal(local.outcome, "local");
  assert.match(local.detail, /no remote/u);
  assert.equal(sh(alone, "show", "HEAD:setup/setup.sh"), "fixed");

  const { remote, clone } = withRemote(SETUP);
  write(remote, "hooks/pre-receive", "#!/bin/sh\necho protected branch >&2\nexit 1\n", 0o755);
  const root = clone();
  write(root, "setup/setup.sh", "fixed\n");
  const refused = await publishSetup(root, "Fix");
  assert.equal(refused.outcome, "local");
  assert.match(refused.detail, /refused.*protected branch/su);
  assert.equal(sh(root, "log", "-1", "--format=%s"), "Fix");
  assert.equal(sh(remote, "show", "main:setup/setup.sh"), "echo one");
});

test("publish refuses a secret value in setup/", async () => {
  const { remote, clone } = withRemote({
    ...SETUP,
    "setup/secrets.txt": ".env\n",
    ".gitignore": ".env\n",
    ".env.example": "MODE=development-mode\n",
  });
  const root = clone();
  write(root, ".env", "TOKEN=fake-token-value-1\nMODE=development-mode\n");
  write(root, "setup/SETUP.md", "MODE is development-mode\n");
  assert.equal((await publishSetup(root, "ok")).outcome, "pushed");
  write(root, "setup/SETUP.md", "use fake-token-value-1\n");
  await assert.rejects(publishSetup(root, "leak"), (error: Error) => {
    assert.match(error.message, /setup\/SETUP\.md contains a value/u);
    assert.doesNotMatch(error.message, /fake-token/u);
    return true;
  });
  assert.doesNotMatch(sh(remote, "show", "main:setup/SETUP.md"), /fake-token/u);
});

test("notes come from the default branch even on an older one", async () => {
  const { clone } = withRemote(SETUP);
  const root = clone();
  sh(root, "checkout", "-qb", "old");
  const other = clone();
  write(other, "setup/SETUP.md", "latest lesson\n");
  sh(other, "commit", "-qam", "lesson");
  sh(other, "push", "-q");
  assert.deepEqual(await readNotes(root), {
    source: "origin/main",
    fetched: true,
    text: "latest lesson\n",
  });
  assert.equal(read(root, "setup/SETUP.md"), "notes\n");
});

test("terminal output is reduced to its last plain lines", () => {
  const raw = `\u001b]0;title\u0007\u001b[32mok\u001b[0m\r\n10%\r100%\r\n${"x\r\n".repeat(60)}end\r\n`;
  const lines = plainTail([Buffer.from(raw).toString("base64")]).split("\n");
  assert.equal(lines.length, 40);
  assert.equal(lines.at(-1), "end");
  assert.equal(
    plainTail([Buffer.from("\u001b[32mok\u001b[0m\r\n10%\r100%\r\n").toString("base64")]),
    "ok\n100%",
  );
});
