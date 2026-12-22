/** Names for the bb types the plugin SDK exposes only through its methods. */
import type { BbPluginApi, experimental_PluginServerBridgeHost } from "@get-bb/plugin-sdk";

export type Sdk = BbPluginApi["sdk"];
export type Timeline = Awaited<ReturnType<Sdk["threads"]["timeline"]>>;
type TimelineRead = Extract<Timeline, { rows: unknown }>;
export type TimelineRow = TimelineRead["rows"][number];
export type PendingInteraction = Awaited<ReturnType<Sdk["threads"]["interactions"]["list"]>>[number];
export type InteractionResolution = Awaited<ReturnType<experimental_PluginServerBridgeHost["requestInteraction"]>>;
export type InteractionPayload = Parameters<experimental_PluginServerBridgeHost["requestInteraction"]>[0]["payload"];
export type ThreadDelta = Parameters<experimental_PluginServerBridgeHost["emit"]>[1][number];
export type ItemOpen = Extract<ThreadDelta, { kind: "item.open" }>;
export type ItemShape = ItemOpen["item"];
export type ItemPresentation = NonNullable<ItemOpen["presentation"]>;
