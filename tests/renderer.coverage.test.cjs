const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const app = path.resolve(__dirname, "../Activity Desk.app/Contents/Resources/app");
const insights = require(path.join(app, "insights.js"));

function element() {
  const listeners = new Map();
  return new Proxy({
    disabled: false,
    hidden: false,
    textContent: "",
    innerHTML: "",
    className: "",
    value: "",
    checked: false,
    dataset: {},
    style: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
      return true;
    },
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "querySelectorAll") return () => [];
      if (prop === "querySelector" || prop === "closest") return () => null;
      if (typeof prop === "string") return () => {};
      return undefined;
    },
  });
}

function loadRenderer(bridge = {}) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const window = {
    addEventListener() {},
    removeEventListener() {},
    desk: { status: async () => ({ ok: true, signedIn: false }), ...bridge },
  };
  const context = {
    window,
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
    DESK_TEST: {},
    URL, // a suggestion card names the host of each source it cites
    setTimeout,
    clearTimeout,
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of ["insights.js", "notes.js", "renderer.js"]) {
    vm.runInContext(fs.readFileSync(path.join(app, file), "utf8"), context, { filename: file });
  }
  context.DESK_TEST.element = (id) => document.getElementById(id);
  return context.DESK_TEST;
}

test("public Footprint needs just the repository list and paginated star dates stay unknown when signed in", async () => {
  const calls = [];
  const desk = loadRenderer({
    github: async (op) => {
      calls.push(op);
      const data = op === "ownedRepos" ? [{ full_name: "me/a", stargazers_count: 1, forks_count: 0 }]
        : op === "stargazers" ? ["2026-01-02T12:00:00Z"] : {};
      return { ok: true, body: JSON.stringify(data), link: op === "stargazers" ? '<next>; rel="next"' : "" };
    },
    history: async () => { calls.push("history"); return { ok: true }; },
  });
  desk.setState({ public: true });
  const { fp, saved } = await desk.footprint();
  assert.deepEqual(calls, ["ownedRepos"]);
  assert.equal(saved, null);
  assert.equal(fp.repos[0].stargazers_count, 1);
  assert.equal(fp.stars["me/a"], undefined);
  desk.setState({ public: false });
  const signed = await desk.footprint();
  assert.ok(calls.includes("stargazers"));
  assert.equal(signed.fp.stars["me/a"], undefined);
  assert.equal(signed.fp.issues.length, 1);
});

test("a narrowed token shows 0 live private events, the saved count, and the access tip", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const event = (id, isPublic) => ({
    id, public: isPublic, type: "PushEvent", created_at: "2026-03-01T12:00:00Z", repo: { name: "me/app" },
  });
  const saved = [event("10", false), event("11", false)];
  const live = event("12", true);
  const events = [...saved, live];
  const archive = {
    ok: true,
    level: "standard",
    count: events.length,
    current: { from: Date.parse("2026-02-01T00:00:00Z"), to: Date.parse("2026-03-01T12:00:00Z"), events },
    earlier: [],
    limits: { events: 3000, days: 180, bytes: 4e6 },
    levels: { extended: { events: 15000, days: 1095, bytes: 20e6 } },
    bytes: 1200,
  };
  desk.setState({
    public: false,
    tokens: { "fine-grained": "fine-grained" },
    events,
    liveEventIds: [live.id],
    eventArchive: archive,
    errors: {},
  });
  const view = desk.narrowedView();
  assert.deepEqual([view.ev.livePrivate, view.ev.savedPrivate], [0, 2]);
  assert.equal(view.access.tip, true);
  assert.equal(view.access.tipTitle, "No private events are visible");
  assert.match(view.access.detail, /0 private events in this refresh/);
  assert.match(view.access.detail, /2 private events are saved from earlier reads/);
  assert.equal(view.tips.some((tip) => tip.title === "No private events are visible"), true);

  const note = desk.archiveNote(archive, { events: [live] }, events);
  assert.match(note, /recorded feed window/);
  assert.doesNotMatch(note, /read back to/);
  assert.match(view.card, /Recorded feed window/);
  assert.doesNotMatch(view.card, /Read without a gap/);
  assert.match(view.card, /Events outside that visibility/);
});

test("public search records in Stream show no size or review tags, since search returns neither", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const I = require(path.join(app, "insights.js"));
  // A merged pull request as the public search shapes it: no size, no review count.
  const pr = I.normalizeSearchPullRequest({ repo: "me/app", number: 7, title: "Add thing", state: "closed", createdAt: "2026-11-20T00:00:00Z",
    mergedAt: "2026-11-21T00:00:00Z", closedAt: "2026-11-21T00:00:00Z", author: "me", authorType: "User" });
  assert.deepEqual([pr.reviews, pr.additions], [null, null]);
  const event = { id: "1", type: "PullRequestEvent", public: true, created_at: "2026-11-21T00:00:00Z", repo: { name: "me/app" },
    payload: { action: "closed", number: 7, pull_request: { number: 7 } } };
  desk.setState({ public: true, user: { login: "me", id: 1 }, events: [event], liveEventIds: ["1"], prInfo: { [I.prKey("me/app", 7)]: pr }, errors: {} });
  const html = desk.streamHtml();
  assert.match(html, /tag merged/);
  assert.doesNotMatch(html, /no review/);
  assert.doesNotMatch(html, /\+—/);
});

test("public search merges are not drawn as reviewed, empty, or non-agent", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const H = 36e5;
  const now = Date.parse("2026-11-20T12:00:00Z");
  const iso = (t) => new Date(t).toISOString();
  const item = (number, daysAgo, hours) => ({
    repo: "me/r", number, title: `Change ${number}`, state: "closed", draft: false, author: "me", authorType: "User",
    createdAt: iso(now - daysAgo * 24 * H), closedAt: iso(now - daysAgo * 24 * H + hours * H),
    mergedAt: iso(now - daysAgo * 24 * H + hours * H),
  });
  const info = Object.fromEntries(Array.from({ length: 8 }, (_, i) => item(i + 1, 60 - i * 5, 5 + i * 4))
    .map(insights.normalizeSearchPullRequest).map((pr) => [insights.prKey(pr.repo, pr.number), pr]));
  desk.setState({
    public: true,
    user: { id: 1, login: "me" },
    prInfo: info,
    refreshedAt: new Date(now),
    errors: {},
    events: [],
    liveEventIds: [],
    tokens: {},
    prLookup: {
      authored: { loaded: 8, total: 8, capped: false, partial: false, days: 90, public: true },
      referenced: { total: 0, covered: 0, asked: 0, found: 0 },
      commits: null,
    },
  });
  const html = desk.patternsHtml();
  const table = html.slice(html.indexOf("<h4>Merge patterns</h4>"), html.indexOf("<h4>Trajectory</h4>"));
  assert.match(table, /Branch unknown/);
  assert.doesNotMatch(table, /Other PRs/);
  assert.doesNotMatch(table, /0 \/ 8/);
  assert.match(table, /Branch unknown<\/th><td>8<\/td><td>19 h<\/td><td>26 h<\/td><td>—<\/td><td>—<\/td>/);
  assert.match(table, /Size against time to merge needs a token/);
  assert.match(table, /blank cell is unknown, not zero/);
  assert.doesNotMatch(table, /8 are loaded/);
});

test("Patterns shows agent work with the token that supplied it, and says a token is needed in the public view", async () => {
  const now = "2026-12-01T12:00:00Z";
  const at = (days, hours = 0) => new Date(Date.parse(now) - days * 864e5 + hours * 36e5).toISOString();
  const pr = (n, branch, ai) => [insights.prKey("me/app", n), {
    repo: "me/app", number: n, title: `Change ${n}`, author: "me", headRef: branch, createdAt: at(40 - n), state: "MERGED", merged: true,
    mergedAt: at(40 - n, 30), closedAt: at(40 - n, 30), mergedBy: "me", additions: 10, deletions: 2, reviews: ai ? 1 : 0,
    reviewList: ai ? [{ login: ai, at: at(40 - n, 1), state: "commented", bot: true }] : [], readyAt: null, requests: [], lastCommitAt: at(40 - n, 2),
  }];
  const info = Object.fromEntries([pr(1, "claude/a", "copilot-pull-request-reviewer"), pr(2, "claude/b"), pr(3, "codex/c", "chatgpt-codex-connector"), pr(4, "codex/d"), pr(5, "main-work")]);
  const state = (patch) => ({
    user: { id: 1, login: "me" }, refreshedAt: new Date(now), errors: {}, events: [], liveEventIds: [], cards: {}, prInfo: info,
    prLookup: { authored: { loaded: 5, total: 5, capped: false, partial: false, days: 90 }, referenced: { total: 0, covered: 0, asked: 0, found: 0 }, commits: null },
    ...patch,
  });
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState(state({ public: false, tokens: { "fine-grained": "fine-grained", classic: "classic" }, tokenUse: { authored: { "fine-grained": 0, classic: 2 } } }));
  const html = desk.patternsHtml();
  const card = html.slice(html.indexOf("<h4>Agent work</h4>"), html.indexOf("<h4>Merge patterns</h4>"));
  assert.match(card, /<th scope="row">Claude<\/th><td>2<\/td><td>2<\/td>/);
  assert.match(card, /<th scope="row">Your own branches<\/th>/);
  assert.match(card, /You are the only person reviewing/);
  assert.match(card, /\(Codex 1, Copilot 1\)/, "ties are named alphabetically");
  assert.match(card, /2 pull requests came only from the classic token/);

  const pub = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const searched = Object.fromEntries(Object.entries(info).map(([k, p]) => [k, { ...p, headRef: null, reviews: null, reviewList: null, lastCommitAt: null }]));
  pub.setState(state({ public: true, tokens: {}, tokenUse: null, prInfo: searched }));
  const pubHtml = pub.patternsHtml();
  assert.match(pubHtml.slice(pubHtml.indexOf("<h4>Agent work</h4>")), /^<h4>Agent work<\/h4><span class="src">Pull requests you opened<\/span><p class="note">Needs a token\./);
});

const searchNode = (number, repo = "org/tool") => ({
  __typename: "PullRequest", repository: { nameWithOwner: repo }, author: { login: "me" }, number,
  state: "OPEN", merged: false, title: "Add coverage", createdAt: "2026-06-03T12:00:00Z", reviews: { totalCount: 0, nodes: [] },
});
const searchResult = (nodes, fields = {}) => ({
  ok: true, body: JSON.stringify({ data: { search: { nodes, issueCount: nodes.length, pageInfo: { hasNextPage: false }, ...fields } } }),
});

test("a lost search page, count or token cannot replace a weekly snapshot, even if the joined totals agree", async () => {
  let answer;
  let saved = 0;
  const desk = loadRenderer({ github: (...args) => answer(...args), saveSnapshot: async () => { saved++; return { ok: true }; } });
  desk.setState({ user: { login: "me" }, savedHistory: { enabled: true }, refreshedAt: new Date("2026-06-04T12:00:00Z") });
  const one = searchNode(1);
  for (const [why, response] of [
    ["missing count", searchResult([one], { issueCount: null })],
    ["missing page info", searchResult([one], { pageInfo: null })],
    ["lost cursor", searchResult([one], { pageInfo: { hasNextPage: true } })],
    ["duplicate", searchResult([one, one], { issueCount: 1 })],
    ["larger count", searchResult([one], { issueCount: 2 })],
    ["smaller count", searchResult([one], { issueCount: 0 })],
    ["wrong author", searchResult([{ ...one, author: { login: "other" } }])],
  ]) {
    answer = () => response;
    await desk.snapshot(await desk.search());
    assert.equal(saved, 0, why);
  }
  desk.setState({ tokens: { classic: {}, "fine-grained": {} } });
  for (const other of [{ ok: false, status: 403 }, searchResult([searchNode(2)], { issueCount: 2 })]) {
    answer = (operation, args, slot) => slot === "classic" ? other : searchResult([one]);
    const load = await desk.search();
    assert.equal(load.loaded, load.total);
    await desk.snapshot(load);
    assert.equal(saved, 0);
  }
  answer = () => searchResult([]);
  await desk.snapshot(await desk.search());
  assert.equal(saved, 1, "a complete zero is valid");
});

test("repository searches stay inside the signed-in author and repository on every page", async () => {
  const calls = [];
  const desk = loadRenderer({ github: (operation, args) => {
    calls.push(args);
    return args.after ? searchResult([searchNode(2), searchNode(3, "org/other")], { issueCount: 3 })
      : searchResult([searchNode(1)], { issueCount: 3, pageInfo: { hasNextPage: true, endCursor: "second" } });
  } });
  desk.setState({ user: { login: "ME" } });
  const load = await desk.search("org/Tool");
  assert.deepEqual(calls.map((a) => [a.repo, a.after]), [["org/Tool", undefined], ["org/Tool", "second"]]);
  assert.deepEqual(Object.keys(load.info), ["org/tool#1", "org/tool#2"]);
  assert.equal(load.partial, true);
});

test("public repository reads stop at three pages and disclose unusable rows and interrupted searches", async () => {
  const calls = [];
  let failAt;
  const desk = loadRenderer({ github: (op, args) => {
    calls.push([args.login, args.repo, args.page]);
    if (args.page === failAt) return { ok: false, status: 429 };
    const items = Array.from({ length: 100 }, (_, i) => ({
      repo: "org/tool", author: "me", number: (args.page - 1) * 100 + i + 1, title: "Sample", state: "open", createdAt: "2026-06-01T12:00:00Z",
    }));
    if (args.page === 2) items[0].repo = "org/other";
    return { ok: true, body: JSON.stringify({ total: 401, items, dropped: 0, incomplete: false }) };
  } });
  desk.setState({ public: true, user: { login: "me" } });
  const first = await desk.search("org/tool");
  assert.deepEqual(calls, [1, 2, 3].map((page) => ["me", "org/tool", page]));
  assert.deepEqual([first.loaded, first.total, first.capped, first.partial], [299, 401, true, true]);
  failAt = 2;
  const next = await desk.search("org/tool");
  assert.match(next.issue, /10 searches a minute/);
  assert.equal(next.loaded, 100);
  assert.equal(insights.completePullRequestSearch(next), false);
});

test("Suggestions compares direct and filtered medians without mutating account data or accepting a stale read", async () => {
  const pr = (number, seconds) => ({
    repo: "org/tool", author: "me", number, title: "Synthetic", state: "closed",
    createdAt: "2026-06-01T12:00:00Z", mergedAt: new Date(Date.parse("2026-06-01T12:00:00Z") + seconds * 1000).toISOString(),
  });
  const subset = [pr(1, 360), pr(2, 420), pr(3, 510)];
  const info = Object.fromEntries(subset.map((p) => [insights.prKey(p.repo, p.number), insights.normalizeSearchPullRequest(p)]));
  const authored = { info, loaded: 3, total: 50, days: 90, capped: true };
  const all = [...subset, pr(4, 75), pr(5, 96)];
  const result = { ok: true, via: "public", body: JSON.stringify({ total: all.length, items: all }) };
  let answer = () => result;
  const desk = loadRenderer({ github: () => answer() });
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState({ public: true, user: { login: "me" }, refreshedAt: new Date("2026-06-05T12:00:00Z"),
    suggestScope: "org/tool", prInfo: info, prLookup: { authored }, ledger: { authoredPullRequests: 3 } });
  assert.match(desk.suggestionsHtml(), /Account filter.*3 of 50 \(capped\)/);
  assert.match(desk.suggestionsHtml(), /This filter may miss work/);
  assert.doesNotMatch(desk.suggestionsHtml(), /id="suggestion-unstick-open-prs"/);
  assert.match(desk.suggestionsHtml(), /Move the pull requests that wait on you[\s\S]{0,300}Needs a token\. Review verdicts/);
  await desk.searchRepository("org/tool");
  const direct = desk.suggestionsHtml();
  assert.match(direct, /From account search.*3 opened · 3 merged · 7m 00s/);
  assert.match(direct, /From repository search.*5 opened · 5 merged · 6m 00s/);
  assert.equal(desk.getState().prLookup.authored, authored);
  assert.equal(desk.getState().ledger.authoredPullRequests, 3);
  assert.match(direct, /Repository searches used 1 Search request/);
  assert.deepEqual(Object.keys(desk.getState().prInfo), ["org/tool#1", "org/tool#2", "org/tool#3"]);
  answer = () => ({ ok: false, status: 429, via: "public" });
  await desk.searchRepository("org/tool");
  assert.match(desk.suggestionsHtml(), /10 searches a minute/);
  assert.match(desk.suggestionsHtml(), /Repository searches used 2 Search requests/);
  assert.match(desk.suggestionsHtml(), /5 opened · 5 merged/);
  answer = () => ({ ok: true, body: JSON.stringify({ total: 2, items: [] }) });
  await desk.searchRepository("org/tool");
  assert.match(desk.suggestionsHtml(), /Keeping the previous repository result/);
  const pending = Promise.withResolvers();
  answer = () => pending.promise;
  const read = desk.searchRepository("org/tool");
  desk.setState({ suggestScope: "", repoSample: null });
  pending.resolve(result);
  await read;
  assert.equal(desk.getState().repoSample, null);
  assert.doesNotMatch(desk.suggestionsHtml(), /From repository search/);
});

test("repository searches keep trial comparisons separate from the account filter", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const repo = "org/tool";
  const at = new Date("2026-06-08T00:00:00Z");
  const load = (count, hours) => ({
    info: Object.fromEntries(Array.from({ length: count }, (_, i) => [insights.prKey(repo, i + 1), {
      number: i + 1, title: "Synthetic", repo, author: "me", merged: true, state: "MERGED", createdAt: "2026-06-01T00:00:00Z",
      mergedAt: new Date(Date.parse("2026-06-01") + (i < 6 ? 8 : hours) * 36e5).toISOString(),
    }])), loaded: count, total: 13, capped: count < 13, days: 90,
  });
  const authored = load(6, 8);
  const saved = { state: "trying", at: "2026-06-02T00:00:00Z", metric: { label: "Median time to merge", unit: "hours", value: 8 } };
  const key = "limit-open-work@org/tool";
  desk.setState({ user: { login: "me", id: 1 }, refreshedAt: at, suggestScope: repo,
    prInfo: authored.info, prLookup: { authored }, cards: { [key]: saved } });
  assert.match(desk.suggestionsHtml(), /8.0 h → <strong>8.0 h/);
  desk.setState({ repoSample: { repo, at, load: load(13, 2) } });
  assert.doesNotMatch(desk.suggestionsHtml(), /trying-panel/);
  desk.setState({ cards: { [key + "@direct"]: saved } });
  assert.match(desk.suggestionsHtml(), /8.0 h → <strong>2.0 h/);
  desk.setState({ repoSample: null });
  assert.doesNotMatch(desk.suggestionsHtml(), /trying-panel/);
});

test("a repository's suggestions read only what waits on you there, under that repository's card key", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const now = Date.parse("2026-06-08T00:00:00Z");
  const iso = (days) => new Date(now - days * 864e5).toISOString();
  const pr = (repo, number, fields = {}) => [insights.prKey(repo, number), { repo, number, title: "Synthetic", author: "me", state: "OPEN", merged: false,
    isDraft: false, createdAt: iso(20), reviews: 0, reviewList: [], lastCommitAt: iso(19), checks: "pending", ...fields }];
  const asked = { reviews: 1, reviewList: [{ login: "alice", at: iso(10), state: "changes_requested", bot: false }] };
  const merged = (n) => pr("org/tool", n, { state: "MERGED", merged: true, createdAt: iso(31), mergedAt: iso(30) });
  const info = Object.fromEntries([merged(1), merged(2), merged(3), pr("org/tool", 4, asked), pr("me/other", 5, asked)]);
  const ask = (repo, number) => ({ __typename: "PullRequest", number, title: "Ask", isDraft: false, createdAt: iso(3), additions: 1, deletions: 0,
    repository: { nameWithOwner: repo }, author: { __typename: "User", login: "mira" },
    reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "me" } }] },
    timelineItems: { nodes: [{ createdAt: iso(3), requestedReviewer: { __typename: "User", login: "me" } }] } });
  desk.setState({ user: { login: "me", id: 1 }, refreshedAt: new Date(now), prInfo: info, prLookup: { authored: { info, loaded: 5, total: 5, days: 90 } },
    requests: { search: { issueCount: 2, nodes: [ask("org/tool", 50), ask("me/other", 51)] } },
    conversations: insights.flattenConversations({ issues: { issueCount: 0, nodes: [] }, pullRequests: { issueCount: 0, nodes: [] } }, "me") });
  const card = () => (desk.suggestionsHtml().match(/<article[^>]*id="suggestion-unstick-open-prs"[\s\S]*?<\/article>/) || [""])[0];
  const account = card();
  assert.match(account, /data-card="unstick-open-prs"/);
  assert.match(account, /4 open pull requests have waited on you/);
  assert.match(account, /data-open-repo="me\/other"/);

  desk.setState({ suggestScope: "org/tool" });
  const scoped = card();
  assert.match(scoped, /data-card="unstick-open-prs@org\/tool"/);
  assert.match(scoped, /2 open pull requests have waited on you/);
  assert.match(scoped, />org\/tool #4<\/button>: alice requested changes 10 days ago, no commit since: push the fix or reply/);
  assert.match(scoped, />org\/tool #50<\/button>: opened by mira/);
  assert.doesNotMatch(scoped, /me\/other/);
  // Dismissed in the repository, the card stays in the account view.
  desk.setState({ cards: { "unstick-open-prs@org/tool": { state: "dismissed", at: iso(1),
    metric: { label: "Open pull requests waiting on you for 2 days or more", value: 2, unit: "count" } } } });
  assert.equal(card(), "");
  desk.setState({ suggestScope: "" });
  assert.match(card(), /data-card="unstick-open-prs"/);
});

test("a partial search or cached conversation cannot show a smaller trial count in any scope", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const repo = "org/tool";
  const at = new Date("2026-06-08T00:00:00Z");
  const info = Object.fromEntries([1, 2, 3].map((number) => [insights.prKey(repo, number), {
    repo, number, author: "me", state: "MERGED", merged: true, title: "Synthetic",
    createdAt: "2026-05-10T00:00:00Z", mergedAt: "2026-05-11T00:00:00Z",
  }]));
  const load = { info, loaded: 3, total: 3, days: 90 };
  const conversations = insights.flattenConversations({ issues: { nodes: [], issueCount: 0 }, pullRequests: { issueCount: 2,
    nodes: [7, 8].map((number) => ({ number, __typename: "PullRequest", repository: { nameWithOwner: repo }, author: { login: "me" },
      prState: "OPEN", comments: { totalCount: 1, nodes: [{ author: { login: "alice" }, createdAt: "2026-06-04T00:00:00Z" }] } })) } }, "me");
  const trial = { state: "trying", at: "2026-06-07T00:00:00Z",
    metric: { label: "Open pull requests waiting on you for 2 days or more", value: 4, unit: "count" } };
  const cards = Object.fromEntries(["", "@org/tool", "@org/tool@direct"].map((suffix) => ["unstick-open-prs" + suffix, trial]));
  desk.setState({ user: { login: "me", id: 1 }, refreshedAt: at, prInfo: info, cards, requests: { search: { issueCount: 0, nodes: [] } } });
  for (const scope of ["account", "filtered", "direct"]) {
    const sample = (data) => ({ prLookup: { authored: scope === "direct" ? load : data }, suggestScope: scope === "account" ? "" : repo,
      repoSample: scope === "direct" ? { repo, load: data, at } : null });
    desk.setState({ ...sample(load), conversations });
    assert.match(desk.suggestionsHtml(), /4 → <strong>2<\/strong> \(lower\)/);
    desk.setState(sample({ ...load, total: 30, capped: true }));
    const capped = desk.suggestionsHtml();
    assert.match(capped, /At least 2 open pull requests/);
    assert.match(capped, /is not measurable/);
    desk.setState({ ...sample(load), conversations: { ...conversations, stale: true } });
    const stale = desk.suggestionsHtml();
    assert.doesNotMatch(stale, /id="suggestion-(?:unstick-open-prs|answer-waiting-threads)"|\(lower\)/);
    assert.match(stale, /conversations did not load/);
    assert.match(stale, /is not measurable/);
  }
});

test("weekly review keeps failed, partial and genuinely empty searches distinct and never prints raw titles", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState({ user: { login: "me" }, public: true, refreshedAt: new Date("2026-06-08T00:00:00Z") });
  assert.match(desk.suggestionsHtml(), /authored search is unavailable/);
  const authored = { info: {}, days: 90, loaded: 0, total: 0, public: true };
  desk.setState({ prLookup: { authored } });
  const empty = desk.suggestionsHtml();
  assert.match(empty, /0 opened · 0 merged/);
  assert.doesNotMatch(empty, /Limited sample/);
  const info = Object.fromEntries([0, 1, 2].map((n) => ["org/tool#" + (n + 1), insights.normalizeSearchPullRequest({
    repo: "org/tool", number: n + 1, title: "<i>private detail</i>", author: "me", state: "closed",
    createdAt: "2026-05-31T12:00:00Z", mergedAt: new Date(Date.parse("2026-06-01") + n * 20000).toISOString(),
  })]));
  desk.setState({ prLookup: { authored: { ...authored, info, loaded: 3, total: 3, issue: "Second token failed." } } });
  const html = desk.suggestionsHtml();
  assert.match(html, /Limited sample.*0 opened · 3 merged/);
  assert.match(html, /3 of 3 merges fell into 1 group/);
  assert.match(html, /data-open-repo="org\/tool" data-open-number="3"/);
  assert.match(html, /combined changes/);
  assert.doesNotMatch(html, /private detail/);
});

function reviewState() {
  return { user: { login: "me", id: 7 }, refreshedAt: new Date("2026-06-08T00:00:00Z"),
    prLookup: { authored: { info: {}, loaded: 0, total: 0, days: 90 } } };
}

test("a capped rules page cannot prove absence and only denied fields need a second token", async () => {
  const calls = [];
  const desk = loadRenderer({ github: async (op, repos, slot) => {
    calls.push([op, [...repos], slot]);
    const data = {};
    repos.forEach((repo, i) => {
      const nodes = repo === "org/first" ? Array(50).fill({ type: "DELETION" }) : [];
      data["s" + i] = { autoMergeAllowed: true, defaultBranchRef: { rules: { nodes }, refUpdateRule: null },
        agentsFile: null, claudeFile: null, copilotFile: null, cursorRules: null };
    });
    const errors = slot ? [] : [{ path: ["s1", "defaultBranchRef", "rules"] }];
    return { ok: true, via: slot || "fine-grained", body: JSON.stringify({ data, errors }) };
  } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState({ user: { login: "me" }, tokens: { "fine-grained": true, classic: true } });
  const setup = await desk.repoSetup(["org/first", "org/second"].map((repo) => ({ repo, merged: true, author: "me", headRef: "codex/work" })));
  assert.deepEqual(calls, [["repoSetup", ["org/first", "org/second"], undefined], ["repoSetup", ["org/second"], "classic"]]);
  assert.equal(setup.repos["org/first"].requiredCheck, null);
  assert.equal(setup.repos["org/second"].requiredCheck, "none");
  assert.equal(setup.second.repos, 1);
  assert.match(setup.issue, /incomplete for org\/first/);
});

test("a second token can supply setup details while other fields stay unread, only in the matching sample", async () => {
  const repo = "org/tool";
  let first = "fine-grained";
  let fill = true;
  const desk = loadRenderer({ github: async (op, repos, slot) => {
    const data = {}, errors = [];
    repos.forEach((name, i) => {
      const key = "s" + i;
      data[key] = name !== repo ? null : { autoMergeAllowed: false, agentsFile: null, claudeFile: null, copilotFile: null,
        cursorRules: null, defaultBranchRef: { rules: { nodes: [{ type: "REQUIRED_STATUS_CHECKS" }] }, refUpdateRule: null } };
      errors.push({ path: [key, "agentsFile"] });
      if (!slot || !fill) errors.push({ path: [key, "defaultBranchRef", "rules"] });
    });
    return { ok: true, via: slot || first, body: JSON.stringify({ data, errors }) };
  } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const info = Object.fromEntries([repo, "org/other"].flatMap((name) => [1, 2, 3].map((number) => [insights.prKey(name, number), {
    repo: name, number, author: "me", headRef: "codex/work", title: "Example", merged: true, state: "MERGED",
    createdAt: "2026-06-01T12:00:00Z", mergedAt: "2026-06-02T12:00:00Z",
  }])));
  const at = new Date("2026-06-08T00:00:00Z");
  desk.setState({ user: { login: "me" }, refreshedAt: at, tokens: { "fine-grained": true, classic: true }, prInfo: info });
  const setup = await desk.repoSetup(info);
  assert.equal(setup.repos[repo].requiredCheck, "ruleset");
  assert.equal(setup.repos[repo].instructions, null);
  assert.match(setup.issue, /org\/other/);
  desk.setState({ prLookup: { setup, authored: { info, loaded: 6, total: 6, days: 90 } } });
  assert.match(desk.patternsHtml(), /classic token added setup details for 1 repository.*fine-grained token/);
  desk.setState({ suggestScope: "org/other" });
  assert.doesNotMatch(desk.suggestionsHtml(), /added setup details/);
  desk.setState({ suggestScope: repo });
  assert.match(desk.suggestionsHtml(), /classic token added setup details for this repository/);
  const load = { info: insights.scopePullRequests(info, repo), loaded: 3, total: 3, days: 90 };
  first = "classic";
  desk.setState({ repoSample: { repo, at, load, setup: await desk.repoSetup(load.info) } });
  assert.match(desk.suggestionsHtml(), /fine-grained token added setup details for this repository.*classic token/);
  fill = false;
  desk.setState({ repoSample: { repo, at, load, setup: await desk.repoSetup(load.info) } });
  assert.doesNotMatch(desk.suggestionsHtml(), /added setup details/);
});

test("what blocks an open pull request is asked again only where it was unread", async (t) => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => setImmediate(fn); // no two-second wait for GitHub to work out conflicts
  t.after(() => { globalThis.setTimeout = real; });
  const calls = [];
  const rollup = (result) => ({ contexts: { totalCount: 1, nodes: [{ name: "build", conclusion: result, isRequired: true }] } });
  const desk = loadRenderer({ github: async (op, refs, slot) => {
    const first = !calls.length;
    calls.push([op, [...refs].map((r) => r.number), slot]);
    const data = {};
    refs.forEach(({ number }, i) => {
      data["p" + i] = { pullRequest: { baseRefName: "main", reviewDecision: null,
        mergeable: number === 2 && first ? "UNKNOWN" : number === 2 ? "CONFLICTING" : "MERGEABLE",
        commits: { nodes: [{ commit: { statusCheckRollup: slot ? rollup("FAILURE") : null } }] },
        baseRef: { target: { statusCheckRollup: rollup("SUCCESS") } } } };
    });
    return { ok: true, via: slot || "fine-grained", body: JSON.stringify({ data }) };
  } });
  await new Promise((resolve) => setImmediate(resolve));
  desk.setState({ user: { login: "me" }, tokens: { "fine-grained": true, classic: true } });
  const pr = (number, fields) => ({ repo: "me/app", number, author: "me", state: "OPEN", createdAt: `2026-06-0${number}T00:00:00Z`, ...fields });
  const info = { a: pr(1, { checks: "failed" }), b: pr(2, { checks: "passed" }), c: pr(3, { author: "alice" }), d: pr(4, { state: "MERGED" }) };
  const out = await desk.blockers(info);
  // Yours and open only; the other token for the hidden check; once more for the conflict still being worked out.
  assert.deepEqual(calls, [["pullRequestBlockers", [2, 1], undefined], ["pullRequestBlockers", [1], "classic"], ["pullRequestBlockers", [2], undefined]]);
  assert.deepEqual([out.total, out.found], [2, 2]);
  assert.deepEqual(JSON.parse(JSON.stringify(info.a.blockers.failing)), [{ name: "build", required: true, onBase: "passed" }]);
  assert.equal(info.b.blockers.conflict, true);
  assert.equal(info.c.blockers, undefined);
});

test("mentions are read for your newest merges, and the other token fills only what is missing", async () => {
  const calls = [];
  const desk = loadRenderer({ github: async (op, refs, slot) => {
    calls.push([op, refs.length, refs[0].number, slot]);
    const data = {};
    refs.forEach(({ number }, i) => {
      data["p" + i] = number === 50 && !slot ? null : { pullRequest: { timelineItems: { nodes: [{ source: { __typename: "PullRequest", number: 99, createdAt: "2026-06-02T12:00:00Z", repository: { nameWithOwner: "me/<b>" } } }] } } };
    });
    return { ok: true, via: slot || "fine-grained", body: JSON.stringify({ data }) };
  } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState({ user: { login: "me" }, tokens: { "fine-grained": true, classic: true } });
  const info = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [i, { repo: "me/app", number: i + 1, author: "me", merged: true, mergedAt: new Date(Date.parse("2026-05-01T00:00:00Z") + i * 36e5).toISOString() }]));
  await desk.mentions(info);
  assert.deepEqual(calls, [["pullRequestMentions", 40, 50, undefined], ["pullRequestMentions", 1, 50, "classic"]]);
  assert.equal(info[49].mentions.length, 1);
  assert.equal(info[9].mentions, undefined, "older merges stay unread");
});

test("weekly ratings skip experiments only in the matching view and never create an empty response", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const state = reviewState();
  const repo = "org/tool";
  const info = Object.fromEntries([1, 2, 3].map((number) => [repo + "#" + number, insights.normalizeSearchPullRequest({
    repo, number, author: "me", state: "closed", title: number === 1 ? "Bump <unsafe> version" : "ci: test",
    createdAt: "2026-06-01T00:00:00Z", mergedAt: "2026-06-02T00:00:00Z",
  })]));
  const load = { ...state.prLookup.authored, public: true, info, loaded: 3, total: 3 };
  const prior = { week: "2026-05-25", source: "filtered", repo, experiment: "integration", rating: "addressed", changed: null };
  desk.setState({ ...state, public: true, prInfo: info, prLookup: { authored: load }, feedback: [prior] });
  const html = desk.suggestionsHtml();
  assert.match(html, /Work by type \(inferred\).*Dependencies · 1 opened · 1 merged/);
  assert.doesNotMatch(html, /unsafe|Skipped based/);
  assert.match(html, /test the combined changes/);
  desk.setState({ suggestScope: repo });
  const filtered = desk.suggestionsHtml();
  assert.match(filtered, /write down one expected behavior/);
  assert.match(filtered, /Combined changes \(Already addressed\)/);
  desk.setState({ repoSample: { repo, load, at: state.refreshedAt } });
  assert.match(desk.suggestionsHtml(), /test the combined changes/);
  desk.setState({ repoSample: null, feedback: [prior, { ...prior, experiment: "record", rating: "incorrect" }] });
  const exhausted = desk.suggestionsHtml();
  assert.match(exhausted, /No other experiment fits/);
  assert.doesNotMatch(exhausted, /data-rating=|undefined/);
  await desk.rateReview({ rating: "correct" });
  assert.equal(desk.getState().feedback.length, 2);
  desk.setState({ feedback: [] });
  assert.match(desk.suggestionsHtml(), /test the combined changes/);
});

test("weekly review flags the four-week comparison when it reaches beyond the search", async () => {
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState({ ...reviewState(), public: true, reviewWeek: "2026-03-16" });
  const early = desk.suggestionsHtml();
  assert.match(early, /Limited sample/);
  assert.match(early, /2026-02-23.*2026-03-22.*2026-03-10/);
  assert.doesNotMatch(early, /No overlapping group/);
  desk.setState({ reviewWeek: "2026-04-06" });
  assert.doesNotMatch(desk.suggestionsHtml(), /Limited sample/);
});

test("public weekly feedback stays in memory and reports zero changed decisions separately from no result", async () => {
  let writes = 0;
  const desk = loadRenderer({ setReviewFeedback: () => { writes++; } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState({ ...reviewState(), public: true, reviewWeek: "2026-05-25" });
  await desk.rateReview({ rating: "correct" });
  await desk.rateReview({ changed: 0 });
  const html = desk.suggestionsHtml();
  assert.match(html, /Temporary for this visit/);
  assert.match(html, /data-rating="correct" aria-pressed="true"/);
  assert.match(html, /value="0" selected>0 of 3/);
  desk.setState({ reviewWeek: "2026-06-01" });
  const next = desk.suggestionsHtml();
  assert.match(next, /Earlier responses.*Correct × 1.*0 of 3 tries/);
  assert.doesNotMatch(next, /aria-pressed="true"/);
  await desk.rateReview({ rating: "incorrect" });
  assert.match(desk.responseList(), /Responses \(2\)/);
  await desk.rateReview({ rating: null, changed: null });
  assert.match(desk.responseList(), /Responses \(1\)/);
  assert.equal(writes, 0);
  const fresh = loadRenderer();
  fresh.setState({ ...reviewState(), public: true });
  assert.match(fresh.responseList(), /No responses/);
});

test("weekly feedback waits for acknowledgement and a late reply stays on its original week", async () => {
  const pending = Promise.withResolvers();
  let next;
  const desk = loadRenderer({ setReviewFeedback: (item) => { next = item; return pending.promise; } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState(reviewState());
  const saving = desk.rateReview({ rating: "addressed" });
  assert.match(desk.suggestionsHtml(), /Saving…/);
  assert.doesNotMatch(desk.suggestionsHtml(), /aria-pressed="true"/);
  desk.setState({ reviewWeek: "2026-05-25" });
  pending.resolve({ ok: true, feedback: [next] });
  await saving;
  assert.doesNotMatch(desk.suggestionsHtml(), /aria-pressed="true"/);
  assert.deepEqual(JSON.parse(JSON.stringify(next)), { week: "2026-06-01", source: "account", repo: "", experiment: "record", rating: "addressed", changed: null });
  desk.setState({ reviewWeek: "" });
  assert.match(desk.suggestionsHtml(), /data-rating="addressed" aria-pressed="true"/);

  const denied = loadRenderer({ setReviewFeedback: async () => ({ ok: false, error: "Storage unavailable" }) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  denied.setState({ ...reviewState(), feedback: [next] });
  await denied.rateReview({ rating: "incorrect" });
  assert.match(denied.suggestionsHtml(), /data-rating="addressed" aria-pressed="true"/);
  assert.match(denied.suggestionsHtml(), /Storage unavailable/);
});

test("Suggestions scopes from the repository picker and keeps a payload out of HTML", async () => {
  const repo = "org/tool";
  const payload = `org/tool"><img src=x onerror=alert(1)>`;
  const merged = (name, number) => ({
    number, title: "Synthetic", repo: name, author: "me", merged: true, state: "MERGED",
    createdAt: "2026-06-01T00:00:00Z", mergedAt: "2026-06-02T00:00:00Z",
  });
  const info = Object.fromEntries([1, 2, 3].map((n) => [insights.prKey(repo, n), merged(repo, n)]));
  const authored = { info, loaded: 3, total: 3, days: 90 };
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState({ user: { login: "me", id: 1 }, refreshedAt: new Date("2026-06-08T00:00:00Z"),
    prInfo: info, prLookup: { authored } });
  const account = desk.suggestionsHtml();
  assert.match(account, /id="suggest-scope"/);
  assert.match(account, /<option value="org\/tool">org\/tool<\/option>/);
  assert.match(account, /Account search/);

  desk.element("suggestions").dispatchEvent({ type: "change", target: { id: "suggest-scope", value: repo } });
  assert.equal(desk.getState().suggestScope, repo);
  const filtered = desk.suggestionsHtml();
  assert.match(filtered, /Account filter/);
  assert.match(filtered, /<option value="org\/tool" selected>org\/tool<\/option>/);

  desk.element("suggestions").dispatchEvent({ type: "change", target: { id: "suggest-scope", value: payload } });
  assert.equal(desk.getState().suggestScope, repo);
  assert.doesNotMatch(desk.suggestionsHtml(), /<img src=x/);
  assert.doesNotMatch(desk.suggestionsHtml(), /onerror=alert/);

  desk.setState({ suggestScope: payload, repoSample: { repo: payload, at: new Date("2026-06-08T00:00:00Z"),
    load: { info: {}, loaded: 0, total: 0, days: 90 } } });
  const injected = desk.suggestionsHtml();
  assert.match(injected, /org\/tool&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(injected, /<img src=x/);
  assert.doesNotMatch(injected, /"><img/);
});

// Pull requests as the public search shapes them, in one repository. rows: [days ago, hours open, outcome].
function searched(rows, repo = "me/r", now = Date.parse("2026-11-20T12:00:00Z")) {
  const iso = (t) => new Date(t).toISOString();
  const info = Object.fromEntries(rows.map(([daysAgo, hours, outcome = "merged"], i) => {
    const created = now - daysAgo * 864e5;
    const end = outcome === "open" ? null : iso(created + hours * 36e5);
    return insights.normalizeSearchPullRequest({ repo, number: i + 1, title: `Change ${i + 1}`, state: outcome === "open" ? "open" : "closed", draft: false,
      author: "me", authorType: "User", createdAt: iso(created), closedAt: end, mergedAt: outcome === "merged" ? end : null });
  }).map((pr) => [insights.prKey(pr.repo, pr.number), pr]));
  const authored = { info, loaded: rows.length, total: rows.length, capped: false, partial: false, days: 90, public: true };
  return { public: true, user: { id: 1, login: "me" }, prInfo: info, refreshedAt: new Date(now), errors: {}, events: [], liveEventIds: [], tokens: {}, cards: {},
    prLookup: { authored, referenced: { total: 0, covered: 0, asked: 0, found: 0 }, commits: null } };
}

test("Patterns reads pull requests by age once the search has ten, six merged, and says what it needs before", async () => {
  // Ten merges after 2, 5, ... 29 hours, two closed unmerged after 200 and 300, six still open for 2 to 30 days.
  const rows = [...Array.from({ length: 10 }, (_, i) => [80 - i * 3, 2 + i * 3]), [50, 200, "closed"], [45, 300, "closed"],
    ...[30, 20, 12, 8, 6, 2].map((days) => [days, null, "open"])];
  const card = (html) => html.slice(html.indexOf("<h4>How long pull requests stay open</h4>"), html.indexOf("<h4>Working and waiting</h4>"));
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState(searched(rows));
  const html = card(desk.patternsHtml());
  assert.match(html, /<th scope="col">Of those still open, merged by 8 days<\/th><th scope="col">Still open at 8 days<\/th><th scope="col">Watched that long<\/th>/);
  // By six hours 2 of 18 had merged. Eight more merged by 8 days, the last ending with five still watched:
  // 8/18 over the 16/18 still open, and four in ten of those were still open then (8/18 x 4/5 after the
  // close at 200 hours, with five watched). Past one day only three finished by
  // then, so both shares are left unsaid, though ten and then seven were watched that long: still being
  // open is not the same as never merging.
  assert.match(html, /<th scope="row">6 hours<\/th><td>11%<\/td><td>0%<\/td><td>89%<\/td><td>50%<\/td><td>40%<\/td><td>16<\/td>/);
  assert.match(html, /<th scope="row">1 day<\/th><td>44%<\/td><td>0%<\/td><td>56%<\/td><td>—<\/td><td>—<\/td><td>10<\/td>/);
  assert.match(html, /<th scope="row">3 days<\/th><td>56%<\/td><td>0%<\/td><td>44%<\/td><td>—<\/td><td>—<\/td><td>7<\/td>/);
  assert.match(html, /by 8 days: the last age at which one finished while 5 were still being watched/);
  assert.match(html, /\(for these 10 merges it is 16 h\)/);
  assert.match(html, /<dt>Half of what you open merges within<\/dt><dd>26 h<\/dd>/);
  assert.match(html, /18 pull requests from the search: 10 merged, 2 closed unmerged, 6 still open\./);
  assert.doesNotMatch(html, /30 days<\/th>/, "only one pull request was watched past 30 days");

  const few = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  few.setState(searched(rows.slice(0, 8)));
  const short = card(few.patternsHtml());
  assert.match(short, /Needs 10 pull requests you opened in the search, six of them merged\./);
  assert.doesNotMatch(short, /merged by/);
});

test("the age card keeps a share that is exact, and says Not reached where half never merge", async () => {
  const card = (html) => html.slice(html.indexOf("<h4>How long pull requests stay open</h4>"), html.indexOf("<h4>Working and waiting</h4>"));
  const stat = (html, label) => html.match(new RegExp(`<dt>${label}</dt><dd>([^<]*)</dd>`))[1];
  // Forty merges within ten hours and nothing open: no pull request lasted a day, yet every one had merged by then.
  const fast = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  fast.setState(searched(Array.from({ length: 40 }, (_, i) => [80 - i, 0.25 + i * 0.23])));
  assert.deepEqual([stat(card(fast.patternsHtml()), "Merged within a day"), stat(card(fast.patternsHtml()), "Merged within a week")], ["100%", "100%"]);
  // Six merges and nine still open for weeks: fewer than half merge, and one open for two days leaves a week unknown.
  const slow = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  slow.setState(searched([...Array.from({ length: 6 }, (_, i) => [80 - i, 2 + i]), [2, null, "open"], ...Array.from({ length: 8 }, (_, i) => [20 + i, null, "open"])]));
  const html = card(slow.patternsHtml());
  assert.deepEqual([stat(html, "Half of what you open merges within"), stat(html, "Merged within a day"), stat(html, "Merged within a week")], ["Not reached", "40%", "40%"]);
  // Twelve merges within twelve hours and three still open for 2, 5 and 10 hours: by a day nothing is
  // watched and three have not finished, so the share is unknown, not 80%.
  const young = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  young.setState(searched([...Array.from({ length: 12 }, (_, i) => [80 - i, 1 + i]), [2 / 24, null, "open"], [5 / 24, null, "open"], [10 / 24, null, "open"]]));
  assert.equal(stat(card(young.patternsHtml()), "Merged within a day"), "—");
});

test("a card that fired on a share shows its range, tags an early signal, and escapes the repository name", async () => {
  const payload = `org/tool"><img src=x onerror=alert(1)>`;
  const card = (html) => {
    const at = html.indexOf('id="suggestion-agree-before-building"');
    return html.slice(html.lastIndexOf("<article", at), html.indexOf("</article>", at));
  };
  const account = (closed) => searched([...Array.from({ length: 10 - closed }, (_, i) => [60 - i * 3, 5]),
    ...Array.from({ length: closed }, (_, i) => [40 - i * 3, 9, "closed"])], payload);
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  desk.setState(account(4));
  const early = card(desk.suggestionsHtml());
  assert.match(early, /<span class="src early" title="[^"<]*">Early signal<\/span>/);
  // 4 of 10: statsmodels gives the Wilson range as 0.168180 to 0.687326.
  assert.match(early, /<div class="evidence"><p class="basis">4 of 10 is 40%\. With 10 to go on, a 95% range for the share runs from 17% to 69%, which reaches below the 30% this card looks for, so read it as an early signal\.<\/p>/);
  assert.match(early, /<span class="span-fill partial" style="left:16\.8%;width:51\.9%"><\/span><span class="range-point" style="left:40\.0%"><\/span><span class="range-line" style="left:30\.0%"><\/span>/);
  assert.match(early, /data-reading="brown-2001">Interval Estimation for a Binomial Proportion<\/button>/);
  assert.match(early, /<li>org\/tool&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt; #7<\/li>/);
  assert.doesNotMatch(desk.suggestionsHtml(), /<img|onerror=alert\(1\)>/);

  // 9 of 10: the range starts at 0.595850, past the line.
  desk.setState(account(9));
  const clear = card(desk.suggestionsHtml());
  assert.match(clear, />Clear at this sample<\/span>/);
  assert.match(clear, /runs from 60% to 98%, all of it at or past the 30% this card looks for\./);
  assert.doesNotMatch(clear, /Early signal|span-fill partial/);
});

test("the weekly panel draws a routine range from a complete search and says why a capped one has none", async () => {
  const at = Date.parse("2026-06-08T00:00:00Z");
  // Twelve completed weeks, opening and merging three and six in turn.
  const rows = Array.from({ length: 12 }, (_, week) => Array.from({ length: week % 2 ? 6 : 3 }, (_, k) => [(12 - week) * 7 - k / 24 - 1, 1])).flat();
  const block = (html) => html.slice(html.indexOf('<div class="routine-block">'), html.indexOf('<div class="weekly-grid">'));
  const desk = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const state = searched(rows, "org/tool", at);
  desk.setState(state);
  const full = block(desk.suggestionsHtml());
  assert.match(full, /<h4>A routine week\?<\/h4>/);
  // Average 4.5, average change 3: 4.5 + 2.66 x 3 = 12.48, and the lower limit stops at 0.
  assert.match(full, /Opened: across 12 completed weeks you opened about 4\.5 a week, and a routine week runs from 0 to 12\. This week&#39;s 6 is inside it\./);
  assert.match(full, /Merged: across 11 completed weeks you merged about 4\.6 a week/);
  assert.match(full, /aria-label="Pull requests opened in each of 12 completed weeks, oldest first\. Routine range 0 to 12 a week\."/);
  assert.equal(full.match(/class="chosen"/g).length, 2, "the chosen week is outlined in both strips");
  assert.match(full, /This week&#39;s counts do not stand apart from your routine/);

  // The first week of the window is counted for opening but left out of merges.
  desk.setState({ reviewWeek: "2026-03-16" });
  const first = block(desk.suggestionsHtml());
  assert.equal(first.match(/class="chosen"/g).length, 1);
  assert.match(first, /The first week of the window is left out for merges, since merges of pull requests opened before the search are missing from it\./);
  assert.match(first, /<span class="skip"><\/span>/);
  desk.setState({ reviewWeek: null });

  // A burst in the latest week: twenty opened against a routine of three to six.
  const burst = loadRenderer();
  await new Promise((resolve) => setTimeout(resolve, 0));
  burst.setState(searched([...rows, ...Array.from({ length: 14 }, (_, k) => [7 - k / 24 - 1.5, 1])], "org/tool", at));
  const loud = block(burst.suggestionsHtml());
  assert.match(loud, /This week&#39;s 20 is above it\./);
  assert.match(loud, /<span class="out chosen"/);
  assert.match(loud, /This week stands apart from your routine\. Find what changed that week/);
  assert.doesNotMatch(loud, /do not stand apart/);

  desk.setState({ prLookup: { ...state.prLookup, authored: { ...state.prLookup.authored, total: 300, capped: true } } });
  const capped = block(desk.suggestionsHtml());
  assert.match(capped, /<h4>A routine week\?<\/h4>/);
  assert.match(capped, /No routine range for pull requests opened: needs a complete search: a capped or partial one leaves weeks short\./);
  assert.match(capped, /No routine range for pull requests merged: needs a complete search/);
  assert.doesNotMatch(capped, /class="weekly routine"|routine-reading|a routine week runs from/);
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test("the window stays busy while a second token is checked", async () => {
  let answer;
  const desk = loadRenderer({ signIn: () => new Promise((resolve) => { answer = resolve; }) });
  await settle();
  desk.setState({ public: false, tokens: { classic: "classic" }, user: { id: 1, login: "me" } });
  desk.element("add-token-form").dispatchEvent({ type: "submit", preventDefault() {} });
  assert.equal(desk.getState().busy, true);
  answer({ ok: false, error: "Rejected." });
  await settle();
  assert.equal(desk.getState().busy, false);
});

test("a card set aside during a refresh stays set aside", async () => {
  let stored = {};
  const desk = loadRenderer({
    github: async (op) => {
      if (op === "profile") return { ok: true, body: JSON.stringify({ login: "me", id: 1 }) };
      if (op === "authoredPullRequests") { await settle(); stored = { "a-card": { state: "dismissed" } }; }
      return { ok: false, error: "Unavailable.", status: 500 };
    },
    cards: async () => ({ ok: true, cards: stored, feedback: null }),
    history: async () => ({ ok: true }),
    notes: async () => ({ ok: false, error: "No notes." }),
    eventArchive: async () => ({ ok: false }),
  });
  await settle();
  desk.setState({ public: false, tokens: { classic: "classic" } });
  desk.element("refresh").dispatchEvent({ type: "click" });
  await settle(); await settle(); await settle();
  assert.deepEqual(Object.keys(desk.getState().cards), ["a-card"]);
});

test("only a refusal marks repository traffic as unreadable", async () => {
  for (const [status, denied] of [[502, false], [403, true]]) {
    const desk = loadRenderer({
      github: async (op) => op === "ownedRepos"
        ? { ok: true, body: JSON.stringify([{ full_name: "me/a", stargazers_count: 0 }, { full_name: "me/b", stargazers_count: 0 }]) }
        : { ok: false, error: "No.", status },
      history: async () => ({ ok: true }),
    });
    await settle();
    desk.setState({ public: false });
    const { fp } = await desk.footprint();
    assert.equal(Boolean(fp.denied), denied, `HTTP ${status}`);
    assert.equal(fp.issues.length, denied ? 0 : 2, `HTTP ${status}`);
  }
});

test("a repository search during a refresh says why nothing happened", async () => {
  const desk = loadRenderer();
  await settle();
  desk.setState({ busy: true, user: { id: 1, login: "me" } });
  await desk.searchRepository("me/app");
  assert.match(desk.element("repository-status").textContent, /Wait for the refresh/);
});

test("a token that expires in one day says day, not days", async () => {
  const desk = loadRenderer();
  await settle();
  const soon = new Date(Date.now() + 20 * 36e5).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  desk.setState({
    public: false,
    tokens: { classic: "classic" },
    user: { id: 1, login: "me" },
    tokenMeta: { classic: { expires: soon } },
    errors: {},
  });
  const html = desk.tokenHtml();
  assert.match(html, /\(in 1 day\)/);
  assert.doesNotMatch(html, /\(in 1 days\)/);
});

test("the footprint note counts read days instead of days since the first save", async () => {
  const desk = loadRenderer();
  await settle();
  const now = "2026-11-26T12:00:00Z";
  const day = (o) => new Date(Date.parse(now) - o * 864e5).toISOString().slice(0, 10);
  const today = [];
  for (let o = 13; o >= 0; o -= 1) today.push({ timestamp: `${day(o)}T00:00:00Z`, count: 20, uniques: 5 });
  const live = (views) => ({ views: { count: 280, uniques: 70, views }, clones: {}, referrers: [] });
  const footprint = { repos: [{ full_name: "me/a", stargazers_count: 0 }], stars: { "me/a": [] }, traffic: { "me/a": live(today) }, listed: 1 };
  const views = {};
  for (let o = 69; o >= 14; o -= 1) views[day(o)] = [10, 5];
  for (let o = 41; o >= 35; o -= 1) delete views[day(o)];
  desk.setState({
    public: false,
    user: { id: 1, login: "me" },
    refreshedAt: new Date(now),
    footprint,
    savedHistory: { enabled: true, repos: { "me/a": { views } } },
    errors: {},
  });
  const longGap = desk.footprintHtml();
  assert.doesNotMatch(longGap, /70 days are covered so far/);
  assert.match(longGap, /7 were not/);

  const short = {};
  for (let o = 39; o >= 14; o -= 1) short[day(o)] = [10, 5];
  delete short[day(20)];
  desk.setState({ savedHistory: { enabled: true, repos: { "me/a": { views: short } } } });
  const shortGap = desk.footprintHtml();
  assert.doesNotMatch(shortGap, /40 days are covered so far/);
  assert.doesNotMatch(shortGap, /1 day was not read/);
  assert.match(shortGap, /39 days are covered so far/);

  const solid = {};
  for (let o = 39; o >= 14; o -= 1) solid[day(o)] = [10, 5];
  desk.setState({ savedHistory: { enabled: true, repos: { "me/a": { views: solid } } } });
  assert.match(desk.footprintHtml(), /40 days are covered so far/);
});

test("a failed saved-events level change keeps the previous archive card and shows the error", async () => {
  const archive = {
    ok: true,
    level: "standard",
    count: 2,
    current: null,
    earlier: [],
    limits: { events: 3000, days: 180, bytes: 4e6 },
    levels: { extended: { events: 15000, days: 1095, bytes: 20e6 } },
    bytes: 1200,
  };
  const desk = loadRenderer({
    setEventArchive: async () => ({ ok: false, error: "The saved events setting could not be changed." }),
  });
  await settle();
  desk.setState({ public: false, user: { id: 1, login: "me" }, eventArchive: archive, busy: false, errors: {} });
  const button = {
    disabled: false,
    dataset: { eventsLevel: "extended" },
    getAttribute: (name) => (name === "aria-pressed" ? "false" : null),
    closest: (sel) => (sel === "[data-events-level]" ? button : null),
  };
  desk.element("meta").dispatchEvent({ type: "click", target: button });
  await settle();
  const state = desk.getState().eventArchive;
  assert.equal(state.ok, true);
  assert.equal(state.level, "standard");
  const card = desk.narrowedView().card;
  assert.match(card, /data-events-level="extended"/);
  assert.match(card, /could not be changed/);
});

test("a head repository the token cannot see does not make the search partial", async () => {
  const desk = loadRenderer({
    github: async () => ({ ok: true, body: JSON.stringify({
      data: { search: { issueCount: 0, nodes: [], pageInfo: { hasNextPage: false } } },
      errors: [{ type: "FORBIDDEN", path: ["search", "nodes", 0, "headRepository"] }],
    }) }),
  });
  await settle();
  desk.setState({ public: false, user: { id: 1, login: "me" } });
  assert.equal((await desk.search()).partial, false);
});
