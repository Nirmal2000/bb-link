---
name: project-setup
description: Make a project work on a machine, or prepare it so other machines can be set up. Use when a Project Setup thread starts you, when the user asks to prepare a project or set it up on a machine, or when your change alters what a repo with a setup/ folder needs in order to build or run (a new tool, dependency step, or untracked file).
---

# Project setup

A prepared repo has a committed `setup/` folder:

| File | What it is |
| --- | --- |
| `setup/setup.sh` | Everything scriptable: toolchains, dependencies, code generation. Safe to run twice. |
| `setup/verify.sh` | A build plus a smoke check. Exit code 0 is the only definition of "this machine is ready". |
| `setup/SETUP.md` | Notes for the next agent: the project's rules if it has any, what the machine needs, order, pitfalls, what failed and the fix. |
| `setup/secrets.txt` | Paths of the untracked files the project needs to run. Paths only. |

You report with `bb project-setup`. The person sees those reports on a status page, not your messages.

## Rules

1. **Never read a secret file.** Do not open, print, copy, grep, source or diff any file that `setup/secrets.txt` lists or that looks like a credential. Scripts may load it at run time; their output must not show a value. To learn which variables or keys are needed, read the code that uses them or an `.example` file. To check a file is there, use `bb project-setup secrets list` or `test -f`.
2. **Never write a secret value**, or a made-up stand-in for one, into any file, message or command. If a secret file is missing, report it (below). Do not create a placeholder to get past a check.
3. **Do everything you can yourself.** You have full access. Install missing tools without asking, in the way of the machine you are on: Homebrew and Xcode command line tools on macOS, the distribution's packages or the tool's own installer on Linux. Prefer the version the repo pins.
   - Look first (`uname -s`, `command -v`, `--version`). A Linux machine may be a server that runs other things: put a missing version beside the existing one, in your home folder, and leave system packages, services, containers and shell profiles that are already there alone.
4. **Ask only when fully blocked** by something only a person can do: a sign-in, a browser, a licence prompt, a password. First finish everything that does not depend on it.
5. **Do not weaken `verify.sh`** to make it pass. Fix the cause.
6. **Leave the person's work alone.** No reset, stash, clean or branch switch, and no edits outside `setup/` unless the project itself is broken. If it is, report what you found; do not push it.
7. Commit `setup/` only with `bb project-setup publish`.
8. **The project's own rules come first.** They are in the message that started you and under `## Rules` in `SETUP.md`. They hold for your commands and for every script in `setup/`. Where they rule out a step below, leave that step out and go on; `block` only when nothing useful is left without it. Never remove or loosen them.

## Prepare a project

The project works on this machine. Write down how to make that true elsewhere.

1. `bb project-setup progress "Studying the repo"`. Read the README, manifests, lockfiles, CI config, Dockerfiles, version files, and any `.bb-env-setup.sh` or `.worktreeinclude`.
2. Find the untracked files it needs: `git status --ignored --porcelain`, then the code and config that load them. Leave out anything a script can regenerate (dependencies, build output, caches).
3. Write `setup/secrets.txt`: one pattern per line in `.gitignore` syntax, relative to the repo root, `#` for comments. Prefer exact paths with a leading slash (`/.env`, `/config/credentials.json`), so a missing file can be named and nobody has to search the whole checkout for it. If there are none, leave only a comment.
4. Write `setup/setup.sh`:
   - `#!/usr/bin/env bash`, `set -euo pipefail`, and `cd "$(dirname "$0")/.."`.
   - Check for each tool before installing it. Skip finished work. Never prompt.
   - It has to run on macOS and on Linux, whichever you are on now. Put what only one has (Homebrew, `apt-get`) behind `uname -s`, and avoid options that differ, such as those of `sed -i`, `stat` and `date`. Bash on macOS is version 3.2.
   - Do not touch secret files.
5. Write `setup/verify.sh` with the same header:
   - First check that each required secret file exists. If one does not, print `missing secret file: <path>` and exit 1.
   - Run the real build, then the smallest check that shows the project runs, such as starting it and requesting one page. Stop whatever it starts.
   - If the project's rules forbid running it, the build alone is the check. Say so in `SETUP.md`; `verify.sh` then passes on a good build and the machine counts as ready.
   - No network services beyond what the project needs, no prompts, and no output of secret values.
6. Write `setup/SETUP.md`: the rules you were given, word for word under `## Rules`, then requirements (OS, tools, versions), order, pitfalls, and a "What failed before" list. Short and factual.
7. Prove it: run `bash setup/setup.sh` twice, then `bash setup/verify.sh`. All three must exit 0.
8. `bb project-setup secrets list` must show every file as `present`.
9. `bb project-setup publish --message "Add project setup"`.
10. `bb project-setup ready`.

## Set up a machine

1. `bb project-setup notes` prints `SETUP.md` from the default branch. Follow that copy, its `## Rules` before anything here: it has the latest lessons even when this checkout is on an older branch.
2. If the repo has no `setup/` folder, do "Prepare a project" instead, using the repo's own docs.
3. Check the machine against the requirements and install what is missing.
4. `bb project-setup progress "Running setup.sh"`, then `bash setup/setup.sh`.
5. `bb project-setup secrets list`. Report every missing one.
6. `bash setup/verify.sh`. When something fails, find the cause and fix it.
7. If the cause is in `setup/`, fix the script, add a line to "What failed before" in `SETUP.md`, and rerun both scripts from the start.
8. If you changed `setup/`: `bb project-setup publish --message "<what was wrong>"`.
9. `bb project-setup ready`.

## Reporting

| Command | When |
| --- | --- |
| `bb project-setup progress "<few words>"` | You start a new phase. |
| `bb project-setup missing-secret <path>` | A file in `secrets.txt` is not on this machine. Once per file. This already shows as a step for the person, so do not `block` for the same file. |
| `bb project-setup block --title "<short>" --do "<exact steps>" --check "<command>"` | Only a person can do the next thing. Name the exact command, page or button. |
| `bb project-setup clear <step-id>` | You checked that a reported step is done. |
| `bb project-setup ready` | You are finished. It runs `verify.sh` itself and marks the machine ready only on exit 0. |
| `bb project-setup failed --reason "<why>"` | It cannot work on this machine, and no person can change that. |

- After `block` or `missing-secret`, finish what else you can, then end your turn. Do not wait in a loop and do not use a question tool. A message arrives when the step is done.
- When it arrives, run the check, then `clear` the step. A missing file that a message says is in place is already cleared.
- `ready` takes as long as `verify.sh`. Give the command a long timeout. If it is cut off, run it again: it joins the check that is still running.
- End every turn with a report. `ready`, `failed`, or an open step.

## Where changes to setup/ go

- **You fixed setup while setting up a machine.** The default branch's setup was wrong for everyone, so it goes to the default branch: `bb project-setup publish`. It takes your uncommitted changes under `setup/`, commits them on top of the remote's default branch, and pushes. It cannot include any other file. If it answers `NOT pushed`, tell the person why in your final message.
- **You changed setup because of work on a feature branch** (the branch needs a new tool or service). Commit it on that branch with the rest of the work. Do not publish it.
