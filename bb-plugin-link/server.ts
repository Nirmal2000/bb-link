/** Backend entry of the Link plugin. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readDevConfig, registerDevCli } from "./src/dev/cli.ts";
import { createHubTransport } from "./src/dev/hub-transport.ts";
import { THREAD_MIGRATIONS } from "./src/state/thread-store.ts";
import { createThreadLinks } from "./src/threads.ts";
import type { LinkTransport } from "./src/transport.ts";

export type { rpcContract, Todo } from "./src/dev/example-todos.ts";

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, THREAD_MIGRATIONS);

  // The relay client takes this place; until then only the dev hub connects.
  const dev = await readDevConfig(bb);
  const hub = dev === undefined || dev === null ? null : createHubTransport(dev);
  const transport: LinkTransport = hub ?? offlineTransport();

  const links = createThreadLinks({ bb, db, transport });
  registerDevCli(bb, links, transport);
  bb.onDispose(() => links.dispose());

  bb.background.service("connection", {
    async start(signal) {
      links.start();
      if (hub !== null) await hub.run(signal);
    },
  });
}

function offlineTransport(): LinkTransport {
  const never = () => () => {};
  return {
    self: () => null,
    connected: () => false,
    isNodeOnline: () => false,
    sendFrame() {},
    onFrame: never,
    onPresence: never,
    onConnection: never,
  };
}
