<!-- /autoplan restore point: /home/jaxon/.gstack/projects/SecuredUnderscore-WME-AI-Closures/HEAD-autoplan-restore-20260802-130021.md -->
# Plan: WME AI Closures

A Waze Map Editor userscript that turns a plain-English prompt into reviewed,
applied road/turn closures via the native WME SDK, with an OpenAI model doing the
language-to-operations translation.

## Problem

Placing closures in WME today is manual and slow: select each segment, set
direction, set node-closed flags, set start/end times, optionally attach to an
event, repeat, then save. For a multi-street event (parade, construction, crisis)
this is dozens of repetitive edits. Editors want to describe the event once and
review a proposed set, not click every segment.

## Premises (confirmed at CEO gate 2026-08-02)

Direction chosen: **Harden AI-first.** AI still proposes closures from a prompt (the
core vision), but with the safety guardrails below. Target user: **broad community
editors**. User corrections applied (authoritative over the model reviews):
- **Lock rank is NOT the gate.** Closure access is regional: a user with closure
  permission for a region can close everything there regardless of lock level. The
  correct SDK gate is `Segments.hasPermissions({permission: "EDIT_CLOSURES", segmentId})`,
  not `lockRank`. The models' "rank-blocked" CRITICAL is downgraded accordingly.
- **The user clicks save — never auto-save.** Closures are odd: via the native
  closure card they apply *immediately* on that card's own save button, unlike other
  WME edits which commit via the top-bar save. So we stage closures and let the user
  commit; we never call save automatically. (SDK stage-vs-immediate behavior is a
  must-verify-in-Tampermonkey item — see Eng risks.)

- **P1 (accepted w/ guardrails).** Editors would rather review AI-proposed closures
  than place each by hand — SO LONG AS review is real, not a rubber-stamp.
- **P2 (accepted, must be proven).** A cheap OpenAI model can map free text →
  correct closures **given SDK segment context** — but spatial chaining
  ("between X and Y") is done deterministically (path-find between named endpoints),
  and P2 must clear an accuracy eval before the AI path is trusted. AI handles
  *intent* (which streets, times, event, direction hints); deterministic code
  handles *geometry selection*.
- **P3 (accepted, central).** The review-and-edit surface (Closure Map) is the
  product's safety core, weighted at least as heavily as the AI.
- **P4 (accepted).** Users accept BYOK OpenAI key, sub-cent per run.

## Hard constraint driving the design

MTE creation is **not possible from the WME client by any path** — confirmed by a
feasibility study of the WME app source, not just the SDK
(see `docs/feasibility-mte-creation.md`). The SDK `MajorTrafficEvents` is read-only,
AND the pre-SDK internal code has no create action either (only
`DELETE_MAJOR_TRAFFIC_EVENT`; `DUPLICATE_MTES` is an account-gated feature flag that
clones an existing event). MTEs originate server-side in Waze's partner portal.

So the "Event" step is one of two modes:
- **None** — closures with `trafficEventId: null` (standalone closures).
- **Attach to existing MTE** — pick from `MajorTrafficEvents.getAll()` /
  `eventsForClosures`; pass its id into every closure.
- **Create new MTE** — **investigated and ruled out.** No SDK method, no internal
  action, no client endpoint. If a user needs a new event, the workflow directs them
  to create it in the partner portal first, then attach here. **v1 = None + Attach.**

## Architecture (single Tampermonkey file: `script.js`)

```
==UserScript== header (grants: GM_setValue/GM_getValue/GM_xmlhttpRequest, @match editor URLs)
        │
        ▼
Bootstrap:  await window.SDK_INITIALIZED → sdk = getWmeSdk({scriptId, scriptName})
        │
        ├── UI layer ──────────────────────────────────────────────
        │     • Prompt panel (sdk.Sidebar tab or floating panel)
        │     • Step controls: [Event mode] [Closure defaults] [Submit mode]
        │     • Closure Map toggle
        │
        ├── AI layer ──────────────────────────────────────────────
        │     • callOpenAI(prompt) → structured RoadRangeIntent[]
        │         (road + two cross streets + direction + local time; never segment ids)
        │     • buildContext(): gather loaded segment graph, aliases, endpoints,
        │         direction flags, lengths, and EDIT_CLOSURES permissions
        │     • deterministic resolver: exact normalized road/intersection matching +
        │         map-center-anchored connected corridor path; refuse nearby ambiguity
        │         or partial scope
        │
        ├── Proposal model ────────────────────────────────────────
        │     ClosureProposal = { kind: 'road'|'turn', segmentId|turnId,
        │        isForward, fromNodeClosed, isPermanent, startLocal, endLocal,
        │        startDate, endDate (derived WME wall-clock ms carriers),
        │        description, eventMode, confidence }
        │
        ├── Closure Map mode ──────────────────────────────────────
        │     • Isolate INTERACTIVITY, not visibility: dim base network / one-way
        │       arrows / existing closures to ~40% and make them non-clickable;
        │       proposals are the only interactive features (Map.addLayer overlay).
        │       Never hide the context needed to judge correctness.
        │     • At-rest per proposal (no click needed): direction arrow along the
        │       segment, stop-cap on the closed node, existing-closure hatch, and a
        │       connectivity-impact sentence on select. See "Closure Map visual spec".
        │     • Spatial editing: click the arrow to flip direction, click the cap to
        │       move the closed node, drag the open end to extend (snap via
        │       getConnectedSegments). Re-prompt reserved for ambiguous intent.
        │
        └── Apply layer (user always commits — never auto-save) ────
              • Stage approved proposals: RoadClosures.addClosure(...) /
                TurnClosures.addClosure(...) into the edit session, one undo checkpoint
              • Hand off to the user to review + click save (WME's own save / closure
                card). Script NEVER calls Editing.save() itself.
              • Partial-batch not yet committed → Editing.undo() rollback + re-read
                state to prove rollback. (SDK stage-vs-immediate: verify in Tampermonkey.)
```

## The three steps, each customizable

1. **Event step** — dropdown: `None` / `Attach existing MTE`. (Create deferred.)
   When Attach, list `getAll()` events by name/date; chosen id flows into every
   closure. User can change mode without re-running the AI.
2. **Place closures** — the AI produces proposals; user edits them on the Closure
   Map. Per-closure editable: direction (isForward), two-way (two proposals or a
   both-directions flag → two addClosure calls), node closed (fromNodeClosed),
   permanent flag, start/end. Add/remove proposals by hand.
3. **Submit step** — **the user always clicks save; the script never auto-saves.**
   We stage the approved closures (add them via the SDK into the edit session) and
   hand off: the user reviews on WME's normal surface and commits. Because closures
   can apply immediately on the closure card's own save (WME quirk), the exact
   stage-vs-immediate behavior of the SDK `addClosure` must be verified in
   Tampermonkey; the apply layer is designed so nothing commits without an explicit
   user save, and a single edit-stack checkpoint enables `Editing.undo()` rollback
   of a partial batch that hasn't been committed.

## Guardrails (added in CEO review — hardened AI-first)

The AI proposes; these guardrails make the human review real, not a rubber-stamp:
- **Permission gate.** Before proposing/applying, filter each segment through
  `Segments.hasPermissions({permission: "EDIT_CLOSURES", segmentId})`. Segments the
  user can't close are shown as blocked with a reason, never silently applied.
- **Deterministic geometry.** "Between X and Y" resolves via named-endpoint snapping +
  path-finding anchored to the current map center, not by trusting the model with raw
  coordinates. This disambiguates repeated road/cross-street names in a large loaded
  area; similarly plausible nearby paths are refused. The AI selects intent; code
  selects segments.
- **No bulk approve on semantics.** Direction (`isForward`) and node-closed
  (`fromNodeClosed`) require explicit per-closure confirmation — the two fields the
  plan itself flags as "easy to get backwards."
- **Reroute preview.** Before commit, show plain-English consequence per closure
  ("NB Main St closed from node A; through-traffic must reroute"), generated from SDK
  geometry, not the model.
- **Overlap/conflict + scope guards.** Detect closures overlapping existing ones;
  flag unusually large geographic/temporal scope; refuse silent viewport truncation
  (if "1st to 10th" extends past the loaded area, say so — never apply a subset).
- **Audit record.** Per event, persist: prompt, supplied context, model+prompt
  version, proposals, warnings shown, manual edits, final applied set, save result.
- **Accuracy eval gate.** A fixed prompt→expected-closures eval must pass a bar
  (target ≥90% segment-set + direction exact-match) before the AI path is trusted;
  below-bar proposals force manual direction entry.
- **Automation etiquette.** Rate-limit apply to human-plausible speed; confirm Waze's
  mass-edit/automation norms for the target region before shipping.
- **`confidence` is not authorization.** The model's confidence may inform UI ordering
  but never gates whether a closure is allowed to apply.

## AI portion

- **Model recommendation: `gpt-4.1-mini`** as default (strong structured-output /
  function-calling, cheap), with **`gpt-4.1-nano`** as an ultra-cheap fallback.
  A run is ~3–8K input tokens (system + nearby-segment context) and ~0.5–1.5K
  output tokens → well under one cent per workflow, satisfying the "few cents max"
  budget with headroom. Model is user-overridable in settings.
- **Structured outputs**: use OpenAI JSON-schema/function-calling so the model
  returns a validated `ClosureProposal[]`, never free text. Reject/repair on schema
  violation.
- **Grounding**: the model has no segment-id authority. It parses named road ranges
  and local times only. Deterministic code resolves each range through loaded segment
  topology between two named cross streets, checks permissions, and refuses missing,
  disconnected, similarly-short, or incomplete paths.
- **Re-prompt**: selecting a proposal and asking for a fix sends that proposal plus
  the whole event's proposals as context, so edits stay consistent.
- **Key handling**: user-supplied key; persisted via `GM_setValue` only with explicit
  consent + a "your userscript manager stores this accessibly" warning (plaintext at
  rest is unavoidable; local encryption is theater). Requests via `GM_xmlhttpRequest`
  to bypass page CSP. Never logged, never in the audit record, never committed.
  Map data is not sent to the model. Every deterministic result is re-validated against
  the loaded segment allowlist immediately before review and again before apply.

## Out of scope (v1)

- Creating a new MTE via SDK (not supported) or via internal backdoors.
- Bulk import from spreadsheets/GeoJSON.
- Multi-user collaboration / server component.
- Automatic segment discovery beyond the current viewport.

## What already exists to lean on

- Native WME SDK v2 (closures, editing, map, segments, turns) — no custom data layer.
- Author's prior WME scripts (`WME-ClosureSort`, `WMECanadaWebcams`) as reference for
  SDK bootstrap and sidebar UI patterns.

## Key risks / edge cases (seed for eng review)

- SaveMode not EDITING → `save()` throws; must detect and message the user.
- Segment ids change/disappear between AI call and apply (map edited/reloaded).
- Closure time semantics: WME stores local wall-clock strings for the closure
  location. Although the SDK accepts millisecond numbers, it formats them through
  `moment.utc(ms)`; encode strict local components with `Date.UTC(...)`. Do not parse
  local strings through browser `Date`, and do not convert them to absolute instants.
- Two-way closure = two directional closures; node-closed semantics depend on
  isForward. Easy to get backwards.
- Turn closures need a valid `turnId` from `Turns.*`; invalid turn → InvalidStateError.
- OpenAI latency/failure/rate-limit; partial apply then failure → undo path.
- WME SDK version drift breaking method signatures.

## Test plan (seed)

- Unit: prompt→proposal schema validation; strict local-time parsing and WME
  millisecond encoding;
  two-way/node-closed direction mapping.
- Integration (manual in WME): None mode single road closure; Attach-MTE mode;
  turn closure; re-prompt extend; submit in EDITING vs SUGGESTING; failure→undo.
- AI evals: a fixed set of prompts + expected proposal shapes, run against the
  cheap model to catch regressions and confirm cost per run.

---

# CEO REVIEW (autoplan Phase 1)

Mode: SELECTIVE EXPANSION. Dual voices: Codex (strategy) + independent Claude
subagent (no shared context). They converged strongly and independently.

## CEO dual voices — consensus table

```
  Dimension                            Codex   Subagent  Consensus
  ──────────────────────────────────── ─────── ───────── ─────────
  1. Premises valid?                    No      No        DISAGREE w/ plan (P2 unproven)
  2. Right problem / trust model?       No      No        CONFIRMED: inverted
  3. Real user defined?                 No      No        CONFIRMED: undefined + rank-blocked
  4. Alternatives explored?             No      No        CONFIRMED: deterministic path skipped
  5. 6-month trajectory sound?          No      No        CONFIRMED: ToS + institutional gaps
  6. Safety / accountability covered?   No      No        CONFIRMED: no safety case, no audit
```

## Critical findings (both voices)

1. **Trust model inverted (CRITICAL).** "AI proposes 30 closures, human approves"
   invites rubber-stamping of a safety-critical artifact. A single reversed
   `isForward`/`fromNodeClosed` misroutes live (possibly emergency) traffic. Safer
   division: human sets scope → deterministic code builds operations → AI is the
   skeptical reviewer/parser, not first author. Model `confidence` is not evidence
   and must not gate authorization.
2. **User undefined + permission-blocked (CRITICAL).** Volunteer editors vs paid
   "Waze for Cities" partners are incompatible markets. Segments carry `lockRank`
   and `hasSegmentPermission` (verified in typings) — a typical editor cannot close
   many arterials on a parade route. `buildContext` never gathers/respects
   permissions, so the AI proposes closures the user cannot legally apply.
3. **P2 is make-or-break and unproven (HIGH).** "Cheap model reliably maps free text
   → correct segment ids/direction given context" is the load-bearing premise,
   stated as fact. Spatial chaining ("between 1st and 3rd" → ordered segment run
   with correct direction) is exactly where cheap models are weak. No eval baseline.
4. **Deterministic alternative dismissed without analysis (HIGH).** A multi-select +
   closure-template tool delivers most of the repetition savings with none of the AI
   risk (no key, no latency, no ToS question). The plan reached for the LLM before
   proving it beats a good selection UI.
5. **6-month regret / ToS (HIGH).** Waze's stance on scripted mass-editing is unfiled
   and existential (ban risk). SDK drift has no feature-detection. Partial-apply on
   rate-limit leaves an inconsistent closure set.
6. **No safety case / no audit trail (HIGH, Codex).** Missing: overlap/conflict
   detection, "which movements remain possible" preview, large-scope flagging,
   re-fetch-before-apply, staged-not-auto-save, and a reconstructable record of
   request → context → model/prompt version → warnings → edits → approver → result.

## Decision Audit Trail

| # | Phase | Decision | Classification | Principle | Rationale |
|---|-------|----------|----------------|-----------|-----------|
| 1 | CEO | Run both dual voices | Mechanical | P6 | Always run available voices |
| 2 | CEO | Mode = SELECTIVE EXPANSION | Mechanical | autoplan default | Greenfield-ish plan, hold+cherry-pick |
| 3 | CEO | Trust-model reframe (AI-as-reviewer) | USER CHALLENGE | — | RESOLVED at gate: Harden AI-first — keep AI proposing, add guardrails |
| 4 | CEO | Deterministic-first vs AI-first | USER CHALLENGE | — | RESOLVED at gate: AI-first kept; geometry chaining done deterministically |
| 5 | CEO | Define user + permission handling | Premise | — | RESOLVED at gate: broad community editors; gate = EDIT_CLOSURES (not lock rank) |
| 6 | CEO | Save model | Premise | P5 explicit | RESOLVED at gate: user always clicks save; never auto-save (closures apply immediately on card) |
| 7 | CEO | Rank-blocked finding | Mechanical | user domain fact | Downgraded: regional closure access overrides lock level |

---

# DESIGN REVIEW (autoplan Phase 2)

Dual voices (Codex + independent Claude subagent) converged tightly. All findings
are structural (missing states / hierarchy / spatial editing) → auto-applied per P5+P1.

## Design consensus table

```
  Dimension                            Codex   Subagent  Consensus
  ──────────────────────────────────── ─────── ───────── ─────────
  1. Info hierarchy (direction at rest) Crit    Crit      CONFIRMED
  2. Isolate interactivity not layers   Crit    High      CONFIRMED
  3. Interaction states designed?       High    Crit      CONFIRMED: missing
  4. Spatial editing (not form fields)  Crit    High      CONFIRMED
  5. Save contract self-consistent?     Crit    Crit      CONFIRMED: was contradictory (fixed)
  6. Review-completion gate?            High    High      CONFIRMED: needs state machine
```

## Closure Map visual spec (auto-applied)

**At-rest per proposal (visible without clicking):**
- Direction: large chevron arrow drawn *along* the segment in the closed travel
  direction; two-way = double-headed. Legible at map zoom.
- Closed node: solid stop-cap dot on the closed end, hollow ring on the open end —
  "which end" is a shape, not a boolean.
- Existing closures: always rendered in a distinct blue hatch beneath proposals;
  overlaps highlighted directly on the map, not buried in a list.
- Connectivity impact (on select): deterministic effect — blocked travel direction,
  affected approaches/turns, remaining possible movements, apparent network cut.
  Named "Connectivity impact", NOT "reroute preview" (geometry can't predict Waze
  routing). Pinned to the selected proposal.

**Color language (one scheme, stated so it isn't ad-hoc):**
red = will-close · grey+lock glyph = blocked (no EDIT_CLOSURES) · amber = needs
clarification · blue hatch = pre-existing closure.

**Isolation:** dim context layers to ~40% + non-clickable; proposals are the only
interactive features. A single "focus" toggle can hide context, default OFF.

**Interaction states (all designed, not just logic branches):**
- Loading: skeleton list + "Analyzing N segments…", cancelable; map dims, stays visible.
- Empty: distinguish "no closures needed" / "no matching roads" / "outside loaded
  area" / "all outside your permission" — a blank map ≠ a failure.
- Error / rate-limit: preserve prompt + manual edits; retry without silently changing
  context or model.
- Partial-apply: blocking modal listing applied/failed per closure, primary "Undo all
  N"; never leave a half-applied set on the normal map. Re-read state to prove undo.
- Permission-blocked: desaturated grey + lock glyph, non-interactive, grouped under
  "Can't close (N)" — visible for trust, never staged; flag the resulting route gap.
- Needs-clarification: amber "Needs your input (N)" bucket pinned to the top and to
  the map area; cannot be approved until resolved. Ambiguity never becomes a guess.

**Spatial editing gestures:** click arrow → flip direction (animates on segment);
click stop-cap → move closed node; drag open end → extend via getConnectedSegments
snap. Two-way = one atomic review item producing two operations internally (never two
independently-editable proposals).

**Re-prompt split:** "Revise this closure only" (attributes only) vs "Revise
route/scope" (may add/remove proposals). Show the context package before sending and a
map+list diff after; manual edits preserved; nothing changes until the reviewer
accepts each diff.

**Review-completion state machine (gates save):**
`Unreviewed → Semantics confirmed → Conflict checked → Ready`. Save/stage is disabled
until every non-blocked proposal is Ready and there are no unresolved gaps, blocked
segments, stale data, or ambiguities. Direction confirmation = clicking the on-map
arrow (the direction you actually see), not a detached checkbox. Live "N of M
confirmed" counter. Auto-flag "looks off" (closed direction opposes the segment's
one-way flag, or overlaps an existing closure) and force those open individually so
confirmation isn't uniform muscle memory. Connectivity-impact sentences are the final
screen before commit.

## Decision Audit Trail (Design)

| # | Phase | Decision | Classification | Principle | Rationale |
|---|-------|----------|----------------|-----------|-----------|
| 8 | Design | Isolate interactivity, keep context visible | Mechanical | P5 | Both voices; anti-rubber-stamp |
| 9 | Design | At-rest direction+node hierarchy on map | Mechanical | P1 | Both voices; core safety surface |
| 10 | Design | Spatial editing gestures over form fields | Mechanical | P5 | Both voices; prevents backwards direction |
| 11 | Design | Design all 6 interaction states | Mechanical | P1 | Completeness; both voices |
| 12 | Design | Review-completion state machine gates save | Mechanical | P1 | Both voices; forces real review |
| 13 | Design | Rename reroute→connectivity impact | Mechanical | P5 explicit | Codex; geometry ≠ Waze routing |
| 14 | Design | Fix Editing.save() contradiction | Mechanical | correctness | Both voices caught it |

---

# ENG REVIEW (autoplan Phase 3)

Dual voices (Codex + independent Claude subagent) — both SDK-verified against the
typings. They converged almost identically, including the exact safe-apply algorithm.

## Eng consensus table

```
  Dimension                            Codex   Subagent  Consensus
  ──────────────────────────────────── ─────── ───────── ─────────
  1. Batch apply atomic?                Crit    Crit      CONFIRMED: not atomic
  2. Timezone correct?                  Crit    Crit      CONFIRMED: impossible as designed
  3. Pathfinding tractable?             High    High      CONFIRMED: hand-waved
  4. Turn authorization gated?          High    High      CONFIRMED: no SDK gate
  5. Key + prompt injection?            High    High      CONFIRMED: understated
  6. Testable (monolith)?               Med     Med       CONFIRMED: needs module+bundle
```

## Findings + auto-applied fixes

### 1. CRITICAL — Batch apply is not atomic (auto-applied)
No transaction primitive. `Editing.undo()` = last action only; `undoAll()` = destroys
the user's unrelated unsaved edits. **Safe apply algorithm (both voices, identical):**
```
preflight: SaveMode == EDITING; re-fetch every seg/turn id; re-run EDIT_CLOSURES perms
B = Editing.getUnsavedChangesCount()
for each approved closure (serial, under a blocking modal):
    try addClosure(...); assert count moved and the closure now exists
    on throw (incl. mutation-then-throw):
        while getUnsavedChangesCount() > B: Editing.undo(); assert count strictly decreases
        assert every batch closure is gone
        if count != B (some closure committed immediately & isn't on the stack):
            HARD STOP → blocking "manual cleanup required" modal enumerating residual closures
NEVER call undoAll().
Ship batch apply ONLY after Tampermonkey confirms addClosure is staged (not immediate).
If addClosure commits immediately, rollback is impossible → disable batch apply.
```
Note: a two-way closure = two `addClosure` calls = two undo entries; the count math
must account for that.

### 2. CORRECTED — WME uses location-local wall-clock values
The original review inferred that `addClosure` milliseconds represented absolute UTC
instants. Inspection of the current SDK implementation disproved that: it converts the
number with `moment.utc(ms).format("YYYY-MM-DD HH:mm")`, while WME closure models store
that timezone-free string as local time at the closure location. WME Advanced Closures
uses a browser-offset subtraction to produce the same representation.

Use a stricter, browser-timezone-independent implementation: accept
`YYYY-MM-DD HH:mm`, validate its numeric components, and encode them with
`Date.UTC(year, month - 1, day, hour, minute)`. The model returns local wall-clock
strings, the review UI labels them as local at the closure, and only the apply adapter
produces the SDK millisecond carrier. No timezone API or IANA-zone subsystem is needed
for normal WME closure-form behavior.

### 3. HIGH — "Between X and Y" pathfinding (auto-applied, sized as multi-day)
`getConnectedSegments` = immediate neighbors only, no path solver. Real algorithm:
resolve X and Y to **node ids** by intersecting the two cross-street name sets at a
junction; BFS/Dijkstra over `getConnectedSegments` constrained to the corridor street
identity; track direction with `getReversedSegments` to keep `isForward` consistent;
rank paths by length + heading continuity + name consistency. **Refuse** (require manual
map selection) when: endpoints non-unique, competing paths close, a fork changes street
identity, or the graph reaches the loaded-viewport boundary. Never auto-close a subset.

### 4. HIGH — Turn-closure authorization has no gate (auto-applied: turns OFF in v1)
`EDIT_CLOSURES` is a `SegmentPermission`; there is no turn equivalent. `hasPermissions`
also THROWS `DataModelNotFoundError` for unloaded segments — wrap in try/catch, treat
"not loaded" as a distinct "can't verify" (not "allowed"). Decision: **disable turn
closures in v1** until Tampermonkey testing establishes the authorization rule. If later
enabled, require `EDIT_CLOSURES` on both constituent segments, re-fetch the turn via
`Turns.getTurnsFromSegment` immediately before apply, and treat `addClosure`'s
`InvalidStateError` as authoritative (expected, not exceptional).

### 5. HIGH — Key storage + prompt injection (auto-applied)
`GM_setValue` is recoverable plaintext; local encryption is theater. Persist the key
only with explicit user consent + a clear "your userscript manager stores this
accessibly" warning; keep it out of all logs and the audit record. **Prompt injection:**
street/segment names are editor-editable free text. Serialize map context as a
length-limited untrusted **JSON data array** (`{id, name}`), never interpolated into
prompt prose; tell the model names are data. Post-validate EVERY returned id against the
supplied allowlist + EDIT_CLOSURES perms + deterministic geometry + schema. Structured
output is not an injection defense. Model authority stays small because deterministic
code selects geometry.

### 6. MEDIUM — Monolith blocks testing (DECISION → final gate)
Pure risky logic (WME local time, pathfind, direction/node mapping, schema, rollback-state) can't be
unit-tested when entangled with DOM/GM/SDK. Both voices recommend: author pure ES
modules in `src/`, isolate WME/GM/OpenAI behind adapters, bundle with esbuild into the
single Tampermonkey file, test with Vitest. This changes the "no build step" ground rule
in CLAUDE.md → surfaced as a User Challenge at the final gate.

## Decision Audit Trail (Eng)

| # | Phase | Decision | Classification | Principle | Rationale |
|---|-------|----------|----------------|-----------|-----------|
| 15 | Eng | Simulated-atomic apply (count-to-base undo) | Mechanical | P1 correctness | Both voices, identical algorithm |
| 16 | Eng | Local wall-clock strings encoded with `Date.UTC(...)` | Corrected | SDK implementation | Supersedes the earlier absolute-instant assumption |
| 17 | Eng | Pathfinding graph + refusal cases | Mechanical | P1 | Both voices; sized multi-day |
| 18 | Eng | Disable turn closures in v1 | Mechanical | P1 safety | Both voices; no verified gate |
| 19 | Eng | JSON-isolated context + id allowlist validation | Mechanical | P1 security | Both voices; injection defense |
| 20 | Eng | Key persist only w/ consent, never logged | Mechanical | P5 | Both voices |
| 21 | Eng | Build step (esbuild) vs no-build ground rule | USER CHALLENGE | — | RESOLVED at gate: no build; in-file Pure namespace + Node-loadable for Vitest |

---

# CROSS-PHASE THEMES + REVIEW COMPLETE

Concerns that surfaced independently in 2+ phases (high-confidence signal):

- **"Make review real, not a rubber-stamp"** — CEO (trust model inverted), Design
  (at-rest hierarchy, force eyes on direction, state machine gates save), Eng
  (validate every returned id). This is the product's spine.
- **Deterministic over model for safety-critical geometry** — CEO (deterministic
  alternative), Design (spatial editing, no model round-trip to fix direction), Eng
  (deterministic pathfinding; model authority stays small). The AI does *intent*;
  code does *geometry*.
- **"Verify in Tampermonkey before it's real"** — spans Design + Eng: `addClosure`
  stage-vs-immediate (blocks the whole apply/rollback design) and turn-closure
  authorization (turns OFF in v1 until proven).

## Review scores
- CEO: SELECTIVE EXPANSION. Trust model reframed (hardened AI-first, user-confirmed).
  Dual voices CONFIRMED 6/6.
- Design: 6/6 confirmed, all structural → visual spec + 6 interaction states applied.
- Eng: 6/6 reviewed; atomicity remains CRITICAL. The timezone finding was later
  corrected after inspecting the SDK implementation.
- DX: skipped (no developer-facing surface).

## Deferred to TODOS
- Create-MTE via partner portal companion (out of client scope — feasibility-ruled-out).
- Turn closures (v1 OFF; enable after authorization rule verified in WME).
- Bulk CSV/GeoJSON import; multi-user; discovery beyond viewport.
- Competitive analysis vs existing WME closure scripts (thin-moat check).

## Final gate resolution (2026-08-02)
- **Build step: RESOLVED → no build, single file (user's ground rule stands).**
  Testability without a build: keep all pure logic (WME local time, pathfind, directionMap,
  proposalSchema, applyState) in a dependency-free namespace (e.g. `const Pure = {…}`)
  with zero WME/DOM/GM references; guard the userscript bootstrap so Node can load the
  same `script.js` and unit-test `Pure` directly (e.g. `if (typeof module!=='undefined')
  module.exports = Pure;` behind a not-in-browser check). Vitest/Node runs against the
  one shipped file — no bundler, still testable. Coverage on the risky math is the
  priority even without CI infra.
- **Plan APPROVED and committed as the reviewed baseline.**
