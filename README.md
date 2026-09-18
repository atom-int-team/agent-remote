# agent-remote

Talk to an AI coding agent from your phone or any browser, while the agent
itself works on **your** computer, with your files, and keeps going when you
disconnect.

---

## What is this, in plain words?

AI coding agents (such as Pi or Codex) usually run in a terminal. You sit in
front of the screen while they work, and if you close the laptop, they stop.

agent-remote removes that. Picture this:

> You are on a train. You open a web page on your phone and type: *"Look at
> yesterday's results and prepare a new run based on them."* The agent, sitting
> on your work machine, reads the files, edits them and starts the job. The
> train enters a tunnel and you lose signal — the agent keeps working. When you
> are back online, the page shows you everything that happened while you were
> away.

Two promises shaped the whole project:

1. **Losing connection loses nothing.** Phones go offline, laptops sleep, tabs
   get closed. The agent doesn't care, and when you come back you see exactly
   what you missed — no gaps, no duplicates.
2. **Anyone can install it, anyone can modify it** Nothing is hardcoded. Your
   machines are the ones already listed in your `~/.ssh/config`, and you can
   plug in the agent of your choice.

## How it works

Think of a small office with three roles:

| Role | In the office | In agent-remote |
|---|---|---|
| **Hub** | The front desk. Always open, checks who you are, and writes everything into a logbook. | A program that runs all the time on a server or a desktop. It serves the web page, checks your password (the *token*) and keeps a log of every conversation. The log is why you can reconnect without losing anything. |
| **Runner** | The foreman on site. Takes your requests from the front desk and hands them to a worker. | A tiny Python script on the machine where the work happens. It starts one agent per conversation. |
| **Agent** | The worker who actually does the job. | The AI coding agent itself — Pi by default. |

So the chain is: **your browser → hub → runner → agent.**

```
   your phone or laptop (just a web browser)
        │  over the internet, encrypted
        ▼
   ┌──────────────────────────────────────────────────┐
   │  HUB — always on: a small server, or your desktop │
   │   the web page · password check · conversation log│
   └──────────────────────────────────────────────────┘
        │  on the same machine, over SSH, or on an HPC cluster
        ▼
   ┌──────────────────────────────────────────────────┐
   │  RUNNER — starts one agent per conversation       │
   │   agents keep running when you disconnect         │
   └──────────────────────────────────────────────────┘
```

**Why the agent runs next to your files, not next to you.** An agent spends
its time opening, searching and editing files. When it sits on the same machine
as those files, that is fast and simple. If it had to reach them from far away,
every tiny step would become a remote command.

**The web app.** There is nothing to download from an app store. The hub serves
a web page that works in any browser. On a phone you can also add it to your
home screen, so it opens like a normal app and can send you notifications.
[docs/web-app.md](docs/web-app.md) explains how.

---

## Quick start

### What you need

- A computer that is **on most of the time** — a spare box, a workstation or a
  small rented server (VPS). Linux is the tested case; macOS works too, but you
  start the hub yourself (see [installation](docs/installation.md#on-macos)).
- **Node.js 20 or newer** and **Python 3**. If your Node is too old, the
  installer downloads a fresh one just for this project.
- An account with an AI model provider, or an API key.

### Step 1 — Install

```bash
git clone https://github.com/atom-int-team/agent-remote && cd agent-remote
./scripts/install.sh
```

The installer builds everything, installs the Pi agent, creates a settings file
at `~/.agent-remote/config.toml`, sets the hub to start automatically (on
Linux), and prints a **password (token)** and a **QR code**. Running it again is
safe: it never overwrites your settings or your token.

### Step 2 — Open the app

For safety, the hub starts out **reachable only from the machine it runs on** —
like a door that only opens from inside the building. That is why the link it
prints starts with `http://127.0.0.1` (which means "this same computer").

To open it from your own laptop, create a private tunnel over SSH and leave it
running:

```bash
ssh -N -L 8443:127.0.0.1:8443 <the-hub-machine>
```

Then open `http://127.0.0.1:8443` in your laptop's browser.

To use it from your **phone** or from anywhere, give it a proper way in:

```bash
./scripts/install.sh --expose tailscale                        # a private network between your own devices
./scripts/install.sh --expose tls --domain agent.example.org   # your own domain with HTTPS
```

Not sure which one? Read [docs/exposure.md](docs/exposure.md) — it is short, and
it also explains which option gives you push notifications.

### Step 3 — Connect the agent to a model

The agent needs access to an AI model. In the app, press **New chat** — it shows
a **Sign in** button until this is done — or open **Settings → Pi accounts**.

### Step 4 — Chat

Press **New chat**, pick a machine and type your request. Lock your phone, come
back later — the answer will be there.

Full details, including installing by hand:
[docs/installation.md](docs/installation.md).

---

## Where the agent can run

That's all you need for a single machine. Everything below is optional:

| You want the agent to work… | Read |
|---|---|
| on another computer you can SSH into | [docs/remote-hosts.md](docs/remote-hosts.md) |
| on an HPC cluster, inside a Slurm job | [docs/clusters.md](docs/clusters.md) |
| using a different agent, or one you wrote | [docs/agents.md](docs/agents.md) |
| and tell you when a job or a reply is done | [docs/notifications.md](docs/notifications.md) |
| for several people on one shared server | [docs/multi-user.md](docs/multi-user.md) |

---

## Using a different agent

The hub isn't tied to one agent. Any command-line program that follows a small
set of rules — reading and writing simple JSON lines, and being able to resume a
saved conversation — can be plugged in. The rules are written down in
[docs/protocol.md](docs/protocol.md) §3.

**Pi** (the default, installed for you) and **Codex** come ready to use.
Adding another is a few lines in the settings file:

```toml
[agents.pi]
command     = ["~/.agent-remote/bin/pi", "--mode", "rpc"]
model_args  = ["--model", "{model}"]
resume_args = ["--session", "{resume}"]
```

Want to test everything without a real AI or an API key?
`scripts/stub-agent.py` is a fake agent that always gives the same canned reply.
It's handy for checking that the plumbing works.

More: [docs/agents.md](docs/agents.md).

---

## Security, the short version

**Whoever has your token can use your computer as you.** They can run commands,
read your files and spend money on your AI account. Treat the token like the
key to your house, and read [SECURITY.md](SECURITY.md) before making the hub
reachable from a network.

What protects you out of the box:

- **Closed by default.** The hub only listens on its own machine. Opening it
  up requires a deliberate extra flag (`--unsafe-bind`).
- **The password can't be switched off.** There is no "no password" mode. A
  random token is created on first run and stored where only you can read it.
- **Your secrets stay out of the repository.** Settings, the token and keys
  live in `~/.agent-remote/`.

What you should know:

- **One token opens everything.** Don't share a hub with other people; give
  each person their own ([docs/multi-user.md](docs/multi-user.md)).
- **Shared machines have a known weak spot.** When the agent runs on a machine
  where other people also have accounts, those people may be able to send it
  commands. [SECURITY.md](SECURITY.md) explains exactly when this applies and
  how to avoid it.
- **An AI agent can be tricked.** A web page or a file it reads may contain
  instructions aimed at it. Only give it access to what it really needs.

---

## Glossary

| Word | Meaning |
|---|---|
| **Hub** | The always-on program that serves the web app and keeps the conversation log. |
| **Runner** | The small script that starts agents on the machine doing the work. |
| **Agent** | The AI coding assistant itself (Pi, Codex, …). |
| **Token** | Your password for the hub. Every device you use needs it once. |
| **Pairing** | Giving a device the token — by scanning the QR code or opening the link. |
| **Host** | A machine the agent can run on. |
| **Loopback** (`127.0.0.1`) | "This same computer." A hub on loopback can't be reached from anywhere else. |
| **Exposure** | How your devices reach the hub: an SSH tunnel, Tailscale, or HTTPS. |
| **Tailscale** | A service that joins your devices into a private network, as if they were at home together. |
| **Slurm, allocation** | Slurm is the job queue on many HPC clusters; an allocation is a machine it has reserved for you. |

More terms: [docs/glossary.md](docs/glossary.md).

---

## Documentation

| Page | What's inside |
|---|---|
| [docs/installation.md](docs/installation.md) | installing, connecting a model, pairing your devices |
| [docs/web-app.md](docs/web-app.md) | opening the app, adding it to a phone's home screen |
| [docs/configuration.md](docs/configuration.md) | every setting in `config.toml` |
| [docs/agents.md](docs/agents.md) | Pi, Codex, your own agent, choosing models |
| [docs/remote-hosts.md](docs/remote-hosts.md) | running the agent on another machine over SSH |
| [docs/clusters.md](docs/clusters.md) | running the agent on an HPC cluster with Slurm |
| [docs/exposure.md](docs/exposure.md) | reaching the hub: Tailscale, HTTPS, nginx |
| [docs/notifications.md](docs/notifications.md) | getting notified; "watches" that wait for a job for you |
| [docs/agent-control-plane.md](docs/agent-control-plane.md) | letting one agent start and manage other agents |
| [docs/files.md](docs/files.md) | opening a report or a plot the agent mentions |
| [docs/multi-user.md](docs/multi-user.md) | one hub per person on a shared server |
| [docs/troubleshooting.md](docs/troubleshooting.md) | when something doesn't work |
| [docs/protocol.md](docs/protocol.md) | technical reference: message formats and the agent rules |
| [docs/design/](docs/design/) | why it is built this way (background reading, not instructions) |

Contributing, running the tests and the repo layout:
[CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT — see [LICENSE](LICENSE).
