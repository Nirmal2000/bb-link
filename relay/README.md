# bb-link relay

The service every bb-link install connects to. It knows people, their bb installs, what is shared with
whom, and who is online. It passes thread traffic along without storing it, and stores secret files only
in sealed form. One Node process, one port, one SQLite file.

Thread traffic (frames) is not end-to-end encrypted: whoever runs the relay could read it in passing.
Run your own if that matters. Secret files are sealed for the receiving install, but their names are not.

## Run locally

Needs Node 22.13 or newer.

```sh
cd relay
npm install
RELAY_AUTH=dev npm start
curl http://127.0.0.1:48900/healthz
```

`RELAY_AUTH=dev` lets anyone sign in as anyone. Use it only for testing:

```sh
curl -X POST http://127.0.0.1:48900/auth/dev -d '{"login":"alice"}'
```

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `48900` | HTTP and WebSocket port |
| `HOST` | `127.0.0.1` | Address to listen on. Keep it behind a TLS proxy; use `0.0.0.0` only on a trusted network |
| `RELAY_DB` | `./relay.db` | SQLite file (`-wal` and `-shm` files appear next to it) |
| `GITHUB_CLIENT_ID` | none | Turns on GitHub sign-in |
| `GITHUB_URL`, `GITHUB_API_URL` | github.com | For GitHub Enterprise Server: `https://github.example.com` and `https://github.example.com/api/v3` |
| `RELAY_AUTH` | none | `dev` turns on test sign-in. Cannot be combined with `GITHUB_CLIENT_ID` |
| `RELAY_ALLOWED_LOGINS` | none | Comma-separated logins, e.g. `alice,bob`. Only they can sign in, and a person taken off the list can no longer connect after a restart. Unset or empty: anyone |

## Set up the GitHub OAuth app

1. On GitHub, open Settings > Developer settings > OAuth Apps > New OAuth App.
2. Enter any name and homepage URL. The callback URL is required but not used; enter the relay's address.
3. Register the app, then tick **Enable Device Flow** and save.
4. Copy the client ID into `GITHUB_CLIENT_ID`. No client secret is needed.

Anyone with a GitHub account can sign in, unless `RELAY_ALLOWED_LOGINS` is set. They see nothing until someone shares with them.

## Run on a VPS

The relay imports the protocol from `../bb-plugin-link/src/protocol`, so copy or clone the whole repo.
The plugin's own dependencies are not needed.

```sh
sudo useradd --system --home /var/lib/bb-link-relay --create-home bb-link
sudo git clone <this repo> /opt/bb-link
cd /opt/bb-link/relay && sudo npm ci --omit=dev
```

`/etc/systemd/system/bb-link-relay.service`:

```ini
[Unit]
Description=bb-link relay
After=network-online.target
Wants=network-online.target

[Service]
User=bb-link
WorkingDirectory=/opt/bb-link/relay
Environment=PORT=48900
Environment=RELAY_DB=/var/lib/bb-link-relay/relay.db
Environment=GITHUB_CLIENT_ID=your-client-id
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning --import tsx src/main.ts
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/bb-link-relay

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now bb-link-relay
journalctl -u bb-link-relay -f
```

Tokens travel in a request header, so put TLS in front. With Caddy that is the whole config:

```
relay.example.com {
    reverse_proxy 127.0.0.1:48900
}
```

Back up with `sqlite3 relay.db ".backup copy.db"`. Logs are one JSON object per line and hold ids, sizes
and error codes, never content.

## Tests

The tests drive the relay with the plugin's real client, so they need that package's `ws`:

```sh
(cd ../bb-plugin-link && npm install --ignore-scripts)
npm test
npm run typecheck
```
