# Security

**What this software is:** a remote shell with your credentials attached to an
LLM, reachable from a browser. Anyone who holds the pairing token can run commands
as the account the agent runs under, read anything it can read, and spend
whatever model credentials it holds. Deploy it accordingly.

## Reporting a vulnerability

Please report privately through GitHub's **Report a vulnerability** button on the
repository's Security tab, rather than opening a public issue. Include what you
did, what happened, and how bad you think it is. There is no bounty and no SLA;
this is a small project.

## What protects you by default

- **Loopback only.** The hub binds `127.0.0.1` and refuses anything else without
  an explicit `--unsafe-bind`.
- **Auth cannot be turned off.** There is no `auth = "none"`, no default token
  and no dev-mode escape hatch. A random token is generated on first run into
  `<state>/token` at mode 0600.
- **Constant-time comparison.** Tokens are checked with
  `crypto.timingSafeEqual`.
- **The token never travels in a query string** — it goes in the WebSocket auth
  message or an `Authorization` header, because query strings land in proxy logs
  and browser history. Unauthenticated sockets are closed with code 4401.
- **Hub-local runners use a private Unix socket** (0600 inside a 0700
  directory), so no other account on the hub can drive them or read their event
  stream.
- **The file route is read-only**, refuses `runner = "local"` hosts, never
  serves scriptable documents as executable HTML, and passes paths to the far
  side as single-quoted arguments. Opt-in HTML previews are downloaded as inert
  bytes and executed only in an opaque-origin, script-only sandboxed iframe.
  The frame receives no token or application capabilities. Its content policy
  blocks external resources; the application shell's frame policy also blocks
  frame URL navigation. Preview reads are limited to 32 MiB and must complete
  successfully before execution.
- **The read-only operations API (`/ops/v1/*`) is inert by default.** It returns
  `404` unless `<state>/ops-token` exists as a `0600` file (length ≥ 16) whose
  value differs from the pairing token. Even when enabled, it allows only
  `GET`/`HEAD`, checks the bearer token in constant time per request (so
  removing or rotating the file takes effect immediately without restarting the
  hub), and requires a direct loopback socket with a loopback `Host` header and
  no reverse-proxy forwarding headers.
- **Secrets stay out of the repository.** `.gitignore` covers every `*.toml` but
  the example, and the hub never writes your config.
- **Interactive credentials are never persisted.** Passwords, OTPs and provider
  logins entered during host setup or Pi sign-in are masked, never written to
  chat logs or the reconnect queue, and never replayed.

## Known limitations

### HTML preview resource use

The HTML sandbox separates a document from the application's DOM, storage,
credentials, and authenticated APIs. It is not a CPU or memory quota. A document
can consume substantial browser resources even when its source fits within the
32 MiB limit. Preview only files you intended to open; close the preview or tab
if a visualization becomes unresponsive. Downloading and opening the original
HTML outside Agent Remote does not retain Agent Remote's sandbox policies.

These are real, current, and decide whether particular deployments are safe. None
is theoretical.

### The runner's control port does not authenticate

On a remote host the hub reaches `runner.py` over an SSH-forwarded **TCP port**
bound to loopback, and the runner checks nothing about who connects. A connection
to that port is arbitrary command execution as the account the runner belongs to,
because opening a session carries argv, cwd and environment.

Loopback is per *machine*, not per user. So:

| Situation | Who can reach it |
|---|---|
| `runner = "local"` | nobody else — it is a 0600 Unix socket, not TCP |
| `runner = "slurm"`, `proxyjump`, exclusively allocated nodes | nobody but you |
| `runner = "slurm"`, shared or oversubscribed nodes | whoever else's job lands on that node |
| `runner = "slurm"`, `transport = "reverse"` | **every user of the login node**, always |
| `runner = "login"` on a multi-user machine | every user of that machine |

If your case is one of the last three, decide deliberately: request exclusive
nodes (`sbatch_extra = ["--exclusive"]`), keep to `proxyjump`, or accept that
co-tenants can act as your cluster account. Authenticating that port — or
replacing it with a forwarded Unix socket where the site's `sshd` permits
`AllowStreamLocalForwarding` — is the outstanding fix, and both ends have to ship
together.

### The LLM proxy does not authenticate

With `[llm] proxy = true` the hub listens on a loopback TCP port, strips whatever
authorization arrives, and injects your real key. On a machine with other unix
users, any of them can spend your key by talking to that port. The far side of
the `ssh -R` has the same property on a shared compute node.

It never leaks the key itself: the far side stores only a placeholder, which you
can verify.

### The agent control plane rides a shared loopback port

The port carrying delegation lands on the far side's loopback, with the same
co-tenancy consequence as above. The token is **per session**, so a co-tenant who
reads it can act as that session but not as you, and a child can never
prompt its parent or an unrelated session. The port is deliberately not
randomised — a child's environment is fixed when it spawns, and a fresh port per
tunnel rebuild would leave live children holding a URL that no longer resolves.

### One token, one person

The hub is single-tenant: one token grants every host and every session. Sharing
a hub means sharing everything. For several people, run
[one hub per person](docs/multi-user.md) so the operating system enforces the
boundary.

### Self-service enrolment shares a key

The enrolment key published on a cluster is readable by every account there, so
it cannot identify its caller. That is why the forced command trusts nothing the
caller says, the account name is fixed by the administrator at mint time, only
the token's hash is stored, and the token is consumed before provisioning. It
still means anyone on that cluster can *attempt* an enrolment; they can only
redeem a secret you issued.

## Deploying it safely

- **On a laptop or a single-user box**, loopback plus a tailnet is enough.
- **On a public VPS**, terminate TLS (directly or behind nginx), keep the hub on
  loopback, and do not enable the LLM proxy if other people have accounts there.
- **On a shared cluster**, prefer `proxyjump` with exclusive nodes; treat
  `transport = "reverse"` as exposing command execution to the login node.
- **Use a fresh SSH keypair for the hub**, restricted in `authorized_keys` with
  `from=` and `no-agent-forwarding`. Never `no-port-forwarding` — the tunnels are
  the mechanism.
- **Keep the state directory at 0700.** It holds your token, every transcript and
  the push keys.
- **An agent reads untrusted input.** Web pages, logs and files can contain
  instructions aimed at it. Everything it can reach, it can be talked into
  touching — which is the strongest argument for the credential and host limits
  above.

## Secrets, and where they live

| What | Where | Mode |
|---|---|---|
| pairing token | `<state>/token`, or `[server] token` | 0600 |
| ops API token (optional) | `<state>/ops-token` | 0600 |
| model API key | the hub's environment, via `<state>/hub.env` | 0600 |
| Web Push keys | `<state>/push/` | private |
| TLS key | wherever `tls_key` points | private |
| agent credentials | the agent's own store, on the machine it runs on | 0600 in a 0700 directory |
| SSH keys | the hub user's `~/.ssh` | as OpenSSH requires |

The repository holds none of these, and nothing in it writes your `config.toml`.
