/** The setup plugin's functions this one uses (`bb-plugin-project-setup/README.md`). Bundles are plaintext: never log one. */
import { z } from "zod";
import { experimental_BbHttpError as BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";

const machineSchema = z.object({
  hostId: z.string(),
  status: z.enum(["not set up", "setting up", "needs you", "ready", "failed", "setup changed"]),
  prepared: z.boolean().nullable(),
  note: z.string().nullable(),
  failure: z.string().nullable(),
  steps: z.array(z.object({ kind: z.enum(["person", "secret"]), title: z.string(), state: z.enum(["open", "claimed"]) })),
});
export type SetupStatus = z.infer<typeof machineSchema>;

/** The setup plugin is not there. */
export class SetupMissing extends Error {
  override readonly name = "SetupMissing";
  constructor() {
    super("Install the Project Setup plugin");
  }
}

/** A project on one machine. */
export interface SetupTarget {
  projectId: string;
  hostId: string;
}

export interface SetupPlugin {
  setUp(target: SetupTarget): Promise<void>;
  status(target: SetupTarget): Promise<SetupStatus>;
  hash(target: SetupTarget): Promise<string>;
  /** The files `setup/secrets.txt` lists, or the given untracked ones. */
  pack(target: SetupTarget, paths?: string[]): Promise<{ bundle: Uint8Array; hash: string }>;
  unpack(target: SetupTarget, bundle: Uint8Array): Promise<void>;
  /** Files the setup agent reported missing. */
  missing(target: SetupTarget): Promise<string[]>;
}

export function createSetupPlugin(sdk: Pick<BbPluginApi["sdk"], "plugins">): SetupPlugin {
  async function call<T>(method: string, input: object, outputSchema: z.ZodType<T>): Promise<T> {
    try {
      return await sdk.plugins.callRpc({ pluginId: "project-setup", method, input: input as never, outputSchema });
    } catch (error) {
      if (error instanceof BbHttpError && ["plugin_not_found", "plugin_not_running"].includes(error.code ?? "")) throw new SetupMissing();
      throw error;
    }
  }
  return {
    setUp: async (target) => void (await call("v1.setUpMachine", target, z.object({ started: z.literal(true) }))),
    async status({ projectId, hostId }) {
      const { machines } = await call("v1.getStatus", { projectId }, z.object({ machines: z.array(machineSchema) }));
      const machine = machines.find((entry) => entry.hostId === hostId);
      if (machine === undefined) throw new Error("the setup plugin does not know this machine");
      return machine;
    },
    hash: async (target) => (await call("v1.secrets.hash", target, z.object({ hash: z.string() }))).hash,
    async pack(target, paths) {
      const answer = await call(
        "v1.secrets.pack",
        { ...target, ...(paths === undefined ? {} : { paths }) },
        z.object({ bundleBase64: z.string(), hash: z.string() }),
      );
      return { bundle: Buffer.from(answer.bundleBase64, "base64"), hash: answer.hash };
    },
    async unpack(target, bundle) {
      const bundleBase64 = Buffer.from(bundle.buffer, bundle.byteOffset, bundle.byteLength).toString("base64");
      await call("v1.secrets.unpack", { ...target, bundleBase64 }, z.object({ files: z.array(z.unknown()) }));
    },
    async missing({ projectId, hostId }) {
      const schema = z.object({ requests: z.array(z.object({ hostId: z.string(), path: z.string() })) });
      const { requests } = await call("v1.secrets.requests", { projectId }, schema);
      return requests.filter((request) => request.hostId === hostId).map((request) => request.path);
    },
  };
}
