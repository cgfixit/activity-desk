const assert = require("node:assert/strict");
const { test } = require("node:test");
const { weeklyReview, completedWeeks, REVIEW_LIMIT, updateFeedback, summarizeOutcomes, snapshotOf, agentOfPull } = require("../Activity Desk.app/Contents/Resources/app/insights.js");

const week = "2026-06-01";
const at = "2026-06-08T00:00:00Z";
const iso = (seconds) => new Date(Date.parse(week) + seconds * 1000).toISOString();
const pr = (number, opened, merged, extra = {}) => ({
  author: "me", repo: "org/tool", title: "An example", number, createdAt: iso(opened),
  merged: merged != null, mergedAt: merged == null ? null : iso(merged), reviews: null, reviewList: null, ...extra,
});
const review = (info, opts = {}) => weeklyReview({ info, login: "ME", week, at, ...opts });

test("last complete Monday week uses UTC and separates openings from merges", () => {
  assert.equal(completedWeeks("2026-06-07T19:59:59-04:00", 90)[0], "2026-05-25");
  assert.equal(completedWeeks("2026-06-07T20:00:00-04:00", 90)[0], week);
  assert.equal(completedWeeks(at, 90).length, 12);
  assert.deepEqual(completedWeeks(at, 6), []);
  assert.equal(review(null), null, "failed search");
  assert.equal(review([], { week: "2026-05-26" }), null, "invalid start");
  assert.equal(review([], { week: "2026-06-08" }), null, "unfinished week");
  assert.equal(review([]).opened, 0, "an empty search was read");
  const first = pr(1, -1, 0);
  const end = 7 * 86400;
  const r = review([
    first, { ...first }, pr(2, 0, end), pr(3, end - 1, null), pr(4, end, end + 5),
    pr(5, 0, 1, { author: "another" }), pr(6, 0, 2, { repo: "org/other" }),
    pr(7, 0, 5, { createdAt: null }), pr(8, 20, 18),
  ], { repo: "org/Tool" });
  assert.deepEqual([r.opened, r.merged, r.reviews.known, r.experiment], [3, 1, 0, "record"]);
  assert.deepEqual(r.example, { repo: "org/tool", number: 1 });
});

test("weekly batches are disjoint within a repository, overlap before the first merge and span at most five minutes", () => {
  const rows = [
    pr(1, 0, 5), pr(2, 1, 12), pr(3, 4, 305), pr(4, 5, 60), pr(5, 0, 306),
    pr(6, 0, 9, { repo: "org/other" }), pr(7, 0, 11, { repo: "org/other" }),
    pr(8, 10, 600), pr(9, 15, 610), pr(10, 60, 690),
  ];
  const r = review(rows);
  assert.equal(r.experiment, "integration");
  assert.equal(r.context.grouped, 6);
  assert.deepEqual(r.context.batches.map((b) => [b.duration, b.members.map((m) => m.number)]), [
    [90000, [8, 9, 10]], [300000, [1, 2, 3]],
  ]);
  assert.deepEqual(r.context, review(rows.reverse()).context);
  assert.equal(review([pr(1, 0, 10), pr(2, 10, 15), pr(3, 14, 16)]).context.grouped, 0);
});

test("weekly review uses complete non-author timelines and ignores reviews after merge", () => {
  const other = { login: "reader", at: iso(10), state: "approved" };
  const data = { reviews: 1, reviewList: [other], lastCommitAt: iso(20) };
  const r = review([
    pr(1, 1, 30, { ...data, reviewList: [other, { ...other, at: iso(40) }], reviews: 2 }),
    pr(2, 1, 31, { ...data, reviews: 2 }), pr(3, 1, 32, { ...data, lastCommitAt: iso(10) }),
    pr(4, 1, 33, { ...data, lastCommitAt: null }), pr(5, 1, 34, { ...data, lastCommitAt: iso(35) }),
    pr(6, 1, 35, { ...data, reviewList: [{ ...other, login: "ME" }] }),
    pr(7, 1, 36, { ...data, reviewList: [{ ...other, at: null }] }), pr(8, 1, 37),
    pr(9, 1, 38, { reviews: 0, reviewList: [] }),
  ]);
  assert.equal(r.experiment, "freshness");
  assert.deepEqual([r.reviews.known, r.reviews.reviewed.length, r.reviews.timed], [6, 4, 2]);
  assert.deepEqual(r.reviews.newer, [{ repo: "org/tool", number: 1 }]);
});

test("weekly review counts the final review at merge time and rejects pre-opening review dates", () => {
  const merged = pr(1, 1, 30, { lastCommitAt: iso(20), reviews: 2, reviewList: [
    { login: "reader", at: iso(10) }, { login: "reader", at: iso(30) },
  ] });
  const invalid = pr(2, 1, 30, { lastCommitAt: iso(20), reviews: 1, reviewList: [{ login: "reader", at: iso(0) }] });
  const r = review([merged, invalid]);
  assert.deepEqual([r.reviews.known, r.reviews.timed, r.reviews.newer, r.experiment], [1, 1, [], "record"]);
});

test("recurring data gaps and unclear references are prompts, not defect counts", () => {
  const context = [
    pr(1, -90000, -86400, { title: "Handle partial results" }),
    pr(2, 0, 15, { title: "Unknown search values" }),
    pr(3, -30 * 86400, -29 * 86400, { title: "Missing pages" }),
    pr(4, 1, 20, { title: "An unrelated empty folder" }),
  ];
  const r = review(context);
  assert.equal(r.experiment, "evidence");
  assert.equal(r.context.gaps.length, 2);
  assert.deepEqual([r.merged, r.context.merged], [2, 3]);
  assert.equal(review(context.slice(1)).experiment, "record");
  const titles = review([...context, pr(5, 30, null, { title: "Fix crash" }), pr(6, 40, null, { title: "Revert #2" })]);
  assert.equal(titles.experiment, "trace");
  assert.equal(titles.unassigned[0].candidates, 3);
  assert.deepEqual(titles.named, [{ repo: "org/tool", number: 6 }]);
  assert.doesNotMatch(JSON.stringify(titles), /crash|Unknown search|folder/);
});

test("weekly work groups include dependency updates without changing snapshots or authorship", () => {
  const pulls = [
    pr(1, -10, 10, { headRef: "dependabot/npm/pkg", title: "fix: update package" }),
    pr(2, 0, 11, { headRef: "renovate/example" }), pr(3, 0, null, { title: "Bump lib from 1 to 2" }),
    pr(4, 0, 13, { title: "chore(deps-dev): update tool", headRef: "codex/update" }),
    pr(5, 0, 14, { title: "feat(api): add search" }), pr(6, 0, 15, { headRef: "fix/button" }),
    pr(7, 0, 16, { title: "Docs: quick start" }), pr(8, 0, 17, { headRef: "ci/lint" }),
    pr(9, 0, 18, { title: "Investigate bump in traffic" }),
  ];
  const snapshot = () => snapshotOf(summarizeOutcomes(pulls, "me", at));
  const before = snapshot();
  const r = review([...pulls, pulls[0], pr(10, 0, 12, { author: "other" })]);
  assert.deepEqual(r.work.map((g) => [g.kind, g.opened, g.merged]), [
    ["deps", 3, 3], ["feature", 1, 1], ["fix", 1, 1], ["docs", 1, 1], ["ci", 1, 1], ["other", 1, 1],
  ]);
  assert.deepEqual([r.opened, r.merged, before.merged], [8, 8, 8]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(pulls.slice(0, 4).map(agentOfPull), ["", "", "", "Codex"]);
  assert.equal(new Set(r.work[0].examples.map((p) => p.number)).size, 3);
  assert.doesNotMatch(JSON.stringify(r.work), /toolkit|renovate|traffic|codex|Bump/);
});

test("weekly work types recognize explicit bracketed tags without interpreting unrelated prefixes", () => {
  const titles = ["[fix] - Keep tabs", "[docs] Guide", "[feat] - Search", "[CI] Build", "[deps] - Update",
    "[area] - Bump package", "[test] - More examples", "[infrastructure] - Move", "An unclassified change"];
  const result = review(titles.map((title, i) => pr(i + 1, 0, null, { title })));
  assert.deepEqual(Object.fromEntries(result.work.map((g) => [g.kind, g.opened])),
    { fix: 1, docs: 1, feature: 1, ci: 1, deps: 2, other: 3 });
  assert.equal(result.opened, titles.length);
});

test("weekly experiments use only the latest prior rating for this view and fall through in evidence order", () => {
  const pulls = [
    pr(1, 1, 30, { reviews: 1, reviewList: [{ login: "reader", at: iso(10) }], lastCommitAt: iso(20) }),
    pr(2, 0, 31, { title: "Report partial results" }), pr(3, 0, 32, { title: "Missing counts" }),
    pr(4, 40, null, { title: "Fix crash" }),
  ];
  const response = { source: "filtered", repo: "org/tool", week: "2026-05-18", experiment: "freshness", rating: "incorrect", changed: null };
  const pick = (feedback, opts = {}) => review(pulls, { repo: "Org/Tool", source: "filtered", feedback, ...opts });
  for (const patch of [{ source: "direct" }, { repo: "org/other" }, { week }, { week: "2026-06-08" },
    { rating: "correct" }, { rating: "changed" }, { rating: null, changed: 0 }]) {
    assert.equal(pick([{ ...response, ...patch }]).experiment, "freshness");
  }
  assert.equal(pick([response], { source: "account", repo: "" }).experiment, "freshness");
  assert.equal(pick([response, { ...response, week: "2026-05-25", rating: "correct" }]).experiment, "freshness");
  const feedback = [response];
  for (const experiment of ["integration", "trace", "evidence", "record"]) {
    assert.equal(pick(feedback).experiment, experiment);
    feedback.push({ ...response, experiment, rating: "addressed" });
  }
  assert.equal(pick(feedback).experiment, null);
  assert.equal(pick(feedback).skipped.length, 5);
  assert.equal(pick(null).experiment, "freshness");
  assert.equal(pick(updateFeedback(feedback, { ...response, rating: null })).experiment, "freshness");
});

test("weekly feedback is bounded per account and replacing a response keeps the other experiment", () => {
  const response = { week: "2025-11-03", repo: "org/tool", source: "direct", experiment: "record", rating: "correct", changed: null };
  const list = Array.from({ length: REVIEW_LIMIT }, (_, i) => ({ ...response, repo: "org/tool" + i }));
  const next = updateFeedback(list, response);
  assert.equal(next.length, REVIEW_LIMIT);
  assert.equal(next.includes(list.at(-1)), false);
  const changed = updateFeedback(next, { ...response, experiment: "integration" });
  const cleared = updateFeedback(changed, { ...response, rating: null });
  assert.equal(cleared.length, REVIEW_LIMIT - 1);
  assert.equal(cleared[0].experiment, "integration");
});
