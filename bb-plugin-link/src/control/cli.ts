/** `bb link …`: the same calls as the app's, for support and testing. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { errorText } from "../serial.ts";
import { LinkError } from "./errors.ts";
import type { Control } from "./index.ts";

interface Command {
  usage: string;
  summary: string;
  args: number;
  run(...args: string[]): unknown;
}

export function registerLinkCli(bb: BbPluginApi, { account, shares, links }: Control): void {
  async function remove(threadId: string, login: string) {
    const { state } = await shares.threadState(threadId);
    const wanted = login.replace(/^@/u, "").toLowerCase();
    const found = [...(state?.people ?? []), ...(state?.pending ?? [])].find((entry) => entry.login.toLowerCase() === wanted);
    if (found === undefined) throw new LinkError(`${login} is not on this thread.`, "not_found");
    return shares.removePerson(threadId, found.id);
  }
  const commands: Record<string, Command> = {
    status: {
      usage: "",
      summary: "Show the account and every shared thread",
      args: 0,
      run: () => ({ account: account.status(), threads: shares.linked(), invites: shares.invites().length }),
    },
    "sign-in": {
      usage: "<relay-url> [developer-username [name…]]",
      summary: "Sign in with GitHub, or by name on a developer relay",
      args: 1,
      run: (relayUrl, login, ...name) =>
        login === undefined ? account.signInStart(relayUrl!) : account.signInDev(relayUrl!, login, name.join(" ") || undefined),
    },
    "sign-out": { usage: "", summary: "Sign out", args: 0, run: () => account.signOut() },
    share: { usage: "<thread-id> <username>", summary: "Share a thread with a person", args: 2, run: (id, login) => shares.share(id!, login!) },
    remove: { usage: "<thread-id> <username>", summary: "Take a person off a thread", args: 2, run: (id, login) => remove(id!, login!) },
    people: { usage: "<thread-id>", summary: "Show who is on a thread", args: 1, run: (id) => shares.threadState(id!) },
    contacts: { usage: "", summary: "Show people shared with before", args: 0, run: () => shares.contacts() },
    invites: { usage: "", summary: "Show invites waiting for an answer", args: 0, run: () => shares.invites() },
    accept: { usage: "<share-id>", summary: "Accept an invite", args: 1, run: (id) => shares.accept(id!) },
    decline: { usage: "<share-id>", summary: "Decline an invite", args: 1, run: (id) => shares.decline(id!) },
    authors: { usage: "<thread-id>", summary: "Show who wrote the messages of other people", args: 1, run: (id) => links.authors(id!) },
  };
  const usage = (name: string) => `bb link ${name} ${commands[name]!.usage}`.trim();

  bb.cli.register({
    name: "link",
    summary: "Share threads with people who run their own bb",
    commands: Object.entries(commands).map(([name, command]) => ({ name, summary: command.summary, usage: usage(name) })),
    async run(argv) {
      const [name = "", ...args] = argv;
      const command = Object.hasOwn(commands, name) ? commands[name]! : null;
      if (command === null) return { exitCode: 1, stderr: Object.keys(commands).map(usage).join("\n") };
      if (args.length < command.args) return { exitCode: 1, stderr: `Usage: ${usage(name)}` };
      try {
        const result = await command.run(...args);
        return { exitCode: 0, stdout: result === undefined ? "ok" : JSON.stringify(result, null, 2) };
      } catch (error) {
        return { exitCode: 1, stderr: errorText(error) };
      }
    },
  });
}
