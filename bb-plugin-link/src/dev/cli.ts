/** Development only: share and mirror threads by hand, without accounts or invites. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { channelId, parseChannelId, type Person } from "../protocol/channel.ts";
import { errorText } from "../serial.ts";
import type { ThreadLinks } from "../threads.ts";
import type { LinkTransport } from "../transport.ts";

export interface DevConfig {
  url: string;
  nodeId: string;
  user: Person;
}
const KEY = "dev.config";

export const readDevConfig = (bb: BbPluginApi) => bb.storage.kv.get<DevConfig>(KEY);

export function devPerson(login: string, name: string): Person {
  return { id: `dev-${login}`, login, name, avatarUrl: null };
}

const USAGE = [
  "Development commands:",
  "  bb link setup <node-id> <login> <name…>     who this bb is on the dev hub; reload the plugin after",
  "  bb link share <thread-id>                    host: prints the channel",
  "  bb link unshare <thread-id>",
  "  bb link mirror <channel> <host-login> <host-name> <title…>   guest: prints the thread",
  "  bb link unmirror <thread-id>",
  "  bb link status",
  "  bb link authors <thread-id>",
].join("\n");

export function registerDevCli(bb: BbPluginApi, links: ThreadLinks, transport: LinkTransport): void {
  bb.cli.register({
    name: "link",
    summary: "Development commands of the Link plugin",
    commands: [
      { name: "setup", summary: "Name this bb on the dev hub", usage: "bb link setup <node-id> <login> <name…>" },
      { name: "share", summary: "Share a thread", usage: "bb link share <thread-id>" },
      { name: "unshare", summary: "Stop sharing a thread", usage: "bb link unshare <thread-id>" },
      { name: "mirror", summary: "Mirror a channel", usage: "bb link mirror <channel> <host-login> <host-name> <title…>" },
      { name: "unmirror", summary: "Forget a mirror", usage: "bb link unmirror <thread-id>" },
      { name: "status", summary: "Show shared threads and mirrors", usage: "bb link status" },
      { name: "authors", summary: "Show message authors", usage: "bb link authors <thread-id>" },
    ],
    async run(argv) {
      const [command, first, ...rest] = argv;
      const say = (value: unknown) => ({
        exitCode: 0,
        stdout: typeof value === "string" ? value : JSON.stringify(value, null, 2),
      });
      try {
        if (command === "status") {
          return say({
            self: transport.self(),
            connected: transport.connected(),
            sharing: links.host.sharing(),
            mirrors: links.guest.mirrors(),
          });
        }
        if (first !== undefined) {
          switch (command) {
            case "setup": {
              const [login, ...name] = rest;
              if (login === undefined || name.length === 0) break;
              await bb.storage.kv.set(KEY, {
                url: "ws://127.0.0.1:48910",
                nodeId: first,
                user: devPerson(login, name.join(" ")),
              });
              return say("Saved. Reload the plugin.");
            }
            case "share": {
              const self = transport.self();
              if (self === null) return { exitCode: 1, stderr: "Run `bb link setup` first." };
              const channel = channelId(self.nodeId, first);
              links.host.startSharing(first, channel);
              return say(channel);
            }
            case "unshare":
              links.host.stopSharing(first);
              return say("ok");
            case "mirror": {
              const [login, name, ...title] = rest;
              if (login === undefined || name === undefined || parseChannelId(first) === null) break;
              return say(
                await links.guest.createMirror(first, {
                  title: title.join(" ") || "Shared thread",
                  projectName: "dev",
                  hostUser: devPerson(login, name),
                }),
              );
            }
            case "unmirror":
              await links.guest.removeMirror(first);
              return say("ok");
            case "authors":
              return say(links.authors(first));
          }
        }
      } catch (error) {
        return { exitCode: 1, stderr: errorText(error) };
      }
      return { exitCode: 1, stderr: USAGE };
    },
  });
}
