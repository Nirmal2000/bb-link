import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerFixtureRpc } from "./src/rpc-fixture";

export default async function plugin(bb: BbPluginApi) {
  bb.settings.define({
    sidebarPeople: {
      type: "select",
      label: "People in the sidebar",
      description:
        "Under the title needs Organize → Rows → Metadata turned on in the sidebar.",
      options: ["right", "line"],
      experimental_optionLabels: {
        right: "Right of the thread",
        line: "Under the title",
      },
      default: "right",
    },
  });
  if (process.env.LINK_FIXTURES === "1") {
    registerFixtureRpc(bb);
    return;
  }
}
