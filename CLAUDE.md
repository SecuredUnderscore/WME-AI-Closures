# CLAUDE.md — WME AI Closures

AI-assisted road-closure authoring for the Waze Map Editor (WME), built as a
Tampermonkey userscript on the **native WME SDK v2**.

## What this project is

A prompt window inside WME. The user types a plain-English instruction
("close Main St between 1st and 3rd this weekend for a parade"). An OpenAI model
turns that into a concrete set of proposed closures. The map flips into a
**Closure Map** mode where only the proposed changes are interactive, the user
edits/approves them, and the script applies them through the SDK and saves.

The workflow has three customizable steps:
1. **Event step** — no event, attach to an existing MTE, or (constraint below) NOT
   create a new MTE via SDK.
2. **Place closures** — road + turn closures via `RoadClosures.addClosure` /
   `TurnClosures.addClosure`.
3. **Submit** — `Editing.save()`.

## Ground truth: WME SDK constraints (verified against typings)

SDK type defs live at `../WME-Claude-Context/typings/index.d.ts` (5,244 lines).
Docs: `../WME-Claude-Context/sdk-docs.html`. Real WME app source (gzipped) is in
`../WME-Claude-Context/source/`. **Always verify an API against the typings before
using it — do not invent method names.**

Hard constraints found so far:
- **`MajorTrafficEvents` is READ-ONLY** — only `getAll()` and `getById()`. There is
  **no SDK method to create an MTE.** Any "create MTE" feature must either (a) use an
  existing MTE, (b) skip the MTE entirely (closures with `trafficEventId: null`), or
  (c) go outside the SDK (internal `W`/`require` backdoor — unverified, higher risk).
- `RoadClosures.addClosure()` accepts dates as millisecond numbers, but the SDK
  formats them with `moment.utc(ms)` into WME's timezone-free local closure string.
  Treat the number as a **wall-clock field carrier**, not an absolute instant:
  parse strict `YYYY-MM-DD HH:mm` components and encode them with `Date.UTC(...)`.
  Do not use browser-local `new Date(string)` parsing or an IANA timezone API for
  normal WME closure-form semantics.
- Road closures take `trafficEventId`; turn closures take `majorTrafficEventId`.
- `Editing.save()` returns a `Promise<void>` and throws if saving is disabled or in
  SUGGESTING mode. Check save mode before submitting.

## Build & test loop

- The deliverable is a single userscript file (planned: `script.js` at repo root)
  with a Tampermonkey `==UserScript==` header.
- **The user copies `script.js` into Tampermonkey manually to test.** There is no
  build step unless one is explicitly added. Keep it a single self-contained file.
- Do not add bundlers/frameworks without asking — Tampermonkey runs the raw file.

## rtk — use it wherever possible

`rtk` (Rust Token Killer, v0.43) is installed at `~/.local/bin/rtk`. Prefer it to
minimize token spend:
- `rtk grep` / `rtk rg` instead of raw grep/ripgrep
- `rtk read` for large files, `rtk ls` / `rtk tree` for listings
- `rtk git` / `rtk gh` for git and GitHub operations
- `rtk find`, `rtk diff`, `rtk json`, `rtk wc` as needed
Use dedicated Read/Edit/Grep tools for small, precise edits; use rtk for scanning
large artifacts (the SDK typings, the WME app source, long command output).

## Git & commit policy

- **Always propose a commit and ask before committing.** Never commit unprompted.
- Repo is `SecuredUnderscore/WME-AI-Closures` (private). Branch: `main`.
- Commit messages end with the Co-Authored-By trailer for Claude.

## Secrets

- The OpenAI API key is **user-supplied at runtime**, stored via Tampermonkey
  `GM_setValue` (or equivalent). **Never** hardcode a key or commit one.

## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool.
- Product ideas/brainstorming → /office-hours
- Architecture / plan review → /plan-eng-review or /autoplan
- Bugs/errors → /investigate
- Code review → /review
- Ship/PR → /ship
