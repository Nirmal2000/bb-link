/**
 * The one thing the mirroring data plane needs from the relay connection.
 * `relay-client.ts` provides it in production, `dev/hub-transport.ts` in tests.
 *
 * Delivery: a frame from a channel's host node goes to every other node on the
 * channel, or only to `toNodeId`; a frame from any other node goes to the host
 * node. Frames are ordered per sender. A frame sent while either side is
 * disconnected is lost; both sides recover from that themselves.
 */
import type { Person } from "./protocol/channel.ts";

export interface FrameSender {
  user: Person;
  nodeId: string;
}

/** `from` is stamped by the far side of the connection and is the only trusted identity. */
export interface IncomingFrame {
  channelId: string;
  from: FrameSender;
  payload: unknown;
}

export interface PresenceEvent {
  nodeId: string;
  userId: string;
  online: boolean;
}

export type Unsubscribe = () => void;

export interface LinkTransport {
  /** Who this bb is; null until the relay has accepted the connection once. */
  self(): FrameSender | null;
  connected(): boolean;
  isNodeOnline(nodeId: string): boolean;
  sendFrame(channelId: string, payload: unknown, toNodeId?: string): void;
  onFrame(callback: (frame: IncomingFrame) => void): Unsubscribe;
  onPresence(callback: (event: PresenceEvent) => void): Unsubscribe;
  /** Called with true after a connection is accepted and with false when it is lost. */
  onConnection(callback: (connected: boolean) => void): Unsubscribe;
}
