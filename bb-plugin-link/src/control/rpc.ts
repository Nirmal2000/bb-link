/** The server half of `LinkRpc`. */
import { experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { LinkPerson } from "../rpc-contract.ts";
import { linkRpcContract } from "../rpc-schemas.ts";
import { LinkError } from "./errors.ts";
import type { Control } from "./index.ts";

export function registerLinkRpc(bb: BbPluginApi, { account, shares, projects, links }: Control): void {
  /** Expected failures reach the app with their message and are not counted as plugin errors. */
  async function answer<T>(work: () => T | Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw error instanceof LinkError ? new Refusal({ code: error.code, message: error.message }) : error;
    }
  }

  bb.rpc.register(linkRpcContract, {
    "account.status": () => account.status(),
    "account.setRelay": ({ relayUrl }) => answer(() => account.setRelay(relayUrl)),
    "account.signInDev": ({ relayUrl, login, name }) => answer(() => account.signInDev(relayUrl, login, name)),
    "account.signInStart": ({ relayUrl }) => answer(() => account.signInStart(relayUrl)),
    "account.signOut": () => answer(() => account.signOut()),
    "contacts.list": () => answer(async () => ({ people: await shares.contacts() })),
    "threads.linked": () => ({ threads: shares.linked(), sections: shares.sections() }),
    "threads.state": ({ threadId }) => answer(() => shares.threadState(threadId)),
    "threads.share": ({ threadId, login }) => answer(async () => ({ state: await shares.share(threadId, login) })),
    "threads.removePerson": ({ threadId, userId }) =>
      answer(async () => ({ state: await shares.removePerson(threadId, userId) })),
    "threads.authors": ({ threadId }) => {
      const me = account.me()?.id;
      const authors: Record<string, LinkPerson> = {};
      for (const [seq, author] of Object.entries(links.authors(threadId))) if (author.id !== me) authors[seq] = author;
      return { authors };
    },
    "invites.list": () => ({ invites: shares.invites() }),
    "invites.accept": ({ shareId }) => answer(async () => (await shares.accept(shareId), {})),
    "invites.decline": ({ shareId }) => answer(async () => (await shares.decline(shareId), {})),
    "projects.linked": () => ({ projects: projects.linked() }),
    "projects.share": ({ projectId, login }) => answer(async () => ({ state: await projects.share(projectId, login) })),
    "projects.removePerson": ({ projectId, userId }) =>
      answer(async () => ({ state: await projects.removePerson(projectId, userId) })),
  });
}
