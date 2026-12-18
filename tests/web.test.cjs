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

function loadWeb() {
  const window = { DeskInsights: { READING }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const context = { window, module: { exports: {} }, URL, AbortController, AbortSignal };
  vm.runInNewContext(fs.readFileSync(path.join(root, "web/desk-web.js"), "utf8"), context);
  return { rules: context.module.exports, desk: window.desk };
}

const main = loadMain();
const { rules: web, desk } = loadWeb();
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));

test("the web build allows exactly the public reads main.js allows", () => {
  const login = "Fixture";
  assert.equal(web.publicRequest("stargazers", { repo: "Fixture/app" }, login), null);
  const cases = [
    ["profile"], ["ownedRepos"], ["rateLimit"],
    ["events", { login: "fixture", page: 1 }], ["events", { login: "fixture", page: 3 }], ["events", { login: "fixture", page: 4 }],
    ["events", { login: "other", page: 1 }], ["events", { login: "fixture", page: "1" }],
    ["stargazers", { repo: "Fixture/app" }], ["stargazers", { repo: "other/app" }], ["stargazers", { repo: "fixture/.." }],
    ["stargazers", { repo: "fixture/app/x" }],
    ["authoredPullRequests", { login: "FIXTURE", page: 2 }], ["authoredPullRequests", { login: "other", page: 1 }],
    ["authoredPullRequests", { login: "fixture", page: 0 }],
    ["authoredPullRequests", { login: "fixture", page: 3, repo: "org/tool" }],
    ["authoredPullRequests", { login: "other", page: 1, repo: "org/tool" }],
    ["authoredPullRequests", { login: "fixture", page: 1, repo: "org/tool is:private" }],
    ["notifications"], ["conversations", { login: "fixture" }], ["year"], ["traffic", { repo: "fixture/app" }], ["unsupported"],
  ];
  for (const [operation, args] of cases) {
    assert.deepEqual(plain(web.publicRequest(operation, args, login)), plain(main.publicRequest(operation, args, login)), `${operation} ${JSON.stringify(args)}`);
  }
});

test("signed-in star dates omit user details and preserve missing dates", () => {
  const stars = JSON.stringify([{ starred_at: "2026-01-01T00:00:00Z", user: { login: "x" } }, {}, null]);
  assert.deepEqual(JSON.parse(main.shapeBody("stargazers", stars)), ["2026-01-01T00:00:00Z", null, null]);
});

test("the web build shapes public responses as main.js does", () => {
  const repos = JSON.stringify([
    { full_name: "fixture/app", private: false, fork: true, archived: false, stargazers_count: 3, forks_count: 1, pushed_at: "2026-01-01T00:00:00Z", owner: { login: "fixture" } },
    { full_name: "bad/../name" }, null,
  ]);
  const rate = JSON.stringify({ resources: { core: { limit: 60, remaining: 1, used: 59, reset: 9 }, search: { limit: 10, remaining: 9, used: 1, reset: 9 }, graphql: { limit: "x" } } });
  for (const [operation, body] of [["ownedRepos", repos], ["rateLimit", rate], ["events", "[1]"]]) {
    assert.equal(web.shapeBody(operation, body), main.shapeBody(operation, body, { search: true }), operation);
  }
  const search = JSON.stringify({ total_count: 3, incomplete_results: true, items: [
    { number: 1, title: "t", state: "open", repository_url: "https://api.github.com/repos/fixture/app", created_at: "c", pull_request: { merged_at: null }, user: { login: "fixture", type: "User" } },
    { number: 2, repository_url: "https://api.github.com/repos/fixture/app", pull_request: {} },
    { number: 3, repository_url: "https://evil.example/repos/fixture/app", pull_request: {} },
    { number: 4, repository_url: "https://api.github.com/repos/fixture/app" },
  ] });
  assert.equal(web.shapePublicSearch(search), main.shapePublicSearch(search));
  assert.throws(() => web.shapePublicSearch("{}"));
  const empty = (flag) => JSON.parse(web.shapePublicSearch(JSON.stringify({ items: [], total_count: 0, incomplete_results: flag })));
  assert.equal(empty(undefined).incomplete, true);
  assert.equal(empty(false).incomplete, false);
});

test("the web build opens the same links main.js opens", () => {
  for (const id of [...Object.keys(READING), "unknown", "__proto__", 1]) {
    assert.equal(web.readingUrl(id), main.readingUrl(id), String(id));
  }
  for (const [repo, number] of [["fixture/app", null], ["fixture/app", 7], ["fixture/app", 0], ["fixture/..", null], ["a/b/c", 1], ["javascript:x/y", null], [1, null], ["fixture/app", 2 ** 31]]) {
    assert.equal(web.githubPageUrl(repo, number), main.githubPageUrl(repo, number), `${repo} ${number}`);
  }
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

test("only a literal repository can narrow authored searches in public and signed-in views", () => {
  const args = { login: "fixture", page: 1, repo: "org/tool" };
  const publicSearch = (repo) => web.publicRequest("authoredPullRequests", { ...args, repo }, "fixture");
  const signedSearch = (repo) => main.githubRequest("authoredPullRequests", { ...args, repo });
  const query = new URL(publicSearch(args.repo).route, "https://api.github.com").searchParams.get("q");
  assert.match(query, /^author:fixture is:pr is:public created:>=\d{4}-\d{2}-\d{2} repo:org\/tool$/);
  assert.match(signedSearch(args.repo).body.variables.q, /^author:fixture is:pr created:>=\d{4}-\d{2}-\d{2} repo:org\/tool sort:created-desc$/);
  for (const repo of ["org/tool is:private", "org/tool\n", "org/..", "org/tool/more", "a/b?x", "", false, null, ["a/b"]]) {
    assert.equal(publicSearch(repo), null);
    assert.equal(signedSearch(repo), null);
  }
});
