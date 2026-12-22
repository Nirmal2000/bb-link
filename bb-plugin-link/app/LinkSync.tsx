import { useCallback, useEffect, useRef } from "react";
import {
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import {
  LINK_CHANGED_CHANNEL,
  type LinkChangedEvent,
} from "../src/rpc-contract";
import { ShareDialogHost } from "./ShareDialog";
import { displayName } from "./people";
import {
  applyChange,
  connectStore,
  refetch,
  refetchAll,
  setLinkState,
  useLinkCall,
  useLinkState,
} from "./store";

const SIGN_IN_POLL_MS = 3000;

/** Mounted once per window: keeps the store current and hosts the dialog. */
export function LinkSync() {
  const call = useLinkCall();
  const connection = useRealtimeConnectionState();
  const { values } = useSettings();
  const { account } = useLinkState();
  const latestCall = useRef(call);
  latestCall.current = call;

  useEffect(() => {
    connectStore((method, input) => latestCall.current(method, input));
  }, []);

  useRealtime(
    LINK_CHANGED_CHANNEL,
    useCallback(
      (payload: unknown) => applyChange(payload as LinkChangedEvent),
      [],
    ),
  );

  // Signals sent while the socket was down are lost, so read everything again.
  const wasDown = useRef(false);
  useEffect(() => {
    if (connection === "reconnecting") wasDown.current = true;
    if (connection === "connected" && wasDown.current) {
      wasDown.current = false;
      refetchAll();
    }
  }, [connection]);

  const waiting = account !== null && account.pendingSignIn !== null;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(refetch.account, SIGN_IN_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  const placement = values?.sidebarPeople === "line" ? "line" : "right";
  useEffect(() => setLinkState({ placement }), [placement]);

  useInviteToasts();
  return <ShareDialogHost />;
}

/** Invites that were already waiting show on the home page and the badge only. */
function useInviteToasts() {
  const { invites } = useLinkState();
  const navigate = useBbNavigate();
  const mountedAt = useRef(Date.now());
  const announced = useRef(new Set<string>());
  useEffect(() => {
    for (const invite of invites) {
      if (announced.current.has(invite.shareId)) continue;
      announced.current.add(invite.shareId);
      if (invite.createdAt < mountedAt.current) continue;
      toast(`${displayName(invite.from)} invited you to "${invite.title}"`, {
        action: {
          label: "View",
          onClick: () => navigate.toPluginPanel("sharing"),
        },
      });
    }
  }, [invites, navigate]);
}
