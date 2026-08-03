import assert from "node:assert/strict";
import test from "node:test";
import { PhraseAgreementStabilizer } from "../src/phrase-agreement-stabilizer.mjs";

test("commits a punctuated hypothesis after 600 ms of local agreement", () => {
  const stabilizer = new PhraseAgreementStabilizer({ agreementMs: 600 });
  const event = {
    itemId: "item-1",
    kind: "delta",
    text: "",
    stash: "The visible video waits.",
    words: [
      { word: "The ", start: 1, end: 1.3 },
      { word: "visible ", start: 1.3, end: 1.8 },
      { word: "video ", start: 1.8, end: 2.2 },
      { word: "waits.", start: 2.2, end: 2.8 },
    ],
    receivedAtEpochMs: 1_000,
  };
  assert.deepEqual(
    stabilizer.push(event, { speechStartTimesSec: [1.08] }),
    [],
  );
  const ready = stabilizer.push(
    { ...event, receivedAtEpochMs: 1_610 },
    { speechStartTimesSec: [1.08] },
  );
  assert.equal(ready.length, 1);
  assert.equal(ready[0].sourceText, "The visible video waits.");
  assert.equal(ready[0].speechAnchorSec, 1.08);
  assert.equal(ready[0].sourceStartSec, 1.08);
  assert.equal(ready[0].stabilizationWaitMs, 610);
  assert.deepEqual(
    stabilizer.push(
      { ...event, kind: "completed", receivedAtEpochMs: 2_000 },
      { speechStartTimesSec: [1.08] },
    ),
    [],
  );
});

test("case-only cleanup does not restart the agreement window", () => {
  const stabilizer = new PhraseAgreementStabilizer({ agreementMs: 600 });
  const base = {
    itemId: "item-case",
    kind: "delta",
    text: "",
    words: [
      { word: "Each ", start: 4, end: 4.3 },
      { word: "stable ", start: 4.3, end: 4.7 },
      { word: "English ", start: 4.7, end: 5.2 },
      { word: "phrase.", start: 5.2, end: 5.8 },
    ],
  };
  assert.deepEqual(
    stabilizer.push(
      { ...base, stash: "Each stable english phrase.", receivedAtEpochMs: 1_000 },
      { speechStartTimesSec: [4.04] },
    ),
    [],
  );
  const ready = stabilizer.push(
    { ...base, stash: "Each stable English phrase.", receivedAtEpochMs: 1_610 },
    { speechStartTimesSec: [4.04] },
  );
  assert.equal(ready.length, 1);
  assert.equal(ready[0].sourceText, "Each stable English phrase.");
  assert.equal(ready[0].asrKind, "delta");
});

test("prefers the local PCM onset correlated to the provider VAD item", () => {
  const stabilizer = new PhraseAgreementStabilizer({ agreementMs: 0 });
  const ready = stabilizer.push(
    {
      itemId: "item-correlated",
      kind: "completed",
      text: "The complete phrase is ready.",
      stash: "",
      words: [
        { word: "The ", start: 7, end: 7.2 },
        { word: "complete ", start: 7.2, end: 7.7 },
        { word: "phrase ", start: 7.7, end: 8.1 },
        { word: "is ", start: 8.1, end: 8.3 },
        { word: "ready.", start: 8.3, end: 10.4 },
      ],
      receivedAtEpochMs: 10_000,
    },
    {
      speechStartTimesSec: [7.49, 9.95],
      preferredSpeechStartSec: 7.48,
    },
  );
  assert.equal(ready[0].sourceStartSec, 7.49);
});

test("falls back to provider completed when local agreement never settles", () => {
  const stabilizer = new PhraseAgreementStabilizer({ agreementMs: 600 });
  const ready = stabilizer.push(
    {
      itemId: "item-2",
      kind: "completed",
      text: "The final phrase is stable.",
      stash: "",
      words: [
        { word: "The ", start: 3, end: 3.3 },
        { word: "final ", start: 3.3, end: 3.7 },
        { word: "phrase ", start: 3.7, end: 4.1 },
        { word: "is ", start: 4.1, end: 4.3 },
        { word: "stable.", start: 4.3, end: 4.8 },
      ],
      receivedAtEpochMs: 5_000,
    },
    { speechStartTimesSec: [3.04] },
  );
  assert.equal(ready.length, 1);
  assert.equal(ready[0].asrKind, "completed");
});
