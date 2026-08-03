import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { StepAudioStreamClient } from "../src/stepaudio-client.mjs";

const root = resolve(import.meta.dirname, "..");
const workDir = resolve(root, "work");
const artifactsDir = resolve(root, "artifacts");
const wavPath = resolve(workDir, "stepaudio-probe.wav");
const pcmPath = resolve(workDir, "stepaudio-probe.pcm");
const reportPath = resolve(artifactsDir, "stepaudio-stream-probe.json");
const sampleText =
  "欢迎来到同步字幕实验。现在我会说一句稍微长一点的话，用来测量识别延迟、断句效果，以及字幕时间戳是否稳定。";

await mkdir(workDir, { recursive: true });
await mkdir(artifactsDir, { recursive: true });

const apiKey = process.env.STEPFUN_API_KEY;
if (!apiKey) {
  throw new Error("STEPFUN_API_KEY is not set");
}

await synthesizeFixture({ apiKey, outputPath: wavPath, text: sampleText });
await convertToPcm(wavPath, pcmPath);
const pcm = await readFile(pcmPath);
const audioDurationMs = (pcm.length / (16_000 * 2)) * 1_000;

const trials = [];
for (let trial = 1; trial <= 3; trial += 1) {
  trials.push(
    await runTrial({
      apiKey,
      pcm,
      audioDurationMs,
      trial,
    }),
  );
}

const successful = trials.filter((trial) => trial.completedTranscript);
const report = {
  generatedAt: new Date().toISOString(),
  model: "stepaudio-2.5-asr-stream",
  sampleText,
  audioDurationMs: round(audioDurationMs),
  trials,
  summary: {
    successfulTrials: successful.length,
    medianFirstDeltaMs: median(successful.map((trial) => trial.firstDeltaMs)),
    medianFinalAfterSpeechMs: median(
      successful.map((trial) => trial.finalAfterSpeechMs),
    ),
    exactMatchTrials: successful.filter(
      (trial) => normalize(trial.completedTranscript) === normalize(sampleText),
    ).length,
  },
};

await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

async function synthesizeFixture({ apiKey, outputPath, text }) {
  const endpoint = process.env.STEPFUN_TTS_ENDPOINT;
  const model = process.env.STEPFUN_TTS_MODEL;
  const voice = process.env.STEPFUN_VOICE;
  if (!endpoint || !model || !voice) {
    throw new Error(
      "STEPFUN_TTS_ENDPOINT, STEPFUN_TTS_MODEL and STEPFUN_VOICE are required",
    );
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      voice,
      input: text,
      response_format: "wav",
      instruction: "普通话清晰自然，语速正常，像在做技术测试。",
    }),
  });

  if (!response.ok) {
    throw new Error(`TTS fixture failed: ${response.status} ${await response.text()}`);
  }

  await writeFile(outputPath, Buffer.from(await response.arrayBuffer()));
}

async function convertToPcm(inputPath, outputPath) {
  await runProcess("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    inputPath,
    "-f",
    "s16le",
    "-acodec",
    "pcm_s16le",
    "-ar",
    "16000",
    "-ac",
    "1",
    outputPath,
  ]);
}

async function runTrial({ apiKey, pcm, audioDurationMs, trial }) {
  const client = new StepAudioStreamClient({ apiKey, silenceDurationMs: 650 });
  const errors = [];
  let firstDeltaAt = null;
  let speechStartedAt = null;
  let completedAt = null;
  let completedTranscript = null;
  let words = [];

  const unsubscribe = client.onEvent((event) => {
    if (event.type === "input_audio_buffer.speech_started") {
      speechStartedAt = event._receivedAt;
    }
    if (
      event.type === "conversation.item.input_audio_transcription.delta" &&
      firstDeltaAt === null
    ) {
      firstDeltaAt = event._receivedAt;
    }
    if (event.type === "conversation.item.input_audio_transcription.completed") {
      completedAt = event._receivedAt;
      completedTranscript = event.transcript;
      words = event.words ?? [];
    }
    if (event.type === "error") {
      errors.push(event.error ?? event);
    }
  });

  const startedAt = performance.now();
  try {
    await client.connect();
    const streamStartedAt = performance.now();
    const bytesPer100Ms = 16_000 * 2 * 0.1;
    for (let offset = 0; offset < pcm.length; offset += bytesPer100Ms) {
      client.sendPcm(pcm.subarray(offset, offset + bytesPer100Ms));
      await sleep(100);
    }

    const speechFinishedAt = streamStartedAt + audioDurationMs;
    const silence = Buffer.alloc(bytesPer100Ms);
    for (let index = 0; index < 15; index += 1) {
      client.sendPcm(silence);
      await sleep(100);
    }

    const completed = await client.waitForEvent(
      (event) =>
        event.type === "conversation.item.input_audio_transcription.completed",
      12_000,
      `Trial ${trial} timed out waiting for completed transcript`,
    );
    completedTranscript = completed.transcript;
    words = completed.words ?? [];

    return {
      trial,
      wallTimeMs: round(performance.now() - startedAt),
      firstDeltaMs: firstDeltaAt === null ? null : round(firstDeltaAt - streamStartedAt),
      speechStartedMs:
        speechStartedAt === null ? null : round(speechStartedAt - streamStartedAt),
      finalAfterSpeechMs:
        completedAt === null ? null : round(completedAt - speechFinishedAt),
      completedTranscript,
      words,
      errors,
    };
  } finally {
    unsubscribe();
    await client.close();
  }
}

function runProcess(command, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("exit", (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        rejectPromise(new Error(`${command} exited with code ${code}`));
      }
    });
    child.once("error", rejectPromise);
  });
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function round(value) {
  return value === null ? null : Math.round(value * 10) / 10;
}

function median(values) {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) {
    return null;
  }
  const middle = Math.floor(clean.length / 2);
  return clean.length % 2 === 0
    ? round((clean[middle - 1] + clean[middle]) / 2)
    : clean[middle];
}

function normalize(text) {
  return text.replace(/[\s，。！？、,.!?]/g, "").toLowerCase();
}
