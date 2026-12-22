/** `LinkTransport` over whichever relay client is current. The client changes when the person signs in or out. */
import type { RelayNode } from "../protocol/messages.ts";
import type { RelayClient } from "../relay-client.ts";
import type { FrameSender, IncomingFrame, LinkTransport, PresenceEvent } from "../transport.ts";

/** The part of `RelayClient` the plugin uses; tests bring their own. */
export type RelayConnection = Pick<
  RelayClient,
  "state" | "lastError" | "stopped" | "request" | "sendFrame" | "on" | "onStateChange" | "connect" | "close"
>;

export interface RelayTransport extends LinkTransport {
  /** Replaces the client. `self` is what it says hello as. */
  attach(client: RelayConnection, self: FrameSender): void;
  detach(): void;
  /** Current state from `share.nodes`; pushes only tell what changes after it. */
  setNodes(nodes: readonly RelayNode[]): void;
}

export function createRelayTransport(warn: (message: string) => void): RelayTransport {
  const online = new Set<string>();
  const frames = new Set<(frame: IncomingFrame) => void>();
  const presence = new Set<(event: PresenceEvent) => void>();
  const connection = new Set<(connected: boolean) => void>();
  let client: RelayConnection | null = null;
  let self: FrameSender | null = null;
  let up = false;
  let offs: (() => void)[] = [];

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
  function setNode(event: PresenceEvent): void {
    if (online.has(event.nodeId) === event.online) return;
    if (event.online) online.add(event.nodeId);
    else online.delete(event.nodeId);
    for (const callback of presence) callback(event);
  }
  function detach(): void {
    for (const off of offs) off();
    offs = [];
    client = null;
    setUp(false);
  }

  return {
    self: () => self,
    connected: () => up,
    isNodeOnline: (nodeId) => up && online.has(nodeId),
    sendFrame(channelId, payload, toNodeId) {
      try {
        client?.sendFrame(channelId, payload, toNodeId);
      } catch (error) {
        // Too large for the relay. The receiver notices the gap and asks for a snapshot.
        warn(`a frame on ${channelId} was not sent: ${String(error)}`);
      }
    },
    onFrame: (callback) => add(frames, callback),
    onPresence: (callback) => add(presence, callback),
    onConnection: (callback) => add(connection, callback),
    attach(next, as) {
      detach();
      client = next;
      self = as;
      offs = [
        next.on("frame", (frame) => {
          for (const callback of frames) callback(frame);
        }),
        next.on("presence", setNode),
        next.onStateChange((state) => setUp(state === "online")),
      ];
      setUp(next.state === "online");
    },
    detach,
    setNodes(nodes) {
      if (up) for (const node of nodes) setNode({ nodeId: node.id, userId: node.userId, online: node.online });
    },
  };
}
