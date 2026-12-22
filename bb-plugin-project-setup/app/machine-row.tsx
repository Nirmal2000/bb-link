import { useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { MachineStatus, rpcContract } from "../src/rpc-contract";
import type { SetupStatus } from "../src/status";

const LOOK: Record<SetupStatus, { icon: string; tone: string; label: string }> = {
  "not set up": { icon: "Minus", tone: "text-muted-foreground", label: "Not set up" },
  "setting up": { icon: "Spinner", tone: "text-muted-foreground", label: "Setting up" },
  "needs you": { icon: "AlertTriangle", tone: "text-warning-text", label: "Needs you" },
  ready: { icon: "Check", tone: "text-success", label: "Ready" },
  failed: { icon: "CircleX", tone: "text-destructive-text", label: "Failed" },
  "setup changed": {
    icon: "RotateCcw",
    tone: "text-warning-text",
    label: "Setup changed",
  },
};

export function MachineRow({
  projectId,
  machine,
  canClone,
}: {
  projectId: string;
  machine: MachineStatus;
  canClone: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [pending, setPending] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setPending(true);
    try {
      await work();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  const target = { projectId, hostId: machine.hostId };
  const { threadId } = machine;
  const look = LOOK[machine.status];
  const detail =
    machine.status === "failed"
      ? machine.failure
      : machine.status === "ready" && machine.verifiedAt !== null
        ? `Checked ${new Date(machine.verifiedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`
        : machine.status === "setting up"
          ? machine.note
          : null;
  const showOutput = machine.status === "failed" && machine.lastCheck?.passed === false;

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex items-center gap-2 text-sm">
            <span className="truncate font-medium">{machine.hostName}</span>
            <span className={cn("flex shrink-0 items-center gap-1 text-xs", look.tone)}>
              <Icon
                name={look.icon}
                className={cn(
                  "size-3.5",
                  machine.status === "setting up" && "animate-spin motion-reduce:animate-none",
                )}
              />
              {look.label}
            </span>
          </div>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {[machine.online ? null : "Offline", detail].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {threadId === null ? null : (
            <Button
              variant="ghost"
              size="sm"
              className="max-sm:-ml-3"
              onClick={() => navigate.toThread(threadId)}
            >
              Open thread
            </Button>
          )}
          <Actions
            machine={machine}
            canClone={canClone}
            disabled={pending || !machine.online}
            onPrepare={() => run(() => rpc.call("v1.prepareProject", target))}
            onSetUp={() => run(() => rpc.call("v1.setUpMachine", target))}
            onRecheck={() => run(() => rpc.call("v1.recheck", target))}
          />
        </div>
      </div>

      {machine.steps.length === 0 ? null : (
        <ul className="mt-3 space-y-3 border-t border-border pt-3">
          {machine.steps.map((step) => (
            <li key={step.id} className="flex items-start gap-3 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={step.state === "claimed"}
                disabled={pending || step.state === "claimed"}
                aria-label={`I've done this: ${step.title}`}
                onCheckedChange={() =>
                  run(() => rpc.call("v1.stepDone", { stepId: step.id }))
                }
              />
              <div className="min-w-0 flex-1">
                <p className={cn(step.state === "claimed" && "text-muted-foreground")}>
                  {step.kind === "secret" ? (
                    <>
                      Missing file <code className="break-all">{step.title}</code>
                    </>
                  ) : (
                    step.title
                  )}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                  {step.instructions}
                </p>
              </div>
              {step.state === "claimed" ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  Agent is checking
                </span>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => run(() => rpc.call("v1.stepDone", { stepId: step.id }))}
                >
                  I've done this
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {showOutput && machine.lastCheck!.output !== "" ? (
        <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background p-3 font-mono text-xs text-muted-foreground">
          {machine.lastCheck!.output}
        </pre>
      ) : null}
    </li>
  );
}

function Actions({
  machine,
  canClone,
  disabled,
  onPrepare,
  onSetUp,
  onRecheck,
}: {
  machine: MachineStatus;
  canClone: boolean;
  disabled: boolean;
  onPrepare: () => void;
  onSetUp: () => void;
  onRecheck: () => void;
}) {
  const agentWorking =
    machine.status === "setting up" || machine.status === "needs you";
  if (agentWorking) return null;
  if (machine.path === null) {
    return (
      <Button size="sm" disabled={disabled || !canClone} onClick={onSetUp}>
        Set up on this machine
      </Button>
    );
  }
  if (machine.prepared !== true) {
    return (
      <Button size="sm" disabled={disabled || machine.prepared === null} onClick={onPrepare}>
        Prepare project
      </Button>
    );
  }
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled || machine.checking}
        onClick={onRecheck}
      >
        {machine.checking ? "Checking…" : "Re-check"}
      </Button>
      {machine.status === "ready" ? (
        <Button variant="outline" size="sm" disabled={disabled} onClick={onPrepare}>
          Prepare project
        </Button>
      ) : (
        <Button size="sm" disabled={disabled || machine.checking} onClick={onSetUp}>
          {machine.status === "failed" ? "Fix with agent" : "Set up on this machine"}
        </Button>
      )}
    </>
  );
}
