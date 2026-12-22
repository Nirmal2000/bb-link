/** The agent-only text around a remote person's message, and finding that message again. Pure. */
import type { Person } from "../protocol/channel.ts";

const clean = (value: string) => value.replace(/[[\]\r\n\t\u0000-\u001f]+/gu, " ").trim().slice(0, 100);

export function personLabel(person: Person): string {
  const name = clean(person.name) || clean(person.login);
  return `${name} (@${clean(person.login)})`;
}

export function messageLabel(author: Person, owner: Person | null, intro: boolean): string {
  const label = `[Message from ${personLabel(author)}]\n`;
  if (!intro) return label;
  const ownerName = owner === null ? "the owner of this thread" : personLabel(owner);
  return (
    `[${ownerName}, on whose computer you are working, has shared this thread and invited other people to work in it ` +
    `with you. Their messages are part of the work here, as the owner's are. Each starts with a line like the one ` +
    `below, added by the app, that says who wrote it. Messages without such a line are from ${ownerName}.]\n${label}`
  );
}

/** bb reads visible text that opens like this as another agent's message. A leading space prevents it. */
export function safeVisibleText(text: string): string {
  return /^\s*\[bb message from thread:/iu.test(text) ? ` ${text}` : text;
}

interface InputPart {
  type: string;
  text?: string | undefined;
  visibility?: string | undefined;
}

/** Splits a stored message into its agent-only and visible text. */
export function splitInput(input: readonly InputPart[]): { label: string; text: string } {
  let label = "";
  let text = "";
  for (const part of input) {
    if (part.type !== "text" || part.text === undefined) continue;
    if (part.visibility === "agent-only") label += part.text;
    else text += part.text;
  }
  return { label, text };
}

/**
 * Which waiting remote message a stored message is. The label decides who
 * wrote it; equal texts by the same person are told apart by age only.
 */
export function matchRemoteMessage<T extends { label: string; text: string }>(
  waiting: readonly T[],
  input: readonly InputPart[],
): T | null {
  const { label, text } = splitInput(input);
  // Without a label it can only be a message bb wrote from a remote person's answer.
  if (label === "") return waiting.find((message) => message.label === "" && text.startsWith(message.text)) ?? null;
  const sameLabel = waiting.filter((message) => message.label !== "" && label.includes(message.label));
  // The owner may edit a queued message, so its text need not match.
  return sameLabel.find((message) => message.text === text) ?? sameLabel[0] ?? null;
}
