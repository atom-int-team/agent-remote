# Opening files the agent points at

When an agent finishes a job, it tells you where it put the results:
*"the plot is in `/home/you/run/hist.png`"*. But that file is on a cluster or a
server your browser can't open — and on a phone there's no second window to go
looking anyway.

So agent-remote makes those paths work: **tap a path in the chat, and the plot
or report opens right there.**

New words? See the [glossary](glossary.md).

- [What opens, and how](#what-opens-and-how)
- [How it resolves](#how-it-resolves)
- [Limits, and what is refused](#limits-and-what-is-refused)
- [What it does not grant](#what-it-does-not-grant)
- [Telling the agent who is reading](#telling-the-agent-who-is-reading)

## What opens, and how

| The agent writes | You get |
|---|---|
| an image link, such as `![force error](/home/you/run/hist.png)`, or a link to a `.png` | a small preview in the chat; tap it for full screen, with pinch-to-zoom |
| a link to a markdown file, such as `[summary](/home/you/run/README.md)` | a panel over the chat showing the formatted document |
| a link to a text file — `.txt`, `.log`, `.csv` and similar | the same panel, showing plain text |
| a link to a self-contained `.html` or `.htm` file | an interactive preview with expand, reload, and download controls |
| a link to anything else | the file's name and size, and a download button |

**Links inside a markdown file work too.** A relative link is followed from that
file's folder and opens in the same panel, so a `README.md` that links to
`cnh/report.md` just works.

**A path that can't be opened never looks like a link.** It's shown as plain
code instead. That way you know right away "this can't be opened", instead of
tapping it four times while nothing happens.

## How it resolves

**The file is always looked up on the machine of the chat it appears in** —
never on a machine the agent's text names. The app tells the hub which session
the link is in, and the hub works out which host that is.

That's why a link in an archived session still works, and why a link stops
working once its session's record is gone: the session is what identified the
machine.

The hub then checks the file's size, refuses early if it's too big, and streams
it to you through the login node. Nothing is stored on the hub. The app caches
ordinary file reads within a memory budget; HTML is retained only while its
preview is open.

## Limits, and what is refused

| File type | Limit | If bigger |
|---|---|---|
| images | 8 MB | refused, with the file's size in the message — half an image is useless |
| text and markdown | 2 MB | the first 2 MB are shown, marked as cut off |
| HTML previews | 32 MiB, including scripts and data | refused; incomplete HTML is never executed |
| anything else | none | offered as a download, streamed straight through |

Refused on purpose:

- **Files on `runner = "local"` hosts.** There the agent runs as the hub's own
  user, on the hub's own disk, next to the pairing token and HTTPS keys — so
  this route would expose them.
- **Showing `.svg` files in the app.** They remain downloads. HTML previews
  run in an isolated frame, with no access to the chat or its pairing token.
- **Paths that exist only on one compute node**, such as `/tmp` there. The hub
  reads files through the login node, which can't see them. The error says so,
  rather than failing for no visible reason.

**A slow open is usually just a slow login node.** Every open is an SSH round
trip to a login node that may be busy.

## Interactive HTML

Ask the agent to create a **self-contained UTF-8 HTML file** and link its absolute
path, for example `[Explore results](/home/alice/results/explore.html)`.
The browser runs its embedded JavaScript. Plotly charts and Chemiscope viewers
can include their libraries and datasets in the file; a notebook widget or an
HTML page pointing at separate files is not sufficient.

For Plotly, export with the library included:

```python
fig.write_html("/home/alice/results/explore.html", include_plotlyjs=True,
               full_html=True, config={"responsive": True})
```

For Chemiscope, bundle the viewer, its dependencies, and the dataset in the
HTML. The reproducible examples in
[the preview fixtures](../test/fixtures/html-preview/README.md) demonstrate
both formats.

Opening the link reads the file only when requested. **Expand** keeps the same
running visualization and its selections. **Reload** fetches the file again and
resets it. **Download** saves the original file, without the app's preview
wrapper. Closing, going Back, or changing chats stops the preview; reopening
starts it again. Only one HTML preview is active at a time.

External resources are blocked: no CDN libraries, remote datasets, nearby
scripts or stylesheets, network APIs, or Python backend. Browser storage,
popups, embedded downloads, and nested frames are unavailable. Use the app's
Download control instead of a plotting library's export button. A blocked
dependency or script error appears beside the preview; the app does not enable
extra permissions to make the document run.

The 32 MiB cap applies to source bytes, not rendering memory or CPU time. Large
datasets can still be slow, particularly on phones. Reduce the dataset if the
preview is too large. Molecular and other 3D viewers also require working WebGL
in the browser. A failed or incomplete read is not executed, and Download
is available only after a complete read. Files are not persisted in the service
worker cache.

## What it does not grant

This feature gives nobody new powers. Whoever has the hub's token can already ask
an agent on that host to print any file into the chat. Opening the file directly
is just a shortcut through a door that's already open: the same files, as the
same user, and **read-only**:

- only reading the size and the content (`stat` and `cat`);
- no remote writing, deleting, or execution (HTML scripts run only in the
  browser's isolated preview);
- the path is passed as a single quoted argument, so a file name containing a
  space or a semicolon can't turn into a second command.

## Telling the agent who is reading

It's worth telling your agent this directly: **you read the chat in a browser
that can't see the cluster's files.** So ask it to put the important numbers *in
the message itself*, with file paths as an extra. A table you can read right away
beats a link you have to open.

Why it's designed this way — including the two approaches considered and why
this one was built first — is in the design record:
[design/files.md](design/files.md).
