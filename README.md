# Free Photo Culler

A 100% client-side web app for culling Fujifilm RAF raw files directly in the browser — no uploads, no installs, no subscriptions.

## Features

- **Fast RAF preview** — extracts the embedded JPEG inside each RAF file; never decodes raw sensor data, so even large folders load quickly
- **Non-destructive** — only ever copies files on export; originals are never moved, renamed, or deleted
- **Star ratings + filter** — rate 1–5 stars with keyboard shortcuts (keys `1`–`5`), filter the strip to any star tier, and navigate filtered sets
- **Four-panel UI** — sidebar (ratings / filter / steps), main preview with zoom + pan + loupe navigator, bottom thumbnail strip, ad footer
- **Comparison view** — select two or more images via checkboxes to view them side-by-side with independent per-pane zoom
- **Fullscreen carousel** — `f` or `Space` opens a 3D-stacked carousel; rate, navigate, and compare without leaving fullscreen
- **Zoom navigator** — a miniature thumbnail overlay appears when zoomed past fit; drag the viewport box or click to pan; two-way sync
- **Export options** — copy filenames to clipboard, download a `.txt` filename list, or (Chrome/Edge) copy selected RAF files to a destination folder via the File System Access API
- **Progress persistence** — ratings saved to `localStorage` per folder; resuming a session restores exactly where you left off

## Browser support

| Browser | Experience |
|---|---|
| Chrome / Edge | Full — folder picker + file copy export |
| Safari / Firefox / Brave | Fallback — multi-file picker; filename export only |

## Run locally

No build step. Just open `index.html`:

```
open index.html          # macOS
start index.html         # Windows
xdg-open index.html      # Linux
```

Or drag-and-drop `index.html` into Chrome/Edge.

> **Note:** Chrome blocks Workers on `file://` URLs by default. The app inlines its worker as a blob URL to work around this — no flags or server needed.

## Deploy

This is a static site. Deploy the project folder as-is to any static host:

- **GitHub Pages** — push to a repo, enable Pages from the repo settings (root of `main`)
- **Cloudflare Pages** — connect the repo or drag-drop the folder into the dashboard

HTTPS is required for the File System Access API (`showDirectoryPicker`) used by the folder picker and file-copy export in Chrome/Edge. Both platforms provide HTTPS automatically.

See `LAUNCH-CHECKLIST.md` for remaining pre-launch steps (AdSense tag, CSP update, consent management, legal review).

## License

All rights reserved — Potomac Photography.
