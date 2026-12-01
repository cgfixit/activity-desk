const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const app = path.resolve(__dirname, "../Activity Desk.app/Contents/Resources/app");
const insights = require(path.join(app, "insights.js"));

function element() {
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

function loadRenderer() {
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
    desk: { status: async () => ({ ok: true, signedIn: false }) },
  };
  const context = {
    window,
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console,
    DESK_TEST: {},
    setTimeout,
    clearTimeout,
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of ["insights.js", "notes.js", "renderer.js"]) {
    vm.runInContext(fs.readFileSync(path.join(app, file), "utf8"), context, { filename: file });
  }
  return context.DESK_TEST;
}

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
