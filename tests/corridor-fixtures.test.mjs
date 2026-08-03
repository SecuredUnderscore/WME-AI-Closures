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

if (fixturePaths.length === 0) {
    console.log("no fixtures yet");
    test("corridor fixtures", { skip: "no fixtures yet" }, () => {});
}

for (const fixturePath of fixturePaths) {
    const fixtureName = path.basename(fixturePath);
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    if (!Array.isArray(fixture.intents) || fixture.intents.length === 0) {
        test(`corridor fixture: ${fixtureName}`, { skip: "fixture has no intents" }, () => {});
        continue;
    }

    test(`corridor fixture: ${fixtureName}`, () => {
        const result = Pure.corridor.resolve(
            fixture.intents,
            fixture.segmentRecords,
            { mapCenter: fixture.mapCenter },
        );
        const failureDetails = [
            `Errors: ${JSON.stringify(result.errors, null, 2)}`,
            `Diagnostics: ${JSON.stringify(result.diagnostics, null, 2)}`,
        ].join("\n");

        assert.deepEqual(result.errors, [], failureDetails);
    });
}
