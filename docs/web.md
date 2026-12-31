# Web version (public view)

[Open the public demo](https://cgfixit.github.io/activity-desk/). Enter a GitHub username to see public events, pull requests and repositories. **Footprint** shows current star and fork totals. The web version skips star dates and traffic.

Open **Suggestions** for the [Weekly retrospective](user-guide.md#weekly-retrospective). Compare an account filter with **Search this repository**, or type `owner/repository` in **All repositories**. Each public search reads up to three pages of 100 pull requests. The account refresh and each repository search share GitHub’s limit of 10 searches a minute. Other public reads share 60 requests an hour per network address. **How long pull requests stay open** in Patterns, the ranges on suggestion cards and **A routine week?** work in the public view, because they read only opening, merge and close times and counts the public cards already use.

## What stays local

The web version accepts no token. Signing in, notes, saved history, saved events and saved suggestion cards stay in the macOS app. Pages sites under `cgfixit.github.io` share browser storage. This view can remember the last username, seen timestamp and custom agent prefixes. **Sign out** removes the username. Weekly ratings can change the experiment offered for later weeks in the same view. Ratings and results stay in memory and disappear on reload or sign-out. **Work by type (inferred)** can use public titles. Public search omits branch names, reviews and commit times, so it cannot assess changes after review. See the [weekly retrospective](user-guide.md#weekly-retrospective).

## How it is built

`scripts/build-web.mjs` copies the app's `insights.js`, `notes.js`, `public-rules.js`, `renderer.js`, and `styles.css` unchanged. It writes an `index.html` that loads `web/desk-web.js` in place of the preload bridge, adds `web/web.css` to hide the token controls, and opens the Content Security Policy to `api.github.com` alone. If the app's HTML changes so that an edit no longer applies exactly once, the build fails.

`web/desk-web.js` implements `window.desk` in the browser. Its reads follow the allowlist in `public-rules.js`, which `main.js` uses too, for the saved username only. They are sent with no credential and only an `Accept` header, so the browser makes simple cross-origin requests without a preflight. GitHub and reading links open in a new tab, built from the same rules as `githubPageUrl()` and `readingUrl()`. `tests/web.test.cjs` compares the two implementations on the same inputs and fails when they differ.

To try it locally:

```sh
node scripts/build-web.mjs /tmp/activity-desk-web
python3 -m http.server --directory /tmp/activity-desk-web 8000
```

## Turning it on

In the repository settings under **Pages**, set **Source** to **GitHub Actions**. The workflow then deploys on each push to `main` that changes the app, `web/`, or the build script, and can also be run by hand.
