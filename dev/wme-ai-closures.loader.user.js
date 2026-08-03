// ==UserScript==
// @name         WME AI Closures (DEV loader)
// @namespace    secured/wme-ai-closures
// @version      1.0.0
// @description  Dev loader — pulls the real script.js from disk on every page load so you edit the file and just refresh WME. No copy-paste.
// @match        https://*.waze.com/*editor*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.openai.com
// @run-at       document-idle
// @require      file:///home/jaxon/Documents/GitHub/WME-AI-Closures/script.js
// ==/UserScript==

// This file is intentionally empty. All logic lives in the @require'd script.js.
// Install THIS file in Tampermonkey once; then edit script.js on disk and reload WME.
//
// One-time Tampermonkey/browser setup (see dev/README-dev-loop.md):
//   1. chrome://extensions -> Tampermonkey -> Details -> enable "Allow access to file URLs".
//   2. Tampermonkey Dashboard -> Settings -> Config mode: Advanced.
//   3. Settings -> Externals -> set "Update" / external-content check to "Always"
//      (or the shortest interval) so the local @require is re-read, not cached.
//   4. Disable/uninstall the standalone "WME AI Closures" script so it does not
//      run twice alongside this loader.
