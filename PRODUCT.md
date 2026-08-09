# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary users are Waze Map Editors — volunteer contributors editing the live Waze
map through the Waze Map Editor (WME) in a desktop browser. The tool targets
**public release to WME editors broadly** (e.g. distribution as a userscript), so
it must serve a wide range of editing experience and rank, not a single known
operator. A typical user is mid-task in WME, needs to author one or more road
closures for a real-world event (parade, construction, festival), and wants to
express that intent quickly without hand-building every closure.

Because the audience is broad and closures affect the live map, the tool assumes
varied skill levels: clear onboarding, legible diagnostics when a match fails,
and guardrails matter as much as raw capability.

## Product Purpose

WME AI Closures is a prompt window inside WME. An editor types a plain-English
instruction ("close Main St between 1st and 3rd this weekend for a parade"), an
OpenAI model turns it into a concrete set of proposed closures, and the map flips
into a **Closure Map** mode where only the proposed changes are interactive. The
editor edits and approves the proposals, and the script applies them through the
WME SDK and saves.

Success is: the editor gets from an English description to correct, applied
closures faster and with less manual clicking than authoring each closure by hand
in WME — without ever applying a change they did not review.

## Positioning

The differentiating mechanism is **natural-language intent resolved against the
live WME map graph**: the AI extracts road/cross-street/direction/schedule
intent, and a deterministic resolver matches it to actually-loaded WME segments
(corridor pathfinding between intersections, smart road-name matching, recurring
schedules with exceptions). It is not a generic closure-form filler — it turns a
sentence into a reviewed, map-accurate corridor of closures. A neighboring script
that only scripts the closure form, or a pure chatbot with no map binding, could
not truthfully claim the same intent-to-corridor resolution.

## Operating Context

- Runs entirely in the browser as a **Tampermonkey userscript** injected into
  WME editor pages (`https://*.waze.com/*editor*`), built on the **native WME
  SDK v2**. There is no server component.
- The editor **copies `script.js` into Tampermonkey manually** to install/update;
  there is no build step or bundler.
- Workflow is three customizable steps: (1) **Event step** — no event, attach to
  an existing Major Traffic Event (MTE), or create an MTE (only via WME internals,
  see constraints); (2) **Place closures** — road and turn closures; (3)
  **Submit** — `Editing.save()`.
- Closures are authored in WME's timezone-free local closure-string semantics;
  wall-clock date/time fields are the unit the editor thinks in.
- The OpenAI API key is **user-supplied at runtime** and stored locally via
  Tampermonkey (`GM_setValue`); it is never bundled or committed.

## Capabilities and Constraints

Confirmed capabilities:
- AI intent extraction → proposed road/turn closures via the SDK
  (`RoadClosures.addClosure`, `TurnClosures.addClosure`).
- Corridor resolution: shortest-path between named cross-street intersections
  across loaded segments, with map-center disambiguation for repeated names.
- Smart road-name matching: ordinal-word equivalence ("1st" ↔ "First") and
  conservative, unambiguous-only typo tolerance, with a visible fuzzy-match badge.
- Recurring closures with day-of-week rules and per-date exceptions/overrides.
- Description generation modes (descriptive / simple / custom).
- Apply stage that creates closures via the SDK with a traffic-detection toggle.

Hard technical constraints (verified against the SDK typings):
- **`MajorTrafficEvents` is read-only** in the SDK (`getAll`/`getById` only); there
  is no SDK method to create an MTE. MTE creation therefore relies on WME internals.
- MTEs lazy-load: `getAll()` is empty until WME's native Events tab has fetched
  them; there is no SDK call to force the fetch.
- Road closures take `trafficEventId`; turn closures take `majorTrafficEventId`.
- `RoadClosures.addClosure()` treats date-ms as a **wall-clock field carrier**,
  not an absolute instant — parse `YYYY-MM-DD HH:mm` and encode with `Date.UTC`,
  never browser-local parsing or an IANA timezone API.
- `Editing.save()` throws if saving is disabled or in SUGGESTING mode; editor lock
  forces IDLE save mode, so the lock must be released before any save-mode gate.

Undecided / open product facts:
- Distribution channel and versioning/update mechanism for public release are not
  yet settled.
- Turn-closure authorization gating and stage-vs-immediate `addClosure` behavior
  still require live in-WME verification before they are fully trusted.

## Brand Commitments

Existing name: **WME AI Closures**. No logo, visual identity, or binding brand
references have been established. The script identifies itself to the SDK as
`wme-ai-closures` / "WME AI Closures".

## Evidence on Hand

The working product is the codebase itself (`script.js`) plus a pure-logic test
suite (`tests/pure.test.mjs`, run with `node --test 'tests/**/*.test.mjs'`).
There are **no** real testimonials, user counts, install numbers, benchmarks, or
endorsements — future work must not fabricate any. Reference material for the SDK
lives outside this repo (`../WME-Claude-Context/` typings, docs, and WME source).

## Product Principles

1. **The editor approves before the map changes.** The AI proposes; the human
   reviews proposals in Closure Map mode; the script applies only what was
   approved and never auto-saves unreviewed changes.
2. **Balanced by design.** Safety/correctness, speed, and the ability to author
   hard closures (recurring, corridor, turn) are all first-class; none is
   sacrificed wholesale for another. When forced to choose on a single action,
   do not silently do the risky thing.
3. **Never guess when it could be the wrong road.** Smart matching bends toward
   the editor's phrasing, but ambiguity produces a clear error and a request to
   disambiguate rather than a confident wrong closure.
4. **Prefer the verified SDK; treat WME internals as a last resort.** Use the
   internal `W`/`require` backdoor only when the SDK genuinely cannot do the job
   (e.g. MTE creation), keep it isolated, and fail gracefully when it breaks.
5. **One self-contained file, installed by hand, keyed by the user.** No build,
   no backend, no bundled secrets — the deliverable stays a single readable
   `script.js` that any WME editor can install and audit.

## Accessibility & Inclusion

No product-specific accessibility standard has been established yet. Because the
audience is broad WME editors of varied experience, legibility of diagnostics and
clarity of the review UI are treated as usability requirements; a formal a11y
standard remains an open decision.
