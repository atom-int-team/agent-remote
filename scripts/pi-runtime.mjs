// SDK RPC entrypoint. The hub selects account IDs; secrets stay in Pi's stores.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AccountStore } from './pi-account-store.mjs';
import { anthropicAccountProvider } from './pi-anthropic-models.mjs';

process.umask(0o077);
const [root, stateDir, encoded, ...args] = process.argv.slice(2);
const sdk = path => import(pathToFileURL(join(root, 'dist', path + '.js')).href);
try {
  const { getAgentDir } = await sdk('config');
  const { AuthStorage } = await sdk('core/auth-storage');
  const { ModelRuntime } = await sdk('core/model-runtime');
  const { FileModelsStore } = await sdk('core/models-store');
  const { parseModelPattern } = await sdk('core/model-resolver');
  const bindings = JSON.parse(encoded);
  const accounts = new AccountStore(stateDir, getAgentDir(), AuthStorage);
  const credentials = accounts.routed(bindings);
  const cacheKey = createHash('sha256').update(JSON.stringify(Object.entries(bindings).sort())).digest('hex').slice(0, 24);
  const localModels = new FileModelsStore(join(accounts.root, `models-${cacheKey}.json`));
  const existingModels = new FileModelsStore(join(getAgentDir(), 'models-store.json'));
  const modelsStore = { read: async (provider, options) => await localModels.read(provider, options) ?? await existingModels.read(provider, options),
    write: (...args) => localModels.write(...args), delete: (...args) => localModels.delete(...args) };
  const modelRuntime = await ModelRuntime.create({ credentials, modelsStore, allowModelNetwork: false });
  if (bindings.anthropic && !bindings.anthropic.startsWith('external:')) {
    modelRuntime.registerNativeProvider(anthropicAccountProvider(modelRuntime.getProvider('anthropic')));
    await modelRuntime.refresh({providers:['anthropic'],allowNetwork:false});
  }
  // Configured API-key overrides would bypass a selected saved account.
  for (const [provider, id] of Object.entries(bindings)) {
    if (id.startsWith('external:')) continue;
    const configPath = join(getAgentDir(), 'models.json');
    const providerConfig = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')).providers?.[provider] : undefined;
    if (providerConfig?.apiKey || providerConfig?.authHeader || Object.keys(providerConfig?.headers ?? {}).some(k => /authorization|api.key/i.test(k))) throw new Error('Configured provider authentication conflicts with the selected saved account.');
    await credentials.read(provider);
  }
  if (args[0] === '--check-model') {
    let model = parseModelPattern(args[1], [...modelRuntime.getAvailableSnapshot()]).model;
    if (!process.env.PI_OFFLINE && !model && args[1]?.startsWith('anthropic/')) {
      await modelRuntime.refresh({providers:['anthropic'],allowNetwork:true,signal:AbortSignal.timeout(12000)});
      model = parseModelPattern(args[1], [...modelRuntime.getAvailableSnapshot()]).model;
    }
    const auth = model ? await modelRuntime.getAuth(model, { signal: AbortSignal.timeout(15000) }) : undefined;
    process.stdout.write(JSON.stringify({ available: !!model && !!auth }) + '\n');
    process.exit(0);
  }
  const { takeOverStdout } = await sdk('core/output-guard');
  takeOverStdout();
  const { parseArgs } = await sdk('cli/args');
  const { SessionManager } = await sdk('core/session-manager');
  const { SettingsManager } = await sdk('core/settings-manager');
  const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices } = await sdk('core/agent-session-runtime');
  const { runRpcMode } = await sdk('modes/rpc/rpc-mode');
  const { resolveProjectTrusted } = await sdk('core/project-trust');
  const { createProjectTrustContext } = await sdk('cli/project-trust');
  const { builtInExtensions } = await sdk('extensions/index');
  const { ProjectTrustStore, hasTrustRequiringProjectResources } = await sdk('core/trust-manager');
  const parsed = parseArgs(args);
  if (parsed.mode !== 'rpc' || parsed.apiKey || parsed.diagnostics.some(d => d.type === 'error')) throw new Error('Unsupported managed Pi arguments.');
  const cwd = process.cwd(), agentDir = getAgentDir();
  parsed.sessionDir ??= process.env.PI_CODING_AGENT_SESSION_DIR;
  const sessionManager = parsed.session ? SessionManager.open(parsed.session, parsed.sessionDir, cwd) : SessionManager.create(cwd, parsed.sessionDir);
  const factory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: parsed.projectTrustOverride ?? (!hasTrustRequiringProjectResources(cwd) || new ProjectTrustStore(agentDir).get(cwd) === true) });
    const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, modelRuntime,
      extensionFlagValues: parsed.unknownFlags,
      resourceLoaderReloadOptions: { resolveProjectTrust: async ({ extensionsResult }) => resolveProjectTrusted({
        cwd, trustStore: new ProjectTrustStore(agentDir), trustOverride: parsed.projectTrustOverride,
        defaultProjectTrust: settingsManager.getDefaultProjectTrust(), extensionsResult,
        projectTrustContext: createProjectTrustContext({ cwd, mode: 'rpc', settingsManager, hasUI: false }),
      }) },
      resourceLoaderOptions: {
        extensionFactories: builtInExtensions, appendSystemPrompt: parsed.appendSystemPrompt, systemPrompt: parsed.systemPrompt,
        additionalExtensionPaths: parsed.extensions?.map(p => resolve(cwd, p)),
        additionalSkillPaths: parsed.skills?.map(p => resolve(cwd, p)),
        additionalPromptTemplatePaths: parsed.promptTemplates?.map(p => resolve(cwd, p)),
        additionalThemePaths: parsed.themes?.map(p => resolve(cwd, p)),
        noExtensions: parsed.noExtensions, noSkills: parsed.noSkills, noThemes: parsed.noThemes,
        noPromptTemplates: parsed.noPromptTemplates, noContextFiles: parsed.noContextFiles,
      },
    });
    const available = [...modelRuntime.getAvailableSnapshot()];
    const reference = parsed.model ? (parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model)
      : settingsManager.getDefaultModel() ? `${settingsManager.getDefaultProvider()}/${settingsManager.getDefaultModel()}` : undefined;
    const selection = reference ? parseModelPattern(reference, available) : undefined;
    if (parsed.model && !selection?.model) throw new Error('The selected model is unavailable for this account.');
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
      model: parsed.model ? selection?.model : undefined, thinkingLevel: parsed.thinking ?? (parsed.model ? selection?.thinkingLevel : undefined),
      tools: parsed.tools, excludeTools: parsed.excludeTools, noTools: parsed.noTools ? 'all' : parsed.noBuiltinTools ? 'builtin' : undefined,
    });
    if (!created.session.model) throw new Error('No model is available for the selected accounts.');
    return { ...created, services, diagnostics: services.diagnostics };
  };
  process.env.AGENT_REMOTE_PI_ACCOUNTS = '1';
  const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager });
  // No auth material or SDK error details are forwarded to the hub's logs.
  await runRpcMode(runtime);
} catch {
  process.stderr.write('Managed Pi could not start. Check the selected account, model, and Pi configuration.\n');
  process.exitCode = 1;
}
