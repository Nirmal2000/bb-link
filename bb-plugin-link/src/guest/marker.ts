/**
 * The agent-only part that tells this plugin's provider that a message in a
 * mirror was not typed here but put there by the plugin. It names the host row
 * it shows, so an interrupted insert can be found again after a restart. It
 * stays in this bb: it is never drawn and never sent to the host.
 */
const PREFIX = "[bb-link mirror row ";
export const INIT_MARKER = "[bb-link mirror created]";

interface InputPart {
  type: string;
  text?: string | undefined;
  visibility?: string | undefined;
}

export const rowMarker = (rowId: string) => `${PREFIX}${rowId}]`;

export function readMarker(input: readonly InputPart[]): { kind: "init" } | { kind: "row"; rowId: string } | null {
  for (const part of input) {
    if (part.type !== "text" || part.visibility !== "agent-only" || part.text === undefined) continue;
    if (part.text === INIT_MARKER) return { kind: "init" };
    if (part.text.startsWith(PREFIX) && part.text.endsWith("]")) {
      return { kind: "row", rowId: part.text.slice(PREFIX.length, -1) };
    }
  }
  return null;
}
