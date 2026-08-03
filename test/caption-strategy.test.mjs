import assert from "node:assert/strict";
import test from "node:test";
import {
  extractAlignedTokenRange,
  getHybridStableCount,
  getLatestSpeechAnchorSec,
  getRevisionMetrics,
  getTranscriptWords,
  hasImplausibleWordTiming,
  longestCommonPrefixLength,
  mapAlignedBoundary,
  segmentTimedWords,
} from "../src/caption-strategy.mjs";

test("finds token-level local agreement", () => {
  assert.equal(
    longestCommonPrefixLength(
      [{ text: "we" }, { text: "need" }, { text: "two" }],
      [{ text: "we" }, { text: "need" }, { text: "to" }],
      (word) => word.text,
    ),
    2,
  );
});

test("combines provider stability with masked local agreement", () => {
  const previousWords = words(["we", "need", "two"]);
  const currentWords = words(["we", "need", "to", "check"]);
  currentWords[0].final = true;

  assert.equal(
    getHybridStableCount({ previousWords, currentWords, maskTokens: 1 }),
    1,
  );
});

test("measures suffix erasure across revisions", () => {
  const metrics = getRevisionMetrics([
    { atMs: 100, tokens: ["we", "need", "two"] },
    { atMs: 200, tokens: ["we", "need", "to"] },
    { atMs: 300, tokens: ["we", "need", "to", "check"] },
  ]);

  assert.equal(metrics.erasedTokens, 1);
  assert.equal(metrics.normalizedErasure, 0.25);
});

test("extracts a revised clause through token alignment", () => {
  const reference = ["we", "need", "two", "check", "it"];
  const current = ["we", "really", "need", "to", "check", "it"];

  assert.deepEqual(
    extractAlignedTokenRange(reference, current, 2, 4),
    ["to", "check", "it"],
  );
});

test("maps a consumed prefix across an ASR insertion", () => {
  const previous = ["we", "should", "move", ".", "now"];
  const current = ["we", "really", "should", "move", ".", "now"];

  assert.equal(mapAlignedBoundary(previous, current, 4), 5);
});

test("cuts live captions at punctuation and maximum duration", () => {
  const timedWords = [
    { text: "this", start: 0, end: 0.6 },
    { text: "is,", start: 0.6, end: 1.5 },
    { text: "a", start: 1.5, end: 2 },
    { text: "test", start: 2, end: 2.9 },
    { text: ".", start: 2.9, end: 3.1 },
  ];

  const segments = segmentTimedWords(timedWords, {
    softMinSec: 1.4,
    targetMaxSec: 2.8,
    hardMaxSec: 3.6,
  });

  assert.deepEqual(
    segments.map((segment) => segment.text),
    ["thisis,", "atest."],
  );
});

test("rejects stretched provisional word timestamps", () => {
  assert.equal(
    hasImplausibleWordTiming([
      { text: "Should", start: 31.96, end: 37.016 },
      { text: "we", start: 37.016, end: 39.182 },
    ]),
    true,
  );
  assert.equal(
    hasImplausibleWordTiming([
      { text: "Should", start: 43.08, end: 44.2 },
      { text: "we", start: 44.2, end: 44.28 },
    ]),
    false,
  );
});

test("keeps English tokens intact inside mixed-language ASR results", () => {
  const result = getTranscriptWords({
    kind: "delta",
    words: [
      { word: "拍马屁。 ", start: 0, end: 0.8, final: false },
      { word: "Why ", start: 0.8, end: 1.1, final: false },
      { word: "here?", start: 1.1, end: 1.5, final: false },
    ],
  });

  assert.deepEqual(
    result.map((word) => word.text),
    ["拍", "马", "屁", "。", " ", "Why ", "here?"],
  );
});

test("uses the newest VAD start that precedes the current ASR audio", () => {
  assert.equal(getLatestSpeechAnchorSec([0.04, 22.24, 49.68], 51.68), 49.68);
  assert.equal(getLatestSpeechAnchorSec([0.04, 22.24, 49.68], 22.1), 22.24);
  assert.equal(getLatestSpeechAnchorSec([0.04], Number.NaN), null);
});

function words(tokens) {
  return tokens.map((text) => ({ text, final: false }));
}
