import { useEffect, useState } from "react";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { PEOPLE_LIST_CARD_CLASS, PeopleList } from "./PeopleList";
import {
  contains,
  picturesAt,
  picturesBox,
  picturesOnTop,
  picturesReach,
  rowLinkOf,
  ROW_LINK,
  type Box,
} from "./row-pictures";
import { useLinkState } from "./store";

const OPEN_MS = 300;
const FOCUS_OPEN_MS = 600;
const CLOSE_MS = 200;
const FOLLOW_MS = 100;
const CARD = "[data-link-people-card]";

interface OpenCard {
  link: Element;
  threadId: string;
  box: Box;
}

/**
 * The list that opens from the pictures on a sidebar row. Mounted once per
 * window; the row itself is only read, never changed.
 */
export function RowPeopleCard() {
  const { threads, account, placement } = useLinkState();
  const [card, setCard] = useState<OpenCard | null>(null);
  const enabled = placement === "right" && threads.size > 0;

  useEffect(() => {
    if (!enabled) return;
    return watchRows(setCard);
  }, [enabled]);

  const state = card && threads.get(card.threadId);
  if (!enabled || !card || !state) return null;
  return (
    <HoverCard key={card.threadId} open>
      <HoverCardTrigger asChild>
        <span
          aria-hidden
          className="pointer-events-none fixed"
          style={card.box}
        />
      </HoverCardTrigger>
      <HoverCardContent
        data-link-people-card=""
        side="bottom"
        align="start"
        className={PEOPLE_LIST_CARD_CLASS}
      >
        <PeopleList state={state} me={account?.me ?? null} />
      </HoverCardContent>
    </HoverCard>
  );
}

/** Turns pointer and keyboard activity on the rows into one open card. */
function watchRows(show: (card: OpenCard | null) => void): () => void {
  let open: OpenCard | null = null;
  let wanted: Element | null = null;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let followTimer: ReturnType<typeof setInterval> | undefined;
  /** Pictures that were pressed stay quiet until the pointer leaves them. */
  let pressed: Element | null = null;
  let lastKey = "";
  /** The row under the pointer. */
  let row: Element | null = null;
  /**
   * The row the pointer came onto at its pictures. They slide away from under
   * it, so their old place counts as theirs until the pointer goes elsewhere.
   */
  let enteredOn: Element | null = null;

  const picturesUnder = (event: PointerEvent): Element | null => {
    const { target, clientX: x, clientY: y } = event;
    const link = rowLinkOf(target);
    if (link !== row) {
      row = link;
      const rest = link && picturesBox(link, true);
      enteredOn = rest && contains(rest, x, y) ? link : null;
    }
    if (enteredOn) {
      const reach = picturesReach(enteredOn);
      if (reach && contains(reach, x, y)) return enteredOn;
      enteredOn = null;
    }
    return picturesAt(target, x, y);
  };

  const forget = () => {
    clearTimeout(openTimer);
    wanted = null;
  };
  const stay = () => {
    clearTimeout(closeTimer);
    closeTimer = undefined;
  };
  const close = () => {
    forget();
    stay();
    clearInterval(followTimer);
    if (!open) return;
    open = null;
    show(null);
  };
  const closeSoon = () => {
    if (open) closeTimer ??= setTimeout(close, CLOSE_MS);
  };
  const follow = () => {
    if (!open) return;
    const box = picturesBox(open.link);
    if (
      !box ||
      open.link.getAttribute("data-sidebar-thread-id") !== open.threadId ||
      !picturesOnTop(open.link, box)
    )
      return close();
    if (box.left === open.box.left && box.top === open.box.top) return;
    open = { ...open, box };
    show(open);
  };
  const openSoon = (link: Element, delay: number) => {
    if (open?.link === link) return stay();
    if (wanted === link) return;
    forget();
    wanted = link;
    openTimer = setTimeout(() => {
      wanted = null;
      const box = picturesBox(link);
      const threadId = link.getAttribute("data-sidebar-thread-id");
      if (!box || !threadId || !picturesOnTop(link, box)) return;
      close();
      open = { link, threadId, box };
      show(open);
      followTimer = setInterval(follow, FOLLOW_MS);
    }, delay);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    const { target } = event;
    if (target instanceof Element && target.closest(CARD)) {
      forget();
      return stay();
    }
    const link = picturesUnder(event);
    if (link !== pressed) pressed = null;
    if (link && !pressed && event.buttons === 0)
      return openSoon(link, OPEN_MS);
    forget();
    closeSoon();
  };
  const onPointerLeave = () => {
    row = enteredOn = null;
    forget();
    closeSoon();
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Element && event.target.closest(CARD)) return;
    pressed = picturesUnder(event);
    close();
  };
  const onFocusIn = (event: FocusEvent) => {
    const { target } = event;
    // Only when stepping through rows, not when a closing menu returns focus.
    if (!/^(Tab|Arrow)/.test(lastKey)) return;
    if (target instanceof Element && target.matches(ROW_LINK))
      openSoon(target, FOCUS_OPEN_MS);
  };
  const onFocusOut = (event: FocusEvent) => {
    if (event.target === wanted) forget();
    if (event.target === open?.link) closeSoon();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    lastKey = event.key;
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (
      (event.key === "PageDown" || event.key === "PageUp") &&
      document.activeElement === open.link
    ) {
      const list = document.querySelector(`${CARD} ul`);
      if (!list) return;
      event.preventDefault();
      list.scrollBy({
        top: (event.key === "PageDown" ? 1 : -1) * list.clientHeight,
      });
    }
  };

  const listening = new AbortController();
  const options = { capture: true, signal: listening.signal };
  document.addEventListener("pointermove", onPointerMove, options);
  document.addEventListener("pointerdown", onPointerDown, options);
  document.addEventListener("focusin", onFocusIn, options);
  document.addEventListener("focusout", onFocusOut, options);
  document.addEventListener("keydown", onKeyDown, options);
  document.documentElement.addEventListener("pointerleave", onPointerLeave, {
    signal: listening.signal,
  });
  return () => {
    listening.abort();
    close();
  };
}
