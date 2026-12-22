// Finds, packs and unpacks a project's secret files on the machine that has
// them. Nothing here logs, and errors name paths only, never contents.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SecretFile, SecretList, UnpackedFile } from "../host-contract.ts";
import { git, repoRoot, splitNul } from "./git.ts";

export const SECRETS_LIST = "setup/secrets.txt";
export const MAX_SECRET_FILES = 500;
export const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;

const MAGIC = Buffer.from("BBSECRETS1\n", "ascii");

/** The patterns in setup/secrets.txt, or none when there is no list. */
export async function readPatterns(root: string): Promise<string[]> {
  let text: string;
  try {
    text = await fs.readFile(join(root, SECRETS_LIST), "utf8");
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return text
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

// Git does the matching, so the list means exactly what a .gitignore would.
// Without --exclude-standard only these patterns apply, and --others leaves
// out everything git tracks.
async function untrackedMatches(
  root: string,
  exclude: string[],
  patterns: readonly string[],
): Promise<string[]> {
  const where = placesOf(patterns).map((place) => `:(top,literal,icase)${place}`);
  const out = await git(
    ["ls-files", "--others", "--ignored", ...exclude, "-z", "--", ...where],
    { cwd: root },
  );
  return splitNul(out);
}

/**
 * The files or folders the patterns can match in, so that git does not walk a
 * whole checkout: with installed dependencies that is hundreds of thousands of
 * files, and the list is looked at every few seconds. Empty when a pattern can
 * match anywhere: one without a slash, or with a wildcard in its first part.
 */
function placesOf(patterns: readonly string[]): string[] {
  const places: string[] = [];
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) continue;
    if (!pattern.replace(/\/$/u, "").includes("/")) return [];
    const parts = pattern.split("/").filter((part) => part !== "");
    const wild = parts.findIndex((part) => /[*?[\\]/u.test(part));
    const place = parts.slice(0, wild === -1 ? undefined : wild).join("/");
    if (place === "") return [];
    places.push(place);
  }
  return places;
}

/** The files alone: what is wanted when it does not matter which pattern found nothing. */
async function findSecretFiles(
  root: string,
  patterns: readonly string[],
): Promise<Pick<SecretList, "files" | "skipped">> {
  const result: Pick<SecretList, "files" | "skipped"> = { files: [], skipped: [] };
  if (patterns.length === 0) return result;

  const matches = await untrackedMatches(
    root,
    [`--exclude-from=${join(root, SECRETS_LIST)}`],
    patterns,
  );
  if (matches.length > MAX_SECRET_FILES) {
    throw new Error(
      `${SECRETS_LIST} matches ${matches.length} files; the limit is ${MAX_SECRET_FILES}. Make its patterns narrower.`,
    );
  }
  for (const path of matches.sort(compareBytes)) {
    const stat = await fs.lstat(join(root, path));
    if (stat.isSymbolicLink()) {
      result.skipped.push({ path, reason: "symbolic link" });
    } else if (!stat.isFile()) {
      result.skipped.push({ path, reason: "not a regular file" });
    } else if (path.startsWith("setup/")) {
      result.skipped.push({ path, reason: "inside setup/" });
    } else {
      result.files.push({ path, size: stat.size, mode: stat.mode & 0o777 });
    }
  }
  return result;
}

export async function listSecretFiles(projectPath: string): Promise<SecretList> {
  const root = await repoRoot(projectPath);
  const patterns = await readPatterns(root);
  const found = await findSecretFiles(root, patterns);
  const result: SecretList = { ...found, missing: [], tracked: [] };
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) continue;
    if ((await untrackedMatches(root, ["-x", pattern], [pattern])).length > 0) continue;
    const tracked = await git(
      ["ls-files", "--cached", "--ignored", "-x", pattern, "-z"],
      { cwd: root },
    );
    (tracked === "" ? result.missing : result.tracked).push(pattern);
  }
  return result;
}

export interface SecretBundle {
  bytes: Buffer;
  hash: string;
  files: SecretFile[];
}

/**
 * Same files, modes and bytes always give the same bundle, so the hash of the
 * bundle tells callers whether anything changed.
 *
 * Layout: magic, uint32 header length, JSON header, then each file's bytes.
 */
export async function packSecretFiles(
  projectPath: string,
  paths?: readonly string[],
): Promise<SecretBundle> {
  const root = await repoRoot(projectPath);
  const listed =
    paths === undefined
      ? (await findSecretFiles(root, await readPatterns(root))).files
      : await requestedFiles(root, paths);
  const files: SecretFile[] = [];
  const contents: Buffer[] = [];
  let total = 0;
  for (const { path } of listed) {
    const handle = await fs.open(
      join(root, path),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      total += stat.size;
      if (total > MAX_BUNDLE_BYTES) {
        throw new Error(
          `The files in ${SECRETS_LIST} are larger than ${MAX_BUNDLE_BYTES / 1024 / 1024} MB together`,
        );
      }
      const bytes = await handle.readFile();
      files.push({ path, size: bytes.length, mode: stat.mode & 0o777 });
      contents.push(bytes);
    } finally {
      await handle.close();
    }
  }
  const header = Buffer.from(JSON.stringify({ version: 1, files }), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  const bytes = Buffer.concat([MAGIC, length, header, ...contents]);
  return { bytes, hash: bundleHash(bytes), files };
}

/**
 * The files among `paths` that may be handed out although no list names them:
 * regular files inside the project folder that git does not track. The others
 * are left out, so the caller sees from the bundle's files what is missing.
 */
async function requestedFiles(
  root: string,
  paths: readonly string[],
): Promise<{ path: string }[]> {
  const files: { path: string }[] = [];
  for (const path of [...new Set(paths)].sort(compareBytes)) {
    try {
      assertSafePath(path);
      await assertRealParents(root, path);
    } catch {
      continue;
    }
    const stat = await lstatOrNull(join(root, path));
    if (stat === null || !stat.isFile()) continue;
    const spec = `:(top,literal,icase)${path}`;
    if ((await git(["ls-files", "--cached", "-z", "--", spec], { cwd: root })) !== "") {
      continue;
    }
    // Empty for a file in another repository inside this one, such as a submodule.
    const untracked = await git(["ls-files", "--others", "-z", "--", spec], {
      cwd: root,
    });
    if (untracked !== "") files.push({ path });
  }
  return files;
}

export function bundleHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface BundleEntry extends SecretFile {
  bytes: Buffer;
}

function readBundle(bundle: Buffer): BundleEntry[] {
  const damaged = (): never => {
    throw new Error("The secret bundle is damaged");
  };
  const start = MAGIC.length + 4;
  if (bundle.length > MAX_BUNDLE_BYTES + 1024 * 1024) damaged();
  if (bundle.length < start || !bundle.subarray(0, MAGIC.length).equals(MAGIC)) {
    damaged();
  }
  const headerEnd = start + bundle.readUInt32BE(MAGIC.length);
  if (headerEnd > bundle.length) damaged();
  let header: unknown;
  try {
    header = JSON.parse(bundle.subarray(start, headerEnd).toString("utf8"));
  } catch {
    damaged();
  }
  const listed = (header as { files?: unknown } | null)?.files;
  if (!Array.isArray(listed) || listed.length > MAX_SECRET_FILES) damaged();
  const entries: BundleEntry[] = [];
  let offset = headerEnd;
  for (const file of listed as Partial<SecretFile>[]) {
    const { path, size, mode } = file ?? {};
    if (
      typeof path !== "string" ||
      !Number.isSafeInteger(size) ||
      size! < 0 ||
      !Number.isSafeInteger(mode) ||
      offset + size! > bundle.length
    ) {
      return damaged();
    }
    entries.push({
      path,
      size: size!,
      mode: mode! & 0o777,
      bytes: bundle.subarray(offset, offset + size!),
    });
    offset += size!;
  }
  if (offset !== bundle.length) damaged();
  return entries;
}

// macOS and Windows treat these spellings as one path, so compare them as one
// everywhere. Zero-width characters are ignored by HFS+, which would let
// ".g\u200cit" name ".git".
function fold(path: string): string {
  return path
    .normalize("NFC")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "")
    .toLowerCase();
}

function refuse(path: string, reason: string): never {
  throw new Error(`Refused secret file ${JSON.stringify(path)}: ${reason}`);
}

function assertSafePath(path: string): void {
  if (path === "" || path.length > 4096) refuse(path, "not a valid path");
  if (/[\0\\]/u.test(path)) refuse(path, "contains a forbidden character");
  if (path.startsWith("/") || /^[a-z]:/iu.test(path)) {
    refuse(path, "absolute path");
  }
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      refuse(path, "leaves the project folder");
    }
    // Trailing dots and spaces vanish on Windows; "git~1" is .git's short name.
    const name = fold(segment).replace(/[. ]+$/u, "");
    if (name === ".git" || name === "git~1" || name === "") {
      refuse(path, "inside .git");
    }
  }
  if (fold(path).split("/")[0] === "setup") refuse(path, "inside setup/");
}

/** Every existing parent must be a real folder, not a link to somewhere else. */
async function assertRealParents(root: string, path: string): Promise<void> {
  const segments = path.split("/").slice(0, -1);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    const stat = await lstatOrNull(current);
    if (stat === null) return;
    if (stat.isSymbolicLink()) refuse(path, "goes through a symbolic link");
    if (!stat.isDirectory()) refuse(path, "a file is in the way of its folder");
  }
}

/** Checks every entry before it writes the first one. */
export async function unpackSecretFiles(
  projectPath: string,
  bundle: Buffer,
): Promise<UnpackedFile[]> {
  const root = await repoRoot(projectPath);
  const entries = readBundle(bundle);
  const tracked = new Set(
    splitNul(await git(["ls-files", "--cached", "-z"], { cwd: root })).map(fold),
  );
  const seen = new Set<string>();
  for (const { path } of entries) {
    assertSafePath(path);
    const key = fold(path);
    if (seen.has(key)) refuse(path, "listed twice");
    seen.add(key);
    // A tracked parent is a file or a submodule; neither may be written into.
    const segments = key.split("/");
    for (let end = 1; end <= segments.length; end += 1) {
      if (tracked.has(segments.slice(0, end).join("/"))) {
        refuse(path, "git tracks a file at this path");
      }
    }
    await assertRealParents(root, path);
    const existing = await lstatOrNull(join(root, path));
    if (existing?.isSymbolicLink()) refuse(path, "a symbolic link is there");
    if (existing !== null && !existing.isFile()) {
      refuse(path, "something other than a file is there");
    }
  }

  const written: UnpackedFile[] = [];
  for (const entry of entries) {
    const target = join(root, entry.path);
    const existing = await lstatOrNull(target);
    if (existing !== null && (await sameFile(target, existing.mode, entry))) {
      written.push({ path: entry.path, action: "unchanged" });
      continue;
    }
    await fs.mkdir(dirname(target), { recursive: true });
    await assertRealParents(root, entry.path);
    await replaceFile(target, entry);
    written.push({
      path: entry.path,
      action: existing === null ? "created" : "updated",
    });
  }
  return written;
}

async function sameFile(
  target: string,
  mode: number,
  entry: BundleEntry,
): Promise<boolean> {
  return (
    (mode & 0o777) === entry.mode && (await fs.readFile(target)).equals(entry.bytes)
  );
}

/** rename() replaces whatever is at the target without following a link. */
async function replaceFile(target: string, entry: BundleEntry): Promise<void> {
  const temporary = join(
    dirname(target),
    `.bb-secret-${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    const handle = await fs.open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(entry.bytes);
      await handle.chmod(entry.mode);
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Values in the project's secret files, longest first. Host memory only. */
export async function readSecretValues(projectPath: string): Promise<string[]> {
  const root = await repoRoot(projectPath);
  const { files } = await findSecretFiles(root, await readPatterns(root));
  const values = new Set<string>();
  for (const { path, size } of files) {
    if (size > 1024 * 1024) continue;
    const text = await fs.readFile(join(root, path), "utf8");
    if (text.includes("\0")) continue;
    for (const line of text.split(/\r?\n/u)) {
      values.add(line.trim());
      const assigned = /^\s*(?:export\s+)?[\w.-]+\s*[=:]\s*(.+?)\s*$/u.exec(line);
      if (assigned) values.add(assigned[1]!.replace(/^(['"])(.*)\1$/u, "$2"));
      for (const [, quoted, key] of line.matchAll(/"((?:[^"\\]|\\.)*)"(\s*:)?/gu)) {
        if (key !== undefined) continue;
        values.add(quoted!);
        for (const part of quoted!.split(/\\[rn]/u)) values.add(part);
      }
    }
  }
  return [...values]
    .filter((value) => value.length >= 6)
    .sort((a, b) => b.length - a.length);
}

export function redact(text: string, values: readonly string[]): string {
  return values.reduce((rest, value) => rest.replaceAll(value, "[secret]"), text);
}

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function lstatOrNull(path: string) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}
