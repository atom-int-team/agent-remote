These fixtures run the real Plotly and Chemiscope bundles through the built
client's normal HTML file viewer. Every script and all data are inline. There
are no CDN links, sibling files, dynamic imports or runtime downloads.

Prepare once, separately from the offline test:

```sh
npm ci --prefix test/fixtures/html-preview --ignore-scripts --no-audit --no-fund
node test/fixtures/html-preview/prepare.mjs
```

This directory has its own locked test-only dependencies. Preparation validates
exact package versions and generates deterministic HTML, SHA-256 hashes and
third-party license notices in ignored `generated/`. No generated multi-megabyte
bundles belong in git. Keep the lockfile and preparation script together when
updating a fixture version. Normal test runs never install packages or download
fixtures; a missing fixture fails with the preparation command.

Build the app, install Playwright and its browser separately as described in
CONTRIBUTING.md, then run:

```sh
node test/html-preview-compat.mjs
MA_HTML_PREVIEW_BROWSER=firefox node test/html-preview-compat.mjs
MA_HTML_PREVIEW_BROWSER=webkit node test/html-preview-compat.mjs
```

The default engine is Chromium. `PLAYWRIGHT_BROWSERS_PATH` can point to an
existing browser cache; `--shots /tmp/html-preview-compat` saves screenshots.
Browser installation and required host libraries are prerequisites, not test
steps.

The checks use actual pointer events for Plotly hover, zoom and legend toggles,
resize to phone dimensions, and select a Chemiscope map point to change from
water to methane. Chemiscope includes three structures, its property map and
3Dmol canvas. A drag must update the actual molecular camera; resizing must
resize the canvas and preserve the selected structure. Public visualizer state
and rendered PNG output verify that interactions reached the real library. The
molecular PNG must contain more than 100 nonwhite opaque pixels, so a blank
canvas cannot pass. Both the molecular canvas and property map must reflow to
their panels before a resized screenshot is captured.

The tests assert that the production iframe still has only `allow-scripts`, its
origin cannot read the parent DOM, the trusted CSP contains all restrictive
resource directives, and the outer app retains `frame-src 'none'`. The browser
context records and rejects every non-loopback HTTP request, and any child
frame HTTP request fails the test. Library failures are reported as failures;
there is no CSP relaxation for compatibility.

Pinned libraries and licenses:

| Package | Version | License |
| --- | --- | --- |
| plotly.js-dist-min | 2.35.2 | MIT |
| chemiscope | 1.1.0 | BSD-3-Clause |
| jquery | 3.7.1 | MIT |

Chemiscope's npm bundle includes its Bootstrap CSS, Plotly 3.3.0 property-map
renderer and 3Dmol 2.4.2 molecular renderer. jQuery is inlined separately as
required by the embedding API. Preparation retains upstream bundle headers,
inlines the packages' license texts and Chemiscope's complete bundled dependency
notice file in each HTML fixture, and writes a separate `generated/LICENSES.txt`.
The libraries are distributed under their respective licenses; fixture data and
preparation/test code follow this repository's MIT license.

Upstream embedding documentation: <https://chemiscope.org/docs/embedding.html>.

The full Chemiscope check requires working WebGL molecular rendering in the
chosen browser. In the current headless Linux environment, Chromium passes the
complete suite. Firefox passes the Plotly interactions and renders Chemiscope's
property map, but 3Dmol produces a blank molecular canvas. The same blank canvas
was reproduced by serving the generated Chemiscope HTML directly, outside any
iframe or preview CSP. This distinguishes the renderer/library limitation on
that host from sandbox blocking; it does not establish that all Firefox hosts
have this limitation. The compatibility test deliberately fails on the blank
molecular pixels and prints captured fixture warnings/state. `--shots` also
saves `failure-<engine>.png`. WebKit on that host cannot launch until its missing
GTK 4, GStreamer codec parser and AVIF shared libraries are available. These
failures are reported, never silently skipped or fixed by relaxing the sandbox.
