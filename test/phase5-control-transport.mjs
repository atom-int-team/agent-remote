// Control plane, phase 2: what the hub asks the transport for.
//
// The live check is the one in docs/agent-control-plane.md — from inside an
// allocation, curl $AGENT_REMOTE_CONTROL_URL with $AGENT_REMOTE_CONTROL_TOKEN.
// That needs a cluster. This covers everything decided BEFORE the ssh call, so
// a wrong forward or a missing relay leg is caught on a laptop rather than
// three minutes into a queue wait:
//
//   - which reverse forwards are requested, in each combination of the two
//     switches (ExitOnForwardFailure means an unwanted one costs every session)
//   - the second leg the job script asks runner.py for, on a reverse host
//   - the environment one child is handed, and that another child never sees
//     its token
//
//   node test/phase5-control-transport.mjs        (no hub, no cluster)
import { baseChildEnv, egressForwards } from "../packages/hub/dist/hosts/host.js";
import { SlurmRunner } from "../packages/hub/dist/hosts/slurm-runner.js";
import { builtinHostAgents } from "../packages/hub/dist/config.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const deps = (over = {}) => ({
  llmProxyPort: 8787,
  idleTimeoutMinutes: 120,
  llmProxyEnabled: true,
  stateDir: "/tmp/nowhere",
  controlPort: 8788,
  controlEnabled: true,
  log: () => {},
  ...over,
});

const host = (over = {}) => ({
  name: "lab",
  runner: "slurm",
  sshAlias: "lab",
  agent: "pi",
  agentDefs: builtinHostAgents({ agents: { pi: { command: ["~/bin/pi", "--mode", "rpc"] } } }),
  defaultCwd: "~/",
  runnerPath: "~/.agent-remote/bin/runner.py",
  transport: "proxyjump",
  partition: "mpi",
  cpus: 2,
  mem: "8G",
  walltime: "24:00:00",
  jobName: "agent-remote",
  ...over,
});

const ports = (fs) => fs.map((f) => `${f.type}${f.bindPort}`).sort().join(",");

// ---- forwards --------------------------------------------------------------
// ExitOnForwardFailure=yes: a forward nothing will read is not free, it is a
// way to lose every session on the host when its port is already taken.
console.log("\nFORWARDS");
check("both switches on → both reverse forwards", ports(egressForwards(deps())) === "R8787,R8788");
check("llm off → only the control forward", ports(egressForwards(deps({ llmProxyEnabled: false }))) === "R8788");
check("control off → only the llm forward", ports(egressForwards(deps({ controlEnabled: false }))) === "R8787");
check("both off → nothing is asked for", egressForwards(deps({ llmProxyEnabled: false, controlEnabled: false })).length === 0);
check("every forward is reverse and loopback-targeted",
  egressForwards(deps()).every((f) => f.type === "R" && f.targetHost === "127.0.0.1" && f.bindPort === f.targetPort));

// ---- the reverse-transport second leg --------------------------------------
// The node cannot be reached inbound at all, so runner.py must pull each
// service from the login node's loopback itself.
console.log("\nRELAY LEG  (transport = \"reverse\")");
{
  const reverse = host({ transport: "reverse" });
  const on = new SlurmRunner(reverse, deps()).renderJobScript("login.example.edu");
  check("the job script asks for the control leg", /--relay-control-port 8788/.test(on));
  check("and still for the llm leg", /--relay-llm-port 8787/.test(on));

  const off = new SlurmRunner(reverse, deps({ controlEnabled: false })).renderJobScript("login.example.edu");
  check("control off → no control leg in the script", !/--relay-control-port/.test(off));

  const neither = new SlurmRunner(reverse, deps({ llmProxyEnabled: false, controlEnabled: false })).renderJobScript("login.example.edu");
  check("both off → no relay ports at all", !/--relay-(llm|control)-port/.test(neither));
  check("but the relay host itself survives", /--relay-host "login.example.edu"/.test(neither));

  // Anchored to an argument line: the template's own comment says "--relay-*",
  // and a bare substring match passes for the wrong reason.
  const relayArgLine = /\n\t--relay-/;
  const proxyjump = new SlurmRunner(host(), deps()).renderJobScript("");
  check("a proxyjump host asks for no relay at all", !relayArgLine.test(proxyjump));
  check("while a reverse host does", relayArgLine.test(on));
}

// ---- the child environment -------------------------------------------------
console.log("\nCHILD ENV");
{
  const a = baseChildEnv(host(), deps(), { id: "session-a", token: "token-a", depth: 0 });
  check("the quartet is injected", a.AGENT_REMOTE_CONTROL_URL === "http://127.0.0.1:8788"
    && a.AGENT_REMOTE_CONTROL_TOKEN === "token-a"
    && a.AGENT_REMOTE_SESSION_ID === "session-a"
    && a.AGENT_REMOTE_DEPTH === "0");

  const b = baseChildEnv(host(), deps(), { id: "session-b", token: "token-b", depth: 1 });
  check("a second child gets its own token, never the first's", b.AGENT_REMOTE_CONTROL_TOKEN === "token-b" && b.AGENT_REMOTE_DEPTH === "1");

  const off = baseChildEnv(host(), deps({ controlEnabled: false }), { id: "s", token: "t", depth: 0 });
  check("control off → no URL, so the extension stays inert", !("AGENT_REMOTE_CONTROL_URL" in off) && !("AGENT_REMOTE_CONTROL_TOKEN" in off));

  const untokened = baseChildEnv(host(), deps(), { id: "s", depth: 0 });
  check("a session with no token gets no URL either", !("AGENT_REMOTE_CONTROL_URL" in untokened));

  check("the real key never appears in child env", a.ANTHROPIC_API_KEY === "agent-remote-proxied-key");
  const direct = baseChildEnv(host(), deps({ llmProxyEnabled: false }), { id: "s", token: "t", depth: 0 });
  check("llm off → no key and no proxy, but the control plane still works",
    !("ANTHROPIC_API_KEY" in direct) && !("AGENT_REMOTE_LLM_PROXY" in direct) && direct.AGENT_REMOTE_CONTROL_URL === "http://127.0.0.1:8788");
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
