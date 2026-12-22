import type { LinkPerson } from "../src/rpc-contract";

type Authors = Record<string, LinkPerson>;
interface Page {
  authors: Authors;
  /** Messages an answer has covered: only for these does "no entry" mean "mine". */
  covered: ReadonlySet<number>;
  wanted: Set<number>;
  loading: boolean;
  stale: boolean;
}

/**
 * Who wrote each message, per thread. The server leaves the local person's
 * messages out, so a message that is newer than the last answer is "unknown",
 * never "mine": otherwise someone else's message would briefly say "You".
 */
export class AuthorBook {
  private readonly pages = new Map<string, Page>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly load: (threadId: string) => Promise<Authors>) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A person, "me", or undefined while unknown. */
  author(threadId: string, seq: number): LinkPerson | "me" | undefined {
    const page = this.pages.get(threadId);
    return (
      page?.authors[String(seq)] ?? (page?.covered.has(seq) ? "me" : undefined)
    );
  }

  want(threadId: string, seq: number): void {
    const page = this.page(threadId);
    if (page.covered.has(seq) || page.wanted.has(seq)) return;
    page.wanted.add(seq);
    this.refresh(threadId);
  }

  refresh(threadId: string): void {
    const page = this.pages.get(threadId);
    if (!page) return;
    page.stale = true;
    if (page.loading) return;
    page.loading = true;
    // One read for all messages that mount together.
    queueMicrotask(() => void this.run(threadId, page));
  }

  refreshAll(): void {
    for (const threadId of this.pages.keys()) this.refresh(threadId);
  }

  private page(threadId: string): Page {
    let page = this.pages.get(threadId);
    if (!page) {
      page = {
        authors: {},
        covered: new Set(),
        wanted: new Set(),
        loading: false,
        stale: false,
      };
      this.pages.set(threadId, page);
    }
    return page;
  }

  private async run(threadId: string, page: Page): Promise<void> {
    while (page.stale) {
      page.stale = false;
      const asked = [...page.wanted];
      try {
        page.authors = await this.load(threadId);
        page.covered = new Set([...page.covered, ...asked]);
        for (const seq of asked) page.wanted.delete(seq);
        for (const listener of this.listeners) listener();
      } catch (error) {
        console.warn("[link] threads.authors failed", error);
      }
    }
    page.loading = false;
  }
}
