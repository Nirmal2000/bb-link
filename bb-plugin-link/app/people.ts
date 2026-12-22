import type { LinkPerson, ThreadLinkState } from "../src/rpc-contract";

export function initials(person: Pick<LinkPerson, "name" | "login">): string {
  const words = (person.name.trim() || person.login).split(/\s+/);
  const first = [...(words[0] ?? "")][0] ?? "?";
  const last = words.length > 1 ? ([...(words.at(-1) ?? "")][0] ?? "") : "";
  return (first + last).toUpperCase();
}

/** A steady colour per person that carries white text in light and dark. */
export function personColor(id: string): string {
  let hash = 0x811c9dc5;
  for (const char of id)
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  // The high bits of this hash differ most between similar ids.
  return `hsl(${(hash >>> 16) % 360} 45% 42%)`;
}

/** Host first, without the local person: who else is on the thread. */
export function otherPeople(
  people: readonly LinkPerson[],
  me: LinkPerson | null,
): LinkPerson[] {
  return people.filter((person) => person.id !== me?.id);
}

export function firstName(person: LinkPerson): string {
  return person.name.trim().split(/\s+/)[0] || person.login;
}

export function displayName(person: LinkPerson): string {
  return person.name.trim() || person.login;
}

export function isHostOffline(state: ThreadLinkState | undefined): boolean {
  return state?.role === "mirror" && !state.hostOnline;
}
