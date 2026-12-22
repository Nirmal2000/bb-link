# bb-plugin-project-setup

Makes a project that works on one machine work on another. An agent does the
work and asks a person only when it needs one.

## The `setup/` folder in a repo

Committed, and follows the branch like any other code.

| File | Format |
| --- | --- |
| `setup/setup.sh` | Bash script, run as `bash setup/setup.sh` from anywhere in the repo. Installs toolchains and dependencies and generates code. Safe to run twice, never prompts, exits non-zero on failure. |
| `setup/verify.sh` | Bash script, run from the repo root with stdin closed. A build plus a smoke check. Exit code 0 means "this machine is ready"; anything else means it is not. Prints `missing secret file: <path>` when one is absent. Never prints a secret value. Stopped after 30 minutes. |
| `setup/SETUP.md` | Markdown for the agent: an optional `## Rules` section, requirements, order, pitfalls, and a "What failed before" list with each fix. Always read from the default branch. |
| `setup/secrets.txt` | Untracked files the project needs. One `.gitignore` pattern per line, relative to the repo root; `#` starts a comment and `!` excludes. Paths only. A leading slash (`/.env`) names one exact file. |

A project counts as prepared when `setup.sh` and `verify.sh` exist.

**Setup version**: `git rev-parse HEAD:setup`, the hash of the `setup/` tree.
With uncommitted changes under `setup/` it is `dirty-<hash of the files>`
instead, so an edited checkout never passes for the committed version.

**Rules**: `bb project-setup prepare --rules "Install and build only. Do not start
containers."` gives the agent rules that come before the skill, and has it write
them under `## Rules` in `SETUP.md`. Every later setup run, also one started by
joining a shared project, gets that section in its prompt. `setup --rules` adds
to it for one run.

## Status

One per project and machine: `not set up`, `setting up`, `needs you`, `ready`,
`failed`, `setup changed`. It is display only and never stops a thread.
`needs you` means a reported step is open. `setup changed` means the checkout's
setup version differs from the one verified.

`v1.checkoutStatus` answers the same question for another folder of the project
on that machine, such as a worktree.

## For agents

`skills/project-setup/SKILL.md` has the procedure and the rules. Agents report
with `bb project-setup`: `progress`, `block`, `missing-secret`, `clear`,
`publish`, `ready`, `failed`. `bb project-setup --help` lists everything.

- `ready` runs `verify.sh` itself and refuses while `setup/` is uncommitted.
- `publish` builds its commit in a temporary index on top of the remote's
  default branch, so it cannot contain a file outside `setup/`. It refuses when
  `setup/` contains a value from a secret file. With no remote, or a refused
  push, the commit stays local and the command says so.

Setup threads run with `permissionMode: "full"`. The plugin settings
`providerId` and `model` choose the agent.

## Calling it from another plugin

`bb.sdk.plugins.callRpc` calls another plugin's RPC handlers. Schemas are in
`src/rpc-contract.ts`.

```ts
await bb.sdk.plugins.callRpc({
  pluginId: "project-setup",
  method: "v1.setUpMachine",
  input: { projectId, hostId, clone: { gitRemoteUrl } },
  outputSchema: rpcContract["v1.setUpMachine"].output,
});
```

| Function | Method and input | Result |
| --- | --- | --- |
| `prepareProject(projectId, hostId, { rules? })` | `v1.prepareProject` `{ projectId, hostId, rules? }` | `{ started: true }` |
| `setUpMachine(projectId, hostId, { clone?, rules? })` | `v1.setUpMachine` `{ projectId, hostId, clone?: { gitRemoteUrl }, rules? }` | `{ started: true }` |
| `recheck(projectId, hostId)` | `v1.recheck` `{ projectId, hostId }` | `{ started: true }` |
| `getStatus(projectId)` | `v1.getStatus` `{ projectId }` | The project with every machine's status and open steps |
| | `v1.listStatuses` `null` | `{ projects }` |
| | `v1.checkoutStatus` `{ projectId, hostId, path }` | `{ status, version, verifiedVersion }` |
| | `v1.stepDone` `{ stepId }` | `{ ok: true }` |

The first three start work and return at once: a plugin call gives up after
75 seconds and setup takes longer. Read the result with `v1.getStatus`; the
plugin publishes the realtime signal `status-changed` with `{ projectId }`
after each change. Without `clone`, `setUpMachine` clones the project's own
git remote. A second call while an agent is working does nothing.

### Secret files

Only the plugin with id `link` may call these; every other caller gets
`forbidden` (`SECRET_CALLERS` in `server.ts`). bb verifies the caller.

| Method and input | Result |
| --- | --- |
| `v1.secrets.list` `{ projectId, hostId }` | `{ files, skipped, missing, tracked }`: paths, sizes and modes |
| `v1.secrets.hash` `{ projectId, hostId }` | `{ hash }`, the same hash `pack` returns |
| `v1.secrets.requests` `{ projectId }` | `{ requests: [{ hostId, path }] }`: files agents reported missing |
| `v1.secrets.pack` `{ projectId, hostId, paths? }` | `{ bundleBase64, hash }` |
| `v1.secrets.unpack` `{ projectId, hostId, bundleBase64 }` | `{ files: [{ path, action }] }` |

- `unpack` also clears the requests its files answer and tells the waiting
  agent to continue.
- `pack` with `paths` packs those files instead of the listed ones. A path that
  is not a regular, untracked file inside the project folder is left out.
- The bundle is plaintext. The caller must seal it before it leaves the server.
- It goes from the machine to the server over bb's machine connection, and
  between two plugins over bb's local HTTP API.
- Never included: files git tracks, symbolic links, anything in `setup/`.
- Refused on unpack: absolute paths, `..`, `.git`, `setup/`, symbolic links on
  the way, a path git tracks. All entries are checked before the first write.
- Limits: 500 files, 64 MB.

Bundle layout: `BBSECRETS1\n`, a big-endian uint32 header length, a JSON header
`{ version: 1, files: [{ path, size, mode }] }`, then each file's bytes in
order. The hash is the SHA-256 of the whole bundle. The same paths, modes and
bytes always give the same hash. Each machine hashes what its own
`setup/secrets.txt` lists, so compare hashes only between checkouts with the
same list.

## `.bb-env-setup.sh`

bb runs it before the first thread in a checkout that bb cloned, and that
thread does not start when the script fails. The agent has to be able to start
there to repair it, so after cloning such a repo the plugin registers the folder
again as an ordinary one, in which bb does not run the script.

## Development

```
npm install
npm run typecheck
npm test
bb plugin install .
```

`host.ts` and `src/host/` run on each machine; `server.ts` and the rest of
`src/` run in the bb server; `app.tsx` and `app/` are the screen.
