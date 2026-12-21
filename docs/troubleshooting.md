# Troubleshooting

Find what you're seeing below, read why it happens, and follow the fix.
Problems specific to clusters are in [clusters.md](clusters.md#troubleshooting).

New words? See the [glossary](glossary.md).

- [Where to look first](#where-to-look-first)
- [The hub will not start](#the-hub-will-not-start)
- [A client cannot reach it](#a-client-cannot-reach-it)
- [It loads but nothing happens](#it-loads-but-nothing-happens)
- [Sessions and agents](#sessions-and-agents)
- [Models](#models)
- [Notifications and files](#notifications-and-files)
- [Performance](#performance)

## Where to look first

**Read the hub's log.** Where it is depends on how you started the hub:

```bash
# Installed with scripts/install.sh on Linux (a systemd user service)
systemctl --user status agent-remote
journalctl --user -u agent-remote -n 100 -f

# Started with scripts/restart-hub.sh
tail -n 100 -f ~/.agent-remote/hub.log

# One hub per person on a shared server (docs/multi-user.md)
sudo journalctl -u agent-remote@<name> -n 100 -f
```

If you started the hub by hand in a terminal, the log is that terminal.

**Look at the first lines the hub prints when it starts.** They list which
settings file it read, where it keeps its data, every host it knows, where
notifications will go, and where the token came from. Most setup mistakes are
visible right there, before you even open a browser.

**Look at the conversation logs.** `~/.agent-remote/sessions/` holds the full
record of each conversation, including every change of state. When the app and
your memory disagree, this is what actually happened.

## The hub will not start

Find the message the hub printed:

| The hub says | What it means | What to do |
|---|---|---|
| `config error: …` | There's a mistake in `config.toml`. The message names the setting and the file. | Fix it and start the hub again. The hub reads the settings **only when it starts**, so no edit takes effect until a restart. |
| `refusing to bind …` | `config.toml` tells the hub to listen on a network address, but you didn't give it permission. This is a safety catch working as intended. | If you really mean to open the hub to a network, start it with `--unsafe-bind` (with `restart-hub.sh`, put `AGENT_REMOTE_HUB_ARGS=--unsafe-bind` in `hub.env`). First read [exposure.md](exposure.md). |
| `[server] tls_cert and tls_key must be set together` or `… does not exist` | HTTPS needs both a certificate and its key. | Set both, or neither. Both files must exist when the hub starts, and the hub's user must be able to read them. |
| `[watches] enabled = true needs [notify] enabled = true` | Watches are turned on, but notifications are off, so a watch would have nowhere to report. | Turn on `[notify]`, or turn off `[watches]`. |
| `[agent_control] port … is already the LLM proxy port` | Two features are set to use the same port. | Give each a different port number — especially when several hubs share one machine. |
| `EADDRINUSE` | Another program is already using the hub's port. Often it's an old hub that didn't shut down. | Find it with `ss -ltnp` on Linux, or `lsof -nP -iTCP:8443 -sTCP:LISTEN` on macOS, and stop it. |
| `[agent_control] hosts names "x", which is not a configured host` | A host name in `[agent_control] hosts` doesn't match any `[hosts.*]` section — usually a typo. | Correct the name. |

## A client cannot reach it

### Nothing loads at all

**Why:** by default the hub listens only on its own machine, so no other device
can reach it. That's on purpose.

**Fix:** choose a way in from [exposure.md](exposure.md), or open an SSH tunnel
from your computer and use `http://127.0.0.1:8443`:

```bash
ssh -L 8443:127.0.0.1:8443 <hub>
```

### The QR code or pairing link opens a page that never loads

**Why:** the link contains `public_url`, or, if that isn't set, the address the
hub listens on. Behind nginx, a tunnel or Tailscale, that isn't the address your
device should open. And if the link starts with `http://127.0.0.1`, a phone that
opens it tries to connect to *itself*.

**Fix:** set `public_url` in `config.toml` to the address your devices really
use, restart the hub, and pair again.

### On WSL2, the address the hub shows can't be reached

**Why:** WSL2 runs on a private virtual network inside Windows, and that address
exists only there. The hub warns about this when it starts.

**Fix:** see [exposure.md](exposure.md#wsl2).

### A device that used to work now says the token is invalid

The app shows *Your pairing token was not accepted*, and the hub logs
`invalid token`.

**Why:** the token is stored in the hub's data folder (`~/.agent-remote/`). If
the hub was started with a *different* or empty folder, it created a brand-new
token, which silently logged out every device. The same happens if someone
deleted the token file on purpose.

**Fix:** check the `AGENT_REMOTE_STATE_DIR` variable and, for a service, its
`WorkingDirectory`. Once the hub uses the right folder, show the pairing link
again. This reads the existing token and never creates a new one:

```bash
node packages/hub/dist/index.js --print-token
```

### The app installs, but push notifications don't work

**Why:** browsers allow notifications only on `https://` (or `localhost`). On
iPhone, the app must also be opened from the home screen, not from a Safari tab.

**Fix:** switch to an HTTPS address ([exposure.md](exposure.md)), and on iPhone
use Share → **Add to Home Screen**.

## It loads but nothing happens

### The page appears, but the agent's replies never show up

**Why:** almost always the live connection (WebSocket) is blocked, usually by
nginx or another proxy in front of the hub. You'll see a failed `/ws`
connection in the browser's developer console.

**Fix:** nginx needs the `Upgrade` and `Connection` lines, and a long
`proxy_read_timeout`. The example in
[exposure.md](exposure.md#nginx-in-front) has both.

### It worked, then stopped after a while

**Why:** a proxy in front of the hub cuts connections that are quiet for too
long.

**Fix:** raise `proxy_read_timeout` (nginx) or the equivalent setting in your
proxy.

### After reconnecting, part of the conversation is missing

**Why:** while nobody was connected, the agent wrote more than the runner can
hold, so the oldest part was dropped. The app shows this as a gap instead of
pretending nothing is missing.

**Fix:** nothing to fix. The newest output is complete.

## Sessions and agents

### Runner handshake times out while SSH connects

A listening SSH port does not guarantee that it forwards to the runner. The hub
waits up to ten seconds for a runner `hello` and checks the allocation's job ID
before marking the link connected. Check the cluster job log and the relay's
listeners if this handshake fails.

For reverse transport, deploy the current `cluster/runner.py` and replace the
old runner allocation once its agents have finished. Its reverse forward binds
explicitly to `127.0.0.1`: an implicit `localhost` bind can succeed on IPv6 alone
while a different IPv4 listener occupies the same port. Updating the file does
not change an already running runner.


### A session is stuck on `starting` or `queued`

**Why:**
- **`queued` on a cluster** means the job queue hasn't given you a machine yet.
  It's waiting in line, not frozen. The **Hosts** panel shows the reason.
- **`starting` that never ends on a local host** usually means the agent program
  isn't where `command` in `config.toml` says it is.

**Fix:** for `queued`, wait, or ask for fewer resources — see
[clusters.md](clusters.md#troubleshooting). For `starting`, check the path in
`command`.

### The agent starts but never answers

**Why:** usually `command` points at a wrapper script that does something
(loads a module, activates conda, …) before starting the real agent. Meanwhile,
the first message waiting for the agent gets lost. The runner protects against
this: it keeps checking whether the agent is ready and holds messages until it
is. After 180 seconds you get an error that names the wrapper.

**Fix:** make sure the wrapper ends by starting the agent with `exec`, and does
its setup quickly. Wrapper scripts are otherwise fine.

### Every message fails with an authentication error

**Why:** most often it's the `[llm]` section of `config.toml`. **If that section
is missing, the hub assumes it holds the API key itself.** It gives the agent a
fake key and sends its requests through the hub, where there's no real key to
use.

**Fix — choose one:**
- **The agent has its own login or key:** add this to `config.toml` and restart
  the hub:

  ```toml
  [llm]
  proxy = false
  ```

- **The hub should hold the key:** set `api_key_env` to the name of the
  variable holding the key, and make sure that variable is in the **hub's**
  environment. For a systemd service, that means `~/.agent-remote/hub.env` — not
  your `.bashrc` or `.zshrc`.

### "command not found" when a session starts, but the command works in your terminal

**Why:** a hub running as a background service doesn't get the same `PATH` as
your terminal, so it can't find programs by their short name.

**Fix:** in `command`, write the full path, or a path starting with `~`. If the
agent is a script, name its interpreter too (for example `python3`). Don't use a
relative path like `./bin/agent`: it's looked up from the session's working
folder, not from where you expect.

### A session started by another agent never appears

**Why:** letting agents start other agents needs three things, and one is
missing.

**Fix:** check that
1. `[agent_control]` is turned on in `config.toml`;
2. the session-tools extension is installed where the agent runs;
3. an agent that was already running before you installed it has reloaded its
   extensions, or has been resumed once.

Details: [agent-control-plane.md](agent-control-plane.md#keeping-the-far-side-in-step).

### A session says `archived` or `dead` and won't answer

**Why:** both are on purpose. Opening such a session only shows its history; it
doesn't restart the agent.

**Fix:** press **Resume** to continue the conversation.

## Models

### The model list is empty, or there's a text field instead of a list

**Why:** the agent can't list its models. That's allowed: you lose the list,
nothing else, and the model is still applied when the agent starts.

**Fix:** type the model name in the text field, or give the list some choices
with `models` under that agent in `config.toml` ([configuration.md](configuration.md#agents)).

### A model your provider offers is rejected as unknown

**Why:** an agent's list of known models is fixed when that agent version is
released. Newer models aren't in it.

**Fix:** see
[clusters.md](clusters.md#agent-releases-that-are-too-old-to-know-a-model).

### A model choice didn't stick

**Why:** a model chosen in the app is saved per session, and a default per host
and agent is saved in `~/.agent-remote/model-prefs.json`. A session that is
already running keeps the list of models it had when it started.

**Fix:** choose the model again in that session, or start a new session to pick
up changes to the list.

## Notifications and files

- **Notifications don't arrive:** go through the checklist in
  [notifications.md](notifications.md#when-nothing-arrives).
- **A file path in the chat won't open:** see
  [files.md](files.md#limits-and-what-is-refused). Two common reasons: files on
  a `runner = "local"` host are refused on purpose, and `/tmp` on a cluster's
  compute node can't be seen from the login node.

## Performance

When it "feels slow", the hub can tell you where the time went. It prints one
line per reply:

```
[timing] abcdef01 mycluster/codex 12.4s  open 0ms · workflow 0ms · model 23ms · hold 0ms · send 84ms · start 213ms · first 11.9s · tail 180ms
```

| Part | Time spent on |
|---|---|
| `open` | getting a machine and starting the agent, if they weren't already running |
| `workflow` | checking and reloading an outdated workflow extension |
| `model` | checking the selected model and applying a change if needed |
| `hold` | waiting until the agent can accept a prompt after compaction or other post-turn work |
| `send` | getting your message to the agent (confirmed by the runner) |
| `start` | until the agent starts working on it |
| `first` | until the first text you can read |
| `tail` | the rest of the reply |

Older hub versions included `workflow`, `model`, and `hold` in `open`.
All times are measured on the hub's clock. In the example, almost all 12.4
seconds are `first`: the model was thinking, not the connection being slow.

**The one part the hub can't see is your device's own connection.** Open the
app with `?debug` at the end of its address, and the timing also shows
`turn ack …/first …`, measured on the device. That's how you spot a phone whose
connection died while it was asleep.

### Replies arrive in one big lump instead of word by word

**Why:** something between the hub and the model provider is holding the reply
back until it's complete.

**Fix:** if you put a proxy in front of the hub's LLM proxy, add
`proxy_buffering off;` to it.

### The build crashes on a small server

**Why:** building the project briefly needs about 1 GB of memory, and the system
kills the build when it runs out (an "OOM kill").

**Fix:** build on another machine and copy the result over, or add swap space
to the server.
