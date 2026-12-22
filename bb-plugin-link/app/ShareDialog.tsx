import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ThreadTitle, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import type { LinkPerson } from "../src/rpc-contract";
import { PersonAvatar } from "./PersonAvatar";
import { displayName } from "./people";
import { removeFromTarget, shareTarget } from "./sharing";
import {
  setLinkState,
  useLinkCall,
  useLinkState,
  type ShareTarget,
} from "./store";

export function ShareDialogHost() {
  const { dialog } = useLinkState();
  const close = () => setLinkState({ dialog: null });
  return (
    <Dialog open={dialog !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-sm">
        {dialog === null ? null : (
          <ShareDialogBody key={`${dialog.kind}/${dialog.id}`} target={dialog} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ProjectName({ projectId }: { projectId: string }) {
  const sdk = useSdk();
  const [name, setName] = useState("");
  useEffect(() => {
    sdk.projects.get({ projectId }).then(
      (project) => setName(project.name),
      () => {},
    );
  }, [projectId, sdk]);
  return <>{name}</>;
}

function ShareDialogBody({ target }: { target: ShareTarget }) {
  const call = useLinkCall();
  const { account, contacts, threads, projects } = useLinkState();
  const [login, setLogin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const share = (target.kind === "thread" ? threads : projects).get(target.id);

  useEffect(() => {
    if (target.kind !== "thread") return;
    let current = true;
    call("threads.state", { threadId: target.id }).then(
      (result) =>
        current &&
        setReason(result.canShare ? null : (result.cannotShareReason ?? "This thread can't be shared.")),
      (cause: unknown) => current && setError(message(cause)),
    );
    return () => {
      current = false;
    };
  }, [call, target, account?.signedIn]);

  const blocked =
    reason ??
    (share && !share.canManage
      ? `Only ${displayName("host" in share ? share.host : share.owner)} can add people.`
      : null);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (cause) {
      setError(message(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const wanted = login.trim().replace(/^@/, "");
    if (wanted === "" || busy) return;
    if (await run(() => shareTarget(call, target, wanted))) setLogin("");
  };

  const joined = share?.people ?? [];
  const pending = share?.pending ?? [];
  const onShare = new Set([...joined, ...pending].map((person) => person.id));
  const before = contacts.filter((person) => !onShare.has(person.id));
  const canRemove = (person: LinkPerson) =>
    share?.canManage === true && person.id !== account?.me?.id;
  const removeButton = (person: LinkPerson) =>
    canRemove(person) ? (
      <Button
        variant="ghost"
        size="icon"
        className="size-7 text-muted-foreground hover:text-foreground"
        disabled={busy}
        aria-label={`Remove ${displayName(person)}`}
        onClick={() => void run(() => removeFromTarget(call, target, person))}
      >
        <Icon name="X" className="size-4" />
      </Button>
    ) : null;

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {target.kind === "thread" ? "Share thread" : "Share project"}
        </DialogTitle>
        <DialogDescription className="truncate">
          {target.kind === "thread" ? (
            <ThreadTitle threadId={target.id} />
          ) : (
            <ProjectName projectId={target.id} />
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="min-w-0 space-y-4">
        {blocked !== null ? (
          <p className="text-sm text-muted-foreground">{blocked}</p>
        ) : (
          <form onSubmit={(event) => void submit(event)} className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Input
                autoFocus
                value={login}
                onChange={(event) => {
                  setLogin(event.target.value);
                  setError(null);
                }}
                placeholder="Username"
                aria-label="Add a person"
                aria-invalid={error !== null}
                spellCheck={false}
                autoCapitalize="none"
              />
              <Button type="submit" disabled={busy || login.trim() === ""}>
                Add
              </Button>
            </div>
          </form>
        )}
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {onShare.size === 0 ? null : (
          <PeopleGroup title="Shared with">
            {joined.map((person) => (
              <PersonRow
                key={person.id}
                person={person}
                note={person.id === account?.me?.id ? "You" : null}
                control={removeButton(person)}
              />
            ))}
            {pending.map((person) => (
              <PersonRow
                key={person.id}
                person={person}
                note="Invited"
                control={removeButton(person)}
              />
            ))}
          </PeopleGroup>
        )}
        {blocked !== null || before.length === 0 ? null : (
          <PeopleGroup title="Shared with before">
            {before.map((person) => (
              <PersonRow
                key={person.id}
                person={person}
                note={null}
                control={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    aria-label={`Add ${displayName(person)}`}
                    onClick={() =>
                      void run(() => shareTarget(call, target, person.login))
                    }
                  >
                    Add
                  </Button>
                }
              />
            ))}
          </PeopleGroup>
        )}
      </div>
    </>
  );
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function PeopleGroup({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-1">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <ul>{children}</ul>
    </section>
  );
}

function PersonRow({
  person,
  note,
  control,
}: {
  person: LinkPerson;
  note: string | null;
  control: ReactNode;
}) {
  return (
    <li className="flex min-h-9 items-center gap-2 text-sm">
      <PersonAvatar person={person} />
      <span className="min-w-0 flex-1 truncate">
        {displayName(person)}{" "}
        <span className="text-xs text-muted-foreground">
          {note ?? `@${person.login}`}
        </span>
      </span>
      {control}
    </li>
  );
}
