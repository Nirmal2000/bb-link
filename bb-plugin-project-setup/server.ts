// Project Setup, server part. Behaviour: src/service.ts. Files on a machine:
// host.ts. README.md documents the repo convention and the functions other
// plugins call.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { registerCli } from "./src/cli.ts";
import { hostContract } from "./src/host-contract.ts";
import { rpcContract } from "./src/rpc-contract.ts";
import { createSetupService } from "./src/service.ts";

/** Plugins that may read or write secret files. */
const SECRET_CALLERS = new Set(["link"]);

type Caller = { kind: "plugin"; pluginId: string } | { kind: string };

function requireSecretCaller(caller: Caller): void {
  if ("pluginId" in caller && SECRET_CALLERS.has(caller.pluginId)) return;
  throw new experimental_PluginRpcRefusal({
    code: "forbidden",
    message: "Only the sharing plugin can use secret files",
  });
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    providerId: {
      type: "string",
      label: "Agent for setup threads",
      description: "Provider id, such as claude-code. Empty: the project's default.",
      default: "",
    },
    model: {
      type: "string",
      label: "Model for setup threads",
      description: "Model id. Empty: the project's default.",
      default: "",
    },
  });
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const service = createSetupService(bb, host, async () => {
    const { providerId, model } = await settings.get();
    return {
      ...(providerId === "" ? {} : { providerId }),
      ...(model === "" ? {} : { model }),
    };
  });
  const started = { started: true } as const;

  bb.rpc.register(rpcContract, {
    "v1.listStatuses": async () => ({ projects: await service.listStatuses() }),
    "v1.getStatus": ({ projectId }) => service.getStatus(projectId),
    "v1.checkoutStatus": ({ projectId, hostId, path }) =>
      service.checkoutStatus(projectId, hostId, path),
    "v1.prepareProject": async ({ projectId, hostId, rules }) => {
      await service.prepareProject(projectId, hostId, rules);
      return started;
    },
    "v1.setUpMachine": async ({ projectId, hostId, clone, rules }) => {
      await service.setUpMachine(
        projectId,
        hostId,
        { ...(clone === undefined ? {} : { clone }), ...(rules === undefined ? {} : { rules }) },
      );
      return started;
    },
    "v1.recheck": async ({ projectId, hostId }) => {
      const { prepared } = await service.inspect(projectId, hostId);
      if (!prepared) throw new Error("This project has not been prepared yet");
      service.recheck(projectId, hostId).catch((error: unknown) => {
        bb.log.warn(`re-check failed: ${String(error)}`);
      });
      return started;
    },
    "v1.stepDone": async ({ stepId }) => {
      await service.stepDone(stepId);
      return { ok: true } as const;
    },

    "v1.secrets.list": ({ projectId, hostId }, { experimental_caller }) => {
      requireSecretCaller(experimental_caller);
      return service.listSecretFiles(projectId, hostId);
    },
    "v1.secrets.hash": async ({ projectId, hostId }, { experimental_caller }) => {
      requireSecretCaller(experimental_caller);
      return { hash: await service.hashSecretFiles(projectId, hostId) };
    },
    "v1.secrets.requests": async ({ projectId }, { experimental_caller }) => {
      requireSecretCaller(experimental_caller);
      const machines = await bb.sdk.hosts.list();
      return {
        requests: machines.flatMap(({ id: hostId }) =>
          service.secretRequests(projectId, hostId).map((path) => ({ hostId, path })),
        ),
      };
    },
    "v1.secrets.pack": async (
      { projectId, hostId, paths },
      { experimental_caller },
    ) => {
      requireSecretCaller(experimental_caller);
      const { bundle, hash } = await service.packSecretFiles(projectId, hostId, paths);
      return { bundleBase64: Buffer.from(bundle).toString("base64"), hash };
    },
    "v1.secrets.unpack": async (
      { projectId, hostId, bundleBase64 },
      { experimental_caller },
    ) => {
      requireSecretCaller(experimental_caller);
      const bundle = Buffer.from(bundleBase64, "base64");
      return { files: await service.unpackSecretFiles(projectId, hostId, bundle) };
    },
  });

  registerCli(bb, service);

  bb.events.on("thread.idle", ({ thread }) => service.onThreadIdle(thread.id));
  bb.events.on("thread.failed", ({ thread, error }) =>
    service.onThreadFailed(thread.id, thread.runtime.failure === "provisioning", error),
  );
  bb.events.on("thread.archived", ({ thread }) => service.onThreadGone(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => service.onThreadGone(thread.id));
  bb.events.on("experimental_host.deleted", ({ host: machine }) =>
    service.forgetHost(machine.id),
  );
  bb.background.service("reconcile", { start: () => service.reconcile() });
  bb.onDispose(() => service.dispose());
}
