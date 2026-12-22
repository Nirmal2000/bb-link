# Join bb-link

Three steps. You need a GitHub account and access to this repository.

## 1. Install bb

Download the [desktop app](https://github.com/get-bb/bb/releases/tag/desktop-latest),
or run `npx bb-app@latest`. You need bb 0.52 or newer.

## 2. Install the two plugins and sign in

Open any thread in bb and send it this message. The agent runs the commands for
you, because the `bb` command always works inside a thread:

```text
Run these three commands and show me the userCode from the last one:

bb plugin install "git:https://github.com/Nirmal2000/bb-link.git@master" --subdirectory bb-plugin-link --yes
bb plugin install "git:https://github.com/Nirmal2000/bb-link.git@master" --subdirectory bb-plugin-project-setup --yes
bb link sign-in https://bb-link.38.45.80.146.sslip.io
```

You can also run them in your own terminal if `bb` is on your PATH (Settings
has a switch that installs it).

## 3. Enter the code on GitHub

Open <https://github.com/login/device>, type the code and approve. bb notices by
itself. Then tell the person who invited you your GitHub username.

That is all. Threads and projects shared with you appear in your sidebar. The
first share from a new person waits on your home page until you accept it.

## If something fails

- **The install cannot read the repository.** It is private. Ask its owner to
  add you, accept the invite on GitHub, then run `gh auth login` and
  `gh auth setup-git` once on your machine.
- **A shared project does not clone.** Your machine needs git access to that
  project's repository without a password prompt. For GitHub, `gh auth login`
  and `gh auth setup-git` do it. Then run `bb link project-retry <project-id>`.

## Good to know

- When someone shares a project, your bb clones it into `checkouts/<project>`
  in bb's data folder, writes its secret files and starts an agent that installs
  what it needs. That agent has full access to your machine.
- To share your own thread: open its menu, **Share thread**, **Add a person…**,
  and enter their GitHub username. They must have signed in once.
- Everyone should update together, because two different versions of `link` may
  not talk to each other: `bb plugin update link` and
  `bb plugin update project-setup`.
- `bb plugin remove link` deletes its data, including your sign-in.

Running your own relay is a separate page: [RUN-RELAY.md](RUN-RELAY.md).
