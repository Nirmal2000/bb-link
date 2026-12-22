import type { ExperimentalThreadRowMetadataProps } from "@get-bb/plugin-sdk";
import { PersonAvatar } from "./PersonAvatar";
import { displayName, firstName, otherPeople } from "./people";
import { useLinkState, type LinkState } from "./store";

export const useRowPeopleData = (): LinkState => useLinkState();

/** The supported alternative to the avatars on the right of a row. */
export function RowPeople({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<LinkState>) {
  const state = data.threads.get(thread.id);
  if (data.placement !== "line" || !state) return null;
  const people = otherPeople(state.people, data.account?.me ?? null);
  if (people.length === 0) return null;
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
      title={people.map(displayName).join(", ")}
    >
      {people.slice(0, 3).map((person) => (
        <PersonAvatar key={person.id} person={person} size="xs" />
      ))}
      <span className="truncate">{people.map(firstName).join(", ")}</span>
    </span>
  );
}
