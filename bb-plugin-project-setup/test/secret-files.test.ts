import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  listSecretFiles,
  MAX_BUNDLE_BYTES,
  packSecretFiles,
  readSecretValues,
  redact,
  unpackSecretFiles,
} from "../src/host/secret-files.ts";
import { read, repo, sh, tempDir, write } from "./repo.ts";

function project(patterns: string): string {
  return repo({
    "setup/secrets.txt": patterns,
    ".gitignore": ".env\nnode_modules/\n",
    "src/index.js": "",
  });
}

/** Builds a bundle by hand, so its header can say anything. */
function forge(files: { path: string; mode?: number; size?: number; data?: string }[]) {
  const contents = files.map((file) => Buffer.from(file.data ?? "x"));
  const header = Buffer.from(
    JSON.stringify({
      version: 1,
      files: files.map((file, i) => ({
        path: file.path,
        mode: file.mode ?? 0o600,
        size: file.size ?? contents[i]!.length,
      })),
    }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return Buffer.concat([Buffer.from("BBSECRETS1\n"), length, header, ...contents]);
}

test("patterns mean what they mean in a .gitignore", async () => {
  const root = project("# comment\n\n.env*\n!.env.example\n/config/*.json\ncerts/\nabsent.key\n");
  write(root, ".env", "A=1");
  write(root, ".env.example", "A=");
  write(root, "packages/api/.env", "B=1");
  write(root, "config/credentials.json", "{}");
  write(root, "other/config/x.json", "{}");
  write(root, "certs/deep/a.pem", "pem");
  write(root, "notes.txt", "not listed");
  const list = await listSecretFiles(root);
  assert.deepEqual(
    list.files.map((file) => file.path),
    [".env", "certs/deep/a.pem", "config/credentials.json", "packages/api/.env"],
  );
  assert.deepEqual(list.missing, ["absent.key"]);
});

test("exact paths are found without walking the rest of the checkout", async () => {
  const listed = "/.env\n/config/app.json\n/certs/*.pem\n/keys/\nconfig/absent.json\n/tool/**/x.key\n";
  const root = project(listed);
  for (const path of [".env", "config/app.json", "certs/a.pem", "keys/deep/k", "tool/a/b/x.key"]) {
    write(root, path, "x");
  }
  write(root, "packages/api/.env", "a leading slash names one file");
  write(root, "packages/config/app.json", "x");
  const trace = join(tempDir(), "trace");
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    const list = await listSecretFiles(root);
    assert.deepEqual(
      list.files.map((file) => file.path),
      [".env", "certs/a.pem", "config/app.json", "keys/deep/k", "tool/a/b/x.key"],
    );
    assert.deepEqual(list.missing, ["config/absent.json"]);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  const events = fs.readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const walks = events.filter((event) => event.event === "start" && event.argv.includes("--others"));
  assert.ok(walks.length > 0);
  for (const { argv } of walks) assert.ok(argv.at(-1).startsWith(":(top,literal,icase)"), argv.join(" "));
});

test("no list, or an empty one, means no files", async () => {
  const root = repo();
  write(root, ".env", "A=1");
  assert.deepEqual((await listSecretFiles(root)).files, []);
  write(root, "setup/secrets.txt", "# nothing\n");
  assert.deepEqual((await listSecretFiles(root)).files, []);
});

test("a tracked file is never a secret, even when ignored and listed", async () => {
  const root = project("tracked.env\n.env\n");
  write(root, "tracked.env", "A=1");
  write(root, ".env", "A=1");
  sh(root, "add", "-f", "tracked.env");
  const list = await listSecretFiles(root);
  assert.deepEqual(list.files.map((file) => file.path), [".env"]);
  assert.deepEqual(list.tracked, ["tracked.env"]);
  assert.deepEqual(list.missing, []);
});

test("links and files in setup/ are skipped, not followed", async () => {
  const outside = tempDir();
  write(outside, "id_rsa", "private");
  fs.mkdirSync(join(outside, "dir"));
  write(outside, "dir/.env", "outside");
  const root = project("*.pem\n.env\nsetup/local\n");
  fs.symlinkSync(join(outside, "id_rsa"), join(root, "key.pem"));
  fs.symlinkSync(join(outside, "dir"), join(root, "linked"));
  write(root, "setup/local", "x");
  const list = await listSecretFiles(root);
  assert.deepEqual(list.files, []);
  assert.deepEqual(list.skipped, [
    { path: "key.pem", reason: "symbolic link" },
    { path: "setup/local", reason: "inside setup/" },
  ]);
});

test("a pattern that matches everything is refused", async () => {
  const root = project("*\n");
  for (let i = 0; i <= 500; i += 1) write(root, `many/${i}`, "x");
  await assert.rejects(listSecretFiles(root), /matches 50\d files; the limit is 500/u);
});

test("round trip keeps paths, bytes and modes, and creates folders", async () => {
  const from = project(".env\n/config/\n*.bin\nspaced name.txt\nünï.key\n");
  const to = project("");
  const binary = randomBytes(70_000);
  write(from, ".env", "TOKEN=abc\n", 0o600);
  write(from, "config/deep/credentials.json", '{"k":"v"}', 0o640);
  write(from, "config/run", "#!/bin/sh\n", 0o755);
  write(from, "data.bin", binary, 0o400);
  write(from, "spaced name.txt", "");
  write(from, "ünï.key", "u");
  const packed = await packSecretFiles(from);
  const files = await unpackSecretFiles(to, packed.bytes);
  assert.equal(files.length, 6);
  assert.ok(files.every((file) => file.action === "created"));
  assert.ok(fs.readFileSync(join(to, "data.bin")).equals(binary));
  assert.equal(read(to, "config/deep/credentials.json"), '{"k":"v"}');
  const mode = (path: string) => fs.statSync(join(to, path)).mode & 0o777;
  assert.equal(mode(".env"), 0o600);
  assert.equal(mode("config/deep/credentials.json"), 0o640);
  assert.equal(mode("config/run"), 0o755);
  assert.equal(mode("data.bin"), 0o400);
  assert.deepEqual(
    fs.readdirSync(to).filter((name) => name.startsWith(".bb-secret")),
    [],
  );

  const again = await unpackSecretFiles(to, packed.bytes);
  assert.ok(again.every((file) => file.action === "unchanged"));
  fs.chmodSync(join(to, ".env"), 0o644);
  const repaired = await unpackSecretFiles(to, packed.bytes);
  assert.deepEqual(
    repaired.filter((file) => file.action !== "unchanged"),
    [{ path: ".env", action: "updated" }],
  );
  assert.equal(mode(".env"), 0o600);
});

test("the hash follows content, mode and path, and nothing else", async () => {
  const root = project("*.env\n");
  write(root, "a.env", "1", 0o600);
  const first = (await packSecretFiles(root)).hash;
  fs.utimesSync(join(root, "a.env"), 1, 1);
  write(root, "unrelated.txt", "x");
  assert.equal((await packSecretFiles(root)).hash, first);
  fs.chmodSync(join(root, "a.env"), 0o644);
  assert.notEqual((await packSecretFiles(root)).hash, first);
  fs.chmodSync(join(root, "a.env"), 0o600);
  write(root, "a.env", "2");
  assert.notEqual((await packSecretFiles(root)).hash, first);
  write(root, "a.env", "1");
  fs.renameSync(join(root, "a.env"), join(root, "b.env"));
  assert.notEqual((await packSecretFiles(root)).hash, first);
});

test("a large file survives; one over the limit is refused", async () => {
  const from = project("big.dat\n");
  const to = project("");
  const big = randomBytes(20 * 1024 * 1024);
  write(from, "big.dat", big);
  await unpackSecretFiles(to, (await packSecretFiles(from)).bytes);
  assert.ok(fs.readFileSync(join(to, "big.dat")).equals(big));
  fs.truncateSync(join(from, "big.dat"), MAX_BUNDLE_BYTES + 1); // sparse
  await assert.rejects(packSecretFiles(from), /larger than 64 MB/u);
});

test("paths that leave the project or reach into git are refused", async () => {
  const root = project("");
  const bad = [
    "../evil",
    "a/../../evil",
    "/etc/evil",
    "C:/evil",
    "a\\..\\evil",
    "./a",
    "a//b",
    "a/",
    "",
    "a\0b",
    ".git/hooks/post-checkout",
    ".GIT/config",
    "sub/.git/config",
    ".g\u200cit/config",
    ".git./config",
    "git~1/config",
    "setup/setup.sh",
    "Setup/x",
  ];
  for (const path of bad) {
    await assert.rejects(
      unpackSecretFiles(root, forge([{ path: "ok.env" }, { path }])),
      /Refused secret file/u,
      JSON.stringify(path),
    );
  }
  assert.equal(fs.existsSync(join(root, "ok.env")), false, "nothing was written");
});

test("symbolic links in the project cannot redirect a write", async () => {
  const outside = tempDir();
  write(outside, "target", "original");
  const root = project("");
  fs.symlinkSync(outside, join(root, "dir"));
  fs.symlinkSync(join(outside, "target"), join(root, ".env"));
  fs.symlinkSync(join(outside, "nothing"), join(root, "dangling"));
  for (const path of ["dir/new", "dir/a/b", ".env", "dangling"]) {
    await assert.rejects(
      unpackSecretFiles(root, forge([{ path }])),
      /symbolic link/u,
      path,
    );
  }
  assert.deepEqual(fs.readdirSync(outside), ["target"]);
  assert.equal(read(outside, "target"), "original");
});

test("a tracked file is never overwritten", async () => {
  const root = repo({ "app.json": "mine", "conf/a.txt": "a", file: "f" });
  for (const path of ["app.json", "APP.json", "conf/a.txt", "file/child"]) {
    await assert.rejects(
      unpackSecretFiles(root, forge([{ path }])),
      /Refused secret file/u,
      path,
    );
  }
  // Tracked, but deleted from disk: still git's file.
  fs.rmSync(join(root, "app.json"));
  await assert.rejects(
    unpackSecretFiles(root, forge([{ path: "app.json" }])),
    /git tracks/u,
  );
  await assert.rejects(unpackSecretFiles(root, forge([{ path: "conf" }])), /Refused/u);
});

test("damaged bundles are refused", async () => {
  const root = project("");
  const good = forge([{ path: "a" }]);
  const bad = [
    Buffer.alloc(0),
    Buffer.from("nonsense"),
    good.subarray(0, good.length - 1),
    Buffer.concat([good, Buffer.from("extra")]),
    forge([{ path: "a", size: -1 }]),
    forge([{ path: "a", size: 1e9 }]),
    forge([{ path: 5 as unknown as string }]),
  ];
  for (const bundle of bad) {
    await assert.rejects(unpackSecretFiles(root, bundle), /damaged/u);
  }
  await assert.rejects(
    unpackSecretFiles(root, forge([{ path: "a" }, { path: "A" }])),
    /listed twice/u,
  );
});

test("set-uid bits are dropped", async () => {
  const root = project("");
  await unpackSecretFiles(root, forge([{ path: "a", mode: 0o4755 }]));
  assert.equal(fs.statSync(join(root, "a")).mode & 0o7777, 0o755);
});

test("redaction removes env, JSON and whole-line values", async () => {
  const root = project(".env\n*.json\n*.pem\n");
  write(root, ".env", 'export API_KEY="fake-key-12345"\nPLAIN=fake-plain-678\nN=1\n');
  write(root, "c.json", '{"token": "fake-json-token", "n": 1, "pem": "line-one-x\\\\nline-two-x"}');
  write(root, "k.pem", "-----BEGIN-----\nZmFrZWZha2U=\n");
  const values = await readSecretValues(root);
  assert.equal(
    redact("k=fake-key-12345 p=fake-plain-678 j=fake-json-token c=ZmFrZWZha2U= l=line-two-x ok", values),
    "k=[secret] p=[secret] j=[secret] c=[secret] l=[secret] ok",
  );
});

test("files asked for by path: only untracked ones inside the project", async () => {
  const root = project("/.env\n");
  write(root, ".env", "A=1");
  write(root, "certs/dev key.pem", "pem", 0o600);
  write(root, "setup/notes", "x");
  fs.symlinkSync("/etc/hosts", join(root, "link"));
  fs.symlinkSync("/etc", join(root, "etc"));
  const nested = join(root, "nested");
  fs.mkdirSync(nested);
  sh(nested, "init", "-q");
  write(nested, "inner", "x");
  sh(nested, "add", "inner");
  sh(nested, "commit", "-qm", "inner");
  const asked = [
    "certs/dev key.pem", "certs", "src/index.js", "SRC/index.js", "link", "etc/hosts", "../x", "/etc/hosts",
    ".git/config", "setup/notes", "absent", "*.pem", "nested/inner",
  ];
  const bundle = await packSecretFiles(root, asked);
  assert.deepEqual(bundle.files, [{ path: "certs/dev key.pem", size: 3, mode: 0o600 }]);
});
