# Link

A bb plugin for sharing threads and projects between separate bb installs.
Each person runs their own unmodified bb with this plugin and signs in to the
same relay (`../relay`). The product and protocol are described in
[`../SPEC.md`](../SPEC.md); this file covers the plugin.

Status: the app half is complete against the RPC contract. The server half is
still being built. It can host and mirror threads over the development hub, but
sign-in, invites and project sharing are not connected to a relay yet. Until
then, use the canned data below to see the whole interface.

## What it adds to bb

- **Share thread** in a thread's menu: people shared with before, and a dialog
  to add someone.
- **People on thread rows**: up to four pictures at the right of the row, then
  "+N"; a row too narrow for them shows one picture and "+N". You are not
  pictured. Hover the pictures, or step to the row with Tab, to list everyone
  on the thread, host first. Ten people show at a time and the rest scroll
  (Page Up and Page Down from the keyboard). Escape closes the list.
- **Author names** above messages written by other people.
- **Offline host**: the row dims and the message box is locked, with a line
  saying why.
- **Sharing** page, invites on the home page, and a **Share project** command.

## Settings

In Settings → Plugins → Link:

- **Account**: the relay address, sign-in and sign-out.
- **People in the sidebar** (`sidebarPeople`): `right` (default) puts the
  pictures at the right of the row; `line` puts pictures and first names under
  the title, which needs Organize → Rows → Metadata turned on in the sidebar.

```
bb plugin config link set sidebarPeople line
```

## Layout

- `server.ts`, `src/`: the server half. `src/rpc-contract.ts` is the contract
  between the halves.
- `app.tsx`, `app/`: the browser half.
- `components/ui/`, `hooks/`, `lib/`: components vendored from bb's registry.

bb has no slot at the right of a thread row, so `app/row-styles.ts` draws the
pictures with CSS on bb's own row markup and `app/RowPeopleCard.tsx` finds them
by position. After a bb update, check the selectors in `app/row-styles.ts` and
`app/row-pictures.ts` first.

## Develop

```
npm install
npm run typecheck
npm test
bb plugin install .
bb plugin reload link   # after a change
```

Start bb with `LINK_FIXTURES=1` to replace the server half with canned data
(`src/rpc-fixture.ts`). It attaches to threads and projects by title: "Fix
checkout totals" has 3 people, "Plan the launch" 6, "Migrate the data
warehouse" 25, and "Import old invoices" has an offline host.
