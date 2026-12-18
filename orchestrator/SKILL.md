---
name: "orchestrator"
summary: "Execute a planned beads epic in waves: coder plus fast-review tier in worktrees via a workflow script, deferred findings caught by threshold-gated deep review folded into the wave and an epic-end deep sweep, then audits"
type: "process"
description: "Load when the user wants to execute a planned epic — when they say 'orchestrate', 'execute this epic', 'run the tasks', 'kick off the epic', or 'run the plan'. Also load when the frontier of a beads epic is ready and the user wants autonomous execution. NOT for planning (see planner), NOT for brainstorming (see brainstorm), NOT for code review of a single PR. Requires the `workflow` tool (pi-dynamic-workflows) — stop if it is unavailable."
metadata:
  route-prompt: "orchestrat* execute*epic run*the*tasks kick*off*the*epic run*the*plan"
---

# Orchestrator

Drive a beads epic from its first ready ticket to an audited set of commits on the user's working branch. Coders and
reviewers run as subagents inside a workflow script; you own beads, git integration, verification, and governance.
Each ticket that passes review lands on the working branch immediately, with its review summary in the commit body,
so the user reviews the whole run with `git diff 'origin/<branch>'`.

<HARD-GATE>
Never edit, write, or create files yourself — every change comes from a coder in its own worktree. Bash is for
`bd`, the git integration commands below, and verification commands from tickets. Never push. A permission denial
is final: do not work around it; record it with
`bd update <epic-id> --append-notes 'needs approval: <ticket> — <action>'` (quoted per the rule below) for the summary's **Needs approval** section.
</HARD-GATE>

## Layout

| Thing | Where |
|---|---|
| Working branch | the user's current branch in `<repo>` (`git rev-parse --show-toplevel`); passed tickets land here |
| Task worktree | `<repo>/.pi/worktrees/<task-id>` on branch `pi/wf/<task-id>`, cut from the working branch `HEAD` |
| Wave script | saved workflow `orchestrator_wave` (source: `references/wave.js`) |
| Strong-pass script | saved workflow `orchestrator_strong_pass` (source: `references/strong-pass.js`) — wave mode (delta, folded into `orchestrator_wave` via `args.strong`) and epic mode (final gate) |
| Audit script | saved workflow `orchestrator_audit` (source: `references/audit.js`) |
| Agent profiles | `coder`, `correctness-reviewer`, `failure-path-reviewer`, `readability-reviewer`, `security-reviewer`, `epic-auditor` |
| Model tiers | from the host's model map: `coder` and `deep-reviewer` on the strong model, `fast-reviewer` on the fast parallel model. The scripts pin tiers by name; never pin a model inline |

**Lanes.** An epic may span repos. The main repo is the main lane. A note
`orchestrator lane=<name> path=<abs path> base=<sha> branch=<branch>` on the epic defines another lane: its repo
`<path>`, working branch `<branch>` and base `<sha>`. A ticket labelled `repo:<name>` runs in lane `<name>`; a ticket without
a `repo:` label runs in the main lane. Everywhere below, a lane's ticket uses that lane's `<repo>` (= `<path>`), `BASE` and `BRANCH`.
A lane with a valid (Note values) `orchestrator lane=<name> run-base=<sha>` note uses that sha as its `BASE` for the sweep, audit and undo.
A fix ticket created from a lane's strong pass or epic sweep gets that lane's `repo:<name>` label (`bd label add <id> repo:<name>`), so it runs in the lane.
Quote lane values (path, base, branch) in single quotes in every command template.

Pass **absolute** paths (`<repo>/.pi/worktrees/...`, `<repo>`) as `worktreePath` / `integrationPath`; agent `cwd` must be
absolute. Run both scripts with `workflow({ name: "orchestrator_wave" | "orchestrator_audit", background: false, args })`
so the result returns in the same turn. Call `workflow` directly as a tool, never from codemode: nested calls hide the
workflow progress panel (guardrails blocks them). If the saved workflow is missing, pass the reference file's full text
as `script` instead; that fallback covers the outer calls only. Wave passes need both saved workflows, because
`wave.js` calls `orchestrator_strong_pass` by name (Start step 7). Always write beads notes with `--append-notes` (`--notes` refuses to overwrite existing notes).

**Quoting notes.** Any note that carries user or label text (a constraint quote, a lane or repo name, an error message) is
passed as a single-quoted argument, with each embedded single quote written as `'\''`. Double-quoted text would run
backticks and `$(...)` as shell. Example: the user said ``don't run `rm` on $HOME``, so

```bash
bd update <epic-id> --append-notes 'constraint C4: Never run rm on $HOME. <- "don'\''t run `rm` on $HOME"'
```


**Lane names** match `^[A-Za-z0-9._-]+$`, in `orchestrator lane=<name>` notes and `repo:<name>` labels alike. The name `main`
is reserved for the main lane and rejected as a lane note name. Otherwise the lane note (or label) is ignored, and the epic gets
`orchestrator lane rejected: <reason>`.

**Lane values.** (`orchestrator lane=<name> run-base=<sha>` notes are exempt: Note values validates them.) Accept a lane note only when `path` matches `^/[A-Za-z0-9._/-]+$`, has no `..` and equals
`git -C '<path>' rev-parse --show-toplevel`; `base` passes Note values below; and `branch` matches `^[A-Za-z0-9._/-]+$`
(no quote or shell character can reach a quoted template) and `git check-ref-format --branch '<branch>'` passes. Apply the
regexes before running any command with the value. Otherwise the note is ignored and the epic gets
`orchestrator lane rejected: <reason>`. The main lane's `BRANCH` must match the same regex, or stop and tell the user.

**Note values.** Every value read from a note before use in a command is validated first. A sha (`base=`, `run-base=`,
`strong=`) must match `^[0-9a-f]{7,40}$` and pass `git -C '<path>' cat-file -e '<sha>^{commit}'` in the lane's `<path>`;
`concurrency=` must match `^[1-9][0-9]?$`. A failing note is ignored, and the epic gets
`orchestrator note rejected: <reason>` (single-quoted).

Integration commits are unsigned (`-c commit.gpgsign=false`) so an unattended run never waits on a signing prompt; the
final summary gives the user the optional `git sign-unpushed` command for signing before a push.

## 1. Start

**Fresh session.** Before step 1: if the session has a user turn before the turn that loaded this skill, call
`session_rotate({ kickoff: "/skill:orchestrator <epic-id>", minShare: 0 })` and stop. The rotated session's kickoff is
its first user turn, so this never repeats. If a rotation-failure message arrives in this session, continue here from
step 1 and, once step 5 has created the epic notes, note `orchestrator rotation failed: <error>`. If `session_rotate` is not available, continue in this session and say so once
(wave-boundary rotation below is then skipped too).

**Rotated session.** If the skill arguments contain `rotated-at=<HEAD> waves=<k>`, first check `<HEAD>` matches
`^[0-9a-f]{7,40}$` and `<k>` matches `^[0-9]+$`; otherwise ignore the marker and treat the start as not rotated. Then run
`bd update <epic-id> --append-notes 'orchestrator rotated at <HEAD> after <k> waves'`, then continue with step 1 (the
epic notes hold `orchestrator base=`, so step 3 runs Resume).

1. `bd show <epic-id>`: the description must link a plan or design note. If none, warn the user once and continue —
   the epic audit then judges against the description and tickets only.
2. **Clean tree:** `git -C '<repo>' status --porcelain --untracked-files=no` must be empty. Otherwise stop and ask the user
   to commit or stash: cherry-picks into a dirty checkout fail. Tell them not to edit the checkout during the run.
   Then, on an interactive (non-rotated) start, run
   `bd update <epic-id> --append-notes 'orchestrator run started at <HEAD>'` (`<HEAD>` = `git -C '<repo>' rev-parse HEAD`). Run-state,
   rotation and loop-guard notes (`pass-carrying off`, `rotation skipped`, `rotated at`, `strong failed`, `sweep round`) count only after the latest
   such marker; with no marker (an older run), all of them count.
3. If the epic notes contain `orchestrator base=`, you are resuming: read `BASE` from them and the `orchestrator lane=` notes
   (step 8), run step 2's clean-tree check and step 8's lane base check in each lane's `path`, run **Resume** below, then run
   steps 6, 7 and 8 below, then continue with the waves (or straight to the epic-end sweep if nothing is runnable).
4. Otherwise `bd ready --parent <epic-id>`. Empty frontier: report the state (no children, all blocked, all closed) and stop.
5. Record `BASE=$(git -C '<repo>' rev-parse HEAD)` and `BRANCH=$(git -C '<repo>' branch --show-current)`, then
   `bd update <epic-id> --append-notes 'orchestrator base=<BASE> branch=<BRANCH>'`, then the same way
   `orchestrator concurrency=<n>` (wave step 8's value: 4 on lm-mstruble, 2 on MacStruble). Resume cannot rebuild it.
6. Submodule paths, once: `git config -f '<repo>/.gitmodules' --get-regexp '\.path$'` (missing file = none).
7. Saved workflows current, once per run (`<skill-dir>` is the directory of this SKILL.md; an interactive start always
   re-runs it; the run marker from step 2 leaves earlier `pass-carrying off` and `rotation skipped` notes uncounted):
   `cmp -s ~/.pi/workflows/saved/orchestrator_wave.js <skill-dir>/references/wave.js && cmp -s ~/.pi/workflows/saved/orchestrator_strong_pass.js <skill-dir>/references/strong-pass.js`.
   If the check fails, note `orchestrator pass-carrying off: saved workflows stale or missing`; pass-carrying is off for the whole run: wave step 7 is skipped, so wave step 8 never sets `args.strong`, the
   epic-end sweep covers every commit, and the summary's Strong passes line says "wave passes off: saved workflows
   stale or missing". Tell the user once that a rebuild installs the current saved workflows.
8. **Rules and lanes**, once per run and again after Resume. Read the epic's notes:
   - `constraint C<n>: <rule> <- "<quote>"` adds rule `C<n>`; `constraint C<m> replaces C<n>: <rule> <- "<quote>"` adds `C<m>`
     and removes `C<n>`. Build `CONSTRAINTS` = the surviving `[{id, rule}]` in note order, quotes omitted. Example: notes
     `constraint C1: Change only code this epic adds. <- "only updating the code that we're adding"`,
     `constraint C2: Do not edit uv.lock files of other packages. <- "I don't think the uvlocks ... needed to be updated"`,
     `constraint C3 replaces C1: Change only code this epic adds, and keep existing public names. <- "only public names"` give
     `[{id:"C2", rule:"Do not edit uv.lock files of other packages."}, {id:"C3", rule:"Change only code this epic adds, and keep existing public names."}]`.
     Pass it as `args.constraints` to every `orchestrator_wave` call; `wave.js` lists it in each coder prompt under "Rules for this epic".
     Also pass it as `args.constraints` to the epic-end `orchestrator_strong_pass` and `orchestrator_audit` calls (section 3); the wave's fast reviewers never see it.
   - `orchestrator lane=<name> path=<abs path> base=<sha> branch=<branch>` notes give the lanes (see Layout). Run Start steps 2 and 6 in each lane's `path` too.
     **Lane base check**, at Start and Resume: each lane must satisfy `git -C '<path>' merge-base --is-ancestor '<base>' HEAD` and
     `git -C '<path>' branch --show-current` equal to `<branch>`; otherwise stop and report the lane. On a fresh start, for every accepted lane, note `orchestrator lane=<name> run-base=<sha>` (its current `HEAD`, even when it equals `<base>`) and use it as that lane's `BASE`.
     On Resume, write that note the same way (its current `HEAD`) only for a lane first seen after the fresh start without a run-base note, so its `BASE` never falls back to a `base=` behind `HEAD`.
   - `intent: <short paragraph>` is context for you; do not pass it on.

## 2. Each wave

1. **Candidates:** `bd ready --parent <epic-id>` plus any tickets Resume returned to the queue, minus the set-aside list. `bd ready` sorts by
   priority (critical fix tickets first) and excludes blocked tickets, so selection needs nothing kept in the session. Set aside `[human-task]`,
   `[research]`, `[brainstorming]`, `[prototype]` tickets.
   **Security label:** before claiming, add `review:security` (`bd label add <id> review:security`) to any candidate whose
   title, description or named files touch authentication, authorization, secrets or credentials, permissions, shell or command
   construction, deserialization, or network paths, unless it already has it. Planners follow the same convention: label such
   tickets `review:security` when creating them.
2. **Submodule filter:** tickets naming paths inside a submodule (from Start step 6) are set aside, once:
   `bd update <id> --append-notes 'edits submodule <path>; run in the main checkout'`.
   **Lane filter:** a ticket labelled `repo:<name>` whose epic has no `lane=<name>` note is set aside, once:
   `bd update <id> --append-notes 'edits external repo <name>; no lane'`.
   Set-aside tickets stay in the list for the summary and are never re-noted.
   **No runnable candidates left → go to the epic-end sweep (section 3).**
3. **File conflicts:** two candidates in the same lane naming the same file go in different waves (keep the first); candidates in different lanes never conflict. Tickets back for an
   integration retry run at most one per wave: they already collided once, and siblings retried together collide again.
   **Wave size: up to two tickets.** The wave script staggers their Code phases (the second coder starts when the first
   finishes), so one coder decodes at a time while the first task's fast review runs on the other model. Three or more
   tickets in a wave serialize coders for no gain.
4. **Claim** each candidate (`bd update <id> --claim`); skip any that fail.
5. **Commit message:** write one conventional-commit subject per ticket from its title and intent (git-commit skill rules:
   type(scope): imperative, lowercase, < 72 chars, no ticket IDs). `wave.js` adds the review summary as the body.
6. **Worktrees:** for each ticket,
   `git -C '<repo>' worktree add -B pi/wf/<task-id> .pi/worktrees/<task-id> HEAD` (`-B` resets a branch left by an
   earlier attempt; `<repo>` is the ticket's lane path); note that repo's `HEAD` SHA as the task's `base`.
7. **Strong-pass trigger,** per lane that has tickets in this wave or landings since its last pass: `HEAD=$(git -C '<repo>' rev-parse HEAD)`
   (step 6 cut the worktrees from this same `HEAD`). `STRONG_SINCE` = the last valid (Note values) SHA noted as `orchestrator strong=<sha>`
   (main lane: notes without `lane=`; a lane pointer also matches that bare pattern, so skip notes with `lane=`) or `orchestrator strong=<sha> lane=<name>`, or that lane's `BASE`. Count only that lane's landed tickets and
   notes. The trigger fires when any of these holds for `STRONG_SINCE..HEAD`:
   - **counted lines >= 300.** Run exactly this command (substitute `<repo>` and `STRONG_SINCE`); it prints the counted lines:
     ```bash
     set -o pipefail; git -C '<repo>' diff --numstat 'STRONG_SINCE..HEAD' -- ':(attr:!linguist-generated !orchestrator-uncounted)' | awk '$1 != "-" {n += $1 + $2} END {print n + 0}'
     ```
     If the command exits non-zero (a bad `STRONG_SINCE`, a wrong `<repo>`), the counted-lines condition counts as
     met and the trigger fires: note `counted lines failed: <stderr first line>` on the epic. A missed deep pass is
     worse than an extra one.
   - **landed tickets >= 3:** count the lane's `landed <id>` epic notes after its last `orchestrator strong=` note.
   - **a landing since then was deferred:** a lane `deferred findings:` epic note after its last `orchestrator strong=` note.

   Test and test-data paths are marked `orchestrator-uncounted` and generated files `linguist-generated`, in
   `~/.config/git/attributes` (written by dotfiles nix-darwin/home.nix) or `<repo>/.git/info/attributes`, never in a
   committed `.gitattributes`.
   Passes carried by earlier waves are not re-run here; this step only decides whether *this* wave carries one. Skip
   this check when pass-carrying is off (the Start check failed, or 2 consecutive failed passes stopped it for this lane, step 9). Never
   start a wave only to carry a pass: with no runnable candidates, go to the epic-end sweep, which covers every
   uncovered commit.
8. **Run the wave:** `bd update <id> --append-notes 'wave started: <commitMessage>'` for each ticket, then call:

   ```js
   workflow({ name: "orchestrator_wave", background: false, concurrency: <n>, args: { tasks: [{ id, title, description,
   acceptance, commitMessage, verify, worktreePath, branch, base, labels }], strong: { integrationPath: <repo>, since: STRONG_SINCE,
   head: <HEAD>, covers: [<ticket IDs>] }, constraints: CONSTRAINTS } })
   ```

   `<n>` is the valid `orchestrator concurrency=<n>` note (Note values); else 4 on lm-mstruble | 2 on MacStruble.
   Include `strong` only when step 7's trigger fired; **omit `args.strong` otherwise**.
   A wave carries one pass: when several lanes fired, carry the first (`integrationPath` = that lane's path) and let the
   others fire at the next boundary or the epic-end sweep. Omit `constraints` when `CONSTRAINTS` is empty.
   `covers` is optional: the ticket IDs of the carried lane's `landed <id>` epic notes after its last `orchestrator strong=` note, in
   landing order (the notes step 7 counts); it only labels the carried pass in the wave UI. `verify` is the
   command from the acceptance criteria (tests/build), or empty. `labels` is the ticket's beads labels array; the fast
   tier runs correctness and failure-path reviewers on every ticket and adds the security reviewer only when `labels`
   includes `review:security`. Every fast reviewer that runs must return a verdict; one still missing after one rerun makes the task `deferred`
   with a finding `<reviewer> produced no verdict`, so the epic-end sweep covers it; real blocking findings from the other reviewers still get the single fix retry. If no fast reviewer returns a verdict, the task is `stuck`. The commit body lists the reviewers not run in the fast tier. For integration retries, append the previous failure
   output to `description`.
   **Always pass `concurrency` explicitly:** 4 on lm-mstruble; MacStruble is capped at 2 by its settings. A session left
   to its own choice once picked 1 and every reviewer ran back-to-back — a 4-reviewer pass took 43 minutes instead of
   ~12. Do not raise it for pass-carrying waves: the nested strong pass takes the workflow slot the coder stagger
   leaves idle.
   The wave returns `{ results, strong, strongError }`. A `null` entry in `results` (that task's agent call failed
   outright) maps back to its task by index: treat it as stuck.
9. **Consume `result.strong`** (only when this wave carried a pass), after the wave returns and before any landing
   decision is reported:
   - **`strong` is `null` or the `strong` key is missing:** the pass failed or produced no reviewer verdict, and
     `strongError` says which (absent when the key is missing). Do not move the pointer. Note
     `orchestrator strong failed: <strongError, or "no strong key">` on the epic (a lane pass: add ` lane=<name>`); the next
     boundary checks the trigger again. After **2 consecutive failed passes** in a lane (two of its `orchestrator strong failed:` notes after the latest run marker
     with no `orchestrator strong=` note of that lane after them), stop carrying that lane's pass for the rest of the run, note
     `orchestrator pass-carrying off: 2 consecutive failed passes` (a lane: add ` lane=<name>`), and rely on the epic-end sweep.
   - **Otherwise**, by severity:
     - **critical → fix ticket at priority 0** (`bd create -p 0 --parent <epic-id>`), and for each open ticket that touches the same files
       `bd dep add <ticket> --blocked-by <fix>`, so `bd ready` offers the fix first and holds those tickets until it lands.
       Building on broken ground compounds. The pass ran inside this wave, so a critical finding
       preempts the wave after the one that carried the pass.
     - **important → fix ticket:** normal candidate for the next wave.
     A fix ticket from a lane's pass gets that lane's `repo:<name>` label (main lane: none).
     - **suggestion → note** it on the epic; it never blocks.
   - Then note `bd update <epic-id> --append-notes 'orchestrator strong=<head> lane=<name> (clean | N findings)'` (main lane: no `lane=`) **before** this
     wave's `landed <id>` notes: the trigger counts the lane's notes after its last `orchestrator strong=` note, and the pass
     covers only commits up to `<head>`, so this wave's landings are uncovered and must count toward the next
     boundary's trigger.
10. **Land** each `pass` **or `deferred`** result on its lane's working branch, one at a time
    (`deferred` = blocking findings survived the fast loop's one retry; the strong pass judges them — the commit body
    already lists them under "deferred to the strong pass"):
    - **Before the wave's first cherry-pick in any lane**, for every lane with a result to land: `git -C '<repo>' branch --show-current` must equal that lane's `BRANCH`, and
      `git -C '<repo>' status --porcelain --untracked-files=no` must be empty. If either check fails in any lane, land nothing in any lane: keep
      the passed worktrees and `pi/wf/*` branches (skip step 12 for them), note `not landed: <reason>` on each ticket,
      stop the run, and report the reason and the kept branches in the summary.
    - `git -C '<repo>' log --oneline '<base>..pi/wf/<task-id>'` must show exactly one commit; otherwise it is an integration
      failure ("expected one commit, found N").
    - `git -C '<repo>' -c commit.gpgsign=false cherry-pick pi/wf/<task-id>`, then the ticket's verification as one command,
      `cd '<repo>' && <verify>` (`<repo>` is the lane's path; the bash tool does not keep `cd` between calls).
    - **Conflict:** `git -C '<repo>' cherry-pick --abort`. **Verification fails:** `git -C '<repo>' reset --keep HEAD~1`.
      Every landing command names its repo, so a lane ticket never touches the main lane's commits.
    - **Integration failure:** if the ticket's notes already contain `integration retry`, it is stuck (step 11).
      Otherwise `bd update <id> --status open --append-notes 'integration retry 1: <reason>'` — it comes back in the
      next wave from the new `HEAD`, with the reason added to its description.
    - Success: `bd close <id> --reason '<one line: what landed, reviews passed>'` and
      `bd update <epic-id> --append-notes 'landed <id> <short sha>'` (a lane ticket: `landed <id> <short sha> lane=<name>`; the audit covers only landed tickets). For a
      `deferred` result, also note `deferred findings: <one line>` (lane ticket: add `lane=<name>`) on the epic — the strong pass owns them from here.
11. **Stuck** (`verdict: "stuck"` — infrastructure failure only: agent timeout, provider error, no fast reviewer returning a verdict — or a second integration
    failure):
    `bd update <id> --append-notes 'stuck: <failure summary>'`. Do not close; leave it in progress
    and add it to the set-aside list. Only its dependents wait on it.
12. **Clean up** every task of the wave as soon as it is decided (landed, stuck, or sent back for retry):
    `git -C '<repo>' worktree remove --force '<repo>/.pi/worktrees/<task-id>'` (untracked build output is expected), then
    `git -C '<repo>' branch -D pi/wf/<task-id>` — one branch per command (multi-branch deletes prompt). A stuck ticket's
    findings live in its notes; its branch is not kept.
13. **Rotate, then loop.** If this session has completed at least one wave and `rotation skipped: prefix too large`
    is not counted (after the latest run marker), call `session_rotate({ kickoff: "/skill:orchestrator <epic-id> rotated-at=<HEAD> waves=<k>", minShare: 0.5 })`
    (`<HEAD>` = main lane `HEAD`, `<k>` = waves completed in this session) as the last action of the turn, unless the loop
    guard below applies. `not needed (...)`: continue with the next wave. Rotation requested: the run ends after the
    tool returns; write no note — the rotated session notes the marker. A failure arrives as a message in this session:
    note `orchestrator rotation failed: <error>` and continue here.
    **Loop guard:** if the two latest `orchestrator rotated at` notes after the latest run marker both say `after 1 waves` (or fewer), the prompt
    prefix alone is too large: note `rotation skipped: prefix too large` once, never call `session_rotate` again this
    run, and rely on pi_vcc compaction.
    No pauses or check-ins between waves.

**Stop early only for:** infrastructure failure (`workflow` tool missing, bd/git errors), all remaining tickets stuck or
blocked, or acceptance criteria no reviewer can judge — flag that ticket and continue the rest.

**Resume** (epic notes contain `orchestrator base=`): read `BRANCH` from the same note (older notes without it: use
the current branch and note `orchestrator branch=<BRANCH>`).
1. **Live waves:** if any task worktrees exist under `<repo>/.pi/worktrees/` (any lane's `<repo>`): when this session's kickoff
   contains a valid `rotated-at=` marker (unattended), remove without asking only worktrees `<repo>/.pi/worktrees/<epic-id>.*` and
   branches `pi/wf/<epic-id>.*`, in the main repo and each lane repo. Leave any other `.pi/worktrees/` entry in place and
   report it once in an epic note. Otherwise (interactive start) ask the user once whether another session is still running a
   wave for this epic. Yes → stop. No → remove them and their `pi/wf/*` branches (a crash left them).
2. **Set-aside list:** rebuild it from notes — tickets whose notes contain `stuck:`, `edits submodule` or `edits external repo <name>; no lane` stay set aside
   and are not noted again. A `no lane` ticket whose lane note has since appeared is a normal candidate again.
3. **Landed:** an in-progress ticket whose `wave started: <subject>` note is in `git -C '<repo>' log --format=%s '<BASE>..HEAD'` (the ticket's lane)
   already landed (cherry-picked before the session ran verify) → run `cd '<repo>' && <verify>` first. Pass → `bd close` it and note `landed <id> <short sha> lane=<name>` (main lane: `landed <id> <short sha>`) on the epic.
   An empty verify counts as a pass.
   Fail → do not close; leave it in progress (do not change its status), note `stuck: landed unverified, verify failed: <one-line failure summary>` on the ticket,
   add it to the set-aside list, and report it; never reset.
4. **Everything else in progress** returns to the candidate queue. Coder threads are not journaled, so
   `resumeFromRunId` gains nothing here.
5. **Strong-pass pointer:** per lane, the last valid `orchestrator strong=<sha>` (main lane: without `lane=`; else `... lane=<name>`) note stands; commits it does not cover are counted
   by the trigger at the next wave boundary (step 7).
6. **Run state:** read `orchestrator concurrency=<n>` (the wave `concurrency`; Note values applies). Only when this session's kickoff has a valid
   `rotated-at=` marker (the same run continuing), also read `orchestrator pass-carrying off: <reason>` (pass-carrying stays
   off, for that lane if the note has `lane=`; skip Start step 7's check) and `rotation skipped: prefix too large` (never rotate),
   only when they follow the latest `orchestrator run started at` note. An interactive start has just written that marker, so
   it counts neither note and runs Start step 7's check.
   Sweep round counts, `needs approval:` notes and `sweep unreviewed:` notes need no rebuild: sections 3 and 4 read them from the epic notes.

## 3. Epic-end sweep, then Audit

With no runnable candidates left, run the final deep gate **before** the audit, once per lane (that lane's `<repo>` and `BASE`):

`workflow({ name: "orchestrator_strong_pass", background: false, args: { integrationPath: <repo>, mode: "epic", base: BASE, constraints: CONSTRAINTS } })`. Omit `constraints` when `CONSTRAINTS` is empty.
Each reviewer checks the diff against every rule; a violation is an `important` finding naming the rule id (a fix ticket like any other).
The result's `unknown` lists rule ids no reviewer could check — collect them for **Unchecked rules** in the summary.
A reviewer in `missing` (no verdict after one rerun) adds an `important` finding `<reviewer> produced no verdict`, marked
`noVerdict: true`, to `blocking`, so a sweep with a missing reviewer is not clean. Never file a fix ticket for a `noVerdict`
finding: a reviewer outage is not a coding task.

- Clean (no blocking findings) → proceed to Audit.
- Only `noVerdict` blocking findings → re-run the sweep once (not a new round); if a reviewer is still missing, proceed to Audit,
  note `orchestrator sweep unreviewed: <reviewers> lane=<name>` (main lane: no `lane=`), and report `Sweep unreviewed: <reviewers>` in the summary.
- Other blocking findings → one fix ticket per finding, skipping `noVerdict` ones (critical ones at priority 0 with the same-file `--blocked-by` deps as wave step 9; a lane's tickets get its `repo:<name>` label), run them through steps 1–13 of section 2 as a normal wave loop,
  then re-run the epic sweep. Converge or stop after **two** sweep rounds: when the lane has two `sweep round` notes after the latest run marker, surface the remaining findings to the user
  instead of grinding — they decide fix-vs-accept.

At the start of each sweep round, note `orchestrator sweep round=<n> lane=<name>` (main lane: no `lane=`; `<n>` = that lane's `sweep round` notes after the latest run marker, plus one).

Then, once per lane, `workflow({ name: "orchestrator_audit", background: false, args: { integrationPath: <repo>, base: BASE, tickets: [landed
tickets: { id, title, acceptance, verify }], epic: { id, description, planPath }, lane: { name, tickets: [ids] }, constraints: CONSTRAINTS } })` (omit `constraints` when empty) — tickets = those noted
`landed <id>` on the epic, for that lane's tickets. Pass `lane` for every lane, the main lane included, whenever the epic has lane notes (`name` = `main` for the main lane;
`tickets` = that lane's tickets, landed or not); omit it for a single-repo epic. The epic auditor then judges only that lane's tickets and treats other plan items as out of view, not missing.

- `epic: null`: the auditor produced no verdict — report the epic as unaudited.
- Epic `missing` / `outOfScope` / `contradicted`: report; never auto-fix or reopen. A `contradicted` item naming a rule id is a violated epic rule; one naming a ticket id is drift in that landed ticket's acceptance criteria. Report both as such.
- `unknown` (top-level, rule ids the auditor could not check; all ids when the epic verdict is `null`): **Unchecked rules** = the ids unknown in every lane's sweep and audit `unknown` lists (a rule checked by any lane's sweep or audit counts as checked). Report them; never block on them.

## 4. Summary

The work is already on the working branch. End with:

```
Epic <id> — <N> waves, <M> commits on <branch> since <BASE>

| Commit | Ticket | Title | Reviews | Verification |
|---|---|---|---|---|
| <sha> | <id> | <title> | pass (retries: n; missing: reviewer?) | pass |

Stuck: <id — last failure summary>
Set aside: <id — submodule path / human task / external repo without lane>
Needs approval: <the `needs approval:` epic notes written after the latest `orchestrator run started at` note>
Strong passes: <N> wave passes run, <M> boundaries skipped by the threshold (waves = `wave started:` note groups, minus `orchestrator strong=` notes and the `orchestrator strong failed:` notes after the latest run marker), epic sweep <clean | N blocking fixed | unresolved after 2 rounds>
Epic audit: missing [...], out of scope [...], contradicted [...]
Unchecked rules: <ids> or none
Sweep unreviewed: <reviewers> (from `orchestrator sweep unreviewed:` notes after the latest run marker; only when a sweep reviewer produced no verdict)

Review:  git diff 'origin/<branch>'   (or git log --stat '<BASE>..HEAD'; each commit body carries its review summary)
Undo:    git reset --keep '<BASE>'   (per lane: run in its path with its base)
Sign:    git sign-unpushed   (optional, before you push)
```

The run never pushes. The summary is built from epic notes only. List every **Needs approval** item, or write `none`.

Confirm `git -C '<repo>' worktree list` shows no `.pi/worktrees/` entries and `git -C '<repo>' branch --list 'pi/wf/*'` is empty, in every lane.

## Rules

- **Mid-run guidance:** when the user gives guidance during a run, rewrite it as one rule, append
  `constraint C<n>: <rule> <- "<quote>"` to the epic (next unused `n`; for a correction,
  `constraint C<m> replaces C<n>: ...`), show the rule in your reply, and do not wait for approval. Rebuild `CONSTRAINTS`;
  the rule applies from the next wave. A running wave keeps the rules it started with and is never stopped for it.
- **Never run the `pi` binary** and never tell a subagent to.
- **Children:** subagents load skill-router, guardrails, audit, rtk and pi-permission-system, but no MCP, codemode,
  or web tools. Put everything a coder needs in the ticket text. Deny rules hold in children, and an `ask` is denied
  at once (no prompt): a coder that reports a denied or deferred action is noted as `needs approval:` (HARD-GATE) for **Needs approval**, and the ticket
  text must not depend on ask-tier commands (push, `rm`, `ssh`, cluster writes).
- **Findings severity:** in the fast loop, `critical` and `important` block and trigger exactly one retry (inside
  `wave.js`); whatever survives defers to the strong pass — `suggestion` never blocks and is listed in the commit body.
  In the strong pass, `critical` preempts the wave after the one that carried the pass and `important` becomes a fix ticket.
- **Commit subjects** describe the change, never the process ("address review findings"). The body is the review summary.
- **Never omit `concurrency`** from the wave call (4 on lm-mstruble, 2 on MacStruble), and never pin models inline — tiers come from the host's model map.
