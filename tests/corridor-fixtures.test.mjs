import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import script from "../script.js";

const { Pure } = script;
const fixtureDirectory = fileURLToPath(new URL("./fixtures/", import.meta.url));
const fixturePaths = readdirSync(fixtureDirectory)
    .filter((name) => name.endsWith(".getall.json"))
    .sort()
    .map((name) => path.join(fixtureDirectory, name));

for (const fixturePath of fixturePaths) {
    const fixtureName = path.basename(fixturePath);
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    test(`corridor fixture: ${fixtureName}`, () => {
        const result = Pure.corridor.resolve(
            Array.isArray(fixture.intents) ? fixture.intents : [],
            fixture.segmentRecords,
            { mapCenter: fixture.mapCenter },
        );
        const failureDetails = [
            `Errors: ${JSON.stringify(result.errors, null, 2)}`,
            `Diagnostics: ${JSON.stringify(result.diagnostics, null, 2)}`,
        ].join("\n");

        assert.deepEqual(result.errors, [], failureDetails);
        for (const proposal of result.proposals) {
            assert.ok(["FORWARD", "REVERSE", "BOTH"].includes(proposal.direction));
            assert.equal("isForward" in proposal, false);
            assert.equal("bothDirections" in proposal, false);
            assert.equal("fromNodeClosed" in proposal, false);
        }
    });
}
