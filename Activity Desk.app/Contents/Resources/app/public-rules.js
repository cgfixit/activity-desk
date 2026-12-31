// The rules for reading GitHub without a token, and for the links that may be opened. main.js requires
// this file and the GitHub Pages build loads it before web/desk-web.js, so each rule is written once.
(() => {
"use strict";

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
// Pull requests the user authored in a recent window, found by search instead of the Events feed.
const AUTHORED_DAYS = 90;
const RATE_RESOURCES = ["core", "graphql"];
const READING_HOSTS = new Set(["docs.github.com", "github.com", "google.github.io", "chaoss.community", "doi.org", "dora.dev", "code.claude.com"]);
const PUBLIC_LIMIT = "GitHub's hourly limit for requests without a token was reached. Try again later, or sign in with a token.";

function validRepo(value) {
  if (typeof value !== "string") return false;
  const [owner, repo, extra] = value.split("/");
  // Names made only of dots would turn into path segments that leave /repos/{owner}/{repo}.
  return extra === undefined && [owner, repo].every((part) => part && REPO_NAME.test(part) && !/^\.+$/.test(part));
}

// The reads the public view may make, each for the saved username only.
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
    // Public pull requests the username opened in the authored window, by GitHub's issue search. Search has
    // its own limit without a token, 10 requests a minute, apart from the 60 an hour for other reads.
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

// A public search page reduced to what a pull request record needs. Search returns no reviews, sizes,
// branches, or commits, so the window marks those unknown rather than zero.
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

function shapeBody(operation, body, { search = false } = {}) {
  if (operation === "ownedRepos") {
    const repos = JSON.parse(body);
    return JSON.stringify((Array.isArray(repos) ? repos : []).filter((r) => validRepo(r?.full_name)).map((r) => ({
      full_name: r.full_name, private: Boolean(r.private), fork: Boolean(r.fork), archived: Boolean(r.archived),
      stargazers_count: r.stargazers_count, forks_count: r.forks_count, pushed_at: r.pushed_at,
    })));
  }
  if (operation === "rateLimit") {
    const resources = JSON.parse(body)?.resources || {};
    const kept = {};
    for (const name of search ? [...RATE_RESOURCES, "search"] : RATE_RESOURCES) {
      const r = resources[name];
      if (r && [r.limit, r.remaining, r.used, r.reset].every(Number.isFinite)) {
        kept[name] = { limit: r.limit, remaining: r.remaining, used: r.used, reset: r.reset };
      }
    }
    return JSON.stringify({ resources: kept });
  }
  return body;
}

// Catalogued ids on allowlisted HTTPS hosts only.
function readingUrl(id, reading) {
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

// A repository, or an issue or pull request in it, on github.com. The window sends only a repository
// name and an optional number; the URL is built here, on github.com only, and nothing else is accepted.
// /issues/<n> also reaches a pull request: GitHub redirects it.
function githubPageUrl(repo, number) {
  if (typeof repo !== "string") return null;
  const [owner, name, extra] = repo.split("/");
  if (extra !== undefined || !REPO_NAME.test(owner || "") || !REPO_NAME.test(name || "") ||
      [owner, name].some((part) => part === "." || part === "..")) return null;
  if (number !== null && number !== undefined && !(Number.isInteger(number) && number >= 1 && number <= 2147483647)) return null;
  const url = new URL(`https://github.com/${owner}/${name}${number ? `/issues/${number}` : ""}`);
  return url.hostname === "github.com" && url.protocol === "https:" ? url.href : null;
}

const api = { REPO_NAME, AUTHORED_DAYS, RATE_RESOURCES, READING_HOSTS, PUBLIC_LIMIT, validRepo, publicRequest, shapePublicSearch, shapeBody, readingUrl, githubPageUrl };
if (typeof module !== "undefined" && module.exports) module.exports = api;
if (typeof window !== "undefined") window.DeskPublicRules = api;
})();
