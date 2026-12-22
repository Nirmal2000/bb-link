import { useState } from "react";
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
  const [changing, setChanging] = useState(false);
  if (account.pendingSignIn)
    return <WaitForGitHub pending={account.pendingSignIn} />;
  const answered =
    account.githubSignInAvailable || account.devSignInAvailable;
  return changing || account.relayUrl === null || !answered ? (
    <RelayForm account={account} onDone={() => setChanging(false)} />
  ) : (
    <SignInChoices
      account={account}
      relayUrl={account.relayUrl}
      onChangeRelay={() => setChanging(true)}
    />
  );
}

function WaitForGitHub({
  pending,
}: {
  pending: NonNullable<LinkAccountStatus["pendingSignIn"]>;
}) {
  const call = useLinkCall();
  const { busy, error, run } = useAccountAction();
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
              onClick={() => void copyToClipboard({ text: pending.userCode })}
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
}

/** First step: which relay. It has to answer before anything else is offered. */
function RelayForm({
  account,
  onDone,
}: {
  account: LinkAccountStatus;
  onDone(): void;
}) {
  const call = useLinkCall();
  const { busy, error, run } = useAccountAction();
  const [typed, setTyped] = useState(account.relayUrl ?? "");
  const relayUrl = typed.trim();
  const connect = (event: FormEvent) => {
    event.preventDefault();
    if (relayUrl === "") return;
    void run(async () => {
      const next = await call("account.setRelay", { relayUrl });
      onDone();
      return next;
    });
  };
  return (
    <SettingsList label="Account">
      <SettingsListItem
        title="Relay address"
        error={error ?? account.signInError}
        control={
          <form className="flex min-w-0 items-center gap-2" onSubmit={connect}>
            <Input
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              placeholder="https://"
              aria-label="Relay address"
              inputMode="url"
              spellCheck={false}
              autoCapitalize="none"
              className="w-72 min-w-0"
            />
            <Button type="submit" size="sm" disabled={busy || relayUrl === ""}>
              Continue
            </Button>
          </form>
        }
      />
    </SettingsList>
  );
}

function SignInChoices({
  account,
  relayUrl,
  onChangeRelay,
}: {
  account: LinkAccountStatus;
  relayUrl: string;
  onChangeRelay(): void;
}) {
  const call = useLinkCall();
  const { busy, error, run } = useAccountAction();
  const [name, setName] = useState("");
  const login = name.trim();
  const problem = error ?? account.signInError;
  const { githubSignInAvailable: github } = account;
  const signInDev = (event: FormEvent) => {
    event.preventDefault();
    if (login !== "")
      void run(() => call("account.signInDev", { relayUrl, login }));
  };
  return (
    <SettingsList label="Account">
      <SettingsListItem
        title="Relay"
        meta={[relayUrl]}
        control={
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={onChangeRelay}
          >
            Change
          </Button>
        }
      />
      {github ? (
        <SettingsListItem
          title="Account"
          error={problem}
          control={
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(() => call("account.signInStart", { relayUrl }))
              }
            >
              Sign in with GitHub
            </Button>
          }
        />
      ) : null}
      {account.devSignInAvailable ? (
        <SettingsListItem
          title="Developer sign-in"
          error={github ? null : problem}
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
                disabled={busy || login === ""}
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
