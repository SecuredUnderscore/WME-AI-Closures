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
});

test("node closure model counts distinct proposed incident segments", () => {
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
        { nodeId: 10, incidentSegmentIds: [1], count: 1, autoClosed: false },
        { nodeId: 20, incidentSegmentIds: [1, 2], count: 2, autoClosed: true },
        { nodeId: 30, incidentSegmentIds: [2], count: 1, autoClosed: false },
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
