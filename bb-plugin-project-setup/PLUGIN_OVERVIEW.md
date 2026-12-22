Set up a project once, and an agent can repeat it on every other machine.

## What you get

- A **Project setup** page with each project, each machine and its status.
- **Prepare project** has an agent study a project where it works and write down
  how to set it up.
- **Set up on this machine** clones the project if needed and has an agent
  install what is missing until the project builds and runs.
- **Re-check** tests a machine again without an agent.

## When it needs you

The agent installs tools and fixes problems itself. A sign-in, a licence prompt
or a missing secret file shows up as a step with exact instructions. Do it, press
**I've done this**, and the agent continues.

## What it stores

The instructions live in a `setup/` folder in your repository. Secret files are
listed there by path only; their contents are never stored or shown.
