import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS as THREAD_ACTION_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { AccountSettings } from "./app/AccountSettings";
import { AgentQuestion } from "./app/AgentQuestion";
import { ReadOnlyBanner } from "./app/ReadOnlyBanner";
import { HomeInvites, useInviteBadge } from "./app/Invites";
import { LinkSync } from "./app/LinkSync";
import { MessageAuthor } from "./app/MessageAuthor";
import { RowPeopleCard } from "./app/RowPeopleCard";
import { RowPeople, useRowPeopleData } from "./app/RowPeople";
import { SharingPage } from "./app/SharingPage";
import { displayName } from "./app/people";
import { shareMenuAction } from "./app/share-menu";
import { removeFromTarget, shareTarget } from "./app/sharing";
import { mountSidebarScript } from "./app/sidebar-script";
import { setLinkState, useLinkCall, useLinkState } from "./app/store";

function useShareMenuData() {
  return { link: useLinkState(), call: useLinkCall() };
}

const failed = (cause: unknown) =>
  toast.error(cause instanceof Error ? cause.message : String(cause));

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "sync", component: LinkSync });
  app.slots.experimental_appOverlay({
    id: "row-people",
    component: RowPeopleCard,
  });
  app.contentScripts.register({ id: "sidebar", mount: mountSidebarScript });

  app.slots.experimental_threadAction({
    id: "share",
    title: "Share thread",
    icon: "UserRoundPlus",
    group: THREAD_ACTION_GROUPS.lifecycle,
    order: 0,
    useData: useShareMenuData,
    item: ({ thread, data: { link, call }, navigate }) => {
      if (thread.isHidden || thread.archivedAt !== null) return null;
      const target = { kind: "thread", id: thread.id } as const;
      const add = (login: string, name: string) =>
        shareTarget(call, target, login).then(
          () => toast.success(`Shared with ${name}`),
          failed,
        );
      return shareMenuAction(thread.id, link, {
        openDialog: () => setLinkState({ dialog: target }),
        openSettings: () => navigate.experimental_toSettings(),
        add: (person) => void add(person.login, displayName(person)),
        remove: (person) =>
          void removeFromTarget(call, target, person).then(
            () =>
              toast(`Removed ${displayName(person)}`, {
                action: {
                  label: "Undo",
                  onClick: () => void add(person.login, displayName(person)),
                },
              }),
            failed,
          ),
      });
    },
  });

  // The id is QUESTION_RENDERER_ID in src/guest/mirror.ts.
  app.slots.pendingInteraction({ id: "question", component: AgentQuestion });
  app.slots.experimental_messageMetadata({
    id: "author",
    placement: "above",
    component: MessageAuthor,
  });
  app.composer.customize({
    id: "read-only",
    scopes: ["thread"],
    banners: [{ id: "banner", component: ReadOnlyBanner }],
  });
  app.slots.experimental_threadRowMetadata({
    id: "people",
    useData: useRowPeopleData,
    component: RowPeople,
  });

  app.slots.homepageSection({
    id: "invites",
    title: "Invites",
    component: HomeInvites,
  });
  app.slots.navPanel({
    id: "sharing",
    title: "Sharing",
    icon: "UserRoundPlus",
    path: "sharing",
    component: SharingPage,
    experimental_useBadge: useInviteBadge,
  });
  app.slots.settingsSection({
    id: "account",
    title: "Account",
    component: AccountSettings,
  });
  app.commands.register({
    id: "share-project",
    title: "Share project",
    isAvailable: ({ projectId }) => projectId !== null,
    run: ({ projectId }) => {
      if (projectId !== null)
        setLinkState({ dialog: { kind: "project", id: projectId } });
    },
  });
});
