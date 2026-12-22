/**
 * The rows of a thread from before the turns its channel holds in memory. A
 * mirror reads them oldest first, a piece per request, and names the last row
 * it has, so a copy that broke off goes on where it was.
 *
 * bb pages a timeline from its end only, so the first request walks down to the
 * start once and remembers where the pages lie. The rows are read again when
 * asked for: a long thread is never held in memory as a whole.
 */
import { HISTORY_REPLY_CHARS, type HistoryMessage, type WireRow } from "../protocol/channel.ts";
import { splitRows } from "./channel-log.ts";

export interface Cursor {
  anchorSeq: number;
  anchorId: string;
}
export interface HistoryPage {
  rows: WireRow[];
  endings: HistoryMessage["endings"];
  older: Cursor | null;
}

export function createHistory(args: {
  /** Where the rows held in memory begin; null when they are the whole thread. */
  end: Cursor | null;
  read(cursor: Cursor): Promise<HistoryPage>;
}) {
  let index: Promise<{ cursor: Cursor; ids: Set<string> }[]> | null = null;
  let last: { cursor: Cursor; page: HistoryPage } | null = null;

  async function walk() {
    const pages: { cursor: Cursor; ids: Set<string> }[] = [];
    for (let cursor = args.end; cursor !== null; ) {
      const page = await args.read(cursor);
      pages.unshift({ cursor, ids: new Set(page.rows.map((row) => row.id)) });
      last = { cursor, page };
      cursor = page.older;
    }
    return pages;
  }
  async function pageAt(cursor: Cursor): Promise<HistoryPage> {
    if (last?.cursor === cursor) return last.page;
    const page = await args.read(cursor);
    last = { cursor, page };
    return page;
  }

  return {
    exists: args.end !== null,
    /** The rows after `after`, up to about `HISTORY_REPLY_CHARS`, as the messages to send. */
    async following(after: string | null): Promise<HistoryMessage[]> {
      index ??= walk().catch((error: unknown) => {
        index = null;
        throw error;
      });
      const pages = await index;
      const from = after === null ? 0 : pages.findIndex((page) => page.ids.has(after));
      const picked: { row: WireRow; json: string }[] = [];
      const endings: HistoryMessage["endings"] = {};
      let size = 0;
      let cut = false;
      // An `after` that is in no page was the last one, or is gone from the thread: nothing follows.
      for (let at = from; at >= 0 && at < pages.length && !cut; at += 1) {
        const page = await pageAt(pages[at]!.cursor);
        const start = at === from && after !== null ? page.rows.findIndex((row) => row.id === after) + 1 : 0;
        Object.assign(endings, page.endings);
        for (const row of page.rows.slice(start)) {
          if (size > HISTORY_REPLY_CHARS) {
            cut = true;
            break;
          }
          const json = JSON.stringify(row);
          picked.push({ row, json });
          size += json.length;
        }
      }
      let before = after;
      const parts = splitRows(picked);
      return parts.map((rows, part) => {
        const message: HistoryMessage = {
          t: "history",
          after: before,
          rows,
          endings: part === 0 ? endings : {},
          then: part < parts.length - 1 ? "more" : cut ? "ask" : "done",
        };
        before = rows.at(-1)?.id ?? before;
        return message;
      });
    },
  };
}
export type History = ReturnType<typeof createHistory>;
