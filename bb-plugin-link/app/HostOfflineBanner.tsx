import { useEffect, useRef } from "react";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { firstName, isHostOffline } from "./people";
import { useLinkState } from "./store";

export function HostOfflineBanner() {
  const composer = useComposer();
  const { threads } = useLinkState();
  const state =
    composer.scope.kind === "thread"
      ? threads.get(composer.scope.threadId)
      : undefined;
  const offline = isHostOffline(state);
  const banner = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!offline) return;
    composer.setInputLock(true);
    return () => composer.setInputLock(false);
  }, [composer, offline]);

  // The lock only stops typing. Catch a waiting draft before bb submits it.
  useEffect(() => {
    if (!offline) return;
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
  }, [offline]);

  if (!offline || !state) return null;
  return (
    <div
      ref={banner}
      data-link-host-offline=""
      role="status"
      className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"
    >
      <Icon name="CloudOff" className="size-3.5 shrink-0" aria-hidden />
      <span>
        {firstName(state.host)}&apos;s bb is offline. You can read this thread;
        sending resumes when they&apos;re back.
      </span>
    </div>
  );
}
