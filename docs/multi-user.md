# Many people, one front door

**This page is for an administrator** setting up one server (a VPS) that several
people use, each with their own hub. If you're installing agent-remote just for
yourself, you don't need it — see [installation.md](installation.md).

New words? See the [glossary](glossary.md).

## The idea

Picture an apartment building:

- **One front door for everyone** — nginx, the only program facing the internet.
  It looks at which address a visitor asked for and sends them to the right
  flat.
- **A separate, locked flat for each person** — their own unix account on the
  server, running their own hub, with their own token, SSH key, conversation logs
  and cluster account.

Why not one shared hub? Because a hub has **one token that opens everything**:
every host, every conversation. Sharing it would mean sharing all of that. With
one hub per person, the separation is enforced by the operating system itself —
separate accounts, separate processes, separate files — rather than by hub code
that has to stay bug-free. It also means a colleague's cluster jobs really run
*as them*, because their hub really is them.

The full reasoning is in [design/multi-user.md](design/multi-user.md).

- [What you need](#what-you-need) · [How it fits together](#how-it-fits-together)
- [Step 1: Prepare the server](#step-1-prepare-the-server)
- [Step 2: Certificates](#step-2-certificates)
- [Step 3: One hub per person](#step-3-one-hub-per-person)
- [Step 4: Pairing](#step-4-pairing)
- [Pi for everyone](#pi-for-everyone)
- [Installing Pi yourself](#installing-pi-yourself)
- [Self-service enrolment](#self-service-enrolment)
- [Updating](#updating)
- [What each person gets, and what they cannot do](#what-each-person-gets-and-what-they-cannot-do)

## What you need

- **A Linux server** with **systemd**, **nginx** and **rsync**, and root access.
- **A domain with a wildcard DNS record.** Each person gets their own address,
  `<name>.<domain>`, and the owner can use the domain itself (the *apex*).
- **Certificates for both the domain and the wildcard.** Use the DNS-01 check: a
  wildcard certificate can't be obtained over HTTP-01.
- **A copy of this repository**, owned by an ordinary (non-root) account and
  built with `npm ci && npm run build`.
- **A public port.** 443 if it's free; the scripts default to **8443**, which is
  also the one to use when something else already owns 443.

## How it fits together

```
       client (anna)           client (bo)
             │                       │
             │  HTTPS / WSS :8443    │
             ▼                       ▼
   ┌──────────────────────────────────────────────────────────┐
   │  nginx — TLS, one port, one server block per person      │
   │    agent.example.org        → 127.0.0.1:8451             │
   │    bo.agent.example.org     → 127.0.0.1:8452             │
   │    anything else            → 444, no response           │
   └──────────────────────────────────────────────────────────┘
             │                       │
             ▼                       ▼
   ┌───────────────────┐   ┌───────────────────┐
   │ hub as unix anna  │   │ hub as unix bo    │
   │ agent-remote@anna │   │ agent-remote@bo   │
   │ ~/.agent-remote/  │   │ ~/.agent-remote/  │
   │ own token, own    │   │ own token, own    │
   │ ssh key           │   │ ssh key           │
   └───────────────────┘   └───────────────────┘
             │  ssh as anna          │  ssh as bo
             ▼                       ▼
   ┌──────────────────────────────────────────────────────────┐
   │  the cluster — one allocation per person, under their     │
   │  own account, with their own agent state                  │
   └──────────────────────────────────────────────────────────┘
```

**Everyone runs the same program, but nobody can change it.** The hub code lives
once in `/opt/agent-remote/app`, owned by root and read-only. Only each person's
data folder (`~/.agent-remote/`) is theirs — and that's where all the separation
comes from.

## Step 1: Prepare the server

Run once, as root, from the built repository:

```bash
sudo scripts/vps-bootstrap.sh --front-port 8443
```

This sets up everything the hubs share. The *owner* is the account that owns the
repository and will run acme.sh for certificates; `--owner` defaults to the user
who ran `sudo`. Running it again is safe.

| What it creates | What it's for |
|---|---|
| `/opt/agent-remote/node` | A Node.js (20 or newer) that every account can run. It can't live in the owner's home: home folders are private (mode 0750), so nobody else could reach it. |
| `/opt/agent-remote/app` | The built program: owned by root, readable by everyone, writable by no one. |
| `/etc/agent-remote/tls` | Certificates, written by the owner through acme.sh and read by nginx. Kept outside home folders, so locking down a home folder can't break HTTPS. |
| `/usr/local/sbin/agent-remote-publish` | The one root command an update needs, plus `publish.conf`, which records the repository it publishes from. |
| `/etc/sudoers.d/agent-remote` | Lets the owner run exactly these as root: publishing, `systemctl reload nginx`, showing a QR code, and restarting their own hub — nothing else. |
| `agent-remote@.service` | A template for each person's background service. |
| `/etc/nginx/conf.d/agent-remote.conf` | nginx settings for live connections (WebSocket), and a catch-all that answers any unknown address with 444 (no response). |
| `agent-enroll` account | An unprivileged account used for [self-service enrolment](#self-service-enrolment). |

It **doesn't** create anyone's account (that's step 3), and it **doesn't**
reload nginx yet — the catch-all refers to certificates that don't exist until
step 2.

## Step 2: Certificates

As the owner, get two certificates — one for the domain, one for the wildcard —
and install them into the folders step 1 created:

```bash
acme.sh --issue --dns dns_<provider> -d agent.example.org --server letsencrypt
acme.sh --issue --dns dns_<provider> -d '*.agent.example.org' --server letsencrypt

acme.sh --install-cert -d agent.example.org --ecc \
  --fullchain-file /etc/agent-remote/tls/apex/fullchain.pem \
  --key-file       /etc/agent-remote/tls/apex/privkey.pem \
  --reloadcmd      "sudo -n /usr/bin/systemctl reload nginx"
# and the same for '*.agent.example.org' into .../tls/wildcard/
```

- **Why two certificates, not one?** A single certificate for both the domain
  and its wildcard needs two DNS TXT records under the same name at once, which
  some DNS providers can't hold. The two renew independently.
- **Don't skip `--server letsencrypt`.** acme.sh uses ZeroSSL by default, which
  fails without a separate account.

## Step 3: One hub per person

```bash
# the owner's own hub, at the domain itself
sudo scripts/hub-setup.sh anna --apex --domain agent.example.org \
     --cluster-host login.example.edu --partition normal

# everybody after that
sudo scripts/hub-setup.sh bo --cluster-user bo_account
```

For each person, the script:

1. creates their unix account (the name is also their subdomain);
2. takes the lowest free local port between 8451 and 8550 for their hub;
3. writes their `~/.agent-remote/config.toml`;
4. creates an SSH key and the SSH config entry that uses it;
5. pins the cluster login node's host key (see the warning below);
6. writes their nginx block;
7. enables and starts their hub service;
8. prints their pairing QR code.

**Then it prints the new public key, and the one thing it can't do for you:**
that key has to be accepted on the cluster, in the person's account there.
[Self-service enrolment](#self-service-enrolment) removes this manual step.

**The second person needs only a name.** `--cluster-host`, `--cluster-port`,
`--partition`, `--agent` and `--domain` (and `--codex`) are remembered in
`/etc/agent-remote/cluster.conf`, so later runs need just the name and
`--cluster-user`.

**No cluster yet?** `--pi-only` skips it: the person gets a hub with the
server's shared Pi ([Pi for everyone](#pi-for-everyone)) and adds their own
clusters later, from the app.

**Running it again is how you repair a hub.** The account, config, SSH key and
token are kept if they exist; only the service and the nginx block are
rewritten. An existing config is never rewritten, because a new config would
mean a new token — silently unpairing every device that person has.

> **Warning: the host key pin isn't optional.** The hub checks the cluster login
> node's identity strictly. An account with no `known_hosts` entry for it can't
> reach the cluster at all: every SSH connection fails with *Host key
> verification failed*. And since pairing never touches the cluster, the hub
> looks perfectly healthy until someone actually tries to use it. One shared pin
> at `/etc/agent-remote/known_hosts` serves every account. Fill it from a key
> someone checked by hand, not from an automatic scan.

> **Warning: ports belong to the machine, not the person.** The script gives
> each hub its own web port, but the LLM proxy port and the agent-control port
> are **not** assigned per person. Before turning on either feature, choose
> different numbers for each hub. The generated config suggests free ones,
> based on the hub's web port.

## Step 4: Pairing

```bash
sudo agent-remote-qr             # every hub, its state and its address
sudo agent-remote-qr bo          # that person's QR code
```

**Showing a QR code is always safe.** It reads the existing token and never
creates a new one, so the code is the same every time. Nothing in this setup
creates a token as a side effect of displaying one.

**Changing someone's `public_url` doesn't change their token.** The QR code is
the same secret at a new address, so their devices only need to pair again.

## Pi for everyone

Install the Pi agent **once, for everyone**, from the updated and built
repository:

```bash
sudo ./scripts/install-pi-shared.sh --dry-run
sudo ./scripts/install-pi-shared.sh
```

What it does:

- **Installs a fixed Pi version and a checksum-verified Node** (Linux x64/arm64)
  as root-owned, readable releases under `/opt/agent-remote/pi/releases/<version>`.
- **Updates `/opt/agent-remote/pi/installation.json`** in one step, so hubs
  never see a half-written file.
- **Never touches anyone's logins.** It installs from a temporary clean home
  folder, so the administrator's own provider sign-ins aren't copied anywhere.
- **Running it again reuses the same release.** `--pi-version X.Y.Z` installs
  another version *alongside* it, so replacing the program can't break chats that
  are running.
- **A custom `--prefix`** means each hub needs `AGENT_REMOTE_SHARED_PI` in its
  environment, pointing at that prefix's `installation.json`.

**Restart each hub afterwards.** A hub builds its list of hosts when it starts;
refreshing the browser doesn't reload it:

```bash
sudo systemctl restart agent-remote@bo
```

Each hub then finds the shared Pi and adds a host called `shared-pi`. Nothing
else changes:

- existing settings, SSH setup, tokens and custom agents are left alone;
- if a host is already called `shared-pi`, the new one gets a number added;
- `[pi] enabled = false` in someone's config opts their hub out;
- **this Pi always uses the person's own login**, even if another host uses the
  LLM proxy;
- it takes priority over a Pi someone installed for themselves.

### Signing in

Each person opens their pairing link and goes to **Settings → Pi accounts** — or
just presses **New chat**, which shows **Sign in** until Pi can reach a model
provider. No terminal on the server and no SSH tunnel are needed.

- **Providers offer a browser sign-in, a device code, or an API key**, depending
  on what Pi supports for them. On a server, the device code is the easiest.
- **If a browser sign-in ends on a `localhost` page that won't open,** paste
  that page's whole address into the dialog.
- **A sign-in can be cancelled, and expires after ten minutes.**

How logins are protected:

- **Each person's own hub writes their login** into their own Pi folder, which
  must belong to them and be private (0700, with an existing login file at
  0600).
- **What people type during sign-in is hidden.** It travels over their
  authenticated connection and never ends up in chat logs, browser storage or
  the reconnect queue.
- **Sign out removes that person's saved login.** Chats that are already running
  may keep it in memory until they close.

## Installing Pi yourself

Once your account and hub exist, you can add Pi **without an administrator**. As
yourself, on the server:

```bash
cd /opt/agent-remote/app
./scripts/install-pi.sh --dry-run
./scripts/install-pi.sh --restart
```

What to expect:

- **Needs Python 3.9+ and the built hub.** It reuses a suitable Node or installs
  a private, checksum-verified one, and it **refuses to run as root**.
- **Writes only into your own data folder**, and requires an existing
  `config.toml` that belongs to you — which it doesn't change.
- **Your hub finds this Pi the same way it finds a shared one**, through
  `~/.agent-remote/pi/installation.json`, and shows it as the host `hub` (or
  `hub-pi`, if an earlier run of the installer set that up).
- **Everything else is kept:** SSH setup, registered clusters, token, logins and
  conversations. Running it again changes nothing.
- **`--agent-path`** reuses a Pi installed somewhere else. Only a self-contained
  single-file Pi, which has no package for the manifest to point at, is added to
  `config.toml` instead — as a `[hosts.hub-pi]` block, with a private backup of
  the original file. `--host-name` changes that name.

**`--restart` is optional, and interrupts replies in progress.** It finds your
hub service (`agent-remote@<you>.service`, or your own `systemctl --user`
service), checks that the process really is yours and your hub, and restarts
only that process — no root, no searching other people's processes. If it finds
no matching service, the installation still completes and tells you to restart
the hub yourself.

Then sign in from the app, in **Settings → Pi accounts**, as above. The terminal
also works (`~/.agent-remote/bin/pi`, then `/login`), and so does
`./scripts/hub-login.sh <ssh-alias-of-your-vps-account>` from a copy of the
repository on your laptop.

## Self-service enrolment

`hub-setup.sh` needs root, so it needs you, at the moment someone joins.
**Enrolment removes the need for you to be there** — not the need for root. You
create a one-time invitation whenever it suits you; the person uses it whenever
it suits them.

```
you, once:             sudo agent-remote-enroll-token bo --cluster-user bo_account
them, on the cluster:  <shared-dir>/enroll <token>
```

**When they use the invitation**, it creates their account and hub, adds the
hub's key **to their own `~/.ssh/authorized_keys` on the cluster**, installs the
cluster-side runner in their home folder, and prints their QR code.

That middle step is the clever part. It's exactly what `hub-setup.sh` can't do
by itself — and it works because the person running it is already logged in to
the cluster as themselves.

### Managing invitations

| Command | What it does |
|---|---|
| `sudo agent-remote-enroll-token <name> --cluster-user USER` | Create an invitation for `<name>`. `--cluster-user` defaults to `<name>`. |
| `… --days N` | How long the invitation stays valid. Default: 14 days. |
| `sudo agent-remote-enroll-token --list` | Show unused invitations: name, cluster user and expiry date — never the secret itself. |
| `sudo agent-remote-enroll-token --revoke <name>` | Cancel every unused invitation for that name. |

### Publishing the enrolment script on the cluster

Copy these into a folder every cluster user can read:

- `deploy/cluster/enroll`;
- an `enroll.conf`, based on
  [`enroll.conf.example`](../deploy/cluster/enroll.conf.example);
- the enrolment private key;
- a `known_hosts` file with the server's verified host key;
- a copy of `cluster/`.

On the server, set `ENROLL_COMMAND` in `/etc/agent-remote/enroll.conf`, so the
message printed with a new invitation shows the right path. Optional hooks in
`enroll.conf` can install your site's agent programs and shared credentials.

### Why the invitation is safe

The enrolment key sits in a shared folder that every cluster user can read, so
it can't prove *who* is using it. The design assumes exactly that, and trusts
nothing the person says — not even their name:

- **You choose the account name and cluster user when you create the
  invitation.** The person only supplies the secret you gave them; they can't
  pick a different name.
- **Only a fingerprint (hash) of the secret is stored on the server.** Someone
  who reads that file still can't use it to enrol.
- **The invitation is used up before anything is created.** If setup fails half
  way, the same secret can't be replayed.
- **Invitations expire**, and you can revoke them.
- **It doesn't run through root's key.** Creating accounts needs root, so the
  enrolment command does run as root — but it's reached through the unprivileged
  `agent-enroll` account and a single sudoers rule, not through root's own
  `authorized_keys`. A bug in that command then costs one enrolment, not the
  whole machine.

Anyone on the cluster can *try* to enrol, but only a secret you issued, for the
name you chose, works.

## Updating

From your laptop, with a copy of the repository and an SSH alias for the server:

```bash
export AGENT_REMOTE_VPS_HOST=my-vps      # or pass --host my-vps
./scripts/sync-vps.sh
```

It:

1. copies your working copy of the repository to the server (with rsync —
   including uncommitted changes);
2. runs `npm ci` and the build on the server;
3. updates the agent extensions on the configured remote hosts;
4. restarts the right things: in a multi-person setup (where
   `/opt/agent-remote/app` exists) it publishes there and restarts **every**
   `agent-remote@` hub through the one sudo command; otherwise it restarts the
   single hub.

Options: `--dry-run` only shows what files would change (no build, no restart);
`--no-restart` copies and builds, but leaves everything running.

> **Warning: publishing restarts everybody's hub.** Don't do it casually in the
> middle of someone's working day. To restart a single person's hub:
> `sudo systemctl restart agent-remote@<name>`. Step 1 lets only the owner do
> that without a password; add the same pair of sudoers rules for any enrolled
> person who should be able to finish setting up their own hosts.

> **Warning: `systemctl reload nginx` reports success even when nginx can't use
> its port.** The old nginx keeps running, the new settings never take effect,
> and the only trace is `[emerg] bind() … Address already in use` in nginx's
> `error.log`. `nginx -t` doesn't catch this either. Check what's actually
> listening with `ss -ltn`.

## What each person gets, and what they cannot do

Each person set up this way gets:

- their own unix account on the server;
- an SSH key that logs in to the cluster **as them**;
- their own hub on a private local port, kept running by systemd;
- their own `~/.agent-remote/` (mode 700) with their token, conversation logs
  and runner state;
- their own address and QR code;
- allocations, agents and files on the cluster under their own account.

**They can't** see other people's conversations, read other people's tokens, or
submit work in someone else's name. That's not because the hub politely refuses
— the operating system simply doesn't allow it.

**Know the limits.** Agents running on the hub's own machine talk to their hub
over private connections. But the optional LLM proxy and the runner's port on
remote machines **don't check who is connecting**, and on a machine shared with
other people that matters. [SECURITY.md](../SECURITY.md) explains each case and
when it applies.
