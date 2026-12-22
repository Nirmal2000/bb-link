// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContentScriptContext } from "@get-bb/plugin-sdk";
import type { LinkPerson, ThreadLinkState } from "../src/rpc-contract";
import { AuthorBook } from "./author-book";
import { everyone, initials, otherPeople, pictured } from "./people";
import { avatarStack, buildRowStyles, cssString } from "./row-styles";
import { shareMenuAction } from "./share-menu";
import { mountSidebarScript } from "./sidebar-script";
import { getLinkState, setLinkState, type LinkState } from "./store";
import { bannerText, troubleOf } from "./trouble";

const person = (id: string, name = id): LinkPerson => ({
  id,
  login: id,
  name,
  avatarUrl: null,
});
const me = person("me", "Nira Patel");
const ada = person("ada", "Ada Moreno");
const tom = person("tom", "Tom Becker");
const priya = person("priya", "Priya Shah");

const thread = (patch: Partial<ThreadLinkState> = {}): ThreadLinkState => ({
  threadId: "thr_1",
  role: "host",
  shareId: "s1",
  shareKind: "thread",
  host: me,
  people: [me, ada],
  pending: [],
  hostOnline: true,
  canManage: true,
  ...patch,
});
const link = (patch: Partial<LinkState> = {}): LinkState => ({
  account: {
    relayUrl: "http://relay",
    signedIn: true,
    connected: true,
    me,
    pendingSignIn: null,
    devSignInAvailable: false,
    githubSignInAvailable: true,
  },
  threads: new Map(),
  sections: [],
  projects: new Map(),
  invites: [],
  contacts: [],
  placement: "right",
  dialog: null,
  ...patch,
});

describe("people", () => {
  it("makes initials from first and last word, or the login", () => {
    expect(initials(person("x", "Mary Jane Watson"))).toBe("MW");
    expect(initials({ name: " ", login: "tom" })).toBe("T");
    expect(initials(person("x", "😀 Z"))).toBe("😀Z");
  });
  it("leaves out the local person only", () => {
    expect(otherPeople([me, ada], me)).toEqual([ada]);
    expect(otherPeople([me, ada], null)).toEqual([me, ada]);
  });
  it("pictures four people and counts the rest", () => {
    const people = Array.from({ length: 24 }, (_, i) => person(`p${i}`));
    const ids = (count: number) => {
      const { shown, more } = pictured(people.slice(0, count));
      return [shown.map(({ id }) => id).join(), more];
    };
    expect(ids(0)).toEqual(["", 0]);
    expect(ids(2)).toEqual(["p0,p1", 0]);
    expect(ids(4)).toEqual(["p0,p1,p2,p3", 0]);
    expect(ids(5)).toEqual(["p0,p1,p2,p3", 1]);
    expect(ids(24)).toEqual(["p0,p1,p2,p3", 20]);
    expect(pictured(people, 1)).toEqual({ shown: [people[0]], more: 23 });
  });
  it("lists everyone once, host first, then in the given order", () => {
    const list = (host: LinkPerson, people: LinkPerson[]) =>
      everyone({ host, people }).map(({ id }) => id);
    expect(list(ada, [ada, me, tom])).toEqual(["ada", "me", "tom"]);
    expect(list(ada, [tom, me, ada, tom])).toEqual(["ada", "tom", "me"]);
    expect(list(ada, [me])).toEqual(["ada", "me"]);
  });
});

describe("row styles", () => {
  it("cannot be broken out of by names or ids", () => {
    const evil = person("e", `"; } body { display: none } </style>\n\\`);
    const css = buildRowStyles(
      [{ threadId: `x"] , body`, people: [evil], offline: false }],
      new Map(),
      true,
    );
    expect(css).not.toContain("</style>");
    expect(css).not.toContain(`"; } body`);
    expect(css).not.toContain(`x"]`);
    expect(cssString(`a"b`)).toBe(`"a\\22 b"`);
  });
  it("produces well-formed SVG with four people and a count", () => {
    const texts = (people: LinkPerson[]) => {
      const root = new DOMParser().parseFromString(
        avatarStack(people, new Map()).svg,
        "image/svg+xml",
      ).documentElement;
      expect(root.nodeName).toBe("svg");
      return Array.from(root.querySelectorAll("text")).map(
        (text) => text.textContent,
      );
    };
    const four = [ada, tom, priya, person("l", "<&\"'")];
    expect(texts(four)).toEqual(["AM", "TB", "PS", "<"]);
    expect(texts([...four, me])).toEqual(["AM", "TB", "PS", "<", "+1"]);
    const crowd = Array.from({ length: 200 }, (_, i) => person(`p${i}`));
    expect(texts(crowd).at(-1)).toBe("99+");
  });
  it("has a one-picture form for narrow rows", () => {
    const narrowRule = (people: LinkPerson[]) =>
      buildRowStyles(
        [{ threadId: "thr_1", people, offline: false }],
        new Map(),
        true,
      )
        .split("\n")
        .find((rule) => rule.includes("155px"));
    expect(narrowRule([ada, tom])).toBeUndefined();
    const narrow = narrowRule([ada, tom, priya])!;
    expect(decodeURIComponent(narrow)).toContain(">+2</text>");
    expect(decodeURIComponent(narrow)).not.toContain(">TB</text>");
  });
  it("keeps no room at rest and hides New thread in shared sections only", () => {
    const css = buildRowStyles(
      [{ threadId: "thr_1", people: [ada], offline: false }],
      new Map(),
      true,
      ["sec_1"],
    );
    expect(css).toMatch(/:not\(:hover,.*thr_1.*padding-right: 0/);
    expect(css).toContain(
      `[data-sidebar-section-id="sec_1"] button[aria-label^="New thread in "] { display: none; }`,
    );
    expect(buildRowStyles([], new Map(), true)).not.toContain("New thread");
  });
  it("dims offline rows even when avatars are off", () => {
    const row = { threadId: "thr_1", people: [ada], offline: true };
    const css = buildRowStyles([row], new Map(), false);
    expect(css).toContain(
      `span:has(> a[data-sidebar-thread-id="thr_1"]) { opacity: 0.5; }`,
    );
    expect(css).not.toContain("svg+xml");
  });
});

describe("why a thread can only be read", () => {
  const account = link().account!;
  const mirror = thread({ role: "mirror", host: ada });
  it("blames whoever is really away", () => {
    const off = { ...account, connected: false };
    const out = { ...off, signedIn: false };
    expect(troubleOf(mirror, account)).toBeNull();
    expect(troubleOf(thread({ hostOnline: false }), off)).toBeNull();
    expect(troubleOf({ ...mirror, hostOnline: false }, account)).toBe("host-offline");
    expect(troubleOf({ ...mirror, hostOnline: false }, off)).toBe("disconnected");
    expect(troubleOf({ ...mirror, hostOnline: false }, out)).toBe("signed-out");
    expect(troubleOf({ ...mirror, hostOnline: false, ended: true }, off)).toBe("ended");
    expect(troubleOf({ ...mirror, copying: true }, account)).toBe("copying");
    expect(bannerText("ended", "Ada")).toBe(
      "Ada is no longer sharing this thread. You can still read it.",
    );
    expect(bannerText("disconnected", "Ada")).not.toContain("Ada");
  });
});

describe("share menu", () => {
  const handlers = () => ({
    openDialog: vi.fn(),
    openSettings: vi.fn(),
    add: vi.fn(),
    remove: vi.fn(),
  });
  const run = (
    action: ReturnType<typeof shareMenuAction>,
    value?: string,
  ): unknown =>
    action!.run({ value } as unknown as Parameters<
      NonNullable<typeof action>["run"]
    >[0]);

  it("is absent until the account is known, then asks to sign in", () => {
    const h = handlers();
    expect(shareMenuAction("thr_1", link({ account: null }), h)).toBeNull();
    const account = { ...link().account!, signedIn: false, me: null };
    const action = shareMenuAction("thr_1", link({ account }), h);
    expect(action?.detail).toBe("Sign in to share");
    run(action);
    expect(h.openSettings).toHaveBeenCalledOnce();
  });
  it("lists shared, invited and earlier people once, and routes clicks", () => {
    const h = handlers();
    const action = shareMenuAction(
      "thr_1",
      link({
        threads: new Map([["thr_1", thread({ pending: [tom] })]]),
        contacts: [ada, priya],
      }),
      h,
    );
    expect(action?.choices?.items.map((i) => [i.label, !!i.selected])).toEqual([
      ["Ada Moreno", true],
      ["Tom Becker (invited)", true],
      ["Priya Shah", false],
      ["Add a person…", false],
    ]);
    run(action, "tom");
    expect(h.remove).toHaveBeenCalledWith(tom);
    run(action, "priya");
    expect(h.add).toHaveBeenCalledWith(priya);
    run(action, "add-person");
    expect(h.openDialog).toHaveBeenCalledOnce();
  });
  it("lets nobody but the manager change a mirror", () => {
    const h = handlers();
    const state = thread({
      role: "mirror",
      host: ada,
      people: [ada, me, tom],
      canManage: false,
    });
    const action = shareMenuAction(
      "thr_1",
      link({ threads: new Map([["thr_1", state]]), contacts: [priya] }),
      h,
    );
    expect(action?.choices?.hint).toBe("Only Ada Moreno can share this thread.");
    expect(action?.choices?.items.every((item) => item.disabled)).toBe(true);
    run(action, "tom");
    expect(h.remove).not.toHaveBeenCalled();
  });
});

describe("AuthorBook", () => {
  it("reads once for messages that mount together", async () => {
    const load = vi.fn(async () => ({ "1": ada }));
    const book = new AuthorBook(load);
    book.want("t", 1);
    book.want("t", 2);
    await vi.waitFor(() => expect(book.author("t", 1)).toEqual(ada));
    expect(book.author("t", 2)).toBe("me");
    expect(load).toHaveBeenCalledOnce();
  });
  it("never calls a message mine from an answer that is older than it", async () => {
    const answers: ((authors: Record<string, LinkPerson>) => void)[] = [];
    const book = new AuthorBook(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    book.want("t", 1);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    book.want("t", 2);
    answers[0]!({});
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(book.author("t", 1)).toBe("me");
    expect(book.author("t", 2)).toBeUndefined();
    answers[1]!({ "2": tom });
    await vi.waitFor(() => expect(book.author("t", 2)).toEqual(tom));
  });
  it("stays unknown when the read fails and recovers on refresh", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const load = vi
      .fn<() => Promise<Record<string, LinkPerson>>>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue({ "1": ada });
    const book = new AuthorBook(load);
    book.want("t", 1);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(book.author("t", 1)).toBeUndefined();
    await Promise.resolve();
    book.refreshAll();
    await vi.waitFor(() => expect(book.author("t", 1)).toEqual(ada));
    warn.mockRestore();
  });
});

describe("sidebar script", () => {
  const initial = getLinkState();
  afterEach(() => setLinkState(initial));

  it("follows the store and cleans up after itself", () => {
    const setStatus = vi.fn();
    const dispose = mountSidebarScript({
      signal: new AbortController().signal,
      experimental_setThreadRowStatus: setStatus,
    } as unknown as PluginContentScriptContext) as () => void;
    const css = () =>
      document.querySelector("style[data-link-sidebar]")?.textContent;
    const mirror = (hostOnline: boolean) =>
      link({
        threads: new Map([
          ["thr_1", thread({ role: "mirror", host: ada, hostOnline })],
        ]),
      });

    setLinkState(mirror(false));
    expect(css()).toContain("Shared with Ada Moreno");
    expect(setStatus).toHaveBeenLastCalledWith("thr_1", {
      icon: "CloudOff",
      label: "Offline: Ada's bb",
    });
    setLinkState({ invites: [] });
    expect(setStatus).toHaveBeenCalledOnce();

    setLinkState(mirror(true));
    expect(setStatus).toHaveBeenLastCalledWith("thr_1", null);

    setLinkState(mirror(false));
    dispose();
    expect(css()).toBeUndefined();
    expect(setStatus).toHaveBeenLastCalledWith("thr_1", null);
  });
});
