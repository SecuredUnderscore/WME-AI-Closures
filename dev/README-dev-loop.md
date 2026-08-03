# Dev loop — stop copy-pasting into Tampermonkey

Two tools live here to kill the manual test loop.

## 1. Auto-updating loader (`wme-ai-closures.loader.user.js`)

Install this **once** in Tampermonkey. It `@require`s the real `script.js` from
disk, so after setup you just **edit `script.js` and reload the WME tab** — no
copy-paste.

One-time setup:

1. **Browser:** `chrome://extensions` → Tampermonkey → *Details* → enable
   **"Allow access to file URLs"**. (Firefox: Tampermonkey handles `file://`
   without this, but keep the file inside a folder Tampermonkey can read.)
2. **Install the loader:** open `dev/wme-ai-closures.loader.user.js`, copy it
   into a new Tampermonkey script, save. The `@require` path is already set to
   `file:///home/jaxon/Documents/GitHub/WME-AI-Closures/script.js`.
3. **Defeat @require caching:** Tampermonkey Dashboard → *Settings* →
   **Config mode: Advanced** → *Externals* → set the external-content update
   check to **"Always"** (shortest interval). This makes the local `@require`
   re-read on each load instead of caching.
4. **Disable the standalone script** ("WME AI Closures") so it does not run
   twice next to the loader.

Then: edit `script.js` → save → reload the WME editor tab → your change is live.

> If a reload ever seems stale, bump the loader's `@version` and save, or toggle
> the loader off/on — that force-clears the `@require` cache.

## 2. Segment dump for offline resolver tests (`dump-segments.console.js`)

The corridor resolver (`Pure.corridor.resolve`) is pure and unit-tested. The
fast way to debug a real failure ("X is not loaded", "multiple similar paths")
is to feed it the **real** loaded map data instead of guessing in the browser.

1. In WME, center/zoom on your test closure area exactly as you would before
   generating.
2. Open devtools **Console**, paste the entire contents of
   `dev/dump-segments.console.js`, run it.
3. It logs the distinct loaded road names (great for spotting name mismatches vs
   load gaps) and copies a JSON fixture to your clipboard.
4. Save it under `tests/fixtures/` as e.g. `dallas-douglas-memorial.getall.json`,
   then fill in the `intents` array (the road ranges the model produced for that
   view — see the commented template in the dump script).
5. Run `node --test`. `tests/corridor-fixtures.test.mjs` picks up every
   `*.getall.json` with a non-empty `intents` array and asserts the resolver
   returns no errors, printing the errors + diagnostics if it does.

That turns "edit → copy to Tampermonkey → reload → retype prompt → squint" into
a sub-second `node --test` for the layer where the bugs actually are.
