/**
 * Questions that bb's own plugins ask with a form of theirs. A form needs its
 * plugin to be drawn, so another person's bb gets it as an ordinary question.
 * Every other plugin's form stays on this bb. Pure.
 */
import { z } from "zod";
import type { PendingInteraction } from "../bb-types.ts";
import type { WireInteraction } from "../protocol/channel.ts";

const codexQuestions = z.object({
  questions: z.array(z.object({ title: z.string(), options: z.array(z.string()).nullish() })).min(1),
});
const askedQuestions = z.object({ questions: z.array(z.looseObject({ id: z.string(), prompt: z.string() })).min(1) });

const CODEX_FORM = "provider-codex/async-question";
/** `plugins/provider-codex/src/async-question-form.ts` and `plugins/ask-user-question/src/contracts.ts` in bb. */
const FORMS: Record<string, (data: unknown) => unknown[] | null> = {
  [CODEX_FORM]: (data) =>
    codexQuestions.safeParse(data).data?.questions.map(({ title, options }, index) => ({
      id: `question-${index + 1}`,
      prompt: title,
      shortLabel: `Question ${index + 1}`,
      multiSelect: false,
      allowFreeText: true,
      options: (options ?? []).map((label, option) => ({ value: `option-${option + 1}`, label })),
    })) ?? null,
  "ask-user-question/ask-user-question": (data) => askedQuestions.safeParse(data).data?.questions ?? null,
};

/** `<plugin>/<renderer>` for a form a plugin's server half asked for. */
function formOf({ origin }: PendingInteraction): string | null {
  return origin !== undefined && "pluginId" in origin ? `${origin.pluginId}/${origin.rendererId}` : null;
}

export function wireInteraction(entry: PendingInteraction): WireInteraction | null {
  if (entry.payload.kind === "approval" || entry.payload.kind === "user_question") {
    return { id: entry.id, payload: entry.payload as WireInteraction["payload"] };
  }
  const questions = entry.payload.kind === "plugin" ? (FORMS[formOf(entry) ?? ""]?.(entry.payload.data) ?? null) : null;
  return questions === null ? null : { id: entry.id, payload: { kind: "user_question", questions }, detached: true };
}

/** How the message starts that the Codex plugin writes in the owner's name when its question is answered. */
export function answerOpening(entry: PendingInteraction): string | null {
  if (formOf(entry) !== CODEX_FORM || entry.payload.kind !== "plugin") return null;
  const first = codexQuestions.safeParse(entry.payload.data).data?.questions[0]?.title;
  if (first === undefined) return null;
  return first
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
}
