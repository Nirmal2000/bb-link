import { useEffect, useSyncExternalStore } from "react";
import type { ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk";
import { PersonAvatar } from "./PersonAvatar";
import { displayName } from "./people";
import { authorBook, useLinkState } from "./store";

export function MessageAuthor({ message }: ExperimentalMessageMetadataProps) {
  const { account, threads } = useLinkState();
  const shared =
    message.role === "user" &&
    message.initiator === "user" &&
    threads.has(message.threadId);
  const { threadId, messageSeq } = message;
  useEffect(() => {
    if (shared) authorBook.want(threadId, messageSeq);
  }, [shared, threadId, messageSeq]);
  const author = useSyncExternalStore(authorBook.subscribe, () =>
    authorBook.author(threadId, messageSeq),
  );
  if (!shared || author === undefined) return null;
  const person = author === "me" ? account?.me : author;
  if (!person) return null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <PersonAvatar person={person} size="xs" />
      {author === "me" ? "You" : displayName(person)}
    </span>
  );
}
