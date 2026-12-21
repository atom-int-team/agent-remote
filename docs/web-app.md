# The web app

There's nothing to download. The hub serves the app itself, as a web page that
works the same on a phone, a tablet or a computer — and every device sees the
same conversations.

Close the tab, lock the phone, lose signal: the agent keeps working on the hub's
side, and the app picks up where it left off when it reconnects.

New words? See the [glossary](glossary.md#the-app-and-notifications).

- [Which address to open](#which-address-to-open)
- [Pairing a device](#pairing-a-device)
- [Installing it as an app](#installing-it-as-an-app)
- [Finding your way around](#finding-your-way-around)
- [Losing connection](#losing-connection)
- [Forgetting or replacing the token](#forgetting-or-replacing-the-token)

## Which address to open

The app lives wherever the hub listens, so the address depends on the way in you
chose ([exposure.md](exposure.md)). 8443 is the port the installer sets.

| How the hub is reached | Open | Works from |
|---|---|---|
| Loopback (the default) | `http://127.0.0.1:8443`, while `ssh -N -L 8443:127.0.0.1:8443 <hub>` is running | only the computer running that `ssh` command |
| Tailscale | `http://100.x.y.z:8443` | your devices on your Tailscale network |
| Tailscale with `tailscale serve` | `https://<machine>.<tailnet>.ts.net` | your devices on your Tailscale network |
| Direct TLS or nginx | `https://agent.example.org:8443` | anywhere |

The pairing link and QR code the hub prints use `public_url`.

**If the link starts with `http://127.0.0.1`, the hub is on loopback.** The link
works in a browser on the computer running the SSH tunnel. A phone that scans it
tries to connect to *itself* and fails. To use a phone, first choose a way in
that reaches it ([exposure.md](exposure.md)).

## Pairing a device

Each browser needs the token once. There are three ways to give it:

- **Open the pairing link** the hub printed, `<address>/#token=<token>`. The app
  saves the token and removes it from the address bar.
- **Scan the QR code** with the phone's camera app, which opens the same link.
  The pairing screen also has its own **Scan QR code** button, but browsers
  allow the camera only on `https://` or `localhost`, so elsewhere the button
  is hidden.
- **Paste the link or the token** into **Paste link or token** on the pairing
  screen.

To show the link and QR code again, run this on the hub, in the repository
folder. It reads the existing token and never creates a new one:

```bash
node packages/hub/dist/index.js --print-token
```

If the installer downloaded Node for you, use `~/.agent-remote/node/bin/node`
instead of `node`.

Good to know:

- **Pair as many devices as you like.** They all share the one token, and a
  conversation open on your laptop and your phone at once updates on both.
- **The token is saved in that browser only.** A private window, cleared site
  data, or a second browser on the same device starts out unpaired.

## Installing it as an app

Installing gives the app its own icon and window, and it opens instantly. On
iPhone and iPad it's also **the only way to get push notifications**.

Browsers allow installing only on a secure address — `https://` or
`localhost`. On a plain `http://` address (Tailscale or your home network), the
app works in a browser tab but can't be installed.

| Device | How to install |
|---|---|
| **iPhone, iPad** | Open the address in Safari, then Share → **Add to Home Screen**. From then on, open it from the icon, not from Safari. |
| **Android** | In Chrome, open the menu and choose **Add to Home screen** or **Install app**. |
| **Computer (Chrome or Edge)** | Click the install icon at the right of the address bar, or **Install** in the menu. |

Good to know:

- **The installed app opens already paired.** This matters on iPhone, where the
  home-screen app doesn't share Safari's saved data. The hub builds the app's
  install file with the token included in its start page.
- **It's the same app talking to the same hub.** On loopback, the installed app
  still needs the SSH tunnel to be running.
- **To get notified when a reply is ready,** open **Settings → Notifications**
  on that device. What the hub needs for this is in
  [notifications.md](notifications.md).

## Finding your way around

- **New chat** asks for an agent and a host, and remembers both for next time.
  While the hub's Pi isn't signed in to a model provider, it shows **Sign in**
  instead, rather than start a chat that couldn't answer.
- **Hosts** lists the machines the hub can run agents on. Adding one:
  [remote-hosts.md](remote-hosts.md).
- **Watches** lists what the hub is keeping an eye on for you
  ([notifications.md](notifications.md#the-watches-panel)).
- **Settings** has **Notifications**, **Pi accounts** (signing Pi in — see
  [installation.md](installation.md#step-3-sign-the-agent-in)) and **Forget
  pairing token**.

| Keys | Action |
|---|---|
| **Enter** on a phone or tablet | new line (tap **↑** to send) |
| **Enter** on a desktop | send |
| **Shift+Enter** | new line |
| **Ctrl+B** (**⌘B** on a Mac) | show or hide the sidebar |
| **Ctrl+K** (**⌘K**) | search your conversations |

## Losing connection

**Nothing the agent does depends on the page being open.** When the app comes
back — a tab reopened, a phone unlocked, a train out of a tunnel — it reconnects
and shows exactly what it missed.

**A message sent over a connection that silently died isn't lost either.** The
app keeps it and sends it again on every reconnect until the hub confirms it,
for up to 15 minutes. The hub recognises a repeat, so a message never runs
twice.

**After the hub is updated,** reload the page, or close and reopen the installed
app, to get the new version. Without a connection the installed app still opens,
but has nothing to show until it reaches the hub.

## Forgetting or replacing the token

**To unpair one device:** on that device, **Settings → Forget pairing token**.
Other devices stay paired.

**To lock out every device,** replace the token on the hub. Do this if the token
was pasted or shown somewhere it shouldn't have been, and before a hub that has
been on loopback becomes reachable from a network:

```bash
systemctl --user stop agent-remote
rm ~/.agent-remote/token
systemctl --user start agent-remote              # a missing token is created afresh
node packages/hub/dist/index.js --print-token    # in the repository folder
```

Every paired device then shows *Your pairing token was not accepted* and asks for
the new link.

**Moving the hub to a new address doesn't need a new token.** After changing the
way in or `public_url`, a device just needs the link for the new address
([exposure.md](exposure.md#after-changing-any-of-this)).

When the app doesn't load or doesn't connect, see
[troubleshooting.md](troubleshooting.md#a-client-cannot-reach-it).
