import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ProjectStatus, rpcContract } from "../src/rpc-contract";

/**
 * Every project's status, or one project's, refetched on each change. The
 * status compares setup/ on each machine, so loading it is also the check for
 * "setup changed".
 */
export function useStatuses(projectId?: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [projects, setProjects] = useState<ProjectStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    const load =
      projectId === undefined
        ? rpc.call("v1.listStatuses").then((result) => result.projects)
        : rpc.call("v1.getStatus", { projectId }).then((project) => [project]);
    load.then(
      (next) => {
        setProjects(next);
        setError(null);
      },
      (cause: unknown) =>
        setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, projectId]);
  useEffect(() => {
    setProjects(null);
    refetch();
  }, [refetch]);
  useEffect(() => {
    window.addEventListener("focus", refetch);
    return () => window.removeEventListener("focus", refetch);
  }, [refetch]);
  useRealtime("status-changed", refetch);
  return { projects, error };
}
