import type {
  PluginThreadAction,
  PluginThreadActionChoice,
} from "@get-bb/plugin-sdk";
import type { LinkPerson } from "../src/rpc-contract";
import { displayName, otherPeople } from "./people";
import type { LinkState } from "./store";

const ADD = "add-person";

export interface ShareMenuHandlers {
  openDialog(): void;
  openSettings(): void;
  add(person: LinkPerson): void;
  remove(person: LinkPerson): void;
}

/** "Share thread" for one thread: the people as a checklist, then "Add a person…". */
export function shareMenuAction(
  threadId: string,
  link: LinkState,
  handlers: ShareMenuHandlers,
): PluginThreadAction | null {
  if (link.account === null) return null;
  const base = { label: "Share thread", icon: "UserRoundPlus" } as const;
  if (!link.account.signedIn)
    return {
      ...base,
      detail: "Sign in to share",
      run: () => handlers.openSettings(),
    };

  const share = link.threads.get(threadId);
  if (share?.ended)
    return {
      ...base,
      detail: `${displayName(share.host)} no longer shares this thread`,
      disabled: true,
      run: () => {},
    };
  const joined = otherPeople(share?.people ?? [], link.account.me);
  const pending = share?.pending ?? [];
  const canManage = share?.canManage ?? true;
  const row = (person: LinkPerson, label: string): PluginThreadActionChoice => ({
    id: person.id,
    label,
    selected: true,
    disabled: !canManage,
  });
  const items = [
    ...joined.map((person) => row(person, displayName(person))),
    ...pending.map((person) => row(person, `${displayName(person)} (invited)`)),
  ];
  const onShare = new Map(
    [...joined, ...pending].map((person) => [person.id, person]),
  );
  const before = new Map(
    link.contacts
      .filter((person) => !onShare.has(person.id))
      .map((person) => [person.id, person]),
  );
  if (canManage) {
    for (const person of before.values())
      items.push({ id: person.id, label: displayName(person) });
    items.push({ id: ADD, label: "Add a person…", icon: "Plus" });
  }
  return {
    ...base,
    choices: {
      heading: "Share thread",
      items,
      ...(share && !canManage
        ? { hint: `Only ${displayName(share.host)} can share this thread.` }
        : {}),
    },
    run: ({ value }) => {
      if (value === undefined || value === ADD) return handlers.openDialog();
      const shared = onShare.get(value);
      if (shared) return canManage ? handlers.remove(shared) : undefined;
      const known = before.get(value);
      if (known) handlers.add(known);
    },
  };
}
