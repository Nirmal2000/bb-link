import { logToStdout } from "./log.ts";
import { startRelay } from "./server.ts";

const { PORT = "48900", HOST, RELAY_DB = "./relay.db", RELAY_AUTH, RELAY_ALLOWED_LOGINS, GITHUB_CLIENT_ID, GITHUB_URL, GITHUB_API_URL } = process.env;

const port = Number(PORT);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT is not a port number: ${PORT}`);
if (RELAY_AUTH && RELAY_AUTH !== "dev") throw new Error(`RELAY_AUTH can only be "dev", got: ${RELAY_AUTH}`);
if (!RELAY_AUTH && !GITHUB_CLIENT_ID) logToStdout("no_sign_in_configured", { hint: "set GITHUB_CLIENT_ID, or RELAY_AUTH=dev for testing" });

const baseUrl = (url: string) => new URL(url).href.replace(/\/+$/, "");

const allowedLogins = RELAY_ALLOWED_LOGINS?.split(",").map((login) => login.trim()).filter((login) => login !== "");
// An empty list is more likely a mistake than a wish to lock everyone out or let everyone in.
if (allowedLogins?.length === 0 && RELAY_ALLOWED_LOGINS !== "") throw new Error("RELAY_ALLOWED_LOGINS names nobody");

const relay = await startRelay({
  port,
  host: HOST || undefined,
  dbPath: RELAY_DB,
  devAuth: RELAY_AUTH === "dev",
  githubClientId: GITHUB_CLIENT_ID || undefined,
  githubUrls: { ...(GITHUB_URL && { web: baseUrl(GITHUB_URL) }), ...(GITHUB_API_URL && { api: baseUrl(GITHUB_API_URL) }) },
  allowedLogins: allowedLogins?.length ? allowedLogins : undefined,
  log: logToStdout,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    relay.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
}
