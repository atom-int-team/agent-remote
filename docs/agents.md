# Agents

The **agent** is the AI assistant that does the actual work: it reads your
files, runs commands and writes answers. The hub isn't tied to any one agent.
Two come ready to use, **Pi** and **Codex**, and you can plug in others.

**Which part do you need?** To use Pi or Codex, pick models or browse old
conversations, read [Part 1](#part-1--using-agents). To connect an agent
program of your own, read [Part 2](#part-2--writing-your-own-agent).

New words? See the [glossary](glossary.md).

**Part 1 — Using agents**
- [What the hub needs from an agent](#what-the-hub-needs-from-an-agent)
- [The built-in agents](#the-built-in-agents) · [Pi](#pi) · [Other Pi-family builds](#other-pi-family-builds) · [Codex](#codex)
- [Per host, and several per host](#per-host-and-several-per-host)
- [The stub agent](#the-stub-agent)
- [Models](#models)
- [Saved history](#saved-history)

**Part 2 — Writing your own agent**
- [Declaring an agent](#declaring-an-agent)
- [The rules your agent must follow](#the-rules-your-agent-must-follow)
- [Checking your agent](#checking-your-agent)

---

# Part 1 — Using agents

## What the hub needs from an agent

The hub talks to an agent the way one program talks to another, not the way a
person types into a terminal. This is called **RPC mode**: the hub writes short
JSON messages to the agent's input, and the agent writes JSON messages back,
one per line (a format called **JSONL**).

The exact messages are written down in [protocol.md](protocol.md) §3: three
commands the hub sends, and eleven kinds of events the agent sends back. **Any
program that follows those rules works with the hub.** You add it with a few
lines in `config.toml` — no code changes in the hub.

## The built-in agents

`pi` and `codex` are built in, so they need no section in `config.toml`. They
aren't special inside the hub, though: they're ordinary definitions, written
out in `builtinAgents()` in
[packages/hub/src/agents.ts](../packages/hub/src/agents.ts). If you do write an
`[agents.pi]` or `[agents.codex]` section, it **adjusts** the built-in (only
the keys you write change) rather than replacing it.

| | `pi` | `codex` |
|---|---|---|
| Command | `pi --mode rpc` | `python3 ~/.agent-remote/bin/codex-rpc-shim.py --codex ~/.local/bin/codex --sandbox workspace-write` |
| Continuing a saved conversation | `--session <file>` | `--thread <id>` |
| Choosing a model | `--model {model}` | `--model {model_id}`, plus `--reasoning {reasoning}` when a reasoning level is chosen |
| Default model | — (Pi's own default) | `openai/gpt-5.6-terra:medium` |
| Reading saved history | `pi` | `codex` |

**Which agents show up in New chat.** Every host gets both built-ins, whether
they're installed or not. For a host running on the hub itself
(`runner = "local"`), the hub checks its own machine and offers only the agents
it can actually find: on the hub's `PATH`, or at the `~` or absolute path given
in `command`. When `command` starts with an interpreter such as `python3`, the
hub looks for the script it's given. Agents it can't find aren't listed, and are
never preselected as the host's default. Hosts on other machines aren't checked
this way.

### Pi

[Pi](https://github.com/earendil-works/pi-mono) is the **default agent**: a host
with no `agent` setting runs `pi`.

- **Installing.** `scripts/install.sh` installs a fixed, tested release into
  `~/.agent-remote/pi`, with a launcher at `~/.agent-remote/bin/pi`. The launcher
  names the exact Node program to use. That matters because a background service
  often has a bare-bones `PATH` with no `node`, and a plain `pi` would then fail
  only when a chat starts. On a cluster, `scripts/deploy-cluster.sh --install-agent`
  installs the same release behind the same kind of launcher.
- **Signing in.** Pi keeps its own login: run `pi`, then type `/login`. When the
  hub has no browser, run `scripts/hub-login.sh <hub-alias>` from your laptop.
  The easiest route is the app: **Settings → Pi accounts**
  ([installation.md](installation.md#step-3-sign-the-agent-in)).
- **Visiting other machines.** Pi can run on the hub and work on a registered
  machine over SSH (`ssh_targets = true`, on by default for Pi). See
  [SSH targets](remote-hosts.md#ssh-targets).

### Other Pi-family builds

Some builds of Pi are published under a different name. They work exactly like
Pi — same RPC mode, same extensions — so you declare one just like the built-in,
under its own name.

The one real difference is **where it keeps its settings**: `~/.<name>/agent`
instead of `~/.pi/agent`. Its extensions and saved conversations live there too,
so tell the hub where to look:

```toml
[agents.mybuild]
command               = ["~/.local/bin/mybuild", "--mode", "rpc"]
model_args            = ["--model", "{model}"]
resume_args           = ["--session", "{resume}"]
system_prompt_args    = ["--append-system-prompt", "{system_prompt}"]
model_catalog_command = "agent-remote-models"
history               = "pi"
history_path          = "~/.agent-remote/bin/pi-threads.py"
history_dirs          = ["~/.mybuild/agent/sessions"]      # where this build saves conversations
```

Then install the extensions into that build's settings folder:

```bash
scripts/deploy-cluster.sh mycluster --agent-config-dir .mybuild
```

### Codex

Codex has no RPC mode of the kind the hub expects. So a small adapter,
[`cluster/codex-rpc-shim.py`](../cluster/codex-rpc-shim.py), translates between
the hub and `codex exec`.

**What that means for you:** Codex starts a new process for every reply, so it
can't take new instructions while it's in the middle of one. If you send a
message mid-reply, it waits for the next turn — and the chat says so, instead of
silently swallowing it.

The machine running it needs:
- `python3`;
- the `codex` program;
- the adapter at `~/.agent-remote/bin/codex-rpc-shim.py`. `scripts/deploy-cluster.sh`
  puts it there.

For a host on the hub itself, point at the adapter in your copy of the
repository, and at wherever `codex` really is:

```toml
[hosts.hub.agents.codex]
command = ["python3", "~/agent-remote/cluster/codex-rpc-shim.py",
           "--codex", "~/.local/bin/codex", "--sandbox", "workspace-write"]
```

The built-in Codex picker includes GPT-6.2 Sol and Astra and GPT-5.6 Sol, Terra,
and Luna when the agent cannot report its own catalog. A running agent supplies
the reasoning levels available for each model.

## Per host, and several per host

**If the agent's program is somewhere else on one machine**, don't declare a
second agent. Override just that key for that host; the rest is taken from the
main definition:

```toml
[hosts.mycluster.agents.pi]
command = ["/opt/pi/bin/pi", "--mode", "rpc"]
```

**One host can run different agents at the same time.** The `agent` setting on a
host is only the *default* for new chats. The runner remembers the command for
each chat separately, so one host — even one Slurm allocation — can run a Pi
chat and a Codex chat side by side.

## The stub agent

[`scripts/stub-agent.py`](../scripts/stub-agent.py) is a fake agent: a short
script that follows §3 and nothing else, and answers every message with the same
canned reply instead of asking an AI.

Use it to:
- **test the setup** — conversation logs, reconnecting, resuming, the web app —
  with no real agent and no API key involved, so any problem is clearly the
  hub's;
- **compare against your own agent** if you're writing one ([Part 2](#checking-your-agent)).

```toml
[agents.stub]
command = ["python3", "~/agent-remote/scripts/stub-agent.py", "--mode", "rpc"]

[hosts.stub]
runner = "local"
agent  = "stub"
```

Write the path as a full path or starting with `~`. A relative path is looked up
from the chat's working folder, not from the repository.

## Models

Click the model name on the left of the message box to open the model list. The
checkmark shows the active model. Choose a row, or type a name to filter the
list across providers. Arrow keys move between choices and Enter selects one.
When a default is known, the **Default** shortcut names the model it selects.

Click the effort beside the model to open the reasoning list and choose a level.
Open **Model options** (•••) in the model list to refresh the catalog,
filter by provider where available, enter a custom `provider/id`, or set a
default for new sessions. Hover over a model for its description when available.

### When an agent can't list its models

The picker uses three optional commands: `get_available_models`, `set_model` and
`set_thinking_level`. **An agent may refuse all three and still work.** The only
cost is the picker: the app shows a text field instead of a list, and the model
is still applied when the agent starts. To give such an agent a list, add
`models = [...]` to its section in `config.toml`.

### Where choices are saved

- **Per host and agent**, in `~/.agent-remote/model-prefs.json`. The hub never
  edits your `config.toml`.
- **Per chat**, as that chat's *pin*. A pin both switches the running agent and
  is passed to it again whenever it restarts — so the chat stays on its model
  even after a cluster allocation is renewed.

### How the model list is found

- **Codex** asks its own app server for the list (`model/list`).
  `cluster/model-catalog.py` keeps the result for five minutes under
  `~/.agent-remote/model-catalogs`, separately for each host, working folder,
  Codex home, program and login. **Refresh** skips that cache. If a refresh
  fails, the previous list stays and is marked as out of date. The hub also hides
  Codex model families the provider has retired, so an old saved default can't
  leave a chat stuck.
- **Pi**: `scripts/deploy-cluster.sh` installs a model-catalogue extension. Its
  `agent-remote-models` command reloads custom models and adds compatible newly
  found ones, while keeping existing models, endpoints and Pi's own login. An
  agent that was already running when you installed it must reload extensions,
  or be resumed once.

### A model the provider offers is missing

An agent's list of known models is fixed when that agent version is
**released**. The provider keeps adding models, and an older release doesn't
know them.

- **For Codex models**, the catalogue extension above fills the gap.
- **For anything else**, add the model to the agent's own `models.json` on the
  machine where it runs, or install a newer release.

**A running chat keeps the list it started with.** The list is read when the
agent starts, so a new chat — or the next allocation renewal — picks up the
change.

## Saved history

**Browse history** in the app lists conversations an agent saved on a remote
host — including ones started outside agent-remote — without starting anything.

It needs a small reader script for that agent's saved-conversation format:

```toml
history      = "codex"                                  # or "pi"
history_path = "~/.agent-remote/bin/codex-threads.py"
```

- **Both readers come with `scripts/deploy-cluster.sh`**, and conversations from
  several agents on one host are shown together.
- **Pi's reader looks in `~/.pi/agent/sessions`.** Use `history_dirs` to name
  other folders, for a build that saves elsewhere.
- **Previewing a conversation starts no agent.** **Continue this conversation**
  takes it over on the same host, in the folder it was recorded in.

---

# Part 2 — Writing your own agent

## Declaring an agent

Any program that follows [the rules](#the-rules-your-agent-must-follow) can be
added to `config.toml`:

```toml
[agents.pi]
command            = ["~/.agent-remote/bin/pi", "--mode", "rpc"]
model_args         = ["--model", "{model}"]
resume_args        = ["--session", "{resume}"]
system_prompt_args = ["--append-system-prompt", "{system_prompt}"]
```

- **`command`** is the program and its fixed arguments.
- **`model_args`, `resume_args` and `system_prompt_args`** are added after it
  when the hub has a value for them. Words in braces are **placeholders**, which
  the hub fills in.

### Placeholders

| Placeholder | Filled with |
|---|---|
| `{model}` | the full model choice, `provider/id[:level]` |
| `{model_id}` | just the model's id |
| `{provider}` | just the provider |
| `{model_pin}` | provider and id, as `provider/id` |
| `{reasoning}` | the reasoning level |
| `{resume}` | the agent's own reference to a saved conversation, such as a file or thread id |
| `{system_prompt}` | extra instructions the hub adds for the agent |

### A flag never arrives without its value

**If any placeholder in a group has no value, the whole group is left out.** So
the agent never receives `--reasoning` with nothing after it. When two parts are
optional independently, write them as separate groups — a list of lists:

```toml
model_args = [["--model", "{model_id}"], ["--reasoning", "{reasoning}"]]
```

Here `--model` is passed whenever a model is chosen, and `--reasoning` only when
a reasoning level is chosen too.

### Two things that fail late, not loudly

- **`resume_args` must really bring a conversation back.** On a cluster, the
  hub moves chats to a new allocation before the old one runs out, by starting
  the agent again with `resume_args`. If your agent can't continue from its saved
  conversation, the chat silently loses its memory hours later — and the user
  never even knew an allocation was replaced.
- **Use full or `~` paths.** `~` is expanded on the machine where the agent runs.
  A relative path like `./scripts/x.py` is looked up from the chat's working
  folder, because the runner switches into that folder before starting the
  agent.

## The rules your agent must follow

The full rules are [protocol.md](protocol.md) §3 — short, and the whole
interface. In plain words:

- **Talk in JSON, one message per line**, on standard input and output.
  Standard error is only for your own diagnostic messages; the hub doesn't parse
  it.
- **Split lines on `\n` yourself.** Many ready-made line readers also split on
  two special Unicode characters (U+2028 and U+2029), which are allowed inside
  JSON strings — so they'd cut a message in half.
- **Handle three commands from the hub:** `prompt` (a message to answer),
  `abort` (stop) and `get_state` (report your state, including where the
  conversation is saved). Three more are optional — the model-picker commands
  from [Models](#when-an-agent-cant-list-its-models).
- **Report what you're doing with events:**
  - `agent_start` and `agent_end` around each reply;
  - `message_start`, `message_update` and `message_end` while the answer is
    being written;
  - `tool_execution_start`, `…_update` and `…_end` around each tool you run.
- **Never forget `agent_end`.** It's the only way the hub knows a reply is
  finished. Without it, every chat looks busy forever.
- **Send snapshots, not deltas.** Each `message_update` must contain the
  *whole* message so far, not just the newly added words. The hub replaces the
  previous version with each update, and three separate parts of the hub rely on
  that.
- **Extra events are fine.** The hub saves unknown event types and simply
  doesn't display them, so sending more than the rules require costs nothing.
- **`--session <file>` (or your `resume_args`) must bring back a saved
  conversation** — see [above](#two-things-that-fail-late-not-loudly).

## Checking your agent

Compare your agent with [`scripts/stub-agent.py`](../scripts/stub-agent.py). It
is the rules turned into a small working program: if yours does what the stub
does, it works with the hub. You can also run the stub
([setup](#the-stub-agent)) to confirm the hub side works before testing your
own.
