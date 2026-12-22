import { useState } from "react";
import { Button } from "@/components/ui/button";
import { SettingsList, SettingsListItem } from "@/components/ui/settings-section";
import type { LinkInvite } from "../src/rpc-contract";
import { PersonAvatar } from "./PersonAvatar";
import { displayName } from "./people";
import { refetch, useLinkCall, useLinkState } from "./store";

export function InviteList({ title }: { title?: string }) {
  const { invites } = useLinkState();
  return (
    <SettingsList title={title} label="Invites">
      {invites.map((invite) => (
        <InviteRow key={invite.shareId} invite={invite} />
      ))}
    </SettingsList>
  );
}

function InviteRow({ invite }: { invite: LinkInvite }) {
  const call = useLinkCall();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = async (method: "invites.accept" | "invites.decline") => {
    setBusy(true);
    setError(null);
    try {
      await call(method, { shareId: invite.shareId });
      refetch.invites();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const from = `${displayName(invite.from)} (@${invite.from.login})`;
  return (
    <SettingsListItem
      leading={<PersonAvatar person={invite.from} className="-ml-1" />}
      title={invite.title}
      description={
        invite.kind === "project"
          ? `${from} shared this project`
          : `${from} shared this thread from ${invite.projectName}`
      }
      error={error}
      control={
        <>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void answer("invites.decline")}
          >
            Decline
          </Button>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void answer("invites.accept")}
          >
            Accept
          </Button>
        </>
      }
    />
  );
}

export function HomeInvites() {
  const { invites } = useLinkState();
  // The marker lets the content script hide the section and its heading.
  if (invites.length === 0) return <span hidden data-link-empty-section="" />;
  return <InviteList />;
}

export function useInviteBadge() {
  const count = useLinkState().invites.length;
  if (count === 0) return null;
  return { count, label: count === 1 ? "1 invite" : `${count} invites` };
}
