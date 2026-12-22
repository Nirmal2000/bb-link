// `bb project-setup`: how the setup agent reports, and the same actions the
// page has, for a terminal.
import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import type { MachineStatus, ProjectStatus } from "./rpc-contract.ts";
import type { SetupService } from "./service.ts";
import type { MachineRecord, Step } from "./store.ts";

const json = { type: "boolean", description: "Print JSON" } as const;
const where = {
  project: { type: "string", description: "Project id; default: this thread's project" },
  machine: {
    type: "string",
    aliases: ["host"],
    description: "Machine id or name; default: this thread's machine",
  },
  json,
} as const;

interface Where {
  project?: string | undefined;
  machine?: string | undefined;
}

export function registerCli(bb: BbPluginApi, service: SetupService): void {
  const reply = (asJson: boolean, value: unknown, text: string) => ({
    exitCode: 0,
    stdout: asJson ? JSON.stringify(value) : text,
  });

  /** The setup run this thread belongs to. Only its agent may report on it. */
  function myRun(ctx: PluginCliContext): MachineRecord {
    const run = service.runOf(ctx.threadId);
    if (run === null) {
      throw new PluginCliError("this thread is not a project setup thread", {
        code: "not_a_setup_thread",
        hint: "Start one with `bb project-setup setup` or from the Project setup page.",
      });
    }
    return run;
  }

  async function machineId(idOrName: string): Promise<string> {
    const machines = await bb.sdk.hosts.list();
    const found = machines.filter(
      (machine) => machine.id === idOrName || machine.name === idOrName,
    );
    if (found.length !== 1) {
      throw new PluginCliError(
        found.length === 0
          ? `no machine is called ${idOrName}`
          : `several machines are called ${idOrName}`,
        { code: "machine_not_found", hint: "List them with `bb machine list`." },
      );
    }
    return found[0]!.id;
  }

  async function target(
    options: Where,
    ctx: PluginCliContext,
  ): Promise<{ projectId: string; hostId: string }> {
    const run = service.runOf(ctx.threadId);
    const projectId = options.project ?? run?.projectId ?? ctx.projectId;
    let hostId =
      options.machine === undefined ? run?.hostId : await machineId(options.machine);
    if (hostId === undefined && ctx.threadId !== undefined) {
      const { environmentId } = await bb.sdk.threads.get({ threadId: ctx.threadId });
      if (environmentId !== null) {
        const environment = await bb.sdk.environments.get({ environmentId });
        hostId = environment.hostId ?? undefined;
      }
    }
    if (projectId === undefined || hostId === undefined) {
      throw new PluginCliError("name the project and the machine", {
        code: "target_missing",
        hint: "Add --project <id> --machine <id or name>.",
      });
    }
    return { projectId, hostId };
  }

  async function check(options: Where & { json: boolean }, ctx: PluginCliContext) {
    const { projectId, hostId } = await target(options, ctx);
    const result = await service.recheck(projectId, hostId);
    const text = result.passed
      ? `Ready. Verified setup version ${result.version}.`
      : `${result.output}\n\nNot ready: setup/verify.sh ${
          result.exitCode === null ? "did not finish" : `exited with code ${result.exitCode}`
        }.`;
    return { ...reply(options.json, result, text), exitCode: result.passed ? 0 : 1 };
  }

  bb.cli.register(
    defineCli({
      name: "project-setup",
      summary: "Make a project work on a machine: prepare, set up, check, report",
      commands: {
        status: cliCommand({
          summary: "Show setup status per project and machine",
          options: { project: where.project, json },
          async run({ options }, ctx) {
            const id = options.project ?? ctx.projectId;
            const project =
              id === undefined ? null : await service.getStatus(id).catch(() => null);
            if (project === null && options.project !== undefined) {
              throw new PluginCliError(`there is no project ${options.project}`, {
                code: "project_not_found",
              });
            }
            const projects = project === null ? await service.listStatuses() : [project];
            return reply(options.json, projects, projects.map(describe).join("\n\n"));
          },
        }),
        prepare: cliCommand({
          summary: "Start an agent that writes setup/ where the project works",
          options: {
            ...where,
            rules: {
              type: "string",
              description: "What the agent must keep to; it also goes into setup/SETUP.md for every machine",
            },
          },
          async run({ options }, ctx) {
            const { projectId, hostId } = await target(options, ctx);
            await service.prepareProject(projectId, hostId, options.rules);
            return reply(options.json, { started: true }, "Started.");
          },
        }),
        setup: cliCommand({
          summary: "Start an agent that makes the project work on a machine",
          options: {
            ...where,
            "clone-from": {
              type: "string",
              description: "Git URL to clone when the project is not on the machine yet",
            },
            rules: {
              type: "string",
              description: "What the agent must keep to in this run, besides the rules in setup/SETUP.md",
            },
          },
          async run({ options }, ctx) {
            const { projectId, hostId } = await target(options, ctx);
            const url = options["clone-from"];
            await service.setUpMachine(projectId, hostId, {
              ...(url === undefined ? {} : { clone: { gitRemoteUrl: url } }),
              ...(options.rules === undefined ? {} : { rules: options.rules }),
            });
            return reply(options.json, { started: true }, "Started.");
          },
        }),
        recheck: cliCommand({
          summary: "Run setup/verify.sh on a machine and record the result",
          options: where,
          run: ({ options }, ctx) => check(options, ctx),
        }),
        done: cliCommand({
          summary: "Say that you did a step a setup agent is waiting for",
          positionals: [{ name: "step", description: "Step id", required: true }],
          options: { json },
          async run({ options, positionals }) {
            await service.stepDone(positionals.step);
            return reply(options.json, { ok: true }, "Told the agent.");
          },
        }),

        // Reports from the setup agent.
        notes: cliCommand({
          summary: "Print setup/SETUP.md from the default branch",
          options: where,
          async run({ options }, ctx) {
            const { projectId, hostId } = await target(options, ctx);
            const found = await service.notes(projectId, hostId);
            const stale =
              found.fetched || found.source.startsWith("this")
                ? ""
                : " (could not fetch; this may be old)";
            return reply(
              options.json,
              found,
              found.text === null
                ? `${found.source} has no setup/SETUP.md${stale}`
                : `# From ${found.source}${stale}\n\n${found.text}`,
            );
          },
        }),
        progress: cliCommand({
          summary: "Setup agent: say what you are doing now",
          positionals: [
            { name: "text", description: "A few words", required: true, variadic: true },
          ],
          options: { json },
          run({ options, positionals }, ctx) {
            const words = [positionals.text].flat().join(" ").slice(0, 200);
            service.progress(myRun(ctx), words);
            return reply(options.json, { ok: true }, "Noted.");
          },
        }),
        block: cliCommand({
          summary: "Setup agent: report a step only a person can do",
          options: {
            title: { type: "string", required: true, description: "Short name of the step" },
            do: {
              type: "string",
              required: true,
              description: "Exactly what the person must do",
            },
            check: {
              type: "string",
              description: "Command that succeeds once the step is done",
            },
            json,
          },
          run({ options }, ctx) {
            const step = service.block(myRun(ctx), {
              title: options.title.slice(0, 200),
              instructions: options.do.slice(0, 4000),
              check: options.check?.slice(0, 1000) ?? null,
            });
            return reply(options.json, step, waiting(step));
          },
        }),
        "missing-secret": cliCommand({
          summary: "Setup agent: report a secret file this machine does not have",
          positionals: [
            { name: "path", description: "Path from the repo root", required: true },
          ],
          options: { json },
          run({ options, positionals }, ctx) {
            const step = service.missingSecret(
              myRun(ctx),
              positionals.path.replace(/^\.?\//u, "").slice(0, 1000),
            );
            return reply(options.json, step, waiting(step));
          },
        }),
        clear: cliCommand({
          summary: "Setup agent: a reported step is done and checked",
          positionals: [{ name: "step", description: "Step id", required: true }],
          options: { json },
          run({ options, positionals }, ctx) {
            service.clearStep(myRun(ctx), positionals.step);
            return reply(options.json, { ok: true }, "Cleared.");
          },
        }),
        publish: cliCommand({
          summary: "Commit setup/ and push it, and nothing else, to the default branch",
          options: {
            message: {
              type: "string",
              required: true,
              aliases: ["m"],
              description: "Commit message",
            },
            ...where,
          },
          async run({ options }, ctx) {
            const { projectId, hostId } = await target(options, ctx);
            const result = await service.publish(projectId, hostId, options.message);
            const headline = {
              pushed: `Pushed ${result.commit?.slice(0, 10)} to ${result.defaultBranch}: ${result.files.join(", ")}.`,
              local: "NOT pushed.",
              nothing: "Nothing was pushed.",
              failed: "Failed; nothing was pushed or committed.",
            }[result.outcome];
            return {
              ...reply(options.json, result, `${headline} ${result.detail}`),
              exitCode: result.outcome === "failed" ? 1 : 0,
            };
          },
        }),
        ready: cliCommand({
          summary: "Setup agent: run setup/verify.sh and mark this machine ready",
          description:
            "Runs the whole verification, so allow it as much time as verify.sh takes.",
          options: { json },
          async run({ options }, ctx) {
            const { projectId, hostId } = myRun(ctx);
            const { dirty } = await service.inspect(projectId, hostId);
            if (dirty) {
              throw new PluginCliError("setup/ has uncommitted changes", {
                code: "setup_not_committed",
                hint: 'Run `bb project-setup publish --message "..."` first.',
              });
            }
            return check({ ...options, project: projectId }, ctx);
          },
        }),
        failed: cliCommand({
          summary: "Setup agent: give up, with the reason",
          options: {
            reason: { type: "string", required: true, description: "Why it cannot work" },
            json,
          },
          run({ options }, ctx) {
            service.failed(myRun(ctx), options.reason.slice(0, 1000));
            return reply(options.json, { ok: true }, "Recorded.");
          },
        }),

        "secrets list": cliCommand({
          summary: "Show which files setup/secrets.txt finds here (paths, not contents)",
          options: where,
          async run({ options }, ctx) {
            const { projectId, hostId } = await target(options, ctx);
            const found = await service.listSecretFiles(projectId, hostId);
            const lines = [
              ...found.files.map((file) => `present  ${file.path}`),
              ...found.missing.map((pattern) => `missing  ${pattern}`),
              ...found.tracked.map((pattern) => `in git   ${pattern}  (not a secret)`),
              ...found.skipped.map((file) => `skipped  ${file.path}  (${file.reason})`),
            ];
            return reply(
              options.json,
              found,
              lines.join("\n") || "setup/secrets.txt is empty or missing",
            );
          },
        }),
        "secrets copy": cliCommand({
          summary: "Copy the secret files from one checkout to another in this bb",
          description: "Prints paths only. The files pass through the bb server's memory.",
          options: {
            "from-project": { type: "string", description: "Default: the same project" },
            "from-machine": { type: "string", required: true, description: "Machine id or name" },
            ...where,
          },
          async run({ options }, ctx) {
            const to = await target(options, ctx);
            const packed = await service.packSecretFiles(
              options["from-project"] ?? to.projectId,
              await machineId(options["from-machine"]),
            );
            const files = await service.unpackSecretFiles(
              to.projectId,
              to.hostId,
              packed.bundle,
            );
            return reply(
              options.json,
              { hash: packed.hash, files },
              files.map((file) => `${file.action}  ${file.path}`).join("\n") || "No files.",
            );
          },
        }),
      },
    }),
  );
}

function waiting(step: Step): string {
  return `Recorded as ${step.id}. If nothing else can be done without it, end your turn now; you get a message when it is done.`;
}

function describe(project: ProjectStatus): string {
  return [
    `${project.name}  ${project.projectId}`,
    ...project.machines.map(describeMachine),
  ].join("\n");
}

function describeMachine(machine: MachineStatus): string {
  const about = [
    machine.checking ? "checking" : null,
    machine.online ? null : "offline",
    machine.note,
    machine.failure,
    machine.verifiedVersion === null
      ? null
      : `verified ${machine.verifiedVersion.slice(0, 10)}`,
    machine.threadId,
  ].filter((part) => part !== null);
  const suffix = about.length === 0 ? "" : `  (${about.join("; ")})`;
  return [
    `  ${machine.hostName}: ${machine.status}${suffix}`,
    ...machine.steps.map(
      (step) =>
        `    ${step.state === "claimed" ? "[x]" : "[ ]"} ${step.id} ${step.kind === "secret" ? "Missing secret file: " : ""}${step.title}: ${step.instructions}`,
    ),
  ].join("\n");
}
