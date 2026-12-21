# Installation

This page installs the **hub** — the always-on program that shows you the web
app, remembers every conversation and starts the AI agent. Think of it as the
front desk of an office: it has to be open whenever you want to get something
done.

Clusters, extra machines and notifications can all be added later. You don't
need any of them to get started.

- [Before you start](#before-you-start)
- [Step 1: Run the installer](#step-1-run-the-installer)
- [Step 2: Open the app](#step-2-open-the-app)
- [Step 3: Sign the agent in](#step-3-sign-the-agent-in)
- [Step 4: Pair your devices](#step-4-pair-your-devices)
- [Step 5: Your first chat](#step-5-your-first-chat)
- [On macOS](#on-macos)
- [Installing by hand](#installing-by-hand)
- [Where everything lives](#where-everything-lives)
- [Updating](#updating)
- [Uninstalling](#uninstalling)

## Before you start

| You need | Why, and details |
|---|---|
| **A computer that stays on** | The hub lives here. A spare box, a workstation or a small rented server (VPS) all work. **Linux with systemd** is the tested case: there the hub starts by itself after a reboot. macOS works, but you start the hub yourself ([On macOS](#on-macos)). Windows works through WSL2, with [network caveats](exposure.md#wsl2). |
| **Node.js 20 or newer** | The hub is written for Node. The Pi agent needs an even newer one (22.19+); if yours is too old, the installer downloads a private copy just for this project and leaves your system Node alone. |
| **Python 3** | Needed on every machine where an agent runs. The runner script uses only the standard library — no `pip install`. |
| **An AI agent** | The installer sets up [Pi](https://github.com/earendil-works/pi-mono) for you. Codex, or any agent that follows [protocol.md](protocol.md) §3, works too — see [agents.md](agents.md). |
| **A model account or API key** | The agent needs permission to use an AI model. You sign in once, in [step 3](#step-3-sign-the-agent-in). |

**Memory matters more than CPU.** Building the project briefly needs about
1 GB of RAM, and every conversation runs its own agent process. The hub itself
is light.

## Step 1: Run the installer

```bash
git clone https://github.com/atom-int-team/agent-remote && cd agent-remote
./scripts/install.sh
```

The installer tells you what it is doing at every step. Add `--dry-run` to see
the steps without changing anything. Here is what happens, in order:

1. **Node.js.** It looks for Node 22.19 or newer. If there isn't one, it
   downloads it into `~/.agent-remote/node`.
2. **Build.** It runs `npm ci && npm run build`, which builds the hub and the
   web app.
3. **The Pi agent.** It installs a fixed, tested version of Pi into
   `~/.agent-remote/pi`, plus a small launcher at `~/.agent-remote/bin/pi`. The
   launcher knows exactly which Node to use, so Pi still starts when the hub
   runs in the background with a bare-bones `PATH`. The hub finds this Pi by
   itself and shows it as a machine called `hub`.
4. **Settings.** It writes `~/.agent-remote/config.toml`.
5. **Autostart (Linux).** It creates a background service called
   `agent-remote.service` and turns on *lingering*, so the hub keeps running
   after you log out and comes back after a reboot.
6. **Pairing.** It prints your **token** (the hub's password) and a **QR code**.

**Running it again is safe.** If your settings file, token, Pi or service
already exist, the installer tells you so and leaves them untouched. The
settings file is yours to edit by hand, and your devices are paired against the
token, so nothing in this project ever rewrites either of them.

### Options

| Flag | What it does |
|---|---|
| `--expose loopback` | **The default.** The hub is reachable only from this machine. You connect through an SSH tunnel ([step 2](#step-2-open-the-app)). |
| `--expose tailscale` | The hub is reachable from your devices on your private Tailscale network, and nowhere else. Tailscale must already be installed and running (`tailscale up`). |
| `--expose tls --domain <name>` | The hub is reachable from the internet over HTTPS, using its own certificate. The certificate must already exist and be readable by your user — by default the installer looks in `/etc/letsencrypt/live/<name>/`; `--tls-cert` and `--tls-key` point it elsewhere. |
| `--port PORT` | Which port the hub uses. Default: 8443. |
| `--agent none` | Install only the hub, without Pi — for when you'll set up your own agent. |
| `--agent-path PATH` | Use a Pi you already have instead of installing one. |
| `--node PATH` | Use a specific Node (22.19+) instead of downloading one. |
| `--skip-build` | Skip the build, because you've already built the project. |
| `--no-service` | Don't set up autostart. The installer prints the command to start the hub yourself. |
| `--dry-run` | Show every step, change nothing. |

**Choose `--expose` on purpose.** It decides who can reach the hub at all, and
whether push notifications can work. [exposure.md](exposure.md) is one page and
worth reading first.

## Step 2: Open the app

With the default setup, the hub is like a door that only opens from inside the
building: only programs on the hub's own computer can reach it. That is why the
link it prints starts with `http://127.0.0.1` — the address every computer uses
for *itself*.

**From your laptop**, build a private tunnel through SSH, so that your laptop's
port 8443 leads straight to the hub. Keep this command running:

```bash
ssh -N -L 8443:127.0.0.1:8443 <the-hub-machine>
```

Now open `http://127.0.0.1:8443` in your laptop's browser.

**From your phone**, a tunnel like that isn't practical. Re-run the installer
with `--expose tailscale` or `--expose tls` (see [Options](#options)), or read
[exposure.md](exposure.md) for other ways, such as nginx.

If you put the hub behind nginx, a tunnel or Tailscale, set `public_url` in the
settings file to the address your devices actually open. Otherwise the QR code
points at an address nobody can reach.

## Step 3: Sign the agent in

The agent needs permission to use an AI model, just as a mail app needs your
email account.

**From the app**, open **Settings → Pi accounts → Add account**, choose a
provider, and sign in or save an API key. You can save several accounts for the
same provider and give each a recognizable name. Adding another account keeps
your existing logins.

The account menu offers **Rename**, **Make default for new chats**, **Sign in again…**,
and **Remove**. Each provider has its own default. Use **Sign in again…** only when a
saved login needs authentication again.

New chats use the saved default account for their model provider. Inside a Pi
chat, use the account control in the chat header to choose a saved account.
Switching within the same provider keeps the model and reasoning setting;
choosing another provider asks for a matching model. Both preserve the
conversation. A switch requested during a response waits for that response
to finish and can be cancelled. It affects that chat only; other conversations and new-chat defaults
stay unchanged. If switching fails, the hub restores the previous account and
lets you explicitly keep using it or try another account.

For a browser sign-in on a server without a screen, a `localhost` redirect may
fail to load. Copy its full address and paste it into the sign-in dialog.
Device-code sign-in can be completed from any device.

Existing credentials in `~/.pi/agent/auth.json` are registered in place. New
accounts have private canonical credential files under
`~/.agent-remote/pi-accounts/`; OAuth refreshes update the selected account's
file directly. Account names, defaults, and migration metadata are stored
separately from credentials. Removing an account used by live chats requires
switching or archiving those chats first; saved conversations remain readable.

Saved-account switching applies to hub-managed Pi, including chats doing work
over SSH. An independent Pi process installed on a remote host signs in there.

**From a terminal**, if you prefer — and the only way for a Pi that you declared
in `config.toml` yourself:

```bash
~/.agent-remote/bin/pi        # then type /login
~/.agent-remote/bin/pi auth check --provider anthropic
```

A terminal sign-in opens a browser on a fixed `localhost` port *on the machine
where you run it*. On a server without a screen, run this **on your laptop**
instead; it connects those ports to the hub and completes the sign-in there:

```bash
./scripts/hub-login.sh <ssh-alias-of-the-hub>
```

**With an API key**, put it in `~/.agent-remote/hub.env` so that both the hub
and the agent see it — or let the hub hold the key and keep it away from other
machines ([configuration.md](configuration.md#llm)). Pi treats a key in its
environment as signed in.

## Step 4: Pair your devices

The **token** is the hub's password. Think of it as a house key: anyone holding
it can use your computer through the agent. It's created on the first run and
saved in `~/.agent-remote/token`, readable only by you.

To see it again, with the QR code, at any time (this never creates a new one):

```bash
node packages/hub/dist/index.js --print-token
```

If the installer downloaded Node for you, use `~/.agent-remote/node/bin/node`
instead of `node`.

To pair a device, **scan the QR code** with the phone camera, or open the link
and use **Paste link or token**. Each browser needs this only once.

**On a phone, also add the app to your home screen** (Share → Add to Home
Screen on iPhone). This isn't just for looks: on iPhone, a normal Safari tab
can't receive push notifications.

More devices, installing the app, and replacing the token:
[web-app.md](web-app.md).

## Step 5: Your first chat

Press **New chat**, pick an agent and a machine (both are remembered for next
time) and type a request. The agent starts in the machine's default folder.

Now lock the phone or close the laptop, and come back later. The answer is
there, because the agent never depended on your connection.

### Testing without an AI

Want to check that everything is connected, without an AI model or an API key?
Use the **stub agent** — a fake agent that always gives the same canned reply.
Add this to `config.toml` and restart the hub:

```toml
[agents.stub]
command = ["python3", "~/agent-remote/scripts/stub-agent.py", "--mode", "rpc"]

[hosts.stub]
runner = "local"
agent  = "stub"
```

Write the path as a full path or starting with `~`. A relative path like
`./scripts/…` is looked up from the chat's working folder, not from the repo.

## On macOS

The installer works on macOS, but it can't set up autostart there: that part
uses systemd, which only Linux has. It tells you so and prints the command to
start the hub by hand. From the repository folder:

```bash
~/.agent-remote/node/bin/node packages/hub/dist/index.js
```

(`~/.agent-remote/node` exists only if the installer downloaded Node for you. If
it used the Node you already had, write `node` instead.)

That runs the hub in the terminal window, and closing the window stops it. To
keep it running in the background, with its output saved to a log file:

```bash
set -a; source ~/.agent-remote/hub.env; set +a     # only if you have a hub.env
nohup ~/.agent-remote/node/bin/node packages/hub/dist/index.js \
    >> ~/.agent-remote/hub.log 2>&1 &
```

Things to know:

- **`scripts/restart-hub.sh` doesn't work on macOS.** It relies on Linux-only
  tools to find and start the hub. To restart on a Mac, stop the old process
  (`pkill -f packages/hub/dist/index.js`) and start it again as above.
- **When started by hand, the hub doesn't read `hub.env` by itself.** That's
  why the `source` line above loads it first.
- **If your settings open the hub to a network,** add `--unsafe-bind` to the
  command ([exposure.md](exposure.md)).
- **When the Mac sleeps, the hub sleeps too.** For a hub that's always
  reachable, a Linux machine that stays on is a better home. To start the hub
  automatically at login, you can create a launchd agent yourself.

## Installing by hand

The installer does nothing you can't do yourself. Take this route on a machine
without systemd, or when you want full control.

```bash
git clone https://github.com/atom-int-team/agent-remote && cd agent-remote
npm ci && npm run build
mkdir -p ~/.agent-remote && chmod 700 ~/.agent-remote
```

Create `~/.agent-remote/config.toml`. The smallest useful version, for an agent
that has its own model credentials and runs on this same machine:

```toml
[server]
bind = "127.0.0.1"
port = 8443

[llm]
proxy = false            # the agent uses its own credentials; the hub adds nothing

[agents.pi]
command     = ["~/.agent-remote/bin/pi", "--mode", "rpc"]
model_args  = ["--model", "{model}"]
resume_args = ["--session", "{resume}"]
system_prompt_args = ["--append-system-prompt", "{system_prompt}"]

[hosts.hub]
runner      = "local"    # the agent runs here, as you, with no SSH in between
agent       = "pi"
default_cwd = "~/"
```

> **Two traps in that file.** Both produce confusing errors instead of a clear
> message:
>
> - **Don't leave out the `[llm]` section.** Leaving it out is *not* the same as
>   `proxy = false`. Without it, the hub assumes it holds the API key: it gives
>   the agent a fake key and a proxy address, and every message fails with an
>   authentication error.
> - **Name the agent you actually have.** If you don't set `agent`, the hub uses
>   `pi` and looks for it on its `PATH`. If Pi isn't there, new chats try to
>   start a program that doesn't exist. Set `agent`, or point `command` at the
>   real file.

Start the hub:

```bash
node packages/hub/dist/index.js                 # add --config <path> to use another settings file
node packages/hub/dist/index.js --print-token   # show the pairing token and QR code
```

### Keeping it running

To keep the hub running without systemd, use any process supervisor you like.
On Linux, `scripts/restart-hub.sh` also works: it starts the hub in the
background, writes its output to `~/.agent-remote/hub.log`, remembers the
process ID, and reads `~/.agent-remote/hub.env` for API keys and extra options
(`AGENT_REMOTE_HUB_ARGS=--unsafe-bind`, for example). It doesn't work on macOS —
see [On macOS](#on-macos).

With systemd, create the same service the installer would:

```ini
# ~/.config/systemd/user/agent-remote.service
[Unit]
Description=agent-remote hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/agent-remote
ExecStart=%h/.agent-remote/node/bin/node %h/agent-remote/packages/hub/dist/index.js
EnvironmentFile=-%h/.agent-remote/hub.env
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now agent-remote.service
sudo loginctl enable-linger "$USER"   # without this, the hub stops when you close your SSH session
```

**Write `hub.env` as plain `KEY=value` lines, without `export`.** Both
systemd and `restart-hub.sh` read this file, and systemd rejects the
`export KEY=value` form.

## Where everything lives

Everything the hub stores is in `~/.agent-remote/`. You can change this with
the `AGENT_REMOTE_STATE_DIR` environment variable — but careful: a hub pointed at
an empty folder creates a new token, and all your devices get logged out.

| Path | What it is |
|---|---|
| `config.toml` | Your settings. Only you ever edit it. |
| `token` | The pairing password, readable only by you. |
| `sessions/` | A log of every conversation. This is what lets you reconnect without losing anything. |
| `model-prefs.json` | Which model you picked in the app, per machine and agent. |
| `watches/`, `push/` | Watches, and the keys for push notifications. |
| `bin/`, `pi/`, `node/` | What the installer put there. |
| `hub.env` | Optional: API keys and extra options for the hub. |

The repository folder itself holds no settings and no secrets.

## Updating

```bash
git pull
npm ci && npm run build
systemctl --user restart agent-remote      # or ./scripts/restart-hub.sh
```

A restart briefly disconnects open browser tabs; they reconnect on their own.
Agents running on other machines and cluster jobs keep running, and the hub
reconnects to them. To deploy to a server from your laptop in one command, use
`scripts/sync-vps.sh --host <alias>` — see
[multi-user.md](multi-user.md#updating).

## Uninstalling

```bash
systemctl --user disable --now agent-remote
rm -rf ~/.config/systemd/user/agent-remote.service ~/agent-remote
rm -rf ~/.agent-remote          # careful: this deletes your token and every conversation
```

On a cluster, the files in `~/.agent-remote/bin/` and any running job are left
behind. Cancel the job with `scancel` — it's named `remote`, unless you set a
different `job_name`.
