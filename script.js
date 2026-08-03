// ==UserScript==
// @name         WME AI Closures
// @namespace    secured/wme-ai-closures
// @version      0.1.4
// @match        https://*.waze.com/*editor*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.openai.com
// @run-at       document-idle
// ==/UserScript==

const Pure = (() => {
    "use strict";

    const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

    function validateProposals(rawArray, allowedIdSet) {
        const proposals = [];
        const errors = [];

        if (!Array.isArray(rawArray)) {
            return { ok: false, proposals, errors: ["Expected an array of closure proposals."] };
        }
        if (!(allowedIdSet instanceof Set)) {
            return { ok: false, proposals, errors: ["Expected allowedIdSet to be a Set."] };
        }

        rawArray.forEach((raw, index) => {
            const prefix = `Proposal ${index + 1}`;
            const proposalErrors = [];

            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                errors.push(`${prefix}: expected an object.`);
                return;
            }

            if (raw.kind !== "road" && raw.kind !== "turn") {
                proposalErrors.push("kind must be 'road' or 'turn'");
            } else if (raw.kind === "turn") {
                proposalErrors.push("turn closures are disabled in v1");
            }

            const idField = raw.kind === "turn" ? "turnId" : "segmentId";
            const idHasExpectedType = idField === "segmentId"
                ? typeof raw[idField] === "number" && Number.isFinite(raw[idField])
                : typeof raw[idField] === "string";
            if (!hasOwn(raw, idField) || !idHasExpectedType) {
                proposalErrors.push(`${idField} must be ${idField === "segmentId" ? "a finite number" : "a string"}`);
            } else if (!allowedIdSet.has(raw[idField])) {
                proposalErrors.push(`${idField} is not in the supplied segment allowlist`);
            }

            ["isForward", "fromNodeClosed", "isPermanent"].forEach((field) => {
                if (typeof raw[field] !== "boolean") {
                    proposalErrors.push(`${field} must be a boolean`);
                }
            });

            let startDate = null;
            let endDate = null;
            try {
                startDate = parseLocalDateTime(raw.startLocal);
            } catch (error) {
                proposalErrors.push(`startLocal ${error.message}`);
            }
            try {
                endDate = parseLocalDateTime(raw.endLocal);
            } catch (error) {
                proposalErrors.push(`endLocal ${error.message}`);
            }
            if (startDate !== null && endDate !== null && endDate <= startDate) {
                proposalErrors.push("endLocal must be later than startLocal");
            }
            if (typeof raw.confidence !== "number" || !Number.isFinite(raw.confidence)) {
                proposalErrors.push("confidence must be a finite number");
            }

            if (typeof raw.description !== "string") {
                proposalErrors.push("description must be a string");
            }
            if (raw.eventId !== null && typeof raw.eventId !== "string") {
                proposalErrors.push("eventId must be a string or null");
            }

            if (proposalErrors.length > 0) {
                errors.push(`${prefix}: ${proposalErrors.join("; ")}.`);
            } else {
                proposals.push({ ...raw, startDate, endDate });
            }
        });

        return { ok: errors.length === 0, proposals, errors };
    }

    function directionLabel(proposal) {
        if (proposal && proposal.bothDirections === true) {
            return "Both directions";
        }
        return proposal && proposal.isForward === true ? "Forward direction" : "Reverse direction";
    }

    function expandTwoWay(proposal) {
        if (!proposal || proposal.bothDirections !== true) {
            return [proposal];
        }
        const base = { ...proposal };
        delete base.bothDirections;
        return [
            { ...base, isForward: true },
            { ...base, isForward: false },
        ];
    }

    const LOCAL_DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;

    function parseLocalDateTime(value) {
        if (typeof value !== "string") {
            throw new TypeError("must be a string in YYYY-MM-DD HH:mm format");
        }
        const match = LOCAL_DATE_TIME_PATTERN.exec(value);
        if (!match) {
            throw new RangeError("must use YYYY-MM-DD HH:mm format");
        }
        const [, yearText, monthText, dayText, hourText, minuteText] = match;
        const year = Number(yearText);
        const month = Number(monthText);
        const day = Number(dayText);
        const hour = Number(hourText);
        const minute = Number(minuteText);
        const sdkMs = Date.UTC(year, month - 1, day, hour, minute);
        const normalized = new Date(sdkMs);
        if (normalized.getUTCFullYear() !== year
            || normalized.getUTCMonth() + 1 !== month
            || normalized.getUTCDate() !== day
            || normalized.getUTCHours() !== hour
            || normalized.getUTCMinutes() !== minute) {
            throw new RangeError("is not a valid calendar date and time");
        }
        return sdkMs;
    }

    function formatLocalDateTime(sdkMs) {
        if (typeof sdkMs !== "number" || !Number.isFinite(sdkMs)) {
            throw new TypeError("sdkMs must be a finite number");
        }
        return new Date(sdkMs).toISOString().slice(0, 16).replace("T", " ");
    }

    function proposalGeometry(lineString, isForward) {
        const coordinates = lineString?.coordinates;
        if (!Array.isArray(coordinates) || coordinates.length < 2
            || coordinates.some((coordinate) => !Array.isArray(coordinate)
                || coordinate.length < 2
                || !Number.isFinite(coordinate[0])
                || !Number.isFinite(coordinate[1]))) {
            throw new TypeError("Expected a valid LineString with at least two coordinates");
        }

        const directed = (isForward ? coordinates : [...coordinates].reverse())
            .map((coordinate) => [coordinate[0], coordinate[1]]);
        const lengths = [];
        let totalLength = 0;
        for (let index = 1; index < directed.length; index += 1) {
            const from = directed[index - 1];
            const to = directed[index];
            const meanLatitudeRadians = ((from[1] + to[1]) / 2) * Math.PI / 180;
            const dx = (to[0] - from[0]) * Math.cos(meanLatitudeRadians);
            const dy = to[1] - from[1];
            const length = Math.hypot(dx, dy);
            lengths.push(length);
            totalLength += length;
        }
        if (totalLength === 0) {
            throw new RangeError("Cannot render a zero-length segment");
        }

        const midpointDistance = totalLength / 2;
        let traversed = 0;
        let midpoint = directed[0];
        let bearing = 0;
        for (let index = 0; index < lengths.length; index += 1) {
            const nextDistance = traversed + lengths[index];
            if (midpointDistance <= nextDistance || index === lengths.length - 1) {
                const from = directed[index];
                const to = directed[index + 1];
                const fraction = lengths[index] === 0
                    ? 0
                    : (midpointDistance - traversed) / lengths[index];
                midpoint = [
                    from[0] + (to[0] - from[0]) * fraction,
                    from[1] + (to[1] - from[1]) * fraction,
                ];
                const meanLatitudeRadians = ((from[1] + to[1]) / 2) * Math.PI / 180;
                const dx = (to[0] - from[0]) * Math.cos(meanLatitudeRadians);
                const dy = to[1] - from[1];
                bearing = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
                break;
            }
            traversed = nextDistance;
        }

        return {
            directedLine: { type: "LineString", coordinates: directed },
            arrowPoint: { type: "Point", coordinates: midpoint },
            bearing,
            closedPoint: { type: "Point", coordinates: directed[0] },
            openPoint: { type: "Point", coordinates: directed[directed.length - 1] },
        };
    }

    const ROAD_TOKEN_ALIASES = Object.freeze({
        alley: "aly", avenue: "ave", boulevard: "blvd", bypass: "byp",
        circle: "cir", close: "cl", connector: "conn", court: "ct",
        crescent: "cres", crossing: "xing", drive: "dr", east: "e",
        expressway: "expy", extension: "ext", freeway: "fwy", gardens: "gdns",
        grove: "grv", heights: "hts", highway: "hwy", lane: "ln",
        mount: "mt", mountain: "mtn", north: "n", northeast: "ne",
        northwest: "nw", parkway: "pkwy", place: "pl", road: "rd",
        route: "rte", south: "s", southeast: "se", southwest: "sw",
        square: "sq", street: "st", terrace: "ter", trail: "trl", west: "w",
    });

    const ROAD_TYPE_SUFFIXES = new Set([
        "ave", "blvd", "cir", "ct", "cres", "dr", "expy", "ext", "fwy",
        "gdns", "grv", "hts", "hwy", "ln", "mt", "mtn", "pkwy", "pl",
        "rd", "rte", "sq", "st", "ter", "trl", "xing", "aly", "byp",
        "conn", "cl",
    ]);

    function normalizeRoadName(value) {
        if (typeof value !== "string") return "";
        return value.normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .map((token) => ROAD_TOKEN_ALIASES[token] || token)
            .join(" ");
    }

    function crossStreetBaseName(value) {
        const normalized = normalizeRoadName(value);
        const tokens = normalized.split(" ").filter(Boolean);
        if (tokens.length > 1 && ROAD_TYPE_SUFFIXES.has(tokens[tokens.length - 1])) {
            return tokens.slice(0, -1).join(" ");
        }
        return normalized;
    }

    function segmentMatchesRoad(segment, normalizedRoadName) {
        return Array.isArray(segment.aliases)
            && segment.aliases.some((alias) => normalizeRoadName(alias) === normalizedRoadName);
    }

    function shortestPathBetween(corridorSegments, startNodeId, endNodeId, excludedSegmentIds = new Set()) {
        const adjacency = new Map();
        for (const segment of corridorSegments) {
            if (excludedSegmentIds.has(segment.id)) continue;
            if (!Number.isFinite(segment.fromNodeId) || !Number.isFinite(segment.toNodeId)) continue;
            if (!adjacency.has(segment.fromNodeId)) adjacency.set(segment.fromNodeId, []);
            if (!adjacency.has(segment.toNodeId)) adjacency.set(segment.toNodeId, []);
            adjacency.get(segment.fromNodeId).push({
                segment,
                nextNodeId: segment.toNodeId,
                fromNodeId: segment.fromNodeId,
                toNodeId: segment.toNodeId,
            });
            adjacency.get(segment.toNodeId).push({
                segment,
                nextNodeId: segment.fromNodeId,
                fromNodeId: segment.toNodeId,
                toNodeId: segment.fromNodeId,
            });
        }

        const distances = new Map([[startNodeId, 0]]);
        const previous = new Map();
        const pending = [{ nodeId: startNodeId, distance: 0 }];
        while (pending.length > 0) {
            pending.sort((left, right) => left.distance - right.distance);
            const current = pending.shift();
            if (current.distance !== distances.get(current.nodeId)) continue;
            if (current.nodeId === endNodeId) break;
            for (const edge of adjacency.get(current.nodeId) || []) {
                const edgeLength = Number.isFinite(edge.segment.length) && edge.segment.length > 0
                    ? edge.segment.length
                    : 1;
                const nextDistance = current.distance + edgeLength;
                if (nextDistance < (distances.get(edge.nextNodeId) ?? Infinity)) {
                    distances.set(edge.nextNodeId, nextDistance);
                    previous.set(edge.nextNodeId, edge);
                    pending.push({ nodeId: edge.nextNodeId, distance: nextDistance });
                }
            }
        }
        if (!distances.has(endNodeId) || startNodeId === endNodeId) return null;

        const path = [];
        let nodeId = endNodeId;
        while (nodeId !== startNodeId) {
            const edge = previous.get(nodeId);
            if (!edge) return null;
            path.push(edge);
            nodeId = edge.fromNodeId;
        }
        path.reverse();
        return { distance: distances.get(endNodeId), path };
    }

    function isValidMapAnchor(anchor) {
        return anchor && Number.isFinite(anchor.lon) && Number.isFinite(anchor.lat)
            && anchor.lon >= -180 && anchor.lon <= 180
            && anchor.lat >= -90 && anchor.lat <= 90;
    }

    function lineDistanceFromAnchorMeters(lineString, anchor) {
        const coordinates = lineString?.coordinates;
        if (!isValidMapAnchor(anchor) || !Array.isArray(coordinates) || coordinates.length === 0) {
            return Infinity;
        }

        const earthRadiusMeters = 6371008.8;
        const radiansPerDegree = Math.PI / 180;
        const longitudeScale = Math.cos(anchor.lat * radiansPerDegree);
        const projected = coordinates
            .filter((coordinate) => Array.isArray(coordinate)
                && Number.isFinite(coordinate[0])
                && Number.isFinite(coordinate[1]))
            .map((coordinate) => ({
                x: (coordinate[0] - anchor.lon) * radiansPerDegree
                    * earthRadiusMeters * longitudeScale,
                y: (coordinate[1] - anchor.lat) * radiansPerDegree * earthRadiusMeters,
            }));
        if (projected.length === 0) return Infinity;
        if (projected.length === 1) return Math.hypot(projected[0].x, projected[0].y);

        let shortestDistance = Infinity;
        for (let index = 1; index < projected.length; index += 1) {
            const start = projected[index - 1];
            const end = projected[index];
            const dx = end.x - start.x;
            const dy = end.y - start.y;
            const lengthSquared = dx * dx + dy * dy;
            const fraction = lengthSquared === 0
                ? 0
                : Math.max(0, Math.min(1, -(start.x * dx + start.y * dy) / lengthSquared));
            shortestDistance = Math.min(
                shortestDistance,
                Math.hypot(start.x + fraction * dx, start.y + fraction * dy),
            );
        }
        return shortestDistance;
    }

    function pathDistanceFromAnchorMeters(path, anchor) {
        return path.reduce((shortestDistance, edge) => Math.min(
            shortestDistance,
            lineDistanceFromAnchorMeters(edge.segment.geometry, anchor),
        ), Infinity);
    }

    function resolveCorridorIntents(intents, segmentRecords, options = {}) {
        const proposals = [];
        const errors = [];
        const diagnostics = [];
        if (!Array.isArray(intents)) {
            return { proposals, errors: ["Expected an array of road-range intents."], diagnostics };
        }
        if (!Array.isArray(segmentRecords)) {
            return { proposals, errors: ["Expected an array of loaded segment records."], diagnostics };
        }
        const mapAnchor = isValidMapAnchor(options?.mapCenter) ? options.mapCenter : null;

        const incidentByNode = new Map();
        for (const segment of segmentRecords) {
            for (const nodeId of [segment.fromNodeId, segment.toNodeId]) {
                if (!Number.isFinite(nodeId)) continue;
                if (!incidentByNode.has(nodeId)) incidentByNode.set(nodeId, []);
                incidentByNode.get(nodeId).push(segment);
            }
        }

        intents.forEach((intent, intentIndex) => {
            const prefix = `Road range ${intentIndex + 1}`;
            const diagnostic = { roadRange: prefix };
            diagnostics.push(diagnostic);
            if (!intent || typeof intent !== "object" || Array.isArray(intent)) {
                errors.push(`${prefix}: expected an object.`);
                return;
            }
            diagnostic.roadRange = `${intent.roadName || "?"}: ${intent.fromCrossStreet || "?"} → ${intent.toCrossStreet || "?"}`;
            const roadName = normalizeRoadName(intent.roadName);
            const fromCrossStreet = normalizeRoadName(intent.fromCrossStreet);
            const toCrossStreet = normalizeRoadName(intent.toCrossStreet);
            if (!roadName || !fromCrossStreet || !toCrossStreet) {
                errors.push(`${prefix}: roadName, fromCrossStreet, and toCrossStreet are required.`);
                return;
            }
            if (!["FROM_TO", "TO_FROM", "BOTH"].includes(intent.direction)) {
                errors.push(`${prefix}: direction must be FROM_TO, TO_FROM, or BOTH.`);
                return;
            }
            try {
                const start = parseLocalDateTime(intent.startLocal);
                const end = parseLocalDateTime(intent.endLocal);
                if (end <= start) throw new RangeError("endLocal must be later than startLocal");
            } catch (error) {
                errors.push(`${prefix}: ${error.message}.`);
                return;
            }
            if (typeof intent.description !== "string" || typeof intent.isPermanent !== "boolean") {
                errors.push(`${prefix}: description and isPermanent are invalid.`);
                return;
            }

            const corridorSegments = segmentRecords.filter((segment) => (
                segmentMatchesRoad(segment, roadName)
            ));
            diagnostic.loadedRoadSegments = corridorSegments.length;
            if (corridorSegments.length === 0) {
                errors.push(`${prefix}: ${intent.roadName} did not match any loaded map segments. It may not be loaded at the current zoom; zoom in on it and regenerate, or check that its name matches WME's records.`);
                return;
            }
            const corridorSegmentIds = new Set(corridorSegments.map((segment) => segment.id));
            const corridorNodeIds = new Set(corridorSegments.flatMap((segment) => (
                [segment.fromNodeId, segment.toNodeId]
            )));
            const intersectionNodes = (crossStreetName, crossStreetRaw) => {
                const exactNodes = [...corridorNodeIds].filter((nodeId) => (
                    (incidentByNode.get(nodeId) || []).some((segment) => (
                        !corridorSegmentIds.has(segment.id)
                        && segmentMatchesRoad(segment, crossStreetName)
                    ))
                ));
                if (exactNodes.length > 0) return { nodes: exactNodes, fuzzy: false };

                const crossStreetBase = crossStreetBaseName(crossStreetRaw);
                if (!crossStreetBase) return { nodes: [], fuzzy: false };
                const fuzzyNodes = [...corridorNodeIds].filter((nodeId) => (
                    (incidentByNode.get(nodeId) || []).some((segment) => (
                        !corridorSegmentIds.has(segment.id)
                        && Array.isArray(segment.aliases)
                        && segment.aliases.some((alias) => (
                            crossStreetBaseName(alias) === crossStreetBase
                        ))
                    ))
                ));
                return { nodes: fuzzyNodes, fuzzy: fuzzyNodes.length > 0 };
            };
            const startIntersection = intersectionNodes(fromCrossStreet, intent.fromCrossStreet);
            const endIntersection = intersectionNodes(toCrossStreet, intent.toCrossStreet);
            const startNodes = startIntersection.nodes;
            const endNodes = endIntersection.nodes;
            if (startIntersection.fuzzy) diagnostic.fromCrossStreetFuzzy = true;
            if (endIntersection.fuzzy) diagnostic.toCrossStreetFuzzy = true;
            diagnostic.fromIntersectionMatches = startNodes.length;
            diagnostic.toIntersectionMatches = endNodes.length;
            if (startNodes.length === 0 || endNodes.length === 0) {
                const missing = [
                    startNodes.length === 0 ? intent.fromCrossStreet : null,
                    endNodes.length === 0 ? intent.toCrossStreet : null,
                ].filter(Boolean).join(" and ");
                errors.push(`${prefix}: resolved ${diagnostic.loadedRoadSegments} loaded ${intent.roadName} segment${diagnostic.loadedRoadSegments === 1 ? "" : "s"}, but could not find its intersection with ${missing}. The cross street may not be loaded; zoom out or in until both roads load, then regenerate, or check that its name matches WME's records.`);
                return;
            }

            const candidates = [];
            for (const startNodeId of startNodes) {
                for (const endNodeId of endNodes) {
                    const candidate = shortestPathBetween(corridorSegments, startNodeId, endNodeId);
                    if (!candidate) continue;
                    candidates.push(candidate);
                    for (const edge of candidate.path) {
                        const alternate = shortestPathBetween(
                            corridorSegments,
                            startNodeId,
                            endNodeId,
                            new Set([edge.segment.id]),
                        );
                        if (alternate) candidates.push(alternate);
                    }
                }
            }
            const uniqueCandidates = [...new Map(candidates.map((candidate) => [
                candidate.path.map((edge) => edge.segment.id).join(","),
                {
                    ...candidate,
                    mapCenterDistance: mapAnchor
                        ? pathDistanceFromAnchorMeters(candidate.path, mapAnchor)
                        : Infinity,
                },
            ])).values()].sort((left, right) => {
                if (mapAnchor && left.mapCenterDistance !== right.mapCenterDistance) {
                    return left.mapCenterDistance - right.mapCenterDistance;
                }
                return left.distance - right.distance;
            });
            diagnostic.candidatePaths = uniqueCandidates.length;
            diagnostic.mapCenter = mapAnchor;
            diagnostic.nearestCandidates = uniqueCandidates.slice(0, 5).map((candidate) => ({
                segmentCount: candidate.path.length,
                pathLengthMeters: Math.round(candidate.distance),
                mapCenterDistanceMeters: Number.isFinite(candidate.mapCenterDistance)
                    ? Math.round(candidate.mapCenterDistance)
                    : null,
                segmentIds: candidate.path.map((edge) => edge.segment.id),
            }));
            if (uniqueCandidates.length === 0) {
                errors.push(`${prefix}: no connected ${intent.roadName} path joins the two intersections.`);
                return;
            }
            const selectedCandidate = uniqueCandidates[0];
            const selectedSegmentIds = new Set(selectedCandidate.path.map((edge) => edge.segment.id));
            const competingCandidate = uniqueCandidates.slice(1).find((candidate) => (
                candidate.path.every((edge) => !selectedSegmentIds.has(edge.segment.id))
                && candidate.distance <= selectedCandidate.distance * 1.1 + 20
                && (!mapAnchor
                    || candidate.mapCenterDistance <= selectedCandidate.mapCenterDistance + 250)
            ));
            if (competingCandidate) {
                errors.push(`${prefix}: multiple similarly short nearby ${intent.roadName} paths are loaded; center the map more precisely or use manual selection.`);
                return;
            }

            const path = selectedCandidate.path;
            diagnostic.selectedSegmentCount = path.length;
            diagnostic.selectedPathLengthMeters = Math.round(selectedCandidate.distance);
            diagnostic.selectedMapCenterDistanceMeters = Number.isFinite(selectedCandidate.mapCenterDistance)
                ? Math.round(selectedCandidate.mapCenterDistance)
                : null;
            diagnostic.selectedSegmentIds = path.map((edge) => edge.segment.id);
            const blockedIds = path
                .filter((edge) => edge.segment.closable !== true)
                .map((edge) => edge.segment.id);
            if (blockedIds.length > 0) {
                errors.push(`${prefix}: path contains ${blockedIds.length} segment(s) without verified EDIT_CLOSURES permission.`);
                return;
            }

            const intentProposals = [];
            let unavailableDirectionSegmentId = null;
            for (const edge of path) {
                const forwardAlongPath = edge.segment.fromNodeId === edge.fromNodeId;
                let directions;
                if (intent.direction === "BOTH") directions = [true, false];
                else if (intent.direction === "FROM_TO") directions = [forwardAlongPath];
                else directions = [!forwardAlongPath];

                for (const isForward of directions) {
                    const directionExists = isForward
                        ? edge.segment.isAtoB || edge.segment.isTwoWay
                        : edge.segment.isBtoA || edge.segment.isTwoWay;
                    if (!directionExists) {
                        if (intent.direction !== "BOTH") {
                            unavailableDirectionSegmentId = edge.segment.id;
                        }
                        continue;
                    }
                    intentProposals.push({
                        kind: "road",
                        segmentId: edge.segment.id,
                        isForward,
                        fromNodeClosed: false,
                        isPermanent: intent.isPermanent,
                        startLocal: intent.startLocal,
                        endLocal: intent.endLocal,
                        description: intent.description,
                        eventId: null,
                        confidence: 1,
                    });
                }
            }
            if (unavailableDirectionSegmentId !== null) {
                errors.push(`${prefix}: requested travel direction is unavailable on segment ${unavailableDirectionSegmentId}; no part of this range was proposed.`);
                return;
            }
            proposals.push(...intentProposals);
        });

        return { proposals, errors, diagnostics };
    }

    return Object.freeze({
        proposalSchema: Object.freeze({ validate: validateProposals }),
        directionMap: Object.freeze({ label: directionLabel, expandTwoWay }),
        wmeTime: Object.freeze({ parseLocalDateTime, formatLocalDateTime }),
        proposalMap: Object.freeze({ geometry: proposalGeometry }),
        corridor: Object.freeze({ normalizeRoadName, resolve: resolveCorridorIntents }),
    });
})();

if (typeof window !== "undefined" && typeof GM_getValue !== "undefined") {
    const LOG = "[WME AI Closures]";
    // With any @grant other than `none`, Tampermonkey hands the script a
    // sandboxed `window` that is NOT the page window where WME exposes the SDK.
    // The real page window is `unsafeWindow` (see SDK docs → Troubleshooting).
    const pageWindow = (typeof unsafeWindow !== "undefined") ? unsafeWindow : window;

    console.info(`${LOG} userscript loaded (v0.1.4). Waiting for WME SDK…`, {
        hasUnsafeWindow: typeof unsafeWindow !== "undefined",
        hasSdkInitialized: typeof pageWindow.SDK_INITIALIZED !== "undefined",
        hasGetWmeSdk: typeof pageWindow.getWmeSdk,
    });

    (async () => {
        "use strict";

        if (typeof pageWindow.SDK_INITIALIZED === "undefined") {
            throw new Error(
                "window.SDK_INITIALIZED is undefined on the page window. WME's SDK "
                + "bundle has not registered. Confirm you are on an /editor page and "
                + "that '@grant unsafeWindow' is present.",
            );
        }

        console.info(`${LOG} SDK_INITIALIZED found — awaiting SDK registration…`);
        await pageWindow.SDK_INITIALIZED;

        if (typeof pageWindow.getWmeSdk !== "function") {
            throw new Error("WME SDK is unavailable (pageWindow.getWmeSdk is not a function).");
        }

        const sdk = pageWindow.getWmeSdk({
            scriptId: "wme-ai-closures",
            scriptName: "WME AI Closures",
        });
        console.info(`${LOG} SDK acquired.`, sdk && sdk.State ? { env: "ok" } : sdk);

        const STORAGE_KEY_API = "wme-ai-closures.openai-api-key";
        const STORAGE_KEY_MODEL = "wme-ai-closures.openai-model";
        const PROPOSAL_LAYER = "wme-ai-closures-proposals";
        const MODELS = new Set(["gpt-4.1-mini", "gpt-4.1-nano"]);
        const MTE_CATEGORIES = [
            "CONCERT",
            "CONSTRUCTION",
            "CRISIS",
            "DEMONSTRATION",
            "DRIVING_ADVISORY",
            "HOLIDAY/FESTIVAL",
            "OTHER",
            "PARADE",
            "PARTNER_USER_COMMS",
            "SPORTING_EVENT",
            "SUMMIT",
            "UNPLANNED_DISRUPTION",
        ];

        const styles = `
            .wme-ai-closures { box-sizing: border-box; color: #202124; font: 13px/1.4 sans-serif; padding: 12px; }
            .wme-ai-closures * { box-sizing: border-box; }
            .wme-ai-closures h2 { font-size: 16px; margin: 0 0 12px; }
            .wme-ai-closures label { display: block; font-weight: 600; margin: 10px 0 4px; }
            .wme-ai-closures textarea, .wme-ai-closures input, .wme-ai-closures select { border: 1px solid #b8bdc4; border-radius: 4px; font: inherit; padding: 7px; width: 100%; }
            .wme-ai-closures textarea { min-height: 92px; resize: vertical; }
            .wme-ai-closures button { background: #1769e0; border: 0; border-radius: 4px; color: white; cursor: pointer; margin-top: 10px; padding: 8px 11px; }
            .wme-ai-closures button:disabled { cursor: wait; opacity: .6; }
            .wme-ai-closures .secondary { background: #5f6368; }
            .wme-ai-closures .hint { color: #5f6368; font-size: 12px; margin: 5px 0; }
            .wme-ai-closures .warning { color: #8a4b00; font-size: 12px; margin: 5px 0; }
            .wme-ai-closures .status { margin: 10px 0; min-height: 19px; }
            .wme-ai-closures .results { border-top: 1px solid #ddd; margin-top: 10px; padding-top: 8px; }
            .wme-ai-closures .results ol, .wme-ai-closures .results ul { padding-left: 22px; }
            .wme-ai-closures .rejected { color: #a12622; }
            .wme-ai-closures .proposal-button { background: transparent; color: #202124; margin: 0; padding: 4px; text-align: left; width: 100%; }
            .wme-ai-closures .proposal-button:hover, .wme-ai-closures .proposal-button.selected { background: #e8f0fe; }
            .wme-ai-closures .map-review { border: 1px solid #d5d9df; border-radius: 4px; margin-top: 10px; padding: 8px; }
            .wme-ai-closures .map-review h3 { font-size: 14px; margin: 0 0 5px; }
            .wme-ai-closures .map-review p { margin: 4px 0; }
            .wme-ai-closures .interpretation { margin-top: 8px; }
            .wme-ai-closures .interpretation pre { background: #f5f6f7; max-height: 220px; overflow: auto; padding: 7px; white-space: pre-wrap; }
        `;

        function element(tagName, attributes = {}, textValue = null) {
            const node = document.createElement(tagName);
            for (const [name, value] of Object.entries(attributes)) {
                if (name === "className") node.className = value;
                else node.setAttribute(name, value);
            }
            if (textValue !== null) node.textContent = textValue;
            return node;
        }

        function eventName(event) {
            const localizedName = Array.isArray(event.names) && event.names.length > 0
                ? event.names[0].value
                : null;
            return localizedName || `Event ${event.id}`;
        }

        function fillEventOptions(eventSelect, events) {
            const previousValue = eventSelect.value;
            eventSelect.replaceChildren();
            eventSelect.append(element("option", { value: "" }, "None"));
            const sortedEvents = [...events].sort((left, right) => (
                eventName(left).localeCompare(eventName(right))
            ));
            for (const event of sortedEvents) {
                const dates = [event.startDate, event.endDate].filter(Boolean).join(" – ");
                const label = dates ? `${eventName(event)} (${dates})` : eventName(event);
                eventSelect.append(element("option", { value: event.id }, label));
            }
            eventSelect.disabled = false;
            // Preserve the user's prior selection across refreshes when possible.
            eventSelect.value = events.some((event) => String(event.id) === previousValue)
                ? previousValue
                : "";
        }

        function readClosureEvents() {
            const repository = pageWindow.W?.model?.eventsForClosures;
            if (!repository || typeof repository.getObjectArray !== "function") return [];

            return repository.getObjectArray().map((event) => ({
                id: String(event.getID()),
                names: event.getAttribute("names") || [],
                startDate: event.getAttribute("startDate") || null,
                endDate: event.getAttribute("endDate") || null,
            }));
        }

        let eventLoadPromise = null;
        function loadClosureEvents() {
            if (eventLoadPromise) return eventLoadPromise;

            eventLoadPromise = (async () => {
                const wme = pageWindow.W;
                const controller = wme?.controller;
                const repository = wme?.model?.eventsForClosures;
                const getMTEList = controller?.descartesClient?.getMTEList;

                if (typeof getMTEList === "function" && wme?.map
                    && repository && typeof repository.put === "function") {
                    const response = await getMTEList.call(controller.descartesClient, {
                        bbox: wme.map.calculateBounds(),
                        categories: MTE_CATEGORIES,
                        fromTime: null,
                        name: "",
                        toTime: null,
                    });
                    const events = response?.majorTrafficEvents?.objects || [];
                    if (typeof repository.clear === "function") {
                        repository.clear(wme.editingMediator, {
                            keepSelected: true,
                            keepUnsaved: true,
                        });
                    }
                    repository.put(events);
                } else if (typeof controller?.fetchRepo === "function") {
                    // Older WME versions returned closure-compatible MTEs as part
                    // of the road-closure repository request.
                    await controller.fetchRepo("roadClosures");
                } else {
                    throw new Error("WME's event-loading client is unavailable.");
                }

                return readClosureEvents();
            })().finally(() => {
                eventLoadPromise = null;
            });
            return eventLoadPromise;
        }

        let proposalLayerInitialized = false;
        const featureProposalIndexes = new Map();
        let proposalSelectedHandler = () => {};

        function ensureProposalLayer() {
            if (proposalLayerInitialized) return;
            sdk.Map.addLayer({
                layerName: PROPOSAL_LAYER,
                zIndexing: true,
                styleContext: {
                    rotation: ({ feature }) => Number(feature?.properties.rotation) || 0,
                    lineWidth: ({ feature }) => feature?.properties.selected === 1 ? 10 : 7,
                    pointRadius: ({ feature }) => feature?.properties.selected === 1 ? 10 : 8,
                },
                styleRules: [
                    {
                        predicate: (properties) => properties.kind === "line",
                        style: {
                            cursor: "pointer",
                            stroke: true,
                            strokeColor: "#d93025",
                            strokeLinecap: "round",
                            strokeOpacity: 0.88,
                            strokeWidth: "${lineWidth}",
                        },
                    },
                    {
                        predicate: (properties) => properties.kind === "arrow",
                        style: {
                            cursor: "pointer",
                            fill: true,
                            fillColor: "#d93025",
                            fillOpacity: 1,
                            graphicName: "triangle",
                            pointRadius: "${pointRadius}",
                            rotation: "${rotation}",
                            stroke: true,
                            strokeColor: "#ffffff",
                            strokeWidth: 2,
                        },
                    },
                    {
                        predicate: (properties) => properties.kind === "closed-cap",
                        style: {
                            cursor: "pointer",
                            fill: true,
                            fillColor: "#d93025",
                            fillOpacity: 1,
                            pointRadius: "${pointRadius}",
                            stroke: true,
                            strokeColor: "#ffffff",
                            strokeWidth: 2,
                        },
                    },
                    {
                        predicate: (properties) => properties.kind === "open-cap",
                        style: {
                            cursor: "pointer",
                            fill: true,
                            fillColor: "#ffffff",
                            fillOpacity: 1,
                            pointRadius: "${pointRadius}",
                            stroke: true,
                            strokeColor: "#d93025",
                            strokeWidth: 3,
                        },
                    },
                ],
            });
            sdk.Events.trackLayerEvents({ layerName: PROPOSAL_LAYER });
            sdk.Events.on({
                eventName: "wme-layer-feature-clicked",
                eventHandler: ({ featureId, layerName }) => {
                    if (layerName !== PROPOSAL_LAYER) return;
                    const proposalIndex = featureProposalIndexes.get(String(featureId));
                    if (proposalIndex !== undefined) proposalSelectedHandler(proposalIndex);
                },
            });
            sdk.Map.setLayerVisibility({ layerName: PROPOSAL_LAYER, visibility: false });
            proposalLayerInitialized = true;
        }

        function proposalFeatures(proposals, selectedIndex) {
            const features = [];
            const missingSegmentIds = [];
            featureProposalIndexes.clear();
            proposals.forEach((proposal, index) => {
                let segment;
                try {
                    segment = sdk.DataModel.Segments.getById({ segmentId: proposal.segmentId });
                } catch (_error) {
                    segment = null;
                }
                if (!segment) {
                    missingSegmentIds.push(proposal.segmentId);
                    return;
                }
                let geometry;
                try {
                    geometry = Pure.proposalMap.geometry(segment.geometry, proposal.isForward);
                } catch (_error) {
                    missingSegmentIds.push(proposal.segmentId);
                    return;
                }
                const selected = index === selectedIndex ? 1 : 0;
                const definitions = [
                    ["line", geometry.directedLine, {}],
                    ["arrow", geometry.arrowPoint, { rotation: geometry.bearing }],
                    ["closed-cap", geometry.closedPoint, {}],
                    ["open-cap", geometry.openPoint, {}],
                ];
                for (const [kind, featureGeometry, extraProperties] of definitions) {
                    const id = `proposal-${index}-${kind}`;
                    featureProposalIndexes.set(id, index);
                    features.push({
                        id,
                        type: "Feature",
                        geometry: featureGeometry,
                        properties: {
                            kind,
                            proposalIndex: index,
                            selected,
                            ...extraProperties,
                        },
                    });
                }
            });
            return { features, missingSegmentIds };
        }

        function renderProposalLayer(proposals, selectedIndex, visible) {
            ensureProposalLayer();
            sdk.Map.removeAllFeaturesFromLayer({ layerName: PROPOSAL_LAYER });
            const rendered = proposalFeatures(proposals, selectedIndex);
            if (rendered.features.length > 0) {
                sdk.Map.addFeaturesToLayer({
                    layerName: PROPOSAL_LAYER,
                    features: rendered.features,
                });
            }
            sdk.Map.setLayerVisibility({
                layerName: PROPOSAL_LAYER,
                visibility: visible && rendered.features.length > 0,
            });
            return rendered;
        }

        function buildUi() {
            const root = element("section", { className: "wme-ai-closures" });
            root.append(element("h2", {}, "WME AI Closures"));

            const promptLabel = element("label", { for: "wme-ai-prompt" }, "Closure request");
            const prompt = element("textarea", {
                id: "wme-ai-prompt",
                placeholder: "Close Main St for the parade from 9 AM to noon…",
            });
            const mapCenterHint = element(
                "p",
                { className: "hint" },
                "Before generating, center the map on the event and zoom out far enough to load the full closure route.",
            );

            const eventSelectLabel = element("label", { for: "wme-ai-event" }, "Existing event");
            const eventSelect = element("select", { id: "wme-ai-event" });
            const eventStatus = element("span", {
                className: "event-status",
                role: "status",
                "aria-live": "polite",
            });
            const refreshEvents = async () => {
                eventStatus.textContent = "Loading nearby events…";
                try {
                    const latest = await loadClosureEvents();
                    fillEventOptions(eventSelect, latest);
                    eventStatus.textContent = latest.length > 0
                        ? `${latest.length} nearby event(s) loaded.`
                        : "No nearby events found.";
                    console.info(`${LOG} event dropdown refreshed — ${latest.length} MTE(s) loaded.`);
                } catch (error) {
                    const message = error instanceof Error ? error.message : "Unknown error";
                    eventStatus.textContent = `Could not load events: ${message}`;
                    console.error(`${LOG} event dropdown refresh failed:`, error);
                }
            };
            fillEventOptions(eventSelect, []);
            // Preload immediately, then refresh for the current map bounds whenever
            // the user returns to the control.
            eventSelect.addEventListener("focus", () => { void refreshEvents(); });

            const keyLabel = element("label", { for: "wme-ai-api-key" }, "OpenAI API key");
            const keyInput = element("input", {
                id: "wme-ai-api-key",
                type: "password",
                autocomplete: "off",
                placeholder: "sk-…",
            });
            const storedKey = GM_getValue(STORAGE_KEY_API, "");
            if (typeof storedKey === "string") keyInput.value = storedKey;

            const warning = element(
                "p",
                { className: "warning" },
                "Warning: saving stores the key recoverably in your userscript manager. It is not logged by this script.",
            );

            const modelLabel = element("label", { for: "wme-ai-model" }, "Model");
            const modelSelect = element("select", { id: "wme-ai-model" });
            modelSelect.append(
                element("option", { value: "gpt-4.1-mini" }, "gpt-4.1-mini (default)"),
                element("option", { value: "gpt-4.1-nano" }, "gpt-4.1-nano"),
            );
            const storedModel = GM_getValue(STORAGE_KEY_MODEL, "gpt-4.1-mini");
            modelSelect.value = MODELS.has(storedModel) ? storedModel : "gpt-4.1-mini";

            const saveSettings = element("button", { type: "button", className: "secondary" }, "Save settings");
            const settingsStatus = element("span", { role: "status", "aria-live": "polite" });
            saveSettings.addEventListener("click", () => {
                GM_setValue(STORAGE_KEY_API, keyInput.value.trim());
                GM_setValue(STORAGE_KEY_MODEL, modelSelect.value);
                settingsStatus.textContent = " Saved.";
            });

            const generate = element("button", { type: "button" }, "Generate proposals");
            const status = element("div", { className: "status", role: "status", "aria-live": "polite" });
            const interpretation = element("div", { className: "interpretation" });
            const results = element("div", { className: "results", "aria-live": "polite" });
            results.append(element("p", {}, "No proposals generated yet."));
            const closureMapToggle = element(
                "button",
                { type: "button", className: "secondary" },
                "Show Closure Map",
            );
            closureMapToggle.disabled = true;
            const mapReview = element("div", { className: "map-review", "aria-live": "polite" });
            mapReview.append(element("p", {}, "Generate proposals to review them on the map."));

            root.append(
                promptLabel,
                prompt,
                mapCenterHint,
                eventSelectLabel,
                eventSelect,
                eventStatus,
                keyLabel,
                keyInput,
                warning,
                modelLabel,
                modelSelect,
                saveSettings,
                settingsStatus,
                generate,
                status,
                interpretation,
                closureMapToggle,
                mapReview,
                results,
            );

            return {
                root,
                prompt,
                eventSelect,
                keyInput,
                modelSelect,
                generate,
                status,
                interpretation,
                results,
                closureMapToggle,
                mapReview,
                refreshEvents,
            };
        }

        async function buildContext() {
            const segmentsApi = sdk.DataModel.Segments;
            const loadedSegments = segmentsApi.getAll();
            const segmentRecords = [];
            const allowedIdSet = new Set();
            const counts = { allowed: 0, blocked: 0, cantVerify: 0, total: 0 };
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
                    if (closable) {
                        allowedIdSet.add(segment.id);
                        counts.allowed += 1;
                    } else {
                        counts.blocked += 1;
                    }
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
            return { segmentRecords, allowedIdSet, counts };
        }

        function intentJsonSchema() {
            return {
                type: "object",
                additionalProperties: false,
                properties: {
                    intents: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                roadName: { type: "string" },
                                fromCrossStreet: { type: "string" },
                                toCrossStreet: { type: "string" },
                                direction: {
                                    type: "string",
                                    enum: ["FROM_TO", "TO_FROM", "BOTH"],
                                },
                                startLocal: {
                                    type: "string",
                                    pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$",
                                },
                                endLocal: {
                                    type: "string",
                                    pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$",
                                },
                                description: { type: "string" },
                                isPermanent: { type: "boolean" },
                            },
                            required: [
                                "roadName",
                                "fromCrossStreet",
                                "toCrossStreet",
                                "direction",
                                "startLocal",
                                "endLocal",
                                "description",
                                "isPermanent",
                            ],
                        },
                    },
                    needsClarification: {
                        type: "array",
                        items: { type: "string" },
                    },
                },
                required: ["intents", "needsClarification"],
            };
        }

        function callOpenAI(prompt, model, key) {
            const now = new Date();
            const today = [
                String(now.getFullYear()).padStart(4, "0"),
                String(now.getMonth() + 1).padStart(2, "0"),
                String(now.getDate()).padStart(2, "0"),
            ].join("-");
            const systemPrompt = [
                "Parse the user's request into named road ranges; never select or invent segment IDs.",
                "Return one intent for each distinct road and contiguous cross-street range.",
                "Preserve road and cross-street names from the request as closely as possible.",
                "fromCrossStreet and toCrossStreet mark the two endpoints of the closed range. Phrasing like \"A to B\", \"from A to B\", or \"between A and B\" describes the geographic extent of the closure, not a travel direction.",
                "Default direction to BOTH: a road closure shuts the whole road in both directions. Only use FROM_TO or TO_FROM when the request explicitly limits the closure to one travel direction (e.g. \"northbound only\", \"eastbound\", \"inbound lanes\", \"one-way\"). FROM_TO means travel from fromCrossStreet toward toCrossStreet; TO_FROM is the reverse.",
                "If a road range is missing an endpoint or a time, omit that intent and explain exactly what is missing in needsClarification.",
                `The user's current calendar date is ${today}; resolve relative dates against it.`,
                "Return startLocal and endLocal in YYYY-MM-DD HH:mm format.",
                "Times are local wall-clock times at the road location, matching WME's closure form.",
                "endLocal must be later than startLocal.",
            ].join(" ");

            const requestBody = {
                model,
                temperature: 0,
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: `Closure request:\n${prompt}` },
                ],
                response_format: {
                    type: "json_schema",
                    json_schema: {
                        name: "closure_intents",
                        strict: true,
                        schema: intentJsonSchema(),
                    },
                },
            };

            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: "POST",
                    url: "https://api.openai.com/v1/chat/completions",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    data: JSON.stringify(requestBody),
                    timeout: 60000,
                    onload(response) {
                        if (response.status < 200 || response.status >= 300) {
                            let detail = response.responseText || "";
                            try {
                                const parsedError = JSON.parse(response.responseText);
                                detail = parsedError?.error?.message || detail;
                            } catch (_ignore) { /* keep raw text */ }
                            console.error(`${LOG} OpenAI HTTP ${response.status} body:`, response.responseText);
                            reject(new Error(`OpenAI request failed with HTTP ${response.status}: ${detail.slice(0, 500)}`));
                            return;
                        }
                        try {
                            const body = JSON.parse(response.responseText);
                            const content = body.choices?.[0]?.message?.content;
                            const parsed = JSON.parse(content);
                            if (!Array.isArray(parsed.intents)
                                || !Array.isArray(parsed.needsClarification)) {
                                throw new Error("The structured response did not contain intents and needsClarification arrays.");
                            }
                            resolve(parsed);
                        } catch (error) {
                            reject(new Error(`Could not read the structured OpenAI response: ${error.message}`));
                        }
                    },
                    onerror() {
                        reject(new Error("The OpenAI request failed before a response was received."));
                    },
                    ontimeout() {
                        reject(new Error("The OpenAI request timed out."));
                    },
                });
            });
        }

        function renderInterpretation(container, parsedIntent, resolverErrors, resolverDiagnostics) {
            container.replaceChildren();
            const details = element("details");
            const summary = element("summary", {}, "AI interpretation and resolver diagnostics");
            const diagnostic = {
                roadRanges: parsedIntent.intents,
                needsClarification: parsedIntent.needsClarification,
                resolverErrors,
                resolverDiagnostics,
            };
            details.append(summary, element("pre", {}, JSON.stringify(diagnostic, null, 2)));
            container.append(details);
        }

        function renderResults(container, validation, selectedIndex, onSelect) {
            container.replaceChildren();
            if (validation.proposals.length === 0 && validation.errors.length === 0) {
                container.append(element("p", {}, "The model returned no closure proposals."));
                return;
            }

            if (validation.proposals.length > 0) {
                container.append(element("h3", {}, `Valid proposals (${validation.proposals.length})`));
                const list = element("ol");
                validation.proposals.forEach((proposal, index) => {
                    const eventText = proposal.eventId ? ` · MTE ${proposal.eventId}` : " · no event";
                    const textValue = [
                        `Segment ${proposal.segmentId}`,
                        Pure.directionMap.label(proposal),
                        `${proposal.startLocal} → ${proposal.endLocal} (local at closure)`,
                        proposal.description,
                    ].join(" · ") + eventText;
                    const item = element("li");
                    const button = element(
                        "button",
                        {
                            type: "button",
                            className: `proposal-button${index === selectedIndex ? " selected" : ""}`,
                        },
                        textValue,
                    );
                    button.addEventListener("click", () => onSelect(index));
                    item.append(button);
                    list.append(item);
                });
                container.append(list);
            }

            if (validation.errors.length > 0) {
                container.append(element("h3", { className: "rejected" }, `Rejected (${validation.errors.length})`));
                const rejected = element("ul", { className: "rejected" });
                for (const error of validation.errors) rejected.append(element("li", {}, error));
                container.append(rejected);
            }
        }

        function renderMapReview(container, proposal, missingOnMap) {
            container.replaceChildren();
            if (!proposal) {
                container.append(element("p", {}, "No valid proposal is selected."));
                return;
            }
            container.append(
                element("h3", {}, `Segment ${proposal.segmentId} · Unreviewed`),
                element("p", {}, `${Pure.directionMap.label(proposal)}. The solid red cap is the closed end; the hollow cap is the open end.`),
                element("p", {}, `${proposal.startLocal} → ${proposal.endLocal}, local time at the closure location.`),
                element("p", {}, proposal.description),
            );
            if (missingOnMap) {
                container.append(element(
                    "p",
                    { className: "rejected" },
                    "This segment is no longer loaded, so its map overlay cannot be rendered.",
                ));
            }
        }

        const ui = buildUi();
        let activeValidation = { ok: true, proposals: [], errors: [] };
        let selectedProposalIndex = null;
        let proposalLayerVisible = false;
        let missingOverlaySegmentIds = new Set();

        function refreshProposalReview() {
            renderResults(
                ui.results,
                activeValidation,
                selectedProposalIndex,
                selectProposal,
            );
            try {
                const rendered = renderProposalLayer(
                    activeValidation.proposals,
                    selectedProposalIndex,
                    proposalLayerVisible,
                );
                missingOverlaySegmentIds = new Set(rendered.missingSegmentIds);
            } catch (error) {
                proposalLayerVisible = false;
                ui.closureMapToggle.disabled = true;
                ui.mapReview.replaceChildren(element(
                    "p",
                    { className: "rejected" },
                    `Closure Map could not render: ${error.message}`,
                ));
                console.error(`${LOG} Closure Map render failed:`, error);
                return;
            }
            const selectedProposal = selectedProposalIndex === null
                ? null
                : activeValidation.proposals[selectedProposalIndex];
            renderMapReview(
                ui.mapReview,
                selectedProposal,
                selectedProposal ? missingOverlaySegmentIds.has(selectedProposal.segmentId) : false,
            );
            ui.closureMapToggle.textContent = proposalLayerVisible
                ? "Hide Closure Map"
                : "Show Closure Map";
        }

        function selectProposal(index) {
            if (!Number.isInteger(index) || !activeValidation.proposals[index]) return;
            selectedProposalIndex = index;
            refreshProposalReview();
        }

        proposalSelectedHandler = selectProposal;
        ui.closureMapToggle.addEventListener("click", () => {
            proposalLayerVisible = !proposalLayerVisible;
            refreshProposalReview();
        });

        ui.generate.addEventListener("click", async () => {
            const prompt = ui.prompt.value.trim();
            const key = ui.keyInput.value.trim();
            if (!prompt) {
                ui.status.textContent = "Enter a closure request first.";
                return;
            }
            if (!key) {
                ui.status.textContent = "Enter an OpenAI API key. Saving it is optional.";
                return;
            }
            const generationMapCenter = sdk.Map.getMapCenter();
            ui.generate.disabled = true;
            ui.status.textContent = "Gathering segments from the loaded viewport…";
            try {
                const context = await buildContext();
                if (context.counts.total === 0) {
                    throw new Error("No segments are loaded in the current viewport.");
                }
                if (context.counts.allowed === 0) {
                    throw new Error(
                        `${context.counts.blocked + context.counts.cantVerify} loaded segment(s) are not closable with your permissions `
                        + `(blocked: ${context.counts.blocked}, unverifiable: ${context.counts.cantVerify}). None are available to close.`,
                    );
                }
                const excluded = context.counts.blocked + context.counts.cantVerify;
                ui.status.textContent = `Parsing road ranges against ${context.counts.allowed} closable segment(s)`
                    + (excluded > 0 ? ` (${excluded} excluded: no EDIT_CLOSURES permission)` : "")
                    + "…";
                const parsedIntent = await callOpenAI(
                    prompt,
                    ui.modelSelect.value,
                    key,
                );
                const resolved = Pure.corridor.resolve(
                    parsedIntent.intents,
                    context.segmentRecords,
                    { mapCenter: generationMapCenter },
                );
                renderInterpretation(
                    ui.interpretation,
                    parsedIntent,
                    resolved.errors,
                    resolved.diagnostics,
                );
                console.info(`${LOG} intent resolution`, {
                    parsedRoadRanges: parsedIntent.intents.length,
                    clarificationCount: parsedIntent.needsClarification.length,
                    resolvedDirectionalProposals: resolved.proposals.length,
                    resolverErrors: resolved.errors,
                    resolverDiagnostics: resolved.diagnostics,
                });
                const selectedEventId = ui.eventSelect.value || null;
                const proposalsWithEvent = resolved.proposals.map((proposal) => ({
                    ...proposal,
                    eventId: selectedEventId,
                }));
                const proposalValidation = Pure.proposalSchema.validate(
                    proposalsWithEvent,
                    context.allowedIdSet,
                );
                const clarificationErrors = parsedIntent.needsClarification.map((message) => (
                    `Needs clarification: ${message}`
                ));
                const validation = {
                    ok: proposalValidation.ok
                        && resolved.errors.length === 0
                        && clarificationErrors.length === 0,
                    proposals: proposalValidation.proposals,
                    errors: [
                        ...resolved.errors,
                        ...clarificationErrors,
                        ...proposalValidation.errors,
                    ],
                };
                activeValidation = validation;
                selectedProposalIndex = validation.proposals.length > 0 ? 0 : null;
                proposalLayerVisible = validation.proposals.length > 0;
                ui.closureMapToggle.disabled = validation.proposals.length === 0;
                refreshProposalReview();
                ui.status.textContent = validation.ok
                    ? `Resolved ${validation.proposals.length} directional closure proposal(s) through the loaded road graph. Nothing has been changed on the map.`
                    : "Some road ranges could not be resolved safely. Review the map and warnings; nothing has been changed.";
            } catch (error) {
                ui.status.textContent = error instanceof Error ? error.message : "Proposal generation failed.";
            } finally {
                ui.generate.disabled = false;
            }
        });

        const style = element("style");
        style.textContent = styles;
        document.head.append(style);

        try {
            const { tabLabel, tabPane } = await sdk.Sidebar.registerScriptTab();
            tabLabel.append(element("span", {}, "AI Closures"));
            tabPane.append(ui.root);
        } catch (_error) {
            const floating = element("div");
            floating.style.cssText = "background:white;box-shadow:0 2px 10px #0005;max-height:80vh;overflow:auto;position:fixed;right:12px;top:80px;width:340px;z-index:10000";
            floating.append(ui.root);
            document.body.append(floating);
        }
        void ui.refreshEvents();
    })().catch((error) => {
        const message = error instanceof Error ? error.message : "Unknown initialization error";
        console.error(`${LOG} could not start:`, error);
        const notice = document.createElement("div");
        notice.textContent = `WME AI Closures could not start: ${message} (see console for details)`;
        notice.style.cssText = "background:#a12622;color:white;padding:8px;position:fixed;right:10px;top:70px;z-index:10000";
        document.body.append(notice);
    });
}

if (typeof module!=="undefined" && module.exports){ module.exports={Pure}; }
