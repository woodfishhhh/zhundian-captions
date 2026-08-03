import assert from "node:assert/strict";
import test from "node:test";
import {
  getContentEndMs,
  getCueTargetSec,
  getRecognitionAfterAudioMs,
  getSchedulingLeadMs,
} from "../src/sync-timeline.mjs";

test("uses StepAudio's session-aligned word clock for cue scheduling", () => {
  const event = {
    audioStartMs: 18_000,
    receivedAfterStreamMs: 10_004,
    words: [
      { word: "你", start: 1.2, end: 1.4 },
      { word: "好", start: 1.4, end: 1.6 },
    ],
  };

  assert.equal(getCueTargetSec(event), 1.2);
  assert.equal(getContentEndMs(event), 1_600);
  assert.equal(getRecognitionAfterAudioMs(event), 8_404);
  assert.equal(getSchedulingLeadMs(event, 0.5), 700);
});

test("falls back to VAD start time when word alignment is unavailable", () => {
  const event = { audioStartMs: 12_340, words: [] };

  assert.equal(getCueTargetSec(event), 12.34);
  assert.equal(getContentEndMs(event), null);
  assert.equal(getRecognitionAfterAudioMs(event), null);
});

test("returns null when no shared media-clock coordinate exists", () => {
  assert.equal(getCueTargetSec({}), null);
  assert.equal(getSchedulingLeadMs({}, 2), null);
  assert.equal(getSchedulingLeadMs({ words: [{ start: 2 }] }, Number.NaN), null);
});
