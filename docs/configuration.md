# Configuration

All of the hub's settings live in one file: `~/.agent-remote/config.toml`
(or another file you name with `--config`). It's written in
[TOML](https://toml.io), a simple `key = value` format with `[sections]`.

**You edit this file by hand, and the hub never changes it.** Your comments and
formatting stay exactly as you left them — even when you pick a model in the
app, that choice is saved somewhere else.

New words? See the [glossary](glossary.md#settings-and-files).

- [The settings most people need](#the-settings-most-people-need)
- [Three traps](#three-traps)
- [Command line and environment](#command-line-and-environment)
- Full reference: [`[server]`](#server) · [`[llm]`](#llm) · [`[agents.*]`](#agents) · [`[hosts.*]`](#hosts) · [`[supervision]`](#supervision) · [`[agent_control]`](#agent_control) · [`[notify]`](#notify) · [`[watches]`](#watches) · [`[pi]`](#pi)
- [Which model a session starts on](#which-model-a-session-starts-on)

A fully commented example, with the reasoning behind every setting, is in
[`config/agent-remote.example.toml`](../config/agent-remote.example.toml). This
page covers the same ground in tables.

## The settings most people need

Most people only ever touch a handful of settings. Here is a complete, working
file for the common case — the hub and the agent on one machine, reachable from
your devices — with what each part does:

```toml
# ── How devices reach the hub ────────────────────────────────────────────
[server]
bind = "127.0.0.1"                         # only this machine can connect (safest)
port = 8443                                # the installer uses 8443
# public_url = "https://agent.example.org" # the address your phone opens, if it differs

# ── Where the model key lives ────────────────────────────────────────────
[llm]
proxy = false                              # the agent uses its own sign-in or key

# ── A machine the agent runs on ──────────────────────────────────────────
[hosts.hub]
runner      = "local"                      # the agent runs right here
agent       = "pi"                         # the agent new chats use
default_cwd = "~/"                         # the folder new chats start in

# ── Optional: notifications ──────────────────────────────────────────────
# [notify]
# enabled = true
```

- **`[server]`** decides who can reach the hub. `127.0.0.1` means "only this
  machine"; to open the hub to a network, see [exposure.md](exposure.md). Set
  `public_url` when your devices use a different address than the hub listens
  on — for example behind nginx or Tailscale — so the pairing QR code points to
  the right place.
- **`[llm]`** decides who holds the key to the AI model. `proxy = false` means
  the agent has its own sign-in; that's right for almost every single-machine
  setup. Always write this section — see the [traps](#three-traps).
- **`[hosts.<name>]`** describes one machine the agent can run on. `<name>` is
  what the app shows. Add more blocks for more machines
  ([remote-hosts.md](remote-hosts.md), [clusters.md](clusters.md)).
- **`[notify]`** turns on notifications when you want them
  ([notifications.md](notifications.md)).

If you installed with `scripts/install.sh`, it already wrote a file like this.
And if Pi was installed with a manifest, you don't even need a `[hosts.*]`
block — the hub finds that Pi by itself (see [`[pi]`](#pi)).

## Three traps

These three cause most "it doesn't work" reports, and none of them gives a clear
error:

1. **Leaving out `[llm]` is not the same as `proxy = false`.** Without the
   section, the hub assumes it holds the API key (`proxy = true`). It gives the
   agent a fake placeholder key, and an agent that had its own working sign-in
   fails every message with an authentication error. Always write
   `proxy = false` or `proxy = true` explicitly.
2. **The hub reads this file only when it starts.** No change takes effect
   until you restart the hub.
3. **Changing the data folder gives you a new token.** The token lives in the
   hub's data folder (`AGENT_REMOTE_STATE_DIR`, normally `~/.agent-remote`).
   Point the hub at a different or empty folder and it creates a fresh token —
   which silently logs out every paired device.

---

## Command line and environment

```
node packages/hub/dist/index.js [--config <path>] [--unsafe-bind] [--print-token]
```

| Flag | What it does |
|---|---|
| `--config <path>` | Use this settings file instead of `~/.agent-remote/config.toml`. |
| `--unsafe-bind` | Allow the hub to listen on an address other than loopback. Without it, the hub refuses and explains why. |
| `--print-token` | Show the pairing token and QR code, then exit. It never creates a new token. |
| `--version`, `--help` | Show the version, or the help text. |

| Variable or file | What it does |
|---|---|
| `AGENT_REMOTE_STATE_DIR` | The hub's data folder. Default: `~/.agent-remote`. The settings file, token and conversation logs are found here — so a different or empty folder means a new token, and every paired device is logged out. |
| `AGENT_REMOTE_SHARED_PI` | Where to find the manifest of a Pi installed for everyone at a non-standard location ([multi-user.md](multi-user.md#pi-for-everyone)). If the file named here can't be trusted, the hub refuses to start. |
| `~/.agent-remote/hub.env` | Extra environment variables, such as API keys, as plain `KEY=value` lines. **The hub doesn't read this file itself** — the systemd service and `scripts/restart-hub.sh` load it before starting the hub. |

If the settings file doesn't exist, the hub stops and prints the commands to
create one from the example.

## `[server]`

How the hub listens for your devices.

| Key | Default | What it means |
|---|---|---|
| `bind` | `"127.0.0.1"` | The address the hub listens on. The default means "only this machine". Anything else needs `--unsafe-bind`. |
| `port` | `8080` | The port the hub listens on. The installer writes 8443. |
| `token` | generated | The pairing password. **Leave it out:** on first run the hub creates a random token and saves it to `~/.agent-remote/token`, readable only by you. There is no way to run without a token. |
| `public_url` | — | The address your devices should open, when it's not the one the hub listens on. Behind nginx, a tunnel or Tailscale, the two usually differ in everything — `http`/`https`, host name and port — so the hub can't work it out itself. It only affects what the pairing link and QR code contain; nothing listens or connects there. Must be a full `http://` or `https://` address. |
| `tls_cert`, `tls_key` | — | Paths to a certificate and its key, to serve HTTPS directly without nginx. Set both or neither; both files must exist when the hub starts. |

## `[llm]`

Who holds the key to the AI model: the agent itself, or the hub. New words?
See the [glossary](glossary.md#models-and-credentials).

| Key | Default | What it means |
|---|---|---|
| `proxy` | **`true`** | **`false`** — the hub stays out of it; the agent uses its own sign-in or key. Right for every `runner = "local"` setup. **`true`** — the hub holds the key. The agent on the other machine gets only a fake placeholder key, and its requests travel back to the hub through an SSH tunnel (`ssh -R`); the hub swaps in the real key on the way out. |
| `provider` | `"anthropic"` | Which provider's traffic is sent through the hub. A model from a *different* provider goes out directly, using whatever credentials exist where the agent runs. The hub warns you about that, because otherwise you'd only find out when a message fails. |
| `api_key_env` | `"ANTHROPIC_API_KEY"` | The name of the environment variable that holds the real key **on the hub**. For a systemd service, that means `hub.env`, not your terminal's settings. |
| `proxy_port` | `8787` | The port the hub's key proxy listens on. Direct SSH forwards use the same port; reverse transport uses a per-runner port on the compute node and adjusts the agent's injected URL. |
| `upstream` | `"https://api.anthropic.com"` | Where the hub sends model requests. Change it only if you run your own gateway in front of the provider. |
| `model` | — | The model new sessions start on when nothing more specific is set (see [Which model a session starts on](#which-model-a-session-starts-on)). |

The other keys matter only with `proxy = true`. **`proxy` applies to every host
at once**, not per host: turning it on for a cluster also gives the placeholder
key to a host that had its own working sign-in.

## `[agents]`

One block per agent, written `[agents.<name>]`. The `<name>` is what a host's
`agent` setting and the app's agent picker refer to.

**`pi` and `codex` are built in**, so they need no block. Writing a block for
one of them *adjusts* the built-in definition rather than replacing it. See
[agents.md](agents.md).

| Key | What it means |
|---|---|
| `command` | The command that starts the agent, as a list: `["program", "arg", …]`. `~` is expanded on the machine where the agent runs. **Required** for a new agent (not for `pi` or `codex`). |
| `model_args` | Added to the command when a model is chosen, e.g. `["--model", "{model}"]`. |
| `resume_args` | Added to continue an earlier conversation, e.g. `["--session", "{resume}"]`. |
| `system_prompt_args` | Added to pass the hub's instructions to the agent, e.g. `["--append-system-prompt", "{system_prompt}"]`. |
| `ssh_targets` | Can this agent, running on the hub, be pointed at a registered [SSH target](remote-hosts.md#ssh-targets)? Default `true` for `pi`, `false` for other agents. Needs `system_prompt_args`. |
| `model` | The model new sessions with this agent start on. |
| `models` | Choices for the app's model list, for an agent that can't list its models itself. They're added *after* whatever the agent reports, never instead of it. |
| `reasoning_levels` | Reasoning levels to offer when the agent doesn't list its own. Also the list of levels a switch is allowed to pick. |
| `model_catalog_command` | The name of an agent extension command the hub uses to list models and to switch model and reasoning together. |
| `history` | `"codex"` or `"pi"` — the format the agent saves conversations in, so **Browse history** can read them. |
| `history_path` | The script that reads saved conversations, on the machine where the agent runs. |
| `history_dirs` | Folders the `pi` reader looks in instead of `~/.pi/agent/sessions`, for a Pi-based build that keeps its own. Only allowed with `history = "pi"`. |

**Placeholders** you can use in the `*_args` settings:

| Placeholder | Becomes |
|---|---|
| `{model}` | the full model choice, `provider/id`, with `:level` when a reasoning level is set |
| `{model_id}` | just the model's id |
| `{provider}` | just the provider |
| `{model_pin}` | the model choice saved for the session |
| `{reasoning}` | the reasoning level |
| `{resume}` | what identifies the conversation to continue |
| `{system_prompt}` | the hub's instructions for the agent |

**If any placeholder in a group has no value, the whole group is left out.**
That way a flag never appears without its value. When two groups are optional
independently of each other, write a list of lists:

```toml
model_args = [["--model", "{model_id}"], ["--reasoning", "{reasoning}"]]
```

Here `--model` is added whenever a model is set, and `--reasoning` only when a
reasoning level is set too.

## `[hosts]`

One block per machine, written `[hosts.<name>]`. The `<name>` is what the app
shows. At least one host must exist — unless the hub finds an installed Pi by
itself (see [`[pi]`](#pi)), which counts as one.

| Key | Default | For | What it means |
|---|---|---|---|
| `runner` | — | all | **Required.** Where the agent runs: `"local"` (on the hub itself), `"login"` (on the machine behind `ssh_alias`), or `"slurm"` (on a cluster's compute node, inside an allocation). |
| `ssh_alias` | — | login, slurm | **Required.** The machine's name in the hub's `~/.ssh/config`. **The SSH config is the only list of addresses:** never put host names, ports, jump hosts or key files here — SSH looks those up from the alias. |
| `ssh_user` | detected | login, slurm | Your username on that machine. Normally left out: the hub asks the machine (`echo $USER`). It matters on clusters, because compute nodes aren't in your SSH config, and SSH would otherwise use your *local* username for the last hop. |
| `agent` | `"pi"` | all | The agent new chats on this host use. It's only a default — one host can run different agents side by side. Name the agent you actually have. |
| `default_cwd` | `"~/"` | all | The folder new chats start in. |
| `model` | — | all | The model new sessions on this host start on. |
| `runner_path` | `"~/.agent-remote/bin/runner.py"` | login, slurm | Where `runner.py` is on that machine. |
| `job_name` | `"remote"` | slurm | The name the hub gives its allocations. The hub only ever touches jobs with this name, never all of your jobs. **Two hosts on the same cluster need different names**, or they grab each other's allocation. |
| `partition` | — | slurm | **Required.** The Slurm partition to use. |
| `cpus` | `1` | slurm | CPUs for the allocation. One is enough: the allocation only gives the agent somewhere to run; real computations go in their own jobs. |
| `mem` | `"2G"` | slurm | Memory for the allocation. |
| `walltime` | `"24:00:00"` | slurm | How long each allocation lasts. Must be in Slurm's format, `HH:MM:SS` or `D-HH:MM:SS`. |
| `account`, `sbatch_extra` | — | slurm | For sites that require them: an account, and any other `sbatch` options, e.g. `sbatch_extra = ["--account=proj", "--qos=short"]`. |
| `transport` | `"proxyjump"` | slurm | How the hub reaches the compute node. `"reverse"` is for clusters where compute nodes accept no incoming connections — see [clusters.md](clusters.md#when-ssh-to-a-compute-node-is-blocked). |
| `relay_host`, `relay_identity` | the login node's own full host name (`hostname -f`); `~/.ssh/id_mobile_agent_relay` | slurm, `reverse` only | The address the compute node connects back to, and the cluster-side key it uses. |

### A different program path on one host

When an agent lives in a different place on one particular machine, don't
declare the agent again — add an override for that host. It changes only the
keys you write:

```toml
[hosts.mycluster.agents.pi]
command = ["/opt/pi/bin/pi", "--mode", "rpc"]
```

### Older per-host keys

Configs from before `[agents]` existed may use the per-host keys `codex`,
`shim_path`, `sandbox`, `codex_model`, `codex_models` and `codex_threads_path`.
They still work and mean the same thing. **But they're refused if the same agent
also has a global `[agents.<name>]` block** — the hub couldn't know which one you
meant, and a wrong guess about a program path would only show up as a dead
session. Move them into `[hosts.<name>.agents.<agent>]` instead.

The old `atom_cli` key now needs a global `[agents.atom-cli]` block, because
`atom-cli` is no longer built in; the hub's error message shows the block to
add.

## `[supervision]`

How the hub looks after allocations on `slurm` hosts.

| Key | Default | What it means |
|---|---|---|
| `renew_before_minutes` | `15` | This many minutes before an allocation's walltime ends, the hub books a replacement and moves sessions over without interrupting them — so nobody waits in the queue at that moment. |
| `idle_grace_minutes` | `30` | How long after the last message a host still counts as "in use". The hub renews allocations and rebuilds lost connections only while a host is in use; a chat merely left open in a browser doesn't keep a machine booked. |
| `idle_timeout_minutes` | `120` | After this long with no activity, the runner exits and gives the allocation back. The next message books a new one and waits in the queue. A `local` host's runner has nothing to give back, so it ignores this and stops only with the hub. |
| `auto_archive_hours` | `0` (disabled) | Set `24` to archive conversations after a day without user or agent activity. Ongoing or queued work, unfinished turns, watches and pending wake-ups protect the whole parent/child conversation. History stays in Recents and can be resumed. This does not extend the allocation idle timeout. |
| `heartbeat_seconds` | `20` | How often the hub checks that the runner is alive. After three missed answers, it rebuilds the connection. |

## `[agent_control]`

Lets an agent start and manage other agents. **Off by default.** See
[agent-control-plane.md](agent-control-plane.md).

| Key | Default | What it means |
|---|---|---|
| `enabled` | `false` | Turn the feature on. |
| `port` | `8788` | A port on the hub, reachable only from the hub's own machine; agents on other machines reach it through an SSH tunnel. It must differ from the server port and from `proxy_port`, or the hub won't start. |
| `hosts` | all hosts | Which hosts agents may start new sessions on. A name that isn't a configured host stops the hub from starting. |
| `max_depth` | `2` | How deep the chain may go: a session at this depth can't start another. `0` would mean no delegation at all. |
| `max_children` | `4` | How many running child sessions one session may have. |
| `max_live` | `8` | How many agent-started sessions may run across the whole hub. |
| `read_limit` | `200` | The most entries one `session_read` returns. |
| `read_bytes` | `32768` | The most bytes one `session_read` returns. Limiting entries alone isn't enough: a single tool result can be a megabyte. |

## `[notify]`

Where notifications go, and the rules that keep them from becoming spam. **Off
by default.** See [notifications.md](notifications.md).

| Key | Default | What it means |
|---|---|---|
| `enabled` | `false` | Turn notifications on. |
| `web_push` | `true` | Send push notifications to devices that signed up in **Settings → Notifications**. Needs one set of keys, created once in `~/.agent-remote/push/`. **Never replace those keys** — that silently signs every device out of notifications. |
| `vapid_subject` | `public_url`, when it's `https` | A contact address push services require. Must start with `mailto:` or `https://`; Apple rejects anything else, and only when it tries to deliver. |
| `webhook_url` | — | A web address to post notifications to — ntfy, a Telegram bot, anything that accepts a URL. Used when no device has signed up for push, and as a backup when a push reached nobody. Must be an `http://` or `https://` address. |
| `webhook_format` | `"json"` | `"json"` posts `{event, title, body, sessionId, watchId, ts}`. `"text"` posts only the message, with the title in a `Title` header — the format ntfy expects. |
| `webhook_headers` | — | Extra headers for the webhook, such as the password or token the receiving service needs. Written as its own table: `[notify.webhook_headers]`. |
| `debounce_seconds` | `30` | How long to wait after a reply ends before it counts as "waiting for you". Agents pause between steps; this keeps each pause from sending a notification. |
| `quiet_hours` | — | Hours (local time) with no notifications to you, as `[from, to]` — two whole hours from 0 to 23, e.g. `[23, 8]` for 23:00–08:00. Ranges past midnight work. Agents are still woken during quiet hours. |
| `max_wakeups_per_hour` | `6` | How many times per hour one session may be woken. Without a limit, a watch could wake an agent that creates a watch that wakes it again — a loop that burns through your model budget. |

## `[watches]`

Questions the hub keeps checking for you, such as "is this job finished?"
**Off by default**, and it needs `[notify] enabled = true` as well — otherwise
the hub refuses to start, rather than check things with nobody to tell.

| Key | Default | What it means |
|---|---|---|
| `enabled` | `false` | Turn watches on. |
| `min_interval_seconds` | `60` | No watch checks more often than this. A `command` watch runs a shell command on a remote machine, often a shared login node. |
| `default_interval_seconds` | `120` | How often a watch checks when it doesn't say. It can't be lower than `min_interval_seconds`. |
| `max_hours` | `48` | A watch older than this expires, and says so. |
| `max_live` | `32` | How many watches may be active across the whole hub. |
| `max_per_session` | `8` | How many watches one session may create. |
| `output_bytes` | `2048` | How much of a `command` watch's output is kept and reported. |
| `failures_before_alarm` | `5` | After this many failed checks in a row, the watch reports that it can't check. |

## `[pi]`

| Key | Default | What it means |
|---|---|---|
| `enabled` | `true` | When the hub starts, look for an installed Pi through its manifest — `/opt/agent-remote/pi/installation.json` first, otherwise `~/.agent-remote/pi/installation.json` — and offer it as a host running on the hub: `shared-pi` for an install shared by everyone, `hub` for your own. If a local host in your config already runs that Pi, that host is used instead. Set `false` to turn this off. |

Good to know:

- **`[shared_pi]`** is the older name of this section, and still works.
- **A manifest that can't be trusted** — for example one another user could
  change — is skipped, and the hub names it in its startup log instead of
  refusing to start. (A manifest named explicitly with `AGENT_REMOTE_SHARED_PI`
  is stricter: then the hub doesn't start.)
- **A Pi found this way always uses its own sign-in**, even when
  `[llm] proxy = true` ([multi-user.md](multi-user.md#pi-for-everyone)).
- **If a host with the same name already exists**, the found Pi gets a number
  added, such as `hub-2`.

## Which model a session starts on

Several places can name a model. The most specific one wins:

1. **The session's own choice**, made in the app. It's kept when an allocation
   is renewed.
2. **The saved choice for that host and agent**, in
   `~/.agent-remote/model-prefs.json`. The app writes this file; don't edit it by
   hand.
3. **`model` in `[agents.<name>]`.**
4. **`model` in `[hosts.<name>]`.**
5. **`model` in `[llm]`.**

A model chosen in the app does two things: it switches the running agent right
away, **and** it's passed to the agent the next time it starts. Without the
second part, renewing an allocation would quietly switch the conversation back
to the default model.
