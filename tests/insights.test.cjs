const assert = require("node:assert/strict");
const { test } = require("node:test");
const insights = require("../Activity Desk.app/Contents/Resources/app/insights.js");

test("compares complete calendar windows and breaks streaks at missing dates", () => {
  const today = "2026-01-15";
  const dates = Array.from({ length: 60 }, (_, index) => ({
    date: new Date(Date.parse(today) - index * 864e5).toISOString().slice(0, 10),
    contributionCount: index === 0 ? 0 : index < 30 ? 2 : 1,
  }));
  const summarize = (contributionDays) => insights.summarizeContributions({
    contributionCalendar: { weeks: [{ contributionDays }] },
  }, today);
  const full = summarize(dates);
  assert.equal(full.last30, 58);
  assert.equal(full.prev30, 30);
  assert.equal(full.currentStreak, 59);
  assert.equal(full.trend, 28 / 30);
  const gap = summarize(dates.filter((_, index) => index !== 2));
  assert.equal(gap.currentStreak, 1);
  assert.equal(gap.longestStreak, 57);
  assert.equal(gap.last30, null);
  assert.equal(gap.prev30, 30);
  assert.equal(gap.trend, null);
  assert.equal(summarize(dates.slice(3)).currentStreak, 0);
});

test("ranks returned repository totals and uses the calendar commit total", () => {
  const result = insights.summarizeContributions({
    totalCommitContributions: 100,
    commitContributionsByRepository: [
      { repository: { nameWithOwner: "fixture/one" }, contributions: { totalCount: 10 } },
      { repository: { nameWithOwner: "fixture/two", isPrivate: true }, contributions: { totalCount: 30 } },
    ],
  });
  assert.deepEqual(result.commits[0], { repo: "fixture/two", isPrivate: true, count: 30 });
  assert.equal(result.focusShare, 0.3);
});

test("splits private events from this refresh and saved reads when a token narrows", () => {
  const event = (id, isPublic) => ({
    id, public: isPublic, type: "PushEvent", created_at: "2026-03-01T00:00:00Z", repo: { name: "me/app" },
  });
  const savedOnly = event("10", false);
  const alsoSaved = event("11", false);
  const livePublic = event("12", true);
  const summary = insights.summarizeEvents([savedOnly, alsoSaved, livePublic], { liveIds: [livePublic.id] });
  assert.deepEqual([summary.livePrivate, summary.savedPrivate, summary.total], [0, 2, 3]);
  const narrowed = insights.privateEventAccess(summary, { fineGrained: true, hasEvents: summary.total > 0 });
  assert.equal(narrowed.mark, "part");
  assert.equal(narrowed.tip, true);
  assert.equal(narrowed.tipTitle, "No private events are visible");
  assert.match(narrowed.detail, /0 private events in this refresh/);
  assert.match(narrowed.detail, /2 private events are saved from earlier reads/);
  assert.match(narrowed.tipDetail, /earlier reads/);

  const livePrivate = event("13", false);
  const open = insights.summarizeEvents([savedOnly, livePrivate], { liveIds: [livePrivate.id] });
  assert.deepEqual([open.livePrivate, open.savedPrivate], [1, 1]);
  const seen = insights.privateEventAccess(open, { fineGrained: true, hasEvents: true });
  assert.equal(seen.tip, false);
  assert.equal(seen.mark, "ok");
  assert.match(seen.detail, /1 private event in this refresh/);
  assert.match(seen.detail, /1 private event is saved from earlier reads/);
  assert.match(seen.detail, /unknown/);
  const emptied = insights.summarizeEvents([savedOnly, alsoSaved], { liveIds: [] });
  assert.deepEqual([emptied.livePrivate, emptied.savedPrivate], [0, 2]);

  const classic = insights.privateEventAccess(summary, { fineGrained: false, hasEvents: true });
  assert.equal(classic.tip, false);
  assert.match(classic.detail, /0 private events in this refresh/);
  assert.match(classic.detail, /saved from earlier reads/);

  const quiet = insights.privateEventAccess(
    insights.summarizeEvents([livePublic], { liveIds: [livePublic.id] }),
    { fineGrained: true, hasEvents: false },
  );
  assert.equal(quiet.tip, false);
  assert.deepEqual(
    [insights.summarizeEvents([savedOnly]).livePrivate, insights.summarizeEvents([savedOnly]).savedPrivate],
    [1, 0],
    "without live ids every private row belongs to this refresh",
  );
});

test("counts push refs and known agent signals from loaded events", () => {
  const push = (ref) => ({ type: "PushEvent", payload: { ref } });
  const comment = (slug) => ({
    type: "IssueCommentEvent", payload: { comment: { performed_via_github_app: { slug } } },
  });
  const result = insights.summarizeEvents([
    push("refs/heads/main"), push("refs/heads/trunk"), push("refs/heads/codex/upgrade"),
    push("refs/tags/main"), push(), comment("dependency-monitor"), comment("cursor"),
  ]);
  assert.equal(result.mainPushes, 1);
  assert.equal(result.branchPushes, 2);
  assert.equal(result.tagPushes, 1);
  assert.equal(result.otherPushes, 1);
  assert.deepEqual(result.agents, [["Codex", 1], ["Cursor", 1]]);
});

test("includes review and PR comment references without double counting", () => {
  const repo = { name: "fixture/project" };
  const pullRequest = (type, number) => ({ type, repo, payload: { pull_request: { number } } });
  const comment = (number, pull_request) => ({ type: "IssueCommentEvent", repo, payload: { issue: { number, pull_request } } });
  const events = [
    pullRequest("PullRequestReviewEvent", 7),
    pullRequest("PullRequestEvent", 7),
    comment(8, {}),
    comment(9),
  ];
  assert.deepEqual(insights.prRefsFromEvents(events), [7, 8].map((number) => ({ repo: repo.name, number })));
  const matched = insights.filterEvents(events, "all", repo.name, "docs revision", false, {
    "fixture/project#7": { title: "Docs revision" },
  });
  assert.deepEqual(matched, [events[1]]);
});

test("derives calendar rhythm from concentration, breaks, and rolling windows", () => {
  const day = (index, contributionCount) => ({
    date: new Date(Date.parse("2026-01-01") + index * 864e5).toISOString().slice(0, 10), contributionCount,
  });
  const tiny = insights.summarizeRhythm({
    days: [5, 0, 0, 1, 1, 0, 3].map((count, index) => day(index, count)),
    commits: [{ count: 3 }, { count: 1 }],
  });
  assert.equal(tiny.halfDays, 1);
  assert.equal(tiny.medianRun, 1);
  assert.deepEqual(tiny.longestGap, { days: 2, from: "2026-01-02", to: "2026-01-03" });
  assert.equal(tiny.momentum, null);
  assert.equal(tiny.bands, null);
  assert.equal(tiny.repoSpread.effective, 1.6);

  const quietThenBusy = insights.summarizeRhythm({
    days: Array.from({ length: 84 }, (_, index) => day(index, index < 56 ? 1 : 3)),
  });
  assert.deepEqual(quietThenBusy.momentum, { last28: 84, percentile: 1, windows: 56 });
  assert.equal(quietThenBusy.activeWeeks, 12);
  assert.deepEqual(insights.deriveObservations({ rhythm: tiny }), []);
});

test("groups events into sessions and compares sampled merges with sample guards", () => {
  const at = (minutes) => new Date(Date.parse("2026-03-04T12:00:00Z") + minutes * 6e4).toISOString();
  const event = (minutes, name, type, payload) => ({ type, created_at: at(minutes), repo: { name }, payload });
  const sessions = insights.summarizeSessions([
    event(0, "Fixture/one", "CreateEvent", { ref_type: "branch", ref: "codex/a" }),
    event(30, "fixture/two", "IssueCommentEvent", {}),
    event(50, "Fixture/one", "DeleteEvent", { ref_type: "branch", ref: "codex/a" }),
    event(200, "other/three", "PullRequestReviewEvent", {}),
    { type: "PushEvent", created_at: "not a date" },
  ], "fixture");
  assert.equal(sessions.timed, 4);
  assert.equal(sessions.sessions, 2);
  assert.equal(sessions.multi, 1);
  assert.equal(sessions.multiRepo, 1);
  assert.equal(sessions.ownRepo, 3);
  assert.deepEqual(sessions.mix, [["Building", 2], ["Reviewing", 1], ["Discussing", 1]]);
  assert.equal(sessions.branchLifetimes.count, 1);
  assert.ok(Math.abs(sessions.branchLifetimes.medianHours - 50 / 60) < 1e-9);

  const merged = (index, headRef, hours, reviews, lines) => [`fixture/one#${index}`, {
    title: "Change", repo: "fixture/one", number: index, merged: true, state: "MERGED", headRef, reviews,
    createdAt: "2026-03-01T00:00:00Z", mergedAt: new Date(Date.parse("2026-03-01T00:00:00Z") + hours * 36e5).toISOString(),
    additions: lines, deletions: 0,
  }];
  const sample = Object.fromEntries([
    merged(1, "claude/a", 1, 0, 900), merged(2, "codex/b", 1, 0, 800), merged(3, "cursor/c", 1, 0, 700),
    merged(4, "fix/d", 10, 1, 30), merged(5, "fix/e", 10, 1, 20), merged(6, "fix/f", 10, 1, 10),
    ["fixture/one#7", { title: "Open", repo: "fixture/one", number: 7, state: "OPEN", createdAt: "2026-03-01T00:00:00Z" }],
  ]);
  const prs = insights.summarizePrPatterns(sample, "2026-03-21T00:00:00Z");
  assert.equal(prs.agent.medianHours, 1);
  assert.equal(prs.other.unreviewed, 0);
  assert.equal(prs.unreviewedLines / prs.mergedLines, 2400 / 2460);
  assert.equal(prs.larger.agent, 3);
  assert.deepEqual(prs.oldestOpen, { repo: "fixture/one", number: 7, days: 20 });
  assert.deepEqual(insights.deriveObservations({ prs }).map((finding) => [finding.tone, finding.title]), [
    // Review findings are notes unless the user's own outcomes back them, so only the open one warns.
    ["warn", "1 loaded open PR older than two weeks"],
    ["info", "Agent PRs merged 10× faster than other PRs"],
    ["info", "Agent merges skip review more often"],
    ["info", "98% of merged lines landed without a recorded review"],
    ["info", "Larger PRs merged at least as fast as smaller ones"],
  ]);
  const few = insights.summarizePrPatterns(Object.fromEntries(Object.entries(sample).slice(1, 5)), "2026-03-02T00:00:00Z");
  assert.equal(few.smaller, null);
  assert.deepEqual(insights.deriveObservations({ prs: few }).map((finding) => finding.title), [
    "97% of merged lines landed without a recorded review",
  ]);
});

test("reports a weekly level shift only when it beats shuffled weeks", () => {
  const days = (count) => Array.from({ length: 112 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1) + i * 864e5).toISOString().slice(0, 10),
    contributionCount: count(i),
  }));
  const step = insights.summarizeTrajectory({ days: days((i) => (i < 56 ? 2 : 10)) });
  assert.equal(step.weeks, 16);
  assert.deepEqual([step.shift.weeksBefore, step.shift.before, step.shift.after, step.shift.clear], [8, 14, 70, true]);
  // Alternating weeks have no level change, so no split should pass.
  const alternating = insights.summarizeTrajectory({ days: days((i) => (Math.floor(i / 7) % 2 ? 6 : 1)) });
  assert.equal(alternating.shift.clear, false);
  // Every other day active: an active day is never followed by another, an idle day always is.
  const odd = insights.summarizeTrajectory({ days: days((i) => i % 2) });
  assert.equal(odd.afterActive.rate, 0);
  assert.equal(odd.afterIdle.rate, 1);
  assert.equal(insights.summarizeTrajectory({ days: days(() => 1).slice(0, 70) }).shift, null);
});

test("follows branches to pull requests and measures first human review", () => {
  const now = Date.parse("2026-03-20T12:00:00Z");
  const at = (h) => new Date(Date.parse("2026-03-01T00:00:00Z") + h * 36e5).toISOString();
  const ev = (type, payload, h, repo = "me/app") => ({ type, payload, created_at: at(h), repo: { name: repo } });
  const events = [
    ev("CreateEvent", { ref_type: "branch", ref: "fix/a" }, 0),
    ev("PullRequestEvent", { action: "opened", number: 1, pull_request: { head: { ref: "fix/a" } } }, 1),
    ev("CreateEvent", { ref_type: "branch", ref: "claude/b" }, 2),
    ev("PullRequestEvent", { action: "opened", number: 2 }, 3),
    ev("CreateEvent", { ref_type: "branch", ref: "codex/orphan" }, 4),
    ev("CreateEvent", { ref_type: "branch", ref: "fix/new" }, 24 * 18.9),
    ev("PullRequestEvent", { action: "opened", number: 3 }, 5),
  ];
  const review = (login, h, bot = false) => ({ login, at: at(h), bot });
  const pr = (number, extra) => ({ title: `PR ${number}`, repo: "me/app", number, author: "me", createdAt: at(1), reviews: extra.reviewList.length, ...extra });
  const prInfo = {
    "me/app#1": pr(1, { headRef: "fix/a", merged: true, state: "MERGED", mergedAt: at(30), mergedBy: "me", reviewList: [review("me", 2), review("ana", 7), review("bo", 9)] }),
    "me/app#2": pr(2, { headRef: "claude/b", merged: true, state: "MERGED", mergedAt: at(2), mergedBy: "me", reviewList: [review("codex-connector", 1.5, true)] }),
    "me/app#3": pr(3, { headRef: "x", merged: false, state: "CLOSED", reviewList: [review("ana", 4)] }),
  };
  const follow = insights.summarizeFollowThrough(events, prInfo, now);
  assert.equal(follow.branches, 4);
  assert.equal(follow.settled, 3, "a branch under two days old is not judged yet");
  assert.deepEqual(follow.withoutPr.map((b) => b.ref), ["codex/orphan"]);
  assert.equal(follow.agentWithoutPr, 1);
  assert.deepEqual(follow.outcomes, { merged: 2, closed: 1, open: 0, unknown: 0 });

  const flow = insights.summarizeReviewFlow(prInfo, "ME");
  assert.equal(flow.authored, 3);
  assert.equal(flow.withHumanReview, 2);
  assert.equal(flow.medianFirstReviewHours, 4.5, "own review at 1 h is skipped; waits are 6 h and 3 h");
  assert.deepEqual([flow.botOnly, flow.noHuman, flow.selfMerged, flow.reviewedBeforeMerge], [1, 1, 2, 1]);
  assert.deepEqual(flow.reviewers, [["ana", 2], ["bo", 1]]);
  assert.equal(insights.isBotLogin("dependabot[bot]"), true);
  assert.equal(insights.isBotLogin("robot"), false);
  assert.deepEqual(insights.deriveObservations({ trajectory: insights.summarizeTrajectory(null), follow: insights.summarizeFollowThrough([], {}), review: insights.summarizeReviewFlow({}, "") }), []);
});

test("flattens issue and pull request conversations and filters them", () => {
  const who = (login, type = "User") => ({ __typename: type, login });
  const data = { pullRequests: { issueCount: 4, nodes: [
    { __typename: "PullRequest", number: 4, title: "Add cache", prState: "MERGED", merged: true, repository: { nameWithOwner: "me/app" },
      comments: { totalCount: 3, nodes: [
        { author: who("ana"), createdAt: "2026-03-02T10:00:00Z", bodyText: "Looks keyed by login" },
        { author: who("Me"), createdAt: "2026-03-02T11:00:00Z", bodyText: "Fixed" },
      ] },
      reviews: { totalCount: 2, nodes: [
        { author: who("ana"), createdAt: "2026-03-02T09:00:00Z", bodyText: "", state: "APPROVED", comments: { totalCount: 0, nodes: [] } },
        { author: who("me"), createdAt: "2026-03-02T08:00:00Z", bodyText: "", state: "COMMENTED",
          comments: { totalCount: 6, nodes: [{ author: who("me"), createdAt: "2026-03-02T08:00:00Z", bodyText: "note", path: "a.js" }] } },
      ] } },
  ] }, issues: { issueCount: 1, nodes: [
    { __typename: "Issue", number: 9, title: "Crash", issueState: "CLOSED", repository: { nameWithOwner: "org/lib" },
      comments: { totalCount: 1, nodes: [{ author: who("helper", "Bot"), createdAt: "2026-03-01T00:00:00Z", bodyText: "Triaged" }, { author: null, createdAt: "bad", bodyText: "x" }] } },
    null,
  ] } };
  const conv = insights.flattenConversations(data, "me");
  assert.equal(conv.threads, 2);
  assert.equal(conv.matched, 5);
  assert.deepEqual(conv.searches, { issues: { loaded: 1, matched: 1 }, pullRequests: { loaded: 1, matched: 4 } });
  assert.deepEqual(conv.truncated, { comments: 1, reviews: 0, reviewComments: 1, threads: 1 }, "one thread, cut short two ways");
  // The empty COMMENTED review only wraps its inline comment; the unparseable date is dropped.
  assert.deepEqual(conv.items.map((c) => `${c.kind}:${c.author}`), ["comment:Me", "comment:ana", "review:ana", "inline:me", "comment:helper"]);
  assert.equal(conv.items[0].mine, true);
  assert.equal(conv.items[2].verdict, "approved");
  assert.equal(conv.items[0].thread.state, "merged");
  assert.equal(conv.items[4].thread.state, "closed");
  const count = (f, repo, q) => insights.filterConversations(conv.items, f, repo, q).length;
  assert.deepEqual([count("all"), count("others"), count("mine"), count("reviews"), count("bots")], [5, 3, 2, 2, 1]);
  assert.equal(count("all", "org/lib"), 1);
  assert.equal(count("all", "", "KEYED"), 1);
  assert.equal(count("all", "", "a.js"), 1);
  assert.deepEqual(insights.flattenConversations(null, "me").items, []);
  assert.equal(insights.flattenConversations(null, "me").usable, false);
  // One search missing still leaves the other usable, and it is reported as missing.
  const half = insights.flattenConversations({ issues: data.issues, pullRequests: null }, "me");
  assert.deepEqual([half.usable, half.threads, half.searches.pullRequests], [true, 1, null]);
  // A thread returned by both searches is listed once.
  const twice = insights.flattenConversations({ issues: data.issues, pullRequests: data.issues }, "me");
  assert.equal(twice.threads, 1);
});

test("finds the text behind comment events in the payload or the loaded conversations", () => {
  const event = (type, payload, at = "2026-03-02T10:00:00Z") => ({ id: "1", type, repo: { name: "me/app" }, created_at: at, payload });
  const thread = { repo: "me/app", number: 9 };
  const index = insights.conversationIndex([
    { kind: "comment", thread, author: "Me", at: "2026-03-02T10:00:40Z", body: "From the thread" },
    { kind: "comment", thread, author: "ana", at: "2026-03-02T10:00:00Z", body: "Someone else" },
  ], "me");
  const text = (e) => insights.eventText(e, index);
  assert.deepEqual(text(event("IssueCommentEvent", { issue: { number: 9 }, comment: { body: "Line one\r\n<!-- bot marker -->\r\n\r\n\r\nLine two" } })),
    { label: "Comment", text: "Line one\n\nLine two", clipped: 0, source: "event" });
  assert.equal(text(event("IssueCommentEvent", { issue: { number: 9 }, comment: { id: 5 } })).source, "conversation");
  assert.equal(text(event("IssueCommentEvent", { issue: { number: 9 }, comment: { id: 5 } })).text, "From the thread");
  assert.deepEqual(text(event("IssueCommentEvent", { issue: { number: 9 } }, "2026-03-02T10:05:00Z")), { label: "Comment", missing: true });
  assert.equal(text(event("IssueCommentEvent", { issue: { number: 9 }, comment: { body: null } })), null);
  assert.equal(text(event("PullRequestReviewEvent", { pull_request: { number: 9 } })), null, "reviews without text are common");
  assert.equal(text(event("PullRequestReviewEvent", { review: { state: "approved", body: "Ship it" } })).label, "Review");
  assert.equal(text(event("IssuesEvent", { action: "opened", issue: { body: "Description" } })).label, "Issue description");
  assert.equal(text(event("IssuesEvent", { action: "closed", issue: { body: "Description" } })), null);
  assert.equal(text(event("PushEvent", {})), null);
  // Removing one comment can rejoin "<!--" from what surrounds it; nothing hidden may survive.
  assert.equal(insights.cleanText("visible <!<!-- x -->-- hidden marker -->text"), "visible text");
  assert.equal(insights.cleanText("keep this <!-- unterminated"), "keep this");
  assert.equal(insights.cleanText("step one --> step two"), "step one --> step two");
  const long = text(event("CommitCommentEvent", { comment: { body: "x".repeat(20010) } }));
  assert.deepEqual([long.text.length, long.clipped], [20000, 10]);
  const events = [event("IssueCommentEvent", { issue: { number: 9 }, comment: { body: "Mentions the retry loop" } })];
  assert.equal(insights.filterEvents(events, "comment", "", "RETRY LOOP", false, {}, index).length, 1);
  assert.equal(insights.filterEvents(events, "comment", "", "absent", false, {}, index).length, 0);
});

test("cleans an event's text once per conversation index", () => {
  const event = { id: "1", type: "IssueCommentEvent", repo: { name: "me/app" }, created_at: "2026-03-02T10:00:00Z", payload: { issue: { number: 9 }, comment: { id: 5 } } };
  const thread = { repo: "me/app", number: 9 };
  const before = insights.conversationIndex([], "me");
  assert.deepEqual(insights.eventText(event, before), { label: "Comment", missing: true });
  // Conversations that load later can supply the text, so a new index is looked up again.
  const after = insights.conversationIndex([{ kind: "comment", thread, author: "me", at: "2026-03-02T10:00:30Z", body: "Found <!-- x --> later" }], "me");
  const found = insights.eventText(event, after);
  assert.equal(found.text, "Found  later");
  assert.equal(insights.eventText(event, after), found);
  assert.equal(insights.eventText(null, after), null);
});

test("withholds text if hidden comment markup still needs cleanup", () => {
  let body = "<!-- example -->";
  for (let i = 0; i < 12; i += 1) body = `<!${body}-- note -->`;
  assert.equal(insights.textInfo("Comment", `Before ${body} after`), null);
  assert.equal(insights.textInfo("Comment", "Before <!-- example --> after").text, "Before  after");
});

test("joins what a fine-grained and a classic token each returned for one account", () => {
  const events = insights.mergeTokenEvents([
    { slot: "fine-grained", events: [{ id: "1" }, { id: "2" }] },
    { slot: "classic", events: [{ id: "2" }, { id: "3" }, { id: "4" }, null] },
  ]);
  assert.deepEqual([events.events.map((e) => e.id), events.only], [["1", "2", "3", "4"], { "fine-grained": 1, classic: 2 }]);

  const load = (info, extra = {}) => ({ info, loaded: Object.keys(info).length, total: Object.keys(info).length, capped: false, partial: false, issue: "", days: 90, ...extra });
  const prs = insights.mergePullRequestLoads([
    { slot: "fine-grained", load: load({ "a/b#1": { title: "one" } }, { partial: true }) },
    { slot: "classic", load: load({ "a/b#1": { title: "one" }, "org/c#2": { title: "two" } }, { total: 5, capped: true, issue: "Page 2 did not load." }) },
  ]);
  assert.deepEqual(Object.keys(prs.info), ["a/b#1", "org/c#2"]);
  assert.deepEqual([prs.loaded, prs.total, prs.capped, prs.partial, prs.partialSlots, prs.only, prs.days],
    [2, 5, true, true, ["fine-grained"], { "fine-grained": 0, classic: 1 }, 90]);
  assert.equal(prs.issue, "With the classic token: Page 2 did not load.");

  const thread = (repo, number, comments) => ({ repository: { nameWithOwner: repo }, number, comments: { nodes: Array(comments).fill({}) } });
  const talk = insights.mergeConversationData([
    { slot: "fine-grained", data: { issues: { issueCount: 1, nodes: [thread("a/b", 1, 1)] }, pullRequests: null } },
    { slot: "classic", data: { issues: { issueCount: 2, nodes: [thread("a/b", 1, 3), thread("org/c", 2, 1)] }, pullRequests: { issueCount: 1, nodes: [thread("org/c", 9, 0)] } } },
  ]);
  assert.deepEqual(talk.only, { "fine-grained": 0, classic: 2 });
  assert.deepEqual(talk.data.issues.nodes.map((n) => [n.number, n.comments.nodes.length]), [[1, 3], [2, 1]], "the fuller copy of a shared thread is kept");
  assert.deepEqual([talk.data.issues.issueCount, talk.data.pullRequests.nodes.length], [2, 1]);

  const year = (restricted, errors) => ({ errors, data: { viewer: { contributionsCollection: { restrictedContributionsCount: restricted, contributionCalendar: { weeks: [] } } } } });
  const pick = (reads) => insights.pickContributionYear(reads)?.slot;
  assert.equal(pick([{ slot: "fine-grained", data: year(40) }, { slot: "classic", data: year(0) }]), "classic", "fewer hidden contributions wins");
  assert.equal(pick([{ slot: "fine-grained", data: year(0) }, { slot: "classic", data: year(0) }]), "fine-grained", "a tie keeps the fine-grained token");
  assert.equal(pick([{ slot: "fine-grained", data: year(0, [{ message: "partial" }]) }, { slot: "classic", data: year(9) }]), "classic", "a complete read beats a partial one");
  assert.equal(pick([{ slot: "fine-grained", data: { data: null } }]), undefined);

  const paired = insights.deriveSuggestions({ token: { kind: "classic", write: ["repo"], paired: true } }).items.find((s) => s.id === "fine-grained-token");
  assert.match(paired.title, /Narrow the classic token/);
  assert.equal(insights.deriveSuggestions({ token: { kind: "classic", write: [], paired: true } }).items.some((s) => s.id === "fine-grained-token"), false);
});

test("merges review requests while attributing each unique request to its token", () => {
  const request = (number, title) => ({ repository: { nameWithOwner: "me/app" }, number, title });
  const first = request(1, "first copy");
  const classicOnly = request(2, "classic only");
  const fine = { slot: "fine-grained", search: { nodes: [null, first, first], issueCount: 3 } };
  const classic = { slot: "classic", search: { nodes: [request(1, "second copy"), classicOnly], issueCount: 4 } };
  assert.deepEqual(insights.mergeReviewRequestSearches([fine, classic]), {
    search: { nodes: [first, classicOnly], issueCount: 4, limited: true },
    only: { "fine-grained": 0, classic: 1 },
  });
  assert.deepEqual(insights.mergeReviewRequestSearches([fine]).only, { "fine-grained": 1, classic: 0 });
});

test("a second token's unique pulls cannot conceal a cap in review requests or conversations", () => {
  const one = (number, issueCount) => ({ nodes: [{ __typename: "PullRequest", number, createdAt: "2026-10-01",
    repository: { nameWithOwner: "me/app" } }], issueCount });
  const loads = [{ slot: "fine-grained", search: one(1, 2) }, { slot: "classic", search: one(2, 1) }];
  const { search } = insights.mergeReviewRequestSearches(loads);
  const requests = insights.summarizeReviewRequests(search, "me", "2026-11-01");
  assert.deepEqual([requests.loaded, requests.total, requests.limited], [2, 2, true]);
  const talk = insights.mergeConversationData(loads.map(({ slot, search }) => ({ slot, data: { pullRequests: search } })));
  const conversations = insights.flattenConversations(talk.data, "me");
  assert.deepEqual([conversations.threads, conversations.matched, conversations.limitedPulls], [2, 2, true]);
});

test("checks group gaps and size correlations against random regrouping", () => {
  // Three tied values per group: a median gap would match every regrouping, so ranks are used.
  const at = (h) => new Date(Date.parse("2026-03-01T00:00:00Z") + h * 36e5).toISOString();
  const merged = (n, ref, hours, lines) => [`me/app#${n}`, { title: "t", repo: "me/app", number: n, merged: true, state: "MERGED", headRef: ref,
    reviews: ref.startsWith("claude/") ? 0 : 1, createdAt: at(0), mergedAt: at(hours), additions: lines, deletions: 0 }];
  const small = insights.summarizePrPatterns(Object.fromEntries([1, 2, 3].map((n) => merged(n, "claude/a", 1, 10)).concat([4, 5, 6].map((n) => merged(n, "fix/b", 10, 10)))));
  assert.equal(small.agentGapP, null, "3 v 3 separates in 2 of 20 splits at best, so it can never pass");
  assert.match(insights.deriveObservations({ prs: small }).find((o) => o.title.startsWith("Agent PRs merged")).detail, /Too few merges to tell this from chance/);
  const wide = insights.summarizePrPatterns(Object.fromEntries(Array.from({ length: 16 }, (_, i) => merged(i + 1, i < 8 ? "codex/a" : "fix/b", i < 8 ? 1 + i / 10 : 20 + i, 10))));
  assert.ok(wide.agentGapP < 0.01);

  const steps = insights.summarizePrPatterns(Object.fromEntries(Array.from({ length: 10 }, (_, i) => merged(i + 1, "fix/x", 2 + i * 10, 20 + i * 100))));
  assert.deepEqual([steps.sizeVsTime.rho, steps.sizeVsTime.n], [1, 10]);
  assert.ok(steps.sizeVsTime.p < 0.01);
  assert.equal(steps.largest[0].lines, 920);
  assert.equal(insights.summarizePrPatterns(Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => merged(n, "fix/x", n, n)))).sizeVsTime, null, "needs 8 merges");
  assert.equal(insights.rankCorrelation([1, 1, 1, 1], [1, 2, 3, 4]), null, "no variation, no correlation");
  assert.deepEqual([insights.quantile([1, 2, 3, 4], 0.75), insights.quantile([], 0.5)], [3.25, null]);
});

test("separates approvals from comment-only reviews and prefers searched outcomes", () => {
  const at = (h) => new Date(Date.parse("2026-03-01T00:00:00Z") + h * 36e5).toISOString();
  const rv = (login, h, state) => ({ login, at: at(h), state, bot: false });
  const pr = (number, state, mergedH, reviewList, repo = "me/app") => [`${repo}#${number}`, { title: "t", repo, number, author: "me", createdAt: at(0),
    state, merged: state === "MERGED", mergedAt: mergedH == null ? null : at(mergedH), mergedBy: "me", headRef: "fix/x", reviews: reviewList.length, reviewList }];
  const prInfo = Object.fromEntries([
    pr(1, "MERGED", 10, [rv("ana", 2, "approved")]),
    pr(2, "MERGED", 10, [rv("ana", 3, "commented")]),
    pr(3, "MERGED", 10, [rv("bo", 20, "approved")], "me/lib"), // approved only after the merge
    pr(4, "MERGED", 10, [rv("bo", 4, "changes_requested"), rv("bo", 6, "approved")], "me/lib"),
    pr(5, "MERGED", 10, []),
    pr(6, "CLOSED", null, []), pr(7, "CLOSED", null, []), pr(8, "OPEN", null, []), pr(9, "CLOSED", null, []),
  ]);
  const flow = insights.summarizeReviewFlow(prInfo, "me");
  assert.deepEqual([flow.states, flow.approvedBeforeMerge, flow.approved, flow.changesRequested, flow.noHuman], [true, 2, 3, 1, 1]);
  assert.deepEqual(flow.outcomes, { merged: 5, closed: 3, open: 1 });
  assert.deepEqual(flow.byRepo.map((r) => [r.repo, r.merged, r.noHuman, r.approved]), [["me/app", 3, 1, 1], ["me/lib", 2, 0, 1]]);
  const titles = insights.deriveObservations({ review: flow }).map((o) => o.title);
  assert.ok(titles.includes("2 of your 5 merges had a human review but no approval before merging"));
  assert.ok(titles.includes("3 of 8 finished pull requests you opened were closed without merging"));
  // Without review states, approval counts are unknown rather than zero.
  const old = insights.summarizeReviewFlow({ "me/app#1": { ...prInfo["me/app#1"], reviewList: [{ login: "ana", at: at(2), bot: false, state: null }] } }, "me");
  assert.deepEqual([old.states, old.approvedBeforeMerge], [false, null]);

  // The searched outcomes (3 of 8 closed) outrank the feed's (0 of 4), and the card says which source it used.
  const feed = { outcomes: { merged: 4, closed: 0, open: 0 }, closed: [], settled: 0, withoutPr: [] };
  const agree = insights.deriveSuggestions({ login: "me", review: flow, follow: feed }).checked.find((c) => c.id === "agree-before-building");
  assert.deepEqual([agree.status, agree.source], ["shown", "Pull requests you opened"]);
  const onlyFeed = insights.deriveSuggestions({ login: "me", follow: { outcomes: { merged: 2, closed: 2, open: 0 }, closed: [{ repo: "me/app", number: 9, agent: true }], settled: 0, withoutPr: [] } });
  const item = onlyFeed.items.find((s) => s.id === "agree-before-building");
  assert.deepEqual([item.source, item.targets.map((t) => t.text)], ["Recent events", ["me/app #9 (agent)"]]);
});

test("suggests answering other people's pull requests within a day", () => {
  const at = (h) => new Date(Date.parse("2026-03-01T00:00:00Z") + h * 36e5).toISOString();
  const reviewed = (hours) => Object.fromEntries(hours.map((h, i) => [`org/x#${i}`, { title: "t", author: i % 2 ? "zed" : "yan", createdAt: at(0), myFirstReviewAt: at(h) }]));
  const rule = (collab) => insights.deriveSuggestions({ login: "me", collab });
  const status = (collab) => rule(collab).checked.find((c) => c.id === "answer-review-requests").status;
  assert.equal(status(null), "unavailable");
  assert.equal(status(insights.summarizeCollaboration({}, reviewed([30, 40, 50, 60]), "me")), "short", "needs 5 timed reviews");
  assert.equal(status(insights.summarizeCollaboration({}, reviewed([2, 3, 4, 5, 30]), "me")), "clear");
  const slow = rule(insights.summarizeCollaboration({}, reviewed([30, 40, 50, 60, 70, 80]), "me")).items.find((s) => s.id === "answer-review-requests");
  assert.equal(slow.basis, "6 pull requests by other people that you reviewed");
  assert.deepEqual(slow.targets.map((t) => t.text), ["zed: median 3 days across 3", "yan: median 2 days across 3"]);
  assert.deepEqual(slow.reading, ["google-speed"]);
});

// Outcome fixtures: hours from a fixed start, one repository, authored by "me".
function outcomeRow(number, openedH, life, lines, extra = {}) {
  const at = (h) => new Date(Date.parse("2026-03-01T12:00:00Z") + h * 36e5).toISOString();
  return [`me/app#${number}`, { title: `Change ${number}`, repo: "me/app", number, author: "me", headRef: "work",
    createdAt: at(openedH), state: life == null ? "OPEN" : extra.closed ? "CLOSED" : "MERGED", merged: life != null && !extra.closed,
    mergedAt: life != null && !extra.closed ? at(openedH + life) : null, closedAt: life == null ? null : at(openedH + life),
    additions: lines, deletions: 0, reviews: 0, reviewList: [], ...extra.fields }];
}
const outcomeNow = new Date(Date.parse("2026-03-01T12:00:00Z") + 1000 * 36e5).toISOString();

test("a fix title needs one unambiguous reference, even when only one earlier merge loaded", () => {
  const earlier = outcomeRow(1, 0, 2, 10);
  const later = outcomeRow(2, 2, 1, 20);
  function read(title, rows = [earlier, later], at = 5) {
    const fix = outcomeRow(3, at, null, 5, { fields: { title } });
    return insights.summarizeOutcomes(Object.fromEntries([...rows, fix]), "me", outcomeNow).rework;
  }
  const unnamed = read("Fix parsing", [earlier]);
  assert.equal(unnamed.followed, 0);
  assert.equal(unnamed.unassigned[0].candidates, 1);
  for (const title of ["Fix parsing", "Fix #99", "Fix #1 and #2", "Fix #1 and #99", "Fix other/app#1", "Fix #1abc", "Fix #1_2", "Fix ##1", "Fix #1 and #2ff", 'Revert "Unknown"', 'Fix #2 "Change 1"']) {
    const r = read(title);
    assert.equal(r.followed, 0, title);
    assert.deepEqual(r.unassigned.map((f) => [f.number, f.candidates]), [[3, 2]]);
  }
  assert.equal(read("Fix #1", [earlier, later], 75).followed, 0, "an expired reference cannot transfer to #2");
  assert.equal(read("Fix #1", [earlier, later], 74).followed, 1, "the 72-hour boundary counts");
  for (const title of ["[UI] Fix #1", "fix(core): me/app#1", 'Revert "Change 1"']) {
    assert.deepEqual(read(title).examples.map((x) => [x.number, x.by]), [[1, 3]], title);
  }
  const duplicate = outcomeRow(2, 2, 1, 20, { fields: { title: "Change 1" } });
  assert.equal(read('Revert "Change 1"', [earlier, duplicate]).followed, 0);
  assert.equal(read("Fix #1", [earlier], 2).followed, 0, "a simultaneous opening is not later");
});

test("timing-only fixes cannot score an agent, praise a clean record or change a saved trial", () => {
  const rows = Array.from({ length: 8 }, (_, i) => outcomeRow(i + 1, i, 1, 20, { fields: { headRef: "codex/a" } }));
  rows.push(outcomeRow(9, 10, null, 10, { fields: { title: "Fix parsing" } }));
  const info = Object.fromEntries(rows);
  const outcomes = insights.summarizeOutcomes(info, "me", outcomeNow);
  const agents = insights.summarizeAgentOps(info, "me", outcomeNow, outcomes);
  assert.equal(agents.total.followed, 0);
  assert.equal(outcomes.rework.unassigned.length, 1);
  assert.ok(!insights.deriveObservations({ outcomes }).some((o) => o.tone === "good" && /fix/.test(o.title)));
  const current = insights.snapshotOf(outcomes);
  assert.equal(current.namedFixRate, 0);
  const weeks = insights.summarizeSnapshots({ "2026-03-02": { reworkRate: 0.5, merged: 5 } }, current, "2026-03-09");
  assert.equal(insights.trialSeries("trace-follow-up-fixes", "2026-03-03", weeks), null);
  assert.equal(weeks.rows.find((r) => r.key === "merged").points.length, 2);
});

test("counts follow-up fixes, the user's own merge baseline, and what slow pull requests did", () => {
  const rows = [];
  // Eight large agent merges, each followed six hours later by a small fix, then eight small reviewed ones.
  for (let i = 0; i < 8; i += 1) {
    rows.push(outcomeRow(1 + i * 2, i * 48, 2, 800 + i, { fields: { headRef: "claude/big" } }));
    rows.push(outcomeRow(2 + i * 2, i * 48 + 8, 1, 10 + i, { fields: { title: i === 0 ? 'Revert "Change 1"' : i === 1 ? "Fix #3 crash" : `fix: follow-up for #${1 + i * 2}` } }));
  }
  for (let i = 0; i < 8; i += 1) rows.push(outcomeRow(17 + i, 400 + i * 24, 1, 40 + i, { fields: { reviews: 1 } }));
  rows.push(outcomeRow(25, 700, 100, 300), outcomeRow(26, 701, 110, 310), outcomeRow(27, 702, 120, 320));
  rows.push(outcomeRow(28, 600, 90, 50, { closed: true }), outcomeRow(29, 610, 95, 50, { closed: true }));
  // Two still open, and one merged nine hours ago, too recent for a follow-up to have had its chance.
  rows.push(outcomeRow(30, 500, null, 60), outcomeRow(31, 950, null, 60), outcomeRow(32, 990, 1, 5));
  const prInfo = Object.fromEntries(rows);
  const o = insights.summarizeOutcomes(prInfo, "me", outcomeNow);
  const group = (key) => o.rework.groups.find((g) => g.key === key);

  assert.deepEqual([o.authored, o.merged, o.rework.settled, o.rework.followed, o.rework.unassigned.length], [32, 28, 27, 8, 0]);
  assert.deepEqual(o.rework.examples[0], { repo: "me/app", number: 15, lines: 807, agent: true, by: 16, hours: 6 });
  assert.deepEqual([group("agent").a, group("agent").b], [{ label: "Agent pull requests", n: 8, followed: 8 }, { label: "Other pull requests", n: 19, followed: 0 }]);
  assert.deepEqual([group("size").a.followed, group("size").a.n, group("size").b.followed], [8, 13, 0]);
  // Several comparisons share the 5% bar. The hour-of-day group depends on the local time zone, so its presence is not pinned.
  assert.ok(o.rework.tested >= 3 && Math.abs(o.rework.bar - 0.05 / o.rework.tested) < 1e-12);
  assert.ok(group("agent").clear && group("size").clear && !group("review").clear, "8 of 19 unreviewed against 0 of 8 reviewed does not clear the shared bar");
  assert.equal(group("speed"), undefined, "no merge was faster than the median, so there is nothing to compare");

  assert.deepEqual([o.baseline.n, o.baseline.medianHours, o.baseline.p75Hours], [28, 1, 2]);
  assert.ok(Math.abs(o.overdueAfterHours - 31.4) < 1e-6);
  assert.deepEqual(o.overdue.map((p) => p.number), [30, 31]);
  assert.deepEqual([o.late.slow, o.late.quick], [{ n: 5, merged: 3 }, { n: 25, merged: 25 }]);
  assert.deepEqual([o.flow.peak, o.flow.openNow.length, o.flow.unknownEnd], [{ count: 5, at: "2026-03-30" }, 2, 0]);

  // A closed pull request saved before close times were read has no known end, and is left out of open work.
  const legacy = insights.summarizeOutcomes({ ...prInfo, "me/app#28": { ...prInfo["me/app#28"], closedAt: undefined } }, "me", outcomeNow);
  assert.deepEqual([legacy.flow.unknownEnd, legacy.flow.counted], [1, 31]);
  // Fewer than six merges set no baseline, and other people's pull requests are not the user's outcomes.
  const few = insights.summarizeOutcomes(Object.fromEntries(rows.slice(0, 4)), "me", outcomeNow);
  assert.deepEqual([few.baseline, few.overdue, few.late], [null, [], null]);
  assert.equal(insights.summarizeOutcomes(prInfo, "someone-else", outcomeNow).authored, 0);

  const prs = insights.summarizePrPatterns(prInfo, outcomeNow);
  const review = insights.summarizeReviewFlow(prInfo, "me");
  const observations = insights.deriveObservations({ prs, review, outcomes: o });
  const tone = (id) => observations.find((f) => f.id === id)?.tone;
  // The agent finding warns because agent merges needed fixes more often; the review finding stays a note.
  assert.deepEqual([tone("fixes-follow-merges"), tone("open-too-long"), tone("agent-skip-review"), tone("unreviewed-lines")], ["warn", "warn", "warn", "info"]);
  assert.ok(!observations.some((f) => f.title.includes("older than two weeks")), "the user's own baseline replaces the fixed two weeks");

  const s = insights.deriveSuggestions({ login: "me", now: outcomeNow, prPatterns: prs, review, prInfo, outcomes: o, observations });
  assert.deepEqual(s.items.map((i) => [i.tone, i.confirmed, i.id]), [
    ["warn", true, "settle-stale-prs"], ["warn", true, "trace-follow-up-fixes"], ["warn", false, "review-before-merge"], ["info", true, "smaller-prs"],
  ]);
  const trace = s.items[1];
  assert.deepEqual(trace.patterns, [{ id: "fixes-follow-merges", title: "Fix titles named 8 of your 27 settled merges within 3 days" }]);
  assert.deepEqual(trace.reading, ["dora-metrics", "brown-2001"]);
  assert.equal(trace.targets[0].text, "me/app #15 (807 lines, agent): #16 followed after 6.0 h");
  assert.match(trace.act[1][0], /^Start with agent pull requests/);
  assert.match(s.items[0].seen, /^2 pull requests you opened have been open longer than 31 h\. 90% of your 28 merges finished within 31 h/);
  // The agent rule ends in the same advice as the review rule, so it is shown inside it.
  const second = s.items[2];
  assert.deepEqual(second.folded, ["Review agent pull requests like a colleague's work"]);
  assert.equal(second.also.length, 1);
  assert.ok(second.reading.includes("perry-2023") && second.reading.includes("bacchelli-2013"));
  assert.equal(s.checked.find((c) => c.id === "review-agent-branches").status, "folded");
  assert.deepEqual(s.links["agent-skip-review"], { id: "review-before-merge", title: "Get a second look before merging" });
  assert.equal(s.links["open-too-long"].id, "settle-stale-prs");

  // Two review requests that have waited three days add a card about items open now. It sorts ahead of the
  // patterns in past work, though it is a note, and those keep the order above.
  const asked = new Date(Date.parse(outcomeNow) - 3 * 864e5).toISOString();
  const requests = { items: [21, 22].map((number) => ({ repo: "o/lib", number, title: "Ask", author: "mira", draft: false, at: asked, hours: 72, direct: true, since: "request" })) };
  const waiting = insights.summarizeWaiting({ requests, conversations: { items: [] }, prInfo, login: "me", now: outcomeNow });
  const now = insights.deriveSuggestions({ login: "me", now: outcomeNow, prPatterns: prs, review, prInfo, outcomes: o, observations, waiting });
  assert.deepEqual(now.items.map((i) => [i.now, i.tone, i.confirmed, i.id]), [
    [true, "warn", true, "settle-stale-prs"], [true, "info", false, "unstick-open-prs"],
    [false, "warn", true, "trace-follow-up-fixes"], [false, "warn", false, "review-before-merge"], [false, "info", true, "smaller-prs"],
  ]);
});

test("suggests a limit on open work only when it tracks time to merge beyond chance", () => {
  const rule = (o) => insights.deriveSuggestions({ login: "me", outcomes: o });
  const status = (o) => rule(o).checked.find((c) => c.id === "limit-open-work").status;
  // Eight opened one at a time merge in an hour; six opened on top of each other take days.
  const alone = Array.from({ length: 8 }, (_, i) => outcomeRow(1 + i, i * 24, 1, 50));
  const piled = Array.from({ length: 6 }, (_, i) => outcomeRow(20 + i, 300 + i, 100 + i * 10, 50));
  const o = insights.summarizeOutcomes(Object.fromEntries([...alone, ...piled, outcomeRow(40, 900, null, 50)]), "me", outcomeNow);
  assert.deepEqual(o.flow.split, { cut: 0, quiet: { n: 9, medianHours: 1 }, busy: { n: 5, medianHours: 130 } });
  assert.ok(o.flow.load.rho > 0.8 && o.flow.load.p < 0.01);
  assert.equal(o.flow.peak.count, 6);
  const item = rule(o).items.find((i) => i.id === "limit-open-work");
  assert.deepEqual([item.tone, item.confirmed, item.reading, item.targets.map((t) => t.text)], ["info", true, ["dora-wip"], ["me/app #40: open 4 days"]]);
  assert.match(item.act[0][0], /^Try a limit of 1 open pull request for two weeks/);

  assert.equal(status(null), "unavailable");
  assert.equal(status(insights.summarizeOutcomes(Object.fromEntries(alone.slice(0, 5)), "me", outcomeNow)), "short", "needs 8 merges");
  // Open work that never varies has no correlation, and nothing to suggest.
  assert.equal(status(insights.summarizeOutcomes(Object.fromEntries(alone), "me", outcomeNow)), "clear");
});

test("holds every chance check on the page to one Holm bar", () => {
  const prs = { agentGapP: 0.004, agentReviewP: 0.03, sizeVsTime: { p: 0.001, rho: 0.5, n: 20 } };
  const outcomes = { flow: { load: { p: 0.2 } }, late: null, split: null, rework: { groups: [] } };
  const chance = insights.chanceBudget({ prs, outcomes });
  assert.equal(chance.tested, 4);
  assert.deepEqual(chance.entries.map((t) => [t.key, t.clear]), [["size-time", true], ["agent-gap", true], ["agent-review", false], ["open-work", false]]);
  // 0.03 passes alone at 5% but not at 5% / 2 after two smaller results.
  assert.equal(chance.entries[2].bar, 0.025);
  assert.match(insights.deriveObservations({ prs: { ...prs, agent: { count: 3, unreviewed: 3, medianHours: 1 }, other: { count: 3, unreviewed: 0, medianHours: 1 }, merged: 0 }, chance })
    .find((o) => o.id === "agent-skip-review").detail, /does not clear the bar shared by every chance check/);
});

test("splits time to merge at the last commit and summarizes saved weeks", () => {
  const info = {};
  for (let i = 0; i < 6; i += 1) {
    const created = Date.parse("2026-03-01T00:00:00Z") + i * 864e5;
    info[`me/r#${i}`] = { title: `Change ${i}`, repo: "me/r", number: i + 1, author: "me", merged: true, state: "MERGED",
      createdAt: new Date(created).toISOString(), mergedAt: new Date(created + 10 * 36e5).toISOString(),
      // Work for 2 hours, then 8 hours waiting; the first one's last commit predates the pull request.
      lastCommitAt: new Date(created + (i ? 2 : -5) * 36e5).toISOString(), additions: 1, deletions: 0, reviews: 0 };
  }
  const o = insights.summarizeOutcomes(info, "me", "2026-04-01T00:00:00Z");
  assert.equal(o.split.n, 6);
  assert.equal(o.split.workingHours, 2);
  assert.equal(o.split.waitingHours, 8);
  assert.equal(o.split.waitingShare, (8 * 5 + 10) / 60);
  assert.ok(insights.deriveObservations({ outcomes: o }).some((f) => f.id === "merges-wait-after-work"));
  const snap = insights.summarizeSnapshots({ "2026-02-02": { medianMergeHours: 30 }, "2026-03-02": { medianMergeHours: 20 }, junk: { merged: 1 } },
    insights.snapshotOf(o), "2026-03-30");
  const row = snap.rows.find((r) => r.key === "medianMergeHours");
  assert.deepEqual([snap.weeks, row.first.value, row.back.value, row.latest.value], [3, 30, 20, 10]);
});

test("sorts suggestions by card state and brings a dismissed card back when its number gets worse", () => {
  const item = (id, metric) => ({ id, title: id, metric, targets: [], also: [], why: [], act: [] });
  const suggestions = {
    items: [item("a", { unit: "share", value: 0.2, label: "A" }), item("b", { unit: "share", value: 0.7, label: "B" }),
      item("c", null), item("d", { unit: "count", value: 3, label: "D" }), item("fine-grained-token", null)],
    checked: ["a", "b", "c", "d", "fine-grained-token", "e"].map((id) => ({ id, title: id, status: id === "e" ? "clear" : "shown",
      metric: id === "e" ? { unit: "hours", value: 5, label: "E" } : undefined })),
    links: { fa: { id: "c" }, fb: { id: "a" } },
  };
  const now = "2026-11-21T00:00:00Z";
  const r = insights.applyCardStates(suggestions, {
    a: { state: "trying", at: "2026-11-01T00:00:00Z", metric: { unit: "share", value: 0.4, label: "A" } },
    b: { state: "dismissed", at: "2026-11-10T00:00:00Z", metric: { unit: "share", value: 0.3, label: "B" } }, // 30% → 70%: back
    c: { state: "snoozed", at: "2026-11-20T00:00:00Z", until: "2026-11-27T00:00:00Z" },
    d: { state: "dismissed", at: "2026-11-10T00:00:00Z", metric: { unit: "count", value: 2, label: "D" } }, // 2 → 3: not enough
    e: { state: "trying", at: "2026-11-01T00:00:00Z", metric: { unit: "hours", value: 30, label: "E" } }, // no longer shown
    "fine-grained-token": { state: "dismissed", at: "2026-11-10T00:00:00Z" },
  }, now);
  assert.deepEqual(r.items.map((i) => i.id), ["a", "b", "fine-grained-token"]);
  assert.deepEqual([r.items[0].trying.then, r.items[0].trying.now], ["40%", "20%"]);
  assert.deepEqual([r.items[1].returned.then, r.items[1].returned.now], ["30%", "70%"]);
  assert.deepEqual([r.snoozed.map((x) => x.id), r.dismissed.map((x) => x.id)], [["c"], ["d"]]);
  assert.deepEqual(r.trying.map((t) => [t.id, t.showing, t.then, t.now, t.better]), [["a", true, "40%", "20%", true], ["e", false, "30 h", "5.0 h", true]]);
  assert.deepEqual(Object.keys(r.links), ["fb"]);
});

test("compares a card's saved number only with the same measure", () => {
  const item = (id, metric) => ({ id, title: id, metric, targets: [], also: [], why: [], act: [] });
  const now = "2026-11-21T00:00:00Z";
  // settle-stale-prs counts open pull requests past two weeks until 6 merges, then past your usual merge time.
  const older = { unit: "count", value: 3, label: "Open pull requests older than two weeks" };
  const overdue = { unit: "count", value: 8, label: "Open pull requests past your usual merge time" };
  const suggestions = { items: [item("s", overdue), item("t", overdue)], links: {},
    checked: ["s", "t"].map((id) => ({ id, title: id, status: "shown" })) };
  const r = insights.applyCardStates(suggestions, {
    s: { state: "dismissed", at: "2026-11-01T00:00:00Z", metric: older },
    t: { state: "trying", at: "2026-11-01T00:00:00Z", metric: older },
  }, now);
  assert.deepEqual(r.dismissed.map((x) => x.id), ["s"], "3 then and 8 now measure different things");
  assert.equal(r.items.find((i) => i.id === "t").trying.then, null);
  assert.deepEqual(r.trying.map((t) => [t.then, t.now, t.better, t.started]),
    [[null, "8", null, { label: older.label, value: "3" }]]);
});

test("a repository view counts closed-unmerged pull requests in that repository only", () => {
  const pr = (repo, number, merged) => ({ repo, number, title: `PR ${number}`, author: "me", merged, state: merged ? "MERGED" : "CLOSED",
    createdAt: "2026-10-01T00:00:00Z", mergedAt: merged ? "2026-10-02T00:00:00Z" : null, closedAt: merged ? null : "2026-10-03T00:00:00Z",
    reviews: 0, reviewList: [], additions: 10, deletions: 1, headRef: "x" });
  const info = {};
  for (let i = 1; i <= 4; i += 1) info[`me/a#${i}`] = pr("me/a", i, true);
  for (let i = 1; i <= 7; i += 1) info[`me/b#${i}`] = pr("me/b", i, i > 3);
  const now = "2026-11-26T12:00:00Z";
  const view = (prInfo, scope) => {
    const s = insights.deriveSuggestions({ login: "me", now, scope, review: insights.summarizeReviewFlow(prInfo, "me"), prInfo, observations: [] });
    const r = insights.applyCardStates(s, {}, now, scope);
    return [r.checked.find((c) => c.id === "agree-before-building").status, r.items.find((i) => i.id === "agree-before-building")?.key];
  };
  assert.deepEqual(view(info, null), ["clear", undefined], "3 of 11 is under 30%");
  assert.deepEqual(view(insights.scopePullRequests(info, "me/b"), "me/b"), ["shown", "agree-before-building@me/b"]);
  assert.equal(insights.ACCOUNT_RULES.has("agree-before-building"), false);
});

test("a contribution year that did not load is not a break", () => {
  const year = (y, active) => {
    const days = [];
    for (let t = Date.UTC(y, 0, 1); t <= Date.UTC(y, 11, 31); t += 864e5) {
      const date = new Date(t).toISOString().slice(0, 10);
      days.push({ date, contributionCount: active(date) ? 1 : 0 });
    }
    return { contributionCalendar: { weeks: [{ contributionDays: days }] } };
  };
  const loaded = { 2023: year(2023, () => true), 2025: year(2025, () => true), 2026: year(2026, (d) => d <= "2026-11-26") };
  assert.equal(insights.summarizeContributionHistory(loaded, "2026-11-26", "2015-01-01T00:00:00Z").bestGap.days, 0);
  loaded[2024] = year(2024, (d) => d < "2024-03-01" || d > "2024-03-10");
  assert.deepEqual(insights.summarizeContributionHistory(loaded, "2026-11-26", "2015-01-01T00:00:00Z").bestGap,
    { days: 10, start: "2024-02-29", end: "2024-03-11" });
});

test("star dates need to cover every current star before suggesting a README check", () => {
  const now = "2026-11-26T12:00:00Z";
  const old = "2026-10-01T00:00:00Z";
  const recent = "2026-11-25T12:00:00Z";
  const read = (dates, count = 2, saved) => {
    const fp = { repos: [{ full_name: "me/a", stargazers_count: count }], stars: { "me/a": dates },
      traffic: { "me/a": { views: { count: 30, uniques: 20 }, clones: {}, referrers: [] } } };
    const footprint = insights.summarizeFootprint(fp, saved, now);
    const card = insights.deriveSuggestions({ login: "me", now, footprint }).checked.find((x) => x.id === "readme-first-screen");
    const r = footprint.rows[0];
    return [r.stars14, r.stars30, card.status];
  };
  for (const bad of [undefined, [], [old], [old, null], [old, "bad"], [old, "2027-01-01T00:00:00Z"], [old, old, old]]) {
    assert.deepEqual(read(bad), [null, null, "unavailable"]);
  }
  assert.deepEqual(read([], 2, { repos: { "me/a": { counts: { "2026-10-26": [1, 0] } } } }), [null, 1, "unavailable"]);
  assert.deepEqual(read([], 0), [0, 0, "shown"]);
  assert.deepEqual(read([old, old]), [0, 0, "shown"]);
  assert.deepEqual(read([old, recent]), [1, 1, "clear"]);
});

test("traffic days no read covered stay unknown and hold back the four-week trend", () => {
  const now = "2026-11-26T12:00:00Z";
  const day = (o) => new Date(Date.parse(now) - o * 864e5).toISOString().slice(0, 10);
  const today = [];
  for (let o = 13; o >= 0; o -= 1) today.push({ timestamp: `${day(o)}T00:00:00Z`, count: 20, uniques: 5 });
  const live = (views) => ({ views: { count: 280, uniques: 70, views }, clones: {}, referrers: [] });
  const fp = { repos: [{ full_name: "me/a", stargazers_count: 0 }], stars: { "me/a": [] }, traffic: { "me/a": live(today) } };
  // Each read saved its 14 days, with zero for a day GitHub left out. Day 40 had no views.
  const views = {};
  for (let o = 63; o >= 14; o -= 1) views[day(o)] = o === 40 ? [0, 0] : [o >= 28 ? 10 : 20, 5];
  const read = insights.summarizeFootprint(fp, { repos: { "me/a": { views } } }, now);
  assert.deepEqual(read.trend, { last: 560, prev: 270, change: 29 / 27 }, "a read day without views counts as zero");
  assert.equal(read.gaps, 0);
  // No read covered days 35 to 41, so they are unknown, not zero, whatever else was saved on them.
  const missed = { ...views };
  for (let o = 41; o >= 35; o -= 1) delete missed[day(o)];
  const counts = Object.fromEntries(Object.keys(views).map((d) => [d, [0, 0]]));
  const gap = insights.summarizeFootprint(fp, { repos: { "me/a": { views: missed, counts } } }, now);
  assert.equal(gap.trend, null);
  assert.equal(gap.gaps, 7);
  assert.equal(gap.findings.some((f) => /over four weeks/.test(f.title)), false);
  assert.equal(gap.weeks.find((w) => w.start === day(34)).known, true, "the week ending day 28 has read days");
  assert.equal(gap.weeks.find((w) => w.start === day(41)).known, false, "no day of the week ending day 35 was read");
  // A second repository read only today says nothing about its earlier days, and it was not tracked
  // then, so it does not hold the first one back. One with a hole in its own saved days does.
  const two = { repos: [...fp.repos, { full_name: "me/b", stargazers_count: 0 }], stars: { "me/a": [], "me/b": [] },
    traffic: { "me/a": live(today), "me/b": live([]) } };
  assert.equal(insights.summarizeFootprint(two, { repos: { "me/a": { views } } }, now).trend.prev, 270);
  const holed = { [day(60)]: [100, 9], [day(20)]: [100, 9] };
  const held = insights.summarizeFootprint(two, { repos: { "me/a": { views }, "me/b": { views: holed, counts } } }, now);
  assert.equal(held.trend, null, "me/b was not read between its saved days");
  assert.equal(held.findings.some((f) => /over four weeks/.test(f.title)), false);
});

test("scopes suggestions to one repository and keys card states per view", () => {
  const pr = (repo, number, merged) => [`${repo}#${number}`, { title: "T", repo, number, author: "me", merged, state: merged ? "MERGED" : "OPEN" }];
  const info = Object.fromEntries([pr("me/a", 1, true), pr("me/a", 2, true), pr("me/a", 3, true), pr("me/a", 4, false),
    pr("me/b", 1, true), pr("me/b", 2, true), pr("me/c", 1, true), pr("me/c", 2, true), pr("me/c", 3, true), pr("me/c", 4, true)]);
  assert.deepEqual(insights.scopeRepos(info, "me").map((r) => [r.repo, r.merged, r.opened]), [["me/c", 4, 4], ["me/a", 3, 4]]);
  assert.deepEqual(Object.keys(insights.scopePullRequests(info, "me/b")), ["me/b#1", "me/b#2"]);
  assert.equal(insights.cardKey("smaller-prs", "me/a"), "smaller-prs@me/a");
  assert.equal(insights.cardKey("late-night-review", "me/a"), "late-night-review");
  const item = (id) => ({ id, title: id, metric: null, targets: [], also: [], why: [], act: [] });
  const suggestions = { items: [item("smaller-prs"), item("late-night-review")], checked: [], links: {} };
  const states = { "smaller-prs@me/a": { state: "dismissed", at: "2026-11-20T00:00:00Z" }, "late-night-review": { state: "dismissed", at: "2026-11-20T00:00:00Z" } };
  // In me/a both are set aside; in the account view only the account-wide one is; in me/c the same.
  assert.deepEqual(insights.applyCardStates(suggestions, states, "2026-11-21T00:00:00Z", "me/a").items.map((i) => i.key), []);
  assert.deepEqual(insights.applyCardStates(suggestions, states, "2026-11-21T00:00:00Z").items.map((i) => i.key), ["smaller-prs"]);
  assert.deepEqual(insights.applyCardStates(suggestions, states, "2026-11-21T00:00:00Z", "me/c").items.map((i) => i.key), ["smaller-prs@me/c"]);
});

test("reads a trial's weekly snapshots from the week it started", () => {
  const snaps = insights.summarizeSnapshots({
    "2026-10-26": { medianMergeHours: 30, waitingShare: 0.5 },
    "2026-11-02": { medianMergeHours: 28 },
    "2026-11-09": { medianMergeHours: 18 },
  }, { medianMergeHours: 9 }, "2026-11-16");
  const s = insights.trialSeries("limit-open-work", "2026-11-05T12:00:00Z", snaps);
  assert.deepEqual([s.start, s.values.map((v) => v.text), s.better], ["2026-11-02", ["28 h", "18 h", "9.0 h"], true]);
  // One saved week is not a series, an unmapped rule has none, and a repository view ignores account weeks.
  assert.equal(insights.trialSeries("merge-finished-work", "2026-11-05T12:00:00Z", snaps), null);
  assert.equal(insights.trialSeries("smaller-prs", "2026-11-05T12:00:00Z", snaps), null);
  const sug = { items: [], checked: [{ id: "limit-open-work", title: "L", status: "clear", metric: { unit: "hours", value: 9, label: "M" } }], links: {} };
  const st = { at: "2026-11-05T12:00:00Z", state: "trying", metric: { unit: "hours", value: 28, label: "M" } };
  assert.equal(insights.applyCardStates(sug, { "limit-open-work": st }, null, null, snaps).trying[0].series.weeks, 3);
  assert.equal(insights.applyCardStates(sug, { "limit-open-work@me/a": st }, null, "me/a", snaps).trying[0].series, null);
});

test("starts review clocks when a draft is ready or a reviewer is asked", () => {
  const H = 36e5;
  const c = Date.parse("2026-10-01T00:00:00Z");
  const iso = (h) => new Date(c + h * H).toISOString();
  const pr = (number, author, reviews, timeline) => insights.normalizePullRequest({
    title: `T${number}`, state: "MERGED", merged: true, createdAt: iso(0), mergedAt: iso(100), closedAt: iso(100), additions: 1, deletions: 1,
    headRefName: "x", author: { login: author }, mergedBy: { login: author },
    reviews: { totalCount: reviews.length, nodes: reviews.map(([who, h]) => ({ submittedAt: iso(h), state: "APPROVED", author: { __typename: "User", login: who } })) },
    timelineItems: timeline && { totalCount: timeline.length, nodes: timeline.map(([type, h, who]) => (type === "ready"
      ? { __typename: "ReadyForReviewEvent", createdAt: iso(h) }
      : { __typename: "ReviewRequestedEvent", createdAt: iso(h), requestedReviewer: who ? { __typename: "User", login: who } : { __typename: "Team" } })) },
  }, "o/r", number, "search");
  const info = {
    a: pr(1, "me", [["mira", 60]], [["ready", 48]]), // a draft marked ready at 48 h: waits 12 h
    b: pr(2, "me", [["mira", 10]], [["ready", 48]]), // reviewed while still a draft: from opening
    c: pr(3, "me", [["tomas", 30]], [["request", 20, "tomas"]]), // the pull request's wait ignores the request
    d: pr(4, "me", [["tomas", 5]], null), // no timeline read
  };
  assert.equal(info.a.readyAt, iso(48));
  assert.equal("timelineItems" in info.a, false);
  const flow = insights.summarizeReviewFlow(info, "me");
  assert.equal(flow.medianFirstReviewHours, 11);
  assert.deepEqual([flow.clocks, flow.noTimeline], [{ request: 0, ready: 1, opened: 3 }, 1]);
  // Per reviewer, the request to that person starts the clock: tomas answered in 10 h and 5 h.
  const theirs = pr(9, "mira", [["me", 46]], [["request", 40, "me"]]);
  theirs.myFirstReviewAt = iso(46);
  const collab = insights.summarizeCollaboration(info, { t: theirs }, "me", { complete: true });
  assert.equal(collab.people.find((p) => p.login === "tomas").inMedianHours, 7.5);
  assert.deepEqual([collab.outMedianHours, collab.outClocks], [6, { request: 1, ready: 0, opened: 0 }]);
  assert.match(insights.clockText(collab.outClocks, "your"), /^Timed from your review request on 1 pull request\.$/);
});

test("lists review requests and threads that wait on you, oldest first", () => {
  const H = 36e5;
  const now = Date.parse("2026-11-20T12:00:00Z");
  const iso = (t) => new Date(t).toISOString();
  const user = (login) => ({ __typename: "User", login });
  const team = (id) => ({ __typename: "Team", id });
  const node = (number, created, reviewers, events) => ({ __typename: "PullRequest", number, title: `Ask ${number}`, isDraft: false, createdAt: iso(created),
    additions: 3, deletions: 1, repository: { nameWithOwner: "t/o" }, author: { __typename: "User", login: "mira" },
    reviewRequests: { nodes: reviewers.map((requestedReviewer) => ({ requestedReviewer })) },
    timelineItems: { nodes: events.map(([h, requestedReviewer]) => ({ createdAt: iso(created + h * H), requestedReviewer })) } });
  const requests = insights.summarizeReviewRequests({ issueCount: 3, nodes: [
    node(50, now - 80 * H, [user("me")], [[2, user("me")], [60, user("me")]]),
    node(51, now - 50 * H, [team("mine"), team("other")], [[1, team("mine")], [48, team("other")], [49, team("removed")], [0, team("mine")]]),
    node(52, now - 30 * H, [user("me")], []),
    null,
  ] }, "me", now);
  assert.deepEqual(requests.items.map((r) => [r.number, r.direct, r.since, Math.round(r.hours)]),
    [[51, false, "team-estimate", 49], [52, true, "opened", 30], [50, true, "request", 20]]);
  assert.deepEqual([requests.late, requests.lateDirect], [1, 0], "opening dates cannot establish a late request");

  const thread = (number, author, state, comments) => ({ __typename: "Issue", number, title: `Thread ${number}`, issueState: state, author: { login: author },
    repository: { nameWithOwner: "o/r" }, comments: { totalCount: comments.length, nodes: comments.map(([who, h]) => ({
      author: { __typename: /\[bot\]$/.test(who) ? "Bot" : "User", login: who }, bodyText: "x", createdAt: iso(now - h * H) })) } });
  const flat = insights.flattenConversations({ issues: { issueCount: 5, nodes: [
    thread(1, "me", "OPEN", [["mira", 50], ["ci[bot]", 10]]), // yours, a person's reply is latest once bots are skipped
    thread(2, "mira", "OPEN", [["me", 60], ["tomas", 40]]), // you wrote in it
    thread(3, "mira", "OPEN", [["tomas", 5]]), // you never joined
    thread(4, "me", "CLOSED", [["mira", 5]]), // closed
    thread(5, "me", "OPEN", [["mira", 9], ["me", 8]]), // you answered
  ] }, pullRequests: { issueCount: 0, nodes: [] } }, "me");
  assert.deepEqual(insights.filterConversations(flat.items, "awaiting", "", "").map((x) => x.thread.number).sort(), [1, 2]);
  const waiting = insights.summarizeWaiting({ requests, conversations: flat, prInfo: {}, login: "me", now });
  assert.deepEqual([waiting.reviews.length, waiting.replies.length, waiting.changes.length, waiting.count], [3, 2, 0, 5]);

  // Neither an estimated team clock nor an old PR without a recorded ask is a personal deadline.
  const older = now + 24 * H;
  const undated = insights.summarizeReviewRequests({ issueCount: 3, nodes: [
    node(51, now - 50 * H, [team("mine")], [[1, team("mine")]]),
    node(52, now - 30 * H, [user("me")], []), node(53, now - 50 * H, [user("me")], []),
  ] }, "me", older);
  const limits = insights.summarizeWaiting({ requests: undated, conversations: flat, prInfo: {}, login: "me", now: older });
  const view = insights.deriveSuggestions({ login: "me", now: older, prInfo: {}, requests: undated, waiting: limits });
  assert.equal(view.items.some((i) => ["answer-review-requests", "unstick-open-prs"].includes(i.id)), false);
  const missing = view.checked.find((i) => i.id === "unstick-open-prs");
  assert.deepEqual([missing.status, missing.metric], ["unavailable", null]);
  assert.match(missing.detail, /no recorded time for 2 direct review requests/);

  const both = insights.summarizeReviewRequests({ issueCount: 2, nodes: [
    node(51, now - 50 * H, [user("me")], [[1, user("me")]]),
    node(52, now - 30 * H, [user("me")], [[6, user("me")]]),
  ] }, "me", now);
  assert.equal(both.lateDirect, 2);
  const card = insights.deriveSuggestions({ login: "me", now, requests: both }).items.find((i) => i.id === "answer-review-requests");
  assert.deepEqual(card.targets.slice(0, 2).map(({ repo, number }) => ({ repo, number })), [{ repo: "t/o", number: 51 }, { repo: "t/o", number: 52 }]);
  assert.equal(insights.deriveSuggestions({ login: "me", now, requests }).checked.find((c) => c.id === "answer-review-requests").status, "short");
});

test("reads public search records as unknown where search has no reviews, sizes, or branches", () => {
  const H = 36e5;
  const now = Date.parse("2026-11-20T12:00:00Z");
  const iso = (t) => new Date(t).toISOString();
  const item = (number, daysAgo, hours, extra = {}) => ({ repo: "me/r", number, title: `Change ${number}`, state: "closed", draft: false, author: "me", authorType: "User",
    createdAt: iso(now - daysAgo * 24 * H), closedAt: iso(now - daysAgo * 24 * H + hours * H), mergedAt: iso(now - daysAgo * 24 * H + hours * H), ...extra });
  const items = [...Array.from({ length: 8 }, (_, i) => item(i + 1, 60 - i * 5, 5 + i * 4)),
    item(20, 30, 10, { mergedAt: null }), item(21, 3, 0, { state: "open", closedAt: null, mergedAt: null }), { repo: "me/r", number: 22, title: "x", createdAt: "bad" }];
  const info = Object.fromEntries(items.map(insights.normalizeSearchPullRequest).filter(Boolean).map((pr) => [insights.prKey(pr.repo, pr.number), pr]));
  assert.equal(Object.keys(info).length, 10);
  assert.deepEqual(["MERGED", "CLOSED", "OPEN"].map((st) => Object.values(info).filter((p) => p.state === st).length), [8, 1, 1]);
  const pr = insights.summarizePullRequests(info, "me");
  // Unknown is not zero: no merge reads as unreviewed, and no size is reported.
  assert.deepEqual([pr.unreviewed.length, pr.medianSize, pr.largest.length], [0, null, 0]);
  const patterns = insights.summarizePrPatterns(info, now);
  assert.deepEqual([patterns.smaller, patterns.sizeVsTime, patterns.mergedLines, patterns.sizedMerged], [null, null, 0, 0]);
  // A branch the search did not return is not a non-agent branch, and unknown reviews are not a count of zero.
  assert.equal(patterns.other.count, 0, "a missing branch name is not a non-agent branch");
  assert.equal(patterns.unknownBranch.count, 8);
  assert.equal(patterns.unknownBranch.reviewsKnown, 0);
  assert.equal(patterns.all.reviewsKnown, 0);
  assert.equal(patterns.all.medianSize, null);
  const outcomes = insights.summarizeOutcomes(info, "me", now);
  assert.ok(outcomes.rework.groups.every((g) => ["speed", "late"].includes(g.key)));
  assert.equal(outcomes.baseline.n, 8);
  assert.deepEqual(insights.summarizeReviewFlow(info, "me").outcomes, { merged: 8, closed: 1, open: 1 });
  const checked = insights.deriveSuggestions({ login: "me", now, prPatterns: patterns, prInfo: info, outcomes, publicView: true }).checked;
  for (const id of ["smaller-prs", "review-before-merge", "merge-finished-work", "branches-without-prs"]) {
    const c = checked.find((x) => x.id === id);
    assert.equal(c.status, "unavailable", id);
    assert.match(c.detail, /^Needs a token\./, id);
  }
});

test("notifications that name you and watched-repository noise each need their minimum before a card", () => {
  const now = "2026-11-28T12:00:00Z";
  const item = (reason, at, repo = "me/app", n = 7) => ({ unread: true, reason, updated_at: at, repository: { full_name: repo }, subject: { title: `Thread ${n}`, url: `https://api.github.com/repos/${repo}/issues/${n}` } });
  const old = "2026-11-20T12:00:00Z";
  const fresh = "2026-11-28T06:00:00Z";
  const run = (items) => {
    const notes = insights.summarizeNotifications(items);
    return insights.deriveSuggestions({ login: "me", now, notes });
  };
  const card = (result, id) => result.items.find((s) => s.id === id);
  const status = (result, id) => result.checked.find((c) => c.id === id).status;

  // One old mention is below the minimum; a fresh mention and a review request do not count.
  const few = run([item("mention", old), item("mention", fresh), item("review_requested", old)]);
  assert.equal(status(few, "answer-direct-asks"), "clear");
  const asks = card(run([item("mention", old, "me/app", 3), item("assign", "2026-11-10T12:00:00Z", "me/lib", 9), item("review_requested", old)]), "answer-direct-asks");
  assert.equal(asks.tone, "warn");
  assert.match(asks.seen, /^2 unread notifications that name you .*: 1 @mention, 1 assignment\.$/);
  assert.equal(asks.targets[0].repo, "me/lib", "oldest first");
  assert.equal(asks.targets[0].number, 9, "linked to its issue");
  assert.deepEqual(asks.reading, ["gh-inbox-filters"]);
  assert.equal(asks.metric.value, 2);

  const watching = (k) => Array.from({ length: 10 }, (_, i) => item(i < k ? "subscribed" : "comment", fresh, i < 3 ? "big/one" : "big/two", i + 1));
  assert.equal(status(run(watching(10).slice(0, 9)), "trim-watched-repos"), "short");
  assert.equal(status(run(watching(4)), "trim-watched-repos"), "clear");
  const trim = card(run(watching(6)), "trim-watched-repos");
  assert.equal(trim.seen, "6 of 10 unread notifications come from repositories you watch, not from threads you took part in.");
  assert.deepEqual(trim.targets.map((t) => t.text), ["big/one: 3 unread notifications from watching", "big/two: 3 unread notifications from watching"], "ties sort by name");
  assert.deepEqual(trim.reading, ["gh-subscriptions", "gh-unwatch"]);
});

test("Dependabot and community-profile cards read only what loaded and say why a source is missing", () => {
  const now = "2026-11-28T00:00:00Z";
  const repos = [{ repo: "me/app", isPublic: true }, { repo: "me/private", isPublic: false }, { repo: "me/off", isPublic: true }];
  const health = (over = {}) => insights.summarizeRepoHealth({ repos, alerts: {}, off: [], profiles: {}, denied: "", issues: [], ...over }, now);
  const run = (h) => insights.deriveSuggestions({ login: "me", now, health: h });
  const checked = (r, id) => r.checked.find((c) => c.id === id);

  assert.equal(checked(run(null), "fix-dependabot-alerts").status, "unavailable");
  assert.match(checked(run(health({ denied: "GitHub denied the request." })), "fix-dependabot-alerts").detail, /denied/);
  assert.equal(checked(run(health({ off: ["me/off"] })), "fix-dependabot-alerts").detail, "Dependabot alerts are off in the 1 repository checked.");
  const alert = (severity, at = "2026-10-29T00:00:00Z") => ({ number: 1, severity, created_at: at, package: "x", runtime: true });
  assert.equal(checked(run(health({ alerts: { "me/app": { open: [alert("low"), alert("medium")], more: false } } })), "fix-dependabot-alerts").status, "clear");
  const fix = run(health({ off: ["me/off"], alerts: {
    "me/app": { open: [alert("high")], more: false },
    "me/private": { open: [alert("critical"), alert("high", "2026-11-27T00:00:00Z"), alert("low")], more: true },
  } })).items.find((s) => s.id === "fix-dependabot-alerts");
  assert.equal(fix.tone, "warn");
  assert.equal(fix.seen, "At least 3 open critical or high alerts in 2 repositories, 1 of them critical.", "a capped list gives a floor and no oldest age");
  const uncapped = run(health({ alerts: { "me/app": { open: [alert("high")], more: false }, "me/private": { open: [alert("critical", "not a date")], more: false } } }))
    .items.find((s) => s.id === "fix-dependabot-alerts");
  assert.equal(uncapped.seen, "2 open critical or high alerts in 2 repositories, 1 of them critical. The oldest has been open 30 days.");
  const undated = run(health({ alerts: { "me/app": { open: [alert("high", null)], more: false } } })).items.find((s) => s.id === "fix-dependabot-alerts");
  assert.equal(undated.seen, "1 open critical or high alert in 1 repository.", "no age when none is known");
  assert.deepEqual(fix.targets.map((t) => t.text), ["me/private: 1 critical, 1 high, and more past the first 100", "me/app: 0 critical, 1 high"]);
  assert.deepEqual(fix.metric, { label: "Open critical and high Dependabot alerts", value: 3, unit: "count" });
  assert.deepEqual(fix.reading, ["gh-dependabot-alerts", "gh-dependabot-updates"]);

  const files = (license, contributing) => ({ health: 50, description: true, files: { readme: true, license, contributing, code_of_conduct: false, issue_template: false, pull_request_template: false } });
  assert.equal(checked(run(health({ repos: [{ repo: "me/private", isPublic: false }] })), "add-community-files").detail, "None of the repositories checked are public.");
  assert.equal(checked(run(health({ profiles: { "me/app": files(true, true) } })), "add-community-files").status, "clear");
  const community = run(health({ profiles: { "me/app": files(false, true), "me/off": files(false, false) } })).items.find((s) => s.id === "add-community-files");
  assert.equal(community.seen, "2 of 2 public repositories have no license; 1 of 2 public repositories has no contributing guide.");
  assert.equal(community.targets[0].text, "me/off: no license or contributing guide, community profile 50%");
  assert.deepEqual(community.reading, ["gh-license", "gh-contributing", "gh-community-profile"]);
  // A rule cites only sources the main process can open.
  for (const id of community.reading.concat(fix.reading)) assert.match(insights.READING[id].url, /^https:\/\/docs\.github\.com\//);
  assert.equal(insights.deriveSuggestions({ publicView: true }).checked.find((c) => c.id === "fix-dependabot-alerts").detail, "Needs a token. Dependabot alerts are never public.");
});

test("stale pull request finding, suggestion, and metric count only pull requests the user opened", () => {
  const now = "2026-12-01T00:00:00Z";
  const pr = (n, author, days) => [`org/lib#${n}`, { title: "Change", repo: "org/lib", number: n, state: "OPEN", author, createdAt: new Date(Date.parse(now) - days * 864e5).toISOString() }];
  // Two of the user's own, and three older ones by other people that the feed or reviews loaded.
  const prInfo = Object.fromEntries([pr(1, "me", 45), pr(2, "me", 20), pr(10, "alice", 90), pr(11, "bob", 70), pr(12, "carol", 60)]);
  const prs = insights.summarizePrPatterns(prInfo, now, "me");
  assert.deepEqual(prs.mine, { stale: 2, oldest: { repo: "org/lib", number: 1, draft: false, days: 45 } });
  assert.equal(prs.stale, 5, "the Patterns table still counts every loaded pull request");
  const finding = insights.deriveObservations({ prs }).find((f) => f.id === "open-too-long");
  assert.equal(finding.title, "2 open PRs you opened are older than two weeks");
  assert.equal(finding.detail, "Oldest is org/lib #1, opened 45 days ago.");
  const suggestions = insights.deriveSuggestions({ login: "me", now, prInfo, prPatterns: prs });
  const card = suggestions.items.find((c) => c.id === "settle-stale-prs");
  assert.equal(card.metric.value, 2);
  assert.match(card.seen, /^2 pull requests you opened have been open more than two weeks\. Oldest: org\/lib #1/);
});

// Open pull requests you opened in me/app, each in a different state, and a review request to you elsewhere.
function openWork(extra = {}) {
  const now = "2026-12-01T12:00:00Z";
  const at = (days) => new Date(Date.parse(now) - days * 864e5).toISOString();
  const pr = (number, fields) => ({ repo: "me/app", number, title: `Change ${number}`, author: "me", state: "OPEN", merged: false, isDraft: false,
    headRef: `feature-${number}`, createdAt: at(30 - number), reviews: 0, reviewList: [], lastCommitAt: at(29 - number), checks: "pending", ...fields });
  const asked = { login: "alice", at: at(15), state: "changes_requested", bot: false };
  const info = Object.fromEntries([
    pr(1, { reviews: 1, reviewList: [asked], ...extra.changed }),
    pr(2, { isDraft: true, lastCommitAt: at(25) }),
    pr(3, { headRef: "claude/fix", checks: "failed", lastCommitAt: at(5) }),
    pr(4, { headRef: "codex/feature", checks: "passed", lastCommitAt: at(4), aiThreads: { open: 2, n: 2 } }),
    pr(5, { checks: null }),
  ].map((p) => [insights.prKey(p.repo, p.number), p]));
  const requests = { items: [{ repo: "o/lib", number: 9, title: "Ask", author: "mira", draft: false, at: at(3), hours: 72, direct: true, since: "request" }] };
  const waiting = insights.summarizeWaiting({ requests, conversations: { items: [] }, prInfo: info, login: "me", now });
  return { now, at, info, waiting };
}

test("open pull request states say what each one waits on, and keep what was not read unknown", () => {
  const { now, info, waiting } = openWork();
  const states = insights.openPrStates({ prInfo: info, waiting, login: "me", now });
  assert.deepEqual(states.map((s) => [s.number, s.own, s.checks, s.stuck && s.stuck.kind]), [
    [1, true, "pending", "changes-requested"], [2, true, "pending", "draft-idle"], [3, true, "failed", "checks-failed"],
    [4, true, "passed", "passed-waiting"], [5, true, null, null], [9, false, null, "review-requested-of-you"],
  ]);
  assert.deepEqual(states[0].stuck, { kind: "changes-requested", by: "alice", since: "2026-11-16T12:00:00.000Z" });
  assert.equal(states[2].stuck.check, null, "a failing check's name is not read");
  assert.equal(states[3].stuck.reason, "open-ai-threads", "the agent queue's own reason");
  assert.ok(states.every((s) => s.guard === null), "no repository setup was read");
  const setup = { rows: [{ repo: "me/app", read: true, requiredCheck: "none", autoMerge: null }, { repo: "o/lib", read: false, requiredCheck: null, autoMerge: null }] };
  const guarded = insights.openPrStates({ prInfo: info, waiting, agents: { setup }, login: "me", now });
  assert.deepEqual([guarded[0].guard, guarded.at(-1).guard], [{ repo: "me/app", requiredCheck: "none", autoMergeAllowed: null }, null]);
  assert.deepEqual(insights.openPrStates({ prInfo: info, waiting, login: "me", now, scope: "o/lib" }).map((s) => s.number), [9]);
  assert.equal(insights.openPrStates({ login: "me", now }), null, "nothing loaded is unknown, not an empty list");
});

test("open dependency updates keep their agent, requested changes, draft and repository context", () => {
  const { now, info, waiting } = openWork();
  const [change, draft, , passed] = Object.values(info);
  passed.title = "Bump toolkit to 2";
  draft.headRef = "renovate/toolkit";
  const prInfo = [change, draft, passed];
  const agents = { setup: { rows: [{ repo: "me/app", read: true, requiredCheck: "ruleset" }] } };
  const states = insights.openPrStates({ prInfo, waiting, agents, login: "me", now });
  assert.deepEqual(states.slice(0, 3).map((s) => s.stuck.kind), ["changes-requested", "draft-idle", "passed-waiting"]);
  assert.deepEqual(states[2].workKind, { kind: "deps", inferred: true });
  assert.equal(states[2].agent, "Codex");
  const input = { login: "me", now, prInfo, waiting: { ...waiting, reviews: [] } };
  const ops = insights.summarizeAgentOps(prInfo, "me", now);
  const card = insights.deriveSuggestions({ ...input, agents: { ...ops, ...agents } }).items.find((i) => i.id === "unstick-open-prs");
  assert.match(card.targets[0].text, /alice requested changes/);
  assert.match(card.targets[1].text, /open AI threads.*already requires a check.*looks like a dependency update/);
  assert.match(card.targets[2].text, /a draft.*mark it ready/);
});

test("the card for what waits on you names each pull request's next step", () => {
  const { now, at, info, waiting } = openWork();
  const card = insights.deriveSuggestions({ login: "me", now, prInfo: info, waiting }).items.find((c) => c.id === "unstick-open-prs");
  assert.deepEqual([card.now, card.tone, card.accountWide], [true, "info", false]);
  assert.deepEqual(card.targets.map((t) => t.text), [
    "me/app #1: alice requested changes 15 days ago, no commit since: push the fix or reply",
    "o/lib #9: opened by mira, waiting 3 days for your review: review it, or reply with when you will",
    "me/app #3 (Claude): a check failed on the last commit, made 5 days ago: send it back to the agent or close it",
  ]);
  assert.match(card.seen, /^At least 5 open pull requests have waited on you for 2 days or more: 1 with changes requested, 1 asking for your review, 1 with a failing check, 1 waiting to merge after passing checks, 1 idle as a draft for two weeks or more\./);
  assert.match(card.seen, /check results could not be read on 1 open pull request of yours\./);
  assert.equal(card.metric, null, "five known waits and one unread check are a lower bound");
  // A commit after the request turns the step to the reviewer.
  const pushed = openWork({ changed: { lastCommitAt: at(10) } });
  assert.equal(insights.deriveSuggestions({ login: "me", now, prInfo: pushed.info, waiting: pushed.waiting }).items.find((c) => c.id === "unstick-open-prs").targets[0].text,
    "me/app #1: alice requested changes 15 days ago, with a commit since: ask alice to review again");
});

test("a trial cannot improve because checks, commit dates or the end of a review history went missing", () => {
  const { now, at, info } = openWork();
  const id = "unstick-open-prs";
  const metric = { label: "Open pull requests waiting on you for 2 days or more", value: 2, unit: "count" };
  const run = (patch) => {
    const prInfo = Object.values(info).slice(2, 4).map((p) => ({ ...p, ...patch }));
    const waiting = insights.summarizeWaiting({ requests: { items: [] }, conversations: { items: [] }, prInfo, login: "me", now });
    const cards = insights.deriveSuggestions({ login: "me", now, prInfo, waiting });
    return insights.applyCardStates(cards, { [id]: { state: "trying", at: at(1), metric } }, now);
  };
  assert.deepEqual(run({}).items.find((i) => i.id === id).metric, metric);
  for (const patch of [{ checks: null }, { lastCommitAt: null },
    { checks: "pending", reviews: 11, reviewList: Array(10).fill({ login: "peer", at: at(3), state: "commented" }) }]) {
    const trial = run(patch).trying[0];
    assert.deepEqual([trial.status, trial.now, trial.better], ["unavailable", null, null]);
  }
  assert.equal(run({ checks: "pending" }).trying[0].better, true, "zero waits is still measurable");
  for (const patch of [{ createdAt: at(1) }, { createdAt: at(13), isDraft: true, checks: "passed", lastCommitAt: at(40) }]) {
    assert.equal(run(patch).trying[0].now, "0", "a commit before opening cannot age a new PR");
  }
});

test("without a token, or with a source missing, the card for what waits on you never reads as nothing waiting", () => {
  const { now, info, waiting } = openWork();
  // Public search records carry no reviews, and review requests and conversations are never public.
  const bare = Object.fromEntries(Object.entries(info).map(([k, pr]) => [k, { ...pr, reviews: null, reviewList: null, checks: null, lastCommitAt: null }]));
  const pub = insights.deriveSuggestions({ publicView: true, login: "me", now, prInfo: bare,
    waiting: insights.summarizeWaiting({ requests: null, conversations: null, prInfo: bare, login: "me", now }) });
  const locked = pub.checked.find((c) => c.id === "unstick-open-prs");
  assert.deepEqual([locked.status, locked.metric], ["unavailable", null]);
  assert.match(locked.detail, /^Needs a token\. Review verdicts, review requests, conversations and check results are not public/);
  assert.equal(pub.items.some((c) => c.id === "unstick-open-prs"), false);
  // Signed in with conversations missing: fewer than two waits found is not "nothing found".
  const one = { ...waiting, reviews: [], replies: null };
  const few = insights.deriveSuggestions({ login: "me", now, prInfo: {}, waiting: one }).checked.find((c) => c.id === "unstick-open-prs");
  assert.deepEqual([few.status, few.detail, few.metric], ["unavailable", "What waits on you is not fully known: conversations did not load.", null]);
  assert.equal(insights.deriveSuggestions({ login: "me", now, prInfo: {}, waiting: { ...one, replies: [] } }).checked.find((c) => c.id === "unstick-open-prs").status, "clear");
});

test("stale pull request advice never asks a draft to become a draft, and names requested changes", () => {
  const { now, info, waiting } = openWork();
  const run = (prInfo, w = waiting) => insights.deriveSuggestions({ login: "me", now, prInfo, waiting: w,
    prPatterns: insights.summarizePrPatterns(prInfo, now, "me") }).items.find((c) => c.id === "settle-stale-prs");
  const act = (card) => card.act.map((a) => a[0]);
  const mixed = run(info);
  assert.deepEqual(act(mixed).slice(0, 3), [
    "One of these has changes requested as the latest review: push the fix or answer the reviewer before deciding it.",
    "Decide each ready one: merge it, close it with a one-line reason, or convert it to a draft so it stops reading as ready.",
    "Decide each draft: mark it ready for review once it is, or close it with a one-line reason.",
  ]);
  assert.equal(mixed.targets[0].text, "me/app #1: open 29 days, changes requested by alice 15 days ago");
  assert.equal(mixed.targets[1].text, "me/app #2 (draft): open 28 days");
  assert.deepEqual(mixed.reading, ["gh-draft", "actions-stale"]);
  // Only drafts: none is told to convert to a draft.
  const drafts = Object.fromEntries(Object.entries(info).map(([k, pr]) => [k, { ...pr, isDraft: true, reviews: 0, reviewList: [] }]));
  const onlyDrafts = run(drafts, insights.summarizeWaiting({ prInfo: drafts, login: "me", now }));
  assert.doesNotMatch(act(onlyDrafts).join(" "), /convert it to a draft|changes requested/);
  assert.match(act(onlyDrafts)[0], /^Decide each draft: mark it ready for review/);
  // Only ready ones, nothing requested: the advice is the one it always gave.
  const ready = Object.fromEntries(Object.entries(info).map(([k, pr]) => [k, { ...pr, isDraft: false, reviews: 0, reviewList: [] }]));
  assert.equal(act(run(ready, insights.summarizeWaiting({ prInfo: ready, login: "me", now })))[0],
    "Decide each one: merge it, close it with a one-line reason, or convert it to a draft so it stops reading as ready.");
});

test("a stale pull request card dismissed before draft-aware advice stays dismissed, in the account and in a repository", () => {
  const { now, info, waiting } = openWork();
  const prPatterns = insights.summarizePrPatterns(info, now, "me");
  const s = insights.deriveSuggestions({ login: "me", now, prInfo: info, waiting, prPatterns });
  const metric = s.items.find((c) => c.id === "settle-stale-prs").metric;
  assert.deepEqual(metric, { label: "Open pull requests you opened, older than two weeks", value: 5, unit: "count" });
  const saved = { state: "dismissed", at: "2026-11-20T00:00:00Z", metric: { label: "Open pull requests you opened, older than two weeks", value: 5, unit: "count" } };
  assert.deepEqual(insights.applyCardStates(s, { "settle-stale-prs": saved }, now).dismissed.map((c) => c.key), ["settle-stale-prs"]);
  const scoped = insights.deriveSuggestions({ login: "me", now, prInfo: info, waiting, prPatterns, scope: "me/app" });
  assert.deepEqual(insights.applyCardStates(scoped, { "settle-stale-prs@me/app": saved }, now, "me/app").dismissed.map((c) => c.key), ["settle-stale-prs@me/app"]);
  assert.equal(insights.ACCOUNT_RULES.has("unstick-open-prs"), false, "the card for what waits on you follows the repository");
  // With your own merge baseline, the label the card has always used for it.
  const merged = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => outcomeRow(n, n * 10, 5, 20)).concat([outcomeRow(9, 100, null, 20)]));
  const outcomes = insights.summarizeOutcomes(merged, "me", outcomeNow);
  assert.ok(outcomes.baseline);
  assert.equal(insights.deriveSuggestions({ login: "me", now: outcomeNow, prInfo: merged, outcomes }).checked.find((c) => c.id === "settle-stale-prs").metric.label,
    "Open pull requests past your usual merge time");
});

test("chance wording says under 1% for every result below 1%, in findings and on the page alike", () => {
  assert.deepEqual([0.004, 0.007, 0.0099, 0.01, 0.3].map(insights.oftenText), ["under 1%", "under 1%", "under 1%", "1%", "30%"]);
  assert.equal(insights.oftenText(null), "—");
  assert.equal(insights.passes(null, "any", 0.04), true);
  assert.equal(insights.passes({ cleared: {} }, "any", 0.001), false, "with a page budget, only the budget decides");
});

// ---------- Agent work: a solo operator who runs coding agents ----------
// Synthetic pull requests the user opened: Claude and Codex branches, AI reviewers, and own branches.
function agentAccount({ human = null } = {}) {
  const now = "2026-12-01T12:00:00Z";
  const at = (days, hours = 0) => new Date(Date.parse(now) - days * 864e5 + hours * 36e5).toISOString();
  const info = {};
  let n = 0;
  const add = ({ branch, days, state = "MERGED", title, ai = null, waitHours = 26 }) => {
    n += 1;
    const createdAt = at(days);
    const merged = state === "MERGED";
    const mergedAt = merged ? at(days, 30) : null;
    const reviewList = [];
    if (merged && ai) reviewList.push({ login: ai, at: at(days, 1), state: "commented", bot: true });
    if (merged && human) reviewList.push({ login: human, at: at(days, 2), state: "approved", bot: false });
    info[insights.prKey("me/app", n)] = {
      repo: "me/app", number: n, title: title || `Change ${n}`, author: "me", headRef: branch, createdAt, state, merged, mergedAt,
      closedAt: merged ? mergedAt : state === "CLOSED" ? at(days, 20) : null, mergedBy: merged ? "me" : null,
      additions: 100, deletions: 20, isDraft: false, reviews: reviewList.length, reviewList, readyAt: null, requests: [],
      lastCommitAt: merged ? at(days, 30 - waitHours) : null,
    };
    return n;
  };
  for (let i = 0; i < 10; i += 1) {
    const id = add({ branch: `claude/task-${i}`, days: 80 - i * 7, ai: i % 3 ? "chatgpt-codex-connector" : null });
    if (i % 3 === 0) add({ branch: "fix-up", days: 80 - i * 7 - 1.5, title: `fix: follow-up for #${id}` });
  }
  for (let i = 0; i < 8; i += 1) add({ branch: `codex/job-${i}`, days: 60 - i * 6, ai: "copilot-pull-request-reviewer" });
  for (let i = 0; i < 4; i += 1) add({ branch: `codex/alt-${i}`, days: 50 - i * 9, state: "CLOSED" });
  for (let i = 0; i < 6; i += 1) add({ branch: `feature-${i}`, days: 85 - i * 5, waitHours: 3 });
  for (let i = 0; i < 4; i += 1) add({ branch: `claude/open-${i}`, days: 40 - i, state: "OPEN" });
  const outcomes = insights.summarizeOutcomes(info, "me", now);
  const agents = insights.summarizeAgentOps(info, "me", now, outcomes);
  const prPatterns = insights.summarizePrPatterns(info, now, "me");
  const review = insights.summarizeReviewFlow(info, "me");
  const chance = insights.chanceBudget({ prs: prPatterns, outcomes, agents });
  const observations = insights.deriveObservations({ prs: prPatterns, review, outcomes, chance, agents });
  const suggestions = insights.deriveSuggestions({ login: "me", now, prPatterns, review, prInfo: info, outcomes, agents, observations, chance });
  return { info, now, outcomes, agents, chance, observations, suggestions };
}

test("AI reviews are told apart from other bots and from people", () => {
  assert.equal(insights.aiReviewerOf({ login: "copilot-pull-request-reviewer", bot: true }), "Copilot");
  assert.equal(insights.aiReviewerOf({ login: "chatgpt-codex-connector[bot]", bot: true }), "Codex");
  assert.equal(insights.aiReviewerOf({ login: "dependabot", bot: true }), "", "a bot that is not an AI reviewer");
  assert.equal(insights.aiReviewerOf({ login: "claude", bot: false }), "", "a person named like an app");
});

test("agent work: share, per-agent outcomes, AI review, operator wait, fan-out, and solo review", () => {
  const { agents } = agentAccount();
  assert.equal(agents.operator, true);
  assert.deepEqual([agents.total.merged, agents.merged], [18, 28]);
  const [claude, codex] = agents.agents;
  assert.deepEqual([claude.name, claude.merged, claude.open, claude.followed, claude.aiReviewed], ["Claude", 10, 4, 4, 6]);
  assert.deepEqual([codex.name, codex.merged, codex.closed, codex.followed, codex.aiReviewed], ["Codex", 8, 4, 0, 8]);
  assert.equal(agents.own.merged, 10);
  assert.deepEqual([agents.solo.solo, agents.solo.withPerson, agents.solo.selfMerged], [true, 0, 28]);
  assert.deepEqual(agents.ai.reviewers, [["Copilot", 8], ["Codex", 6]]);
  assert.deepEqual([agents.wait.n, agents.wait.medianHours, agents.wait.own.medianHours], [18, 26, 3]);
  assert.equal(agents.peak.count, 7);
  assert.deepEqual([agents.trend.earlier.agent, agents.trend.later.agent], [6, 12]);
  assert.deepEqual([agents.versus.a.name, agents.versus.b.name], ["Claude", "Codex"]);
});

test("working alone, review findings and cards point at AI review and checks, not at a colleague", () => {
  const { observations, suggestions, chance } = agentAccount();
  assert.ok(chance.entries.some((e) => e.key === "agent-trend") && chance.entries.some((e) => e.key === "agent-versus"));
  assert.equal(chance.entries.some((e) => e.key === "rework:ai-review"), false, "4 follow-ups in 14 and 14 can never pass, so it takes no share of the bar");
  const solo = observations.find((o) => o.title === "You are the only person reviewing your merges");
  assert.match(solo.detail, /14 of 28 merges had an AI review before merging \(Copilot 8, Codex 6\)/);
  assert.match(solo.detail, /\(no AI review before merging\) against .* \(AI-reviewed before merging\)/, "acronyms keep their case mid-sentence");
  assert.equal(observations.some((o) => /reviewed only by bots|You merged \d+ of your/.test(o.title)), false, "no colleague-review findings when solo");
  const card = suggestions.items.find((i) => i.id === "review-before-merge");
  assert.equal(card.title, "Check merge requirements and add an AI review");
  assert.deepEqual(card.reading, ["gh-copilot-review", "gh-rulesets", "brown-2001"]);
  // The tracked share carries the 95% range of its 14 of 28 (statsmodels proportion_confint, method "wilson").
  assert.deepEqual({ ...card.metric, range: [card.metric.range.low.toFixed(6), card.metric.range.high.toFixed(6)] },
    { label: "Merges with no AI review", value: 0.5, unit: "share", range: ["0.326331", "0.673669"] });
  for (const id of ["faster-first-review", "spread-reviews"]) {
    assert.match(suggestions.checked.find((c) => c.id === id).detail, /You work alone in this window/);
  }
  const auto = suggestions.items.find((i) => i.id === "auto-merge-agent-work");
  assert.deepEqual(auto.reading, ["gh-auto-merge", "dora-wip"], "the folded card's source comes along");
  assert.match(auto.seen, /median of 26 h from their last commit/);
  assert.equal(suggestions.checked.find((c) => c.id === "merge-finished-work").status, "folded", "agent work owns the wait");
  assert.equal(new Set(auto.targets.map((t) => `${t.repo}#${t.number}`)).size, auto.targets.length, "a fold adds no duplicate target");
  const stale = suggestions.items.find((i) => i.id === "settle-stale-prs");
  assert.match(stale.act.at(-1)[0], /^Most of these are agent pull requests/);
  for (const item of suggestions.items) for (const id of item.reading) assert.ok(insights.READING[id], `${id} is catalogued`);
});

test("with a human reviewer, the person-to-person review cards keep their advice", () => {
  const { agents, suggestions, observations } = agentAccount({ human: "alice" });
  assert.equal(agents.solo.solo, false);
  assert.equal(observations.some((o) => o.title === "You are the only person reviewing your merges"), false);
  assert.equal(suggestions.checked.find((c) => c.id === "review-before-merge").status, "clear");
  assert.equal(suggestions.items.some((i) => i.id === "spread-reviews"), true);
});

test("agent cards: brief agents fires on closed attempts, route-agents waits on a passed check", () => {
  const closed = (n, days) => [`me/x#${n}`, { repo: "me/x", number: n, title: "T", author: "me", headRef: `codex/try-${n}`, state: "CLOSED", merged: false,
    createdAt: new Date(Date.parse("2026-11-01T00:00:00Z") - days * 864e5).toISOString(), closedAt: "2026-11-01T00:00:00Z", reviews: 0, reviewList: [] }];
  const merged = (n) => [`me/x#${n}`, { repo: "me/x", number: n, title: "T", author: "me", headRef: `claude/t-${n}`, state: "MERGED", merged: true,
    createdAt: "2026-10-01T00:00:00Z", mergedAt: "2026-10-02T00:00:00Z", reviews: 0, reviewList: [] }];
  const info = Object.fromEntries([closed(1, 3), closed(2, 2), closed(3, 1), merged(4), merged(5)]);
  const agents = insights.summarizeAgentOps(info, "me", "2026-12-01T00:00:00Z", null);
  const s = insights.deriveSuggestions({ login: "me", now: "2026-12-01T00:00:00Z", agents });
  const card = s.items.find((i) => i.id === "brief-agents");
  assert.match(card.seen, /^3 of 5 finished agent pull requests closed without merging \(Codex 3 of 3, Claude 0 of 2\)/);
  assert.deepEqual(card.reading, ["watanabe-2025", "gh-agent-instructions", "brown-2001"]);
  assert.equal(card.targets[0].text, "me/x #1 (Codex): closed without merging");
  assert.equal(s.checked.find((c) => c.id === "route-agents").status, "short");
  const { suggestions } = agentAccount();
  assert.equal(suggestions.checked.find((c) => c.id === "route-agents").status, "clear", "a gap within chance is not a card");
});

test("without agent branches nothing agent-specific appears, and the public view says what it needs", () => {
  const now = "2026-12-01T00:00:00Z";
  const info = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`me/y#${i + 1}`, { repo: "me/y", number: i + 1, title: "T", author: "me", headRef: `feature-${i}`,
    state: "MERGED", merged: true, createdAt: "2026-11-01T00:00:00Z", mergedAt: "2026-11-02T00:00:00Z", reviews: 1,
    reviewList: [{ login: "alice", at: "2026-11-01T05:00:00Z", state: "approved", bot: false }] }]));
  const agents = insights.summarizeAgentOps(info, "me", now, null);
  assert.deepEqual([agents.operator, agents.total.opened, agents.peak, agents.trend], [false, 0, null, null]);
  const obs = insights.deriveObservations({ agents });
  assert.equal(obs.some((o) => o.source === "Agent work"), false);
  // Public search records carry no branch name, so none is counted as agent or as yours.
  const searched = insights.summarizeAgentOps({ "me/y#1": { ...info["me/y#1"], headRef: null } }, "me", now, null);
  assert.deepEqual([searched.branchKnown, searched.branchUnknown, searched.share], [0, 1, null]);
  const pub = insights.deriveSuggestions({ publicView: true, agents: searched });
  for (const id of ["brief-agents", "auto-merge-agent-work", "route-agents", "work-agent-queue"]) assert.match(pub.checked.find((c) => c.id === id).detail, /^Needs a token\./);
  // Once the public Events feed has named a branch, the closed-attempts card counts instead of asking for a token.
  const named = insights.deriveSuggestions({ publicView: true, agents }).checked.find((c) => c.id === "brief-agents");
  assert.deepEqual([named.status, named.detail], ["short", "Needs 4 finished agent pull requests you opened; 0 loaded."]);
});

test("agent chance checks join the page's bar only when their best case could clear it", () => {
  const now = "2026-12-01T00:00:00Z";
  // 12 merges in date order; `agent` says which carry an agent prefix.
  const merges = (agent) => Object.fromEntries(agent.map((isAgent, i) => [`me/z#${i + 1}`, { repo: "me/z", number: i + 1, title: "T", author: "me",
    headRef: isAgent ? `claude/t${i}` : `work-${i}`, state: "MERGED", merged: true,
    createdAt: new Date(Date.parse("2026-09-01T00:00:00Z") + i * 3 * 864e5).toISOString(),
    mergedAt: new Date(Date.parse("2026-09-01T00:00:00Z") + (i * 3 + 1) * 864e5).toISOString(), reviews: 0, reviewList: [] }]));
  const all = insights.summarizeAgentOps(merges(Array(12).fill(true)), "me", now, null);
  assert.equal(all.trend, null, "every merge the same kind has no share to move");
  const four = insights.summarizeAgentOps(merges([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1].map(Boolean)), "me", now, null);
  assert.equal(four.trend.p, null, "4 of 12, all late, can at best reach about 6%");
  assert.equal(insights.chanceBudget({ agents: four }).tested, 0);
  const six = insights.summarizeAgentOps(merges([0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1].map(Boolean)), "me", now, null);
  assert.ok(six.trend.p < 0.05);
  assert.equal(insights.chanceBudget({ agents: six }).tested, 1);
});

test("merge-finished-work folds into the next card shown when the agent card is not", () => {
  const s = insights.deriveSuggestions({
    login: "me",
    agents: { wait: { n: 10, medianHours: 1 }, total: { merged: 10, closed: 0 }, own: { merged: 10, closed: 0 }, agents: [], solo: { solo: false }, ai: {}, closedList: [] },
    outcomes: {
      merged: 20, commits: { read: 20 }, rework: { settled: 0, followed: 0, groups: [], standouts: [], examples: [] }, baseline: null, overdue: [], late: null,
      flow: { load: { rho: 0.9, p: 0.001, n: 20 }, split: { cut: 1, quiet: { n: 10, medianHours: 5 }, busy: { n: 10, medianHours: 50 } }, openNow: [], peak: null },
      split: { n: 20, waitingShare: 0.6, workingHours: 2, waitingHours: 20, idle: [], waitingLoad: null },
    },
  });
  const status = (id) => s.checked.find((c) => c.id === id).status;
  assert.deepEqual([status("auto-merge-agent-work"), status("limit-open-work"), status("merge-finished-work")], ["clear", "shown", "folded"]);
});

test("solo wording names the one other reviewer instead of saying nobody reviews", () => {
  const info = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`me/w#${i + 1}`, { repo: "me/w", number: i + 1, title: "T", author: "me",
    headRef: `claude/t${i}`, state: "MERGED", merged: true, mergedBy: "me", createdAt: "2026-11-01T00:00:00Z", mergedAt: "2026-11-02T00:00:00Z",
    reviews: i ? 0 : 1, reviewList: i ? [] : [{ login: "alice", at: "2026-11-01T05:00:00Z", state: "approved", bot: false }] }]));
  const agents = insights.summarizeAgentOps(info, "me", "2026-12-01T00:00:00Z", null);
  assert.deepEqual([agents.solo.solo, agents.solo.withPerson], [true, 1]);
  assert.ok(insights.deriveObservations({ agents }).some((o) => o.title === "Almost no one else reviews your merges"));
  const s = insights.deriveSuggestions({ login: "me", agents, review: insights.summarizeReviewFlow(info, "me") });
  assert.match(s.checked.find((c) => c.id === "faster-first-review").detail, /Another person reviewed only 1 of your 10 merges/);
});

test("token headers: expiry, write scopes, and accepted permissions", () => {
  assert.equal(insights.parseTokenExpiry("2026-12-01 00:00:00 UTC").toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(insights.parseTokenExpiry("2026-12-01 00:00:00 -0500").toISOString(), "2026-12-01T05:00:00.000Z");
  assert.equal(insights.parseTokenExpiry(""), null);
  assert.deepEqual(insights.classicScopes("notifications, read:org, read:ssh_signing_key, read:network_configurations, user:email").write, []);
  for (const scope of ["repo", "repo:status", "repo_deployment", "write:repo_hook", "delete:packages", "security_events", "a:new_scope"]) {
    assert.deepEqual(insights.classicScopes(scope).write, [scope], scope);
  }
  assert.equal(insights.parseAcceptedPermissions("contents=read; issues=read, pull_requests=read").length, 2);
});

test("chance checks stop at the first one that fails the shared bar", () => {
  // Bars for three checks: 0.0167, 0.025, 0.05. The second fails, so the third does not pass at 0.045.
  const budget = insights.chanceBudget({ prs: { agentGapP: 0.001, agentReviewP: 0.04, sizeVsTime: { p: 0.045 } } });
  assert.deepEqual(budget.entries.map((e) => e.clear), [true, false, false]);
});

test("a contribution calendar that ends a day before or after the local date keeps all 30 days and the streak", () => {
  const days = Array.from({ length: 60 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), contributionCount: 1 }));
  const calendar = { contributionCalendar: { weeks: [{ contributionDays: days }] } };
  for (const today of ["2026-02-28", "2026-03-01", "2026-03-02"]) {
    const year = insights.summarizeContributions(calendar, today);
    assert.deepEqual([year.last30, year.currentStreak], [30, 60], today);
  }
});

test("duration labels round before they choose a unit", () => {
  assert.equal(insights.durationLabel(0.5), "30 min");
  assert.equal(insights.durationLabel(0.993), "1.0 h", "just under an hour must not print 60 min");
  assert.equal(insights.durationLabel(9), "9.0 h");
  assert.equal(insights.durationLabel(9.96), "10 h", "just under 10 hours must not print 10.0 h");
  assert.equal(insights.durationLabel(47.4), "47 h");
  assert.equal(insights.durationLabel(47.5), "2 days", "just under 48 hours must not print 48 h");
  assert.equal(insights.durationLabel(48), "2 days");
});

test("a squash-merge revert title links to the pull request named in its (#n) suffix", () => {
  const earlier = outcomeRow(45, 0, 2, 10, { fields: { title: "Add thing" } });
  const revert = outcomeRow(46, 5, 1, 5, { fields: { title: 'Revert "Add thing (#45)"' } });
  const followed = insights.summarizeOutcomes(Object.fromEntries([earlier, revert]), "me", outcomeNow).rework;
  assert.equal(followed.followed, 1);
  assert.deepEqual(followed.examples.map((x) => [x.number, x.by]), [[45, 46]]);
  const quoted = outcomeRow(46, 5, 1, 5, { fields: { title: 'Revert "Add thing"' } });
  assert.equal(insights.summarizeOutcomes(Object.fromEntries([earlier, quoted]), "me", outcomeNow).rework.followed, 1);
});

test("GraphQL account type decides bot status before the login heuristic", () => {
  const pull = (login, type) => insights.normalizePullRequest({
    title: "T", state: "OPEN", merged: false, createdAt: "2026-10-01T00:00:00Z", mergedAt: null, closedAt: null,
    additions: 1, deletions: 1, headRefName: "x",
    author: type ? { __typename: type, login } : { login },
    mergedBy: { login: "me" },
    reviews: { totalCount: 1, nodes: [{ submittedAt: "2026-10-01T01:00:00Z", state: "APPROVED",
      author: type ? { __typename: type, login } : { login } }] },
  }, "o/r", 1, "search");
  for (const login of ["copilotkid", "anna-bot"]) {
    assert.equal(pull(login, "User").authorBot, false, `${login} User author`);
    assert.equal(pull(login, "User").reviewList[0].bot, false, `${login} User review`);
    assert.equal(pull(login, "Bot").authorBot, true, `${login} Bot author`);
    assert.equal(pull(login, "Bot").reviewList[0].bot, true, `${login} Bot review`);
    assert.equal(pull(login, null).authorBot, true, `${login} missing type falls back`);
    assert.equal(pull(login, null).reviewList[0].bot, true, `${login} missing type review falls back`);
  }
  const conv = insights.flattenConversations({ issues: { issueCount: 2, nodes: [
    { __typename: "Issue", number: 1, title: "A", issueState: "OPEN", repository: { nameWithOwner: "me/app" },
      comments: { totalCount: 1, nodes: [{ author: { __typename: "User", login: "copilotkid" }, createdAt: "2026-03-01T00:00:00Z", bodyText: "hi" }] } },
    { __typename: "Issue", number: 2, title: "B", issueState: "OPEN", repository: { nameWithOwner: "me/app" },
      comments: { totalCount: 1, nodes: [{ author: { __typename: "Bot", login: "anna-bot" }, createdAt: "2026-03-01T00:00:00Z", bodyText: "ci" }] } },
  ] } }, "me");
  assert.deepEqual(conv.items.map((c) => [c.author, c.bot]), [["copilotkid", false], ["anna-bot", true]]);
  const asked = insights.summarizeReviewRequests({ issueCount: 1, nodes: [{
    __typename: "PullRequest", number: 3, title: "Ask", isDraft: false, createdAt: "2026-10-01T00:00:00Z",
    additions: 1, deletions: 0, repository: { nameWithOwner: "me/app" },
    author: { __typename: "User", login: "copilotkid" },
    reviewRequests: { nodes: [] }, timelineItems: { nodes: [] },
  }] }, "me", Date.parse("2026-10-02T00:00:00Z"));
  assert.equal(asked.items[0].authorBot, false);
  assert.equal(insights.normalizeSearchPullRequest({
    repo: "me/app", number: 4, title: "Public", createdAt: "2026-10-01T00:00:00Z",
    author: "copilotkid", authorType: "User",
  }).authorBot, false);
  assert.equal(insights.normalizeSearchPullRequest({
    repo: "me/app", number: 5, title: "Public", createdAt: "2026-10-01T00:00:00Z",
    author: "copilotkid",
  }).authorBot, true);
  assert.equal(pull("helper", "Bot").authorBot, true, "REST/GraphQL Bot type wins over a human-looking login");
  assert.equal(insights.normalizeSearchPullRequest({
    repo: "me/app", number: 6, title: "Public", createdAt: "2026-10-01T00:00:00Z",
    author: "helper", authorType: "Bot",
  }).authorBot, true);
  assert.equal(pull("mona_acme", "EnterpriseUserAccount").authorBot, false);
  assert.equal(pull("mona_acme", "Mannequin").authorBot, false);
});

test("a fork branch is matched to the pull request it opened upstream", () => {
  const events = [
    { id: "1", type: "CreateEvent", created_at: "2026-03-01T00:00:00Z", repo: { name: "me/proj" }, payload: { ref_type: "branch", ref: "fix/a" } },
    { id: "2", type: "PullRequestEvent", created_at: "2026-03-02T00:00:00Z", repo: { name: "up/proj" },
      payload: { action: "opened", number: 7, pull_request: { head: { ref: "fix/a", repo: { name: "proj", url: "https://api.github.com/repos/me/proj" } } } } },
  ];
  const now = "2026-03-10T00:00:00Z";
  assert.deepEqual(insights.summarizeFollowThrough(events, {}, now).withoutPr, []);
  assert.deepEqual(insights.summarizeFollowThrough([events[0]], { x: { title: "t", repo: "up/proj", headRepo: "me/proj", headRef: "fix/a" } }, now).withoutPr, []);
});

test("a later pull request that mentions a merge is a place to look and changes no rate", () => {
  const now = "2026-12-20T00:00:00Z";
  const day = (d, h = 0) => new Date(Date.parse("2026-12-01T00:00:00Z") + d * 864e5 + h * 36e5).toISOString();
  const merge = (number, d, fields = {}) => ({ repo: "me/app", number, title: `Change ${number}`, author: "me", state: "MERGED", merged: true,
    createdAt: day(d), mergedAt: day(d, 1), reviews: 0, reviewList: [], mentions: [], ...fields });
  const by = (number, d, repo = "me/app") => ({ repo, number, at: day(d) });
  const info = (mentions) => Object.fromEntries([
    merge(1, 1, mentions && { mentions: [by(2, 2), by(50, 3), by(60, 2)] }), // the next step, one day later, before #50
    merge(2, 2, mentions && { mentions: [by(3, 8), by(50, 3), by(9, 2.5, "me/other")] }), // too late, a roundup, another repository
    merge(3, 3, mentions && { mentions: [by(50, 4), by(4, 2)] }), // #4 was opened before this merged
    merge(4, 5, mentions && { mentions: [by(5, 6)] }),
    merge(5, 6, { title: "[app] - Fix #4", ...(mentions ? {} : { mentions: undefined }) }),
  ].map((pr) => [insights.prKey(pr.repo, pr.number), pr]));
  const before = insights.summarizeOutcomes(info(false), "me", now);
  const after = insights.summarizeOutcomes(info(true), "me", now);
  assert.deepEqual(after.revisited, { read: 5, list: [{ repo: "me/app", number: 1, by: 2, hours: 23 }] });
  // The house title style, a tag and a dash before the word, names its merge like any other fix title.
  assert.deepEqual([after.rework.followed, after.rework.examples[0].by], [1, 5], "#4 is counted by its title, so it is not listed again");
  assert.deepEqual(insights.snapshotOf(after), insights.snapshotOf(before));
  assert.deepEqual(after.rework, before.rework);
  const unread = insights.summarizeOutcomes({ a: merge(1, 1, { mentions: null }) }, "me", now);
  assert.deepEqual(unread.revisited, { read: 0, list: [] });

  const source = (fields) => ({ source: { __typename: "PullRequest", number: 7, createdAt: day(1), repository: { nameWithOwner: "me/app" }, ...fields } });
  assert.deepEqual(insights.mentionFacts({ pullRequest: { timelineItems: { nodes: [source(), source({ __typename: "Issue" }), source({ repository: null }), null] } } }), [by(7, 1)]);
  assert.equal(insights.mentionFacts(null), null);
});

test("a mentioned merge joins the follow-up card only once fix titles brought the card up", () => {
  const now = "2026-12-20T00:00:00Z";
  const at = (d) => new Date(Date.parse("2026-12-01T00:00:00Z") + d * 864e5).toISOString();
  const pr = (number, d, title, mentions = []) => [`me/app#${number}`, { repo: "me/app", number, title, author: "me", state: "MERGED", merged: true,
    createdAt: at(d), mergedAt: at(d + 0.1), reviews: 0, reviewList: [], mentions }];
  const run = (rows) => {
    const prInfo = Object.fromEntries(rows);
    const outcomes = insights.summarizeOutcomes(prInfo, "me", now);
    return insights.deriveSuggestions({ login: "me", now, prInfo, outcomes }).items.find((c) => c.id === "trace-follow-up-fixes");
  };
  const mention = [{ repo: "me/app", number: 6, at: at(4) }];
  const plain = [pr(3, 3, "C", mention), pr(6, 4, "Keep unread data unread"), pr(7, 7, "G")];
  assert.equal(run([pr(1, 1, "A"), pr(2, 2, "B"), ...plain]), undefined, "a mention alone is not a follow-up fix");
  const card = run([pr(1, 1, "A"), pr(2, 2, "Fix #1"), ...plain, pr(8, 8, "Fix #7")]);
  assert.match(card.targets.at(-1).text, /^me\/app #3: #6 mentions it, opened 22 h later$/);
  assert.match(card.seen, /^Fix or revert titles named 2 of your 6 settled merges.*1 more merge was mentioned .* not counted here\.$/);
  assert.equal(card.metric.value, 2 / 6);
});
