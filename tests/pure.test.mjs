import test from "node:test";
import assert from "node:assert/strict";
import script from "../script.js";

const { Pure } = script;

function validRoadProposal(overrides = {}) {
    return {
        kind: "road",
        segmentId: 123,
        direction: "FORWARD",
        isPermanent: false,
        startLocal: "2026-08-01 13:00",
        endLocal: "2026-08-01 15:00",
        description: "Parade closure",
        eventId: null,
        confidence: 0.9,
        ...overrides,
    };
}

function validatedRoadProposal(overrides = {}) {
    const raw = validRoadProposal(overrides);
    const result = Pure.proposalSchema.validate([raw], new Set([raw.segmentId]));
    assert.equal(result.ok, true, result.errors.join("\n"));
    return result.proposals[0];
}

function segment(id, fromNodeId, toNodeId, aliases, coordinates, length = 100) {
    return {
        id,
        fromNodeId,
        toNodeId,
        aliases,
        geometry: { type: "LineString", coordinates },
        length,
        isAtoB: true,
        isBtoA: true,
        isTwoWay: true,
        closable: true,
    };
}

function repeatedNameGraph() {
    const segments = [];
    for (let index = 0; index < 10; index += 1) {
        segments.push(segment(
            index + 1,
            index,
            index + 1,
            ["Main Street"],
            [[-123.01 + index * 0.001, 49], [-123.009 + index * 0.001, 49]],
        ));
    }
    segments.push(
        segment(20, 0, 200, ["First Avenue"], [[-123.01, 49], [-123.01, 49.001]]),
        segment(21, 10, 201, ["Third Avenue"], [[-123, 49], [-123, 49.001]]),
        segment(100, 100, 101, ["Main Street"], [[-123.05, 49.02], [-123.049, 49.02]], 100),
        segment(120, 100, 220, ["First Avenue"], [[-123.05, 49.02], [-123.05, 49.021]]),
        segment(121, 101, 221, ["Third Avenue"], [[-123.049, 49.02], [-123.049, 49.021]]),
    );
    return segments;
}

function roadRangeIntent() {
    return {
        roadName: "Main St",
        fromCrossStreet: "First Ave",
        toCrossStreet: "Third Ave",
        direction: "FROM_TO",
        startLocal: "2026-08-01 13:00",
        endLocal: "2026-08-01 15:00",
        description: "Parade closure",
        isPermanent: false,
    };
}

test("road-name normalization canonicalizes word and digit ordinals", () => {
    assert.equal(Pure.corridor.normalizeRoadName("First Street"), "1st st");
    assert.equal(Pure.corridor.normalizeRoadName("1st St"), "1st st");
    assert.equal(Pure.corridor.normalizeRoadName("Twenty Third Ave"), "23rd ave");
    assert.equal(Pure.corridor.normalizeRoadName("42nd St"), "42nd st");
    assert.equal(Pure.corridor.normalizeRoadName("Main Street"), "main st");
});

test("WME local time is encoded as a timezone-free UTC field carrier", () => {
    const actual = Pure.wmeTime.parseLocalDateTime("2026-08-01 09:30");

    assert.equal(actual, Date.UTC(2026, 7, 1, 9, 30));
    assert.equal(Pure.wmeTime.formatLocalDateTime(actual), "2026-08-01 09:30");
});

test("WME local time rejects impossible calendar values", () => {
    assert.throws(
        () => Pure.wmeTime.parseLocalDateTime("2026-02-30 09:30"),
        /valid calendar date/i,
    );
});

test("WME command compatibility prefers the legacy W.commands alias", () => {
    const legacy = { request() {} };
    const radio = {
        channel() {
            assert.fail("Backbone.Radio fallback should not run when W.commands is available");
        },
    };

    assert.equal(
        Pure.wmeCompatibility.resolveCommands({ Backbone: { Radio: radio } }, { commands: legacy }),
        legacy,
    );
});

test("WME command compatibility resolves the current Backbone.Radio channel", () => {
    const commands = { request() {} };
    const requestedChannels = [];
    const page = {
        Backbone: {
            Radio: {
                channel(name) {
                    requestedChannels.push(name);
                    return commands;
                },
            },
        },
    };

    assert.equal(Pure.wmeCompatibility.resolveCommands(page, {}), commands);
    assert.deepEqual(requestedChannels, ["commands"]);
});

test("WME command compatibility fails closed when no request channel exists", () => {
    assert.equal(Pure.wmeCompatibility.resolveCommands({}, {}), null);
    assert.equal(
        Pure.wmeCompatibility.resolveCommands({
            Backbone: { Radio: { channel: () => ({}) } },
        }, {}),
        null,
    );
});

test("schedule expansion supports one-off, weekday, overnight, and bounded recurring closures", () => {
    const single = Pure.schedule.expand(
        "2026-08-01 13:00",
        "2026-08-01 15:00",
        null,
    );
    assert.equal(single.error, null);
    assert.deepEqual(single.windows, [{
        startLocal: "2026-08-01 13:00",
        endLocal: "2026-08-01 15:00",
    }]);

    const weekdays = Pure.schedule.expand(
        "2026-08-03 09:00",
        "2026-08-03 17:00",
        {
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
            untilDate: "2026-08-31",
        },
    );
    assert.equal(weekdays.error, null);
    assert.deepEqual(weekdays.windows[0], {
        startLocal: "2026-08-03 09:00",
        endLocal: "2026-08-03 17:00",
    });
    for (const window of weekdays.windows) {
        assert.equal(window.startLocal.slice(10), " 09:00");
        assert.equal(window.endLocal.slice(10), " 17:00");
        assert.ok(window.startLocal.slice(0, 10) <= "2026-08-31");
        const [year, month, day] = window.startLocal.slice(0, 10).split("-").map(Number);
        const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
        assert.ok(weekday >= 1 && weekday <= 5);
    }

    const overnight = Pure.schedule.expand(
        "2026-08-03 22:00",
        "2026-08-04 06:00",
        { daysOfWeek: ["MO"], untilDate: "2026-08-17" },
    );
    assert.equal(overnight.error, null);
    for (const window of overnight.windows) {
        assert.equal(window.startLocal.slice(10), " 22:00");
        assert.equal(window.endLocal.slice(10), " 06:00");
        const [startYear, startMonth, startDay] = window.startLocal.slice(0, 10)
            .split("-").map(Number);
        const startMs = Date.UTC(startYear, startMonth - 1, startDay, 22);
        assert.equal(new Date(startMs).getUTCDay(), 1);
        const [endYear, endMonth, endDay] = window.endLocal.slice(0, 10)
            .split("-").map(Number);
        const endMs = Date.UTC(endYear, endMonth - 1, endDay, 6);
        assert.equal(endMs - startMs, 8 * 60 * 60 * 1000);
    }

    const noDays = Pure.schedule.expand(
        "2026-08-03 09:00",
        "2026-08-03 17:00",
        { daysOfWeek: [], untilDate: "2026-08-31" },
    );
    assert.notEqual(noDays.error, null);
    assert.deepEqual(noDays.windows, []);

    const reversed = Pure.schedule.expand(
        "2026-08-03 17:00",
        "2026-08-03 17:00",
        null,
    );
    assert.notEqual(reversed.error, null);
    assert.deepEqual(reversed.windows, []);

    const capped = Pure.schedule.expand(
        "2026-01-01 09:00",
        "2026-01-01 17:00",
        {
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
            untilDate: "2027-12-31",
        },
    );
    assert.match(capped.error, /366/);
    assert.deepEqual(capped.windows, []);
});

test("collapseContinuous folds an all-day, all-week recurrence into one continuous closure", () => {
    // "Closed all day every day from Aug 17 to Aug 28" — the road never reopens,
    // so this is one closure, not 12 daily ones.
    const collapsed = Pure.schedule.collapseContinuous(
        "2026-08-17 00:00",
        "2026-08-17 23:59",
        {
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
            untilDate: "2026-08-28",
        },
    );
    assert.deepEqual(collapsed, {
        startLocal: "2026-08-17 00:00",
        endLocal: "2026-08-28 23:59",
        recurrence: null,
    });
    // And it expands to a single window.
    const expanded = Pure.schedule.expand(
        collapsed.startLocal,
        collapsed.endLocal,
        collapsed.recurrence,
    );
    assert.equal(expanded.error, null);
    assert.equal(expanded.windows.length, 1);
});

test("collapseContinuous leaves genuine recurrences untouched", () => {
    // Weekday daytime closure — the road reopens each evening and weekend.
    const weekdayDaytime = {
        daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
        untilDate: "2026-08-28",
    };
    assert.deepEqual(
        Pure.schedule.collapseContinuous("2026-08-17 09:00", "2026-08-17 17:00", weekdayDaytime),
        { startLocal: "2026-08-17 09:00", endLocal: "2026-08-17 17:00", recurrence: weekdayDaytime },
    );
    // All seven days but a partial daily window is still recurring, not continuous.
    const allWeekPartial = {
        daysOfWeek: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
        untilDate: "2026-08-28",
    };
    assert.deepEqual(
        Pure.schedule.collapseContinuous("2026-08-17 08:00", "2026-08-17 20:00", allWeekPartial),
        { startLocal: "2026-08-17 08:00", endLocal: "2026-08-17 20:00", recurrence: allWeekPartial },
    );
    // A one-off closure (null recurrence) passes straight through.
    assert.deepEqual(
        Pure.schedule.collapseContinuous("2026-08-17 00:00", "2026-08-17 23:59", null),
        { startLocal: "2026-08-17 00:00", endLocal: "2026-08-17 23:59", recurrence: null },
    );
});

test("non-recurring schedule expansion returns one window and no exceptions", () => {
    assert.deepEqual(
        Pure.schedule.expand(
            "2026-08-01 13:00",
            "2026-08-01 15:00",
            null,
        ),
        {
            windows: [{
                startLocal: "2026-08-01 13:00",
                endLocal: "2026-08-01 15:00",
            }],
            exceptions: [],
            runs: [[{
                startLocal: "2026-08-01 13:00",
                endLocal: "2026-08-01 15:00",
            }]],
            error: null,
        },
    );
});

test("schedule expansion splits runs around a skipped base occurrence", () => {
    const withoutException = Pure.schedule.expand(
        "2026-08-03 09:00",
        "2026-08-03 17:00",
        {
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
            untilDate: "2026-08-31",
        },
    );
    const withSkip = Pure.schedule.expand(
        "2026-08-03 09:00",
        "2026-08-03 17:00",
        {
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
            untilDate: "2026-08-31",
            exceptions: [{
                date: "2026-08-19",
                skip: true,
                direction: null,
                description: null,
            }],
        },
    );

    assert.equal(withSkip.error, null);
    assert.equal(withSkip.windows.length, withoutException.windows.length - 1);
    assert.ok(withSkip.windows.every(
        (window) => window.startLocal.slice(0, 10) !== "2026-08-19",
    ));
    assert.deepEqual(withSkip.exceptions, []);
    assert.equal(withSkip.runs.length, 2);
    assert.equal(withSkip.runs[0][0].startLocal.slice(0, 10), "2026-08-03");
    assert.equal(withSkip.runs[0].at(-1).startLocal.slice(0, 10), "2026-08-18");
    assert.equal(withSkip.runs[1][0].startLocal.slice(0, 10), "2026-08-20");
    assert.equal(withSkip.runs[1].at(-1).startLocal.slice(0, 10), "2026-08-31");
});

test("schedule expansion splits runs around an overridden occurrence", () => {
    const result = Pure.schedule.expand(
        "2026-08-03 09:00",
        "2026-08-03 17:00",
        {
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
            untilDate: "2026-08-31",
            exceptions: [{
                date: "2026-08-27",
                skip: false,
                direction: "FROM_TO",
                description: "One-way, eastbound allowed",
            }],
        },
    );

    assert.equal(result.error, null);
    assert.ok(result.windows.every(
        (window) => window.startLocal.slice(0, 10) !== "2026-08-27",
    ));
    assert.deepEqual(result.exceptions, [{
        date: "2026-08-27",
        startLocal: "2026-08-27 09:00",
        endLocal: "2026-08-27 17:00",
        direction: "FROM_TO",
        description: "One-way, eastbound allowed",
    }]);
    assert.equal(result.runs.length, 2);
    assert.equal(result.runs[0][0].startLocal.slice(0, 10), "2026-08-03");
    assert.equal(result.runs[0].at(-1).startLocal.slice(0, 10), "2026-08-26");
    assert.equal(result.runs[1][0].startLocal.slice(0, 10), "2026-08-28");
    assert.equal(result.runs[1].at(-1).startLocal.slice(0, 10), "2026-08-31");
    assert.ok(result.runs.flat().every(
        (window) => window.startLocal.slice(0, 10) !== "2026-08-27",
    ));
});

test("schedule expansion ignores exceptions outside the base recurrence", () => {
    const recurrence = {
        daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
        untilDate: "2026-08-31",
    };
    const withoutException = Pure.schedule.expand(
        "2026-08-03 09:00",
        "2026-08-03 17:00",
        recurrence,
    );
    const withSundayException = Pure.schedule.expand(
        "2026-08-03 09:00",
        "2026-08-03 17:00",
        {
            ...recurrence,
            exceptions: [{
                date: "2026-08-30",
                skip: false,
                direction: "TO_FROM",
                description: "Sunday override",
            }],
        },
    );

    assert.equal(withSundayException.error, null);
    assert.deepEqual(withSundayException.windows, withoutException.windows);
    assert.deepEqual(withSundayException.exceptions, []);
});

test("schedule summaries collapse groups and format recurrence details", () => {
    const recurringGroup = {
        id: "corridor-0",
        roadName: "Despard Ave",
        fromCrossStreet: "St Charles St",
        toCrossStreet: "Gonzales Ave",
        recurring: true,
        daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
        dailyStart: "09:00",
        dailyEnd: "17:00",
        firstDate: "2026-08-03",
        lastDate: "2026-08-31",
        crossesMidnight: false,
    };
    const windows = ["03", "04", "05"];
    const recurringProposals = [101, 102].flatMap((segmentId) => windows.map((day) => (
        validRoadProposal({
            segmentId,
            direction: "BOTH",
            startLocal: `2026-08-${day} 09:00`,
            endLocal: `2026-08-${day} 17:00`,
            group: recurringGroup,
        })
    )));

    const [recurringSummary] = Pure.schedule.summarize(recurringProposals);
    assert.equal(Pure.schedule.summarize(recurringProposals).length, 1);
    assert.equal(recurringSummary.segmentCount, 2);
    assert.deepEqual(recurringSummary.segmentIds, [101, 102]);
    assert.equal(recurringSummary.closureCount, 6);
    assert.equal(recurringSummary.direction, "BOTH");
    assert.equal(
        recurringSummary.rangeText,
        "Despard Ave · St Charles St → Gonzales Ave",
    );
    assert.equal(
        recurringSummary.scheduleText,
        "Mon–Fri 9:00 AM–5:00 PM · Aug 3 – Aug 31, 2026",
    );
    assert.equal(recurringSummary.occurrenceCount, 3);
    assert.equal(recurringSummary.countText, "3 closures × 2 segments");

    const singleGroup = {
        id: "single-once",
        roadName: null,
        fromCrossStreet: null,
        toCrossStreet: null,
        recurring: false,
        daysOfWeek: null,
        dailyStart: "13:00",
        dailyEnd: "15:00",
        firstDate: "2026-08-01",
        lastDate: "2026-08-01",
        crossesMidnight: false,
    };
    const [singleSummary] = Pure.schedule.summarize([
        validRoadProposal({ group: singleGroup }),
    ]);
    assert.equal(singleSummary.scheduleText, "Aug 1, 2026 · 1:00 PM–3:00 PM");
    assert.equal(singleSummary.countText, "1 closure");
    assert.equal(singleSummary.segmentCount, 1);

    const mixed = Pure.schedule.summarize([
        validRoadProposal({ segmentId: 1, direction: "FORWARD", group: recurringGroup }),
        validRoadProposal({ segmentId: 2, direction: "REVERSE", group: recurringGroup }),
    ]);
    assert.equal(mixed[0].direction, "MIXED");

    const overnightGroup = {
        ...recurringGroup,
        id: "overnight",
        dailyStart: "22:00",
        dailyEnd: "06:00",
        crossesMidnight: true,
    };
    const [overnight] = Pure.schedule.summarize([
        validRoadProposal({ group: overnightGroup }),
    ]);
    assert.match(overnight.scheduleText, /10:00 PM–6:00 AM \(next day\)/);

    const [sparseDays] = Pure.schedule.summarize([
        validRoadProposal({
            group: {
                ...recurringGroup,
                id: "sparse-days",
                daysOfWeek: ["MO", "WE", "FR"],
            },
        }),
    ]);
    assert.match(sparseDays.scheduleText, /^Mon, Wed, Fri /);

    const [daily] = Pure.schedule.summarize([
        validRoadProposal({
            group: {
                ...recurringGroup,
                id: "daily",
                daysOfWeek: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"],
            },
        }),
    ]);
    assert.match(daily.scheduleText, /^Daily /);

    const [fallback] = Pure.schedule.summarize([validRoadProposal()]);
    assert.equal(fallback.groupId, "single-123-2026-08-01 13:00");
    assert.equal(fallback.segmentCount, 1);
    assert.equal(fallback.closureCount, 1);
    assert.equal(fallback.scheduleText, "Aug 1, 2026 · 1:00 PM–3:00 PM");
});

test("schedule summaries expose shared corridors, direction labels, and single dates", () => {
    const shared = {
        corridorId: "corridor-0",
        roadName: "Despard Ave",
        fromCrossStreet: "St Charles St",
        toCrossStreet: "Gonzales Ave",
        daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
        dailyStart: "09:00",
        dailyEnd: "17:00",
        crossesMidnight: false,
    };
    const proposals = [
        validRoadProposal({
            direction: "BOTH",
            group: {
                ...shared,
                id: "corridor-0-run-0",
                isException: false,
                recurring: true,
                firstDate: "2026-08-03",
                lastDate: "2026-08-26",
            },
        }),
        validRoadProposal({
            direction: "REVERSE",
            group: {
                ...shared,
                id: "corridor-0-exc-2026-08-27",
                isException: true,
                recurring: true,
                firstDate: "2026-08-27",
                lastDate: "2026-08-27",
            },
        }),
        validRoadProposal({
            direction: "BOTH",
            group: {
                ...shared,
                id: "corridor-0-run-1",
                isException: false,
                recurring: true,
                firstDate: "2026-08-28",
                lastDate: "2026-08-31",
            },
        }),
    ];

    const summaries = Pure.schedule.summarize(proposals);
    assert.deepEqual(summaries.map((summary) => summary.corridorId), [
        "corridor-0",
        "corridor-0",
        "corridor-0",
    ]);
    assert.deepEqual(summaries.map((summary) => summary.directionLabel), [
        "Two-way",
        "One-way (B→A)",
        "Two-way",
    ]);
    assert.equal(summaries[1].scheduleText, "Aug 27, 2026 · 9:00 AM–5:00 PM");
    assert.doesNotMatch(summaries[1].scheduleText, /Aug 27 – Aug 27/);
});

test("proposal schema accepts a valid road proposal and derives SDK dates", () => {
    const proposal = validRoadProposal();
    const result = Pure.proposalSchema.validate([proposal], new Set([123]));

    assert.equal(result.ok, true);
    assert.deepEqual(result.proposals, [{
        ...proposal,
        startDate: Date.UTC(2026, 7, 1, 13),
        endDate: Date.UTC(2026, 7, 1, 15),
    }]);
    assert.deepEqual(result.errors, []);
});

test("description builder returns trimmed simple reasons and verbatim custom text", () => {
    assert.equal(Pure.description.build({ mode: "simple", reason: "  Road Repairs  " }), "Road Repairs");
    assert.equal(Pure.description.build({ mode: "simple", reason: "   " }), "");
    assert.equal(Pure.description.build({
        mode: "custom",
        reason: "Ignored",
        customText: "  Fixed user text  ",
    }), "  Fixed user text  ");
});

test("description builder formats a descriptive single-date closure", () => {
    assert.equal(Pure.description.build({
        mode: "descriptive",
        reason: "Road Repairs",
        summary: {
            recurring: false,
            daysOfWeek: null,
            dailyStart: "07:00",
            dailyEnd: "15:00",
            firstDate: "2026-08-05",
            lastDate: "2026-08-05",
            crossesMidnight: false,
            endLocal: "2026-08-05 15:00",
        },
    }), "Closed until 3:00pm Wed Aug 5, Road Repairs");
});

test("description builder formats weekdays with the recurring end month", () => {
    assert.equal(Pure.description.build({
        mode: "descriptive",
        reason: "Road Repairs",
        summary: {
            recurring: true,
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
            dailyStart: "07:00",
            dailyEnd: "15:00",
            firstDate: "2027-08-02",
            lastDate: "2027-09-24",
            crossesMidnight: false,
        },
    }), "Closed Weekdays 7:00am–3:00pm until Fri Sep 24, Road Repairs");
});

test("description builder special-cases weekends and daily schedules", () => {
    const shared = {
        recurring: true,
        dailyStart: "09:00",
        dailyEnd: "17:00",
        firstDate: "2026-08-01",
        lastDate: "2026-08-31",
        crossesMidnight: false,
    };
    assert.equal(Pure.description.build({
        mode: "descriptive",
        reason: "Festival",
        summary: { ...shared, daysOfWeek: ["SA", "SU"] },
    }), "Closed Weekends 9:00am–5:00pm until Mon Aug 31, Festival");
    assert.equal(Pure.description.build({
        mode: "descriptive",
        reason: "Festival",
        summary: { ...shared, daysOfWeek: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] },
    }), "Closed Daily 9:00am–5:00pm until Mon Aug 31, Festival");
});

test("description builder marks overnight schedules and omits an empty reason", () => {
    assert.equal(Pure.description.build({
        mode: "descriptive",
        reason: "Night work",
        summary: {
            recurring: true,
            daysOfWeek: ["MO", "WE"],
            dailyStart: "22:00",
            dailyEnd: "06:00",
            firstDate: "2026-08-03",
            lastDate: "2026-08-17",
            crossesMidnight: true,
        },
    }), "Closed Mon, Wed 10:00pm–6:00am (next day) until Mon Aug 17, Night work");
    assert.equal(Pure.description.build({
        mode: "descriptive",
        reason: "  ",
        summary: {
            recurring: false,
            daysOfWeek: null,
            dailyStart: "07:00",
            dailyEnd: "15:00",
            firstDate: "2026-08-05",
            lastDate: "2026-08-05",
            crossesMidnight: false,
            endLocal: "2026-08-05 15:00",
        },
    }), "Closed until 3:00pm Wed Aug 5");
});

test("proposal schema rejects ids outside the allowlist", () => {
    const result = Pure.proposalSchema.validate([validRoadProposal({ segmentId: 999 })], new Set([123]));

    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /allowlist/i);
});

test("proposal schema accepts every supported direction and rejects an invalid direction", () => {
    for (const direction of ["FORWARD", "REVERSE", "BOTH"]) {
        const result = Pure.proposalSchema.validate([
            validRoadProposal({ direction }),
        ], new Set([123]));
        assert.equal(result.ok, true, direction);
    }

    const invalid = Pure.proposalSchema.validate([
        validRoadProposal({ direction: "SIDEWAYS" }),
    ], new Set([123]));
    assert.equal(invalid.ok, false);
    assert.match(invalid.errors.join("\n"), /direction must be FORWARD, REVERSE, or BOTH/i);
});

test("proposal schema rejects turn proposals in v1", () => {
    const proposal = validRoadProposal({ kind: "turn", turnId: "turn-1" });
    delete proposal.segmentId;
    const result = Pure.proposalSchema.validate([proposal], new Set(["turn-1"]));

    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /disabled in v1/i);
});

test("proposal schema rejects endLocal at or before startLocal", () => {
    const result = Pure.proposalSchema.validate([
        validRoadProposal({ endLocal: "2026-08-01 13:00" }),
    ], new Set([123]));

    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /later than startLocal/i);
});

test("expandDirections creates the directional units for each proposal direction", () => {
    assert.deepEqual(
        Pure.directionMap.expandDirections(validRoadProposal({ direction: "BOTH" })),
        [{ isForward: true }, { isForward: false }],
    );
    assert.deepEqual(
        Pure.directionMap.expandDirections(validRoadProposal({ direction: "FORWARD" })),
        [{ isForward: true }],
    );
    assert.deepEqual(
        Pure.directionMap.expandDirections(validRoadProposal({ direction: "REVERSE" })),
        [{ isForward: false }],
    );
});

test("one-way forward requests cannot carry a node closure", () => {
    const proposal = validatedRoadProposal({
        direction: "FORWARD",
        eventId: "event-1",
    });
    const result = Pure.apply.buildRoadClosureRequests({
        proposals: [proposal],
        segmentNodes: new Map([[123, { fromNodeId: 10, toNodeId: 20 }]]),
        isNodeClosed: (nodeId) => nodeId === 10,
        isPermanent: false,
    });

    assert.deepEqual(result, {
        requests: [{
            description: "Parade closure",
            endDate: Date.UTC(2026, 7, 1, 15, 0),
            fromNodeClosed: false,
            isForward: true,
            isPermanent: false,
            segmentId: 123,
            startDate: Date.UTC(2026, 7, 1, 13, 0),
            trafficEventId: "event-1",
        }],
        skipped: [],
    });
});

test("one-way reverse requests cannot carry a node closure", () => {
    const seenNodeIds = [];
    const result = Pure.apply.buildRoadClosureRequests({
        proposals: [validatedRoadProposal({ direction: "REVERSE" })],
        segmentNodes: new Map([[123, { fromNodeId: 10, toNodeId: 20 }]]),
        isNodeClosed: (nodeId) => {
            seenNodeIds.push(nodeId);
            return nodeId === 20;
        },
        isPermanent: false,
    });

    assert.equal(result.requests.length, 1);
    assert.equal(result.requests[0].isForward, false);
    assert.equal(result.requests[0].fromNodeClosed, false);
    assert.deepEqual(seenNodeIds, []);
});

test("road closure requests expand BOTH and resolve each travel-start node", () => {
    const seenNodeIds = [];
    const seenProposalIndexes = [];
    const twoWayProposal = validatedRoadProposal({ direction: "BOTH" });
    const result = Pure.apply.buildRoadClosureRequests({
        proposals: [twoWayProposal],
        segmentNodes: new Map([[123, { fromNodeId: 10, toNodeId: 20 }]]),
        isNodeClosed: (nodeId, proposal, proposalIndex) => {
            seenNodeIds.push(nodeId);
            assert.equal(proposal, twoWayProposal);
            seenProposalIndexes.push(proposalIndex);
            return nodeId === 20;
        },
        isPermanent: true,
    });

    assert.deepEqual(
        result.requests.map(({ isForward, fromNodeClosed }) => ({
            isForward,
            fromNodeClosed,
        })),
        [
            { isForward: true, fromNodeClosed: false },
            { isForward: false, fromNodeClosed: true },
        ],
    );
    assert.deepEqual(seenNodeIds, [10, 20]);
    assert.deepEqual(seenProposalIndexes, [0, 0]);
});

test("road closure request apply overrides proposal permanence", () => {
    const result = Pure.apply.buildRoadClosureRequests({
        proposals: [validatedRoadProposal({ isPermanent: false })],
        segmentNodes: { 123: { fromNodeId: 10, toNodeId: 20 } },
        isNodeClosed: () => false,
        isPermanent: true,
    });

    assert.equal(result.requests[0].isPermanent, true);
});

test("road closure request traffic event uses proposal fallback or explicit override", () => {
    const proposal = validatedRoadProposal({ eventId: "proposal-event" });
    const shared = {
        proposals: [proposal],
        segmentNodes: { 123: { fromNodeId: 10, toNodeId: 20 } },
        isNodeClosed: () => false,
        isPermanent: false,
    };

    assert.equal(
        Pure.apply.buildRoadClosureRequests(shared).requests[0].trafficEventId,
        "proposal-event",
    );
    assert.equal(
        Pure.apply.buildRoadClosureRequests({
            ...shared,
            trafficEventId: "override-event",
        }).requests[0].trafficEventId,
        "override-event",
    );
    assert.equal(
        Pure.apply.buildRoadClosureRequests({
            ...shared,
            trafficEventId: null,
        }).requests[0].trafficEventId,
        null,
    );
});

test("road closure requests skip proposals whose segment is not loaded", () => {
    const result = Pure.apply.buildRoadClosureRequests({
        proposals: [validatedRoadProposal()],
        segmentNodes: new Map(),
        isNodeClosed: () => true,
        isPermanent: false,
    });

    assert.deepEqual(result, {
        requests: [],
        skipped: [{ segmentId: 123, reason: "segment not loaded" }],
    });
});

test("road closure request building is total for invalid top-level input", () => {
    assert.deepEqual(Pure.apply.buildRoadClosureRequests(), { requests: [], skipped: [] });
    assert.deepEqual(
        Pure.apply.buildRoadClosureRequests({ proposals: "invalid" }),
        { requests: [], skipped: [] },
    );
});

test("corridor resolution emits one BOTH proposal per path segment", () => {
    const graph = [
        segment(900, 1, 2, ["Main St"], [[-123.002, 49], [-123.001, 49]]),
        segment(901, 2, 3, ["Main St"], [[-123.001, 49], [-123, 49]]),
        segment(910, 1, 10, ["First Ave"], [[-123.002, 49], [-123.002, 49.001]]),
        segment(911, 3, 11, ["Third Ave"], [[-123, 49], [-123, 49.001]]),
    ];
    const result = Pure.corridor.resolve([
        { ...roadRangeIntent(), direction: "BOTH" },
    ], graph);

    assert.deepEqual(result.errors, []);
    assert.equal(result.proposals.length, 2);
    assert.deepEqual(result.proposals.map((proposal) => proposal.segmentId), [900, 901]);
    assert.ok(result.proposals.every((proposal) => proposal.direction === "BOTH"));
    assert.ok(result.proposals.every((proposal) => (
        proposal.reason === "Parade closure" && proposal.description === "Parade closure"
    )));
});

test("corridor resolution treats ordinal words and digits as exact road and cross-street matches", () => {
    const graph = [
        segment(920, 1, 2, ["1st St"], [[-123.002, 49], [-123.001, 49]]),
        segment(921, 2, 3, ["1st St"], [[-123.001, 49], [-123, 49]]),
        segment(930, 1, 10, ["1st Ave"], [[-123.002, 49], [-123.002, 49.001]]),
        segment(931, 3, 11, ["3rd Ave"], [[-123, 49], [-123, 49.001]]),
    ];
    const result = Pure.corridor.resolve([{
        ...roadRangeIntent(),
        roadName: "First Street",
        fromCrossStreet: "First Ave",
        toCrossStreet: "Third Avenue",
    }], graph);

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.proposals.map((proposal) => proposal.segmentId), [920, 921]);
    assert.ok(result.proposals.every((proposal) => proposal.group.roadNameFuzzy === null));
    assert.ok(result.proposals.every((proposal) => proposal.group.fromCrossStreetFuzzy === null));
    assert.ok(result.proposals.every((proposal) => proposal.group.toCrossStreetFuzzy === null));
});

test("corridor resolution uses an unambiguous conservative road-name typo match and summarizes it", () => {
    const graph = [
        segment(940, 1, 2, ["Kensington Blvd"], [[-123.002, 49], [-123.001, 49]]),
        segment(941, 2, 3, ["Kensington Blvd"], [[-123.001, 49], [-123, 49]]),
        segment(950, 1, 10, ["First Ave"], [[-123.002, 49], [-123.002, 49.001]]),
        segment(951, 3, 11, ["Third Ave"], [[-123, 49], [-123, 49.001]]),
    ];
    const result = Pure.corridor.resolve([{
        ...roadRangeIntent(),
        roadName: "Kenisngton Blvd",
    }], graph);

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.proposals.map((proposal) => proposal.segmentId), [940, 941]);
    for (const proposal of result.proposals) {
        assert.deepEqual(proposal.group.roadNameFuzzy, {
            query: "Kenisngton Blvd",
            matched: "Kensington Blvd",
        });
    }
    const summaries = Pure.schedule.summarize(result.proposals);
    assert.deepEqual(summaries[0].roadNameFuzzy, {
        query: "Kenisngton Blvd",
        matched: "Kensington Blvd",
    });
    assert.ok(summaries[0].fuzzyBadges.includes("≈ Kenisngton Blvd → Kensington Blvd"));
});

test("corridor resolution refuses an ambiguous road-name typo match", () => {
    const graph = [
        segment(960, 1, 2, ["Kensington Blvd"], [[-123.002, 49], [-123.001, 49]]),
        segment(961, 20, 21, ["Kenington Blvd"], [[-123.012, 49], [-123.011, 49]]),
        segment(970, 1, 10, ["First Ave"], [[-123.002, 49], [-123.002, 49.001]]),
        segment(971, 2, 11, ["Third Ave"], [[-123.001, 49], [-123.001, 49.001]]),
    ];
    const result = Pure.corridor.resolve([{
        ...roadRangeIntent(),
        roadName: "Kenisngton Blvd",
    }], graph);

    assert.equal(result.proposals.length, 0);
    assert.match(result.errors.join("\n"), /close to multiple loaded road names/i);
});

test("corridor resolution rejects road-name typos beyond the conservative threshold", () => {
    const graph = [
        segment(980, 1, 2, ["Kensington Blvd"], [[-123.002, 49], [-123.001, 49]]),
        segment(990, 1, 10, ["First Ave"], [[-123.002, 49], [-123.002, 49.001]]),
        segment(991, 2, 11, ["Third Ave"], [[-123.001, 49], [-123.001, 49.001]]),
    ];
    const result = Pure.corridor.resolve([{
        ...roadRangeIntent(),
        roadName: "Kenwood Blvd",
    }], graph);

    assert.equal(result.proposals.length, 0);
    assert.match(result.errors.join("\n"), /did not match any loaded map segments/i);
});

test("corridor resolution uses an unambiguous cross-street typo match and summarizes it", () => {
    const graph = [
        segment(995, 1, 2, ["Main St"], [[-123.002, 49], [-123.001, 49]]),
        segment(996, 2, 3, ["Main St"], [[-123.001, 49], [-123, 49]]),
        segment(997, 1, 10, ["Kensington Blvd"], [[-123.002, 49], [-123.002, 49.001]]),
        segment(998, 3, 11, ["Third Ave"], [[-123, 49], [-123, 49.001]]),
    ];
    const result = Pure.corridor.resolve([{
        ...roadRangeIntent(),
        fromCrossStreet: "Kenisngton Blvd",
    }], graph);

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.proposals[0].group.fromCrossStreetFuzzy, {
        query: "Kenisngton Blvd",
        matched: "Kensington Blvd",
    });
    assert.ok(Pure.schedule.summarize(result.proposals)[0].fuzzyBadges
        .includes("≈ Kenisngton Blvd → Kensington Blvd"));
});

test("corridor resolution emits separate base and override exception groups", () => {
    const graph = [
        segment(900, 1, 2, ["Main St"], [[-123.002, 49], [-123.001, 49]]),
        segment(901, 2, 3, ["Main St"], [[-123.001, 49], [-123, 49]]),
        segment(910, 1, 10, ["First Ave"], [[-123.002, 49], [-123.002, 49.001]]),
        segment(911, 3, 11, ["Third Ave"], [[-123, 49], [-123, 49.001]]),
    ];
    const result = Pure.corridor.resolve([{
        ...roadRangeIntent(),
        direction: "BOTH",
        startLocal: "2026-08-03 09:00",
        endLocal: "2026-08-03 17:00",
        recurrence: {
            daysOfWeek: ["MO", "TU", "WE", "TH", "FR"],
            untilDate: "2026-08-31",
            exceptions: [{
                date: "2026-08-27",
                skip: false,
                direction: "TO_FROM",
                description: "One-way, eastbound allowed",
            }],
        },
    }], graph);

    assert.deepEqual(result.errors, []);
    const summaries = Pure.schedule.summarize(result.proposals);
    assert.equal(summaries.length, 3);
    assert.deepEqual(
        summaries.map((summary) => ({
            groupId: summary.groupId,
            corridorId: summary.corridorId,
            occurrenceCount: summary.occurrenceCount,
            segmentCount: summary.segmentCount,
            direction: summary.direction,
        })),
        [
            {
                groupId: "corridor-0-run-0",
                corridorId: "corridor-0",
                occurrenceCount: 18,
                segmentCount: 2,
                direction: "BOTH",
            },
            {
                groupId: "corridor-0-exc-2026-08-27",
                corridorId: "corridor-0",
                occurrenceCount: 1,
                segmentCount: 2,
                direction: "REVERSE",
            },
            {
                groupId: "corridor-0-run-1",
                corridorId: "corridor-0",
                occurrenceCount: 2,
                segmentCount: 2,
                direction: "BOTH",
            },
        ],
    );
    assert.ok(result.proposals.every((proposal) => (
        proposal.group.corridorId === "corridor-0"
    )));
    assert.ok(result.proposals
        .filter((proposal) => proposal.group.id.includes("-run-"))
        .every((proposal) => proposal.group.isException === false));
    const exceptionProposals = result.proposals.filter(
        (proposal) => proposal.group.id === "corridor-0-exc-2026-08-27",
    );
    assert.ok(exceptionProposals.every((proposal) => proposal.group.isException === true));
    assert.ok(exceptionProposals.every(
        (proposal) => proposal.description === "One-way, eastbound allowed",
    ));
    assert.ok(exceptionProposals.every(
        (proposal) => proposal.reason === "One-way, eastbound allowed",
    ));
});

test("node closure model counts only two-way proposed incident segments", () => {
    const segmentIndex = new Map([
        [1, { fromNodeId: 10, toNodeId: 20 }],
        [2, { fromNodeId: 20, toNodeId: 30 }],
    ]);
    const proposals = [
        validRoadProposal({ segmentId: 1, direction: "BOTH" }),
        validRoadProposal({ segmentId: 2, direction: "FORWARD" }),
        validRoadProposal({ segmentId: 2, direction: "REVERSE" }),
    ];

    assert.deepEqual(Pure.nodes.model(proposals, segmentIndex), [
        {
            nodeId: 10,
            incidentSegmentIds: [1],
            proposalIndexes: [0],
            count: 1,
            autoClosed: false,
        },
        {
            nodeId: 20,
            incidentSegmentIds: [1],
            proposalIndexes: [0],
            count: 1,
            autoClosed: false,
        },
    ]);
});

test("node closure model exposes handles only for selected two-way proposals", () => {
    const segmentIndex = new Map([
        [1, { fromNodeId: 10, toNodeId: 20 }],
        [2, { fromNodeId: 20, toNodeId: 30 }],
    ]);
    const proposals = [
        validRoadProposal({ segmentId: 1, direction: "BOTH" }),
        validRoadProposal({ segmentId: 2, direction: "BOTH" }),
        validRoadProposal({ segmentId: 1, direction: "FORWARD" }),
    ];

    assert.deepEqual(Pure.nodes.model(proposals, segmentIndex, new Set()), []);
    assert.deepEqual(Pure.nodes.model(proposals, segmentIndex, new Set([1, 2])), [
        {
            nodeId: 20,
            incidentSegmentIds: [2],
            proposalIndexes: [1],
            count: 1,
            autoClosed: false,
        },
        {
            nodeId: 30,
            incidentSegmentIds: [2],
            proposalIndexes: [1],
            count: 1,
            autoClosed: false,
        },
    ]);
});

test("corridor resolution prefers the multi-segment path nearest the map center", () => {
    const result = Pure.corridor.resolve(
        [roadRangeIntent()],
        repeatedNameGraph(),
        { mapCenter: { lon: -123.005, lat: 49 } },
    );

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.proposals.map((proposal) => proposal.segmentId), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(result.diagnostics[0].candidatePaths, 2);
    assert.equal(result.diagnostics[0].selectedSegmentCount, 10);
    assert.ok(result.diagnostics[0].selectedMapCenterDistanceMeters <= 1);
});

test("corridor resolution still follows the user's map location when repeated names exist", () => {
    const result = Pure.corridor.resolve(
        [roadRangeIntent()],
        repeatedNameGraph(),
        { mapCenter: { lon: -123.0495, lat: 49.02 } },
    );

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.proposals.map((proposal) => proposal.segmentId), [100]);
    assert.equal(result.diagnostics[0].selectedSegmentCount, 1);
});

test("corridor resolution matches a long crescent name to a short WME alias", () => {
    const graph = [
        segment(500, 1, 2, ["Dallas Rd"], [[-123.38, 48.41], [-123.379, 48.41]]),
        segment(501, 2, 3, ["Dallas Rd"], [[-123.379, 48.41], [-123.378, 48.41]]),
        segment(510, 1, 10, ["Memorial Cres"], [[-123.38, 48.41], [-123.38, 48.411]]),
        segment(511, 3, 11, ["Government St"], [[-123.378, 48.41], [-123.378, 48.411]]),
    ];
    const intent = {
        ...roadRangeIntent(),
        roadName: "Dallas Rd",
        fromCrossStreet: "Memorial Crescent",
        toCrossStreet: "Government St",
    };

    const result = Pure.corridor.resolve([intent], graph);

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.proposals.map((proposal) => proposal.segmentId), [500, 501]);
    assert.equal(result.diagnostics[0].toCrossStreetFuzzy, undefined);
});

test("corridor resolution falls back to a cross-street base name for a wrong type", () => {
    const graph = [
        segment(600, 1, 2, ["Memorial Cres"], [[-123.38, 48.41], [-123.379, 48.41]]),
        segment(601, 2, 3, ["Memorial Cres"], [[-123.379, 48.41], [-123.378, 48.41]]),
        segment(610, 1, 10, ["Government St"], [[-123.38, 48.41], [-123.38, 48.411]]),
        segment(611, 3, 11, ["Fairfield Rd"], [[-123.378, 48.41], [-123.378, 48.411]]),
    ];
    const intent = {
        ...roadRangeIntent(),
        roadName: "Memorial Cres",
        fromCrossStreet: "Government St",
        toCrossStreet: "Fairfield Street",
    };

    const result = Pure.corridor.resolve([intent], graph);

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.proposals.map((proposal) => proposal.segmentId), [600, 601]);
    assert.equal(result.diagnostics[0].toCrossStreetFuzzy, true);
});

test("corridor resolution accepts overlapping candidates on the same corridor", () => {
    const graph = [
        segment(699, 0, 1, ["Dallas Rd"], [[-123.38, 48.41], [-123.3799, 48.41]], 10),
        segment(800, 0, 1, ["Cook St"], [[-123.38, 48.4099], [-123.3799, 48.4101]]),
    ];
    for (let index = 0; index < 12; index += 1) {
        graph.push(segment(
            700 + index,
            index + 1,
            index + 2,
            ["Dallas Rd"],
            [
                [-123.3799 + index * 0.0001, 48.41],
                [-123.3798 + index * 0.0001, 48.41],
            ],
            10,
        ));
    }
    graph.push(segment(
        801,
        13,
        20,
        ["Government St"],
        [[-123.3787, 48.41], [-123.3787, 48.411]],
    ));
    const intent = {
        ...roadRangeIntent(),
        roadName: "Dallas Rd",
        fromCrossStreet: "Cook St",
        toCrossStreet: "Government St",
    };

    const result = Pure.corridor.resolve(
        [intent],
        graph,
        { mapCenter: { lon: -123.3793, lat: 48.41 } },
    );

    assert.deepEqual(result.errors, []);
    assert.ok(result.proposals.length > 0);
    assert.deepEqual(
        result.proposals.map((proposal) => proposal.segmentId),
        Array.from({ length: 12 }, (_, index) => 700 + index),
    );
});

test("corridor resolution refuses similarly short candidates near the same map center", () => {
    const graph = repeatedNameGraph();
    graph.push(
        segment(300, 300, 301, ["Main Street"], [[-123.006, 49.001], [-123.005, 49.001]], 100),
        segment(320, 300, 320, ["First Avenue"], [[-123.006, 49.001], [-123.006, 49.002]]),
        segment(321, 301, 321, ["Third Avenue"], [[-123.005, 49.001], [-123.005, 49.002]]),
        segment(400, 400, 401, ["Main Street"], [[-123.004, 49.001], [-123.003, 49.001]], 100),
        segment(420, 400, 420, ["First Avenue"], [[-123.004, 49.001], [-123.004, 49.002]]),
        segment(421, 401, 421, ["Third Avenue"], [[-123.003, 49.001], [-123.003, 49.002]]),
    );
    const result = Pure.corridor.resolve(
        [roadRangeIntent()],
        graph,
        { mapCenter: { lon: -123.0055, lat: 49.001 } },
    );

    assert.equal(result.proposals.length, 0);
    assert.match(result.errors.join("\n"), /multiple similarly short nearby/i);
});

function oneWaySegment(id, fromNodeId, toNodeId, aliases, coordinates, isForward, length = 100) {
    return {
        id,
        fromNodeId,
        toNodeId,
        aliases,
        geometry: { type: "LineString", coordinates },
        length,
        isAtoB: isForward,
        isBtoA: !isForward,
        isTwoWay: false,
        closable: true,
    };
}

function dividedRoadGraph() {
    // Two parallel one-way carriageways ~22 m apart (0.0002 deg latitude),
    // both named Main Street, both meeting First Avenue (west) and Third Avenue
    // (east). The carriageways form two disconnected corridor components.
    return [
        // Eastbound carriageway (north side): node 10 -> node 11.
        oneWaySegment(1, 10, 11, ["Main Street"],
            [[-123.010, 49.0002], [-123.000, 49.0002]], true),
        // Westbound carriageway (south side): travel east -> west (B -> A).
        oneWaySegment(2, 20, 21, ["Main Street"],
            [[-123.010, 49.0000], [-123.000, 49.0000]], false),
        // First Avenue links the two west-end nodes.
        segment(20, 10, 20, ["First Avenue"],
            [[-123.010, 49.0002], [-123.010, 49.0000]]),
        // Third Avenue links the two east-end nodes.
        segment(21, 11, 21, ["Third Avenue"],
            [[-123.000, 49.0002], [-123.000, 49.0000]]),
    ];
}

test("corridor resolution closes both carriageways of a divided road (BOTH)", () => {
    const intent = { ...roadRangeIntent(), direction: "BOTH" };
    const result = Pure.corridor.resolve(
        [intent],
        dividedRoadGraph(),
        { mapCenter: { lon: -123.005, lat: 49.0001 } },
    );

    assert.deepEqual(result.errors, [], JSON.stringify(result, null, 2));
    const bySegment = new Map(result.proposals.map((p) => [p.segmentId, p.direction]));
    assert.equal(bySegment.size, 2);
    // Each one-way carriageway closes in its sole travel direction.
    assert.equal(bySegment.get(1), "FORWARD");
    assert.equal(bySegment.get(2), "REVERSE");
});

test("corridor resolution closes one carriageway for a directional closure", () => {
    const intent = { ...roadRangeIntent(), direction: "FROM_TO" };
    const result = Pure.corridor.resolve(
        [intent],
        dividedRoadGraph(),
        { mapCenter: { lon: -123.005, lat: 49.0001 } },
    );

    assert.deepEqual(result.errors, [], JSON.stringify(result, null, 2));
    const segmentIds = new Set(result.proposals.map((p) => p.segmentId));
    // First -> Third travels eastbound, which exists only on carriageway 1.
    assert.deepEqual([...segmentIds], [1]);
    assert.ok(result.proposals.every((p) => p.direction === "FORWARD"));
});
