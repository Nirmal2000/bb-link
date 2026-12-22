import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import type { LinkPerson } from "../src/rpc-contract";
import { displayName, initials, personColor } from "./people";

const SIZES = {
  xs: "size-4 text-[7px]",
  list: "size-5 text-[8px]",
  sm: "size-6 text-[10px]",
  md: "size-8 text-xs",
};

export function PersonAvatar({
  person,
  size = "sm",
  className,
}: {
  person: LinkPerson;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  return (
    <Avatar className={cn(SIZES[size], className)} aria-hidden>
      {person.avatarUrl === null ? null : (
        <AvatarImage src={person.avatarUrl} alt="" />
      )}
      <AvatarFallback
        className="font-semibold text-white"
        style={{ backgroundColor: personColor(person.id) }}
      >
        {initials(person)}
      </AvatarFallback>
    </Avatar>
  );
}

export function PeopleStack({ people }: { people: readonly LinkPerson[] }) {
  return (
    <span
      className="flex items-center -space-x-1.5"
      role="img"
      aria-label={people.map(displayName).join(", ")}
      title={people.map(displayName).join(", ")}
    >
      {people.map((person) => (
        <PersonAvatar
          key={person.id}
          person={person}
          className="ring-2 ring-background"
        />
      ))}
    </span>
  );
}
