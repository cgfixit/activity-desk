// The GitHub Pages build answers reads in the browser with web/desk-web.js. These checks hold its
// public allowlist, response shaping, and link rules to the ones in main.js, so the two cannot drift.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const payload = path.join(root, "Activity Desk.app/Contents/Resources/app");
const { READING } = require(path.join(payload, "insights.js"));

function loadMain() {
  const noop = () => {};
  const electron = {
    app: { getPath: () => "/nonexistent", requestSingleInstanceLock: () => true, whenReady: () => new Promise(noop), on: noop, quit: noop },
    BrowserWindow: class {}, ipcMain: { handle: noop }, shell: {}, safeStorage: {}, Tray: class {}, Menu: {}, nativeImage: {},
  };
  const context = { __dirname: payload, require: (name) => (name === "electron" ? electron : require(name)), process, AbortController, AbortSignal, setTimeout, clearTimeout, URL };
  vm.runInNewContext(fs.readFileSync(path.join(payload, "main.js"), "utf8"), context);
  return context;
}

const rules = require(path.join(payload, "public-rules.js"));

// The page loads the shared rules and then the bridge, as build-web.mjs orders them.
function loadWeb(fetch, saved = null) {
  const window = { DeskInsights: { READING }, localStorage: { getItem: () => saved, setItem() {}, removeItem() {} }, open: () => ({}) };
  const context = { window, fetch, URL, AbortController, AbortSignal };
  for (const file of [path.join(payload, "public-rules.js"), path.join(root, "web/desk-web.js")]) vm.runInNewContext(fs.readFileSync(file, "utf8"), context);
  return window.desk;
}

const main = loadMain();
const desk = loadWeb();
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));

test("the public rules allow only the saved username's public reads, links and response fields", async () => {
  const login = "Fixture";
  assert.deepEqual(rules.publicRequest("events", { login: "fixture", page: 3 }, login), { route: "/users/Fixture/events/public?per_page=100&page=3" });
  for (const [operation, args] of [["stargazers", { repo: "Fixture/app" }], ["events", { login: "other", page: 1 }], ["events", { login: "fixture", page: 4 }],
    ["events", { login: "fixture", page: "1" }], ["authoredPullRequests", { login: "other", page: 1 }]]) {
    assert.equal(rules.publicRequest(operation, args, login), null, `${operation} ${JSON.stringify(args)}`);
  }
  assert.equal(rules.readingUrl("__proto__", READING), null);
  assert.equal(rules.githubPageUrl("fixture/app", 7), "https://github.com/fixture/app/issues/7");
  for (const repo of ["fixture/..", "a/b/c", "javascript:x/y", 1]) assert.equal(rules.githubPageUrl(repo, 1), null, String(repo));
  const empty = (flag) => JSON.parse(rules.shapePublicSearch(JSON.stringify({ items: [], total_count: 0, incomplete_results: flag })));
  assert.deepEqual([empty(undefined).incomplete, empty(false).incomplete], [true, false]);
  assert.throws(() => rules.shapePublicSearch("{}"));
  // The web view keeps the search limit, which its pull request search spends.
  const bucket = { limit: 10, remaining: 9, used: 1, reset: 1 };
  const web = loadWeb(async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ resources: { search: bucket } }) }), "Fixture");
  assert.deepEqual(JSON.parse((await web.github("rateLimit")).body), { resources: { search: bucket } });
  assert.equal((await web.openGitHub("fixture/app", 7)).ok, true);
  assert.equal((await web.openReading(Object.keys(READING)[0])).ok, true);
});

test("main.js keeps the private shaping beside the shared rules", () => {
  const stars = JSON.stringify([{ starred_at: "2026-01-01T00:00:00Z", user: { login: "someone" } }, { user: {} }, null]);
  assert.deepEqual(JSON.parse(main.shapeBody("stargazers", stars)), ["2026-01-01T00:00:00Z", null, null]);
  const repos = JSON.stringify([{ full_name: "fixture/app", secret: 1 }, { full_name: "fixture/.." }]);
  assert.deepEqual(JSON.parse(main.shapeBody("ownedRepos", repos)).map((r) => [r.full_name, r.secret]), [["fixture/app", undefined]]);
});

test("the web bridge has the preload bridge's methods and refuses token work", async () => {
  const preload = fs.readFileSync(path.join(payload, "preload.js"), "utf8");
  const names = [...preload.matchAll(/^\s{2}(\w+): \(/gm)].map((m) => m[1]).sort();
  assert.ok(names.length > 10);
  assert.deepEqual(Object.keys(desk).sort(), names);
  assert.ok(Object.isFrozen(desk));
  for (const name of ["signIn", "removeToken", "openTokenPage", "notes", "cards", "setReviewFeedback", "history", "eventArchive", "saveNote"]) {
    assert.equal((await desk[name]("x")).ok, false, name);
  }
  assert.equal((await desk.github("profile", undefined, "classic")).status, 400);
  assert.equal((await desk.github("profile")).status, 401);
});

test("the web public view accepts a managed-enterprise username and still rejects invalid names", async () => {
  const web = loadWeb(async (url) => {
    const found = String(url).endsWith("/users/mona_acme") ? { id: 9, login: "mona_acme" }
      : String(url).endsWith("/users/mona-cat_octo") ? { id: 10, login: "mona-cat_octo" }
      : String(url).endsWith("/users/octo_admin") ? { id: 11, login: "octo_admin" }
      : null;
    if (found) {
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ...found, type: "User" }) };
    }
    return { ok: false, status: 404, headers: { get: () => null }, body: { cancel: async () => {} } };
  });
  assert.deepEqual(plain(await web.browse("mona_acme")), { ok: true, id: 9, login: "mona_acme" });
  assert.deepEqual(plain(await web.browse("mona-cat_octo")), { ok: true, id: 10, login: "mona-cat_octo" });
  assert.deepEqual(plain(await web.browse("octo_admin")), { ok: true, id: 11, login: "octo_admin" });
  for (const name of ["../foo", "bad space", "", "foo/bar", "-mona", "mona-", "_mona", "mona_"]) {
    assert.match((await web.browse(name)).error, /does not look like/, name);
  }
});

test("only a literal repository can narrow authored searches in public and signed-in views", () => {
  const args = { login: "fixture", page: 1, repo: "org/tool" };
  const publicSearch = (repo) => rules.publicRequest("authoredPullRequests", { ...args, repo }, "fixture");
  const signedSearch = (repo) => main.githubRequest("authoredPullRequests", { ...args, repo });
  const query = new URL(publicSearch(args.repo).route, "https://api.github.com").searchParams.get("q");
  assert.match(query, /^author:fixture is:pr is:public created:>=\d{4}-\d{2}-\d{2} repo:org\/tool$/);
  assert.match(signedSearch(args.repo).body.variables.q, /^author:fixture is:pr created:>=\d{4}-\d{2}-\d{2} repo:org\/tool sort:created-desc$/);
  for (const repo of ["org/tool is:private", "org/tool\n", "org/..", "org/tool/more", "a/b?x", "", false, null, ["a/b"]]) {
    assert.equal(publicSearch(repo), null);
    assert.equal(signedSearch(repo), null);
  }
});
