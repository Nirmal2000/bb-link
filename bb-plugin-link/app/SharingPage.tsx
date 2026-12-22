import { useCallback, useEffect, useState } from "react";
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Button } from "@/components/ui/button";
import { EmptyStatePanel } from "@/components/ui/empty-state";
import {
  SettingsList,
  SettingsListItem,
  SettingsListMessage,
} from "@/components/ui/settings-section";
import type { ProjectLinkState } from "../src/rpc-contract";
import { InviteList } from "./Invites";
import { PeopleStack } from "./PersonAvatar";
import { displayName, otherPeople } from "./people";
import { setLinkState, useLinkState } from "./store";

type Project = { id: string; name: string };

function useProjects(linked: unknown): Project[] | null {
  const sdk = useSdk();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const load = useCallback(() => {
    sdk.projects.list().then(
      (list) => setProjects(list.filter((entry) => entry.kind === "standard")),
      () => setProjects((current) => current ?? []),
    );
  }, [sdk]);
  // A join adds a project to bb, so read the list again when shares change.
  useEffect(load, [load, linked]);
  return projects;
}

const JOIN_LABELS = {
  cloning: "Cloning",
  secrets: "Getting secrets",
  setup: "Setting up",
} as const;

function JoinProgress({ state }: { state: ProjectLinkState }) {
  if (state.join === "none") return null;
  if (state.join === "ready")
    return <span className="text-xs text-muted-foreground">Ready</span>;
  if (state.join === "failed")
    return <span className="text-xs text-destructive">Failed</span>;
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <ActivityMotion
        motion="spin"
        icon="Spinner"
        iconClassName="size-3.5"
        aria-hidden
      />
      {JOIN_LABELS[state.join]}
    </span>
  );
}

function ProjectRow({
  project,
  state,
}: {
  project: Project;
  state: ProjectLinkState | undefined;
}) {
  const { account } = useLinkState();
  const mine = !state || state.owner.id === account?.me?.id;
  const people = otherPeople(state?.people ?? [], account?.me ?? null);
  return (
    <SettingsListItem
      title={project.name}
      meta={[
        !mine && `from ${displayName(state.owner)}`,
        state !== undefined &&
          state.pending.length > 0 &&
          `${state.pending.length} invited`,
      ]}
      error={state?.join === "failed" ? (state.joinError ?? "Failed") : null}
      control={
        <>
          {state ? <JoinProgress state={state} /> : null}
          {people.length > 0 ? <PeopleStack people={people} /> : null}
          <Button
            variant="outline"
            size="sm"
            aria-label={`${mine ? "Share" : "People in"} ${project.name}`}
            onClick={() =>
              setLinkState({ dialog: { kind: "project", id: project.id } })
            }
          >
            {mine ? "Share" : "People"}
          </Button>
        </>
      }
    />
  );
}

export function SharingPage() {
  const { account, invites, projects: linked } = useLinkState();
  const navigate = useBbNavigate();
  const projects = useProjects(linked);
  if (account === null) return null;
  // Shared projects first, each group in bb's own order.
  const sorted = projects && [...projects].sort(
    (a, b) => Number(linked.has(b.id)) - Number(linked.has(a.id)),
  );
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl space-y-6 p-4 md:p-5">
        {!account.signedIn ? (
          <EmptyStatePanel className="space-y-3">
            <p>Sign in to share threads and projects.</p>
            <Button size="sm" onClick={() => navigate.experimental_toSettings()}>
              Sign in
            </Button>
          </EmptyStatePanel>
        ) : (
          <>
            {invites.length > 0 ? <InviteList title="Invites" /> : null}
            <SettingsList title="Projects">
              {sorted === null ? (
                <SettingsListMessage>Loading…</SettingsListMessage>
              ) : sorted.length === 0 ? (
                <SettingsListMessage>No projects yet.</SettingsListMessage>
              ) : (
                sorted.map((project) => (
                  <ProjectRow
                    key={project.id}
                    project={project}
                    state={linked.get(project.id)}
                  />
                ))
              )}
            </SettingsList>
          </>
        )}
      </div>
    </div>
  );
}
