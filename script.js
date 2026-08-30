// ==UserScript==
// @name         WME AI Closures
// @namespace    secured/wme-ai-closures
// @version      0.3.2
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

            if (!["FORWARD", "REVERSE", "BOTH"].includes(raw.direction)) {
                proposalErrors.push("direction must be FORWARD, REVERSE, or BOTH");
            }
            if (typeof raw.isPermanent !== "boolean") {
                proposalErrors.push("isPermanent must be a boolean");
            }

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
        if (proposal?.direction === "BOTH") return "Both directions";
        if (proposal?.direction === "FORWARD") return "Forward (A→B)";
        return "Reverse (B→A)";
    }

    function expandDirections(proposal) {
        if (proposal?.direction === "BOTH") {
            return [{ isForward: true }, { isForward: false }];
        }
        if (proposal?.direction === "REVERSE") return [{ isForward: false }];
        return [{ isForward: true }];
    }

    function buildRoadClosureRequests(options = {}) {
        const requests = [];
        const skipped = [];
        if (!options || typeof options !== "object") return { requests, skipped };

        const proposals = Array.isArray(options.proposals) ? options.proposals : [];
        const segmentNodes = options.segmentNodes;
        const resolveNodeClosed = typeof options.isNodeClosed === "function"
            ? options.isNodeClosed
            : () => false;
        const getSegmentNodes = (segmentId) => {
            if (segmentNodes instanceof Map) return segmentNodes.get(segmentId);
            if (segmentNodes && typeof segmentNodes === "object") {
                return segmentNodes[segmentId];
            }
            return undefined;
        };

        proposals.forEach((proposal, proposalIndex) => {
            const segmentId = proposal?.segmentId;
            const nodes = getSegmentNodes(segmentId);
            if (!nodes || typeof nodes !== "object") {
                skipped.push({ segmentId, reason: "segment not loaded" });
                return;
            }
            for (const unit of expandDirections(proposal)) {
                const travelStartNodeId = unit.isForward
                    ? nodes.fromNodeId
                    : nodes.toNodeId;
                let fromNodeClosed = false;
                // WME only supports node closures on a two-way road closure.
                // Keep this as an apply-time invariant so stale or malformed UI
                // state can never leak a node closure onto a one-way request.
                if (proposal?.direction === "BOTH") {
                    try {
                        fromNodeClosed = Boolean(resolveNodeClosed(
                            travelStartNodeId,
                            proposal,
                            proposalIndex,
                        ));
                    } catch (_error) {
                        fromNodeClosed = false;
                    }
                }
                requests.push({
                    description: typeof proposal?.description === "string"
                        ? proposal.description
                        : "",
                    endDate: proposal?.endDate,
                    fromNodeClosed,
                    isForward: unit.isForward,
                    isPermanent: options.isPermanent,
                    segmentId,
                    startDate: proposal?.startDate,
                    trafficEventId: options.trafficEventId !== undefined
                        ? options.trafficEventId
                        : (proposal?.eventId ?? null),
                });
            }
        });

        return { requests, skipped };
    }

    function nodeClosureModel(proposals, segmentIndex, includedIndexes = null) {
        const incidentSegmentIdsByNode = new Map();
        const proposalIndexesByNode = new Map();
        if (!Array.isArray(proposals)) return [];
        const includeProposal = includedIndexes instanceof Set
            ? (index) => includedIndexes.has(index)
            : () => true;

        const getSegment = (segmentId) => {
            if (segmentIndex instanceof Map) return segmentIndex.get(segmentId);
            if (segmentIndex && typeof segmentIndex === "object") return segmentIndex[segmentId];
            return undefined;
        };
        proposals.forEach((proposal, proposalIndex) => {
            // A node marker represents fromNodeClosed, which WME exposes only
            // for two-way closures. One-way proposals must not contribute a
            // marker even when another proposal touches the same physical node.
            if (!includeProposal(proposalIndex)
                || proposal?.direction !== "BOTH"
                || !Number.isFinite(proposal.segmentId)) return;
            const segment = getSegment(proposal.segmentId);
            if (!segment) return;
            for (const nodeId of [segment.fromNodeId, segment.toNodeId]) {
                if (!Number.isFinite(nodeId)) continue;
                if (!incidentSegmentIdsByNode.has(nodeId)) {
                    incidentSegmentIdsByNode.set(nodeId, new Set());
                    proposalIndexesByNode.set(nodeId, []);
                }
                incidentSegmentIdsByNode.get(nodeId).add(proposal.segmentId);
                proposalIndexesByNode.get(nodeId).push(proposalIndex);
            }
        });

        return [...incidentSegmentIdsByNode.entries()]
            .sort(([leftNodeId], [rightNodeId]) => leftNodeId - rightNodeId)
            .map(([nodeId, incidentSegmentIds]) => {
                const sortedSegmentIds = [...incidentSegmentIds].sort((left, right) => left - right);
                return {
                    nodeId,
                    incidentSegmentIds: sortedSegmentIds,
                    proposalIndexes: proposalIndexesByNode.get(nodeId),
                    count: sortedSegmentIds.length,
                    autoClosed: sortedSegmentIds.length >= 2,
                };
            });
    }

    function resolveWmeCommands(page, wme = page?.W) {
        // WME historically exposed the Backbone.Radio command channel as
        // W.commands. Current builds still use the same channel internally but
        // no longer attach that alias to W.
        const legacyCommands = wme?.commands;
        if (typeof legacyCommands?.request === "function") return legacyCommands;

        const radio = page?.Backbone?.Radio;
        if (typeof radio?.channel !== "function") return null;
        const commands = radio.channel("commands");
        return typeof commands?.request === "function" ? commands : null;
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

    function expandSchedule(startLocal, endLocal, recurrence) {
        let startMs;
        let endMs;
        try {
            startMs = parseLocalDateTime(startLocal);
        } catch (error) {
            return { windows: [], exceptions: [], runs: [], error: `startLocal ${error.message}` };
        }
        try {
            endMs = parseLocalDateTime(endLocal);
        } catch (error) {
            return { windows: [], exceptions: [], runs: [], error: `endLocal ${error.message}` };
        }
        if (endMs <= startMs) {
            return {
                windows: [],
                exceptions: [],
                runs: [],
                error: "endLocal must be later than startLocal",
            };
        }
        if (recurrence === null) {
            const window = { startLocal, endLocal };
            return { windows: [window], exceptions: [], runs: [[window]], error: null };
        }

        const weekdayIndexes = Object.freeze({
            SU: 0,
            MO: 1,
            TU: 2,
            WE: 3,
            TH: 4,
            FR: 5,
            SA: 6,
        });
        if (!Array.isArray(recurrence?.daysOfWeek)
            || recurrence.daysOfWeek.length === 0
            || recurrence.daysOfWeek.some((token) => !hasOwn(weekdayIndexes, token))) {
            return {
                windows: [],
                exceptions: [],
                runs: [],
                error: "recurrence.daysOfWeek must be a non-empty list of MO,TU,WE,TH,FR,SA,SU",
            };
        }
        if (typeof recurrence.untilDate !== "string"
            || !/^\d{4}-\d{2}-\d{2}$/.test(recurrence.untilDate)) {
            return {
                windows: [],
                exceptions: [],
                runs: [],
                error: "recurrence.untilDate must use YYYY-MM-DD format",
            };
        }

        let untilMs;
        try {
            untilMs = parseLocalDateTime(`${recurrence.untilDate} 23:59`);
        } catch (error) {
            return {
                windows: [],
                exceptions: [],
                runs: [],
                error: `recurrence.untilDate ${error.message}`,
            };
        }
        if (untilMs < startMs) {
            return {
                windows: [],
                exceptions: [],
                runs: [],
                error: "recurrence.untilDate must not be before the start date",
            };
        }

        const durationMs = endMs - startMs;
        const start = new Date(startMs);
        const startYear = start.getUTCFullYear();
        const startMonth = start.getUTCMonth();
        const startDay = start.getUTCDate();
        const startHour = start.getUTCHours();
        const startMinute = start.getUTCMinutes();
        const includedWeekdays = new Set(recurrence.daysOfWeek.map((token) => (
            weekdayIndexes[token]
        )));
        const exceptionByDate = new Map(
            (Array.isArray(recurrence.exceptions) ? recurrence.exceptions : [])
                .map((exception) => [exception?.date, exception]),
        );
        const windows = [];
        const exceptions = [];
        const runs = [];
        let currentRun = [];
        let baseOccurrenceCount = 0;

        const closeCurrentRun = () => {
            if (currentRun.length > 0) runs.push(currentRun);
            currentRun = [];
        };

        for (let dayOffset = 0; ; dayOffset += 1) {
            const winStartMs = Date.UTC(
                startYear,
                startMonth,
                startDay + dayOffset,
                startHour,
                startMinute,
            );
            if (winStartMs > untilMs) break;
            if (!includedWeekdays.has(new Date(winStartMs).getUTCDay())) continue;
            if (baseOccurrenceCount >= 366) {
                return {
                    windows: [],
                    exceptions: [],
                    runs: [],
                    error: "recurring schedule expands to more than 366 closures; narrow the date range",
                };
            }
            baseOccurrenceCount += 1;
            const occurrenceStartLocal = formatLocalDateTime(winStartMs);
            const occurrenceEndLocal = formatLocalDateTime(winStartMs + durationMs);
            const date = occurrenceStartLocal.slice(0, 10);
            const exception = exceptionByDate.get(date);
            if (exception?.skip === true) {
                closeCurrentRun();
                continue;
            }
            if (exception?.skip === false
                && (exception.direction !== null || exception.description !== null)) {
                closeCurrentRun();
                exceptions.push({
                    date,
                    startLocal: occurrenceStartLocal,
                    endLocal: occurrenceEndLocal,
                    direction: exception.direction,
                    description: exception.description,
                });
                continue;
            }
            const window = {
                startLocal: occurrenceStartLocal,
                endLocal: occurrenceEndLocal,
            };
            windows.push(window);
            currentRun.push(window);
        }
        closeCurrentRun();

        if (windows.length === 0 && exceptions.length === 0) {
            return {
                windows: [],
                exceptions: [],
                runs: [],
                error: "recurrence produced no closures in the given date range",
            };
        }
        return { windows, exceptions, runs, error: null };
    }

    // A recurrence that covers all seven weekdays with a full-day (00:00-23:59)
    // window is a continuous closure, not a repeating one — the road never
    // reopens. Collapse it to a single closure spanning the whole date range so
    // the user sees one uninterrupted closure instead of N daily closures with a
    // one-minute reopen gap each midnight. Returns the (possibly rewritten)
    // { startLocal, endLocal, recurrence } triple; anything not matching the
    // pattern passes through untouched.
    const ALL_WEEKDAYS = Object.freeze(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
    function collapseContinuousRecurrence(startLocal, endLocal, recurrence) {
        if (!recurrence || !Array.isArray(recurrence.daysOfWeek)) {
            return { startLocal, endLocal, recurrence: recurrence ?? null };
        }
        // Do not collapse when specific days are skipped — those gaps are real.
        if (Array.isArray(recurrence.exceptions) && recurrence.exceptions.length > 0) {
            return { startLocal, endLocal, recurrence };
        }
        const days = new Set(recurrence.daysOfWeek);
        const coversEveryDay = ALL_WEEKDAYS.every((day) => days.has(day));
        if (!coversEveryDay) {
            return { startLocal, endLocal, recurrence };
        }
        const startDate = startLocal.slice(0, 10);
        const startTime = startLocal.slice(11);
        const endDate = endLocal.slice(0, 10);
        const endTime = endLocal.slice(11);
        const isFullDayWindow = startTime === "00:00"
            && endTime === "23:59"
            && startDate === endDate;
        if (!isFullDayWindow || typeof recurrence.untilDate !== "string") {
            return { startLocal, endLocal, recurrence };
        }
        return {
            startLocal: `${startDate} 00:00`,
            endLocal: `${recurrence.untilDate} 23:59`,
            recurrence: null,
        };
    }

    const SCHEDULE_DAY_ORDER = Object.freeze(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
    const SCHEDULE_DAY_LABELS = Object.freeze({
        MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun",
    });
    const SCHEDULE_MONTH_LABELS = Object.freeze([
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]);

    function scheduleTimeText(value) {
        const match = /^(\d{2}):(\d{2})$/.exec(value || "");
        if (!match) return value || "";
        const hour = Number(match[1]);
        const displayHour = hour % 12 || 12;
        return `${displayHour}:${match[2]} ${hour < 12 ? "AM" : "PM"}`;
    }

    function scheduleDayText(daysOfWeek) {
        const included = new Set(Array.isArray(daysOfWeek) ? daysOfWeek : []);
        const ordered = SCHEDULE_DAY_ORDER.filter((day) => included.has(day));
        if (ordered.length === SCHEDULE_DAY_ORDER.length) return "Daily";
        if (ordered.length >= 3) {
            const indexes = ordered.map((day) => SCHEDULE_DAY_ORDER.indexOf(day));
            const contiguous = indexes.every((index, position) => (
                position === 0 || index === indexes[position - 1] + 1
            ));
            if (contiguous) {
                return `${SCHEDULE_DAY_LABELS[ordered[0]]}–${SCHEDULE_DAY_LABELS[ordered[ordered.length - 1]]}`;
            }
        }
        return ordered.map((day) => SCHEDULE_DAY_LABELS[day]).join(", ");
    }

    function scheduleDateText(value) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
        if (!match) return value || "";
        return `${SCHEDULE_MONTH_LABELS[Number(match[2]) - 1]} ${Number(match[3])}`;
    }

    function compactTime(value) {
        const match = /^(\d{2}):(\d{2})$/.exec(value || "");
        if (!match) return value || "";
        const hour = Number(match[1]);
        return `${hour % 12 || 12}:${match[2]}${hour < 12 ? "am" : "pm"}`;
    }

    function monthYear(value) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
        if (!match) return value || "";
        return `${SCHEDULE_MONTH_LABELS[Number(match[2]) - 1]} ${match[1]}`;
    }

    const WEEKDAY_LABELS = Object.freeze([
        "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat",
    ]);

    function weekdayLabel(value) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
        if (!match) return "";
        const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
        return WEEKDAY_LABELS[day];
    }

    function buildDescription({ mode, summary, reason, customText } = {}) {
        const trimmedReason = typeof reason === "string" ? reason.trim() : "";
        if (mode === "simple") return trimmedReason;
        if (mode === "custom" || (typeof mode === "string" && mode.startsWith("custom:"))) {
            return typeof customText === "string" ? customText : "";
        }

        const schedule = summary && typeof summary === "object" ? summary : {};
        const reasonSuffix = trimmedReason ? `, ${trimmedReason}` : "";

        const dateWithWeekday = (dateValue) => {
            const label = weekdayLabel(dateValue);
            const monthDay = scheduleDateText(dateValue);
            if (!monthDay) return "";
            return label ? `${label} ${monthDay}` : monthDay;
        };

        // Recurring: keep the day/time schedule; never a road name or start date.
        if (schedule.recurring) {
            const includedDays = new Set(Array.isArray(schedule.daysOfWeek)
                ? schedule.daysOfWeek
                : []);
            const isExactly = (days) => includedDays.size === days.length
                && days.every((day) => includedDays.has(day));
            let daysPart;
            if (isExactly(["MO", "TU", "WE", "TH", "FR"])) daysPart = "Weekdays";
            else if (isExactly(["SA", "SU"])) daysPart = "Weekends";
            else if (isExactly(SCHEDULE_DAY_ORDER)) daysPart = "Daily";
            else daysPart = scheduleDayText(schedule.daysOfWeek);
            const timePart = `${compactTime(schedule.dailyStart)}–${compactTime(schedule.dailyEnd)}`
                + (schedule.crossesMidnight ? " (next day)" : "");
            const untilDate = schedule.lastDate && schedule.lastDate !== schedule.firstDate
                ? dateWithWeekday(schedule.lastDate)
                : "";
            const untilPart = untilDate ? ` until ${untilDate}` : "";
            return `Closed ${daysPart} ${timePart}${untilPart}${reasonSuffix}`;
        }

        // One-off: the driver only needs to know when it reopens.
        const endLocal = typeof schedule.endLocal === "string" ? schedule.endLocal : "";
        const endDate = endLocal.slice(0, 10);
        const endTime = endLocal.slice(11);
        const endLabel = endDate
            ? `${compactTime(endTime)} ${dateWithWeekday(endDate)}`.trim()
            : "";
        return endLabel
            ? `Closed until ${endLabel}${reasonSuffix}`
            : `Closed${reasonSuffix}`;
    }

    function summarizeSchedule(proposals) {
        if (!Array.isArray(proposals)) return [];
        const grouped = new Map();

        proposals.forEach((proposal, index) => {
            if (!proposal || typeof proposal !== "object") return;
            const hasGroup = proposal.group && typeof proposal.group === "object";
            const group = hasGroup ? proposal.group : {
                id: `single-${proposal.segmentId}-${proposal.startLocal}`,
                roadName: null,
                fromCrossStreet: null,
                toCrossStreet: null,
                recurring: false,
                daysOfWeek: null,
                dailyStart: proposal.startLocal?.slice(11) || "",
                dailyEnd: proposal.endLocal?.slice(11) || "",
                firstDate: proposal.startLocal?.slice(0, 10) || "",
                lastDate: proposal.startLocal?.slice(0, 10) || "",
                crossesMidnight: (proposal.endLocal?.slice(0, 10) || "")
                    > (proposal.startLocal?.slice(0, 10) || ""),
                endLocal: proposal.endLocal || "",
            };
            const key = hasGroup ? `group-${group.id}` : `singleton-${index}`;
            if (!grouped.has(key)) grouped.set(key, { group, proposals: [] });
            grouped.get(key).proposals.push(proposal);
        });

        return [...grouped.values()].map(({ group, proposals: groupProposals }) => {
            const segmentIds = [...new Set(groupProposals
                .map((proposal) => proposal.segmentId)
                .filter((segmentId) => Number.isFinite(segmentId)))]
                .sort((left, right) => left - right);
            const directions = new Set(groupProposals.map((proposal) => proposal.direction));
            const direction = directions.size === 1 ? [...directions][0] : "MIXED";
            const directionLabel = ({
                BOTH: "Two-way",
                FORWARD: "One-way (A→B)",
                REVERSE: "One-way (B→A)",
                MIXED: "Mixed directions",
            })[direction] ?? direction;
            const timeRange = `${scheduleTimeText(group.dailyStart)}–${scheduleTimeText(group.dailyEnd)}`
                + (group.crossesMidnight ? " (next day)" : "");
            const firstYear = group.firstDate?.slice(0, 4) || "";
            const lastYear = group.lastDate?.slice(0, 4) || "";
            const scheduleText = group.firstDate === group.lastDate
                ? `${scheduleDateText(group.firstDate)}, ${firstYear} · ${timeRange}`
                : (group.recurring
                    ? `${scheduleDayText(group.daysOfWeek)} ${timeRange} · ${scheduleDateText(group.firstDate)} – ${scheduleDateText(group.lastDate)}, ${lastYear}`
                    : `${scheduleDateText(group.firstDate)}, ${firstYear} · ${timeRange}`);
            const crossStreetRange = group.fromCrossStreet && group.toCrossStreet
                ? ` · ${group.fromCrossStreet} → ${group.toCrossStreet}`
                : "";
            const segmentCount = segmentIds.length;
            const closureCount = groupProposals.length;
            // Occurrences per segment: for uniform recurring/manual groups every
            // segment carries the same window count, so this reads as
            // "N closures × M segments" (total = N × M). Falls back to the raw
            // total when the group is uneven.
            const occurrenceCount = segmentCount > 0 && closureCount % segmentCount === 0
                ? closureCount / segmentCount
                : closureCount;
            const roadNameFuzzy = group.roadNameFuzzy ?? null;
            const fromCrossStreetFuzzy = group.fromCrossStreetFuzzy ?? null;
            const toCrossStreetFuzzy = group.toCrossStreetFuzzy ?? null;
            const fuzzyBadges = [roadNameFuzzy, fromCrossStreetFuzzy, toCrossStreetFuzzy]
                .filter(Boolean)
                .map(({ query, matched }) => (
                    typeof matched === "string" && matched.length > 0
                        ? `≈ ${query} → ${matched}`
                        : `≈ ${query} (fuzzy match)`
                ));
            return {
                groupId: group.id,
                corridorId: group.corridorId ?? group.id,
                roadName: group.roadName ?? null,
                fromCrossStreet: group.fromCrossStreet ?? null,
                toCrossStreet: group.toCrossStreet ?? null,
                roadNameFuzzy,
                fromCrossStreetFuzzy,
                toCrossStreetFuzzy,
                fuzzyBadges,
                recurring: Boolean(group.recurring),
                daysOfWeek: group.daysOfWeek ?? null,
                dailyStart: group.dailyStart,
                dailyEnd: group.dailyEnd,
                firstDate: group.firstDate,
                lastDate: group.lastDate,
                crossesMidnight: Boolean(group.crossesMidnight),
                endLocal: group.endLocal ?? "",
                segmentIds,
                segmentCount,
                closureCount,
                occurrenceCount,
                direction,
                directionLabel,
                rangeText: group.roadName
                    ? `${group.roadName}${crossStreetRange}`
                    : `${segmentCount} segment${segmentCount === 1 ? "" : "s"}`,
                scheduleText,
                countText: `${occurrenceCount} closure${occurrenceCount === 1 ? "" : "s"}`
                    + (segmentCount === 1 ? "" : ` × ${segmentCount} segments`),
            };
        });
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

    const ORDINAL_WORD_TO_DIGIT = Object.freeze({
        first: "1st", second: "2nd", third: "3rd", fourth: "4th", fifth: "5th",
        sixth: "6th", seventh: "7th", eighth: "8th", ninth: "9th", tenth: "10th",
        eleventh: "11th", twelfth: "12th", thirteenth: "13th", fourteenth: "14th",
        fifteenth: "15th", sixteenth: "16th", seventeenth: "17th",
        eighteenth: "18th", nineteenth: "19th", twentieth: "20th",
        thirtieth: "30th", fortieth: "40th", fiftieth: "50th", sixtieth: "60th",
        seventieth: "70th", eightieth: "80th", ninetieth: "90th",
        hundredth: "100th",
    });

    const TENS_WORD_TO_NUMBER = Object.freeze({
        twenty: 20, thirty: 30, forty: 40, fifty: 50,
        sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    });

    const ONES_ORDINAL_TO_DIGIT = Object.freeze({
        first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
        sixth: 6, seventh: 7, eighth: 8, ninth: 9,
    });

    const ROAD_TYPE_SUFFIXES = new Set([
        "ave", "blvd", "cir", "ct", "cres", "dr", "expy", "ext", "fwy",
        "gdns", "grv", "hts", "hwy", "ln", "mt", "mtn", "pkwy", "pl",
        "rd", "rte", "sq", "st", "ter", "trl", "xing", "aly", "byp",
        "conn", "cl",
    ]);

    function digitOrdinalSuffix(value) {
        const modulo100 = value % 100;
        if (modulo100 >= 11 && modulo100 <= 13) return "th";
        if (value % 10 === 1) return "st";
        if (value % 10 === 2) return "nd";
        if (value % 10 === 3) return "rd";
        return "th";
    }

    function normalizeRoadName(value) {
        if (typeof value !== "string") return "";
        const cleanedTokens = value.normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .trim()
            .split(/\s+/)
            .filter(Boolean);
        const ordinalTokens = [];
        for (let index = 0; index < cleanedTokens.length; index += 1) {
            const tensToken = cleanedTokens[index];
            const onesToken = cleanedTokens[index + 1];
            if (Object.hasOwn(TENS_WORD_TO_NUMBER, tensToken)
                && Object.hasOwn(ONES_ORDINAL_TO_DIGIT, onesToken)) {
                const tens = TENS_WORD_TO_NUMBER[tensToken];
                const ones = ONES_ORDINAL_TO_DIGIT[onesToken];
                const ordinal = tens + ones;
                ordinalTokens.push(`${ordinal}${digitOrdinalSuffix(ordinal)}`);
                index += 1;
            } else {
                ordinalTokens.push(cleanedTokens[index]);
            }
        }
        return ordinalTokens
            .map((token) => {
                if (Object.hasOwn(ORDINAL_WORD_TO_DIGIT, token)) {
                    return ORDINAL_WORD_TO_DIGIT[token];
                }
                return ROAD_TOKEN_ALIASES[token] || token;
            })
            .join(" ");
    }

    function levenshteinDistance(left, right) {
        if (left === right) return 0;
        if (left.length === 0) return right.length;
        if (right.length === 0) return left.length;
        let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
        for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
            const current = [leftIndex];
            for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
                const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
                current[rightIndex] = Math.min(
                    current[rightIndex - 1] + 1,
                    previous[rightIndex] + 1,
                    previous[rightIndex - 1] + substitutionCost,
                );
            }
            previous = current;
        }
        return previous[right.length];
    }

    function isConservativeTypoMatch(queryNorm, candidateNorm) {
        if (!queryNorm || !candidateNorm || queryNorm === candidateNorm) return false;
        const distance = levenshteinDistance(queryNorm, candidateNorm);
        const maxLength = Math.max(queryNorm.length, candidateNorm.length);
        const allowed = maxLength <= 5 ? 1 : 2;
        const ratio = 1 - distance / maxLength;
        return distance > 0 && distance <= allowed && ratio >= 0.85;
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

    // A divided road is drawn in WME as two parallel one-way carriageways that
    // carry the same name and meet the same cross streets. Their perpendicular
    // separation (a median strip's width, tens of metres) is far smaller than
    // the block spacing that separates two genuinely distinct roads, so we use
    // that separation to tell "opposite carriageway" from "different corridor".
    const DIVIDED_ROAD_SEPARATION_METERS = 45;

    function pathVertexCoordinates(path) {
        const coordinates = [];
        for (const edge of path) {
            const points = edge.segment.geometry?.coordinates;
            if (!Array.isArray(points)) continue;
            for (const point of points) {
                if (Array.isArray(point)
                    && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
                    coordinates.push(point);
                }
            }
        }
        return coordinates;
    }

    function pointToPolylineMeters(point, projectedPolyline) {
        if (projectedPolyline.length === 0) return Infinity;
        if (projectedPolyline.length === 1) {
            return Math.hypot(point.x - projectedPolyline[0].x, point.y - projectedPolyline[0].y);
        }
        let shortestDistance = Infinity;
        for (let index = 1; index < projectedPolyline.length; index += 1) {
            const start = projectedPolyline[index - 1];
            const end = projectedPolyline[index];
            const dx = end.x - start.x;
            const dy = end.y - start.y;
            const lengthSquared = dx * dx + dy * dy;
            const fraction = lengthSquared === 0
                ? 0
                : Math.max(0, Math.min(1,
                    ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
            shortestDistance = Math.min(
                shortestDistance,
                Math.hypot(point.x - (start.x + fraction * dx), point.y - (start.y + fraction * dy)),
            );
        }
        return shortestDistance;
    }

    // Median perpendicular separation between two paths, projected onto a local
    // equirectangular plane. Median (not max) tolerates the carriageways
    // converging where they meet the shared cross-street intersections.
    function pathSeparationMeters(pathA, pathB) {
        const coordinatesA = pathVertexCoordinates(pathA);
        const coordinatesB = pathVertexCoordinates(pathB);
        if (coordinatesA.length === 0 || coordinatesB.length === 0) return Infinity;

        const earthRadiusMeters = 6371008.8;
        const radiansPerDegree = Math.PI / 180;
        const referenceLat = (coordinatesA[0][1] + coordinatesB[0][1]) / 2;
        const longitudeScale = Math.cos(referenceLat * radiansPerDegree);
        const project = (coordinate) => ({
            x: coordinate[0] * radiansPerDegree * earthRadiusMeters * longitudeScale,
            y: coordinate[1] * radiansPerDegree * earthRadiusMeters,
        });
        const projectedA = coordinatesA.map(project);
        const projectedB = coordinatesB.map(project);

        const separations = [
            ...projectedA.map((point) => pointToPolylineMeters(point, projectedB)),
            ...projectedB.map((point) => pointToPolylineMeters(point, projectedA)),
        ].sort((left, right) => left - right);
        return separations[Math.floor(separations.length / 2)];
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
            const collapsed = collapseContinuousRecurrence(
                intent.startLocal,
                intent.endLocal,
                intent.recurrence ?? null,
            );
            const scheduleResult = expandSchedule(
                collapsed.startLocal,
                collapsed.endLocal,
                collapsed.recurrence,
            );
            if (scheduleResult.error) {
                errors.push(`${prefix}: ${scheduleResult.error}`);
                return;
            }
            const { runs, exceptions } = scheduleResult;
            const corridorId = `corridor-${intentIndex}`;
            const baseGroups = runs.map((run, runIndex) => {
                const first = run[0];
                const last = run[run.length - 1];
                return {
                    id: `${corridorId}-run-${runIndex}`,
                    corridorId,
                    isException: false,
                    roadName: intent.roadName ?? null,
                    fromCrossStreet: intent.fromCrossStreet ?? null,
                    toCrossStreet: intent.toCrossStreet ?? null,
                    roadNameFuzzy: null,
                    fromCrossStreetFuzzy: null,
                    toCrossStreetFuzzy: null,
                    recurring: collapsed.recurrence !== null,
                    daysOfWeek: collapsed.recurrence?.daysOfWeek ?? null,
                    dailyStart: first.startLocal.slice(11),
                    dailyEnd: first.endLocal.slice(11),
                    firstDate: first.startLocal.slice(0, 10),
                    lastDate: last.startLocal.slice(0, 10),
                    crossesMidnight: first.endLocal.slice(0, 10) > first.startLocal.slice(0, 10),
                    endLocal: last.endLocal,
                };
            });
            const exceptionGroups = new Map(exceptions.map((exception) => [
                exception.date,
                {
                    id: `${corridorId}-exc-${exception.date}`,
                    corridorId,
                    isException: true,
                    roadName: intent.roadName ?? null,
                    fromCrossStreet: intent.fromCrossStreet ?? null,
                    toCrossStreet: intent.toCrossStreet ?? null,
                    roadNameFuzzy: null,
                    fromCrossStreetFuzzy: null,
                    toCrossStreetFuzzy: null,
                    recurring: false,
                    daysOfWeek: null,
                    dailyStart: exception.startLocal.slice(11),
                    dailyEnd: exception.endLocal.slice(11),
                    firstDate: exception.date,
                    lastDate: exception.date,
                    crossesMidnight: exception.endLocal.slice(0, 10)
                        > exception.startLocal.slice(0, 10),
                    endLocal: exception.endLocal,
                },
            ]));
            if (typeof intent.description !== "string" || typeof intent.isPermanent !== "boolean") {
                errors.push(`${prefix}: description and isPermanent are invalid.`);
                return;
            }

            let roadNameFuzzy = null;
            let fromCrossStreetFuzzy = null;
            let toCrossStreetFuzzy = null;
            const exactSegments = segmentRecords.filter((segment) => (
                segmentMatchesRoad(segment, roadName)
            ));
            let corridorSegments = exactSegments;
            if (exactSegments.length === 0) {
                const aliasesByNormalizedName = new Map();
                for (const segment of segmentRecords) {
                    if (!Array.isArray(segment.aliases)) continue;
                    for (const alias of segment.aliases) {
                        const normalizedAlias = normalizeRoadName(alias);
                        if (normalizedAlias && !aliasesByNormalizedName.has(normalizedAlias)) {
                            aliasesByNormalizedName.set(normalizedAlias, alias);
                        }
                    }
                }
                const matchingNames = [...aliasesByNormalizedName.keys()].filter((candidate) => (
                    isConservativeTypoMatch(roadName, candidate)
                ));
                if (matchingNames.length > 1) {
                    const sortedList = matchingNames
                        .map((candidate) => aliasesByNormalizedName.get(candidate) || candidate)
                        .sort((left, right) => left.localeCompare(right));
                    errors.push(`${prefix}: "${intent.roadName}" is close to multiple loaded road names (${sortedList.join(", ")}); please correct the spelling or use a more exact name.`);
                    return;
                }
                if (matchingNames.length === 1) {
                    const chosenNorm = matchingNames[0];
                    corridorSegments = segmentRecords.filter((segment) => (
                        segmentMatchesRoad(segment, chosenNorm)
                    ));
                    roadNameFuzzy = {
                        query: intent.roadName,
                        matched: aliasesByNormalizedName.get(chosenNorm),
                    };
                    diagnostic.roadNameFuzzy = roadNameFuzzy;
                }
            }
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
                if (crossStreetBase) {
                    let matchedName = null;
                    const fuzzyNodes = [...corridorNodeIds].filter((nodeId) => (
                        (incidentByNode.get(nodeId) || []).some((segment) => (
                            !corridorSegmentIds.has(segment.id)
                            && Array.isArray(segment.aliases)
                            && segment.aliases.some((alias) => {
                                const matches = crossStreetBaseName(alias) === crossStreetBase;
                                if (matches && matchedName === null) matchedName = alias;
                                return matches;
                            })
                        ))
                    ));
                    if (fuzzyNodes.length > 0) {
                        return { nodes: fuzzyNodes, fuzzy: true, matchedName };
                    }
                }

                const incidentAliases = new Map();
                for (const nodeId of corridorNodeIds) {
                    for (const segment of incidentByNode.get(nodeId) || []) {
                        if (corridorSegmentIds.has(segment.id) || !Array.isArray(segment.aliases)) {
                            continue;
                        }
                        for (const alias of segment.aliases) {
                            const normalizedAlias = normalizeRoadName(alias);
                            if (!normalizedAlias) continue;
                            if (!incidentAliases.has(normalizedAlias)) {
                                incidentAliases.set(normalizedAlias, { matchedName: alias, nodes: new Set() });
                            }
                            incidentAliases.get(normalizedAlias).nodes.add(nodeId);
                        }
                    }
                }
                const matchingNames = [...incidentAliases.keys()].filter((candidate) => (
                    isConservativeTypoMatch(crossStreetName, candidate)
                ));
                if (matchingNames.length !== 1) return { nodes: [], fuzzy: false };
                const match = incidentAliases.get(matchingNames[0]);
                return { nodes: [...match.nodes], fuzzy: true, matchedName: match.matchedName };
            };
            const startIntersection = intersectionNodes(fromCrossStreet, intent.fromCrossStreet);
            const endIntersection = intersectionNodes(toCrossStreet, intent.toCrossStreet);
            const startNodes = startIntersection.nodes;
            const endNodes = endIntersection.nodes;
            if (startIntersection.fuzzy) {
                diagnostic.fromCrossStreetFuzzy = true;
                fromCrossStreetFuzzy = {
                    query: intent.fromCrossStreet,
                    matched: startIntersection.matchedName ?? null,
                };
                if (startIntersection.matchedName) {
                    diagnostic.fromCrossStreetMatch = fromCrossStreetFuzzy;
                }
            }
            if (endIntersection.fuzzy) {
                diagnostic.toCrossStreetFuzzy = true;
                toCrossStreetFuzzy = {
                    query: intent.toCrossStreet,
                    matched: endIntersection.matchedName ?? null,
                };
                if (endIntersection.matchedName) {
                    diagnostic.toCrossStreetMatch = toCrossStreetFuzzy;
                }
            }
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

            for (const group of [...baseGroups, ...exceptionGroups.values()]) {
                group.roadNameFuzzy = roadNameFuzzy;
                group.fromCrossStreetFuzzy = fromCrossStreetFuzzy;
                group.toCrossStreetFuzzy = toCrossStreetFuzzy;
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
            const resolveEdgeDirection = (edge, directionValue) => {
                const forwardAlongPath = edge.segment.fromNodeId === edge.fromNodeId;
                const forwardExists = Boolean(edge.segment.isAtoB || edge.segment.isTwoWay);
                const reverseExists = Boolean(edge.segment.isBtoA || edge.segment.isTwoWay);
                const alongPathDirection = forwardAlongPath ? "FORWARD" : "REVERSE";
                const oppositeDirection = forwardAlongPath ? "REVERSE" : "FORWARD";
                let direction;
                if (directionValue === "FROM_TO") direction = alongPathDirection;
                else if (directionValue === "TO_FROM") direction = oppositeDirection;
                else if (forwardExists && reverseExists) direction = "BOTH";
                else if (forwardExists) direction = "FORWARD";
                else if (reverseExists) direction = "REVERSE";
                else return { unavailable: true };

                const directionExists = direction === "BOTH"
                    || (direction === "FORWARD" ? forwardExists : reverseExists);
                return directionExists ? { direction } : { unavailable: true };
            };

            const selectedCandidate = uniqueCandidates[0];
            const selectedSegmentIds = new Set(selectedCandidate.path.map((edge) => edge.segment.id));
            // A rival is another loaded path that joins the same two cross
            // streets, shares no segment with the selected one, and is about as
            // short and as near the map center. The opposite carriageway of a
            // divided road is exactly such a rival, so before treating rivals
            // as an ambiguity we split them into parallel carriageways (which we
            // want to close together) and genuinely divergent routes.
            const rivals = uniqueCandidates.slice(1).filter((candidate) => (
                candidate.path.every((edge) => !selectedSegmentIds.has(edge.segment.id))
                && candidate.distance <= selectedCandidate.distance * 1.1 + 20
                && (!mapAnchor
                    || candidate.mapCenterDistance <= selectedCandidate.mapCenterDistance + 250)
            ));
            const parallelRivals = rivals.filter((candidate) => (
                pathSeparationMeters(selectedCandidate.path, candidate.path)
                    <= DIVIDED_ROAD_SEPARATION_METERS
            ));
            const divergentRival = rivals.find((candidate) => !parallelRivals.includes(candidate));
            if (divergentRival) {
                errors.push(`${prefix}: multiple similarly short nearby ${intent.roadName} paths are loaded; center the map more precisely or use manual selection.`);
                return;
            }

            // Divided-road handling: parallelRivals are the opposite
            // carriageway(s) of the same road. A whole-road (BOTH) closure closes
            // every carriageway; a directional closure applies only to the
            // single carriageway that carries the requested travel direction.
            let closurePaths = [selectedCandidate];
            if (parallelRivals.length > 0) {
                diagnostic.dividedRoadCarriageways = 1 + parallelRivals.length;
                if (intent.direction === "BOTH") {
                    const collectedIds = new Set(selectedSegmentIds);
                    for (const rival of parallelRivals) {
                        if (rival.path.every((edge) => !collectedIds.has(edge.segment.id))) {
                            closurePaths.push(rival);
                            for (const edge of rival.path) collectedIds.add(edge.segment.id);
                        }
                    }
                } else {
                    const carriageways = [selectedCandidate, ...parallelRivals];
                    const directionalMatch = carriageways.find((candidate) => (
                        candidate.path.every((edge) => (
                            !resolveEdgeDirection(edge, intent.direction).unavailable
                        ))
                    ));
                    closurePaths = [directionalMatch ?? selectedCandidate];
                }
            }

            const path = [...new Map(
                closurePaths
                    .flatMap((candidate) => candidate.path)
                    .map((edge) => [edge.segment.id, edge]),
            ).values()];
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
            const scheduleVariants = [
                ...runs.map((run, runIndex) => ({
                    startLocal: run[0].startLocal,
                    occurrences: run,
                    direction: intent.direction,
                    description: intent.description,
                    group: baseGroups[runIndex],
                })),
                ...exceptions.map((exception) => ({
                    startLocal: exception.startLocal,
                    occurrences: [exception],
                    direction: exception.direction ?? intent.direction,
                    description: exception.description ?? intent.description,
                    group: exceptionGroups.get(exception.date),
                })),
            ].sort((left, right) => left.startLocal.localeCompare(right.startLocal));
            for (const edge of path) {
                for (const variant of scheduleVariants) {
                    const resolvedDirection = resolveEdgeDirection(edge, variant.direction);
                    if (resolvedDirection.unavailable) {
                        unavailableDirectionSegmentId = edge.segment.id;
                        continue;
                    }
                    for (const occurrence of variant.occurrences) {
                        intentProposals.push({
                            kind: "road",
                            segmentId: edge.segment.id,
                            direction: resolvedDirection.direction,
                            isPermanent: intent.isPermanent,
                            startLocal: occurrence.startLocal,
                            endLocal: occurrence.endLocal,
                            description: variant.description,
                            reason: variant.description,
                            eventId: null,
                            confidence: 1,
                            group: variant.group,
                        });
                    }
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
        directionMap: Object.freeze({ label: directionLabel, expandDirections }),
        wmeTime: Object.freeze({ parseLocalDateTime, formatLocalDateTime }),
        schedule: Object.freeze({
            expand: expandSchedule,
            summarize: summarizeSchedule,
            collapseContinuous: collapseContinuousRecurrence,
        }),
        description: Object.freeze({ build: buildDescription }),
        proposalMap: Object.freeze({ geometry: proposalGeometry }),
        corridor: Object.freeze({ normalizeRoadName, resolve: resolveCorridorIntents }),
        nodes: Object.freeze({ model: nodeClosureModel }),
        apply: Object.freeze({ buildRoadClosureRequests }),
        wmeCompatibility: Object.freeze({ resolveCommands: resolveWmeCommands }),
    });
})();

if (typeof window !== "undefined" && typeof GM_getValue !== "undefined") {
    const LOG = "[WME AI Closures]";
    // With any @grant other than `none`, Tampermonkey hands the script a
    // sandboxed `window` that is NOT the page window where WME exposes the SDK.
    // The real page window is `unsafeWindow` (see SDK docs → Troubleshooting).
    const pageWindow = (typeof unsafeWindow !== "undefined") ? unsafeWindow : window;

    console.info(`${LOG} userscript loaded (v0.3.1). Waiting for WME SDK…`, {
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
        const STORAGE_KEY_DESC_MODE = "wme-ai-closures.description-mode";
        const STORAGE_KEY_CUSTOM_TEXTS = "wme-ai-closures.custom-descriptions";
        const PROPOSAL_LAYER = "wme-ai-closures-proposals";
        const MODELS = new Set(["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano"]);
        let editorModeActive = false;
        let editorProposalTab = "valid";
        const expandedCorridorIds = new Set();
        let editingLockId = null;
        let allowedIdSet = new Set();
        let addSubModeActive = false;
        let addSelectionSegmentIds = [];
        let selectedProposalIndexes = new Set();
        let proposalLayerVisible = false;
        let missingOverlaySegmentIds = new Set();
        let editorToolbar = null;
        let addSelectionListenerInstalled = false;
        let addInstruction = "";
        let addPanelMessage = "";
        let addProposeBusy = false;
        let shiftDown = false;
        let ctrlDown = false;
        let proposalSegmentIndex = new Map();
        // Node state belongs to an individual proposal, not to the physical
        // node globally. This keeps overlapping one-way and two-way proposals
        // independent even when they use the same segment and nodes.
        const nodeClosedOverrides = new Map();
        let currentNodeDescriptors = new Map();
        let currentAutoClosedByNode = new Map();
        let descriptionPopup = null;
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
        const generatedMteRecords = [];
        let latestClosureEvents = [];
        let cachedMteClass = null;
        let cachedCreateObjectLegacy = null;

        function loadCustomTexts() {
            try {
                const parsed = JSON.parse(GM_getValue(STORAGE_KEY_CUSTOM_TEXTS, "[]"));
                if (!Array.isArray(parsed)) return [];
                return parsed.filter((item) => item
                    && typeof item === "object"
                    && typeof item.id === "string"
                    && typeof item.text === "string");
            } catch (_error) {
                return [];
            }
        }

        function saveCustomTexts(list) {
            GM_setValue(STORAGE_KEY_CUSTOM_TEXTS, JSON.stringify(Array.isArray(list) ? list : []));
        }

        function proposalGroupBindings(proposals) {
            const bindings = [];
            const bindingByKey = new Map();
            proposals.forEach((proposal, index) => {
                const hasGroup = proposal?.group && typeof proposal.group === "object";
                const key = hasGroup ? `group-${proposal.group.id}` : `singleton-${index}`;
                if (!bindingByKey.has(key)) {
                    const binding = { key, firstIndex: index, memberIndexes: [] };
                    bindingByKey.set(key, binding);
                    bindings.push(binding);
                }
                bindingByKey.get(key).memberIndexes.push(index);
            });
            return bindings;
        }

        function applyDescriptionMode(proposals, mode) {
            const summaries = Pure.schedule.summarize(proposals);
            const bindings = proposalGroupBindings(proposals);
            const customId = typeof mode === "string" && mode.startsWith("custom:")
                ? mode.slice("custom:".length)
                : null;
            const customText = customId === null
                ? null
                : loadCustomTexts().find((item) => item.id === customId)?.text;
            const effectiveMode = customId !== null && typeof customText !== "string"
                ? "descriptive"
                : mode;
            summaries.forEach((summary, summaryIndex) => {
                const binding = bindings[summaryIndex];
                if (!binding) return;
                const members = binding.memberIndexes.map((index) => proposals[index]).filter(Boolean);
                const firstMember = members[0];
                const reason = typeof firstMember?.reason === "string"
                    ? firstMember.reason
                    : (typeof firstMember?.description === "string" ? firstMember.description : "");
                const finalText = Pure.description.build({
                    mode: effectiveMode,
                    summary,
                    reason,
                    customText,
                });
                for (const member of members) member.description = finalText;
            });
            return proposals;
        }

        const styles = `

            /* ============================================================
               WME AI Closures — semantic control system
               Signature within WME-native: calm surfaces, color carries role.
               ============================================================ */

            /* Design tokens — shared across panel, floating editor, and modal */
            .wme-ai-closures,
            .waic-editor,
            .waic-description-overlay,
            .waic-description-popup {
                --waic-xs: 4px; --waic-sm: 6px; --waic-md: 8px; --waic-lg: 10px; --waic-xl: 12px;
                --ink: #1b1d21; --muted: #5c6470; --faint: #98a0ab;
                --canvas: #ffffff; --sunken: #f4f6f9; --sunken-2: #eaeef3;
                --line: #d9dde4; --line-strong: #c6ccd4; --line-input: #b1b8c2;
                --accent: #1769e0; --accent-strong: #135ac2; --accent-press: #0f4ba6;
                --accent-ink: #0d4ea6; --accent-tint: #e8f0fe; --accent-tint-soft: #eef4fe; --accent-line: #cfe0fb;
                --create: #1a8a3d; --create-strong: #147032; --create-ink: #14612a; --create-tint: #e7f4eb; --create-line: #bfe3c9;
                --danger: #c23a2e; --danger-strong: #9e2a21; --danger-ink: #a12622; --danger-tint: #fdeceb; --danger-line: #f2c0bc;
                --warn-ink: #8a4b00; --warn-strong: #b26a00; --warn-tint: #fff4e5; --warn-line: #f0c36d;
                --neutral-bg: #eef1f5; --neutral-bg-hover: #e2e7ee; --neutral-active: #d7dde5; --neutral-line: #cdd3db;
                --focus-ring: 0 0 0 3px rgba(23,105,224,.30);
                --shadow-accent: 0 1px 1px rgba(15,45,95,.12), 0 2px 5px rgba(23,105,224,.22);
                --shadow-accent-hover: 0 1px 1px rgba(15,45,95,.14), 0 5px 12px rgba(23,105,224,.30);
                --shadow-create: 0 1px 1px rgba(12,55,28,.14), 0 2px 5px rgba(26,138,61,.24);
                --shadow-danger: 0 1px 1px rgba(70,18,12,.14), 0 2px 5px rgba(194,58,46,.24);
                --shadow-float: 0 8px 26px rgba(15,25,45,.20), 0 2px 6px rgba(15,25,45,.12);
                --shadow-modal: 0 16px 44px rgba(10,18,35,.34), 0 4px 12px rgba(10,18,35,.20);
                --r-sm: 6px; --r-md: 8px; --r-lg: 10px; --r-pill: 999px;
                --ico-arrow: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12h13'/%3E%3Cpath d='M12.5 6l6 6-6 6'/%3E%3C/svg%3E");
                --ico-info: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M12 11v5'/%3E%3Cpath d='M12 7.6h.01'/%3E%3C/svg%3E");
                --ico-success: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M8 12.4l2.6 2.6L16 9'/%3E%3C/svg%3E");
                --ico-warning: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 3.7l8.5 14.6H3.5z'/%3E%3Cpath d='M12 10v3.6'/%3E%3Cpath d='M12 16.6h.01'/%3E%3C/svg%3E");
                --ico-error: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M9.2 9.2l5.6 5.6'/%3E%3Cpath d='M14.8 9.2l-5.6 5.6'/%3E%3C/svg%3E");
                --ico-caret: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%235c6470' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9.5l6 6 6-6'/%3E%3C/svg%3E");
            }

            /* ---- Panel shell & typography ---- */
            .wme-ai-closures { box-sizing: border-box; color: var(--ink); font: 13px/1.45 sans-serif; padding: 12px; }
            .wme-ai-closures * { box-sizing: border-box; }
            .wme-ai-closures h2 { font-size: 16px; font-weight: 700; letter-spacing: -.2px; margin: 0 0 var(--waic-md); padding-bottom: var(--waic-md); position: relative; }
            .wme-ai-closures h2::after { background: linear-gradient(90deg, var(--accent), rgba(23,105,224,0)); border-radius: var(--r-pill); bottom: 0; content: ""; height: 2px; left: 0; position: absolute; width: 34px; }
            .wme-ai-closures label { color: var(--ink); display: block; font-weight: 600; margin: var(--waic-lg) 0 var(--waic-xs); }

            /* ---- Inputs, selects, textareas ---- */
            .wme-ai-closures textarea, .wme-ai-closures input, .wme-ai-closures select { background: var(--canvas); border: 1px solid var(--line-input); border-radius: var(--r-sm); color: var(--ink); font: inherit; padding: 8px; transition: border-color .12s ease, box-shadow .12s ease; width: 100%; }
            .wme-ai-closures textarea:hover, .wme-ai-closures input:hover, .wme-ai-closures select:hover { border-color: var(--faint); }
            .wme-ai-closures textarea:focus, .wme-ai-closures input:focus, .wme-ai-closures select:focus, .wme-ai-closures textarea:focus-visible, .wme-ai-closures input:focus-visible, .wme-ai-closures select:focus-visible { border-color: var(--accent); box-shadow: var(--focus-ring); outline: none; }
            .wme-ai-closures textarea { min-height: 92px; resize: vertical; }
            .wme-ai-closures select { appearance: none; -webkit-appearance: none; background-image: var(--ico-caret); background-position: right 9px center; background-repeat: no-repeat; background-size: 16px; cursor: pointer; padding-right: 30px; }
            .wme-ai-closures input[type="checkbox"] { accent-color: var(--accent); }

            /* ---- Buttons: shared base = primary / forward (blue) ---- */
            .wme-ai-closures button, .waic-editor button, .waic-description-popup button { appearance: none; -webkit-appearance: none; background: linear-gradient(180deg, var(--accent), var(--accent-strong)); border: 1px solid transparent; border-radius: var(--r-sm); box-shadow: var(--shadow-accent); color: #fff; cursor: pointer; font: inherit; font-weight: 600; letter-spacing: .1px; padding: 8px 13px; text-align: center; transition: background-color .13s ease, box-shadow .13s ease, filter .13s ease, transform .05s ease, border-color .13s ease, color .13s ease; }
            .wme-ai-closures button:hover, .waic-editor button:hover, .waic-description-popup button:hover { box-shadow: var(--shadow-accent-hover); filter: saturate(1.05) brightness(1.04); }
            .wme-ai-closures button:active, .waic-editor button:active, .waic-description-popup button:active { box-shadow: var(--shadow-accent); filter: brightness(.97); transform: translateY(1px); }
            .wme-ai-closures button:focus-visible, .waic-editor button:focus-visible, .waic-description-popup button:focus-visible { box-shadow: var(--focus-ring), var(--shadow-accent); outline: none; }
            .wme-ai-closures button:disabled, .waic-editor button:disabled, .waic-description-popup button:disabled { background: var(--sunken-2); border-color: var(--line); box-shadow: none; color: var(--faint); cursor: not-allowed; filter: none; transform: none; }
            .wme-ai-closures button { margin-top: var(--waic-lg); }

            /* Neutral / secondary — recedes, stays filled */
            .wme-ai-closures .secondary, .waic-editor .secondary, .waic-description-popup .secondary { background: var(--neutral-bg); border-color: var(--neutral-line); box-shadow: none; color: var(--ink); }
            .wme-ai-closures .secondary:hover, .waic-editor .secondary:hover, .waic-description-popup .secondary:hover { background: var(--neutral-bg-hover); box-shadow: none; filter: none; }
            .wme-ai-closures .secondary:active, .waic-editor .secondary:active, .waic-description-popup .secondary:active { background: var(--neutral-active); }
            .wme-ai-closures .secondary:focus-visible, .waic-editor .secondary:focus-visible, .waic-description-popup .secondary:focus-visible { box-shadow: var(--focus-ring); }

            /* Accent-soft — a way forward that isn't the hero (review / rewrite) */
            .wme-ai-closures .accent-soft, .waic-editor .accent-soft, .waic-description-popup .accent-soft { background: var(--accent-tint); border-color: var(--accent-line); box-shadow: none; color: var(--accent-ink); }
            .wme-ai-closures .accent-soft:hover, .waic-editor .accent-soft:hover, .waic-description-popup .accent-soft:hover { background: var(--accent-line); box-shadow: none; filter: none; }
            .wme-ai-closures .accent-soft:disabled, .waic-editor .accent-soft:disabled, .waic-description-popup .accent-soft:disabled { background: var(--sunken-2); border-color: var(--line); color: var(--faint); }

            /* Create — the one green action (MTE) */
            .wme-ai-closures .create, .wme-ai-closures .use-generated-mte, .waic-editor .create { background: linear-gradient(180deg, var(--create), var(--create-strong)); box-shadow: var(--shadow-create); color: #fff; }
            .wme-ai-closures .use-generated-mte { display: block; }
            .wme-ai-closures .use-generated-mte[hidden] { display: none; }

            /* Destructive — red */
            .wme-ai-closures .danger, .waic-editor .danger, .waic-description-popup .danger { background: linear-gradient(180deg, var(--danger), var(--danger-strong)); box-shadow: var(--shadow-danger); color: #fff; }

            /* Forward — the required "continue" action, with a drawn arrow */
            .wme-ai-closures .forward, .waic-editor .forward { font-weight: 700; }
            .wme-ai-closures .forward::after, .waic-editor .forward::after { -webkit-mask: var(--ico-arrow) center/contain no-repeat; background-color: currentColor; content: ""; display: inline-block; height: 13px; margin-left: 7px; mask: var(--ico-arrow) center/contain no-repeat; vertical-align: -1px; width: 15px; }

            /* ---- Tabs ---- */
            .wme-ai-closures .tab-bar { border-bottom: 1px solid var(--line); display: flex; gap: var(--waic-xs); margin-bottom: var(--waic-xl); }
            .wme-ai-closures .tab-button { background: transparent; border: 0; border-bottom: 3px solid transparent; border-radius: 0; box-shadow: none; color: var(--muted); flex: 1; font-weight: 600; margin: 0; padding: 7px 4px; }
            .wme-ai-closures .tab-button:hover { background: transparent; box-shadow: none; color: var(--ink); filter: none; }
            .wme-ai-closures .tab-button.active { border-bottom-color: var(--accent); color: var(--accent); }
            .wme-ai-closures .tab-button:disabled { background: transparent; border-bottom-color: transparent; box-shadow: none; color: var(--faint); cursor: not-allowed; }
            .wme-ai-closures .tab-button:focus-visible { border-radius: var(--r-sm) var(--r-sm) 0 0; box-shadow: none; outline: 2px solid var(--accent); outline-offset: -2px; }
            .wme-ai-closures .tab-panel[hidden] { display: none; }

            /* ---- Stages ---- */
            .wme-ai-closures .stage { background: var(--canvas); border: 1px solid var(--line); border-radius: var(--r-md); margin-bottom: var(--waic-lg); overflow: hidden; }
            .wme-ai-closures .stage-header { align-items: center; background: var(--sunken); border: 0; border-bottom: 1px solid var(--line); border-radius: 0; box-shadow: none; color: var(--ink); cursor: pointer; display: flex; font-weight: 600; gap: var(--waic-md); margin: 0; padding: 10px 11px; text-align: left; width: 100%; }
            .wme-ai-closures .stage-header:hover { background: var(--sunken-2); box-shadow: none; filter: none; }
            .wme-ai-closures .stage-header:focus-visible { box-shadow: none; outline: 2px solid var(--accent); outline-offset: -2px; }
            .wme-ai-closures .stage.collapsed .stage-header { border-bottom-color: transparent; }
            .wme-ai-closures .stage-caret { color: var(--muted); flex: 0 0 auto; width: 10px; }
            .wme-ai-closures .stage-title { flex: 1 1 auto; font-weight: 600; }
            .wme-ai-closures .stage-body { padding: var(--waic-lg); }
            .wme-ai-closures .stage-body > :first-child { margin-top: 0; }
            .wme-ai-closures .stage.collapsed .stage-body { display: none; }
            .wme-ai-closures .stage-progress { flex: 0 0 94px; }

            /* ---- Progress ---- */
            .wme-ai-closures .progress-label { color: var(--muted); display: block; font-size: 11px; margin-bottom: 3px; text-align: right; }
            .wme-ai-closures .progress-track { background: var(--sunken-2); border-radius: var(--r-pill); display: block; height: 5px; overflow: hidden; }
            .wme-ai-closures .progress-fill { background: linear-gradient(90deg, var(--accent), var(--accent-strong)); display: block; height: 100%; transform: scaleX(0); transform-origin: left center; transition: transform .2s ease; width: 100%; }

            /* ---- Settings status (compact) ---- */
            .wme-ai-closures .settings-status { color: var(--create-ink); display: block; font-size: 12px; margin-top: var(--waic-sm); min-height: 16px; }

            /* ---- Description-mode & custom-text rows ---- */
            .wme-ai-closures .desc-mode-row { align-items: center; display: flex; gap: var(--waic-sm); }
            .wme-ai-closures .desc-mode-row select { flex: 1 1 auto; }
            .wme-ai-closures .desc-mode-row button { flex: 0 0 auto; margin: 0; white-space: nowrap; }
            .wme-ai-closures .custom-text-inline { align-items: center; display: flex; gap: var(--waic-sm); margin-top: var(--waic-sm); }
            .wme-ai-closures .custom-text-inline[hidden] { display: none; }
            .wme-ai-closures .custom-text-inline input { flex: 1 1 auto; }
            .wme-ai-closures .custom-text-inline button { flex: 0 0 auto; margin: 0; }
            .wme-ai-closures .custom-text-list { display: flex; flex-direction: column; gap: 5px; margin-top: var(--waic-sm); }
            .wme-ai-closures .custom-text-row { align-items: center; background: var(--sunken); border: 1px solid var(--line); border-radius: var(--r-sm); display: flex; gap: var(--waic-sm); padding: 5px 7px; }
            .wme-ai-closures .custom-text-row span { flex: 1 1 auto; overflow-wrap: anywhere; }
            .wme-ai-closures .custom-text-row button { flex: 0 0 auto; margin: 0; padding: 4px 9px; }

            /* ---- Regenerate warning ---- */
            .wme-ai-closures .regenerate-warning { background: var(--warn-tint); border: 1px solid var(--warn-line); border-radius: var(--r-md); color: var(--warn-ink); margin-top: var(--waic-lg); padding: 10px 12px; }
            .wme-ai-closures .regenerate-warning p { margin: 0 0 var(--waic-md); }
            .wme-ai-closures .regenerate-actions { display: flex; gap: var(--waic-sm); }
            .wme-ai-closures .regenerate-actions button { margin-top: 0; }

            /* ---- Apply summary / toggle ---- */
            .wme-ai-closures .apply-summary { margin: var(--waic-lg) 0 0; }
            .wme-ai-closures .apply-toggle-row { align-items: center; display: flex; gap: 7px; }
            .wme-ai-closures .apply-toggle-row input { flex: 0 0 auto; margin: 0; padding: 0; width: auto; }

            /* ---- Captions ---- */
            .wme-ai-closures .hint { color: var(--muted); font-size: 12px; margin: 5px 0; }
            .wme-ai-closures .warning { color: var(--warn-ink); font-size: 12px; margin: 5px 0; }

            /* ============================================================
               Feedback callouts — a status message reads as its meaning,
               never as body text lost in the sidebar.
               ============================================================ */
            .wme-ai-closures .status, .wme-ai-closures .apply-status { display: block; margin: var(--waic-lg) 0 0; }
            .wme-ai-closures .status:not(:empty), .wme-ai-closures .event-status:not(:empty), .wme-ai-closures .apply-status:not(:empty), .waic-editor .error, .waic-editor .warning, .waic-editor .empty, .waic-description-popup .status:not(:empty) { background: var(--accent-tint-soft); border: 1px solid var(--accent-line); border-radius: var(--r-md); color: var(--ink); display: block; font-size: 12.5px; line-height: 1.42; margin: var(--waic-md) 0 0; padding: 9px 11px 9px 34px; position: relative; white-space: pre-wrap; }
            .wme-ai-closures .status:not(:empty)::before, .wme-ai-closures .event-status:not(:empty)::before, .wme-ai-closures .apply-status:not(:empty)::before, .waic-editor .error::before, .waic-editor .warning::before, .waic-editor .empty::before, .waic-description-popup .status:not(:empty)::before { -webkit-mask: var(--ico-info) center/16px no-repeat; background-color: var(--accent); content: ""; height: 16px; left: 10px; mask: var(--ico-info) center/16px no-repeat; position: absolute; top: 9px; width: 16px; }

            /* Working — a live, in-progress step */
            .wme-ai-closures .status.is-working, .wme-ai-closures .event-status.is-working, .wme-ai-closures .apply-status.is-working { background: var(--sunken); border-color: var(--line); color: var(--muted); }
            .wme-ai-closures .status.is-working::before, .wme-ai-closures .event-status.is-working::before, .wme-ai-closures .apply-status.is-working::before { animation: waic-pulse 1.4s ease-in-out infinite; background-color: var(--muted); }
            @keyframes waic-pulse { 0%, 100% { opacity: .38; } 50% { opacity: 1; } }

            /* Success */
            .wme-ai-closures .status.is-success, .wme-ai-closures .event-status.is-success, .wme-ai-closures .apply-status.is-success { background: var(--create-tint); border-color: var(--create-line); color: var(--create-ink); }
            .wme-ai-closures .status.is-success::before, .wme-ai-closures .event-status.is-success::before, .wme-ai-closures .apply-status.is-success::before { -webkit-mask-image: var(--ico-success); background-color: var(--create); mask-image: var(--ico-success); }

            /* Warning */
            .wme-ai-closures .status.is-warning, .wme-ai-closures .event-status.is-warning, .wme-ai-closures .apply-status.is-warning, .waic-editor .warning, .waic-description-popup .status.is-warning { background: var(--warn-tint); border-color: var(--warn-line); color: var(--warn-ink); }
            .wme-ai-closures .status.is-warning::before, .wme-ai-closures .event-status.is-warning::before, .wme-ai-closures .apply-status.is-warning::before, .waic-editor .warning::before, .waic-description-popup .status.is-warning::before { -webkit-mask-image: var(--ico-warning); background-color: var(--warn-strong); mask-image: var(--ico-warning); }

            /* Error */
            .wme-ai-closures .status.is-error, .wme-ai-closures .event-status.is-error, .wme-ai-closures .apply-status.is-error, .waic-editor .error, .waic-description-popup .status.error, .waic-description-popup .status.is-error { background: var(--danger-tint); border-color: var(--danger-line); color: var(--danger-ink); }
            .wme-ai-closures .status.is-error::before, .wme-ai-closures .event-status.is-error::before, .wme-ai-closures .apply-status.is-error::before, .waic-editor .error::before, .waic-description-popup .status.error::before, .waic-description-popup .status.is-error::before { -webkit-mask-image: var(--ico-error); background-color: var(--danger); mask-image: var(--ico-error); }

            /* ---- Interpretation disclosure ---- */
            .wme-ai-closures .interpretation { margin-top: var(--waic-md); }
            .wme-ai-closures .interpretation details { border: 1px solid var(--line); border-radius: var(--r-sm); overflow: hidden; }
            .wme-ai-closures .interpretation summary { color: var(--muted); cursor: pointer; font-size: 12px; font-weight: 600; list-style: none; padding: 8px 10px; }
            .wme-ai-closures .interpretation summary::-webkit-details-marker { display: none; }
            .wme-ai-closures .interpretation summary:hover { color: var(--accent); }
            .wme-ai-closures .interpretation pre { background: var(--sunken); border-top: 1px solid var(--line); margin: 0; max-height: 220px; overflow: auto; padding: 9px; white-space: pre-wrap; }

            /* ---- Results / proposals ---- */
            .wme-ai-closures .results { border-top: 1px solid var(--line); margin-top: var(--waic-lg); padding-top: var(--waic-md); }
            .wme-ai-closures .results ol, .wme-ai-closures .results ul { padding-left: 22px; }
            .wme-ai-closures .rejected { color: var(--danger-ink); }
            .wme-ai-closures .proposal-button { background: transparent; border: 0; box-shadow: none; color: var(--ink); margin: 0; padding: 4px; text-align: left; width: 100%; }
            .wme-ai-closures .proposal-button:hover, .wme-ai-closures .proposal-button.selected { background: var(--accent-tint); box-shadow: none; filter: none; }

            /* ---- Corridor & group items (shared with editor) ---- */
            .wme-ai-closures .corridor-card, .waic-editor .corridor-card { margin-top: var(--waic-md); }
            .wme-ai-closures .corridor-head, .waic-editor .corridor-head { margin: 0 0 var(--waic-xs); }
            .wme-ai-closures .corridor-card .group-list, .waic-editor .corridor-card .group-list { margin-left: var(--waic-md); }
            .wme-ai-closures .group-list, .waic-editor .group-list { display: flex; flex-direction: column; gap: var(--waic-sm); list-style: none; margin: var(--waic-sm) 0 0; padding: 0; }
            .wme-ai-closures .group-item, .waic-editor .group-item { background: var(--canvas); border: 1px solid var(--line); border-left: 3px solid transparent; border-radius: var(--r-sm); color: var(--ink); cursor: pointer; display: block; font: inherit; padding: 7px 9px; text-align: left; transition: border-color .12s ease, background-color .12s ease; width: 100%; }
            .wme-ai-closures .group-item:hover, .waic-editor .group-item:hover { border-color: var(--faint); }
            .wme-ai-closures .group-item.selected, .waic-editor .group-item.selected { background: var(--accent-tint-soft); border-color: var(--accent-line); border-left-color: var(--accent); }
            .wme-ai-closures .group-item p, .waic-editor .group-item p { margin: 2px 0; }
            .wme-ai-closures .group-item .hint, .waic-editor .group-item .hint { color: var(--muted); font-size: 12px; }
            .waic-editor .group-row { align-items: stretch; display: flex; gap: 5px; }
            .waic-editor .group-row .group-item { flex: 1 1 auto; }
            .waic-editor .desc-chip { align-self: center; background: var(--neutral-bg); border: 1px solid var(--neutral-line); color: var(--muted); flex: 0 0 auto; font-size: 11px; margin: 0; padding: 5px 8px; position: relative; }
            .waic-editor .desc-chip:hover { background: var(--neutral-bg-hover); box-shadow: none; filter: none; }
            .waic-editor .desc-chip:hover::after { background: var(--ink); border-radius: var(--r-sm); bottom: calc(100% + 5px); color: #fff; content: attr(data-description); font-size: 11px; font-weight: 400; max-width: 300px; padding: 6px 8px; position: absolute; right: 0; text-align: left; white-space: normal; width: max-content; z-index: 3; }

            /* ---- Map-review block ---- */
            .wme-ai-closures .map-review { border: 1px solid var(--line); border-radius: var(--r-md); margin-top: var(--waic-lg); padding: var(--waic-md); }
            .wme-ai-closures .map-review h3 { font-size: 14px; margin: 0 0 5px; }
            .wme-ai-closures .map-review p { margin: 4px 0; }

            /* ============================================================
               Floating proposal editor (lifts above the map)
               ============================================================ */
            .waic-editor { background: var(--canvas); border: 1px solid var(--line-strong); border-radius: var(--r-lg); box-shadow: var(--shadow-float); box-sizing: border-box; color: var(--ink); font: 13px/1.45 sans-serif; left: 50%; max-width: 620px; min-width: 420px; padding: 13px 15px; position: absolute; top: 12px; transform: translateX(-50%); z-index: 1000; }
            .waic-editor * { box-sizing: border-box; }
            .waic-editor.fallback { position: fixed; top: 70px; z-index: 10000; }
            .waic-editor .banner { font-size: 16px; font-weight: 700; letter-spacing: -.2px; margin: 0 0 var(--waic-sm); }
            .waic-editor .selection-status { color: var(--muted); font-weight: 600; margin: var(--waic-sm) 0; }
            .waic-editor .instructions { margin: var(--waic-sm) 0; }
            .waic-editor .actions { display: flex; flex-wrap: wrap; gap: var(--waic-sm); margin: var(--waic-md) 0; }
            .waic-editor .actions button { margin: 0; }
            .waic-editor .tab-bar { border-bottom: 1px solid var(--line); display: flex; gap: var(--waic-xs); margin-top: var(--waic-lg); }
            .waic-editor .tab-button { background: transparent; border: 0; border-bottom: 3px solid transparent; border-radius: 0; box-shadow: none; color: var(--muted); flex: 1; font-weight: 600; padding: 7px 4px; }
            .waic-editor .tab-button:hover { box-shadow: none; color: var(--ink); filter: none; }
            .waic-editor .tab-button.active { border-bottom-color: var(--accent); color: var(--accent); }
            .waic-editor .tab-button:focus-visible { border-radius: var(--r-sm) var(--r-sm) 0 0; box-shadow: none; outline: 2px solid var(--accent); outline-offset: -2px; }
            .waic-editor .proposal-tab-panel { margin-top: var(--waic-md); }
            .waic-editor .corridor-head { align-items: center; background: transparent; border: 0; box-shadow: none; color: var(--ink); cursor: pointer; display: flex; font-weight: 600; gap: var(--waic-sm); margin: 0; padding: 4px 0; text-align: left; width: 100%; }
            .waic-editor .corridor-head:hover { box-shadow: none; color: var(--accent); filter: none; }
            .waic-editor .corridor-head:focus-visible { border-radius: var(--r-sm); box-shadow: none; outline: 2px solid var(--accent); outline-offset: 1px; }
            .waic-editor .corridor-caret { color: var(--muted); flex: 0 0 auto; width: 10px; }
            .waic-editor .corridor-card.collapsed .group-list { display: none; }
            .waic-editor .rejected { color: var(--danger-ink); }
            .waic-editor .legend { border-top: 1px solid var(--line); color: var(--muted); display: flex; flex-wrap: wrap; font-size: 11px; gap: 5px 12px; margin-top: var(--waic-md); padding-top: 7px; }
            .waic-editor .swatch { color: #d93025; font-size: 14px; font-weight: 700; }
            .waic-editor .detail { background: var(--sunken); border: 1px solid var(--line); border-radius: var(--r-sm); margin-top: var(--waic-md); padding: 8px; }
            .waic-editor .detail p { margin: 2px 0; }
            .waic-editor .detail .hint { color: var(--muted); font-size: 12px; }
            .waic-editor textarea { background: var(--canvas); border: 1px solid var(--line-input); border-radius: var(--r-sm); font: inherit; min-height: 72px; padding: 8px; resize: vertical; transition: border-color .12s ease, box-shadow .12s ease; width: 100%; }
            .waic-editor textarea:focus, .waic-editor textarea:focus-visible { border-color: var(--accent); box-shadow: var(--focus-ring); outline: none; }
            .waic-editor .empty { color: var(--muted); }

            /* ============================================================
               Description modal
               ============================================================ */
            .waic-description-overlay { align-items: flex-start; background: rgba(0,0,0,.42); display: flex; inset: 0; justify-content: center; padding-top: 80px; position: fixed; z-index: 10001; }
            .waic-description-popup { background: var(--canvas); border: 1px solid var(--line-strong); border-radius: var(--r-lg); box-shadow: var(--shadow-modal); box-sizing: border-box; color: var(--ink); font: 13px/1.45 sans-serif; max-width: 520px; padding: 15px; width: calc(100% - 30px); }
            .waic-description-popup * { box-sizing: border-box; }
            .waic-description-popup h3 { font-size: 14px; font-weight: 700; letter-spacing: -.2px; margin: 0 0 var(--waic-sm); }
            .waic-description-popup p { margin: 4px 0; }
            .waic-description-popup textarea { background: var(--canvas); border: 1px solid var(--line-input); border-radius: var(--r-sm); font: inherit; min-height: 68px; padding: 8px; resize: vertical; transition: border-color .12s ease, box-shadow .12s ease; width: 100%; }
            .waic-description-popup textarea:focus, .waic-description-popup textarea:focus-visible { border-color: var(--accent); box-shadow: var(--focus-ring); outline: none; }
            .waic-description-popup label { display: block; font-weight: 600; margin: var(--waic-lg) 0 var(--waic-xs); }
            .waic-description-popup .actions { display: flex; flex-wrap: wrap; gap: var(--waic-sm); margin-top: var(--waic-md); }
            .waic-description-popup .actions button { margin: 0; }
            .waic-description-popup .status { color: var(--muted); min-height: 18px; }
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

        // Sets a feedback message and stamps its semantic kind so the shared
        // callout styles color it (info | working | success | warning | error).
        // Every write to a given status node must go through here, otherwise a
        // stale variant class would mis-color the next message.
        const STATUS_KINDS = ["is-info", "is-working", "is-success", "is-warning", "is-error"];
        function setStatus(node, text, kind = "info") {
            if (!node) return;
            node.textContent = text || "";
            node.classList.remove(...STATUS_KINDS);
            if (text) node.classList.add(`is-${kind}`);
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
        const featureSegmentMembers = new Map();
        const featureNodeIds = new Map();
        let mapSegmentSelectedHandler = () => {};
        let nodeSelectedHandler = () => {};

        function nodeClosedOverride(proposal, nodeId) {
            const overrides = nodeClosedOverrides.get(proposal);
            return overrides?.has(nodeId) ? overrides.get(nodeId) : undefined;
        }

        function effectiveNodeClosed(proposal, nodeId, autoClosed) {
            const override = nodeClosedOverride(proposal, nodeId);
            return override === undefined ? Boolean(autoClosed) : override;
        }

        function setNodeClosedOverride(proposal, nodeId, closed) {
            let overrides = nodeClosedOverrides.get(proposal);
            if (!overrides) {
                overrides = new Map();
                nodeClosedOverrides.set(proposal, overrides);
            }
            overrides.set(nodeId, Boolean(closed));
        }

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
                        predicate: (properties) => properties.kind === "node-closed",
                        style: {
                            cursor: "pointer",
                            fill: true,
                            fillColor: "#d93025",
                            fillOpacity: 1,
                            graphicName: "circle",
                            pointRadius: "${pointRadius}",
                            stroke: true,
                            strokeColor: "#ffffff",
                            strokeWidth: 2,
                        },
                    },
                    {
                        predicate: (properties) => properties.kind === "node-open",
                        style: {
                            cursor: "pointer",
                            fill: true,
                            fillColor: "#ffffff",
                            fillOpacity: 1,
                            graphicName: "circle",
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
                    const id = String(featureId);
                    const nodeId = featureNodeIds.get(id);
                    if (nodeId !== undefined) {
                        nodeSelectedHandler(nodeId);
                        return;
                    }
                    const segmentMembers = featureSegmentMembers.get(id);
                    if (segmentMembers !== undefined) mapSegmentSelectedHandler(segmentMembers);
                },
            });
            sdk.Map.setLayerVisibility({ layerName: PROPOSAL_LAYER, visibility: false });
            proposalLayerInitialized = true;
        }

        function proposalFeatures(proposals, selectedIndexes) {
            const features = [];
            const missingSegmentIds = [];
            const nodeCoordinates = new Map();
            proposalSegmentIndex.clear();
            featureProposalIndexes.clear();
            featureSegmentMembers.clear();
            featureNodeIds.clear();
            const proposalKeys = new Map();
            proposals.forEach((proposal, index) => {
                const key = `${proposal.segmentId}::${proposal.direction}`;
                if (!proposalKeys.has(key)) {
                    proposalKeys.set(key, {
                        segmentId: proposal.segmentId,
                        direction: proposal.direction,
                        representativeIndex: index,
                        memberIndexes: [],
                        selected: false,
                    });
                }
                const descriptor = proposalKeys.get(key);
                descriptor.memberIndexes.push(index);
                if (selectedIndexes.has(index)) descriptor.selected = true;
            });

            for (const descriptor of proposalKeys.values()) {
                let segment;
                try {
                    segment = sdk.DataModel.Segments.getById({ segmentId: descriptor.segmentId });
                } catch (_error) {
                    segment = null;
                }
                if (!segment) {
                    missingSegmentIds.push(descriptor.segmentId);
                    continue;
                }
                proposalSegmentIndex.set(descriptor.segmentId, {
                    fromNodeId: segment.fromNodeId,
                    toNodeId: segment.toNodeId,
                });
                const coordinates = segment.geometry?.coordinates;
                if (Array.isArray(coordinates) && coordinates.length > 0) {
                    const fromCoordinate = coordinates[0];
                    const toCoordinate = coordinates[coordinates.length - 1];
                    if (Array.isArray(fromCoordinate)
                        && fromCoordinate.length >= 2
                        && Number.isFinite(fromCoordinate[0])
                        && Number.isFinite(fromCoordinate[1])) {
                        nodeCoordinates.set(segment.fromNodeId, [fromCoordinate[0], fromCoordinate[1]]);
                    }
                    if (Array.isArray(toCoordinate)
                        && toCoordinate.length >= 2
                        && Number.isFinite(toCoordinate[0])
                        && Number.isFinite(toCoordinate[1])) {
                        nodeCoordinates.set(segment.toNodeId, [toCoordinate[0], toCoordinate[1]]);
                    }
                }
                let directionalGeometries;
                try {
                    directionalGeometries = Pure.directionMap.expandDirections({
                        direction: descriptor.direction,
                    }).map((unit) => ({
                        ...unit,
                        geometry: Pure.proposalMap.geometry(segment.geometry, unit.isForward),
                    }));
                } catch (_error) {
                    missingSegmentIds.push(descriptor.segmentId);
                    continue;
                }
                const definitions = [[
                    "line",
                    directionalGeometries[0].geometry.directedLine,
                    {},
                    "line",
                ]];
                for (const unit of directionalGeometries) {
                    definitions.push([
                        "arrow",
                        unit.geometry.arrowPoint,
                        { rotation: unit.geometry.bearing },
                        unit.isForward ? "arrow-forward" : "arrow-reverse",
                    ]);
                }
                for (const [kind, featureGeometry, extraProperties, idSuffix] of definitions) {
                    const id = `seg-${descriptor.segmentId}-${descriptor.direction}-${idSuffix}`;
                    featureProposalIndexes.set(id, descriptor.representativeIndex);
                    featureSegmentMembers.set(id, descriptor.memberIndexes);
                    features.push({
                        id,
                        type: "Feature",
                        geometry: featureGeometry,
                        properties: {
                            kind,
                            proposalIndex: descriptor.representativeIndex,
                            selected: descriptor.selected ? 1 : 0,
                            ...extraProperties,
                        },
                    });
                }
            }

            const activeTwoWayProposals = new Set(proposals.filter((proposal) => (
                proposal?.direction === "BOTH"
            )));
            for (const proposal of nodeClosedOverrides.keys()) {
                if (!activeTwoWayProposals.has(proposal)) nodeClosedOverrides.delete(proposal);
            }

            const allNodeModel = Pure.nodes.model(proposals, proposalSegmentIndex);
            currentAutoClosedByNode = new Map(allNodeModel.map((descriptor) => (
                [descriptor.nodeId, descriptor.autoClosed]
            )));
            // Node controls are contextual editing handles. With no selected
            // proposal there is nothing to edit; with a mixed selection only
            // its two-way proposals are eligible and represented here.
            const nodeModel = Pure.nodes.model(
                proposals,
                proposalSegmentIndex,
                selectedIndexes,
            );
            currentNodeDescriptors = new Map(nodeModel.map((descriptor) => (
                [descriptor.nodeId, descriptor]
            )));
            for (const descriptor of nodeModel) {
                const coordinate = nodeCoordinates.get(descriptor.nodeId);
                if (!coordinate) continue;
                const autoClosed = Boolean(currentAutoClosedByNode.get(descriptor.nodeId));
                const closed = descriptor.proposalIndexes.length > 0
                    && descriptor.proposalIndexes.every((proposalIndex) => {
                        const proposal = proposals[proposalIndex];
                        return proposal && effectiveNodeClosed(
                            proposal,
                            descriptor.nodeId,
                            autoClosed,
                        );
                    });
                const id = `node-${descriptor.nodeId}`;
                featureNodeIds.set(id, descriptor.nodeId);
                features.push({
                    id,
                    type: "Feature",
                    geometry: { type: "Point", coordinates: coordinate },
                    properties: {
                        kind: closed ? "node-closed" : "node-open",
                        nodeId: descriptor.nodeId,
                        selected: 0,
                    },
                });
            }
            return { features, missingSegmentIds, nodeModel };
        }

        function renderProposalLayer(proposals, selectedIndexes, visible) {
            ensureProposalLayer();
            sdk.Map.removeAllFeaturesFromLayer({ layerName: PROPOSAL_LAYER });
            const rendered = proposalFeatures(proposals, selectedIndexes);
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

            const tabBar = element("div", { className: "tab-bar", role: "tablist" });
            const homeTab = element("button", {
                type: "button",
                className: "tab-button",
                role: "tab",
                "aria-controls": "wme-ai-home-panel",
            }, "Home");
            const settingsTab = element("button", {
                type: "button",
                className: "tab-button",
                role: "tab",
                "aria-controls": "wme-ai-settings-panel",
            }, "Settings");
            tabBar.append(homeTab, settingsTab);

            const homePanel = element("div", {
                id: "wme-ai-home-panel",
                className: "tab-panel",
                role: "tabpanel",
            });
            const settingsPanel = element("div", {
                id: "wme-ai-settings-panel",
                className: "tab-panel",
                role: "tabpanel",
            });

            const activateTab = (tabName) => {
                if (tabName === "home" && homeTab.disabled) return;
                const homeActive = tabName === "home";
                homeTab.classList.toggle("active", homeActive);
                settingsTab.classList.toggle("active", !homeActive);
                homeTab.setAttribute("aria-selected", String(homeActive));
                settingsTab.setAttribute("aria-selected", String(!homeActive));
                homePanel.hidden = !homeActive;
                settingsPanel.hidden = homeActive;
            };
            homeTab.addEventListener("click", () => activateTab("home"));
            settingsTab.addEventListener("click", () => activateTab("settings"));

            const createProgress = (labelText) => {
                const container = element("span", { className: "stage-progress" });
                const label = element("span", { className: "progress-label" }, labelText);
                const track = element("span", {
                    className: "progress-track",
                    role: "progressbar",
                    "aria-valuemin": "0",
                    "aria-valuemax": "0",
                    "aria-valuenow": "0",
                });
                const fill = element("span", { className: "progress-fill" });
                track.append(fill);
                container.append(label, track);
                return { container, label, track, fill };
            };

            const createStage = (title, expanded, progressBar = null) => {
                const stage = element("section", { className: `stage${expanded ? "" : " collapsed"}` });
                const header = element("button", {
                    type: "button",
                    className: "stage-header",
                    "aria-expanded": String(expanded),
                });
                const caret = element("span", { className: "stage-caret", "aria-hidden": "true" }, expanded ? "▾" : "▸");
                header.append(caret, element("span", { className: "stage-title" }, title));
                if (progressBar) header.append(progressBar.container);
                const body = element("div", { className: "stage-body" });
                const setExpanded = (nextExpanded) => {
                    stage.classList.toggle("collapsed", !nextExpanded);
                    header.setAttribute("aria-expanded", String(nextExpanded));
                    caret.textContent = nextExpanded ? "▾" : "▸";
                };
                header.addEventListener("click", () => {
                    setExpanded(header.getAttribute("aria-expanded") !== "true");
                });
                stage.append(header, body);
                return { stage, body, setExpanded };
            };

            const prompt = element("textarea", {
                id: "wme-ai-prompt",
                placeholder: "Close Main St for the parade from 9 AM to noon…",
                "aria-label": "Closure request",
            });
            const mapCenterHint = element(
                "p",
                { className: "hint" },
                "Before generating, center the map on the event and zoom out far enough to load the full closure route.",
            );

            const eventSelect = element("select", { id: "wme-ai-event", "aria-label": "Existing event" });
            const eventStatus = element("span", {
                className: "event-status",
                role: "status",
                "aria-live": "polite",
            });
            const useGeneratedMte = element("button", {
                type: "button",
                className: "use-generated-mte",
            });
            useGeneratedMte.hidden = true;
            let generatedMteMatch = null;
            const updateGeneratedMteButton = (events) => {
                generatedMteMatch = null;
                for (let index = generatedMteRecords.length - 1; index >= 0; index -= 1) {
                    const record = generatedMteRecords[index];
                    if (record.used) continue;
                    const event = events.find((candidate) => (
                        eventName(candidate) === record.name
                        && !record.existingEventIds.has(String(candidate.id))
                    ));
                    if (!event) continue;
                    generatedMteMatch = { event, record };
                    break;
                }
                useGeneratedMte.hidden = generatedMteMatch === null;
                useGeneratedMte.textContent = generatedMteMatch === null
                    ? ""
                    : `Use ${generatedMteMatch.record.name}`;
            };
            useGeneratedMte.addEventListener("click", () => {
                if (generatedMteMatch === null) return;
                eventSelect.value = String(generatedMteMatch.event.id);
                generatedMteMatch.record.used = true;
                eventSelect.dispatchEvent(new Event("change", { bubbles: true }));
                setStatus(eventStatus, `Selected ${generatedMteMatch.record.name}.`, "success");
                generatedMteMatch = null;
                useGeneratedMte.hidden = true;
            });
            const refreshEvents = async () => {
                setStatus(eventStatus, "Loading nearby events…", "working");
                try {
                    const latest = await loadClosureEvents();
                    latestClosureEvents = latest;
                    fillEventOptions(eventSelect, latest);
                    updateGeneratedMteButton(latest);
                    updateSidebarProgress();
                    setStatus(
                        eventStatus,
                        latest.length > 0
                            ? `${latest.length} nearby event(s) loaded.`
                            : "No nearby events found.",
                        latest.length > 0 ? "success" : "info",
                    );
                    console.info(`${LOG} event dropdown refreshed — ${latest.length} MTE(s) loaded.`);
                } catch (error) {
                    const message = error instanceof Error ? error.message : "Unknown error";
                    setStatus(eventStatus, `Could not load events: ${message}`, "error");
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
                element("option", { value: "gpt-4.1" }, "gpt-4.1 (most accurate)"),
                element("option", { value: "gpt-4.1-nano" }, "gpt-4.1-nano"),
            );
            const storedModel = GM_getValue(STORAGE_KEY_MODEL, "gpt-4.1-mini");
            modelSelect.value = MODELS.has(storedModel) ? storedModel : "gpt-4.1-mini";

            const descModeLabel = element("label", { for: "wme-ai-description-mode" }, "Description mode");
            const descModeSelect = element("select", { id: "wme-ai-description-mode" });
            const addCustomInlineButton = element(
                "button",
                { type: "button", className: "secondary" },
                "+ Add custom text",
            );
            const descModeRow = element("div", { className: "desc-mode-row" });
            descModeRow.append(descModeSelect, addCustomInlineButton);
            const descModeHint = element("p", { className: "hint" });
            const inlineCustomInput = element("input", {
                type: "text",
                placeholder: "Fixed description for every closure",
                "aria-label": "New custom closure description",
            });
            const inlineCustomSave = element("button", { type: "button" }, "Save");
            const inlineCustomEditor = element("div", { className: "custom-text-inline" });
            inlineCustomEditor.hidden = true;
            inlineCustomEditor.append(inlineCustomInput, inlineCustomSave);

            const defaultDescModeLabel = element(
                "label",
                { for: "wme-ai-default-description-mode" },
                "Default description mode",
            );
            const defaultDescModeSelect = element("select", {
                id: "wme-ai-default-description-mode",
            });
            const customTextsLabel = element("label", {}, "Custom descriptions");
            const customTextList = element("div", { className: "custom-text-list" });
            const settingsCustomInput = element("input", {
                type: "text",
                placeholder: "Add a fixed closure description",
                "aria-label": "Custom closure description",
            });
            const settingsCustomAdd = element("button", { type: "button" }, "Add");
            const settingsCustomEditor = element("div", { className: "custom-text-inline" });
            settingsCustomEditor.append(settingsCustomInput, settingsCustomAdd);

            const modeOptionExists = (select, value) => [...select.options]
                .some((option) => option.value === value);
            const refreshDescModeOptions = () => {
                const stageValue = descModeSelect.value;
                const settingsValue = defaultDescModeSelect.value;
                const customTexts = loadCustomTexts();
                const fill = (select, previousValue) => {
                    select.replaceChildren(
                        element("option", { value: "descriptive" }, "Descriptive"),
                        element("option", { value: "simple" }, "Simple"),
                    );
                    for (const item of customTexts) {
                        const displayText = item.text.length > 60
                            ? `${item.text.slice(0, 57)}…`
                            : item.text;
                        select.append(element(
                            "option",
                            { value: `custom:${item.id}`, title: item.text },
                            displayText,
                        ));
                    }
                    select.value = modeOptionExists(select, previousValue)
                        ? previousValue
                        : "descriptive";
                };
                fill(descModeSelect, stageValue);
                fill(defaultDescModeSelect, settingsValue);
            };
            const updateDescModeHint = () => {
                if (descModeSelect.value === "simple") {
                    descModeHint.textContent = "Uses only the closure reason — e.g. \"Road Repairs\".";
                    return;
                }
                if (descModeSelect.value.startsWith("custom:")) {
                    const customId = descModeSelect.value.slice("custom:".length);
                    const customText = loadCustomTexts().find((item) => item.id === customId)?.text || "";
                    descModeHint.textContent = `Uses your fixed text for every closure: \"${customText}\". No adaptation.`;
                    return;
                }
                descModeHint.textContent = "Builds each description from that closure's schedule and reason — e.g. \"Closed Weekdays 7:00am–3:00pm until Sep 2027, Road Repairs\". Adapts to each segment.";
            };
            const newCustomText = (text) => {
                const list = loadCustomTexts();
                let id;
                do {
                    id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                } while (list.some((item) => item.id === id));
                list.push({ id, text });
                saveCustomTexts(list);
                return id;
            };
            const renderCustomTextList = () => {
                customTextList.replaceChildren();
                const customTexts = loadCustomTexts();
                if (customTexts.length === 0) {
                    customTextList.append(element("span", { className: "hint" }, "No custom descriptions saved."));
                    return;
                }
                for (const item of customTexts) {
                    const row = element("div", { className: "custom-text-row" });
                    const remove = element("button", {
                        type: "button",
                        className: "secondary",
                        title: `Remove ${item.text}`,
                        "aria-label": `Remove ${item.text}`,
                    }, "✕");
                    remove.addEventListener("click", () => {
                        saveCustomTexts(loadCustomTexts().filter((candidate) => candidate.id !== item.id));
                        refreshDescModeOptions();
                        updateDescModeHint();
                        renderCustomTextList();
                    });
                    row.append(element("span", { title: item.text }, item.text), remove);
                    customTextList.append(row);
                }
            };
            refreshDescModeOptions();
            const storedDescMode = GM_getValue(STORAGE_KEY_DESC_MODE, "descriptive");
            const initialDescMode = typeof storedDescMode === "string"
                && modeOptionExists(descModeSelect, storedDescMode)
                ? storedDescMode
                : "descriptive";
            descModeSelect.value = initialDescMode;
            defaultDescModeSelect.value = initialDescMode;
            updateDescModeHint();
            renderCustomTextList();
            descModeSelect.addEventListener("change", updateDescModeHint);
            addCustomInlineButton.addEventListener("click", () => {
                inlineCustomEditor.hidden = false;
                inlineCustomInput.focus();
            });
            inlineCustomSave.addEventListener("click", () => {
                const text = inlineCustomInput.value.trim();
                if (!text) return;
                const id = newCustomText(text);
                refreshDescModeOptions();
                descModeSelect.value = `custom:${id}`;
                updateDescModeHint();
                renderCustomTextList();
                inlineCustomInput.value = "";
                inlineCustomEditor.hidden = true;
            });
            settingsCustomAdd.addEventListener("click", () => {
                const text = settingsCustomInput.value.trim();
                if (!text) return;
                newCustomText(text);
                settingsCustomInput.value = "";
                refreshDescModeOptions();
                updateDescModeHint();
                renderCustomTextList();
            });

            const unlockHint = element(
                "p",
                { className: "hint" },
                "Enter an API key to unlock the workflow.",
            );
            const saveSettings = element("button", { type: "button" }, "Save");
            const settingsStatus = element("span", {
                className: "settings-status",
                role: "status",
                "aria-live": "polite",
            });
            const setHomeLocked = (locked) => {
                homeTab.disabled = locked;
                homeTab.setAttribute("aria-disabled", String(locked));
                unlockHint.hidden = !locked;
                activateTab(locked ? "settings" : "home");
            };
            saveSettings.addEventListener("click", () => {
                const savedKey = keyInput.value.trim();
                GM_setValue(STORAGE_KEY_API, savedKey);
                GM_setValue(STORAGE_KEY_MODEL, modelSelect.value);
                GM_setValue(STORAGE_KEY_DESC_MODE, defaultDescModeSelect.value);
                descModeSelect.value = defaultDescModeSelect.value;
                updateDescModeHint();
                settingsStatus.textContent = "Saved.";
                setHomeLocked(!savedKey);
            });

            const generate = element("button", { type: "button" }, "Generate closures");
            const status = element("div", { className: "status", role: "status", "aria-live": "polite" });
            const interpretation = element("div", { className: "interpretation" });
            const closureMapToggle = element(
                "button",
                { type: "button", className: "accent-soft" },
                "Open proposal editor",
            );
            closureMapToggle.disabled = true;
            const mapReview = element("div", { className: "map-review", "aria-live": "polite" });
            mapReview.append(element("p", {}, "Generate proposals to review them on the map."));

            const regenerateWarning = element("div", {
                className: "regenerate-warning",
                role: "alert",
            });
            regenerateWarning.hidden = true;
            const regenerateMessage = element("p");
            const regenerateActions = element("div", { className: "regenerate-actions" });
            const confirmRegenerate = element("button", { type: "button" }, "Confirm regenerate");
            const cancelRegenerate = element("button", {
                type: "button",
                className: "secondary",
            }, "Cancel");
            regenerateActions.append(confirmRegenerate, cancelRegenerate);
            regenerateWarning.append(regenerateMessage, regenerateActions);

            const stage3Progress = createProgress("Proposals: 0");
            const applyProgress = createProgress("Applied: 0/0");
            const stage1 = createStage("Stage 1 — Prompt", true);
            const stage2 = createStage("Stage 2 — MTE", false);
            const stage3 = createStage("Stage 3 — Generate & Edit Proposals", false, stage3Progress);
            const stage4 = createStage("Stage 4 — Apply", false, applyProgress);

            const generateMte = element(
                "button",
                { type: "button", className: "create" },
                "Generate MTE",
            );
            const applySummary = element(
                "p",
                { className: "apply-summary", "aria-live": "polite" },
                "Ready to apply: 0 road closures across 0 corridors.",
            );
            const applyTrafficDetectionToggle = element("input", {
                id: "wme-ai-traffic-detection",
                type: "checkbox",
            });
            const applyTrafficDetectionLabel = element("label", {
                className: "apply-toggle-row",
                for: "wme-ai-traffic-detection",
            });
            applyTrafficDetectionLabel.append(
                applyTrafficDetectionToggle,
                element("span", {}, "Turn off traffic detection"),
            );
            const applyTrafficDetectionHint = element(
                "p",
                { className: "hint" },
                "When on, closures stay active until their end time even if Waze detects moving traffic. Off (default) matches WME's normal behavior.",
            );
            const apply = element(
                "button",
                { type: "button", disabled: "disabled" },
                "Apply closures",
            );
            const applyStatus = element("p", {
                className: "apply-status",
                role: "status",
                "aria-live": "polite",
            });

            stage1.body.append(prompt, mapCenterHint);
            stage2.body.append(eventSelect, eventStatus, useGeneratedMte, generateMte);
            stage3.body.append(
                descModeLabel,
                descModeRow,
                inlineCustomEditor,
                descModeHint,
                generate,
                regenerateWarning,
                status,
                interpretation,
                closureMapToggle,
                mapReview,
            );
            stage4.body.append(
                applySummary,
                applyTrafficDetectionLabel,
                applyTrafficDetectionHint,
                apply,
                applyStatus,
            );
            homePanel.append(stage1.stage, stage2.stage, stage3.stage, stage4.stage);

            settingsPanel.append(
                keyLabel,
                keyInput,
                warning,
                modelLabel,
                modelSelect,
                defaultDescModeLabel,
                defaultDescModeSelect,
                customTextsLabel,
                customTextList,
                settingsCustomEditor,
                saveSettings,
                settingsStatus,
                unlockHint,
            );
            root.append(tabBar, homePanel, settingsPanel);
            setHomeLocked(typeof storedKey !== "string" || !storedKey.trim());

            return {
                root,
                prompt,
                eventSelect,
                eventStatus,
                generateMte,
                keyInput,
                modelSelect,
                descModeSelect,
                defaultDescModeSelect,
                refreshDescModeOptions,
                generate,
                status,
                interpretation,
                closureMapToggle,
                mapReview,
                refreshEvents,
                stage3Bar: stage3Progress.fill,
                stage3ProgressLabel: stage3Progress.label,
                stage3ProgressTrack: stage3Progress.track,
                applyBar: applyProgress.fill,
                applyProgressLabel: applyProgress.label,
                applyProgressTrack: applyProgress.track,
                applySummary,
                applyTrafficDetectionToggle,
                apply,
                applyStatus,
                regenerateWarning,
                regenerateMessage,
                confirmRegenerate,
                cancelRegenerate,
                setHomeLocked,
                setStage3Expanded: stage3.setExpanded,
                setStage4Expanded: stage4.setExpanded,
            };
        }

        async function buildContext() {
            const segmentsApi = sdk.DataModel.Segments;
            const loadedSegments = segmentsApi.getAll();
            const segmentRecords = [];
            const generationAllowedIdSet = new Set();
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
                        generationAllowedIdSet.add(segment.id);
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
            proposalSegmentIndex = new Map(segmentRecords.map((segment) => [
                segment.id,
                { fromNodeId: segment.fromNodeId, toNodeId: segment.toNodeId },
            ]));
            allowedIdSet = generationAllowedIdSet;
            return { segmentRecords, allowedIdSet: generationAllowedIdSet, counts };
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
                                recurrence: {
                                    type: ["object", "null"],
                                    additionalProperties: false,
                                    properties: {
                                        daysOfWeek: {
                                            type: "array",
                                            items: {
                                                type: "string",
                                                enum: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
                                            },
                                        },
                                        untilDate: {
                                            type: "string",
                                            pattern: "^\\d{4}-\\d{2}-\\d{2}$",
                                        },
                                        exceptions: {
                                            type: "array",
                                            items: {
                                                type: "object",
                                                additionalProperties: false,
                                                properties: {
                                                    date: {
                                                        type: "string",
                                                        pattern: "^\\d{4}-\\d{2}-\\d{2}$",
                                                    },
                                                    skip: { type: "boolean" },
                                                    direction: {
                                                        type: ["string", "null"],
                                                        enum: ["FROM_TO", "TO_FROM", "BOTH", null],
                                                    },
                                                    description: { type: ["string", "null"] },
                                                },
                                                required: [
                                                    "date",
                                                    "skip",
                                                    "direction",
                                                    "description",
                                                ],
                                            },
                                        },
                                    },
                                    required: ["daysOfWeek", "untilDate", "exceptions"],
                                },
                                description: { type: "string", maxLength: 40 },
                                isPermanent: { type: "boolean" },
                            },
                            required: [
                                "roadName",
                                "fromCrossStreet",
                                "toCrossStreet",
                                "direction",
                                "startLocal",
                                "endLocal",
                                "recurrence",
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
                "startLocal and endLocal always describe the FIRST occurrence's window: its date, its daily start time, and (via start-to-end span) each occurrence's duration.",
                "If the request repeats on a schedule (e.g. 'daily 9am-5pm Monday-Friday until Aug 31'), set recurrence.daysOfWeek to the weekdays it applies to (MO,TU,WE,TH,FR,SA,SU) and recurrence.untilDate to the last calendar date it runs, inclusive (YYYY-MM-DD). Set startLocal to the first day at the daily start time and endLocal to that same first day at the daily end time. For 'daily' with no weekday restriction include all seven days.",
                "If the request carves out specific dates from the recurring rule (e.g. 'except Aug 27 where it is one-way eastbound', or 'except Sept 1, no closure'), list them in recurrence.exceptions. Each exception has date (YYYY-MM-DD), skip (true when there is NO closure that day), direction (FROM_TO, TO_FROM, BOTH, or null to keep the base direction), and description (a short Title-Case reason in five words or fewer, no road name/date, or null to keep the base).",
                "An exception's direction names the CLOSED travel direction. If the request says a direction is 'allowed', 'open', or 'one-way <X>', close the OPPOSITE direction (e.g. 'one-way allowed eastbound' means eastbound stays open, so close the westbound direction).",
                "Leave recurrence.exceptions as an empty array when the request has no per-date exceptions.",
                "If the request is a single one-off closure, set recurrence to null.",
                "The description field is a short reason for the closure — the WHY only — in five words or fewer, Title Case (e.g. \"Water Main Replacement\", \"Construction\", \"Road Repairs\", \"Vehicle Incident\", \"Parade\").",
                "Never put the road name, cross-street names, dates, times, or travel direction in the description; the app shows those separately.",
                "If the request does not state a reason for the closure, return an empty string for description — never guess or invent a reason.",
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

        function callOpenAIMte(prompt, model, key) {
            const now = new Date();
            const today = [
                String(now.getFullYear()).padStart(4, "0"),
                String(now.getMonth() + 1).padStart(2, "0"),
                String(now.getDate()).padStart(2, "0"),
            ].join("-");
            const systemPrompt = [
                "Extract one Major Traffic Event from the user's closure request.",
                "Choose an event name as short as possible while still accurately representing the event, at most 25 characters, in Title Case.",
                "Do not put a year in the name, and never use the word \"Annual\".",
                `Set category to exactly one of: ${MTE_CATEGORIES.join(", ")}.`,
                `The user's current calendar date is ${today}; resolve relative dates against it.`,
                "Return startDate and endDate in YYYY-MM-DD HH:mm format.",
                "Dates and times are local wall-clock values at the event location, matching WME's event form; do not include a timezone or convert them to UTC.",
                "endDate must be later than startDate.",
                "Write a short description focused only on the traffic impact for drivers; no promotional wording, no year, and do not restate the exact dates.",
            ].join(" ");
            const mteSchema = {
                type: "object",
                additionalProperties: false,
                properties: {
                    name: { type: "string", maxLength: 25 },
                    category: { type: "string", enum: MTE_CATEGORIES },
                    startDate: {
                        type: "string",
                        pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$",
                    },
                    endDate: {
                        type: "string",
                        pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$",
                    },
                    description: { type: "string" },
                },
                required: ["name", "category", "startDate", "endDate", "description"],
            };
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
                        name: "major_traffic_event",
                        strict: true,
                        schema: mteSchema,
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
                            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
                                || typeof parsed.name !== "string"
                                || typeof parsed.category !== "string"
                                || !MTE_CATEGORIES.includes(parsed.category)
                                || typeof parsed.startDate !== "string"
                                || typeof parsed.endDate !== "string"
                                || typeof parsed.description !== "string") {
                                throw new Error("The structured response did not contain valid MTE metadata.");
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

        function normalizeMteMetadata(rawMetadata) {
            const sourceName = rawMetadata.name.trim();
            if (!sourceName) throw new Error("OpenAI returned an empty MTE name.");
            const name = sourceName.slice(0, 25);
            if (!MTE_CATEGORIES.includes(rawMetadata.category)) {
                throw new Error(`OpenAI returned an unsupported MTE category: ${rawMetadata.category}.`);
            }
            let startMs;
            let endMs;
            try {
                startMs = Pure.wmeTime.parseLocalDateTime(rawMetadata.startDate);
            } catch (error) {
                throw new Error(`MTE startDate ${error.message}.`);
            }
            try {
                endMs = Pure.wmeTime.parseLocalDateTime(rawMetadata.endDate);
            } catch (error) {
                throw new Error(`MTE endDate ${error.message}.`);
            }
            if (endMs <= startMs) throw new Error("MTE endDate must be later than startDate.");
            return {
                metadata: {
                    name,
                    category: rawMetadata.category,
                    startDate: rawMetadata.startDate,
                    endDate: rawMetadata.endDate,
                    description: rawMetadata.description,
                },
                originalName: sourceName,
                nameWasTruncated: sourceName.length > 25,
            };
        }

        function internalMteError(operation, error) {
            const detail = error instanceof Error ? error.message : String(error);
            return new Error(`Could not ${operation}: ${detail}`);
        }

        function sleep(ms) {
            return new Promise((resolve) => setTimeout(resolve, ms));
        }

        function queryNativeCreateEventButton() {
            // The button lives in WME's Events (MTES) list view. Prefer the stable
            // class selector; fall back to a wz-button/button whose visible text is
            // exactly "Create event" / "Add event".
            const byClass = document.querySelector("wz-button.mte-add-button, wz-button.add-mte");
            if (byClass) return byClass;
            return [...document.querySelectorAll("wz-button, button, [role='button']")]
                .find((button) => {
                    const text = (button.textContent || "").trim().replace(/\s+/g, " ").toLowerCase();
                    const label = (button.getAttribute?.("label") || "").trim().toLowerCase();
                    return text === "create event" || text === "add event"
                        || label === "create event" || label === "add event";
                }) || null;
        }

        function isNativeButtonDisabled(button) {
            return button.disabled === true
                || button.getAttribute?.("aria-disabled") === "true"
                || (button.hasAttribute?.("disabled")
                    && button.getAttribute?.("disabled") !== "false");
        }

        // The native "Create event" button is only mounted while WME's Events tab
        // (the MTES sidebar pane) is the active tab. We run from our own script tab,
        // so open the Events tab first, then wait for the list view + button to mount.
        async function ensureNativeCreateEventButton() {
            let button = queryNativeCreateEventButton();
            if (!button) {
                const eventsTab = document.querySelector('wz-navigation-item[data-for="mtes"]');
                if (!eventsTab) {
                    throw new Error(
                        'Could not find WME\'s Events sidebar tab (wz-navigation-item[data-for="mtes"]). '
                        + "Open the native Events tab once, then try again.",
                    );
                }
                // wz-navigation-item's real clickable is <button class="navigation-button">
                // inside its shadow root; a host-level click never reaches the handler.
                const clickTarget = eventsTab.shadowRoot?.querySelector("button.navigation-button")
                    || eventsTab.shadowRoot?.querySelector("button, [role='button']")
                    || eventsTab.firstElementChild
                    || eventsTab;
                try {
                    clickTarget.click();
                } catch (error) {
                    throw internalMteError("open WME's native Events tab", error);
                }
                // React renders the pane asynchronously; poll up to ~3s.
                for (let i = 0; i < 60 && !button; i += 1) {
                    await sleep(50);
                    button = queryNativeCreateEventButton();
                }
            }
            if (!button) {
                throw new Error(
                    "WME's native Create event button did not appear after opening the Events tab. "
                    + 'Open the Events tab manually, confirm the "Create event" button is visible, then try again.',
                );
            }
            if (isNativeButtonDisabled(button)) {
                throw new Error("WME's native Create event button is disabled for this account or editor state.");
            }
            return button;
        }

        // Positively identify an action as a blank/new MTE create action, so we only
        // ever undo something we own — never a foreign edit that happens to sit on the
        // undo stack. Identity is by type (CreateObjectLegacy carrying a
        // MajorTrafficEvent), never by stack position or length.
        function isMteCreateAction(action) {
            try {
                if (!action || action.constructor?.name !== "CreateObjectLegacy") return false;
                if (typeof action.getObject !== "function") return false;
                const object = action.getObject();
                return !!object && object.constructor?.name === "MajorTrafficEvent";
            } catch (_error) {
                return false;
            }
        }

        function undoOwnedAction(actionManager, ownedAction) {
            const undoStack = actionManager._undoStack;
            if (!Array.isArray(undoStack)) {
                throw new Error("actionManager._undoStack is unavailable");
            }
            if (undoStack[undoStack.length - 1] !== ownedAction) {
                throw new Error("it is no longer the newest undo action (another edit intervened)");
            }
            if (typeof actionManager.undo !== "function") {
                throw new Error("actionManager.undo is unavailable");
            }
            actionManager.undo();
            const afterStack = actionManager._undoStack;
            if (Array.isArray(afterStack) && afterStack[afterStack.length - 1] === ownedAction) {
                throw new Error("actionManager.undo did not remove the action");
            }
            // A normal undo pushes the creation into redo history, where a later redo
            // could re-add it. Warn so a stray MTE can't silently reappear.
            const redoStack = actionManager._redoStack;
            if (Array.isArray(redoStack) && redoStack.includes(ownedAction)) {
                console.warn(`${LOG} rolled-back MTE remains in WME's redo history; a redo would re-add it.`);
            }
        }

        function undoPrimedMte(actionManager, primedAction) {
            try {
                undoOwnedAction(actionManager, primedAction);
            } catch (error) {
                throw internalMteError(
                    "undo the blank native MTE; discard the leftover unsaved event manually before continuing",
                    error,
                );
            }
        }

        function rollbackInjectedMte(actionManager, createAction) {
            try {
                undoOwnedAction(actionManager, createAction);
            } catch (error) {
                throw internalMteError("roll back the generated MTE after the native form failed to open", error);
            }
        }

        async function injectMajorTrafficEvent(metadata) {
            let wme;
            try {
                wme = pageWindow.W;
                if (!wme) throw new Error("pageWindow.W is unavailable");
            } catch (error) {
                throw internalMteError("access WME's page-window internals", error);
            }

            let actionManager;
            try {
                actionManager = wme.model?.actionManager;
                if (!actionManager || typeof actionManager.add !== "function") {
                    throw new Error("W.model.actionManager.add is unavailable");
                }
            } catch (error) {
                throw internalMteError("access W.model.actionManager", error);
            }

            let requestMteShow;
            try {
                const commands = Pure.wmeCompatibility.resolveCommands(pageWindow, wme);
                if (!commands) {
                    throw new Error(
                        "neither W.commands nor Backbone.Radio's commands channel is available",
                    );
                }
                requestMteShow = (mteId) => commands.request("mtes:show", mteId);
            } catch (error) {
                throw internalMteError("access WME's command channel for the native MTE form", error);
            }

            let MteClass = cachedMteClass;
            let CreateObjectLegacy = cachedCreateObjectLegacy;
            if (!MteClass) {
                try {
                    const repository = wme.model?.majorTrafficEvents;
                    if (!repository || typeof repository.getObjectArray !== "function") {
                        throw new Error("W.model.majorTrafficEvents.getObjectArray is unavailable");
                    }
                    const existingMtes = repository.getObjectArray();
                    if (!Array.isArray(existingMtes)) {
                        throw new Error("majorTrafficEvents.getObjectArray did not return an array");
                    }
                    MteClass = existingMtes[0]?.constructor || null;
                } catch (error) {
                    throw internalMteError("capture MajorTrafficEvent from WME's live repository", error);
                }
            }

            if (!MteClass || !CreateObjectLegacy) {
                const addButton = await ensureNativeCreateEventButton();
                let preClickTop;
                try {
                    const undoStack = actionManager._undoStack;
                    if (!Array.isArray(undoStack)) {
                        throw new Error("actionManager._undoStack is unavailable");
                    }
                    // Snapshot the current top so we can positively identify the NEW
                    // blank-MTE action by type below — never by stack length. A foreign
                    // action arriving during the poll must not be mistaken for ours.
                    preClickTop = undoStack.length ? undoStack[undoStack.length - 1] : null;
                } catch (error) {
                    throw internalMteError("read the undo stack before priming MTE creation", error);
                }

                try {
                    addButton.click();
                } catch (error) {
                    throw internalMteError("click WME's native Create event button", error);
                }

                let primedAction = null;
                try {
                    // WME's React handler pushes the create action asynchronously; poll up
                    // to ~3s for a NEW MajorTrafficEvent create action to appear at the top
                    // of the stack. We only ever act on an action we positively own; if a
                    // different edit lands on top instead, we abort without touching it.
                    for (let i = 0; i < 60; i += 1) {
                        const stack = actionManager._undoStack;
                        const top = Array.isArray(stack) && stack.length
                            ? stack[stack.length - 1]
                            : null;
                        if (top && top !== preClickTop && isMteCreateAction(top)) {
                            primedAction = top;
                            break;
                        }
                        await sleep(50);
                    }
                    if (!primedAction) {
                        throw new Error(
                            "WME's native create action did not settle at the top of the undo stack "
                            + "(another edit may have intervened). If WME shows a blank event, discard it manually.",
                        );
                    }
                } catch (error) {
                    throw internalMteError(
                        "capture the native create action; if WME shows a blank event, discard it before retrying",
                        error,
                    );
                }

                let captureError = null;
                try {
                    CreateObjectLegacy = primedAction.constructor;
                    if (typeof CreateObjectLegacy !== "function"
                        || CreateObjectLegacy.name !== "CreateObjectLegacy") {
                        throw new Error(`expected CreateObjectLegacy, received ${CreateObjectLegacy?.name || "an unnamed class"}`);
                    }
                    if (typeof primedAction.getObject !== "function") {
                        throw new Error("CreateObjectLegacy.getObject is unavailable");
                    }
                    const primedMte = primedAction.getObject();
                    if (!primedMte) throw new Error("CreateObjectLegacy.getObject returned no MTE");
                    MteClass = MteClass || primedMte.constructor;
                    if (typeof MteClass !== "function" || MteClass.name !== "MajorTrafficEvent") {
                        throw new Error(`expected MajorTrafficEvent, received ${MteClass?.name || "an unnamed class"}`);
                    }
                } catch (error) {
                    captureError = internalMteError("capture the verified MTE creation classes", error);
                }

                undoPrimedMte(actionManager, primedAction);
                if (captureError) throw captureError;
                cachedCreateObjectLegacy = CreateObjectLegacy;
                cachedMteClass = MteClass;
            }

            try {
                if (typeof MteClass !== "function" || MteClass.name !== "MajorTrafficEvent") {
                    throw new Error("MajorTrafficEvent was not captured");
                }
                if (typeof CreateObjectLegacy !== "function"
                    || CreateObjectLegacy.name !== "CreateObjectLegacy") {
                    throw new Error("CreateObjectLegacy was not captured");
                }
            } catch (error) {
                throw internalMteError("validate the cached WME MTE classes", error);
            }

            let mte;
            try {
                mte = new MteClass({
                    names: [{ locale: "en", value: metadata.name }],
                    descriptions: [{ locale: "en", value: metadata.description }],
                    category: metadata.category,
                    startDate: metadata.startDate,
                    endDate: metadata.endDate,
                    lockRank: 2,
                });
            } catch (error) {
                throw internalMteError("construct the pre-filled MajorTrafficEvent", error);
            }

            let createAction;
            try {
                createAction = new CreateObjectLegacy(mte);
            } catch (error) {
                throw internalMteError("construct CreateObjectLegacy for the pre-filled MTE", error);
            }
            try {
                actionManager.add(createAction);
            } catch (error) {
                throw internalMteError("add the pre-filled MTE to WME's action manager", error);
            }

            let mteId;
            try {
                if (typeof mte.getID !== "function") throw new Error("MajorTrafficEvent.getID is unavailable");
                mteId = mte.getID();
                // The mtes:show responder belongs to WME's Events list component.
                // Mount that component even when the creation classes came from
                // our cache and the user is currently on this script's tab.
                await ensureNativeCreateEventButton();
                await sleep(0);
                await Promise.resolve(requestMteShow(mteId));
            } catch (error) {
                try {
                    rollbackInjectedMte(actionManager, createAction);
                } catch (rollbackError) {
                    throw new Error(
                        `${internalMteError("open the generated MTE in WME's native form", error).message} `
                        + `${rollbackError.message} Reload WME to discard any leftover unsaved MTE.`,
                    );
                }
                throw new Error(
                    `${internalMteError("open the generated MTE in WME's native form", error).message} The generated edit was rolled back.`,
                );
            }
            return mte;
        }

        function callOpenAIAttributes(instruction, model, key) {
            const now = new Date();
            const today = [
                String(now.getFullYear()).padStart(4, "0"),
                String(now.getMonth() + 1).padStart(2, "0"),
                String(now.getDate()).padStart(2, "0"),
            ].join("-");
            const systemPrompt = [
                "The user has already selected the exact road segments for a closure.",
                "Extract only the closure attributes; never choose, identify, or mention segments.",
                "Return local wall-clock start and end times matching WME's closure form.",
                `The user's current calendar date is ${today}; resolve relative dates against it.`,
                "Return startLocal and endLocal in YYYY-MM-DD HH:mm format.",
                "endLocal must be later than startLocal.",
                "startLocal and endLocal always describe the FIRST occurrence's window: its date, its daily start time, and (via start-to-end span) each occurrence's duration.",
                "Distinguish a CONTINUOUS closure from a RECURRING one. A continuous closure means the road stays shut the entire time without reopening (e.g. 'closed all day every day from Aug 17 to Aug 28', 'closed 24/7 for two weeks'). Model it as a SINGLE closure with recurrence = null: startLocal = first date at 00:00, endLocal = last date at 23:59. Do NOT use recurrence for a continuous closure.",
                "Only use recurrence when the road REOPENS between occurrences (e.g. 'closed 9am-5pm each weekday, open evenings and weekends'). Then set recurrence.daysOfWeek to the weekdays it applies to (MO,TU,WE,TH,FR,SA,SU), recurrence.untilDate to the last calendar date it runs inclusive (YYYY-MM-DD), startLocal to the first day at the daily start time, and endLocal to that same first day at the daily end time.",
                "Weekday names attached to a specific calendar date (e.g. 'Mon Aug 17', 'until Fri Aug 28') are just labels for those dates, NOT a weekday filter. 'Every day' or 'daily' means all seven days unless the user explicitly names specific weekdays as a repeating pattern.",
                "If the request is a single one-off closure, set recurrence to null.",
                "Set isPermanent to false unless the user explicitly describes a permanent closure.",
                "Use a short description suitable for a WME road closure.",
            ].join(" ");
            const attributeSchema = {
                type: "object",
                additionalProperties: false,
                properties: {
                    startLocal: {
                        type: "string",
                        pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$",
                    },
                    endLocal: {
                        type: "string",
                        pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$",
                    },
                    recurrence: {
                        type: ["object", "null"],
                        additionalProperties: false,
                        properties: {
                            daysOfWeek: {
                                type: "array",
                                items: {
                                    type: "string",
                                    enum: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
                                },
                            },
                            untilDate: {
                                type: "string",
                                pattern: "^\\d{4}-\\d{2}-\\d{2}$",
                            },
                        },
                        required: ["daysOfWeek", "untilDate"],
                    },
                    isPermanent: { type: "boolean" },
                    description: { type: "string" },
                },
                required: ["startLocal", "endLocal", "recurrence", "isPermanent", "description"],
            };
            const requestBody = {
                model,
                temperature: 0,
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: `Closure details:\n${instruction}` },
                ],
                response_format: {
                    type: "json_schema",
                    json_schema: {
                        name: "closure_attributes",
                        strict: true,
                        schema: attributeSchema,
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
                            if (!parsed || typeof parsed !== "object"
                                || typeof parsed.startLocal !== "string"
                                || typeof parsed.endLocal !== "string"
                                || (parsed.recurrence !== null
                                    && (typeof parsed.recurrence !== "object"
                                        || Array.isArray(parsed.recurrence)))
                                || typeof parsed.isPermanent !== "boolean"
                                || typeof parsed.description !== "string") {
                                throw new Error("The structured response did not contain closure attributes.");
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

        function callOpenAIDescriptions({ prompt, groups, focusedId, model, key }) {
            const now = new Date();
            const today = [
                String(now.getFullYear()).padStart(4, "0"),
                String(now.getMonth() + 1).padStart(2, "0"),
                String(now.getDate()).padStart(2, "0"),
            ].join("-");
            const systemPrompt = [
                "You are editing the closure descriptions a user is reviewing in a list. Below is exactly what the user sees for every closure.",
                "Rewrite descriptions to satisfy the user's instruction. Each closure has different attributes (schedule, direction, road, reason); adapt each description to its own closure — never copy one closure's specifics onto another.",
                `By default change ONLY the focused closure (id = ${focusedId}). Change other closures only if the user's instruction clearly refers to them (e.g. 'all', 'every', 'the Main St ones').`,
                "Keep each description concise and suitable for a WME road closure.",
                "Return only the closures you are changing, each with its id and the full new description.",
                `The user's current calendar date is ${today}.`,
                "Never include the road name or cross-street names; the app shows the road directly above the description.",
                "Keep each description short and factual — the reason and, when useful, when the road reopens.",
            ].join(" ");
            const descriptionSchema = {
                type: "object",
                additionalProperties: false,
                properties: {
                    updates: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                id: { type: "string" },
                                description: { type: "string" },
                            },
                            required: ["id", "description"],
                        },
                    },
                },
                required: ["updates"],
            };
            const requestBody = {
                model,
                temperature: 0,
                messages: [
                    { role: "system", content: systemPrompt },
                    {
                        role: "user",
                        content: `Visible closure groups:\n${JSON.stringify(groups, null, 2)}\n\nInstruction:\n${prompt}`,
                    },
                ],
                response_format: {
                    type: "json_schema",
                    json_schema: {
                        name: "closure_description_updates",
                        strict: true,
                        schema: descriptionSchema,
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
                            if (!parsed || typeof parsed !== "object"
                                || !Array.isArray(parsed.updates)
                                || parsed.updates.some((update) => !update
                                    || typeof update !== "object"
                                    || Array.isArray(update)
                                    || typeof update.id !== "string"
                                    || typeof update.description !== "string")) {
                                throw new Error("The structured response did not contain valid description updates.");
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

        function renderGroupSummaries(container, summaries) {
            for (const summary of summaries) {
                const directionText = summary.direction === "MIXED"
                    ? "Mixed directions"
                    : Pure.directionMap.label({ direction: summary.direction });
                const block = element("div");
                const rangeLine = element("p");
                rangeLine.append(element("strong", {}, summary.rangeText));
                if (Array.isArray(summary.fuzzyBadges) && summary.fuzzyBadges.length > 0) {
                    const badgeText = summary.fuzzyBadges.join(" ");
                    rangeLine.append(" ", element("span", {
                        className: "hint",
                        title: badgeText,
                    }, badgeText));
                }
                block.append(
                    rangeLine,
                    element("p", {}, `${directionText} · ${summary.scheduleText}`),
                    element("p", { className: "hint" }, summary.countText),
                );
                container.append(block);
            }
        }

        // Renders one corridor card with a selectable line per schedule variant.
        // Clicking a variant passes its first proposal index to selectProposal,
        // which expands the selection to the whole schedule group.
        function renderGroupList(container, proposals, selectedIndexes, onSelect, onToggleExpand) {
            const summaries = Pure.schedule.summarize(proposals);
            const bindings = proposalGroupBindings(proposals);

            const corridors = new Map();
            summaries.forEach((summary, summaryIndex) => {
                if (!corridors.has(summary.corridorId)) {
                    corridors.set(summary.corridorId, []);
                }
                corridors.get(summary.corridorId).push({
                    summary,
                    binding: bindings[summaryIndex],
                });
            });

            for (const [corridorId, variants] of corridors.entries()) {
                const expanded = expandedCorridorIds.has(corridorId);
                const card = element("div", {
                    className: `corridor-card${expanded ? "" : " collapsed"}`,
                });
                const head = element("button", {
                    type: "button",
                    className: "corridor-head",
                    "aria-expanded": String(expanded),
                });
                head.append(
                    element("span", { className: "corridor-caret", "aria-hidden": "true" }, expanded ? "▾" : "▸"),
                    element("strong", {}, variants[0].summary.rangeText),
                );
                head.addEventListener("click", () => {
                    if (expandedCorridorIds.has(corridorId)) expandedCorridorIds.delete(corridorId);
                    else expandedCorridorIds.add(corridorId);
                    onToggleExpand();
                });
                const list = element("ol", { className: "group-list" });
                for (const { summary, binding } of variants) {
                    const selected = binding.memberIndexes.length > 0
                        && binding.memberIndexes.every((index) => selectedIndexes.has(index));
                    const item = element("li");
                    item.className = "group-row";
                    const button = element("button", {
                        type: "button",
                        className: `group-item${selected ? " selected" : ""}`,
                    });
                    button.append(
                        element("p", {}, `${summary.directionLabel} · ${summary.scheduleText}`),
                        element("p", { className: "hint" }, summary.countText),
                    );
                    button.addEventListener("click", () => onSelect(binding.firstIndex));
                    const description = proposals[binding.firstIndex]?.description || "";
                    const descriptionChip = element("button", {
                        type: "button",
                        className: "desc-chip",
                        title: description,
                        "data-description": description,
                        "aria-label": `Edit description: ${description}`,
                    }, "Description");
                    descriptionChip.addEventListener("click", (event) => {
                        event.stopPropagation();
                        renderDescriptionPopup(binding, summary);
                    });
                    item.append(button, descriptionChip);
                    list.append(item);
                }
                card.append(head, list);
                container.append(card);
            }
            return summaries.length;
        }

        function closeDescriptionPopup() {
            if (descriptionPopup) descriptionPopup.remove();
            descriptionPopup = null;
        }

        function currentDescriptionGroups() {
            const summaries = Pure.schedule.summarize(activeValidation.proposals);
            const bindings = proposalGroupBindings(activeValidation.proposals);
            return summaries.map((summary, index) => {
                const binding = bindings[index];
                const firstMember = binding
                    ? activeValidation.proposals[binding.firstIndex]
                    : null;
                return {
                    id: binding?.key || `unknown-${index}`,
                    rangeText: summary.rangeText,
                    scheduleText: summary.scheduleText,
                    directionLabel: summary.directionLabel,
                    reason: typeof firstMember?.reason === "string"
                        ? firstMember.reason
                        : (firstMember?.description || ""),
                    currentDescription: firstMember?.description || "",
                };
            });
        }

        function renderDescriptionPopup(binding, summary) {
            closeDescriptionPopup();
            const overlay = element("div", { className: "waic-description-overlay" });
            const popup = element("section", {
                className: "waic-description-popup",
                role: "dialog",
                "aria-modal": "true",
                "aria-label": "Edit closure description",
            });
            const currentDescription = element("textarea", {
                "aria-label": "Current closure description",
            });
            currentDescription.value = activeValidation.proposals[binding.firstIndex]?.description || "";
            const rewritePrompt = element("textarea", {
                placeholder: "Describe how to change the description…",
                "aria-label": "Description rewrite instruction",
            });
            const status = element("p", {
                className: "status",
                role: "status",
                "aria-live": "polite",
            });
            const actions = element("div", { className: "actions" });
            const save = element("button", { type: "button" }, "Save description");
            const submit = element("button", { type: "button", className: "accent-soft" }, "Submit AI rewrite");
            const cancel = element("button", { type: "button", className: "secondary" }, "Cancel");
            const setBusy = (busy) => {
                currentDescription.disabled = busy;
                rewritePrompt.disabled = busy;
                save.disabled = busy;
                submit.disabled = busy;
                cancel.disabled = busy;
            };
            save.addEventListener("click", () => {
                for (const index of binding.memberIndexes) {
                    const proposal = activeValidation.proposals[index];
                    if (proposal) proposal.description = currentDescription.value;
                }
                closeDescriptionPopup();
                refreshProposalReview();
                setStatus(ui.status, "Description saved for the selected closure group.", "success");
            });
            submit.addEventListener("click", async () => {
                const prompt = rewritePrompt.value.trim();
                const key = ui.keyInput.value.trim();
                status.classList.remove("error");
                if (!prompt) {
                    status.textContent = "Describe how the description should change.";
                    status.classList.add("error");
                    return;
                }
                if (!key) {
                    status.textContent = "Enter an OpenAI API key in the sidebar first.";
                    status.classList.add("error");
                    return;
                }
                setBusy(true);
                status.textContent = "Rewriting description…";
                try {
                    const response = await callOpenAIDescriptions({
                        prompt,
                        groups: currentDescriptionGroups(),
                        focusedId: binding.key,
                        model: ui.modelSelect.value,
                        key,
                    });
                    const bindingByKey = new Map(proposalGroupBindings(
                        activeValidation.proposals,
                    ).map((currentBinding) => [currentBinding.key, currentBinding]));
                    let appliedCount = 0;
                    for (const update of response.updates) {
                        const currentBinding = bindingByKey.get(update.id);
                        if (!currentBinding) continue;
                        for (const index of currentBinding.memberIndexes) {
                            const proposal = activeValidation.proposals[index];
                            if (proposal) proposal.description = update.description;
                        }
                        appliedCount += 1;
                    }
                    closeDescriptionPopup();
                    refreshProposalReview();
                    setStatus(ui.status, `Updated ${appliedCount} closure description${appliedCount === 1 ? "" : "s"}.`, "success");
                } catch (error) {
                    setBusy(false);
                    status.classList.add("error");
                    status.textContent = error instanceof Error
                        ? error.message
                        : "Could not rewrite the description.";
                }
            });
            cancel.addEventListener("click", closeDescriptionPopup);
            actions.append(save, submit, cancel);
            popup.append(
                element("h3", {}, summary.rangeText),
                element("p", {}, `${summary.directionLabel} · ${summary.scheduleText}`),
                element("label", {}, "Current description"),
                currentDescription,
                element("label", {}, "AI rewrite instruction"),
                rewritePrompt,
                actions,
                status,
            );
            overlay.append(popup);
            overlay.addEventListener("click", (event) => {
                if (event.target === overlay) closeDescriptionPopup();
            });
            document.body.append(overlay);
            descriptionPopup = overlay;
            currentDescription.focus();
        }

        function renderMapReview(container, proposals, missingOnMap) {
            container.replaceChildren();
            if (proposals.length === 0) {
                container.append(element("p", {}, "No valid proposal is selected."));
                return;
            }
            renderGroupSummaries(container, Pure.schedule.summarize(proposals));
            if (missingOnMap) {
                container.append(element(
                    "p",
                    { className: "rejected" },
                    "One or more selected segments are no longer loaded, so their map overlays cannot be rendered.",
                ));
            }
        }

        const ui = buildUi();
        let activeValidation = { ok: true, proposals: [], errors: [] };

        function currentDescriptionMode() {
            return ui.descModeSelect?.value || "descriptive";
        }

        function updateSidebarProgress() {
            const roadCount = activeValidation.proposals.length;
            const attemptedCount = roadCount + activeValidation.errors.length;
            const proposalPercent = attemptedCount > 0
                ? Math.round((roadCount / attemptedCount) * 100)
                : 0;
            const corridorCount = new Set(Pure.schedule.summarize(
                activeValidation.proposals,
            ).map((summary) => summary.corridorId)).size;

            ui.stage3ProgressLabel.textContent = attemptedCount > 0
                ? `Proposals: ${roadCount}/${attemptedCount}`
                : "Proposals: 0";
            ui.stage3Bar.style.transform = `scaleX(${proposalPercent / 100})`;
            ui.stage3ProgressTrack.setAttribute("aria-valuemax", String(attemptedCount));
            ui.stage3ProgressTrack.setAttribute("aria-valuenow", String(roadCount));

            ui.applyProgressLabel.textContent = roadCount > 0
                ? `Applied: 0/${roadCount}`
                : "Applied: 0/0";
            ui.applyBar.style.transform = "scaleX(0)";
            ui.applyProgressTrack.setAttribute("aria-valuemax", String(roadCount));
            ui.applyProgressTrack.setAttribute("aria-valuenow", "0");
            ui.applySummary.textContent = `Ready to apply: ${roadCount} road closure(s) across ${corridorCount} corridor(s).`;
            ui.apply.disabled = roadCount === 0;
            ui.apply.textContent = "Apply closures";

            ui.closureMapToggle.disabled = roadCount === 0;
            ui.closureMapToggle.textContent = editorModeActive
                ? "Editor open (see map)"
                : "Open proposal editor";
        }

        function setNativeLayerCheckbox(methodName, isChecked) {
            try {
                sdk.LayerSwitcher[methodName]({ isChecked });
            } catch (error) {
                console.warn(`${LOG} could not set native layer through ${methodName}:`, error);
            }
        }

        function acquireEditingLock() {
            if (editingLockId !== null) return;
            try {
                // MUST-VERIFY (Tampermonkey): lockEditing() must still permit map viewing; selection is only needed in Add, which releases the lock first.
                // MUST-VERIFY (Tampermonkey): confirm lockEditing blocks segment modification.
                editingLockId = sdk.Editing.lockEditing();
            } catch (error) {
                editingLockId = null;
                console.error(`${LOG} could not lock WME editing for proposal review:`, error);
            }
        }

        function releaseEditingLock() {
            if (editingLockId === null) return;
            const lockId = editingLockId;
            try {
                sdk.Editing.releaseEditingLock({ lockId });
            } catch (error) {
                console.error(`${LOG} could not release WME editing lock:`, error);
            } finally {
                editingLockId = null;
            }
        }

        function clearWmeSelection() {
            try {
                sdk.Editing.clearSelection();
            } catch (error) {
                console.warn(`${LOG} could not clear WME selection:`, error);
            }
        }

        function editorContainer() {
            return document.querySelector(".olMap")
                || document.getElementById("map")
                || document.querySelector("#WazeMap")
                || document.body;
        }

        function ensureEditorToolbar() {
            if (editorToolbar?.isConnected) return editorToolbar;
            const container = editorContainer();
            editorToolbar = element("section", {
                className: `waic-editor${container === document.body ? " fallback" : ""}`,
                role: "region",
                "aria-label": "Proposal Editor",
            });
            container.append(editorToolbar);
            return editorToolbar;
        }

        function renderLegend(container) {
            const legend = element("div", { className: "legend" });
            legend.append(
                element("span", {}, "Legend:"),
                element("span", {}, "🔴 red line = closure"),
                element("span", {}, "▲ arrow = travel direction"),
                element("span", {}, "● solid = closed junction on selected two-way closure"),
                element("span", {}, "○ hollow = open junction on selected two-way closure"),
            );
            container.append(legend);
        }

        function readAddSelection() {
            try {
                const selection = sdk.Editing.getSelection();
                addSelectionSegmentIds = selection?.objectType === "segment"
                    && Array.isArray(selection.ids)
                    ? selection.ids.filter((id) => typeof id === "number" && Number.isFinite(id))
                    : [];
            } catch (error) {
                addSelectionSegmentIds = [];
                console.warn(`${LOG} could not read WME segment selection:`, error);
            }
            if (addSubModeActive) renderEditorToolbar();
        }

        function installAddSelectionListener() {
            if (addSelectionListenerInstalled) return;
            try {
                sdk.Events.on({
                    eventName: "wme-selection-changed",
                    eventHandler: () => {
                        if (addSubModeActive) readAddSelection();
                    },
                });
                addSelectionListenerInstalled = true;
            } catch (error) {
                console.error(`${LOG} could not subscribe to WME selection changes:`, error);
            }
        }

        function finishAddSubMode(reacquireLock = true) {
            clearWmeSelection();
            addSubModeActive = false;
            addSelectionSegmentIds = [];
            addInstruction = "";
            addPanelMessage = "";
            addProposeBusy = false;
            if (reacquireLock) acquireEditingLock();
            if (editorModeActive) renderEditorToolbar();
        }

        function beginAddSubMode() {
            if (!editorModeActive || addSubModeActive) return;
            releaseEditingLock();
            addSubModeActive = true;
            addSelectionSegmentIds = [];
            addInstruction = "";
            addPanelMessage = "";
            installAddSelectionListener();
            readAddSelection();
        }

        async function proposeAddedClosures() {
            readAddSelection();
            const instruction = addInstruction.trim();
            const key = ui.keyInput.value.trim();
            if (addSelectionSegmentIds.length === 0) {
                addPanelMessage = "Select at least one road segment.";
                renderEditorToolbar();
                return;
            }
            if (!instruction) {
                addPanelMessage = "Describe the closure before proposing it.";
                renderEditorToolbar();
                return;
            }
            if (!key) {
                addPanelMessage = "Enter an OpenAI API key in the sidebar first.";
                renderEditorToolbar();
                return;
            }

            const permittedIds = [];
            const droppedIds = [];
            for (const segmentId of addSelectionSegmentIds) {
                try {
                    const permitted = sdk.DataModel.Segments.hasPermissions({
                        permission: "EDIT_CLOSURES",
                        segmentId,
                    });
                    if (permitted) permittedIds.push(segmentId);
                    else droppedIds.push(segmentId);
                } catch (_error) {
                    droppedIds.push(segmentId);
                }
            }
            if (permittedIds.length === 0) {
                addPanelMessage = `No selected segments have EDIT_CLOSURES permission.${droppedIds.length > 0 ? ` Dropped: ${droppedIds.join(", ")}.` : ""}`;
                renderEditorToolbar();
                return;
            }

            addProposeBusy = true;
            addPanelMessage = droppedIds.length > 0
                ? `Warning: dropped ${droppedIds.length} segment(s) without EDIT_CLOSURES permission: ${droppedIds.join(", ")}.`
                : "Extracting closure attributes…";
            renderEditorToolbar();
            try {
                const attributes = await callOpenAIAttributes(
                    instruction,
                    ui.modelSelect.value,
                    key,
                );
                const normalized = Pure.schedule.collapseContinuous(
                    attributes.startLocal,
                    attributes.endLocal,
                    attributes.recurrence ?? null,
                );
                attributes.startLocal = normalized.startLocal;
                attributes.endLocal = normalized.endLocal;
                attributes.recurrence = normalized.recurrence;
                const scheduleResult = Pure.schedule.expand(
                    attributes.startLocal,
                    attributes.endLocal,
                    attributes.recurrence ?? null,
                );
                if (scheduleResult.error) {
                    addPanelMessage = scheduleResult.error;
                    addProposeBusy = false;
                    renderEditorToolbar();
                    return;
                }
                const { windows } = scheduleResult;
                const first = windows[0];
                const last = windows[windows.length - 1];
                const groupId = `add-${Date.now()}`;
                const group = {
                    id: groupId,
                    corridorId: groupId,
                    isException: false,
                    roadName: null,
                    fromCrossStreet: null,
                    toCrossStreet: null,
                    recurring: (attributes.recurrence ?? null) !== null,
                    daysOfWeek: attributes.recurrence?.daysOfWeek ?? null,
                    dailyStart: first.startLocal.slice(11),
                    dailyEnd: first.endLocal.slice(11),
                    firstDate: first.startLocal.slice(0, 10),
                    lastDate: last.startLocal.slice(0, 10),
                    crossesMidnight: first.endLocal.slice(0, 10) > first.startLocal.slice(0, 10),
                };
                const eventId = ui.eventSelect.value || null;
                const newProposals = permittedIds.flatMap((segmentId) => {
                    allowedIdSet.add(segmentId);
                    const segment = sdk.DataModel.Segments.getById({ segmentId });
                    if (segment) {
                        proposalSegmentIndex.set(segmentId, {
                            fromNodeId: segment.fromNodeId,
                            toNodeId: segment.toNodeId,
                        });
                    }
                    return windows.map((window) => ({
                        kind: "road",
                        segmentId,
                        direction: "BOTH",
                        isPermanent: attributes.isPermanent,
                        startLocal: window.startLocal,
                        endLocal: window.endLocal,
                        description: attributes.description,
                        reason: attributes.description,
                        eventId,
                        confidence: 1,
                        group,
                    }));
                });
                const validation = Pure.proposalSchema.validate(newProposals, allowedIdSet);
                const firstNewIndex = activeValidation.proposals.length;
                activeValidation = {
                    ok: activeValidation.ok && validation.ok,
                    proposals: [...activeValidation.proposals, ...validation.proposals],
                    errors: [...activeValidation.errors, ...validation.errors],
                };
                applyDescriptionMode(
                    activeValidation.proposals.slice(firstNewIndex),
                    currentDescriptionMode(),
                );
                if (validation.proposals.length === 0) {
                    addPanelMessage = validation.errors.join("\n") || "No valid proposals were added.";
                    addProposeBusy = false;
                    refreshProposalReview();
                    return;
                }
                selectedProposalIndexes = new Set(validation.proposals.map((_, index) => (
                    firstNewIndex + index
                )));
                const warningText = [
                    droppedIds.length > 0
                        ? `Dropped ${droppedIds.length} segment(s) without EDIT_CLOSURES permission.`
                        : "",
                    validation.errors.length > 0
                        ? `${validation.errors.length} selected segment(s) failed proposal validation.`
                        : "",
                ].filter(Boolean).join(" ");
                finishAddSubMode(true);
                refreshProposalReview();
                setStatus(
                    ui.status,
                    `Added ${validation.proposals.length} closure proposal(s).${warningText ? ` ${warningText}` : ""}`,
                    warningText ? "warning" : "success",
                );
            } catch (error) {
                addProposeBusy = false;
                addPanelMessage = error instanceof Error ? error.message : "Could not propose closures.";
                renderEditorToolbar();
            }
        }

        function renderEditorToolbar() {
            if (!editorModeActive && !addSubModeActive && !proposalLayerVisible) return;
            const toolbar = ensureEditorToolbar();
            toolbar.replaceChildren();
            toolbar.append(element(
                "p",
                { className: "banner" },
                `Proposal Editor — reviewing ${activeValidation.proposals.length} closure proposals. Real segments are read-only.`,
            ));

            if (addSubModeActive) {
                toolbar.append(element(
                    "p",
                    { className: "instructions" },
                    "Select one or more road segments on the map, then describe the closure (times, direction, reason).",
                ));
                toolbar.append(element(
                    "p",
                    { className: "selection-status", role: "status", "aria-live": "polite" },
                    `${addSelectionSegmentIds.length} WME segment${addSelectionSegmentIds.length === 1 ? "" : "s"} selected`,
                ));
                const instruction = element("textarea", {
                    placeholder: "Closed tomorrow 09:00–12:00 for a parade…",
                    "aria-label": "Closure description",
                });
                instruction.value = addInstruction;
                instruction.disabled = addProposeBusy;
                instruction.addEventListener("input", () => { addInstruction = instruction.value; });
                const actions = element("div", { className: "actions" });
                const propose = element("button", { type: "button" }, addProposeBusy ? "Proposing…" : "Propose");
                propose.disabled = addProposeBusy;
                propose.addEventListener("click", () => { void proposeAddedClosures(); });
                const cancel = element("button", { type: "button", className: "secondary" }, "Cancel");
                cancel.disabled = addProposeBusy;
                cancel.addEventListener("click", () => finishAddSubMode(true));
                actions.append(propose, cancel);
                toolbar.append(instruction, actions);
                if (addPanelMessage) {
                    toolbar.append(element(
                        "p",
                        { className: addPanelMessage.startsWith("Warning:") ? "warning" : "error" },
                        addPanelMessage,
                    ));
                }
                return;
            }

            const selectionCount = selectedProposalIndexes.size;
            const selectedProposals = [...selectedProposalIndexes]
                .map((index) => activeValidation.proposals[index])
                .filter(Boolean);
            const selectedSummaries = Pure.schedule.summarize(selectedProposals);
            toolbar.append(element(
                "p",
                { className: "selection-status", role: "status", "aria-live": "polite" },
                selectionCount === 0
                    ? "0 selected"
                    : `${selectedSummaries.length} group${selectedSummaries.length === 1 ? "" : "s"} · ${selectionCount} closure${selectionCount === 1 ? "" : "s"} selected`,
            ));
            if (activeValidation.proposals.length === 0) {
                toolbar.append(element("p", { className: "empty" }, "No proposals. Use Add closures or Exit editor."));
            }
            const actions = element("div", { className: "actions" });
            const add = element("button", { type: "button" }, "Add closures");
            add.addEventListener("click", beginAddSubMode);
            const switchDirection = element("button", { type: "button", className: "secondary" }, "Switch direction");
            switchDirection.disabled = selectionCount === 0;
            switchDirection.addEventListener("click", switchSelectedDirections);
            const remove = element("button", { type: "button", className: "danger" }, "Remove");
            remove.disabled = selectionCount === 0;
            remove.addEventListener("click", removeSelectedProposals);
            const exit = element("button", { type: "button", className: "forward" }, "Exit editor");
            exit.addEventListener("click", exitEditorMode);
            actions.append(add, switchDirection, remove, exit);
            toolbar.append(actions);
            renderLegend(toolbar);

            const summaries = Pure.schedule.summarize(activeValidation.proposals);
            const corridorCount = new Set(summaries.map((summary) => summary.corridorId)).size;
            const rejectedCount = activeValidation.errors.length;
            const tabBar = element("div", {
                className: "tab-bar",
                role: "tablist",
            });
            const validTab = element("button", {
                type: "button",
                className: `tab-button${editorProposalTab === "valid" ? " active" : ""}`,
                role: "tab",
                "aria-selected": String(editorProposalTab === "valid"),
            }, `Valid Proposals (${corridorCount})`);
            const rejectedTab = element("button", {
                type: "button",
                className: `tab-button${editorProposalTab === "rejected" ? " active" : ""}`,
                role: "tab",
                "aria-selected": String(editorProposalTab === "rejected"),
            }, `Rejected Proposals (${rejectedCount})`);
            validTab.addEventListener("click", () => {
                editorProposalTab = "valid";
                renderEditorToolbar();
            });
            rejectedTab.addEventListener("click", () => {
                editorProposalTab = "rejected";
                renderEditorToolbar();
            });
            tabBar.append(validTab, rejectedTab);

            const panel = element("div", { className: "proposal-tab-panel", role: "tabpanel" });
            if (editorProposalTab === "valid" && activeValidation.proposals.length > 0) {
                renderGroupList(
                    panel,
                    activeValidation.proposals,
                    selectedProposalIndexes,
                    selectProposal,
                    renderEditorToolbar,
                );
            } else if (editorProposalTab === "valid") {
                panel.append(element("p", { className: "empty" }, "No valid proposals."));
            } else if (rejectedCount > 0) {
                const rejected = element("ul", { className: "rejected" });
                for (const error of activeValidation.errors) {
                    rejected.append(element("li", {}, error));
                }
                panel.append(rejected);
            } else {
                panel.append(element("p", { className: "empty" }, "No rejected proposals."));
            }
            toolbar.append(tabBar, panel);
        }

        function enterEditorMode() {
            if (editorModeActive) {
                renderEditorToolbar();
                return;
            }
            setNativeLayerCheckbox("setRoadsLayerCheckboxChecked", true);
            [
                "setPlacesLayerCheckboxChecked",
                "setPathsLayerCheckboxChecked",
                "setJunctionBoxesLayerCheckboxChecked",
                "setClosuresLayerCheckboxChecked",
                "setHazardsLayerCheckboxChecked",
            ].forEach((methodName) => setNativeLayerCheckbox(methodName, false));
            acquireEditingLock();
            proposalLayerVisible = true;
            refreshProposalReview();
            renderEditorToolbar();
            editorModeActive = true;
            updateSidebarProgress();
            console.info(`${LOG} proposal editor opened.`);
        }

        function exitEditorMode() {
            closeDescriptionPopup();
            if (addSubModeActive) finishAddSubMode(false);
            releaseEditingLock();
            // KNOWN LIMITATION: no SDK getter for native layer states; restoring to WME default (on).
            [
                "setPlacesLayerCheckboxChecked",
                "setPathsLayerCheckboxChecked",
                "setJunctionBoxesLayerCheckboxChecked",
                "setClosuresLayerCheckboxChecked",
                "setHazardsLayerCheckboxChecked",
            ].forEach((methodName) => setNativeLayerCheckbox(methodName, true));
            proposalLayerVisible = false;
            try {
                ensureProposalLayer();
                sdk.Map.setLayerVisibility({ layerName: PROPOSAL_LAYER, visibility: false });
            } catch (error) {
                console.warn(`${LOG} could not hide proposal layer:`, error);
            }
            if (editorToolbar) editorToolbar.remove();
            editorToolbar = null;
            clearWmeSelection();
            editorModeActive = false;
            refreshProposalReview();
            console.info(`${LOG} proposal editor closed.`);
        }

        function refreshProposalReview() {
            selectedProposalIndexes = new Set([...selectedProposalIndexes].filter((index) => (
                Number.isInteger(index) && Boolean(activeValidation.proposals[index])
            )));
            try {
                const rendered = renderProposalLayer(
                    activeValidation.proposals,
                    selectedProposalIndexes,
                    proposalLayerVisible,
                );
                missingOverlaySegmentIds = new Set(rendered.missingSegmentIds);
            } catch (error) {
                proposalLayerVisible = false;
                ui.mapReview.replaceChildren(element(
                    "p",
                    { className: "rejected" },
                    `Closure Map could not render: ${error.message}`,
                ));
                console.error(`${LOG} Closure Map render failed:`, error);
            }
            const selectedProposals = [...selectedProposalIndexes]
                .map((index) => activeValidation.proposals[index])
                .filter(Boolean);
            renderMapReview(
                ui.mapReview,
                selectedProposals,
                selectedProposals.some((proposal) => (
                    missingOverlaySegmentIds.has(proposal.segmentId)
                )),
            );
            if (editorModeActive || addSubModeActive) renderEditorToolbar();
            updateSidebarProgress();
        }

        function groupIndexesForProposal(index) {
            const proposal = activeValidation.proposals[index];
            if (!proposal) return [];
            if (!proposal.group) return [index];
            return activeValidation.proposals.flatMap((candidate, candidateIndex) => (
                candidate.group?.id === proposal.group.id ? [candidateIndex] : []
            ));
        }

        function selectProposal(index) {
            if (!Number.isInteger(index) || !activeValidation.proposals[index]) return;
            const groupIndexes = groupIndexesForProposal(index);
            if (shiftDown || ctrlDown) {
                const nextSelection = new Set(selectedProposalIndexes);
                const allSelected = groupIndexes.every((groupIndex) => (
                    nextSelection.has(groupIndex)
                ));
                for (const groupIndex of groupIndexes) {
                    if (allSelected) nextSelection.delete(groupIndex);
                    else nextSelection.add(groupIndex);
                }
                selectedProposalIndexes = nextSelection;
            } else {
                selectedProposalIndexes = new Set(groupIndexes);
            }
            refreshProposalReview();
        }

        // Map-click selection granularity:
        //   plain click      -> replace selection with this single segment (that
        //                       segment's closures in the clicked direction)
        //   Ctrl/Cmd+click   -> toggle this single segment (multi-select segments)
        //   Shift+click      -> replace with the entire proposal (whole group[s])
        //   Ctrl+Shift+click -> toggle the entire proposal
        function selectMapSegment(memberIndexes) {
            if (!Array.isArray(memberIndexes)) return;
            const segmentIndexes = memberIndexes.filter((index) => (
                activeValidation.proposals[index]
            ));
            if (segmentIndexes.length === 0) return;
            const targetIndexes = shiftDown
                ? [...new Set(segmentIndexes.flatMap(groupIndexesForProposal))]
                : segmentIndexes;
            if (ctrlDown) {
                const nextSelection = new Set(selectedProposalIndexes);
                const allSelected = targetIndexes.every((index) => nextSelection.has(index));
                for (const index of targetIndexes) {
                    if (allSelected) nextSelection.delete(index);
                    else nextSelection.add(index);
                }
                selectedProposalIndexes = nextSelection;
            } else {
                selectedProposalIndexes = new Set(targetIndexes);
            }
            refreshProposalReview();
        }

        function switchSelectedDirections() {
            for (const index of selectedProposalIndexes) {
                const proposal = activeValidation.proposals[index];
                if (!proposal) continue;
                try {
                    const segment = sdk.DataModel.Segments.getById({ segmentId: proposal.segmentId });
                    if (!segment) continue;
                    const forwardOk = Boolean(segment.isAtoB || segment.isTwoWay);
                    const reverseOk = Boolean(segment.isBtoA || segment.isTwoWay);
                    const states = [
                        { direction: "FORWARD", supported: forwardOk },
                        { direction: "REVERSE", supported: reverseOk },
                        { direction: "BOTH", supported: forwardOk && reverseOk },
                    ];
                    const currentIndex = states.findIndex((state) => (
                        state.direction === proposal.direction
                    ));
                    const nextState = [1, 2, 3]
                        .map((offset) => states[((currentIndex < 0 ? -1 : currentIndex) + offset) % states.length])
                        .find((state) => state.supported);
                    if (!nextState) continue;
                    proposal.direction = nextState.direction;
                } catch (error) {
                    console.warn(`${LOG} could not switch direction for segment ${proposal.segmentId}:`, error);
                }
            }
            refreshProposalReview();
        }

        function toggleNodeClosure(nodeId) {
            const descriptor = currentNodeDescriptors.get(nodeId);
            if (!descriptor || selectedProposalIndexes.size === 0) return;
            const proposalIndexes = descriptor.proposalIndexes.filter((proposalIndex) => (
                selectedProposalIndexes.has(proposalIndex)
                && activeValidation.proposals[proposalIndex]?.direction === "BOTH"
            ));
            if (proposalIndexes.length === 0) return;
            const autoClosed = Boolean(currentAutoClosedByNode.get(nodeId));
            const allClosed = proposalIndexes.every((proposalIndex) => effectiveNodeClosed(
                activeValidation.proposals[proposalIndex],
                nodeId,
                autoClosed,
            ));
            for (const proposalIndex of proposalIndexes) {
                setNodeClosedOverride(
                    activeValidation.proposals[proposalIndex],
                    nodeId,
                    !allClosed,
                );
            }
            refreshProposalReview();
        }

        function removeSelectedProposals() {
            if (selectedProposalIndexes.size === 0) return;
            activeValidation = {
                ...activeValidation,
                proposals: activeValidation.proposals.filter((_, index) => (
                    !selectedProposalIndexes.has(index)
                )),
            };
            selectedProposalIndexes = new Set();
            refreshProposalReview();
        }

        mapSegmentSelectedHandler = selectMapSegment;
        nodeSelectedHandler = toggleNodeClosure;
        ui.closureMapToggle.addEventListener("click", () => {
            if (!editorModeActive) enterEditorMode();
        });
        ui.eventSelect.addEventListener("change", updateSidebarProgress);
        document.addEventListener("keydown", (event) => {
            shiftDown = event.shiftKey;
            ctrlDown = event.ctrlKey || event.metaKey;
            if (event.key === "Escape" && descriptionPopup) {
                closeDescriptionPopup();
                return;
            }
            if (event.key === "Escape" && editorModeActive) {
                selectedProposalIndexes = new Set();
                refreshProposalReview();
            }
        });
        document.addEventListener("keyup", (event) => {
            shiftDown = event.shiftKey;
            ctrlDown = event.ctrlKey || event.metaKey;
        });
        window.addEventListener("blur", () => {
            shiftDown = false;
            ctrlDown = false;
        });

        async function runMteGeneration() {
            const prompt = ui.prompt.value.trim();
            const key = ui.keyInput.value.trim();
            if (!prompt) {
                setStatus(ui.eventStatus, "Enter a closure request first.", "warning");
                return;
            }
            if (!key) {
                setStatus(ui.eventStatus, "Enter an OpenAI API key. Saving it is optional.", "warning");
                return;
            }

            const existingEventIds = new Set(latestClosureEvents.map((event) => String(event.id)));
            ui.generateMte.disabled = true;
            setStatus(ui.eventStatus, "Generating MTE details with OpenAI…", "working");
            try {
                const rawMetadata = await callOpenAIMte(
                    prompt,
                    ui.modelSelect.value,
                    key,
                );
                const normalized = normalizeMteMetadata(rawMetadata);
                if (normalized.nameWasTruncated) {
                    console.warn(
                        `${LOG} generated MTE name exceeded WME's 25-character cap; truncated`,
                        { original: normalized.originalName, name: normalized.metadata.name },
                    );
                    setStatus(ui.eventStatus, `MTE name was truncated to “${normalized.metadata.name}”. Opening WME's native event form…`, "warning");
                } else {
                    setStatus(ui.eventStatus, "Opening WME's native event form…", "working");
                }

                await injectMajorTrafficEvent(normalized.metadata);
                generatedMteRecords.push({
                    name: normalized.metadata.name,
                    existingEventIds,
                    used: false,
                });
                const truncationNotice = normalized.nameWasTruncated
                    ? ` The name was truncated to “${normalized.metadata.name}” to meet WME's 25-character limit.`
                    : "";
                setStatus(ui.eventStatus, `Generated unsaved MTE “${normalized.metadata.name}”. Draw its impact area, optionally add a website, and save it with WME's native Save.${truncationNotice} Return here and focus the event dropdown to refresh it.`, "success");
            } catch (error) {
                const message = error instanceof Error ? error.message : "MTE generation failed.";
                setStatus(ui.eventStatus, message, "error");
                console.error(`${LOG} MTE generation failed:`, error);
            } finally {
                ui.generateMte.disabled = false;
            }
        }

        async function runGeneration() {
            const prompt = ui.prompt.value.trim();
            const key = ui.keyInput.value.trim();
            if (!prompt) {
                setStatus(ui.status, "Enter a closure request first.", "warning");
                return;
            }
            if (!key) {
                setStatus(ui.status, "Enter an OpenAI API key. Saving it is optional.", "warning");
                return;
            }
            ui.regenerateWarning.hidden = true;
            if (activeValidation.proposals.length > 0) {
                activeValidation = { ok: true, proposals: [], errors: [] };
                selectedProposalIndexes = new Set();
                refreshProposalReview();
            }
            const generationMapCenter = sdk.Map.getMapCenter();
            ui.generate.disabled = true;
            setStatus(ui.status, "Gathering segments from the loaded viewport…", "working");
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
                setStatus(
                    ui.status,
                    `Parsing road ranges against ${context.counts.allowed} closable segment(s)`
                        + (excluded > 0 ? ` (${excluded} excluded: no EDIT_CLOSURES permission)` : "")
                        + "…",
                    "working",
                );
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
                applyDescriptionMode(activeValidation.proposals, currentDescriptionMode());
                selectedProposalIndexes = validation.proposals.length > 0
                    ? new Set(groupIndexesForProposal(0))
                    : new Set();
                refreshProposalReview();
                if (validation.proposals.length > 0) {
                    enterEditorMode();
                    // Advance the relevant stage: keep Generate open for review and
                    // reveal Apply as the next step (headers stay independently toggleable).
                    ui.setStage3Expanded(true);
                    ui.setStage4Expanded(true);
                }
                setStatus(
                    ui.status,
                    validation.ok
                        ? `Resolved ${validation.proposals.length} directional closure proposal(s) through the loaded road graph. Nothing has been changed on the map.`
                        : "Some road ranges could not be resolved safely. Review the map and warnings; nothing has been changed.",
                    validation.ok ? "success" : "warning",
                );
            } catch (error) {
                setStatus(ui.status, error instanceof Error ? error.message : "Proposal generation failed.", "error");
            } finally {
                ui.generate.disabled = false;
            }
        }

        async function runApply() {
            if (activeValidation.proposals.length === 0) {
                setStatus(ui.applyStatus, "No proposals to apply.", "warning");
                return;
            }

            // The proposal editor holds an editing lock (lockEditing) while open,
            // which forces getCurrentSaveMode() to report IDLE. Release it before
            // reading the mode so we see WME's real editability, and re-acquire if
            // we bail out. EDITING and IDLE both proceed — Editing.save() is the
            // real guard (it throws when saving is disabled) and is caught below.
            releaseEditingLock();
            const mode = sdk.Editing.getCurrentSaveMode();
            if (mode === "SUGGESTING") {
                setStatus(ui.applyStatus, "You're in Suggestions mode — closures can't be applied. Switch WME to Editing mode and try again.", "error");
                if (editorModeActive) acquireEditingLock();
                return;
            }
            if (mode === "DISALLOWED") {
                setStatus(ui.applyStatus, "Editing isn't allowed here — check that you have closure permissions and aren't in a read-only area.", "error");
                if (editorModeActive) acquireEditingLock();
                return;
            }

            ui.apply.disabled = true;
            setStatus(ui.applyStatus, "Applying…", "working");
            let applySucceeded = false;
            try {
                const nodeModel = Pure.nodes.model(
                    activeValidation.proposals,
                    proposalSegmentIndex,
                );
                const autoClosedByNode = new Map(nodeModel.map((descriptor) => (
                    [descriptor.nodeId, descriptor.autoClosed]
                )));
                const isNodeClosed = (nodeId, proposal) => effectiveNodeClosed(
                    proposal,
                    nodeId,
                    autoClosedByNode.get(nodeId),
                );
                const { requests, skipped } = Pure.apply.buildRoadClosureRequests({
                    proposals: activeValidation.proposals,
                    segmentNodes: proposalSegmentIndex,
                    isNodeClosed,
                    isPermanent: ui.applyTrafficDetectionToggle.checked,
                });

                ui.applyProgressLabel.textContent = `Applied: 0/${requests.length}`;
                ui.applyBar.style.transform = "scaleX(0)";
                ui.applyProgressTrack.setAttribute("aria-valuemax", String(requests.length));
                ui.applyProgressTrack.setAttribute("aria-valuenow", "0");

                // Lock already released above so getCurrentSaveMode() read true.
                let appliedCount = 0;
                const failures = [];
                for (const request of requests) {
                    try {
                        sdk.DataModel.RoadClosures.addClosure(request);
                        appliedCount += 1;
                        const appliedPercent = requests.length > 0
                            ? Math.round((appliedCount / requests.length) * 100)
                            : 0;
                        ui.applyBar.style.transform = `scaleX(${appliedPercent / 100})`;
                        ui.applyProgressLabel.textContent = `Applied: ${appliedCount}/${requests.length}`;
                        ui.applyProgressTrack.setAttribute("aria-valuenow", String(appliedCount));
                    } catch (error) {
                        failures.push({
                            segmentId: request.segmentId,
                            message: error instanceof Error ? error.message : String(error),
                        });
                    }
                }

                let saveError = null;
                if (appliedCount > 0) {
                    try {
                        await sdk.Editing.save();
                    } catch (error) {
                        saveError = error;
                    }
                }

                if (saveError !== null) {
                    const message = saveError instanceof Error
                        ? saveError.message
                        : String(saveError);
                    setStatus(ui.applyStatus, `Added closures but saving failed: ${message}. Nothing was saved — reload WME to discard, or fix the error and re-save.`, "error");
                    console.error(`${LOG} closure save failed:`, saveError);
                    if (failures.length > 0) {
                        console.error(`${LOG} closure application failures:`, failures);
                    }
                } else if (failures.length > 0) {
                    setStatus(ui.applyStatus, `Applied ${appliedCount} of ${requests.length}; ${failures.length} failed. See console for details.`, "warning");
                    console.error(`${LOG} closure application failures:`, failures);
                } else if (appliedCount > 0) {
                    const skippedMessage = skipped.length > 0
                        ? ` Skipped ${skipped.length} proposal(s) whose segments were not loaded.`
                        : "";
                    setStatus(ui.applyStatus, `Applied ${appliedCount} closure(s) and saved.${skippedMessage}`, "success");
                    applySucceeded = true;
                    exitEditorMode();
                    activeValidation = { ok: true, proposals: [], errors: [] };
                    nodeClosedOverrides.clear();
                    refreshProposalReview();
                    updateSidebarProgress();
                } else {
                    setStatus(
                        ui.applyStatus,
                        skipped.length > 0
                            ? `No closures were applied; ${skipped.length} proposal(s) were skipped because their segments were not loaded.`
                            : "No closures were applied.",
                        "warning",
                    );
                }

                if (!applySucceeded && editorModeActive) acquireEditingLock();
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                setStatus(ui.applyStatus, `Could not apply closures: ${message}`, "error");
                console.error(`${LOG} closure application failed:`, error);
                if (editorModeActive) acquireEditingLock();
            } finally {
                ui.apply.disabled = false;
                if (activeValidation.proposals.length === 0) ui.apply.disabled = true;
            }
        }

        ui.generate.addEventListener("click", () => {
            const existingCount = activeValidation.proposals.length;
            if (existingCount === 0) {
                void runGeneration();
                return;
            }
            ui.regenerateMessage.textContent = `This will discard ${existingCount} existing proposal(s) and regenerate.`;
            ui.regenerateWarning.hidden = false;
        });
        ui.confirmRegenerate.addEventListener("click", () => {
            void runGeneration();
        });
        ui.cancelRegenerate.addEventListener("click", () => {
            ui.regenerateWarning.hidden = true;
        });
        ui.generateMte.addEventListener("click", () => {
            void runMteGeneration();
        });
        ui.apply.addEventListener("click", () => {
            void runApply();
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
        updateSidebarProgress();
        void ui.refreshEvents();
    })().catch((error) => {
        console.error(`${LOG} could not start:`, error);
    });
}

if (typeof module!=="undefined" && module.exports){ module.exports={Pure}; }
