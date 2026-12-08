# Web version (public view)

The Pages workflow publishes the app's public view as a web page at `https://cgfixit.github.io/activity-desk/`. Enter a GitHub username to see what GitHub serves to anyone: public events, public pull requests found by search, public repositories, and stars.

## What it leaves out

The web version keeps no token. Signing in, notes, saved history, saved events, and suggestion card states stay in the macOS app. Every account's project pages share the `cgfixit.github.io` origin and its browser storage, so a token saved there could be read by script on any other Pages site in the account. Without a token there is nothing on that origin worth taking. The page stores only the last username, so it can reopen the same view.

GitHub allows 60 requests an hour without a token, counted for the visitor's network address, plus 10 searches a minute.

## How it is built

`scripts/build-web.mjs` copies the app's `insights.js`, `notes.js`, `renderer.js`, and `styles.css` unchanged. It writes an `index.html` that loads `web/desk-web.js` in place of the preload bridge, adds `web/web.css` to hide the token controls, and opens the Content Security Policy to `api.github.com` alone. If the app's HTML changes so that an edit no longer applies exactly once, the build fails.

`web/desk-web.js` implements `window.desk` in the browser. Its reads follow the same allowlist as `publicRequest()` in `main.js`, for the saved username only. They are sent with no credential and only an `Accept` header, so the browser makes simple cross-origin requests without a preflight. GitHub and reading links open in a new tab, built from the same rules as `githubPageUrl()` and `readingUrl()`. `tests/web.test.cjs` compares the two implementations on the same inputs and fails when they differ.

To try it locally:

```sh
node scripts/build-web.mjs /tmp/activity-desk-web
python3 -m http.server --directory /tmp/activity-desk-web 8000
```

## Turning it on

In the repository settings under **Pages**, set **Source** to **GitHub Actions**. The workflow then deploys on each push to `main` that changes the app, `web/`, or the build script, and can also be run by hand.
