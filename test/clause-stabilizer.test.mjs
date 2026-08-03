import assert from "node:assert/strict";
import test from "node:test";
import { ClauseStabilizer } from "../src/clause-stabilizer.mjs";

test("commits an immutable short clause after the correction window", () => {
  const stabilizer = new ClauseStabilizer({
    stabilizationMs: 600,
    minDurationSec: 1.4,
    maxDurationSec: 2.8,
  });
  const first = stabilizer.push({
    itemId: "item-1",
    kind: "delta",
    words: [
      { word: "The ", start: 0, end: 0.5, final: true },
      { word: "video ", start: 0.5, end: 1.1, final: true },
      { word: "waits.", start: 1.1, end: 1.8, final: true },
    ],
  });
  assert.deepEqual(first, []);

  const ready = stabilizer.push({
    itemId: "item-1",
    kind: "delta",
    words: [
      { word: "The ", start: 0, end: 0.5, final: true },
      { word: "video ", start: 0.5, end: 1.1, final: true },
      { word: "waits.", start: 1.1, end: 1.8, final: true },
      { word: "Next ", start: 2.4, end: 2.8, final: false },
    ],
  });
  assert.equal(ready.length, 1);
  assert.equal(ready[0].sourceText, "The video waits.");
  assert.equal(ready[0].sourceStartSec, 0);
  assert.equal(ready[0].sourceEndSec, 1.8);

  const repeated = stabilizer.push({
    itemId: "item-1",
    kind: "completed",
    words: [
      { word: "The ", start: 0, end: 0.5, final: true },
      { word: "video ", start: 0.5, end: 1.1, final: true },
      { word: "waits.", start: 1.1, end: 1.8, final: true },
      { word: "Next.", start: 2.4, end: 3, final: true },
    ],
  });
  assert.equal(
    repeated.filter((clause) => clause.sourceText === "The video waits.").length,
    0,
  );
});
