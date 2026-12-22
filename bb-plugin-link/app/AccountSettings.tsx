import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  UrlLink,
  experimental_copyToClipboard as copyToClipboard,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  SettingsList,
  SettingsListItem,
  SettingsListMessage,
} from "@/components/ui/settings-section";
import type { LinkAccountStatus } from "../src/rpc-contract";
import { PersonAvatar } from "./PersonAvatar";
import { displayName } from "./people";
import { setLinkState, useLinkCall, useLinkState } from "./store";

export function AccountSettings() {
  const { account } = useLinkState();
  if (account === null)
    return (
      <SettingsList label="Account">
        <SettingsListMessage>Loading…</SettingsListMessage>
      </SettingsList>
    );
  return account.signedIn && account.me ? (
    <SignedIn account={account} me={account.me} />
  ) : (
    <SignedOut account={account} />
  );
}

function useAccountAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<LinkAccountStatus>) => {
    setBusy(true);
    setError(null);
    try {
      setLinkState({ account: await work() });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function SignedIn({
  account,
  me,
}: {
  account: LinkAccountStatus;
  me: NonNullable<LinkAccountStatus["me"]>;
}) {
  const call = useLinkCall();
  const { busy, error, run } = useAccountAction();
  return (
    <SettingsList label="Account">
      <SettingsListItem
        leading={<PersonAvatar person={me} className="-ml-1" />}
        title={displayName(me)}
        meta={[`@${me.login}`]}
        error={error}
        control={
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void run(() => call("account.signOut", {}))}
          >
            Sign out
          </Button>
        }
      />
      <SettingsListItem
        title="Relay"
        meta={[account.relayUrl]}
        control={
          <span
            role="status"
            className={
              account.connected
                ? "text-xs text-muted-foreground"
                : "text-xs text-destructive"
            }
          >
            {account.connected ? "Connected" : "Not connected"}
          </span>
        }
      />
    </SettingsList>
  );
}

function SignedOut({ account }: { account: LinkAccountStatus }) {
  const call = useLinkCall();
  const { busy, error, run } = useAccountAction();
  const [relayUrl, setRelayUrl] = useState(account.relayUrl ?? "");
  const [name, setName] = useState("");
  useEffect(() => {
    if (account.relayUrl !== null) setRelayUrl(account.relayUrl);
  }, [account.relayUrl]);
  const relay = relayUrl.trim();
  const pending = account.pendingSignIn;

  if (pending)
    return (
      <SettingsList label="Account">
        <SettingsListItem
          title="Enter this code on GitHub"
          error={error}
          control={
            <>
              <button
                type="button"
                className="rounded-md bg-muted px-2 py-1 font-mono text-sm font-medium text-foreground"
                title="Copy"
                aria-label={`Copy code ${pending.userCode}`}
                onClick={() =>
                  void copyToClipboard({ text: pending.userCode })
                }
              >
                {pending.userCode}
              </button>
              <Button asChild size="sm">
                <UrlLink href={pending.verificationUri}>Open GitHub</UrlLink>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void run(() => call("account.signOut", {}))}
              >
                Cancel
              </Button>
            </>
          }
        />
      </SettingsList>
    );

  const signInDev = (event: FormEvent) => {
    event.preventDefault();
    const login = name.trim();
    if (login !== "" && relay !== "")
      void run(() => call("account.signInDev", { relayUrl: relay, login }));
  };
  return (
    <SettingsList label="Account">
      <SettingsListItem
        title="Relay address"
        control={
          <Input
            type="url"
            value={relayUrl}
            onChange={(event) => setRelayUrl(event.target.value)}
            placeholder="https://"
            aria-label="Relay address"
            spellCheck={false}
            className="w-72 max-w-full"
          />
        }
      />
      <SettingsListItem
        title="Account"
        error={error}
        control={
          <Button
            size="sm"
            disabled={busy || relay === ""}
            onClick={() =>
              void run(() => call("account.signInStart", { relayUrl: relay }))
            }
          >
            Sign in with GitHub
          </Button>
        }
      />
      {account.devSignInAvailable ? (
        <SettingsListItem
          title="Developer sign-in"
          control={
            <form className="flex items-center gap-2" onSubmit={signInDev}>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Username"
                aria-label="Developer username"
                spellCheck={false}
                autoCapitalize="none"
                className="w-40"
              />
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={busy || relay === "" || name.trim() === ""}
              >
                Sign in
              </Button>
            </form>
          }
        />
      ) : null}
    </SettingsList>
  );
}
