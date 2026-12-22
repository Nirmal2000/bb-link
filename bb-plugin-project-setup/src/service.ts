// The plugin's behaviour. server.ts exposes these functions over RPC and the
// `bb project-setup` command.
import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import type { hostContract, Inspection, PublishResult } from "./host-contract.ts";
import {
  preparePrompt,
  REMINDER,
  rulesIn,
  secretsArrivedMessage,
  setupPrompt,
  stepDoneMessage,
} from "./prompts.ts";
import type { MachineStatus, ProjectStatus } from "./rpc-contract.ts";
import { createSecretFiles } from "./secret-files.ts";
import { deriveStatus, type RunKind, type SetupStatus } from "./status.ts";
import { createStore, type MachineRecord, type Step } from "./store.ts";
import { runVerify, type VerifyOutcome } from "./verify.ts";

export type HostClient = ExperimentalHostClient<typeof hostContract>;
type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>>;
type Host = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>[number];

/** Published after every change; the app refetches on it. */
export const CHANGED = "status-changed";

const INSPECT_TIMEOUT_MS = 20_000;
const PUBLISH_TIMEOUT_MS = 12 * 60_000;
const CLONE_LIMIT_MS = 21 * 60_000;
const CLONE_POLL_MS = 3_000;

export interface SetUpOptions {
  /** Clone from here instead of the project's own git remote. */
  clone?: { gitRemoteUrl: string };
  /** For this run, on top of the ones in setup/SETUP.md. */
  rules?: string;
}

export interface CheckResult extends VerifyOutcome {
  version: string | null;
}

export type SetupService = ReturnType<typeof createSetupService>;

export function createSetupService(
  bb: BbPluginApi,
  host: HostClient,
  threadModel: () => Promise<{ providerId?: string; model?: string }>,
) {
  const store = createStore(bb);
  const secretFiles = createSecretFiles(host, checkoutPath);
  const checks = new Map<string, Promise<CheckResult>>();
  const starting = new Set<string>();
  let stopped = false;

  const keyOf = (projectId: string, hostId: string) => `${projectId} ${hostId}`;
  const changed = (projectId: string) => bb.realtime.publish(CHANGED, { projectId });

  function update(
    projectId: string,
    hostId: string,
    patch: Parameters<typeof store.update>[2],
  ): void {
    if (stopped) return;
    store.update(projectId, hostId, patch);
    changed(projectId);
  }

  async function checkoutPath(projectId: string, hostId: string): Promise<string> {
    const project = await bb.sdk.projects.get({ projectId });
    const path = sourcePath(project, hostId);
    if (path === null) throw new Error("This project is not on that machine yet");
    return path;
  }

  function inspect(hostId: string, path: string): Promise<Inspection> {
    return host.call("inspect", { path }, { hostId, timeoutMs: INSPECT_TIMEOUT_MS });
  }

  // Starting a run -----------------------------------------------------------

  /** Claims the project and machine, then does the slow part in the background. */
  function begin(
    projectId: string,
    hostId: string,
    kind: RunKind,
    note: string,
    work: () => Promise<void>,
  ): void {
    const key = keyOf(projectId, hostId);
    starting.add(key);
    store.clearSteps(projectId, hostId);
    update(projectId, hostId, {
      state: "running",
      kind,
      threadId: null,
      note,
      failure: null,
      lastCheck: null,
      reminded: false,
    });
    void work()
      .catch((error: unknown) => {
        if (stopped) return;
        update(projectId, hostId, {
          state: "failed",
          note: null,
          failure: errorText(error),
        });
      })
      .finally(() => starting.delete(key));
  }

  /** True when an agent already works on this project and machine. */
  async function alreadyRunning(projectId: string, hostId: string): Promise<boolean> {
    if (starting.has(keyOf(projectId, hostId))) return true;
    const record = store.get(projectId, hostId);
    if (record.state !== "running" || record.threadId === null) return false;
    const thread = await bb.sdk.threads
      .get({ threadId: record.threadId })
      .catch(() => null);
    return thread !== null && thread.archivedAt === null && thread.status !== "error";
  }

  async function requireOnline(hostId: string): Promise<void> {
    const machine = await bb.sdk.hosts.get({ hostId });
    if (machine.status !== "connected") {
      throw new Error(`${machine.name} is not connected`);
    }
  }

  async function spawn(
    project: Project,
    hostId: string,
    kind: RunKind,
    prompt: string,
  ): Promise<void> {
    const thread = await bb.sdk.threads.spawn({
      projectId: project.id,
      title: kind === "prepare" ? `Prepare ${project.name}` : `Set up ${project.name}`,
      prompt,
      environment: {
        type: "host",
        hostId,
        workspace: { type: "unmanaged", path: null },
      },
      // Full access: the agent installs tools without asking.
      permissionMode: "full",
      pluginMetadata: { kind, hostId },
      ...(await threadModel()),
    });
    update(project.id, hostId, { threadId: thread.id, note: null });
  }

  async function prepareProject(
    projectId: string,
    hostId: string,
    rules?: string,
  ): Promise<void> {
    if (await alreadyRunning(projectId, hostId)) return;
    const project = await bb.sdk.projects.get({ projectId });
    if (sourcePath(project, hostId) === null) {
      throw new Error("Prepare a project on a machine that already has it");
    }
    await requireOnline(hostId);
    begin(projectId, hostId, "prepare", "Starting", () =>
      spawn(project, hostId, "prepare", preparePrompt(project.name, rules ?? null)),
    );
  }

  async function setUpMachine(
    projectId: string,
    hostId: string,
    options: SetUpOptions = {},
  ): Promise<void> {
    if (await alreadyRunning(projectId, hostId)) return;
    const project = await bb.sdk.projects.get({ projectId });
    const present = sourcePath(project, hostId);
    const remoteUrl = options.clone?.gitRemoteUrl ?? project.gitRemoteUrl;
    if (present === null && remoteUrl === null) {
      throw new Error("This project has no git remote to clone from");
    }
    await requireOnline(hostId);
    const { lastCheck } = store.get(projectId, hostId);
    const note = present === null ? "Cloning" : "Starting";
    begin(projectId, hostId, "setup", note, async () => {
      const path = present ?? (await cloneOnto(project, hostId, remoteUrl!));
      const { hasBbEnvSetup } = await inspect(hostId, path);
      if (present === null && hasBbEnvSetup) await detachSource(projectId, hostId);
      // In the prompt, so that an agent cannot start before it has read them.
      const { text } = await host.call("notes", { path }, { hostId, timeoutMs: 130_000 });
      const rules = [rulesIn(text), options.rules].filter((part) => part != null).join("\n\n");
      const prompt = setupPrompt({
        rules: rules === "" ? null : rules,
        projectName: project.name,
        cloned: present === null,
        hasBbEnvSetup,
        lastOutput: lastCheck?.passed === false ? lastCheck.output : null,
      });
      await spawn(project, hostId, "setup", prompt);
    });
  }

  /** Clones through bb. A slow clone outlives the SDK's own request timeout. */
  async function cloneOnto(
    project: Project,
    hostId: string,
    remoteUrl: string,
  ): Promise<string> {
    const deadline = Date.now() + CLONE_LIMIT_MS;
    try {
      const source = await bb.sdk.projects.sources.add({
        projectId: project.id,
        hostId,
        type: "clone",
        remoteUrl,
      });
      return source.path;
    } catch (error) {
      if (typeof (error as { status?: unknown }).status === "number") {
        throw new Error(
          withoutPassword(`Could not clone ${remoteUrl}: ${errorText(error)}`),
        );
      }
    }
    while (!stopped && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CLONE_POLL_MS));
      const path = sourcePath(
        await bb.sdk.projects.get({ projectId: project.id }),
        hostId,
      );
      if (path !== null) return path;
    }
    throw new Error("The clone did not finish within 20 minutes");
  }

  /**
   * bb runs .bb-env-setup.sh before the first thread in a checkout it cloned,
   * and a failing script keeps that thread from starting. The agent has to be
   * able to start there to repair it, so register the folder as an ordinary
   * one. Returns false when it is the project's only source, which bb keeps.
   */
  async function detachSource(projectId: string, hostId: string): Promise<boolean> {
    const project = await bb.sdk.projects.get({ projectId });
    const source = project.sources.find((candidate) => candidate.hostId === hostId);
    if (source === undefined || project.sources.length < 2) return false;
    await bb.sdk.projects.sources.delete({ projectId, sourceId: source.id });
    const added = await bb.sdk.projects.sources.add({
      projectId,
      hostId,
      type: "local_path",
      path: source.path,
    });
    if (source.isDefault) {
      await bb.sdk.projects.sources.update({
        projectId,
        sourceId: added.id,
        type: "local_path",
        isDefault: true,
      });
    }
    return true;
  }

  // Checking -----------------------------------------------------------------

  /**
   * Runs setup/verify.sh and records the result. Concurrent calls share one
   * run. A failure leaves a running agent's status alone.
   */
  function check(projectId: string, hostId: string): Promise<CheckResult> {
    const key = keyOf(projectId, hostId);
    const active = checks.get(key);
    if (active !== undefined) return active;
    const run = runCheck(projectId, hostId)
      .catch((error: unknown) => {
        // verify.sh could not even be started, so there is no output to show.
        if (!stopped && store.get(projectId, hostId).state !== "running") {
          update(projectId, hostId, {
            state: "failed",
            lastCheck: null,
            failure: errorText(error),
          });
        }
        throw error;
      })
      .finally(() => {
        checks.delete(key);
        if (!stopped) changed(projectId);
      });
    checks.set(key, run);
    changed(projectId);
    return run;
  }

  async function runCheck(projectId: string, hostId: string): Promise<CheckResult> {
    const path = await checkoutPath(projectId, hostId);
    const before = await inspect(hostId, path);
    if (!before.prepared) {
      throw new Error("This checkout has no setup/setup.sh and setup/verify.sh");
    }
    const outcome = await runVerify(bb, { projectId, hostId, path });
    const { text: output } = await host.call(
      "redact",
      { path, text: outcome.output },
      { hostId },
    );
    const after = await inspect(hostId, path);
    const moved = after.version !== before.version;
    const passed = outcome.passed && !moved;
    const lastCheck = {
      at: Date.now(),
      passed,
      exitCode: outcome.exitCode,
      output: moved ? `${output}\nsetup/ changed while verify.sh was running.` : output,
    };
    if (passed) {
      store.clearSteps(projectId, hostId);
      update(projectId, hostId, {
        state: "ready",
        note: null,
        failure: null,
        lastCheck,
        verifiedVersion: after.version,
        verifiedAt: lastCheck.at,
      });
    } else if (store.get(projectId, hostId).state === "running") {
      update(projectId, hostId, { lastCheck });
    } else {
      update(projectId, hostId, {
        state: "failed",
        lastCheck,
        failure: moved
          ? "setup/ changed while verify.sh was running"
          : outcome.exitCode === null
            ? "setup/verify.sh did not finish"
            : `setup/verify.sh exited with code ${outcome.exitCode}`,
      });
    }
    return { ...lastCheck, version: after.version };
  }

  /** Whether a checkout, such as a worktree, still matches what was verified. */
  async function checkoutStatus(
    projectId: string,
    hostId: string,
    path: string,
  ): Promise<{
    status: SetupStatus;
    version: string | null;
    verifiedVersion: string | null;
  }> {
    const record = store.get(projectId, hostId);
    const { version } = await inspect(hostId, path);
    return {
      status: deriveStatus({
        ...record,
        currentVersion: version ?? "none",
        steps: store.steps(projectId, hostId),
      }),
      version,
      verifiedVersion: record.verifiedVersion,
    };
  }

  // Status -------------------------------------------------------------------

  async function machineStatus(project: Project, machine: Host): Promise<MachineStatus> {
    const record = store.get(project.id, machine.id);
    const path = sourcePath(project, machine.id);
    const online = machine.status === "connected";
    const inspection =
      path !== null && online ? await inspect(machine.id, path).catch(() => null) : null;
    const steps = store.steps(project.id, machine.id);
    const removed = path === null && record.state !== "running";
    return {
      hostId: machine.id,
      hostName: machine.name,
      online,
      path,
      prepared: inspection?.prepared ?? null,
      status:
        removed && record.state === "ready"
          ? "not set up"
          : deriveStatus({
              ...record,
              currentVersion: inspection === null ? null : (inspection.version ?? "none"),
              steps,
            }),
      kind: record.kind,
      note: record.note,
      failure: record.failure,
      threadId: record.threadId,
      steps: record.state === "running" ? steps.map(publicStep) : [],
      verifiedVersion: record.verifiedVersion,
      verifiedAt: record.verifiedAt,
      currentVersion: inspection?.version ?? null,
      checking: checks.has(keyOf(project.id, machine.id)),
      lastCheck: record.lastCheck,
    };
  }

  async function projectStatus(project: Project, machines: Host[]): Promise<ProjectStatus> {
    return {
      projectId: project.id,
      name: project.name,
      gitRemoteUrl:
        project.gitRemoteUrl === null ? null : withoutPassword(project.gitRemoteUrl),
      machines: await Promise.all(
        machines.map((machine) => machineStatus(project, machine)),
      ),
    };
  }

  async function getStatus(projectId: string): Promise<ProjectStatus> {
    const [project, machines] = await Promise.all([
      bb.sdk.projects.get({ projectId }),
      bb.sdk.hosts.list(),
    ]);
    return projectStatus(project, machines);
  }

  async function listStatuses(): Promise<ProjectStatus[]> {
    const [projects, machines] = await Promise.all([
      bb.sdk.projects.list(),
      bb.sdk.hosts.list(),
    ]);
    return Promise.all(projects.map((project) => projectStatus(project, machines)));
  }

  // Reports from the agent ----------------------------------------------------

  /** The project and machine an agent's thread is setting up. */
  function runOf(threadId: string | undefined): MachineRecord | null {
    return threadId === undefined ? null : store.byThread(threadId);
  }

  function progress(record: MachineRecord, note: string): void {
    update(record.projectId, record.hostId, { state: "running", note, failure: null });
  }

  function block(
    record: MachineRecord,
    step: { title: string; instructions: string; check: string | null },
  ): Step {
    return openStep(record, { ...step, kind: "person", secretPath: null });
  }

  function missingSecret(record: MachineRecord, path: string): Step {
    return openStep(record, {
      kind: "secret",
      title: path,
      instructions: "Put this file in the project's folder on this machine.",
      check: null,
      secretPath: path,
    });
  }

  function openStep(
    record: MachineRecord,
    step: Omit<Step, "id" | "projectId" | "hostId" | "state" | "createdAt">,
  ): Step {
    const { projectId, hostId } = record;
    const opened = store.openStep({ ...step, projectId, hostId });
    update(projectId, hostId, { state: "running", failure: null, reminded: false });
    return opened;
  }

  function clearStep(record: MachineRecord, stepId: string): void {
    const step = store.step(stepId);
    if (step?.projectId !== record.projectId || step.hostId !== record.hostId) {
      throw new Error(`There is no step ${stepId} in this setup`);
    }
    store.setStepState(stepId, "cleared");
    changed(record.projectId);
  }

  function failed(record: MachineRecord, reason: string): void {
    update(record.projectId, record.hostId, {
      state: "failed",
      note: null,
      failure: reason,
    });
  }

  async function publish(
    projectId: string,
    hostId: string,
    message: string,
  ): Promise<PublishResult> {
    const path = await checkoutPath(projectId, hostId);
    const result = await host.call(
      "publish",
      { path, message },
      { hostId, timeoutMs: PUBLISH_TIMEOUT_MS },
    );
    changed(projectId);
    return result;
  }

  async function notes(projectId: string, hostId: string) {
    const path = await checkoutPath(projectId, hostId);
    return host.call("notes", { path }, { hostId, timeoutMs: 130_000 });
  }

  /** The person pressed "I've done this". */
  async function stepDone(stepId: string): Promise<void> {
    const step = store.step(stepId);
    if (step === null || step.state === "cleared") return;
    const { threadId } = store.get(step.projectId, step.hostId);
    if (threadId === null) throw new Error("The setup thread no longer exists");
    await tell(threadId, stepDoneMessage(step));
    store.setStepState(stepId, "claimed");
    changed(step.projectId);
  }

  async function tell(threadId: string, text: string): Promise<void> {
    await bb.sdk.threads.send({
      threadId,
      mode: "auto",
      input: [{ type: "text", text, mentions: [] }],
    });
  }

  // Secret files ---------------------------------------------------------------

  /** Files agents reported missing that nobody has delivered yet. */
  function secretRequests(projectId: string, hostId: string): string[] {
    return store
      .steps(projectId, hostId)
      .flatMap((step) => (step.secretPath === null ? [] : [step.secretPath]));
  }

  /** Writes the files, clears the requests they answer, and wakes the agent. */
  async function unpackSecrets(projectId: string, hostId: string, bundle: Uint8Array) {
    const files = await secretFiles.unpack(projectId, hostId, bundle);
    const present = new Set(files.map((file) => file.path));
    const answered = store
      .steps(projectId, hostId)
      .filter((step) => step.secretPath !== null && present.has(step.secretPath));
    for (const step of answered) store.setStepState(step.id, "cleared");
    changed(projectId);
    const { state, threadId } = store.get(projectId, hostId);
    const left = store.steps(projectId, hostId).filter((step) => step.state === "open");
    // Another kind of step may only repeat the missing files, so it does not
    // hold the message back.
    const waiting = left.some((step) => step.secretPath !== null);
    if (answered.length > 0 && !waiting && state === "running" && threadId !== null) {
      await tell(threadId, secretsArrivedMessage(answered.map((step) => step.title), left));
    }
    return files;
  }

  // Thread events --------------------------------------------------------------

  async function onThreadIdle(threadId: string): Promise<void> {
    const record = store.byThread(threadId);
    if (record?.state !== "running" || checks.has(keyOf(record.projectId, record.hostId))) {
      return;
    }
    const steps = store.steps(record.projectId, record.hostId);
    if (steps.some((step) => step.state === "open")) return;
    const [lastTurn] = await bb.sdk.threads.events.list({
      threadId,
      types: ["turn/completed"],
      order: "desc",
      limit: 1,
    });
    if (lastTurn?.type === "turn/completed" && lastTurn.data.status === "interrupted") {
      // A person stopped it. A reminder would start it again.
      failed(record, "The setup thread was stopped");
      return;
    }
    if (record.reminded) {
      failed(record, "The agent stopped without a result");
      return;
    }
    update(record.projectId, record.hostId, { reminded: true });
    await tell(threadId, REMINDER);
  }

  async function onThreadFailed(
    threadId: string,
    provisioning: boolean,
    error: string | null,
  ): Promise<void> {
    const record = store.byThread(threadId);
    if (record?.state !== "running") return;
    const { projectId, hostId, kind } = record;
    if (provisioning && kind === "setup" && !record.reminded) {
      // A checkout bb cloned earlier, with a .bb-env-setup.sh that fails.
      const path = await checkoutPath(projectId, hostId);
      const { hasBbEnvSetup } = await inspect(hostId, path);
      if (hasBbEnvSetup && (await detachSource(projectId, hostId))) {
        update(projectId, hostId, { state: "none" });
        await setUpMachine(projectId, hostId);
        update(projectId, hostId, { reminded: true });
        return;
      }
    }
    failed(record, error ?? "The setup thread failed");
  }

  function onThreadGone(threadId: string): void {
    const record = store.byThread(threadId);
    if (record?.state === "running") failed(record, "The setup thread was closed");
  }

  /** Runs whose thread ended, or never started, while the plugin was off. */
  async function reconcile(): Promise<void> {
    for (const record of store.running()) {
      if (starting.has(keyOf(record.projectId, record.hostId))) continue;
      if (record.threadId === null) {
        failed(record, "bb restarted before the setup thread started");
        continue;
      }
      const thread = await bb.sdk.threads
        .get({ threadId: record.threadId })
        .catch(() => null);
      if (thread === null || thread.archivedAt !== null) onThreadGone(record.threadId);
      else if (thread.status === "error") failed(record, "The setup thread failed");
      else if (thread.status === "idle") {
        // Its idle event fired while the plugin was off.
        await onThreadIdle(record.threadId).catch((error: unknown) =>
          bb.log.warn(`could not resume a setup run: ${errorText(error)}`),
        );
      }
    }
  }

  return {
    prepareProject,
    setUpMachine,
    recheck: check,
    getStatus,
    listStatuses,
    checkoutStatus,
    stepDone,
    runOf,
    progress,
    block,
    missingSecret,
    clearStep,
    failed,
    publish,
    notes,
    inspect: async (projectId: string, hostId: string) =>
      inspect(hostId, await checkoutPath(projectId, hostId)),
    openSteps: store.steps,
    listSecretFiles: secretFiles.list,
    hashSecretFiles: secretFiles.hash,
    packSecretFiles: secretFiles.pack,
    unpackSecretFiles: unpackSecrets,
    secretRequests,
    onThreadIdle,
    onThreadFailed,
    onThreadGone,
    reconcile,
    forgetHost: store.forgetHost,
    dispose() {
      stopped = true;
    },
  };
}

function sourcePath(project: Project, hostId: string): string | null {
  return project.sources.find((source) => source.hostId === hostId)?.path ?? null;
}

function publicStep(step: Step): MachineStatus["steps"][number] {
  const { id, kind, title, instructions, check, secretPath, state } = step;
  return {
    id,
    kind,
    title,
    instructions,
    check,
    secretPath,
    state: state === "claimed" ? "claimed" : "open",
  };
}

/** A remote URL can carry a token; never show or store it. */
function withoutPassword(url: string): string {
  return url.replace(/(\w+:\/\/)[^/@\s]*@/gu, "$1");
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
