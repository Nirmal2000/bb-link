import type { LinkPerson } from "../src/rpc-contract";
import { displayName, initials, personColor } from "./people";

export interface RowDecoration {
  threadId: string;
  people: LinkPerson[];
  offline: boolean;
}

const SIZE = 16;
const STEP = 12;
const GAP = 1.5;
/** Centres letters in the part of a circle its neighbour leaves visible. */
const CUT_SHIFT = 1.5;
const MAX_SHOWN = 3;

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Escape for a double-quoted CSS string. */
export function cssString(text: string): string {
  const escaped = text.replace(
    /["\\<\u0000-\u001f\u007f]/g,
    (char) => `\\${char.charCodeAt(0).toString(16)} `,
  );
  return `"${escaped}"`;
}

/**
 * Overlapping avatars as one SVG. Each circle is cut out of the next one, so
 * the gap shows the row's own background in every theme and hover state.
 * `images` maps person id to a data: URL; anyone missing gets initials.
 */
export function avatarStack(
  people: readonly LinkPerson[],
  images: ReadonlyMap<string, string>,
): { svg: string; width: number } {
  const overflow = people.length > MAX_SHOWN;
  const shown = people.slice(0, overflow ? MAX_SHOWN - 1 : MAX_SHOWN);
  const circles = shown.map((person) => ({
    fill: personColor(person.id),
    text: initials(person),
    image: images.get(person.id),
  }));
  if (overflow)
    circles.push({
      fill: "hsl(0 0% 45%)",
      text: `+${people.length - shown.length}`,
      image: undefined,
    });
  const width = SIZE + STEP * Math.max(0, circles.length - 1);
  const radius = SIZE / 2;
  const parts = circles.map((circle, index) => {
    const cx = radius + index * STEP;
    const cut =
      index === 0
        ? ""
        : `<circle cx="${cx - STEP}" cy="${radius}" r="${radius + GAP}" fill="#000"/>`;
    const face = circle.image
      ? `<image href="${escapeXml(circle.image)}" x="${cx - radius}" y="0" width="${SIZE}" height="${SIZE}" preserveAspectRatio="xMidYMid slice"/>`
      : `<rect x="${cx - radius}" y="0" width="${SIZE}" height="${SIZE}" fill="${circle.fill}"/>` +
        `<text x="${index === 0 ? cx : cx + CUT_SHIFT}" y="${radius}" dy=".35em" text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif" font-size="6.5" font-weight="600">${escapeXml(circle.text)}</text>`;
    return (
      `<mask id="m${index}"><circle cx="${cx}" cy="${radius}" r="${radius}" fill="#fff"/>${cut}</mask>` +
      `<g mask="url(#m${index})">${face}</g>`
    );
  });
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${SIZE}" viewBox="0 0 ${width} ${SIZE}">${parts.join("")}</svg>`,
    width,
  };
}

/** The part of a thread row that holds its link and title. */
const main = (threadId: string) =>
  `span:has(> a[data-sidebar-thread-id=${cssString(threadId)}])`;
const TRAILING = "[data-sidebar-thread-trailing]";

const STATIC_RULES = [
  // Hover actions grow over the avatars' place, as they do over the status.
  `@media (hover: hover) { .bb-sidebar-hover-actions-row:is(:hover, :has(:focus-visible), :has([data-sidebar-hover-actions-open="true"])) ${TRAILING}::before { display: none !important; } }`,
  // The home page draws a section's heading even when the section is empty.
  `section:has([data-link-empty-section]) { display: none; }`,
  `[data-promptbox-shell]:has([data-link-host-offline]) [data-promptbox] { opacity: 0.5; }`,
  `[data-promptbox-shell]:has([data-link-host-offline]) [data-promptbox-submit-group] { pointer-events: none; }`,
];

export function buildRowStyles(
  rows: readonly RowDecoration[],
  images: ReadonlyMap<string, string>,
  showAvatars: boolean,
): string {
  const rules = [...STATIC_RULES];
  for (const row of rows) {
    const trailing = `${main(row.threadId)} ~ ${TRAILING}`;
    if (showAvatars && row.people.length > 0) {
      const { svg, width } = avatarStack(row.people, images);
      const label = `Shared with ${row.people.map(displayName).join(", ")}`;
      rules.push(
        `${trailing}::before { content: ""; content: "" / ${cssString(label)}; flex: none; width: ${width}px; height: ${SIZE}px; background: url("data:image/svg+xml,${encodeURIComponent(svg)}") center / contain no-repeat;${row.offline ? " opacity: 0.5; filter: grayscale(1);" : ""} }`,
      );
    }
    if (row.offline) rules.push(`${main(row.threadId)} { opacity: 0.5; }`);
  }
  return rules.join("\n");
}
