/** Backend entry of the Link plugin. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerLinkCli } from "./src/control/cli.ts";
import { createControl } from "./src/control/index.ts";
import { registerLinkRpc } from "./src/control/rpc.ts";
import { registerFixtureRpc } from "./src/rpc-fixture.ts";

export default async function plugin(bb: BbPluginApi) {
  bb.settings.define({
    sidebarPeople: {
      type: "select",
      label: "People in the sidebar",
      description: "Under the title needs Organize → Rows → Metadata turned on in the sidebar.",
      options: ["right", "line"],
      experimental_optionLabels: { right: "Right of the thread", line: "Under the title" },
      default: "right",
    },
  });
  // UI development only: canned data instead of the real backend.
  if (process.env.LINK_FIXTURES === "1") {
    registerFixtureRpc(bb);
    return;
  }

  const control = await createControl(bb);
  registerLinkRpc(bb, control);
  registerLinkCli(bb, control);
  bb.background.service("connection", { start: (signal) => control.run(signal) });
  bb.onDispose(() => control.dispose());
}
