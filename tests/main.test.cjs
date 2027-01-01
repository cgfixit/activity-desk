const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const payload = path.resolve(__dirname, "../Activity Desk.app/Contents/Resources/app");
const token = "synthetic-token-for-unit-checks";
const fineGrained = "github_pat_synthetic_token_for_unit_checks";
const bearer = (options) => options.headers.Authorization.replace("Bearer ", "");
const isUser = (url) => url === "https://api.github.com/user";

// Sign-in asks GitHub whose token it is, so the default fixture answers /user with an account.
async function start(t, profile, response = (url) => (isUser(url) ? Response.json({ id: 1, login: "fixture" }) : new Response("{}")), hooks = {}) {
  const handlers = new Map();
  const appEvents = new Map();
  const calls = [];
  const opened = [];
  const frame = { url: pathToFileURL(path.join(payload, "index.html")).href };
  const sender = { mainFrame: frame, on() {}, setWindowOpenHandler() {} };
  const electron = {
    app: {
      getPath: () => profile,
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      on: (name, listener) => appEvents.set(name, listener),
      quit: () => hooks.onQuit?.(),
    },
    BrowserWindow: class {
      webContents = sender;
      loadFile() {}
      on() {}
    },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    shell: { openExternal: async (url) => opened.push(url) },
    // The token encrypts to a fixed string. Anything else, such as notes, uses a reversible mock encoding.
    safeStorage: {
      encryptStringAsync: async (value) => {
        await hooks.beforeEncrypt?.(value);
        return Buffer.from(value === token ? "mock ciphertext" : `mock:${Buffer.from(value).toString("base64")}`);
      },
      decryptStringAsync: async (buffer) => {
        const text = buffer.toString();
        if (text === "mock ciphertext") return { result: token, shouldReEncrypt: false };
        assert.match(text, /^mock:/, "unreadable fixture ciphertext");
        return { result: Buffer.from(text.slice(5), "base64").toString(), shouldReEncrypt: Boolean(hooks.reEncrypt) };
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(payload, "main.js"), "utf8"), {
    __dirname: payload,
    require: (name) => name === "electron" ? electron : require(name),
    process,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return response(url, options);
    },
  });
  await Promise.resolve();
  const event = { sender, senderFrame: frame };
  return {
    calls,
    opened,
    requestQuit: () => appEvents.get("will-quit")({ preventDefault() {} }),
    // IPC structured-clones results, which also moves them out of the vm realm for deepEqual.
    invoke: async (name, ...args) => structuredClone(await handlers.get(`desk:${name}`)(event, ...args)),
    foreign: async (name) => structuredClone(await handlers.get(`desk:${name}`)({ ...event, senderFrame: null })),
  };
}

test("only supported reads from the app frame reach the GitHub transport", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, foreign, calls } = await start(t, profile);
  assert.equal((await invoke("sign-in", token)).ok, true);
  // Saving a token costs one read of /user, which confirms the token and names its account.
  assert.deepEqual(calls.map((c) => [c.url, c.options.method, c.options.redirect]), [["https://api.github.com/user", undefined, "error"]]);
  calls.length = 0;
  for (const operation of ["status", "sign-in", "sign-out", "remove-token", "browse", "github", "open-token-page", "notes", "note-save", "note-delete"]) {
    assert.equal((await foreign(operation)).status, 403);
  }
  assert.equal((await invoke("github", "unsupported")).status, 400);
  assert.equal((await invoke("github", "events", { login: "fixture", page: 4 })).status, 400);
  assert.equal((await invoke("github", "pullRequests", [{ repo: "fixture/example", number: -1 }])).status, 400);
  assert.equal((await invoke("github", "profile", undefined, "other")).status, 400);
  assert.equal((await invoke("remove-token", "other")).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await invoke("github", "profile")).ok, true);
  assert.equal((await invoke("github", "pullRequests", [{ repo: "fixture/example", number: 1 }])).ok, true);
  assert.equal(calls[0].url, "https://api.github.com/user");
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].options.redirect, "error");
  const body = JSON.parse(calls[1].options.body);
  assert.match(body.query, /^query \(/);
  assert.deepEqual(body.variables, { o0: "fixture", r0: "example", n0: 1 });
  // The pull request read asks for nothing about commits. The commit read asks for the last commit's
  // time and check state, the accounts on the first and last commit, and whether the repository is
  // private, and for no names, emails, or commit messages.
  assert.doesNotMatch(body.query, /commits\(|statusCheckRollup|isPrivate/);
  calls.length = 0;
  assert.equal((await invoke("github", "pullRequestCommits", [{ repo: "fixture/example", number: 1 }, { repo: "fixture/other", number: 2 }])).ok, true);
  const commits = JSON.parse(calls[0].options.body);
  assert.match(commits.query, /p1: repository\(owner: \$o1, name: \$r1\) \{ isPrivate pullRequest\(number: \$n1\)/);
  assert.match(commits.query, /commits\(last: 1\) \{ totalCount nodes \{ commit \{ committedDate statusCheckRollup \{ state \} authors\(first: 5\) \{ nodes \{ user \{ login \} \} \} \} \} \}/);
  assert.match(commits.query, /firstCommit: commits\(first: 1\)/);
  // Review threads: their state and who opened each one, never the comment text.
  assert.match(commits.query, /reviewThreads\(first: 30\) \{ totalCount nodes \{ isResolved isOutdated comments\(first: 1\) \{ nodes \{ author \{ __typename login \} \} \} \} \}/);
  assert.doesNotMatch(commits.query, /\b(body|bodyText|bodyHTML|diffHunk|path)\b/);
  assert.doesNotMatch(commits.query.replace(/name: \$r\d+/g, ""), /\b(email|name|message|messageHeadline|mutation)\b/);
  assert.equal((await invoke("github", "pullRequestCommits", Array.from({ length: 41 }, (_, i) => ({ repo: "fixture/example", number: i + 1 })))).status, 400);
  // What blocks an open pull request: a conflict, the review it needs, and check names with their results
  // here and on the base branch. No output, links, descriptions or commit details.
  calls.length = 0;
  assert.equal((await invoke("github", "pullRequestBlockers", [{ repo: "fixture/example", number: 1 }, { repo: "fixture/other", number: 2 }])).ok, true);
  const blockers = JSON.parse(calls[0].options.body);
  assert.deepEqual(blockers.variables, { o0: "fixture", r0: "example", n0: 1, o1: "fixture", r1: "other", n1: 2 });
  assert.match(blockers.query, /p1: repository\(owner: \$o1, name: \$r1\) \{ pullRequest\(number: \$n1\) \{ mergeable reviewDecision baseRefName files\(first: 100\) \{ totalCount nodes \{ path \} \}/);
  assert.match(blockers.query, /name conclusion isRequired\(pullRequestNumber: \$n1\)/);
  assert.match(blockers.query, /baseRef \{ target \{ \.\.\. on Commit \{ statusCheckRollup/);
  assert.doesNotMatch(blockers.query, /\b(body|bodyText|description|detailsUrl|targetUrl|text|summary|annotations|title|email|message|patch|additions|mutation)\b/);
  for (const args of [[], [{ repo: "fixture", number: 1 }], [{ repo: "fixture/example", number: 0 }], Array.from({ length: 41 }, (_, i) => ({ repo: "fixture/example", number: i + 1 }))]) {
    assert.equal((await invoke("github", "pullRequestBlockers", args)).status, 400, JSON.stringify(args).slice(0, 60));
  }
  // Mentions of a merge: which pull request made each one and when it was opened, never what it says.
  calls.length = 0;
  assert.equal((await invoke("github", "pullRequestMentions", [{ repo: "fixture/example", number: 1 }])).ok, true);
  const mentions = JSON.parse(calls[0].options.body);
  assert.match(mentions.query, /timelineItems\(first: 50, itemTypes: \[CROSS_REFERENCED_EVENT\]\)/);
  assert.match(mentions.query, /\.\.\. on PullRequest \{ number createdAt repository \{ nameWithOwner \} \}/);
  assert.doesNotMatch(mentions.query, /\b(body|bodyText|title|author|login|path|message|email|mutation)\b/);
  assert.equal((await invoke("github", "pullRequestMentions", Array.from({ length: 41 }, (_, i) => ({ repo: "fixture/example", number: i + 1 })))).status, 400);
  // The setup read asks each repository what its default branch requires, whether auto-merge can be
  // turned on, and whether agent instruction files exist, by type only, so no file content comes back.
  calls.length = 0;
  assert.equal((await invoke("github", "repoSetup", ["fixture/example", "fixture/other"])).ok, true);
  const setup = JSON.parse(calls[0].options.body);
  assert.deepEqual(setup.variables, { o0: "fixture", r0: "example", o1: "fixture", r1: "other" });
  assert.match(setup.query, /s1: repository\(owner: \$o1, name: \$r1\) \{ autoMergeAllowed/);
  assert.match(setup.query, /refUpdateRule \{ requiredStatusCheckContexts \} rules\(first: 50\) \{ nodes \{ type \} \}/);
  assert.match(setup.query, /agentsFile: object\(expression: "HEAD:AGENTS\.md"\) \{ __typename \}/);
  assert.doesNotMatch(setup.query, /\b(text|byteSize|entries|oid|mutation|parameters)\b/);
  for (const args of [[], Array.from({ length: 11 }, (_, i) => `fixture/r${i}`), ["fixture/../x"], ["fixture/.."], ["fixture"], [{ repo: "fixture/example" }], "fixture/example"]) {
    assert.equal((await invoke("github", "repoSetup", args)).status, 400, JSON.stringify(args));
  }
});

test("opens the token forms and keeps unsuccessful response bodies in main", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let denied = false;
  const { invoke, opened } = await start(t, profile, () => (denied ? new Response("private fixture detail", {
    status: 403,
    headers: { "x-ratelimit-remaining": "0" },
  }) : Response.json({ id: 1, login: "fixture" })));
  assert.equal((await invoke("open-token-page")).ok, true);
  assert.equal((await invoke("open-token-page", "classic")).ok, true);
  assert.equal((await invoke("open-token-page", "https://example.invalid")).status, 400);
  assert.deepEqual(opened, [
    "https://github.com/settings/personal-access-tokens/new?name=Activity%20Desk",
    "https://github.com/settings/tokens/new?description=Activity%20Desk&scopes=notifications",
  ]);
  assert.equal((await invoke("sign-in", token)).ok, true);
  denied = true;
  const result = await invoke("github", "profile");
  assert.equal(result.status, 403);
  assert.equal(result.remaining, "0");
  assert.equal(Object.hasOwn(result, "body"), false);
});

test("profile IPC returns only display identity", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke } = await start(t, profile, () => Response.json({
    id: 1, login: "fixture", name: "Test account", email: "fixture@example.invalid",
    avatar_url: "https://avatars.githubusercontent.com/u/1",
  }));
  assert.equal((await invoke("sign-in", token)).ok, true);
  assert.deepEqual(JSON.parse((await invoke("github", "profile")).body), {
    id: 1, login: "fixture", name: "Test account",
  });
});

test("rejected suggestion states stay out of memory and later saves", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const account = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`rule-${i}`, {
    state: "trying", at: "2026-11-22T10:00:00.000Z",
  }]));
  const saved = path.join(profile, "cards.enc");
  fs.writeFileSync(saved, `mock:${Buffer.from(JSON.stringify({ version: 1, accounts: { 1: account } })).toString("base64")}`);
  let fail = false;
  const { invoke } = await start(t, profile, undefined, { beforeEncrypt: () => { if (fail) throw new Error("fixture write failure"); } });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  assert.match((await invoke("card-set", "over-limit", { state: "trying" })).error, /too many/i);
  fail = true;
  assert.equal((await invoke("card-set", "rule-0", null)).ok, false);
  const { cards } = await invoke("cards");
  assert.deepEqual(Object.keys(cards), Object.keys(account));
  fail = false;
  assert.equal((await invoke("card-set", "rule-1", null)).ok, true);
  const restarted = await start(t, profile);
  await restarted.invoke("github", "profile");
  assert.deepEqual(Object.keys((await restarted.invoke("cards")).cards), Object.keys(account).filter((id) => id !== "rule-1"));
});

test("repository searches preserve separate suggestion states after relaunch", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke } = await start(t, profile);
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const key = "smaller-prs@org/tool";
  assert.equal((await invoke("card-set", key, { state: "trying" })).ok, true);
  assert.equal((await invoke("card-set", key + "@direct", { state: "dismissed" })).ok, true);
  for (const invalid of [key + "@extra", key + "@direct@direct", "smaller-prs@direct", "smaller-prs@../tool@direct"]) {
    assert.equal((await invoke("card-set", invalid, { state: "trying" })).ok, false);
  }
  const restarted = await start(t, profile);
  await restarted.invoke("github", "profile");
  const { cards } = await restarted.invoke("cards");
  assert.equal(cards[key].state, "trying");
  assert.equal(cards[key + "@direct"].state, "dismissed");
});

test("pending suggestion actions belong to a single signed-in session", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const started = Promise.withResolvers();
  const write = Promise.withResolvers();
  const { invoke } = await start(t, profile, undefined, {
    beforeEncrypt: (value) => {
      if (!value.includes("trying")) return;
      started.resolve();
      return write.promise;
    },
  });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const saving = invoke("card-set", "first", { state: "trying" });
  await started.promise;
  const queued = invoke("card-set", "second", { state: "trying" });
  const reading = invoke("cards");
  await invoke("sign-out");
  write.resolve();
  const replies = await Promise.all([saving, queued, reading]);
  assert.equal(fs.existsSync(path.join(profile, "cards.enc")), false);
  assert.deepEqual(replies.map((r) => r.ok), [false, false, false]);
});

test("quit waits for a pending suggestion state write", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const started = Promise.withResolvers();
  const write = Promise.withResolvers();
  const quit = Promise.withResolvers();
  const saved = path.join(profile, "cards.enc");
  const { invoke, requestQuit } = await start(t, profile, undefined, {
    beforeEncrypt: (value) => {
      if (!JSON.parse(value).accounts) return;
      started.resolve();
      return write.promise;
    },
    onQuit: () => quit.resolve(fs.existsSync(saved)),
  });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const saving = invoke("card-set", "follow-up", { state: "trying" });
  await started.promise;
  requestQuit();
  try {
    assert.equal(await Promise.race([quit.promise, new Promise((resolve) => setTimeout(resolve, 60, "pending"))]), "pending");
  } finally {
    write.resolve();
    await saving;
  }
  assert.equal(await quit.promise, true);
});

test("a traffic read saves zero for the days GitHub left out, and a refused read saves no day", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const day = (back) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
  const { invoke } = await start(t, profile, (url) => {
    if (isUser(url)) return Response.json({ id: 1, login: "fixture" });
    if (url.includes("/fixture/read/traffic/views")) return Response.json({ count: 7, uniques: 2, views: [{ timestamp: `${day(3)}T00:00:00Z`, count: 7, uniques: 2 }] });
    if (url.includes("/traffic/")) return new Response("", { status: 502 });
    return Response.json([{ full_name: "fixture/read", stargazers_count: 1, forks_count: 0 }, { full_name: "fixture/refused", stargazers_count: 1, forks_count: 0 }]);
  });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  assert.equal((await invoke("history-setting", true)).ok, true);
  await invoke("github", "ownedRepos");
  assert.equal((await invoke("github", "traffic", { repo: "fixture/read", kind: "views" })).ok, true);
  assert.equal((await invoke("github", "traffic", { repo: "fixture/refused", kind: "views" })).ok, false);
  const { repos } = await invoke("history");
  const saved = repos["fixture/read"].views;
  assert.deepEqual([Object.keys(saved).length, saved[day(3)], saved[day(0)], saved[day(13)], saved[day(14)]], [14, [7, 2], [0, 0], [0, 0], undefined]);
  assert.deepEqual([repos["fixture/refused"].views, Object.keys(repos["fixture/refused"].counts)], [{}, [day(0)]], "a star count alone marks no traffic day as read");
});

test("saved history retries a failed write with the pending snapshot", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let fail = false;
  const { invoke } = await start(t, profile, undefined, { beforeEncrypt: () => { if (fail) throw new Error("fixture write failure"); } });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  assert.equal((await invoke("history-setting", true)).ok, true);
  const { ok, week } = await invoke("snapshot", { merged: 5 });
  assert.equal(ok, true);
  fail = true;
  assert.equal((await invoke("history")).ok, false);
  fail = false;
  const result = await invoke("history");
  assert.ok(result.bytes > 0);
  const restarted = await start(t, profile);
  await restarted.invoke("github", "profile");
  assert.equal((await restarted.invoke("history")).snapshots[week].merged, 5);
});

test("migration survives restart and sign-out reports removal failure", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const legacy = path.join(profile, "github-token");
  const encrypted = path.join(profile, "github-tokens.enc");
  fs.writeFileSync(legacy, token, { mode: 0o600 });
  const first = await start(t, profile);
  assert.deepEqual(await first.invoke("status"), { ok: true, signedIn: true, kind: "GitHub", tokens: { "fine-grained": null, classic: "GitHub" }, publicLogin: null });
  assert.equal(fs.existsSync(legacy), false);
  assert.match(fs.readFileSync(encrypted, "utf8"), /^mock:/);
  assert.doesNotMatch(fs.readFileSync(encrypted, "utf8"), /synthetic/);
  const restarted = await start(t, profile);
  assert.equal((await restarted.invoke("status")).signedIn, true);
  // The single encrypted file of the previous version moves into the token store as well.
  const earlier = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(earlier, { recursive: true, force: true }));
  fs.writeFileSync(path.join(earlier, "github-token.enc"), "mock ciphertext");
  const upgraded = await start(t, earlier);
  assert.deepEqual((await upgraded.invoke("status")).tokens, { "fine-grained": null, classic: "GitHub" });
  assert.deepEqual(fs.readdirSync(earlier), ["github-tokens.enc"]);
  const saved = encrypted + ".saved";
  fs.renameSync(encrypted, saved);
  fs.mkdirSync(encrypted);
  assert.equal((await restarted.invoke("sign-out")).ok, false);
  fs.rmdirSync(encrypted);
  fs.renameSync(saved, encrypted);
  assert.equal((await restarted.invoke("sign-out")).ok, true);
  const afterSignOut = await start(t, profile);
  assert.equal((await afterSignOut.invoke("status")).signedIn, false);
});

test("conversations search issues and pull requests separately, each with a type qualifier", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, calls } = await start(t, profile);
  assert.equal((await invoke("sign-in", token)).ok, true);
  assert.equal((await invoke("github", "conversations", { login: "bad login" })).status, 400);
  assert.equal((await invoke("github", "conversations", { login: "fixture" })).ok, true);
  const { query, variables } = JSON.parse(calls.at(-1).options.body);
  assert.match(query, /issues: search\(query: \$issues, type: ISSUE/);
  assert.match(query, /pullRequests: search\(query: \$pullRequests, type: ISSUE/);
  // GitHub rejects issue searches that name neither is:issue nor is:pr.
  assert.match(variables.issues, /^involves:fixture is:issue updated:>=\d{4}-\d{2}-\d{2} sort:updated-desc$/);
  assert.match(variables.pullRequests, /^involves:fixture is:pr updated:>=\d{4}-\d{2}-\d{2} sort:updated-desc$/);
});

test("a signed-in repository search binds the author to the loaded profile", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, calls } = await start(t, profile);
  await invoke("sign-in", token);
  const search = (login) => invoke("github", "authoredPullRequests", { login, repo: "org/tool" });
  assert.equal((await search("fixture")).status, 400);
  await invoke("github", "profile");
  const before = calls.length;
  assert.equal((await search("other")).status, 400);
  assert.equal(calls.length, before);
  assert.equal((await search("Fixture")).ok, true);
  assert.match(JSON.parse(calls.at(-1).options.body).variables.q, /^author:Fixture is:pr .* repo:org\/tool sort:created-desc$/);
});

test("review requests search open pull requests that ask the user, by name or team", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, calls } = await start(t, profile);
  assert.equal((await invoke("sign-in", token)).ok, true);
  assert.equal((await invoke("github", "reviewRequests", { login: "bad login" })).status, 400);
  assert.equal((await invoke("github", "reviewRequests", { login: "fixture" })).ok, true);
  const { query, variables } = JSON.parse(calls.at(-1).options.body);
  assert.match(query, /search\(query: \$q, type: ISSUE, first: 50\)/);
  assert.match(query, /timelineItems\(last: 10, itemTypes: \[REVIEW_REQUESTED_EVENT\]\)/);
  assert.equal(query.match(/\.\.\. on Node \{ id \}/g)?.length, 2, "matches pending reviewers to their timeline events");
  assert.equal(variables.q, "is:pr is:open archived:false review-requested:fixture sort:created-asc");
  // Every pull request read carries the ready-for-review and review-request events.
  assert.equal((await invoke("github", "authoredPullRequests", { login: "fixture" })).ok, true);
  assert.match(JSON.parse(calls.at(-1).options.body).query, /itemTypes: \[READY_FOR_REVIEW_EVENT, REVIEW_REQUESTED_EVENT\]/);
});

test("notes are per account, validated, encrypted at rest, and survive a restart", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const as = (id, login) => () => Response.json({ id, login, name: "" });
  const first = await start(t, profile, as(1, "fixture"));
  assert.equal((await first.invoke("sign-in", token)).ok, true);
  assert.deepEqual(await first.invoke("notes"), { ok: false, error: "Sign in first." }, "notes wait for the profile");
  await first.invoke("github", "profile");
  const empty = await first.invoke("notes");
  assert.deepEqual([empty.ok, empty.notes, empty.colors[0], empty.limits], [true, [], "yellow", { notes: 300, chars: 20000 }]);

  const created = await first.invoke("note-save", {});
  assert.equal(created.ok, true);
  assert.match(created.note.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([created.note.text, created.note.color, created.note.pinned], ["", "yellow", false]);
  const { id } = created.note;
  assert.equal((await first.invoke("note-save", { id, text: "Groceries\nmilk" })).note.text, "Groceries\nmilk");
  const styled = (await first.invoke("note-save", { id, color: "blue", pinned: true })).note;
  assert.deepEqual([styled.color, styled.pinned], ["blue", true]);
  for (const bad of [null, [], "text", { id: "not-a-uuid" }, { text: 1 }, { text: "x".repeat(20001) }, { color: "red" }, { pinned: "yes" }]) {
    assert.equal((await first.invoke("note-save", bad)).error, "Invalid note.", JSON.stringify(bad));
  }
  assert.equal((await first.invoke("note-save", { id: "00000000-0000-4000-8000-000000000000", text: "x" })).ok, false);
  assert.equal((await first.invoke("note-delete", "../notes.enc")).error, "Invalid note.");
  const other = (await first.invoke("note-save", { text: "Second" })).note.id;

  const stored = fs.readFileSync(path.join(profile, "notes.enc"), "utf8");
  assert.match(stored, /^mock:/);
  assert.doesNotMatch(stored, /Groceries/);

  const restarted = await start(t, profile, as(1, "fixture"));
  await restarted.invoke("github", "profile");
  assert.deepEqual((await restarted.invoke("notes")).notes.map((n) => [n.text, n.color, n.pinned]),
    [["Groceries\nmilk", "blue", true], ["Second", "yellow", false]]);
  assert.equal((await restarted.invoke("note-delete", other)).ok, true);
  assert.equal((await restarted.invoke("notes")).notes.length, 1);

  const someoneElse = await start(t, profile, as(2, "other"));
  await someoneElse.invoke("github", "profile");
  assert.deepEqual((await someoneElse.invoke("notes")).notes, [], "another account sees none of these notes");
  assert.equal((await restarted.invoke("sign-out")).ok, true);
  assert.equal(fs.existsSync(path.join(profile, "notes.enc")), true, "sign-out keeps notes");
});

test("an unreadable notes file is set aside instead of overwritten", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profile, "notes.enc"), "mock:not base64 json");
  const { invoke } = await start(t, profile, () => Response.json({ id: 1, login: "fixture" }));
  assert.equal((await invoke("sign-in", token)).ok, true);
  await invoke("github", "profile");
  const result = await invoke("notes");
  assert.deepEqual([result.ok, result.notes], [true, []]);
  assert.match(result.note, /could not be read.*notes-unreadable-\d+\.enc/);
  const kept = fs.readdirSync(profile).filter((f) => f.startsWith("notes-unreadable-"));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(profile, kept[0]), "utf8"), "mock:not base64 json");
  assert.equal(fs.existsSync(path.join(profile, "notes.enc")), false);
});

test("unreadable saved history and suggestion states are set aside, and turning history off removes the history copy", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profile, "history-on"), "");
  fs.writeFileSync(path.join(profile, "history.enc"), "mock:not base64 json");
  fs.writeFileSync(path.join(profile, "cards.enc"), `mock:${Buffer.from(JSON.stringify({ version: 99 })).toString("base64")}`);
  const kept = (prefix) => fs.readdirSync(profile).filter((f) => f.startsWith(prefix));
  const rename = fs.renameSync;
  t.after(() => { fs.renameSync = rename; });
  const { invoke } = await start(t, profile);
  await invoke("sign-in", token);
  await invoke("github", "profile");

  // A copy that cannot be moved aside stays where it is, and nothing is saved over it.
  fs.renameSync = (from, to) => {
    if (String(to).includes("-unreadable-")) throw Object.assign(new Error("fixture rename failure"), { code: "EACCES" });
    return rename(from, to);
  };
  assert.equal((await invoke("history")).ok, false);
  assert.equal((await invoke("snapshot", { merged: 1 })).ok, false);
  assert.equal(fs.readFileSync(path.join(profile, "history.enc"), "utf8"), "mock:not base64 json");
  fs.renameSync = rename;

  const history = await invoke("history");
  assert.deepEqual([history.ok, history.repos], [true, {}]);
  assert.match(history.note, /could not be read.*history-unreadable-\d+\.enc/);
  assert.equal(fs.readFileSync(path.join(profile, kept("history-unreadable-")[0]), "utf8"), "mock:not base64 json");
  const cards = await invoke("cards");
  assert.match(cards.note, /could not be read.*cards-unreadable-\d+\.enc/);
  assert.equal(kept("cards-unreadable-").length, 1);
  assert.equal((await invoke("card-set", "follow-up", { state: "trying" })).ok, true);
  assert.equal((await invoke("snapshot", { merged: 2 })).ok, true);

  // Saved history is all of it: turning it off removes the set-aside copy too, but not the cards copy.
  assert.equal((await invoke("history-setting", false)).ok, true);
  assert.deepEqual([kept("history").length, kept("cards-unreadable-").length], [0, 1]);
});

test("a second token is saved only for the same account, and each read goes to the right token", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const stranger = "ghp_synthetic_token_for_another_account";
  const revoked = "ghp_synthetic_token_that_was_revoked";
  const owners = { [fineGrained]: { id: 1, login: "fixture" }, [token]: { id: 1, login: "fixture" }, [stranger]: { id: 2, login: "stranger" } };
  let limited = false;
  const { invoke, calls } = await start(t, profile, (url, options) => {
    const who = bearer(options);
    if (!owners[who]) return new Response("", { status: 401 });
    if (isUser(url)) return Response.json(owners[who]);
    if (limited) return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    if (url.includes("/traffic/") && who === fineGrained) {
      return new Response("", { status: 403, headers: { "x-accepted-github-permissions": "administration=read" } });
    }
    return new Response("[]", { headers: { "x-oauth-scopes": who === token ? "notifications" : "" } });
  });
  const used = () => calls.splice(0).map((c) => bearer(c.options));

  assert.equal((await invoke("sign-in", revoked)).status, 401);
  assert.equal((await invoke("status")).signedIn, false, "a rejected token is not saved");
  const first = await invoke("sign-in", fineGrained);
  assert.deepEqual([first.ok, first.slot, first.replaced, first.tokens], [true, "fine-grained", false, { "fine-grained": "fine-grained", classic: null }]);
  assert.equal((await invoke("github", "notifications")).status, 403, "notifications wait for a classic token");
  assert.equal((await invoke("github", "profile", undefined, "classic")).status, 400);
  used();

  const refused = await invoke("sign-in", stranger);
  assert.equal(refused.status, 409);
  assert.match(refused.error, /@stranger.*@fixture/);
  assert.deepEqual((await invoke("status")).tokens, { "fine-grained": "fine-grained", classic: null });
  const second = await invoke("sign-in", token);
  assert.deepEqual([second.ok, second.slot, second.tokens], [true, "classic", { "fine-grained": "fine-grained", classic: "GitHub" }]);
  assert.doesNotMatch(fs.readFileSync(path.join(profile, "github-tokens.enc"), "utf8"), /synthetic/);
  used();

  const inbox = await invoke("github", "notifications");
  assert.deepEqual([inbox.ok, inbox.via, used()], [true, "classic", [token]]);
  const profileRead = await invoke("github", "profile");
  assert.deepEqual([profileRead.via, profileRead.skipped, used()], ["fine-grained", [], [fineGrained]]);
  assert.equal((await invoke("github", "events", { login: "fixture", page: 1 }, "classic")).via, "classic");
  assert.deepEqual(used(), [token], "a named slot uses only that token");

  // GitHub denies the fine-grained token, the classic one answers, and it goes first from then on.
  const views = await invoke("github", "traffic", { repo: "fixture/example", kind: "views" });
  assert.deepEqual([views.ok, views.via, views.skipped.map((s) => [s.slot, s.status, s.token.accepted])],
    [true, "classic", [["fine-grained", 403, "administration=read"]]]);
  assert.deepEqual(used(), [fineGrained, token]);
  assert.equal((await invoke("github", "traffic", { repo: "fixture/example", kind: "clones" })).via, "classic");
  assert.deepEqual(used(), [token]);
  // Both tokens share the account's rate limit, so a rate-limited read is not repeated.
  limited = true;
  const stars = await invoke("github", "stargazers", { repo: "fixture/example" });
  assert.deepEqual([stars.status, stars.via, used()], [403, "fine-grained", [fineGrained]]);
  limited = false;

  assert.deepEqual((await invoke("remove-token", "fine-grained")).tokens, { "fine-grained": null, classic: "GitHub" });
  assert.equal((await invoke("github", "profile")).via, "classic");
  const last = await invoke("remove-token", "classic");
  assert.deepEqual([last.ok, last.signedIn], [true, false]);
  assert.equal(fs.existsSync(path.join(profile, "github-tokens.enc")), false);
});

test("the public view sends no credential, reads only public routes for one username, and keeps saved data closed", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, calls } = await start(t, profile, (url) => {
    if (url.endsWith("/users/missing")) return new Response("", { status: 404 });
    if (url.endsWith("/users/an-org")) return Response.json({ id: 7, login: "an-org", type: "Organization" });
    if (url.endsWith("/users/Fixture") || url.endsWith("/users/fixture") || isUser(url)) {
      return Response.json({ id: 1, login: "fixture", name: "Test account", type: "User", created_at: "2020-01-01T00:00:00Z", followers: 4, public_repos: 2, email: "fixture@example.invalid" });
    }
    if (url.includes("/repos?")) return Response.json([{ full_name: "fixture/example", private: false, stargazers_count: 1, forks_count: 0, pushed_at: "2026-01-01T00:00:00Z", owner: { login: "fixture" } }]);
    if (url.includes("/search/issues?")) return Response.json({ total_count: 101, incomplete_results: false, items: [{ number: 1 }] });
    return new Response("[]", { headers: { "x-ratelimit-remaining": "50" } });
  });
  const routes = () => calls.splice(0).map((c) => c.url.replace("https://api.github.com", ""));

  assert.match((await invoke("browse", "not a login")).error, /does not look like/);
  assert.equal(calls.length, 0);
  assert.equal((await invoke("browse", "missing")).status, 404);
  assert.match((await invoke("browse", "an-org")).error, /not a user account/);
  assert.equal(fs.existsSync(path.join(profile, "public-user")), false);
  calls.length = 0;

  assert.deepEqual(await invoke("browse", "@Fixture"), { ok: true, id: 1, login: "fixture" });
  assert.equal(fs.readFileSync(path.join(profile, "public-user"), "utf8"), "fixture");
  assert.deepEqual(await invoke("status"), { ok: true, signedIn: false, kind: null, tokens: { "fine-grained": null, classic: null }, publicLogin: "fixture" });
  routes();

  assert.equal((await invoke("review-feedback", weeklyResponse)).ok, false);
  const shown = await invoke("github", "profile");
  assert.deepEqual([shown.via, JSON.parse(shown.body)], ["public", { id: 1, login: "fixture", name: "Test account", createdAt: "2020-01-01T00:00:00Z", followers: 4, publicRepos: 2 }]);
  assert.equal((await invoke("github", "events", { login: "fixture", page: 1 })).ok, true);
  assert.deepEqual(JSON.parse((await invoke("github", "ownedRepos")).body), [{
    full_name: "fixture/example", private: false, fork: false, archived: false, stargazers_count: 1, forks_count: 0, pushed_at: "2026-01-01T00:00:00Z",
  }]);
  assert.equal((await invoke("github", "stargazers", { repo: "fixture/example" })).status, 400);
  assert.equal((await invoke("github", "rateLimit")).ok, true);
  assert.equal(calls.every((c) => !Object.hasOwn(c.options.headers, "Authorization") && c.options.method === undefined && c.options.redirect === "error"), true);
  assert.deepEqual(routes(), ["/users/fixture", "/users/fixture/events/public?per_page=100&page=1",
    "/users/fixture/repos?type=owner&sort=pushed&per_page=100", "/rate_limit"]);

  // Public pull requests come from issue search, for this username only, shaped to the fields a record needs.
  const searchStart = calls.length;
  const found = await invoke("github", "authoredPullRequests", { login: "fixture", page: 1 });
  assert.equal(found.ok, true);
  const searched = new URL(calls[searchStart].url);
  assert.equal(searched.pathname, "/search/issues");
  assert.match(searched.searchParams.get("q"), /^author:fixture is:pr is:public created:>=\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual([searched.searchParams.get("sort"), searched.searchParams.get("per_page"), searched.searchParams.get("page")], ["created", "100", "1"]);
  assert.deepEqual(JSON.parse(found.body), { total: 101, incomplete: false, dropped: 1, items: [] });
  const direct = await invoke("github", "authoredPullRequests", { login: "fixture", page: 1, repo: "org/tool" });
  assert.equal(direct.ok, true);
  assert.match(new URL(calls.at(-1).url).searchParams.get("q"), /^author:fixture is:pr is:public .* repo:org\/tool$/);
  assert.equal(Object.hasOwn(calls.at(-1).options.headers, "Authorization"), false);
  for (const args of [{ login: "someone", page: 1, repo: "org/tool" }, { login: "someone", page: 1 }, { login: "fixture", page: 4 }, { login: "fixture" }]) {
    assert.equal((await invoke("github", "authoredPullRequests", args)).ok, false);
  }
  routes();

  // Anything outside the public allowlist, or about another account, stops in the main process.
  for (const [operation, args, slot] of [["notifications"], ["year"], ["conversations", { login: "fixture" }], ["traffic", { repo: "fixture/example", kind: "views" }],
    ["events", { login: "someone", page: 1 }], ["stargazers", { repo: "someone/example" }], ["profile", undefined, "classic"]]) {
    assert.equal((await invoke("github", operation, args, slot)).ok, false, operation);
  }
  for (const channel of ["notes", "history", "clear-history"]) assert.match((await invoke(channel)).error, /needs a token/, channel);
  const historyFlag = path.join(profile, "history-on");
  fs.writeFileSync(historyFlag, "");
  assert.match((await invoke("history-setting", false)).error, /needs a token/);
  assert.equal(fs.existsSync(historyFlag), true);
  assert.match((await invoke("note-save", { text: "x" })).error, /needs a token/);
  assert.equal(calls.length, 0);

  // A token ends the public view, and sign-out forgets the username.
  assert.equal((await invoke("sign-in", token)).ok, true);
  assert.equal(fs.existsSync(path.join(profile, "public-user")), false);
  assert.match((await invoke("browse", "fixture")).error, /A token is saved/);
  assert.equal((await invoke("sign-out")).ok, true);
  assert.equal((await invoke("browse", "fixture")).ok, true);
  assert.equal((await invoke("sign-out")).ok, true);
  assert.deepEqual([(await invoke("status")).publicLogin, fs.existsSync(path.join(profile, "public-user"))], [null, false]);
});

test("Dependabot alerts and community profiles are read-only, shaped in main, and alerts turned off stop the token fallback", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const alert = (number, severity, state = "open") => ({
    number, state, created_at: "2026-11-01T00:00:00Z", html_url: "https://github.com/fixture/app/security/dependabot/1",
    dependency: { package: { ecosystem: "npm", name: `pkg-${number}` }, scope: number === 2 ? "development" : "runtime" },
    security_advisory: { severity, summary: "fixture advisory text that stays in main" }, security_vulnerability: { severity },
  });
  const { invoke, calls } = await start(t, profile, (url, options) => {
    const who = bearer(options);
    if (isUser(url)) return Response.json({ id: 1, login: "fixture" });
    if (url.endsWith("/repos/fixture/off/dependabot/alerts?state=open&severity=critical,high&per_page=100")) {
      return Response.json({ message: "Dependabot alerts are disabled for this repository." }, { status: 403, headers: { "x-accepted-github-permissions": "vulnerability_alerts=read" } });
    }
    if (url.includes("/dependabot/alerts")) {
      if (who === fineGrained) return new Response("{}", { status: 403, headers: { "x-accepted-github-permissions": "vulnerability_alerts=read" } });
      return Response.json([alert(1, "critical"), alert(2, "low"), alert(3, "high", "fixed")]);
    }
    if (url.endsWith("/community/profile")) {
      return Response.json({ health_percentage: 42, description: "A fixture", files: { readme: { html_url: "x" }, license: null, contributing: null, code_of_conduct: null } });
    }
    return new Response("[]");
  });
  assert.equal((await invoke("sign-in", fineGrained)).ok, true);
  assert.equal((await invoke("sign-in", token)).ok, true);
  calls.length = 0;
  assert.equal((await invoke("github", "dependabotAlerts", { repo: "../x" })).status, 400);
  assert.equal((await invoke("github", "communityProfile", { repo: "fixture" })).status, 400);
  assert.equal(calls.length, 0, "invalid repository names never reach GitHub");

  // A repository with alerts off answers 403 to every token, so the classic token is not tried after it.
  const off = await invoke("github", "dependabotAlerts", { repo: "fixture/off" });
  assert.deepEqual([off.ok, off.status, off.disabled, off.via, calls.length], [false, 403, true, "fine-grained", 1]);
  calls.length = 0;
  const alerts = await invoke("github", "dependabotAlerts", { repo: "fixture/app" });
  assert.deepEqual([alerts.ok, alerts.via, alerts.skipped.map((s) => s.slot)], [true, "classic", ["fine-grained"]]);
  assert.deepEqual(JSON.parse(alerts.body), [
    { severity: "critical", created_at: "2026-11-01T00:00:00Z" },
    { severity: "low", created_at: "2026-11-01T00:00:00Z" },
  ], "only open alerts, with no advisory text or URLs");
  assert.ok(calls.every((c) => c.options.method === "GET"));


  const community = await invoke("github", "communityProfile", { repo: "fixture/app" });
  assert.deepEqual(JSON.parse(community.body), {
    health: 42,
    files: { license: false, contributing: false },
  });
});

test("set-aside copies are bounded, and one that decrypts again is joined back in and removed", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const enc = (value) => `mock:${Buffer.from(JSON.stringify(value)).toString("base64")}`;
  const now = Date.now();
  // Four unreadable copies, one of them older than 90 days, plus one that decrypts now.
  for (const [i, age] of [[1, 1], [2, 2], [3, 3], [4, 200]].entries()) fs.writeFileSync(path.join(profile, `notes-unreadable-${now - age[1] * 864e5 - i}.enc`), "still unreadable");
  const note = (id, text, updated) => ({ id, text, color: "yellow", pinned: false, created: "2026-01-01T00:00:00.000Z", updated });
  const id = (n) => `0000000${n}-0000-4000-8000-000000000000`;
  const readable = `notes-unreadable-${now - 5 * 864e5}.enc`;
  fs.writeFileSync(path.join(profile, readable), enc({ version: 1, accounts: { 1: { login: "fixture", notes: [note(id(1), "recovered", "2026-02-01T00:00:00.000Z"), note(id(2), "older copy", "2026-01-02T00:00:00.000Z")] } } }));
  fs.writeFileSync(path.join(profile, "notes.enc"), enc({ version: 1, accounts: { 1: { login: "fixture", notes: [note(id(2), "newer edit", "2026-03-01T00:00:00.000Z")] } } }));
  const { invoke } = await start(t, profile);
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const notes = await invoke("notes");
  assert.deepEqual(notes.notes.map((n) => n.text).sort(), ["newer edit", "recovered"], "joined by id, the later edit wins");
  assert.match(notes.note, /set aside on \d{4}-\d{2}-\d{2} could be read again and was joined back in/);
  const copies = fs.readdirSync(profile).filter((f) => f.startsWith("notes-unreadable-"));
  assert.equal(copies.includes(readable), false, "the recovered copy is removed after the save");
  assert.equal(copies.length, 3, "at most three copies, none older than 90 days");
  assert.ok(copies.every((f) => now - Number(/(\d+)\.enc$/.exec(f)[1]) < 90 * 864e5));
});

test("a newly unreadable notebook recovers the oldest readable copy before enforcing the cap", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const now = Date.now();
  const file = (age) => path.join(profile, `notes-unreadable-${now - age * 864e5}.enc`);
  const note = { id: "00000001-0000-4000-8000-000000000000", text: "Recovered from the third copy" };
  const store = { version: 1, accounts: { 1: { login: "fixture", notes: [note] } } };
  fs.writeFileSync(file(3), `mock:${Buffer.from(JSON.stringify(store)).toString("base64")}`);
  for (const f of [file(2), file(1), path.join(profile, "notes.enc")]) fs.writeFileSync(f, "unreadable");

  const { invoke } = await start(t, profile);
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const result = await invoke("notes");
  assert.deepEqual(result.notes.map((n) => n.text), [note.text]);
  assert.equal(fs.existsSync(file(3)), false);
  assert.equal(fs.readdirSync(profile).filter((f) => f.startsWith("notes-unreadable-")).length, 3);
});

test("saved events extend the feed for the signed-in account, follow their level, and stay closed without a token", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const at = (minutes) => new Date(Date.now() - minutes * 6e4).toISOString().replace(/\.\d{3}Z$/, "Z");
  const event = (n, minutes) => ({ id: String(5000 + n), type: "PushEvent", created_at: at(minutes), public: true, repo: { name: "fixture/app" }, actor: { login: "fixture" },
    payload: { ref: "refs/heads/main", head: "abc", url: "https://api.github.com/x", body: "x".repeat(30000) } });
  let feed = [event(1, 10), event(2, 20)];
  const { invoke } = await start(t, profile, (url) => {
    if (isUser(url)) return Response.json({ id: 1, login: "fixture" });
    if (url.includes("/users/fixture/events")) return Response.json(feed);
    return new Response("[]");
  });
  assert.equal((await invoke("event-archive")).ok, false, "closed before sign-in");
  await invoke("sign-in", token);
  await invoke("github", "profile");
  assert.equal((await invoke("github", "events", { login: "fixture", page: 1 })).ok, true);
  // GitHub's feed later drops the older event; the saved one still covers it.
  feed = [event(3, 1), event(1, 10)];
  const page = await invoke("github", "events", { login: "fixture", page: 1 });
  const disconnected = await invoke("event-archive", []);
  assert.equal(disconnected.current, null, "no successful first page in the refresh");
  assert.deepEqual(disconnected.earlier.map((s) => s.count), [3]);
  const saved = await invoke("event-archive", [page.feedReadAt]);
  const afterGap = await invoke("event-archive", [page.feedReadAt + 864e5]);
  assert.equal(afterGap.current, null, "the saved span ends before this read");
  assert.deepEqual(afterGap.earlier, disconnected.earlier);
  const dual = await invoke("event-archive", [page.feedReadAt + 864e5, page.feedReadAt]);
  assert.deepEqual(dual.current, saved.current);
  assert.deepEqual([saved.ok, saved.level, saved.count, saved.current.events.map((e) => e.id)], [true, "standard", 3, ["5003", "5001", "5002"]]);
  assert.equal(saved.earlier.length, 0, "the second read overlapped the first, so there is no gap");
  const kept = saved.current.events[0];
  assert.equal(kept.payload.url, undefined, "API links are dropped");
  assert.equal(kept.payload.body.length, 20000, "long text is bounded");
  assert.doesNotMatch(fs.readFileSync(path.join(profile, "events.enc"), "utf8"), /PushEvent/, "saved encrypted");

  assert.equal((await invoke("event-archive-level", "everything")).ok, false);
  assert.equal((await invoke("event-archive-level", "extended")).level, "extended");
  assert.equal((await invoke("event-archive")).limits.events, 15000);
  fs.writeFileSync(path.join(profile, `events-unreadable-${Date.now()}.enc`), "x");
  assert.equal((await invoke("event-archive-level", "off")).level, "off");
  assert.deepEqual(fs.readdirSync(profile).filter((f) => f.startsWith("events")), [], "off deletes saved events and set-aside copies");
  await invoke("github", "events", { login: "fixture", page: 1 });
  assert.deepEqual([(await invoke("event-archive")).count, fs.existsSync(path.join(profile, "events.enc"))], [0, false], "nothing is saved while off");
  assert.equal((await invoke("event-archive-level", "standard")).level, "standard");
});

test("an empty second page does not stretch saved coverage past page 1", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const at = (minutes) => new Date(Date.now() - minutes * 6e4).toISOString().replace(/\.\d{3}Z$/, "Z");
  const event = (n, minutes) => ({ id: String(5000 + n), type: "PushEvent", created_at: at(minutes), public: true, repo: { name: "fixture/app" }, actor: { login: "fixture" }, payload: {} });
  // Page 1 names a next page. Page 2 is an empty 200, as when the feed shrinks after page 1 was read.
  const page1 = [event(1, 5), event(2, 30)];
  const { invoke } = await start(t, profile, (url) => {
    if (isUser(url)) return Response.json({ id: 1, login: "fixture" });
    if (url.includes("/users/fixture/events")) {
      const pageNo = new URL(url).searchParams.get("page");
      if (pageNo === "1") return Response.json(page1, { headers: { link: '<https://api.github.com/users/fixture/events?per_page=100&page=2>; rel="next"' } });
      if (pageNo === "2") return Response.json([]);
    }
    return new Response("[]");
  });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const page = await invoke("github", "events", { login: "fixture", page: 1 });
  assert.equal(page.ok, true);
  assert.match(page.link, /rel="next"/);
  const second = await invoke("github", "events", { login: "fixture", page: 2 });
  assert.deepEqual([second.ok, JSON.parse(second.body)], [true, []]);
  const saved = await invoke("event-archive", [page.feedReadAt]);
  const oldestSecond = Math.floor(Date.parse(page1[1].created_at) / 1000) * 1000;
  // Both events are saved. The span starts on the next second, so the oldest one is the edge, not a covered instant.
  assert.equal(saved.count, 2);
  assert.deepEqual(saved.current.events.map((e) => e.id), ["5001"]);
  assert.equal(saved.current.from, oldestSecond + 1000, "coverage stops after page 1's oldest second");
});

const mockFile = (value) => `mock:${Buffer.from(JSON.stringify(value)).toString("base64")}`;
const readMock = (file) => JSON.parse(Buffer.from(fs.readFileSync(file, "utf8").slice(5), "base64").toString());
const feedEvent = (id, minutes, isPublic = true) => ({ id: String(id), type: "PushEvent", created_at: new Date(Date.now() - minutes * 6e4).toISOString().replace(/\.\d{3}Z$/, "Z"),
  public: isPublic, repo: { name: "fixture/app" }, actor: { login: "fixture" }, payload: {} });

test("a token replaced between feed pages does not continue the old token's saved coverage", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const second = "github_pat_synthetic_replacement_token";
  // The first token also sees private events, so the two tokens' pages do not line up.
  const [p1, x1, p2, x2, p3, p4] = [feedEvent(6001, 1), feedEvent(6002, 2, false), feedEvent(6003, 3), feedEvent(6004, 4, false), feedEvent(6005, 5), feedEvent(6006, 6)];
  const feeds = { [fineGrained]: [p1, x1, p2, x2], [second]: [p1, p2, p3, p4] };
  const { invoke } = await start(t, profile, (url, options) => {
    if (isUser(url)) return Response.json({ id: 1, login: "fixture" });
    if (url.includes("/users/fixture/events")) {
      const n = Number(new URL(url).searchParams.get("page"));
      return Response.json(feeds[bearer(options)].slice((n - 1) * 2, n * 2), n === 1 ? { headers: { link: '<x>; rel="next"' } } : {});
    }
    return new Response("[]");
  });
  await invoke("sign-in", fineGrained);
  await invoke("github", "profile");
  const page = await invoke("github", "events", { login: "fixture", page: 1 }, "fine-grained");
  assert.equal((await invoke("sign-in", second)).replaced, true);
  await invoke("github", "events", { login: "fixture", page: 2 }, "fine-grained");
  const saved = await invoke("event-archive", [page.feedReadAt]);
  const known = new Set(saved.current.events.map((e) => e.id));
  for (const e of [p1, p2, p3, p4]) {
    const at = Date.parse(e.created_at);
    if (at >= saved.current.from && at <= saved.current.to) assert.ok(known.has(e.id), `event ${e.id} lies in the saved span but is not saved`);
  }
  assert.ok(saved.current.from > Date.parse(p2.created_at), "coverage stops at page 1");
});

test("reading saved events writes the file only when something changed", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let writes = 0;
  const { invoke } = await start(t, profile, (url) => {
    if (isUser(url)) return Response.json({ id: 1, login: "fixture" });
    if (url.includes("/users/fixture/events")) return Response.json([feedEvent(7001, 1), feedEvent(7002, 2)]);
    return new Response("[]");
  }, { beforeEncrypt: (value) => { if (value.includes('"spans"')) writes += 1; } });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const page = await invoke("github", "events", { login: "fixture", page: 1 });
  const first = await invoke("event-archive", [page.feedReadAt]);
  assert.equal(writes, 1, "the new page is saved");
  const again = await invoke("event-archive", [page.feedReadAt]);
  await invoke("event-archive", [page.feedReadAt]);
  assert.equal(writes, 1, "nothing new, nothing written");
  assert.deepEqual(again, first);
  assert.equal(first.bytes, fs.statSync(path.join(profile, "events.enc")).size);
});

test("clearing saved history stays cleared when a copy set aside earlier becomes readable", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  fs.writeFileSync(path.join(profile, "history-on"), "");
  const copy = path.join(profile, `history-unreadable-${Date.now() - 6e4}.enc`);
  fs.writeFileSync(copy, "unreadable");
  const repos = { "fixture/secret": { views: { [new Date().toISOString().slice(0, 10)]: { count: 9, uniques: 3 } }, clones: {}, counts: {}, referrers: {}, seen: new Date().toISOString().slice(0, 10) } };
  const { invoke } = await start(t, profile);
  await invoke("sign-in", token);
  await invoke("github", "profile");
  assert.equal((await invoke("history")).ok, true);
  assert.equal((await invoke("clear-history")).ok, true);
  // The key comes back: the copy now decrypts, and it holds this account and another one.
  fs.writeFileSync(copy, mockFile({ version: 1, accounts: { 1: { login: "fixture", repos }, 2: { login: "other", repos } } }));
  const restarted = await start(t, profile);
  await restarted.invoke("github", "profile");
  const history = await restarted.invoke("history");
  assert.deepEqual(history.repos, {}, "the cleared account stays cleared");
  assert.deepEqual(Object.keys(readMock(path.join(profile, "history.enc")).accounts), ["2"], "other accounts still come back");
});

test("quit saves an events page that arrives while the last save is running", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let hold = null;
  const quit = Promise.withResolvers();
  const file = path.join(profile, "events.enc");
  const { invoke, requestQuit } = await start(t, profile, (url) => {
    if (isUser(url)) return Response.json({ id: 1, login: "fixture" });
    if (url.includes("/users/fixture/events")) {
      const n = new URL(url).searchParams.get("page");
      return n === "1" ? Response.json([feedEvent(8001, 1), feedEvent(8002, 2)], { headers: { link: '<x>; rel="next"' } }) : Response.json([feedEvent(8003, 3), feedEvent(8004, 4)]);
    }
    return new Response("[]");
  }, {
    beforeEncrypt: (value) => (value.includes('"spans"') && hold ? hold.promise : undefined),
    onQuit: () => quit.resolve(Object.keys(readMock(file).accounts[1].events).sort()),
  });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  await invoke("github", "events", { login: "fixture", page: 1 });
  hold = Promise.withResolvers();
  requestQuit();
  const page2 = invoke("github", "events", { login: "fixture", page: 2 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const release = hold;
  hold = null;
  release.resolve();
  await page2;
  assert.deepEqual(await quit.promise, ["8001", "8002", "8003", "8004"]);
});

test("stores that safeStorage asks to re-encrypt are written again with the current key", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const day = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(path.join(profile, "history-on"), "");
  fs.writeFileSync(path.join(profile, "history.enc"), mockFile({ version: 1, accounts: { 1: { login: "fixture", repos: { "fixture/app": { views: {}, clones: {}, counts: {}, referrers: {}, seen: day } } } } }));
  fs.writeFileSync(path.join(profile, "cards.enc"), mockFile({ version: 1, accounts: { 1: { "follow-up": { state: "trying", at: new Date().toISOString() } } } }));
  const written = new Set();
  const { invoke } = await start(t, profile, undefined, {
    reEncrypt: true,
    beforeEncrypt: (value) => {
      if (value.includes('"fixture/app"')) written.add("history");
      if (value.includes('"follow-up"')) written.add("cards");
    },
  });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  assert.equal((await invoke("history")).ok, true);
  assert.equal((await invoke("cards")).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual([...written].sort(), ["cards", "history"]);
});

test("every catalogued source opens by id, and nothing else does", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, opened } = await start(t, profile);
  const { READING } = require(path.join(payload, "insights.js"));
  for (const id of Object.keys(READING)) assert.equal((await invoke("open-reading", id)).ok, true, `${id} opens`);
  assert.deepEqual(opened, Object.values(READING).map((r) => new URL(r.url).href));
  assert.equal((await invoke("open-reading", "https://code.claude.com/docs/en/best-practices")).status, 400, "a URL from the window is refused");
});

const weeklyResponse = { week: "2025-11-03", source: "direct", repo: "org/tool", experiment: "integration", rating: "correct", changed: 1 };

test("weekly feedback accepts only bounded answers for a valid week and scope after profile verification", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, foreign, calls } = await start(t, profile);
  const save = (item) => invoke("review-feedback", item);
  assert.equal((await foreign("review-feedback")).status, 403);
  assert.equal((await save(weeklyResponse)).ok, false);
  await invoke("sign-in", token);
  assert.equal((await save(weeklyResponse)).ok, false);
  await invoke("github", "profile");
  const before = calls.length;
  for (const fields of [
    { week: "2025-11-04" }, { week: "2025-02-31" }, { week: "9999-01-04" }, { week: null },
    { source: "public" }, { source: "account" }, { repo: "" }, { repo: "org/.." }, { repo: "a/b/c" },
    { rating: "constructor" }, { experiment: "__proto__" }, { changed: -1 }, { changed: 4 }, { changed: 1.5 },
    { changed: "1" }, { text: "never stored" }, { user: 2 },
  ]) assert.equal((await save({ ...weeklyResponse, ...fields })).ok, false, JSON.stringify(fields));
  assert.equal(fs.existsSync(path.join(profile, "cards.enc")), false);
  const saved = await save({ ...weeklyResponse, repo: "Org/Tool" });
  assert.deepEqual(saved.feedback, [weeklyResponse]);
  assert.equal(calls.length, before, "no GitHub write or read");
  const encrypted = fs.readFileSync(path.join(profile, "cards.enc"));
  assert.equal(encrypted.includes("org/tool"), false);
  assert.equal(encrypted.includes("correct"), false);
  assert.equal(fs.statSync(path.join(profile, "cards.enc")).mode & 0o777, 0o600);
});

test("weekly feedback survives a restart separately from card actions, other accounts and failed writes", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let fail = false;
  const { invoke } = await start(t, profile, undefined, {
    beforeEncrypt: () => { if (fail) throw new Error("write blocked"); },
  });
  await invoke("sign-in", token);
  await invoke("github", "profile");
  const save = (patch) => invoke("review-feedback", { ...weeklyResponse, ...patch });
  await Promise.all([
    save({}), invoke("card-set", "one", { state: "trying" }), save({ source: "account", repo: "" }),
    save({ source: "filtered" }), save({ week: "2025-11-10" }), save({ repo: "org/other" }), save({ experiment: "record" }),
  ]);
  const saved = await invoke("cards");
  assert.equal(saved.cards.one.state, "trying");
  assert.equal(saved.feedback.length, 6);
  fail = true;
  assert.equal((await save({ rating: "incorrect" })).ok, false);
  assert.deepEqual((await invoke("cards")).feedback, saved.feedback);
  fail = false;
  const updated = await save({ rating: "changed", changed: 0 });
  assert.equal(updated.feedback.length, 6);
  assert.equal(updated.feedback[0].rating, "changed");
  assert.equal(updated.feedback[0].changed, 0);
  const other = await start(t, profile, () => Response.json({ id: 2, login: "other" }));
  await other.invoke("github", "profile");
  assert.deepEqual((await other.invoke("cards")).feedback, []);
  await other.invoke("review-feedback", { ...weeklyResponse, rating: "addressed" });
  const back = await start(t, profile);
  await back.invoke("github", "profile");
  assert.deepEqual((await back.invoke("cards")).feedback, updated.feedback);
  const cleared = await back.invoke("review-feedback", { ...weeklyResponse, rating: null, changed: null });
  assert.deepEqual(cleared.feedback, updated.feedback.slice(1));
  assert.equal((await back.invoke("cards")).cards.one.state, "trying");
});

test("managed-enterprise logins with an underscore can sign in and browse, and invalid names stay rejected", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { invoke, calls } = await start(t, profile, (url) => {
    if (isUser(url)) return Response.json({ id: 9, login: "mona_acme" });
    if (url.endsWith("/users/mona_acme")) {
      return Response.json({ id: 9, login: "mona_acme", name: "Mona", type: "User", created_at: "2020-01-01T00:00:00Z", followers: 1, public_repos: 0 });
    }
    if (url.endsWith("/users/mona-cat_octo")) {
      return Response.json({ id: 10, login: "mona-cat_octo", name: "Mona", type: "User", created_at: "2020-01-01T00:00:00Z", followers: 1, public_repos: 0 });
    }
    if (url.endsWith("/users/octo_admin")) {
      return Response.json({ id: 11, login: "octo_admin", name: "Octo", type: "User", created_at: "2020-01-01T00:00:00Z", followers: 1, public_repos: 0 });
    }
    return new Response("[]");
  });
  assert.equal((await invoke("sign-in", token)).ok, true);
  assert.equal((await invoke("github", "profile")).ok, true);
  assert.equal((await invoke("github", "events", { login: "mona_acme", page: 1 })).ok, true);
  assert.equal((await invoke("github", "conversations", { login: "mona_acme" })).ok, true);
  assert.equal((await invoke("github", "events", { login: "../foo", page: 1 })).status, 400);
  assert.equal((await invoke("github", "conversations", { login: "bad space" })).status, 400);
  assert.equal((await invoke("sign-out")).ok, true);
  assert.deepEqual(await invoke("browse", "mona_acme"), { ok: true, id: 9, login: "mona_acme" });
  assert.deepEqual(await invoke("browse", "mona-cat_octo"), { ok: true, id: 10, login: "mona-cat_octo" });
  assert.deepEqual(await invoke("browse", "octo_admin"), { ok: true, id: 11, login: "octo_admin" });
  for (const name of ["../foo", "bad space", "", "foo/bar", "-mona", "mona-", "_mona", "mona_", "x--y"]) {
    assert.match((await invoke("browse", name)).error, /does not look like/, name);
  }
  assert.equal(calls.some((c) => String(c.url).includes("/users/../")), false);
});

test("recovered weekly feedback cannot replace a newer answer or restore one that was cleared", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "activity-desk-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const copy = path.join(profile, `cards-unreadable-${Date.now()}.enc`);
  fs.writeFileSync(copy, "unreadable");
  const { invoke } = await start(t, profile);
  await invoke("sign-in", token);
  await invoke("github", "profile");
  await invoke("review-feedback", weeklyResponse);
  await invoke("review-feedback", { ...weeklyResponse, rating: null, changed: null });
  const newer = { ...weeklyResponse, experiment: "trace", rating: "incorrect" };
  await invoke("review-feedback", newer);
  const third = { ...weeklyResponse, source: "filtered" };
  fs.writeFileSync(copy, mockFile({ version: 1, accounts: {}, feedback: {
    1: [weeklyResponse, { ...newer, rating: "correct" }, third, { ...third, changed: -1 }, null],
  } }));
  const back = await start(t, profile);
  await back.invoke("github", "profile");
  assert.deepEqual((await back.invoke("cards")).feedback, [newer, third]);
  assert.equal(fs.existsSync(copy), false);
});
