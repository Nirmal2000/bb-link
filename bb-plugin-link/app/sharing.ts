import type { LinkPerson } from "../src/rpc-contract";
import { putProject, putThread, type LinkCall, type ShareTarget } from "./store";

export async function shareTarget(
  call: LinkCall,
  target: ShareTarget,
  login: string,
): Promise<void> {
  if (target.kind === "thread") {
    const { state } = await call("threads.share", {
      threadId: target.id,
      login,
    });
    putThread(target.id, state);
  } else {
    const { state } = await call("projects.share", {
      projectId: target.id,
      login,
    });
    putProject(target.id, state);
  }
}

export async function removeFromTarget(
  call: LinkCall,
  target: ShareTarget,
  person: LinkPerson,
): Promise<void> {
  if (target.kind === "thread") {
    const { state } = await call("threads.removePerson", {
      threadId: target.id,
      userId: person.id,
    });
    putThread(target.id, state);
  } else {
    const { state } = await call("projects.removePerson", {
      projectId: target.id,
      userId: person.id,
    });
    putProject(target.id, state);
  }
}
