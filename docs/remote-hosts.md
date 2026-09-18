# Running the agent on another machine

Your files don't always live on the hub's machine. They may sit on a
workstation at the office, a lab server, or a university machine you log into
over SSH.

The idea here is simple: **instead of carrying the files to the worker, send the
worker to the files.** The agent runs on that other machine, so opening,
searching and editing files there is fast and direct. The hub stays where it
is and passes your messages along.

New words? See the [glossary](glossary.md#where-the-agent-runs).

- [Which setup do you need?](#which-setup-do-you-need)
- [What the other machine needs](#what-the-other-machine-needs)
- [Registering the machine](#registering-the-machine) — step 1
- [Installing the runner](#installing-the-runner) — step 2
- [Configuring the host](#configuring-the-host) — step 3
- [SSH keys](#ssh-keys)
- [Faster connections](#faster-connections)
- [SSH targets](#ssh-targets)

## Which setup do you need?

| Your situation | Use |
|---|---|
| A machine you can SSH into, and you can put a small script on it | **This page**: a `runner = "login"` host |
| An HPC cluster, where work has to go through the Slurm job queue | [clusters.md](clusters.md) |
| You just want the agent to *visit* a machine over SSH, without installing anything there | [SSH targets](#ssh-targets), at the end of this page |

> **Is the machine shared with other people?** Read
> [SECURITY.md](../SECURITY.md) first. The runner doesn't check who is talking
> to it, so on a machine where others have accounts, they may be able to run
> commands as you.

## What the other machine needs

| Requirement | Why |
|---|---|
| **SSH without a password prompt** | The hub has to log in by itself, with no one there to type a password. Test it *from the hub*: `ssh <alias>` must connect straight away. |
| **Python 3** | To run `runner.py`. It uses only Python's standard library, so there's nothing to `pip install`. |
| **The agent program** | Installed on that machine, with its own login to the model provider — unless the hub holds the key for it ([below](#where-the-model-key-lives)). |
| **`runner.py`** | The one file this project puts there ([step 2](#installing-the-runner)). |

## Registering the machine

**Step 1: teach the hub how to reach the machine.**

The hub doesn't keep its own list of addresses. It uses the SSH settings file,
`~/.ssh/config`, just like the `ssh` command does. In `config.toml` you only
write a machine's short name (its *alias*), and SSH works out the address,
port, username and key. That way your configuration also works on someone
else's hub.

Registering does **not** install anything on the machine, and doesn't add it
to `config.toml`. It only makes the machine *reachable* from the hub.

**Always do this on the hub, as the user the hub runs as.** If you register from
your laptop, the checks test your laptop's keys and network. Every step reports
success, and then the hub still can't connect.

### From the app

1. Open **Hosts** in the sidebar and choose **Add Host** (or use the host menu
   in **New chat**).
2. Describe the machine in one of three ways: paste a `Host` block from an SSH
   config file, fill in a form (address, username, port, optional jump host),
   or pick an alias the hub already knows.
3. The app shows exactly what it will add to the SSH config, and the server's
   fingerprint — its unique ID, which lets you check you're talking to the right
   machine. Confirm both.
4. The app tries the keys the hub already has. If the machine needs a new key,
   you choose how to get it accepted:
   - **Show public key** — to paste into a web portal, or send to an
     administrator;
   - **Copy append command** — a command to run on a machine you can already
     log into;
   - **Use password / OTP** — if the machine accepts a password or a one-time
     code.

**If setup stops half-way** — you haven't confirmed the fingerprint yet, the
key is still waiting for approval in a portal, or a login failed — the host is
marked **Pending** or **Needs attention**, with the problem written under its
name. Press **Finish setup** to continue where it stopped. It won't touch the
SSH config again; it only shows the fingerprint if the machine isn't trusted yet
and installs a key if one is still needed.

For a machine that already works, **Check connection** tests it again.

### From the command line

On the hub, as the hub's user:

```bash
./scripts/add-host.sh mycluster                  # then paste an SSH config block
./scripts/add-host.sh mycluster --host login.example.edu --user alice
./scripts/add-host.sh mycluster --verify         # check a registered machine again
```

The script adds a clearly marked block to the hub's `~/.ssh/config`, shows you
the machine's fingerprint and remembers it, and gets a key accepted.

- **If the key is still waiting for approval** in a portal, the script ends
  with **PENDING**. Once it's approved, run it again with `--verify` to confirm
  access.
- **Run it again without `--verify`** to finish anything else left over, such as
  trusting a machine whose fingerprint changed.

### Removing a machine

```bash
./scripts/remove-host.sh mycluster --dry-run     # see what would change
./scripts/remove-host.sh mycluster
```

It removes only the block it added to `~/.ssh/config`, and backs up everything
it changes. Your keys, the list of trusted machines (`known_hosts`), the
machine's list of accepted keys (`authorized_keys`) and your conversations are
all kept. Add `--keep-ssh-config` to keep the alias for other uses.

## Installing the runner

**Step 2: put `runner.py` on the machine.** It's the only file this project
needs there:

```bash
ssh <alias> 'mkdir -p ~/.agent-remote/bin'
scp cluster/runner.py <alias>:~/.agent-remote/bin/runner.py
```

`scripts/deploy-cluster.sh` copies more — tools for browsing old
conversations, optional agent extensions, a model list. But it's made for Slurm
clusters and tests itself by submitting a cluster job, so on an ordinary
machine it doesn't fit. Copying this one file is the whole installation.

## Configuring the host

**Step 3: tell the hub about the machine** in `~/.agent-remote/config.toml`:

```toml
[hosts.workstation]
runner      = "login"           # the agent runs on a machine reached over SSH
ssh_alias   = "workstation"     # the name from ~/.ssh/config
agent       = "pi"              # which agent new chats use
default_cwd = "~/projects"      # the folder new chats start in

[hosts.workstation.agents.pi]
command = ["~/.local/bin/pi", "--mode", "rpc"]   # where the agent is on THAT machine
```

Then **restart the hub** — it reads `config.toml` only when it starts. The
machine appears in **New chat**.

### Where the model key lives

Decide this on purpose; there's no safe default for every case. Two options:

- **The agent logs in on that machine** — write `[llm] proxy = false`. Simplest,
  if the agent is already signed in there.
- **The hub holds the API key** — write `proxy = true`. The other machine gets
  only a fake placeholder key, and the agent's requests travel back through an
  SSH tunnel to the hub, which adds the real key. This also works on machines
  with no internet access of their own.

Details: [configuration.md](configuration.md#llm).

## SSH keys

**Give the hub its own new SSH key** rather than copying one you already use
elsewhere. Then limit what that key may do, in the other machine's
`~/.ssh/authorized_keys`:

```
from="<hub-ip>",no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA...
```

This means: accept this key only from the hub's address, and don't allow extras
the hub doesn't need.

**Never add `no-port-forwarding`.** The hub works entirely through SSH tunnels,
and that option forbids them. The resulting error is a plain
`Permission denied (publickey)`, which looks like the key isn't installed at
all.

On a cluster, `from=` must also include the login node's internal address.
[clusters.md](clusters.md#ssh-keys-for-the-hub) explains why.

## Faster connections

The hub checks on the machine regularly. By default, every check opens a brand
new SSH connection and logs in again, which is slow. You can let SSH keep one
connection open and reuse it. Add this to the hub's `~/.ssh/config`:

```
Host workstation
    ControlMaster auto
    ControlPath ~/.ssh/cm-%r@%h:%p
    ControlPersist 10m
```

## SSH targets

Sometimes you don't want to install anything on a machine at all. An **SSH
target** is a registered machine that the agent *visits*: the agent keeps
running on the hub and uses the `ssh` command to look at files and run commands
on the target.

As soon as a machine is registered and reachable, it appears in **New chat**
under **Pi · VPS**. The chosen machine is remembered for that conversation, and
the agent is told which one it is.

The difference from a `runner = "login"` host matters when something looks
wrong:

| | `runner = "login"` host | SSH target |
|---|---|---|
| Where the agent runs | on the other machine | on the hub |
| Whose files its file tools see | the other machine's | **the hub's** |
| Needs `runner.py` on the other machine | yes | no |
| How it reaches the other machine | through the runner | by running `ssh` commands itself |

In other words, it isn't a mounted drive and it isn't a sandbox: when the agent
opens a file with its normal tools, it opens a file *on the hub*. The chat list
and filters still show the target machine's name.

**Which agents can do this.** Pi, by default. Any other agent running on the hub
can too, if its settings include `system_prompt_args` and `ssh_targets = true`.

**A good first message** is to ask the agent to inspect the connection and
propose a plan. It gets a ready-made
[workflow](../skills/cluster-tunnels/SKILL.md) for exploring the machine, making
changes, checking them and cleaning up. Choosing a machine never starts an
installation by itself; installing an agent there is a separate request.
