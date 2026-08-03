/*
 * WME segment dump — paste into the WME browser devtools Console while the map
 * is centered/zoomed on your test closure area (the SAME view you'd generate in).
 *
 * It reproduces buildContext() in script.js exactly: same getAll(), same
 * getAddress() alias extraction, same EDIT_CLOSURES permission probe, same
 * fields. The result is copied to your clipboard AND logged. Save it as a
 * fixture, e.g.:
 *
 *   tests/fixtures/dallas-douglas-memorial.getall.json
 *
 * so the resolver tests can run against the real map data offline.
 */
(async () => {
    const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    if (typeof pageWindow.SDK_INITIALIZED !== "undefined") {
        await pageWindow.SDK_INITIALIZED;
    }
    if (typeof pageWindow.getWmeSdk !== "function") {
        throw new Error("getWmeSdk is not available on the page window — is WME fully loaded?");
    }
    const sdk = pageWindow.getWmeSdk({
        scriptId: "wme-ai-closures-dump",
        scriptName: "WME AI Closures (segment dump)",
    });

    const segmentsApi = sdk.DataModel.Segments;
    const loadedSegments = segmentsApi.getAll();
    const counts = { allowed: 0, blocked: 0, cantVerify: 0, total: 0 };
    const segmentRecords = [];

    for (const segment of loadedSegments) {
        let aliases = [];
        try {
            const address = segmentsApi.getAddress({ segmentId: segment.id });
            aliases = [address.street, ...(address.altStreets || []).map((item) => item.street)]
                .filter((street) => street && street.name)
                .map((street) => street.name);
        } catch (_error) {
            // Keep the graph edge even if its address is unavailable.
        }
        counts.total += 1;
        let closable = false;
        try {
            closable = segmentsApi.hasPermissions({
                permission: "EDIT_CLOSURES",
                segmentId: segment.id,
            });
            if (closable) counts.allowed += 1;
            else counts.blocked += 1;
        } catch (_error) {
            counts.cantVerify += 1;
        }
        segmentRecords.push({
            id: segment.id,
            aliases,
            geometry: segment.geometry,
            fromNodeId: segment.fromNodeId,
            toNodeId: segment.toNodeId,
            length: segment.length,
            isAtoB: segment.isAtoB,
            isBtoA: segment.isBtoA,
            isTwoWay: segment.isTwoWay,
            closable,
        });
    }
    segmentRecords.sort((a, b) => a.id - b.id);

    let mapCenter = null;
    try {
        const center = sdk.Map.getMapCenter();
        mapCenter = { lon: center.lon, lat: center.lat };
    } catch (_error) {
        // Map center is optional; the resolver falls back to shortest path.
    }

    const fixture = {
        capturedAt: new Date().toISOString(),
        mapCenter,
        counts,
        segmentRecords,
        // Fill these in by hand to describe the intents the model produced for
        // this view, so the fixture doubles as a resolver test case:
        intents: [
            // { roadName: "Dallas Road", fromCrossStreet: "Memorial Crescent",
            //   toCrossStreet: "...", direction: "BOTH",
            //   startLocal: "2026-08-02 08:00", endLocal: "2026-08-02 20:00",
            //   description: "Parade", isPermanent: false },
        ],
    };

    const json = JSON.stringify(fixture, null, 2);
    console.info(
        `[dump] ${counts.total} segments (allowed ${counts.allowed}, blocked ${counts.blocked}, ` +
        `unverifiable ${counts.cantVerify}). JSON copied to clipboard.`,
    );
    // Quick sanity check: which distinct road names are actually loaded?
    const names = [...new Set(segmentRecords.flatMap((s) => s.aliases))].sort();
    console.info(`[dump] distinct loaded road names (${names.length}):`, names);
    try {
        copy(json); // devtools helper — copies to clipboard
    } catch (_error) {
        console.warn("[dump] copy() unavailable; select the JSON logged below.");
        console.log(json);
    }
    return fixture;
})();
