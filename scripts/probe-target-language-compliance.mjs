import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { translateText } from "../src/stepfun-translator.mjs";

const apiKey = process.env.STEPFUN_API_KEY;
if (!apiKey) {
  throw new Error("STEPFUN_API_KEY is not set");
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inputPath = path.join(
  root,
  "artifacts",
  "bilibili-live-translation-clause-probe.json",
);
const outputPath = path.join(
  root,
  "artifacts",
  "target-language-compliance-probe.json",
);
const input = JSON.parse(await fs.readFile(inputPath, "utf8"));
const sources = input.translation.jobs.map((job) => job.sourceText);
const requestGapMs = Number(process.env.PROBE_REQUEST_GAP_MS ?? 1_200);
const trials = [];

for (let index = 0; index < sources.length; index += 1) {
  const result = await translateText({
    apiKey,
    text: sources[index],
    sourceLanguage: "English",
    targetLanguage: "Simplified Chinese",
    model: process.env.TRANSLATION_MODEL ?? "stepaudio-2.5-chat",
  });
  trials.push({
    ...result,
    containsHan: /\p{Script=Han}/u.test(result.translation),
  });
  if (index < sources.length - 1 && requestGapMs > 0) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, requestGapMs));
  }
}

const promptTokens = sum(trials.map((trial) => trial.usage?.prompt_tokens));
const completionTokens = sum(trials.map((trial) => trial.usage?.completion_tokens));
const report = {
  generatedAt: new Date().toISOString(),
  sourceArtifact: path.basename(inputPath),
  trialCount: trials.length,
  summary: {
    targetScriptCompliant: trials.filter((trial) => trial.containsHan).length,
    complianceRate:
      trials.length === 0
        ? 0
        : trials.filter((trial) => trial.containsHan).length / trials.length,
    medianFirstTokenMs: percentile(
      trials.map((trial) => trial.firstTokenMs),
      0.5,
    ),
    p95FirstTokenMs: percentile(
      trials.map((trial) => trial.firstTokenMs),
      0.95,
    ),
    medianTotalMs: percentile(
      trials.map((trial) => trial.totalMs),
      0.5,
    ),
    promptTokens,
    completionTokens,
    estimatedCostRmb:
      (promptTokens / 1_000_000) * 10 +
      (completionTokens / 1_000_000) * 25,
  },
  trials,
};

await fs.writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report.summary, null, 2));

function sum(values) {
  return values.reduce((total, value) => total + Number(value || 0), 0);
}

function percentile(values, quantile) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (clean.length === 0) {
    return null;
  }
  return clean[Math.max(0, Math.ceil(clean.length * quantile) - 1)];
}
