# Letting an agent start and drive other agents

Normally, you talk to one agent and it does the work itself. With this feature
turned on, an agent can **hand parts of the work to other agents** — on another
host, or in parallel with what it's doing — and then check on them, send them
follow-ups, read what they did and stop them.

Think of a lead engineer with a few assistants. The lead splits the job, gives
each assistant a clear brief, goes on with other work, and gets a tap on the
shoulder when an assistant is done.

**It's turned off by default.**

New words? See the [glossary](glossary.md#for-developers).

- [An example](#an-example)
- [Turning it on](#turning-it-on)
- [The tools](#the-tools)
- [Automatic session names](#automatic-session-names)
- [Tasks, and what "done" means](#tasks-and-what-done-means)
- [Waiting is a watch, not a held turn](#waiting-is-a-watch-not-a-held-turn)
- [Limits](#limits)
- [Security](#security)
- [Keeping the far side in step](#keeping-the-far-side-in-step)

## An example

You ask your agent: *"Run the convergence test on the big partition, and
meanwhile update the analysis script."*

1. The agent starts a **second session** on the big-partition host, with a brief
   describing the test.
2. It goes back to editing the script. It doesn't sit waiting.
3. When the second session finishes, the hub **wakes the first agent up**. It
   reads the result and reports back to you.

**Every session an agent starts is a normal session**, just like the ones you
start yourself. It has its own transcript, it's saved the same way, and you can
open it on any device and take over. Nothing is hidden inside some tool's
output.

## Turning it on

1. **On a cluster, install the cluster side first** with
   `scripts/deploy-cluster.sh` ([clusters.md](clusters.md#step-2-install-the-cluster-side)).
   Order matters here:
   - it installs the **session-tools extension**. Without it, the agent has the
     connection details but no tools to use them;
   - on a host with `transport = "reverse"`, it installs a `runner.py` new enough
     to accept the extra port this feature uses. An older runner fails to start
     and takes the whole allocation down with it — which shows up as "the job
     left the queue before running".
2. **Add this to `config.toml`:**

   ```toml
   [agent_control]
   enabled = true
   port    = 8788            # on the hub's loopback; the far side reaches it through an SSH tunnel (ssh -R)
   # hosts = ["mycluster"]   # where agents may start sessions; leave out for "any host"
   max_depth    = 2
   max_children = 4
   max_live     = 8
   ```

3. **Restart the hub.**

**For an agent running on the hub itself,** put the same extension where that
agent looks for extensions — for Pi, `~/.pi/agent/extensions/`. The tools do
nothing unless the hub switches them on, so installing the file changes nothing
until you enable this feature.

**Codex sessions** receive the same connection details. Native session tools
are a Pi extension; the Codex adapter can use the HTTP control endpoint for
session naming when its shell environment permits it.

## Automatic session names

The first user prompt provides an immediate provisional title. With agent
control enabled and the current extension installed, Pi/Atom is asked once
during its normal turn to suggest a specific, short task title in the user's
language. The same model and authentication already running the task do this:
there is no extra API key, naming service, or separate model request.

The Codex shim supplies equivalent optional instructions during its first turn,
using a shell call to the same endpoint. If its sandbox blocks that connection,
its shell filters the control credentials, or an agent does not support naming,
the provisional title stays. Naming must never require relaxing sandbox or
credential settings. Other adapters can implement the same contract:

- `session_hello` returns `needsTitle` (older hubs omit it).
- `POST /control` with the existing session bearer token and
  `{"op":"session_set_title","title":"Diamond NEP convergence analysis"}`
  suggests a title for **the caller only**; there is no target-session parameter.
- The hub returns `{ok: true, op: "session_set_title", title, updated}`.
  `updated: false` means the current name is protected; do not retry.

Titles are normalized to one line and capped at 60 characters. One suggestion
may replace a provisional title. Manual renames (including choosing the same
text), explicit parent-supplied titles, and accepted generated titles are
protected and remain so after restart. Existing titles without recorded
provenance are also protected: the hub cannot reliably distinguish an old
manual name from an old prompt excerpt. There is no bulk renaming of history.

A title update only changes metadata and refreshes the session list. It does
not append a transcript event, change activity/unread timestamps, wake an agent,
resume an archived session, or extend an allocation. The agent's normal tool
call can still appear in its current conversation.

For upgrades, install the hub changes and updated extension/shim using the
usual deployment steps. `scripts/sync-workflow-extensions.py` updates local
and remote hosts, including Pi-family extension directories inferred from
configured `history_dirs` such as `~/.mybuild/agent/sessions`, and the bundled
Codex shim and model catalog in `~/.agent-remote/bin`. For a custom extension
location, pass `--agent-config-dir` for each directory; custom shim paths need
to be deployed separately. Use `--dry-run` to inspect the targets.
Already-running agents load the new adapter on their
next process start; this feature does not force them to restart.

## The tools

These are the tools the agent gets.

| Tool | What it does | Takes → returns |
|---|---|---|
| `session_set_title` | Suggests one concise title for the caller's own session. Explicit names stay protected. | `{title}` → `{title, updated}` |
| `session_start` | Starts a new session and sends it `task` as its first message. Returns right away; the machine comes up in the background, exactly as for a session you start. **By default the hub also watches the new session and wakes the caller when it finishes** — `watch: false` turns that off. | `{task, host?, cwd?, agent?, title?, model?, effort?, effortReason?, watch?}` → `{sessionId, agent, model?, effort?, watchId?}` |
| `session_say` | Sends a follow-up message to a session **the caller started**, the same way the app does. If that session is mid-answer, the message steers the answer instead of waiting behind it. Gives the same conversation another task, and watches it again. | `{sessionId, message}` |
| `session_read` | Reads a session's transcript **as a short text summary, never the raw event stream**. Pass the returned `seq` back as `since` to continue where you stopped. | `{sessionId, since?, limit?}` → `{seq, entries, state, streaming}` |
| `session_wait` | Waits briefly for a session to go idle with something new. For "has it started yet?", not for waiting out a long job. Waits 20 seconds by default, 60 at most. | `{sessionId, since?, timeoutSeconds?}` → `{seq, entries, done}` |
| `session_result` | Called by the *child* session to record its outcome **before** its final reply. | `{status, summary, artifacts?, remainingWork?}`, where `status` is `completed`, `partial` or `failed` |
| `sessions_list` | Lists the caller's own session and every session started below it. | `{}` → a summary per session: id, host, title, state, lastActivity, parentId |
| `models_list` | What this host can be delegated to, the efforts each model offers, and what an unqualified request resolves to. The hub has always had this list — it fills the app's picker — and an agent that could not see it named models from memory. | `{host?, agent?}` → `{default, defaultEffort, models}` |
| `session_stop` | Stops a session the caller started. Its transcript is kept. Refuses a session with unfinished work unless `cancel: true`. | `{sessionId, cancel?}` |
| `watch_create`, `watch_list`, `watch_cancel` | Create, list and cancel watches — see [notifications.md](notifications.md#watches). | Available only when `[watches]` is turned on. |

**Why `session_read` returns a summary.** A live transcript is mostly the same
message repeated as it grows, word by word. Handing all of that to the lead agent
would fill its memory (its context window) in one call. So `session_read`
collapses it down to: your messages, finished replies, tool *names* with one-line
results, and changes of state. The full event stream is kept for the app only.

**A child's model is chosen, never inherited.** `session_start` accepts `model`
and returns the model it actually picked. Without `model`, the child uses its
host's default — not the lead agent's model. Inheriting sounds helpful until one
expensive model choice quietly spreads to four children nobody budgeted for. The
model is checked before any machine is booked, and a refusal lists the models
that would work.

**The effort is a decision, and silence is not one.** A pin carrying no level
used to be passed through as it stood, which handed the choice to the agent's
own default. A parent once delegated dataset preparation naming a model but no
level, and got that model's top rung — nothing had chosen it, and the tool
result echoed back the bare string it was sent, so the parent could not see it
either. The first sign was someone asking why.

So `session_start` takes `effort` as a level of its own, an enum rather than a
suffix to remember, and the hub fills one in when nobody names it:
`[agent_control] delegation_effort`, else the effort on the host's configured
model, else `medium`, rounded **down** to something the model actually offers.
Filling it also makes the stored pin canonical, which fixes a quieter bug — an
unqualified pin used to re-inherit the agent's default at every walltime
handover. An `effort` above the host default must come with `effortReason`
naming the risk that needs it; if none can be named, the default was right.

## Tasks, and what "done" means

A session is a conversation; a running agent process uses up capacity. The work
handed to a child is tracked as a **task**, with its own id and one of these
outcomes: `queued`, `running`, `waiting`, `completed`, `partial`, `failed` or
`cancelled`.

- **Work waits in a queue.** `session_start` accepts work into a queue that
  survives restarts. How many tasks actually run at once is limited by
  `max_children` and `max_live`; the queue itself holds at most four times those
  numbers.
- **"Completed" means checked.** Before its final reply, a child calls
  `session_result` with a short summary, the paths of what it produced, and any
  work left over. `completed` means the deliverable was verified. A turn that ends
  without a recorded result is marked `partial`, not successful.
- **A submitted Slurm job isn't the finish line.** The child should create a
  watch for the job, end its turn, and check the job's output after it's woken
  up. The hub keeps the task waiting while releasing the child's agent process.
- **Finished children are archived, not deleted.** Their transcripts stay, and a
  completed task can still be read after its process is gone.
- **Reading doesn't change status.** `session_read` and `session_wait` report
  `busy`, `task` and `hasNewOutput` separately, so reading a child's last message
  can't change whether its task counts as finished.

**Good briefs make good results.** Tell the child which interpreter or
environment to use, where the task starts and stops, what it should deliver, and
how to tell it's done. An explicit working directory is checked on the target
host before the session is created.

## Waiting is a watch, not a held turn

The obvious way to wait for a child is to keep asking "done yet?" That's a bad
idea: it keeps the lead agent busy for hours, fills its memory with nothing, and
the waiting dies if the allocation ends.

An agent that has finished its turn is idle but reachable. So instead, the lead
agent creates a **watch** that reports to **its own session**, and ends its
turn. When the child finishes, the hub wakes it up.

**`session_start` does this for you** — it creates that watch by default and
returns its id. An agent that forgot to set one up would simply go quiet, which
looks exactly as if the feature didn't work, and you'd end up checking by hand.
If creating the watch fails, the child is still started.

## Limits

These stop a confused agent from flooding your queue with sessions:

| Setting | Default | Meaning |
|---|---|---|
| `max_depth` | 2 | How deep delegation may go. A session at this depth can't start another. |
| `max_children` | 4 | Running child sessions per parent. |
| `max_live` | 8 | Running agent-started sessions across the whole hub. |
| `read_limit` | 200 | Entries per `session_read`. |
| `read_bytes` | 32768 | Bytes per `session_read`. Counting entries alone isn't enough, since one tool result can be a megabyte. |

**Every refusal names the limit it hit and what to do instead**, because the one
reading it is an agent.

## Security

**Each session gets its own token**, given only to that session's agent. What
it's allowed to do is decided by the hub, not by the caller:

- a child can list and read only its own sessions and the ones below them;
- starting another session is refused past `max_depth`;
- **a child can never send messages to its parent or to an unrelated session.**

**The risk worth knowing.** Agents reach this feature through an SSH tunnel
that ends on the loopback address of the machine they run on — and loopback is
shared by *all* users of that machine. On a compute node shared with other
users, or on a shared login node with `transport = "reverse"`, someone who can
read that port and the token can act as that session. What limits the damage:
the token belongs to that one session, so losing it doesn't expose your own hub
token. See [SECURITY.md](../SECURITY.md).

## Keeping the far side in step

The tools live in an extension on the machine where the agent runs. **Updating
the hub alone doesn't update them.**

- **`scripts/sync-vps.sh`** updates the workflow, model-catalogue and proxy
  extensions on the configured hosts of the user deploying, before publishing
  the new hub. Each file is backed up, replaced in one step, and verified by its
  SHA-256 checksum.
- **To do the same on the hub by itself**, run:

  ```bash
  python3 scripts/sync-workflow-extensions.py --dry-run
  python3 scripts/sync-workflow-extensions.py
  ```

Both install into `~/.pi/agent/extensions`. A Pi-family build under another
name, which keeps its settings in its own folder, needs them there too: pass
`--agent-config-dir .<name>` once per build, or set
`AGENT_REMOTE_AGENT_CONFIG_DIRS=".<name>"` for `sync-vps.sh`.

**Agents that were already running** reload from their saved context at their
next idle message; turns in progress are left alone.

**To check an update worked,** look at the actual `session_start` arguments and
the agent it reports back — not the child session's title.

Why it's designed this way, and what each phase deliberately put off, is in the
design record: [design/agent-control-plane.md](design/agent-control-plane.md).
