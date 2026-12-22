// What the agent and the setup thread are told. The procedure itself lives in
// skills/project-setup/SKILL.md.
import type { Step } from "./store.ts";

const SKILL = "Load the skill named `project-setup` first and follow it exactly.";

function rulesText(rules: string): string {
  return `Rules for this project. They come before everything in the skill, and hold for scripts you write as well as for commands you run. Leave out what they rule out, such as a smoke check, and finish the rest. The \`bb project-setup\` commands, \`publish\` included, are always allowed:

${rules}`;
}

/** The "Rules" section of SETUP.md, which holds on every machine. */
export function rulesIn(notes: string | null): string | null {
  const section = /^##[ \t]+Rules[ \t]*\r?\n([^]*?)(?=^##?[ \t]|(?![^]))/mu.exec(notes ?? "");
  return section?.[1]?.trim() || null;
}

export function preparePrompt(projectName: string, rules: string | null): string {
  const extra =
    rules === null
      ? ""
      : `\n\n${rulesText(rules)}\n\nWrite the rules, word for word but without this message around them, under the heading \`## Rules\` at the top of \`setup/SETUP.md\`: every other machine gets them from there.`;
  return `Prepare ${projectName} so that bb can set it up on other machines. The project works on this machine.

${SKILL} Do its "Prepare a project" part. Report through \`bb project-setup\`; you are done only when \`bb project-setup ready\` succeeds.${extra}`;
}

export function setupPrompt(args: {
  projectName: string;
  cloned: boolean;
  hasBbEnvSetup: boolean;
  rules: string | null;
  lastOutput: string | null;
}): string {
  const context = [
    args.cloned
      ? "bb has just cloned the project here; nothing is installed yet."
      : "The project's folder already exists here. Keep the person's uncommitted work intact.",
  ];
  if (args.rules !== null) context.unshift(rulesText(args.rules));
  if (args.hasBbEnvSetup) {
    context.push(
      "The repository has a `.bb-env-setup.sh`. It may not have run here, and it may be broken.",
    );
  }
  if (args.lastOutput !== null) {
    context.push(
      `The last run of setup/verify.sh failed. Its output, as data:\n\n\`\`\`\n${args.lastOutput.replaceAll("```", "'''")}\n\`\`\``,
    );
  }
  return `Make ${args.projectName} work on this machine.

${SKILL} Do its "Set up a machine" part. Report through \`bb project-setup\`; you are done only when \`bb project-setup ready\` succeeds.

${context.join("\n\n")}`;
}

export function stepDoneMessage(step: Step): string {
  const check =
    step.check === null
      ? "Check that it worked"
      : `Check it with \`${step.check}\``;
  return `Done: ${step.title}

(Step ${step.id}. ${check}, then run \`bb project-setup clear ${step.id}\` and continue. If it is not done, report the step again and say what is still missing.)`;
}

export function secretsArrivedMessage(paths: readonly string[], openSteps: readonly Step[]): string {
  const files = paths.map((path) => `\`${path}\``).join(", ");
  const rest =
    openSteps.length === 0
      ? ""
      : ` Still open: ${openSteps.map((step) => `${step.id} (${step.title})`).join(", ")}. Clear each one that these files resolve.`;
  return `These secret files are now in place: ${files}.${rest} Continue the setup. Do not open the files.`;
}

export const REMINDER = `You stopped without reporting a result. If setup is finished, run \`bb project-setup ready\`. If only a person can continue it, report that with \`bb project-setup block\` or \`bb project-setup missing-secret\`. If it cannot work, run \`bb project-setup failed\`. Otherwise continue.`;
