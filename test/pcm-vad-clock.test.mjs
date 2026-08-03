import assert from "node:assert/strict";
import test from "node:test";
import { PcmVadClock } from "../src/pcm-vad-clock.mjs";

test("emits media-clock speech starts across PCM chunk boundaries", () => {
  const detector = new PcmVadClock({
    sampleRate: 1_000,
    frameMs: 10,
    thresholdRms: 0.01,
    attackFrames: 2,
    releaseMs: 20,
  });
  const silence = frame(0);
  const speech = frame(8_000);
  assert.deepEqual(
    detector.push(Buffer.concat([silence, speech]), { mediaStartSec: 4 }),
    [],
  );
  const first = detector.push(speech, { mediaStartSec: 4.02 });
  assert.equal(first.length, 1);
  assert.ok(Math.abs(first[0].mediaTimeSec - 4.01) < 1e-9);

  detector.push(Buffer.concat([silence, silence]), { mediaStartSec: 4.03 });
  assert.deepEqual(
    detector.push(speech, { mediaStartSec: 4.05 }),
    [],
  );
  const second = detector.push(speech, { mediaStartSec: 4.06 });
  assert.equal(second.length, 1);
  assert.ok(Math.abs(second[0].mediaTimeSec - 4.05) < 1e-9);
});

function frame(amplitude) {
  const output = Buffer.alloc(20);
  for (let index = 0; index < 10; index += 1) {
    output.writeInt16LE(amplitude, index * 2);
  }
  return output;
}
