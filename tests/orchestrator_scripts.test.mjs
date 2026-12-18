import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REFS = join(dirname(fileURLToPath(import.meta.url)), "..", "orchestrator", "references");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Scripts use top-level await, return and `export const meta`: strip `export` and wrap in an async function.
function load(file) {
  const src = readFileSync(join(REFS, file), "utf8").replace(/^export\s+/gm, "");
  // audit.js calls the host's phase(); strong-pass.js declares its own `phase` const.
  const params = file === "audit.js" ? ["phase"] : [];
  return new AsyncFunction("args", "agent", "parallel", "workflow", "log", ...params, src);
}

const verdict = { verdict: "LGTM", findings: [] };

function harness({ workflowImpl } = {}) {
  const calls = [];
  const agent = async (prompt, opts = {}) => {
    calls.push({ kind: "agent", prompt, opts });
    return opts.schema ? verdict : `report:${opts.label}`;
  };
  const parallel = (fns) => Promise.all(fns.map((f) => f()));
  const workflow = async (name, wfArgs) => {
    calls.push({ kind: "workflow", name, args: wfArgs });
    return workflowImpl ? workflowImpl(name, wfArgs) : { mode: "wave", findings: [], blocking: [] };
  };
  return { calls, agent, parallel, workflow, log: () => {} };
}

const run = (file, args, h) => load(file)(args, h.agent, h.parallel, h.workflow, h.log, () => {});

const tasks = ["t1", "t2"].map((id) => ({
  id,
  title: id,
  description: "d",
  acceptance: "a",
  commitMessage: `msg ${id}`,
  verify: "true",
  worktreePath: `/wt/${id}`,
  branch: `b/${id}`,
  base: "BASE",
}));
const strong = { integrationPath: "/repo", since: "aaa111", head: "bbb222" };

test("wave without args.strong makes no workflow call", async () => {
  const h = harness();
  const out = await run("wave.js", { tasks }, h);
  assert.equal(out.strong, null);
  assert.equal(out.strongError, null);
  assert.equal(out.results.length, 2);
  assert.equal(h.calls.filter((c) => c.kind === "workflow").length, 0);
});

test("wave with args.strong starts the nested pass before the first coder call", async () => {
  const h = harness();
  const out = await run("wave.js", { tasks, strong }, h);
  const wfIdx = h.calls.findIndex((c) => c.kind === "workflow");
  const coderIdx = h.calls.findIndex((c) => c.kind === "agent" && c.opts.agentType === "coder");
  assert.equal(wfIdx, 0);
  assert.ok(wfIdx < coderIdx);
  assert.equal(h.calls.filter((c) => c.kind === "workflow").length, 1);
  assert.equal(h.calls[wfIdx].name, "orchestrator_strong_pass");
  assert.deepEqual(h.calls[wfIdx].args, { integrationPath: "/repo", mode: "wave", since: "aaa111", head: "bbb222" });
  assert.deepEqual(out.strong, { mode: "wave", findings: [], blocking: [] });
  assert.equal(out.strongError, null);
});

test("a throwing nested workflow leaves task results unchanged", async () => {
  const base = await run("wave.js", { tasks }, harness());
  const h = harness({
    workflowImpl: async () => {
      throw new Error("boom");
    },
  });
  const out = await run("wave.js", { tasks, strong }, h);
  assert.equal(out.strong, null);
  assert.equal(out.strongError, "boom");
  assert.deepEqual(out.results, base.results);
});

test("a strong pass that resolves with no reviewer verdict is reported as failed", async () => {
  const h = harness({
    workflowImpl: async () => ({ missing: ["correctness-reviewer"], findings: [], blocking: [] }),
  });
  const out = await run("wave.js", { tasks, strong }, h);
  assert.equal(out.strong, null);
  assert.equal(out.strongError, "strong pass produced no reviewer verdict (missing: correctness-reviewer)");
});

test("an early-rejecting nested workflow does not leak an unhandled rejection", async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const h = harness({ workflowImpl: () => Promise.reject(new Error("early")) });
    const out = await run("wave.js", { tasks, strong }, h);
    await new Promise((r) => setImmediate(r));
    assert.equal(out.strongError, "early");
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("wave rejects an incomplete args.strong", async () => {
  for (const k of ["integrationPath", "since", "head"]) {
    const bad = { ...strong };
    delete bad[k];
    await assert.rejects(run("wave.js", { tasks, strong: bad }, harness()), new RegExp(`args\\.strong\\.${k}`));
  }
});

test("strong-pass wave mode with head reviews since..head", async () => {
  const h = harness();
  const out = await run("strong-pass.js", { integrationPath: "/repo", mode: "wave", since: "aaa111", head: "bbb222" }, h);
  assert.equal(out.range, "aaa111..bbb222");
  const prompts = h.calls.filter((c) => c.kind === "agent").map((c) => c.prompt);
  assert.ok(prompts.length > 0);
  for (const p of prompts) assert.ok(p.includes("aaa111..bbb222"));
});

test("strong-pass wave mode without head falls back to HEAD; epic is unchanged", async () => {
  const w = await run("strong-pass.js", { integrationPath: "/repo", mode: "wave", since: "aaa111" }, harness());
  assert.equal(w.range, "aaa111..HEAD");
  const e = await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "base0", head: "ignored" }, harness());
  assert.equal(e.range, "base0..HEAD");
});

test("step 7 counted-lines command skips uncounted paths and binary rows", () => {
  const skill = readFileSync(join(REFS, "..", "SKILL.md"), "utf8");
  const blocks = [...skill.matchAll(/```bash\n[ \t]*(set -o pipefail; git -C '<repo>' diff --numstat 'STRONG_SINCE..HEAD'[^\n]*)\n[ \t]*```/g)];
  assert.equal(blocks.length, 1);

  const repo = mkdtempSync(join(tmpdir(), "orch-counted-"));
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  git("init", "-q");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".git", "info", "attributes"), "tests/** orchestrator-uncounted\n");
  const lines = (n) => Array.from({ length: n }, (_, i) => `l${i}\n`).join("");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const since = git("rev-parse", "HEAD").trim();
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "tests"));
  writeFileSync(join(repo, "src", "a.py"), lines(10));
  writeFileSync(join(repo, "tests", "test_a.py"), lines(20));
  writeFileSync(join(repo, "blob.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
  git("add", "src/a.py", "tests/test_a.py", "blob.bin");
  git("commit", "-q", "-m", "add files");

  const cmd = blocks[0][1].replaceAll("<repo>", repo).replaceAll("STRONG_SINCE", since);
  const out = execFileSync("bash", ["-c", cmd], { encoding: "utf8" });
  assert.equal(out.trim(), "10");
});

test("step 7 counted-lines command exits non-zero when the revision does not exist", () => {
  const skill = readFileSync(join(REFS, "..", "SKILL.md"), "utf8");
  const blocks = [...skill.matchAll(/```bash\n[ \t]*(set -o pipefail; git -C '<repo>' diff --numstat 'STRONG_SINCE..HEAD'[^\n]*)\n[ \t]*```/g)];
  assert.equal(blocks.length, 1);
  const repo = mkdtempSync(join(tmpdir(), "orch-counted-bad-"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const cmd = blocks[0][1].replaceAll("<repo>", repo).replaceAll("STRONG_SINCE", "deadbeef");
  assert.throws(() => execFileSync("bash", ["-c", cmd], { encoding: "utf8", stdio: "pipe" }), (e) => e.status !== 0);
});

const strongRun = async (extra) => {
  const h = harness();
  await run("strong-pass.js", { integrationPath: "/repo", mode: "wave", since: "aaa1111bbbb", head: "ccc2222dddd", ...extra }, h);
  return h.calls.filter((c) => c.kind === "agent").map((c) => c.opts);
};

test("wave passes args.strong.covers through; absent covers runs without error", async () => {
  const covers = ["a-1", "a-2"];
  const h = harness();
  await run("wave.js", { tasks, strong: { ...strong, covers } }, h);
  assert.deepEqual(h.calls.find((c) => c.kind === "workflow").args.covers, covers);
  const h2 = harness();
  const out = await run("wave.js", { tasks, strong }, h2);
  assert.equal(out.strongError, null);
});

test("strong-pass wave label names the covered tickets", async () => {
  const [o] = await strongRun({ covers: ["a-1", "a-2", "a-3", "a-4"] });
  assert.equal(o.label, "correctness-reviewer:strong:landed a-1, a-2 +2 (aaa1111..ccc2222)");
  assert.equal(o.phase, "Strong review (earlier landings)");
  const [two] = await strongRun({ covers: ["a-1", "a-2"] });
  assert.equal(two.label, "correctness-reviewer:strong:landed a-1, a-2 (aaa1111..ccc2222)");
  const [one] = await strongRun({ covers: ["a-1"] });
  assert.equal(one.label, "correctness-reviewer:strong:landed a-1 (aaa1111..ccc2222)");
});

test("strong-pass wave label without usable covers, and HEAD fallback", async () => {
  for (const extra of [{}, { covers: [] }, { covers: "a-1" }]) {
    const [o] = await strongRun(extra);
    assert.equal(o.label, "correctness-reviewer:strong:landed (aaa1111..ccc2222)");
  }
  const [h] = await strongRun({ head: undefined });
  assert.equal(h.label, "correctness-reviewer:strong:landed (aaa1111..HEAD)");
});

test("strong-pass meta lists the carried phase; epic label and phase are unchanged", async () => {
  const src = readFileSync(join(REFS, "strong-pass.js"), "utf8");
  assert.ok(src.includes('{ title: "Strong review (earlier landings)" }'));
  const h = harness();
  await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "base0", covers: ["a-1"] }, h);
  const opts = h.calls.filter((c) => c.kind === "agent").map((c) => c.opts);
  assert.equal(opts.length, 4);
  for (const o of opts) {
    assert.equal(o.phase, "Strong review");
    assert.ok(o.label.endsWith(":strong:epic:base0..HEAD"));
  }
});

const coderPrompts = (h) => h.calls.filter((c) => c.kind === "agent" && c.opts.agentType === "coder").map((c) => c.prompt);

test("wave lists every constraint in each coder prompt under 'Rules for this epic'", async () => {
  const constraints = [
    { id: "C2", rule: "Do not edit uv.lock files of other packages." },
    { id: "C3", rule: "Change only code this epic adds, and keep existing public names." },
  ];
  const h = harness();
  await run("wave.js", { tasks, constraints }, h);
  const prompts = coderPrompts(h);
  assert.ok(prompts.length >= 4);
  for (const p of prompts.filter((p) => !p.startsWith("Review passed"))) {
    assert.ok(p.includes("Rules for this epic"));
    for (const c of constraints) assert.ok(p.includes(`${c.id}: ${c.rule}`));
  }
});

test("wave retry message carries the rules too", async () => {
  const constraints = [{ id: "C1", rule: "Keep it small." }];
  const blocked = { verdict: "FINDINGS", findings: [{ severity: "important", description: "x" }] };
  let n = 0;
  const h = harness();
  const agent = async (prompt, opts = {}) => {
    h.calls.push({ kind: "agent", prompt, opts });
    if (!opts.schema) return `report:${opts.label}`;
    return n++ < 2 ? blocked : verdict;
  };
  await load("wave.js")({ tasks: [tasks[0]], constraints }, agent, h.parallel, h.workflow, h.log);
  const retry = h.calls.find((c) => c.opts.label === "coder:t1:retry1");
  assert.ok(retry);
  assert.ok(retry.prompt.includes("Rules for this epic:\nC1: Keep it small."));
});

test("wave without constraints builds the same coder prompt as before", async () => {
  const base = harness();
  await run("wave.js", { tasks }, base);
  for (const extra of [{ constraints: [] }, { constraints: undefined }]) {
    const h = harness();
    await run("wave.js", { tasks, ...extra }, h);
    assert.deepEqual(coderPrompts(h), coderPrompts(base));
  }
  for (const p of coderPrompts(base)) assert.ok(!p.includes("Rules for this epic"));
  assert.ok(coderPrompts(base)[0].endsWith("\n\nCommit message for your single commit: msg t1"));
});

test("SKILL.md gives the worked constraint example and the mid-run rule", () => {
  const skill = readFileSync(join(REFS, "..", "SKILL.md"), "utf8");
  assert.ok(skill.includes('[{id:"C2", rule:"Do not edit uv.lock files of other packages."}, {id:"C3", rule:"Change only code this epic adds, and keep existing public names."}]'));
  assert.ok(skill.includes("orchestrator lane=<name> path=<abs path> base=<sha> branch=<branch>"));
  assert.ok(skill.includes("edits external repo <name>; no lane"));
  assert.ok(skill.includes("from the next wave"));
});

const reviewerCalls = (h) => h.calls.filter((c) => c.kind === "agent" && c.opts.schema).map((c) => c.opts.agentType);
const bodyOf = (h) => h.calls.find((c) => c.opts.label === "coder:t1:message").prompt;

test("wave without review:security runs exactly two fast reviewers", async () => {
  for (const labels of [undefined, [], ["area:x"]]) {
    const h = harness();
    await run("wave.js", { tasks: [{ ...tasks[0], labels }] }, h);
    assert.deepEqual(reviewerCalls(h), ["correctness-reviewer", "failure-path-reviewer"]);
  }
});

test("wave with review:security runs exactly three fast reviewers", async () => {
  const h = harness();
  await run("wave.js", { tasks: [{ ...tasks[0], labels: ["area:x", "review:security"] }] }, h);
  assert.deepEqual(reviewerCalls(h), ["correctness-reviewer", "failure-path-reviewer", "security-reviewer"]);
});

test("commit body counts the reviewers that ran", async () => {
  const h2 = harness();
  await run("wave.js", { tasks: [tasks[0]] }, h2);
  assert.ok(bodyOf(h2).includes("Review: 2/2 reviewers passed after 0 retries"));
  assert.ok(bodyOf(h2).includes("Not run in the fast tier: readability-reviewer, security-reviewer (strong pass)"));
  const h3 = harness();
  await run("wave.js", { tasks: [{ ...tasks[0], labels: ["review:security"] }] }, h3);
  assert.ok(bodyOf(h3).includes("Review: 3/3 reviewers passed after 0 retries"));
  assert.ok(bodyOf(h3).includes("Not run in the fast tier: readability-reviewer (strong pass)"));
});

test("a fast reviewer verdict missing after one rerun is not a pass", async () => {
  const h = harness();
  const agent = async (prompt, opts = {}) => {
    h.calls.push({ kind: "agent", prompt, opts });
    if (!opts.schema) return `report:${opts.label}`;
    if (opts.agentType === "failure-path-reviewer") throw new Error("no verdict");
    return verdict;
  };
  const out = await load("wave.js")({ tasks: [tasks[0]] }, agent, h.parallel, h.workflow, h.log);
  assert.equal(h.calls.filter((c) => c.opts.agentType === "failure-path-reviewer").length, 2);
  assert.equal(out.results[0].verdict, "deferred");
  assert.deepEqual(out.results[0].missingReviewers, ["failure-path-reviewer"]);
  assert.ok(out.results[0].deferredFindings.some((f) => f.description === "failure-path-reviewer produced no verdict" && f.noVerdict === true));
  assert.ok(!("quorum" in out.results[0]));
  assert.ok(bodyOf(h).includes("failure-path-reviewer produced no verdict"));
});

test("a missing reviewer plus a real blocking finding still triggers the fix retry", async () => {
  const h = harness();
  const agent = async (prompt, opts = {}) => {
    h.calls.push({ kind: "agent", prompt, opts });
    if (!opts.schema) return `report:${opts.label}`;
    if (opts.agentType === "failure-path-reviewer") throw new Error("no verdict");
    if (opts.label.endsWith(":p1")) return { ...verdict, findings: [{ severity: "important", description: "real bug" }] };
    return verdict;
  };
  const out = await load("wave.js")({ tasks: [tasks[0]] }, agent, h.parallel, h.workflow, h.log);
  const retry = h.calls.find((c) => c.opts.label === "coder:t1:retry1");
  assert.ok(retry);
  assert.ok(retry.prompt.includes("real bug"));
  assert.ok(!retry.prompt.includes("produced no verdict"));
  assert.equal(out.results[0].retries, 1);
  assert.equal(out.results[0].verdict, "deferred");
});

test("no fast reviewer verdict at all is stuck", async () => {
  const h = harness();
  const agent = async (prompt, opts = {}) => {
    h.calls.push({ kind: "agent", prompt, opts });
    if (!opts.schema) return `report:${opts.label}`;
    throw new Error("no verdict");
  };
  const out = await load("wave.js")({ tasks: [tasks[0]] }, agent, h.parallel, h.workflow, h.log);
  assert.equal(out.results[0].verdict, "stuck");
  assert.equal(out.results[0].retries, 0);
  assert.deepEqual(out.results[0].missingReviewers, ["correctness-reviewer", "failure-path-reviewer"]);
});

test("SKILL.md passes labels and no longer describes four fast reviewers", () => {
  const skill = readFileSync(join(REFS, "..", "SKILL.md"), "utf8");
  assert.ok(skill.includes("branch, base, labels }"));
  assert.ok(skill.includes("review:security"));
  assert.ok(!/3[- ]of[- ]4/.test(skill));
});

const rules = [
  { id: "C2", rule: "Do not edit uv.lock files of other packages." },
  { id: "C3", rule: "Keep existing public names." },
];
const deepCalls = (h) => h.calls.filter((c) => c.kind === "agent" && c.opts.schema);

test("strong-pass epic mode adds every constraint to each reviewer prompt and names the important-finding rule", async () => {
  const h = harness();
  await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0", constraints: rules }, h);
  const calls = deepCalls(h);
  assert.equal(calls.length, 4);
  for (const c of calls) {
    for (const r of rules) assert.ok(c.prompt.includes(`${r.id}: ${r.rule}`));
    assert.ok(c.prompt.includes("`important` finding"));
    assert.ok(c.prompt.includes("rule id"));
  }
});

test("strong-pass wave mode gets the rules too", async () => {
  const h = harness();
  await run("strong-pass.js", { integrationPath: "/repo", mode: "wave", since: "a", constraints: rules }, h);
  assert.ok(deepCalls(h)[0].prompt.includes("C3: Keep existing public names."));
});

test("strong-pass result merges unknown lists; a rule any reviewer checked is not unknown", async () => {
  const unknownBy = {
    "correctness-reviewer": ["C2", "C3"],
    "failure-path-reviewer": ["C2"],
    "readability-reviewer": ["C2", "C3"],
    "security-reviewer": ["C2", "C9"],
  };
  const h = harness();
  h.agent = async (prompt, opts = {}) => ({ verdict: "LGTM", findings: [], unknown: unknownBy[opts.agentType] });
  const out = await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0", constraints: rules }, h);
  assert.deepEqual(out.unknown, ["C2"]);
});

test("strong-pass reviewer verdict without unknown marks every rule unknown for that reviewer", async () => {
  for (const unknown of [undefined, "C1"]) {
    const h = harness();
    h.agent = async () => ({ verdict: "LGTM", findings: [], unknown });
    const out = await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0", constraints: rules }, h);
    assert.deepEqual(out.unknown, rules.map((r) => r.id));
  }
  const h = harness();
  h.agent = async (prompt, opts = {}) => ({ verdict: "LGTM", findings: [], ...(opts.agentType === "correctness-reviewer" ? { unknown: [] } : {}) });
  const out = await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0", constraints: rules }, h);
  assert.deepEqual(out.unknown, []);
});

test("strong-pass without constraints: same prompts as before, empty unknown", async () => {
  const h = harness();
  const out = await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0" }, h);
  assert.deepEqual(out.unknown, []);
  for (const c of deepCalls(h)) assert.ok(!c.prompt.includes("Rules for this epic"));
  assert.ok(deepCalls(h)[0].prompt.endsWith("be thorough in your own domain."));
  const h2 = harness();
  await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0", constraints: [] }, h2);
  assert.deepEqual(deepCalls(h2).map((c) => c.prompt), deepCalls(h).map((c) => c.prompt));
});

test("wave forwards constraints to the nested strong pass only when present; fast reviewers never get them", async () => {
  const h = harness();
  await run("wave.js", { tasks, strong, constraints: rules }, h);
  const wf = h.calls.find((c) => c.kind === "workflow");
  assert.deepEqual(wf.args.constraints, rules);
  for (const c of deepCalls(h)) {
    assert.ok(!c.prompt.includes("Rules for this epic"));
    for (const r of rules) assert.ok(!c.prompt.includes(r.rule));
  }
  const h2 = harness();
  await run("wave.js", { tasks, strong, constraints: [] }, h2);
  assert.ok(!("constraints" in h2.calls.find((c) => c.kind === "workflow").args));
});

const auditArgs = { integrationPath: "/repo", base: "b0", tickets: [{ id: "t1", title: "T", acceptance: "a", verify: "" }], epic: { id: "e1", description: "d" } };
const epicCall = (h) => h.calls.find((c) => c.opts.agentType === "epic-auditor");

test("audit gives the epic auditor the rules and returns unknown", async () => {
  const h = harness();
  h.agent = async (prompt, opts = {}) => {
    h.calls.push({ kind: "agent", prompt, opts });
    return opts.agentType === "epic-auditor" ? { missing: [], outOfScope: [], contradicted: [], unknown: ["C3", "C7"] } : { verdict: "met", evidence: "e" };
  };
  const out = await run("audit.js", { ...auditArgs, constraints: rules }, h);
  const p = epicCall(h).prompt;
  for (const r of rules) assert.ok(p.includes(`${r.id}: ${r.rule}`));
  assert.ok(p.includes("`important` finding") && p.includes("rule id"));
  assert.deepEqual(out.unknown, ["C3"]);
});

test("audit epic verdict without unknown marks every rule unknown", async () => {
  for (const unknown of [undefined, "C2"]) {
    const h = harness();
    h.agent = async (prompt, opts = {}) => {
      h.calls.push({ kind: "agent", prompt, opts });
      return opts.agentType === "epic-auditor" ? { missing: [], outOfScope: [], contradicted: [], unknown } : { verdict: "met", evidence: "e" };
    };
    const out = await run("audit.js", { ...auditArgs, constraints: rules }, h);
    assert.deepEqual(out.unknown, rules.map((r) => r.id));
  }
});

test("audit without a verdict marks every rule unknown; without constraints prompt is unchanged", async () => {
  const h = harness();
  h.agent = async (prompt, opts = {}) => {
    h.calls.push({ kind: "agent", prompt, opts });
    if (opts.agentType === "epic-auditor") throw new Error("down");
    return { verdict: "met", evidence: "e" };
  };
  const out = await run("audit.js", { ...auditArgs, constraints: rules }, h);
  assert.deepEqual(out.unknown, ["C2", "C3"]);
  assert.equal(out.epic, null);

  const plain = harness();
  const o2 = await run("audit.js", auditArgs, plain);
  assert.deepEqual(o2.unknown, []);
  assert.ok(!epicCall(plain).prompt.includes("Rules for this epic"));
  assert.ok(!epicCall(plain).prompt.includes("lane `"));
});

test("audit makes one epic-auditor call and its prompt carries each ticket's acceptance text", async () => {
  const h = harness();
  const tickets = [{ id: "t1", title: "T", acceptance: "ACC-one", verify: "" }, { id: "t2", title: "U", acceptance: "ACC-two", verify: "x" }];
  const out = await run("audit.js", { ...auditArgs, tickets }, h);
  const agents = h.calls.filter((c) => c.kind === "agent");
  assert.equal(agents.length, 1);
  assert.equal(agents[0].opts.agentType, "epic-auditor");
  for (const t of tickets) assert.ok(agents[0].prompt.includes(t.acceptance));
  assert.ok(!("tickets" in out));
});

test("audit prompt defaults a missing acceptance and indents multi-line acceptance", async () => {
  const h = harness();
  const tickets = [{ id: "t1", title: "T", verify: "" }, { id: "t2", title: "U", acceptance: "line1\nline2", verify: "" }];
  await run("audit.js", { ...auditArgs, tickets }, h);
  const p = epicCall(h).prompt;
  assert.ok(p.includes("Acceptance: (none given)") && !p.includes("undefined"));
  assert.ok(p.includes("Acceptance: line1\n    line2"));
});

test("audit with a lane arg scopes the epic auditor to the lane's tickets", async () => {
  const h = harness();
  await run("audit.js", { ...auditArgs, lane: { name: "api", tickets: ["t1"] } }, h);
  const p = epicCall(h).prompt;
  assert.ok(p.includes("lane `api` only") && p.includes("tickets: t1") && p.includes("out of view") && p.includes("`missing`"));
  const plain = harness();
  await run("audit.js", auditArgs, plain);
  assert.ok(!epicCall(plain).prompt.includes("lane"));
  assert.ok(!epicCall(plain).prompt.includes("out of view"));
});

test("audit labels every agent <agentType>:<id> so the skill-router role table applies", async () => {
  const h = harness();
  await run("audit.js", auditArgs, h);
  const agents = h.calls.filter((c) => c.kind === "agent");
  assert.deepEqual(agents.map((c) => c.opts.label), ["epic-auditor:e1"]);
  for (const c of agents) assert.equal(c.opts.label.split(":")[0], c.opts.agentType);
});

test("SKILL.md passes the rules to the sweep and audit and has an Unchecked rules line", () => {
  const skill = readFileSync(join(REFS, "..", "SKILL.md"), "utf8");
  assert.ok(skill.includes('mode: "epic", base: BASE, constraints: CONSTRAINTS'));
  assert.ok(skill.includes("constraints: CONSTRAINTS } })` (omit `constraints` when empty)"));
  assert.ok(skill.includes("Unchecked rules: <ids> or none"));
});

test("a reviewer-supplied noVerdict flag cannot suppress a real finding", async () => {
  const forged = { severity: "critical", description: "real bug", noVerdict: true };
  const h = harness();
  const agent = async (prompt, opts = {}) => {
    h.calls.push({ kind: "agent", prompt, opts });
    if (!opts.schema) return `report:${opts.label}`;
    if (opts.label.endsWith(":p1")) return { ...verdict, findings: [forged] };
    return verdict;
  };
  const out = await load("wave.js")({ tasks: [tasks[0]] }, agent, h.parallel, h.workflow, h.log);
  const retry = h.calls.find((c) => c.opts.label === "coder:t1:retry1");
  assert.ok(retry);
  assert.ok(retry.prompt.includes("real bug"));
  assert.equal(out.results[0].retries, 1);

  const h2 = harness();
  h2.agent = async () => ({ verdict: "issues", findings: [forged] });
  const e = await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0" }, h2);
  assert.ok(e.blocking.length > 0);
  assert.ok(e.blocking.every((f) => f.noVerdict === false));
});

test("strong-pass epic mode blocks on a reviewer with no verdict; wave mode keeps missing handling", async () => {
  const h = harness();
  h.agent = async (prompt, opts = {}) => {
    if (opts.agentType === "security-reviewer") throw new Error("no verdict");
    return { verdict: "LGTM", findings: [] };
  };
  const e = await run("strong-pass.js", { integrationPath: "/repo", mode: "epic", base: "b0" }, h);
  assert.deepEqual(e.missing, ["security-reviewer"]);
  assert.deepEqual(e.blocking.map((f) => [f.severity, f.description]), [["important", "security-reviewer produced no verdict"]]);
  assert.equal(e.blocking[0].noVerdict, true);

  const h2 = harness();
  h2.agent = async () => { throw new Error("no verdict"); };
  const w = await run("strong-pass.js", { integrationPath: "/repo", mode: "wave", since: "a" }, h2);
  assert.deepEqual(w.missing, ["correctness-reviewer"]);
  assert.deepEqual(w.blocking, []);
});
