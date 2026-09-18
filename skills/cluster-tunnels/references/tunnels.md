# Choosing and verifying a tunnel

Every address has a machine attached to it. Write each listener and target as
`machine : address : port` (or a Unix socket path) in the plan. A port number
alone is not a topology. For SSH forwards, the destination is resolved from
the side that opens the forwarded connection, not necessarily the VPS.

| Route | SSH connection | Listener → destination |
| --- | --- | --- |
| Ordinary Pi SSH | VPS → login | Remote shell commands; no extra listener |
| `-L` to a login-node service | VPS → login | VPS listener → destination reached from login |
| `-L` through ProxyJump to compute | VPS → compute, via login | VPS listener → destination reached from compute |
| `-R` into login | VPS → login | Login listener → destination reached from VPS |
| Reverse compute relay | Compute → login with `-R`, plus VPS → login with `-L` | VPS listener → login relay → compute destination |

For a ProxyJump route, login-to-compute SSH and forwarding must actually work
inside the user's allocation. For a reverse route, verify **compute-to-login**
connectivity and the relay credential from compute. Opening a relay from the
login node back to itself does not verify that route. The current runner's
`transport = "reverse"` means a compute-to-login relay; it is not a cluster
connection back to the VPS and not a generic SOCKS or provider proxy.

## Credentials and listeners

Use the user's existing VPS-to-cluster identity. A separate relay identity,
if needed, belongs to the user on the appropriate initiating machine. Never
copy the VPS's general private key into a cluster or read another user's keys.
Do not enable SSH agent forwarding as a routine way around a missing identity.
Key-only or portal-managed accounts may require the site's supported key
registration path; editing `authorized_keys` is not universally effective.

`restrict,port-forwarding` in `authorized_keys` **does not prohibit command
execution**. A credential intended only for forwarding needs an appropriate
forced command as well, for example `command="/bin/false"` on a site where
that executable and policy are verified, while clients use `ssh -N`. Limit
destinations/listeners with site-supported `permitopen`/`permitlisten` options
when applicable. Confirm the cluster's installed SSH version supports the
options. An ephemeral relay port chosen with `-R 0` cannot be constrained to
one previously unknown fixed port; document that tradeoff instead of making
up a restriction. The current `deploy-cluster.sh --reverse` does not provide
all these restrictions.

Use a loopback or private Unix-socket listener, but remember that **loopback
TCP is accessible to other users on the same machine**. Before forwarding a
real service, establish its own authentication, an appropriately protected
Unix socket, or a demonstrated isolation boundary. A per-user port is not
authentication. Never forward the hub's unauthenticated LLM proxy or a native
runner control port onto a shared cluster node and report it as isolated.
Harmless nonce endpoints are suitable for transport tests because they expose
neither credentials nor a command executor.

## Apply a bounded forward

Render the chosen command using real, validated endpoints from the plan.
Quote arguments for both the local shell and the remote shell. For manual
tests, use:

- `BatchMode=yes`, `StrictHostKeyChecking=yes`, `ExitOnForwardFailure=yes`,
  a connection timeout and server-alive checks.
- A dedicated control socket under an operation-owned 0700 directory, or a
  foreground child whose process handle you own. Do not reuse the hub's
  general SSH master for a temporary experiment.
- Explicit `127.0.0.1:PORT` bindings for a TCP forward. Do not add `-g`, `*`,
  `0.0.0.0` or `GatewayPorts=yes` to overcome an access failure.
- A verified destination service, whose host/port is interpreted on the
  correct side of the forward. Do not use the SSH daemon itself as a public
  diagnostic destination.

For example, the shape of a login-node service forward is:

```text
ssh -M -S OWNED_CONTROL_SOCKET -fNT \
  -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o ExitOnForwardFailure=yes -o ControlPersist=no \
  -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:VPS_PORT:127.0.0.1:LOGIN_SERVICE_PORT CLUSTER_ALIAS
```

This is a template, not a command to run with invented port values. The exact
stop command for that owned master is `ssh -S OWNED_CONTROL_SOCKET -O exit
CLUSTER_ALIAS`. Record the socket path and successful startup before starting
other work. If startup fails, inspect its diagnostics and owned resources;
do not assume a failed command could not have opened a listener.

For persistence, prefer a user-owned supervisor supported by that VPS, with
bounded restart behavior, private logs, exact start/stop commands and a
separate configuration file. A background process surviving one tool call
does not establish boot or reconnect persistence. If systemd user services
are unavailable or need administrator-enabled lingering, report that concrete
dependency instead of repeatedly invoking a failing `systemctl --user`.

## Evidence required before “tunnel verified”

1. Start an operation-owned, time-bounded nonce endpoint at the intended
   destination. Open the planned forward. Record each machine and port.
2. From the real source machine, send a request through the listener and
   require the exact random nonce. `ExitOnForwardFailure` only establishes
   forwarding setup; a running SSH process does not prove destination access.
3. For two-leg reverse transport, verify both legs and the complete VPS to
   compute route. A success on either leg alone is insufficient.
4. If persistence was requested, drop only the owned connection and prove
   that its supervisor restores a working route. Check again with a new nonce.
5. Stop temporary endpoints and forwards, cancel only operation-owned jobs,
   remove owned markers, and verify cleanup. Report any resource left behind.

An HTTP 401/403 from a provider through a tested route can establish HTTP
reachability; it does not establish a working subscription. Do not disable
TLS verification or replace OAuth with a copied administrator API key.

If a configuration file changed, a retry compares its current checksum and
owned block with the operation record. Rollback removes only an unchanged
addition it owns; a later human edit needs review. Removing a VPS host entry
does not revoke a key in cluster `authorized_keys`.

SSH option semantics: [OpenSSH ssh(1)](https://man.openbsd.org/ssh.1) and
[sshd(8), authorized keys](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT).
The cluster's installed version and site policy remain the authority for
which options and routes it accepts.
