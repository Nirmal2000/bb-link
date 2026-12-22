import type { ReactNode } from "react";
import type { ProjectStatus } from "../src/rpc-contract";
import { MachineRow } from "./machine-row";
import { useStatuses } from "./use-statuses";

export function SetupPage() {
  const { projects, error } = useStatuses();
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl space-y-6 px-4 pb-8 pt-3 md:px-5 md:pt-4">
        {error === null ? null : <ErrorLine text={error} />}
        {projects === null ? (
          error === null && <Note>Loading…</Note>
        ) : projects.length === 0 ? (
          <Note>No projects</Note>
        ) : (
          projects.map((project) => (
            <section key={project.projectId} className="space-y-2">
              <h2 className="truncate text-sm font-semibold">{project.name}</h2>
              <Machines project={project} />
            </section>
          ))
        )}
      </div>
    </div>
  );
}

/** Home: the project chosen in the composer, or whatever needs the person. */
export function HomeSection({ projectId }: { projectId: string | null }) {
  return projectId === null ? <NeedsYou /> : <OneProject projectId={projectId} />;
}

function OneProject({ projectId }: { projectId: string }) {
  const { projects, error } = useStatuses(projectId);
  if (error !== null) return <ErrorLine text={error} />;
  if (projects === null) return <Note>Loading…</Note>;
  return projects.map((project) => (
    <Machines key={project.projectId} project={project} />
  ));
}

function NeedsYou() {
  const { projects, error } = useStatuses();
  if (error !== null) return <ErrorLine text={error} />;
  if (projects === null) return <Note>Loading…</Note>;
  const waiting = projects
    .map((project) => ({
      ...project,
      machines: project.machines.filter((machine) => machine.status === "needs you"),
    }))
    .filter((project) => project.machines.length > 0);
  if (waiting.length === 0) return <Note>Nothing needs you</Note>;
  return waiting.map((project) => (
    <div key={project.projectId} className="space-y-2">
      <h3 className="truncate text-xs text-muted-foreground">{project.name}</h3>
      <Machines project={project} />
    </div>
  ));
}

function Machines({ project }: { project: ProjectStatus }) {
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      {project.machines.map((machine) => (
        <MachineRow
          key={machine.hostId}
          projectId={project.projectId}
          machine={machine}
          canClone={project.gitRemoteUrl !== null}
        />
      ))}
    </ul>
  );
}

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" className="text-sm text-destructive-text">
      {text}
    </p>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}
