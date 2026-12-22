# bb-link: sharing threads and projects between separate bb installs

This is the working spec. It states what the product does, how the parts fit,
and which part owns what. Keep it current when a decision changes.

## Product behaviour

Every person runs their own, **unmodified** bb (official build). Nothing here
may require a forked bb. A person installs two plugins and signs in to a relay.

Sharing a thread
- Any existing thread can be shared from the thread's menu (next to Archive and
  Delete): "Share thread" lists people shared with before, plus "Add a person".
- The invited person accepts the first invite from someone new; later invites
  from that person are accepted automatically.
- The shared thread appears in the invited person's own sidebar, under a
  heading with the project's name and the owner's name. It is a real thread in
  their bb: title, running indicator and unread dot work natively. It opens in
  the normal conversation view and streams live, including activity they did
  not start.
- They can type in it, stop a run, and answer its approvals and questions.
  Nothing else of the owner's is visible to them.
- The agent is told who wrote each message. The visible message stays clean.
- Each message shows its author's name. Thread rows show the participants'
  icons on the right.
- When the owner's bb is offline the invited person can still open and read the
  thread. Its row is dimmed and the message box is read-only with a line saying
  why.
- Only the person whose machine runs a thread can share it.

Sharing a project
- The invited person sees every thread of the project, from every member's
  machines, live, and can take part in any of them.
- One click: after accepting, their bb creates the project, clones the repo,
  receives the project's secret files, and runs agent-driven setup. They are
  assumed to have access to the git repo; if not, it fails and says so.
- Secrets are whatever untracked files the project needs (.env, JSON
  credentials, certificates, anything). The agent works out which files; nobody
  types a secret anywhere. Secrets stay in sync between members and are sealed
  so the relay cannot read them.
- Members create threads on their **own** machines. Such a thread is a normal
  thread in their bb and is shared with the other members automatically.
- Only the person who shared a project adds members.
- The clone goes to the machine the member's bb server runs on, into bb's own
  checkouts folder. A project with the same git remote is used instead.
- Secret files travel as one set, up to 64 MB and 500 files. The newest set
  wins: "newest" is the time its bb noticed the edit. Deleting a secret file is
  not passed on.
- Without a `setup/` folder the threads are shared, no secret files are sent,
  and the member's setup agent works from the repo's own docs. It can ask the
  owner's bb for an untracked file by its path.

Agent-driven setup (works without sharing too)
- The repo carries a `setup/` folder: `setup.sh` (safe to run twice),
  `verify.sh` (exit code is the definition of ready), `SETUP.md` (agent notes:
  requirements, order, pitfalls), `secrets.txt` (paths of secret files, one per
  line, gitignore syntax; paths only).
- "Prepare project": on a machine where the project works, an agent writes
  those files.
- "Set up on a machine": the agent checks requirements, runs setup, runs
  verify, fixes what breaks and updates the setup files. It does everything it
  can without asking (including installing tools). It talks to the user only
  when fully blocked (a sign-in, something needing a browser).
- Status per project and machine: not set up / setting up / needs you / ready /
  failed. Status is display only and never blocks starting a thread.
- Setup files follow the branch. A machine's "ready" records which version of
  `setup/` it was verified with; a branch with different setup files shows
  "setup changed" and setup reruns. Fixes found while adding a machine are
  pushed to the default branch, limited to `setup/`. Learned notes are always
  read from the default branch.

Out of scope for now: usage ledger, starting a thread on another person's
machine, revoking secrets already delivered, keychain-held signing identities.

## Parts

```
relay/                      Node service everyone connects to. Knows users, nodes,
                            shares, invites, presence. Routes opaque frames.
                            Stores sealed blobs. Knows nothing about bb.
bb-plugin-link/             The sharing plugin (id: link). Server part + app part.
  src/protocol/             Relay wire protocol + crypto. Single source of truth;
                            relay/ imports it by relative path.
  src/relay-client.ts       Connection to the relay (reconnect, requests, frames).
  src/host/                 Owner side: stream a thread out, put remote messages in.
  src/guest/                Invited side: the "link" provider that mirrors a thread.
  src/control/              Account, relay connection, shares, invites; RPC and `bb link`.
  src/state/                Plugin's own SQLite tables (migrations.ts is the one list).
  src/rpc-contract.ts       RPC between the app part and the server part.
  app.tsx, app/             UI: share menu, dialogs, author labels, composer lock,
                            sidebar styling.
bb-plugin-project-setup/    The setup plugin (id: project-setup).
docs/INSTALL.md             For people joining.
docs/RUN-RELAY.md           For whoever runs the relay.
tools/                      bbt, test-instance (throwaway bb copies).
```

## Decisions of the control plane

- The relay's lists are the truth. Pushes and `share.list`/`channel.list` fill
  maps; `converge` (`src/control/shares.ts`) makes streams and mirrors match.
- A mirror sits in the Personal project, in a sidebar section named
  "<project> · <owner's first name>", one per owner and project. bb shows
  sections in its default (chronological) organization only.
- When sharing ends, the mirror is kept, marked ended: readable, sends refused.
  Sharing the same thread again continues in that same copy. Deleting the copy
  leaves the share.
- The key pair and the sign-in token are 0600 files in the plugin's own
  directory. The node id is one per relay account and survives a reinstall.
- A person's own threads on another computer of theirs are not mirrored.
- The relay address is not a bb setting. It is asked for first under Account,
  checked, and kept in the plugin's key-value store.
- The server tells the app why a copy is read-only (`ended`, `copying`); the
  app adds "signed out" and "not connected" itself.
- Sections the plugin made go away with their last thread and show no "New
  thread" button. Sections it found are kept.

## Decisions of the thread stream (`src/protocol/channel.ts`, version 2)

- The whole history is copied, in parts of about 4 million characters, oldest
  first: a bb thread only grows at its end. The copy remembers how far it got
  and continues there. Nobody can send into it until it is complete.
- Text that has to be cut says how much is missing, never silently.
- A question the agent asks through bb's form is forwarded as a form and drawn
  by the plugin's own renderer in the mirror. The first answer wins.
- A run stopped on either side is recorded on both.
- Files from a guest travel in 1 MB parts, 20 MB per message, and are attached
  to the owner's message.
- Warnings outside any turn stay on the owner's side; they can name local paths.

## Terms

- **User**: a person, identified by the relay (GitHub login in production).
- **Node**: one bb install belonging to a user. Has a stable id and a keypair.
- **Share**: a thread share or a project share, owned by one user, with members.
- **Channel**: one thread's stream. Id is `<hostNodeId>:<hostThreadId>`. A
  thread share has one channel. A project share has one per thread, across the
  members' nodes.
- **Host node**: the node whose bb actually runs a channel's thread.
- **Mirror**: the local stand-in thread for a channel on a non-host node. It
  uses the plugin's own provider (`link`), placed in the bb server process.

## Ground rules from the audit of bb 0.52.0 (source, read-only reference: ~/Desktop/bb-link-wt/bb-src)

- A provider registered with `experimental_placement: "server"` and
  `experimental_serverBridge` gives threads that need no machine and no
  environment. Contract: `packages/plugin-sdk/src/server-bridge-contract.ts`.
  Working example: `plugins/bb-harness/server.ts`. Test that pins the
  behaviour: `apps/server/test/providers/server-placed-provider.test.ts`
  (A4: the bridge opens a turn by itself).
- A plugin reads a thread as the app draws it with `bb.sdk.threads.timeline`
  (`afterTag` gives deltas); `bb.sdk.subscribe({event:"thread:changed",
  threadId})` signals changes without content.
- `bb.sdk.threads.send` accepts structured input; a text part with
  `visibility: "agent-only"` reaches the agent and is hidden in the timeline.
  A plugin-sent message without `senderThreadId` is an ordinary user message.
- Visible text that starts with `[bb message from thread:` is treated as an
  agent message. Strip or escape it in remote people's text.
- Raw `client/turn/requested` events contain agent-only parts. Never forward
  raw events to another person; forward the timeline.
- A thread's menu takes plugin actions with a choice list:
  `app.slots.experimental_threadAction`.
- Author labels: `app.slots.experimental_messageMetadata`.
- Composer: `useComposer().setInputLock(true)` makes the box read-only (it does
  not stop Send of an existing draft); a composer banner explains;
  `bb.experimental_hooks.on("message.dispatch")` can `reject` with a message.
- Sidebar rows: no slot draws on the right of the title or dims a row. Use a
  content script that injects one `<style>` keyed on
  `[data-sidebar-thread-id="…"]` (documented attribute). Fallback:
  `experimental_threadRowMetadata` (line under the title).
- A project needs a local folder; the sidebar also has user-defined sections.
  A mirror for a thread share lives in the Personal project inside a section.
- Project secret values in bb's own env store cannot be read back by a plugin.
  Secrets here are files, read and written on the machine by the plugin.
- Plugins are full-trust server code; a plugin holds its long-lived relay
  connection in `bb.background.service`.

## Testing

Never touch the user's daily bb (port 38886, `~/.bb`). Use the throwaway
copies only:

```
tools/test-instance start|stop|status <a|b|c|d|e>     # ports 48801..48805
tools/bbt <a|b|c|d|e> <bb args…>                       # bb CLI against a copy
```

`bbt` strips every `BB_*` variable from the environment first. Never call the
bare `bb` command for anything that writes.

Test threads run real agents on this machine's accounts. Use the cheapest
model that proves the point and keep prompts tiny.
