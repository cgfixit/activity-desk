const assert = require("node:assert/strict");
const { test } = require("node:test");
const insights = require("../Activity Desk.app/Contents/Resources/app/insights.js");

// Where each expected value comes from:
// - Wilson ranges: statsmodels 0.15.0, proportion_confint(k, n, method="wilson").
// - Median ranges and ranks: scipy 1.18.1, quantile_test(values, p=0.5).confidence_interval(0.95).
//   Coverage is 1 - 2 P(W <= rank - 1) for W ~ Binomial(n, 1/2), worked by hand.
// - Outcome curves: statsmodels CumIncidenceRight and SurvfuncRight; the ten-pull-request one also
//   with lifelines 0.30.3 AalenJohansenFitter.
// - Routine ranges: the published NIST and Wheeler series, recomputed with numpy.
const six = (x) => Number(x.toFixed(6));
const NOW = "2026-06-08T00:00:00Z";
const ago = (hours) => new Date(Date.parse(NOW) - hours * 36e5).toISOString();

test("wilsonInterval matches statsmodels, and keeps its width at 0 of n and n of n", () => {
  for (const [k, n, low, high] of [[0, 10, 0, 0.277533], [10, 10, 0.722467, 1], [2, 5, 0.117621, 0.769276], [2, 10, 0.056682, 0.509838], [1, 1, 0.206549, 1]]) {
    const r = insights.wilsonInterval(k, n);
    assert.deepEqual([six(r.low), six(r.high), r.k, r.n], [low, high, k, n], `${k} of ${n}`);
  }
});

test("wilsonInterval gives no range for anything that is not k of n", () => {
  for (const [k, n] of [[0, 0], [3, 2], [-1, 5], [2.5, 5], ["2", 5], [NaN, 5], [2, Infinity]]) {
    assert.equal(insights.wilsonInterval(k, n), null, `${k} of ${n}`);
  }
});

test("medianInterval matches scipy on three samples, whatever order they arrive in", () => {
  for (const [values, low, high, coverage] of [
    [[72, 3, 40, 8, 24, 12], 3, 72, 0.96875],
    [[2, 5, 7, 11, 13, 20, 31, 48, 90, 200], 5, 90, 0.978516],
    [[1, 3, 4, 4, 6, 9, 12, 15, 22, 30, 41, 60, 75, 110, 300], 4, 60, 0.964844],
  ]) {
    const r = insights.medianInterval(values);
    assert.deepEqual([r.low, r.high, r.n, six(r.coverage)], [low, high, values.length, coverage]);
  }
});

test("medianInterval gives no range for five values, whose two tails add up to more than 5%", () => {
  assert.equal(insights.medianInterval([1, 2, 3, 4, 5]), null);
  assert.equal(insights.medianInterval([]), null);
});

test("medianInterval counts in from each end by scipy's ranks for 6 to 20 values", () => {
  const ranks = [[1, 6], [1, 7], [1, 8], [2, 8], [2, 9], [2, 10], [3, 10], [3, 11], [3, 12], [4, 12], [4, 13], [5, 13], [5, 14], [5, 15], [6, 15]];
  ranks.forEach(([low, high], i) => {
    const r = insights.medianInterval(Array.from({ length: i + 6 }, (_, k) => k + 1));
    assert.deepEqual([r.low, r.high], [low, high], `${i + 6} values`);
  });
});

// Ten pull requests: merged at 1, 2, 2, 5 and 9 hours, closed unmerged at 3 and 7, still open at 4, 6 and 12.
const TEN = [[1, "merged"], [2, "merged"], [2, "merged"], [5, "merged"], [9, "merged"], [3, "closed"], [7, "closed"], [4, "open"], [6, "open"], [12, "open"]];
// Seven with ties: at 3 hours one merges, one closes and one is still open.
const TIES = [[3, "merged"], [3, "open"], [3, "closed"], [5, "merged"], [8, "open"], [8, "merged"], [10, "open"]];
const column = (curve, key) => curve.steps.map((s) => six(s[key]));

test("outcomeCurve counts a closed pull request as its own ending, not as one that may merge later", () => {
  const curve = insights.outcomeCurve(TEN);
  assert.deepEqual(column(curve, "hours"), [1, 2, 3, 5, 7, 9]);
  assert.deepEqual(column(curve, "watched"), [10, 9, 7, 5, 3, 2]);
  // Treating the two closed ones as still waiting would put merges at 0.72 by 9 hours.
  assert.deepEqual(column(curve, "merged"), [0.1, 0.3, 0.3, 0.42, 0.42, 0.58]);
  assert.deepEqual(column(curve, "closed"), [0, 0, 0.1, 0.1, 0.26, 0.26]);
  assert.deepEqual(column(curve, "open"), [0.9, 0.7, 0.6, 0.48, 0.32, 0.16]);
});

test("outcomeCurve keeps a pull request still open at a tied age among those watched at that age", () => {
  const curve = insights.outcomeCurve(TIES);
  assert.deepEqual(column(curve, "watched"), [7, 4, 3]);
  assert.deepEqual(column(curve, "merged"), [0.142857, 0.321429, 0.5]);
  assert.deepEqual(column(curve, "closed"), [0.142857, 0.142857, 0.142857]);
  assert.deepEqual(column(curve, "open"), [0.714286, 0.535714, 0.357143]);
});

test("the three shares add up to 1 at every step", () => {
  for (const rows of [TEN, TIES]) {
    for (const s of insights.outcomeCurve(rows).steps) assert.equal(six(s.merged + s.closed + s.open), 1);
  }
});

test("curveAt reads the last step at or before an age, and everything open before the first", () => {
  const curve = insights.outcomeCurve(TEN);
  assert.deepEqual(insights.curveAt(curve, 0.5), { hours: 0, watched: 10, merged: 0, closed: 0, open: 1 });
  assert.equal(insights.curveAt(curve, 4).hours, 3);
  assert.equal(insights.curveAt(curve, 5).hours, 5);
  assert.equal(six(insights.curveAt(curve, Infinity).merged), 0.58);
});

// Seventeen pull requests: nine merged, two closed unmerged, six still open. Six are still watched at
// 14 hours, the last age with five or more, so "merged later" counts merges up to 14 hours.
// Expected shares from lifelines 0.30.3 (AalenJohansenFitter over KaplanMeierFitter on any ending):
// (F(14) - F(3)) / S(3) = (0.552941 - 0.176471) / 0.823529, and the same curve refitted on the rows
// watched past 3 hours gives 0.457143 at 14 hours.
const LATER = [...[1, 2, 3, 4, 6, 8, 10, 12, 14].map((h) => [h, "merged"]), [5, "closed"], [9, "closed"],
  ...[7, 20, 21, 22, 23, 24].map((h) => [h, "open"])];

test("mergesLater is the share of those still open at an age that had merged by the last well-watched age", () => {
  const curve = insights.outcomeCurve(LATER);
  const at3 = insights.mergesLater(curve, 3);
  // S(14) / S(3) = 0.323529 / 0.823529 (lifelines KaplanMeierFitter): those open at 3 hours still open at 14.
  assert.deepEqual([six(at3.chance), six(at3.open), at3.ended, at3.by], [0.457143, 0.392857, 8, 14]);
  assert.deepEqual([six(insights.mergesLater(curve, 7).chance), insights.mergesLater(curve, 7).ended], [0.4, 5]);
  const rebuilt = insights.outcomeCurve(LATER.filter(([h]) => h > 3));
  assert.equal(six(insights.curveAt(rebuilt, 14).merged), 0.457143, "the same share from only the rows watched past 3 hours");
});

test("mergesLater stops at the last ending with five still watched, and says what was still open then", () => {
  // Fifteen merges by 60 hours, two still open at 70 and 80, then four merges that only they outlast.
  // At 60 hours six are watched; from 100 on, four or fewer, where one pull request swings the curve.
  const curve = insights.outcomeCurve([...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 40, 50, 60].map((h) => [h, "merged"]),
    [70, "open"], [80, "open"], ...[100, 110, 120, 130].map((h) => [h, "merged"])]);
  const later = insights.mergesLater(curve, 15);
  // Eleven were open at 15 hours: five merged by 60, and six were still open then. Read to the very
  // end instead, all nine endings would count and the share would be 1.
  assert.deepEqual([six(later.chance), six(later.open), later.ended, later.by], [six(5 / 11), six(6 / 11), 5, 60]);
  assert.equal(six(insights.curveAt(curve, Infinity).merged), 1);
});

test("mergesLater says nothing where fewer than five finished after the age, however many are still open", () => {
  assert.equal(insights.LIFETIME_MIN_WATCHED, 5);
  const curve = insights.outcomeCurve(LATER);
  assert.equal(insights.mergesLater(curve, 9.5), null, "four finished between 9.5 and 14 hours");
  assert.equal(insights.mergesLater(curve, 14), null, "nothing is read past the last well-watched age");
  assert.equal(insights.mergesLater(insights.outcomeCurve(TEN), 4), null, "five were watched past 4 hours, but only three finished");
  // Twelve quick merges and five still open: the open ones say only that they lasted, not that none merge.
  const waiting = insights.outcomeCurve([...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((h) => [h, "merged"]), ...[300, 400, 500, 600, 700].map((h) => [h, "open"])]);
  assert.equal(insights.mergesLater(waiting, 24), null);
  // One merge at the very end of a thin tail does not read as near-certain.
  const tail = insights.outcomeCurve([...[1, 2, 3, 4, 5, 6].map((h) => [h, "merged"]), ...[150, 160, 170, 180].map((h) => [h, "open"]), [200, "merged"]]);
  assert.equal(insights.mergesLater(tail, 100), null);
  assert.equal(insights.mergesLater(curve, -1), null);
  assert.equal(insights.mergesLater(null, 4), null);
});

test("routineRange reproduces the NIST and Wheeler limits and flags only Wheeler's sixteenth resistance", () => {
  const flagged = (r) => r.flags.map((f, i) => (f ? [i, f] : null)).filter(Boolean);
  const nist = insights.routineRange([49.6, 47.6, 49.9, 51.3, 47.8, 51.2, 52.6, 52.4, 53.6, 52.1]);
  assert.deepEqual([nist.mean.toFixed(2), nist.upper.toFixed(4), nist.lower.toFixed(4), flagged(nist), nist.run], ["50.81", "55.8049", "45.8151", [], null]);
  const resistances = insights.routineRange([5045, 4350, 4350, 3975, 4290, 4430, 4485, 4285, 3980, 3925, 3645, 3760, 3300, 3685, 3463, 5200]);
  assert.deepEqual([resistances.mean, resistances.upper.toFixed(1), resistances.lower.toFixed(1), flagged(resistances)], [4135.5, "5082.3", "3188.7", [[15, "high"]]]);
  const viscosities = insights.routineRange([473, 450, 464, 459, 450, 462, 481, 456, 451, 447]);
  assert.deepEqual([viscosities.upper.toFixed(1), viscosities.lower.toFixed(1), flagged(viscosities)], ["493.6", "425.0", []]);
});

test("routineRange says why it draws no range: too few weeks, too rare, or barely moving", () => {
  assert.match(insights.routineRange([4, 5, 4, 5, 4, 5, 4, 5, 4]).short, /^needs 10 completed weeks; 9 loaded$/);
  assert.match(insights.routineRange([1, 3, 1, 3, 1, 3, 1, 3, 1, 3]).short, /^needs an average of 3 a week; yours is 2$/);
  assert.match(insights.routineRange([4, 4, 4, 5, 4, 4, 4, 4, 4, 4]).short, /changes too little from week to week/);
  assert.equal(insights.routineRange([4, 4, 4, 5, 4, 4, 4, 4, 4, 4]).upper, undefined);
});

test("routineRange stops the lower limit at 0, so a week with none is not flagged", () => {
  const r = insights.routineRange([0, 6, 0, 6, 0, 6, 0, 6, 0, 6]);
  assert.deepEqual([r.mean, r.lower, r.upper, r.flags.filter(Boolean)], [3, 0, 18.96, []]);
});

test("routineRange reports eight weeks in a row on one side of the average, and not seven", () => {
  assert.deepEqual(insights.routineRange([2, 4, 2, 4, 7, 8, 7, 8, 7, 8, 7, 8]).run, { side: "high", from: 4, to: 11 });
  assert.equal(insights.routineRange([2, 4, 2, 4, 2, 7, 8, 7, 8, 7, 8, 7]).run, null);
});

test("a week on the average breaks a run", () => {
  // Four weeks above 6, one on it, four more above: eight above in nine weeks, and no run.
  const r = insights.routineRange([0, 1, 1, 7, 9, 7, 9, 6, 7, 9, 7, 9]);
  assert.deepEqual([r.mean, r.run], [6, null]);
});

// One account's pull requests. rows: [outcome, hours, extra]. A finished one ran `hours` from opening
// to its end; an open one is `hours` old now.
function account(rows) {
  return Object.fromEntries(rows.map(([outcome, hours, extra], i) => {
    const opened = outcome === "open" ? hours : 2000 + i;
    const ended = outcome === "open" ? null : ago(opened - hours);
    return [insights.prKey("me/app", i + 1), { repo: "me/app", number: i + 1, title: `Change ${i + 1}`, author: "me", source: "search",
      state: outcome.toUpperCase(), merged: outcome === "merged", createdAt: ago(opened), mergedAt: outcome === "merged" ? ended : null, closedAt: ended, ...extra }];
  }));
}
const rows = (outcome, hours, extra) => hours.map((h) => [outcome, h, extra]);
const outcomes = (...groups) => insights.summarizeOutcomes(account(groups.flat()), "me", NOW);
const SIX = rows("merged", [1, 2, 3, 4, 5, 6]);

test("lifetime needs ten pull requests from the search, six of them merged", () => {
  assert.equal(insights.LIFETIME_MIN, 10);
  assert.equal(outcomes(rows("merged", [1, 2, 3, 4, 5, 6, 7, 8, 9])).lifetime, null, "nine pull requests");
  assert.equal(outcomes(rows("merged", [1, 2, 3, 4, 5]), rows("open", [200, 300, 400, 500, 600])).lifetime, null, "five merges");
  const l = outcomes(SIX, rows("open", [200, 300]), rows("closed", [50, 60])).lifetime;
  assert.deepEqual([l.n, l.merged, l.closed, l.open, l.horizonHours], [10, 6, 2, 2, 300]);
});

test("a pull request still open moves the half-merged age past the median of merges alone", () => {
  const o = outcomes(SIX, rows("open", [200, 300, 400, 500]));
  assert.deepEqual([o.baseline.medianHours, o.lifetime.medianHours], [3.5, 5]);
  assert.deepEqual([o.baseline.medianRange.low, o.baseline.medianRange.high], [1, 6]);
});

test("the half-merged age is not reached, and not replaced, when fewer than half merge", () => {
  const o = outcomes(rows("merged", [1, 2, 3, 4, 5, 6, 7, 8]), rows("open", [200, 300, 400, 500, 600, 700, 800, 900, 950]));
  assert.deepEqual([o.baseline.medianHours, o.lifetime.medianHours], [4.5, null]);
});

test("pull requests known only from the Events feed are left out of lifetime", () => {
  const o = outcomes(SIX, rows("open", [200, 300, 400, 500]), rows("open", [600, 700, 800], { source: "events" }));
  assert.equal(o.flow.openNow.length, 7);
  assert.deepEqual([o.lifetime.n, o.lifetime.open, o.lifetime.horizonHours, o.lifetime.medianHours], [10, 4, 500, 5]);
});

test("each open pull request carries what became of the ones that finished after its age, or null", () => {
  const o = outcomes(SIX, rows("merged", [20, 30, 40, 50, 60]), rows("closed", [45]), rows("open", [10, 300, 400, 500, 600]));
  // Sixteen pull requests. Past 10 hours, six finished by 60 hours, the last age with five still watched.
  const later = o.flow.openNow.map((p) => [Math.round(p.days * 24), p.later && [six(p.later.chance), six(p.later.open), p.later.ended, p.later.by]]);
  assert.deepEqual(later.slice(0, 4), [[600, null], [500, null], [400, null], [300, null]]);
  // Ten were open past 10 hours: five merged and one closed by 60, and the four at 300 and over were still open.
  assert.deepEqual(later[4], [10, [0.5, 0.4, 6, 60]]);
  assert.equal(o.lifetime.reachHours, 60);
  assert.equal(outcomes(SIX).flow.openNow.some((p) => "later" in p), false, "no curve, so nothing is attached");
});

test("the unfinished-work finding waits for a half-merged age 1.5 times the median of merges", () => {
  const finding = (open) => insights.deriveObservations({ outcomes: outcomes(SIX, rows("open", open)) }).find((f) => f.id === "unfinished-work-slower");
  assert.equal(finding([200, 300, 400, 500]), undefined, "5 h against 3.5 h");
  const found = finding([200, 300, 400, 500, 600]);
  assert.equal(found.tone, "info");
  assert.match(found.detail, /^Half of your 6 merges from the search finished within 3\.5 h\. Counting the 5 still open as well, half of what you open merges within 6\.0 h\./);
});

test("the unfinished-work finding compares the same pull requests, not merges known only from the Events feed", () => {
  // Nine search merges near 44 hours and one opened an hour ago. Twenty quick merges from the Events feed
  // pull the baseline median to 1 hour, but the open one is not why the two numbers differ.
  const o = outcomes(rows("merged", [40, 41, 42, 43, 44, 45, 46, 47, 48]), rows("open", [1]), rows("merged", Array(20).fill(1), { source: "events" }));
  assert.deepEqual([o.baseline.medianHours, o.lifetime.medianHours, o.lifetime.mergedMedianHours], [1, 44, 44]);
  assert.equal(insights.deriveObservations({ outcomes: o }).some((f) => f.id === "unfinished-work-slower"), false);
});

test("the half-merged age is not read where fewer than five are still watched", () => {
  // Four of thirteen merge early, six are still open at 5 to 10 hours, and the half is passed at 500 hours by one of three.
  const o = outcomes(rows("merged", [1, 2, 3, 4]), rows("open", [5, 6, 7, 8, 9, 10]), rows("merged", [500, 600, 700]));
  assert.deepEqual([o.lifetime.medianHours, o.lifetime.reachHours], [null, 4]);
});

// The stale pull request card for one account, with the finding that links to it.
function settle(...groups) {
  const info = account(groups.flat());
  const o = insights.summarizeOutcomes(info, "me", NOW);
  const observations = insights.deriveObservations({ outcomes: o });
  const card = insights.deriveSuggestions({ login: "me", now: NOW, prInfo: info, outcomes: o, observations }).items.find((i) => i.id === "settle-stale-prs");
  return { card, finding: observations.find((f) => f.id === "open-too-long"), try: card.act.map((a) => a[0]).slice(2) };
}
const QUICK = rows("merged", Array.from({ length: 30 }, (_, i) => i + 1));
const CLOSES = rows("closed", Array.from({ length: 16 }, (_, i) => 200 + i * 10));

test("the stale card counts a record against a pull request only when later merges could not change it", () => {
  // Twenty were open past 100 hours: sixteen closed by 350 and four are still open, so at most a fifth merge.
  const { card, finding, try: extra } = settle(QUICK, CLOSES, rows("open", [100, 1000, 1100, 1200, 1300]));
  assert.match(extra[0], /^Your own record is against 1 of the 5: of your pull requests that stayed open that long, an estimated one in four or fewer merged, even if every one still open goes on to\./);
  // The oldest still lead the list. The four past the reach of the curve say why they carry no share.
  assert.deepEqual(card.targets.map((t) => t.text), [54, 50, 45].map((days, i) => `me/app #${51 - i}: open ${days} days; too few of yours lasted this long and finished to compare`));
  assert.match(finding.detail, / Of your pull requests still open after 27 h, about 13% had merged by 15 days and 18% were still open then, going by the 19 that finished in between\.$/);
  assert.equal(card.reading.at(-1), "austin-2016");
  // With one long-open pull request instead of four, five are last watched at the thirteenth close, at 320 hours.
  const two = settle(QUICK, CLOSES, rows("open", [100, 1000]));
  assert.equal(two.card.targets[1].text, "me/app #47: open 4 days; of yours open this long, none had merged by 13 days and 24% were still open then (13 finished in between)");
});

test("the stale card does not count a record against a pull request while enough are still open to merge", () => {
  // Ten finished between 100 and 270 hours, eight of them merges, and five are still open past that.
  const slow = [QUICK, rows("merged", [200, 210, 220, 230, 240, 250, 260, 270]), rows("closed", [205, 215]), rows("open", [100, 1000, 1100, 1200, 1300, 1400])];
  assert.deepEqual(settle(...slow).try, []);
  const later = outcomes(...slow).flow.openNow.at(-1).later;
  assert.deepEqual([six(later.chance), six(later.open), later.ended, later.by], [0.533333, 0.333333, 10, 270]);
  // Twelve quick merges and five still open: nothing finished late, so nothing is said and no method is cited.
  const none = settle(rows("merged", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), rows("open", [300, 400, 500, 600, 700]));
  assert.deepEqual([none.try, none.card.reading.includes("austin-2016")], [[], false]);
  assert.match(none.finding.detail, /Oldest is me\/app #17, open 29 days\.$/);
});

test("evidenceOf does not call three of four clear: the range just clears the line, an exact count does not", () => {
  // scipy binom.sf(k - 1, n, line): 0.0837, 0.0579, 0.0625 against the 0.025 a clear range implies.
  for (const [k, n, line] of [[3, 4, 0.3], [3, 5, 0.2], [4, 4, 0.5]]) {
    const e = insights.evidenceOf([k, n, line]);
    assert.deepEqual([e.clear, e.reaches, e.low >= line], [false, false, true], `${k} of ${n}`);
  }
  // 9 of 10 at 0.5 (0.0107) and 11 of 20 at 0.3 (0.0171) stay clear. 8 of 20 at 0.2 has a range from
  // 0.219 but an exact count of 0.0321, so it is early. 6 of 20 at 0.2 reaches below its line.
  assert.deepEqual([[9, 10, 0.5], [11, 20, 0.3], [8, 20, 0.2], [6, 20, 0.2]].map((x) => [insights.evidenceOf(x).clear, insights.evidenceOf(x).reaches]),
    [[true, false], [true, false], [false, false], [false, true]]);
});

test("evidenceOf is null when the share did not reach the line or is not a count", () => {
  for (const evidence of [[1, 10, 0.2], [2, 0, 0.2], [2, 10, NaN], null, "2 of 10"]) assert.equal(insights.evidenceOf(evidence), null);
});

test("evidenceOf is clear only when the whole range is at or past the line", () => {
  const early = insights.evidenceOf([2, 5, 0.2]);
  assert.deepEqual([early.k, early.n, early.line, six(early.low), six(early.high), early.clear], [2, 5, 0.2, 0.117621, 0.769276, false]);
  assert.equal(insights.evidenceOf([2, 10, 0.2]).clear, false, "on the line");
  assert.equal(insights.evidenceOf([9, 10, 0.5]).clear, true, "statsmodels puts the low end at 0.595850");
});

// Two info cards from the Events feed. Closed-unmerged comes first in rule order; branches without a
// pull request are 10 of 10, whose range (from 0.72) clears the 0.5 line.
const feed = (closed) => ({ outcomes: { merged: 10 - closed, closed, open: 0 }, closed: [{ repo: "me/app", number: 9 }], settled: 10,
  withoutPr: Array.from({ length: 10 }, (_, i) => ({ ref: `topic-${i}`, repo: "me/app", days: 5 })) });
const cards = (input) => insights.deriveSuggestions({ login: "me", now: NOW, ...input }).items;

test("an early-signal card sorts after a card of the same tone that is not early", () => {
  // 4 of 10 reaches the 0.3 line with a range from 0.17: early. 9 of 10 has a range from 0.60: clear.
  assert.deepEqual(cards({ follow: feed(4) }).map((i) => [i.tone, i.id, i.evidence.clear]),
    [["info", "branches-without-prs", true], ["info", "agree-before-building", false]]);
  assert.deepEqual(cards({ follow: feed(9) }).map((i) => i.id), ["agree-before-building", "branches-without-prs"]);
});

test("a card with evidence lists the interval study as further reading, and a card without does not", () => {
  const stale = account(rows("open", [24 * 30, 24 * 40]));
  const [warn, info] = cards({ follow: { ...feed(4), settled: 0, withoutPr: [] }, prInfo: stale });
  assert.deepEqual([warn.id, warn.evidence, warn.reading], ["settle-stale-prs", null, ["gh-draft", "actions-stale"]]);
  assert.deepEqual([info.id, info.reading], ["agree-before-building", ["gh-draft", "brown-2001"]]);
  assert.match(insights.READING["brown-2001"].url, /^https:\/\/doi\.org\//);
});

// 2 of 10 today: statsmodels gives 0.056682 to 0.509838, shown as 6% to 51%.
const fixRate = { label: "Merges named in fix titles", value: 0.2, unit: "share", range: insights.wilsonInterval(2, 10) };

test("trialVerdict places the saved number below, inside or above the range today's sample allows", () => {
  assert.deepEqual(insights.trialVerdict({ value: 0.9 }, fixRate), { verdict: "lower", low: "6%", high: "51%", edge: false });
  // 0.513 is outside a range that ends at 0.5098, yet both print as 51%.
  assert.deepEqual([insights.trialVerdict({ value: 0.513 }, fixRate).edge, insights.trialVerdict({ value: 0.3 }, fixRate).edge], [true, false]);
  assert.equal(insights.trialVerdict({ value: 0.3 }, fixRate).verdict, "within");
  assert.equal(insights.trialVerdict({ value: 0.01 }, fixRate).verdict, "higher");
});

test("trialVerdict is null without a range or a saved number", () => {
  assert.equal(insights.trialVerdict({ value: 0.9 }, { ...fixRate, range: null }), null);
  assert.equal(insights.trialVerdict({ value: 0.9 }, { label: "Open agent pull requests", value: 3, unit: "count" }), null);
  assert.equal(insights.trialVerdict({}, fixRate), null);
  assert.equal(insights.trialVerdict(null, null), null);
});

test("applyCardStates puts the verdict on a trying card, and leaves it out when the measure changed", () => {
  const id = "trace-follow-up-fixes";
  const suggestions = { items: [{ id, title: id, metric: fixRate, targets: [], also: [], why: [], act: [] }], checked: [{ id, title: id, status: "shown", metric: fixRate }], links: {} };
  const saved = (label) => ({ [id]: { state: "trying", at: "2026-06-01T00:00:00Z", metric: { label, unit: "share", value: 0.9 } } });
  const same = insights.applyCardStates(suggestions, saved(fixRate.label), NOW);
  assert.deepEqual(same.items[0].trying.range, { verdict: "lower", low: "6%", high: "51%", edge: false });
  assert.deepEqual([same.trying[0].then, same.trying[0].now, same.trying[0].range.verdict], ["90%", "20%", "lower"]);
  const changed = insights.applyCardStates(suggestions, saved("Another measure"), NOW);
  assert.deepEqual([changed.items[0].trying.range, changed.trying[0].range], [null, null]);
});

// Twelve completed UTC weeks before NOW, oldest first: 2026-03-16 to 2026-06-01.
const WEEKS = insights.completedWeeks(NOW, 90).reverse();
const DAY = 86400;
// A pull request opened `seconds` into a week and merged `after` seconds later.
const weekPr = (week, seconds, after, extra = {}) => {
  const createdAt = new Date(Date.parse(week) + seconds * 1000).toISOString();
  return { repo: "me/app", author: "Me", createdAt, merged: after != null, mergedAt: after == null ? null : new Date(Date.parse(createdAt) + after * 1000).toISOString(), ...extra };
};
const routine = (info, complete = true) => insights.weeklyRoutine({ info, login: "me", at: NOW, days: 90, complete });

test("weeklyRoutine draws a range only from a complete search, and still counts the weeks without one", () => {
  const info = WEEKS.flatMap((week, i) => Array.from({ length: i % 2 ? 6 : 3 }, (_, k) => weekPr(week, k * 3600, 60)));
  const full = routine(info).opened;
  assert.deepEqual([full.values, full.mean, full.lower, full.upper, full.short], [[3, 6, 3, 6, 3, 6, 3, 6, 3, 6, 3, 6], 4.5, 0, 12.48, undefined]);
  const capped = routine(info, false).opened;
  assert.deepEqual([capped.values, capped.upper], [full.values, undefined]);
  assert.match(capped.short, /^needs a complete search/);
});

test("weeklyRoutine leaves the first week out of merges, where merges of earlier pull requests are missing", () => {
  const r = routine([weekPr(WEEKS[0], 60, 60), weekPr(WEEKS[1], 60, 60)]);
  assert.deepEqual([r.opened.weeks.length, r.merged.weeks.length, r.merged.weeks[0]], [12, 11, WEEKS[1]]);
  assert.deepEqual([r.opened.values.slice(0, 2), r.merged.values.slice(0, 2)], [[1, 1], [1, 0]]);
});

test("weeklyRoutine counts a pull request in exactly one week, by UTC", () => {
  const r = routine([
    weekPr(WEEKS[3], -1, 2),                 // opened in the last second of one week, merged in the next
    weekPr(WEEKS[3], 0, 7 * DAY - 1),        // opened and merged at the two ends of the same week
    weekPr(WEEKS[3], 0, null, { createdAt: "2026-04-05T20:00:00-04:00" }), // Sunday evening there, Monday in UTC
    weekPr("2026-03-09", 60, 60),            // before the window
    weekPr(WEEKS[11], 7 * DAY, 60),          // in the week still running
    weekPr(WEEKS[5], 60, 60, { author: "another" }),
  ]);
  assert.equal(WEEKS[3], "2026-04-06");
  assert.deepEqual(r.opened.values, [0, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(r.merged.values, [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
});
