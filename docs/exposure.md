# Exposure — how your devices reach the hub

Picture the hub as a house. Out of the box, every door is locked from the
inside: only programs on the hub's own machine can get in. *Exposure* is about
which door you choose to open, and for whom.

Whatever you choose, the **token still guards every connection**. Opening a
door doesn't hand out keys. But remember what's inside: the hub can run commands
on your machines with your credentials, so open only as much as you need.

New words? See the [glossary](glossary.md#reaching-the-hub).

- [Which one should I pick?](#which-one-should-i-pick)
- [Why HTTPS matters](#why-https-matters)
- [Loopback](#loopback) · [Tailscale or WireGuard](#tailscale-or-wireguard) · [Direct TLS](#direct-tls) · [nginx in front](#nginx-in-front)
- [WSL2](#wsl2)
- [After changing any of this](#after-changing-any-of-this)

## Which one should I pick?

- **"I just want to try it from my laptop."** → [Loopback](#loopback). Nothing
  to set up, nothing exposed.
- **"I want it on my phone, just for me, without opening anything to the
  internet."** → [Tailscale](#tailscale-or-wireguard). About five minutes.
- **"I have a server with a domain name."** → [Direct TLS](#direct-tls), where
  the hub handles HTTPS itself.
- **"I already run nginx on that server."** → [nginx in front](#nginx-in-front).

| Option | Who can reach it | HTTPS | Push notifications | Effort |
|---|---|---|---|---|
| [Loopback + SSH tunnel](#loopback) | only your own computer | not needed | no | none |
| [Tailscale / WireGuard](#tailscale-or-wireguard) | your own devices | optional | only with HTTPS | about five minutes |
| [Direct TLS](#direct-tls) | anyone on the internet (with the token) | yes | yes | you need a certificate |
| [nginx in front](#nginx-in-front) | anyone on the internet (with the token) | yes | yes | easy if you already run nginx |

## Why HTTPS matters

Browsers are cautious. They allow two of the app's best features only on a
**secure origin** — an address starting with `https://`, or `localhost`:

- **Installing the app** on a home screen or desktop, so it works like a real
  app.
- **Push notifications**, which tell you when the agent has finished. On iPhone
  there's one more condition: the app must be installed on the home screen, not
  open in a Safari tab.

On a plain `http://` address — for example a Tailscale or home-network
address — **the app still works** for chatting with the agent. It just can't
tell you when a six-hour job is done. Which of these apply on each kind of
device is explained in [web-app.md](web-app.md).

## Loopback

**The default.** The hub listens only on `127.0.0.1`, so nothing is exposed.

To use it from your own computer, open an SSH tunnel. Your computer's port 8443
then leads straight to the hub's port 8443. Keep the command running:

```bash
ssh -L 8443:127.0.0.1:8443 <the-hub-machine>
# then open http://127.0.0.1:8443
```

Because the address is `localhost`, the browser treats it as secure, and every
feature works. The catch: it only works on the computer running that `ssh`
command, which rules out a phone.

## Tailscale or WireGuard

Tailscale joins the hub and your devices into a private network, as if they
were all on the same home Wi-Fi, wherever they actually are. Nothing is open to
the public internet, there are no certificates to renew, and it keeps working
when you're away from home.

Install Tailscale on the hub and on your devices, run `tailscale up`, then let
the installer do the rest:

```bash
./scripts/install.sh --expose tailscale
```

It writes this into `config.toml`, using the hub's Tailscale address:

```toml
[server]
bind = "100.x.y.z"        # this machine's Tailscale address; needs --unsafe-bind
port = 8443
public_url = "http://100.x.y.z:8443"
```

### Getting HTTPS on Tailscale (for push notifications)

Tailscale can also give you a real certificate. Then the hub stays on loopback,
and Tailscale receives the HTTPS connections and passes them to it:

1. In the Tailscale admin console, turn on **HTTPS certificates** for your
   tailnet.
2. On the hub, run something like:

   ```bash
   tailscale serve --bg 8443       # the exact syntax has changed between Tailscale
                                   # versions; check `tailscale serve --help`
   ```

3. The hub is now at `https://<machine>.<tailnet>.ts.net`. Keep the hub itself
   on loopback, and set `public_url` to that `ts.net` address so the QR code
   points there.

## Direct TLS

The hub can handle HTTPS itself, with no nginx and nothing extra to keep
running:

```toml
[server]
bind     = "0.0.0.0"        # every network; still needs --unsafe-bind, on purpose
port     = 8443
tls_cert = "~/.agent-remote/tls/fullchain.pem"
tls_key  = "~/.agent-remote/tls/privkey.pem"
public_url = "https://agent.example.org:8443"
```

Or let the installer write it: `./scripts/install.sh --expose tls --domain
agent.example.org`.

Things to know:

- **Both certificate files must exist when the hub starts**, and your user must
  be able to read them.
- **Ports below 1024 (such as 443) need special permission** on Linux
  (`CAP_NET_BIND_SERVICE`). Port 8443 avoids the problem.

### Getting a free certificate without your own domain

1. Get a free name from a dynamic DNS service such as DuckDNS.
2. Get a certificate using a **DNS-01** check. It proves you own the name by
   adding a DNS record, so it needs no root access and no open port 80 — which a
   locked-down server usually doesn't have. It also renews by itself.

```bash
curl https://get.acme.sh | sh -s email=you@example.com
export DuckDNS_Token=...
~/.acme.sh/acme.sh --issue --dns dns_duckdns -d you.duckdns.org \
    --server letsencrypt --keylength ec-256
~/.acme.sh/acme.sh --install-cert -d you.duckdns.org --ecc \
    --key-file       ~/.agent-remote/tls/privkey.pem \
    --fullchain-file ~/.agent-remote/tls/fullchain.pem \
    --reloadcmd      "systemctl --user restart agent-remote"
```

**Don't skip `--server letsencrypt`.** acme.sh uses ZeroSSL by default, which
fails without a separate account. Any DNS provider acme.sh supports works the
same way as DuckDNS.

## nginx in front

If you already run nginx, let it handle HTTPS and pass connections to the hub.
Keep the hub on `127.0.0.1`: nginx is on the same machine, so it can reach it.

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name agent.example.com;

    # certbot --nginx -d agent.example.com

    location / {
        proxy_pass http://127.0.0.1:8080;            # the hub's port
        proxy_http_version 1.1;
        proxy_set_header Upgrade    $http_upgrade;   # WebSocket
        proxy_set_header Connection "upgrade";
        proxy_set_header Host       $host;
        proxy_read_timeout 3600s;                    # long-lived agent sessions
    }
}
```

Use the hub's actual port in `proxy_pass`: 8080 is the hub's built-in default,
while the installer sets 8443.

**Three mistakes that look like bugs in the hub:**

- **Missing `Upgrade` and `Connection` lines.** The live connection (WebSocket)
  never opens, so the app loads but nothing ever appears in it.
- **A short `proxy_read_timeout`.** nginx cuts connections that are quiet for a
  while, so sessions drop on a regular schedule.
- **No `public_url`.** Set it to the nginx address, or the QR code will point at
  the hub's private port, which no device can reach.

If you put a proxy in front of the hub's *LLM proxy* too, add
`proxy_buffering off;` there. Otherwise the agent's replies arrive in one lump
instead of word by word.

## WSL2

The hub runs fine inside WSL2 on Windows, but other devices can't see it. By
default, WSL2 sits on a private virtual network inside Windows, and the address
the hub reports is only visible there. The hub warns you about this when it
starts. Two ways around it, easiest first:

1. **Mirrored networking.** Add `networkingMode=mirrored` under `[wsl2]` in
   `%USERPROFILE%\.wslconfig`, run `wsl --shutdown`, then start the hub with
   `--unsafe-bind`. From other devices, open the *Windows* machine's address on
   your network.
2. **Tailscale inside WSL.** Use its `100.x` address. This needs no
   `--unsafe-bind` and keeps working away from home.

## After changing any of this

`public_url` only decides what the pairing link and QR code contain. **Changing
it doesn't change your token.** A device that can't reach the hub anymore just
needs the link or QR code for the new address; you never need to issue a new
token for this.

Remember that the hub reads `config.toml` only when it starts: restart it after
any change.
