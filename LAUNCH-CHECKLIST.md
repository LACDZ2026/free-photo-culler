# Free Photo Culler — Launch Checklist

Complete these steps in order before going live. Each item is safe to skip during local development — they are all launch-only changes.

---

## 1. Insert Real AdSense Tag

Open `index.html` and find `#ad-container` in Panel 4:

```html
<div id="ad-container">
  <span class="ad-placeholder">Ad space — Google AdSense tag added at launch</span>
</div>
```

Replace the placeholder `<span>` with the AdSense auto-ads tag or a specific ad unit tag from your AdSense account. The outer `<div id="ad-container">` stays — only the inner content changes.

**Rule:** Ad code must stay inside `#ad-container` only. Never add ad scripts anywhere else in the file. Never let ad scripts share scope with the file-handling JavaScript in `js/app.js`.

---

## 2. Update Content-Security-Policy

After inserting the AdSense tag, open `index.html` and update the `<meta http-equiv="Content-Security-Policy">` tag.

Change `script-src` from:
```
script-src 'self';
```

To:
```
script-src 'self' https://pagead2.googlesyndication.com;
```

The full updated CSP directive should read:
```
default-src 'self';
script-src 'self' https://pagead2.googlesyndication.com;
style-src 'self';
img-src 'self' blob: data:;
worker-src 'self' blob:;
connect-src 'none';
frame-src https://googleads.g.doubleclick.net https://tpc.googlesyndication.com
          https://www.google.com https://pagead2.googlesyndication.com;
```

**Do NOT add this domain before the real AdSense tag is in place** — the strict `'self'`-only policy is a security feature while the slot is a placeholder.

---

## 3. Add Google Consent Management (EU/UK/California)

Per the Advertisements section of the spec, Google's consent management tool must fire before any AdSense cookies are set. Follow AdSense documentation to enable the Funding Choices / Google Consent Mode integration. This handles:
- EU/UK: consent prompt before tracking cookies fire
- California: "Don't sell or share my data" opt-out link
- All other regions: standard personalized ads by default

---

## 4. Deploy to GitHub Pages or Cloudflare Pages

The project is a static site — no build step required. Deploy the project folder as-is:

```
Free Photo Culler 2.0/
├── index.html
├── legal.html
├── css/main.css
├── js/app.js
├── js/worker.js
└── assets/
```

**GitHub Pages:** Push to a repo, enable Pages from the repo settings, point it at the root of the main branch.

**Cloudflare Pages:** Connect the repo or drag-drop the folder into the Cloudflare Pages dashboard.

Both platforms serve the files over HTTPS, which is required for the File System Access API (`showDirectoryPicker`) to work in Chrome/Edge.

---

## 5. Legal Review

Have a licensed attorney review `legal.html` (Privacy & Legal page) before public launch. The current text is plain-language boilerplate per the spec — it is not legal advice and should be reviewed for your jurisdiction.

---

## 6. Potomac Photography Link

Update the credit in `index.html` (sidebar header) and `legal.html` (footer) once the Potomac Photography website URL is ready:

```html
<!-- In index.html sidebar -->
<div class="credit">Made by <a href="https://YOURURL.com" ...>Potomac Photography</a></div>
```

---

## Post-Launch

- Verify the AdSense tag is serving ads in a real browser session
- Verify the CSP does not produce console errors in Chrome DevTools
- Verify consent prompt fires for EU/UK users (use a VPN to test)
- Verify `legal.html` loads correctly from the live domain
