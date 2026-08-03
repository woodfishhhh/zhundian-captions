import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { translateText } from "../src/stepfun-translator.mjs";

const root = resolve(import.meta.dirname, "..");
const artifactsDir = resolve(root, "artifacts");
const inputPath = resolve(artifactsDir, "bilibili-asr-overlay-probe.json");
const outputPath = resolve(artifactsDir, "stepfun-translation-probe.json");
const apiKey = process.env.STEPFUN_API_KEY;
if (!apiKey) {
  throw new Error("STEPFUN_API_KEY is not set");
}

await mkdir(artifactsDir, { recursive: true });
const liveReport = JSON.parse(await readFile(inputPath, "utf8"));
const segments = liveReport.asr.events
  .filter((event) => event.kind === "completed" && event.text?.trim())
  .slice(0, Number(process.env.TRANSLATION_TRIALS ?? 5));
if (segments.length === 0) {
  throw new Error("The live ASR report does not contain completed segments");
}

const trials = [];
for (const [index, segment] of segments.entries()) {
  try {
    const result = await translateText({
      apiKey,
      text: segment.text,
      sourceLanguage: process.env.TRANSLATION_SOURCE ?? "Chinese",
      targetLanguage: process.env.TRANSLATION_TARGET ?? "English",
      model: process.env.TRANSLATION_MODEL ?? "stepaudio-2.5-chat",
    });
    trials.push({
      trial: index + 1,
      sourceStartSec: segment.words?.[0]?.start ?? null,
      sourceEndSec: segment.words?.at(-1)?.end ?? null,
      ...result,
    });
  } catch (error) {
    trials.push({
      trial: index + 1,
      sourceText: segment.text,
      error: error.message,
    });
  }
}

const successful = trials.filter((trial) => trial.translation);
const report = {
  generatedAt: new Date().toISOString(),
  sourceArtifact: "artifacts/bilibili-asr-overlay-probe.json",
  trials,
  summary: {
    attempted: trials.length,
    successful: successful.length,
    medianFirstTokenMs: percentile(
      successful.map((trial) => trial.firstTokenMs),
      0.5,
    ),
    p95FirstTokenMs: percentile(
      successful.map((trial) => trial.firstTokenMs),
      0.95,
    ),
    medianTotalMs: percentile(
      successful.map((trial) => trial.totalMs),
      0.5,
    ),
    p95TotalMs: percentile(
      successful.map((trial) => trial.totalMs),
      0.95,
    ),
    withinFiveSecondBudget: successful.filter((trial) => trial.totalMs <= 5_000)
      .length,
  },
};

await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report.summary, null, 2));

function percentile(values, quantile) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (clean.length === 0) {
    return null;
  }
  const index = Math.ceil(quantile * clean.length) - 1;
  return clean[Math.max(0, index)];
}
