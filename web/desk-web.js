// The browser stand-in for preload.js in the GitHub Pages build. It serves the public view only: reads
// for one saved username, with no credential, limited to the same allowlist as publicRequest() in
// main.js. Everything that needs a token, or saved data a username cannot prove the right to open,
// answers the way the desktop app answers in its public view. tests/web.test.cjs keeps the two in step.
(() => {
"use strict";

const API = "https://api.github.com";
const LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const AUTHORED_DAYS = 90;
const RATE_RESOURCES = ["core", "graphql"];
const READING_HOSTS = new Set(["docs.github.com", "github.com", "google.github.io", "chaoss.community", "doi.org", "dora.dev", "code.claude.com"]);
const LOGIN_KEY = "desk.web.publicLogin";
const WEB_ONLY = "The web version shows public activity only. Use the Activity Desk app on a Mac to sign in with a token.";
const PUBLIC_LIMIT = "GitHub's hourly limit for requests without a token was reached. Try again later, or sign in with a token.";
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

function validRepo(value) {
  if (typeof value !== "string") return false;
  const [owner, repo, extra] = value.split("/");
  return extra === undefined && [owner, repo].every((part) => part && REPO_NAME.test(part) && !/^\.+$/.test(part));
}

// The reads the public view may make, each for the saved username only. Mirrors publicRequest() in main.js.
function publicRequest(operation, args, login) {
  const mine = (value) => typeof value === "string" && value.toLowerCase() === login.toLowerCase();
  switch (operation) {
    case "profile": return { route: `/users/${login}` };
    case "events": {
      const { login: asked, page } = args || {};
      if (mine(asked) && Number.isInteger(page) && page >= 1 && page <= 3) return { route: `/users/${login}/events/public?per_page=100&page=${page}` };
      break;
    }
    case "ownedRepos": return { route: `/users/${login}/repos?type=owner&sort=pushed&per_page=100` };
    case "stargazers": {
      if (!validRepo(args?.repo) || !mine(args.repo.split("/")[0])) break;
      return { route: `/repos/${args.repo}/stargazers?per_page=100`, accept: "application/vnd.github.star+json" };
    }
    case "authoredPullRequests": {
      const { login: asked, page, repo } = args || {};
      if (!mine(asked) || !Number.isInteger(page) || page < 1 || page > 3 || (repo !== undefined && !validRepo(repo))) break;
      const since = new Date(Date.now() - AUTHORED_DAYS * 864e5).toISOString().slice(0, 10);
      const q = encodeURIComponent(`author:${login} is:pr is:public created:>=${since}${repo ? ` repo:${repo}` : ""}`);
      return { route: `/search/issues?q=${q}&sort=created&order=desc&per_page=100&page=${page}` };
    }
    case "rateLimit": return { route: "/rate_limit" };
  }
  return null;
}

// Mirrors shapePublicSearch() in main.js.
function shapePublicSearch(body) {
  const data = JSON.parse(body);
  if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.total_count) || data.total_count < 0) {
    throw new Error("Invalid public search response.");
  }
  const repoOf = (url) => {
    const match = typeof url === "string" ? /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/.exec(url) : null;
    return match && validRepo(match[1]) ? match[1] : null;
  };
  const items = data.items.filter((i) => i?.pull_request && Number.isSafeInteger(i.number) && i.number > 0 && repoOf(i.repository_url)
    && typeof i.title === "string" && (i.state === "open" || (i.state === "closed" && (i.pull_request.merged_at === null
      || Number.isFinite(Date.parse(i.pull_request.merged_at)))))).map((i) => ({
    repo: repoOf(i.repository_url), number: i.number, title: i.title, state: i.state,
    draft: Boolean(i.draft), createdAt: i.created_at, closedAt: i.closed_at || null, mergedAt: i.pull_request.merged_at || null,
    author: typeof i.user?.login === "string" ? i.user.login : null, authorType: typeof i.user?.type === "string" ? i.user.type : null,
  }));
  return JSON.stringify({ total: data.total_count, incomplete: data.incomplete_results !== false, dropped: data.items.length - items.length, items });
}

// The public operations of shapeBody() in main.js, with the search limit kept.
function shapeBody(operation, body) {
  if (operation === "ownedRepos") {
    const repos = JSON.parse(body);
    return JSON.stringify((Array.isArray(repos) ? repos : []).filter((r) => validRepo(r?.full_name)).map((r) => ({
      full_name: r.full_name, private: Boolean(r.private), fork: Boolean(r.fork), archived: Boolean(r.archived),
      stargazers_count: r.stargazers_count, forks_count: r.forks_count, pushed_at: r.pushed_at,
    })));
  }
  if (operation === "stargazers") {
    const stars = JSON.parse(body);
    return JSON.stringify((Array.isArray(stars) ? stars : []).map((s) => s?.starred_at).filter((t) => typeof t === "string"));
  }
  if (operation === "rateLimit") {
    const resources = JSON.parse(body)?.resources || {};
    const kept = {};
    for (const name of [...RATE_RESOURCES, "search"]) {
      const r = resources[name];
      if (r && [r.limit, r.remaining, r.used, r.reset].every(Number.isFinite)) {
        kept[name] = { limit: r.limit, remaining: r.remaining, used: r.used, reset: r.reset };
      }
    }
    return JSON.stringify({ resources: kept });
  }
  return body;
}

// Only an Accept header goes with a read, so the browser sends a simple cross-origin request with no
// preflight and no credential. GitHub serves its current REST version when none is named.
const fetchOptions = (accept, signal) => ({
  headers: { Accept: accept || "application/vnd.github+json" },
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
    const response = await fetch(API + request.route, fetchOptions(request.accept, AbortSignal.any([signal, AbortSignal.timeout(30000)])));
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
      body = shapeBody(operation, body);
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
    const response = await fetch(`${API}/users/${value}`, fetchOptions(null, AbortSignal.timeout(15000)));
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

// Mirrors readingUrl() in main.js: catalogued ids on allowlisted HTTPS hosts only.
function readingUrl(id) {
  const reading = window.DeskInsights?.READING;
  if (typeof id !== "string" || !reading || !Object.hasOwn(reading, id)) return null;
  let url;
  try {
    url = new URL(reading[id].url);
  } catch {
    return null;
  }
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.port;
  return plain && READING_HOSTS.has(url.hostname) ? url.href : null;
}

// Mirrors githubPageUrl() in main.js: built here from a validated repository name and number.
function githubPageUrl(repo, number) {
  if (typeof repo !== "string") return null;
  const [owner, name, extra] = repo.split("/");
  if (extra !== undefined || !REPO_NAME.test(owner || "") || !REPO_NAME.test(name || "") ||
      [owner, name].some((part) => part === "." || part === "..")) return null;
  if (number !== null && number !== undefined && !(Number.isInteger(number) && number >= 1 && number <= 2147483647)) return null;
  const url = new URL(`https://github.com/${owner}/${name}${number ? `/issues/${number}` : ""}`);
  return url.hostname === "github.com" && url.protocol === "https:" ? url.href : null;
}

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
// The Node parity check reads the rules from here; the page itself never uses this.
if (typeof module !== "undefined" && module.exports) module.exports = { publicRequest, shapePublicSearch, shapeBody, readingUrl, githubPageUrl, validRepo };
})();
