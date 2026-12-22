import type { LinkPerson } from "../src/rpc-contract";
import { displayName, initials, personColor, pictured } from "./people";

export interface RowDecoration {
  threadId: string;
  people: LinkPerson[];
  offline: boolean;
}

const SIZE = 16;
const STEP = 12;
/** "+20" needs more room than two letters. */
const WIDE = 22;
const GAP = 1.5;
/** Centres letters in the part of a circle its neighbour leaves visible. */
const CUT_SHIFT = 1.5;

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
  max?: number,
): { svg: string; width: number } {
  const { shown, more } = pictured(people, max);
  const circles = shown.map((person) => ({
    fill: personColor(person.id),
    text: initials(person),
    image: images.get(person.id),
    width: SIZE,
  }));
  if (more > 0)
    circles.push({
      fill: "hsl(0 0% 45%)",
      text: more > 99 ? "99+" : `+${more}`,
      image: undefined,
      width: more > 9 ? WIDE : SIZE,
    });
  const width =
    STEP * Math.max(0, circles.length - 1) + (circles.at(-1)?.width ?? SIZE);
  const radius = SIZE / 2;
  const parts = circles.map((circle, index) => {
    const x = index * STEP;
    const cx = x + circle.width / 2;
    const cut =
      index === 0
        ? ""
        : `<circle cx="${x - STEP + radius}" cy="${radius}" r="${radius + GAP}" fill="#000"/>`;
    const face = circle.image
      ? `<image href="${escapeXml(circle.image)}" x="${x}" y="0" width="${SIZE}" height="${SIZE}" preserveAspectRatio="xMidYMid slice"/>`
      : `<rect x="${x}" y="0" width="${circle.width}" height="${SIZE}" fill="${circle.fill}"/>` +
        `<text x="${index === 0 ? cx : cx + CUT_SHIFT}" y="${radius}" dy=".35em" text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif" font-size="6.5" font-weight="600">${escapeXml(circle.text)}</text>`;
    return (
      `<mask id="m${index}"><rect x="${x}" y="0" width="${circle.width}" height="${SIZE}" rx="${radius}" fill="#fff"/>${cut}</mask>` +
      `<g mask="url(#m${index})">${face}</g>`
    );
  });
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${SIZE}" viewBox="0 0 ${width} ${SIZE}">${parts.join("")}</svg>`,
    width,
  };
}

const link = (threadId: string) =>
  `a[data-sidebar-thread-id=${cssString(threadId)}]`;
/** The part of a thread row that holds its link and title. */
const main = (threadId: string) => `span:has(> ${link(threadId)})`;
const ROW = ".bb-sidebar-hover-actions-row";
/** When bb shows a row's hover actions (theme.css, .bb-sidebar-hover-actions). */
const ACTIONS_SHOWN = `:hover, :has(:focus-visible), :has([data-sidebar-hover-actions-open="true"])`;
const SLIDE_MS = 150;
/** bb hides a row's right end while the row is renamed or customized. */
const AT_REST = ":has(~ [data-sidebar-thread-trailing]:not(.hidden))";

const STATIC_RULES = [
  // The home page draws a section's heading even when the section is empty.
  `section:has([data-link-empty-section]) { display: none; }`,
  `[data-promptbox-shell]:has([data-link-read-only]) [data-promptbox] { opacity: 0.5; }`,
  `[data-promptbox-shell]:has([data-link-read-only]) [data-promptbox-submit-group] { pointer-events: none; }`,
];

const stackStyle = (...args: Parameters<typeof avatarStack>) => {
  const { svg, width } = avatarStack(...args);
  return `width: ${width}px; background-image: url("data:image/svg+xml,${encodeURIComponent(svg)}");`;
};

export function buildRowStyles(
  rows: readonly RowDecoration[],
  images: ReadonlyMap<string, string>,
  showAvatars: boolean,
  sections: readonly string[] = [],
): string {
  const rules = [...STATIC_RULES];
  // New threads there would sit among someone else's; bb has no way to say so.
  for (const id of sections)
    rules.push(
      `[data-sidebar-section-id=${cssString(id)}] button[aria-label^="New thread in "] { display: none; }`,
    );
  for (const row of rows) {
    if (showAvatars && row.people.length > 0) {
      const label = `Shared with ${row.people.map(displayName).join(", ")}`;
      // The element after the link is the title line; the avatars end it.
      const avatars = `${main(row.threadId)}${AT_REST} > ${link(row.threadId)} + span::after`;
      rules.push(
        `${avatars} { content: ""; content: "" / ${cssString(label)}; pointer-events: none; flex: none; margin-left: auto; height: ${SIZE}px; background: center / contain no-repeat; ${stackStyle(row.people, images)}${row.offline ? " filter: grayscale(1);" : ""} }`,
        // Hard against the right end at rest. bb makes room for its own
        // buttons on hover, and the avatars slide along with that padding.
        `@media (hover: hover) { ${ROW}:not(${ACTIONS_SHOWN}) ${main(row.threadId)} { padding-right: 0; } }`,
        `@media (prefers-reduced-motion: no-preference) { ${main(row.threadId)} { transition: padding-right ${SLIDE_MS}ms ease-out; } }`,
        `${main(row.threadId)} { container: link-row / inline-size; }`,
        `@container link-row (max-width: 56px) { ${avatars} { display: none; } }`,
      );
      // "+1" is no shorter than the second picture.
      if (row.people.length > 2)
        rules.push(
          `@container link-row (max-width: 155px) { ${avatars} { ${stackStyle(row.people, images, 1)} } }`,
        );
    }
    if (row.offline) rules.push(`${main(row.threadId)} { opacity: 0.5; }`);
  }
  return rules.join("\n");
}
