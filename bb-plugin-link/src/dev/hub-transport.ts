/** Development only: `LinkTransport` over `tools/dev-hub`. No sign-in, loopback only. */
import type { Person } from "../protocol/channel.ts";
import type { FrameSender, IncomingFrame, LinkTransport, PresenceEvent } from "../transport.ts";

export interface HubTransport extends LinkTransport {
  /** Runs until the signal aborts; reconnects by itself. */
  run(signal: AbortSignal): Promise<void>;
}

export function createHubTransport(args: { url: string; nodeId: string; user: Person }): HubTransport {
  const self: FrameSender = { nodeId: args.nodeId, user: args.user };
  const online = new Set<string>();
  const frames = new Set<(frame: IncomingFrame) => void>();
  const presence = new Set<(event: PresenceEvent) => void>();
  const connection = new Set<(connected: boolean) => void>();
  let socket: WebSocket | null = null;
  let up = false;

  const add = <T>(set: Set<T>, value: T) => {
    set.add(value);
    return () => void set.delete(value);
  };
  function setUp(next: boolean): void {
    if (up === next) return;
    up = next;
    if (!next) online.clear();
    for (const callback of connection) callback(next);
  }

  function connectOnce(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const ws = new WebSocket(args.url);
      socket = ws;
      const abort = () => ws.close();
      signal.addEventListener("abort", abort, { once: true });
      ws.onopen = () => ws.send(JSON.stringify({ t: "hello", ...self }));
      ws.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as
          | { t: "ok" }
          | ({ t: "presence" } & PresenceEvent)
          | ({ t: "frame" } & IncomingFrame);
        if (message.t === "ok") setUp(true);
        else if (message.t === "presence") {
          if (message.online) online.add(message.nodeId);
          else online.delete(message.nodeId);
          for (const callback of presence) callback(message);
        } else if (message.t === "frame") for (const callback of frames) callback(message);
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        signal.removeEventListener("abort", abort);
        if (socket === ws) socket = null;
        setUp(false);
        resolve();
      };
    });
  }

  return {
    self: () => self,
    connected: () => up,
    isNodeOnline: (nodeId) => up && online.has(nodeId),
    sendFrame(channelId, payload, toNodeId) {
      if (!up || socket?.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ t: "frame", channelId, payload, ...(toNodeId === undefined ? {} : { toNodeId }) }));
    },
    onFrame: (callback) => add(frames, callback),
    onPresence: (callback) => add(presence, callback),
    onConnection: (callback) => add(connection, callback),
    async run(signal) {
      while (!signal.aborted) {
        await connectOnce(signal);
        if (signal.aborted) return;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, 1000);
          signal.addEventListener("abort", done, { once: true });
        });
      }
    },
  };
}
