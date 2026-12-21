# Contributing

Bug reports and patches are welcome. This is a small project with a narrow
scope: drive a coding agent from any browser, reliably, on machines you already
have.

## Layout

```
packages/hub/       TypeScript, Node ≥ 20 — the always-on process
packages/client/    TypeScript + Vite — the PWA (mobile-first, fine on desktop)
cluster/            runner.py, the job template, the Codex shim, agent extensions
scripts/            install.sh, probe.sh, deploy-cluster.sh, stub-agent.py, …
deploy/             systemd units, nginx templates, the multi-user helpers
skills/             instructions handed to a hub-side agent doing cluster setup
docs/               user documentation; docs/design/ is the design record
test/               plain .mjs and .py programs, no framework
```

The three-hop architecture and the contracts between the hops are
[docs/protocol.md](docs/protocol.md); the reasoning behind the shape is
[docs/design/architecture.md](docs/design/architecture.md).

## Building and running

```bash
npm ci
npm run build                                  # client, then hub
npm run typecheck
node packages/hub/dist/index.js --config ./my.toml
```

For client work, Vite's dev server proxies `/ws` to a hub on port 8080:

```bash
npm run dev --workspace packages/client
```

Start with `runner = "local"` and `scripts/stub-agent.py`. That exercises the
event log, resume and the PWA with nothing else in the picture, so a failure is
unambiguously the hub's fault.

## Tests

Plain programs — `node test/<name>.mjs`, `python3 -B test/<name>.py`. No runner,
no framework, no network.

**Self-contained** (no cluster, no browser): `agent-definitions`, `codex-shim`,
`codex-threads`, `model-switch`, `transcript-order`, `codex-history-client`,
`codex-history-restore`, `session-archive`, `session-history-window`,
`phase4-forest`, `renewal-safety`, `idle-allocation`, `phase5-control-transport`,
`prompt-delivery`, `turn-timings`, `reconnect-outbox`, `reconnect-gap`,
`prompt-dedup`, `notify-policy`, `watches`, `phase4-agent-watches`, `push`,
`session-cwd`, `pi-threads`, `files`, `file-links`, `workflow-lifecycle`,
`durable-wakeups`, `turn-fold`, `working-clock`, `hub-pi`, `add-host-identity`, `installer-service`.

`html-preview-transport` covers the authenticated HTML preview route, its size
limit, and incomplete transfer failures.

**Browser tests** drive the built client with Playwright — run `npm run build`
first, since they serve `packages/client/dist` rather than the sources:

```bash
npm i --no-save playwright && npx playwright install chromium-headless-shell
node test/layout.mjs        # and session-recents, session-history-browser,
                            # composer, activity-ui, transcript-follow,
                            # transcript-rhythm, watch-ui, file-viewer-ui, …
```

HTML previews also have `node test/html-preview-ui.mjs` for browser isolation
and viewer lifecycle, and `node test/html-preview-compat.mjs` for real Plotly and
Chemiscope documents. Prepare the compatibility fixtures separately using
[their instructions](test/fixtures/html-preview/README.md); the tests themselves
run offline. Plotting libraries are test-only dependencies and are not part of
the production client bundle. Both tests use Chromium by default;
`MA_HTML_PREVIEW_BROWSER=firefox` or `MA_HTML_PREVIEW_BROWSER=webkit` selects
another installed browser.

**Python tests** cover the cluster side and the installers: `runner-idle.py`,
`install-pi.py`, `install-pi-shared.py`, `remove-host.py`, `model-catalog.py`, `deploy-cluster.py`.

A few tests want a live hub or a real cluster (`phase1-resume`, `phase2-cluster`,
`phase4-walltime`, `phase5-control-plane`, and the `*-live` ones, which read
`MA_HOSTS`). Failing without one is expected, not a regression. So do
`model-catalog-pi`, which drives a real Pi (`MA_PI_BINARY`), and `pi-accounts`,
which loads Pi's installed package (`PI_TEST_PACKAGE`).

`agent-definitions` is the one to run after touching `agents.ts` or `config.ts`:
it pins every legacy config to the exact argv it produced before `[agents]`
existed.

## Conventions

- **Comments say why.** The code says what. A comment that restates the line
  above it is noise; one that records the failure a line prevents is why this
  codebase is maintainable.
- **No personal hostnames, usernames or paths** in code, tests, docs or
  examples — that is what made the project hard to hand to anybody. Use
  `mycluster`, `alice`, `example.org`.
- **The SSH config is the host registry.** Never re-encode hostnames, ports,
  ProxyJump chains or identity files in `config.toml`.
- **The hub never writes the user's config file.** It has no write path and no
  watcher; keep it that way, or reversing it narrowly (a directory the hub owns)
  is a deliberate design change, not a convenience.
- **Defaults are safe defaults.** Loopback, auth on, features off.
- **User docs live in `docs/`; design records live in `docs/design/`.** A design
  record describes a decision at a point in time and may lag the code; the user
  docs are what has to be true today. Do not retro-edit history into the design
  records — add to them.

## Changing the agent contract

[docs/protocol.md](docs/protocol.md) §3 is the whole coupling between this
project and any agent, and exactly four files interpret that vocabulary:

| File | Reads |
|---|---|
| `packages/hub/src/session-registry.ts` | `agent_start`/`agent_end`, the `get_state` response |
| `packages/hub/src/session-log.ts` | `message_update`, for replay collapsing |
| `packages/hub/src/projection.ts` | everything in §3.3, rendered for another agent |
| `packages/client/src/render/transcript.ts` | everything in §3.3, rendered for a human |

If a change to §3 does not touch one of those, either it is cosmetic or that
table is out of date. Update §3 and `scripts/stub-agent.py` together: the stub is
the contract as a runnable program, and an escape hatch nobody exercises is not
an escape hatch.

## Before opening a pull request

- `npm run build && npm run typecheck` pass.
- The self-contained tests pass, plus any browser test touching what you changed.
- New behaviour has a test that would fail without it.
- Docs updated where behaviour changed — including `config/agent-remote.example.toml`
  for a new key, with the reasoning, not just the name.
- No secrets, no personal identifiers, no `*.toml` but the example.
