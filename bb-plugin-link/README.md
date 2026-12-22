# Link

A bb plugin for sharing threads and projects between separate bb installs.
Each person runs their own unmodified bb with this plugin and signs in to the
same relay (`../relay`). The product and protocol are described in
[`../SPEC.md`](../SPEC.md); this file covers the plugin.

To install it and sign in, see [`../docs/INSTALL.md`](../docs/INSTALL.md).

Thread and project sharing work over the relay. Sharing a project also needs the
Project Setup plugin (`../bb-plugin-project-setup`) in every member's bb: it
reads and writes the secret files and runs the setup.

## What it adds to bb

- **Share thread** in a thread's menu: people shared with before, and a dialog
  to add someone.
- **People on thread rows**: up to four pictures at the right edge of the row,
  then "+N"; a row too narrow for them shows one picture and "+N". You are not
  pictured. Hovering the row slides them left to make room for bb's buttons.
  Hover the pictures, or step to the row with Tab, to list everyone on the
  thread, host first. Escape closes the list.
- **Author names** above messages written by other people.
- **A shared thread is a real thread** in the other person's sidebar, in a
  section named after the project and the owner. They can write, attach files,
  stop a run, and answer approvals and questions. Sections the plugin made have
  no **New thread** button and go away with their last thread.
- **A line above the message box, and a locked box,** when a thread can only be
  read: the owner stopped sharing, you are signed out, this bb is not connected
  to the relay, the owner's bb is offline, or earlier messages are still being
  copied.
- **Sharing** page, invites on the home page, and a **Share project** command.

## Settings

In Settings, Plugins, Link:

- **Account**: the relay address first, then whichever sign-ins that relay
  offers.
- **People in the sidebar** (`sidebarPeople`): `right` (default) puts the
  pictures at the right of the row; `line` puts pictures and first names under
  the title, which needs Organize, Rows, Metadata turned on in the sidebar.

```
bb plugin config link set sidebarPeople line
```

`bb link --help` lists the terminal commands.

## Limits

- **History** is copied whole, oldest first, because bb can only add to the end
  of a thread. 1,500 turns (10 MB) took 35 seconds between two bbs on one
  computer, and 171 seconds from a Mac to a small Linux server: the time goes
  into the receiving bb storing the rows, not into the network. Sending waits until the copy is complete. A copy continues where it
  stopped if either bb restarts.
- **One message** of text is cut after 400,000 characters. **One tool output**
  is cut by bb itself after 32,000. The copy says how much is missing.
- **A connection that goes silent** without closing is noticed after up to 90
  seconds. Until then the owner still looks online; a message sent then fails
  after 15 seconds with "did not answer", and can still
  arrive when the connection comes back: the copy then shows it twice, the
  owner's thread once.
- **Files** in one message: 20 MB together. Other guests see their names only.
- **Questions** asked through bb's question form reach guests. Forms of other
  plugins do not; the owner answers those.
- **Side chats** cannot be started from a shared thread. bb still shows the
  button and then says so.
- Your own threads on another computer of yours are not shown here.
- Both sides need the same thread protocol version (`CHANNEL_PROTOCOL` in
  `src/protocol/channel.ts`). If not, the log says "runs another version of the
  link plugin" and nothing streams.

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
