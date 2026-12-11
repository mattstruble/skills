export const meta = {
  name: "orchestrator_audit",
  description: "Audit an epic's integration branch: each ticket's acceptance criteria, then the whole diff against the plan",
  phases: [{ title: "Tickets" }, { title: "Epic" }],
};

// args: { integrationPath, base, tickets: [{ id, title, acceptance, verify }], epic: { id, description, planPath }, constraints?: [{ id, rule }], lane?: { name, tickets: [ids] } }
// lane (multi-repo epics): the diff is that lane's repo only; the epic auditor judges only the lane's tickets and treats
// other plan items as out of view, not missing. Without it the prompt is unchanged.
// constraints go to the epic auditor only: a violated rule is an `important` contradicted entry naming the rule id;
// rule ids the auditor could not check (or all of them when it returned no verdict) come back in `unknown`.
const { integrationPath, base, tickets = [], epic } = args ?? {};
if (!integrationPath || !base || !epic) throw new Error("audit.js: integrationPath, base and epic are required");
const constraints = (Array.isArray(args?.constraints) ? args.constraints : []).filter((c) => c?.id && c?.rule).map((c) => ({ id: String(c.id), rule: String(c.rule) }));
const lane = args?.lane?.name ? { name: String(args.lane.name), tickets: (Array.isArray(args.lane.tickets) ? args.lane.tickets : []).map(String) } : null;

const ticketSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["met", "not-met"] },
    evidence: { type: "string" },
  },
  required: ["verdict", "evidence"],
};
const gap = { type: "object", properties: { item: { type: "string" }, evidence: { type: "string" } }, required: ["item", "evidence"] };
const epicSchema = {
  type: "object",
  properties: {
    missing: { type: "array", items: gap },
    outOfScope: { type: "array", items: gap },
    contradicted: { type: "array", items: gap },
    unknown: { type: "array", items: { type: "string" } },
  },
  required: ["missing", "outOfScope", "contradicted"],
};

phase("Tickets");
const ticketResults = await parallel(
  tickets.map((t) => () =>
    agent(
      [
        `Ticket ${t.id}: ${t.title}`,
        `Integration branch is checked out in your working directory; base is ${base}.`,
        `Acceptance criteria:\n${t.acceptance}`,
        t.verify ? `Verification command: ${t.verify}` : "Verification command: (none given)",
      ].join("\n\n"),
      { agentType: "ticket-auditor", cwd: integrationPath, tier: "ticket-auditor", schema: ticketSchema, label: `ticket-auditor:${t.id}` },
    ).catch(() => null),
  ),
);

phase("Epic");
const epicResult = await agent(
  [
    `Epic ${epic.id}. Audit \`git log --stat ${base}..HEAD\` and \`git diff ${base}..HEAD\` in your working directory against the plan.`,
    `Epic description:\n${epic.description}`,
    epic.planPath ? `Plan document: ${epic.planPath}` : "No plan document is linked; audit against the epic description and tickets only.",
    `Tickets:\n${tickets.map((t) => `- ${t.id}: ${t.title}`).join("\n")}`,
    ...(lane
      ? [
          `This audit covers lane \`${lane.name}\` only (tickets: ${lane.tickets.join(", ") || "none"}); the diff is that lane's repo alone. ` +
            `Judge only those tickets' work. Plan items that belong to other lanes or tickets are out of view for this audit: do not report them as \`missing\`.`,
        ]
      : []),
    ...(constraints.length
      ? [
          `Rules for this epic — check the diff against each as a checklist item:\n${constraints.map((c) => `${c.id}: ${c.rule}`).join("\n")}\n` +
            `A violated rule is an \`important\` finding: add a \`contradicted\` entry whose item contains the rule id (for example "${constraints[0].id}"). ` +
            `List in \`unknown\` the ids of rules you could not check from this diff; leave \`unknown\` empty otherwise.`,
        ]
      : []),
  ].join("\n\n"),
  { agentType: "epic-auditor", cwd: integrationPath, tier: "epic-auditor", schema: epicSchema, label: `epic-auditor:${epic.id}` },
).catch(() => null);

// A missing verdict, or one whose `unknown` is absent or not an array, leaves every rule unchecked.
const skipped = Array.isArray(epicResult?.unknown) ? new Set(epicResult.unknown.map(String)) : null;
const unknown = constraints.map((c) => c.id).filter((id) => !skipped || skipped.has(id));

// null = the auditor produced no verdict: missing coverage, never a negative finding.
return {
  tickets: tickets.map((t, i) => ({ ticketId: t.id, ...(ticketResults[i] ?? { verdict: "unknown", evidence: "auditor returned no verdict" }) })),
  epic: epicResult ?? null,
  unknown,
};
