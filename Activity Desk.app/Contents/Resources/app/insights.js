(() => {
"use strict";

const EVENT_LABELS = {
  PushEvent: "Push",
  PullRequestEvent: "Pull request",
  PullRequestReviewEvent: "Review",
  PullRequestReviewCommentEvent: "Review comment",
  IssuesEvent: "Issue",
  IssueCommentEvent: "Comment",
  CommitCommentEvent: "Commit comment",
  CreateEvent: "Create",
  DeleteEvent: "Delete",
  WatchEvent: "Star",
  ForkEvent: "Fork",
  ReleaseEvent: "Release",
  PublicEvent: "Made public",
  MemberEvent: "Member",
  GollumEvent: "Wiki",
};

const FILTERS = {
  all: () => true,
  push: (e) => e.type === "PushEvent",
  pr: (e) => e.type === "PullRequestEvent" || e.type === "PullRequestReviewEvent" || e.type === "PullRequestReviewCommentEvent",
  issue: (e) => e.type === "IssuesEvent",
  comment: (e) => e.type === "IssueCommentEvent" || e.type === "CommitCommentEvent" || e.type === "PullRequestReviewCommentEvent",
  branch: (e) => e.type === "CreateEvent" || e.type === "DeleteEvent",
  agent: (e) => Boolean(agentOf(e)),
};

const AGENT_PREFIXES = [
  ["claude/", "Claude"],
  ["codex/", "Codex"],
  ["cursor/", "Cursor"],
  ["copilot/", "Copilot"],
  ["devin/", "Devin"],
  ["jules/", "Jules"],
];
const APP_NAMES = {
  "chatgpt-codex-connector": "Codex",
  "openai-codex": "Codex",
  cursor: "Cursor",
  claude: "Claude",
  "copilot-swe-agent": "Copilot",
  "github-copilot": "Copilot",
  devin: "Devin",
  "google-labs-jules": "Jules",
};

// Bots that post code reviews written by an AI model, by GraphQL login (REST adds "[bot]"). Other bots,
// such as Dependabot or a CI app, still count as bot reviews but not as an AI review.
const AI_REVIEWERS = {
  "copilot-pull-request-reviewer": "Copilot",
  "chatgpt-codex-connector": "Codex",
  claude: "Claude",
  coderabbitai: "CodeRabbit",
  "gemini-code-assist": "Gemini",
  cursor: "Cursor Bugbot",
  "greptile-apps": "Greptile",
  "sourcery-ai": "Sourcery",
  "qodo-merge-pro": "Qodo",
  "devin-ai-integration": "Devin",
  "google-labs-jules": "Jules",
};
// The AI reviewer behind a recorded review, or "" for a person or another bot.
function aiReviewerOf(review) {
  if (!review?.bot) return "";
  const login = String(review.login || "").toLowerCase().replace(/\[bot\]$/, "");
  return Object.hasOwn(AI_REVIEWERS, login) ? AI_REVIEWERS[login] : "";
}

function eventLabel(type) {
  return EVENT_LABELS[type] || String(type || "Event").replace(/Event$/, "");
}

function repoName(event) {
  return (event && event.repo && event.repo.name) || "unknown";
}

function branchOf(event) {
  const p = (event && event.payload) || {};
  if (event.type === "PushEvent" && typeof p.ref === "string" && p.ref.startsWith("refs/heads/")) return p.ref.slice(11);
  if ((event.type === "CreateEvent" || event.type === "DeleteEvent") && p.ref_type === "branch") return String(p.ref || "");
  if (event.type === "PullRequestEvent") return String((p.pull_request && p.pull_request.head && p.pull_request.head.ref) || "");
  return "";
}

// Branch prefixes the user added for their own agents, such as cx/ for Codex. Kept beside the built-in
// list so every summary reads the same set. The renderer sets it before it computes anything.
let customPrefixes = [];
const PREFIX_SHAPE = /^[a-z0-9][a-z0-9._-]{0,28}[/-]$/;
const AGENT_NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,23}$/;
const CUSTOM_PREFIX_MAX = 12;
// Reads "cx/ = Codex, bot- = Builder" (commas or new lines). A prefix must end in / or -, so a short
// word cannot swallow unrelated branches. Returns the usable pairs and a message for each entry left out.
function parseAgentPrefixes(text) {
  const list = [];
  const errors = [];
  for (const raw of String(text || "").split(/[\n,]/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const [left, ...rest] = entry.split("=");
    const prefix = left.trim().toLowerCase();
    const name = rest.join("=").trim();
    if (!PREFIX_SHAPE.test(prefix)) errors.push(`"${entry.slice(0, 40)}": a prefix is letters, digits, dots, dashes, or underscores and ends in / or -.`);
    else if (!AGENT_NAME_SHAPE.test(name)) errors.push(`"${entry.slice(0, 40)}": write it as prefix = Name, with a name of up to 24 letters, digits, or spaces.`);
    else if (AGENT_PREFIXES.some(([builtIn]) => builtIn === prefix)) errors.push(`"${prefix}" is already a built-in prefix.`);
    else if (list.some(([p]) => p === prefix)) errors.push(`"${prefix}" is listed twice.`);
    else if (list.length >= CUSTOM_PREFIX_MAX) errors.push(`Only the first ${CUSTOM_PREFIX_MAX} prefixes are kept.`);
    else list.push([prefix, name]);
  }
  return { list, errors: [...new Set(errors)] };
}
function setAgentPrefixes(list) {
  customPrefixes = (Array.isArray(list) ? list : []).filter((e) => Array.isArray(e) && PREFIX_SHAPE.test(e[0]) && AGENT_NAME_SHAPE.test(e[1]))
    .slice(0, CUSTOM_PREFIX_MAX).map(([prefix, name]) => [prefix, name]);
  return customPrefixes.map(([prefix, name]) => `${prefix}=${name}`).join(",");
}

function agentFromBranch(branch) {
  const b = String(branch || "").toLowerCase();
  for (const [prefix, name] of AGENT_PREFIXES) if (b.startsWith(prefix)) return name;
  for (const [prefix, name] of customPrefixes) if (b.startsWith(prefix)) return name;
  return "";
}

// Accounts that agents commit under, by login without "[bot]". Claude Code commits as claude and Cursor's
// agent as cursoragent; the rest are the bots that open pull requests for their own agents.
const COMMIT_AGENTS = {
  claude: "Claude",
  cursoragent: "Cursor",
  "copilot-swe-agent": "Copilot",
  "devin-ai-integration": "Devin",
  "google-labs-jules": "Jules",
  "chatgpt-codex-connector": "Codex",
};
// The agent among a commit's authors and co-authors, or "".
function agentFromLogins(logins) {
  for (const login of Array.isArray(logins) ? logins : []) {
    const key = String(login || "").toLowerCase().replace(/\[bot\]$/, "");
    if (Object.hasOwn(COMMIT_AGENTS, key)) return COMMIT_AGENTS[key];
  }
  return "";
}
// Which agent a pull request came from: its branch prefix first, then a commit an agent authored or
// co-authored. `commitAgent` is "" when commits were read and none was an agent's, undefined when unread.
const agentOfPull = (pr) => agentFromBranch(pr?.headRef) || pr?.commitAgent || "";
// Whether there is anything to tell by. Public search returns neither a branch name nor commits, and
// then a pull request is neither an agent's nor the user's own.
const agentKnown = (pr) => typeof pr?.headRef === "string" || typeof pr?.commitAgent === "string";

// A work type describes the change, independently of who wrote it. A dependency
// branch is still a dependency update when the title starts with "fix" or "ci".
function workKind(pr) {
  const title = String(pr?.title || "").trim();
  const branch = String(pr?.headRef || "");
  const tag = /^\[([^\]]{1,40})\]\s*[-–—:]?\s*/.exec(title);
  const subject = tag ? title.slice(tag[0].length) : title;
  if (/^(?:dependabot|renovate|deps|dependencies)\//i.test(branch)
    || /^(?:deps|dependencies)$/i.test(tag?.[1] || "")
    || /^(?:bump\s+\S|(?:build|chore|fix|ci)\(deps(?:-dev)?\)|deps\b)/i.test(subject)) return "deps";
  for (const text of [tag?.[1] || "", subject, branch]) {
    if (FIX_TITLE.test(text)) return "fix";
    if (/^docs?\b|^documentation\b/i.test(text)) return "docs";
    if (/^ci\b/i.test(text)) return "ci";
    if (/^(?:feat|features?)\b/i.test(text)) return "feature";
  }
  return "other";
}

function appName(app) {
  const slug = String(app?.slug || app?.name || "").toLowerCase();
  return Object.hasOwn(APP_NAMES, slug) ? APP_NAMES[slug] : "";
}

// Which agent, if any, this event is attributable to.
// Comments: the app that posted the comment. Issues opened: the app that created the issue.
// Pushes, branches, PRs: an agent branch prefix such as claude/ or codex/.
function agentOf(event) {
  const p = (event && event.payload) || {};
  if (event.type === "IssueCommentEvent" || event.type === "PullRequestReviewCommentEvent") {
    return appName(p.comment && p.comment.performed_via_github_app);
  }
  if (event.type === "IssuesEvent" && p.action === "opened") {
    return appName(p.issue && p.issue.performed_via_github_app);
  }
  return agentFromBranch(branchOf(event));
}

function titleTag(title) {
  const m = String(title || "").match(/^\s*\[([a-z0-9 _-]{2,20})\]/i);
  return m ? m[1].toLowerCase().trim() : "";
}

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

// The value a share q of the finite values fall at or below, interpolating between ranks.
function quantile(values, q) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos);
  return v[lo] + (v[Math.min(lo + 1, v.length - 1)] - v[lo]) * (pos - lo);
}

// ---------- Chance checks ----------
// A fixed seed, so a check gives the same answer on every refresh of the same data.
const CHANCE_SHUFFLES = 999;
const CHANCE_P = 0.05;
// How often random regroupings matched a result, as the page words it everywhere. Anything below 1%
// reads "under 1%", rather than rounding 0.5% to 0.9% up to "1%".
const oftenText = (p) => (p == null || !Number.isFinite(p) ? "—" : p < 0.01 ? "under 1%" : `${Math.round(p * 100)}%`);
function seededRandom() {
  let seed = 1;
  return () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
}
function shuffleInPlace(list, random) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// How often the same values, dealt into two groups of the same sizes at random, show a gap in the
// statistic at least as large as the real grouping does. Near 0: the grouping matters. Large: it may not.
function permutationP(a, b, stat) {
  const observed = Math.abs(stat(a, b));
  if (!Number.isFinite(observed)) return null;
  const pool = [...a, ...b];
  const random = seededRandom();
  let asLarge = 0;
  for (let round = 0; round < CHANCE_SHUFFLES; round += 1) {
    shuffleInPlace(pool, random);
    if (Math.abs(stat(pool.slice(0, a.length), pool.slice(a.length))) >= observed - RATIO_EPSILON) asLarge += 1;
  }
  return (asLarge + 1) / (CHANCE_SHUFFLES + 1);
}

// Ranks from 1, with tied values sharing the average of their ranks.
function ranks(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = Array(values.length);
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
    for (let k = i; k <= j; k += 1) out[order[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return out;
}
function pearson(x, y) {
  const mx = sum(x) / x.length;
  const my = sum(y) / y.length;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < x.length; i += 1) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

// Spearman's rank correlation, with how often shuffling y against x matches or beats it.
// Ranks make it robust to the long tail that merge times and change sizes both have.
function rankCorrelation(x, y) {
  const rx = ranks(x);
  const ry = ranks(y);
  const rho = pearson(rx, ry);
  if (rho == null) return null;
  const random = seededRandom();
  const shuffled = ry.slice();
  let asLarge = 0;
  for (let round = 0; round < CHANCE_SHUFFLES; round += 1) {
    if (Math.abs(pearson(rx, shuffleInPlace(shuffled, random))) >= Math.abs(rho) - RATIO_EPSILON) asLarge += 1;
  }
  return { rho, n: x.length, p: (asLarge + 1) / (CHANCE_SHUFFLES + 1) };
}

// Wording for a permutation p value: lead names the shuffle, thing the result it matched. `clear` is
// the verdict of the page's shared chance budget when there is one; without it, p is held to 5%.
function chanceNote(p, lead, thing, clear = p != null && p < CHANCE_P) {
  if (p == null) return "";
  const often = oftenText(p);
  if (clear) return ` ${lead} match ${thing} ${often === "under 1%" ? often : `only ${often}`} of the time.`;
  return p < CHANCE_P
    ? ` ${lead} match ${thing} only ${often} of the time, which does not clear the bar shared by every chance check on this page.`
    : ` ${lead} match ${thing} ${often} of the time, so it may be chance.`;
}
const GROUP_CHANCE = ["Random regroupings of the same merges", "a gap this large"];
const groupNote = (p, clear) => (p == null ? " Too few merges to tell this from chance." : chanceNote(p, ...GROUP_CHANCE, clear));

// ---------- Ranges and unfinished work ----------
// A share or a median from a few dozen pull requests is an estimate. These give the range the sample
// leaves open, and count pull requests that have not finished instead of leaving them out.
const RANGE_Z = 1.959963984540054; // the normal quantile for a 95% range

// Wilson's score interval for k of n. It stays inside 0 to 1 and keeps its width at 0 of n and n of n,
// where the plain "share plus or minus" interval collapses to a point.
function wilsonInterval(k, n) {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 1 || k < 0 || k > n) return null;
  const p = k / n;
  const z2 = RANGE_Z * RANGE_Z;
  const scale = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / scale;
  const half = (RANGE_Z / scale) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half), k, n };
}

// A range for a median that assumes no shape for the values: the pair of ranked values, counted in from
// each end, that the true median falls between at least 95% of the time. Six values are the fewest that
// can give one, since both tails of five still add up to more than 5%.
function medianInterval(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  const n = v.length;
  let tail = 0;
  let rank = 0;
  let term = 0.5 ** n;
  for (let k = 0; k < n; k += 1) {
    if (2 * (tail + term) > 0.05 + RATIO_EPSILON) break;
    tail += term;
    rank = k + 1;
    term = (term * (n - k)) / (k + 1);
  }
  return rank ? { low: v[rank - 1], high: v[n - rank], n, coverage: 1 - 2 * tail } : null;
}

// What became of a set of pull requests by each age, when some are still open. `rows` are
// [hours, outcome] with outcome "merged", "closed" (without merging) or "open" (still open after that
// long). At each age something finished, the share still open is split between the two endings among
// the pull requests watched that long, so one still open counts for as long as it was watched and no
// longer. Closing is its own ending, not a pull request that might merge later: counting it as "not yet
// merged" would overstate merges. The three shares add up to 1 at every step.
function outcomeCurve(rows) {
  const list = rows.filter(([hours]) => Number.isFinite(hours) && hours >= 0).sort((a, b) => a[0] - b[0]);
  const steps = [];
  let open = 1;
  let merged = 0;
  let closed = 0;
  for (let i = 0; i < list.length;) {
    const hours = list[i][0];
    const watched = list.length - i;
    let m = 0;
    let c = 0;
    for (; i < list.length && list[i][0] === hours; i += 1) {
      if (list[i][1] === "merged") m += 1;
      else if (list[i][1] === "closed") c += 1;
    }
    if (!m && !c) continue;
    merged += (open * m) / watched;
    closed += (open * c) / watched;
    open *= 1 - (m + c) / watched;
    steps.push({ hours, watched, merged, closed, open });
  }
  return { n: list.length, steps, hours: list.map(([hours]) => hours), ended: list.filter(([, outcome]) => outcome === "merged" || outcome === "closed").map(([hours]) => hours) };
}
// The three shares at an age: the last step at or before it.
function curveAt(curve, hours) {
  let found = { hours: 0, watched: curve.n, merged: 0, closed: 0, open: 1 };
  for (const s of curve.steps) { if (s.hours > hours) break; found = s; }
  return found;
}
// Pull requests seen open for longer than an age, which is what a statement about that age rests on.
const watchedPast = (curve, hours) => curve.hours.filter((h) => h > hours).length;
// Of the pull requests still open at an age, the share that had merged by a later age, `by`: the last
// age at which one finished while enough were still being watched, since past it one pull request can
// swing the curve. `open` is the share of them still open at `by`, which may yet merge, so `chance` is
// what had happened by then and `chance + open` is the most that can ever merge. It rests on the pull
// requests that finished in between (`ended`), merged or closed. One that is still open says only that
// it lasted this long, so where too few finished the answer is null, which is not the same as none merging.
function mergesLater(curve, hours) {
  if (!curve || !Number.isFinite(hours) || hours < 0) return null;
  const end = curve.steps.filter((s) => s.watched >= LIFETIME_MIN_WATCHED).pop();
  const here = curveAt(curve, hours);
  if (!end || !(end.hours > hours) || !(here.open > RATIO_EPSILON)) return null;
  const ended = curve.ended.filter((h) => h > hours && h <= end.hours).length;
  if (ended < LIFETIME_MIN_WATCHED) return null;
  const part = (x) => Math.min(1, Math.max(0, x / here.open));
  return { chance: part(end.merged - here.merged), open: part(end.open), ended, by: end.hours };
}

function prKey(repo, number) {
  return `${repo}#${number}`;
}

function prRefsFromEvents(events) {
  const seen = new Map();
  for (const e of events || []) {
    const p = e.payload || {};
    let number;
    if (e.type === "PullRequestEvent") number = p.number || p.pull_request?.number;
    if (e.type === "PullRequestReviewEvent" || e.type === "PullRequestReviewCommentEvent") number = p.pull_request?.number;
    if (e.type === "IssueCommentEvent" && p.issue?.pull_request) number = p.issue.number;
    if (!Number.isInteger(number) || number < 1) continue;
    const key = prKey(repoName(e), number);
    if (!seen.has(key)) seen.set(key, { repo: repoName(e), number });
  }
  return [...seen.values()];
}

function describeEvent(event, prInfo) {
  const payload = (event && event.payload) || {};
  const repo = repoName(event);
  if (event.type === "PushEvent") {
    const ref = branchOf(event) || payload.ref;
    const count = Array.isArray(payload.commits) && payload.commits.length ? payload.commits.length : payload.size || 0;
    const what = count ? `${count} commit${count === 1 ? "" : "s"} ` : "";
    const head = payload.head ? ` (head ${String(payload.head).slice(0, 7)})` : "";
    return `Pushed ${what}to ${ref || "an unspecified ref"}${head}`;
  }
  if (event.type === "PullRequestEvent") {
    const pr = payload.pull_request || {};
    const number = payload.number || pr.number;
    const info = prInfo && prInfo[prKey(repo, number)];
    const title = pr.title || (info && info.title) || "";
    const action = payload.action === "closed" && (pr.merged || (info && info.merged)) ? "merged" : payload.action || "updated";
    return `${action[0].toUpperCase()}${action.slice(1)} PR #${number || "?"}${title ? ` · ${title}` : ""}`;
  }
  if (event.type === "PullRequestReviewEvent") {
    const pr = payload.pull_request || {};
    const state = payload.review && payload.review.state;
    return `Reviewed PR #${pr.number || "?"}${state ? ` (${String(state).toLowerCase().replace("_", " ")})` : ""}`;
  }
  if (event.type === "IssueCommentEvent") {
    const issue = payload.issue || {};
    const kind = issue.pull_request ? "PR" : "issue";
    return `Commented on ${kind} #${issue.number || "?"}${issue.title ? ` · ${issue.title}` : ""}`;
  }
  if (event.type === "IssuesEvent") {
    const issue = payload.issue || {};
    const action = payload.action || "updated";
    return `${action[0].toUpperCase()}${action.slice(1)} issue #${issue.number || "?"}${issue.title ? ` · ${issue.title}` : ""}`;
  }
  if (event.type === "CreateEvent" || event.type === "DeleteEvent") {
    const verb = event.type === "CreateEvent" ? "Created" : "Deleted";
    if (payload.ref_type === "repository") return `${verb} repository`;
    return `${verb} ${payload.ref_type || "ref"} ${payload.ref || ""}`.trim();
  }
  if (event.type === "ReleaseEvent") {
    const rel = payload.release || {};
    return `${payload.action || "Published"} release ${rel.tag_name || ""}`.trim();
  }
  if (event.type === "WatchEvent") return "Starred repository";
  if (event.type === "ForkEvent") return "Forked repository";
  return eventLabel(event.type);
}

// ---------- Activity feed (events API) ----------
function summarizeEvents(events, options) {
  const list = Array.isArray(events) ? events : [];
  const opts = options || {};
  const byType = Object.create(null);
  const byRepo = Object.create(null);
  const hourGrid = Array.from({ length: 7 }, () => Array(24).fill(0));
  const agents = {};
  const tags = Object.create(null);
  let agentEvents = 0;
  let mainPushes = 0;
  let branchPushes = 0;
  let tagPushes = 0;
  let otherPushes = 0;
  let branchesCreated = 0;
  let branchesDeleted = 0;
  let livePrivate = 0;
  let savedPrivate = 0;
  // No liveIds: every row is this refresh. An empty list: the refresh returned nothing, so private rows are saved.
  const liveIds = Array.isArray(opts.liveIds) ? new Set(opts.liveIds.map((id) => String(id))) : null;

  for (const e of list) {
    const type = e.type || "Unknown";
    const repo = repoName(e);
    byType[type] = (byType[type] || 0) + 1;
    if (!byRepo[repo]) byRepo[repo] = 0;
    byRepo[repo] += 1;
    if (e.public === false) {
      if (liveIds && !liveIds.has(String(e.id))) savedPrivate += 1;
      else livePrivate += 1;
    }
    const when = new Date(e.created_at);
    if (!Number.isNaN(when.getTime())) {
      hourGrid[when.getDay()][when.getHours()] += 1;
    }
    const agent = agentOf(e);
    if (agent) {
      agentEvents += 1;
      agents[agent] = (agents[agent] || 0) + 1;
    }
    const p = e.payload || {};
    if (type === "PushEvent") {
      const b = branchOf(e);
      if (b === "main" || b === "master") mainPushes += 1;
      else if (b) branchPushes += 1;
      else if (String(p.ref).startsWith("refs/tags/")) tagPushes += 1;
      else otherPushes += 1;
    }
    if (type === "CreateEvent" && p.ref_type === "branch") branchesCreated += 1;
    if (type === "DeleteEvent" && p.ref_type === "branch") branchesDeleted += 1;
    const title = (p.issue && p.issue.title) || (p.pull_request && p.pull_request.title) || "";
    const tag = titleTag(title);
    if (tag && (type === "IssuesEvent" && p.action === "opened")) tags[tag] = (tags[tag] || 0) + 1;
  }

  const times = list.map((e) => new Date(e.created_at).getTime()).filter(Number.isFinite);
  const newest = times.length ? Math.max(...times) : null;
  const oldest = times.length ? Math.min(...times) : null;
  const lastSeen = opts.lastSeen ? new Date(opts.lastSeen).getTime() : null;
  const fresh = lastSeen ? list.filter((e) => new Date(e.created_at).getTime() > lastSeen).length : 0;

  let peakHour = null;
  let peakCount = 0;
  for (let d = 0; d < 7; d += 1) for (let h = 0; h < 24; h += 1) {
    if (hourGrid[d][h] > peakCount) {
      peakCount = hourGrid[d][h];
      peakHour = { day: d, hour: h, count: peakCount };
    }
  }
  return {
    total: list.length,
    byType: Object.entries(byType).sort((a, b) => b[1] - a[1]),
    byRepo: Object.entries(byRepo).sort((a, b) => b[1] - a[1]),
    hourGrid,
    peakHour,
    newest,
    oldest,
    agentEvents,
    agentShare: list.length ? agentEvents / list.length : 0,
    agents: Object.entries(agents).sort((a, b) => b[1] - a[1]),
    mainPushes,
    branchPushes,
    tagPushes,
    otherPushes,
    branchesCreated,
    branchesDeleted,
    tags: Object.entries(tags).sort((a, b) => b[1] - a[1]),
    livePrivate,
    savedPrivate,
    fresh,
  };
}

// Live rows are this refresh's feed. Saved rows are private events from earlier reads, absent now.
// A token returns what it may see, so neither count is every private event, including after a permission change.
function privateEventAccess(summary, access) {
  const live = summary?.livePrivate || 0;
  const saved = summary?.savedPrivate || 0;
  const savedText = saved ? `${plural(saved, "private event is", "private events are")} saved from earlier reads.` : "";
  const unknown = "Private events this token did not return are unknown.";
  if (access?.publicView) return { mark: "part", detail: "Not visible without a token.", tip: false, tipTitle: "", tipDetail: "" };
  if (live > 0) {
    return {
      mark: "ok",
      detail: [`${plural(live, "private event", "private events")} in this refresh.`, savedText, unknown].filter(Boolean).join(" "),
      tip: false,
      tipTitle: "",
      tipDetail: "",
    };
  }
  const hint = access?.fineGrained
    ? "Add the account permission Events: read to the fine-grained token if you have private activity."
    : "";
  const tip = Boolean(access?.fineGrained && access?.hasEvents);
  return {
    mark: "part",
    detail: ["0 private events in this refresh.", savedText, hint, unknown].filter(Boolean).join(" "),
    tip,
    tipTitle: tip ? "No private events are visible" : "",
    tipDetail: tip
      ? "If you work in private repositories, give the fine-grained token the account permission Events: read. Without it, the stream and the work-session findings cover public activity only. Private events saved on this Mac are earlier reads, so they show what a past read returned."
      : "",
  };
}

// ---------- Pull requests looked up from the feed ----------
// Whether a record knows its size and its reviews. Records from the public search know neither.
const sized = (pr) => Number.isFinite(pr.additions) && Number.isFinite(pr.deletions);
const reviewsKnown = (pr) => Number.isInteger(pr.reviews);
function summarizePullRequests(prInfo, login) {
  const rows = Object.values(prInfo || {}).filter((pr) => pr?.title);
  const merged = rows.filter((pr) => pr.merged);
  // Public search records carry no reviews or sizes; those are unknown, not zero, and are left out.
  const unreviewed = merged.filter((pr) => pr.reviews === 0);
  const selfMerged = merged.filter((pr) => pr.author && pr.mergedBy && pr.author === pr.mergedBy);
  const hoursToMerge = merged
    .map((pr) => (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 36e5)
    .filter((h) => Number.isFinite(h) && h >= 0);
  const sizes = rows.filter(sized).map((pr) => pr.additions + pr.deletions);
  const open = rows.filter((pr) => pr.state === "OPEN");
  const agentBranches = rows.filter((pr) => agentOfPull(pr));
  const mine = login ? open.filter((pr) => pr.author === login) : open;
  return {
    total: rows.length,
    merged: merged.length,
    unreviewed,
    selfMerged: selfMerged.length,
    medianHoursToMerge: median(hoursToMerge),
    medianSize: median(sizes),
    largest: rows.filter(sized).sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions)).slice(0, 3),
    open,
    openMine: mine,
    agentBranches: agentBranches.length,
    drafts: open.filter((pr) => pr.isDraft).length,
  };
}

// ---------- Contribution year (GraphQL) ----------
function summarizeContributions(collection, today) {
  const calendar = collection && collection.contributionCalendar;
  const days = [];
  for (const week of (calendar && calendar.weeks) || []) {
    for (const day of week.contributionDays || []) days.push(day);
  }
  days.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  // GitHub's calendar can end a day before or after the date on this Mac. Its last day is then today.
  const last = days.length ? days[days.length - 1].date : "";
  const todayKey = today && !(Math.abs(Date.parse(today) - Date.parse(last)) <= 864e5) ? today : last;
  const upToToday = days.filter((d) => d.date <= todayKey);

  const todayTime = Date.parse(todayKey);
  let current = 0;
  let longest = 0;
  let run = 0;
  let previousTime = null;
  let recentCount = 0;
  let priorCount = 0;
  let recentDays = 0;
  let priorDays = 0;
  const weekday = Array(7).fill(0);
  const monthly = {};
  for (const d of upToToday) {
    const date = new Date(d.date);
    const time = date.getTime();
    const age = (todayTime - time) / 864e5;
    if (age < 30) {
      recentDays += 1;
      recentCount += d.contributionCount;
    } else if (age < 60) {
      priorDays += 1;
      priorCount += d.contributionCount;
    }
    if (time - previousTime !== 864e5) run = 0;
    run = d.contributionCount > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
    if (age <= 1 && run > 0) current = run; // today can still be empty
    previousTime = time;
    weekday[date.getUTCDay()] += d.contributionCount;
    const m = d.date.slice(0, 7);
    monthly[m] = (monthly[m] || 0) + d.contributionCount;
  }
  const totalFromDays = weekday.reduce((a, b) => a + b, 0);
  const active = upToToday.filter((d) => d.contributionCount > 0);
  const last30 = recentDays === 30 ? recentCount : null;
  const prev30 = priorDays === 30 ? priorCount : null;
  const commits = (collection?.commitContributionsByRepository || []).map((row) => ({
    repo: row.repository?.nameWithOwner,
    isPrivate: row.repository?.isPrivate,
    count: row.contributions?.totalCount,
  })).filter((row) => row.repo && row.count > 0).sort((a, b) => b.count - a.count);
  const commitTotal = collection?.totalCommitContributions || 0;

  return {
    total: calendar ? calendar.totalContributions : 0,
    days: upToToday,
    busiest: active.slice().sort((a, b) => b.contributionCount - a.contributionCount).slice(0, 5),
    longestStreak: longest,
    currentStreak: current,
    activeDays: active.length,
    dayCount: upToToday.length,
    medianActiveDay: median(active.map((d) => d.contributionCount)),
    weekday,
    weekendShare: totalFromDays ? (weekday[0] + weekday[6]) / totalFromDays : 0,
    monthly: Object.entries(monthly),
    last30,
    prev30,
    trend: last30 != null && prev30 ? (last30 - prev30) / prev30 : null,
    commits,
    focusShare: commitTotal && commits[0] && commits[0].count <= commitTotal ? commits[0].count / commitTotal : null,
    totals: {
      commits: commitTotal,
      prs: collection ? collection.totalPullRequestContributions || 0 : 0,
      issues: collection ? collection.totalIssueContributions || 0 : 0,
      reviews: collection ? collection.totalPullRequestReviewContributions || 0 : 0,
      restricted: collection ? collection.restrictedContributionsCount || 0 : 0,
      repos: collection ? collection.totalRepositoriesWithContributedCommits || 0 : 0,
    },
  };
}

// ---------- Derived patterns ----------
// Everything below is computed from data the other summaries already hold. Nothing here asks GitHub for more.
const DAY_MS = 864e5;
const SESSION_GAP_MINUTES = 60;
const STALE_PR_DAYS = 14;
const WORK_MIX = {
  PushEvent: "Building", CreateEvent: "Building", DeleteEvent: "Building", ReleaseEvent: "Building", PullRequestEvent: "Building",
  PullRequestReviewEvent: "Reviewing", PullRequestReviewCommentEvent: "Reviewing",
  IssuesEvent: "Discussing", IssueCommentEvent: "Discussing", CommitCommentEvent: "Discussing",
};

const sum = (values) => values.reduce((a, b) => a + b, 0);
// Differences of two ratios carry float error (0.7 - 0.4 is 0.29999...), so thresholds on them allow for it.
const RATIO_EPSILON = 1e-9;
const plural = (n, word, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;
const share = (x) => `${Math.round(x * 100)}%`;
// A label in the middle of a sentence: first letter lowered, unless it starts with an acronym such as AI.
const lowerFirst = (text) => (/^[A-Z]{2}/.test(text) ? text : `${text.charAt(0).toLowerCase()}${text.slice(1)}`);

function durationLabel(hours) {
  if (hours == null || !Number.isFinite(hours)) return "—";
  const minutes = Math.round(hours * 60);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const tenths = Math.round(hours * 10) / 10;
  if (tenths < 10) return `${tenths.toFixed(1)} h`;
  const whole = Math.round(hours);
  if (whole < 48) return `${whole} h`;
  return `${Math.round(hours / 24)} days`;
}

// Shape of the contribution year: how concentrated, how interrupted, and where the latest weeks sit.
function summarizeRhythm(year) {
  const days = (year && year.days) || [];
  const counts = days.map((d) => d.contributionCount || 0);
  const total = sum(counts);
  const ranked = counts.filter((n) => n > 0).sort((a, b) => b - a);

  let halfDays = 0;
  for (let acc = 0; halfDays < ranked.length && acc * 2 < total; halfDays += 1) acc += ranked[halfDays];
  let bands = null;
  if (ranked.length >= 10) {
    const top = Math.round(ranked.length * 0.1);
    const mid = Math.round(ranked.length * 0.5);
    bands = [
      ["Busiest 10% of active days", sum(ranked.slice(0, top)) / total],
      ["Next 40%", sum(ranked.slice(top, mid)) / total],
      ["Quietest 50%", sum(ranked.slice(mid)) / total],
    ];
  }

  const runs = [];
  const gaps = [];
  let previous = null;
  for (const d of days) {
    if (!d.contributionCount) continue;
    const time = Date.parse(d.date);
    const idle = previous == null ? 0 : Math.round((time - previous) / DAY_MS) - 1;
    if (previous == null || idle > 0) runs.push(0);
    if (idle > 0) {
      gaps.push({
        days: idle,
        from: new Date(previous + DAY_MS).toISOString().slice(0, 10),
        to: new Date(time - DAY_MS).toISOString().slice(0, 10),
      });
    }
    runs[runs.length - 1] += 1;
    previous = time;
  }
  const longestGap = gaps.reduce((best, gap) => (!best || gap.days > best.days ? gap : best), null);

  // Where the latest 28 days rank among every rolling 28-day window in the calendar.
  let momentum = null;
  if (counts.length >= 56) {
    const windows = [];
    let rolling = sum(counts.slice(0, 28));
    windows.push(rolling);
    for (let i = 28; i < counts.length; i += 1) {
      rolling += counts[i] - counts[i - 28];
      windows.push(rolling);
    }
    const last = windows.pop();
    momentum = { last28: last, percentile: windows.filter((w) => w < last).length / windows.length, windows: windows.length };
  }

  const weeks = [];
  for (let end = counts.length; end >= 7; end -= 7) weeks.push(sum(counts.slice(end - 7, end)));

  const repoCounts = ((year && year.commits) || []).map((row) => row.count);
  const repoTotal = sum(repoCounts);
  return {
    total,
    activeDays: ranked.length,
    halfDays,
    halfShare: ranked.length ? halfDays / ranked.length : null,
    bands,
    medianRun: median(runs),
    longestGap,
    weekBreaks: gaps.filter((gap) => gap.days >= 7).length,
    momentum,
    weeks: weeks.length,
    activeWeeks: weeks.filter(Boolean).length,
    repoSpread: repoTotal ? {
      effective: repoTotal ** 2 / sum(repoCounts.map((n) => n * n)),
      listed: repoCounts.length,
    } : null,
  };
}

// Work sessions in the Events feed: runs of events separated by less than an hour.
function summarizeSessions(events, login) {
  const timed = (events || [])
    .map((e) => ({ e, time: new Date(e.created_at).getTime() }))
    .filter((row) => Number.isFinite(row.time))
    .sort((a, b) => a.time - b.time);
  const sessions = [];
  const dayParts = { core: 0, edge: 0, weekend: 0 };
  const mix = { Building: 0, Reviewing: 0, Discussing: 0, Other: 0 };
  const created = new Map();
  const lifetimes = [];
  const owner = login ? `${String(login).toLowerCase()}/` : "";
  let ownRepo = 0;
  let lateNight = 0; // midnight to 4am local time, the late-night window in Eyolfson et al.

  for (const { e, time } of timed) {
    const repo = repoName(e);
    const current = sessions[sessions.length - 1];
    if (current && time - current.end < SESSION_GAP_MINUTES * 6e4) {
      current.end = time;
      current.events += 1;
      current.repos.add(repo);
    } else {
      sessions.push({ start: time, end: time, events: 1, repos: new Set([repo]) });
    }
    const when = new Date(time);
    const weekend = when.getDay() === 0 || when.getDay() === 6;
    dayParts[weekend ? "weekend" : when.getHours() >= 9 && when.getHours() < 18 ? "core" : "edge"] += 1;
    if (when.getHours() < 4) lateNight += 1;
    mix[WORK_MIX[e.type] || "Other"] += 1;
    if (owner && repo.toLowerCase().startsWith(owner)) ownRepo += 1;
    const p = e.payload || {};
    if (p.ref_type === "branch" && p.ref) {
      const key = `${repo} ${p.ref}`;
      if (e.type === "CreateEvent") created.set(key, time);
      if (e.type === "DeleteEvent" && created.has(key)) {
        lifetimes.push((time - created.get(key)) / 36e5);
        created.delete(key);
      }
    }
  }

  const multi = sessions.filter((s) => s.events > 1);
  const longest = multi.reduce((best, s) => (!best || s.end - s.start > best.end - best.start ? s : best), null);
  return {
    timed: timed.length,
    sessions: sessions.length,
    multi: multi.length,
    medianHours: median(multi.map((s) => (s.end - s.start) / 36e5)),
    longest: longest && { start: longest.start, hours: (longest.end - longest.start) / 36e5, events: longest.events, repos: longest.repos.size },
    multiRepo: multi.filter((s) => s.repos.size > 1).length,
    dayParts,
    lateNight,
    mix: Object.entries(mix).filter(([, n]) => n > 0),
    ownRepo: owner ? ownRepo : null,
    branchLifetimes: { count: lifetimes.length, medianHours: median(lifetimes) },
  };
}

// Comparisons inside the loaded pull requests: agent branches against the rest, larger against smaller.
const CORRELATION_MIN_MERGES = 8;
// Open pull requests the given login opened, oldest first, with their age in days. The stale-PR finding,
// suggestion, and metric all count from this, so none of them counts someone else's pull request.
function ownOpenPrs(prInfo, me, nowTime) {
  if (!me) return [];
  return Object.values(prInfo || {}).filter((pr) => pr?.title && pr.state === "OPEN" && String(pr.author || "").toLowerCase() === me)
    .map((pr) => ({ repo: pr.repo, number: pr.number, draft: Boolean(pr.isDraft), days: ageDays(nowTime, pr.createdAt) }))
    .filter((r) => Number.isFinite(r.days) && r.days >= 0)
    .sort((a, b) => b.days - a.days);
}

function summarizePrPatterns(prInfo, now, login) {
  const rows = Object.values(prInfo || {}).filter((pr) => pr?.title);
  const size = (pr) => (pr.additions || 0) + (pr.deletions || 0);
  const toMerge = (pr) => (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 36e5;
  const timedHours = (list) => list.map(toMerge).filter((h) => Number.isFinite(h) && h >= 0);
  const group = (list) => {
    const knownReviews = list.filter(reviewsKnown);
    return {
      count: list.length,
      medianHours: median(timedHours(list)),
      p75Hours: list.length >= 4 ? quantile(timedHours(list), 0.75) : null,
      unreviewed: knownReviews.filter((pr) => pr.reviews === 0).length,
      reviewsKnown: knownReviews.length,
      medianSize: median(list.filter(sized).map(size)),
      agent: list.filter((pr) => agentOfPull(pr)).length,
    };
  };
  const merged = rows.filter((pr) => pr.merged);
  // Size and review comparisons use only the merges that know them.
  // A missing branch name is not a non-agent branch. Public search leaves headRef null.
  const mergedSized = merged.filter(sized);
  const branchKnown = agentKnown;
  const agentMerged = merged.filter((pr) => branchKnown(pr) && agentOfPull(pr));
  const otherMerged = merged.filter((pr) => branchKnown(pr) && !agentOfPull(pr));
  const unknownBranchMerged = merged.filter((pr) => !branchKnown(pr));
  const agentHours = timedHours(agentMerged);
  const otherHours = timedHours(otherMerged);
  const timed = merged.filter((pr) => Number.isFinite(toMerge(pr)) && toMerge(pr) >= 0);
  const ref = (pr) => ({ repo: pr.repo, number: pr.number, lines: size(pr), agent: Boolean(agentOfPull(pr)) });
  const bySizeDesc = (list) => list.slice().sort((a, b) => size(b) - size(a) || String(a.repo).localeCompare(String(b.repo)) || a.number - b.number);
  const bySize = mergedSized.slice().sort((a, b) => size(a) - size(b));
  const half = Math.floor(bySize.length / 2);
  const mergedLines = sum(mergedSized.map(size));
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const open = rows.filter((pr) => pr.state === "OPEN")
    .map((pr) => ({ repo: pr.repo, number: pr.number, days: (nowTime - Date.parse(pr.createdAt)) / DAY_MS }))
    .filter((pr) => Number.isFinite(pr.days) && pr.days >= 0)
    .sort((a, b) => b.days - a.days);
  return {
    merged: merged.length,
    all: group(merged),
    agent: group(agentMerged),
    other: group(otherMerged),
    unknownBranch: group(unknownBranchMerged),
    // Whether agent merges rank faster or slower than the rest beyond random regrouping: a
    // Mann-Whitney comparison by permutation. Medians are a poor statistic here, since with three tied
    // values per group almost every regrouping moves them as far as the real one.
    agentGapP: agentHours.length >= 4 && otherHours.length >= 4 ? (() => {
      const r = ranks([...agentHours, ...otherHours]);
      const mean = (x) => sum(x) / x.length;
      return permutationP(r.slice(0, agentHours.length), r.slice(agentHours.length), (x, y) => mean(x) - mean(y));
    })() : null,
    // The same check for the share of merges with zero recorded reviews.
    agentReviewP: (() => {
      const [a, b] = [agentMerged, otherMerged].map((list) => list.filter(reviewsKnown).map((pr) => (pr.reviews ? 0 : 1)));
      return a.length >= 3 && b.length >= 3 && testable(a.length, b.length, sum(a) + sum(b))
        ? permutationP(a, b, (x, y) => sum(x) / x.length - sum(y) / y.length) : null;
    })(),
    // Size against time to merge across every timed merge, by rank.
    sizeVsTime: timed.filter(sized).length >= CORRELATION_MIN_MERGES ? rankCorrelation(timed.filter(sized).map(size), timed.filter(sized).map(toMerge)) : null,
    largest: bySizeDesc(mergedSized).slice(0, 3).map(ref),
    largestUnreviewed: bySizeDesc(mergedSized.filter((pr) => pr.reviews === 0)).slice(0, 3).map(ref),
    largestUnreviewedAgent: bySizeDesc(agentMerged.filter((pr) => sized(pr) && pr.reviews === 0)).slice(0, 3).map(ref),
    // An odd middle PR is left out so both halves hold the same number.
    smaller: half >= 3 ? group(bySize.slice(0, half)) : null,
    larger: half >= 3 ? group(bySize.slice(-half)) : null,
    mergedLines,
    unreviewedLines: sum(mergedSized.filter((pr) => pr.reviews === 0).map(size)),
    // How many merges know their size and their reviews. Public search records know neither.
    sizedMerged: mergedSized.length,
    reviewedKnown: merged.filter(reviewsKnown).length,
    open: open.length,
    oldestOpen: open[0] || null,
    stale: open.filter((pr) => pr.days >= STALE_PR_DAYS).length,
    // The same for pull requests the user opened, when the login is known. Loaded pull requests also
    // include other people's, from the feed and from reviews.
    mine: login ? (() => {
      const stale = ownOpenPrs(prInfo, String(login).toLowerCase(), nowTime).filter((pr) => pr.days >= STALE_PR_DAYS);
      return { stale: stale.length, oldest: stale[0] || null };
    })() : null,
  };
}

const TRAJECTORY_MIN_WEEKS = 6;
const TRAJECTORY_SHUFFLES = 999;
const TRAJECTORY_MIN_CHANGE = 0.25;
const FOLLOW_GRACE_DAYS = 2;

// The split of a series into before and after that removes the most squared error around the overall mean.
function bestSplit(values) {
  const n = values.length;
  const total = sum(values);
  let best = null;
  let left = 0;
  for (let k = 1; k < n; k += 1) {
    left += values[k - 1];
    if (k < TRAJECTORY_MIN_WEEKS || n - k < TRAJECTORY_MIN_WEEKS) continue;
    const before = left / k;
    const after = (total - left) / (n - k);
    const gain = (k * (n - k) / n) * (after - before) ** 2;
    if (!best || gain > best.gain) best = { k, gain, before, after };
  }
  return best;
}

// Weekly level shifts and day-to-day persistence in the contribution year.
function summarizeTrajectory(year) {
  const days = (year && year.days) || [];
  const weeks = [];
  for (let end = days.length; end >= 7; end -= 7) {
    const slice = days.slice(end - 7, end);
    weeks.unshift({ start: slice[0].date, count: sum(slice.map((d) => d.contributionCount || 0)) });
  }

  let shift = null;
  const n = weeks.length;
  if (n >= TRAJECTORY_MIN_WEEKS * 2) {
    const values = weeks.map((w) => w.count);
    const best = bestSplit(values);
    // The best split is chosen to look as different as possible, so compare it with the best split of
    // the same weeks in random order. A shift is clear when it beats 95% of the shuffles.
    let seed = 1;
    const random = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    const shuffled = values.slice();
    let beaten = 0;
    for (let round = 0; round < TRAJECTORY_SHUFFLES; round += 1) {
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      if (bestSplit(shuffled).gain < best.gain) beaten += 1;
    }
    const diff = best.after - best.before;
    shift = {
      at: weeks[best.k].start,
      weeksBefore: best.k,
      weeksAfter: n - best.k,
      before: best.before,
      after: best.after,
      beaten: beaten / TRAJECTORY_SHUFFLES,
      // How often a shuffled year splits at least as cleanly, counted like the other chance checks.
      p: (TRAJECTORY_SHUFFLES - beaten + 1) / (TRAJECTORY_SHUFFLES + 1),
      big: diff !== 0 && Math.abs(diff) / Math.max(best.before, best.after) >= TRAJECTORY_MIN_CHANGE,
    };
    shift.clear = shift.big && shift.p < CHANCE_P;
  }

  // Today can still be empty, so it is never counted as the day after.
  const counts = days.slice(0, -1).map((d) => (d.contributionCount || 0) > 0);
  const after = { active: [0, 0], idle: [0, 0] };
  for (let i = 1; i < counts.length; i += 1) {
    const bucket = counts[i - 1] ? after.active : after.idle;
    bucket[1] += 1;
    if (counts[i]) bucket[0] += 1;
  }
  const odds = (pair) => (pair[1] >= 10 ? { rate: pair[0] / pair[1], days: pair[1] } : null);
  return { weeks: n, series: weeks, shift, afterActive: odds(after.active), afterIdle: odds(after.idle) };
}

// The repository a pull request's branch lives in, which for a fork is not the one the pull request is in.
// Events name it by API URL; saved events keep the name archive.js took from that URL.
function headRepoOf(event) {
  const repo = event?.payload?.pull_request?.head?.repo;
  return repo?.full_name || /\/repos\/([^/]+\/[^/]+)$/.exec(repo?.url || "")?.[1] || "";
}

// Whether work that starts in the Events feed reaches a pull request and a merge.
function summarizeFollowThrough(events, prInfo, now) {
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const prs = Object.values(prInfo || {}).filter((pr) => pr?.title);
  const headRefs = new Set(prs.map((pr) => `${pr.headRepo || pr.repo} ${pr.headRef}`));
  const prBranches = new Set();
  const opened = new Map();
  const branches = new Map();
  for (const e of events || []) {
    const repo = repoName(e);
    const p = e.payload || {};
    if (e.type === "PullRequestEvent") {
      const ref = branchOf(e);
      if (ref) prBranches.add(`${headRepoOf(e) || repo} ${ref}`);
      const number = p.number || p.pull_request?.number;
      if (p.action === "opened" && Number.isInteger(number)) opened.set(prKey(repo, number), { repo, number });
    }
    if (e.type === "CreateEvent" && p.ref_type === "branch" && p.ref) {
      const time = Date.parse(e.created_at);
      const key = `${repo} ${p.ref}`;
      if (Number.isFinite(time) && (!branches.has(key) || branches.get(key).time > time)) branches.set(key, { repo, ref: String(p.ref), time });
    }
  }

  // Branches younger than the grace period have not had a fair chance to get a pull request.
  const settled = [...branches.entries()].filter(([, b]) => (nowTime - b.time) / DAY_MS >= FOLLOW_GRACE_DAYS);
  const withoutPr = settled.filter(([key]) => !headRefs.has(key) && !prBranches.has(key))
    .map(([, b]) => ({ repo: b.repo, ref: b.ref, days: (nowTime - b.time) / DAY_MS, agent: agentFromBranch(b.ref) }))
    .sort((a, b) => b.days - a.days);

  const outcomes = { merged: 0, closed: 0, open: 0, unknown: 0 };
  const closed = [];
  for (const [key, ref] of opened) {
    const pr = prInfo?.[key];
    if (!pr?.title) outcomes.unknown += 1;
    else if (pr.merged) outcomes.merged += 1;
    else if (pr.state === "CLOSED") {
      outcomes.closed += 1;
      closed.push({ repo: ref.repo, number: ref.number, agent: agentOfPull(pr) });
    } else outcomes.open += 1;
  }
  return {
    branches: branches.size,
    settled: settled.length,
    withoutPr,
    agentWithoutPr: withoutPr.filter((b) => b.agent).length,
    opened: opened.size,
    outcomes,
    closed,
  };
}

const isBotLogin = (login) => /\[bot\]$|-bot$|^copilot/i.test(String(login || ""));
const isBotAccount = (type, login) => (type ? type === "Bot" : isBotLogin(login));

// Review turnaround in the loaded pull requests, after CHAOSS "time to first response":
// the first review by a human who is not the author, measured from when the pull request was created.
function summarizeReviewFlow(prInfo, login) {
  const me = String(login || "").toLowerCase();
  const rows = Object.values(prInfo || {}).filter((pr) => pr?.title && Array.isArray(pr.reviewList));
  const authored = rows.filter((pr) => me && String(pr.author || "").toLowerCase() === me);
  // Outcomes need no reviews, so they count every pull request you opened, public search records too.
  const opened = Object.values(prInfo || {}).filter((pr) => pr?.title && me && String(pr.author || "").toLowerCase() === me);
  const firstHuman = (pr) => pr.reviewList
    .filter((r) => !r.bot && r.login && r.login.toLowerCase() !== String(pr.author || "").toLowerCase() && Number.isFinite(Date.parse(r.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];

  // Review verdicts arrive as states such as approved or changes_requested. Older loads lack them,
  // and then the approval counts below are null rather than zero.
  const states = authored.length > 0 && authored.every((pr) => pr.reviewList.every((r) => typeof r.state === "string"));
  const humanBy = (pr, state) => pr.reviewList.filter((r) => !r.bot && r.login && r.login.toLowerCase() !== String(pr.author || "").toLowerCase() &&
    r.state === state && Number.isFinite(Date.parse(r.at)));

  const waits = [];
  const approvalWaits = [];
  const clocks = clockCounts();
  let reviewedBeforeMerge = 0;
  let approvedBeforeMerge = 0;
  let changesRequested = 0;
  const repos = new Map();
  for (const pr of authored) {
    if (!repos.has(pr.repo)) repos.set(pr.repo, { repo: pr.repo, authored: 0, merged: 0, noHuman: 0, approved: 0, waits: [] });
    const row = repos.get(pr.repo);
    row.authored += 1;
    if (pr.merged) row.merged += 1;
    if (states) {
      const approvals = humanBy(pr, "approved").sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      if (approvals.length) {
        const h = (Date.parse(approvals[0].at) - Date.parse(reviewClock(pr, approvals[0].at).start)) / 36e5;
        if (Number.isFinite(h) && h >= 0) approvalWaits.push(h);
      }
      if (pr.merged && approvals.some((r) => Date.parse(r.at) <= Date.parse(pr.mergedAt))) {
        approvedBeforeMerge += 1;
        row.approved += 1;
      }
      if (humanBy(pr, "changes_requested").length) changesRequested += 1;
    }
    const first = firstHuman(pr);
    if (!first) {
      if (pr.merged) row.noHuman += 1;
      continue;
    }
    // The wait runs from when the pull request was ready for review, so time as a draft is left out.
    const clock = reviewClock(pr, first.at);
    const hours = (Date.parse(first.at) - Date.parse(clock.start)) / 36e5;
    if (Number.isFinite(hours) && hours >= 0) {
      waits.push(hours);
      row.waits.push(hours);
      clocks[clock.from] += 1;
    }
    if (pr.merged && Date.parse(first.at) <= Date.parse(pr.mergedAt)) reviewedBeforeMerge += 1;
  }

  const merged = authored.filter((pr) => pr.merged);
  const botOnly = merged.filter((pr) => pr.reviewList.length && pr.reviewList.every((r) => r.bot));
  const noHuman = merged.filter((pr) => !firstHuman(pr));
  const selfMerged = merged.filter((pr) => pr.mergedBy && pr.mergedBy.toLowerCase() === me);
  // Current state of every pull request you opened that loaded. The authored search covers the whole
  // window, so this is a fuller sample than pull requests opened inside the Events feed.
  const closedUnmerged = opened.filter((pr) => !pr.merged && pr.state === "CLOSED");
  const byRepo = [...repos.values()].map(({ waits: w, ...r }) => ({ ...r, timed: w.length, medianFirstReviewHours: median(w) }))
    .sort((a, b) => b.merged - a.merged || b.authored - a.authored || a.repo.localeCompare(b.repo));

  // Who reviews this user's work, counting each reviewer once per pull request.
  const reviewers = new Map();
  for (const pr of authored) {
    const seen = new Set();
    for (const r of pr.reviewList) {
      const name = r.login && r.login.toLowerCase();
      if (!name || r.bot || name === me || seen.has(name)) continue;
      seen.add(name);
      reviewers.set(r.login, (reviewers.get(r.login) || 0) + 1);
    }
  }
  const ranked = [...reviewers.entries()].sort((a, b) => b[1] - a[1]);
  const reviewerTotal = sum(ranked.map(([, n]) => n));
  return {
    authored: authored.length,
    withHumanReview: waits.length,
    medianFirstReviewHours: median(waits),
    // The slowest quarter of waits starts here. Shown from four waits up.
    p75FirstReviewHours: waits.length >= 4 ? quantile(waits, 0.75) : null,
    // How many waits started when a draft was marked ready, and how many when the pull request opened.
    clocks,
    // Pull requests whose timeline could not be read, so a draft's time counts toward their wait.
    noTimeline: authored.filter((pr) => pr.requests === null).length,
    states,
    approved: states ? approvalWaits.length : null,
    medianFirstApprovalHours: states ? median(approvalWaits) : null,
    approvedBeforeMerge: states ? approvedBeforeMerge : null,
    changesRequested: states ? changesRequested : null,
    outcomes: { merged: opened.filter((pr) => pr.merged).length, closed: closedUnmerged.length, open: opened.filter((pr) => pr.state === "OPEN").length },
    closed: closedUnmerged.map((pr) => ({ repo: pr.repo, number: pr.number, agent: Boolean(agentOfPull(pr)) })),
    byRepo,
    merged: merged.length,
    reviewedBeforeMerge,
    botOnly: botOnly.length,
    noHuman: noHuman.length,
    selfMerged: selfMerged.length,
    reviewers: ranked,
    topReviewerShare: reviewerTotal ? ranked[0][1] / reviewerTotal : null,
    truncated: authored.filter((pr) => pr.reviews > pr.reviewList.length).length,
  };
}

// ---------- Outcomes ----------
// What happened to the user's pull requests, as opposed to how they were handled: whether a merge
// needed a follow-up fix, whether open work piled up, and whether slow pull requests merged at all.
const REWORK_HOURS = 72;        // a follow-up must open this soon after a merge to count against it
const REWORK_MIN_SETTLED = 5;   // merges old enough to have had a follow-up, before a finding
const REWORK_MIN_GROUP = 4;     // merges on each side before two groups are compared
const REWORK_RATE = 0.2;
const BASELINE_MIN_MERGES = 6;  // merges before the user's own merge times set a baseline
const OVERDUE_FLOOR_HOURS = 24; // an open pull request younger than this is never called overdue
const FLOW_PEAK = 5;            // open at once before the peak is worth a finding
const SPLIT_MIN_MERGES = 6;     // merges with a last-commit time before work and waiting are split
const LIFETIME_MIN = 10;        // pull requests from the search before their ages are read as a curve
const LIFETIME_MIN_WATCHED = 5; // pull requests still watched at an age, or finished after it, before anything is said about it
const LIFETIME_AGES = [1, 6, 24, 72, 168, 336, 720, 1440]; // hours: the ages the curve is read at, 1 h to 60 days
const LIFETIME_AGE_LABELS = { 1: "1 hour", 6: "6 hours", 24: "1 day", 72: "3 days", 168: "1 week", 336: "2 weeks", 720: "30 days", 1440: "60 days" };
const LIFETIME_UNLIKELY = 0.25;  // merged-later plus still-open shares at or below this count against a pull request open at that age
const LIFETIME_GAP = 1.5;       // how far past your merges' median the all-pull-request median must be for a finding
// A title that reads as a fix or a revert, allowing one leading [tag] and conventional "fix(scope):".
const FIX_TITLE = /^\s*(?:\[[^\]]{1,40}\]\s*[-–—:]?\s*)?(?:fix(?:es|ed)?|hotfix|bugfix|revert(?:s|ed)?|roll\s?back)\b/i;
// Whether an AI reviewer submitted a review before the merge. Known when one was found, or when every
// review was read: past the first 10 an AI review could be unseen, so a long list without one is unknown.
const aiReviewedBeforeMerge = (pr) => Array.isArray(pr.reviewList) &&
  pr.reviewList.some((r) => aiReviewerOf(r) && Date.parse(r.at) <= Date.parse(pr.mergedAt));
const aiReviewKnown = (pr) => Array.isArray(pr.reviewList) && reviewsKnown(pr) && (aiReviewedBeforeMerge(pr) || pr.reviews <= pr.reviewList.length);

// A merge whose AI review threads were all read and at least one was opened.
const threadsKnown = (pr) => Boolean(pr.aiThreads) && pr.aiThreads.n > 0 && !pr.aiThreads.capped;

function namedMerge(fix, before) {
  const references = [...fix.title.matchAll(/#(\d+)|"([^"]+)"/g)];
  let target = null;
  for (const ref of references) {
    let [, number, title] = ref;
    const squash = !number && title ? / \(#(\d+)\)$/.exec(title) : null;
    if (squash) number = squash[1];
    if (number && !squash) {
      const prefix = fix.title.slice(0, ref.index).match(/[\w./#-]+$/)?.[0];
      if (/^[\p{L}\p{N}_#]/u.test(fix.title.slice(ref.index + ref[0].length))) return null;
      if (prefix && prefix.toLowerCase() !== fix.repo.toLowerCase()) return null;
    }
    const matches = before.filter((pr) => number ? String(pr.number) === number : pr.title === title);
    if (matches.length !== 1 || (target && target !== matches[0])) return null;
    target = matches[0];
  }
  return target;
}

function followUpTitles(rows, merged, nowTime) {
  const mergedAt = (pr) => Date.parse(pr.mergedAt);
  const byRepo = new Map();
  for (const pr of merged) {
    if (!byRepo.has(pr.repo)) byRepo.set(pr.repo, []);
    byRepo.get(pr.repo).push(pr);
  }
  const unassigned = [];
  const linked = [];
  for (const f of rows) {
    const opened = Date.parse(f.createdAt);
    if (!FIX_TITLE.test(f.title) || !(opened <= nowTime)) continue;
    const before = (byRepo.get(f.repo) || []).filter((m) => m !== f && mergedAt(m) < opened && opened - mergedAt(m) <= REWORK_HOURS * 36e5);
    if (!before.length) continue;
    const target = namedMerge(f, before);
    if (!target) {
      unassigned.push({ repo: f.repo, number: f.number, createdAt: f.createdAt, candidates: before.length });
      continue;
    }
    linked.push({ target, fix: f, hours: (opened - mergedAt(target)) / 36e5 });
  }
  return { linked, unassigned };
}

// Merges that a pull request opened within the follow-up window mentions, whatever its title says. A fix
// does not always name the merge it corrects in its title, but a mention can also be a next step or a plain
// reference, so this only says where to look and stays out of every rate. A pull request that mentions
// three or more of these merges is a roundup and says nothing about one of them. Newest merge first.
const ROUNDUP_MENTIONS = 3;
function revisitedMerges(merged, nowTime) {
  const read = merged.filter((pr) => Array.isArray(pr.mentions));
  const links = read.flatMap((pr) => pr.mentions.filter((m) => m.repo === pr.repo && m.number !== pr.number)
    .map((m) => ({ repo: pr.repo, number: pr.number, by: m.number, merged: Date.parse(pr.mergedAt), opened: Date.parse(m.at) })));
  const mentioned = new Map();
  for (const l of links) mentioned.set(prKey(l.repo, l.by), (mentioned.get(prKey(l.repo, l.by)) || 0) + 1);
  const first = new Map();
  for (const l of links) {
    const hours = (l.opened - l.merged) / 36e5;
    if (!(hours > 0 && hours <= REWORK_HOURS) || l.opened > nowTime || mentioned.get(prKey(l.repo, l.by)) >= ROUNDUP_MENTIONS) continue;
    const key = prKey(l.repo, l.number);
    if (!first.has(key) || hours < first.get(key).hours) first.set(key, { repo: l.repo, number: l.number, by: l.by, hours, merged: l.merged });
  }
  return { read: read.length, list: [...first.values()].sort((a, b) => b.merged - a.merged).map(({ merged: _, ...r }) => r) };
}

function summarizeOutcomes(prInfo, login, now) {
  const me = String(login || "").toLowerCase();
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const rows = Object.values(prInfo || {}).filter((pr) => pr?.title);
  const start = (pr) => Date.parse(pr.createdAt);
  const mergedAt = (pr) => Date.parse(pr.mergedAt);
  const size = (pr) => (pr.additions || 0) + (pr.deletions || 0);
  const mine = rows.filter((pr) => me && String(pr.author || "").toLowerCase() === me && start(pr) <= nowTime);
  const merged = mine.filter((pr) => pr.merged && mergedAt(pr) <= nowTime && mergedAt(pr) >= start(pr));
  const hours = (pr) => (mergedAt(pr) - start(pr)) / 36e5;

  const { unassigned, linked } = followUpTitles(rows, merged, nowTime);
  const hit = new Map();
  for (const { target, fix, hours } of linked) {
    const key = prKey(target.repo, target.number);
    if (!hit.has(key) || hours < hit.get(key).hours) hit.set(key, { number: fix.number, hours });
  }
  // A merge younger than the window has not had its chance to be followed, so it is left out.
  const settled = merged.filter((pr) => nowTime - mergedAt(pr) >= REWORK_HOURS * 36e5);
  const isFollowed = (pr) => hit.has(prKey(pr.repo, pr.number));
  const followed = settled.filter(isFollowed);
  const flag = (pr) => (isFollowed(pr) ? 1 : 0);
  const rateGap = (x, y) => sum(x) / x.length - sum(y) / y.length;
  // `known` limits a comparison to the merges that carry what it splits on, such as size or reviews.
  const compare = (key, aLabel, bLabel, inA, known = () => true) => {
    const a = settled.filter((pr) => known(pr) && inA(pr));
    const b = settled.filter((pr) => known(pr) && !inA(pr));
    const enough = a.length >= REWORK_MIN_GROUP && b.length >= REWORK_MIN_GROUP && followed.length >= 2;
    const can = enough && testable(a.length, b.length, a.filter(isFollowed).length + b.filter(isFollowed).length);
    return {
      key,
      a: { label: aLabel, n: a.length, followed: a.filter(isFollowed).length },
      b: { label: bLabel, n: b.length, followed: b.filter(isFollowed).length },
      p: can ? permutationP(a.map(flag), b.map(flag), rateGap) : null,
      // Big enough to report, but no split of these counts could pass a chance check.
      untestable: enough && !can,
    };
  };
  const midSize = median(settled.filter(sized).map(size));
  const midHours = median(settled.map(hours));
  const groups = [
    compare("agent", "Agent pull requests", "Other pull requests", (pr) => Boolean(agentOfPull(pr)), agentKnown),
    compare("size", "Larger half by lines", "Smaller half", (pr) => size(pr) > midSize, sized),
    compare("review", "No recorded review", "Reviewed", (pr) => !pr.reviews, reviewsKnown),
    // Only for accounts that use an AI reviewer: with none, side b is empty and the group is dropped.
    compare("ai-review", "No AI review before merging", "AI-reviewed before merging", (pr) => !aiReviewedBeforeMerge(pr), aiReviewKnown),
    // Among merges where an AI reviewer opened a thread: one left open against every one addressed.
    compare("ai-threads", "An AI review thread open now", "No AI review thread open now", (pr) => pr.aiThreads.open > 0, threadsKnown),
    // Only where check results were read, and only when some merges passed and some did not.
    compare("checks", "No passing check on the last commit", "Checks passed", (pr) => pr.checks !== "passed", (pr) => typeof pr.checks === "string"),
    compare("speed", "Faster than your median merge", "Slower or at the median", (pr) => hours(pr) < midHours),
    compare("late", "Merged midnight to 4am", "Merged at other hours", (pr) => new Date(mergedAt(pr)).getHours() < 4),
  ].filter((g) => g.a.n && g.b.n);
  // Several comparisons run on the same merges, so the bar each must clear is divided among them.
  const tested = groups.filter((g) => g.p != null).length;
  const bar = CHANCE_P / Math.max(1, tested);
  for (const g of groups) g.clear = g.p != null && g.p < bar;
  const rate = (side) => side.followed / side.n;
  const standouts = groups.filter((g) => g.clear).sort((x, y) => x.p - y.p || Math.abs(rate(y.a) - rate(y.b)) - Math.abs(rate(x.a) - rate(x.b)));
  const rework = {
    merged: merged.length,
    settled: settled.length,
    followed: followed.length,
    rate: settled.length ? followed.length / settled.length : null,
    range: wilsonInterval(followed.length, settled.length),
    unassigned,
    medianHours: median(followed.map((pr) => hit.get(prKey(pr.repo, pr.number)).hours)),
    examples: followed.slice().sort((a, b) => mergedAt(b) - mergedAt(a)).map((pr) => {
      const by = hit.get(prKey(pr.repo, pr.number));
      return { repo: pr.repo, number: pr.number, lines: sized(pr) ? size(pr) : null, agent: Boolean(agentOfPull(pr)), by: by.number, hours: by.hours };
    }),
    groups, tested, bar, standouts,
  };

  // ----- Open work -----
  // Each pull request is open from creation until it merged, closed, or now. A closed one with no
  // close time (data saved before that field was read) has no known end and is left out.
  const end = (pr) => (pr.merged ? mergedAt(pr) : pr.state === "CLOSED" ? Date.parse(pr.closedAt) : nowTime);
  const spans = mine.map((pr) => ({ pr, start: start(pr), end: end(pr) })).filter((s) => Number.isFinite(s.end) && s.end >= s.start);
  for (const s of spans) s.others = spans.filter((o) => o !== s && o.start < s.start && o.end > s.start).length;
  const timedSpans = spans.filter((s) => merged.includes(s.pr));
  const busiest = spans.reduce((best, s) => (!best || s.others > best.others ? s : best), null);
  const cut = median(timedSpans.map((s) => s.others));
  const side = (list) => ({ n: list.length, medianHours: median(list.map((s) => hours(s.pr))) });
  const quiet = timedSpans.filter((s) => s.others <= cut);
  const busy = timedSpans.filter((s) => s.others > cut);
  const first = spans.reduce((t, s) => Math.min(t, s.start), Infinity);
  const openNow = mine.filter((pr) => pr.state === "OPEN")
    .map((pr) => ({ repo: pr.repo, number: pr.number, days: (nowTime - start(pr)) / DAY_MS, draft: Boolean(pr.isDraft), agent: agentOfPull(pr) }))
    .filter((pr) => pr.days >= 0).sort((a, b) => b.days - a.days);
  const flow = {
    counted: spans.length,
    unknownEnd: mine.length - spans.length,
    typicalOthers: median(spans.map((s) => s.others)),
    peak: busiest ? { count: busiest.others + 1, at: new Date(busiest.start).toISOString().slice(0, 10) } : null,
    // Time-weighted: pull-request days open, over the days since the first one opened.
    averageOpen: Number.isFinite(first) && nowTime > first ? sum(spans.map((s) => s.end - s.start)) / (nowTime - first) : null,
    load: timedSpans.length >= CORRELATION_MIN_MERGES ? rankCorrelation(timedSpans.map((s) => s.others), timedSpans.map((s) => hours(s.pr))) : null,
    split: quiet.length && busy.length ? { cut, quiet: side(quiet), busy: side(busy) } : null,
    openNow,
  };

  // ----- The user's own baseline -----
  const mergeHours = merged.map(hours);
  const baseline = mergeHours.length >= BASELINE_MIN_MERGES ? {
    n: mergeHours.length, medianHours: median(mergeHours), p75Hours: quantile(mergeHours, 0.75), p90Hours: quantile(mergeHours, 0.9),
    medianRange: medianInterval(mergeHours),
  } : null;
  const overdueAfterHours = baseline ? Math.max(baseline.p90Hours, OVERDUE_FLOOR_HOURS) : null;
  const overdue = baseline ? openNow.filter((pr) => pr.days * 24 > overdueAfterHours) : [];
  // Among finished pull requests, did the ones that outlasted the slowest quarter of merges still merge?
  let late = null;
  if (baseline) {
    const finished = spans.filter((s) => s.pr.state !== "OPEN" || s.pr.merged);
    const lasted = (s) => (s.end - s.start) / 36e5 > baseline.p75Hours;
    const slow = finished.filter(lasted);
    const quick = finished.filter((s) => !lasted(s));
    const won = (list) => list.map((s) => (s.pr.merged ? 1 : 0));
    late = {
      afterHours: baseline.p75Hours,
      slow: { n: slow.length, merged: sum(won(slow)) },
      quick: { n: quick.length, merged: sum(won(quick)) },
      p: slow.length >= REWORK_MIN_GROUP && quick.length >= REWORK_MIN_GROUP && testable(slow.length, quick.length, sum(won(slow)) + sum(won(quick))) ? permutationP(won(slow), won(quick), rateGap) : null,
    };
  }

  // ----- How long pull requests stay open -----
  // The baseline above reads merges alone, so a pull request that is still open, or closed unmerged,
  // says nothing in it, and the slow ones are the ones most likely to be missing. Here every pull
  // request the search returned counts for as long as it was watched (see outcomeCurve). One known only
  // from the Events feed was found because something happened to it lately, which favours long-lived
  // ones, so it is left out of the curve. The search selects by opening date, so each pull request is
  // watched from its start; one opened last week has been watched a week, whatever happens to it later.
  const watchedRows = spans.filter((s) => s.pr.source !== "events").map((s) => {
    const outcome = merged.includes(s.pr) ? "merged" : s.pr.state === "CLOSED" && s.end <= nowTime ? "closed" : "open";
    return [(Math.min(s.end, nowTime) - s.start) / 36e5, outcome];
  });
  const countOf = (outcome) => watchedRows.filter((r) => r[1] === outcome).length;
  let lifetime = null;
  if (watchedRows.length >= LIFETIME_MIN && countOf("merged") >= BASELINE_MIN_MERGES) {
    const curve = outcomeCurve(watchedRows);
    // The age by which half of what you open has merged. Null when the curve does not get there while
    // enough pull requests are still being watched; never the merges-only median in its place.
    const half = curve.steps.find((s) => s.merged >= 0.5 - RATIO_EPSILON);
    lifetime = {
      n: watchedRows.length, merged: countOf("merged"), closed: countOf("closed"), open: countOf("open"),
      horizonHours: curve.hours[curve.hours.length - 1],
      // The last age at which one finished while enough were still being watched: "merged later" stops here.
      reachHours: curve.steps.filter((s) => s.watched >= LIFETIME_MIN_WATCHED).pop()?.hours ?? null,
      medianHours: half && half.watched >= LIFETIME_MIN_WATCHED ? half.hours : null,
      // The median of the merges in this same set, to set beside it: the baseline also counts merges
      // known only from the Events feed, so a gap from it could come from which pull requests are counted.
      mergedMedianHours: median(watchedRows.filter((r) => r[1] === "merged").map((r) => r[0])),
      // The curve read at fixed ages, as far as enough pull requests were watched.
      ages: LIFETIME_AGES.filter((hours) => watchedPast(curve, hours) >= LIFETIME_MIN_WATCHED).map((hours) => {
        const s = curveAt(curve, hours);
        return { hours, label: LIFETIME_AGE_LABELS[hours], merged: s.merged, closed: s.closed, open: s.open, watched: watchedPast(curve, hours), later: mergesLater(curve, hours) };
      }),
      curve,
    };
    for (const pr of openNow) pr.later = mergesLater(curve, pr.days * 24);
  }

  // ----- Working and waiting -----
  // Time to merge, split at the last commit: open to last commit is work still landing, last commit to
  // merge is finished work waiting. A last commit made before the pull request opened counts as no
  // work time, since the work was done first. Only merges with a read commit time are counted.
  const lastCommit = (pr) => Date.parse(pr.lastCommitAt);
  const timedSplit = timedSpans.filter((s) => Number.isFinite(lastCommit(s.pr)));
  const parts = timedSplit.map((s) => {
    const done = Math.min(Math.max(lastCommit(s.pr), s.start), mergedAt(s.pr));
    return { s, working: (done - s.start) / 36e5, waiting: (mergedAt(s.pr) - done) / 36e5 };
  });
  const totalHours = sum(parts.map((x) => x.working + x.waiting));
  const split = parts.length >= SPLIT_MIN_MERGES ? {
    n: parts.length,
    missing: merged.length - parts.length,
    workingHours: median(parts.map((x) => x.working)),
    waitingHours: median(parts.map((x) => x.waiting)),
    // Time-weighted: of all the hours these pull requests were open, the share after the last commit.
    // Long pull requests weigh most, which is the point: it says where the time went.
    waitingShare: totalHours > 0 ? sum(parts.map((x) => x.waiting)) / totalHours : null,
    totalWaiting: sum(parts.map((x) => x.waiting)),
    totalHours,
    // The merges that sat longest after their last commit.
    idle: parts.slice().sort((a, b) => b.waiting - a.waiting).slice(0, 3)
      .map((x) => ({ repo: x.s.pr.repo, number: x.s.pr.number, waiting: x.waiting, working: x.working })),
    // Whether open work tracks the waiting part, which is what the open-work finding predicts.
    waitingLoad: parts.length >= CORRELATION_MIN_MERGES ? rankCorrelation(parts.map((x) => x.s.others), parts.map((x) => x.waiting)) : null,
  } : null;
  const commits = { asked: merged.length, read: parts.length };

  const revisited = revisitedMerges(merged, nowTime);
  // A merge a fix title already named is counted above, not listed twice.
  revisited.list = revisited.list.filter((r) => !hit.has(prKey(r.repo, r.number)));

  return { authored: mine.length, merged: merged.length, rework, revisited, flow, baseline, overdueAfterHours, overdue, late, lifetime, split, commits };
}

// ---------- Weekly snapshots ----------
// A handful of outcome numbers, saved once a week in saved history, so a change in how you work can be
// read against what came before. Each number covers the same rolling window as the summaries, so
// neighbouring weeks share most of their pull requests and a real change shows up over several weeks.
const SNAPSHOT_METRICS = [
  { key: "medianMergeHours", label: "Median time to merge", format: (v) => durationLabel(v), better: "lower" },
  { key: "namedFixRate", label: "Merges named in fix titles", format: (v) => share(v), better: "lower" },
  { key: "averageOpen", label: "Open at once, on average", format: (v) => formatCount(Math.round(v * 10) / 10), better: "lower" },
  { key: "waitingShare", label: "Open hours after the last commit", format: (v) => share(v), better: "lower" },
  { key: "merged", label: "Merges in the window", format: (v) => String(v), better: "" },
];
const SNAPSHOT_GAP_WEEKS = 4;

// The numbers to save this week, each only once it has the minimum sample its finding uses.
function snapshotOf(outcomes) {
  if (!outcomes) return null;
  const r = outcomes.rework;
  return {
    merged: outcomes.merged,
    medianMergeHours: outcomes.baseline ? outcomes.baseline.medianHours : null,
    namedFixRate: r.settled >= REWORK_MIN_SETTLED ? r.rate : null,
    averageOpen: outcomes.flow.averageOpen,
    waitingShare: outcomes.split ? outcomes.split.waitingShare : null,
  };
}

// Saved weeks, oldest first, with each number's first value, its value about four weeks back, and now.
function summarizeSnapshots(saved, current, week) {
  const weeks = Object.entries(saved || {}).filter(([w, v]) => DAY_KEY.test(w) && v && typeof v === "object")
    .map(([w, v]) => ({ week: w, values: v }));
  if (current && DAY_KEY.test(week || "")) {
    const i = weeks.findIndex((w) => w.week === week);
    if (i >= 0) weeks.splice(i, 1);
    weeks.push({ week, values: current });
  }
  weeks.sort((a, b) => a.week.localeCompare(b.week));
  const rows = SNAPSHOT_METRICS.map((m) => {
    const points = weeks.filter((w) => Number.isFinite(w.values[m.key])).map((w) => ({ week: w.week, value: w.values[m.key] }));
    if (points.length < 2) return { ...m, points, first: null, back: null, latest: points[0] || null };
    const latest = points[points.length - 1];
    const cutoff = new Date(Date.parse(latest.week) - SNAPSHOT_GAP_WEEKS * 7 * DAY_MS).toISOString().slice(0, 10);
    const back = points.filter((p) => p.week <= cutoff).pop() || null;
    return { ...m, points, first: points[0], back, latest };
  });
  return { weeks: weeks.length, first: weeks[0]?.week || null, latest: weeks[weeks.length - 1]?.week || null, rows };
}
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

// ---------- Agent work ----------
// The account read as the operator of coding agents: how much merged work came from agents and
// whether that share is changing, which agent's pull requests merged and held up, whether anyone besides
// the operator reviews, how often an AI reviewer read a change before it merged, how many agent pull
// requests ran at once, and how long finished agent work waited for the operator. It counts the pull
// requests the user opened, as the outcomes do, and only those with a branch name or a commit read to
// tell by: public search returns neither, so there a pull request is neither agent nor not unless the
// public Events feed named its branch. It also reads the checks on each last commit: what merged behind
// a passing check, what each open agent pull request waits on, and which step of the agent pipeline
// loses the most.
const AGENT_MIN_MERGES = 3;     // agent merges before the account reads as running agents
const AGENT_MIN_FINISHED = 4;   // finished agent pull requests before a merge-rate finding
const AGENT_CLOSED_SHARE = 0.3; // and the share closed without merging that makes one
const SOLO_HUMAN_SHARE = 0.1;   // the most merges another person reviewed, for working alone
const AGENT_WAIT_MIN = 4;       // agent merges with a last-commit time before the operator's wait is read
const AGENT_FANOUT = 3;         // agent pull requests open at once before the peak is a finding
const TREND_MIN_HALF = 6;       // merges in each half of the window before agent share is compared
const AGENT_VERSUS_GAP = 0.2;   // fix-rate gap between two agents worth a finding without a passed check
const AGENT_QUEUE_MIN = 2;      // open agent pull requests that are ready or failing before the queue is a finding
const CHECK_MIN = 3;            // merges with a readable check result before a check finding
const CHECK_GAP_SHARE = 0.5;    // and the share merged without a passing check that makes one
const AS_OPENED_SLACK_MS = 60e3; // a last commit this soon after opening still counts as part of opening
const THREAD_MIN_MERGES = 5;     // merges with an AI review thread before thread outcomes are a finding
const THREAD_MIN = 10;          // and AI review threads across them
const THREAD_OPEN_SHARE = 0.3;  // the share left open that makes a suggestion without outcomes behind it
const PREFIX_HINT_MIN = 3;      // pull requests under one unlisted branch prefix before it is pointed out
const PREFIX_HINT_SHARE = 0.2;  // and the share of your pull requests they make up
// Branch prefixes people use for their own work, which are never pointed out as a possible agent's.
const HUMAN_PREFIXES = new Set(["feature", "features", "feat", "fix", "fixes", "bugfix", "hotfix", "bug", "chore", "docs", "doc", "release", "releases",
  "refactor", "test", "tests", "ci", "build", "perf", "style", "revert", "wip", "dev", "develop", "deps", "dep", "dependabot", "renovate", "task", "issue",
  "issues", "spike", "experiment", "exp", "user", "users", "topic", "patch", "merge", "sync", "backport", "main", "master", "staging", "prod", "pr"]);

// The smallest p a permutation check on two groups of 0/1 flags can return, from the exact distribution:
// nA and nB flags, k of them 1. A check whose best case cannot clear 5% would only tighten the page's
// shared bar, so such a check is described without a p value and kept out of the budget.
function bestRateP(nA, nB, k) {
  const N = nA + nB;
  if (!nA || !nB || k <= 0 || k >= N) return 1;
  const logC = (n, r) => { let v = 0; for (let i = 1; i <= r; i += 1) v += Math.log((n - r + i) / i); return v; };
  const rows = [];
  for (let x = Math.max(0, k - nB); x <= Math.min(k, nA); x += 1) {
    rows.push({ gap: Math.abs(x / nA - (k - x) / nB), prob: Math.exp(logC(nA, x) + logC(nB, k - x) - logC(N, k)) });
  }
  const widest = Math.max(...rows.map((r) => r.gap));
  return sum(rows.filter((r) => r.gap >= widest - RATIO_EPSILON).map((r) => r.prob));
}
const testable = (nA, nB, k) => bestRateP(nA, nB, k) < CHANCE_P;

function reviewEvidence(pr, me, through = Infinity) {
  const reviews = pr.reviewList || [];
  const incomplete = !reviewsKnown(pr) || reviews.length !== pr.reviews ||
    reviews.some((r) => !r.login || !validTime(r.at) || Date.parse(r.at) < Date.parse(pr.createdAt));
  const others = reviews.filter((r) => r.login && r.login.toLowerCase() !== me && validTime(r.at) && Date.parse(r.at) <= through)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const verdict = others.find((r) => !r.bot && (r.state === "approved" || r.state === "changes_requested"));
  return {
    incomplete,
    reviewed: !incomplete && others.length > 0,
    request: verdict?.state === "changes_requested" ? verdict : null,
    afterReview: !incomplete && others.length && validTime(pr.lastCommitAt)
      ? Date.parse(pr.lastCommitAt) > Date.parse(others[0].at) : null,
    openThreads: pr.aiThreads?.open ?? null,
    conflict: pr.blockers?.conflict ?? null,
    needsApproval: pr.blockers?.decision === "review_required",
  };
}
// What a pull request whose checks passed waits on, most pressing first, and the step for each. The
// agent queue sorts by it. The last reason sends you to GitHub, which can hold a merge back for a rule
// that is not read here.
const PASSED_STEPS = {
  "merge-conflict": "Resolve the merge conflict",
  "changes-requested": "Read the requested changes",
  "open-ai-threads": "Read the open AI threads",
  "commit-after-review": "Check the commit after the last review",
  "approval-required": "Get the approving review its branch requires",
  "review-or-merge-check": "Check reviews and merge requirements",
};
const passedReason = (r) => (r.conflict ? "merge-conflict" : r.request && !r.incomplete ? "changes-requested" : r.openThreads ? "open-ai-threads"
  : r.afterReview ? "commit-after-review" : r.needsApproval ? "approval-required" : "review-or-merge-check");

function summarizeAgentOps(prInfo, login, now, outcomes, setup = null) {
  const me = String(login || "").toLowerCase();
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const mine = Object.values(prInfo || {}).filter((pr) => pr?.title && me && String(pr.author || "").toLowerCase() === me && Date.parse(pr.createdAt) <= nowTime);
  const known = mine.filter(agentKnown);
  const agentOfPr = agentOfPull;
  const start = (pr) => Date.parse(pr.createdAt);
  const mergedAt = (pr) => Date.parse(pr.mergedAt);
  const isMerged = (pr) => Boolean(pr.merged) && mergedAt(pr) <= nowTime && mergedAt(pr) >= start(pr);
  const isClosed = (pr) => !pr.merged && pr.state === "CLOSED";
  // The same follow-ups the outcomes counted, so the two never disagree about a merge.
  const followedKeys = new Set((outcomes?.rework.examples || []).map((e) => prKey(e.repo, e.number)));
  const settled = (pr) => isMerged(pr) && nowTime - mergedAt(pr) >= REWORK_HOURS * 36e5;
  const fixFlag = (pr) => (followedKeys.has(prKey(pr.repo, pr.number)) ? 1 : 0);
  // Merged as first opened: the last commit was in by the time the pull request opened.
  const asOpened = (pr) => Date.parse(pr.lastCommitAt) <= start(pr) + AS_OPENED_SLACK_MS;
  const checked = (pr) => typeof pr.checks === "string";
  const row = (name, list) => {
    const merged = list.filter(isMerged);
    const aiKnown = merged.filter(aiReviewKnown);
    const done = list.filter(settled);
    const timed = merged.filter((pr) => validTime(pr.lastCommitAt));
    const withChecks = merged.filter(checked);
    return {
      name, opened: list.length, merged: merged.length, closed: list.filter(isClosed).length, open: list.filter((pr) => pr.state === "OPEN").length,
      medianHours: median(merged.map((pr) => (mergedAt(pr) - start(pr)) / 36e5)),
      medianLines: median(merged.filter(sized).map((pr) => pr.additions + pr.deletions)),
      settled: done.length, followed: outcomes ? sum(done.map(fixFlag)) : null,
      aiKnown: aiKnown.length, aiReviewed: aiKnown.filter(aiReviewedBeforeMerge).length,
      commitsKnown: timed.length, asOpened: timed.filter(asOpened).length,
      checksKnown: withChecks.length, checksPassed: withChecks.filter((pr) => pr.checks === "passed").length,
    };
  };

  const groups = new Map();
  for (const pr of known) {
    const name = agentOfPr(pr);
    if (!name) continue;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(pr);
  }
  const agents = [...groups].map(([name, list]) => row(name, list))
    .sort((a, b) => b.opened - a.opened || a.name.localeCompare(b.name));
  const agentPrs = known.filter(agentOfPr);
  const ownPrs = known.filter((pr) => !agentOfPr(pr));
  const total = row("Agent pull requests", agentPrs);
  const own = row("Your own branches", ownPrs);
  const mergedKnown = known.filter(isMerged).sort((a, b) => mergedAt(a) - mergedAt(b));
  // How the agent pull requests were recognised: by branch prefix, or only by a commit an agent authored.
  const byCommit = agentPrs.filter((pr) => !agentFromBranch(pr.headRef)).length;
  const attribution = { branch: agentPrs.length - byCommit, commit: byCommit, commitsRead: known.filter((pr) => typeof pr.commitAgent === "string").length };

  // A branch prefix that carries a good share of the user's own pull requests and is not a common
  // convention may be an agent's under a name this app does not know. It is pointed out, never assumed.
  const prefixCounts = new Map();
  for (const pr of ownPrs) {
    const m = /^([a-z0-9][a-z0-9._-]{0,28})\//i.exec(String(pr.headRef || ""));
    const word = m ? m[1].toLowerCase() : "";
    if (!word || word === me || HUMAN_PREFIXES.has(word)) continue;
    prefixCounts.set(word, (prefixCounts.get(word) || 0) + 1);
  }
  const prefixHints = [...prefixCounts].filter(([, n]) => n >= PREFIX_HINT_MIN && n / known.length >= PREFIX_HINT_SHARE - RATIO_EPSILON)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 2).map(([word, count]) => ({ prefix: `${word}/`, count }));

  // Whether agents took on more or less of the merged work: the earlier half of the window's merges
  // against the later half, with the middle merge of an odd count left out.
  let trend = null;
  const half = Math.floor(mergedKnown.length / 2);
  // Only for accounts that run agents, and not when every merge is the same kind, which has no share to move.
  const kinds = mergedKnown.slice(0, half).concat(mergedKnown.slice(-half)).filter((pr) => agentOfPr(pr)).length;
  if (half >= TREND_MIN_HALF && total.merged >= AGENT_MIN_MERGES && kinds > 0 && kinds < half * 2) {
    const flags = mergedKnown.map((pr) => (agentOfPr(pr) ? 1 : 0));
    const earlier = flags.slice(0, half);
    const later = flags.slice(-half);
    trend = {
      split: new Date(mergedAt(mergedKnown[mergedKnown.length - half])).toISOString().slice(0, 10),
      earlier: { n: half, agent: sum(earlier) }, later: { n: half, agent: sum(later) },
      // Null when even the widest possible change could not clear 5%.
      p: testable(half, half, kinds) ? permutationP(later, earlier, (x, y) => sum(x) / x.length - sum(y) / y.length) : null,
    };
  }

  // Working alone: almost no merge had a review from another person. A list cut at 10 reviews with no
  // person in it is unknown, since a person could be past the cut.
  const reviewKnown = mergedKnown.filter((pr) => Array.isArray(pr.reviewList) && reviewsKnown(pr));
  const byPerson = (pr) => pr.reviewList.some((r) => !r.bot && r.login && r.login.toLowerCase() !== me);
  const personKnown = reviewKnown.filter((pr) => byPerson(pr) || pr.reviews <= pr.reviewList.length);
  const withPerson = personKnown.filter(byPerson).length;
  const aiKnown = mergedKnown.filter(aiReviewKnown);
  const reviewers = new Map();
  for (const pr of aiKnown) {
    for (const name of new Set(pr.reviewList.filter((r) => Date.parse(r.at) <= mergedAt(pr)).map(aiReviewerOf).filter(Boolean))) {
      reviewers.set(name, (reviewers.get(name) || 0) + 1);
    }
  }
  const solo = {
    known: personKnown.length, withPerson,
    solo: personKnown.length >= AGENT_MIN_MERGES && withPerson / personKnown.length <= SOLO_HUMAN_SHARE + RATIO_EPSILON,
    selfMerged: mergedKnown.filter((pr) => String(pr.mergedBy || "").toLowerCase() === me).length,
  };
  const tally = (list) => [...list.reduce((m, pr) => m.set(pr.repo, (m.get(pr.repo) || 0) + 1), new Map())]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const ai = {
    known: aiKnown.length, reviewed: aiKnown.filter(aiReviewedBeforeMerge).length,
    reviewers: [...reviewers].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    // Repositories where merges went in with no AI review, most first.
    gaps: tally(aiKnown.filter((pr) => !aiReviewedBeforeMerge(pr))),
  };

  // What the checks on each merge's last commit say now. A check that was still running at the merge can
  // have finished since, so "failed" means the last commit shows a failure, not that it showed one then.
  const withChecks = mergedKnown.filter(checked);
  const state = (list, value) => list.filter((pr) => pr.checks === value);
  const checks = {
    known: withChecks.length, unread: mergedKnown.length - withChecks.length,
    passed: state(withChecks, "passed").length, failed: state(withChecks, "failed").length,
    pending: state(withChecks, "pending").length, none: state(withChecks, "none").length,
    // Repositories where merges went in with no check at all, and those whose last commit shows a failure.
    gaps: tally(state(withChecks, "none")),
    // Include unread results here only to locate settings to inspect. They never count as failures.
    toVerify: tally(mergedKnown.filter((pr) => pr.checks !== "passed")).map(([repo]) => repo),
    failedList: state(withChecks, "failed").sort((a, b) => mergedAt(b) - mergedAt(a)).map((pr) => ({ repo: pr.repo, number: pr.number, agent: agentOfPr(pr) })),
    // Repositories where no check result could be read on any merge: no check runs there, or the token cannot read them.
    unreadRepos: tally(mergedKnown.filter((pr) => !checked(pr) && pr.checksBlank)),
  };
  // The gate a solo operator can put in front of a merge: a passing check, or an AI review. Counted over
  // merges whose check result was read, and known when one of the two was seen or neither could be missed.
  const gated = (pr) => pr.checks === "passed" || aiReviewedBeforeMerge(pr);
  const gateKnown = withChecks.filter((pr) => gated(pr) || aiReviewKnown(pr));
  const gate = {
    known: gateKnown.length, covered: gateKnown.filter(gated).length,
    gaps: tally(gateKnown.filter((pr) => !gated(pr))),
  };

  // Fan-out: the most agent pull requests open at one moment, from a sweep over opens and closes.
  const spans = agentPrs.map((pr) => ({ start: start(pr), end: isMerged(pr) ? mergedAt(pr) : isClosed(pr) ? Date.parse(pr.closedAt) : nowTime }))
    .filter((s) => Number.isFinite(s.end) && s.end >= s.start);
  const marks = spans.flatMap((s) => [[s.start, 1], [s.end, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let peak = null;
  for (const [t, d] of marks) {
    open += d;
    if (!peak || open > peak.count) peak = { count: open, at: new Date(t).toISOString().slice(0, 10) };
  }

  // The operator's part of time to merge: from an agent's last commit to the merge, which is review and
  // merge time once the agent stopped. Your own branches are read the same way for contrast.
  const waits = (list) => list.filter((pr) => isMerged(pr) && validTime(pr.lastCommitAt)).map((pr) => {
    const done = Math.min(Math.max(Date.parse(pr.lastCommitAt), start(pr)), mergedAt(pr));
    return { repo: pr.repo, number: pr.number, agent: agentOfPr(pr), hours: (mergedAt(pr) - done) / 36e5 };
  });
  const agentWaits = waits(agentPrs);
  const ownWaits = waits(ownPrs);
  const wait = agentWaits.length >= AGENT_WAIT_MIN ? {
    n: agentWaits.length, medianHours: median(agentWaits.map((w) => w.hours)),
    p75Hours: quantile(agentWaits.map((w) => w.hours), 0.75),
    own: ownWaits.length >= AGENT_WAIT_MIN ? { n: ownWaits.length, medianHours: median(ownWaits.map((w) => w.hours)) } : null,
    longest: agentWaits.slice().sort((a, b) => b.hours - a.hours).slice(0, 3),
  } : null;

  const openAgent = agentPrs.filter((pr) => pr.state === "OPEN").sort((a, b) => start(a) - start(b));
  const checkGroup = (pr) => (pr.checks === "failed" ? "failing" : pr.isDraft ? "draft" : pr.checks === "passed" ? "passed"
    : pr.checks === "pending" ? "running" : pr.checks === "none" ? "unchecked" : "unknown");
  const queue = { open: openAgent.length, unread: openAgent.filter((pr) => !checked(pr)).length,
    passed: [], failing: [], running: [], draft: [], unchecked: [], unknown: [] };
  for (const pr of openAgent) {
    queue[checkGroup(pr)].push({ repo: pr.repo, number: pr.number, agent: agentOfPr(pr), days: (nowTime - start(pr)) / DAY_MS,
      draft: Boolean(pr.isDraft), review: reviewEvidence(pr, me), blockers: pr.blockers || null });
  }
  const priority = Object.keys(PASSED_STEPS);
  queue.passed.sort((a, b) => priority.indexOf(passedReason(a.review)) - priority.indexOf(passedReason(b.review)));

  // The two agents with the most settled merges, compared on follow-up fixes once each has enough.
  let versus = null;
  const ranked = agents.filter((a) => a.settled >= REWORK_MIN_GROUP).sort((a, b) => b.settled - a.settled || a.name.localeCompare(b.name));
  if (outcomes && ranked.length >= 2 && ranked[0].followed + ranked[1].followed >= 2) {
    const [x, y] = ranked;
    const done = (name) => agentPrs.filter((pr) => agentOfPr(pr) === name && settled(pr));
    const flags = (name) => done(name).map(fixFlag);
    const fixed = (name) => done(name).filter(fixFlag).sort((u, v) => mergedAt(v) - mergedAt(u)).map((pr) => ({ repo: pr.repo, number: pr.number }));
    versus = {
      a: { name: x.name, n: x.settled, followed: x.followed, fixed: fixed(x.name) }, b: { name: y.name, n: y.settled, followed: y.followed, fixed: fixed(y.name) },
      p: testable(x.settled, y.settled, x.followed + y.followed)
        ? permutationP(flags(x.name), flags(y.name), (u, v) => sum(u) / u.length - sum(v) / v.length) : null,
    };
  }

  // The agent pipeline in one read: of the agent pull requests that finished, how many merged, merged as
  // first opened, merged behind a passing check, and held up afterwards. Each step has its own count,
  // since each needs different data. `leak` names the step furthest past the line its own finding uses,
  // which is where the operator loses the most, or null when no step is past its line.
  const finished = total.merged + total.closed;
  const stages = [
    { key: "merged", label: "Finished and merged", n: total.merged, of: finished },
    { key: "asOpened", label: "Merged with no commit after opening", n: total.asOpened, of: total.commitsKnown },
    { key: "checked", label: "Merges showing passing checks", n: total.checksPassed, of: total.checksKnown },
    { key: "held", label: "Settled without a named fix", n: total.followed == null ? 0 : total.settled - total.followed, of: total.followed == null ? 0 : total.settled },
  ];
  const leaks = [];
  if (finished >= AGENT_MIN_FINISHED) leaks.push({ key: "closed", score: (total.closed / finished) / AGENT_CLOSED_SHARE });
  if (total.followed != null && total.settled >= REWORK_MIN_SETTLED && total.followed >= 2) leaks.push({ key: "fixes", score: (total.followed / total.settled) / REWORK_RATE });
  if (total.checksKnown >= CHECK_MIN) leaks.push({ key: "checks", score: (1 - total.checksPassed / total.checksKnown) / CHECK_GAP_SHARE });
  if (wait) leaks.push({ key: "wait", score: wait.medianHours / SUGGEST_REVIEW_WAIT_HOURS });
  const worst = leaks.filter((l) => l.score >= 1 - RATIO_EPSILON).sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))[0] || null;
  const pipeline = { stages, finished, leak: worst ? worst.key : null, judged: leaks.map((l) => l.key) };
  // The agent merges that took the most commits, among those with a commit after opening.
  const roundsList = agentPrs.filter((pr) => isMerged(pr) && validTime(pr.lastCommitAt) && !asOpened(pr))
    .sort((a, b) => (b.commitCount || 0) - (a.commitCount || 0) || mergedAt(b) - mergedAt(a)).slice(0, 3)
    .map((pr) => ({ repo: pr.repo, number: pr.number, agent: agentOfPr(pr), commits: Number.isInteger(pr.commitCount) ? pr.commitCount : null }));

  // What became of the threads AI reviewers opened on your merges, agent or not. Read with the commit read,
  // so null when no thread list loaded.
  const threadRead = mine.filter((pr) => isMerged(pr) && pr.aiThreads);
  const threaded = threadRead.filter((pr) => pr.aiThreads.n > 0);
  const sumThreads = (k) => threaded.reduce((n, pr) => n + pr.aiThreads[k], 0);
  const threadBy = new Map();
  for (const pr of threaded) for (const [name, k] of Object.entries(pr.aiThreads.by)) threadBy.set(name, (threadBy.get(name) || 0) + k);
  const threads = threadRead.length ? {
    read: threadRead.length, merges: threaded.length,
    n: sumThreads("n"), outdated: sumThreads("outdated"), resolved: sumThreads("resolved"), open: sumThreads("open"),
    reviewers: [...threadBy].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    capped: threaded.filter((pr) => pr.aiThreads.capped).length,
    withOpen: threaded.filter((pr) => pr.aiThreads.open > 0).length,
    openList: threaded.filter((pr) => pr.aiThreads.open > 0).sort((a, b) => b.aiThreads.open - a.aiThreads.open || mergedAt(b) - mergedAt(a)).slice(0, 3)
      .map((pr) => ({ repo: pr.repo, number: pr.number, agent: agentOfPr(pr), open: pr.aiThreads.open, n: pr.aiThreads.n })),
  } : null;

  // Each repository's setup beside the agent merges that went in there. A repository that was not asked
  // about, or did not load, keeps read: false and null facts.
  const setupRows = setup ? tally(agentPrs.filter(isMerged)).map(([repo, merges]) => {
    const here = agentPrs.filter((pr) => isMerged(pr) && pr.repo === repo && checked(pr));
    const facts = setup[repo] || null;
    return { repo, merges, checked: here.length, unpassed: here.filter((pr) => pr.checks !== "passed").length,
      read: Boolean(facts), autoMerge: facts?.autoMerge ?? null, requiredCheck: facts?.requiredCheck ?? null,
      copilotReview: facts?.copilotReview ?? null, instructions: facts?.instructions ?? null };
  }) : null;

  return {
    threads,
    setup: setupRows && { rows: setupRows, read: setupRows.filter((r) => r.read).length },
    opened: mine.length, branchKnown: known.length, branchUnknown: mine.length - known.length,
    merged: mergedKnown.length, operator: total.merged >= AGENT_MIN_MERGES,
    share: mergedKnown.length ? total.merged / mergedKnown.length : null,
    agents, total, own, trend, solo, ai, checks, gate, wait, versus, queue, pipeline, roundsList, attribution, prefixHints,
    peak: peak && peak.count > 0 ? peak : null,
    openNow: openAgent.length,
    closedList: agentPrs.filter(isClosed).sort((a, b) => String(b.closedAt || "").localeCompare(String(a.closedAt || "")))
      .map((pr) => ({ repo: pr.repo, number: pr.number, agent: agentOfPr(pr) })),
  };
}

// Review partners: who reviews the user's pull requests and whose pull requests the user reviews.
// Both directions use the same window. Each person's first review is timed from the request to them when
// one came before it, else from when the pull request was ready for review, else from creation
// to that person's first review, not from the review request, which needs the timeline API.
const COLLAB_MIN_SIDE = 8;      // reviews on the busier side before a balance finding
const COLLAB_RATIO = 3;         // how lopsided the balance must be
const COLLAB_PAIR_MIN = 3;      // pull requests in each direction before a pair finding
const COLLAB_PAIR_HOURS = 24;   // and the median gap between directions
const COLLAB = "Review partners";
// `complete` says both searches loaded without a cap. Without it, a balance comparison
// would read a missing or truncated side as the user giving or getting fewer reviews.
function summarizeCollaboration(prInfo, reviewed, login, { complete = false } = {}) {
  const me = String(login || "").toLowerCase();
  const people = new Map();
  const person = (name) => {
    const key = name.toLowerCase();
    if (!people.has(key)) people.set(key, { login: name, inHours: [], outHours: [], in: 0, out: 0 });
    return people.get(key);
  };
  const hoursFrom = (start, at) => {
    const h = (Date.parse(at) - Date.parse(start)) / 36e5;
    return Number.isFinite(h) && h >= 0 ? h : null;
  };

  // Inbound: each human reviewer once per pull request the user authored, timed by their first review.
  let received = 0;
  let truncated = 0;
  const inClocks = clockCounts();
  const outClocks = clockCounts();
  const authored = Object.values(prInfo || {}).filter((pr) => pr?.title && Array.isArray(pr.reviewList) &&
    me && String(pr.author || "").toLowerCase() === me);
  for (const pr of authored) {
    if (pr.reviews > pr.reviewList.length) truncated += 1;
    const first = new Map();
    for (const r of pr.reviewList) {
      const name = r.login && r.login.toLowerCase();
      if (!name || r.bot || name === me) continue;
      const t = Date.parse(r.at);
      if (!first.has(name) || (Number.isFinite(t) && t < Date.parse(first.get(name).at))) first.set(name, r);
    }
    for (const r of first.values()) {
      const p = person(r.login);
      p.in += 1;
      received += 1;
      const clock = reviewClock(pr, r.at, r.login);
      const h = hoursFrom(clock.start, r.at);
      if (h != null) {
        p.inHours.push(h);
        inClocks[clock.from] += 1;
      }
    }
  }

  // Outbound: pull requests by other humans that the user reviewed, timed by the user's first review.
  let given = 0;
  let botAuthored = 0;
  let unmatched = 0;
  for (const pr of Object.values(reviewed || {})) {
    const author = String(pr?.author || "");
    if (!pr?.title || !author || author.toLowerCase() === me) continue;
    if (pr.authorBot) { botAuthored += 1; continue; }
    const p = person(author);
    p.out += 1;
    given += 1;
    // Timed from when you were asked, where a request to you came before your review.
    const clock = pr.myFirstReviewAt ? reviewClock(pr, pr.myFirstReviewAt, login) : null;
    const h = clock ? hoursFrom(clock.start, pr.myFirstReviewAt) : null;
    if (h != null) {
      p.outHours.push(h);
      outClocks[clock.from] += 1;
    } else unmatched += 1;
  }

  // Your own speed on other people's pull requests, across everyone.
  const outAll = [...people.values()].flatMap((p) => p.outHours);
  const rows = [...people.values()].map((p) => ({
    login: p.login, in: p.in, out: p.out,
    inMedianHours: median(p.inHours), outMedianHours: median(p.outHours),
    inTimed: p.inHours.length, outTimed: p.outHours.length,
    kind: p.in && p.out ? "mutual" : p.in ? "reviews-you" : "you-review",
  })).sort((a, b) => (b.in + b.out) - (a.in + a.out) || a.login.localeCompare(b.login));

  const findings = [];
  const add = (tone, title, detail) => findings.push({ tone, source: COLLAB, title, detail });
  const busier = Math.max(given, received);
  if (complete && busier >= COLLAB_MIN_SIDE && busier >= COLLAB_RATIO * Math.max(1, Math.min(given, received))) {
    if (given > received) add("info", "You review much more than you are reviewed",
      `You reviewed ${plural(given, "pull request")} by others and received ${plural(received, "human review")} on your own in the same window.`);
    else add("info", "Others review you much more than you review them",
      `Your pull requests received ${plural(received, "human review")} and you reviewed ${plural(given, "pull request")} by others in the same window.`);
  }
  for (const r of rows) {
    if (r.kind !== "mutual" || r.inTimed < COLLAB_PAIR_MIN || r.outTimed < COLLAB_PAIR_MIN) continue;
    const gap = r.outMedianHours - r.inMedianHours;
    if (Math.abs(gap) < COLLAB_PAIR_HOURS) continue;
    const faster = gap < 0;
    add("info", faster ? `You answer ${r.login} faster than they answer you` : `${r.login} answers you faster than you answer them`,
      `Median first review: yours on their pull requests ${durationLabel(r.outMedianHours)}, theirs on yours ${durationLabel(r.inMedianHours)}, across ${r.outTimed} and ${r.inTimed} pull requests.`);
    if (findings.length >= 3) break;
  }

  return {
    authored: authored.length, reviewedCount: Object.keys(reviewed || {}).length,
    received, given, botAuthored, unmatched, truncated, complete, inClocks, outClocks,
    outTimed: outAll.length, outMedianHours: median(outAll), outP75Hours: outAll.length >= 4 ? quantile(outAll, 0.75) : null,
    people: rows, mutual: rows.filter((r) => r.kind === "mutual").length, findings,
  };
}

const CORRELATION_MIN_RHO = 0.3;
// One sentence on a rank correlation between size and time to merge.
function correlationText(c, clear) {
  if (!c) return "";
  const strength = Math.abs(c.rho) < 0.1 ? "no" : Math.abs(c.rho) < CORRELATION_MIN_RHO ? "a weak" : Math.abs(c.rho) < 0.6 ? "a moderate" : "a strong";
  const direction = Math.abs(c.rho) < 0.1 ? "" : c.rho > 0 ? " positive" : " negative";
  return ` Across all ${plural(c.n, "timed merge")}, size and time to merge show ${strength}${direction} rank correlation (ρ ${c.rho.toFixed(2)}).${chanceNote(c.p, "Random pairings of the same sizes and times", "a correlation this strong", clear)}`;
}

// ---------- One chance budget for the page ----------
// Every chance check on the page runs at once, so with no real effect anywhere, ten checks at 5% each
// would still call one "beyond chance" about two times in five. Holm's step-down method keeps that
// risk at 5% for the page as a whole: sort the p values, hold the smallest to 5% divided by the number
// of checks, the next to 5% divided by one fewer, and stop at the first that fails.
function chanceBudget({ prs, outcomes, trajectory, agents } = {}) {
  const tests = [];
  const add = (key, label, p) => { if (Number.isFinite(p)) tests.push({ key, label, p }); };
  add("agent-trend", "Agent share of merges, earlier against later in the window", agents?.trend?.p);
  add("agent-versus", agents?.versus ? `Follow-up fixes: ${agents.versus.a.name} against ${agents.versus.b.name}` : "", agents?.versus?.p);
  add("agent-gap", "Agent merge times against other merges", prs?.agentGapP);
  add("agent-review", "Agent merges without review against other merges", prs?.agentReviewP);
  add("size-time", "Size against time to merge", prs?.sizeVsTime?.p);
  add("shift", "The clearest shift in weekly output", trajectory?.shift?.big ? trajectory.shift.p : null);
  add("open-work", "Open work against time to merge", outcomes?.flow?.load?.p);
  add("late", "Whether slow pull requests still merged", outcomes?.late?.p);
  add("waiting", "Open work against time waiting after the last commit", outcomes?.split?.waitingLoad?.p);
  for (const g of outcomes?.rework?.groups || []) {
    add(`rework:${g.key}`, `Follow-up fixes: ${lowerFirst(g.a.label)} against ${lowerFirst(g.b.label)}`, g.p);
  }
  tests.sort((a, b) => a.p - b.p || a.key.localeCompare(b.key));
  const cleared = {};
  let open = true;
  for (const [i, t] of tests.entries()) {
    t.bar = CHANCE_P / (tests.length - i);
    t.clear = open && t.p < t.bar;
    if (!t.clear) open = false;
    if (t.clear) cleared[t.key] = true;
  }
  return { tested: tests.length, method: "Holm", entries: tests, cleared };
}

// Whether a chance check passed: against the page budget when there is one, else against 5% alone.
const passes = (chance, key, p) => (chance ? Boolean(chance.cleared[key]) : p != null && p < CHANCE_P);

// The follow-up comparisons judged by the page budget instead of their own shared bar.
function withBudget(outcomes, chance) {
  if (!outcomes || !chance) return outcomes;
  const groups = outcomes.rework.groups.map((g) => ({ ...g, clear: passes(chance, `rework:${g.key}`, g.p) }));
  const rate = (side) => side.followed / side.n;
  const standouts = groups.filter((g) => g.clear).sort((x, y) => x.p - y.p || Math.abs(rate(y.a) - rate(y.b)) - Math.abs(rate(x.a) - rate(x.b)));
  return { ...outcomes, rework: { ...outcomes.rework, groups, standouts, page: chance.tested } };
}

// Plain-language findings. Each names its source, and each needs a minimum sample before it appears.
// A finding that a suggestion acts on carries an id, which the suggestion rule names in `patterns`.
// Warnings are kept for outcomes. A finding about how work was reviewed is a note unless the user's
// own merges show the unreviewed ones needing fixes more often.
// `confirmed` marks a finding that rests on a chance check that passed, which ranks it above the rest.
function deriveObservations({ rhythm, sessions, prs, trajectory, follow, review, outcomes: raw, chance, agents }) {
  const outcomes = withBudget(raw, chance);
  const out = [];
  const add = (tone, source, title, detail, id = "", confirmed = false) => out.push({ tone, source, title, detail, id, confirmed });
  // Working alone, findings that time or count other people's reviews describe a handful of exceptions.
  const solo = Boolean(agents?.solo.solo);
  const MINE = "Pull requests you opened";
  const YEAR = "Contribution year";
  const FEED = "Recent events";
  const PRS = "Pull requests";
  const AGENT = "Agent work";

  if (rhythm && rhythm.activeDays >= 10) {
    const shape = rhythm.halfShare <= 0.2 ? " Output arrives in bursts rather than evenly."
      : rhythm.halfShare >= 0.35 ? " Output is spread fairly evenly across active days." : "";
    add("info", YEAR, `Half of the year's contributions came from ${plural(rhythm.halfDays, "day")}`,
      `That is ${share(rhythm.halfShare)} of ${plural(rhythm.activeDays, "active day")}.${shape}`);
  }
  if (rhythm?.momentum && rhythm.momentum.last28 > 0 && rhythm.momentum.percentile >= 0.85) {
    add("good", YEAR, "The last 28 days are among the busiest stretches of the year",
      rhythm.momentum.percentile === 1 ? `Busier than every one of the ${plural(rhythm.momentum.windows, "earlier rolling 28-day window")}.`
        : `Busier than ${Math.floor(rhythm.momentum.percentile * 100)}% of the ${plural(rhythm.momentum.windows, "earlier rolling 28-day window")}.`);
  } else if (rhythm?.momentum && rhythm.total > 0 && rhythm.momentum.percentile <= 0.15) {
    add("info", YEAR, "The last 28 days are among the quietest stretches of the year",
      `Busier than only ${Math.ceil(rhythm.momentum.percentile * 100)}% of the ${plural(rhythm.momentum.windows, "earlier rolling 28-day window")}.`);
  }
  if (rhythm?.longestGap && rhythm.longestGap.days >= 7) {
    add("info", YEAR, `The longest break lasted ${plural(rhythm.longestGap.days, "day")}`,
      `${rhythm.longestGap.from} to ${rhythm.longestGap.to}. ${plural(rhythm.weekBreaks, "break")} of a week or longer between active days.`);
  }
  if (rhythm?.repoSpread && rhythm.repoSpread.listed >= 2) {
    const { effective, listed } = rhythm.repoSpread;
    const title = effective < 1.5 ? "Commits concentrate in a single repository"
      : effective >= 4 ? `Commits spread across about ${Math.round(effective)} repositories` : "";
    if (title) add("info", YEAR, title,
      `The ${listed} returned repository totals are distributed like ${effective.toFixed(1)} equally used repositories.`);
  }

  if (sessions && sessions.multi >= 4) {
    const crossing = sessions.multiRepo / sessions.multi;
    if (crossing >= 0.5) add("info", FEED, `${sessions.multiRepo} of ${plural(sessions.multi, "work session")} crossed repositories`,
      "A session is an observed run of loaded events with gaps under an hour. A private event this token did not return can split one or leave it out. Frequent crossings can mean context switching.", "sessions-cross-repos");
    else if (crossing <= 0.15) add("good", FEED, "Work sessions tend to stay in one repository",
      `${sessions.multiRepo} of ${plural(sessions.multi, "session")} with several events touched more than one repository.`);
  }
  if (sessions && sessions.timed >= 20) {
    const { core, edge, weekend } = sessions.dayParts;
    if (core / sessions.timed < 0.5) add("info", FEED, `${share(1 - core / sessions.timed)} of loaded events fall outside weekdays 9am–6pm`,
      `${plural(weekend, "event")} on weekends and ${edge.toLocaleString()} on weekday early mornings or evenings, local time.`);
  }
  if (sessions && sessions.branchLifetimes.count >= 3) {
    add("info", FEED, `Short-lived branches lasted a median of ${durationLabel(sessions.branchLifetimes.medianHours)}`,
      `${sessions.branchLifetimes.count} branches were created and deleted within the loaded events.`);
  }

  if (prs) {
    const { agent, other, smaller, larger } = prs;
    if (agent.count >= 3 && other.count >= 3) {
      if (agent.medianHours > 0 && other.medianHours > 0) {
        const ratio = other.medianHours / agent.medianHours;
        const times = (x) => `${x >= 10 ? Math.round(x) : x.toFixed(1)}×`;
        if (ratio >= 2 || ratio <= 0.5) {
          add("info", PRS, `Agent PRs merged ${ratio >= 2 ? `${times(ratio)} faster` : `${times(1 / ratio)} slower`} than other PRs`,
            `Median ${durationLabel(agent.medianHours)} across ${agent.count} agent merges, ${durationLabel(other.medianHours)} across ${other.count} others.${groupNote(prs.agentGapP, passes(chance, "agent-gap", prs.agentGapP))}`,
            "", passes(chance, "agent-gap", prs.agentGapP));
        }
      }
      if (agent.unreviewed / agent.count - other.unreviewed / other.count >= 0.3 - RATIO_EPSILON) {
        add(backedByOutcomes(outcomes, "agent") ? "warn" : "info", PRS, "Agent merges skip review more often",
          `${agent.unreviewed} of ${agent.count} had zero recorded reviews, against ${other.unreviewed} of ${other.count} other merges.${groupNote(prs.agentReviewP, passes(chance, "agent-review", prs.agentReviewP))}`,
          "agent-skip-review", passes(chance, "agent-review", prs.agentReviewP));
      }
    }
    // Working alone, the solo finding below says the same thing with the checks and AI reviews beside it.
    if (prs.merged >= 3 && prs.mergedLines > 0 && prs.unreviewedLines / prs.mergedLines >= 0.5 && !solo) {
      add(backedByOutcomes(outcomes, "review") ? "warn" : "info", PRS, `${share(prs.unreviewedLines / prs.mergedLines)} of merged lines landed without a recorded review`,
        `${prs.unreviewedLines.toLocaleString()} of ${prs.mergedLines.toLocaleString()} changed lines across ${plural(prs.merged, "loaded merge")}.`, "unreviewed-lines");
    }
    if (smaller && larger && smaller.medianHours > 0 && larger.medianHours != null) {
      const ratio = larger.medianHours / smaller.medianHours;
      const basis = `Median ${durationLabel(larger.medianHours)} for the larger half (${Math.round(larger.medianSize).toLocaleString()} lines), ${durationLabel(smaller.medianHours)} for the smaller half (${Math.round(smaller.medianSize).toLocaleString()} lines).`;
      // Size and branch type overlap, so say so instead of crediting size alone.
      const skew = Math.abs(larger.agent - smaller.agent) / larger.count >= 0.3
        ? ` Agent pull requests make up ${larger.agent} of the larger ${larger.count} and ${smaller.agent} of the smaller ${smaller.count}, so who wrote the change may explain the gap.` : "";
      const sized = passes(chance, "size-time", prs.sizeVsTime?.p);
      const rank = correlationText(prs.sizeVsTime, sized);
      if (ratio >= 2) add("info", PRS, "Larger PRs took noticeably longer to merge", basis + skew + rank, "larger-slower", sized && prs.sizeVsTime.rho >= CORRELATION_MIN_RHO);
      else if (ratio <= 1) add("info", PRS, "Larger PRs merged at least as fast as smaller ones", `${basis}${skew || " Time to merge is not scaling with size."}${rank}`);
    }
    // Without a halves finding, a clear rank correlation across every merge still says something.
    const c = prs.sizeVsTime;
    if (!out.some((o) => o.title.startsWith("Larger PRs")) && c && passes(chance, "size-time", c.p) && Math.abs(c.rho) >= CORRELATION_MIN_RHO) {
      add("info", PRS, c.rho > 0 ? "Bigger pull requests took longer to merge" : "Bigger pull requests merged faster",
        `Across ${plural(c.n, "timed merge")}, ranked by lines changed and by time to merge.${correlationText(c, true)}`, c.rho > 0 ? "larger-slower" : "", true);
    }
    // With enough merges of the user's own, open pull requests are judged against those instead.
    const stale = prs.mine ? prs.mine.stale : prs.stale;
    if (stale && !outcomes?.baseline) {
      const o = prs.mine ? prs.mine.oldest : prs.oldestOpen;
      add("warn", PRS, prs.mine ? `${plural(stale, "open PR")} you opened ${stale === 1 ? "is" : "are"} older than two weeks` : `${plural(stale, "loaded open PR")} older than two weeks`,
        `Oldest is ${o.repo} #${o.number}, opened ${plural(Math.floor(o.days), "day")} ago.`, "open-too-long");
    }
  }
  const perWeek = (x) => `${x >= 10 ? Math.round(x) : x.toFixed(1)} a week`;
  const shifted = trajectory?.shift && (chance ? trajectory.shift.big && passes(chance, "shift") : trajectory.shift.clear);
  if (shifted) {
    const s = trajectory.shift;
    const up = s.after > s.before;
    add(up ? "good" : "info", YEAR, `Weekly output ${up ? "stepped up" : "dropped"} around the week of ${s.at}`,
      `${perWeek(s.before)} across the ${s.weeksBefore} weeks before, ${perWeek(s.after)} across the ${s.weeksAfter} weeks since. This is the clearest single shift in the year's weekly totals.`, "", true);
  }
  if (trajectory?.afterActive && trajectory?.afterIdle) {
    const a = trajectory.afterActive.rate;
    const i = trajectory.afterIdle.rate;
    if (a - i >= 0.3 - RATIO_EPSILON) {
      add("info", YEAR, "Activity carries over from one day to the next",
        `An active day was followed by another ${share(a)} of the time; an idle day was followed by an active one ${share(i)} of the time. Restarting after a break is the harder step.`, "restart-after-break");
    } else if (Math.abs(a - i) < 0.1 && i >= 0.3) {
      add("good", YEAR, "Breaks do not stall the next day",
        `The chance of an active day is about the same after an active day (${share(a)}) as after an idle one (${share(i)}).`);
    }
  }

  if (follow && follow.settled >= 4) {
    const missing = follow.withoutPr.length;
    if (missing / follow.settled >= 0.5) {
      const agents = follow.agentWithoutPr ? ` ${follow.agentWithoutPr} of them are agent branches.` : "";
      add("info", FEED, `${missing} of ${plural(follow.settled, "branch", "branches")} created in the loaded events have no matching pull request there`,
        `Counting branches at least ${FOLLOW_GRACE_DAYS} days old. Missing means absent from the loaded data, which can omit a pull request this token cannot read. Oldest is ${follow.withoutPr[0].ref} in ${follow.withoutPr[0].repo}.${agents}`, "branches-without-pr");
    }
  }
  // Outcomes come from the pull requests you opened that loaded, which the authored search fills for
  // the whole window. The Events feed is the fallback when that sample is too small.
  const searched = review && review.outcomes.merged + review.outcomes.closed >= 4;
  if (searched) {
    const { merged, closed, open } = review.outcomes;
    if (closed / (merged + closed) >= 0.3) {
      add("warn", PRS, `${closed} of ${plural(merged + closed, "finished pull request")} you opened were closed without merging`,
        `From the loaded pull requests you opened, by current state. ${open} are still open.`, "closed-unmerged");
    }
  } else if (follow) {
    const { merged, closed } = follow.outcomes;
    const decided = merged + closed;
    if (decided >= 4 && closed / decided >= 0.3) {
      add("warn", FEED, `${closed} of ${plural(decided, "pull request")} you opened and that are now finished were closed without merging`,
        `Pull requests opened in the loaded events, with current state from the loaded details. ${follow.outcomes.open} are still open.`, "closed-unmerged");
    }
  }

  if (review && review.withHumanReview >= 3 && !solo) {
    add("info", PRS, `Your pull requests waited a median of ${durationLabel(review.medianFirstReviewHours)} for a first human review`,
      `Across ${plural(review.withHumanReview, "pull request")} that you authored and someone else reviewed. Bots and your own reviews are left out.${review.p75FirstReviewHours != null ? ` One in four waited longer than ${durationLabel(review.p75FirstReviewHours)}.` : ""}`, "first-review-wait");
  }
  if (review && review.states && review.merged >= 3 && !solo) {
    const unapproved = review.merged - review.noHuman - review.approvedBeforeMerge;
    if (unapproved >= 2 && unapproved / review.merged >= 0.25) {
      add("info", PRS, `${unapproved} of your ${plural(review.merged, "merge")} had a human review but no approval before merging`,
        `${review.approvedBeforeMerge} had an approval from another person before merging, and ${review.noHuman} had no review from another person. A comment-only review is feedback, not sign-off.`);
    }
  }
  // Working alone, "no person reviewed it" is the normal case rather than a gap, so one finding says so
  // and names the AI reviewers that did read the work, in place of the bot-only and self-merge findings.
  if (solo) {
    const { known, withPerson, selfMerged } = agents.solo;
    const ai = agents.ai;
    const ck = agents.checks;
    const names = ai.reviewers.map(([name, n]) => `${name} ${n}`).join(", ");
    const backed = backedByOutcomes(outcomes, "ai-review") || backedByOutcomes(outcomes, "review") || backedByOutcomes(outcomes, "checks");
    add(backed ? "warn" : "info", AGENT, agents.solo.withPerson ? "Almost no one else reviews your merges" : "You are the only person reviewing your merges",
      `${known - withPerson} of ${plural(known, "merge")} with readable reviews had no review from another person${selfMerged ? `, and you merged ${selfMerged} yourself` : ""}. ${ai.known ? `${ai.reviewed} of ${plural(ai.known, "merge")} had an AI review before merging${names ? ` (${names})` : ""}.` : "No AI review could be read."}${ck.known ? ` Checks passed on the last commit of ${ck.passed} of ${plural(ck.known, "merge")} with a readable result.` : ""} A review you ran inside an agent session leaves no record on GitHub, so it is not counted.${reworkNote(outcomes, "ai-review")}`,
      "no-human-review");
  }
  if (review && review.merged >= 3 && !solo) {
    if (review.botOnly && review.botOnly / review.merged >= 0.25) {
      add(backedByOutcomes(outcomes, "review") ? "warn" : "info", PRS, `${review.botOnly} of ${plural(review.merged, "merge")} were reviewed only by bots`,
        "These count as reviewed in the Pull requests view, but no person reviewed them.", "no-human-review");
    }
    if (review.selfMerged / review.merged >= 0.8 && review.noHuman / review.merged >= 0.5) {
      add("info", PRS, `You merged ${review.selfMerged} of your ${plural(review.merged, "loaded merge")} yourself`,
        `${review.noHuman} of those merges had no human review from anyone else.`, "no-human-review");
    }
  }
  if (review && review.reviewers.length && review.withHumanReview >= 4 && review.topReviewerShare >= 0.6 && !solo) {
    const [name, count] = review.reviewers[0];
    add("info", PRS, `One person handles most reviews of your work`,
      `${name} reviewed ${count} of your loaded pull requests, ${share(review.topReviewerShare)} of all reviewer visits. Review depends on their availability.`, "one-reviewer");
  }

  if (outcomes) {
    const { rework, flow, baseline, late } = outcomes;
    if (rework.settled >= REWORK_MIN_SETTLED && rework.followed >= 2 && rework.rate >= REWORK_RATE - RATIO_EPSILON) {
      add("warn", MINE, `Fix titles named ${rework.followed} of your ${plural(rework.settled, "settled merge")} within ${REWORK_HOURS / 24} days`,
        `${reworkStandout(rework)} Check the linked changes before drawing conclusions about the cause.`, "fixes-follow-merges", rework.standouts.length > 0);
    }
    const load = flow.load;
    if (load && passes(chance, "open-work", load.p) && load.rho >= CORRELATION_MIN_RHO && flow.split) {
      add("info", MINE, "Pull requests opened beside other open work took longer to merge", flowText(flow, true), "open-work-slows-merges", true);
    } else if (flow.peak && flow.peak.count >= FLOW_PEAK) {
      // Both peaks on the same day at the same count; the two count ties at one instant differently,
      // so the text claims only the matching count, not that every open one was an agent's.
      const allAgents = agents?.peak && agents.peak.count === flow.peak.count && agents.peak.at === flow.peak.at;
      add("info", MINE, `You had ${flow.peak.count} pull requests open at once`,
        `The most at one time, reached on ${flow.peak.at}. When you open one, a median of ${formatCount(flow.typicalOthers)} of your others ${flow.typicalOthers === 1 ? "is" : "are"} already open.${allAgents ? ` Agent pull requests alone reached the same count that day.` : ""}`, allAgents ? "agent-fan-out" : "");
    }
    if (baseline && outcomes.overdue.length) {
      const o = outcomes.overdue[0];
      add("warn", MINE, `${plural(outcomes.overdue.length, "open pull request")} ${outcomes.overdue.length === 1 ? "has" : "have"} outlived your usual merge time`,
        `Open longer than ${durationLabel(outcomes.overdueAfterHours)}. 90% of your ${plural(baseline.n, "merge")} finished within ${durationLabel(baseline.p90Hours)}. Oldest is ${o.repo} #${o.number}, open ${plural(Math.floor(o.days), "day")}.${laterText(outcomes.lifetime, outcomes.overdueAfterHours)}`, "open-too-long");
    }
    // Merge times alone leave out what has not merged. Said only when counting it moves the middle clearly.
    const life = outcomes.lifetime;
    if (life && life.open + life.closed > 0 && life.medianHours != null && life.medianHours >= life.mergedMedianHours * LIFETIME_GAP && life.medianHours - life.mergedMedianHours >= 1) {
      add("info", MINE, "Counting unfinished work, your pull requests take longer than your merges show",
        `Half of your ${plural(life.merged, "merge")} from the search finished within ${durationLabel(life.mergedMedianHours)}. Counting ${[life.open ? `the ${life.open} still open` : "", life.closed ? `the ${life.closed} closed without merging` : ""].filter(Boolean).join(" and ")} as well, half of what you open merges within ${durationLabel(life.medianHours)}. A pull request that has not merged is missing from merge times, and the slow ones are the likeliest to be missing.`, "unfinished-work-slower");
    }
    const split = outcomes.split;
    if (split && split.waitingShare != null) {
      const w = split.waitingLoad;
      const tracks = w && passes(chance, "waiting", w.p) && w.rho >= CORRELATION_MIN_RHO;
      const load = w ? ` With more of your others open, the waiting part ${tracks ? "grew" : "did not clearly grow"} (ρ ${w.rho.toFixed(2)}).${chanceNote(w.p, "Random pairings of the same counts and times", "a correlation this strong", passes(chance, "waiting", w.p))}` : "";
      const basis = `Median ${durationLabel(split.workingHours)} from opening to the last commit, then ${durationLabel(split.waitingHours)} from the last commit to the merge, across ${plural(split.n, "merge")}.`;
      if (split.waitingShare >= 0.5) {
        const o = split.idle[0];
        add("info", MINE, "Most of the time your pull requests spend open comes after the last commit",
          `${share(split.waitingShare)} of all the hours your merged pull requests spent open came after their last commit. ${basis} Longest wait: ${o.repo} #${o.number}, ${durationLabel(o.waiting)} after its last commit.${load}`, "merges-wait-after-work", Boolean(tracks));
      } else if (split.waitingShare <= 0.2) {
        add("info", MINE, "Your pull requests merge soon after the last commit",
          `Only ${share(split.waitingShare)} of the hours your merged pull requests spent open came after their last commit. ${basis}${load}`, "", Boolean(tracks));
      }
    }
    if (late && late.slow.n >= REWORK_MIN_GROUP && late.quick.n >= REWORK_MIN_GROUP &&
      late.slow.merged / late.slow.n <= 0.5 && late.quick.merged / late.quick.n - late.slow.merged / late.slow.n >= 0.3 - RATIO_EPSILON) {
      const lateClear = passes(chance, "late", late.p);
      add("info", MINE, `Pull requests still open after ${durationLabel(late.afterHours)} merged ${late.slow.merged} of ${late.slow.n} times`, lateText(late, lateClear), "slow-rarely-merge", lateClear);
    }
  }

  // What the checks on the last commit of each merge say. Solo, a passing check is the second reader
  // that is always there, so this is read for every merge the user opened, agent's or not.
  const ck = agents?.checks;
  if (ck && ck.known >= CHECK_MIN) {
    const bare = ck.none + ck.failed;
    const where = ck.gaps.length ? ` No check ran in ${ck.gaps.slice(0, 2).map(([repo, n]) => `${repo} (${n})`).join(" and ")}.` : "";
    if (bare / ck.known >= CHECK_GAP_SHARE - RATIO_EPSILON) {
      const backed = backedByOutcomes(outcomes, "checks");
      add(backed ? "warn" : "info", MINE, `${bare} of your ${plural(ck.known, "merge")} now show no passing check`,
        `${ck.none} had no check on the last commit${ck.failed ? ` and ${ck.failed} ${ck.failed === 1 ? "shows" : "show"} a failing one` : ""}; ${ck.passed} passed${ck.pending ? ` and ${ck.pending} had not finished` : ""}.${where} This reads the checks as they stand now, and one still running at the merge may have finished since.${reworkNote(outcomes, "checks")}`,
        "merges-without-checks", backed);
    } else {
      if (ck.failed >= 2) {
        const o = ck.failedList[0];
        add("info", MINE, `${plural(ck.failed, "merge")} ${ck.failed === 1 ? "shows" : "show"} a failing check on the last commit`,
          `Of ${plural(ck.known, "merge")} with a readable check result. Newest: ${o.repo} #${o.number}. A check that was still running at the merge may have failed afterwards, and a check that is not required does not hold a merge back.`, "merges-without-checks");
      }
      if (ck.known >= 8 && ck.passed / ck.known >= 0.9) {
        add("good", MINE, "Nearly every merge now shows passing checks", `${ck.passed} of ${plural(ck.known, "merge")} with a readable check result passed on the last commit.`);
      }
    }
  }

  if (agents?.operator) {
    const t = agents.total;
    const per = agents.agents.map((a) => `${a.name} ${a.merged}`).join(", ");
    const tr = agents.trend;
    let trendText = "";
    let moved = false;
    if (tr) {
      const e = tr.earlier.agent / tr.earlier.n;
      const l = tr.later.agent / tr.later.n;
      moved = passes(chance, "agent-trend", tr.p);
      trendText = ` ${l > e ? "Up" : l < e ? "Down" : "Level"} from ${share(e)} of the earlier ${tr.earlier.n} merges to ${share(l)} of the ${tr.later.n} since ${tr.split}.${chanceNote(tr.p, "Random reorderings of the same merges", "a change this large", moved)}`;
    }
    const byCommit = agents.attribution.commit ? ` ${agents.attribution.commit} of the agent pull requests ${agents.attribution.commit === 1 ? "was" : "were"} recognised by a commit an agent authored, not by branch name.` : "";
    add("info", AGENT, `Agents opened ${share(agents.share)} of your merged pull requests`,
      `${t.merged} of ${plural(agents.merged, "merge")} with a known branch were agent pull requests (${per}).${trendText}${byCommit}${agents.branchUnknown ? ` ${plural(agents.branchUnknown, "pull request")} had no branch name and ${agents.branchUnknown === 1 ? "is" : "are"} left out.` : ""}`,
      "agent-share", moved);
  }
  if (agents) {
    const th = agents.threads;
    if (th && th.merges >= THREAD_MIN_MERGES && th.n >= THREAD_MIN) {
      const names = th.reviewers.map(([name, k]) => `${name} ${k}`).join(", ");
      const settledShare = (th.outdated + th.resolved) / th.n;
      const title = backedByOutcomes(outcomes, "ai-threads") ? "Fix titles more often named merges with an AI review thread open now"
        : th.open / th.n >= THREAD_OPEN_SHARE ? `${share(th.open / th.n)} of AI review threads on your merges are open now`
        : settledShare >= 0.7 ? "AI review threads on your merges were mostly settled" : "What became of AI review threads on your merges";
      const tone = backedByOutcomes(outcomes, "ai-threads") ? "warn" : th.open / th.n >= THREAD_OPEN_SHARE ? "info" : settledShare >= 0.7 ? "good" : "info";
      add(tone, MINE, title,
        `Across ${plural(th.merges, "merge")}, AI reviewers opened ${plural(th.n, "thread")} (${names}): ${th.outdated} saw a change at that line afterwards, ${th.resolved} were resolved with no change there, and ${th.open} are still open. ${th.withOpen} of the ${plural(th.merges, "merge")} have an open thread now. A thread could have opened after the merge.${th.capped ? ` ${plural(th.capped, "merge")} had more than 30 threads, and only the first 30 were read.` : ""}${reworkNote(outcomes, "ai-threads")}`, "ai-threads", backedByOutcomes(outcomes, "ai-threads"));
    }
    const t = agents.total;
    const finished = t.merged + t.closed;
    const leak = agents.operator ? agents.pipeline.leak : null;
    // The other steps of the agent pipeline in one line, added to the finding for the weakest step.
    const steps = (skip) => agents.pipeline.stages.filter((st) => st.of > 0 && st.key !== skip).map((st) => `${lowerFirst(st.label)} ${st.n} of ${st.of}`);
    const context = (skip, waitToo = true) => {
      const parts = steps(skip);
      if (waitToo && agents.wait) parts.push(`median wait for you after the last commit ${durationLabel(agents.wait.medianHours)}`);
      // With one step judged there is nothing to rank it against, so it is not called the furthest.
      if (agents.pipeline.judged.length < 2) return "";
      return parts.length ? ` Of the steps this app can measure for your agents, this one is furthest past its line. The others: ${parts.join("; ")}.` : "";
    };
    if (finished >= AGENT_MIN_FINISHED && t.closed / finished >= AGENT_CLOSED_SHARE - RATIO_EPSILON) {
      const per = agents.agents.filter((a) => a.closed).map((a) => `${a.name} ${a.closed} of ${a.merged + a.closed}`).join(", ");
      add("info", AGENT, `${t.closed} of ${plural(finished, "finished agent pull request")} closed without merging`,
        `By agent: ${per}. Your own branches: ${agents.own.closed} of ${agents.own.merged + agents.own.closed}. Running several attempts at one task and keeping the best also closes the rest, so read this against how you use them.${leak === "closed" ? context("merged") : ""}`, "agent-yield", false);
    } else if (finished >= 8 && t.closed / finished <= 0.1) {
      add("good", AGENT, "Agent pull requests nearly always merge",
        `${t.merged} of ${plural(finished, "finished agent pull request")} merged.`);
    }
    // Rounds after opening: an agent pull request that took more commits once it was open.
    if (t.commitsKnown >= AGENT_WAIT_MIN && t.asOpened / t.commitsKnown <= 0.5 + RATIO_EPSILON) {
      const perAgent = agents.agents.filter((a) => a.commitsKnown).map((a) => `${a.name} ${a.commitsKnown - a.asOpened} of ${a.commitsKnown}`).join(", ");
      add("info", AGENT, `${t.commitsKnown - t.asOpened} of ${plural(t.commitsKnown, "agent merge")} took more commits after opening`,
        `By agent: ${perAgent}.${agents.own.commitsKnown ? ` Your own branches: ${agents.own.commitsKnown - agents.own.asOpened} of ${agents.own.commitsKnown}.` : ""} A commit after opening is a further round: a fix for a failed check, a change you asked for, or an agent that opens its pull request early and keeps working.`, "agent-rounds");
    }
    const w = agents.wait;
    if (w && w.medianHours >= SUGGEST_REVIEW_WAIT_HOURS) {
      const o = w.longest[0];
      add("info", AGENT, `Finished agent work waited a median of ${durationLabel(w.medianHours)} for you to merge it`,
        `From an agent's last commit to the merge, across ${plural(w.n, "agent merge")}.${w.own ? ` On your own branches the same wait was ${durationLabel(w.own.medianHours)} across ${w.own.n}.` : ""} Longest: ${o.repo} #${o.number}, ${durationLabel(o.hours)}. This is the part of time to merge that runs on your review, not the agent's work.${leak === "wait" ? context("", false) : ""}`,
        "agent-waits-on-you");
    }
    // The weakest step, when no finding above or elsewhere already carries it.
    if (leak === "checks") {
      const bare = t.checksKnown - t.checksPassed;
      const all = out.find((o) => o.id === "merges-without-checks" && o.tone !== "good");
      const text = `${bare} of ${plural(t.checksKnown, "agent merge")} with a readable check result now show no passing check.`;
      if (all) Object.assign(all, { detail: `${all.detail} Agent work alone: ${lowerFirst(text)}${context("checked")}`, lead: true });
      else add(backedByOutcomes(outcomes, "checks") ? "warn" : "info", AGENT, `${bare} of ${plural(t.checksKnown, "agent merge")} now show no passing check`,
        `Counting agent merges whose check result could be read.${context("checked")}`, "agent-leak-checks");
    }
    if (leak === "fixes") {
      add("info", AGENT, `Fix titles named ${t.followed} of ${plural(t.settled, "settled agent merge")}`,
        `Your own branches: ${agents.own.followed} of ${agents.own.settled}. A fix or revert title must name a merge in the same repository within ${REWORK_HOURS / 24} days.${context("held")}`, "agent-leak-fixes");
    }
    if (agents.operator && !leak && agents.pipeline.judged.length >= 2) {
      const parts = steps("");
      if (agents.wait) parts.push(`median wait for you after the last commit ${durationLabel(agents.wait.medianHours)}`);
      add("good", AGENT, "No step of your agent work is past its line", `${parts.map((x, i) => (i ? x : `${x.charAt(0).toUpperCase()}${x.slice(1)}`)).join("; ")}.`);
    }
    const q = agents.queue;
    if (q.passed.length + q.failing.length >= AGENT_QUEUE_MIN) {
      const first = q.passed[0] || q.failing[0];
      add("info", AGENT, "Open agent pull requests with completed checks",
        `Of ${plural(q.open, "open agent pull request")}, ${plural(q.passed.length, "non-draft")} passed checks and ${q.failing.length} failed. Start with ${first.repo} #${first.number}. Check review requests and unresolved threads before merging.`, "agent-queue");
    }
    // Shown unless the general open-work peak above already says the agents reached it.
    if (agents.operator && agents.peak && agents.peak.count >= AGENT_FANOUT && !out.some((o) => o.id === "agent-fan-out")) {
      add("info", AGENT, `Up to ${agents.peak.count} agent pull requests were open at once`,
        `Reached on ${agents.peak.at}. ${plural(agents.openNow, "agent pull request")} ${agents.openNow === 1 ? "is" : "are"} open now. Check the queue for drafts and work still in progress.`, "agent-fan-out");
    }
    // The setup of the repositories agents merge into, beside what merged there.
    const su = agents.setup;
    if (agents.operator && su?.read) {
      const rows = su.rows.filter((r) => r.read);
      const count = (pred) => rows.filter(pred).length;
      const known = (key) => rows.filter((r) => r[key] != null).length;
      const parts = [
        known("requiredCheck") && `${count(requiresCheck)} of ${known("requiredCheck")} require a check on the default branch`,
        known("autoMerge") && `${count((r) => r.autoMerge)} of ${known("autoMerge")} allow auto-merge`,
        known("instructions") && `${count((r) => r.instructions?.length)} of ${known("instructions")} have agent instructions at the root`,
        known("copilotReview") && `${count((r) => r.copilotReview)} of ${known("copilotReview")} have a ruleset that asks Copilot to review`,
      ].filter(Boolean);
      const unread = rows.length < su.rows.length ? ` The setup of ${plural(su.rows.length - rows.length, "other repository", "other repositories")} with agent merges was not read.` : "";
      const checkGaps = rows.filter((r) => requiresCheck(r) && r.unpassed > 0);
      if (checkGaps.length) {
        const b = checkGaps[0];
        add("warn", AGENT, `Check the merge requirements in ${b.repo}`,
          `The default branch requires a check today. Of ${plural(b.checked, "agent merge")} with a readable result, ${b.unpassed} now show${b.unpassed === 1 ? "s" : ""} no passing result on the last commit. The target branch, rules and results may have differed at merge time.${checkGaps.length > 1 ? ` The same holds in ${plural(checkGaps.length - 1, "other repository", "other repositories")}.` : ""}`, "agent-setup");
      } else if (parts.length) {
        add("info", AGENT, `Setup of the ${plural(rows.length, "repository", "repositories")} your agents merge into`, `Of these: ${parts.join("; ")}.${unread}`, "agent-setup");
      }
    }
    const v = agents.versus;
    if (v) {
      const rate = (s) => s.followed / s.n;
      const [hi, lo] = rate(v.a) >= rate(v.b) ? [v.a, v.b] : [v.b, v.a];
      const clear = passes(chance, "agent-versus", v.p);
      if (clear || rate(hi) - rate(lo) >= AGENT_VERSUS_GAP - RATIO_EPSILON) {
        add(clear ? "warn" : "info", AGENT, `Fix titles named a larger share of ${hi.name} merges than ${lo.name} merges`,
          `${hi.name}: ${hi.followed} of ${hi.n}. ${lo.name}: ${lo.followed} of ${lo.n}. Counting settled merges of yours from each agent.${chanceNote(v.p, ...GROUP_CHANCE, clear)} The agents may also have been given different kinds of work.`,
          "agent-versus", clear);
      }
    }
    for (const h of agents.prefixHints) {
      add("info", AGENT, `${h.count} of your pull requests came from ${h.prefix} branches`,
        `Activity Desk does not know that prefix as an agent's, so they count as your own work. If an agent opens them, add the prefix under Data & access, Agent branch prefixes, and they will be read as agent work.`);
    }
    // The finding for the weakest step leads the notes, wherever it was added.
    const leakIds = { closed: "agent-yield", wait: "agent-waits-on-you", checks: "agent-leak-checks", fixes: "agent-leak-fixes" };
    const lead = leak && out.find((o) => o.id === leakIds[leak] && o.source === AGENT);
    if (lead) lead.lead = true;
  }

  // Warnings first, then findings that passed a chance check, then the rest in the order added.
  // Among the notes, the weakest step of the agent pipeline comes first.
  const rank = { warn: 0, good: 1, info: 1 };
  return out.sort((a, b) => rank[a.tone] - rank[b.tone] || Number(Boolean(b.lead)) - Number(Boolean(a.lead)) || Number(b.confirmed) - Number(a.confirmed));
}

const formatCount = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
// The follow-up comparisons that stand apart, higher side first, or a plain statement that none does.
function reworkStandout(rework) {
  const pair = (g) => {
    const [hi, lo] = g.a.followed / g.a.n >= g.b.followed / g.b.n ? [g.a, g.b] : [g.b, g.a];
    return `${hi.label}: ${hi.followed} of ${hi.n}. ${lo.label}: ${lo.followed} of ${lo.n}.`;
  };
  const [first, ...rest] = rework.standouts;
  if (first) {
    const bar = `${Number((rework.bar * 100).toFixed(2))}%`;
    const clears = rework.page
      ? `which clears the bar shared by ${plural(rework.page, "chance check")} on this page`
      : `under the ${bar} bar that ${plural(rework.tested, "comparison")} on the same merges must clear`;
    return `${pair(first)} Random regroupings match that gap ${oftenText(first.p)} of the time, ${clears}.${rest.map((g) => ` Also beyond chance: ${pair(g)}`).join("")}`;
  }
  const names = { agent: "agent work", size: "size", review: "review", "ai-review": "AI review", "ai-threads": "AI review threads", checks: "checks", speed: "merge speed", late: "hour" };
  return rework.tested
    ? `No group stood apart beyond chance across ${plural(rework.tested, "comparison")} (${rework.groups.filter((g) => g.p != null).map((g) => names[g.key] || g.key).join(", ")}).`
    : `Groups are compared once each side has ${REWORK_MIN_GROUP} merges.`;
}
const reworkGroup = (outcomes, key) => outcomes?.rework.groups.find((x) => x.key === key && x.p != null) || null;
// One follow-up comparison as a sentence, for a suggestion whose advice it tests. Empty when untested.
function reworkNote(outcomes, key) {
  const g = reworkGroup(outcomes, key) || outcomes?.rework.groups.find((x) => x.key === key && x.untestable);
  if (!g) return "";
  const gap = Math.abs(g.a.followed / g.a.n - g.b.followed / g.b.n);
  const verdict = g.p == null ? "too few to tell from chance" : g.clear ? "a gap beyond chance" : gap < 0.05 || g.p >= 0.5 ? "about the same rate once chance is allowed for" : `a gap random regrouping matches ${oftenText(g.p)} of the time`;
  return ` In your own merges, fix titles named ${g.a.followed} of ${g.a.n} (${lowerFirst(g.a.label)}) against ${g.b.followed} of ${g.b.n} (${lowerFirst(g.b.label)}), ${verdict}.`;
}
// Advice about process (get a review, read the diff) is a warning only when the user's own merges back
// it: the group it targets was followed by fixes more often, beyond chance. Otherwise it is a note.
function backedByOutcomes(outcomes, key) {
  const g = reworkGroup(outcomes, key);
  return Boolean(g && g.clear && g.a.followed / g.a.n > g.b.followed / g.b.n);
}
function flowText(flow, clear) {
  const { split, load } = flow;
  const more = split.cut === 0 ? "at least one of your others already open" : `more than ${formatCount(split.cut)} of your others already open`;
  return `Median ${durationLabel(split.busy.medianHours)} to merge across ${split.busy.n} opened with ${more}, ${durationLabel(split.quiet.medianHours)} across the other ${split.quiet.n}. Rank correlation ρ ${load.rho.toFixed(2)} across ${plural(load.n, "merge")}.${chanceNote(load.p, "Random pairings of the same counts and times", "a correlation this strong", clear)}`;
}
// What became of your own pull requests that stayed open as long as `hours`, as a sentence, or "" where
// too few were watched that long to say.
// "about 30% had merged by 14 days and 20% were still open then": what had happened, and what still could.
const laterShares = (l) => `${l.chance < 0.005 ? "none" : `about ${share(l.chance)}`} had merged by ${durationLabel(l.by)} and ${l.open < 0.005 ? "none" : share(l.open)} were still open then`;
function laterText(lifetime, hours) {
  const l = lifetime && mergesLater(lifetime.curve, hours);
  if (!l) return "";
  return ` Of your pull requests still open after ${durationLabel(hours)}, ${laterShares(l)}, going by the ${l.ended} that finished in between.`;
}
function lateText(late, clear) {
  return `Counting finished pull requests you opened that outlasted the slowest quarter of your merges. Of those that finished sooner, ${late.quick.merged} of ${late.quick.n} merged.${chanceNote(late.p, "Random regroupings of the same pull requests", "a gap this large", clear)}`;
}

// ---------- Suggestions ----------
// Further reading for suggestions. The renderer shows these titles, and the main process opens a link
// only by its id here, after checking the URL against its own host allowlist.
const READING = Object.freeze({
  "google-small-cls": { title: "Small CLs", by: "Google Engineering Practices", kind: "Guide", url: "https://google.github.io/eng-practices/review/developer/small-cls.html" },
  "google-speed": { title: "Speed of code reviews", by: "Google Engineering Practices", kind: "Guide", url: "https://google.github.io/eng-practices/review/reviewer/speed.html#fast" },
  "gh-rulesets": { title: "Available rules for rulesets", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets" },
  "gh-approve": { title: "Approving a pull request with required reviews", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/approving-a-pull-request-with-required-reviews" },
  "gh-codeowners": { title: "About code owners", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners" },
  "gh-team-review": { title: "Managing code review settings for your team", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/organizations/organizing-members-into-teams/managing-code-review-settings-for-your-team#routing-algorithms" },
  "gh-draft": { title: "Pull requests: draft pull requests", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/pull-requests/reference/pull-requests#draft-pull-requests" },
  "gh-auto-delete": { title: "Managing the automatic deletion of branches", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-the-automatic-deletion-of-branches" },
  "actions-stale": { title: "actions/stale", by: "GitHub Actions", kind: "Tool", url: "https://github.com/actions/stale" },
  "gh-notifications": { title: "Managing GitHub Actions notifications", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-github-actions-notifications" },
  "gh-labels": { title: "Filtering and searching issues and pull requests", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/filtering-and-searching-issues-and-pull-requests" },
  "gh-issue-forms": { title: "Syntax for issue forms", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms#top-level-syntax" },
  "gh-pat": { title: "Managing your personal access tokens", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#types-of-personal-access-tokens" },
  "gh-copilot-risks": { title: "Risks and mitigations for Copilot cloud agent", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/risks-and-mitigations#copilot-cloud-agent-can-push-code-changes-to-your-repository" },
  "gh-readme": { title: "About the repository README file", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-readmes#about-readmes" },
  "gh-topics": { title: "Classifying your repository with topics", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/classifying-your-repository-with-topics#about-topics" },
  "gh-social-preview": { title: "Customizing your repository's social media preview", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/customizing-your-repositorys-social-media-preview" },
  "chaoss-first-response": { title: "Time to First Response", by: "CHAOSS", kind: "Metric", url: "https://chaoss.community/kb/metric-time-to-first-response/" },
  "dora-wip": { title: "Work in process limits", by: "DORA", kind: "Guide", url: "https://dora.dev/capabilities/wip-limits/" },
  "dora-metrics": { title: "DORA's software delivery performance metrics", by: "DORA", kind: "Guide", url: "https://dora.dev/guides/dora-metrics/" },
  "gh-dependabot-alerts": { title: "About Dependabot alerts", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/code-security/dependabot/dependabot-alerts/about-dependabot-alerts" },
  "gh-dependabot-updates": { title: "About Dependabot security updates", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/code-security/dependabot/dependabot-security-updates/about-dependabot-security-updates" },
  "gh-license": { title: "Licensing a repository", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository" },
  "gh-contributing": { title: "Setting guidelines for repository contributors", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/setting-guidelines-for-repository-contributors" },
  "gh-community-profile": { title: "About community profiles for public repositories", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/about-community-profiles-for-public-repositories" },
  "gh-inbox-filters": { title: "Inbox filters", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/subscriptions-and-notifications/reference/inbox-filters" },
  "gh-subscriptions": { title: "Viewing your subscriptions", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-subscriptions-for-activity-on-github/viewing-your-subscriptions" },
  "gh-unwatch": { title: "Managing your subscriptions", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-subscriptions-for-activity-on-github/managing-your-subscriptions" },
  "bacchelli-2013": { title: "Expectations, Outcomes, and Challenges of Modern Code Review", by: "Bacchelli and Bird, ICSE 2013", kind: "Study", url: "https://doi.org/10.1109/ICSE.2013.6606617" },
  "kudrjavets-2022": { title: "Do Small Code Changes Merge Faster? A Multi-Language Empirical Investigation", by: "Kudrjavets, Nagappan, and Rastogi, MSR 2022", kind: "Study", url: "https://doi.org/10.1145/3524842.3528448" },
  "perry-2023": { title: "Do Users Write More Insecure Code with AI Assistants?", by: "Perry, Srivastava, Kumar, and Boneh, ACM CCS 2023", kind: "Study", url: "https://doi.org/10.1145/3576915.3623157" },
  "meyer-2014": { title: "Software Developers' Perceptions of Productivity", by: "Meyer, Fritz, Murphy, and Zimmermann, FSE 2014", kind: "Study", url: "https://doi.org/10.1145/2635868.2635892" },
  "mark-2008": { title: "The Cost of Interrupted Work: More Speed and Stress", by: "Mark, Gudith, and Klocke, CHI 2008", kind: "Study", url: "https://doi.org/10.1145/1357054.1357072" },
  "parnin-2011": { title: "Resumption strategies for interrupted programming tasks", by: "Parnin and Rugaber, Software Quality Journal 2011", kind: "Study", url: "https://doi.org/10.1007/s11219-010-9104-9" },
  "eyolfson-2014": { title: "Correlations between bugginess and time-based commit characteristics", by: "Eyolfson, Tan, and Lam, Empirical Software Engineering 2014", kind: "Study", url: "https://doi.org/10.1007/s10664-013-9245-0" },
  "mirsaeedi-2020": { title: "Mitigating Turnover with Code Review Recommendation", by: "Mirsaeedi and Rigby, ICSE 2020", kind: "Study", url: "https://doi.org/10.1145/3377811.3380335" },
  "gh-merge-conflicts": { title: "About merge conflicts", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/addressing-merge-conflicts/about-merge-conflicts" },
  "gh-auto-merge": { title: "Automatically merging a pull request", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request" },
  "gh-copilot-review": { title: "Configuring code review by GitHub Copilot", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/copilot/how-tos/copilot-on-github/set-up-copilot/configure-code-review" },
  "gh-agent-instructions": { title: "Adding repository custom instructions for GitHub Copilot", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/add-custom-instructions/add-repository-instructions" },
  "claude-code-practices": { title: "Best practices for Claude Code", by: "Claude Code Docs", kind: "Guide", url: "https://code.claude.com/docs/en/best-practices" },
  "gh-conversation-resolution": { title: "About protected branches: require conversation resolution before merging", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#require-conversation-resolution-before-merging" },
  "gh-protected-branches": { title: "About protected branches", by: "GitHub Docs", kind: "Docs", url: "https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#do-not-allow-bypassing-the-above-settings" },
  "gousios-2014": { title: "An Exploratory Study of the Pull-based Software Development Model", by: "Gousios, Pinzger, and van Deursen, ICSE 2014", kind: "Study", url: "https://doi.org/10.1145/2568225.2568260" },
  "dey-2020": { title: "Effect of Technical and Social Factors on Pull Request Quality for the NPM Ecosystem", by: "Dey and Mockus, ESEM 2020", kind: "Study", url: "https://doi.org/10.1145/3382494.3410685" },
  "austin-2016": { title: "Introduction to the Analysis of Survival Data in the Presence of Competing Risks", by: "Austin, Lee, and Fine, Circulation 2016", kind: "Study", url: "https://doi.org/10.1161/CIRCULATIONAHA.115.017719" },
  "brown-2001": { title: "Interval Estimation for a Binomial Proportion", by: "Brown, Cai, and DasGupta, Statistical Science 2001", kind: "Study", url: "https://doi.org/10.1214/ss/1009213286" },
  "watanabe-2025": { title: "On the Use of Agentic Coding: An Empirical Study of Pull Requests on GitHub", by: "Watanabe, Li, Kashiwa, Reid, Iida, and Hassan, 2025", kind: "Study", url: "https://doi.org/10.48550/arXiv.2509.14745" },
});

const SUGGEST_MIN_MERGES = 3;
const SUGGEST_REVIEW_WAIT_HOURS = 24;   // Google's one-business-day guideline, rounded to a day
const SUGGEST_LARGE_LINES = 400;        // median merged lines that count as large
const SUGGEST_STALE_DAYS = 14;
const SUGGEST_WAITING_DAYS = 2;
const SUGGEST_LATE_SHARE = 0.15;
const SUGGEST_CI_SHARE = 0.4;
const SUGGEST_OUT_MIN = 5;
const SUGGEST_PENDING_MIN = 2;          // review requests to you by name, each waiting a day, before a card
const SUGGEST_WATCHED_SHARE = 0.5;      // share of unread notifications that come from watching a repository

const lines = (n) => Math.round(n).toLocaleString();
const ageDays = (nowTime, at) => (nowTime - Date.parse(at)) / DAY_MS;
const SUGGEST_TARGETS = 3;
const prLabel = (r) => `${r.repo} #${r.number}`;
// A Where line that names a repository, or a pull request or issue in it, so the card can open it on
// github.com. The main process builds the URL itself from the repository name and number.
const ref = (text, repo, number) => ({ text, repo, number: Number.isInteger(number) ? number : null });

// Each rule returns null when it checked the data and found nothing to suggest, { unavailable } when
// its source did not load, { short } when the sample is below its minimum, or the suggestion.
// `seen` describes the loaded data. Each `why` claim names its source; `act` is what to try.
// Segments are [text, ...reading ids]. `basis` names the sample, and `targets` lists up to three
// specific repositories, pull requests, branches, threads, or people to start with.
// `patterns` names the Patterns findings a rule acts on, so each can point at the other.
// `confirmed` marks a suggestion that rests on a gap or correlation that passed its chance check.
// `now` marks a suggestion about items open right now, which sorts ahead of patterns in past work.
// `fold` names a rule that gives the same advice: when both apply, this one is shown inside it.
// `evidence` is [k, n, line] for a card that fired because k of n reached the share `line`. The card
// then shows the range that sample leaves open, and reads as an early signal while the range still
// reaches below the line. Only for counts of separate pull requests or branches, which the range assumes.
// Said on the person-to-person review cards when nobody else reviews, so "not enough data" reads as expected.
const soloNote = (agents) => (!agents?.solo.solo ? "" : agents.solo.withPerson
  ? ` Another person reviewed only ${agents.solo.withPerson} of your ${plural(agents.solo.known, "merge")} in this window, too few to measure. Review for solo work is read by the required check and AI review card.`
  : " You work alone in this window, so there is no other person's review to measure. Review for solo work is read by the required check and AI review card.");
// Merges behind a passing check or an AI review before the solo review card goes quiet, unless outcomes say otherwise.
const GATE_COVERED = 0.8;
const RULESET_CHECK = ["A required status check works alone: merging waits until the checks you name pass. On GitHub Free, rulesets cover public repositories only.", "gh-rulesets"];
const AGENT_NEEDS_CHECK = ["Claude Code's guide says that without something to run that tells it whether the work is done, Claude stops when the work looks done, which makes you the test suite, and that a check that comes back pass or fail lets it fix what broke before running it again.", "claude-code-practices"];
const PROTECTION_BYPASS = ["GitHub's docs say that by default the restrictions of a branch protection rule don't apply to people with admin permissions to the repository, and that a rule can be set to apply to them too.", "gh-protected-branches"];
const COPILOT_REVIEW = ["Copilot code review can be set to review every pull request you create, in any repository where it is available to you, and a repository ruleset can request it on every pull request there.", "gh-copilot-review"];
// What the solo gate measures: merges behind a passing check or an AI review where check results were
// read, and AI review alone where they were not.
function soloMeasure(agents) {
  const { ai, checks: ck, gate } = agents;
  if (ck.known >= CHECK_MIN && gate.known >= SUGGEST_MIN_MERGES) return { known: gate.known, covered: gate.covered, label: "Merges with no passing check and no AI review", checks: true };
  if (ai.known >= SUGGEST_MIN_MERGES) return { known: ai.known, covered: ai.reviewed, label: "Merges with no AI review", checks: false };
  return null;
}
// The review card for someone who works alone. Nobody else will approve the change, so the gate that
// can stand in front of every merge is a required check, with an AI reviewer as a second reader. The
// card is quiet once nearly every merge went in behind one of them.
function soloGate(agents, outcomes) {
  const { solo, ai, checks: ck } = agents;
  const backed = backedByOutcomes(outcomes, "checks") || backedByOutcomes(outcomes, "ai-review") || backedByOutcomes(outcomes, "review");
  const m = soloMeasure(agents);
  if (m && m.covered / m.known >= GATE_COVERED - RATIO_EPSILON && !backed) return null;
  const checksRead = ck.known >= CHECK_MIN;
  const checksCovered = checksRead && ck.passed / ck.known >= GATE_COVERED - RATIO_EPSILON;
  const aiCovered = ai.known >= SUGGEST_MIN_MERGES && ai.reviewed / ai.known >= GATE_COVERED - RATIO_EPSILON;
  const names = ai.reviewers.map(([name, n]) => `${name} on ${n}`).join(", ");
  const alone = `${solo.known - solo.withPerson} of ${plural(solo.known, "merge")} had no review from another person, so ${solo.withPerson ? "you review nearly all of them alone" : "you are the only person reviewing"}.`;
  const checksSeen = checksRead
    ? ` Checks passed on the last commit of ${ck.passed} of ${plural(ck.known, "merge")} whose result could be read; ${ck.none} had no check${ck.failed ? ` and ${ck.failed} ${ck.failed === 1 ? "shows" : "show"} a failing one` : ""}${ck.pending ? `, and ${ck.pending} had not finished` : ""}.`
    : ck.unreadRepos.length ? ` No check result could be read in ${ck.unreadRepos.slice(0, 2).map(([repo]) => repo).join(" or ")}: either no check runs on pull requests there, or the token cannot read check results in a private repository.` : "";
  const aiSeen = ai.known ? ` An AI reviewer read ${ai.reviewed} of ${plural(ai.known, "merge")} before it merged${names ? ` (${names})` : ""}.` : " No AI review could be read on your merges.";
  const seen = `${alone}${checksSeen}${aiSeen} A review you ran inside an agent session leaves no record on GitHub, so it cannot be counted here.${reworkNote(outcomes, "checks")}${reworkNote(outcomes, "ai-review")}`;
  const basis = `${plural(solo.known, "merged pull request")} you opened with readable reviews${checksRead ? `, ${ck.known} with a readable check result` : ""}`;
  const sources = checkSources(agents);
  const noCheck = ck.gaps.slice(0, SUGGEST_TARGETS).map(([repo, n]) => ref(`${repo}: ${plural(n, "merge")} with no check on the last commit${sources.get(repo) === "none" ? ", none required on the default branch" : ""}`, repo));
  const checkGaps = (agents.setup?.rows || []).filter((r) => requiresCheck(r) && r.unpassed > 0);
  const steps = checkSteps(ck.toVerify, sources);
  const gapTargets = checkGaps.map((r) => ref(`${r.repo}: a check is required today, ${plural(r.unpassed, "agent merge")} without a passing result now`, r.repo));
  const failing = ck.failedList.slice(0, SUGGEST_TARGETS).map((r) => ref(`${prLabel(r)}: last commit shows a failing check`, r.repo, r.number));
  const noAi = ai.gaps.slice(0, SUGGEST_TARGETS).map(([repo, n]) => ref(`${repo}: ${plural(n, "merge")} with no AI review`, repo));
  const tone = backed ? "warn" : "info";
  // The merges with neither gate, against the share the card goes quiet at.
  const evidence = m && m.covered / m.known < GATE_COVERED - RATIO_EPSILON ? [m.known - m.covered, m.known, 1 - GATE_COVERED] : null;
  // Checks were read and too few merges passed them: the check comes first, the AI reviewer second.
  if (checksRead && !checksCovered) {
    return {
      tone, basis, seen, evidence, title: steps.title,
      targets: [...gapTargets, ...noCheck.filter((t) => !checkGaps.some((r) => r.repo === t.repo)), ...failing].slice(0, SUGGEST_TARGETS),
      why: [RULESET_CHECK, ...(checkGaps.some((r) => r.requiredCheck === "protection") ? [PROTECTION_BYPASS] : []), ...(agents.operator ? [AGENT_NEEDS_CHECK] : [])],
      act: [
        ...steps.actions,
        ...(agents.operator ? [["For checks the agent can run locally, include the commands in its instructions so it can fix failures before you review.", "gh-agent-instructions"]] : []),
        ...(aiCovered ? [] : [["Check whether automatic AI review covers the pull requests you open. If it does, read the findings alongside the diff.", "gh-copilot-review"]]),
      ],
    };
  }
  // Checks pass nearly everywhere, and the user's own merges still say something gets through.
  if (checksCovered) {
    return {
      tone, basis, seen, evidence, title: "Add an AI review to what your checks let through", targets: noAi,
      why: [COPILOT_REVIEW],
      act: [["Check whether automatic AI review covers your pull requests. Set it up where needed and read the findings beside the diff before merging. Where a follow-up fix names what the check missed, add that case to the check."]],
    };
  }
  return {
    tone, basis, seen, evidence, title: "Check merge requirements and add an AI review", targets: noAi,
    why: [COPILOT_REVIEW, RULESET_CHECK],
    act: [...steps.actions, ["Check whether automatic AI review covers your pull requests. Set it up where needed and read the AI review and the diff before merging."]],
  };
}

const requiresCheck = (row) => row?.requiredCheck === "ruleset" || row?.requiredCheck === "protection";
const checkSources = (agents) => new Map((agents?.setup?.rows || []).filter((r) => r.read).map((r) => [r.repo, r.requiredCheck]));
const repoNames = (repos) => repos.length > 2 ? `${repos.slice(0, 2).join(", ")}, and ${repos.length - 2} more` : repos.join(" and ");

// Current default-branch settings cannot prove what the target branch required at merge time.
function checkSteps(repos, sources) {
  const actions = [];
  const withSource = (source) => repos.filter((repo) => (sources.get(repo) ?? null) === source);
  for (const source of ["protection", "ruleset"]) {
    const required = withSource(source);
    if (!required.length) continue;
    const rule = source === "ruleset" ? "A ruleset" : "Branch protection";
    actions.push([`In ${repoNames(required)}, verify the target branch and the required check at merge time. ${rule} already requires a check on the default branch today.`]);
  }
  const missing = withSource("none");
  if (missing.length) actions.push([`In ${repoNames(missing)}, no check is required on the default branch. Run your tests, build or linter on every pull request and add a ruleset to require it.`]);
  const unknown = withSource(null);
  if (unknown.length) actions.push([`Required checks were not read for ${repoNames(unknown)}. Check the target branch’s rules on GitHub before changing them.`]);
  const title = missing.length && missing.length === repos.length ? "Put a required check in front of every merge" : "Verify the check requirements before merging";
  return { title, actions };
}

// Where the setup was read, say which repositories still need auto-merge allowed before it can be used.
function autoMergeStep(agents) {
  const rows = agents.setup?.rows || [];
  const off = rows.filter((r) => r.autoMerge === false).map((r) => r.repo);
  const on = rows.filter((r) => r.autoMerge === true).map((r) => r.repo);
  const unread = rows.filter((r) => r.autoMerge == null).map((r) => r.repo);
  const missing = rows.filter((r) => r.requiredCheck === "none").map((r) => r.repo);
  const unknown = rows.filter((r) => r.requiredCheck == null && r.autoMerge != null).map((r) => r.repo);
  return [
    off.length && `Auto-merge is not allowed in ${repoNames(off)}. Review Allow auto-merge under Pull Requests in General settings.`,
    on.length && `Auto-merge is already allowed in ${repoNames(on)}.`,
    (!rows.length || unread.length) && `Auto-merge setup was not read${unread.length ? ` for ${repoNames(unread)}` : ""}. Check the repository settings first.`,
    missing.length && `No check is required on the default branch in ${repoNames(missing)}.`,
    unknown.length && `Required checks were not read for ${repoNames(unknown)}.`,
    "Confirm the target branch’s requirements. Use auto-merge only for pull requests you would merge once those requirements are met. Read the rest in one or two fixed review slots a day.",
  ].filter(Boolean).join(" ");
}

// More than half of these pull requests are agent work.
const mostlyAgents = (list) => list.filter((r) => r.agent).length * 2 > list.length;

// What an open pull request can wait on, in the order openPrStates gives it and the card lists it.
const STUCK_KINDS = {
  "changes-requested": "with changes requested", "review-requested-of-you": "asking for your review", "reply-owed": "with a reply to answer",
  "merge-conflict": "with a merge conflict",
  "checks-failed": "with a failing check", "passed-waiting": "waiting to merge after passing checks", "draft-idle": "idle as a draft for two weeks or more",
};
// Open pull requests from openPrStates that have waited on you for two days or more, by what they wait on,
// then longest first. A wait runs from the request or reply, or from the last commit for a check result,
// whose own time is not read. One whose start is unknown is left out.
function currentWaits({ openPrs, waiting, prInfo }, nowTime) {
  const order = Object.keys(STUCK_KINDS);
  const hours = ({ stuck: w }) => (w.kind === "draft-idle" ? w.days * 24 : validTime(w.since) ? (nowTime - Date.parse(w.since)) / 36e5 : null);
  const stuck = (openPrs || []).filter((s) => s.stuck).map((s) => ({ ...s, hours: hours(s) }))
    // A branch can predate its pull request. Neither clock alone proves a wait.
    .filter((s) => s.hours >= SUGGEST_WAITING_DAYS * 24 && (s.days == null || s.days >= SUGGEST_WAITING_DAYS))
    .sort((a, b) => order.indexOf(a.stuck.kind) - order.indexOf(b.stuck.kind) || b.hours - a.hours);

  // A short list can still point to useful work. Never compare that lower bound to a saved count.
  const gaps = [];
  const unread = [!prInfo && "pull requests you opened", !waiting?.reviews && "review requests", !waiting?.replies && "conversations"].filter(Boolean);
  if (unread.length) gaps.push(`${unread.join(" and ")} did not load`);
  if (waiting?.limited?.length) gaps.push(`incomplete searches for ${waiting.limited.join(" and ")}`);
  if (waiting?.unsure) gaps.push(`incomplete review history on ${plural(waiting.unsure, "open pull request")}`);
  const untimed = waiting?.reviews?.filter((r) => r.direct && !timedRequest(r)).length;
  if (untimed) gaps.push(`no recorded time for ${plural(untimed, "direct review request")}`);
  const own = (openPrs || []).filter((s) => s.own && s.days >= SUGGEST_WAITING_DAYS);
  const unchecked = own.filter((s) => (!s.stuck || s.stuck.kind === "merge-conflict") && s.checks == null).length;
  if (unchecked) gaps.push(`check results could not be read on ${plural(unchecked, "open pull request")} of yours`);
  const undated = own.filter((s) => !s.lastCommitAt && (["merge-conflict", "checks-failed", "passed-waiting"].includes(s.stuck?.kind)
    || (!s.stuck && s.draft && s.days >= SUGGEST_STALE_DAYS))).length;
  if (undated) gaps.push(`no last-commit time on ${plural(undated, "open pull request")}`);
  return { stuck, gaps };
}
// Check names come from the repository's workflows and can be any length.
const checkList = (names) => `"${names[0].slice(0, 60)}"${names.length === 2 ? ` and "${names[1].slice(0, 60)}"` : names.length > 2 ? ` and ${names.length - 1} more checks` : ""}`;
// What failed, and where to fix it. A check that fails on the base branch as well is not this pull
// request's to fix first. Null results on the base are unread, and say nothing either way.
function failingAdvice({ failing, base, partial } = {}) {
  if (!failing?.length) return null;
  const onBase = failing.filter((c) => c.onBase === "failed");
  const optional = !partial && failing.every((c) => c.required === false);
  return {
    what: `${checkList(failing.map((c) => c.name))} failed${optional ? ` (not required to merge)` : ""}`,
    base: onBase.length === failing.length ? "all" : onBase.length ? "some" : failing.every((c) => c.onBase === "passed") ? "none" : null,
    where: onBase.length ? `${onBase.length === failing.length ? (failing.length === 1 ? "it fails" : "they fail") : `${checkList(onBase.map((c) => c.name))} ${onBase.length === 1 ? "fails" : "fail"}`} on ${base} too, so look at ${base} first`
      : failing.every((c) => c.onBase === "passed") ? `${failing.length === 1 ? "it passes" : "they pass"} on ${base}` : "",
  };
}
// One failing check shared by several of your open pull requests into one branch, or by a pull request and
// the branch itself: looking there once can save looking in each. Most pull requests first.
function sharedChecks(openPrs) {
  const groups = new Map();
  for (const s of openPrs || []) {
    if (!s.own || s.checks !== "failed") continue;
    for (const c of s.blockers?.failing || []) {
      const key = JSON.stringify([s.repo, s.blockers.base, c.name]);
      if (!groups.has(key)) groups.set(key, { repo: s.repo, base: s.blockers.base, name: c.name, onBase: c.onBase, prs: [] });
      groups.get(key).prs.push(s);
    }
  }
  return [...groups.values()].filter((g) => g.prs.length > 1 || g.onBase === "failed")
    .sort((a, b) => Number(b.onBase === "failed") - Number(a.onBase === "failed") || b.prs.length - a.prs.length || a.name.localeCompare(b.name));
}
// Your open pull requests into one branch that change a file in common, most shared files first. A shared
// file can conflict once the first one merges; whether it will depends on the lines, which are not read.
function openOverlaps(openPrs) {
  const read = (openPrs || []).filter((s) => s.own && s.blockers?.files);
  const pairs = [];
  read.forEach((a, i) => {
    const paths = new Set(a.blockers.files.paths);
    for (const b of read.slice(i + 1)) {
      if (a.repo !== b.repo || a.blockers.base !== b.blockers.base) continue;
      const shared = b.blockers.files.paths.filter((p) => paths.has(p));
      if (shared.length) pairs.push({ repo: a.repo, base: a.blockers.base, shared, ...mergeOrder(a, b) });
    }
  });
  return pairs.sort((x, y) => y.shared.length - x.shared.length || x.repo.localeCompare(y.repo) || x.first.number - y.first.number);
}
// Which of two overlapping pull requests to merge first, and the first difference that decides it.
function mergeOrder(a, b) {
  const tests = [
    [(s) => Number(Boolean(s.blockers.conflict)), (_, later) => `#${later.number} already conflicts with ${later.blockers.base}`],
    [(s) => Number(Boolean(s.draft)), (_, later) => `#${later.number} is a draft`],
    [(s) => Number(s.checks !== "passed"), (first) => `#${first.number} passed its checks`],
    [(s) => s.blockers.files.count, (first) => `#${first.number} changes fewer files`],
    [(s) => -s.days, (first) => `#${first.number} is older`],
  ];
  for (const [value, why] of tests) {
    const gap = value(a) - value(b);
    if (gap) return gap < 0 ? { first: a, later: b, reason: why(a, b) } : { first: b, later: a, reason: why(b, a) };
  }
  return { first: a, later: b, reason: "either order works" };
}
// The folder and the file name say enough, and a whole path can be longer than the line.
const pathLabel = (path) => path.split("/").slice(-2).join("/").slice(-60);
const STUCK_STEPS = {
  "changes-requested": ({ stuck: w, lastCommitAt }, ago) => {
    const pushed = lastCommitAt ? Date.parse(lastCommitAt) > Date.parse(w.since) : null;
    return `${w.by} requested changes ${ago} ago${pushed == null ? "" : pushed ? ", with a commit since" : ", no commit since"}: ${pushed ? `ask ${w.by} to review again` : "push the fix or reply"}`;
  },
  "review-requested-of-you": ({ stuck: w }, ago) => `opened by ${w.by}, waiting ${ago} for your review: review it, or reply with when you will`,
  "reply-owed": ({ stuck: w }, ago) => `${w.by} wrote last, ${ago} ago: answer or resolve the thread`,
  "merge-conflict": ({ stuck: w, agent, blockers }, ago) => {
    const failed = failingAdvice(blockers || undefined);
    return `conflicts with ${w.base}, last commit ${ago} ago: ${agent ? `have the agent update the branch from ${w.base} and resolve it` : `update the branch from ${w.base} and resolve it`}${failed ? `. ${failed.what} as well` : ""}`;
  },
  "checks-failed": ({ agent, blockers }, ago) => {
    const back = `${agent ? "send it back to the agent" : "fix it"} or close it`;
    const failed = failingAdvice(blockers || undefined);
    if (!failed) return `a check failed on the last commit, made ${ago} ago: ${back}`;
    return `${failed.what} on the last commit, made ${ago} ago${failed.where ? `; ${failed.where}` : ""}${failed.base === "all" ? "" : failed.base === "some" ? `, then ${back}` : `: ${back}`}`;
  },
  "passed-waiting": ({ stuck: w, guard, workKind }, ago) => {
    const setup = requiresCheck(guard) ? "The default branch already requires a check."
      : guard?.requiredCheck === "none" ? "The default branch has no required check." : "Check requirements were not read.";
    const deps = workKind.kind === "deps" ? " This looks like a dependency update. Check compatibility." : "";
    return `checks passed on the last commit, made ${ago} ago: ${lowerFirst(PASSED_STEPS[w.reason])}. ${setup}${deps}`;
  },
  "draft-idle": ({ stuck: w }) => `a draft with no commit for ${plural(Math.floor(w.days), "day")}: mark it ready for review, or close it with a one-line reason`,
};

const SUGGESTION_RULES = [
  {
    id: "unstick-open-prs", area: "Pull requests", source: "Pull requests, review requests, and conversations",
    title: "Move the pull requests that wait on you",
    check: ({ openPrs, waits: { stuck, gaps } }) => {
      if (!openPrs) return { unavailable: "The search for pull requests you opened, review requests, and conversations did not load." };
      const limit = gaps.length ? `What waits on you is not fully known: ${gaps.join(", ")}.` : "";
      if (stuck.length < SUGGEST_PENDING_MIN) return limit ? { unavailable: limit } : null;
      const counts = Object.entries(STUCK_KINDS).map(([kind, label]) => [stuck.filter((s) => s.stuck.kind === kind).length, label])
        .filter(([n]) => n).map(([n, label]) => `${n} ${label}`);
      const settled = stuck.filter((s) => s.stuck.kind === "checks-failed" || s.stuck.kind === "passed-waiting");
      const checked = settled.length > 0;
      const unnamed = settled.filter((s) => s.blockers?.conflict == null || (s.stuck.kind === "checks-failed" && !s.blockers.failing?.length)).length;
      return {
        tone: "info", now: true,
        basis: `${plural(openPrs.length, "open pull request")} you opened, were asked to review, or have a reply waiting on`,
        targets: stuck.slice(0, SUGGEST_TARGETS).map((s) => ref(`${prLabel(s)}${s.draft ? " (draft)" : ""}${s.agent ? ` (${s.agent})` : ""}: ${STUCK_STEPS[s.stuck.kind](s, durationLabel(s.hours))}`, s.repo, s.number)),
        seen: `${limit ? "At least " : ""}${plural(stuck.length, "open pull request")} have waited on you for ${SUGGEST_WAITING_DAYS} days or more: ${counts.join(", ")}.`
          + (checked ? ` Check results use the last commit date.${unnamed ? ` On ${plural(unnamed, "pull request")}, the failing check's name or a conflict with the base branch could not be read.` : ""}` : "")
          + (limit ? ` ${limit}` : ""),
        act: [["Start at the top of Where: each line names what that pull request waits on and the next step. Close any you no longer mean to finish with a one-line reason, so nobody keeps waiting on it."]],
      };
    },
  },
  {
    id: "fix-shared-check", area: "Pull requests", source: "Pull requests you opened",
    title: "Look for one cause behind a check that keeps failing",
    check: ({ openPrs, prInfo }) => {
      if (!prInfo) return { unavailable: "The search for pull requests you opened did not load." };
      const failed = openPrs.filter((s) => s.own && s.checks === "failed");
      const unread = failed.filter((s) => !s.blockers?.failing?.length).length;
      const groups = sharedChecks(openPrs);
      const limit = unread ? `The failing check could not be read on ${plural(unread, "open pull request")}.` : "";
      if (!groups.length) return limit ? { unavailable: limit } : null;
      const [g] = groups;
      const broken = g.onBase === "failed";
      const more = groups.length - 1;
      const where = ({ repo, base, name, onBase, prs }) => `${repo} ${prs.slice(0, 3).map((s) => `#${s.number}`).join(", ")}${prs.length > 3 ? ` and ${prs.length - 3} more` : ""}: ${checkList([name])} fails${onBase === "failed" ? `, and on ${base} too` : ""}`;
      return {
        tone: "info", now: true,
        title: broken ? `Fix ${g.base} before the pull requests that fail with it` : undefined,
        basis: `${plural(failed.length - unread, "open pull request")} you opened with a failing check that could be read`,
        targets: groups.slice(0, SUGGEST_TARGETS).map((x) => ref(where(x), x.repo, x.prs[0].number)),
        seen: `${checkList([g.name])} fails on ${plural(g.prs.length, "open pull request")} of yours into ${g.base} in ${g.repo}${broken ? `, and on the latest commit of ${g.base} itself`
          : g.onBase === "passed" ? `, and passes on the latest commit of ${g.base}` : `. Its result on ${g.base} could not be read`}.${more ? ` ${plural(more, "other check")} ${more === 1 ? "fails" : "fail"} in more than one place too.` : ""}${limit ? ` ${limit}` : ""}`,
        act: [[broken
          ? `Open the failed run on ${g.base} and compare its error with the one on a pull request below. If they match, fix ${g.base}, then update the pull requests from it before sending any back. The same check can fail for different reasons.`
          : `Compare the error in two of these before working on each alone. The same error points to something they share, such as a dependency, a service the check calls, or a flaky step. Different errors go back one by one.${g.onBase === "passed" ? "" : ` Check whether it fails on ${g.base} too.`}`]],
      };
    },
  },
  {
    id: "trace-follow-up-fixes", area: "Quality", source: "Pull requests you opened", patterns: ["fixes-follow-merges", "agent-leak-fixes"],
    title: "Find what your follow-up fixes have in common",
    check: ({ outcomes }) => {
      if (!outcomes) return { unavailable: "The search for pull requests you opened did not load." };
      const r = outcomes.rework;
      if (r.settled < REWORK_MIN_SETTLED) return { short: `Needs ${REWORK_MIN_SETTLED} merged pull requests you opened that are at least ${REWORK_HOURS / 24} days old; ${r.settled} loaded.` };
      if (r.followed < 2 || r.rate < REWORK_RATE - RATIO_EPSILON) return null;
      const START = {
        agent: "Start with agent pull requests: ask for a test that fails without the change in the same pull request, and run it before you merge.",
        size: "Start with the larger ones: split the next large change so each part can be checked on its own.",
        review: "For merges nobody reviewed, check which status checks the target branch required and read the whole diff before the next merge.",
        "ai-review": "Start with the merges no AI reviewer read: turn on automatic AI review for every pull request you open, so the next one gets a second reader before you merge.",
        "ai-threads": "Start with merges that still have an open AI review thread. Check when it opened and whether a change addressed it.",
        checks: "For merges that now show no passing check, compare the test results with what the target branch required at merge time.",
        speed: "Start with the quick merges: let the checks finish and reopen the diff once before merging.",
        late: "Start with the late-night merges: open them as drafts and merge the next day.",
      };
      // Each line of advice is aimed at side a of its comparison, so it only fits when a is the higher side.
      const g = r.standouts.find((x) => x.a.followed / x.a.n > x.b.followed / x.b.n);
      const aimed = g ? [[START[g.key]]] : [];
      const also = outcomes.revisited.list;
      return {
        tone: "warn", confirmed: r.standouts.length > 0, evidence: [r.followed, r.settled, REWORK_RATE],
        basis: `${plural(r.settled, "merged pull request")} you opened, each at least ${REWORK_HOURS / 24} days old`,
        targets: r.examples.map((e) => ref(`${prLabel(e)}${e.lines != null || e.agent ? ` (${[e.lines != null ? `${lines(e.lines)} lines` : "", e.agent ? "agent" : ""].filter(Boolean).join(", ")})` : ""}: #${e.by} followed after ${durationLabel(e.hours)}`, e.repo, e.number))
          .concat(also.map((e) => ref(`${prLabel(e)}: #${e.by} mentions it, opened ${durationLabel(e.hours)} later`, e.repo, e.by))),
        why: [["DORA measures the instability of software delivery partly by change fail rate: the share of deployments that need immediate intervention afterwards, likely a rollback or a hotfix.", "dora-metrics"]],
        seen: `Fix or revert titles named ${r.followed} of your ${plural(r.settled, "settled merge")} within ${REWORK_HOURS / 24} days. ${reworkStandout(r)} A reference alone cannot establish the cause or whether anything was deployed.${also.length ? ` ${plural(also.length, "more merge")} ${also.length === 1 ? "was" : "were"} mentioned by a pull request opened within ${REWORK_HOURS / 24} days, which can be a correction or only the next step; ${also.length === 1 ? "it is" : "they are"} not counted here.` : ""}`,
        act: [
          ["Compare the diffs for each pair. For confirmed mistakes, record what the first change missed. Add a regression check for the most common miss."],
          ...aimed,
        ],
      };
    },
  },
  {
    id: "limit-open-work", area: "Flow", source: "Pull requests you opened", patterns: ["open-work-slows-merges"],
    title: "Finish open pull requests before opening the next",
    check: ({ outcomes, chance }) => {
      if (!outcomes) return { unavailable: "The search for pull requests you opened did not load." };
      const f = outcomes.flow;
      if (outcomes.merged < CORRELATION_MIN_MERGES) return { short: `Needs ${CORRELATION_MIN_MERGES} merged pull requests you opened; ${outcomes.merged} loaded.` };
      // No correlation exists when open work never varied, which is itself nothing to act on.
      if (!f.load || !(passes(chance, "open-work", f.load.p) && f.load.rho >= CORRELATION_MIN_RHO) || !f.split) return null;
      const limit = Math.floor(f.split.cut) + 1;
      return {
        tone: "info", confirmed: true,
        basis: `${plural(f.load.n, "merged pull request")} you opened`,
        targets: f.openNow.slice(0, SUGGEST_TARGETS).map((o) => ref(`${prLabel(o)}${o.draft ? " (draft)" : ""}: open ${plural(Math.floor(o.days), "day")}`, o.repo, o.number)),
        seen: `${flowText(f, true)}${f.peak ? ` You had up to ${f.peak.count} open at once, on ${f.peak.at}.` : ""} Busy stretches can cause both, so this is a pattern to test, not a proven cause.`,
        why: [["DORA's guidance for teams says that spreading people across several tasks makes tasks take longer to finish, and that its research shows limits on work in process help improve software delivery performance.", "dora-wip"]],
        act: [[`Try a limit of ${plural(limit, "open pull request")} for two weeks. At the limit, merge or close the oldest before you open another, then compare your time to merge here.`]],
      };
    },
  },
  {
    id: "merge-finished-work", area: "Flow", source: "Pull requests you opened", patterns: ["merges-wait-after-work"],
    // When agent work makes up most of the wait, the agent card says what to do about it, with auto-merge.
    fold: ({ agents }) => (agents?.wait && agents.wait.n * 2 >= (agents.total.merged + agents.own.merged) ? ["auto-merge-agent-work", "limit-open-work"] : "limit-open-work"),
    title: "Merge finished pull requests before they sit",
    check: ({ outcomes, chance }) => {
      if (!outcomes) return { unavailable: "The search for pull requests you opened did not load." };
      const s = outcomes.split;
      if (!s) {
        return outcomes.merged >= SPLIT_MIN_MERGES && outcomes.commits.read === 0
          ? { unavailable: "Last-commit times did not load, so time to merge cannot be split into work and waiting." }
          : { short: `Needs ${SPLIT_MIN_MERGES} merged pull requests you opened with a last-commit time; ${outcomes.commits.read} loaded.` };
      }
      if (!(s.waitingShare >= 0.5)) return null;
      const w = s.waitingLoad;
      const tracks = Boolean(w && passes(chance, "waiting", w.p) && w.rho >= CORRELATION_MIN_RHO);
      return {
        tone: "info", confirmed: tracks,
        basis: `${plural(s.n, "merged pull request")} you opened with a last-commit time`,
        targets: s.idle.map((o) => ref(`${prLabel(o)}: merged ${durationLabel(o.waiting)} after its last commit`, o.repo, o.number)),
        seen: `${share(s.waitingShare)} of the hours your merged pull requests spent open came after their last commit. Per pull request, the median was ${durationLabel(s.workingHours)} from opening to the last commit and ${durationLabel(s.waitingHours)} from the last commit to the merge.${tracks ? ` The wait grew with the number of your other pull requests open (ρ ${w.rho.toFixed(2)}).` : ""} A last commit is not always the end of the work: a review can still ask for changes.`,
        why: [["DORA's guidance for teams says that spreading people across several tasks makes tasks take longer to finish, and that its research shows limits on work in process help improve software delivery performance.", "dora-wip"]],
        act: [["When the last commit of a pull request is in and its checks pass, merge it or ask for the review that day, before you start something new. The pull requests below waited longest."]],
      };
    },
  },
  {
    id: "review-before-merge", area: "Review", source: "Pull requests you opened", patterns: ["unreviewed-lines", "no-human-review", "merges-without-checks", "agent-leak-checks", "agent-setup"],
    title: "Get a second look before merging",
    check: ({ review, outcomes, agents }) => {
      if (!review) return { unavailable: "The search for pull requests you opened did not load." };
      if (review.merged < SUGGEST_MIN_MERGES) return { short: `Needs ${SUGGEST_MIN_MERGES} merged pull requests you opened; ${review.merged} loaded.` };
      if (review.noHuman / review.merged < 0.5) return null;
      // Working alone, asking for a colleague's approval is advice nobody can follow. The second reader
      // is an AI reviewer and a required check, and the card is quiet once nearly every merge had one.
      if (agents?.solo.solo) return soloGate(agents, outcomes);
      const bots = review.botOnly ? ` ${review.botOnly} had only bot reviews.` : "";
      const cut = review.truncated ? ` ${plural(review.truncated, "pull request")} had more than 10 reviews, and only the first 10 were read.` : "";
      const approved = review.states ? ` ${review.approvedBeforeMerge} had an approval from another person before merging.` : "";
      const seen = `${review.noHuman} of your ${plural(review.merged, "merged pull request")} had no review from another person.${approved}${bots}${cut}${reworkNote(outcomes, "review")}`;
      const basis = `${plural(review.merged, "merged pull request")} you opened`;
      const tone = backedByOutcomes(outcomes, "review") ? "warn" : "info";
      const evidence = [review.noHuman, review.merged, 0.5];
      // Rulesets are set per repository, so name the repositories where unreviewed merges collect.
      const targets = review.byRepo.filter((r) => r.noHuman).sort((a, b) => b.noHuman - a.noHuman || a.repo.localeCompare(b.repo))
        .slice(0, SUGGEST_TARGETS).map((r) => ref(`${r.repo}: ${r.noHuman} of ${plural(r.merged, "merge")} with no review from another person`, r.repo));
      if (!review.reviewers.length && !review.truncated) {
        return {
          tone, basis, targets, evidence,
          seen: `${seen} Nobody else reviewed your pull requests in this window.`,
          why: [
            ["GitHub does not let authors approve their own pull requests, so a required approval has to come from someone else.", "gh-approve"],
            RULESET_CHECK,
          ],
          act: [...checkSteps(targets.map((t) => t.repo), checkSources(agents)).actions, ["Read the whole diff under Files changed before you merge."]],
        };
      }
      return {
        tone, basis, targets, evidence,
        seen: `${seen}${review.selfMerged ? ` You merged ${review.selfMerged} yourself.` : ""}`,
        why: [["At Microsoft, finding defects was the main reason developers gave for review, but reviews turned out less about defects than expected and also spread knowledge, team awareness, and alternative solutions.", "bacchelli-2013"]],
        act: [["Check whether the target branch requires an approval. If it does not, consider requiring one in a ruleset.", "gh-rulesets"]],
      };
    },
  },
  {
    id: "review-agent-branches", area: "Review", source: "Pull requests", patterns: ["agent-skip-review"], fold: "review-before-merge",
    title: "Review agent pull requests like a colleague's work",
    check: ({ prPatterns: p, outcomes, chance, agents }) => {
      if (!p) return { unavailable: "No pull request details loaded." };
      const a = p.agent;
      if (a.count < SUGGEST_MIN_MERGES) return { short: `Needs ${SUGGEST_MIN_MERGES} merged agent pull requests; ${a.count} loaded.` };
      const o = p.other;
      const gap = o.count >= SUGGEST_MIN_MERGES && a.unreviewed / a.count - o.unreviewed / o.count >= 0.3 - RATIO_EPSILON;
      if (a.unreviewed / a.count < 0.5 && !gap) return null;
      // Only when the share itself is what fired: a gap over other merges has its own chance check.
      const evidence = a.unreviewed / a.count >= 0.5 ? [a.unreviewed, a.count, 0.5] : null;
      // Working alone, the agent's own check is the review that scales: the operator reads, the check proves.
      if (agents?.solo.solo) {
        const t = agents.total;
        const checksRead = t.checksKnown >= CHECK_MIN;
        // Nearly every agent merge already went in behind a passing check, which is what this card asks for.
        if (checksRead && t.checksPassed / t.checksKnown >= GATE_COVERED - RATIO_EPSILON && !backedByOutcomes(outcomes, "agent")) return null;
        const checkSeen = checksRead ? ` Checks passed on the last commit of ${t.checksPassed} of ${plural(t.checksKnown, "agent merge")} whose result could be read.` : "";
        return {
          tone: backedByOutcomes(outcomes, "agent") ? "warn" : "info", confirmed: gap && passes(chance, "agent-review", p.agentReviewP), evidence,
          title: "Give each agent a check to run before you read its diff",
          basis: `${plural(a.count, "agent merge")}${o.count ? ` and ${plural(o.count, "other merge")}` : ""}`,
          targets: p.largestUnreviewedAgent.map((r) => ref(`${prLabel(r)}: ${lines(r.lines)} lines, no recorded review`, r.repo, r.number)),
          seen: `${a.unreviewed} of ${plural(a.count, "agent merge")} had no recorded review from anyone, AI reviewers included${o.count ? `, against ${o.unreviewed} of ${o.count} other merges` : ""}.${checkSeen} You work alone, so nobody else will catch what the agent missed.${reworkNote(outcomes, "agent")}`,
          why: [
            AGENT_NEEDS_CHECK,
            ["In 567 Claude Code pull requests across 157 open-source projects, 83.8% were merged, but only 54.9% of those went in without further changes.", "watanabe-2025"],
          ],
          act: [["Check which tests the target branch requires. Put the command that runs them in the agent instructions and have the agent fix failures before review.", "gh-rulesets"]],
        };
      }
      return {
        tone: backedByOutcomes(outcomes, "agent") ? "warn" : "info", confirmed: gap && passes(chance, "agent-review", p.agentReviewP), evidence,
        basis: `${plural(a.count, "agent merge")}${o.count ? ` and ${plural(o.count, "other merge")}` : ""}`,
        targets: p.largestUnreviewedAgent.map((r) => ref(`${prLabel(r)}: ${lines(r.lines)} lines, no recorded review`, r.repo, r.number)),
        seen: `${a.unreviewed} of ${plural(a.count, "agent merge")} had no recorded review${o.count ? `, against ${o.unreviewed} of ${o.count} other merges` : ""}. Agent pull requests are recognised by branch prefix, such as claude/ or codex/, or by a commit an agent authored.${reworkNote(outcomes, "agent")}`,
        why: [
          ["In a 47-person study, participants with an AI code assistant wrote less secure code on four of five tasks, and were more likely to believe it was secure.", "perry-2023"],
          ["GitHub's own coding agent is set up so the person who asked for its pull request cannot approve it.", "gh-copilot-risks"],
        ],
        act: [["Read the agent’s diff and confirm which tests and code scans the target branch requires before merging.", "gh-rulesets"]],
      };
    },
  },
  {
    id: "brief-agents", area: "Agents", source: "Pull requests you opened", patterns: ["agent-yield", "agent-rounds"],
    title: "Brief agents before they start, where their pull requests get closed",
    // Fires on agent pull requests that were closed unmerged, or that took more commits once they were open.
    check: ({ agents }) => {
      if (!agents) return { unavailable: "The search for pull requests you opened did not load." };
      const t = agents.total;
      const finished = t.merged + t.closed;
      if (finished < AGENT_MIN_FINISHED && t.commitsKnown < AGENT_WAIT_MIN) return { short: `Needs ${AGENT_MIN_FINISHED} finished agent pull requests you opened; ${finished} loaded.` };
      const closedHit = finished >= AGENT_MIN_FINISHED && t.closed / finished >= AGENT_CLOSED_SHARE - RATIO_EPSILON;
      const roundsHit = t.commitsKnown >= AGENT_WAIT_MIN && t.asOpened / t.commitsKnown <= 0.5 + RATIO_EPSILON;
      if (!closedHit && !roundsHit) return null;
      const per = agents.agents.filter((a) => a.merged + a.closed).map((a) => `${a.name} ${a.closed} of ${a.merged + a.closed}`).join(", ");
      const own = agents.own.merged + agents.own.closed;
      const rounds = t.commitsKnown >= AGENT_WAIT_MIN
        ? `${t.commitsKnown - t.asOpened} of ${plural(t.commitsKnown, "merged agent pull request")} took more commits after opening${agents.own.commitsKnown ? `, against ${agents.own.commitsKnown - agents.own.asOpened} of ${agents.own.commitsKnown} on your own branches` : ""}. An agent that opens its pull request early and keeps working counts here too.` : "";
      const closed = `${t.closed} of ${plural(finished, "finished agent pull request")} closed without merging (${per}).${own ? ` On your own branches, ${agents.own.closed} of ${own}.` : ""} Closing the spare attempts when you run several at one task also counts here, so judge this against how you use them.`;
      const partial = agents.branchUnknown ? ` Agent work could be told apart on ${agents.branchKnown} of the ${plural(agents.opened, "pull request")} you opened.` : "";
      return {
        tone: "info",
        evidence: closedHit ? [t.closed, finished, AGENT_CLOSED_SHARE] : [t.commitsKnown - t.asOpened, t.commitsKnown, 0.5],
        title: closedHit ? undefined : "Brief agents before they start, where their pull requests need another round",
        basis: closedHit ? `${plural(finished, "finished agent pull request")} you opened` : `${plural(t.commitsKnown, "merged agent pull request")} you opened with a last-commit time`,
        targets: closedHit ? agents.closedList.slice(0, SUGGEST_TARGETS).map((c) => ref(`${prLabel(c)} (${c.agent}): closed without merging`, c.repo, c.number))
          : (agents.roundsList || []).map((c) => ref(`${prLabel(c)} (${c.agent}): ${c.commits ? `${plural(c.commits, "commit")}, the last` : "a commit"} after it opened`, c.repo, c.number)),
        seen: `${closedHit ? closed : rounds}${closedHit && roundsHit ? ` ${rounds}` : ""}${partial}`,
        why: [
          [roundsHit ? "In 567 Claude Code pull requests across 157 open-source projects, 83.8% were merged, but only 54.9% of those went in without further changes."
            : "In 567 Claude Code pull requests across 157 open-source projects, 83.8% were eventually merged.", "watanabe-2025"],
          ["Repository instructions give Copilot context on how to understand a project and how to build, test, and validate its changes. Its agents also read AGENTS.md files, with the nearest one in the directory tree taking precedence, or a CLAUDE.md or GEMINI.md at the root.", "gh-agent-instructions"],
        ],
        act: [["Before handing a task to an agent, write what done looks like in the issue or prompt: the files in scope, the behavior to keep, and the check that must pass. Keep the standing rules, such as how to build and test, in an AGENTS.md or CLAUDE.md at the repository root so every run starts with them."]],
      };
    },
  },
  {
    id: "work-agent-queue", area: "Agents", source: "Pull requests you opened", patterns: ["agent-queue"],
    title: "Review open agent pull requests with completed checks",
    check: ({ agents, waiting }) => {
      if (!agents) return { unavailable: "The search for pull requests you opened did not load." };
      const q = agents.queue;
      const limits = [waiting?.authoredLimited && "The authored search was incomplete.",
        q?.unread && `Check results could not be read on ${plural(q.unread, "open agent pull request")}.`].filter(Boolean).join(" ");
      if (!q?.open || q.passed.length + q.failing.length < AGENT_QUEUE_MIN) return limits ? { unavailable: limits } : null;
      const row = (r, what) => {
        const v = r.review;
        const notes = [what, v.conflict && "merge conflict", v.needsApproval && "review required", v.incomplete ? "review history incomplete" : v.request && "changes requested",
          v.openThreads && plural(v.openThreads, "open AI thread"), v.afterReview && "commit after review"].filter(Boolean);
        return ref(`${prLabel(r)} (${r.agent}): ${notes.join(", ")}, open ${plural(Math.floor(r.days), "day")}`, r.repo, r.number);
      };
      // The passed ones are already sorted by what they wait on, so the first one's step leads.
      const first = q.passed[0];
      const reason = first && passedReason(first.review);
      const count = (k) => q.passed.filter((r) => passedReason(r.review) === k).length;
      const waits = [["merge-conflict", "a merge conflict"], ["changes-requested", "changes requested"], ["open-ai-threads", "open AI threads"], ["commit-after-review", "a commit after the last review"], ["approval-required", "a required review to get"]]
        .filter(([k]) => count(k)).map(([k, what]) => `${count(k)} ${count(k) === 1 ? "has" : "have"} ${what}`);
      const incomplete = q.passed.filter((r) => r.review.incomplete).length;
      // Conflicts are said only where they were read; the rest still needs a look on GitHub.
      const unreadMerge = q.passed.filter((r) => r.review.conflict == null).length;
      const merge = !unreadMerge ? "" : unreadMerge === q.passed.length ? " Whether they conflict with their base branch could not be read."
        : ` Whether ${unreadMerge} of them ${unreadMerge === 1 ? "conflicts" : "conflict"} with the base branch could not be read.`;
      const advice = q.failing.map((r) => failingAdvice(r.blockers || undefined));
      const held = advice.filter((a) => a?.base === "all").length;
      const named = advice.filter(Boolean).length;
      return {
        tone: "info", now: true,
        title: q.passed.length ? undefined : held === q.failing.length ? "Fix the base branch before sending failing agent pull requests back" : "Send failing agent pull requests back with the failing check",
        basis: `${plural(q.open, "open agent pull request")} you opened`,
        targets: [...q.passed.map((r) => row(r, "checks passed")), ...q.failing.map((r, i) => row(r, advice[i] ? `${advice[i].what}${advice[i].where ? `, ${advice[i].where}` : ""}` : "failing check"))].slice(0, SUGGEST_TARGETS),
        seen: `Among ${plural(q.open, "open agent pull request")}, ${plural(q.passed.length, "non-draft")} passed checks and ${q.failing.length} failed.${waits.length ? ` Of those that passed, ${waits.join(", ")}.` : ""}${incomplete ? ` ${incomplete} ${incomplete === 1 ? "has" : "have"} an incomplete review history, so requested changes there are unknown.` : ""}${limits ? ` ${limits}` : ""}${merge}`,
        why: [
          ["DORA's guidance for teams says that spreading people across several tasks makes tasks take longer to finish, and that its research shows limits on work in process help improve software delivery performance.", "dora-wip"],
          ...(q.passed.length ? [["Auto-merge merges a pull request automatically after all required reviews and status checks pass. It must be enabled for the repository first, and on GitHub Free it is available in public repositories.", "gh-auto-merge"]] : []),
        ],
        act: [
          ...(first ? [[`${PASSED_STEPS[reason]} on ${prLabel(first)} first, then the others in the order listed. ${reason === "review-or-merge-check"
            ? "Passing checks alone cannot establish mergeability." : "Before merging any of them, check reviews and merge requirements on GitHub: passing checks alone cannot establish mergeability."}`]] : []),
          ...(held ? [[`Hold ${held === q.failing.length ? "the failing ones" : `the ${held} whose failing check also fails on the base branch`}: compare the error with the one on the base branch, and fix it there first if they match.`]] : []),
          ...(held < q.failing.length ? [[`${named === q.failing.length ? "Open the failing check on GitHub and give the agent its name and first error" : "Open Checks on GitHub to find the failing check. Give the agent its name"}, or close the pull request and retry from the current default branch.`]] : []),
        ],
      };
    },
  },
  {
    id: "sequence-overlapping-prs", area: "Pull requests", source: "Pull requests you opened",
    title: "Merge pull requests that change the same files in order",
    check: ({ openPrs, prInfo }) => {
      if (!prInfo) return { unavailable: "The search for pull requests you opened did not load." };
      const own = openPrs.filter((s) => s.own);
      const unread = own.filter((s) => !s.blockers?.files).length;
      const pairs = openOverlaps(openPrs);
      const limit = own.length > 1 && unread ? `Changed files could not be read on ${plural(unread, "open pull request")}.` : "";
      if (!pairs.length) return limit ? { unavailable: limit } : null;
      const inPairs = new Set(pairs.flatMap((p) => [p.first, p.later]));
      const cut = [...inPairs].some((s) => s.blockers.files.more);
      return {
        tone: "info", now: true,
        basis: `${plural(own.length - unread, "open pull request")} you opened with readable changed files`,
        targets: pairs.slice(0, SUGGEST_TARGETS).map((p) => ref(`${prLabel(p.first)} before #${p.later.number}: both change ${p.shared.slice(0, 2).map(pathLabel).join(", ")}${p.shared.length > 2 ? ` and ${p.shared.length - 2} more` : ""}; ${p.reason}`, p.repo, p.first.number)),
        seen: `${inPairs.size} of your ${plural(own.length, "open pull request")} change a file that another one into the same branch also changes. That can turn into a conflict once the first one merges. Only file names are compared, so changes to different lines count here too.${cut ? " Only the first 100 files of a pull request are read." : ""}${limit ? ` ${limit}` : ""}`,
        why: [["GitHub's docs say that changes are usually on different lines or in different files, which Git merges without help, and that conflicts often come from different changes to the same line, or from one person editing a file that another deletes.", "gh-merge-conflicts"]],
        act: [["Merge the first of a pair, then update the other from its base branch and let its checks run again before you merge it. Before starting an agent on more work in these files, finish the pair or give it other files."]],
      };
    },
  },
  {
    id: "auto-merge-agent-work", area: "Agents", source: "Pull requests you opened", patterns: ["agent-waits-on-you"],
    title: "Let agent pull requests merge themselves once checks pass",
    check: ({ agents, outcomes }) => {
      if (!agents) return { unavailable: "The search for pull requests you opened did not load." };
      const w = agents.wait;
      if (!w) {
        return outcomes && outcomes.merged >= SPLIT_MIN_MERGES && outcomes.commits.read === 0
          ? { unavailable: "Last-commit times did not load, so the wait after an agent's last commit cannot be read." }
          : { short: `Needs ${AGENT_WAIT_MIN} merged agent pull requests you opened with a last-commit time; ${agents.total.merged} merged in all.` };
      }
      if (!(w.medianHours >= SUGGEST_REVIEW_WAIT_HOURS)) return null;
      return {
        tone: "info",
        basis: `${plural(w.n, "merged agent pull request")} you opened with a last-commit time`,
        targets: w.longest.map((o) => ref(`${prLabel(o)} (${o.agent}): merged ${durationLabel(o.hours)} after its last commit`, o.repo, o.number)),
        seen: `Agent pull requests waited a median of ${durationLabel(w.medianHours)} from their last commit to the merge${w.p75Hours != null ? `, and one in four waited longer than ${durationLabel(w.p75Hours)}` : ""}, across ${plural(w.n, "merge")}.${w.own ? ` Your own branches waited ${durationLabel(w.own.medianHours)} across ${w.own.n}.` : ""} The agent had stopped by then, so this time ran on your review. A review can still ask for changes after the last commit.${agents.total.checksKnown >= CHECK_MIN ? ` Checks passed on the last commit of ${agents.total.checksPassed} of ${plural(agents.total.checksKnown, "agent merge")} whose result could be read; auto-merge has something to wait for only where a check is required.` : ""}`,
        why: [["Auto-merge merges a pull request automatically after all required reviews and status checks pass. It must be enabled for the repository first, and on GitHub Free it is available in public repositories.", "gh-auto-merge"]],
        act: [[autoMergeStep(agents)]],
      };
    },
  },
  {
    id: "route-agents", area: "Agents", source: "Pull requests you opened", patterns: ["agent-versus"],
    title: "Check whether the agents worked on comparable tasks",
    check: ({ agents, chance }) => {
      if (!agents) return { unavailable: "The search for pull requests you opened did not load." };
      const v = agents.versus;
      if (!v) {
        const ready = agents.agents.filter((a) => a.settled >= REWORK_MIN_GROUP).length;
        return { short: `Needs two agents with ${REWORK_MIN_GROUP} merges each at least ${REWORK_HOURS / 24} days old, and 2 follow-up fixes between them; ${ready} ${ready === 1 ? "agent has" : "agents have"} enough merges.` };
      }
      if (v.p == null) return { short: `Too few merges or fixes for a chance check: ${v.a.name} ${v.a.followed} of ${v.a.n}, ${v.b.name} ${v.b.followed} of ${v.b.n}. Even the widest possible gap could not clear 5%.` };
      if (!passes(chance, "agent-versus", v.p)) return null;
      const rate = (x) => x.followed / x.n;
      const [hi, lo] = rate(v.a) >= rate(v.b) ? [v.a, v.b] : [v.b, v.a];
      return {
        tone: "info", confirmed: true,
        basis: `${plural(hi.n + lo.n, "settled merge")} from ${hi.name} and ${lo.name} branches`,
        targets: hi.fixed.slice(0, SUGGEST_TARGETS).map((r) => ref(`${prLabel(r)} (${hi.name}): named by a fix title`, r.repo, r.number)),
        seen: `Fix titles named ${hi.followed} of ${hi.n} ${hi.name} merges and ${lo.followed} of ${lo.n} ${lo.name} merges.${chanceNote(v.p, ...GROUP_CHANCE, true)} The two may have been given different kinds of work, so this compares their results here, not the agents in general.`,
        act: [[`Compare the ${hi.name} examples with similar ${lo.name} changes in the same repository. Check each diff for a real regression and record task size before comparing agents.`]],
      };
    },
  },
  {
    id: "settle-ai-threads", area: "Review", source: "Pull requests you opened", patterns: ["ai-threads"],
    title: "Answer AI review threads before you merge",
    check: ({ agents, outcomes, chance }) => {
      if (!agents) return { unavailable: "The search for pull requests you opened did not load." };
      const th = agents.threads;
      if (!th) return { unavailable: "Review threads load with last-commit times, and those did not load." };
      if (th.merges < THREAD_MIN_MERGES || th.n < THREAD_MIN) return { short: `Needs ${THREAD_MIN_MERGES} merges with an AI review thread and ${THREAD_MIN} threads; ${th.merges} and ${th.n} loaded.` };
      const backed = backedByOutcomes(outcomes, "ai-threads");
      if (!backed && th.open / th.n < THREAD_OPEN_SHARE) return null;
      return {
        tone: backed ? "warn" : "info", confirmed: backed,
        basis: `${plural(th.merges, "merged pull request")} you opened with an AI review thread`,
        targets: th.openList.map((r) => ref(`${prLabel(r)}${r.agent ? ` (${r.agent})` : ""}: ${r.open} of ${plural(r.n, "AI review thread")} open now`, r.repo, r.number)),
        seen: `${th.open} of ${plural(th.n, "AI review thread")} on your merges are still open: no change at that line and not resolved. ${th.withOpen} of ${plural(th.merges, "merge")} have at least one open now.${reworkNote(outcomes, "ai-threads")}`,
        why: [["GitHub's docs say a protected branch can require conversation resolution before merging, so all comments on the pull request must be resolved first.", "gh-conversation-resolution"]],
        act: [
          ["Before you merge, answer each open AI review thread: change the code, or reply with why not and resolve it. For an agent pull request, hand the open threads back to the agent as its next task."],
          ["On the default branch, require conversation resolution before merging, so an open thread holds the merge."],
        ],
      };
    },
  },
  {
    id: "write-agent-instructions", area: "Agents", source: "Repository setup", patterns: ["agent-setup"],
    title: "Write down how to check the work where your agents merge",
    check: ({ agents }) => {
      if (!agents) return { unavailable: "The search for pull requests you opened did not load." };
      if (!agents.setup) return { unavailable: "Repository setup was not read." };
      const busy = agents.setup.rows.filter((r) => r.merges >= AGENT_MIN_MERGES);
      if (!busy.length) return { short: `Needs ${AGENT_MIN_MERGES} agent merges in one repository; the most in one is ${agents.setup.rows[0]?.merges || 0}.` };
      const read = busy.filter((r) => Array.isArray(r.instructions));
      if (!read.length) return { unavailable: `Files at the root of ${busy.slice(0, 2).map((r) => r.repo).join(" and ")} could not be read with this token.` };
      const bare = read.filter((r) => r.instructions.length === 0);
      if (!bare.length) return null;
      const sum = (key) => bare.reduce((n, r) => n + r[key], 0);
      const checkedN = sum("checked");
      return {
        tone: "info",
        basis: `${plural(read.length, "repository", "repositories")} with ${AGENT_MIN_MERGES} or more agent merges whose root files could be read`,
        targets: bare.slice(0, SUGGEST_TARGETS).map((r) => ref(`${r.repo}: ${plural(r.merges, "agent merge")}, no agent instructions at the root`, r.repo)),
        seen: `${bare.length === 1 ? `${bare[0].repo} has` : `${bare.length} repositories have`} ${plural(sum("merges"), "agent merge")} and no AGENTS.md, CLAUDE.md, .github/copilot-instructions.md, or .cursor/rules at the root of the default branch.${checkedN >= CHECK_MIN ? ` Of the ${plural(checkedN, "merge")} there with a readable check result, ${sum("unpassed")} now show no passing check on the last commit.` : ""}`,
        why: [
          ["Claude Code's guide says that when a repository already has a test, a build, or a linter, the single most useful line in its CLAUDE.md is the command that runs it.", "claude-code-practices"],
          ["GitHub's Copilot docs say you can create one or more AGENTS.md files in a repository, and that while Copilot works, the nearest one in the directory tree takes precedence.", "gh-agent-instructions"],
        ],
        act: [["In each repository below, add an AGENTS.md at the root, or the file your agent reads, with the command that builds and tests the code and what a finished pull request must include. Ask the agent to run that command before it opens a pull request."]],
      };
    },
  },
  {
    id: "faster-first-review", area: "Review", source: "Pull requests you opened", patterns: ["first-review-wait"],
    title: "Ask for a reviewer when you open the pull request",
    check: ({ review, agents }) => {
      if (!review) return { unavailable: "The search for pull requests you opened did not load." };
      if (review.withHumanReview < 3) return { short: `Needs 3 of your pull requests with a review from another person; ${review.withHumanReview} loaded.${soloNote(agents)}` };
      // A handful of reviews from one visitor is not a review process to speed up.
      if (agents?.solo.solo) return { short: soloNote(agents).trim() };
      if (!(review.medianFirstReviewHours >= SUGGEST_REVIEW_WAIT_HOURS)) return null;
      return {
        tone: "info",
        basis: `${plural(review.withHumanReview, "pull request")} you opened that another person reviewed`,
        targets: review.byRepo.filter((r) => r.timed >= 2 && r.medianFirstReviewHours >= SUGGEST_REVIEW_WAIT_HOURS)
          .sort((a, b) => b.medianFirstReviewHours - a.medianFirstReviewHours).slice(0, SUGGEST_TARGETS)
          .map((r) => ref(`${r.repo}: median ${durationLabel(r.medianFirstReviewHours)} across ${r.timed}`, r.repo)),
        seen: `Your pull requests waited a median of ${durationLabel(review.medianFirstReviewHours)} for a first review from another person, across ${plural(review.withHumanReview, "pull request")}.${review.p75FirstReviewHours != null ? ` One in four waited longer than ${durationLabel(review.p75FirstReviewHours)}.` : ""} Each wait runs from when the pull request was ready for review, so time as a draft is left out${review.noTimeline ? `, except on ${plural(review.noTimeline, "pull request")} whose timeline did not load` : ""}.`,
        why: [["Google's review guide sets one business day as the maximum time to respond to a review request.", "google-speed"]],
        act: [["Request a reviewer as you open it, or add a CODEOWNERS file so GitHub requests one automatically. Code owners are not requested on drafts until they are marked ready.", "gh-codeowners"]],
        more: ["chaoss-first-response"],
      };
    },
  },
  {
    id: "answer-review-requests", area: "Review", source: "Pull requests you reviewed",
    title: "Answer other people's pull requests within a day",
    // Fires on your past speed, or on review requests to you by name that have already waited a day.
    check: ({ collab, requests }) => {
      if (!collab && !requests) return { unavailable: "The searches for pull requests you reviewed and for review requests did not load." };
      const history = collab && collab.outTimed >= SUGGEST_OUT_MIN ? collab : null;
      const slow = history && history.outMedianHours >= SUGGEST_REVIEW_WAIT_HOURS;
      const pending = requests ? requests.items.filter((r) => timedRequest(r) && r.hours >= REQUEST_LATE_HOURS) : [];
      const asked = pending.length >= SUGGEST_PENDING_MIN;
      if (!slow && !asked) {
        if (!history) return { short: `Needs ${SUGGEST_OUT_MIN} pull requests by others with a readable time for your first review (${collab ? `${collab.outTimed} loaded` : "that search did not load"}), or ${SUGGEST_PENDING_MIN} review requests to you by name that have waited a day (${pending.length} ${pending.length === 1 ? "has" : "have"}).` };
        return null;
      }
      const seen = [];
      if (slow) seen.push(`Your first review on other people's pull requests came a median of ${durationLabel(history.outMedianHours)} ${history.outClocks.request || history.outClocks.ready ? "after you were asked or they were ready for review" : "after they were opened"}, across ${plural(history.outTimed, "pull request")}.${history.outP75Hours != null ? ` One in four took longer than ${durationLabel(history.outP75Hours)}.` : ""} ${clockText(history.outClocks, "your")}`);
      if (asked) seen.push(`${plural(pending.length, "open review request")} to you by name ${pending.length === 1 ? "has" : "have"} waited a day or more since the ask. The oldest request, on ${prLabel(pending[0])}, came ${durationLabel(pending[0].hours)} ago.`);
      const basis = [slow ? `${plural(history.outTimed, "pull request")} by other people that you reviewed` : "", asked ? `${plural(requests.items.filter((r) => r.direct).length, "open review request")} to you by name` : ""].filter(Boolean);
      const people = slow ? history.people.filter((p) => p.outTimed >= 2 && p.outMedianHours >= SUGGEST_REVIEW_WAIT_HOURS)
        .sort((a, b) => b.outMedianHours - a.outMedianHours).map((p) => `${p.login}: median ${durationLabel(p.outMedianHours)} across ${p.outTimed}`) : [];
      return {
        tone: "info", now: asked,
        source: asked ? (slow ? "Pull requests you reviewed, and review requests" : "Review requests") : undefined,
        basis: basis.join(", and "),
        targets: [...pending.map((r) => ref(`${prLabel(r)}: asked ${durationLabel(r.hours)} ago, by ${r.author}`, r.repo, r.number)), ...people].slice(0, SUGGEST_TARGETS),
        seen: seen.join(" "),
        why: [["Google's review guide sets one business day as the maximum time to respond to a review request.", "google-speed"]],
        act: [["Set one or two fixed times a day to clear your review requests. When a full review has to wait, reply with when you will get to it."]],
      };
    },
  },
  {
    id: "spread-reviews", area: "Review", source: "Pull requests you opened", patterns: ["one-reviewer"],
    title: "Spread reviews beyond one person",
    check: ({ review, agents }) => {
      if (!review) return { unavailable: "The search for pull requests you opened did not load." };
      if (review.withHumanReview < 4 || !review.reviewers.length) return { short: `Needs 4 of your pull requests with a review from another person; ${review.withHumanReview} loaded.${soloNote(agents)}` };
      if (agents?.solo.solo) return { short: soloNote(agents).trim() };
      if (review.topReviewerShare < 0.6) return null;
      const [name, count] = review.reviewers[0];
      return {
        tone: "info",
        basis: `${plural(review.withHumanReview, "pull request")} you opened that another person reviewed`,
        seen: `${name} reviewed ${plural(count, "pull request")} of yours, ${share(review.topReviewerShare)} of all reviewer visits.`,
        why: [["In a reviewer-recommendation study, picking reviewers by ownership alone concentrated knowledge in a few people; balancing expertise with spreading knowledge cut the files at risk from turnover by 28%.", "mirsaeedi-2020"]],
        act: [["Name a second owner for your busiest paths in CODEOWNERS, or, in an organization, have a team assign reviewers by round robin or load balance.", "gh-team-review"]],
      };
    },
  },
  {
    id: "smaller-prs", area: "Pull requests", source: "Pull requests", patterns: ["larger-slower"],
    title: "Split large pull requests",
    check: ({ prPatterns: p, outcomes, chance }) => {
      if (!p) return { unavailable: "No pull request details loaded." };
      if (!p.smaller || !p.larger) return { short: `Needs 6 merged pull requests; ${p.merged} loaded.` };
      const { smaller: s, larger: l } = p;
      const slow = s.medianHours > 0 && l.medianHours != null && l.medianHours / s.medianHours >= 2;
      const big = p.all.medianSize >= SUGGEST_LARGE_LINES;
      if (!slow && !big) return null;
      const skew = Math.abs(l.agent - s.agent) / l.count >= 0.3
        ? ` Agent pull requests make up ${l.agent} of the larger half and ${s.agent} of the smaller, so who wrote the change may explain part of the gap.` : "";
      const seen = slow
        ? `The larger half of loaded merges (median ${lines(l.medianSize)} lines) took ${durationLabel(l.medianHours)} to merge, the smaller half (${lines(s.medianSize)} lines) ${durationLabel(s.medianHours)}.${skew}`
        : `Loaded merges changed a median of ${lines(p.all.medianSize)} lines.`;
      const c = p.sizeVsTime;
      return {
        tone: "info", confirmed: Boolean(c && passes(chance, "size-time", c.p) && c.rho >= CORRELATION_MIN_RHO),
        basis: `${plural(p.merged, "merged pull request")}`,
        targets: p.largest.map((r) => ref(`${prLabel(r)}: ${lines(r.lines)} lines`, r.repo, r.number)),
        seen: seen + correlationText(c, Boolean(c) && passes(chance, "size-time", c.p)) + reworkNote(outcomes, "size"),
        why: [
          ["Google's review guide says small changes are reviewed more quickly and more thoroughly, and are less likely to introduce bugs.", "google-small-cls"],
          ["Across 100 open-source projects, though, pull request size was only weakly related to time to merge, so your own numbers are the better guide.", "kudrjavets-2022"],
        ],
        act: [l.agent * 2 > l.count
          // An agent's pull request is as large as the task it was given, so the split happens in the brief.
          ? ["Most of the larger half are agent pull requests. Give each agent task one concern, and ask the agent to put refactors, renames, and generated files in pull requests of their own, stacked one on another where they depend."]
          : ["Split by concern: refactors, renames, and generated files in their own pull requests, and dependent changes stacked one on another."]],
      };
    },
  },
  {
    id: "settle-stale-prs", area: "Pull requests", source: "Pull requests you opened", patterns: ["open-too-long", "slow-rarely-merge", "unfinished-work-slower"],
    // Mostly open agent pull requests: the agent queue card already lists them by what each waits on.
    fold: ({ outcomes }) => (outcomes?.baseline && mostlyAgents(outcomes.overdue) ? "work-agent-queue" : null),
    title: "Settle pull requests that have been open for weeks",
    check: ({ prInfo, outcomes, chance, openPrs }, { me, nowTime }) => {
      if (!prInfo) return { unavailable: "The search for pull requests you opened did not load." };
      const asked = new Map((openPrs || []).filter((s) => s.stuck?.kind === "changes-requested").map((s) => [prKey(s.repo, s.number), s.stuck]));
      const askedOf = (r) => asked.get(prKey(r.repo, r.number));
      // A draft already reads as unfinished, so it is never told to become one.
      const act = (list) => {
        const drafts = list.filter((r) => r.draft).length;
        const changes = list.filter(askedOf).length;
        return [
          ...(changes ? [[`${changes === 1 ? "One of these has" : `${changes} of these have`} changes requested as the latest review: push the fix or answer the reviewer before deciding ${changes === 1 ? "it" : "them"}.`]] : []),
          ...(drafts < list.length ? [[`Decide each ${drafts ? "ready one" : "one"}: merge it, close it with a one-line reason, or convert it to a draft so it stops reading as ready.`, "gh-draft"]] : []),
          ...(drafts ? [["Decide each draft: mark it ready for review once it is, or close it with a one-line reason.", "gh-draft"]] : []),
          ["Where outside contributors open pull requests, actions/stale can label inactive ones and close them later.", "actions-stale"],
        ];
      };
      // Where enough of your own pull requests were watched past this one's age, say what became of them.
      // Where too few finished after that age, say so, so a missing share does not read as a better outlook.
      const laterNote = (r) => (r.later ? `; of yours open this long, ${laterShares(r.later)} (${r.later.ended} finished in between)`
        : outcomes?.lifetime ? "; too few of yours lasted this long and finished to compare" : "");
      const conflicts = new Map((openPrs || []).filter((s) => s.blockers?.conflict).map((s) => [prKey(s.repo, s.number), s.blockers.base]));
      const conflictNote = (r) => (conflicts.has(prKey(r.repo, r.number)) ? `, conflicts with ${conflicts.get(prKey(r.repo, r.number))}` : "");
      const changesNote = (c) => (c ? `, changes requested by ${c.by} ${durationLabel((nowTime - Date.parse(c.since)) / 36e5)} ago` : "");
      const target = (r) => ref(`${prLabel(r)}${r.draft ? " (draft)" : ""}${r.agent ? ` (${r.agent})` : ""}: open ${plural(Math.floor(r.days), "day")}${changesNote(askedOf(r))}${conflictNote(r)}${laterNote(r)}`, r.repo, r.number);
      // Mostly agent work: rerunning the task is often cheaper than reviving a stale branch.
      const agentAct = (list) => (mostlyAgents(list)
        ? [["Most of these are agent pull requests. Close any you would not merge as they are and rerun the task from the current default branch with a sharper brief, instead of rebasing an old attempt."]] : []);
      // With enough merges of your own, "too long" is measured against them, not against a fixed two weeks.
      const b = outcomes?.baseline;
      if (b) {
        const over = outcomes.overdue;
        if (!over.length || (over.length < 2 && over[0].days < 7)) return null;
        // Your own record says which of these are unlikely to merge as they stand.
        // Counting every one still open at that later age as a merge, so merges after it cannot lift the share past the line.
        const isUnlikely = (r) => Boolean(r.later && r.later.chance + r.later.open <= LIFETIME_UNLIKELY + RATIO_EPSILON);
        const unlikely = over.filter(isUnlikely);
        const unlikelyAct = unlikely.length ? [[`Your own record is against ${unlikely.length} of the ${over.length}: of your pull requests that stayed open that long, an estimated one in four or fewer merged, even if every one still open goes on to. It rests on a handful of pull requests, so take it as a prompt to decide whether you still mean to finish ${unlikely.length === 1 ? "it" : "them"}, not as a verdict.`]] : [];
        // Oldest first, as before. Only one your record favours steps back, so the oldest are never pushed off the list.
        const favoured = (r) => Boolean(r.later && !isUnlikely(r));
        const listed = [...over.filter((r) => !favoured(r)), ...over.filter(favoured)];
        const l = outcomes.late;
        const odds = l && l.slow.n >= REWORK_MIN_GROUP
          ? ` Of ${plural(l.slow.n, "finished pull request")} that were still open after ${durationLabel(l.afterHours)}, ${l.slow.merged} merged, against ${l.quick.merged} of ${l.quick.n} that finished sooner.${chanceNote(l.p, "Random regroupings of the same pull requests", "a gap this large", passes(chance, "late", l.p))}` : "";
        return {
          tone: "warn", now: true, confirmed: Boolean(l && passes(chance, "late", l.p)),
          title: "Settle pull requests that have outlived your usual merge time",
          basis: `${plural(b.n, "merged pull request")} you opened and ${plural(outcomes.flow.openNow.length, "open one")}`,
          targets: listed.slice(0, SUGGEST_TARGETS).map(target),
          seen: `${plural(over.length, "pull request")} you opened ${over.length === 1 ? "has" : "have"} been open longer than ${durationLabel(outcomes.overdueAfterHours)}. 90% of your ${plural(b.n, "merge")} finished within ${durationLabel(b.p90Hours)}, and half within ${durationLabel(b.medianHours)}.${odds}${laterText(outcomes.lifetime, outcomes.overdueAfterHours)}`,
          why: [
            ["In a study of 291 open-source projects, pull requests that ended unmerged took about five times as long to close as merged ones: a median of 2,250 minutes against 434.", "gousios-2014"],
            ["In a study of closed pull requests to popular npm packages, the probability that a pull request was accepted dropped steadily with its age.", "dey-2020"],
          ],
          // The source for the merged and closed-unmerged shares; "merged later" is worked out from them here.
          more: laterText(outcomes.lifetime, outcomes.overdueAfterHours) || listed.slice(0, SUGGEST_TARGETS).some((r) => r.later) ? ["austin-2016"] : [],
          act: [...act(over), ...unlikelyAct, ...agentAct(over)],
        };
      }
      const stale = ownOpenPrs(prInfo, me, nowTime).filter((r) => r.days >= SUGGEST_STALE_DAYS)
        .map((r) => ({ ...r, agent: agentOfPull(prInfo[prKey(r.repo, r.number)]) }));
      if (!stale.length || (stale.length < 2 && stale[0].days < 30)) return null;
      const o = stale[0];
      return {
        tone: "warn", now: true,
        targets: stale.slice(0, SUGGEST_TARGETS).map(target),
        seen: `${plural(stale.length, "pull request")} you opened ${stale.length === 1 ? "has" : "have"} been open more than two weeks. Oldest: ${o.repo} #${o.number}${o.draft ? " (draft)" : ""}, ${plural(Math.floor(o.days), "day")}.`,
        act: [...act(stale), ...agentAct(stale)],
      };
    },
  },
  {
    id: "agree-before-building", area: "Pull requests", source: "Recent events", patterns: ["closed-unmerged"], fold: "brief-agents",
    title: "Agree on the approach before building",
    check: ({ follow, review, scope }) => {
      // The authored search covers every pull request you opened in its window, so it is preferred.
      // The Events feed is used when that search did not load or found too few finished ones. In a
      // repository view the search is already narrowed to that repository, and the feed, which covers
      // the whole account, is not used.
      const fromSearch = review && review.outcomes.merged + review.outcomes.closed >= 4;
      const source = fromSearch || scope ? review : follow;
      if (!source) return { unavailable: "Recent events or pull request details did not load." };
      const { merged, closed } = source.outcomes;
      const decided = merged + closed;
      if (decided < 4) return { short: `Needs 4 finished pull requests you opened; ${decided} found.` };
      if (closed / decided < 0.3) return null;
      const agents = source.closed.filter((c) => c.agent).length;
      return {
        tone: "info", evidence: [closed, decided, 0.3],
        source: fromSearch ? "Pull requests you opened" : "Recent events",
        basis: `${plural(decided, "finished pull request")} you opened${fromSearch ? "" : " in the loaded events"}`,
        targets: source.closed.slice(0, SUGGEST_TARGETS).map((c) => ref(`${prLabel(c)}${c.agent ? " (agent)" : ""}`, c.repo, c.number)),
        seen: `${closed} of ${plural(decided, "finished pull request")} you opened${fromSearch ? "" : " in the loaded events"} closed without merging${agents ? `, ${agents} of them agent pull requests` : ""}.`,
        act: [["For larger changes, open an issue or a draft pull request first and settle the approach before polishing it.", "gh-draft"]],
      };
    },
  },
  {
    id: "branches-without-prs", area: "Branches", source: "Recent events", patterns: ["branches-without-pr"],
    title: "Open a draft pull request early, or delete the branch",
    check: ({ follow }) => {
      if (!follow) return { unavailable: "Recent events or pull request details did not load." };
      if (follow.settled < 4) return { short: `Needs 4 branches created in the loaded events and at least 2 days old; ${follow.settled} found.` };
      const n = follow.withoutPr.length;
      if (n / follow.settled < 0.5) return null;
      const o = follow.withoutPr[0];
      return {
        tone: "info", evidence: [n, follow.settled, 0.5],
        basis: `${plural(follow.settled, "branch", "branches")} created in the loaded events`,
        targets: follow.withoutPr.slice(0, SUGGEST_TARGETS).map((b) => ref(`${b.ref} in ${b.repo}: ${plural(Math.floor(b.days), "day")} old`, b.repo)),
        seen: `${n} of ${plural(follow.settled, "branch", "branches")} created in the loaded events have no matching pull request in the loaded data${follow.agentWithoutPr ? `, ${follow.agentWithoutPr} of them agent branches` : ""}. Oldest: ${o.ref} in ${o.repo}.`,
        act: [
          ["Open a draft pull request once a branch has a direction, so the work is visible.", "gh-draft"],
          ["Delete branches you have abandoned, and turn on Automatically delete head branches so merged ones go too.", "gh-auto-delete"],
        ],
      };
    },
  },
  {
    id: "answer-waiting-threads", area: "Conversations", source: "Conversations",
    title: "Answer replies waiting on your threads",
    check: ({ conversations }, { me, nowTime }) => {
      if (!conversations) return { unavailable: "Conversations did not load." };
      // Items are newest first, so the first item per thread is its latest loaded comment.
      const latest = new Map();
      // Bot comments are skipped, so a bot posting after a person's reply does not hide it.
      for (const c of conversations.items) {
        const key = `${c.thread.repo}#${c.thread.number}`;
        if (!c.bot && !latest.has(key)) latest.set(key, c);
      }
      const waiting = [...latest.values()]
        .filter((c) => c.thread.state === "open" && me && String(c.thread.author).toLowerCase() === me && !c.mine)
        .map((c) => ({ c, days: ageDays(nowTime, c.at) }))
        .filter((r) => r.days >= SUGGEST_WAITING_DAYS)
        .sort((a, b) => b.days - a.days);
      if (waiting.length < 2) return null;
      const o = waiting[0];
      return {
        tone: "info", now: true,
        targets: waiting.slice(0, SUGGEST_TARGETS).map((r) => ref(`${r.c.thread.repo} #${r.c.thread.number}: ${r.c.author}, ${plural(Math.floor(r.days), "day")} ago`, r.c.thread.repo, r.c.thread.number)),
        seen: `${waiting.length} open issues or pull requests you opened end with a reply from someone else, ${SUGGEST_WAITING_DAYS} or more days old. Oldest: ${o.c.thread.repo} #${o.c.thread.number}, from ${o.c.author}, ${plural(Math.floor(o.days), "day")} ago.`,
        act: [["Reply, resolve, or close each thread. If one no longer needs you, close it with a note so nobody keeps waiting."]],
      };
    },
  },
  {
    id: "batch-by-repo", area: "Focus", source: "Recent events", patterns: ["sessions-cross-repos"],
    title: "Give each repository its own block of time",
    check: ({ sessions }) => {
      if (!sessions) return { unavailable: "Recent events did not load." };
      if (sessions.multi < 4) return { short: `Needs 4 work sessions with several events; ${sessions.multi} found.` };
      if (sessions.multiRepo / sessions.multi < 0.5) return null;
      return {
        tone: "info",
        basis: `${plural(sessions.multi, "work session")} with several events`,
        seen: `${sessions.multiRepo} of ${plural(sessions.multi, "work session")} crossed repositories. A session is an observed run of loaded events with gaps under an hour. A private event this token did not return can split one or leave it out.`,
        why: [
          ["Developers describe productive days as finishing tasks without many interruptions or context switches, although when observed they switched often and still felt productive.", "meyer-2014"],
          ["In a lab study, interrupted people finished faster with no loss of quality, but reported more stress, frustration, time pressure, and effort.", "mark-2008"],
        ],
        act: [["Work one repository per block, and batch cross-repository chores such as dependency bumps into one session."]],
      };
    },
  },
  {
    id: "re-entry-notes", area: "Focus", source: "Contribution year", patterns: ["restart-after-break"],
    title: "Leave yourself a next step before a break",
    check: ({ trajectory: t }) => {
      if (!t) return { unavailable: "The contribution calendar did not load." };
      if (!t.afterActive || !t.afterIdle) return { short: "Needs at least 10 days after active days and 10 after idle days." };
      if (t.afterActive.rate - t.afterIdle.rate < 0.3 - RATIO_EPSILON) return null;
      return {
        tone: "info",
        basis: `${plural(t.afterActive.days + t.afterIdle.days, "day")} in the contribution year`,
        seen: `After an active day you were active again ${share(t.afterActive.rate)} of the time; after an idle day, ${share(t.afterIdle.rate)}. Restarting is the harder step.`,
        why: [["Across 10,000 recorded sessions, programmers resumed editing within a minute of an interruption only 10% of the time, and used several strategies to rebuild context.", "parnin-2011"]],
        act: [["Before you stop, write the next concrete step in the issue or pull request, or leave a failing test, so the first move back is obvious."]],
      };
    },
  },
  {
    id: "late-night-review", area: "Focus", source: "Recent events",
    title: "Review late-night changes the next day",
    check: ({ sessions, outcomes }) => {
      if (!sessions) return { unavailable: "Recent events did not load." };
      if (sessions.timed < 20) return { short: `Needs 20 timed events; ${sessions.timed} loaded.` };
      if (sessions.lateNight < 5 || sessions.lateNight / sessions.timed < SUGGEST_LATE_SHARE) return null;
      return {
        tone: "info",
        basis: `${plural(sessions.timed, "timed event")}`,
        seen: `${share(sessions.lateNight / sessions.timed)} of loaded events (${sessions.lateNight.toLocaleString()}) happened between midnight and 4am, local time.${reworkNote(outcomes, "late")}`,
        why: [["In the Linux kernel, PostgreSQL, and X.org server histories, commits made between midnight and 4am were significantly buggier.", "eyolfson-2014"]],
        act: [["Open late-night work as a draft and read the diff the next day before merging."]],
      };
    },
  },
  {
    id: "ci-notifications", area: "Notifications", source: "Unread notifications",
    title: "Get Actions notifications only for failures",
    check: ({ notes, notesNote }) => {
      if (!notes) return { unavailable: notesNote || "Unread notifications did not load." };
      if (notes.unread < 10) return { short: `Needs 10 unread notifications; ${notes.unread} loaded.` };
      if (notes.ciNoise / notes.unread < SUGGEST_CI_SHARE) return null;
      return {
        tone: "info",
        basis: `${plural(notes.unread, "unread notification")}`,
        seen: `${notes.ciNoise} of ${plural(notes.unread, "unread notification")}${notesNote ? " on the first page" : ""} are routine CI updates.`,
        act: [["In GitHub's notification settings, under GitHub Actions, choose Only notify for failed workflows.", "gh-notifications"]],
      };
    },
  },
  {
    id: "labels-not-prefixes", area: "Issues", source: "Recent events",
    title: "Use labels instead of title prefixes",
    check: ({ ev }) => {
      if (!ev) return { unavailable: "Recent events did not load." };
      const n = sum(ev.tags.map(([, k]) => k));
      if (n < 3) return null;
      return {
        tone: "info",
        basis: `${plural(n, "issue")} you opened in the loaded events`,
        seen: `${plural(n, "issue")} you opened in the loaded events start with a bracketed tag: ${ev.tags.slice(0, 3).map(([t]) => `[${t}]`).join(", ")}.`,
        why: [["Labels let you find issues and pull requests by label, for example label:\"bug\".", "gh-labels"]],
        act: [["Create matching labels and apply them instead. An issue form can add existing labels automatically.", "gh-issue-forms"]],
      };
    },
  },
  {
    id: "readme-first-screen", area: "Visibility", source: "Repository traffic",
    title: "Can a new visitor get started from the README?",
    check: ({ footprint }) => {
      if (!footprint) return { unavailable: "Repository traffic did not load." };
      const known = footprint.rows.filter((r) => r.uniques != null && r.stars14 != null);
      if (!known.length) return { unavailable: "Traffic or star dates did not load for your repositories." };
      const quiet = known.filter((r) => r.uniques >= FOOTPRINT_MIN_VISITORS && r.stars14 === 0)
        .sort((a, b) => b.uniques - a.uniques);
      if (!quiet.length) return null;
      const o = quiet[0];
      return {
        tone: "info",
        basis: `14-day traffic for ${plural(known.length, "repository", "repositories")}`,
        targets: quiet.slice(0, SUGGEST_TARGETS).map((r) => ref(`${r.repo}: ${r.uniques.toLocaleString()} unique visitors, 0 current stars from these 14 days`, r.repo)),
        seen: `${o.repo} had ${o.uniques.toLocaleString()} unique visitors in 14 days. None of its current stars date to that period. These counts cannot tell us who tried the project.`,
        why: [["A README is often the first item a visitor will see.", "gh-readme"], ["Topics help other people find and contribute to a project.", "gh-topics"]],
        act: [["Ask three newcomers to try the first step using only the README. Count how many succeed unaided and fix the first point of confusion. Consider a demo link, example, topics or a public social preview.", "gh-social-preview"]],
      };
    },
  },
  {
    id: "answer-direct-asks", area: "Notifications", source: "Unread notifications",
    title: "Clear the notifications that name you",
    check: ({ notes, notesNote }, { nowTime }) => {
      if (!notes) return { unavailable: notesNote || "Unread notifications did not load." };
      // Review requests have their own card, read from GitHub's review-requested search.
      const waiting = notes.direct.filter((n) => ageDays(nowTime, n.at) > SUGGEST_WAITING_DAYS).sort((a, b) => a.at.localeCompare(b.at));
      if (waiting.length < SUGGEST_PENDING_MIN) return null;
      const kinds = Object.entries(DIRECT_REASONS).map(([reason, label]) => [label, waiting.filter((n) => n.reason === reason).length])
        .filter(([, n]) => n).map(([label, n]) => `${n} ${label}`);
      return {
        tone: "warn", now: true,
        basis: `${plural(notes.unread, "unread notification")}${notesNote ? " on the first page" : ""}`,
        targets: waiting.slice(0, SUGGEST_TARGETS).map((n) => ref(`${n.number ? `${n.repo} #${n.number}` : n.repo} · ${n.title}: ${DIRECT_REASONS[n.reason]}, unread ${durationLabel((nowTime - Date.parse(n.at)) / 36e5)}`, n.repo, n.number)),
        seen: `${plural(waiting.length, "unread notification")} that name you have waited more than ${SUGGEST_WAITING_DAYS} days: ${kinds.join(", ")}.`,
        act: [["Filter the inbox with reason:mention, reason:team-mention, and reason:assign, then answer each thread or mark it done.", "gh-inbox-filters"]],
      };
    },
  },
  {
    id: "trim-watched-repos", area: "Notifications", source: "Unread notifications",
    title: "Unwatch the repositories that fill your inbox",
    check: ({ notes, notesNote }) => {
      if (!notes) return { unavailable: notesNote || "Unread notifications did not load." };
      if (notes.unread < 10) return { short: `Needs 10 unread notifications; ${notes.unread} loaded.` };
      if (notes.watched.total / notes.unread < SUGGEST_WATCHED_SHARE) return null;
      return {
        tone: "info",
        basis: `${plural(notes.unread, "unread notification")}${notesNote ? " on the first page" : ""}`,
        targets: notes.watched.repos.slice(0, SUGGEST_TARGETS).map(([repo, n]) => ref(`${repo}: ${plural(n, "unread notification")} from watching`, repo)),
        seen: `${notes.watched.total} of ${plural(notes.unread, "unread notification")} come from repositories you watch, not from threads you took part in.`,
        why: [["Watching a repository notifies you of all its conversations.", "gh-subscriptions"]],
        act: [["Under Watched repositories, set each of these to Participating and @mentions, or to Custom for releases or security alerts only. After you unwatch, you are still notified when you take part or are @mentioned.", "gh-unwatch"]],
      };
    },
  },
  {
    id: "fix-dependabot-alerts", area: "Security", source: "Dependabot alerts",
    title: "Fix critical and high Dependabot alerts first",
    check: ({ health }) => {
      if (!health) return { unavailable: "Dependabot alerts did not load." };
      if (health.denied) return { unavailable: health.denied };
      if (!health.alertsRead) {
        return { unavailable: health.alertsOff ? `Dependabot alerts are off in the ${plural(health.alertsOff, "repository", "repositories")} checked.` : "Dependabot alerts did not load for any repository." };
      }
      const hit = health.rows.filter((r) => r.alerts?.serious).sort((a, b) => b.alerts.serious - a.alerts.serious || (b.alerts.oldestDays ?? 0) - (a.alerts.oldestDays ?? 0));
      if (!hit.length) return null;
      const serious = sum(hit.map((r) => r.alerts.serious));
      const critical = sum(hit.map((r) => r.alerts.critical));
      // GitHub lists the newest alerts first, so past 100 the count is a floor and the oldest is unseen.
      const capped = hit.some((r) => r.alerts.more);
      const ages = hit.map((r) => r.alerts.oldestDays).filter((d) => d != null);
      const age = !capped && ages.length ? ` The oldest has been open ${durationLabel(Math.max(...ages) * 24)}.` : "";
      return {
        tone: "warn", now: true,
        basis: `open alerts in ${plural(health.alertsRead, "repository", "repositories")}`,
        targets: hit.slice(0, SUGGEST_TARGETS).map((r) => ref(`${r.repo}: ${r.alerts.critical} critical, ${r.alerts.high} high${r.alerts.more ? ", and more past the first 100" : ""}`, r.repo)),
        seen: `${capped ? "At least " : ""}${plural(serious, "open critical or high alert")} in ${plural(hit.length, "repository", "repositories")}${critical ? `, ${critical} of them critical` : ""}.${age}`,
        why: [["Dependabot alerts help you find and fix vulnerable dependencies before they become security risks.", "gh-dependabot-alerts"]],
        act: [["Start in each repository's Security tab with critical alerts. With Dependabot security updates turned on, Dependabot tries to open a pull request for every open alert that has a patch.", "gh-dependabot-updates"]],
      };
    },
  },
  {
    id: "add-community-files", area: "Visibility", source: "Community profile",
    title: "Add a license and a contributing guide",
    check: ({ health }) => {
      if (!health) return { unavailable: "Community profiles did not load." };
      const known = health.rows.filter((r) => r.profile);
      if (!known.length) return { unavailable: health.publicRepos ? "Community profiles did not load." : "None of the repositories checked are public." };
      const gaps = known.map((r) => ({ r, missing: [!r.profile.files.license && "license", !r.profile.files.contributing && "contributing guide"].filter(Boolean) }))
        .filter((g) => g.missing.length).sort((a, b) => b.missing.length - a.missing.length || (a.r.profile.health ?? 0) - (b.r.profile.health ?? 0));
      if (!gaps.length) return null;
      const noLicense = gaps.filter((g) => !g.r.profile.files.license).length;
      const noGuide = gaps.filter((g) => !g.r.profile.files.contributing).length;
      const of = (n, what) => `${n} of ${plural(known.length, "public repository", "public repositories")} ${n === 1 ? "has" : "have"} no ${what}`;
      return {
        tone: "info",
        basis: `community profiles of ${plural(known.length, "public repository", "public repositories")}`,
        targets: gaps.slice(0, SUGGEST_TARGETS).map(({ r, missing }) => ref(`${r.repo}: no ${missing.join(" or ")}${r.profile.health != null ? `, community profile ${r.profile.health}%` : ""}`, r.repo)),
        seen: `${[noLicense && of(noLicense, "license"), noGuide && of(noGuide, "contributing guide")].filter(Boolean).join("; ")}.`,
        why: [
          ...(noLicense ? [["Without a license, default copyright law applies: no one may reproduce, distribute, or build on the code.", "gh-license"]] : []),
          ...(noGuide ? [["A contributing guide is linked for people when they open a pull request or an issue.", "gh-contributing"]] : []),
        ],
        act: [["Open the repository's community standards checklist. Each recommended file that is missing has an Add button that drafts it.", "gh-community-profile"]],
      };
    },
  },
  {
    id: "fine-grained-token", area: "Access", source: "Token check",
    title: "Switch to a read-only fine-grained token",
    check: ({ token }) => {
      if (!token || !token.kind) return { unavailable: "GitHub has not reported the token type." };
      if (token.kind === "none") return { unavailable: "No token is saved." };
      if (token.kind !== "classic" && token.kind !== "OAuth") return null;
      if (!token.write) return { unavailable: "GitHub has not reported this token's scopes." };
      if (!token.write.length) return null;
      const scopes = `${token.write.length === 1 ? "a scope that allows" : "scopes that allow"} writes: ${token.write.join(", ")}`;
      // With a fine-grained token saved beside it, the classic token is only needed for what the
      // fine-grained one cannot read.
      if (token.paired) {
        return {
          tone: "warn", now: true,
          title: "Narrow the classic token",
          seen: `The classic token saved beside your fine-grained token has ${scopes}. Activity Desk only reads.${token.classicChecks > 0 ? ` In this refresh it also read the check result on ${plural(token.classicChecks, "pull request")} of yours where the fine-grained token returned none, so a token with only the notifications scope would leave those unread.` : ""}`,
          why: [["GitHub recommends fine-grained tokens over classic ones whenever possible.", "gh-pat"]],
          act: [["If you keep the classic token only for the unread inbox, replace it with one that has just the notifications scope, then revoke the old one. Keep a wider scope only for organization or private data the fine-grained token cannot reach."]],
        };
      }
      return {
        tone: "warn", now: true,
        seen: `This classic token has ${scopes}. Activity Desk only reads.`,
        why: [["GitHub recommends fine-grained tokens over classic ones whenever possible.", "gh-pat"]],
        act: [["Create a fine-grained token with only the read permissions in Quick start and sign in with it. Keep a classic token with just the notifications scope beside it if you want the unread inbox, and revoke this one."]],
      };
    },
  },
];

// Suggestions built on the loaded summaries. Returns the suggestions that apply and, for every rule,
// whether it was shown, folded into another, found nothing, lacked data, or lacked a source, so the
// view can say what it checked. `links` maps a Patterns finding id to the suggestion that acts on it.
// ---------- Card states ----------
// The number each suggestion's advice should move, read the same way whether or not the card shows,
// so a card marked "trying" can report the number then against now even after it stops appearing.
// Every number here is better lower. Each needs the minimum sample its finding uses. `range` is the
// 95% range the sample leaves open, where the number is a share of separate pull requests or a median.
const rateMetric = (label, k, n) => ({ label, value: k / n, unit: "share", range: wilsonInterval(k, n) });
const SUGGESTION_METRICS = {
  // Counted only when every source of a wait loaded, so a source that failed never reads as fewer waits.
  "unstick-open-prs": ({ waits }) => !waits.gaps.length
    && { label: `Open pull requests waiting on you for ${SUGGEST_WAITING_DAYS} days or more`, unit: "count",
      // A conflict on a pull request with no finished check was not counted before conflicts were read.
      value: waits.stuck.filter((s) => s.stuck.kind !== "merge-conflict" || s.checks === "passed" || s.checks === "failed").length },
  "fix-shared-check": ({ openPrs, prInfo }) => prInfo && !openPrs.some((s) => s.own && (s.checks == null || (s.checks === "failed" && !s.blockers?.failing?.length)))
    && { label: "Open pull requests sharing a failing check", value: new Set(sharedChecks(openPrs).flatMap((g) => g.prs)).size, unit: "count" },
  "trace-follow-up-fixes": ({ outcomes: o }) => o && o.rework.settled >= REWORK_MIN_SETTLED && rateMetric("Merges named in fix titles", o.rework.followed, o.rework.settled),
  "limit-open-work": ({ outcomes: o }) => o?.baseline && { label: "Median time to merge", value: o.baseline.medianHours, unit: "hours", range: o.baseline.medianRange },
  "merge-finished-work": ({ outcomes: o }) => o?.split && o.split.waitingShare != null && { label: "Open hours after the last commit", value: o.split.waitingShare, unit: "share" },
  // Working alone, merges without another person stay at 100% whatever you change, so the card follows AI review.
  "sequence-overlapping-prs": ({ openPrs, prInfo }) => prInfo && openPrs.every((s) => !s.own || (s.blockers?.files && !s.blockers.files.more))
    && { label: "Open pull requests that share a changed file", value: new Set(openOverlaps(openPrs).flatMap((p) => [p.first, p.later])).size, unit: "count" },
  "review-before-merge": ({ review: r, agents: a }) => (a?.solo.solo
    ? ((m) => m && rateMetric(m.label, m.known - m.covered, m.known))(soloMeasure(a))
    : r && r.merged >= SUGGEST_MIN_MERGES && rateMetric("Merges with no review from another person", r.noHuman, r.merged)),
  "review-agent-branches": ({ prPatterns: p }) => p && p.agent.count >= SUGGEST_MIN_MERGES && rateMetric("Agent merges with no recorded review", p.agent.unreviewed, p.agent.count),
  "brief-agents": ({ agents: a }) => a && a.total.merged + a.total.closed >= AGENT_MIN_FINISHED && rateMetric("Agent pull requests closed without merging", a.total.closed, a.total.merged + a.total.closed),
  "work-agent-queue": ({ agents: a, waiting }) => a?.queue?.open && !a.queue.unread && !waiting?.authoredLimited
    && { label: "Open agent pull requests that passed or failed their checks", value: a.queue.passed.length + a.queue.failing.length, unit: "count" },
  "settle-ai-threads": ({ agents: a }) => a?.threads?.n >= THREAD_MIN && { label: "AI review threads left open", value: a.threads.open / a.threads.n, unit: "share" },
  "write-agent-instructions": ({ agents: a }) => a?.setup && a.setup.rows.some((r) => r.merges >= AGENT_MIN_MERGES && Array.isArray(r.instructions)) && { label: "Repositories with agent merges and no agent instructions", value: a.setup.rows.filter((r) => r.merges >= AGENT_MIN_MERGES && r.instructions?.length === 0).length, unit: "count" },
  "auto-merge-agent-work": ({ agents: a }) => a?.wait && { label: "Median wait after an agent's last commit", value: a.wait.medianHours, unit: "hours" },
  "route-agents": ({ agents: a }) => a?.versus && rateMetric(`Merges named in fix titles, ${a.versus.a.name} and ${a.versus.b.name}`, a.versus.a.followed + a.versus.b.followed, a.versus.a.n + a.versus.b.n),
  "faster-first-review": ({ review: r }) => r && r.withHumanReview >= 3 && r.medianFirstReviewHours != null && { label: "Median wait for a first review", value: r.medianFirstReviewHours, unit: "hours" },
  "answer-review-requests": ({ collab: c }) => c && c.outTimed >= SUGGEST_OUT_MIN && c.outMedianHours != null && { label: "Median time to your first review of others' work", value: c.outMedianHours, unit: "hours" },
  "spread-reviews": ({ review: r }) => r && r.withHumanReview >= 4 && r.topReviewerShare != null && { label: "Reviews by your most frequent reviewer", value: r.topReviewerShare, unit: "share" },
  "smaller-prs": ({ prPatterns: p }) => p && p.merged >= SUGGEST_MIN_MERGES && p.all.medianSize != null && { label: "Median lines per merge", value: p.all.medianSize, unit: "lines" },
  "settle-stale-prs": ({ outcomes: o, prPatterns: p }) => (o?.baseline
    ? { label: "Open pull requests past your usual merge time", value: o.overdue.length, unit: "count" }
    : p && { label: "Open pull requests you opened, older than two weeks", value: p.mine ? p.mine.stale : p.stale, unit: "count" }),
  "branches-without-prs": ({ follow: f }) => f && f.settled >= 4 && { label: "Branches without a pull request", value: f.withoutPr.length, unit: "count" },
  "answer-direct-asks": ({ notes: n, now }) => n && { label: `Unread notifications naming you, older than ${SUGGEST_WAITING_DAYS} days`,
    value: n.direct.filter((d) => ageDays(now == null ? Date.now() : new Date(now).getTime(), d.at) > SUGGEST_WAITING_DAYS).length, unit: "count" },
  "trim-watched-repos": ({ notes: n }) => n && n.unread >= 10 && { label: "Unread notifications from watched repositories", value: n.watched.total / n.unread, unit: "share" },
  "fix-dependabot-alerts": ({ health: h }) => h?.alertsRead && !h.denied && { label: "Open critical and high Dependabot alerts", value: sum(h.rows.map((r) => r.alerts?.serious || 0)), unit: "count" },
  "add-community-files": ({ health: h }) => h?.rows.some((r) => r.profile) && { label: "Public repositories missing a license or contributing guide",
    value: h.rows.filter((r) => r.profile && !(r.profile.files.license && r.profile.files.contributing)).length, unit: "count" },
};
// Cards that can never be snoozed or dismissed: write access on a token is never noise.
const PINNED_SUGGESTIONS = new Set(["fine-grained-token"]);
const SNOOZE_DAYS = [7, 30];
// A dismissed card comes back when its number is clearly worse than when it was dismissed: a quarter
// higher, and by more than a small floor for its unit, so a count of 1 becoming 2 is not enough alone.
const WORSE_FLOOR = { share: 0.1, hours: 12, lines: 100, count: 2 };
const metricText = (m, value) => (m.unit === "share" ? share(value) : m.unit === "hours" ? durationLabel(value)
  : m.unit === "lines" ? `${Math.round(value).toLocaleString()} lines` : Math.round(value).toLocaleString());
// A saved number is compared with today's only when both measure the same thing. One rule can switch
// measures as data grows, such as settle-stale-prs moving from a two-week cutoff to your own merges.
const sameMeasure = (saved, current) => Boolean(saved && current && saved.unit === current.unit && saved.label === current.label);
// Where the number saved when a trial started sits against the range today's sample leaves open:
// "lower" or "higher" when today's whole range is on one side of it, "within" when the old number is
// still inside the range, so the move could be the sample alone. Null without a range. This reads one
// point against one range, though the old number had a range about as wide, so with nothing changed it
// still lands outside about one time in six, and more often for a trial begun while the number ran
// high. Outside is where to look, not a settled change, and the display says so.
function trialVerdict(saved, metric) {
  const r = metric?.range;
  if (!r || !Number.isFinite(saved?.value) || !Number.isFinite(r.low) || !Number.isFinite(r.high)) return null;
  const verdict = saved.value > r.high + RATIO_EPSILON ? "lower" : saved.value < r.low - RATIO_EPSILON ? "higher" : "within";
  const low = metricText(metric, r.low);
  const high = metricText(metric, r.high);
  // Outside by less than the display rounds to, so the two numbers print alike.
  const edge = verdict !== "within" && metricText(metric, saved.value) === (verdict === "lower" ? high : low);
  return { verdict, low, high, edge };
}
function clearlyWorse(unit, then, now) {
  return Number.isFinite(then) && Number.isFinite(now) && now - then > (WORSE_FLOOR[unit] ?? 0) && now >= then * 1.25;
}

// A card being tried reads its weekly snapshots when saved history has them. Each rule maps to the
// snapshot number that measures the same thing, in the same unit as SUGGESTION_METRICS.
const TRIAL_SNAPSHOTS = {
  "trace-follow-up-fixes": { key: "namedFixRate", unit: "share" },
  "limit-open-work": { key: "medianMergeHours", unit: "hours" },
  "merge-finished-work": { key: "waitingShare", unit: "share" },
};
const TRIAL_POINTS = 6;
// The UTC Monday of a time, the same week key the main process saves snapshots under.
function weekOf(at) {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const REVIEW_EXPERIMENTS = {
  integration: "For the next three groups of related PRs, test the combined changes on the latest base. Count groups where that changed a test, the merge order or the code.",
  freshness: "On the next three PRs with a commit after review, compare the reviewed diff with the final one. Count how often you change the code or ask for another review.",
  evidence: "On the next three reporting changes, test a real zero, an unavailable value and a partial response through calculation, display and recommendations. Count how often you change the implementation.",
  trace: "For the next three fixes, verify the original change before linking it. Count how often reading that change affects the fix or regression test.",
  record: "On your next three PRs, write down one expected behavior and the check that tested it. Count how often that changes what you do before merging.",
};
const REVIEW_RATINGS = { correct: "Correct", incorrect: "Incorrect", addressed: "Already addressed", changed: "Changed my behavior" };
const REVIEW_WEEK = 7 * DAY_MS;
const REVIEW_LIMIT = 300;
const reviewKey = ({ week, source, repo, experiment }) => [week, source, repo.toLowerCase(), experiment].join("|");
const hasResponse = (item) => item.rating !== null || item.changed !== null;

function updateFeedback(entries, item, retainDeletions = false) {
  const key = reviewKey(item);
  const next = entries.filter((e) => reviewKey(e) !== key);
  if (hasResponse(item) || retainDeletions) next.unshift(item);
  return next.slice(0, REVIEW_LIMIT);
}

function completedWeeks(at, days) {
  const time = new Date(at).getTime();
  if (!Number.isFinite(time) || !Number.isInteger(days) || days < 7) return [];
  const since = (Math.floor(time / DAY_MS) - days) * DAY_MS;
  const weeks = [];
  const monday = Date.parse(weekOf(new Date(time).toISOString()));
  for (let start = monday - REVIEW_WEEK; start >= since; start -= REVIEW_WEEK) {
    weeks.push(new Date(start).toISOString().slice(0, 10));
  }
  return weeks;
}

const BATCH_WINDOW = 5 * 60 * 1000;
const BATCH_MIN = 3;
const reviewRef = ({ repo, number }) => ({ repo, number });

function mergeBatches(merged) {
  const groups = [];
  const byRepo = new Map();
  for (const pr of merged) {
    if (Date.parse(pr.createdAt) >= Date.parse(pr.mergedAt)) continue;
    if (!byRepo.has(pr.repo)) byRepo.set(pr.repo, []);
    byRepo.get(pr.repo).push(pr);
  }
  for (let rows of byRepo.values()) {
    rows.sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt) || a.number - b.number);
    while (rows.length >= BATCH_MIN) {
      const start = Date.parse(rows[0].mergedAt);
      const group = rows.filter((p) => Date.parse(p.createdAt) < start && Date.parse(p.mergedAt) - start <= BATCH_WINDOW);
      if (group.length < BATCH_MIN) { rows.shift(); continue; }
      groups.push({ start, duration: Date.parse(group.at(-1).mergedAt) - start, members: group.map(reviewRef) });
      const used = new Set(group);
      rows = rows.filter((p) => !used.has(p));
    }
  }
  return groups.sort((a, b) => b.start - a.start);
}

const DATA_GAP = /\b(?:partial|incomplete|unknown|missing|unavailable|stale|empty)\b.{0,55}\b(?:data|counts?|results?|values?|pages?|responses?|refresh(?:es)?|snapshots?|search|feeds?|records?|reviews?|reports?)\b/i;

// Keep the two date windows separate. A PR opened and merged in the week
// contributes to both counts and appears only once in that group's examples.
function weeklyWork(opened, merged) {
  const groups = new Map();
  for (const [key, list] of [["opened", opened], ["merged", merged]]) {
    for (const pr of list) {
      const kind = workKind(pr);
      if (!groups.has(kind)) groups.set(kind, { kind, opened: 0, merged: 0, examples: [] });
      const group = groups.get(kind);
      group[key]++;
      if (group.examples.length < 3 && !group.examples.some((p) => p.repo === pr.repo && p.number === pr.number)) {
        group.examples.push(reviewRef(pr));
      }
    }
  }
  return [...groups.values()];
}

// Only an explicit rating from an earlier UTC week can change the pick. Use
// the most recent such week even if an older response was edited more recently.
function pickExperiment(candidates, feedback, week, source, repo) {
  const prior = new Map();
  const scope = (repo || "").toLowerCase();
  for (const row of feedback || []) {
    if (!row.rating || row.week >= week || row.source !== source || row.repo.toLowerCase() !== scope) continue;
    const last = prior.get(row.experiment);
    if (!last || row.week > last.week) prior.set(row.experiment, row);
  }
  const skipped = [];
  for (const experiment of candidates) {
    const last = prior.get(experiment);
    if (last?.rating !== "incorrect" && last?.rating !== "addressed") return { experiment, skipped };
    skipped.push({ experiment, rating: last.rating, week: last.week });
  }
  return { experiment: null, skipped };
}

function weeklyReview({ info, login, repo = "", week, at, source = repo ? "filtered" : "account", feedback }) {
  const start = Date.parse(week);
  const end = start + REVIEW_WEEK;
  const asOf = new Date(at).getTime();
  if (!info || !login || weekOf(week) !== week || !(end <= asOf)) return null;
  const me = login.toLowerCase();
  const unique = new Map();
  for (const pr of Object.values(info)) {
    if (pr?.author?.toLowerCase() !== me || !pr.repo || (repo && repo.toLowerCase() !== pr.repo.toLowerCase())) continue;
    if (!Number.isSafeInteger(pr.number) || pr.number < 1 || !(Date.parse(pr.createdAt) < end)) continue;
    unique.set(prKey(pr.repo, pr.number), pr);
  }
  const rows = [...unique.values()];
  const opened = rows.filter((p) => Date.parse(p.createdAt) >= start);
  const merges = rows.filter((p) => p.merged && Date.parse(p.mergedAt) >= Date.parse(p.createdAt) && Date.parse(p.mergedAt) < end);
  const merged = merges.filter((p) => Date.parse(p.mergedAt) >= start);
  const contextStart = end - 4 * REVIEW_WEEK;
  const context = merges.filter((p) => Date.parse(p.mergedAt) >= contextStart);
  const batches = mergeBatches(context);
  const gaps = context.filter((p) => DATA_GAP.test(p.title)).map(reviewRef);
  const { unassigned, linked } = followUpTitles(opened, merges, end);
  const named = new Set(linked.map(({ target }) => prKey(target.repo, target.number)));
  const inWeek = new Set(merged.map((pr) => prKey(pr.repo, pr.number)));
  const revisited = revisitedMerges(merges, end).list.filter((r) => inWeek.has(prKey(r.repo, r.number)) && !named.has(prKey(r.repo, r.number)));
  const reviews = { known: 0, reviewed: [], timed: 0, newer: [] };
  for (const pr of merged) {
    const merge = Date.parse(pr.mergedAt);
    const evidence = reviewEvidence(pr, me, merge);
    if (evidence.incomplete) continue;
    reviews.known++;
    if (!evidence.reviewed) continue;
    reviews.reviewed.push(reviewRef(pr));
    if (evidence.afterReview == null || !(Date.parse(pr.lastCommitAt) <= merge)) continue;
    reviews.timed++;
    if (evidence.afterReview) reviews.newer.push(reviewRef(pr));
  }
  const thisWeek = batches.some((b) => b.start >= start);
  const candidates = [
    reviews.newer.length && "freshness", thisWeek && "integration", unassigned.length && "trace",
    gaps.length >= 2 && "evidence", !thisWeek && batches.length && "integration", "record",
  ].filter(Boolean);
  return {
    week, end, opened: opened.length, merged: merged.length, example: (merged[0] || opened[0]) && reviewRef(merged[0] || opened[0]),
    reviews, unassigned, revisited, named: linked.map(({ fix }) => reviewRef(fix)),
    context: { start: contextStart, merged: context.length, gaps, batches, grouped: sum(batches.map((b) => b.members.length)) },
    work: weeklyWork(opened, merged),
    ...pickExperiment(candidates, feedback, week, source, repo),
  };
}

// ---------- A routine week ----------
// Whether a week's count of pull requests opened or merged is outside what your own weeks usually do.
// Each completed UTC week is one value, so no pull request counts in two of them; the saved weekly
// snapshots cannot be read this way, since each covers the same rolling window as its neighbours. The
// range is the average week plus or minus 2.66 times the average change from one week to the next
// (an individuals chart). A week is flagged when it falls outside that range, or is the eighth in a
// row on one side of the average. With about twelve weeks only a large change shows, so "inside the
// range" means nothing stood out, not that nothing changed.
const ROUTINE_MIN_WEEKS = 10;   // completed weeks before a range is drawn
const ROUTINE_MIN_MEAN = 3;     // pull requests a week, on average: rarer counts give false alarms
const ROUTINE_RUN = 8;          // weeks in a row on one side of the average that count as a shift
const ROUTINE_LIMIT = 2.66;     // 3 / 1.128, the constant that turns an average two-point range into three sigma
const ROUTINE_RANGE_LIMIT = 3.268;

// values: one number per week, oldest first. Returns { short } with the reason when no range can be
// drawn, or the range, each week's flag, and any run.
function routineRange(values) {
  const v = values.filter((x) => Number.isFinite(x));
  if (v.length < ROUTINE_MIN_WEEKS) return { short: `needs ${ROUTINE_MIN_WEEKS} completed weeks; ${v.length} loaded` };
  const mean = sum(v) / v.length;
  const moves = v.slice(1).map((x, i) => Math.abs(x - v[i]));
  const move = sum(moves) / moves.length;
  if (mean < ROUTINE_MIN_MEAN) return { short: `needs an average of ${ROUTINE_MIN_MEAN} a week; yours is ${formatCount(Math.round(mean * 10) / 10)}` };
  // Whole-number counts that barely move leave too few possible values inside the range to judge by.
  if (ROUTINE_RANGE_LIMIT * move <= 3) return { short: "the count changes too little from week to week to set a range" };
  const upper = mean + ROUTINE_LIMIT * move;
  const lower = Math.max(0, mean - ROUTINE_LIMIT * move);
  const flags = v.map((x) => (x > upper ? "high" : x < lower ? "low" : ""));
  // The longest stretch ending at each week on one side of the average; a week on the average breaks it.
  let run = null;
  let length = 0;
  let side = "";
  v.forEach((x, i) => {
    const now = x > mean ? "high" : x < mean ? "low" : "";
    length = now && now === side ? length + 1 : now ? 1 : 0;
    side = now;
    if (length >= ROUTINE_RUN) run = { side, from: i - length + 1, to: i };
  });
  return { mean, move, upper, lower, flags, run };
}

// The two weekly counts for one view, from the same pull requests the weekly retrospective reads.
// `complete` says the search returned every pull request opened in its window: a capped or partial
// search leaves weeks short by an unknown amount, so no range is drawn from it. Merges of pull
// requests opened before the window are missing, mostly from its first week, so merges start a week later.
function weeklyRoutine({ info, login, repo, at, days, complete }) {
  const weeks = completedWeeks(at, days).reverse();
  const me = String(login || "").toLowerCase();
  if (!info || !me || !weeks.length) return null;
  const mine = Object.values(info).filter((pr) => pr?.author?.toLowerCase() === me && (!repo || repo.toLowerCase() === String(pr.repo).toLowerCase()));
  const tally = (key, from) => {
    const counted = weeks.slice(from);
    const index = new Map(counted.map((w, i) => [w, i]));
    const values = counted.map(() => 0);
    for (const pr of mine) {
      if (key === "mergedAt" && !(pr.merged && Date.parse(pr.mergedAt) >= Date.parse(pr.createdAt))) continue;
      const i = index.get(weekOf(pr[key]));
      if (i != null) values[i] += 1;
    }
    const range = complete ? routineRange(values) : { short: "needs a complete search: a capped or partial one leaves weeks short" };
    return { weeks: counted, values, ...range };
  };
  return { opened: tally("createdAt", 0), merged: tally("mergedAt", 1) };
}

// The weekly series for a trial: the last saved week at or before the trial started, then every week
// since. Null unless at least two weeks are known, so a single number never reads as a trend. Long
// series keep the start and the latest weeks.
function trialSeries(id, at, snapshots) {
  const map = TRIAL_SNAPSHOTS[id];
  const start = weekOf(at);
  if (!map || !start || !snapshots?.rows) return null;
  const points = snapshots.rows.find((r) => r.key === map.key)?.points || [];
  const before = points.filter((p) => p.week <= start).pop();
  const after = points.filter((p) => p.week > start);
  const series = before ? [before, ...after] : after;
  if (series.length < 2) return null;
  const shown = series.length > TRIAL_POINTS ? [series[0], null, ...series.slice(-(TRIAL_POINTS - 2))] : series;
  const text = (v) => metricText({ unit: map.unit }, v);
  return {
    key: map.key, start: series[0].week, before: series[0].week < start, weeks: series.length,
    values: shown.map((p) => (p ? { week: p.week, text: text(p.value) } : null)),
    better: series[series.length - 1].value < series[0].value,
    same: series[series.length - 1].value === series[0].value,
  };
}

// ---------- One repository at a time ----------
// Rules that read the Events feed, the contribution calendar, notifications, conversations, traffic, or
// the token describe the whole account, so a repository view shows them unchanged and says so.
const ACCOUNT_RULES = new Set(["branches-without-prs", "answer-waiting-threads", "batch-by-repo",
  "re-entry-notes", "late-night-review", "ci-notifications", "labels-not-prefixes", "readme-first-screen", "fine-grained-token",
  "answer-direct-asks", "trim-watched-repos", "fix-dependabot-alerts", "add-community-files"]);
const SCOPE_MIN_MERGES = SUGGEST_MIN_MERGES;

// Repositories where you merged enough loaded pull requests to scope Suggestions to, busiest first.
function scopeRepos(prInfo, login) {
  const me = String(login || "").toLowerCase();
  const counts = new Map();
  for (const pr of Object.values(prInfo || {})) {
    if (!pr?.repo || String(pr.author || "").toLowerCase() !== me) continue;
    const c = counts.get(pr.repo) || { repo: pr.repo, opened: 0, merged: 0 };
    c.opened += 1;
    if (pr.merged) c.merged += 1;
    counts.set(pr.repo, c);
  }
  return [...counts.values()].filter((c) => c.merged >= SCOPE_MIN_MERGES)
    .sort((a, b) => b.merged - a.merged || a.repo.localeCompare(b.repo));
}

// The loaded pull requests in one repository, keyed as before, for running the same summaries on.
function scopePullRequests(prInfo, repo) {
  return Object.fromEntries(Object.entries(prInfo || {}).filter(([, pr]) => pr?.repo === repo));
}

// A card's state is kept per view: the rule id in the account view, rule@owner/repo in a repository
// view. Account-wide rules keep one state in every view, since they show the same thing in each.
const cardKey = (id, scope) => (scope && !ACCOUNT_RULES.has(id) ? `${id}@${scope}` : id);

// Sorts suggestions by what the user said about each card: trying, snoozed until a date, or
// dismissed. `states` maps a card key to { state, at, until, metric } as the main process saved it.
// `snapshots` is summarizeSnapshots' result. It is account-wide, so a repository view ignores it.
function applyCardStates(suggestions, allStates, now, scope = null, snapshots = null) {
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const all = allStates && typeof allStates === "object" ? allStates : {};
  // This view's states, by rule id. A key for another view is left alone.
  const saved = {};
  for (const [key, st] of Object.entries(all)) {
    const id = key.split("@")[0];
    if (cardKey(id, scope) === key) saved[id] = st;
  }
  const byId = new Map(suggestions.items.map((i) => [i.id, i]));
  const items = [];
  const trying = [];
  const snoozed = [];
  const dismissed = [];
  const checked = suggestions.checked.map((c) => ({ ...c }));
  for (const item of suggestions.items) {
    const st = saved[item.id];
    const pinned = PINNED_SUGGESTIONS.has(item.id);
    if (!st || pinned) { items.push(item); continue; }
    if (st.state === "trying") {
      const then = sameMeasure(st.metric, item.metric) ? metricText(st.metric, st.metric.value) : null;
      items.push({ ...item, trying: { ...st, then, now: item.metric ? metricText(item.metric, item.metric.value) : null, range: then ? trialVerdict(st.metric, item.metric) : null } });
      continue;
    }
    if (st.state === "snoozed" && Date.parse(st.until) > nowTime) { snoozed.push({ ...item, until: st.until }); continue; }
    if (st.state === "dismissed") {
      const m = item.metric;
      if (sameMeasure(st.metric, m) && clearlyWorse(m.unit, st.metric.value, m.value)) {
        items.push({ ...item, returned: { at: st.at, then: metricText(m, st.metric.value), now: metricText(m, m.value), label: m.label } });
      } else {
        dismissed.push({ ...item, dismissedAt: st.at });
      }
      continue;
    }
    items.push(item);
  }
  // A card being tried is listed even after its rule stops firing, with its number then and now.
  for (const [id, st] of Object.entries(saved)) {
    if (st?.state !== "trying") continue;
    const shown = items.find((i) => i.id === id);
    const check = checked.find((c) => c.id === id);
    if (!check) continue;
    const metric = (shown || byId.get(id))?.metric || check.metric || null;
    const same = sameMeasure(st.metric, metric);
    trying.push({
      id, key: cardKey(id, scope), title: check.title, at: st.at, showing: Boolean(shown), status: check.status,
      then: same ? metricText(metric, st.metric.value) : null,
      now: metric ? metricText(metric, metric.value) : null,
      label: metric?.label || st.metric?.label || null,
      // The measure changed since you started, so the saved number is named but not compared.
      started: st.metric && metric && !same ? { label: st.metric.label, value: metricText(st.metric, st.metric.value) } : null,
      better: same ? metric.value < st.metric.value : null,
      range: same ? trialVerdict(st.metric, metric) : null,
      series: scope ? null : trialSeries(id, st.at, snapshots),
      weekly: !scope && Boolean(TRIAL_SNAPSHOTS[id]),
    });
  }
  for (const c of checked) {
    const st = saved[c.id];
    if (!st || PINNED_SUGGESTIONS.has(c.id)) continue;
    if (snoozed.some((x) => x.id === c.id)) Object.assign(c, { status: "snoozed", detail: `Snoozed until ${String(snoozed.find((x) => x.id === c.id).until).slice(0, 10)}.` });
    if (dismissed.some((x) => x.id === c.id)) Object.assign(c, { status: "dismissed", detail: `Dismissed ${String(st.at).slice(0, 10)}. It comes back if its number gets clearly worse.` });
  }
  // Cards being tried lead, then the order deriveSuggestions chose. A finding links only to a card shown.
  items.sort((a, b) => Number(Boolean(b.trying)) - Number(Boolean(a.trying)));
  const showing = new Set(items.map((i) => i.id));
  const links = Object.fromEntries(Object.entries(suggestions.links || {}).filter(([, l]) => showing.has(l.id)));
  const keyed = (x) => ({ ...x, key: cardKey(x.id, scope) });
  return { ...suggestions, items: items.map(keyed), trying, snoozed: snoozed.map(keyed), dismissed: dismissed.map(keyed), checked, links, scope };
}

const REF_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
function whereTargets(list = []) {
  return list.slice(0, SUGGEST_TARGETS).map((t) => {
    if (typeof t === "string") return { text: t };
    return REF_REPO.test(t.repo || "") ? t : { text: t.text };
  });
}

// In the public view, pull requests come from GitHub's public search, which leaves out what these rules
// read, and some sources are never public. These rules say what they need instead of reading as "not
// enough data" or as a source that failed.
const SEARCH_LACKS = (what) => `Needs a token. GitHub's public search lists pull requests without ${what}.`;
const PUBLIC_NEEDS = {
  "unstick-open-prs": "Needs a token. Review verdicts, review requests, conversations and check results are not public, so what waits on you cannot be read.",
  "fix-shared-check": "Needs a token. Check results are read with one.",
  "sequence-overlapping-prs": SEARCH_LACKS("the files they change"),
  "review-before-merge": SEARCH_LACKS("reviews"), "review-agent-branches": SEARCH_LACKS("branch names and reviews"),
  // The public Events feed names the branch of the pull requests it mentions, which is enough for this one.
  "brief-agents": (x) => (x.agents?.branchKnown ? null : `${SEARCH_LACKS("branch names, so agent work cannot be told apart")} The public Events feed named none of their branches either.`),
  "auto-merge-agent-work": SEARCH_LACKS("branch names or commit times"),
  "work-agent-queue": "Needs a token. Check results are read with one.",
  "settle-ai-threads": "Needs a token. Review threads are read with one.",
  "write-agent-instructions": "Needs a token. Repository setup is read with one.",
  "route-agents": SEARCH_LACKS("branch names, so agent work cannot be told apart"),
  "faster-first-review": SEARCH_LACKS("reviews"), "answer-review-requests": SEARCH_LACKS("your reviews of other people's pull requests"),
  "spread-reviews": SEARCH_LACKS("reviews"), "smaller-prs": SEARCH_LACKS("pull request sizes"), "merge-finished-work": SEARCH_LACKS("commit times"),
  "branches-without-prs": `${SEARCH_LACKS("branch names")} A branch cannot be matched to its pull request.`,
  "answer-waiting-threads": "Needs a token. Conversations are read only with one.",
  "re-entry-notes": "Needs a token. GitHub's API returns the contribution calendar only to a signed-in request.",
  "readme-first-screen": "Needs a token. Repository traffic is never public.",
  "fix-dependabot-alerts": "Needs a token. Dependabot alerts are never public.",
  "add-community-files": "Needs a token. The public view stays inside GitHub's 60 requests an hour, so it does not read community profiles.",
};

// The chance of k or more of n when the true share sits exactly on `line`.
function atLeastChance(k, n, line) {
  let term = (1 - line) ** n;
  let below = 0;
  for (let i = 0; i < k; i += 1) {
    below += term;
    term = (term * (n - i) * line) / ((i + 1) * (1 - line));
  }
  return Math.max(0, 1 - below);
}
// The range behind a card that fired on a share: k of n against the line it had to reach. `clear` says
// the whole range sits at or above the line, so a few pull requests going the other way would not have
// kept the card away. On four or five pull requests the range can clear a line that an exact count does
// not (3 of 4 against 30%), so `clear` also needs k of n to be rarer than 1 in 40 at the line itself.
// `reaches` says whether the range does dip below the line. Null when the share is not what fired the card.
function evidenceOf(evidence) {
  if (!Array.isArray(evidence)) return null;
  const [k, n, line] = evidence;
  const range = wilsonInterval(k, n);
  if (!range || !(line > 0 && line < 1) || k / n < line - RATIO_EPSILON) return null;
  const reaches = range.low < line - RATIO_EPSILON;
  return { k, n, line, low: range.low, high: range.high, reaches, clear: !reaches && atLeastChance(k, n, line) <= 0.025 + RATIO_EPSILON };
}

function deriveSuggestions(input) {
  // Follow-up comparisons are judged by the page's chance budget when the caller passes one.
  const x = input ? { ...input, outcomes: withBudget(input.outcomes, input.chance) } : {};
  x.openPrs = openPrStates({ prInfo: x.prInfo, waiting: x.waiting, agents: x.agents, login: x.login, now: x.now, scope: x.scope });
  const me = String(x.login || "").toLowerCase();
  const nowTime = x.now == null ? Date.now() : new Date(x.now).getTime();
  x.waits = currentWaits(x, nowTime);
  const shown = new Map();
  const checked = [];
  for (const rule of SUGGESTION_RULES) {
    const needs = x.publicView ? PUBLIC_NEEDS[rule.id] : null;
    const locked = typeof needs === "function" ? needs(x) : needs;
    const result = locked ? { unavailable: locked } : rule.check(x, { me, nowTime });
    const measured = SUGGESTION_METRICS[rule.id]?.(x);
    const metric = measured && Number.isFinite(measured.value) ? measured : null;
    const accountWide = Boolean(x.scope) && ACCOUNT_RULES.has(rule.id);
    const base = { id: rule.id, area: rule.area, source: result?.source || rule.source, title: rule.title, metric, pinned: PINNED_SUGGESTIONS.has(rule.id), accountWide };
    if (!result) checked.push({ ...base, status: "clear" });
    else if (result.unavailable) checked.push({ ...base, status: "unavailable", detail: result.unavailable });
    else if (result.short) checked.push({ ...base, status: "short", detail: x.scope && !accountWide ? `${result.short} Counted in ${x.scope} only.` : result.short });
    else {
      shown.set(rule.id, { ...base, title: result.title || rule.title, tone: result.tone, seen: result.seen, why: result.why || [], act: result.act || [],
        more: result.more || [], basis: result.basis || "", targets: whereTargets(result.targets), evidence: evidenceOf(result.evidence),
        confirmed: Boolean(result.confirmed), now: Boolean(result.now), patterns: rule.patterns || [], also: [], folded: [] });
      checked.push({ ...base, title: result.title || rule.title, status: "shown" });
    }
  }
  // Two rules that end in the same advice read as one suggestion: the folded rule adds what it saw
  // (kept apart in `also`), its reasons, and its first target, and the list of checks says where it went.
  for (const rule of SUGGESTION_RULES) {
    // A rule may name several cards to fold into, in order of preference; the first one shown takes it.
    const fold = [typeof rule.fold === "function" ? rule.fold(x) : rule.fold].flat().find((id) => id && shown.has(id));
    const from = fold && shown.get(rule.id);
    const into = fold && shown.get(fold);
    if (!from || !into) continue;
    shown.delete(rule.id);
    into.also.push(from.seen);
    into.why = [...into.why, ...from.why.filter((w) => !into.why.some((v) => v[0] === w[0]))];
    into.more = [...into.more, ...from.more];
    const same = (t, u) => (t.repo && u.repo ? t.repo === u.repo && t.number === u.number : t.text === u.text);
    if (from.targets.length && !into.targets.some((t) => same(t, from.targets[0]))) into.targets = [...into.targets.slice(0, SUGGEST_TARGETS - 1), from.targets[0]];
    into.patterns = [...new Set([...into.patterns, ...from.patterns])];
    if (from.tone === "warn") into.tone = "warn";
    into.folded.push(from.title);
    Object.assign(checked.find((c) => c.id === rule.id), { status: "folded", detail: `Shown inside "${into.title}", which ends in the same advice.` });
  }
  const findings = (x.observations || []).filter((o) => o && o.id);
  const links = {};
  const items = [...shown.values()].map(({ more, patterns, ...item }) => {
    // Number the sources in the order the text cites them, then any further reading.
    const cited = [...item.why, ...item.act].flatMap((segment) => segment.slice(1));
    // A card that shows a range lists the range's source; a card another one folded into does not inherit it.
    const reading = [...new Set([...cited, ...more, ...(item.evidence ? ["brown-2001"] : [])])].filter((id) => Object.hasOwn(READING, id));
    const from = findings.filter((o) => patterns.includes(o.id)).map((o) => ({ id: o.id, title: o.title }));
    for (const f of from) if (!links[f.id]) links[f.id] = { id: item.id, title: item.title };
    return { ...item, reading, patterns: from };
  });
  // Items open right now first, then patterns in past work. Within each, warnings first; within a tone, a
  // suggestion whose pattern passed a chance check comes first, and one whose share could still sit below
  // its line at this sample comes after the rest.
  const rank = { warn: 0, info: 1 };
  const early = (item) => Number(Boolean(item.evidence && !item.evidence.clear));
  items.sort((a, b) => Number(b.now) - Number(a.now) || rank[a.tone] - rank[b.tone] || Number(b.confirmed) - Number(a.confirmed) || early(a) - early(b));
  return { items, checked, links };
}

// ---------- Review requests waiting on you ----------
// Open pull requests that ask you for a review, from the search GitHub keeps for review-requested:you.
// A re-request restarts the clock. For teams, show the oldest of the current asks as an estimate,
// since the search identifies the PR but does not say which pending team included you.
const REQUEST_LATE_HOURS = 24; // Google's one-business-day guideline, rounded to a day, as elsewhere
// Team estimates and opening dates help sort Overview, but neither dates a personal request.
const timedRequest = (r) => r.direct && r.since === "request" && validTime(r.at);
const isTeamReviewer = (r) => r?.__typename === "Team" || r?.__typename === "EnterpriseTeam";
// Preserve a cap or a missing search before joining tokens. New rows from the other token
// can bring the combined count up to the larger total without covering the missing rows.
function limitedSearch(search) {
  return !Array.isArray(search?.nodes) || search.limited || search.issueCount !== search.nodes.length
    || search.nodes.some((n) => !n?.repository || !Number.isInteger(n.number));
}

function summarizeReviewRequests(search, login, now) {
  if (!search || !Array.isArray(search.nodes)) return null;
  const me = String(login || "").toLowerCase();
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const items = [];
  for (const n of search.nodes) {
    const repo = n?.repository?.nameWithOwner;
    if (!n || n.__typename !== "PullRequest" || typeof repo !== "string" || !Number.isInteger(n.number) || !validTime(n.createdAt)) continue;
    const reviewers = (n.reviewRequests?.nodes || []).map((r) => r?.requestedReviewer).filter(Boolean);
    const direct = reviewers.some((r) => r.__typename === "User" && String(r.login || "").toLowerCase() === me);
    const events = (n.timelineItems?.nodes || []).filter((e) => e && validTime(e.createdAt))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const pick = direct
      ? events.find((e) => e.requestedReviewer?.__typename === "User" && String(e.requestedReviewer.login || "").toLowerCase() === me)
      : reviewers.filter((r) => isTeamReviewer(r) && r.id)
        .map((r) => events.find((e) => isTeamReviewer(e.requestedReviewer) && e.requestedReviewer.id === r.id))
        .filter(Boolean).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
    const at = pick ? pick.createdAt : n.createdAt;
    items.push({
      repo, number: n.number, title: String(n.title || ""), author: n.author?.login || "ghost",
      authorBot: isBotAccount(n.author?.__typename, n.author?.login), draft: Boolean(n.isDraft),
      lines: (Number(n.additions) || 0) + (Number(n.deletions) || 0), direct, at, since: pick ? (direct ? "request" : "team-estimate") : "opened",
      hours: Math.max(0, (nowTime - Date.parse(at)) / 36e5),
    });
  }
  items.sort((a, b) => b.hours - a.hours);
  return {
    items,
    loaded: items.length,
    total: Number.isInteger(search.issueCount) ? Math.max(search.issueCount, items.length) : items.length,
    limited: limitedSearch(search) || items.length !== search.nodes.length,
    direct: items.filter((r) => r.direct).length,
    late: items.filter((r) => r.since !== "opened" && r.hours >= REQUEST_LATE_HOURS).length,
    lateDirect: items.filter((r) => timedRequest(r) && r.hours >= REQUEST_LATE_HOURS).length,
  };
}

// Everything in the loaded data that waits on you: review requests, threads whose latest reply is
// someone else's, and your open pull requests whose latest review from another person asked for changes.
function summarizeWaiting({ requests, conversations, prInfo, login, now } = {}) {
  const me = String(login || "").toLowerCase();
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const replies = conversations ? conversations.items.filter((c) => c.awaiting)
    .map((c) => ({ repo: c.thread.repo, number: c.thread.number, title: c.thread.title, isPr: c.thread.isPr, author: c.author, at: c.at,
      hours: Math.max(0, (nowTime - Date.parse(c.at)) / 36e5), kind: c.kind, yours: me && c.thread.author.toLowerCase() === me }))
    .sort((a, b) => b.hours - a.hours) : null;
  const changes = [];
  let unsure = 0;
  for (const pr of Object.values(prInfo || {})) {
    if (!pr?.title || pr.state !== "OPEN" || String(pr.author || "").toLowerCase() !== me) continue;
    const { request, incomplete } = reviewEvidence(pr, me);
    if (incomplete || !Array.isArray(pr.reviewList) || pr.reviewList.some((r) => !r.state)) { unsure += 1; continue; }
    if (!request) continue;
    changes.push({ repo: pr.repo, number: pr.number, title: pr.title, author: request.login, at: request.at,
      hours: Math.max(0, (nowTime - Date.parse(request.at)) / 36e5) });
  }
  changes.sort((a, b) => b.hours - a.hours);
  const reviews = requests ? requests.items : null;
  const count = (reviews?.length || 0) + (replies?.length || 0) + changes.length;
  return { reviews, replies, changes, unsure, count };
}

// What each open pull request waits on, read once from what is already loaded: your own open pull requests,
// and other people's that ask for your review or end with a reply to you. The first that applies wins:
// requested changes, a review asked of you, a reply owed, a merge conflict, a failing check, a draft with no
// commit for two weeks, then passing checks not merged with the agent queue's reason. `stuck` is null when
// nothing it waits on is visible, which is not the same as nothing: an unread check result stays null in
// `checks`.
// `blockers` is blockerFacts for your own, null where it was not read. `guard` is null where the repository's
// setup was not read. Null when neither your pull requests nor the waiting lists loaded.
function openPrStates({ prInfo, waiting, agents, login, now, scope } = {}) {
  if (!prInfo && !waiting) return null;
  const me = String(login || "").toLowerCase();
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const inScope = (w) => Boolean(w?.repo) && (!scope || w.repo === scope);
  const byKey = (list) => new Map((list || []).filter(inScope).map((w) => [prKey(w.repo, w.number), w]));
  const pulls = byKey(Object.values(prInfo || {}));
  const changes = byKey(waiting?.changes);
  const reviews = byKey(waiting?.reviews);
  const replies = byKey(waiting?.replies?.filter((r) => r.isPr));
  const guards = new Map((agents?.setup?.rows || []).filter((r) => r.read)
    .map((r) => [r.repo, { repo: r.repo, requiredCheck: r.requiredCheck, autoMergeAllowed: r.autoMerge }]));
  const lastCommit = (pr) => (validTime(pr?.lastCommitAt) ? pr.lastCommitAt : null);
  const stuckOf = (key, pr, own) => {
    const c = changes.get(key);
    if (c) return { kind: "changes-requested", by: c.author, since: c.at };
    const q = reviews.get(key);
    if (q && timedRequest(q)) return { kind: "review-requested-of-you", by: q.author, since: q.at };
    const r = replies.get(key);
    if (r) return { kind: "reply-owed", by: r.author, since: r.at };
    if (!own || !pr) return null;
    if (pr.blockers?.conflict && !pr.isDraft) return { kind: "merge-conflict", base: pr.blockers.base, since: lastCommit(pr) };
    if (pr.checks === "failed") return { kind: "checks-failed", check: pr.blockers?.failing?.[0]?.name ?? null, since: lastCommit(pr) };
    if (pr.isDraft) {
      const idle = lastCommit(pr) ? ageDays(nowTime, pr.lastCommitAt) : null;
      return idle >= SUGGEST_STALE_DAYS && ageDays(nowTime, pr.createdAt) >= SUGGEST_STALE_DAYS
        ? { kind: "draft-idle", days: idle } : null;
    }
    if (pr.checks === "passed") return { kind: "passed-waiting", reason: passedReason(reviewEvidence(pr, me)), since: lastCommit(pr) };
    return null;
  };
  const rows = [];
  const add = (key, repo, number, pr, own, draft) => rows.push({
    repo, number, own, draft, days: validTime(pr?.createdAt) ? ageDays(nowTime, pr.createdAt) : null, agent: pr ? agentOfPull(pr) || null : null,
    workKind: { kind: workKind(pr || reviews.get(key) || replies.get(key)), inferred: true },
    checks: typeof pr?.checks === "string" ? pr.checks : null, blockers: (own && pr?.blockers) || null, lastCommitAt: lastCommit(pr), stuck: stuckOf(key, pr, own), guard: guards.get(repo) || null,
  });
  for (const [key, pr] of pulls) {
    if (!pr.title || pr.state !== "OPEN" || !me || String(pr.author || "").toLowerCase() !== me || !(ageDays(nowTime, pr.createdAt) >= 0)) continue;
    add(key, pr.repo, pr.number, pr, true, Boolean(pr.isDraft));
  }
  const listed = new Set(rows.map((s) => prKey(s.repo, s.number)));
  for (const [key, w] of [...reviews, ...replies]) {
    if (listed.has(key)) continue;
    listed.add(key);
    const pr = pulls.get(key) || null;
    if (pr && pr.state !== "OPEN") continue; // A later repository search may have seen it close.
    add(key, w.repo, w.number, pr, Boolean(w.yours), pr ? Boolean(pr.isDraft) : typeof w.draft === "boolean" ? w.draft : null);
  }
  return rows;
}

// Reasons a notification names you rather than a repository you watch. Review requests are left out:
// the review-requested search covers them.
const DIRECT_REASONS = { mention: "@mention", team_mention: "team @mention", assign: "assignment" };
const SUBJECT_NUMBER = /\/(?:issues|pulls)\/(\d{1,10})$/;
function summarizeNotifications(items) {
  const list = Array.isArray(items) ? items : [];
  const unread = list.filter((item) => item && item.unread);
  const byReason = {};
  for (const item of unread) {
    const reason = item.reason || "other";
    byReason[reason] = (byReason[reason] || 0) + 1;
  }
  const important = new Set(["review_requested", "mention", "team_mention", "assign", "author", "comment", "approval_requested", "security_alert"]);
  const ciFailures = unread.filter((item) => item.reason === "ci_activity" && /fail|cancel/i.test((item.subject && item.subject.title) || ""));
  const missed = unread.filter((item) => important.has(item.reason || "")).concat(ciFailures);
  const watched = unread.filter((item) => item.reason === "subscribed");
  const watchedBy = new Map();
  for (const item of watched) {
    const repo = String(item.repository?.full_name || "");
    if (repo) watchedBy.set(repo, (watchedBy.get(repo) || 0) + 1);
  }
  return {
    total: list.length,
    unread: unread.length,
    byReason: Object.entries(byReason).sort((a, b) => b[1] - a[1]),
    missed,
    ciNoise: unread.filter((item) => item.reason === "ci_activity").length - ciFailures.length,
    direct: unread.filter((item) => Object.hasOwn(DIRECT_REASONS, item.reason) && validTime(item.updated_at)).map((item) => {
      const number = Number(SUBJECT_NUMBER.exec(String(item.subject?.url || ""))?.[1]);
      return { reason: item.reason, at: item.updated_at, repo: String(item.repository?.full_name || ""), title: String(item.subject?.title || "Untitled"), number: Number.isInteger(number) && number > 0 ? number : null };
    }),
    watched: { total: watched.length, repos: [...watchedBy].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])) },
  };
}

// ---------- Repository health ----------
// Open Dependabot alerts and community profiles for the repositories Footprint reads. `health` is the
// renderer's load: repository names, alerts by repository, repositories with alerts off, profiles by
// repository, and why alerts could not be read at all.
function summarizeRepoHealth(health, now) {
  if (!health) return null;
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const rows = health.repos.map(({ repo, isPublic }) => {
    const a = health.alerts[repo];
    let alerts = null;
    if (a) {
      const serious = a.open.filter((x) => x.severity === "critical" || x.severity === "high");
      const ages = serious.map((x) => ageDays(nowTime, x.created_at)).filter(Number.isFinite);
      alerts = {
        open: a.open.length, more: Boolean(a.more), serious: serious.length,
        critical: serious.filter((x) => x.severity === "critical").length, high: serious.filter((x) => x.severity === "high").length,
        oldestDays: ages.length ? Math.max(...ages) : null,
      };
    }
    return { repo, isPublic, alerts, off: health.off.includes(repo), profile: health.profiles[repo] || null };
  });
  return {
    rows, denied: health.denied || "", issues: health.issues || [],
    alertsRead: rows.filter((r) => r.alerts).length, alertsOff: rows.filter((r) => r.off).length,
    publicRepos: rows.filter((r) => r.isPublic).length,
  };
}

// ---------- Conversations ----------
// Comments, reviews, and review comments on issues and pull requests that involve the user.
const CONVERSATION_FILTERS = {
  all: () => true,
  others: (c) => !c.mine,
  mine: (c) => c.mine,
  reviews: (c) => c.kind !== "comment",
  bots: (c) => c.bot,
  awaiting: (c) => Boolean(c.awaiting),
};

// The conversation request runs one search for issues and one for pull requests. Each kind reports
// its own counts, and null when GitHub did not return that search.
const CONVERSATION_SEARCHES = ["issues", "pullRequests"];

function flattenConversations(data, login) {
  const me = String(login || "").toLowerCase();
  const searches = {};
  const seen = new Set();
  const nodes = [];
  for (const key of CONVERSATION_SEARCHES) {
    const search = data && data[key];
    if (!Array.isArray(search?.nodes)) { searches[key] = null; continue; }
    const usable = search.nodes.filter((n) => n && n.repository && Number.isInteger(n.number));
    for (const n of usable) {
      const id = `${n.repository.nameWithOwner}#${n.number}`;
      if (!seen.has(id)) { seen.add(id); nodes.push(n); }
    }
    searches[key] = { loaded: usable.length, matched: Number.isInteger(search.issueCount) ? search.issueCount : usable.length };
  }
  const items = [];
  const truncated = { comments: 0, reviews: 0, reviewComments: 0, threads: 0 };
  let limitedPulls = limitedSearch(data?.pullRequests);
  const person = (author) => {
    const name = author?.login || "ghost";
    return { author: name, bot: isBotAccount(author?.__typename, name), mine: name.toLowerCase() === me };
  };
  for (const n of nodes) {
    const isPr = n.__typename === "PullRequest";
    const raw = String((isPr ? n.prState : n.issueState) || "").toLowerCase();
    const thread = {
      repo: n.repository.nameWithOwner,
      number: n.number,
      title: String(n.title || ""),
      isPr,
      state: isPr && n.merged ? "merged" : raw === "open" ? "open" : "closed",
      author: n.author?.login || "",
    };
    const before = truncated.comments + truncated.reviews + truncated.reviewComments;
    const comments = n.comments?.nodes || [];
    if (n.comments?.totalCount > comments.length) truncated.comments += 1;
    for (const c of comments) if (c) items.push({ kind: "comment", thread, ...person(c.author), at: c.createdAt, body: String(c.bodyText || "") });
    const reviews = n.reviews?.nodes || [];
    if (n.reviews?.totalCount > reviews.length) truncated.reviews += 1;
    for (const r of reviews) {
      if (!r) continue;
      const verdict = String(r.state || "").toLowerCase();
      // A plain COMMENTED review with no body only wraps its inline comments, which are listed below.
      if (r.bodyText || (verdict && verdict !== "commented" && verdict !== "pending")) {
        items.push({ kind: "review", thread, ...person(r.author), at: r.createdAt, body: String(r.bodyText || ""), verdict });
      }
      const inline = r.comments?.nodes || [];
      if (r.comments?.totalCount > inline.length) truncated.reviewComments += 1;
      for (const c of inline) if (c) items.push({ kind: "inline", thread, ...person(c.author), at: c.createdAt, body: String(c.bodyText || ""), path: String(c.path || "") });
    }
    if (truncated.comments + truncated.reviews + truncated.reviewComments > before) {
      truncated.threads += 1;
      if (isPr && thread.state === "open") limitedPulls = true;
    }
  }
  const valid = items.filter((c) => Number.isFinite(Date.parse(c.at)));
  valid.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  // A thread awaits your reply when it is open, you opened it or wrote in it, and its latest comment from
  // a person, not a bot, is someone else's. That latest comment is marked, so each thread counts once.
  const joined = new Set(valid.filter((c) => c.mine).map((c) => `${c.thread.repo}#${c.thread.number}`));
  const latest = new Set();
  for (const c of valid) {
    const key = `${c.thread.repo}#${c.thread.number}`;
    if (c.bot || latest.has(key)) continue;
    latest.add(key);
    const yours = joined.has(key) || (me && c.thread.author.toLowerCase() === me);
    if (!c.mine && c.thread.state === "open" && yours) c.awaiting = true;
  }
  const found = CONVERSATION_SEARCHES.map((key) => searches[key]).filter(Boolean);
  return {
    items: valid,
    threads: nodes.length,
    matched: found.reduce((sum, s) => sum + s.matched, 0),
    searches,
    usable: found.length > 0,
    truncated, limitedPulls,
  };
}

function filterConversations(items, filter, repo, query) {
  const f = CONVERSATION_FILTERS[filter] || CONVERSATION_FILTERS.all;
  const q = String(query || "").trim().toLowerCase();
  return (items || []).filter((c) => f(c) && (!repo || c.thread.repo === repo) &&
    (!q || `${c.thread.repo} ${c.thread.title} ${c.author} ${c.body} ${c.path || ""}`.toLowerCase().includes(q)));
}

// ---------- Written text behind an event ----------
// A comment, a review, or the description of an issue or pull request the event opened. It comes from
// the event payload when GitHub includes it. A comment event without one is matched to your comment in
// the loaded conversations: same kind, thread, and author, created within two minutes of the event.
const TEXT_LIMIT = 20000;
const TEXT_MATCH_MS = 120000;
const COMMENT_EVENTS = {
  IssueCommentEvent: { kind: "comment", label: "Comment", always: true },
  PullRequestReviewCommentEvent: { kind: "inline", label: "Review comment", always: true },
  CommitCommentEvent: { kind: null, label: "Commit comment", always: true },
  PullRequestReviewEvent: { kind: "review", label: "Review", always: false },
};

// Removing a comment can join the surrounding text into a new opener. Bound the number of
// rescans and withhold text with unresolved markup so hidden content cannot become visible.
const COMMENT_STRIP_PASSES = 8;
function stripHtmlComments(text) {
  for (let pass = 0; pass < COMMENT_STRIP_PASSES; pass += 1) {
    if (!text.includes("<!--")) return text;
    text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  }
  return text.includes("<!--") ? "" : text;
}

// Line endings normalized, hidden HTML comments and runs of blank lines removed.
function cleanText(value) {
  return stripHtmlComments(String(value).replace(/\r\n?/g, "\n")).replace(/\n{3,}/g, "\n\n").trim();
}

// Cleaned text, cut at TEXT_LIMIT characters with the remainder counted, or null when nothing is left.
function textInfo(label, raw, source) {
  const text = cleanText(raw ?? "");
  if (!text) return null;
  const clipped = Math.max(0, text.length - TEXT_LIMIT);
  return { label, text: clipped ? text.slice(0, TEXT_LIMIT) : text, clipped, source };
}

// Your own comments in the loaded conversations, keyed by kind and thread.
function conversationIndex(items, login) {
  const me = String(login || "").toLowerCase();
  const index = new Map();
  for (const c of items || []) {
    if (!c || !c.body || String(c.author).toLowerCase() !== me) continue;
    const key = `${c.kind}|${c.thread.repo}#${c.thread.number}`;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(c);
  }
  return index;
}

// { label, text, clipped, source: "event" | "conversation" } when the text is known,
// { label, missing: true } for a comment whose text GitHub did not send, or null when there is no text.
// Cleaned once per event and conversation index, since Stream renders and searches on every keystroke.
// Loaded events are not changed afterwards, and callers only read the result.
const eventTexts = new WeakMap();
function eventText(event, index) {
  if (!event || typeof event !== "object") return findEventText(event, index);
  const hit = eventTexts.get(event);
  if (hit && hit.index === index) return hit.value;
  const value = findEventText(event, index);
  eventTexts.set(event, { index, value });
  return value;
}

function findEventText(event, index) {
  const p = (event && event.payload) || {};
  const type = event && event.type;
  const comment = COMMENT_EVENTS[type];
  let holder;
  let label;
  if (comment) { holder = type === "PullRequestReviewEvent" ? p.review : p.comment; label = comment.label; }
  else if (type === "IssuesEvent" && p.action === "opened") { holder = p.issue; label = "Issue description"; }
  else if (type === "PullRequestEvent" && p.action === "opened") { holder = p.pull_request; label = "Pull request description"; }
  else return null;
  if (holder && typeof holder.body === "string") return textInfo(label, holder.body, "event");
  // The object arrived with an empty body, or this is a description GitHub left out.
  if ((holder && holder.body === null) || !comment) return null;
  const number = type === "IssueCommentEvent" ? p.issue?.number : p.pull_request?.number;
  const at = Date.parse(event.created_at);
  const candidates = comment.kind && index ? index.get(`${comment.kind}|${repoName(event)}#${number}`) : null;
  let best = null;
  for (const c of candidates || []) {
    const gap = Math.abs(Date.parse(c.at) - at);
    if (gap <= TEXT_MATCH_MS && (!best || gap < best.gap)) best = { c, gap };
  }
  if (best) return textInfo(label, best.c.body, "conversation");
  return comment.always ? { label, missing: true } : null;
}

const MINOR_PR_ACTIONS = new Set(["labeled", "unlabeled", "synchronize", "assigned", "unassigned", "review_requested", "review_request_removed", "edited"]);
function isMinor(event) {
  const p = (event && event.payload) || {};
  return (event.type === "PullRequestEvent" || event.type === "IssuesEvent") && MINOR_PR_ACTIONS.has(p.action);
}

// Search text covers the repository, the description, the branch, and any comment text.
function filterEvents(events, filter, repo, query, hideMinor, prInfo, index) {
  const f = FILTERS[filter] || FILTERS.all;
  const q = String(query || "").trim().toLowerCase();
  return (events || []).filter((e) => f(e) && (!hideMinor || !isMinor(e)) && (!repo || repoName(e) === repo) &&
    (!q || `${repoName(e)} ${describeEvent(e, prInfo)} ${branchOf(e)} ${eventText(e, index)?.text || ""}`.toLowerCase().includes(q)));
}

// ---------- Pull request details, token metadata, and rate limits ----------
// One shape for a pull request from either the authored search or the event-referenced lookup.
// Returns null when GitHub left out the fields the summaries depend on.
function normalizePullRequest(pr, repo, number, source) {
  if (!pr || typeof pr.title !== "string" || !Number.isInteger(pr.reviews?.totalCount)) return null;
  const { timelineItems, ...rest } = pr;
  return {
    ...rest, repo, number, source, ...timelineOf(timelineItems),
    headRef: pr.headRefName, headRepo: pr.headRepository?.nameWithOwner, author: pr.author?.login, mergedBy: pr.mergedBy?.login,
    authorBot: isBotAccount(pr.author?.__typename, pr.author?.login),
    reviews: pr.reviews.totalCount,
    reviewList: (Array.isArray(pr.reviews.nodes) ? pr.reviews.nodes : []).map((r) => ({
      login: r?.author?.login || "", at: r?.submittedAt,
      state: typeof r?.state === "string" ? r.state.toLowerCase() : null,
      bot: isBotAccount(r?.author?.__typename, r?.author?.login),
    })),
  };
}

// A pull request from the public search, shaped by the main process. Search has no reviews, sizes,
// branch, merger, or commits, so those stay null and every summary treats them as unknown.
function normalizeSearchPullRequest(item) {
  if (!item || typeof item.repo !== "string" || !Number.isInteger(item.number) || typeof item.title !== "string" || !validTime(item.createdAt)) return null;
  const merged = validTime(item.mergedAt);
  return {
    repo: item.repo, number: item.number, source: "public-search", title: item.title,
    state: item.state === "open" ? "OPEN" : merged ? "MERGED" : "CLOSED", merged, isDraft: Boolean(item.draft),
    createdAt: item.createdAt, mergedAt: merged ? item.mergedAt : null, closedAt: validTime(item.closedAt) ? item.closedAt : null,
    author: item.author, authorBot: isBotAccount(item.authorType, item.author), mergedBy: null,
    additions: null, deletions: null, headRef: null, reviews: null, reviewList: null, readyAt: null, requests: null,
  };
}

// What a separate read of a pull request's commits adds: when the last commit landed, how many commits
// there are, whether an agent authored or co-authored the first or the last one, and what the checks on
// the last commit say. `node` is the GraphQL repository node. A missing check result is "none" only when
// it is known to be readable: the repository is public, or `readsPrivateChecks` says the answering token
// can read check results in private repositories (GitHub serves those to a classic token with the repo
// scope, not to a fine-grained one). Otherwise it is left blank for resolveBlankChecks.
const CHECK_STATES = { SUCCESS: "passed", FAILURE: "failed", ERROR: "failed", PENDING: "pending", EXPECTED: "pending" };
// What became of the review threads AI reviewers opened on a pull request. A thread is outdated when the
// code at its line changed after it was opened, resolved when someone marked it so, and open when neither.
// All three are read as they stand now, not as they stood at the merge. Null when the threads were not read;
// capped when the pull request has more threads than were read.
function threadFacts(threads) {
  if (!threads || !Array.isArray(threads.nodes)) return null;
  const ai = threads.nodes.map((t) => {
    const author = t?.comments?.nodes?.[0]?.author;
    const name = aiReviewerOf({ login: author?.login, bot: Boolean(author) && author.__typename !== "User" });
    return name ? { name, outdated: Boolean(t.isOutdated), resolved: Boolean(t.isResolved) } : null;
  }).filter(Boolean);
  const by = {};
  for (const t of ai) by[t.name] = (by[t.name] || 0) + 1;
  return {
    n: ai.length,
    outdated: ai.filter((t) => t.outdated).length,
    resolved: ai.filter((t) => !t.outdated && t.resolved).length,
    open: ai.filter((t) => !t.outdated && !t.resolved).length,
    by,
    capped: Number.isInteger(threads.totalCount) && threads.totalCount > threads.nodes.length,
  };
}

function commitFacts(node, { readsPrivateChecks = false, checksDenied = false, threadsDenied = false } = {}) {
  const pull = node?.pullRequest;
  const nodes = Array.isArray(pull?.commits?.nodes) ? pull.commits.nodes : [];
  const last = nodes[nodes.length - 1]?.commit;
  if (!last || !validTime(last.committedDate)) return null;
  const firstNodes = Array.isArray(pull.firstCommit?.nodes) ? pull.firstCommit.nodes : [];
  const logins = [...firstNodes, ...nodes].flatMap((n) => (Array.isArray(n?.commit?.authors?.nodes) ? n.commit.authors.nodes : []))
    .map((a) => a?.user?.login).filter((l) => typeof l === "string");
  const state = last.statusCheckRollup?.state;
  const readable = !checksDenied && (node.isPrivate === false || readsPrivateChecks);
  let checks = null;
  if (typeof state === "string" && Object.hasOwn(CHECK_STATES, state)) checks = CHECK_STATES[state];
  else if (last.statusCheckRollup === null && readable) checks = "none";
  return {
    lastCommitAt: last.committedDate,
    commitCount: Number.isInteger(pull.commits.totalCount) ? pull.commits.totalCount : null,
    commitAgent: agentFromLogins(logins),
    checks,
    // No result came back and nothing says whether one could have: decided per repository below.
    checksBlank: checks === null && last.statusCheckRollup === null && !checksDenied,
    aiThreads: threadsDenied ? null : threadFacts(pull.reviewThreads),
  };
}

// What stands between an open pull request and its merge, from its own read. `node` is the GraphQL repository
// node. Every value is null where GitHub refused it, had not worked it out yet, or cut the list short, and
// null is never "no conflict" or "not failing". `failing` lists the checks that failed on the last commit:
// whether each is required, and what the same name shows on the base branch now. A name that both passed and
// failed there, in two workflows, settles nothing and stays null. `partial` is true when some check on the
// last commit was not read, so the list can be short.
const CHECK_RESULTS = { SUCCESS: "passed", FAILURE: "failed", ERROR: "failed", TIMED_OUT: "failed", STARTUP_FAILURE: "failed" };
function checkContexts(rollup) {
  const nodes = rollup?.contexts?.nodes;
  if (!Array.isArray(nodes)) return null;
  const list = nodes.map((n) => ({ name: n?.name ?? n?.context, result: CHECK_RESULTS[n?.conclusion ?? n?.state] || null, required: typeof n?.isRequired === "boolean" ? n.isRequired : null }))
    .filter((c) => typeof c.name === "string" && c.name);
  return { list, partial: list.length !== rollup.contexts.totalCount };
}
// The pull requests that mention one, from its own read. Null when it was not read.
function mentionFacts(node) {
  const nodes = node?.pullRequest?.timelineItems?.nodes;
  if (!Array.isArray(nodes)) return null;
  return nodes.map((n) => n?.source).filter((s) => s?.__typename === "PullRequest" && Number.isInteger(s.number) && validTime(s.createdAt) && typeof s.repository?.nameWithOwner === "string")
    .map((s) => ({ repo: s.repository.nameWithOwner, number: s.number, at: s.createdAt }));
}
// The paths a pull request changes, held for this session only. `more` when it changes more than were read.
function fileList(files) {
  if (!Array.isArray(files?.nodes)) return null;
  const paths = files.nodes.map((f) => f?.path).filter((p) => typeof p === "string" && p);
  const count = Number.isInteger(files.totalCount) ? files.totalCount : paths.length;
  return { paths, count, more: count > paths.length };
}
function blockerFacts(node) {
  const pull = node?.pullRequest;
  if (!pull || typeof pull.baseRefName !== "string") return null;
  const head = checkContexts(pull.commits?.nodes?.[0]?.commit?.statusCheckRollup);
  const base = checkContexts(pull.baseRef?.target?.statusCheckRollup);
  const onBase = (name) => {
    const results = new Set((base?.list || []).filter((c) => c.name === name).map((c) => c.result));
    return results.size === 1 ? [...results][0] : null;
  };
  const names = [...new Set((head?.list || []).filter((c) => c.result === "failed").map((c) => c.name))];
  return {
    conflict: pull.mergeable === "CONFLICTING" ? true : pull.mergeable === "MERGEABLE" ? false : null,
    decision: typeof pull.reviewDecision === "string" ? pull.reviewDecision.toLowerCase() : null,
    base: pull.baseRefName,
    failing: head && names.map((name) => {
      const runs = head.list.filter((c) => c.name === name && c.result === "failed");
      return { name, required: runs.some((c) => c.required) ? true : runs.every((c) => c.required === false) ? false : null, onBase: onBase(name) };
    }),
    partial: head ? head.partial : null,
    files: fileList(pull.files),
  };
}

// A blank check result in a repository where another pull request's result was read is a real "none":
// the same token read both. In a repository where no result was read at all it stays unknown, since
// that is also what a token that cannot read check results looks like.
function resolveBlankChecks(prInfo) {
  const rows = Object.values(prInfo || {}).filter(Boolean);
  const readable = new Set(rows.filter((pr) => pr.checks && pr.checks !== "none").map((pr) => pr.repo));
  for (const pr of rows) {
    if (pr.checksBlank && pr.checks == null && readable.has(pr.repo)) pr.checks = "none";
  }
  return prInfo;
}

// ---------- Repository setup ----------
// What each repository's default branch requires, whether auto-merge can be turned on, and which agent
// instruction files sit at its root. Read so a suggestion names the guardrail a repository lacks instead of
// assuming it lacks every one. Each value is null where it could not be read, and null is never "missing".
const INSTRUCTION_FILES = Object.freeze({ agentsFile: "AGENTS.md", claudeFile: "CLAUDE.md", copilotFile: ".github/copilot-instructions.md", cursorRules: ".cursor/rules" });
const CHECK_RULES = new Set(["REQUIRED_STATUS_CHECKS", "REQUIRED_WORKFLOW_STATUS_CHECKS"]);
const SETUP_RULE_LIMIT = 50; // SETUP_FIELDS in main.js has no continuation or total.

// `node` is one repository from the repoSetup read; `denied` holds the paths under it that GitHub
// refused, such as "defaultBranchRef.rules" or "agentsFile". Null when the repository did not load.
// requiredCheck: "ruleset" or "protection" for where a required check comes from, "none" when both could
// be read and neither requires one, null when unread.
function setupFacts(node, denied = []) {
  if (!node || typeof node !== "object") return null;
  const refused = (field) => [...denied].some((p) => p === field || p.startsWith(`${field}.`) || field.startsWith(`${p}.`));
  const branch = node.defaultBranchRef && typeof node.defaultBranchRef === "object" ? node.defaultBranchRef : null;
  const rulesRead = Boolean(branch) && !refused("defaultBranchRef.rules") && Array.isArray(branch.rules?.nodes);
  const types = rulesRead ? branch.rules.nodes.map((r) => r?.type) : [];
  const rulesComplete = rulesRead && types.length < SETUP_RULE_LIMIT && types.every((t) => typeof t === "string" && t);
  const contexts = branch?.refUpdateRule?.requiredStatusCheckContexts;
  const protectionRead = !refused("defaultBranchRef.refUpdateRule")
    && (branch?.refUpdateRule === null || (Array.isArray(contexts) && contexts.every((c) => typeof c === "string" && c)));
  const requiredCheck = types.some((t) => CHECK_RULES.has(t)) ? "ruleset" : protectionRead && contexts?.length ? "protection"
    : rulesComplete && protectionRead ? "none" : null;
  const found = [];
  let unread = false;
  for (const [alias, file] of Object.entries(INSTRUCTION_FILES)) {
    if (refused(alias) || node[alias] === undefined) unread = true;
    else if (node[alias] && typeof node[alias] === "object") found.push(file);
  }
  return {
    autoMerge: typeof node.autoMergeAllowed === "boolean" && !refused("autoMergeAllowed") ? node.autoMergeAllowed : null,
    requiredCheck,
    copilotReview: types.includes("COPILOT_CODE_REVIEW") ? true : rulesComplete ? false : null,
    // A second credential cannot extend this fixed page. Keep genuine access failures eligible for retry.
    ...(rulesRead && !denied.length && (!rulesComplete || !protectionRead) ? { partialRules: true } : {}),
    // A file found is found even when another could not be read; none found counts only when all were read.
    instructions: found.length || !unread ? found : null,
  };
}

// In the public view, search returns pull requests without branch names, but the public Events feed names
// the branch of each pull request it mentions. This copies those names onto the matching records, so
// agent work can be told apart for the pull requests the feed covers. Returns how many it filled.
function applyEventBranches(prInfo, events) {
  let filled = 0;
  for (const e of Array.isArray(events) ? events : []) {
    if (e?.type !== "PullRequestEvent") continue;
    const pull = e.payload?.pull_request;
    const ref = pull?.head?.ref;
    const number = Number.isInteger(e.payload?.number) ? e.payload.number : pull?.number;
    const pr = prInfo?.[prKey(repoName(e), number)];
    if (!pr || typeof pr.headRef === "string" || typeof ref !== "string" || !ref) continue;
    pr.headRef = ref;
    filled += 1;
  }
  return filled;
}

// When review could start on a pull request: the first time a draft was marked ready, and each review
// request with its time and the requested login (null for a team). Null when the timeline was not read.
const validTime = (at) => typeof at === "string" && Number.isFinite(Date.parse(at));
function timelineOf(items) {
  const nodes = Array.isArray(items?.nodes) ? items.nodes.filter(Boolean) : null;
  if (!nodes) return { readyAt: null, requests: null };
  const ready = nodes.filter((n) => n.__typename === "ReadyForReviewEvent" && validTime(n.createdAt))
    .map((n) => n.createdAt).sort((a, b) => Date.parse(a) - Date.parse(b));
  const requests = nodes.filter((n) => n.__typename === "ReviewRequestedEvent" && validTime(n.createdAt)).map((n) => ({
    login: n.requestedReviewer?.__typename === "User" && typeof n.requestedReviewer.login === "string" ? n.requestedReviewer.login : null,
    at: n.createdAt,
  }));
  return { readyAt: ready[0] || null, requests };
}

// Where the wait for a review starts. For a pull request as a whole it is when it was ready for review:
// when a draft was first marked ready, if that came before the review, or else when it opened. For one
// reviewer it is the earliest request to that person before their review, when there is one, since the
// clock for answering an ask starts with the ask. `from` says which: "request", "ready", or "opened".
function reviewClock(pr, reviewAt, reviewer) {
  const at = Date.parse(reviewAt);
  if (reviewer && Array.isArray(pr.requests)) {
    const name = reviewer.toLowerCase();
    const asked = pr.requests.filter((r) => r.login && r.login.toLowerCase() === name && Date.parse(r.at) <= at)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
    if (asked && Date.parse(asked.at) >= Date.parse(pr.createdAt)) return { start: asked.at, from: "request" };
  }
  if (pr.readyAt && Date.parse(pr.readyAt) <= at && Date.parse(pr.readyAt) > Date.parse(pr.createdAt)) return { start: pr.readyAt, from: "ready" };
  return { start: pr.createdAt, from: "opened" };
}
const clockCounts = () => ({ request: 0, ready: 0, opened: 0 });
// One sentence on where review waits started. `asked` names who was asked, for request-timed waits.
function clockText(c, asked) {
  if (!c) return "";
  const total = c.request + c.ready + c.opened;
  if (!total) return "";
  const parts = [];
  if (c.request) parts.push(`from ${asked} review request on ${plural(c.request, "pull request")}`);
  if (c.ready) parts.push(`from when a draft was marked ready on ${c.ready}`);
  if (c.opened) parts.push(`from opening on ${c.opened}`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}` : parts[0];
  return `Timed ${list}${c.opened && asked ? ", where no earlier request was recorded" : ""}.`;
}

// The X-Accepted-GitHub-Permissions value lists the permissions an endpoint needs, comma separated.
// When several sets work, the sets are separated by semicolons.
// Header names that differ from the label on GitHub's token settings page.
const PERMISSION_LABELS = { user_events: "Events (account permission)", vulnerability_alerts: "Dependabot alerts" };
function parseAcceptedPermissions(header) {
  return String(header || "").split(";").map((set) => set.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [name, access] = part.split("=").map((x) => x.trim());
    const label = Object.hasOwn(PERMISSION_LABELS, name) ? PERMISSION_LABELS[name] : name.replace(/_/g, " ");
    return `${label.charAt(0).toUpperCase()}${label.slice(1)}${access ? `: ${access}` : ""}`;
  })).filter((set) => set.length);
}

// GitHub can send the expiry of a personal access token, for example "2026-12-01 00:00:00 UTC".
function parseTokenExpiry(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  let time;
  if (m) {
    const zone = !m[3] || m[3] === "UTC" || m[3] === "Z" ? "Z" : m[3].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
    time = Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${zone}`);
  } else {
    time = Date.parse(text);
  }
  return Number.isFinite(time) ? new Date(time) : null;
}

const TOKEN_EXPIRY_WARN_DAYS = 14;
function tokenExpiryStatus(expires, now) {
  if (!(expires instanceof Date)) return null;
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const days = (expires.getTime() - nowTime) / DAY_MS;
  return { at: expires, days, expired: days <= 0, soon: days > 0 && days <= TOKEN_EXPIRY_WARN_DAYS };
}

// Classic scopes that only read are the "read:" ones and these, with notifications because Activity Desk
// needs it. Any other scope, one GitHub adds later included, counts as allowing writes.
const READ_SCOPES = new Set(["notifications", "offline_access", "user:email"]);
function classicScopes(header) {
  if (header == null) return null;
  const scopes = String(header).split(",").map((s) => s.trim()).filter(Boolean);
  return { scopes, write: scopes.filter((s) => !s.startsWith("read:") && !READ_SCOPES.has(s)) };
}

// ---------- Two tokens, one account ----------
// A fine-grained token and a classic token for the same account can see different parts of it: the
// fine-grained token reaches one resource owner, and the classic one reaches what its scopes allow.
// These helpers merge what each token returned for one source and count what only one of them saw.
const TOKEN_SLOTS = ["fine-grained", "classic"];

// loads: [{ slot, value }]. entries(value) lists [key, item] pairs. A later item replaces an earlier
// one for the same key only when better(later, earlier) says so.
function unionBySlot(loads, entries, better) {
  const merged = new Map();
  const seenBy = new Map();
  for (const { slot, value } of loads) {
    for (const [key, item] of entries(value)) {
      if (!merged.has(key) || (better && better(item, merged.get(key)))) merged.set(key, item);
      if (!seenBy.has(key)) seenBy.set(key, new Set());
      seenBy.get(key).add(slot);
    }
  }
  const only = {};
  for (const { slot } of loads) only[slot] = 0;
  for (const slots of seenBy.values()) if (slots.size === 1) only[[...slots][0]] += 1;
  return { merged, only };
}

// Events from each token's read of the same feed, joined by event id.
function mergeTokenEvents(loads) {
  const { merged, only } = unionBySlot(loads.map((l) => ({ slot: l.slot, value: l.events })),
    (events) => (events || []).filter((e) => e && e.id != null).map((e) => [String(e.id), e]));
  return { events: [...merged.values()], only };
}

function mergeReviewRequestSearches(loads) {
  const { merged, only } = unionBySlot(loads.map(({ slot, search }) => ({ slot, value: search.nodes })),
    (nodes) => nodes.filter((n) => n?.repository).map((n) => [prKey(n.repository.nameWithOwner, n.number), n]));
  const counts = loads.map(({ search }) => search.issueCount).filter(Number.isInteger);
  return {
    search: { nodes: [...merged.values()], issueCount: Math.max(merged.size, ...counts), limited: loads.some((l) => limitedSearch(l.search)) },
    only: { "fine-grained": 0, classic: 0, ...only },
  };
}

function completePullRequestSearch(load) {
  return Boolean(load && !load.capped && !load.partial && !load.issue && Number.isSafeInteger(load.total)
    && load.total >= 0 && load.loaded === load.total);
}

// Pull request searches from each token, joined by repository and number. loads: [{ slot, load }]
// with the load shape of one search. The total is the larger match count, since each search counts
// only what its token can read.
function mergePullRequestLoads(loads) {
  const { merged, only } = unionBySlot(loads.map((l) => ({ slot: l.slot, value: l.load.info })), (info) => Object.entries(info || {}));
  const all = loads.map((l) => l.load);
  const loaded = merged.size;
  return {
    info: Object.fromEntries(merged),
    loaded,
    total: Math.max(loaded, ...all.map((l) => l.total || 0)),
    capped: all.some((l) => l.capped),
    partial: all.some((l) => l.partial),
    partialSlots: loads.filter((l) => l.load.partial).map((l) => l.slot),
    issue: loads.filter((l) => l.load.issue).map((l) => `With the ${l.slot} token: ${l.load.issue}`).join(" "),
    days: all[0]?.days,
    only,
  };
}

// Conversation searches from each token, joined per search by thread. The copy of a thread that
// carries more comments and reviews is kept. Returns the shape flattenConversations reads.
function mergeConversationData(loads) {
  const size = (n) => (n.comments?.nodes?.length || 0) + (n.reviews?.nodes?.length || 0);
  const data = {};
  const only = {};
  for (const { slot } of loads) only[slot] = 0;
  for (const key of CONVERSATION_SEARCHES) {
    const found = loads.filter((l) => Array.isArray(l.data?.[key]?.nodes));
    if (!found.length) continue;
    const { merged, only: seen } = unionBySlot(found.map((l) => ({ slot: l.slot, value: l.data[key].nodes })),
      (nodes) => nodes.filter((n) => n && n.repository && Number.isInteger(n.number)).map((n) => [`${n.repository.nameWithOwner}#${n.number}`, n]),
      (a, b) => size(a) > size(b));
    for (const [slot, n] of Object.entries(seen)) only[slot] += n;
    const counts = found.map((l) => l.data[key].issueCount).filter(Number.isInteger);
    data[key] = { nodes: [...merged.values()], issueCount: Math.max(merged.size, ...counts), limited: loads.some((l) => limitedSearch(l.data?.[key])) };
  }
  return { data, only };
}

// Of two reads of the contribution year, the one that hides fewer contributions from its token.
// reads: [{ slot, data }] where data is the GraphQL response body. Returns the chosen read or null.
function pickContributionYear(reads) {
  const rank = (r) => {
    const c = r.data?.data?.viewer?.contributionsCollection;
    if (!Array.isArray(c?.contributionCalendar?.weeks)) return null;
    return [r.data.errors?.length ? 1 : 0, Number.isInteger(c.restrictedContributionsCount) ? c.restrictedContributionsCount : Infinity];
  };
  let best = null;
  for (const r of reads) {
    const score = rank(r);
    if (score && (!best || score[0] < best.score[0] || (score[0] === best.score[0] && score[1] < best.score[1]))) best = { ...r, score };
  }
  return best;
}

const RATE_LABELS = { core: "REST", graphql: "GraphQL", search: "Search" };
const RATE_LOW_SHARE = 0.1;
function summarizeRateLimit(data) {
  const resources = data?.resources || {};
  return Object.keys(RATE_LABELS).filter((name) => resources[name]).map((name) => {
    const r = resources[name];
    const share = r.limit > 0 ? r.remaining / r.limit : null;
    return { name, label: RATE_LABELS[name], limit: r.limit, remaining: r.remaining, used: r.used,
      resetAt: new Date(r.reset * 1000), share, low: share != null && share < RATE_LOW_SHARE };
  });
}

// ---------- Footprint: repository traffic, stars, and saved history ----------
const FOOTPRINT_WEEKS = 13;
const FOOTPRINT_MIN_VISITORS = 20;
const NEW_REFERRER_DAYS = 30;

const sumKnown = (values) => {
  const known = values.filter((v) => Number.isFinite(v));
  return known.length ? sum(known) : null;
};

// fp: { repos, traffic: { repo: { views, clones, referrers } }, stars: { repo: [starred_at] } }
// saved: the main process's saved history for this account, { repos: { repo: { views, clones, counts, referrers } } }
const TRAFFIC_WINDOW_DAYS = 14; // GitHub's traffic endpoints return the last 14 days
function completeStarDates(times, count, nowTime = Date.now()) {
  return Array.isArray(times) && times.length === count &&
    times.every((at) => validTime(at) && /^\d{4}-\d\d-\d\dT/.test(at) && Date.parse(at) <= nowTime);
}

function summarizeFootprint(fp, saved, now) {
  const nowTime = now == null ? Date.now() : new Date(now).getTime();
  const dayKey = (offset) => new Date(nowTime - offset * DAY_MS).toISOString().slice(0, 10);
  const savedRepos = saved?.repos || {};
  const traffic = fp?.traffic || {};
  const starLists = fp?.stars || {};

  const rows = (fp?.repos || []).map((r) => {
    const t = traffic[r.full_name] || {};
    const times = starLists[r.full_name];
    let stars14 = null;
    let stars30 = null;
    let starSource = null;
    if (completeStarDates(times, r.stargazers_count, nowTime)) {
      const ages = times.map((at) => (nowTime - Date.parse(at)) / DAY_MS);
      stars14 = ages.filter((a) => a >= 0 && a < 14).length;
      stars30 = ages.filter((a) => a >= 0 && a < 30).length;
      starSource = "timestamps";
    } else {
      // Without timestamps, compare with the saved count from 30 or more days ago.
      const counts = savedRepos[r.full_name]?.counts || {};
      const past = Object.keys(counts).filter((d) => d <= dayKey(30)).sort().pop();
      if (past && Number.isFinite(r.stargazers_count)) {
        stars30 = r.stargazers_count - counts[past][0];
        starSource = "history";
      }
    }
    return {
      repo: r.full_name, private: r.private, stars: r.stargazers_count, forks: r.forks_count,
      views: t.views?.count ?? null, uniques: t.views?.uniques ?? null,
      clones: t.clones?.count ?? null, cloners: t.clones?.uniques ?? null,
      stars14, stars30, starSource,
    };
  });

  const totals = {
    views: sumKnown(rows.map((r) => r.views)),
    uniques: sumKnown(rows.map((r) => r.uniques)),
    clones: sumKnown(rows.map((r) => r.clones)),
    cloners: sumKnown(rows.map((r) => r.cloners)),
    withTraffic: rows.filter((r) => r.views != null).length,
  };

  // Daily views across repositories: saved days first, then today's 14-day response on top.
  // GitHub omits days with no views, so a read saves its day and the 13 before, with zero for the days
  // GitHub left out. A day is known only when every repository that had been read by then has an entry
  // for it: a repository whose traffic was not read that day could have had any number of views.
  const daily = new Map();
  const perRepo = [];
  let firstSaved = null;
  for (const r of rows) {
    const merged = { ...(savedRepos[r.repo]?.views || {}) };
    const live = traffic[r.repo]?.views?.views;
    if (Array.isArray(live)) for (let d = 0; d < TRAFFIC_WINDOW_DAYS; d += 1) merged[dayKey(d)] = [0, 0];
    for (const d of Array.isArray(live) ? live : []) {
      const day = String(d?.timestamp || "").slice(0, 10);
      if (day && Number.isFinite(d.count)) merged[day] = [d.count, d.uniques];
    }
    let first = null;
    for (const [day, [n]] of Object.entries(merged)) {
      daily.set(day, (daily.get(day) || 0) + n);
      if (!first || day < first) first = day;
    }
    if (first) perRepo.push({ days: merged, first });
    if (first && (!firstSaved || first < firstSaved)) firstSaved = first;
  }
  const read = (day) => perRepo.some((m) => Object.hasOwn(m.days, day)) &&
    perRepo.every((m) => m.first > day || Object.hasOwn(m.days, day));
  const weeks = [];
  for (let w = FOOTPRINT_WEEKS - 1; w >= 0; w -= 1) {
    let n = 0;
    let known = false;
    for (let d = 0; d < 7; d += 1) {
      const day = dayKey(w * 7 + d);
      n += daily.get(day) || 0;
      if (read(day)) known = true;
    }
    weeks.push({ start: dayKey(w * 7 + 6), count: n, known });
  }
  const coveredDays = firstSaved ? Math.floor((nowTime - Date.parse(`${firstSaved}T00:00:00Z`)) / DAY_MS) + 1 : 0;
  // The trend compares two full four-week windows, so every day in both must have been read.
  let gaps = 0;
  for (let d = 0; d < 56; d += 1) if (!read(dayKey(d))) gaps += 1;
  let readDays = 0;
  for (let d = 0; d < coveredDays; d += 1) if (read(dayKey(d))) readDays += 1;
  let trend = null;
  if (coveredDays >= 56 && !gaps) {
    const range = (from, to) => { let n = 0; for (let d = from; d < to; d += 1) n += daily.get(dayKey(d)) || 0; return n; };
    const last = range(0, 28);
    const prev = range(28, 56);
    trend = { last, prev, change: prev ? (last - prev) / prev : null };
  }

  // Where visitors come from in the current 14-day window, summed across repositories.
  const refMap = new Map();
  for (const r of rows) {
    for (const x of traffic[r.repo]?.referrers || []) {
      if (typeof x?.referrer !== "string") continue;
      const cur = refMap.get(x.referrer) || { referrer: x.referrer, count: 0, uniques: 0, repos: 0 };
      cur.count += x.count || 0;
      cur.uniques += x.uniques || 0;
      cur.repos += 1;
      refMap.set(x.referrer, cur);
    }
  }
  const referrers = [...refMap.values()].sort((a, b) => b.count - a.count);

  // Referrers first seen recently. A sighting counts only when saved history began at least
  // 14 days earlier, so the first refresh does not report every referrer as new.
  let historyStart = null;
  for (const entry of Object.values(savedRepos)) {
    for (const series of [entry.views, entry.clones, entry.counts]) {
      for (const day of Object.keys(series || {})) if (!historyStart || day < historyStart) historyStart = day;
    }
    for (const seen of Object.values(entry.referrers || {})) if (!historyStart || seen.first < historyStart) historyStart = seen.first;
  }
  const newReferrers = [];
  for (const [repo, entry] of Object.entries(savedRepos)) {
    for (const [name, seen] of Object.entries(entry.referrers || {})) {
      const lead = historyStart ? (Date.parse(seen.first) - Date.parse(historyStart)) / DAY_MS : 0;
      if (seen.first >= dayKey(NEW_REFERRER_DAYS) && lead >= 14) newReferrers.push({ referrer: name, repo, first: seen.first, peak: seen.peak });
    }
  }
  newReferrers.sort((a, b) => b.first.localeCompare(a.first));

  const findings = [];
  const add = (tone, title, detail) => findings.push({ tone, source: "Repository traffic", title, detail });
  const pctText = (x) => `${Math.round(x * 100)}%`;
  const ranked = rows.filter((r) => r.views).sort((a, b) => b.views - a.views);
  if (totals.views >= FOOTPRINT_MIN_VISITORS && ranked.length > 1 && ranked[0].views / totals.views >= 0.6) {
    add("info", `${ranked[0].repo} drew ${pctText(ranked[0].views / totals.views)} of page views`,
      `${ranked[0].views.toLocaleString()} of ${totals.views.toLocaleString()} views across ${totals.withTraffic} repositories in the last 14 days. One repository carries most of your visible footprint.`);
  }
  const starred = rows.filter((r) => r.starSource === "timestamps" && r.uniques != null);
  const starVisitors = sum(starred.map((r) => r.uniques));
  if (starVisitors >= FOOTPRINT_MIN_VISITORS) {
    const gained = sum(starred.map((r) => r.stars14));
    add("info", `${(gained / starVisitors * 100).toFixed(1)} recent stars per 100 unique visitors`,
      `${gained} current stars dated in the last 14 days against ${starVisitors.toLocaleString()} unique visitors, summed per repository, across ${starred.length} ${starred.length === 1 ? "repository" : "repositories"} with star dates. People can count once per repository. Visitors and stars cannot be matched.`);
  }
  for (const r of rows) {
    if (r.uniques >= FOOTPRINT_MIN_VISITORS && r.stars14 === 0) {
      add("info", `${r.repo} had ${r.uniques} unique visitors in 14 days`,
        "None of its current stars date to that period. These counts cannot tell us whether visitors saw the README or tried the project.");
    }
    if (r.cloners != null && r.uniques != null && r.cloners >= 10 && r.cloners > r.uniques * 2) {
      add("info", `${r.repo} has more cloners than visitors`,
        `${r.cloners} unique cloners against ${r.uniques} unique visitors in 14 days. Clones that skip the page usually come from automation such as CI, mirrors, or package tools.`);
    }
  }
  if (trend && trend.prev >= FOOTPRINT_MIN_VISITORS && trend.change != null && Math.abs(trend.change) >= 0.25) {
    add(trend.change > 0 ? "good" : "warn", `Page views ${trend.change > 0 ? "rose" : "fell"} ${pctText(Math.abs(trend.change))} over four weeks`,
      `${trend.last.toLocaleString()} views in the last 28 days against ${trend.prev.toLocaleString()} in the 28 before, from saved history.`);
  }
  if (newReferrers.length) {
    add("good", `${newReferrers.length} new ${newReferrers.length === 1 ? "referrer" : "referrers"} in the last ${NEW_REFERRER_DAYS} days`,
      newReferrers.slice(0, 4).map((x) => `${x.referrer} → ${x.repo.split("/")[1]} (${x.first})`).join(", "));
  }

  return { rows, totals, weeks, coveredDays, gaps, readDays, firstSaved, trend, referrers, newReferrers, historyStart, findings };
}

// ---------- Contribution history across calendar years ----------
const HISTORY_MIN_YEAR_TOTAL = 50;
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// byYear: { [year]: contributionsCollection for that calendar year }. todayKey: local YYYY-MM-DD.
function summarizeContributionHistory(byYear, todayKey, createdAt) {
  const thisYear = Number(String(todayKey).slice(0, 4));
  const createdYear = createdAt ? new Date(createdAt).getUTCFullYear() : null;
  const years = [];
  const allDays = [];
  for (const [key, c] of Object.entries(byYear || {})) {
    const year = Number(key);
    const days = [];
    for (const week of c?.contributionCalendar?.weeks || []) {
      for (const d of week.contributionDays || []) {
        if (typeof d?.date === "string" && d.date.startsWith(`${year}-`) && d.date <= todayKey && Number.isFinite(d.contributionCount)) days.push(d);
      }
    }
    days.sort((a, b) => a.date.localeCompare(b.date));
    let run = 0;
    let longest = 0;
    const monthly = Array(12).fill(0);
    const weekday = Array(7).fill(0);
    for (const d of days) {
      run = d.contributionCount > 0 ? run + 1 : 0;
      longest = Math.max(longest, run);
      monthly[Number(d.date.slice(5, 7)) - 1] += d.contributionCount;
      weekday[new Date(`${d.date}T00:00:00Z`).getUTCDay()] += d.contributionCount;
    }
    const total = days.reduce((a, d) => a + d.contributionCount, 0);
    allDays.push(...days);
    years.push({
      year, total, days: days.length,
      activeDays: days.filter((d) => d.contributionCount > 0).length,
      longestStreak: longest,
      commits: c?.totalCommitContributions || 0,
      prs: c?.totalPullRequestContributions || 0,
      issues: c?.totalIssueContributions || 0,
      reviews: c?.totalPullRequestReviewContributions || 0,
      restricted: c?.restrictedContributionsCount || 0,
      monthly, weekday,
      weekendShare: total ? (weekday[0] + weekday[6]) / total : null,
      // A full year: before this year, and not the year the account was created.
      complete: year < thisYear && (createdYear == null || year > createdYear),
      partial: year === thisYear,
    });
  }
  years.sort((a, b) => a.year - b.year);
  allDays.sort((a, b) => a.date.localeCompare(b.date));

  // Records across years, so a streak that crosses New Year counts once. Days missing from the loaded
  // years, such as a year GitHub did not return, end a streak and are not counted as a break.
  let run = 0;
  let runStart = null;
  let bestRun = { days: 0, start: null, end: null };
  let lastActive = null;
  let bestGap = { days: 0, start: null, end: null };
  let prevTime = null;
  for (const d of allDays) {
    const time = Date.parse(`${d.date}T00:00:00Z`);
    if (prevTime != null && time - prevTime !== DAY_MS) { run = 0; lastActive = null; }
    prevTime = time;
    if (d.contributionCount > 0) {
      if (run === 0) runStart = d.date;
      run += 1;
      if (run > bestRun.days) bestRun = { days: run, start: runStart, end: d.date };
      if (lastActive) {
        const gap = Math.round((time - Date.parse(`${lastActive}T00:00:00Z`)) / DAY_MS) - 1;
        if (gap > bestGap.days) bestGap = { days: gap, start: lastActive, end: d.date };
      }
      lastActive = d.date;
    } else run = 0;
  }
  const busiestDay = allDays.reduce((best, d) => (!best || d.contributionCount > best.contributionCount ? d : best), null);

  // Year to date against the same date last year.
  const current = years.find((y) => y.year === thisYear);
  const last = years.find((y) => y.year === thisYear - 1);
  let pace = null;
  if (current && last && last.days) {
    const cutoff = `${thisYear - 1}${String(todayKey).slice(4)}`;
    const lastYtd = allDays.filter((d) => d.date.startsWith(`${thisYear - 1}-`) && d.date <= cutoff).reduce((a, d) => a + d.contributionCount, 0);
    pace = { ytd: current.total, lastYtd, change: lastYtd ? (current.total - lastYtd) / lastYtd : null };
  }

  // Seasonality across full years: each year's monthly share, averaged, so a big year does not dominate.
  const full = years.filter((y) => y.complete && y.total >= HISTORY_MIN_YEAR_TOTAL);
  let seasons = null;
  if (full.length >= 2) {
    const share = Array.from({ length: 12 }, (_, m) => sum(full.map((y) => y.monthly[m] / y.total)) / full.length);
    const peak = share.indexOf(Math.max(...share));
    const low = share.indexOf(Math.min(...share));
    const peakYears = full.filter((y) => {
      const ranked = y.monthly.map((n, m) => [n, m]).sort((a, b) => b[0] - a[0]).slice(0, 3).map(([, m]) => m);
      return ranked.includes(peak);
    }).length;
    seasons = { share, peak, low, years: full.length, peakYears };
  }

  const findings = [];
  const add = (tone, title, detail) => findings.push({ tone, source: "Contribution history", title, detail });
  const pctText = (x) => `${Math.round(Math.abs(x) * 100)}%`;
  if (pace && pace.change != null && pace.lastYtd >= HISTORY_MIN_YEAR_TOTAL && Math.abs(pace.change) >= 0.1) {
    add(pace.change > 0 ? "good" : "warn", `${pctText(pace.change)} ${pace.change > 0 ? "ahead of" : "behind"} last year's pace`,
      `${pace.ytd.toLocaleString()} contributions so far this year against ${pace.lastYtd.toLocaleString()} by the same date last year.`);
  }
  const ranked = full.slice().sort((a, b) => b.total - a.total);
  if (ranked.length >= 2) {
    add("info", `${ranked[0].year} was your busiest full year`,
      `${ranked[0].total.toLocaleString()} contributions on ${ranked[0].activeDays} active days. The next was ${ranked[1].year} with ${ranked[1].total.toLocaleString()}.`);
  }
  const lastTwo = full.slice(-2);
  if (lastTwo.length === 2) {
    const [a, b] = lastTwo;
    const change = (b.total - a.total) / a.total;
    if (Math.abs(change) >= 0.25) {
      add(change > 0 ? "good" : "info", `${b.year} ${change > 0 ? "grew" : "fell"} ${pctText(change)} on ${a.year}`,
        `${b.total.toLocaleString()} contributions against ${a.total.toLocaleString()}. Active days went from ${a.activeDays} to ${b.activeDays}.`);
    }
  }
  if (seasons && seasons.share[seasons.peak] >= 0.13 && seasons.peakYears * 2 >= seasons.years) {
    add("info", `${MONTH_NAMES[seasons.peak]} is your strongest month`,
      `It averaged ${pctText(seasons.share[seasons.peak])} of each full year's contributions across ${seasons.years} years, and was a top-three month in ${seasons.peakYears} of them. An even spread would be 8%.`);
  }
  const weekendYears = full.filter((y) => y.total >= 100 && y.weekendShare != null);
  if (weekendYears.length >= 2) {
    const first = weekendYears[0];
    const latest = weekendYears.at(-1);
    const shift = latest.weekendShare - first.weekendShare;
    if (Math.abs(shift) >= 0.15) {
      add("info", `Weekend work ${shift > 0 ? "rose" : "fell"} from ${pctText(first.weekendShare)} to ${pctText(latest.weekendShare)}`,
        `Share of contributions on Saturdays and Sundays in ${first.year} against ${latest.year}.`);
    }
  }
  if (bestRun.days >= 7) {
    add("info", `Longest streak: ${bestRun.days} days`, `From ${bestRun.start} to ${bestRun.end}, across every year loaded.`);
  }

  return { years, bestRun, bestGap, busiestDay, pace, seasons, findings,
    restricted: sum(years.map((y) => y.restricted)), total: sum(years.map((y) => y.total)) };
}

const api = {
  passes,
  oftenText,
  eventLabel,
  repoName,
  branchOf,
  agentOf,
  agentFromBranch,
  agentOfPull,
  parseAgentPrefixes,
  setAgentPrefixes,
  blockerFacts,
  mentionFacts,
  commitFacts,
  threadFacts,
  setupFacts,
  resolveBlankChecks,
  applyEventBranches,
  titleTag,
  median,
  quantile,
  permutationP,
  rankCorrelation,
  wilsonInterval,
  medianInterval,
  outcomeCurve,
  curveAt,
  mergesLater,
  prKey,
  prRefsFromEvents,
  describeEvent,
  summarizeEvents,
  privateEventAccess,
  summarizePullRequests,
  summarizeContributions,
  summarizeNotifications,
  summarizeRepoHealth,
  summarizeReviewRequests,
  summarizeWaiting,
  openPrStates,
  passedReason,
  PASSED_STEPS,
  REQUEST_LATE_HOURS,
  summarizeRhythm,
  summarizeSessions,
  summarizePrPatterns,
  summarizeTrajectory,
  summarizeFollowThrough,
  summarizeReviewFlow,
  summarizeOutcomes,
  summarizeAgentOps,
  aiReviewerOf,
  AI_REVIEWERS,
  lowerFirst,
  chanceBudget,
  snapshotOf,
  summarizeSnapshots,
  SNAPSHOT_METRICS,
  isBotLogin,
  flattenConversations,
  filterConversations,
  conversationIndex,
  eventText,
  textInfo,
  cleanText,
  CONVERSATION_FILTERS,
  deriveObservations,
  deriveSuggestions,
  applyCardStates,
  trialSeries,
  trialVerdict,
  evidenceOf,
  TRIAL_SNAPSHOTS,
  scopeRepos,
  completedWeeks,
  weeklyReview,
  routineRange,
  weeklyRoutine,
  REVIEW_EXPERIMENTS,
  REVIEW_RATINGS,
  REVIEW_LIMIT,
  weekOf,
  reviewKey,
  hasResponse,
  updateFeedback,
  SUGGEST_MIN_MERGES,
  AGENT_MIN_MERGES,
  scopePullRequests,
  cardKey,
  ACCOUNT_RULES,
  SNOOZE_DAYS,
  READING,
  REWORK_HOURS,
  LIFETIME_MIN,
  LIFETIME_MIN_WATCHED,
  durationLabel,
  clockText,
  filterEvents,
  isMinor,
  normalizePullRequest,
  normalizeSearchPullRequest,
  parseAcceptedPermissions,
  parseTokenExpiry,
  tokenExpiryStatus,
  classicScopes,
  TOKEN_SLOTS,
  mergeTokenEvents,
  mergeReviewRequestSearches,
  completePullRequestSearch,
  mergePullRequestLoads,
  mergeConversationData,
  pickContributionYear,
  summarizeRateLimit,
  completeStarDates,
  summarizeFootprint,
  summarizeContributionHistory,
  summarizeCollaboration,
};

if (typeof module !== "undefined" && module.exports) module.exports = api;
if (typeof window !== "undefined") window.DeskInsights = api;
})();
