// The browser stand-in for preload.js in the GitHub Pages build. It serves the public view only: reads
// for one saved username, with no credential, limited to the allowlist in public-rules.js, which main.js
// uses too. Everything that needs a token, or saved data a username cannot prove the right to open,
// answers the way the desktop app answers in its public view.
(() => {
"use strict";

const { AUTHORED_DAYS, PUBLIC_LIMIT, publicRequest, shapePublicSearch, shapeBody, githubPageUrl } = window.DeskPublicRules;

const API = "https://api.github.com";
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|[-_](?=[A-Za-z0-9])){0,38}$/;
const LOGIN_KEY = "desk.web.publicLogin";
const WEB_ONLY = "The web version shows public activity only. Use the Activity Desk app on a Mac to sign in with a token.";
const NEEDS_TOKEN = "This needs a token. A username alone does not show whose saved data to open.";

let publicUser = null;
let session = new AbortController();

// The username is public information, kept so the view reopens. Storage can be unavailable, such as
// in some private browsing modes; the view still works for the visit.
const store = {
  get() {
    try {
      const value = window.localStorage.getItem(LOGIN_KEY);
      return value && LOGIN.test(value) ? value : null;
    } catch { return null; }
  },
  set(value) { try { window.localStorage.setItem(LOGIN_KEY, value); } catch { /* not kept */ } },
  clear() { try { window.localStorage.removeItem(LOGIN_KEY); } catch { /* nothing kept */ } },
};

function resetSession() {
  session.abort();
  session = new AbortController();
  publicUser = null;
}

// Only an Accept header goes with a read, so the browser sends a simple cross-origin request with no
// preflight and no credential. GitHub serves its current REST version when none is named.
const fetchOptions = (signal) => ({
  headers: { Accept: "application/vnd.github+json" },
  credentials: "omit",
  referrerPolicy: "no-referrer",
  redirect: "error",
  cache: "no-store",
  signal,
});

async function publicRead(operation, args, login, signal) {
  const request = publicRequest(operation, args, login);
  if (!request) return { ok: false, status: 400, error: "That read needs a token." };
  try {
    const response = await fetch(API + request.route, fetchOptions(AbortSignal.any([signal, AbortSignal.timeout(30000)])));
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, status: response.status, remaining, via: "public" };
    }
    let body = await response.text();
    if (operation === "profile") {
      const { id, login: name, name: display, created_at: createdAt, followers, public_repos: publicRepos } = JSON.parse(body);
      body = JSON.stringify({ id, login: name, name: display, createdAt, followers, publicRepos });
      if (!signal.aborted && Number.isSafeInteger(id) && typeof name === "string" && LOGIN.test(name)) publicUser = { id, login: name };
    } else if (operation === "authoredPullRequests") {
      body = shapePublicSearch(body);
    } else {
      body = shapeBody(operation, body, { search: true });
    }
    return { ok: true, status: response.status, body, link: response.headers.get("link"), remaining, via: "public" };
  } catch {
    return { ok: false, status: 0, error: "GitHub request did not complete." };
  }
}

async function browse(login) {
  const value = typeof login === "string" ? login.trim().replace(/^@/, "") : "";
  if (!LOGIN.test(value)) return { ok: false, error: "That does not look like a GitHub username." };
  let found;
  try {
    const response = await fetch(`${API}/users/${value}`, fetchOptions(AbortSignal.timeout(15000)));
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return { ok: false, status: 404, error: `GitHub has no account named @${value}.` };
      if (response.status === 403 || response.status === 429) return { ok: false, status: response.status, error: PUBLIC_LIMIT };
      return { ok: false, status: response.status, error: `GitHub returned HTTP ${response.status}.` };
    }
    found = await response.json();
  } catch {
    return { ok: false, status: 0, error: "Could not reach GitHub to look up that username." };
  }
  if (!Number.isSafeInteger(found?.id) || typeof found.login !== "string" || !LOGIN.test(found.login)) return { ok: false, status: 0, error: "Unexpected GitHub profile." };
  if (found.type !== "User") return { ok: false, status: 400, error: `@${found.login} is not a user account. The public view covers people's accounts.` };
  store.set(found.login);
  resetSession();
  publicUser = { id: found.id, login: found.login };
  return { ok: true, id: found.id, login: found.login };
}

const readingUrl = (id) => window.DeskPublicRules.readingUrl(id, window.DeskInsights?.READING);

// Opens before any await, so the click that asked still counts as the user's gesture.
function openPage(url, error) {
  if (!url) return Promise.resolve({ ok: false, status: 400, error });
  window.open(url, "_blank", "noopener,noreferrer");
  return Promise.resolve({ ok: true });
}

const refused = (error) => () => Promise.resolve({ ok: false, error });

const desk = {
  status: async () => ({ ok: true, signedIn: false, kind: null, tokens: { "fine-grained": null, classic: null }, publicLogin: store.get() }),
  signIn: refused(WEB_ONLY),
  signOut: async () => { store.clear(); resetSession(); return { ok: true }; },
  browse,
  removeToken: refused(WEB_ONLY),
  github: async (operation, args, slot) => {
    if (slot !== undefined) return { ok: false, status: 400, error: WEB_ONLY };
    const login = store.get();
    return login ? publicRead(operation, args, login, session.signal) : { ok: false, status: 401, error: "Enter a GitHub username first." };
  },
  openTokenPage: refused(WEB_ONLY),
  openReading: (id) => openPage(readingUrl(id), "Unknown reading link."),
  openGitHub: (repo, number) => openPage(githubPageUrl(repo, number), "Not a GitHub repository or number."),
  history: refused(NEEDS_TOKEN),
  clearHistory: refused(NEEDS_TOKEN),
  setHistory: refused(NEEDS_TOKEN),
  saveSnapshot: refused(NEEDS_TOKEN),
  notes: refused(NEEDS_TOKEN),
  saveNote: refused(NEEDS_TOKEN),
  deleteNote: refused(NEEDS_TOKEN),
  cards: refused(NEEDS_TOKEN),
  setCard: refused(NEEDS_TOKEN),
  setReviewFeedback: refused(NEEDS_TOKEN),
  eventArchive: refused(NEEDS_TOKEN),
  setEventArchive: refused(NEEDS_TOKEN),
};

Object.defineProperty(window, "desk", { value: Object.freeze(desk), writable: false, configurable: false });
})();
