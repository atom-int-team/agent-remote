// Declaring an agent in config, and what that expands to on a command line.
//
// The generalisation this guards replaced two hardcoded branches with data, so
// the failure mode it is watching for is silent: the hub spawns something whose
// arguments are subtly wrong, and every session on that host dies during
// startup — or worse, starts on the wrong model and says nothing.
//
// Three things are checked, in order of how much each would hurt:
//
//   - LEGACY CONFIGS ARE UNCHANGED, argument for argument. An existing
//     deployment that upgrades and finds its agents no longer spawn has no way
//     to tell that from a cluster problem. The one built-in that went away,
//     atom-cli, fails at load instead, naming the block that restores it.
//   - a group whose placeholders do not resolve is dropped WHOLE, so a flag
//     never arrives without the value it introduces.
//   - a model named without its provider still reaches the child. `splitModel`
//     returns nothing for a bare id, and the group vanishing would put the
//     session on the agent's default model instead, silently.
//
//   node test/agent-definitions.mjs        (no cluster, no agent, no network)
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { loadConfig, ConfigError } = await import("../packages/hub/dist/config.js");
const { buildAgentArgv } = await import("../packages/hub/dist/session-registry.js");

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const dir = mkdtempSync(join(tmpdir(), "ma-agents-"));
let n = 0;
const load = (toml) => {
  const path = join(dir, `c${n++}.toml`);
  writeFileSync(path, toml);
  return loadConfig(path);
};
/** The message from a config that must not load. `undefined` means it loaded. */
const refuses = (toml) => {
  try {
    load(toml);
    return undefined;
  } catch (err) {
    return err instanceof ConfigError ? err.message : `WRONG ERROR TYPE: ${err}`;
  }
};
const argv = (host, opts) => buildAgentArgv(host, { delegation: false, ...opts });

// ── the shape every existing deployment already has ──────────────────────────
//
// Written out in full rather than trimmed to what each assertion needs: this is
// the config file people are running today, and the point is that all of it
// still means what it meant.
console.log("\nLEGACY CONFIGS ARE UNCHANGED");
{
  const legacy = `
[hosts.lab]
runner = "slurm"
ssh_alias = "lab"
partition = "mpi"
atom_cli = "~/.local/bin/atom-cli"
codex = "/opt/codex/bin/codex"
shim_path = "~/.agent-remote/bin/codex-rpc-shim.py"
sandbox = "read-only"
codex_model = "openai/gpt-5.6-terra:medium"
codex_models = ["openai/gpt-5.6-sol", "openai/gpt-5.6-terra"]
codex_threads_path = "~/.agent-remote/bin/codex-threads.py"
`;
  // atom-cli is no longer built in, so the one change such a file needs is the
  // definition the load error prints — and pasted as printed, it must load.
  const refusal = refuses(legacy);
  check(
    "atom_cli with no declared agent is refused, naming the block to add",
    refusal?.includes("[agents.atom-cli]") && refusal.includes("history_dirs"),
    refusal,
  );
  const block = refusal?.split("expand to:\n\n")[1]?.split("\n\nor replace")[0] ?? "";
  const c = load(`${block}\n${legacy}`);
  const lab = c.hosts.lab;

  check(
    "atom_cli still names the binary, with --mode rpc after it",
    argv(lab, { agent: "atom-cli" }).join(" ") === "~/.local/bin/atom-cli --mode rpc",
    argv(lab, { agent: "atom-cli" }).join(" "),
  );
  check(
    "and --model / --session land in the order they always did",
    argv(lab, { agent: "atom-cli", model: "anthropic/claude-opus-5", resume: "/s.jsonl" }).join(" ") ===
      "~/.local/bin/atom-cli --mode rpc --model anthropic/claude-opus-5 --session /s.jsonl",
    argv(lab, { agent: "atom-cli", model: "anthropic/claude-opus-5", resume: "/s.jsonl" }).join(" "),
  );
  check(
    "the delegation prompt is still appended, and still last",
    argv(lab, { agent: "atom-cli", delegation: true }).slice(-2)[0] === "--append-system-prompt",
    argv(lab, { agent: "atom-cli", delegation: true }).slice(0, -1).join(" "),
  );

  const codex = argv(lab, { agent: "codex", model: "openai/gpt-5.6-terra:medium", resume: "T1" });
  check(
    "codex is still spawned through python3, with the shim's own argument order",
    codex.join(" ") ===
      "python3 ~/.agent-remote/bin/codex-rpc-shim.py --codex /opt/codex/bin/codex --sandbox read-only" +
        " --model gpt-5.6-terra --reasoning medium --thread T1",
    codex.join(" "),
  );
  check(
    "codex never gets --append-system-prompt, whatever the control plane says",
    !argv(lab, { agent: "codex", delegation: true }).includes("--append-system-prompt"),
  );
  check(
    "codex_model and codex_models survive as the agent's own defaults",
    c.hosts.lab.agentDefs.codex.model === "openai/gpt-5.6-terra:medium" &&
      c.hosts.lab.agentDefs.codex.models.join(",") === "openai/gpt-5.6-sol,openai/gpt-5.6-terra",
    JSON.stringify(c.hosts.lab.agentDefs.codex.models),
  );
  check(
    "a host that names atom_cli but no agent still defaults to atom-cli",
    lab.agent === "atom-cli",
    lab.agent,
  );
  check(
    "and runs it beside both built-ins from the one allocation",
    Object.keys(lab.agentDefs).sort().join(",") === "atom-cli,codex,pi",
    Object.keys(lab.agentDefs).join(","),
  );
  const atom = lab.agentDefs["atom-cli"];
  check(
    "the printed block keeps its history, read from its own session directory",
    atom.history === "pi" && atom.historyDirs?.join(",") === "~/.atom-cli/agent/sessions",
    JSON.stringify(atom),
  );
}

// ── the default for everyone else ────────────────────────────────────────────
console.log("\nPI IS THE DEFAULT");
{
  const c = load(`
[hosts.cluster]
runner = "slurm"
ssh_alias = "cluster"
partition = "normal"
`);
  const cluster = c.hosts.cluster;
  check("a host that names no agent runs pi", cluster.agent === "pi", cluster.agent);
  check(
    "with --model and --session in the order the old built-in used",
    argv(cluster, { model: "anthropic/claude-opus-5", resume: "/s.jsonl" }).join(" ") ===
      "pi --mode rpc --model anthropic/claude-opus-5 --session /s.jsonl",
    argv(cluster, { model: "anthropic/claude-opus-5", resume: "/s.jsonl" }).join(" "),
  );
  check(
    "and the delegation prompt still appended last",
    argv(cluster, { delegation: true }).slice(-2)[0] === "--append-system-prompt",
    argv(cluster, { delegation: true }).join(" "),
  );
  check(
    "pi and codex are the only built-ins",
    Object.keys(cluster.agentDefs).sort().join(",") === "codex,pi",
    Object.keys(cluster.agentDefs).join(","),
  );
  check(
    "its saved history is Pi's own",
    cluster.agentDefs.pi.history === "pi" && cluster.agentDefs.pi.historyPath === "~/.agent-remote/bin/pi-threads.py",
    JSON.stringify(cluster.agentDefs.pi),
  );

  const refined = load(`
[agents.pi]
command = ["~/.agent-remote/bin/pi", "--mode", "rpc"]

[hosts.hub]
runner = "local"
`).hosts.hub;
  check(
    "declaring [agents.pi] refines the built-in, keeping its resume and prompt groups",
    argv(refined, { resume: "/s.jsonl", delegation: true }).slice(0, 5).join(" ") ===
      "~/.agent-remote/bin/pi --mode rpc --session /s.jsonl" && refined.agentDefs.pi.systemPromptArgs.length === 1,
    argv(refined, { resume: "/s.jsonl", delegation: true }).join(" "),
  );
}

// ── declaring something the hub has never heard of ───────────────────────────
console.log("\nA DECLARED AGENT");
{
  const c = load(`
[agents.mypi]
command     = ["~/.local/bin/mypi", "--mode", "rpc"]
model_args  = ["--model", "{model}"]
resume_args = ["--session", "{resume}"]
model       = "anthropic/claude-opus-5"

[hosts.vps]
runner = "local"
agent  = "mypi"

[hosts.other]
runner = "local"
agent  = "mypi"

[hosts.other.agents.mypi]
command = ["/opt/mypi/bin/mypi", "--mode", "rpc"]
`);
  check(
    "a declared agent spawns from its own command",
    argv(c.hosts.vps, { model: "anthropic/claude-opus-5" }).join(" ") ===
      "~/.local/bin/mypi --mode rpc --model anthropic/claude-opus-5",
    argv(c.hosts.vps, { model: "anthropic/claude-opus-5" }).join(" "),
  );
  check(
    "a per-host block overrides the binary and nothing else",
    argv(c.hosts.other, { model: "m/x", resume: "R" }).join(" ") ===
      "/opt/mypi/bin/mypi --mode rpc --model m/x --session R",
    argv(c.hosts.other, { model: "m/x", resume: "R" }).join(" "),
  );
  check(
    "the built-ins are still available alongside it",
    Object.keys(c.hosts.vps.agentDefs).sort().join(",") === "codex,mypi,pi",
    Object.keys(c.hosts.vps.agentDefs).join(","),
  );
  check(
    "the agent's own model is what a fresh session there starts on",
    c.hosts.vps.agentDefs.mypi.model === "anthropic/claude-opus-5",
  );
}

// ── the dropping rule ────────────────────────────────────────────────────────
console.log("\nA GROUP IS ALL OR NOTHING");
{
  const c = load(`
[agents.two]
command    = ["agent"]
model_args = [["--model", "{model_id}"], ["--reasoning", "{reasoning}"]]

[hosts.h]
runner = "local"
agent  = "two"
`);
  const h = c.hosts.h;
  check(
    "both groups render when the pin carries a level",
    argv(h, { model: "openai/gpt-5:high" }).join(" ") === "agent --model gpt-5 --reasoning high",
    argv(h, { model: "openai/gpt-5:high" }).join(" "),
  );
  check(
    "--reasoning vanishes with its value when the pin carries none",
    argv(h, { model: "openai/gpt-5" }).join(" ") === "agent --model gpt-5",
    argv(h, { model: "openai/gpt-5" }).join(" "),
  );
  check(
    "and --reasoning never arrives bare, which would eat the next argument",
    !argv(h, { model: "openai/gpt-5" }).includes("--reasoning"),
  );
  check(
    "no model at all means no model group",
    argv(h, {}).join(" ") === "agent",
    argv(h, {}).join(" "),
  );

  // A bare id is legal input: the phone offers a free-text field for an agent
  // that cannot enumerate its models, and `matchModel` resolves what it can.
  check(
    "a model named without its provider still reaches the child",
    argv(h, { model: "gpt-5" }).join(" ") === "agent --model gpt-5",
    argv(h, { model: "gpt-5" }).join(" "),
  );
  const needsProvider = load(`
[agents.p]
command    = ["agent"]
model_args = ["--provider", "{provider}", "--model", "{model_id}"]

[hosts.h]
runner = "local"
agent  = "p"
`).hosts.h;
  check(
    "a provider that was never named is not invented — the group goes instead",
    argv(needsProvider, { model: "gpt-5" }).join(" ") === "agent",
    argv(needsProvider, { model: "gpt-5" }).join(" "),
  );
  check(
    "and renders normally once the pin carries one",
    argv(needsProvider, { model: "openai/gpt-5" }).join(" ") === "agent --provider openai --model gpt-5",
    argv(needsProvider, { model: "openai/gpt-5" }).join(" "),
  );
}

// ── refusals ─────────────────────────────────────────────────────────────────
//
// Every one of these is a mistake that would otherwise surface as a dead
// session minutes into a queue wait, with nothing connecting it to the config.
console.log("\nBAD CONFIGS ARE REFUSED AT LOAD");
{
  const unknown = refuses(`
[hosts.h]
runner = "local"
agent  = "nope"
`);
  check(
    "an agent nobody declared is named, with the known ones listed",
    unknown?.includes('agent "nope" is not defined') && unknown.includes("codex, pi"),
    unknown,
  );

  check(
    "a brand-new agent with no command",
    refuses(`
[agents.x]
model_args = ["--model", "{model}"]

[hosts.h]
runner = "local"
agent  = "x"
`)?.includes("must set command"),
  );

  const clash = refuses(`
[agents.codex]
command = ["codex-rpc", "--stdio"]

[hosts.h]
runner = "local"
codex  = "/opt/codex"
`);
  check(
    "a legacy key and a global block for the same agent, since which wins is a guess",
    clash?.includes("cannot be combined") && clash.includes("[hosts.h.agents.codex]"),
    clash,
  );

  check(
    "an argument list that mixes flat strings and groups",
    refuses(`
[agents.x]
command    = ["x"]
model_args = ["--model", ["{model}"]]

[hosts.h]
runner = "local"
agent  = "x"
`)?.includes("not a mix"),
  );

  check(
    "a reasoning level that is not one",
    refuses(`
[agents.x]
command = ["x"]
reasoning_levels = ["low", "enormous"]

[hosts.h]
runner = "local"
agent  = "x"
`)?.includes('"enormous" is not a reasoning level'),
  );

  check(
    "a history format the hub cannot read",
    refuses(`
[agents.x]
command = ["x"]
history = "sqlite"

[hosts.h]
runner = "local"
agent  = "x"
`)?.includes('history must be "codex"'),
  );

  check(
    "history_dirs on a reader that does not take them",
    refuses(`
[agents.x]
command = ["x"]
history = "codex"
history_dirs = ["~/.x/sessions"]

[hosts.h]
runner = "local"
agent  = "x"
`)?.includes('only history = "pi"'),
  );

  const aliased = load(`
[agents.x]
command = ["x"]
history = "atom"

[hosts.h]
runner = "local"
agent  = "x"
`);
  check('history = "atom" still loads, as the pi format it always was', aliased.hosts.h.agentDefs.x.history === "pi");

  const { historyReaderCommand } = await import("../packages/hub/dist/session-registry.js");
  const reader = historyReaderCommand("~/.agent-remote/bin/pi-threads.py", ["~/.atom-cli/agent/sessions"], ["--list", "--limit", "5"]);
  check(
    "history_dirs reach the reader as --sessions-dir, ahead of the request",
    reader.startsWith('python3 "$HOME/.agent-remote/bin/pi-threads.py" ') && reader.includes(".atom-cli/agent/sessions") &&
      reader.indexOf("--sessions-dir") > 0 && reader.indexOf("--sessions-dir") < reader.indexOf("--list"),
    reader,
  );
}

// ── which agent owns the history tab ─────────────────────────────────────────
console.log("\nHISTORY FOLLOWS THE DECLARATION, NOT THE NAME");
{
  const { SessionRegistry } = await import("../packages/hub/dist/session-registry.js");
  const c = load(`
[agents.my-codex]
command = ["python3", "shim.py"]
history = "codex"
history_path = "~/bin/threads.py"

[agents.present]
command = [${JSON.stringify(process.execPath)}]

[agents.absent]
command = ["/nonexistent/agent-remote-test/agent"]

[hosts.remote]
runner = "login"
ssh_alias = "somewhere"
agent = "my-codex"

[hosts.here]
runner = "local"
agent  = "absent"

[hosts.cluster]
runner = "login"
ssh_alias = "cluster"
`);
  const registry = new SessionRegistry({ ...c, stateDir: dir }, () => {});
  const roster = registry.hostRoster();
  const sources = (host) => roster.historySources.filter((source) => source.host === host).map((source) => source.agent).sort().join(",");
  check("all readable agents on a host are advertised independently", sources("remote") === "codex,my-codex" && sources("here") === "", JSON.stringify(roster.historySources));
  // The built-in Pi is inherited by every host. One that does not run it must
  // list neither it nor its history; one that runs it by default lists both.
  check("a remote host offers the built-in pi only as its default",
    !roster.hostAgents.remote.includes("pi") && roster.hostAgents.cluster.includes("pi") && roster.defaultAgents.cluster === "pi" && sources("cluster") === "codex,my-codex,pi",
    JSON.stringify({ remote: roster.hostAgents.remote, cluster: roster.hostAgents.cluster, sources: roster.historySources }));
  check("the new-chat picker receives configured agent names and host defaults",
    roster.hostAgents.remote.includes("my-codex") && roster.defaultAgents.remote === "my-codex" && roster.hostAgents.here.includes("present"),
    JSON.stringify(roster.hostAgents));
  // A local host inherits every agent, installed or not. The hub can see its own
  // machine, so it offers only what would start there; a far side it cannot see.
  check("a local host does not offer an agent whose program is missing, even as its default",
    !roster.hostAgents.here.includes("absent") && roster.hostAgents.here.includes(roster.defaultAgents.here) && roster.hostAgents.remote.includes("absent"),
    JSON.stringify({ here: roster.hostAgents.here, default: roster.defaultAgents.here }));
  check(
    "a renamed history-capable agent still gets its tab",
    roster.historyHosts.includes("remote") && roster.historyAgents.remote === "my-codex",
    JSON.stringify(roster),
  );
  check(
    "a local host has no far side to run the reader on, so it offers no tab",
    !roster.historyHosts.includes("here"),
  );
  await registry.shutdown();
}

console.log(`\nRESULT: ${failures ? `FAIL (${failures})` : "PASS"}\n`);
process.exit(failures ? 1 : 0);
