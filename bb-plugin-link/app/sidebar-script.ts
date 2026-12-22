import type {
  PluginContentScriptContext,
  PluginContentScriptDisposer,
} from "@get-bb/plugin-sdk";
import { avatarImages, requestAvatarImages } from "./avatar-images";
import { firstName, isHostOffline, otherPeople } from "./people";
import { buildRowStyles } from "./row-styles";
import { getLinkState, subscribeLink } from "./store";

/**
 * Draws people and the offline look on bb's own thread rows. It only owns one
 * <style> element; React's nodes are never touched, so re-rendered, windowed
 * and collapsed rows get their look back from the browser by themselves.
 */
export function mountSidebarScript({
  signal,
  experimental_setThreadRowStatus: setRowStatus,
}: PluginContentScriptContext): PluginContentScriptDisposer {
  const style = document.createElement("style");
  style.dataset.linkSidebar = "";
  document.head.append(style);
  const withStatus = new Set<string>();

  const update = () => {
    if (signal.aborted) return;
    const { account, threads, placement } = getLinkState();
    const rows = [...threads.values()].map((state) => ({
      threadId: state.threadId,
      people: otherPeople(state.people, account?.me ?? null),
      offline: isHostOffline(state),
    }));
    if (placement === "right")
      requestAvatarImages(
        rows.flatMap((row) => row.people),
        update,
      );
    const css = buildRowStyles(rows, avatarImages, placement === "right");
    if (style.textContent !== css) style.textContent = css;

    const offline = new Set<string>();
    for (const state of threads.values()) {
      if (!isHostOffline(state)) continue;
      offline.add(state.threadId);
      if (withStatus.has(state.threadId)) continue;
      withStatus.add(state.threadId);
      setRowStatus?.(state.threadId, {
        icon: "CloudOff",
        label: `Offline: ${firstName(state.host)}'s bb`,
      });
    }
    for (const threadId of withStatus) {
      if (offline.has(threadId)) continue;
      withStatus.delete(threadId);
      setRowStatus?.(threadId, null);
    }
  };

  const unsubscribe = subscribeLink(update);
  update();
  return () => {
    unsubscribe();
    style.remove();
    for (const threadId of withStatus) setRowStatus?.(threadId, null);
    withStatus.clear();
  };
}
