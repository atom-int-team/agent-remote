# Files — opening what the agent points at

Status: **built**, all five phases. `packages/hub/src/files.ts` serves the
bytes, `packages/client/src/files.ts` draws them, and the renderer change that
stopped the fabricated links is in `render/markdown.ts`. What was decided and
why is below, unchanged; "As built" near the end records where each piece
landed and the three places the implementation went further than the design.

Companion to `docs/design/artifacts.md`, which solves the other half of this problem.

## What this is for

The agent finishes a job and tells you where it put the results:

```
Reports
Combined summary [/home/common/alice/diamond/error_report_20260908/README.md]
CNH report       [/home/common/alice/diamond/error_report_20260908/cnh/report.md]
```

```
!CNH predictions for both hydrogen falls
[/home/common/alice/diamond/CNH/hydrogen_fall_main_w188_20260909/hydrogen_falls_CNH_w188.png]
```

None of those open. Worse, they *look* like they should: `safeUrl` in
`packages/client/src/render/markdown.ts` only rejects a URL whose scheme it
does not like, and a bare path has no scheme at all, so it is returned verbatim
and lands in an `href`. The browser resolves it against the hub origin and the
tap produces `https://<host>:8443/home/common/...` — a 404, because `http.ts`
serves exactly two routes and neither is a file. The client is fabricating
links to itself.

So the reader is told an answer exists, is given something shaped like a way to
reach it, and cannot reach it. On a phone there is no second window to fall back
to. The plot above is the sharper case: a figure is not a supplement to that
message, it *is* the message, and the prose underneath it is a caption.

## Two mechanisms, not one

`docs/design/artifacts.md` already designs a path for this and is not the same path.

|  | **Push** (`artifacts.md`) | **Pull** (this document) |
| --- | --- | --- |
| Trigger | producer writes into `$AGENT_REMOTE_ARTIFACTS` | agent names an existing path |
| Producer change | yes — one `savefig` target | none |
| Bytes travel | runner link, at write time | on demand, when tapped |
| Survives the session | yes, stored by the hub | only while the file does |
| Works for | figures a job just made | anything already on disk |

Neither subsumes the other. Push gives a plot a permanent place in the
transcript at the moment it is created, and works when the file lives somewhere
the hub cannot reach later. Pull costs the producer nothing, reaches a report
written last week, and is the only one that helps with the links above — which
are ordinary science output written by ordinary science code to ordinary paths,
and were never going to be routed through a watched directory.

Build pull first. It is smaller, it needs no change to `runner.py` or to the
runner protocol, and it addresses the failure that is happening now.

**They share a renderer.** One image viewer, one markdown viewer, one text
viewer, whichever mechanism produced the bytes. Whatever this adds to
`render/` is what `artifacts.md` phase 1 later draws into.

## Part 1 — stop the lie

Independent of everything else, and worth landing on its own.

In `safeUrl`, require a scheme. A target with none is not a URL and must not
become an `href`; render it as `<code>` instead. That alone converts three dead
links into three honest paths, and it is the difference between "I cannot open
this" and "I tapped it four times and nothing happened".

This is the fallback the rest of the design degrades to whenever the file
cannot be served — a wrong host, a deleted session, a file too large.

## Part 2 — which host is that path on?

A path alone is not addressable: `/home/common/alice/...` exists on
one cluster, means nothing on another, and means something *different* and dangerous
on the hub.

Bind it to the session the message was rendered in. The transcript already
knows which session it is drawing, the session's meta carries `host`, and that
meta persists — so a link in an archived session still resolves. The client
therefore sends the session id, never a host name, and the hub resolves the
host itself. Nothing the agent wrote decides which machine is read.

A link in a session whose record has been removed stops working. That is
correct: the binding is gone, and guessing a host would be inventing one.

## Part 3 — the route

```
GET /file?session=<sessionId>&path=<absolute path>
Authorization: Bearer <token>
```

- Authorised with the same `bearerFromHeader`/`tokenMatches` pair `ws-client.ts`
  uses. Not the control-plane token — this is a person's request, not an
  agent's.
- The hub resolves `session → host`, expands a leading `~`, and streams the
  bytes back. (As built it does **not** reuse `remoteExpand`/`remoteQuote` from
  `hosts/host.ts`: those keep the path in double quotes so `$HOME` expands,
  which also leaves `$(…)` live in a string an agent wrote. See "As built".)
- **No token in the query string.** `ws-client.ts` already argues this. An
  `<img src>` cannot carry a header, which is why the client fetches into a
  blob and points the tag at the blob URL — the same indirection
  `artifacts.md` arrived at.

### Transport: the login node, streaming

`sshExec` already runs commands on a host's `ssh_alias` for `command` watches,
but it buffers stdout into a string, which is wrong for bytes and wrong for
size. Spawn `ssh` directly and pipe its stdout to the HTTP response instead.

Two calls, deliberately: `stat` first to learn the size and refuse early, then
`cat` piped through. Streaming keeps the login node out of trouble — `cat`
holds nothing, where a `base64` of a 200 MB file would meet the ~100 MB
login-node ceiling that shapes this whole project.

The shared filesystem is what makes this work at all: the reports and figures
in question are under `$HOME` on a shared filesystem, readable from the login node without
an allocation, long after the job that made them exited. **Node-local paths are
out of scope** — `/tmp` on a compute node is invisible from the login node, and
reaching it needs the runner link and therefore a live allocation. Say so in
the error rather than appearing to fail at random.

### Caps

| | limit | on exceeding |
| --- | --- | --- |
| image | 8 MB | refuse, name the size |
| text / markdown | 2 MB | serve the first 2 MB, mark it truncated |
| anything else | — | offered as a download, not rendered |

Refusals name the file and its size. "Too big to open here" is a usable answer;
a spinner is not.

## Security — the part to get right

This adds remote file read to the hub. Three things make it defensible and one
makes it dangerous.

**It grants the token holder no new authority.** Whoever holds the hub token can
already drive an agent on that host and have it `cat` anything and paste the
result into the transcript. Serving the same bytes directly is a shortcut
through a door that is already open, to the same files, as the same unix user.

**The path is agent-adjacent, so it decides nothing.** It selects a file; it
never selects a machine, a user, or an authentication. Traversal is
uninteresting for the same reason: `../..` reaches only what that unix user can
already read.

**Read-only, always.** No write route, no delete, no execute. `cat` and `stat`,
nothing else, and the path passed as a single quoted argument via `shellQuote`
so a filename with a space or a semicolon cannot become a second command.

**The exception, which is sharp: `runner = "local"` hosts.** `[hosts.hub]` on
the VPS and `[hosts.localdev]` on a workstation run the agent *as the hub's own
user, on the hub's own filesystem*. There, `~/.agent-remote/token`
and `tls/privkey.pem` are ordinary readable files, and this route would hand
them to anyone who could reach it — including through a link an agent wrote
after reading something hostile. Every argument above depends on the file
living on a different machine, and for a local host none of them hold.

So: **refuse local hosts outright in phase 1**, with an error that says why.
If it is wanted later it needs its own confinement — a configured root, and a
deny list covering `~/.agent-remote` at minimum — decided deliberately and not
inherited from this design.

Also: `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`,
`Content-Type` from a small extension allowlist, `Content-Disposition: inline`
only for types the allowlist knows and `attachment` for everything else. And
`/file` joins `/ws` and `/healthz` in the `sw.ts` skip list at line 53 — the
service worker caches every ok/basic GET, and left alone it would pack the
shell cache with figures.

## Part 4 — what the reader gets

**Images inline.** An image link renders as a thumbnail in the flow rather than
as a link, tap to open full-screen with pinch-zoom. This is the case that
matters most: the plot is the answer.

**Markdown and text in a sheet.** Tap opens a panel over the transcript —
reusing the existing `.sheet` / `.sheet-backdrop` pattern in `styles.css`, the
same one the model and reasoning pickers use, so it is already the gesture the
app has taught. Markdown goes through the client's own `render/markdown.ts`, so
a report reads as a report. Relative links inside a fetched markdown file
resolve against its directory and open in the same sheet, which is what makes
`README.md` linking to `cnh/report.md` work — the shape the agent already
writes.

**Everything else** gets name, size and a download.

`render/transcript.ts:781` stubs image content parts as `[image]`. That stub is
where inline rendering lands, and it serves tool-returned images too.

## Part 5 — tell the agent who is reading

Cheap, complementary, and it does not wait for any of the above. The delegation
prompt should say the transcript is read on a phone with no filesystem: a path
is not a deliverable, so put the numbers in the message. The agent in the
session that prompted this did that well — the RMSE table was complete and
readable, and the links were a courtesy on top. That is the behaviour to ask
for explicitly rather than hope for.

## Phases

1. **Honesty.** `safeUrl` requires a scheme; bare paths render as code. No
   server work. Ships alone and immediately stops the fabricated links.
2. **The route.** `/file`, authorised, streaming, capped, local hosts refused,
   `sw.ts` skip. Verified with `curl` before any UI exists.
3. **Images.** Thumbnail in the flow, full-screen viewer, blob indirection.
   *Check:* the hydrogen-fall PNG above opens from the transcript that names it.
4. **Text and markdown.** The sheet viewer, markdown through the existing
   renderer, relative links inside a document.
5. **Prompt guidance** (independent of 1–4, can land any time).

Phases 1 and 5 are worth doing whatever happens to the rest.

## As built

| | where |
| --- | --- |
| 1. Honesty | `safeUrl` in `packages/client/src/render/markdown.ts` |
| 2. The route | `packages/hub/src/files.ts`, mounted in `index.ts`, `routes` hook in `http.ts` |
| 3. Images | `fileFigure` in `render/markdown.ts`, `hydrateFiles` in `client/src/files.ts` |
| 4. Text and markdown | the sheet in `client/src/files.ts` |
| 5. Prompt | `DELEGATION_PROMPT` in `packages/hub/src/session-registry.ts` |

Three things the design did not settle, decided while building:

**A figure is chosen by the target, not by the `!`.** `![alt](plot.png)` and
`[the plot](plot.png)` both render as a figure, because "an image link renders
as a thumbnail in the flow rather than as a link" is a statement about what the
file is. The bang is consumed either way — it was leaking into the transcript
in front of the alt text, which is where "!CNH predictions for both hydrogen
falls" in the example above came from.

**`.svg` and `.html` are not renderable kinds.** They are in neither allowlist
and are offered as downloads. This route serves from the hub's own origin,
where the pairing token lives in `localStorage`, so a scriptable document shown
inline there would be a same-origin XSS reachable through a link an agent wrote
after reading something hostile. Everything textual is `text/plain` and every
response is `nosniff`.

**The path never re-enters a shell as text.** `remoteQuote` — the existing
helper for this — keeps a path in DOUBLE quotes so `$HOME` still expands, which
is right for a configured path and wrong for one an agent wrote, since `$(id)`
inside double quotes is a command substitution. So the path is passed
single-quoted and the tilde is expanded by the shell's own prefix operator on
the variable: `p='…'; case "$p" in "~/"*) p=$HOME/${p#"~/"};; esac`. Everything
after that reads `"$p"`. `test/files.mjs` runs the real script through a real
`/bin/sh` against files named `$(touch pwned).png`, `` `touch pwned2`.png ``,
`semi; touch pwned3 .png` and `-rf.png`, and checks both that the bytes come
back and that nothing ran.

The client also carries a near-duplicate of the image extension list, because
it has to choose between a figure and a link before any request is made and a
round trip per path just to learn the shape of a paragraph is not worth it. The
hub still decides the Content-Type; the client's copy only decides layout.

### Checking it

```
npm run build
node test/files.mjs           # the route, the caps, the script, the shell
node test/file-links.mjs      # what the renderer does with a path
node test/file-viewer-ui.mjs  # the figure and the sheet, in a browser
```

The first and third install a shim named `ssh` on `PATH` that drops the options
and the alias and runs the command locally, so the real route, the real script
and the real streaming are exercised with this machine as the far side.

## Risks

- **A local host slipping through.** The one failure here that is not merely an
  inconvenience. Refuse by runner type, and test that the refusal holds.
- **Latency read as breakage.** Every open is an ssh round trip to a login node
  that may be loaded. Show a spinner in the sheet from the first frame, and time
  out with a message that names the host.
- **A big file on a bad link.** Caps above; `stat` before `cat` so the refusal
  arrives before the bytes do.
- **Cache poisoning of the shell** if the `sw.ts` skip is forgotten.
- **Overlap with `artifacts.md`.** Two ways to see a plot is fine; two image
  viewers is not. Whichever lands first owns the renderer — this one did, so
  the viewer and the sheet in `client/src/files.ts` are what a pushed artifact
  should be handed to.

## Open questions

- Should a fetched file be cached on the hub, so re-opening a report does not
  re-ssh? Still no. The *client* caches what it has fetched, keyed by session
  and path and capped at 24 MB, because a transcript repaints several times a
  second during a live turn and a figure that re-fetched on every frame would
  ssh to a login node continuously. That cache lives as long as the tab, which
  is short enough that staleness against a file a job is still writing stays a
  question about one reader's screen rather than about the hub's state.
- Is there a case for `attachment`-style saving to the phone, or is viewing
  enough? Viewing is what was asked for. A download button exists only for the
  kinds the app cannot draw, where there is nothing else to offer.
- `codex_read`/`session_read` project a transcript for an *agent*. Nothing here
  changes that, but an agent asking to read a file it can already `cat` is a
  different question from a person asking to see one, and the two should not be
  merged into one verb.
