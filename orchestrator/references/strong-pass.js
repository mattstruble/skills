export const meta = {
  name: "orchestrator_strong_pass",
  description: "Deep review of the integrated working branch: wave mode (one correctness reviewer on the delta since the last strong pass) or epic mode (all four reviewers over the whole base range)",
  phases: [{ title: "Strong review" }, { title: "Strong review (earlier landings)" }],
};

// The deep tier of the tiered review loop (wiki: decisions/2026-11-13-tiered-review-loop).
// The fast loop catches obvious blockers; this pass is where accuracy lives. It
// reviews the INTEGRATED branch (what the user gets from `git diff origin/<branch>`),
// so it sees cross-task issues no per-task reviewer can — the l7j epic's real
// blockers surfaced exactly here, after every per-task pass had waved them through.
//
// mode "wave": one correctness-domain reviewer on `since..head` (since = the SHA
//   recorded as the last strong pass, or the epic BASE; head = the SHA pinned by the
//   caller, so a commit landing mid-review cannot move the range; falls back to HEAD
//   when head is absent). Focuses on the delta; earlier waves' settled ground is not
//   re-litigated. Runs nested inside the next orchestrator_wave call (args.strong),
//   started before that wave's task chain so the deep reviewer takes the workflow slot
//   the coder stagger leaves idle. Findings are not urgent — the fast loop already
//   gated obvious bugs — EXCEPT critical, which preempts the candidate queue.
//   Concurrency: the caller passes 4 on lm-mstruble and 2 on MacStruble.
// mode "epic": all four reviewers over `base..HEAD` — the final gate before the
//   audit. Run it with background: false and fix what it finds before auditing.
//
// args: { integrationPath, mode: "wave"|"epic", since, head, base, covers, constraints }
//   integrationPath: the repo checkout on the working branch (absolute).
//   since (wave): last strong-pass SHA, or the epic BASE for the first pass.
//   head (wave, optional): SHA to review up to; defaults to HEAD resolved at review time.
//   base (epic): the epic's BASE SHA.
//   covers (wave, optional): ticket IDs landed since the last strong pass; only labels the reviewer. Non-arrays are ignored.
//   constraints (optional): [{ id, rule }] epic rules; every reviewer checks the diff against each. A violation is an
//   `important` finding naming the rule id; a rule no reviewer could check is listed in the result's `unknown`.

const DEEP_TIER = "deep-reviewer";
const REVIEWERS = ["correctness-reviewer", "failure-path-reviewer", "readability-reviewer", "security-reviewer"];
const verdictSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["LGTM", "FINDINGS"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["critical", "important", "suggestion"] },
          file: { type: "string" },
          description: { type: "string" },
        },
        required: ["severity", "description"],
      },
    },
    unknown: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "findings"],
};

const path = String(args?.integrationPath || "");
if (!path) throw new Error("strong-pass.js: args.integrationPath is empty");
const mode = args?.mode === "epic" ? "epic" : "wave";
if (mode === "wave" && !args?.since) throw new Error("strong-pass.js: wave mode needs args.since (last strong SHA or BASE)");
if (mode === "epic" && !args?.base) throw new Error("strong-pass.js: epic mode needs args.base (the epic BASE)");

const waveEnd = args?.head ? String(args.head) : "HEAD";
const range = mode === "epic" ? `${args.base}..HEAD` : `${args.since}..${waveEnd}`;

const short = (sha) => String(sha).slice(0, 7);
const covers = Array.isArray(args?.covers) ? args.covers.map(String) : [];
const coverLabel = covers.length > 2 ? `${covers.slice(0, 2).join(", ")} +${covers.length - 2}` : covers.join(", ");
const label = (reviewer) =>
  mode === "epic"
    ? `${reviewer}:strong:${mode}:${range}`
    : `${reviewer}:strong:landed${coverLabel ? ` ${coverLabel}` : ""} (${short(args.since)}..${short(waveEnd)})`;
const phase = mode === "epic" ? "Strong review" : "Strong review (earlier landings)";

const prompt =
  mode === "epic"
    ? `Deep review of a whole epic's integration branch.\n\nRepo: ${path}\nRange: \`git diff ${args.base}..HEAD\` in your working directory.\n` +
      `Judge the integrated result: does it hold together, do the parts agree, did anything land that contradicts the rest?\n` +
      `Ignore pre-existing issues outside the range. This is the final gate before the audit — be thorough in your own domain.`
    : `Deep review of the delta since the last strong pass.\n\nRepo: ${path}\nRange: \`git diff ${range}\` in your working directory.\n` +
      `Focus on this delta and on how it interacts with what landed before it; earlier waves' ground was already strong-passed — do not re-litigate it.\n` +
      `Cross-task consistency, integration seams, and anything the per-task fast reviewers could not see are exactly yours.`;

const constraints = (Array.isArray(args?.constraints) ? args.constraints : []).filter((c) => c?.id && c?.rule).map((c) => ({ id: String(c.id), rule: String(c.rule) }));
// Empty without rules, so the prompts stay unchanged.
const rulesBlock = constraints.length
  ? `\n\nRules for this epic — check the diff against each as a checklist item:\n${constraints.map((c) => `${c.id}: ${c.rule}`).join("\n")}\n` +
    `A violated rule is an \`important\` finding whose description contains the rule id (for example "${constraints[0].id}"). ` +
    `List in \`unknown\` the ids of rules you could not check from this diff; leave \`unknown\` empty otherwise.`
  : "";

const runOne = (reviewer) =>
  agent(prompt + rulesBlock, {
    agentType: reviewer,
    cwd: path,
    tier: DEEP_TIER,
    schema: verdictSchema,
    phase,
    label: label(reviewer),
  }).catch(() => null);

const reviewers = mode === "epic" ? REVIEWERS : ["correctness-reviewer"];
const results = await parallel(reviewers.map((r) => () => runOne(r)));

const findings = [];
const missing = [];
const checked = new Set();
for (let i = 0; i < reviewers.length; i++) {
  const result = results[i] ?? (await runOne(reviewers[i])); // one re-run for a reviewer whose output never validated
  if (result === null) missing.push(reviewers[i]);
  else {
    for (const f of result.findings) findings.push({ ...f, reviewer: reviewers[i], noVerdict: false });
    // An absent or non-array `unknown` fails closed: this reviewer checked no rule.
    const skipped = Array.isArray(result.unknown) ? new Set(result.unknown.map(String)) : null;
    for (const c of constraints) if (skipped && !skipped.has(c.id)) checked.add(c.id);
  }
}
// A rule any reviewer checked is not unknown; with no verdicts at all, every rule is unchecked.
// Epic mode is the final gate: a reviewer with no verdict blocks the sweep instead of passing silently.
if (mode === "epic") for (const r of missing) findings.push({ severity: "important", description: `${r} produced no verdict`, reviewer: r, noVerdict: true });
const unknown = constraints.map((c) => c.id).filter((id) => !checked.has(id));

return {
  mode,
  range,
  missing,
  unknown,
  findings,
  blocking: findings.filter((f) => f.severity !== "suggestion"),
};
