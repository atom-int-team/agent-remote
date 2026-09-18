// Private installer helper. stdout contains only the proposed addition, never
// the original config, tokens, environment values or provider credentials.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { loadConfig } from '../packages/hub/dist/config.js';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { config, launcher, host: requestedHost } = JSON.parse(input);
const original = readFileSync(config, 'utf8');
let temporary;
try {
  const raw = parse(original);
  const current = loadConfig(config);
  const usable = host => host.runner === 'local' && host.agentDefs.pi?.command[0] === launcher
    && host.agentDefs.pi.command.includes('--mode') && host.agentDefs.pi.command.includes('rpc')
    && host.agentDefs.pi.sshTargets !== false && host.agentDefs.pi.systemPromptArgs.flat().includes('{system_prompt}');
  const existing = requestedHost ? current.hosts[requestedHost] : Object.values(current.hosts).find(usable);
  if (existing && usable(existing)) {
    process.stdout.write(JSON.stringify({ host: existing.name, addition: '' }));
  } else {
    const host = requestedHost || 'hub-pi';
    if (raw.hosts?.[host]) throw new Error('host-conflict');
    const addition = `\n# Hub-side Pi, added by scripts/install-pi.sh\n[hosts.${host}]\nrunner = "local"\nagent = "pi"\ndefault_cwd = "~/"\n\n[hosts.${host}.agents.pi]\ncommand = [${JSON.stringify(launcher)}, "--mode", "rpc"]\nssh_targets = true\nmodel_args = ["--model", "{model}"]\nresume_args = ["--session", "{resume}"]\nsystem_prompt_args = ["--append-system-prompt", "{system_prompt}"]\n`;
    temporary = mkdtempSync(join(tmpdir(), 'ar-pi-config-'));
    const candidate = join(temporary, 'config.toml');
    writeFileSync(candidate, original + addition, { mode: 0o600 });
    const checked = loadConfig(candidate);
    if (!usable(checked.hosts[host])) throw new Error('invalid-result');
    process.stdout.write(JSON.stringify({ host, addition }));
  }
} catch (error) {
  // TOML parser errors can quote a line containing a token. Keep diagnostics
  // independent of the user's config text.
  process.stderr.write(error.message === 'host-conflict'
    ? 'That host name already exists. Use --host-name with an unused name.\n'
    : 'Hub configuration could not be validated. Check its TOML/settings and use a built checkout of agent-remote. No configuration was changed.\n');
  process.exitCode = 1;
} finally {
  if (temporary) rmSync(temporary, { recursive: true, force: true });
}
