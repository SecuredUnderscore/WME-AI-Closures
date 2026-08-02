# Feasibility study: creating a Major Traffic Event (MTE) from WME

**Date:** 2026-08-02
**Question:** Can the userscript create a new MTE — either via the WME SDK, or via
the pre-SDK internal WME code (`W.model` + `require`d action classes) the way older
scripts did?

**Verdict: No. MTE creation is not possible from the WME client by any path.**
v1 scope = **None** + **Attach-to-existing-MTE** only. "Create MTE" is out.

## Method

Analyzed the captured WME app bundle at
`../WME-Claude-Context/source/app-27e2641d0712c262.js.gz` (2.5 MB, minified) and the
SDK typings `../WME-Claude-Context/typings/index.d.ts`.

## Evidence

**SDK layer** — `MajorTrafficEvents` class exposes only `getAll()` and `getById()`.
No create/add.

**Internal (pre-SDK) layer** — searched the full client bundle:
- MTE mutation **action types present**: only `DELETE_MAJOR_TRAFFIC_EVENT`.
- `create/add/save MajorTrafficEvent` (all casings): **0 occurrences**.
- `DUPLICATE_MTES: "DuplicateMajorTrafficEvents"` is a **feature flag** (account-
  gated), and duplication needs an existing source MTE — not a general create path.
- Data model has two repositories:
  - `majorTrafficEvents` — read model (`getUndeletedMajorTrafficEvents`).
  - `eventsForClosures` — the set the closure UI (`closureCard`) attaches closures
    to (`getUndeletedEventsForClosures`).
  Both are populated from the server; no client action inserts into them.

**Closures, by contrast, ARE createable internally** — the `AddRoadClosure` action
exists and serializes:
```
{ _objectType: ROAD_CLOSURE, action: ADD,
  attributes: { attributions, endDate, eventId, externalProvider,
                externalProviderId, forward, ... } }
```
The closure's `eventId` references an **existing** event. This confirms the
attach-to-existing model and shows the internal path can create closures (a brittle
fallback to the SDK's `RoadClosures.addClosure`), but never an event.

## Conclusion

MTEs originate in Waze's server-side partner tooling (Waze Partner Hub / "Waze for
Cities" CCP), then appear in WME as read-only objects that closures can attach to.
The editor client — SDK or legacy internal — can read, delete, and (behind a flag)
duplicate MTEs, but cannot create one.

**Design impact:** the userscript's "Event step" is `None` or `Attach existing`.
Creating an MTE is explicitly deferred/out-of-scope; if a user needs a brand-new
event, the workflow directs them to create it in the partner portal first, then
attach closures to it here. The only theoretical client-side create-ish path
(flag-gated MTE duplication) is unreliable and not pursued.
