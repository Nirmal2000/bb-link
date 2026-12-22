/**
 * Where a thread shared on its own sits in the sidebar: a section per owner
 * and project, e.g. "storefront · Ana". bb shows sections in its default
 * (chronological) organization; organized by project or machine, a mirror is
 * listed under Threads instead.
 */
import type { LinkPerson } from "../rpc-contract.ts";
import type { ShareStore } from "./share-store.ts";

export interface SectionsApi {
  list(): Promise<{ id: string; name: string }[]>;
  create(args: { name: string }): Promise<{ id: string }>;
}

export function createSections(api: SectionsApi, store: ShareStore) {
  return {
    /** The section's id. Made on first use, and made again if the person removed it. */
    async sectionFor(owner: LinkPerson, projectName: string): Promise<string> {
      const known = store.section(owner.id, projectName);
      const sections = await api.list();
      if (known !== null && sections.some((section) => section.id === known)) return known;
      const project = projectName.trim() || "Shared";
      const firstName = owner.name.trim().split(/\s+/u)[0] || owner.login;
      let id: string | null = null;
      // The second name is for two people with the same first name.
      for (const name of [`${project} · ${firstName}`, `${project} · ${owner.name.trim() || owner.login} (@${owner.login})`]) {
        const taken = sections.find((section) => section.name === name);
        if (taken !== undefined && ![null, owner.id].includes(store.sectionOwner(taken.id))) continue;
        id = taken?.id ?? (await api.create({ name })).id;
        break;
      }
      if (id === null) throw new Error(`no free section name for ${projectName} of ${owner.login}`);
      store.setSection(owner.id, projectName, id);
      return id;
    },
  };
}
