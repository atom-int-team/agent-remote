# Interactive HTML previews

Decision: 2026-10-01. Extends the file viewer without changing the agent or
runner protocol. See [user documentation](../files.md) for usage.

## A file is the interface

The producer writes one self-contained HTML document and links its remote path.
The reader opens it on demand in the existing file sheet. This supports Plotly,
Chemiscope, and other browser visualizations without putting any particular
plotting library in the production client bundle. Companion files, CDNs,
notebook kernels, and server callbacks are outside this version.

## Inert transport, isolated execution

`GET /file?session=…&path=…&preview=html` is authenticated exactly like an ordinary
file read. The host still comes from the session. Only `.html` and `.htm` are
accepted. The response uses `X-File-Kind: html` but remains an octet-stream
attachment with `nosniff`, `DENY`, and private/no-store headers. Without preview
mode, HTML remains an ordinary binary download.

The hub and browser enforce a 32 MiB source limit. HTML must reach successful EOF
with its expected byte count; partial transfers must fail instead of being
rendered as truncated documents. HTML uses separate active-view state rather
than the image/text cache, whose byte budget is smaller than an allowed preview.

The client prepends trusted metadata, policy, and status reporting to the file
and assigns it to a new iframe's `srcdoc`. It never inserts the file into the
parent DOM. The iframe has `sandbox="allow-scripts"`, with no same-origin,
navigation, form, popup, download, or fullscreen privilege. All authenticated
fetching and download controls remain in the parent.

The preview CSP permits inline scripts/styles, dynamic evaluation needed by
bundled plotting libraries, and embedded image/font resources. External resource
loads, network APIs, nested frames, workers, plugins, base URLs, and form actions
are blocked. The application shell also has `frame-src 'none'`: the inner
document's policy alone is insufficient to stop it navigating its own frame to
a URL. `srcdoc` still runs under this shell policy. Browser tests verify both
boundaries through observed execution and requests.

Status messages come only from the active frame and have a bounded, validated
shape. They can report status or Escape; they confer no file or application
authority. Readiness means the document loaded, not that its scientific output
is correct. The parent retains original file bytes for download.

## Lifecycle and limits

Expansion resizes the existing iframe instead of replacing it, so selections and
zoom survive. Reload refetches and restarts. Close, Back, and session changes
cancel reads and dispose of frame state. Stale async completions cannot reopen
a viewer in a different chat.

This bounds the transferred source, not CPU or JavaScript heap usage. Arbitrary
JavaScript is not a resource-isolation mechanism. Browser security and real
Plotly/Chemiscope compatibility tests are required together; failed compatibility
must not be fixed by granting same-origin access or remote application powers.

## Delivery

The feature needs client and hub builds, but no migration or cluster runner
deployment. Ordinary downloads remain compatible. Validate locally before
deploying both builds; a live hub restart must follow the repository's deployment
instructions and account for active cluster sessions.
