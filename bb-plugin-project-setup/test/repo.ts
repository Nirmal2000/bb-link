// Throwaway git repositories for the tests.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";

const created: string[] = [];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

export function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "bb-setup-test-")));
  created.push(dir);
  return dir;
}

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  }).trim();
}

export function write(root: string, path: string, content: string | Buffer, mode?: number) {
  const full = join(root, path);
  fs.mkdirSync(dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (mode !== undefined) fs.chmodSync(full, mode);
}

export function read(root: string, path: string): string {
  return fs.readFileSync(join(root, path), "utf8");
}

export function repo(files: Record<string, string> = { "README.md": "hi\n" }): string {
  const root = tempDir();
  sh(root, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  sh(root, "add", "-A", "-f");
  sh(root, "commit", "-qm", "first");
  return root;
}

/** A bare remote plus a clone of it. */
export function withRemote(files: Record<string, string>) {
  const remote = tempDir();
  sh(remote, "init", "-q", "--bare", "-b", "main");
  const seed = repo(files);
  sh(seed, "push", "-q", remote, "main");
  const clone = () => {
    const dir = join(tempDir(), "clone");
    sh(tempDir(), "clone", "-q", remote, dir);
    return dir;
  };
  return { remote, clone };
}
