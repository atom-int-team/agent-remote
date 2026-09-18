# Artifacts — plots, tables and figures in the phone transcript

> **Note, 2026-09-13.** This record predates Pi becoming the default agent. Where it
> names atom-cli, read Pi or another Pi-family build: atom-cli is no longer built
> in, and what is true today is in [agents.md](../agents.md).

Status: design, not implemented. Branch `agent-control-plane`.
Companion to `docs/design/agent-control-plane.md` and `docs/design/notifications.md`.
See `docs/design/files.md` for the other half: opening a file the agent names by
path, rather than one a producer wrote into a watched directory. That half is
**built**, which settles the overlap this document's risks list: it owns the
renderer. `packages/client/src/files.ts` holds the image viewer, the markdown
and text sheet, and the blob indirection an authenticated fetch needs; phase 1
here draws into those rather than adding a second set.

## What this is for

The work is materials science; the output is convergence curves and error
histograms. Reading those as a path to a PNG on a cluster you cannot reach from
a train is useless. They belong inline in the transcript, on the phone.

## The two rules that decide the whole design

**1. Producing is not rendering.** The worker writes data. The hub stores it.
The phone draws it. No agent is ever asked to think about presentation — that
is not its job and it does not have the screen.

**2. The contract lives at the runner boundary, not in the agent.** atom-cli is
going to be replaced (see `docs/design/agent-control-plane.md`, "Agent independence").
Anything expressed as `pi.registerTool()` is rewritten at that swap. Anything
expressed as "write a file where the runner is looking" survives it — and works
for things that are not agents at all, like a plain Slurm job's own output.

Rule 2 is why there is no `emit_plot` tool in this document.

## Capture: a watched directory, zero agent tools

`runner.py` already builds each child's environment per `open` message and
`chdir`s before spawning. It gains one more variable:

```
AGENT_REMOTE_ARTIFACTS=<state>/artifacts/<sessionId>
```

The runner creates that directory, watches it (stat poll on a thread — stdlib
only, and NFS gives us nothing better), and ships anything that appears and then
stops growing. The worker's entire obligation is:

```python
plt.savefig(os.environ["AGENT_REMOTE_ARTIFACTS"] + "/force-error-hist.png")
```

That is not a presentation concern imposed on a DFT agent. It is "write your
output where it gets collected", which it was doing anyway.

Sidecar metadata is optional and additive — `force-error-hist.png.json` with
`{title, kind, caption}` if the producer wants to be helpful. Absent that, the
filename is the title.

**Settling, not creation.** Fire on "size unchanged for 2 poll intervals and the
file is not open for write", never on `create`. A half-written PNG shipped
eagerly renders as a grey box and there is no second chance — the log entry is
already sequenced.

## Transport: chunked over the runner link

New `RunnerMessage` variants: `artifact_begin` (id, name, mime, bytes),
`artifact_chunk` (base64, capped ~64 KB), `artifact_end` (checksum).

The link is shared with live transcripts, so this needs discipline: a hard cap
(8 MB, refuse and log above it), chunks interleaved with normal lines rather
than written in one burst, and the transfer abandoned if the session dies. A
20 MB figure must never stall an answer someone is reading.

## Representation: an event, not a new protocol type

An artifact is a **synthesised `event`** on the existing logged stream:

```json
{ "type": "artifact", "artifactId": "a7f3…", "kind": "plot",
  "mime": "image/png", "title": "MACE force error", "bytes": 246104 }
```

Not a third member of the `LoggedMessage` union. There is precedent: the hub
already synthesises `{type: "user_message"}` into the agent's event stream in
`session-registry.ts` so a transcript replays with its questions. Riding the
same rail means the artifact inherits sequencing, on-disk persistence, replay
after a reconnect, `collapseReplay`, and the ws fan-out **for free**, and the
only code that must learn a new shape is the client's transcript projector.

**Metadata in the log, bytes on the side.** The entry carries no pixels. Bytes
live at `~/.agent-remote/artifacts/<sessionId>/<artifactId>.<ext>` and are
fetched when the phone actually wants to draw them. This is what makes a
subway reconnect replay *the fact that a plot exists*, in its correct position,
without re-pulling 8 MB down a dying connection.

## Serving the bytes — the one place this touches the security model

`http.ts` serves the PWA unauthenticated on purpose: "inert HTML/JS that can do
nothing without a token". Artifact bytes are the first thing to break that
assumption, and they must not be served the same way.

- New `/artifacts/<sessionId>/<artifactId>` route, gated by the same
  `bearerFromHeader`/`tokenMatches` used by the socket.
- The phone fetches with an `Authorization` header and renders the result as a
  blob URL. **No token in a query string** — `ws-client.ts` already explains
  why, and an `<img src>` cannot carry a header, so the blob indirection is the
  reason this works at all.
- **The service worker must skip this route.** `sw.ts` currently caches every
  ok/basic GET response; left alone it would quietly pack the shell cache with
  figures. Add `/artifacts/` to the same skip list that already holds `/ws` and
  `/healthz`.
- Serve `Content-Disposition: inline`, a strict `Content-Type` allowlist, and
  `Cache-Control: private`.

## Rendering: PNG first, charts second

Two mimes under one entry type.

**`image/png` (also jpeg, svg)** — opaque. Thumbnail in the flow, tap to open
full-screen with pinch-zoom. Works with unmodified matplotlib on day one.

**`application/vnd.agent-remote.chart+json`** — the phone draws it:

```json
{ "kind": "hist", "title": "force error", "x": {"label": "eV/Å"},
  "series": [{ "name": "MACE-MP0", "bins": [...], "counts": [...] }] }
```

`kind` ∈ `line | scatter | hist | bar`. Rendered as inline SVG by the client,
sized to the viewport.

The second path is not gold-plating. A matplotlib figure at 100 dpi rendered
390 px wide has unreadable tick labels — it is a picture *of* a plot, not a
plot. When the phone owns layout you get legible type, dark-mode theming that
matches the rest of the app, and ~2 KB instead of 400 KB on a bad link. But PNG
ships first because it demands nothing from existing science code.

`render/transcript.ts` already stubs image content parts as `[image]`; that stub
is where inline rendering of tool-returned images lands too.

## What the orchestrator sees

Handles, not pixels — see `docs/design/agent-control-plane.md`.

- `session_read` lists artifacts one line each:
  `[artifact a7f3 · hist · "MACE force error" · 240 KB]`. No bytes in context.
- `artifact_show({artifactId, note?})` re-emits a *reference* into the caller's
  own session, so the plot renders inline in the conversation you are reading.
  The orchestrator never sees the image and never re-runs the analysis.
- `artifact_get` returns real bytes as an image content part. Opt-in, expensive,
  for when the orchestrator genuinely must look.

For *viewing*, the orchestrator is bypassed entirely: the plot is already in the
child's own session, and that is a first-class session on your phone.

## Phases

Independent of the control plane — this works against the single-host setup
exactly as it stands today.

1. **Capture → log → PNG.** `runner.py` watcher, the three runner messages, hub
   store, the authed route, `sw.ts` skip, a thumbnail in `render/view.ts`.
   *Check:* `savefig` into `$AGENT_REMOTE_ARTIFACTS` on `localdev`, plot appears
   on the phone; reload mid-session and it is still in the right place.
2. **Chart spec** and the inline-SVG renderer.
3. **Orchestrator handles** — the three tools above. Needs control-plane phase 1.

## Risks

- **Bytes on the transcript link.** Cap, chunk, interleave.
- **Cache poisoning of the shell** if the `sw.ts` skip is forgotten.
- **Unbounded disk on the hub.** Artifacts outlive nothing on their own: reap
  with the session, and cap per-session total.
- **Trusting a filename.** The path is attacker-adjacent (an agent writes it).
  Sanitise to a basename, generate the stored name from `artifactId`.
