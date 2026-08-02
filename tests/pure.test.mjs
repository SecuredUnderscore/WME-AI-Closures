import test from "node:test";
import assert from "node:assert/strict";
import script from "../script.js";

const { Pure } = script;

function validRoadProposal(overrides = {}) {
    return {
        kind: "road",
        segmentId: 123,
        isForward: true,
        fromNodeClosed: false,
        isPermanent: false,
        startDate: Date.UTC(2026, 7, 1, 13),
        endDate: Date.UTC(2026, 7, 1, 15),
        description: "Parade closure",
        eventId: null,
        confidence: 0.9,
        ...overrides,
    };
}

test("wallClockToUtcMs uses the requested IANA zone", () => {
    const actual = Pure.tz.wallClockToUtcMs({
        year: 2026,
        month: 8,
        day: 1,
        hour: 9,
        minute: 0,
    }, "America/New_York");

    assert.equal(actual, Date.UTC(2026, 7, 1, 13, 0));
});

test("wallClockToUtcMs rejects a DST spring-forward gap", () => {
    assert.throws(() => Pure.tz.wallClockToUtcMs({
        year: 2026,
        month: 3,
        day: 8,
        hour: 2,
        minute: 30,
    }, "America/New_York"), /does not exist|DST gap/i);
});

test("proposal schema accepts a valid road proposal", () => {
    const result = Pure.proposalSchema.validate([validRoadProposal()], new Set([123]));

    assert.equal(result.ok, true);
    assert.deepEqual(result.proposals, [validRoadProposal()]);
    assert.deepEqual(result.errors, []);
});

test("proposal schema rejects ids outside the allowlist", () => {
    const result = Pure.proposalSchema.validate([validRoadProposal({ segmentId: 999 })], new Set([123]));

    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /allowlist/i);
});

test("proposal schema rejects turn proposals in v1", () => {
    const proposal = validRoadProposal({ kind: "turn", turnId: "turn-1" });
    delete proposal.segmentId;
    const result = Pure.proposalSchema.validate([proposal], new Set(["turn-1"]));

    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /disabled in v1/i);
});

test("proposal schema rejects endDate at or before startDate", () => {
    const result = Pure.proposalSchema.validate([
        validRoadProposal({ endDate: Date.UTC(2026, 7, 1, 13) }),
    ], new Set([123]));

    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /later than startDate/i);
});

test("expandTwoWay creates opposite-direction proposals", () => {
    const expanded = Pure.directionMap.expandTwoWay({
        ...validRoadProposal(),
        bothDirections: true,
    });

    assert.equal(expanded.length, 2);
    assert.deepEqual(expanded.map((proposal) => proposal.isForward), [true, false]);
    assert.equal("bothDirections" in expanded[0], false);
    assert.equal("bothDirections" in expanded[1], false);
});
