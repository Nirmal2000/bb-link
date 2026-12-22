import { useMemo, useState } from "react";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { QuestionForm } from "@/components/ui/question-form";

type Questions = Parameters<typeof QuestionForm>[0]["questions"];

/** A question the owner's agent asked, shown in a shared copy of the thread. */
export function AgentQuestion({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const [busy, setBusy] = useState(false);
  const questions = useMemo(
    () =>
      (interaction.payload as unknown as { questions: Questions }).questions.map(
        (question) => ({ ...question, required: true }),
      ),
    [interaction.payload],
  );
  return (
    <QuestionForm
      key={interaction.id}
      draftKey={`${interaction.threadId}:${interaction.id}`}
      questions={questions}
      disabled={busy}
      cancelDisabled={busy}
      onSubmit={(answers) => {
        setBusy(true);
        return submit({ answers } as never).finally(() => setBusy(false));
      }}
      onCancel={cancel}
    />
  );
}
