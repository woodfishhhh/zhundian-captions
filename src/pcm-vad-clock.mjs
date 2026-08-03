export class PcmVadClock {
  constructor({
    sampleRate = 16_000,
    frameMs = 10,
    thresholdRms = 0.005,
    attackFrames = 2,
    releaseMs = 800,
  } = {}) {
    this.sampleRate = sampleRate;
    this.frameSamples = Math.round((sampleRate * frameMs) / 1_000);
    this.frameBytes = this.frameSamples * 2;
    this.thresholdRms = thresholdRms;
    this.attackFrames = attackFrames;
    this.releaseFrames = Math.ceil(releaseMs / frameMs);
    this.pending = Buffer.alloc(0);
    this.pendingStartSec = null;
    this.inSpeech = false;
    this.attackCount = 0;
    this.attackStartSec = null;
    this.silenceCount = 0;
  }

  push(pcm, { mediaStartSec }) {
    if (!Buffer.isBuffer(pcm) || pcm.length % 2 !== 0) {
      throw new TypeError("PCM must be a Buffer of signed 16-bit LE samples");
    }
    if (!Number.isFinite(mediaStartSec)) {
      throw new TypeError("mediaStartSec must be finite");
    }
    if (this.pending.length === 0) {
      this.pendingStartSec = mediaStartSec;
    }
    this.pending = Buffer.concat([this.pending, pcm]);
    const events = [];
    while (this.pending.length >= this.frameBytes) {
      const frame = this.pending.subarray(0, this.frameBytes);
      const frameStartSec = this.pendingStartSec;
      this.pending = this.pending.subarray(this.frameBytes);
      this.pendingStartSec += this.frameSamples / this.sampleRate;
      const rms = frameRms(frame);

      if (this.inSpeech) {
        this.silenceCount = rms >= this.thresholdRms ? 0 : this.silenceCount + 1;
        if (this.silenceCount >= this.releaseFrames) {
          this.inSpeech = false;
          this.silenceCount = 0;
        }
        continue;
      }

      if (rms < this.thresholdRms) {
        this.attackCount = 0;
        this.attackStartSec = null;
        continue;
      }
      if (this.attackCount === 0) {
        this.attackStartSec = frameStartSec;
      }
      this.attackCount += 1;
      if (this.attackCount < this.attackFrames) {
        continue;
      }
      this.inSpeech = true;
      this.attackCount = 0;
      this.silenceCount = 0;
      events.push({
        type: "speech-started",
        mediaTimeSec: this.attackStartSec,
        thresholdRms: this.thresholdRms,
      });
      this.attackStartSec = null;
    }
    return events;
  }
}

function frameRms(frame) {
  let energy = 0;
  const sampleCount = frame.length / 2;
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = frame.readInt16LE(index * 2) / 32_768;
    energy += sample * sample;
  }
  return Math.sqrt(energy / sampleCount);
}
