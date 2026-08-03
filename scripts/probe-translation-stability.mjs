import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getRevisionMetrics,
  getTranscriptWords,
  longestCommonPrefixLength,
  segmentTimedWords,
} from "../src/caption-strategy.mjs";
import { translateText } from "../src/stepfun-translator.mjs";

const apiKey = process.env.STEPFUN_API_KEY;
if (!apiKey) {
  throw new Error("STEPFUN_API_KEY is not set");
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inputPath = path.join(
  root,
  "artifacts",
  "bilibili-live-translation-windowed-probe.json",
);
const outputPath = path.join(
  root,
  "artifacts",
  "translation-stability-probe.json",
);
const sourceLanguage = process.env.TRANSLATION_SOURCE ?? "Chinese";
const targetLanguage = process.env.TRANSLATION_TARGET ?? "English";
const model = process.env.TRANSLATION_MODEL ?? "stepaudio-2.5-chat";
const requestGapMs = Number(process.env.PROBE_REQUEST_GAP_MS ?? 1_500);
const segmentLimit = Number(process.env.PROBE_SEGMENT_LIMIT ?? 5);

const input = JSON.parse(await fs.readFile(inputPath, "utf8"));
const lastEvent = input.asr.events
  .filter((event) => ["delta", "completed"].includes(event.kind))
  .at(-1);
const words = getTranscriptWords(lastEvent);
const selectedSegments = segmentTimedWords(words, {
  softMinSec: 1.4,
  targetMaxSec: 2.8,
  hardMaxSec: 3.6,
})
  .filter((segment) => segment.durationSec >= 1.8 && segment.text.length >= 8)
  .slice(0, segmentLimit)
  .map((segment, index) => ({
    id: `segment-${index + 1}`,
    ...segment,
    snapshots: buildSnapshots(segment),
  }));

const strategies = [];
for (const strategy of [
  { name: "baseline", stabilize: false },
  { name: "prefix-preserving", stabilize: true },
]) {
  strategies.push(await runStrategy(strategy));
}

const report = {
  generatedAt: new Date().toISOString(),
  inputArtifact: path.basename(inputPath),
  sourceLanguage,
  targetLanguage,
  model,
  requestGapMs,
  segmentCount: selectedSegments.length,
  requestCount: sum(strategies.map((strategy) => strategy.requestCount)),
  strategies,
  comparison: {
    rawNormalizedErasureReduction: reduction(
      strategies[0].metrics.raw.normalizedErasure,
      strategies[1].metrics.raw.normalizedErasure,
    ),
    mask2NormalizedErasureReduction: reduction(
      strategies[0].metrics.mask2.normalizedErasure,
      strategies[1].metrics.mask2.normalizedErasure,
    ),
    promptTokenOverhead:
      strategies[1].usage.promptTokens - strategies[0].usage.promptTokens,
  },
};

await fs.writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

async function runStrategy(strategy) {
  const segmentResults = [];
  let sourceContext = "";

  for (const segment of selectedSegments) {
    let previousTranslation = "";
    const revisions = [];
    for (let index = 0; index < segment.snapshots.length; index += 1) {
      const snapshot = segment.snapshots[index];
      const result = await translateText({
        apiKey,
        text: snapshot.text,
        sourceLanguage,
        targetLanguage,
        model,
        context: strategy.stabilize ? sourceContext : undefined,
        previousTranslation: strategy.stabilize
          ? previousTranslation
          : undefined,
        stabilize: strategy.stabilize,
      });
      revisions.push({
        ...result,
        snapshotIndex: index,
        sourceDurationSec: snapshot.durationSec,
        isFinal: index === segment.snapshots.length - 1,
      });
      previousTranslation = result.translation;
      if (
        requestGapMs > 0 &&
        !(segment === selectedSegments.at(-1) &&
          index === segment.snapshots.length - 1)
      ) {
        await sleep(requestGapMs);
      }
    }
    segmentResults.push({
      id: segment.id,
      sourceText: segment.text,
      durationSec: round(segment.durationSec),
      revisions,
      metrics: getPresentationMetrics(revisions),
    });
    sourceContext = `${sourceContext}${segment.text}`.slice(-160);
  }

  const usage = {
    promptTokens: sum(
      segmentResults.flatMap((segment) =>
        segment.revisions.map((revision) => revision.usage?.prompt_tokens),
      ),
    ),
    completionTokens: sum(
      segmentResults.flatMap((segment) =>
        segment.revisions.map((revision) => revision.usage?.completion_tokens),
      ),
    ),
  };
  const aggregate = aggregateMetrics(
    segmentResults.map((segment) => segment.metrics),
  );
  return {
    name: strategy.name,
    requestCount: sum(
      segmentResults.map((segment) => segment.revisions.length),
    ),
    usage: {
      ...usage,
      totalTokens: usage.promptTokens + usage.completionTokens,
      estimatedCostRmb: round(
        (usage.promptTokens / 1_000_000) * 10 +
          (usage.completionTokens / 1_000_000) * 25,
        6,
      ),
    },
    latency: {
      medianFirstTokenMs: round(
        median(
          segmentResults.flatMap((segment) =>
            segment.revisions.map((revision) => revision.firstTokenMs),
          ),
        ),
      ),
      p95FirstTokenMs: round(
        percentile(
          segmentResults.flatMap((segment) =>
            segment.revisions.map((revision) => revision.firstTokenMs),
          ),
          0.95,
        ),
      ),
      medianTotalMs: round(
        median(
          segmentResults.flatMap((segment) =>
            segment.revisions.map((revision) => revision.totalMs),
          ),
        ),
      ),
    },
    metrics: aggregate,
    segments: segmentResults,
  };
}

function buildSnapshots(segment) {
  const thresholds = [1.1, 2, segment.durationSec];
  const snapshots = [];
  for (const threshold of thresholds) {
    const endIndex = segment.words.findIndex(
      (word) => word.end - segment.startSec >= threshold,
    );
    const sliceEnd = endIndex === -1 ? segment.words.length : endIndex + 1;
    const snapshotWords = segment.words.slice(0, sliceEnd);
    const text = snapshotWords.map((word) => word.text).join("").trim();
    if (!text || snapshots.at(-1)?.text === text) {
      continue;
    }
    snapshots.push({
      text,
      durationSec: snapshotWords.at(-1).end - segment.startSec,
    });
  }
  return snapshots;
}

function getPresentationMetrics(revisions) {
  const rawRevisions = revisions.map((revision) => ({
    atMs: revision.totalMs,
    tokens: tokenizeTranslation(revision.translation),
  }));
  const mask2Revisions = revisions.map((revision) => {
    const tokens = tokenizeTranslation(revision.translation);
    return {
      atMs: revision.totalMs,
      tokens: revision.isFinal ? tokens : tokens.slice(0, -2),
    };
  });

  let previous = [];
  let retentionTotal = 0;
  let retentionCount = 0;
  for (const revision of rawRevisions) {
    if (previous.length > 0) {
      retentionTotal +=
        longestCommonPrefixLength(previous, revision.tokens) / previous.length;
      retentionCount += 1;
    }
    previous = revision.tokens;
  }

  return {
    raw: getRevisionMetrics(rawRevisions),
    mask2: getRevisionMetrics(mask2Revisions),
    averagePreviousPrefixRetention:
      retentionCount === 0 ? 1 : retentionTotal / retentionCount,
  };
}

function aggregateMetrics(metrics) {
  return {
    raw: aggregatePresentation(metrics.map((metric) => metric.raw)),
    mask2: aggregatePresentation(metrics.map((metric) => metric.mask2)),
    averagePreviousPrefixRetention: round(
      metrics.reduce(
        (total, metric) => total + metric.averagePreviousPrefixRetention,
        0,
      ) / metrics.length,
      3,
    ),
  };
}

function aggregatePresentation(metrics) {
  const erasedTokens = sum(metrics.map((metric) => metric.erasedTokens));
  const finalTokenCount = sum(metrics.map((metric) => metric.finalTokenCount));
  return {
    changedUpdates: sum(metrics.map((metric) => metric.changedUpdates)),
    erasedTokens,
    finalTokenCount,
    normalizedErasure: round(
      finalTokenCount === 0 ? 0 : erasedTokens / finalTokenCount,
      3,
    ),
  };
}

function tokenizeTranslation(text) {
  return text.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? [];
}

function reduction(baseline, candidate) {
  return baseline === 0 ? 0 : round((baseline - candidate) / baseline, 3);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sum(values) {
  return values.reduce((total, value) => total + Number(value || 0), 0);
}

function median(values) {
  return percentile(values, 0.5);
}

function percentile(values, quantile) {
  const finite = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (finite.length === 0) {
    return 0;
  }
  const index = Math.min(
    finite.length - 1,
    Math.max(0, Math.ceil(finite.length * quantile) - 1),
  );
  return finite[index];
}

function round(value, digits = 1) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
