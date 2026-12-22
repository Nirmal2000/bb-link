/** What the control plane remembers across restarts (tables in `state/migrations.ts`). */
import { randomUUID } from "node:crypto";
import type BetterSqlite3 from "better-sqlite3";
import type { RelayChannel, RelayShare } from "../protocol/messages.ts";

export type ShareStore = ReturnType<typeof createShareStore>;

export function createShareStore(db: BetterSqlite3.Database) {
  const get = (sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as Record<string, string> | undefined;
  const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args) as Record<string, string>[];
  const run = (sql: string, ...args: unknown[]) => void db.prepare(sql).run(...args);

  return {
    load: () => ({
      shares: all("SELECT share FROM shares").map((row) => JSON.parse(row.share!) as RelayShare),
      channels: all("SELECT channel FROM channels").map((row) => JSON.parse(row.channel!) as RelayChannel),
    }),
    save(shares: Iterable<RelayShare>, channels: Iterable<RelayChannel>): void {
      db.transaction(() => {
        run("DELETE FROM shares");
        run("DELETE FROM channels");
        for (const share of shares) run("INSERT INTO shares (share_id, share) VALUES (?, ?)", share.id, JSON.stringify(share));
        for (const channel of channels) {
          run("INSERT INTO channels (channel_id, channel) VALUES (?, ?)", channel.id, JSON.stringify(channel));
        }
      })();
    },

    left: () => all("SELECT share_id FROM left_shares").map((row) => row.share_id!),
    addLeft: (shareId: string) => run("INSERT OR IGNORE INTO left_shares (share_id) VALUES (?)", shareId),
    removeLeft: (shareId: string) => run("DELETE FROM left_shares WHERE share_id = ?", shareId),

    /** Copies of a shared project's threads that the person deleted. */
    isDismissed: (channelId: string) => get("SELECT share_id FROM dismissed_channels WHERE channel_id = ?", channelId) !== undefined,
    dismiss: (channelId: string, shareId: string) =>
      run("INSERT OR REPLACE INTO dismissed_channels (channel_id, share_id) VALUES (?, ?)", channelId, shareId),
    forgetDismissed: (shareId: string) => run("DELETE FROM dismissed_channels WHERE share_id = ?", shareId),

    /** What this bb knows about each shared project (`projects.ts`). */
    projectLinks: () => all("SELECT link FROM project_links").map((row) => JSON.parse(row.link!) as unknown),
    saveProjectLink: (shareId: string, link: object) =>
      run("INSERT OR REPLACE INTO project_links (share_id, link) VALUES (?, ?)", shareId, JSON.stringify(link)),
    removeProjectLink: (shareId: string) => run("DELETE FROM project_links WHERE share_id = ?", shareId),

    section: (ownerId: string, projectName: string) =>
      get("SELECT section_id FROM sections WHERE owner_id = ? AND project_name = ?", ownerId, projectName)?.section_id ?? null,
    /** `made`: this plugin made the section, so it may also remove it. */
    setSection: (ownerId: string, projectName: string, sectionId: string, made: boolean) =>
      run(
        "INSERT OR REPLACE INTO sections (owner_id, project_name, section_id, made) VALUES (?, ?, ?, ?)",
        ownerId,
        projectName,
        sectionId,
        made ? 1 : 0,
      ),
    sectionIds: () => all("SELECT DISTINCT section_id FROM sections").map((row) => row.section_id!),
    madeSections: () => all("SELECT DISTINCT section_id FROM sections WHERE made = 1").map((row) => row.section_id!),
    removeSection: (sectionId: string) => run("DELETE FROM sections WHERE section_id = ?", sectionId),
    /** Whose shared threads a section holds; null for a section the person made. */
    sectionOwner: (sectionId: string) => get("SELECT owner_id FROM sections WHERE section_id = ?", sectionId)?.owner_id ?? null,

    nodeId(relayUrl: string, userId: string): string {
      const known = get("SELECT node_id FROM node_ids WHERE relay_url = ? AND user_id = ?", relayUrl, userId);
      if (known !== undefined) return known.node_id!;
      const nodeId = randomUUID();
      run("INSERT INTO node_ids (relay_url, user_id, node_id) VALUES (?, ?, ?)", relayUrl, userId, nodeId);
      return nodeId;
    },

    contactUses: () =>
      new Map(all("SELECT user_id, used_at FROM contact_uses").map((row) => [row.user_id!, Number(row.used_at)])),
    useContact: (userId: string) => run("INSERT OR REPLACE INTO contact_uses (user_id, used_at) VALUES (?, ?)", userId, Date.now()),
  };
}
