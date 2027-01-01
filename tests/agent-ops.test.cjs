const assert = require("node:assert/strict");
const { test, afterEach } = require("node:test");
const insights = require("../Activity Desk.app/Contents/Resources/app/insights.js");

// Custom prefixes are module state, so every test starts from the built-in list.
afterEach(() => insights.setAgentPrefixes([]));

const NOW = "2026-12-01T12:00:00Z";
const at = (days, hours = 0) => new Date(Date.parse(NOW) - days * 864e5 + hours * 36e5).toISOString();

// A solo operator's pull requests in one repository. `spec` rows: [branch, state, extra].
function account(spec) {
  const info = {};
  spec.forEach(([branch, state, extra = {}], i) => {
    const n = i + 1;
    const days = 60 - i;
    const merged = state === "MERGED";
    info[insights.prKey("me/app", n)] = {
      repo: "me/app", number: n, title: `Change ${n}`, author: "me", headRef: branch, state, merged, isDraft: false,
      createdAt: at(days), mergedAt: merged ? at(days, 10) : null, closedAt: merged ? at(days, 10) : state === "CLOSED" ? at(days, 5) : null,
      mergedBy: merged ? "me" : null, additions: 100, deletions: 10, reviews: 0, reviewList: [], readyAt: null, requests: [],
      lastCommitAt: at(days, 0), commitCount: 1, commitAgent: "", ...extra,
    };
  });
  return info;
}
function read(info, extra = {}) {
  const outcomes = insights.summarizeOutcomes(info, "me", NOW);
  const agents = insights.summarizeAgentOps(info, "me", NOW, outcomes);
  const prPatterns = insights.summarizePrPatterns(info, NOW, "me");
  const review = insights.summarizeReviewFlow(info, "me");
  const chance = insights.chanceBudget({ prs: prPatterns, outcomes, agents });
  const observations = insights.deriveObservations({ prs: prPatterns, review, outcomes, chance, agents });
  const suggestions = insights.deriveSuggestions({ login: "me", now: NOW, prPatterns, review, prInfo: info, outcomes, agents, observations, chance, ...extra });
  const checked = (id) => suggestions.checked.find((c) => c.id === id);
  const card = (id) => suggestions.items.find((c) => c.id === id);
  return { outcomes, agents, observations, suggestions, checked, card };
}
const rows = (count, make) => Array.from({ length: count }, (_, i) => make(i));

test("agent prefixes the user adds are parsed strictly and read as agent work", () => {
  const parsed = insights.parseAgentPrefixes("cx/ = Codex, bot- = Builder\nCX/ = Again, nope = X, ok/ = , https://x/ = Y");
  assert.deepEqual(parsed.list, [["cx/", "Codex"], ["bot-", "Builder"]]);
  assert.equal(parsed.errors.length, 4, "a repeat, a prefix with no / or -, a missing name, and a URL are each refused");
  assert.equal(insights.agentOfPull({ headRef: "cx/fix-login" }), "", "unknown until set");
  assert.equal(insights.setAgentPrefixes(parsed.list), "cx/=Codex,bot-=Builder");
  assert.equal(insights.agentOfPull({ headRef: "CX/fix-login" }), "Codex");
  assert.equal(insights.agentOfPull({ headRef: "bot-42" }), "Builder");
  assert.equal(insights.agentOfPull({ headRef: "claude/x" }), "Claude", "built-in prefixes still win");
  // Anything that is not a well-formed pair is dropped rather than trusted.
  assert.equal(insights.setAgentPrefixes([["<b>", "x"], ["ok/", "<script>"], "cx/=Codex", ["fine/", "Fine"]]), "fine/=Fine");
  assert.equal(insights.setAgentPrefixes(null), "");
  assert.equal(insights.agentOfPull({ headRef: "cx/fix-login" }), "");
  assert.equal(insights.parseAgentPrefixes(rows(14, (i) => `p${i}/ = A${i}`).join(",")).list.length, 12);
  const builtIn = insights.parseAgentPrefixes("claude/ = MyBot, cx/ = Codex");
  assert.deepEqual(builtIn.list, [["cx/", "Codex"]]);
  assert.equal(builtIn.errors.length, 1);
  assert.match(builtIn.errors[0], /claude\//);
  assert.match(builtIn.errors[0], /built[- ]in/i);
});

test("a commit an agent authored marks the pull request when the branch name does not", () => {
  const node = (logins, rollup, isPrivate = false, first = []) => ({
    isPrivate,
    pullRequest: {
      commits: { totalCount: 3, nodes: [{ commit: { committedDate: "2026-11-01T10:00:00Z", statusCheckRollup: rollup, authors: { nodes: logins.map((login) => ({ user: login ? { login } : null })) } } }] },
      firstCommit: { nodes: [{ commit: { authors: { nodes: first.map((login) => ({ user: { login } })) } } }] },
    },
  });
  const facts = insights.commitFacts(node(["me", "claude"], { state: "SUCCESS" }));
  assert.deepEqual(facts, { lastCommitAt: "2026-11-01T10:00:00Z", commitCount: 3, commitAgent: "Claude", checks: "passed", checksBlank: false, aiThreads: null });
  assert.equal(insights.commitFacts(node(["me"], { state: "FAILURE" }, false, ["cursoragent"])).commitAgent, "Cursor", "the first commit counts too");
  assert.equal(insights.commitFacts(node(["me", null, "copilot-swe-agent[bot]"], { state: "ERROR" })).checks, "failed");
  assert.equal(insights.commitFacts(node(["me"], { state: "EXPECTED" })).checks, "pending");
  // A person whose login only resembles an agent's is not one.
  assert.equal(insights.commitFacts(node(["cursor", "copilot", "claude-fan"], null)).commitAgent, "");
  assert.equal(insights.agentOfPull({ headRef: "fix/login", commitAgent: "Claude" }), "Claude");
  assert.equal(insights.agentOfPull({ headRef: "codex/x", commitAgent: "Claude" }), "Codex", "the branch prefix is read first");
  assert.equal(insights.commitFacts({ pullRequest: { commits: { nodes: [] } } }), null);
  assert.equal(insights.commitFacts(null), null);
});

test("a missing check result is 'none' only where the token could have read one", () => {
  const node = (isPrivate, rollup) => ({ isPrivate, pullRequest: { commits: { totalCount: 1, nodes: [{ commit: { committedDate: "2026-11-01T10:00:00Z", statusCheckRollup: rollup } }] } } });
  assert.equal(insights.commitFacts(node(false, null)).checks, "none", "public repositories serve check results to any token");
  const blank = insights.commitFacts(node(true, null));
  assert.deepEqual([blank.checks, blank.checksBlank], [null, true], "a fine-grained token on a private repository proves nothing by silence");
  assert.equal(insights.commitFacts(node(true, null), { readsPrivateChecks: true }).checks, "none");
  const denied = insights.commitFacts(node(false, null), { checksDenied: true });
  assert.deepEqual([denied.checks, denied.checksBlank], [null, false], "a refused field is unknown and stays unknown");
  assert.equal(insights.commitFacts(node(true, { state: "SUCCESS" })).checks, "passed");
  // One readable result in a repository shows the token reads checks there, so its blanks are real.
  const info = {
    a: { repo: "me/app", checks: "passed" }, b: { repo: "me/app", checks: null, checksBlank: true },
    c: { repo: "me/other", checks: null, checksBlank: true }, d: { repo: "me/app", checks: null, checksBlank: false },
  };
  insights.resolveBlankChecks(info);
  assert.deepEqual([info.b.checks, info.c.checks, info.d.checks], ["none", null, null]);
});

test("the public Events feed names branches that the public search leaves out", () => {
  const info = {
    [insights.prKey("me/app", 1)]: { repo: "me/app", number: 1, headRef: null },
    [insights.prKey("me/app", 2)]: { repo: "me/app", number: 2, headRef: "kept" },
    [insights.prKey("me/app", 3)]: { repo: "me/app", number: 3, headRef: null },
  };
  const event = (number, ref, type = "PullRequestEvent") => ({ type, repo: { name: "me/app" }, payload: { number, pull_request: { number, head: { ref } } } });
  const filled = insights.applyEventBranches(info, [event(1, "claude/a"), event(1, "claude/later"), event(2, "codex/b"), event(9, "claude/c"), event(3, "x", "IssuesEvent"), null]);
  assert.equal(filled, 1);
  assert.deepEqual(Object.values(info).map((pr) => pr.headRef), ["claude/a", "kept", null]);
  assert.equal(insights.applyEventBranches(null, null), 0);
});

test("solo operator with no checks verifies unread settings before changing them", () => {
  const { agents, observations, checked, card } = read(account([
    ...rows(8, (i) => [`claude/t${i}`, "MERGED", { checks: "none" }]),
    ...rows(4, (i) => [`feature-${i}`, "MERGED", { checks: "none" }]),
  ]));
  assert.equal(agents.solo.solo, true);
  assert.deepEqual([agents.checks.known, agents.checks.passed, agents.checks.none, agents.checks.unread], [12, 0, 12, 0]);
  assert.deepEqual([agents.gate.known, agents.gate.covered], [12, 0]);
  assert.deepEqual(agents.checks.gaps, [["me/app", 12]]);
  const gate = card("review-before-merge");
  assert.equal(gate.title, "Verify the check requirements before merging");
  assert.match(gate.act[0][0], /Required checks were not read for me\/app/);
  assert.doesNotMatch(JSON.stringify(gate.act), /add a ruleset/);
  assert.equal(gate.metric.label, "Merges with no passing check and no AI review");
  assert.equal(gate.metric.value, 1);
  assert.doesNotMatch(JSON.stringify(gate.act), /colleague|another person|second reviewer/i);
  assert.ok(gate.reading.includes("gh-rulesets"));
  assert.ok(observations.some((o) => o.id === "merges-without-checks"));
  // With nobody else to review, cards about other people's reviews say so instead of measuring nothing.
  for (const id of ["faster-first-review", "spread-reviews"]) {
    assert.equal(checked(id).status, "short");
    assert.match(checked(id).detail, /You work alone in this window/);
  }
  assert.equal(observations.some((o) => o.id === "unreviewed-lines"), false, "the solo finding already says it");
});

test("solo operator: passing checks leave AI review as the gap, and both together clear the card", () => {
  const checksOnly = read(account(rows(10, (i) => [`claude/t${i}`, "MERGED", { checks: "passed" }])));
  assert.deepEqual([checksOnly.agents.gate.covered, checksOnly.agents.gate.known], [10, 10]);
  assert.equal(checksOnly.checked("review-before-merge").status, "clear", "every merge sat behind a passing check");
  assert.ok(checksOnly.observations.some((o) => o.title === "Nearly every merge now shows passing checks"));

  const mixed = read(account(rows(10, (i) => [`claude/t${i}`, "MERGED", { checks: i < 6 ? "passed" : "none" }])));
  assert.equal(mixed.card("review-before-merge").title, "Verify the check requirements before merging");
  assert.equal(mixed.card("review-before-merge").metric.value, 0.4);

  const ai = [{ login: "copilot-pull-request-reviewer", at: at(0), state: "commented", bot: true }];
  const aiOnly = read(account(rows(10, (i) => [`claude/t${i}`, "MERGED", { checks: "none", reviews: 1, reviewList: [{ ...ai[0], at: at(60 - i, 1) }] }])));
  assert.equal(aiOnly.agents.gate.covered, 10, "an AI review before the merge counts as a gate");
  assert.equal(aiOnly.checked("review-before-merge").status, "clear");
});

test("check results that could not be read are never counted as missing checks", () => {
  const { agents, observations, card, checked } = read(account([
    ...rows(8, (i) => [`claude/t${i}`, "MERGED", { checks: null, checksBlank: true }]),
    ...rows(3, (i) => [`claude/o${i}`, "OPEN", { checks: null, checksBlank: true }]),
  ]));
  assert.deepEqual([agents.checks.known, agents.checks.unread, agents.checks.none], [0, 8, 0]);
  assert.deepEqual(agents.checks.unreadRepos, [["me/app", 8]]);
  assert.equal(observations.some((o) => o.id === "merges-without-checks"), false);
  const gate = card("review-before-merge");
  assert.equal(gate.title, "Check merge requirements and add an AI review");
  assert.equal(gate.metric.label, "Merges with no AI review", "falls back to what it can read");
  assert.match(gate.seen, /No check result could be read in me\/app/);
  assert.doesNotMatch(gate.seen, /had no check/);
  assert.equal(agents.queue.unknown.length, 3);
  assert.equal(checked("work-agent-queue").status, "unavailable");
});

test("an unread check does not lower the agent queue trial, including on a draft that could be failing", () => {
  for (const isDraft of [false, true]) {
    const { card } = read(account([
      ["codex/slower", "OPEN", { checks: "passed" }], ["codex/fix", "OPEN", { checks: "failed" }],
      ["codex/unread", "OPEN", { checks: null, isDraft }],
    ]));
    assert.equal(card("work-agent-queue").metric, null);
  }
});

test("passing checks do not outrank requested changes, open threads or newer work", () => {
  const review = { login: "reviewer", bot: false, at: at(50), state: "changes_requested" };
  const checked = { checks: "passed", lastCommitAt: at(51) };
  const info = account([
    ["claude/other", "OPEN", checked],
    ["codex/newer", "OPEN", { ...checked, reviews: 1, reviewList: [{ ...review, state: "approved" }], lastCommitAt: at(49) }],
    ["codex/changes", "OPEN", { ...checked, reviews: 1, reviewList: [review], aiThreads: { open: 2, n: 2 } }],
    ["codex/partial", "OPEN", { ...checked, reviews: 12, reviewList: [review], lastCommitAt: at(49) }],
  ]);
  const { card, agents } = read(info);
  const queue = card("work-agent-queue");
  assert.equal(queue.targets[0].number, 3);
  assert.match(queue.targets[0].text, /changes requested.*2 open AI threads/);
  assert.match(queue.targets[1].text, /commit after review/);
  // The step follows the queue's own first reason, as Overview does, and an incomplete history stays unknown.
  assert.match(queue.act[0][0], /^Read the requested changes on me\/app #3 first, then the others in the order listed\. Before merging any of them, check reviews and merge requirements/);
  assert.match(queue.seen, /Of those that passed, 1 has changes requested, 1 has a commit after the last review\. 1 has an incomplete review history, so requested changes there are unknown\./);
  assert.equal(queue.now, true);
  assert.doesNotMatch(queue.title + queue.seen, /ready|wait on you/);
  assert.equal(agents.queue.passed.find((r) => r.number === 4).review.incomplete, true);
  assert.equal(insights.summarizeWaiting({ prInfo: info, login: "me", now: NOW }).changes[0].number, 3);
});

test("the operator queue sorts open agent pull requests by what they wait on", () => {
  const { agents, observations, card } = read(account([
    ...rows(6, (i) => [`claude/t${i}`, "MERGED", { checks: "passed" }]),
    ["claude/ready-1", "OPEN", { checks: "passed" }],
    ["cursor/ready-2", "OPEN", { checks: "passed" }],
    ["claude/red", "OPEN", { checks: "failed" }],
    ["claude/running", "OPEN", { checks: "pending" }],
    ["claude/draft", "OPEN", { checks: "passed", isDraft: true }],
    ["claude/bare", "OPEN", { checks: "none" }],
    ["feature-mine", "OPEN", { checks: "passed" }],
  ]));
  const q = agents.queue;
  assert.deepEqual([q.open, q.passed.length, q.failing.length, q.running.length, q.draft.length, q.unchecked.length, q.unknown.length], [6, 2, 1, 1, 1, 1, 0]);
  assert.ok(observations.some((o) => o.id === "agent-queue"));
  const queue = card("work-agent-queue");
  assert.equal(queue.title, "Review open agent pull requests with completed checks");
  assert.equal(queue.metric.value, 3);
  assert.match(queue.targets[0].text, /^me\/app #7 \(Claude\): checks passed, open \d+ days$/);
  assert.deepEqual(queue.reading, ["dora-wip", "gh-auto-merge", "gousios-2014", "dey-2020"]);
  // None ready: the card leads with sending the failing ones back.
  const red = read(account([
    ...rows(6, (i) => [`claude/t${i}`, "MERGED", { checks: "passed" }]),
    ["claude/red-1", "OPEN", { checks: "failed" }], ["claude/red-2", "OPEN", { checks: "failed" }], ["claude/wip", "OPEN", { checks: "pending" }],
  ]));
  assert.equal(red.card("work-agent-queue").title, "Send failing agent pull requests back with the failing check");
  // One open pull request is not a queue.
  assert.equal(read(account([...rows(6, (i) => [`claude/t${i}`, "MERGED", { checks: "passed" }]), ["claude/one", "OPEN", { checks: "passed" }]])).checked("work-agent-queue").status, "clear");
});

test("agent pull requests that needed commits after opening get the briefing card", () => {
  const later = (i) => ({ checks: "passed", lastCommitAt: at(60 - i, 6), commitCount: 4 + i });
  const { agents, observations, card } = read(account([
    ...rows(5, (i) => [`claude/t${i}`, "MERGED", later(i)]),
    ["claude/clean", "MERGED", { checks: "passed" }],
  ]));
  assert.deepEqual([agents.total.asOpened, agents.total.commitsKnown], [1, 6]);
  assert.equal(agents.pipeline.stages.find((s) => s.key === "asOpened").n, 1);
  assert.ok(observations.some((o) => o.id === "agent-rounds"));
  const brief = card("brief-agents");
  assert.equal(brief.title, "Brief agents before they start, where their pull requests need another round");
  assert.match(brief.targets[0].text, /^me\/app #5 \(Claude\): 8 commits, the last after it opened$/);
  assert.equal(brief.targets.some((t) => /closed without merging/.test(t.text)), false);
});

test("a branch prefix on a fifth of your pull requests that no agent claims is offered as a hint", () => {
  const info = account([
    ...rows(6, (i) => [`claude/t${i}`, "MERGED", { checks: "passed" }]),
    ...rows(5, (i) => [`cx/job-${i}`, "MERGED", { checks: "passed" }]),
    ...rows(4, (i) => [`fix/thing-${i}`, "MERGED", { checks: "passed" }]),
  ]);
  const before = read(info);
  assert.deepEqual(before.agents.prefixHints, [{ prefix: "cx/", count: 5 }], "fix/ is a habit of people, not of agents");
  assert.ok(before.observations.some((o) => /came from cx\/ branches$/.test(o.title)));
  assert.equal(before.agents.total.merged, 6);
  insights.setAgentPrefixes(insights.parseAgentPrefixes("cx/ = Codex").list);
  const after = read(info);
  assert.deepEqual(after.agents.prefixHints, []);
  assert.deepEqual(after.agents.agents.map((a) => [a.name, a.merged]), [["Claude", 6], ["Codex", 5]]);
  assert.equal(after.agents.own.merged, 4);
});

test("outcomes compare merges with and without a passing check, and agent work by commit", () => {
  const fix = (n) => ["fix-up", "MERGED", { title: `fix: follow-up for #${n}`, checks: "passed" }];
  const spec = [];
  for (let i = 0; i < 6; i += 1) {
    spec.push(["work", "MERGED", { checks: "none", commitAgent: "Claude" }]);
    spec.push(fix(spec.length));
  }
  for (let i = 0; i < 8; i += 1) spec.push([`plain-${i}`, "MERGED", { checks: "passed" }]);
  const { outcomes, agents } = read(account(spec));
  const group = (key) => outcomes.rework.groups.find((g) => g.key === key);
  assert.equal(group("checks").a.label, "No passing check on the last commit");
  assert.deepEqual([group("checks").a.n, group("checks").b.label], [6, "Checks passed"]);
  assert.equal(group("agent").a.n, 6, "recognised by the commit, since the branch says nothing");
  assert.deepEqual([agents.attribution.branch, agents.attribution.commit], [0, 6]);
});

test("public view: agent cards that need commits or checks say so, the closed-attempts card reads what the feed named", () => {
  const info = account([
    ...rows(3, (i) => [`codex/try-${i}`, "CLOSED"]),
    ...rows(2, (i) => [`claude/t${i}`, "MERGED"]),
    ...rows(3, () => [null, "MERGED"]),
  ]);
  for (const pr of Object.values(info)) Object.assign(pr, { reviews: null, reviewList: null, lastCommitAt: null, commitCount: null, commitAgent: undefined, mergedBy: null });
  const agents = insights.summarizeAgentOps(info, "me", NOW, null);
  assert.deepEqual([agents.branchKnown, agents.branchUnknown], [5, 3]);
  const pub = insights.deriveSuggestions({ publicView: true, login: "me", now: NOW, agents });
  assert.equal(pub.items.find((c) => c.id === "brief-agents").title, "Brief agents before they start, where their pull requests get closed");
  for (const id of ["work-agent-queue", "auto-merge-agent-work", "review-before-merge"]) assert.equal(pub.checked.find((c) => c.id === id).status, "unavailable", id);
});

// Review threads as the commit read returns them: [outdated, resolved, login, author type].
const threadList = (rows, totalCount = rows.length) => ({ totalCount, nodes: rows.map(([isOutdated, isResolved, login = "copilot-pull-request-reviewer", type = "Bot"]) =>
  ({ isOutdated, isResolved, comments: { nodes: [{ author: { __typename: type, login } }] } })) });

test("AI review threads are sorted into changed, resolved, and open, and a person's thread is left out", () => {
  const facts = insights.threadFacts(threadList([[true, true], [false, true], [false, false], [false, false, "claude", "User"], [false, false, "coderabbitai", "Bot"]]));
  assert.deepEqual(facts, { n: 4, outdated: 1, resolved: 1, open: 2, by: { Copilot: 3, CodeRabbit: 1 }, capped: false });
  assert.equal(insights.threadFacts(threadList([[false, false]], 31)).capped, true);
  assert.equal(insights.threadFacts(null), null, "unread threads stay unread");
  const node = { isPrivate: false, pullRequest: { commits: { totalCount: 1, nodes: [{ commit: { committedDate: "2026-11-01T00:00:00Z", statusCheckRollup: null, authors: { nodes: [] } } }] },
    firstCommit: { nodes: [] }, reviewThreads: threadList([[false, false]]) } };
  assert.equal(insights.commitFacts(node).aiThreads.open, 1);
  assert.equal(insights.commitFacts(node, { threadsDenied: true }).aiThreads, null);
});

test("merges left with an open AI review thread are compared with fully answered ones", () => {
  const spec = rows(24, (i) => [`claude/t${i}`, "MERGED", { checks: "passed",
    aiThreads: insights.threadFacts(threadList(i % 3 === 0 ? [[false, false], [true, false]] : [[true, false], [false, true]])) }]);
  const info = account(spec);
  // A follow-up fix after each merge left with an open thread.
  for (const [i] of spec.entries()) {
    if (i % 3 !== 0 || i > 20) continue;
    const pr = info[insights.prKey("me/app", i + 1)];
    info[insights.prKey("me/app", 100 + i)] = { ...pr, number: 100 + i, title: `Fix bug from #${i + 1}`, headRef: `claude/fix-${i}`, aiThreads: null,
      createdAt: new Date(Date.parse(pr.mergedAt) + 5 * 36e5).toISOString(), mergedAt: new Date(Date.parse(pr.mergedAt) + 7 * 36e5).toISOString(), closedAt: new Date(Date.parse(pr.mergedAt) + 7 * 36e5).toISOString() };
  }
  const { outcomes, agents, observations, card } = read(info);
  const g = outcomes.rework.groups.find((x) => x.key === "ai-threads");
  assert.deepEqual([g.a.n, g.a.followed, g.b.n, g.b.followed], [8, 7, 16, 0]);
  assert.deepEqual([agents.threads.merges, agents.threads.n, agents.threads.open, agents.threads.withOpen], [24, 48, 8, 8]);
  const finding = observations.find((o) => o.id === "ai-threads");
  assert.equal(finding.title, "Fix titles more often named merges with an AI review thread open now");
  assert.equal(finding.tone, "warn");
  const c = card("settle-ai-threads");
  assert.equal(c.tone, "warn");
  assert.deepEqual(c.reading, ["gh-conversation-resolution"]);
  assert.match(c.targets[0].text, /^me\/app #\d+ \(Claude\): 1 of 2 AI review threads open now$/);
  assert.match(card("trace-follow-up-fixes").act.map((a) => a[0]).join(" "), /Start with merges that still have an open AI review thread/);
});

test("the AI review thread card waits for enough threads, stays quiet when they are answered, and needs a token in the public view", () => {
  const answered = (count) => account(rows(count, (i) => [`claude/t${i}`, "MERGED", { aiThreads: insights.threadFacts(threadList([[true, false], [false, true]])) }]));
  assert.equal(read(answered(4)).checked("settle-ai-threads").status, "short");
  assert.equal(read(answered(8)).checked("settle-ai-threads").status, "clear");
  assert.equal(read(answered(8)).observations.find((o) => o.id === "ai-threads").title, "AI review threads on your merges were mostly settled");
  assert.equal(read(account(rows(8, (i) => [`claude/t${i}`, "MERGED"]))).checked("settle-ai-threads").status, "unavailable");
  assert.equal(read(answered(8), { publicView: true }).checked("settle-ai-threads").detail, "Needs a token. Review threads are read with one.");
});

test("open agent pull requests past your usual merge time are settled from the agent queue card, not a second card", () => {
  const merged = rows(6, (i) => [`claude/t${i}`, "MERGED", { checks: "passed" }]);
  const { card, checked, suggestions } = read(account([
    ...merged, ["claude/ready-1", "OPEN", { checks: "passed" }], ["cursor/red", "OPEN", { checks: "failed" }], ["feature-mine", "OPEN", { checks: "passed" }],
  ]));
  assert.equal(checked("settle-stale-prs").status, "folded");
  const queue = card("work-agent-queue");
  assert.equal(queue.tone, "warn", "an overdue pull request keeps its warning inside the queue card");
  assert.deepEqual(queue.folded, ["Settle pull requests that have outlived your usual merge time"]);
  assert.match(queue.also[0], /^3 pull requests you opened have been open longer than/);
  assert.equal(suggestions.links["open-too-long"].id, "work-agent-queue");
  // Mostly your own: the settle card stays on its own.
  const own = read(account([
    ...merged, ["claude/ready-1", "OPEN", { checks: "passed" }], ["cursor/red", "OPEN", { checks: "failed" }], ["feature-a", "OPEN"], ["feature-b", "OPEN"],
  ]));
  assert.equal(own.checked("settle-stale-prs").status, "shown");
  assert.equal(own.card("work-agent-queue").folded.length, 0);
});

test("large agent pull requests are split in the brief, your own by concern", () => {
  const sized = (prefix, slow) => rows(6, (i) => [`${prefix}${i}`, "MERGED", slow
    ? { additions: 440, mergedAt: at(60 - i, 40), closedAt: at(60 - i, 40) } : { additions: 50 }]);
  const act = (spec) => read(account(spec)).card("smaller-prs").act.map((a) => a[0]).join(" ");
  assert.match(act([...sized("claude/t", true), ...sized("feature-", false)]), /^Most of the larger half are agent pull requests\. Give each agent task one concern/);
  assert.match(act([...sized("big-", true), ...sized("feature-", false)]), /^Split by concern/);
});

// One repository from the setup read, with nothing required and no instruction files unless overridden.
const setupNode = (o = {}) => ({ autoMergeAllowed: false, defaultBranchRef: { refUpdateRule: null, rules: { nodes: [] } },
  agentsFile: null, claudeFile: null, copilotFile: null, cursorRules: null, ...o });

test("repository setup facts say where a required check comes from, and keep what was refused unread", () => {
  assert.deepEqual(insights.setupFacts(setupNode()), { autoMerge: false, requiredCheck: "none", copilotReview: false, instructions: [] });
  const ruleset = insights.setupFacts(setupNode({ autoMergeAllowed: true, defaultBranchRef: { refUpdateRule: null, rules: { nodes: [{ type: "REQUIRED_STATUS_CHECKS" }, { type: "COPILOT_CODE_REVIEW" }] } }, agentsFile: { __typename: "Blob" }, cursorRules: { __typename: "Tree" } }));
  assert.deepEqual(ruleset, { autoMerge: true, requiredCheck: "ruleset", copilotReview: true, instructions: ["AGENTS.md", ".cursor/rules"] });
  assert.equal(insights.setupFacts(setupNode({ defaultBranchRef: { refUpdateRule: { requiredStatusCheckContexts: ["test"] }, rules: { nodes: [] } } })).requiredCheck, "protection");
  // Refused fields stay null: an unread rule or file is never reported as missing.
  const denied = insights.setupFacts(setupNode({ defaultBranchRef: { refUpdateRule: null, rules: null }, agentsFile: null }), ["defaultBranchRef.rules", "agentsFile"]);
  assert.deepEqual(denied, { autoMerge: false, requiredCheck: null, copilotReview: null, instructions: null });
  // A file found is still found when another could not be read.
  assert.deepEqual(insights.setupFacts(setupNode({ claudeFile: { __typename: "Blob" } }), ["agentsFile"]).instructions, ["CLAUDE.md"]);
  assert.equal(insights.setupFacts(null), null);
});

test("repository setup keeps positive rules and leaves absences unknown on capped or incomplete pages", () => {
  const facts = (nodes, protection = null, denied) => insights.setupFacts(setupNode({
    defaultBranchRef: { rules: { nodes }, refUpdateRule: protection },
  }), denied);
  const page = rows(50, () => ({ type: "DELETION" }));
  assert.equal(facts(page.slice(1)).requiredCheck, "none");
  assert.equal(facts(page).requiredCheck, null);
  assert.equal(facts(page).copilotReview, null);
  assert.equal(facts([null]).requiredCheck, null);
  assert.equal(facts([], {}).requiredCheck, null);
  assert.equal(facts([], { requiredStatusCheckContexts: ["test"] }, ["defaultBranchRef.refUpdateRule"]).requiredCheck, null);
  page[49] = { type: "REQUIRED_WORKFLOW_STATUS_CHECKS" };
  assert.equal(facts(page).requiredCheck, "ruleset");
  page[48] = { type: "COPILOT_CODE_REVIEW" };
  assert.equal(facts(page).copilotReview, true);
});

test("a ruleset already requiring a check prompts verification even if results are unread", () => {
  for (const checks of ["none", null]) {
    const info = account(rows(8, (i) => [`codex/work${i}`, "MERGED", { checks }]));
    const outcomes = insights.summarizeOutcomes(info, "me", NOW);
    const rule = { defaultBranchRef: { refUpdateRule: null, rules: { nodes: [{ type: "REQUIRED_STATUS_CHECKS" }] } } };
    const agents = insights.summarizeAgentOps(info, "me", NOW, outcomes, { "me/app": insights.setupFacts(setupNode(rule)) });
    const gate = read(info, { agents }).card("review-before-merge");
    assert.match(gate.act[0][0], /me\/app.*ruleset already requires a check/);
    assert.doesNotMatch(JSON.stringify(gate.act), /add a ruleset|bypass/);
    assert.ok(!gate.reading.includes("gh-protected-branches"));
    if (checks) assert.ok(insights.deriveObservations({ agents }).some((o) => o.id === "agent-setup" && /merge requirements/.test(o.title)));
  }
});

test("setup beside outcomes: current checks versus required checks, the missing instructions file, and auto-merge to allow", () => {
  // Twelve agent merges: six in me/app (three without a passing check), six in me/api with no check at all.
  const info = {};
  for (let i = 0; i < 12; i += 1) {
    const repo = i % 2 ? "me/app" : "me/api";
    const checks = repo === "me/api" ? "none" : i % 4 === 1 ? "failed" : "passed";
    info[insights.prKey(repo, i + 1)] = { ...account([[`claude/t${i}`, "MERGED", { checks }]])[insights.prKey("me/app", 1)],
      repo, number: i + 1, createdAt: at(60 - i), mergedAt: at(60 - i, 30), closedAt: at(60 - i, 30), lastCommitAt: at(60 - i) };
  }
  const setup = {
    "me/app": insights.setupFacts(setupNode({ autoMergeAllowed: true, defaultBranchRef: { refUpdateRule: { requiredStatusCheckContexts: ["test"] }, rules: { nodes: [] } }, claudeFile: { __typename: "Blob" } })),
    "me/api": insights.setupFacts(setupNode()),
  };
  const outcomes = insights.summarizeOutcomes(info, "me", NOW);
  const agents = insights.summarizeAgentOps(info, "me", NOW, outcomes, setup);
  const app = agents.setup.rows.find((r) => r.repo === "me/app");
  assert.deepEqual([app.merges, app.checked, app.unpassed, app.requiredCheck], [6, 6, 3, "protection"]);
  const prPatterns = insights.summarizePrPatterns(info, NOW, "me");
  const review = insights.summarizeReviewFlow(info, "me");
  const chance = insights.chanceBudget({ prs: prPatterns, outcomes, agents });
  const observations = insights.deriveObservations({ prs: prPatterns, review, outcomes, chance, agents });
  const finding = observations.find((o) => o.id === "agent-setup");
  assert.equal(finding.title, "Check the merge requirements in me/app");
  const s = insights.deriveSuggestions({ login: "me", now: NOW, prPatterns, review, prInfo: info, outcomes, agents, observations, chance });
  const card = (id) => s.items.find((c) => c.id === id);
  const gate = card("review-before-merge");
  assert.match(gate.act[0][0], /^In me\/app, verify the target branch and the required check at merge time/);
  assert.ok(gate.reading.includes("gh-protected-branches"));
  assert.equal(gate.targets[0].text, "me/app: a check is required today, 3 agent merges without a passing result now");
  assert.match(gate.targets.map((t) => t.text).join("\n"), /me\/api: 6 merges with no check on the last commit, none required on the default branch/);
  const files = card("write-agent-instructions");
  assert.deepEqual(files.targets.map((t) => t.text), ["me/api: 6 agent merges, no agent instructions at the root"]);
  assert.deepEqual(files.reading, ["claude-code-practices", "gh-agent-instructions"]);
  assert.equal(files.metric.value, 1);
  assert.match(gate.act[1][0], /^In me\/api, no check is required.*add a ruleset/);
  assert.match(card("auto-merge-agent-work").act[0][0], /^Auto-merge is not allowed in me\/api.*already allowed in me\/app/);
  // An unread value cannot justify enabling a setting.
  const bare = read(info);
  assert.equal(bare.checked("write-agent-instructions").status, "unavailable");
  assert.match(bare.card("auto-merge-agent-work").act[0][0], /^Auto-merge setup was not read/);
  assert.ok(!bare.observations.some((o) => o.id === "agent-setup"));
  // Unread files never count as missing.
  const unread = { "me/app": setup["me/app"], "me/api": insights.setupFacts(setupNode(), ["agentsFile", "claudeFile", "copilotFile", "cursorRules"]) };
  const agents2 = insights.summarizeAgentOps(info, "me", NOW, outcomes, unread);
  const s2 = insights.deriveSuggestions({ login: "me", now: NOW, prPatterns, review, prInfo: info, outcomes, agents: agents2, chance });
  assert.equal(s2.checked.find((c) => c.id === "write-agent-instructions").status, "clear");
});

test("public view: the instructions card needs a token", () => {
  const { checked } = read(account(rows(6, (i) => [`claude/t${i}`, "MERGED"])), { publicView: true });
  assert.equal(checked("write-agent-instructions").detail, "Needs a token. Repository setup is read with one.");
});

// One pull request's answer from the blockers read. A check is [name, result, isRequired].
function blocked(mergeable, head, base = [], { total, decision = null, files = null, fileCount } = {}) {
  const rollup = (list) => list && { contexts: { totalCount: total ?? list.length, nodes: list.map(([name, conclusion, isRequired]) => ({ name, conclusion, isRequired })) } };
  return { blockers: insights.blockerFacts({ pullRequest: { mergeable, reviewDecision: decision, baseRefName: "main",
    files: files && { totalCount: fileCount ?? files.length, nodes: files.map((path) => ({ path })) },
    commits: { nodes: [{ commit: { statusCheckRollup: rollup(head) } }] }, baseRef: { target: { statusCheckRollup: rollup(base) } } } }) };
}

test("blocker facts keep what GitHub did not answer unknown", () => {
  assert.equal(insights.blockerFacts(null), null);
  assert.equal(insights.blockerFacts({ pullRequest: null }), null);
  const unread = blocked("UNKNOWN", null, null).blockers;
  assert.deepEqual(unread, { conflict: null, decision: null, base: "main", failing: null, partial: null, files: null });
  const facts = blocked("CONFLICTING", [["build", "FAILURE", true], ["build", "SUCCESS", true], ["lint", "TIMED_OUT", false], ["e2e", "CANCELLED", true], ["old", "FAILURE"]],
    [["build", "FAILURE"], ["lint", "SUCCESS"], ["lint", "FAILURE"]]).blockers;
  assert.equal(facts.conflict, true);
  assert.deepEqual(facts.failing, [
    { name: "build", required: true, onBase: "failed" },
    { name: "lint", required: false, onBase: null }, // both results on the base branch settle nothing
    { name: "old", required: null, onBase: null },
  ]);
  assert.equal(blocked("MERGEABLE", [["build", "FAILURE", true]], [], { total: 130 }).blockers.partial, true);
  // A legacy commit status carries its name and result under other fields.
  const status = { contexts: { totalCount: 1, nodes: [{ context: "ci/deploy", state: "ERROR", isRequired: true }] } };
  assert.equal(insights.blockerFacts({ pullRequest: { baseRefName: "main", commits: { nodes: [{ commit: { statusCheckRollup: status } }] } } }).failing[0].name, "ci/deploy");
});

test("a failing check is traced to the base branch or sent back, and a conflict comes before a review", () => {
  const open = (branch, n, extra) => [branch, "OPEN", { lastCommitAt: at(40 - n), ...extra }];
  const broken = [["build", "FAILURE"], ["lint", "SUCCESS"]];
  const info = account([
    open("claude/conflict", 1, { checks: "passed", ...blocked("CONFLICTING", [["build", "SUCCESS", true]], broken) }),
    open("claude/clean", 2, { checks: "passed", ...blocked("MERGEABLE", [["build", "SUCCESS", true]], broken, { decision: "REVIEW_REQUIRED" }) }),
    open("codex/base", 3, { checks: "failed", ...blocked("MERGEABLE", [["build", "FAILURE", true]], broken) }),
    open("codex/own", 4, { checks: "failed", ...blocked("MERGEABLE", [["lint", "FAILURE", false]], broken) }),
    open("codex/draft", 5, { checks: "pending", isDraft: true, ...blocked("CONFLICTING", [], broken) }),
  ]);
  const waiting = insights.summarizeWaiting({ requests: { items: [] }, conversations: { items: [] }, prInfo: info, login: "me", now: NOW });
  const { card, agents } = read(info, { waiting });
  const states = insights.openPrStates({ prInfo: info, waiting, agents, login: "me", now: NOW });
  assert.deepEqual(states.map((s) => s.stuck && s.stuck.kind), ["merge-conflict", "passed-waiting", "checks-failed", "checks-failed", "draft-idle"], "a conflict does not hurry a draft");
  const waits = card("unstick-open-prs").targets.map((t) => t.text);
  assert.match(waits[0], /#1 \(Claude\): conflicts with main, last commit \d+ days ago: have the agent update the branch from main and resolve it$/);
  assert.match(waits[1], /#3 \(Codex\): "build" failed on the last commit, made \d+ days ago; it fails on main too, so look at main first$/);
  assert.match(waits[2], /#4 \(Codex\): "lint" failed \(not required to merge\).*it passes on main: send it back to the agent or close it$/);
  const queue = card("work-agent-queue");
  assert.match(queue.act[0][0], /^Resolve the merge conflict on me\/app #1 first/);
  assert.match(queue.targets[1].text, /checks passed, review required/);
  assert.match(queue.act[1][0], /^Hold the 1 whose failing check also fails on the base branch/);
  assert.doesNotMatch(queue.seen, /could not be read|not read/);
  const shared = card("fix-shared-check");
  assert.equal(shared.title, "Fix main before the pull requests that fail with it");
  assert.deepEqual([shared.metric.value, shared.targets[0].text], [1, 'me/app #3: "build" fails, and on main too']);
});

test("one check failing on several pull requests is one thing to look at, and an unread name is not a clear result", () => {
  const info = (extra) => account(rows(3, (i) => [`claude/r${i}`, "OPEN", { checks: "failed", ...extra(i) }]));
  const same = read(info(() => blocked("MERGEABLE", [["build", "FAILURE", true]], [["build", "SUCCESS"]])));
  const shared = same.card("fix-shared-check");
  assert.equal(shared.title, "Look for one cause behind a check that keeps failing");
  assert.match(shared.seen, /^"build" fails on 3 open pull requests of yours into main in me\/app, and passes on the latest commit of main\.$/);
  assert.equal(read(info((i) => blocked("MERGEABLE", [[`job-${i}`, "FAILURE", true]]))).checked("fix-shared-check").status, "clear");
  const unread = read(info(() => ({}))).checked("fix-shared-check");
  assert.deepEqual([unread.status, unread.metric], ["unavailable", null]);
  assert.match(insights.deriveSuggestions({ publicView: true }).checked.find((c) => c.id === "fix-shared-check").detail, /^Needs a token/);
});

test("reading conflicts does not move the saved count of pull requests waiting on you", () => {
  const waits = (extra) => {
    const info = account([["claude/a", "OPEN", { checks: "none", ...extra }], ["claude/b", "OPEN", { checks: "passed", ...extra }], ["claude/c", "OPEN", { checks: "failed", ...extra }]]);
    const waiting = insights.summarizeWaiting({ requests: { items: [] }, conversations: { items: [] }, prInfo: info, login: "me", now: NOW });
    return read(info, { waiting }).card("unstick-open-prs");
  };
  const before = waits({});
  const after = waits(blocked("CONFLICTING", [["build", "FAILURE", true]]));
  assert.match(before.seen, /^2 open/);
  assert.match(after.seen, /^3 open pull requests .*: 3 with a merge conflict/);
  assert.deepEqual(after.metric, before.metric);
});

test("open pull requests that change the same file are paired, ordered, and never called a conflict", () => {
  const open = (branch, checks, files, extra = {}, more = {}) => [branch, "OPEN", { checks, ...blocked(more.conflict ? "CONFLICTING" : "MERGEABLE", [], [], { files, ...more }), ...extra }];
  const run = (spec) => read(account(spec));
  const three = run([
    open("claude/a", "failed", ["src/app.js", "src/api.js", "README.md"]),
    open("codex/b", "passed", ["src/app.js", "src/api.js", "docs/a.md", "docs/b.md"]),
    open("grok/c", "passed", ["README.md"]),
    open("grok/d", "passed", ["LICENSE"]),
  ]);
  const card = three.card("sequence-overlapping-prs");
  assert.deepEqual(card.targets.map((t) => [t.text, t.number]), [
    ["me/app #2 before #1: both change src/app.js, src/api.js; #2 passed its checks", 2],
    ["me/app #3 before #1: both change README.md; #3 passed its checks", 3],
  ]);
  assert.match(card.seen, /^3 of your 4 open pull requests change a file .* can turn into a conflict/);
  assert.equal(card.metric.value, 3);
  assert.deepEqual(card.reading, ["gh-merge-conflicts"]);
  const first = (x, y) => run([x, y]).card("sequence-overlapping-prs").targets[0].text.split("; ")[1];
  const f = ["a.js"];
  assert.equal(first(open("x/1", "passed", f, {}, { conflict: true }), open("x/2", "failed", f)), "#1 already conflicts with main");
  assert.equal(first(open("x/1", "passed", f, { isDraft: true }), open("x/2", "failed", f)), "#1 is a draft");
  assert.equal(first(open("x/1", "passed", ["a.js", "b.js"]), open("x/2", "passed", f)), "#2 changes fewer files");
  assert.equal(first(open("x/1", "passed", f), open("x/2", "passed", f)), "#1 is older");
  // Another base branch is another merge, and unread or cut lists never read as no overlap.
  const stacked = open("x/2", "passed", f);
  stacked[2].blockers.base = "x/1";
  assert.equal(run([open("x/1", "passed", f), stacked]).checked("sequence-overlapping-prs").status, "clear");
  const unread = run([open("x/1", "passed", f), ["x/2", "OPEN", {}]]).checked("sequence-overlapping-prs");
  assert.deepEqual([unread.status, unread.metric], ["unavailable", null]);
  const cut = run([open("x/1", "passed", f, {}, { fileCount: 140 }), open("x/2", "passed", f)]);
  assert.equal(cut.card("sequence-overlapping-prs").metric, null);
  assert.match(cut.card("sequence-overlapping-prs").seen, /Only the first 100 files/);
  const long = "packages/a-very-long-directory-name/another-one/component.test.tsx";
  assert.match(run([open("x/1", "passed", [long]), open("x/2", "passed", [long])]).card("sequence-overlapping-prs").targets[0].text, /both change another-one\/component\.test\.tsx;/);
});
