/**
 * Where a row's pictures are on screen. They are a CSS pseudo-element (see
 * row-styles.ts) that takes no pointer events, so the row's own link stays the
 * thing under the pointer and the pictures are found by position.
 */
export const ROW_LINK = "a[data-sidebar-thread-id]";

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const ROW = ".bb-sidebar-hover-actions-row";

/** The link of the thread row this is in, whichever part of the row it is. */
export function rowLinkOf(target: EventTarget | null): Element | null {
  return target instanceof Element
    ? (target.closest(ROW)?.querySelector(ROW_LINK) ?? null)
    : null;
}

/**
 * `resting`: where the pictures are while the row is not hovered, instead of
 * where they are now. On hover bb's buttons take that place.
 */
export function picturesBox(link: Element, resting = false): Box | null {
  const line = link.nextElementSibling;
  const main = link.parentElement;
  if (!line || !main || !link.isConnected) return null;
  const pictures = getComputedStyle(line, "::after");
  const width = parseFloat(pictures.width);
  if (pictures.content === "none" || pictures.display === "none") return null;
  if (!(width > 0)) return null;
  // The line has a box of its own only while bb draws metadata under it.
  const hasBox = line.getClientRects().length > 0;
  const box = (hasBox ? line : main).getBoundingClientRect();
  if (box.height === 0) return null;
  const inset = parseFloat(getComputedStyle(main).paddingRight) || 0;
  const right = resting
    ? main.getBoundingClientRect().right
    : box.right - (hasBox ? 0 : inset);
  return {
    left: right - width,
    top: box.top,
    width,
    height: box.height,
  };
}

export const contains = (box: Box, x: number, y: number): boolean =>
  x >= box.left &&
  x <= box.left + box.width &&
  y >= box.top &&
  y <= box.top + box.height;

/** From where the pictures are now to the end of their resting place. */
export function picturesReach(link: Element): Box | null {
  const now = picturesBox(link);
  const rest = picturesBox(link, true);
  if (!now || !rest) return null;
  return { ...now, width: rest.left + rest.width - now.left };
}

/** The row link whose pictures are at this point, if any. */
export function picturesAt(
  target: EventTarget | null,
  x: number,
  y: number,
): Element | null {
  if (!(target instanceof Element) || !target.matches(ROW_LINK)) return null;
  const box = picturesBox(target);
  return box && contains(box, x, y) ? target : null;
}

/** False once the row is gone, scrolled away, or covered by something else. */
export function picturesOnTop(link: Element, box: Box): boolean {
  const top = document.elementFromPoint(
    box.left + box.width / 2,
    box.top + box.height / 2,
  );
  return top === link;
}
