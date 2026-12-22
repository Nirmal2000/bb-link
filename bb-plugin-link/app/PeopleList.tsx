import type { LinkPerson, ThreadLinkState } from "../src/rpc-contract";
import { PersonAvatar } from "./PersonAvatar";
import { displayName, everyone } from "./people";

/** Ten rows of 32px (h-8); the rest scrolls. Fewer in a short window. */
const TEN_ROWS =
  "max-h-[min(20rem,calc(var(--radix-hover-card-content-available-height)-2.75rem))]";

/** Size and padding of the popover around the list. */
export const PEOPLE_LIST_CARD_CLASS = "w-64 p-1";

export function PeopleList({
  state,
  me,
}: {
  state: ThreadLinkState;
  me: LinkPerson | null;
}) {
  const people = everyone(state);
  const heading = people.length === 1 ? "1 person" : `${people.length} people`;
  return (
    <div data-link-people-list="">
      <div className="px-2 py-1.5 text-xs text-muted-foreground">{heading}</div>
      <ul
        aria-label={`${heading} on this thread`}
        className={`${TEN_ROWS} overflow-y-auto overscroll-contain`}
      >
        {people.map((person) => (
          <li
            key={person.id}
            className="flex h-8 items-center gap-2 px-2 text-sm"
          >
            <PersonAvatar person={person} size="list" />
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
              <span className="truncate">{displayName(person)}</span>
              <span className="min-w-0 shrink-[2] truncate text-xs text-muted-foreground">
                @{person.login}
              </span>
            </span>
            <PersonTag
              isHost={person.id === state.host.id}
              isMe={person.id === me?.id}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function PersonTag({ isHost, isMe }: { isHost: boolean; isMe: boolean }) {
  if (!isHost && !isMe) return null;
  return (
    <span className="shrink-0 text-xs text-muted-foreground">
      {[isHost && "Host", isMe && "You"].filter(Boolean).join(" · ")}
    </span>
  );
}
