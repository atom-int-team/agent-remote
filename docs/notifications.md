# Notifications and watches

This page covers two separate features:

- **A notification** is a message delivered somewhere: a pop-up on your phone,
  a post to a webhook, or a message to an agent. Think of it as a courier
  bringing news.
- **A watch** is a question the hub keeps asking for you, such as *"is job 8213
  finished yet?"* Think of someone checking the mailbox every few minutes so you
  don't have to.

Together they solve a real problem. Say an agent submits a job that takes six
hours. Keeping the agent busy all that time just to wait would be wasteful. So
the agent creates a watch and goes idle; when the job finishes, the hub wakes
the agent up and it carries on.

**Notifications are available by default; each device must opt in. Watches are off by default.**

New words? See the [glossary](glossary.md#the-app-and-notifications).

- [Turning notifications on](#turning-notifications-on)
- [Push to a device](#push-to-a-device) · [Webhooks](#webhooks)
- [How the hub avoids spamming you](#how-the-hub-avoids-spamming-you)
- [Watches](#watches) · [The Watches panel](#the-watches-panel)
- [When nothing arrives](#when-nothing-arrives)

## Turning notifications on

Notifications need no configuration by default. To customize them in `~/.agent-remote/config.toml`:

```toml
[notify]
enabled = true
# web_push = true              # on by default; nothing is sent until a device signs up
# webhook_url = "https://ntfy.sh/your-private-topic-here"
# quiet_hours = [23, 8]        # no notifications from 23:00 to 08:00
```

Restart the hub. Nothing else is needed: the keys for push notifications are
created automatically the first time, in `~/.agent-remote/push/`.

You'll be notified when:
- **a session finishes a reply while you're not looking at it**;
- **a session dies.** This one is sent right away, without the usual short
  delay: a dead session goes completely quiet, which the delay would otherwise
  mistake for an ordinary pause.

## Push to a device

In the app, open **Settings → Notifications** and turn them on. Each device
signs up separately.

Two things silently prevent it from working. Check them before deciding it's
broken:

- **On iPhone and iPad, install the app on the home screen first.** In Safari:
  Share → **Add to Home Screen**, then open the app from its icon. A normal
  Safari tab can't receive notifications at all, and says nothing about why. The
  Settings screen tells you which of the two you're in.
- **The address must start with `https://`** (or be `localhost`). A plain
  `http://` address — for example on Tailscale or your home network — can't
  receive notifications. See [exposure.md](exposure.md).

Good to know:

- **Tapping a notification opens the right conversation.** A newer notification
  about the same session replaces the older one on the lock screen instead of
  piling up.
- **Don't delete or replace the keys in `~/.agent-remote/push/`.** New keys
  silently sign out every device from notifications.
- **`vapid_subject`** is a contact address the push services require: a
  `mailto:` or `https:` address. If `public_url` starts with `https://`, the hub
  uses that, so most people never need to set it.

## Webhooks

A **webhook** is a web address the hub posts a message to. It works with
anything that accepts one: [ntfy](https://ntfy.sh), a Telegram bot, a script on
your laptop.

The hub uses the webhook:
- **when no device has signed up** for push notifications;
- **as a backup when a push reached nobody.** That's what happens when a
  device's sign-up has expired and the hub hasn't noticed yet.

```toml
[notify]
enabled        = true
webhook_url    = "https://ntfy.sh/your-private-topic-here"
webhook_format = "json"     # sends {event, title, body, sessionId, watchId, ts}
                            # "text" sends the body, with the title in a Title header (what ntfy expects)

[notify.webhook_headers]
authorization = "Bearer ..."   # any headers the receiving service needs to accept the message
```

With no signed-up device and no webhook, the hub can still wake up agents, but
it has no way to reach *you*.

## How the hub avoids spamming you

Too many notifications and you mute them all — and then the feature is useless.
So the hub follows a few rules:

| Rule | Setting (default) |
|---|---|
| **No notification about a session you're looking at.** You can already see it. | — |
| **Wait for quiet after a reply ends.** An agent often pauses between steps; this keeps each pause from buzzing your phone. | `debounce_seconds` (30) |
| **One "waiting for you" per pause**, not one per reply. | — |
| **Quiet hours.** No notifications to you during the hours you choose, including ranges past midnight such as 23–8. *Agents are still woken during quiet hours* — the whole point is that they work while you sleep. | `quiet_hours` |
| **A limit on wake-ups per session per hour.** Otherwise a watch could wake an agent that creates another watch that wakes it again — an endless loop that burns through your model budget. | `max_wakeups_per_hour` (6) |

## Watches

Watches need notifications, so turn on both:

```toml
[notify]
enabled = true          # required: a watch needs somewhere to send its answer

[watches]
enabled = true
```

If watches are on and notifications are off, the hub refuses to start rather
than check things with nobody to tell.

### What a watch can wait for

| Kind | What you give it | It fires when |
|---|---|---|
| `session` | a session | that session finishes its reply with nothing left to do, or dies |
| `slurm_job` | a Slurm job number or job name | the job finishes (or fails), or, if you ask, whenever its state changes |
| `command` | a shell command, and optionally a pattern | the command's exit code changes, or its output matches the pattern |
| `codex_thread` | a Codex conversation and its host | that Codex conversation finishes its task |

### How often they check

- **`session` watches cost nothing.** The hub already knows the answer, so no
  SSH connection and no model usage is involved.
- **The other three run a command on a remote machine**, usually a cluster's
  login node. To keep the load down, they never check more often than
  `min_interval_seconds` (60 by default), are spread out slightly at random, and
  check less often after failures.

### A `codex_thread` watch doesn't take over the conversation

It watches a Codex conversation that is still running somewhere else, for
example in your terminal, without moving it into agent-remote. The terminal
keeps control; the hub only reads. So you get notified without giving up your
session.

### A watch that can't check tells you

If a watch fails to check several times in a row (`failures_before_alarm`,
5 by default), it reports that, in the same place it would report success.
Otherwise a watch whose SSH connection has been failing for an hour would look
exactly like a watch with nothing to report.

Watches also expire, after `max_hours` (48 by default), and they announce that
too instead of quietly disappearing.

### Watches created by agents

An agent can create watches itself, for example after submitting a job. This
needs:

1. `[agent_control]` turned on as well — see
   [agent-control-plane.md](agent-control-plane.md);
2. the agent extension installed on the machine where the agent runs;
3. for `codex_thread` watches, an up-to-date `codex-threads.py`.
   `scripts/deploy-cluster.sh` installs it.

The hub gives an agent the watch tools only when watches are turned on, so an
agent never gets a tool that would just be refused.

### Wake-ups

When a watch fires for an agent, the hub sends it a message and the agent starts
a new turn. That's a **wake-up**.

- **Wake-ups aren't lost.** They're saved before the watch is marked as fired,
  grouped per recipient, and delivered when the agent is idle. If delivery fails,
  or the hourly limit is reached, they wait in a queue — which survives a hub
  restart. This holds for agents started by other agents too: one whose cluster
  can't be reached keeps its wake-up and stays "waiting", rather than being
  marked failed.
- **A failed delivery is retried more and more slowly** — after 30 seconds,
  then a minute, doubling up to every 30 minutes — and one unreachable agent
  doesn't hold up the others. After three failures in a row you get one
  notification that the agent **cannot be woken**, with the reason, and another
  once it has been. Retry deadlines and alert state survive restarts for both
  top-level sessions and delegated children. A queued wake-up prevents automatic
  child archival until delivery succeeds.
- **"Cannot be checked" is dropped if the watch recovers first.** It usually
  failed for the same reason the agent couldn't be reached, so by the time it
  could arrive it would be out of date.
- **"Delivered" means the agent accepted the message, not that it finished the
  work.** So whatever an agent does after waking up should be safe to repeat.
- **A wake-up never looks like you wrote it.** In the chat it appears as its own
  kind of row, not as your message.

## The Watches panel

The **Watches** panel in the sidebar lists your watches: active and paused ones
first, most urgent at the top, and finished ones under **History** (the last
100 are kept).

- **Open a row** to see the last result or error, when a queued job is expected
  to start, how often it checks, when it expires, and where its answer goes.
- **A chat with active watches** shows how many on its row and in its header.
  Clicking that opens the panel for that chat.
- **To add a watch,** type into the single field. A number means a Slurm job on
  that chat's cluster; anything else lets you pick a chat from the suggestions.
  The answer goes to the chat on screen, unless you change it under **More
  options**.
- **Each row** lets you pause, resume or cancel the watch, and open the watched
  or the receiving conversation.

Two things that surprise people:

- **Cancelling a watch doesn't cancel the job.** It only stops watching.
- **Paused watches still expire.**

## When nothing arrives

Go through this list in order:

1. **Is `[notify] enabled = true`,** and did you restart the hub after setting
   it?
2. **Are you looking at that session?** Then no notification is the rule
   working. Lock the screen, or test with a session that isn't open.
3. **On iPhone, is the app opened from the home screen** rather than a Safari
   tab?
4. **Does the address start with `https://`?** Push notifications can't work
   otherwise.
5. **Did the reply actually finish?** The notification is sent when the agent
   reports it's done.
6. **Look at the hub's first lines when it starts.** They say where
   notifications can go: how many devices signed up, a webhook, or "session
   sinks only" — meaning only agents can be notified, not you.

Why the hub does the watching itself, and what was deliberately left out, is in
the design record: [design/notifications.md](design/notifications.md).
