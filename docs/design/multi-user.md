# Why one hub process per person

A record of the decision behind [../multi-user.md](../multi-user.md), which is
the operator guide. This is the argument; that is the procedure.

## The problem

The hub is single-tenant, and not by accident. Authentication resolves exactly
one token, and whoever holds it gets every host and every session. The SSH layer
spawns a bare `ssh <alias>`, so the cluster identity is simply whatever unix user
the hub process happens to be. Nothing in the hub has a concept of a user.

That was the right shape for one person. It stops working the moment a colleague
wants in, and the two obvious ways forward are both worse than they look.

**Sharing one hub** fails on identity rather than on permissions. A process runs
as one unix user or it does not; to run as somebody else you must be them or be
root, and no amount of `chmod` in an install script changes that. A colleague's
session would carry the owner's UID: full read/write over the owner's home,
including their SSH keys and credentials; every file created owned by the owner
and counted against their quota; and every agent writing the owner's state
directory, which on a network filesystem without coherent locking is how
history databases get corrupted. Loosening permissions only widens what an
already-fully-privileged process can reach.

**Making the hub multi-tenant** is the honest engineering answer and still the
wrong first move. Per-user tokens are easy. The rest is not: the session
registry is built on single-tenant assumptions, and allocation supervision,
walltime renewal, model preferences and the control plane would all become
per-(user, host). Worse, the SSH layer would have to act *as* each colleague,
which means one process holding every colleague's private key — precisely the
concentration the design already warns about. It moves the custody problem rather
than solving it.

## The intention

Give each person their own hub process, running as their own unix account, and
put one front door in front of all of them. Colleagues see a single service;
behind it, isolation is enforced by the operating system rather than by code that
has to stay correct.

## Why it works out cheaply

Three properties of the existing system do the heavy lifting.

**State is already per-home.** The state directory defaults to
`$HOME/.agent-remote`, so two hubs under two unix users share nothing — tokens,
session logs and runner state separate themselves.

**Pairing is already built.** `--print-token` prints a URL and a terminal QR
code, and the app reads the token from the link. Onboarding is one scan, with no
new code.

**Cluster identity follows the unix user for free.** Because the SSH layer uses
the process owner's `~/.ssh/config`, a hub running as a given account reaches the
cluster as that account, submits allocations as them, and its agents write their
home. The property that would be hardest to build into a multi-tenant hub is the
one you get by not building it.

It also settles a capacity question. Where an agent keeps SQLite state on a
network filesystem, the rule that forces its processes onto one node is
per-state-directory — which is to say **per user**. Two different users on two
different nodes touch different databases and are perfectly safe. Each person
only has to be consistent with themselves.

## The one hub change it needed

`[server] public_url`. Everything else held: the hub needed no changes to run
several times over. But behind a terminating proxy the listener says nothing
about what a phone should open — the scheme is `http`, the bind is loopback and
the port is private — so `--print-token` drew a QR code for an address reachable
from nowhere. `public_url` short-circuits that one guess and affects nothing
else: no port is bound or dialled because of it.

## What the deployment is not free to choose

**The front port** is whatever is free. Where something else already terminates
TLS on 443 — and cannot share it — 8443 is the fallback, and it has the pleasant
property that a hub which previously served its own TLS there keeps working with
the same URL and token.

**The PWA is not path-prefix clean**, which settles a question the first draft
left open: the manifest declares `start_url` and `scope` as `/`, the service
worker registers at `/sw.js`, the client dials `${location.host}/ws`, and the
bundle is built with the default base. Under `/u/<name>/` all four break.
Per-person **subdomains** avoid the question entirely.

**Certificates come in two**, not one. Validating a certificate that covers both
an apex and its wildcard over DNS-01 needs two TXT values at one name, which not
every provider will hold. So: two certificates, each renewing on its own
schedule, each installed with a reload command.

## Validated, with two people

The checks that mattered, all of which passed: both hubs active under systemd and
surviving a restart; no hub reachable except through nginx, with loopback binds
only; each phone seeing only its own sessions, and one person's token refused by
another's hub; a colleague's session producing a scheduler row naming **their**
account; files that session writes on the cluster owned by them; neither able to
read the other's token, with both state directories at 0700; and each agent
writing its own state directory, with database integrity intact after concurrent
use.

## Failures worth remembering

**`systemctl reload nginx` succeeds when nginx cannot bind.** The old master
keeps running, the new configuration never takes effect, and the only evidence is
`[emerg] bind() … Address already in use` in `error.log`. During a cutover this
looks exactly like a working reload. `nginx -t` cannot catch it — check the
listener.

**`grep -v` exits 1 when it prints nothing, and under `set -e` that is fatal.**
Consuming an enrolment token with `grep -v "^$hash " tokens > tmp` died on the
last remaining line: filtering out the only line leaves no output, so grep
returned 1 and the script died before logging, before provisioning, and before
any error path could say why. `awk` has no such behaviour; use it for "remove one
line from a file".

**`sudo` strips `SSH_CONNECTION`, and `set -u` turns that into a fatal.** The
same command logged the peer address for audit. Run interactively it was fine;
run through `sudo` from a forced command the variable was simply absent, and the
script aborted *after* consuming the token and *before* creating anything — the
worst possible point. Any variable a forced command inherits from sshd needs
`${VAR:-}`.

**A probe that stands in for a client must copy its field names exactly.** A test
harness sending `text` where the app sends `message` cost hours: the hub
forwarded a prompt with no message, and the resulting `undefined.startsWith` came
back from the agent on a compute node, pointing at everything except the line
that caused it. Credentials, model resolution, prompt content, cwd, spawn argv
and environment were each eliminated by experiment before the harness itself was
suspected.

**A caller's `~/.ssh/config` reaches into scripts that ssh on their behalf.** A
system-wide config requesting a TTY was enough to break enrolment with no useful
error. A script whose ssh invocation must be exactly what it says should pass
`-F /dev/null` and name every option itself.

**`ast.parse(open(path).read())` is locale-dependent on old Pythons.** Verifying
`runner.py` that way passed over an ssh session forwarding a UTF-8 `LANG` and
failed over one forwarding none, reported as "runner.py does NOT parse". Read
bytes.

## Still open

**A genuinely multi-tenant hub** is worth building only if per-user processes
become the bottleneck — which, for a handful of colleagues on one VPS, they will
not. Each hub is a Node process; five of them is a few hundred megabytes.

**The isolation gaps** in [../../SECURITY.md](../../SECURITY.md) are the real
outstanding work: hub-local runners moved to private Unix sockets, but remote
runner control ports and the optional LLM proxy still authenticate nobody.

**Memory sizing** is unmeasured. This deployment runs one hub process *and* one
agent per account, so whatever the single-user figure turns out to be, a second
account multiplies both. Measure idle and mid-turn RSS before publishing a
number.
