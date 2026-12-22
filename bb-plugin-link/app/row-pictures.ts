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

export function picturesBox(link: Element): Box | null {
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
  const inset = hasBox ? 0 : parseFloat(getComputedStyle(main).paddingRight);
  return {
    left: box.right - inset - width,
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
