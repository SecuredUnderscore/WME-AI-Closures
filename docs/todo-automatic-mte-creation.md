# TODO: Automatic MTE Creation

**Status:** Open investigation. Previously ruled out (see
[`feasibility-mte-creation.md`](./feasibility-mte-creation.md)) as impossible via the
supported client paths — but "impossible via the SDK" is not the same as "impossible,"
and this feature stays on the roadmap as a research problem, not a closed door.
**Owner concept:** the "Generate MTE" button in the sidebar's MTE stage (stage 2),
which is currently a **disabled placeholder**.

## Goal

Let the user create a brand-new Major Traffic Event from the sidebar (name, category,
dates, area) so closures can attach to a freshly-made event instead of only an existing
one. Today the only supported options are **None** and **attach-to-existing-MTE**.

## What we already proved (the honest baseline)

From the bundle + typings analysis in `feasibility-mte-creation.md`:

- **SDK layer:** `MajorTrafficEvents` exposes only `getAll()` / `getById()`. No create.
- **Internal (pre-SDK) layer:** the client bundle has **no** `create/add/save
  MajorTrafficEvent` action of any casing. The only MTE mutation action present is
  `DELETE_MAJOR_TRAFFIC_EVENT`.
- MTEs are populated **from the server** into two read repositories
  (`majorTrafficEvents`, `eventsForClosures`); no client action inserts into them.
- `DUPLICATE_MTES` exists only as an **account-gated feature flag** and needs an
  existing source MTE.

Conclusion at the time: MTEs originate in Waze's server-side partner tooling (Waze
Partner Hub / "Waze for Cities" CCP) and appear in WME as read-only objects.

**None of that is being retracted.** It means the WME *editor client* has no built-in
create path. The avenues below deliberately look *outside* that client boundary.

## Avenues to investigate (ranked by promise, each with the kill-criterion)

### 1. The Waze Partner Hub / CCP server API directly
MTEs are created there today by humans. If that flow is HTTP-driven, the create call is
a server endpoint we could hit directly.
- **Investigate:** capture the network traffic when a real MTE is created in Partner
  Hub (DevTools → Network). Identify the endpoint, auth (cookie/OAuth/partner token),
  and payload schema.
- **Kill criterion:** auth requires a partner credential the editor session does not
  have, or the endpoint is not reachable from the WME origin (CORS / different host).
- **Risk:** high — unofficial API use, ToS questions, auth likely not present in a
  normal editor session. Document before building.

### 2. The `DUPLICATE_MTES` flag path
Duplication is a *client* action that already exists (behind the flag) and produces a
new MTE from an existing one.
- **Investigate:** is the flag enabled for this account? What action does the client
  dispatch on duplicate, and can we drive it via `W`/`require` with a source MTE +
  overridden attributes (dates, area, name)?
- **Kill criterion:** flag not grantable to normal editors, or duplication still routes
  to a server endpoint we can't reach; also useless when the user has no source MTE.
- **Risk:** medium — uses a real (if gated) code path, but flag-gated and needs a seed.

### 3. Reverse-engineer / synthesize a create action against `W.model`
Older scripts mutated `W.model` via `require`d action classes. `AddRoadClosure` exists
and serializes cleanly; there is no `AddMajorTrafficEvent`.
- **Investigate:** can a well-formed "add MTE" action be constructed by analogy and
  dispatched, and does the server accept it on save? (The absence of the action type in
  the bundle strongly suggests no — the server likely rejects an event insert from the
  editor.)
- **Kill criterion:** no server-accepted action type exists — save is rejected. This is
  the most likely dead end and matches the original feasibility finding.
- **Risk:** high and brittle; internal-only; breaks on WME updates.

### 4. Browser automation of Partner Hub outside the SDK
Drive the real Partner Hub UI (separate tab/window) to create the MTE, then read it
back into WME via the existing `getAll()` refresh once the server propagates it.
- **Investigate:** feasibility of a userscript reaching across origins; more realistically
  a companion tool/extension, not part of this Tampermonkey script.
- **Kill criterion:** cross-origin automation not possible from a userscript; would
  require a separate extension/app — out of scope for a single-file userscript.
- **Risk:** architecture change (no longer one self-contained file). Park unless 1–3 all
  fail and the feature is still wanted.

## Constraints that any solution must respect

- **Single-file userscript.** The deliverable stays one Tampermonkey file unless we
  explicitly decide otherwise (avenue 4 would break this — flag it loudly if pursued).
- **No hardcoded secrets / partner tokens.** Any auth must be user-supplied at runtime,
  same policy as the OpenAI key.
- **Read-back must work.** Whatever creates the MTE, the editor still learns about it
  only via server → `getAll()`. Note the MTE lazy-load quirk (memory
  `mte-lazy-load-no-sdk-trigger`): `getAll()` reads empty until WME's native Events tab
  fetches MTEs; there is no SDK way to force that fetch. A created MTE may not appear
  until the native tab loads it.

## Interim behavior (what ships now)

- The **Generate MTE** button exists in the MTE stage but is **disabled** with a
  "coming soon" affordance.
- The MTE dropdown offers **None** (first, default-unselected) and existing MTEs — the
  same population the native closure card uses.
- Apply never creates an event; it only attaches to an existing `trafficEventId` or
  `null`.

## Next concrete step

Capture the Partner Hub "create MTE" network call (avenue 1) and record the endpoint +
auth + payload here. That single capture decides whether avenue 1 is viable and informs
whether avenues 2–4 are worth the risk.
