import type { ExperimentalThreadRowMetadataProps } from "@get-bb/plugin-sdk";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { PEOPLE_LIST_CARD_CLASS, PeopleList } from "./PeopleList";
import { PersonAvatar } from "./PersonAvatar";
import { firstName, otherPeople, pictured } from "./people";
import { useLinkState, type LinkState } from "./store";

export const useRowPeopleData = (): LinkState => useLinkState();

/** The supported alternative to the avatars on the right of a row. */
export function RowPeople({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<LinkState>) {
  const state = data.threads.get(thread.id);
  if (data.placement !== "line" || !state) return null;
  const me = data.account?.me ?? null;
  const { shown, more } = pictured(otherPeople(state.people, me));
  if (shown.length === 0) return null;
  return (
    <HoverCard openDelay={300} closeDelay={200}>
      <HoverCardTrigger asChild>
        <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {shown.map((person) => (
            <PersonAvatar key={person.id} person={person} size="xs" />
          ))}
          {more === 0 ? null : <span className="shrink-0">+{more}</span>}
          <span className="truncate">{shown.map(firstName).join(", ")}</span>
        </span>
      </HoverCardTrigger>
      <HoverCardContent align="start" className={PEOPLE_LIST_CARD_CLASS}>
        <PeopleList state={state} me={me} />
      </HoverCardContent>
    </HoverCard>
  );
}
