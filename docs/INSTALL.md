# Install bb-link

- [Join](#join): you have bb and someone gave you a relay address.
- [Run the relay](#run-the-relay): one person does this once for the group.

## Join

You need bb 0.52 or newer. Your bb stays the normal one.

### 1. Install the two plugins

`link` shares threads. `project-setup` gets a project working on your machine.

From a git repository (use the address you were given):

```sh
bb plugin install "git:https://github.com/Nirmal2000/bb-link.git@master" --subdirectory bb-plugin-link
bb plugin install "git:https://github.com/Nirmal2000/bb-link.git@master" --subdirectory bb-plugin-project-setup
```

Or from a copy on your disk. Here you fetch the dependencies yourself; without
them the install fails with `Could not resolve "@radix-ui/react-slot"`.
This needs Node and npm (Ubuntu's own `nodejs` package comes without npm).

```sh
cd bb-link
(cd bb-plugin-link && npm ci --omit=dev --ignore-scripts)
(cd bb-plugin-project-setup && npm ci --omit=dev --ignore-scripts)
bb plugin install ./bb-plugin-link
bb plugin install ./bb-plugin-project-setup
```

Keep that folder: bb runs the plugins from it.

bb asks you to confirm, because a plugin is code that runs inside your bb and
can read its data. In a script, or over ssh without a terminal, add `--yes`.

### 2. Sign in

1. Open Settings, then Link under Plugins.
2. Under **Account**, enter the relay address and press **Continue**. If no
   relay answers there, it says so.
3. Press **Sign in with GitHub**. Open GitHub from the same row, type the code
   shown, and approve. bb notices by itself.

From a terminal: `bb link sign-in https://relay.example.com`, then
`bb link status`.

If it says "… is not on this relay's list of people", ask the person who runs
the relay to add your GitHub login.

### 3. Joining a project

When someone shares a project, your bb clones it, writes its secret files and
starts an agent that sets it up. The clone goes to `checkouts/<project>` in bb's
data folder, `~/.bb` unless you start bb with `--data-dir`.

Nobody is there to type a password during the clone, so
`GIT_TERMINAL_PROMPT=0 git ls-remote <address>` has to work on your machine for a
private repository. If it does not, set up git for that host (an ssh key without
a prompt, or `gh auth setup-git` for GitHub over https), then
`bb link project-retry <project-id>`.

The agent has full access to the machine. On a server that also runs other
things, ask the project's owner for rules in `setup/SETUP.md` first
(`bb project-setup prepare --rules`).

### 4. Share

Open a thread's menu, choose **Share thread**, then **Add a person…** and enter
their GitHub login. They have to have signed in to the relay once. The first
time you share with someone they accept an invite on their home page; after that
your threads appear by themselves.

### Update or remove

Everyone should update at about the same time: two versions of `link` that
speak different versions of the thread protocol do not stream to each other.

```sh
bb plugin update link      # installed from git
bb plugin reload link      # installed from a folder, after you changed it
bb plugin remove link      # deletes its data, including your sign-in
```

## Run the relay

The relay is one Node process with one SQLite file. It passes thread traffic
along without storing it, but whoever runs it could read that traffic. Secret
files are sealed before they reach it.

You need a server with Node 22.13 or newer, a domain name pointing at it, and
ports 80 and 443 open.

### 1. Create the GitHub sign-in

1. On GitHub: Settings, Developer settings, OAuth Apps, New OAuth App.
2. Any name and homepage. The callback URL is required but never used; enter
   the relay's address.
3. After registering, tick **Enable Device Flow** and save.
4. Copy the client ID. You do not need a client secret.

### 2. Install it

The relay uses files from `bb-plugin-link/src/protocol`, so clone the whole
repository.

```sh
sudo useradd --system --home /var/lib/bb-link-relay --create-home bb-link
sudo git clone https://github.com/Nirmal2000/bb-link.git /opt/bb-link
cd /opt/bb-link/relay && sudo npm ci --omit=dev
```

### 3. Configure it

Everything is an environment variable:

| Variable | Set it to |
| --- | --- |
| `GITHUB_CLIENT_ID` | The client ID from step 1. |
| `RELAY_ALLOWED_LOGINS` | The GitHub logins that may sign in, like `alice,bob`. Without it, anyone with a GitHub account can. |
| `RELAY_DB` | Where the database goes, like `/var/lib/bb-link-relay/relay.db`. Default `./relay.db`. |
| `PORT` | Default `48900`. |
| `HOST` | Default `127.0.0.1`. Leave it: the TLS proxy is what faces the internet. |
| `GITHUB_URL`, `GITHUB_API_URL` | Only for GitHub Enterprise Server. |

Do not set `RELAY_AUTH=dev` on a server. It lets anyone sign in as anyone. The
relay refuses to start if it is set together with `GITHUB_CLIENT_ID`.

Copy the systemd unit from [`relay/README.md`](../relay/README.md#run-on-a-vps)
to `/etc/systemd/system/bb-link-relay.service`, set your values, and add the
allow-list line:

```ini
Environment=RELAY_ALLOWED_LOGINS=alice,bob
```

```sh
sudo systemctl enable --now bb-link-relay
```

### 4. Put TLS in front

Sign-in tokens travel in a request header, so the relay must not be reached
over plain HTTP. A complete Caddyfile:

```
relay.example.com {
    reverse_proxy 127.0.0.1:48900
}
```

With another proxy, let WebSocket upgrades through.

### 5. Check it

```sh
curl https://relay.example.com/healthz
{"ok":true,"protocolVersion":1,"auth":{"dev":false,"github":true}}
```

`"github":true` means people can sign in. Send them the address.

### Later

- **Add or remove a person**: change `RELAY_ALLOWED_LOGINS` and restart. Someone
  removed can no longer connect after the restart.
- **Back up**: `sqlite3 relay.db ".backup copy.db"`.
- **Update**: `git pull`, `npm ci --omit=dev`, restart. Running threads carry on;
  each bb reconnects by itself.
- **Logs**: `journalctl -u bb-link-relay`. They hold ids, sizes and error codes,
  never content.
