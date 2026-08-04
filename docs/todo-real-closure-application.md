# TODO: Real Closure Application

**Status:** Not implemented. This is one of the two headline features still to build.
**Owner concept:** the "Apply" stage in the sidebar (stage 4).

## Goal

Take the proposals the user has reviewed and approved in Closure Map mode and write
them to the WME data model as real closures, then let the user save. Today the Apply
stage only shows a count summary; its Apply button is rendered **disabled ("coming
soon")** until this feature lands.

Scope of v1 apply: **road closures only.** Turn closures and MTE generation are out of
scope for the first cut (see blockers below and
[`todo-automatic-mte-creation.md`](./todo-automatic-mte-creation.md)).

## The SDK surface we will call

Verified against `../WME-Claude-Context/typings/index.d.ts`.

`sdk.DataModel.RoadClosures.addClosure(args)` → returns the created `RoadClosure`.
Argument shape (all required unless noted):

| field            | type             | notes                                                                 |
| ---------------- | ---------------- | --------------------------------------------------------------------- |
| `segmentId`      | `number`         | the segment the closure sits on                                       |
| `isForward`      | `boolean`        | closure direction: `true` = A→B, `false` = B→A                        |
| `fromNodeClosed` | `boolean`        | whether the starting node (per `isForward`) is closed                 |
| `startDate`      | `number` (ms)    | **wall-clock carrier**, not an instant — see date rule below          |
| `endDate`        | `number` (ms)    | same wall-clock rule                                                   |
| `isPermanent`    | `boolean`        | `true` = ignore traffic auto-finish, run to `endDate`                 |
| `description`    | `string`         | closure description                                                    |
| `trafficEventId` | `string \| null` | existing MTE id, or `null` for a standalone closure                   |

Throws `DataModelNotFoundError` if the segment (or a provided `trafficEventId`) is not
in the loaded data model.

### Date rule (already solved in `Pure`)

The SDK formats `startDate`/`endDate` with `moment.utc(ms)`. Treat the number as a
timezone-free wall-clock field carrier: parse the strict `YYYY-MM-DD HH:mm` proposal
fields and encode with `Date.UTC(...)`. Never `new Date(string)` and never an IANA
timezone API. `Pure.parseLocalDateTime` / `Pure.formatLocalDateTime` already do this;
apply must reuse them, not reinvent the conversion.

### Mapping a proposal → addClosure args

Each validated proposal already carries the directional fields the map preview uses
(`segmentId`, `direction`/`isForward`, node-closed model via `Pure.nodes.model`, start
/end local strings, description, `eventId`). The apply routine converts one proposal to
one `addClosure` call. Node-closed state comes from the same node model the previewer
renders, including any `nodeClosedOverrides` the user toggled — apply must read the
**current, user-edited** state, not the raw model output.

## Preconditions to check before applying

1. **Save mode.** `sdk.Editing.getCurrentSaveMode()` must be `"EDITING"` (or at least
   not `"DISALLOWED"`/`"SUGGESTING"`). Refuse to apply otherwise with a clear message.
2. **Permissions.** Every target segment must still pass
   `sdk.DataModel.Segments.hasPermissions({ permission: "EDIT_CLOSURES", segmentId })`.
   Re-check at apply time — the viewport/model may have changed since generation.
3. **Segments still loaded.** A segment can unload if the user panned away; a missing
   segment throws. Guard and report which proposals were skipped.

## The open blocker that shapes the whole design

**`RoadClosures.addClosure` stage-vs-immediate is UNVERIFIED** (see memory
`impl-blockers-verify-in-wme`). We do not yet know whether it:

- **(A) stages** into the edit session — committed on `Editing.save()`, undoable via
  `Editing.undo()` — which enables a clean "apply all → user reviews → save or roll
  back" batch flow; or
- **(B) applies immediately** server-side (the native closure card commits on its own
  save button), in which case **batch rollback is impossible** and we must instead
  apply one-at-a-time with per-item confirmation, or disable batch apply entirely.

**This must be verified live in Tampermonkey before any apply code is trusted.** Test:
add one closure via the SDK, observe whether it appears immediately server-side and
whether `Editing.undo()` removes it. The answer decides the entire apply UX:

- If (A): Apply writes all approved proposals, shows "N staged — review then Save",
  Save calls `Editing.save()`, and a Discard calls `Editing.undo()` per item.
- If (B): Apply is a deliberate, possibly per-item, irreversible action with a strong
  confirm; no batch rollback promise.

## Proposed apply flow (assuming staged, path A)

1. Validate preconditions (save mode, per-segment permission, segment loaded).
2. For each approved proposal, build args and call `addClosure`; collect
   `{ proposal, closureId }` on success and `{ proposal, error }` on failure.
3. Update the Apply-stage progress bar as `applied / total`.
4. Surface a result summary: applied, skipped (with reason), failed (with reason).
5. Leave the actual `Editing.save()` to the user (the existing Submit concept) or add a
   Save button — decide once stage-vs-immediate is known.
6. On any failure mid-batch, do **not** silently continue as if clean; report partials.

## Out of scope for this feature (tracked elsewhere)

- **Turn closures.** `EDIT_CLOSURES` is a *segment* permission; the SDK exposes **no
  turn-closure permission**. Turn authorization must be established live in WME before
  `TurnClosures.addClosure` is wired. OFF in v1.
- **MTE creation / attach-new-event.** See
  [`todo-automatic-mte-creation.md`](./todo-automatic-mte-creation.md). Apply only ever
  passes an **existing** `trafficEventId` (or `null`).

## Acceptance criteria (when this is "done")

- [ ] Stage-vs-immediate behavior verified live and documented.
- [ ] Apply button enabled only when save mode + permissions allow.
- [ ] Approved road proposals become real closures with correct direction, node-closed
      state, wall-clock dates, description, and `trafficEventId`.
- [ ] Apply progress bar reflects `applied / total`; result summary lists skips/fails.
- [ ] No proposal is applied twice; re-clicking after a partial apply is safe.
