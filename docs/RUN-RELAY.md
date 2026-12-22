# Run the relay

One person does this once for the group. People who only join do not need this page; they follow [INSTALL.md](INSTALL.md).

The relay is one Node process with one SQLite file. It passes thread traffic
along without storing it, but whoever runs it could read that traffic. Secret
files are sealed before they reach it.

You need a server with Node 22.13 or newer, a domain name pointing at it, and
ports 80 and 443 open.

## 1. Create the GitHub sign-in

1. On GitHub: Settings, Developer settings, OAuth Apps, New OAuth App.
2. Any name and homepage. The callback URL is required but never used; enter
   the relay's address.
3. After registering, tick **Enable Device Flow** and save.
4. Copy the client ID. You do not need a client secret.

## 2. Install it

The relay uses files from `bb-plugin-link/src/protocol`, so clone the whole
repository.

```sh
sudo useradd --system --home /var/lib/bb-link-relay --create-home bb-link
sudo git clone https://github.com/Nirmal2000/bb-link.git /opt/bb-link
cd /opt/bb-link/relay && sudo npm ci --omit=dev
```

## 3. Configure it

Everything is an environment variable:

| Variable | Set it to |
| --- | --- |
| `GITHUB_CLIENT_ID` | The client ID from step 1. |
| `RELAY_ALLOWED_LOGINS` | Optional. Leave it out and anyone with a GitHub account can sign in; they see nothing until someone shares with them. Set it, like `alice,bob`, to let only those logins sign in. |
| `RELAY_DB` | Where the database goes, like `/var/lib/bb-link-relay/relay.db`. Default `./relay.db`. |
| `PORT` | Default `48900`. |
| `HOST` | Default `127.0.0.1`. Leave it: the TLS proxy is what faces the internet. |
| `GITHUB_URL`, `GITHUB_API_URL` | Only for GitHub Enterprise Server. |

Do not set `RELAY_AUTH=dev` on a server. It lets anyone sign in as anyone. The
relay refuses to start if it is set together with `GITHUB_CLIENT_ID`.

Copy the systemd unit from [`relay/README.md`](../relay/README.md#run-on-a-vps)
to `/etc/systemd/system/bb-link-relay.service` and set your values.

```sh
sudo systemctl enable --now bb-link-relay
```

## 4. Put TLS in front

Sign-in tokens travel in a request header, so the relay must not be reached
over plain HTTP. A complete Caddyfile:

```
relay.example.com {
    reverse_proxy 127.0.0.1:48900
}
```

With another proxy, let WebSocket upgrades through.

## 5. Check it

```sh
curl https://relay.example.com/healthz
{"ok":true,"protocolVersion":1,"auth":{"dev":false,"github":true}}
```

`"github":true` means people can sign in. Send them the address.

## Later

- **Limit who can sign in**: set `RELAY_ALLOWED_LOGINS` and restart. Someone
  not on it can no longer connect after the restart.
- **Back up**: `sqlite3 relay.db ".backup copy.db"`.
- **Update**: `git pull`, `npm ci --omit=dev`, restart. Running threads carry on;
  each bb reconnects by itself.
- **Logs**: `journalctl -u bb-link-relay`. They hold ids, sizes and error codes,
  never content.
