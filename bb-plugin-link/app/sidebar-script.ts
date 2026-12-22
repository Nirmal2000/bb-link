import type {
  PluginContentScriptContext,
  PluginContentScriptDisposer,
} from "@get-bb/plugin-sdk";
import { avatarImages, requestAvatarImages } from "./avatar-images";
import { otherPeople } from "./people";
import { buildRowStyles } from "./row-styles";
import { getLinkState, subscribeLink } from "./store";
import { statusLabel, troubleOf } from "./trouble";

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
  const withStatus = new Map<string, string>();

  const update = () => {
    if (signal.aborted) return;
    const { account, threads, sections, placement } = getLinkState();
    const labels = new Map<string, string>();
    for (const state of threads.values()) {
      const trouble = troubleOf(state, account);
      const label = trouble && statusLabel(trouble, state);
      if (label) labels.set(state.threadId, label);
    }
    const rows = [...threads.values()].map((state) => ({
      threadId: state.threadId,
      people: otherPeople(state.people, account?.me ?? null),
      offline: labels.has(state.threadId),
    }));
    if (placement === "right")
      requestAvatarImages(
        rows.flatMap((row) => row.people),
        update,
      );
    const css = buildRowStyles(
      rows,
      avatarImages,
      placement === "right",
      sections,
    );
    if (style.textContent !== css) style.textContent = css;

    for (const [threadId, label] of labels) {
      if (withStatus.get(threadId) === label) continue;
      withStatus.set(threadId, label);
      setRowStatus?.(threadId, { icon: "CloudOff", label });
    }
    for (const threadId of [...withStatus.keys()]) {
      if (labels.has(threadId)) continue;
      withStatus.delete(threadId);
      setRowStatus?.(threadId, null);
    }
  };

  const unsubscribe = subscribeLink(update);
  update();
  return () => {
    unsubscribe();
    style.remove();
    for (const threadId of withStatus.keys()) setRowStatus?.(threadId, null);
    withStatus.clear();
  };
}
