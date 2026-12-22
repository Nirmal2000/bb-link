import { useEffect, useRef } from "react";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { firstName } from "./people";
import { useLinkState } from "./store";
import { bannerText, troubleOf } from "./trouble";

/** Says why a shared thread cannot be written to, and stops sending while that lasts. */
export function ReadOnlyBanner() {
  const composer = useComposer();
  const { threads, account } = useLinkState();
  const state =
    composer.scope.kind === "thread"
      ? threads.get(composer.scope.threadId)
      : undefined;
  const trouble = troubleOf(state, account);
  const readOnly = trouble !== null;
  const banner = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!readOnly) return;
    composer.setInputLock(true);
    return () => composer.setInputLock(false);
  }, [composer, readOnly]);

  // The lock only stops typing. Catch a waiting draft before bb submits it.
  useEffect(() => {
    if (!readOnly) return;
    const shell = banner.current?.closest("[data-promptbox-shell]");
    if (!shell) return;
    const inBox = (event: Event) =>
      event.target instanceof Element &&
      shell.contains(event.target) &&
      event.target.closest("[data-promptbox]") !== null;
    const stop = (event: Event) => {
      if (!inBox(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const stopSendKeys = (event: KeyboardEvent) => {
      const editor =
        event.target instanceof HTMLElement &&
        event.target.closest(".ProseMirror") !== null;
      if (event.key === "Enter" && editor) stop(event);
    };
    window.addEventListener("submit", stop, true);
    window.addEventListener("keydown", stopSendKeys, true);
    return () => {
      window.removeEventListener("submit", stop, true);
      window.removeEventListener("keydown", stopSendKeys, true);
    };
  }, [readOnly]);

  if (trouble === null || !state) return null;
  return (
    <div
      ref={banner}
      data-link-read-only=""
      role="status"
      className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"
    >
      <Icon
        name={trouble === "copying" ? "Spinner" : "CloudOff"}
        className="size-3.5 shrink-0" aria-hidden />
      <span>{bannerText(trouble, firstName(state.host))}</span>
    </div>
  );
}
