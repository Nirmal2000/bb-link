/** Turns bb's timeline rows into the rows a mirror receives. Pure. */
import type { ItemShape, TimelineRow } from "../bb-types.ts";
import { MAX_PROSE, MAX_TEXT, type ItemStatus, type Person, type WireRow } from "../protocol/channel.ts";

export interface Attribution {
  author: Person;
  messageId: string;
}

export interface WireContext {
  /** Whether the thread is running: the last text row may still grow. */
  running: boolean;
  thinking: { id: string; text: string } | null;
  /** Null for a message typed on the host. */
  attribution(rowId: string): Attribution | null;
}

export function clip(text: string, max = MAX_TEXT): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[… ${text.length - 2 * half} characters not shown …]\n${text.slice(-half)}`;
}

export interface FlatRow {
  row: Exclude<TimelineRow, { kind: "turn" }>;
  turnId: string | null;
  parentCallId: string | null;
}

/** Rows in reading order, without the wrappers bb folds finished work into. */
export function flattenRows(rows: readonly TimelineRow[]): FlatRow[] {
  const flat: FlatRow[] = [];
  const visit = (list: readonly TimelineRow[], turnId: string | null, parentCallId: string | null) => {
    for (const row of list) {
      if (row.kind === "turn") {
        visit(row.children ?? [], row.turnId, parentCallId);
        continue;
      }
      flat.push({ row, turnId: row.turnId ?? turnId, parentCallId });
      if (row.kind === "work" && row.workKind === "delegation") {
        visit(row.childRows ?? [], row.turnId ?? turnId, row.callId);
      }
    }
  };
  visit(rows, null, null);
  return flat;
}

/** Host turns that did not simply complete. */
export function turnEndings(rows: readonly TimelineRow[]): Record<string, "failed" | "interrupted"> {
  const endings: Record<string, "failed" | "interrupted"> = {};
  for (const row of rows) {
    if (row.kind === "turn") {
      if (row.status === "error") endings[row.turnId] = "failed";
      if (row.status === "interrupted") endings[row.turnId] = "interrupted";
    }
  }
  for (const { row, turnId } of flattenRows(rows)) {
    if (row.kind !== "system" || turnId === null) continue;
    if (row.systemKind === "operation" && row.operationKind === "thread-interrupted") endings[turnId] = "interrupted";
    else if (row.systemKind === "error" && endings[turnId] === undefined) endings[turnId] = "failed";
  }
  return endings;
}

const ITEM_STATUS: Record<string, ItemStatus> = {
  pending: "pending",
  completed: "completed",
  error: "failed",
  interrupted: "interrupted",
};

export function toWireRows(rows: readonly TimelineRow[], context: WireContext): WireRow[] {
  const flat = flattenRows(rows);
  const wire: WireRow[] = [];
  flat.forEach((entry, index) => {
    const row = toWireRow(entry, context, index === flat.length - 1);
    if (row !== null) wire.push(row);
  });
  const { thinking } = context;
  if (thinking !== null && context.running && thinking.text !== "" && !wire.some((row) => row.id === thinking.id)) {
    wire.push({
      kind: "text",
      id: thinking.id,
      turnId: null,
      at: 0,
      channel: "reasoning",
      text: clip(thinking.text, MAX_PROSE),
      live: true,
      parentCallId: null,
    });
  }
  return wire;
}

function toWireRow({ row, turnId, parentCallId }: FlatRow, context: WireContext, last: boolean): WireRow | null {
  const base = { id: row.id, turnId, at: row.createdAt };
  if (row.kind === "conversation") {
    if (row.role === "assistant") {
      return {
        ...base,
        kind: "text",
        channel: "assistant",
        text: clip(row.text, MAX_PROSE),
        live: last && context.running,
        parentCallId,
      };
    }
    const attribution = row.initiator === "user" ? context.attribution(row.id) : null;
    return {
      ...base,
      kind: "user",
      text: clip(row.text, MAX_PROSE),
      origin: row.initiator === "user" ? "person" : row.initiator,
      author: attribution?.author ?? null,
      messageId: attribution?.messageId ?? null,
      steer: row.turnRequest.kind === "steer",
      attachments: attachmentNames(row.attachments),
    };
  }
  if (row.kind === "system") {
    if (row.systemKind === "error") {
      return { ...base, kind: "notice", level: "error", title: row.title, detail: row.detail };
    }
    if (row.systemKind !== "operation") return null;
    switch (row.operationKind) {
      case "reasoning":
        return {
          ...base,
          kind: "text",
          channel: "reasoning",
          text: clip(row.detail ?? row.title, MAX_PROSE),
          live: false,
          parentCallId,
        };
      case "compaction":
        return row.status === "pending"
          ? null
          : { ...base, kind: "notice", level: "compaction", title: row.title, detail: row.detail };
      case "warning":
      case "deprecation":
        // How the owner's agent is set up and signed in is the owner's business.
        // It says so when it starts, before a turn, and may name files there.
        if (turnId === null || /^MCP server "/u.test(row.title)) return null;
        return { ...base, kind: "notice", level: "warning", title: row.title, detail: row.detail };
      case "context-clear":
        return { ...base, kind: "notice", level: "warning", title: row.title, detail: row.detail };
      case "thread-interrupted":
        return { ...base, kind: "notice", level: "stopped", title: row.title, detail: null };
      default:
        // Provisioning, parent changes and unknown provider events are about the host's own machine.
        return null;
    }
  }

  const work = workShape(row);
  if (work === null) return null;
  return {
    ...base,
    kind: "item",
    callId: "callId" in row ? row.callId : null,
    parentCallId,
    status: ITEM_STATUS[row.status] ?? "completed",
    shape: work.shape as { type: string },
    output: clip(work.output ?? ""),
    exitCode: row.workKind === "command" ? row.exitCode : null,
    denied: "approvalStatus" in row && row.approvalStatus === "denied",
    ...("presentation" in row && row.presentation !== undefined ? { presentation: row.presentation } : {}),
    interactionId: row.workKind === "question" || row.workKind === "form" ? row.interactionId : null,
  };
}

type WorkRow = Extract<TimelineRow, { kind: "work" }>;

function workShape(row: WorkRow): { shape: ItemShape; output?: string } | null {
  switch (row.workKind) {
    case "command":
      return {
        shape: {
          type: "command",
          command: clip(row.command),
          cwd: row.cwd ?? "",
          ...(row.description === null ? {} : { description: row.description }),
        },
        output: row.output,
      };
    case "tool":
      return { shape: { type: "tool", tool: row.toolName, args: clipJson(row.toolArgs ?? {}) }, output: row.output };
    case "file-change":
      return {
        shape: {
          type: "fileChange",
          changes: [
            {
              path: row.change.path,
              kind: row.change.kind === "add" || row.change.kind === "delete" ? row.change.kind : "update",
              ...(row.change.movePath === null ? {} : { movePath: row.change.movePath }),
              ...(row.change.diff === null ? {} : { diff: clip(row.change.diff) }),
            },
          ],
        },
        output: row.stdout ?? row.stderr ?? "",
      };
    case "web-search":
      return { shape: { type: "webSearch", queries: row.queries.length === 0 ? [""] : row.queries } };
    case "web-fetch":
      return { shape: { type: "webFetch", url: row.url, prompt: row.prompt, pattern: row.pattern } };
    case "image-view":
      return { shape: { type: "imageView", path: row.path } };
    case "image-generation":
      return {
        shape: {
          type: "imageGeneration",
          prompt: row.prompt,
          path: row.path,
          error: row.error,
          transparentBackground: row.transparentBackground,
        },
      };
    case "file-read":
      return { shape: { type: "fileRead", path: row.path, ...(row.cmd === null ? {} : { cmd: row.cmd }) } };
    case "search":
      return {
        shape: {
          type: "search",
          mode: row.mode,
          query: row.query,
          ...(row.path === null ? {} : { path: row.path }),
          ...(row.cmd === null ? {} : { cmd: row.cmd }),
        },
      };
    case "plan-steps":
      return {
        shape: {
          type: "planSteps",
          steps: row.steps,
          ...(row.explanation === null ? {} : { explanation: row.explanation }),
        },
      };
    case "delegation":
      return {
        shape: {
          type: "delegation",
          childRef: row.childRef ?? row.callId,
          label: row.description ?? row.toolName,
          background: row.background,
        },
        output: row.output,
      };
    case "workflow":
      return {
        shape: {
          type: "backgroundTask",
          familyId: row.itemId,
          taskType: row.taskType,
          description: row.description,
          status: ITEM_STATUS[row.status] ?? "completed",
          taskStatus: row.taskStatus,
          skipTranscript: false,
          ...(row.workflowName === null ? {} : { workflowName: row.workflowName }),
          ...(row.workflow === null ? {} : { workflow: row.workflow }),
          ...(row.usage === null ? {} : { usage: row.usage }),
          ...(row.summary === null ? {} : { summary: row.summary }),
          ...(row.error === null ? {} : { error: row.error }),
        },
      };
    case "extension":
      // The mirror's bb may lack the plugin that draws this kind; a tool call always draws.
      return { shape: { type: "tool", tool: row.extensionKind, args: clipJson(row.payload) } };
    case "form":
      // As a question: a guest who may answer it gets it as a request, not as a row.
      if (row.status === "pending") return null;
      return { shape: { type: "tool", tool: row.title, args: { status: row.lifecycle } } };
    case "question":
      if (row.lifecycle === "pending" || row.lifecycle === "resolving") return null;
      return {
        shape: { type: "tool", tool: "Question", args: { questions: row.questions.map((question) => question.prompt) } },
        output: row.questions
          .map((question) => {
            const answer = row.answers?.[question.id];
            const labels = (answer?.selected ?? []).map(
              (value) => question.options?.find((option) => option.value === value)?.label ?? value,
            );
            const given = answer?.freeText === undefined ? labels : [...labels, answer.freeText];
            return `${question.prompt}\n${given.length === 0 ? "(no answer)" : given.join(", ")}`;
          })
          .join("\n\n"),
      };
    case "approval":
      return null;
  }
}

function clipJson(value: unknown): unknown {
  const json = JSON.stringify(value);
  return json === undefined || json.length <= MAX_TEXT ? value : { shortened: clip(json) };
}

function attachmentNames(attachments: Extract<TimelineRow, { kind: "conversation" }>["attachments"]): string[] {
  if (attachments === null) return [];
  const names = attachments.localFileDetails.map((file) => file.name);
  const images = attachments.webImages + attachments.localImages;
  if (images > 0) names.push(images === 1 ? "1 image" : `${images} images`);
  if (attachments.localFiles > names.length && attachments.localFileDetails.length === 0) {
    names.push(`${attachments.localFiles} files`);
  }
  return names;
}
