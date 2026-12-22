/** The plugin's SQLite database, shared by the data plane and the control plane. */

/** Append-only: a statement's place in the list is its id, and a released one is never edited. */
export const MIGRATIONS: string[] = [
  `CREATE TABLE hosted_threads (
     thread_id TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL UNIQUE,
     intro_sent INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE host_messages (
     message_id TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     person TEXT NOT NULL,
     node_id TEXT NOT NULL,
     label TEXT NOT NULL,
     text TEXT NOT NULL,
     state TEXT NOT NULL,
     queued_id TEXT,
     seq INTEGER,
     row_id TEXT,
     error TEXT,
     created_at INTEGER NOT NULL
   )`,
  `CREATE INDEX host_messages_thread ON host_messages (thread_id, row_id)`,
  `CREATE TABLE mirrors (
     thread_id TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL UNIQUE,
     host_user TEXT NOT NULL,
     title TEXT NOT NULL,
     project_name TEXT NOT NULL,
     turn_open INTEGER NOT NULL DEFAULT 0,
     host_turn_id TEXT
   )`,
  `CREATE TABLE mirror_rows (
     thread_id TEXT NOT NULL,
     row_id TEXT NOT NULL,
     phase TEXT NOT NULL,
     generation INTEGER NOT NULL DEFAULT 0,
     base INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (thread_id, row_id)
   ) WITHOUT ROWID`,
  `CREATE TABLE local_messages (
     message_id TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     request_id TEXT NOT NULL,
     state TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE mirror_authors (
     thread_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     person TEXT NOT NULL,
     PRIMARY KEY (thread_id, seq)
   ) WITHOUT ROWID`,
  `CREATE TABLE mirror_requests (
     thread_id TEXT NOT NULL,
     interaction_id TEXT NOT NULL,
     local_id TEXT NOT NULL,
     PRIMARY KEY (thread_id, interaction_id)
   ) WITHOUT ROWID`,
  `ALTER TABLE mirrors ADD COLUMN ended INTEGER NOT NULL DEFAULT 0`,
  // The relay's answer to share.list and channel.list, for showing shares while it cannot be reached.
  `CREATE TABLE shares (
     share_id TEXT PRIMARY KEY,
     share TEXT NOT NULL
   )`,
  `CREATE TABLE channels (
     channel_id TEXT PRIMARY KEY,
     channel TEXT NOT NULL
   )`,
  // Shares whose local copy the person deleted; the relay may not know yet.
  `CREATE TABLE left_shares (share_id TEXT PRIMARY KEY)`,
  // Sidebar sections made for shared threads.
  `CREATE TABLE sections (
     owner_id TEXT NOT NULL,
     project_name TEXT NOT NULL,
     section_id TEXT NOT NULL,
     PRIMARY KEY (owner_id, project_name)
   )`,
  // This bb's id on a relay. One per account, because the relay ties a node id to one user for good.
  `CREATE TABLE node_ids (
     relay_url TEXT NOT NULL,
     user_id TEXT NOT NULL,
     node_id TEXT NOT NULL,
     PRIMARY KEY (relay_url, user_id)
   )`,
  `CREATE TABLE contact_uses (
     user_id TEXT PRIMARY KEY,
     used_at INTEGER NOT NULL
   )`,
  // Copies of a shared project's threads that the person deleted; they are not made again.
  `CREATE TABLE dismissed_channels (
     channel_id TEXT PRIMARY KEY,
     share_id TEXT NOT NULL
   )`,
  // Shared projects of this bb: local project, join progress, version of the secret files (no contents).
  `CREATE TABLE project_links (
     share_id TEXT PRIMARY KEY,
     link TEXT NOT NULL
   )`,
  // The last host row up to which the copy is complete, in the host's order.
  `ALTER TABLE mirrors ADD COLUMN copied_to TEXT`,
  // Whether the plugin made the section (1) or found one of that name (0).
  `ALTER TABLE sections ADD COLUMN made INTEGER NOT NULL DEFAULT 1`,
];
