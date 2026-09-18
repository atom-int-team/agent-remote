# Glossary

The words this documentation uses, explained in plain language. Terms are
grouped by topic, so related ideas sit next to each other.

- [The basics](#the-basics)
- [Where the agent runs](#where-the-agent-runs)
- [Reaching the hub](#reaching-the-hub)
- [The app and notifications](#the-app-and-notifications)
- [Models and credentials](#models-and-credentials)
- [Settings and files](#settings-and-files)
- [Clusters](#clusters)
- [Session states](#session-states)
- [For developers](#for-developers)

## The basics

| Term | Meaning |
|---|---|
| **Hub** | The program that runs all the time on one machine. It serves the web app, checks your token, starts agents and keeps a log of every conversation. Think of it as the front desk of an office. |
| **Runner** | A small Python script (`runner.py`) on the machine where the agent works. It starts one agent per conversation and passes messages back and forth. Think of it as the foreman on site. |
| **Agent** | The AI coding assistant that does the actual work: Pi (the default), Codex, or any other program that follows the [agent rules](protocol.md#3-runner--agent--the-rpc-contract). |
| **Host** | A machine the agent can run on. Each host has a name, which the app shows in **New chat**. |
| **Session** | One conversation with an agent. It has its own agent process and its own log. |
| **Token** | The hub's password. Whoever has it can use the hub — and through it, your machines. Treat it like a house key. |
| **Pairing** | Giving a browser or phone the token, by scanning the QR code or opening the pairing link. Each device does this once. |
| **Stub agent** | `scripts/stub-agent.py`, a fake agent that always gives the same reply. Useful for testing the setup without an AI model. |

## Where the agent runs

| Term | Meaning |
|---|---|
| **`runner = "local"`** | The agent runs on the hub's own machine. The simplest setup. |
| **`runner = "login"`** | The agent runs on another machine that the hub reaches over SSH. See [remote-hosts.md](remote-hosts.md). |
| **`runner = "slurm"`** | The agent runs on a cluster, inside a machine reserved through the Slurm queue. See [clusters.md](clusters.md). |
| **SSH target** | A machine the agent *visits* over SSH while it keeps running on the hub. Nothing is installed on that machine, but the agent's file tools see the hub's files, not the target's. See [remote-hosts.md](remote-hosts.md#ssh-targets). |
| **SSH alias** | A short name for a machine in `~/.ssh/config`, such as `mycluster`. The hub uses these names instead of storing addresses itself. |

## Reaching the hub

| Term | Meaning |
|---|---|
| **Loopback** (`127.0.0.1`, `localhost`) | The address every computer uses to talk to *itself*. A program listening on loopback can't be reached from any other device. |
| **Bind** | Which network address the hub listens on. `127.0.0.1` means "only this machine"; `0.0.0.0` means "every network this machine is on". |
| **`--unsafe-bind`** | The flag you must add to let the hub listen on anything other than loopback. It's a safety catch: opening the hub to a network should be a deliberate choice. |
| **Port** | A numbered "door" on a machine. The hub uses 8443 when the installer set it up. |
| **Exposure** | Your chosen way for devices to reach the hub: an SSH tunnel, Tailscale, HTTPS or nginx. See [exposure.md](exposure.md). |
| **SSH tunnel** (port forwarding) | A private passage through an SSH connection. `ssh -L` makes a port on *your* computer lead to a port on the remote one; `ssh -R` does the reverse. The hub relies heavily on both. |
| **Tailscale, tailnet** | Tailscale is a service that joins your devices into a private network (a *tailnet*), as if they were all at home together, wherever they are. Devices in it get addresses like `100.x.y.z`. |
| **WireGuard** | The technology Tailscale is built on; you can also set it up yourself. |
| **HTTPS, TLS** | Encrypted web connections. The `s` in `https://` means TLS is in use. |
| **Certificate** | A file that proves a server really owns its domain name. HTTPS needs one. Let's Encrypt gives them out for free. |
| **Secure origin** | An address the browser trusts: anything on `https://`, or `localhost`. Browsers allow push notifications, camera access and app installation only there. |
| **`public_url`** | The address your devices should open, written in `config.toml`. It only decides what the pairing link and QR code contain. |
| **nginx, reverse proxy** | nginx is a popular web server. As a *reverse proxy* it receives visitors' connections and passes them on to a program behind it — here, the hub. |
| **WebSocket** | A connection that stays open so the hub can send you new text the moment the agent writes it. If it's blocked, the app loads but stays silent. |
| **WSL2** | Windows Subsystem for Linux: a way to run Linux inside Windows. Its default network setup hides the hub from other devices. |

## The app and notifications

| Term | Meaning |
|---|---|
| **Web app** | The page the hub serves. It works in any browser, with nothing to download. |
| **Installed app** (PWA) | The same web app added to a phone's home screen or a desktop. It gets its own icon and window, and on iPhone it's the only way to receive notifications. |
| **Push notification** | A message that pops up on your phone or computer even when the app is closed. |
| **Webhook** | A web address the hub sends a message to when something happens — for example a Telegram bot or [ntfy](https://ntfy.sh). Used when no device gets push notifications. |
| **Watch** | A question the hub keeps asking for you, such as *"is job 8213 finished yet?"*, and reports on when the answer changes. See [notifications.md](notifications.md). |
| **Wake-up** | A new turn the hub starts for an agent when a watch fires, so the agent can continue once a job is done. |
| **Quiet hours** | Hours during which the hub doesn't send you notifications. |

## Models and credentials

| Term | Meaning |
|---|---|
| **Provider** | The company whose AI model the agent uses, such as Anthropic or OpenAI. |
| **Model** | The specific AI the agent talks to, written as `provider/model-id`. |
| **API key** | A secret string that lets a program use a provider's models, billed to your account. |
| **Sign-in** (OAuth) | Logging the agent in to a provider account through a browser, instead of using an API key. |
| **LLM proxy** | An optional mode (`[llm] proxy = true`) where the *hub* holds the API key. The agent gets a fake placeholder key, and the hub swaps in the real one as requests pass through. Useful when the key shouldn't be stored on a shared cluster. |
| **Pin** | A model choice saved for a session, so it stays on that model even when its agent is restarted. |

## Settings and files

| Term | Meaning |
|---|---|
| **State directory** | `~/.agent-remote/` — where the hub keeps everything: settings, the token, conversation logs. Pointing the hub at a different one gives it a new token. |
| **`config.toml`** | The settings file, `~/.agent-remote/config.toml`. You edit it by hand; the hub reads it only when it starts. See [configuration.md](configuration.md). |
| **`hub.env`** | `~/.agent-remote/hub.env` — extra environment variables for the hub, such as API keys, written as plain `KEY=value` lines. |
| **systemd, service** | systemd is the program that starts and supervises background services on most Linux systems. The installer registers the hub as a *user service* called `agent-remote`. |
| **Lingering** | A systemd setting that keeps your user services running after you log out. Without it, the hub stops when you close your SSH session. |
| **Extension** | A small add-on file installed into the agent, giving it extra abilities, such as starting other agents or redirecting model traffic to the hub. |

## Clusters

| Term | Meaning |
|---|---|
| **HPC cluster** | A group of powerful computers shared by many users, typically at a university or research lab. |
| **Slurm** | The job queue many clusters use. You ask for resources, and Slurm gives you a machine when one is free. |
| **Job** | A piece of work submitted to Slurm with `sbatch`. |
| **Allocation** | A machine (or part of one) that Slurm has reserved for you. agent-remote keeps one allocation per host so the agent has somewhere to run. |
| **Login node** | The cluster machine you SSH into. It's shared by everyone and usually has strict limits, so heavy programs get killed there. |
| **Compute node** | A cluster machine that runs jobs. The agent runs here, inside an allocation. |
| **Partition** | A named group of compute nodes, for example `normal` or `gpu`. |
| **Walltime** | The maximum time an allocation may last. When it ends, the hub moves your sessions to a fresh allocation (a *handover*), usually without you noticing. |
| **Idle timeout** | If nobody uses a host for a while, the runner exits and gives the machine back. The next message waits in the queue for a new one. |
| **`job_name`** | The name the hub gives its allocations (`remote` by default). The hub only ever touches jobs with this name, so your other jobs are safe. |
| **Shared filesystem** | Storage that every cluster machine sees, usually your `$HOME`. `/tmp` is *not* shared — each machine has its own. |
| **`proxyjump`** | The default way the hub reaches a compute node: through the login node, with one SSH command. |
| **`reverse`** | An alternative for clusters that block SSH into compute nodes: the compute node connects *out* to the login node instead. It has security trade-offs; see [SECURITY.md](../SECURITY.md). |

## Session states

| State | Meaning |
|---|---|
| **`starting`** | The agent is being started. |
| **`queued`** | Waiting for the cluster to provide a machine. Not frozen — just a queue. |
| **`running`** | The agent is up and working, or waiting for your next message. |
| **`reconnecting`** | The connection to the agent dropped, and the hub is restoring it. The agent itself usually keeps working. |
| **`archived`** | You put the session away. You can still read it; press **Resume** to continue it. |
| **`dead`** | The agent process ended. You can still read it; press **Resume** to continue it. |
| **Gap** | Part of a transcript couldn't be kept, because too much output piled up while nobody was connected. The app says so instead of hiding it. |

## For developers

| Term | Meaning |
|---|---|
| **RPC mode** | A way of running an agent where a program, not a person, talks to it — here, by exchanging JSON messages. |
| **JSONL** | "JSON Lines": one JSON object per line of text. It's the format the hub, runner and agent use to talk. |
| **Agent control plane** | The feature that lets an agent start and manage other agents (*delegation*). See [agent-control-plane.md](agent-control-plane.md). |
| **Design record** | A document in [design/](design/) that explains *why* something was built a certain way. Background reading, not instructions. |
