/** What project sharing does to this bb: its projects, their threads, and cloning a repository into a new one. */
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { experimental_BbHttpError as BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { LINK_PROVIDER_ID } from "../guest/index.ts";
import { gitError } from "./project-remote.ts";

const CLONE_LIMIT_MS = 20 * 60_000;
const CLONE_POLL_MS = 500;
const PAGE = 200;

export interface LocalProject {
  id: string;
  name: string;
  gitRemoteUrl: string | null;
  /** The machine and folder used for the project here: the bb server's own machine if it has the project. Null: no folder. */
  place: { hostId: string; path: string } | null;
}

/** git refused. The message is git's own, in one line. */
export class CloneFailed extends Error {
  override readonly name = "CloneFailed";
}

export interface ProjectHost {
  list(): Promise<LocalProject[]>;
  /** Null when the project does not exist (any more). */
  get(projectId: string): Promise<LocalProject | null>;
  /** The project's threads that run in this bb: not archived, not hidden, not copies of other people's. */
  threads(projectId: string): Promise<{ threadId: string; title: string }[]>;
  /** A project on the bb server's own machine whose folder is not there yet. */
  createEmpty(name: string): Promise<LocalProject>;
  /** Clones into the project's folder. Does nothing when it is already there. */
  clone(project: LocalProject, remoteUrl: string): Promise<void>;
}

export function createProjectHost(sdk: BbPluginApi["sdk"], stopped: () => boolean): ProjectHost {
  type Project = Awaited<ReturnType<typeof sdk.projects.get>>;

  async function serverMachine(): Promise<{ hostId: string | null; dataDir: string }> {
    const { primaryHostId, dataDir } = await sdk.system.config();
    return { hostId: primaryHostId, dataDir };
  }
  function local({ id, name, gitRemoteUrl, sources }: Project, hostId: string | null): LocalProject {
    const source =
      sources.find((entry) => entry.hostId === hostId) ?? sources.find((entry) => entry.isDefault) ?? sources[0];
    return { id, name, gitRemoteUrl, place: source === undefined ? null : { hostId: source.hostId, path: source.path } };
  }
  const exists = async (hostId: string, paths: string[]) => (await sdk.hosts.pathsExist({ hostId, paths })).existence;

  return {
    async list() {
      const { hostId } = await serverMachine();
      const projects = (await sdk.projects.list()) as Project[];
      return projects.filter((project) => project.kind === "standard").map((project) => local(project, hostId));
    },
    async get(projectId) {
      const { hostId } = await serverMachine();
      try {
        const project = await sdk.projects.get({ projectId });
        return project.kind === "standard" ? local(project, hostId) : null;
      } catch (error) {
        if (error instanceof BbHttpError && error.status === 404) return null;
        throw error;
      }
    },
    async threads(projectId) {
      const found: { threadId: string; title: string }[] = [];
      for (let offset = 0; ; offset += PAGE) {
        const page = await sdk.threads.list({ projectId, archived: false, limit: PAGE, offset });
        for (const { id, title, titleFallback, providerId } of page) {
          if (providerId !== LINK_PROVIDER_ID) found.push({ threadId: id, title: title ?? titleFallback ?? "Untitled thread" });
        }
        if (page.length < PAGE) return found;
      }
    },

    async createEmpty(name) {
      const { hostId, dataDir } = await serverMachine();
      if (hostId === null) throw new Error("bb's own machine is not connected");
      const folder = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || "project";
      // Where bb itself puts clones.
      const candidates = Array.from({ length: 50 }, (_, n) => join(dataDir, "checkouts", n === 0 ? folder : `${folder}-${n + 1}`));
      const onDisk = await exists(hostId, candidates);
      const used = new Set(((await sdk.projects.list()) as Project[]).flatMap((project) => project.sources.map((source) => source.path)));
      const path = candidates.find((candidate) => onDisk[candidate] === false && !used.has(candidate));
      if (path === undefined) throw new Error(`no free folder for ${name}`);
      return local(await sdk.projects.create({ name, source: { type: "local_path", hostId, path } }), hostId);
    },

    async clone(project, remoteUrl) {
      if (project.place === null) throw new Error("the project has no folder");
      const { hostId, path } = project.place;
      if ((await exists(hostId, [path]))[path] !== true) await cloneInTerminal(hostId, path, remoteUrl);
      // bb reads a project's remote when a folder is registered, and then the folder was not there yet.
      const { sources } = await sdk.projects.get({ projectId: project.id });
      const source = sources.find((entry) => entry.hostId === hostId);
      if (source !== undefined) await sdk.projects.sources.update({ projectId: project.id, sourceId: source.id, type: "local_path", path });
    },
  };

  /**
   * bb can only clone into a project that already has a folder on another machine, so git runs in a
   * bb terminal: it has the person's own shell environment, with their ssh agent and git sign-ins.
   */
  async function cloneInTerminal(hostId: string, path: string, remoteUrl: string): Promise<void> {
    const terminal = await sdk.terminals.create({
      cols: 200,
      rows: 40,
      title: `Clone ${basename(path)}`,
      scope: { kind: "host_path", hostId, cwd: (await serverMachine()).dataDir },
      start: { mode: "command", command: cloneCommand(remoteUrl, path) },
    });
    const deadline = Date.now() + CLONE_LIMIT_MS;
    try {
      for (;;) {
        const now = await sdk.terminals.output({ terminalId: terminal.id, tailBytes: 16_000 });
        if (now.status === "exited") {
          if (now.exitCode === 0) return;
          throw new CloneFailed(gitError(plainText(now.chunks.map((chunk) => chunk.dataBase64))));
        }
        if (now.status === "disconnected") throw new Error("the machine disconnected during the clone");
        if (Date.now() > deadline) throw new CloneFailed("The clone did not finish within 20 minutes");
        if (stopped()) throw new Error("stopped during the clone");
        await new Promise((resolve) => setTimeout(resolve, CLONE_POLL_MS));
      }
    } finally {
      await sdk.terminals.close({ terminalId: terminal.id, mode: "force" }).catch(() => undefined);
    }
  }
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Clones beside the folder and moves it into place when it is complete, so a clone that was cut
 * off is never taken for a finished one. Its leftovers go when the next one starts.
 */
export function cloneCommand(remoteUrl: string, path: string): string {
  const folder = quote(path);
  const unfinished = `${quote(`${path}.cloning-`)}`;
  const partial = quote(`${path}.cloning-${randomBytes(4).toString("hex")}`);
  const script = [
    "exec </dev/null",
    `rm -rf -- ${unfinished}*`,
    `[ -e ${folder} ] && exit 0`,
    `mkdir -p -- ${quote(dirname(path))} || exit 1`,
    // Nobody is there to type: git and ssh must fail instead of asking.
    "export GIT_TERMINAL_PROMPT=0",
    'export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-$(git config --global core.sshCommand || echo ssh)} -o BatchMode=yes"',
    `git clone --quiet -- ${quote(remoteUrl)} ${partial} 2>&1 || { code=$?; rm -rf -- ${partial}; exit $code; }`,
    `mv -- ${partial} ${folder}`,
  ].join("\n");
  return `/bin/sh -c ${quote(script)}`;
}

function plainText(chunksBase64: readonly string[]): string {
  return Buffer.concat(chunksBase64.map((chunk) => Buffer.from(chunk, "base64")))
    .toString("utf8")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b[@-Z\\-_=>]/gu, "")
    .replaceAll("\r", "\n");
}
