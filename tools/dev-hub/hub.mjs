// Throwaway stand-in for the relay: routes channel frames and presence, nothing
// else. No sign-in: a node says who it is and is believed. Loopback only.
//   cd tools/dev-hub && npm install && node hub.mjs
import { WebSocketServer } from "ws";

const port = Number(process.env.DEV_HUB_PORT ?? 48910);
const verbose = process.env.DEV_HUB_LOG === "1";
const nodes = new Map(); // nodeId -> { socket, user }
const server = new WebSocketServer({ host: "127.0.0.1", port, maxPayload: 16 * 1024 * 1024 });

const send = (socket, message) => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
};
const announce = (nodeId, userId, online) => {
  for (const [id, other] of nodes) {
    if (id !== nodeId) send(other.socket, { t: "presence", nodeId, userId, online });
  }
};

server.on("connection", (socket) => {
  let self = null;
  socket.on("message", (data) => {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return socket.close(1008, "bad json");
    }
    if (message.t === "hello") {
      self = { nodeId: message.nodeId, user: message.user };
      nodes.get(self.nodeId)?.socket.terminate();
      nodes.set(self.nodeId, { socket, user: self.user });
      send(socket, { t: "ok" });
      for (const [id, other] of nodes) {
        if (id !== self.nodeId) send(socket, { t: "presence", nodeId: id, userId: other.user.id, online: true });
      }
      announce(self.nodeId, self.user.id, true);
      console.log(`+ ${self.nodeId} (${self.user.name})`);
      return;
    }
    if (message.t !== "frame" || self === null) return;
    const hostNodeId = message.channelId.slice(0, message.channelId.lastIndexOf(":"));
    const targets =
      self.nodeId !== hostNodeId
        ? [hostNodeId]
        : message.toNodeId !== undefined
          ? [message.toNodeId]
          : [...nodes.keys()].filter((id) => id !== self.nodeId);
    if (verbose) console.log(`${self.nodeId} -> ${targets.join(",")} ${JSON.stringify(message.payload).slice(0, 400)}`);
    for (const id of targets) {
      const target = nodes.get(id);
      if (target) send(target.socket, { t: "frame", channelId: message.channelId, from: self, payload: message.payload });
    }
  });
  socket.on("close", () => {
    if (self === null || nodes.get(self.nodeId)?.socket !== socket) return;
    nodes.delete(self.nodeId);
    announce(self.nodeId, self.user.id, false);
    console.log(`- ${self.nodeId}`);
  });
  socket.on("error", () => {});
});
server.on("listening", () => console.log(`dev hub on ws://127.0.0.1:${port}`));
