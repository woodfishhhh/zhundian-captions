import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  countLeadingFinalWords,
  extractAlignedTokenRange,
  getHybridStableCount,
  getRevisionMetrics,
  getTranscriptWords,
  longestCommonPrefixLength,
  segmentTimedWords,
} from "../src/caption-strategy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifactNames = [
  "bilibili-asr-overlay-probe.json",
  "bilibili-live-translation-probe.json",
  "bilibili-live-translation-speculative-probe.json",
  "bilibili-live-translation-windowed-probe.json",
];
const outputPath = path.join(
  root,
  "artifacts",
  "caption-strategy-evaluation.json",
);
const bufferMs = Number(process.env.CAPTION_BUFFER_MS ?? 6_000);
const translationP95Ms = Number(process.env.TRANSLATION_P95_MS ?? 642);

const artifacts = await Promise.all(
  artifactNames.map(async (name) => {
    const contents = await fs.readFile(path.join(root, "artifacts", name), "utf8");
    return { name, data: JSON.parse(contents) };
  }),
);

const timelines = artifacts.flatMap(({ name, data }) =>
  buildTimelines(name, data.asr?.events ?? []),
);
const sourcePolicies = [
  { name: "raw", visibleMask: 0, stable: "none" },
  { name: "mask-1", visibleMask: 1, stable: "none" },
  { name: "mask-2", visibleMask: 2, stable: "none" },
  { name: "native-stable-only", visibleMask: 0, stable: "native" },
  { name: "local-agreement-2", visibleMask: 0, stable: "agreement" },
  { name: "hybrid-stable-plus-mask-2", visibleMask: 2, stable: "hybrid" },
];
const segmentationPolicies = [
  {
    name: "sentence-only",
    options: {
      softMinSec: Number.POSITIVE_INFINITY,
      targetMaxSec: Number.POSITIVE_INFINITY,
      hardMaxSec: Number.POSITIVE_INFINITY,
    },
  },
  {
    name: "punctuation",
    options: {
      softMinSec: 1.4,
      targetMaxSec: Number.POSITIVE_INFINITY,
      hardMaxSec: Number.POSITIVE_INFINITY,
    },
  },
  {
    name: "adaptive-2.8s",
    options: { softMinSec: 1.4, targetMaxSec: 2.8, hardMaxSec: 3.6 },
  },
  {
    name: "adaptive-3.5s",
    options: { softMinSec: 1.6, targetMaxSec: 3.5, hardMaxSec: 4.2 },
  },
];

const sourceResults = sourcePolicies.map((policy) =>
  evaluateSourcePolicy(timelines, policy),
);
const segmentationResults = segmentationPolicies.map((policy) =>
  evaluateSegmentation(timelines, policy),
);
const stabilizationWaits = evaluateStabilizationWaits(timelines, {
  segmentation: { softMinSec: 1.4, targetMaxSec: 2.8, hardMaxSec: 3.6 },
  waitsMs: [0, 300, 600, 900, 1_200],
});
const report = {
  generatedAt: new Date().toISOString(),
  inputs: {
    artifacts: artifactNames,
    timelineCount: timelines.length,
    deltaOrCompletedEvents: sum(timelines.map((timeline) => timeline.events.length)),
    observedAudioSec: round(
      sum(artifacts.map(({ data }) => data.capture?.streamedAudioSec ?? 0)),
    ),
    bufferMs,
    translationP95Ms,
  },
  definitions: {
    normalizedErasure:
      "Tokens erased from the previous visible suffix divided by final visible token count.",
    trailingLagMs:
      "Event arrival time minus the audio end time of the newest visible source token.",
    previewLeadMs:
      "Time remaining before delayed playback reaches the segment start after a 1.4 s preview and p95 translation.",
    finalLeadMs:
      "Time remaining before delayed playback reaches the segment start after the complete segment is hybrid-stable and translated.",
  },
  sourcePolicies: sourceResults,
  segmentationPolicies: segmentationResults,
  stabilizationWaits,
  recommendation: {
    defaultSmoothMode: {
      bufferMs: 6_000,
      segmentation: "adaptive-2.8s",
      stabilizationWaitMs: 600,
      translationDisplay:
        "Translate each stabilized clause once, then reveal it on the shared media clock.",
    },
    optionalFastMode: {
      sourceRendering: "hybrid-stable-plus-mask-2",
      translationDisplay:
        "Show a draft, keep the last two target tokens mutable, and freeze the cue at its media-clock deadline.",
    },
  },
};

await fs.writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

function buildTimelines(artifact, events) {
  const grouped = new Map();
  for (const event of events) {
    if (!event.itemId || !["delta", "completed"].includes(event.kind)) {
      continue;
    }
    const list = grouped.get(event.itemId) ?? [];
    list.push(event);
    grouped.set(event.itemId, list);
  }

  return [...grouped.entries()].flatMap(([itemId, itemEvents]) => {
    const sorted = itemEvents.sort(
      (left, right) => left.receivedAfterStreamMs - right.receivedAfterStreamMs,
    );
    const finalEvent = sorted.findLast((event) => event.kind === "completed") ?? sorted.at(-1);
    const finalWords = getTranscriptWords(finalEvent);
    if (finalWords.length === 0) {
      return [];
    }
    return [{ artifact, itemId, events: sorted, finalWords }];
  });
}

function evaluateSourcePolicy(timelineList, policy) {
  const totals = {
    changedUpdates: 0,
    erasedTokens: 0,
    finalTokenCount: 0,
    trailingLagMs: [],
    stableLagMs: [],
    conflicts: 0,
  };

  for (const timeline of timelineList) {
    let previousWords = [];
    let committed = 0;
    let committedWords = [];
    const revisions = [];

    for (const event of timeline.events) {
      const currentWords = getTranscriptWords(event);
      const currentTokens = currentWords.map((word) => word.text);
      let visibleCount = Math.max(0, currentWords.length - policy.visibleMask);
      let stableCount = 0;

      if (policy.stable === "native") {
        stableCount = countLeadingFinalWords(currentWords);
        visibleCount = stableCount;
      } else if (policy.stable === "agreement") {
        stableCount = Math.max(
          0,
          longestCommonPrefixLength(
            previousWords,
            currentWords,
            (word) => word.text,
          ) - 1,
        );
        visibleCount = stableCount;
      } else if (policy.stable === "hybrid") {
        stableCount = getHybridStableCount({
          previousWords,
          currentWords,
          maskTokens: 1,
        });
      }

      const proposedStable = currentWords.slice(0, stableCount).map((word) => word.text);
      const conflictAt = longestCommonPrefixLength(committedWords, proposedStable);
      if (conflictAt < Math.min(committedWords.length, proposedStable.length)) {
        totals.conflicts += 1;
      } else if (proposedStable.length > committed) {
        committed = proposedStable.length;
        committedWords = proposedStable;
        const newestStable = currentWords[committed - 1];
        if (newestStable) {
          totals.stableLagMs.push(
            event.receivedAfterStreamMs - newestStable.end * 1_000,
          );
        }
      }

      if (policy.stable === "native" || policy.stable === "agreement") {
        visibleCount = Math.min(committed, currentWords.length);
      }

      const visibleWords = currentWords.slice(0, visibleCount);
      const newestVisible = visibleWords.at(-1);
      if (newestVisible) {
        totals.trailingLagMs.push(
          event.receivedAfterStreamMs - newestVisible.end * 1_000,
        );
      }
      revisions.push({
        atMs: event.receivedAfterStreamMs,
        tokens: visibleWords.map((word) => word.text),
      });
      previousWords = currentWords;
    }

    const metrics = getRevisionMetrics(revisions);
    totals.changedUpdates += metrics.changedUpdates;
    totals.erasedTokens += metrics.erasedTokens;
    totals.finalTokenCount += metrics.finalTokenCount;
  }

  const observedMinutes = getObservedSpanMs(timelineList) / 60_000;
  return {
    name: policy.name,
    changedUpdates: totals.changedUpdates,
    updatesPerMinute: round(totals.changedUpdates / observedMinutes),
    erasedTokens: totals.erasedTokens,
    normalizedErasure: round(
      totals.finalTokenCount === 0
        ? 0
        : totals.erasedTokens / totals.finalTokenCount,
      3,
    ),
    medianTrailingLagMs: round(median(totals.trailingLagMs)),
    p95TrailingLagMs: round(percentile(totals.trailingLagMs, 0.95)),
    medianStableLagMs:
      totals.stableLagMs.length === 0
        ? null
        : round(median(totals.stableLagMs)),
    commitConflicts: totals.conflicts,
  };
}

function evaluateSegmentation(timelineList, policy) {
  const segments = [];
  const previewLeads = [];
  const finalLeads = [];
  let previewMisses = 0;
  let finalMisses = 0;
  let unavailableFinals = 0;

  for (const timeline of timelineList) {
    const availability = getAvailabilityTimes(timeline);
    const itemSegments = segmentTimedWords(timeline.finalWords, policy.options);
    for (const segment of itemSegments) {
      const previewIndex = findPreviewIndex(segment, 1.4);
      const previewAt = availability.raw[previewIndex];
      const finalAt = availability.hybrid[segment.endIndex];
      const previewLead = getLeadMs(segment.startSec, previewAt);
      const finalLead = getLeadMs(segment.startSec, finalAt);

      if (Number.isFinite(previewLead)) {
        previewLeads.push(previewLead);
        previewMisses += previewLead < 0 ? 1 : 0;
      }
      if (Number.isFinite(finalLead)) {
        finalLeads.push(finalLead);
        finalMisses += finalLead < 0 ? 1 : 0;
      } else {
        unavailableFinals += 1;
      }
      segments.push({ ...segment, previewLead, finalLead });
    }
  }

  const observedMinutes = getObservedSpanMs(timelineList) / 60_000;
  return {
    name: policy.name,
    segmentCount: segments.length,
    segmentsPerMinute: round(segments.length / observedMinutes),
    medianDurationSec: round(median(segments.map((segment) => segment.durationSec))),
    p95DurationSec: round(
      percentile(
        segments.map((segment) => segment.durationSec),
        0.95,
      ),
    ),
    maxDurationSec: round(
      Math.max(...segments.map((segment) => segment.durationSec)),
    ),
    medianPreviewLeadMs: round(median(previewLeads)),
    p05PreviewLeadMs: round(percentile(previewLeads, 0.05)),
    previewDeadlineMisses: previewMisses,
    medianFinalLeadMs: round(median(finalLeads)),
    p05FinalLeadMs: round(percentile(finalLeads, 0.05)),
    finalDeadlineMisses: finalMisses,
    unavailableFinals,
    exampleSegments: segments.slice(0, 8).map((segment) => ({
      durationSec: round(segment.durationSec),
      text: segment.text,
      previewLeadMs: round(segment.previewLead),
      finalLeadMs: Number.isFinite(segment.finalLead)
        ? round(segment.finalLead)
        : null,
    })),
  };

  function getLeadMs(sourceStartSec, availableAtMs) {
    if (!Number.isFinite(availableAtMs)) {
      return null;
    }
    return sourceStartSec * 1_000 + bufferMs - availableAtMs - translationP95Ms;
  }
}

function getAvailabilityTimes(timeline) {
  const raw = Array(timeline.finalWords.length).fill(null);
  const hybrid = Array(timeline.finalWords.length).fill(null);
  let previousWords = [];
  let hybridCommittedEndSec = Number.NEGATIVE_INFINITY;

  for (const event of timeline.events) {
    const currentWords = getTranscriptWords(event);
    const proposedHybrid = getHybridStableCount({
      previousWords,
      currentWords,
      maskTokens: 1,
    });
    const rawEndSec = currentWords.at(-1)?.end ?? Number.NEGATIVE_INFINITY;
    const proposedHybridEndSec =
      currentWords[proposedHybrid - 1]?.end ?? Number.NEGATIVE_INFINITY;
    hybridCommittedEndSec = Math.max(
      hybridCommittedEndSec,
      proposedHybridEndSec,
    );

    fillAvailabilityByEndTime(
      raw,
      timeline.finalWords,
      rawEndSec,
      event.receivedAfterStreamMs,
    );
    fillAvailabilityByEndTime(
      hybrid,
      timeline.finalWords,
      hybridCommittedEndSec,
      event.receivedAfterStreamMs,
    );
    previousWords = currentWords;
  }

  return { raw, hybrid };
}

function evaluateStabilizationWaits(
  timelineList,
  { segmentation, waitsMs },
) {
  return waitsMs.map((waitMs) => {
    const characterErrorRates = [];
    const readinessLeads = [];
    let exactMatches = 0;
    let deadlineMisses = 0;
    let unavailable = 0;
    const examples = [];

    for (const timeline of timelineList) {
      const segments = segmentTimedWords(timeline.finalWords, segmentation);
      for (const segment of segments) {
        const event = timeline.events.find(
          (candidate) =>
            candidate.receivedAfterStreamMs >= segment.endSec * 1_000 + waitMs,
        );
        if (!event) {
          unavailable += 1;
          continue;
        }
        const candidateText = extractAlignedText(
          getTranscriptWords(event),
          timeline.finalWords,
          segment.startIndex,
          segment.endIndex,
        );
        const reference = normalizeForErrorRate(segment.text);
        const candidate = normalizeForErrorRate(candidateText);
        const distance = editDistance([...reference], [...candidate]);
        const errorRate = reference.length === 0 ? 0 : distance / reference.length;
        const leadMs =
          segment.startSec * 1_000 +
          bufferMs -
          event.receivedAfterStreamMs -
          translationP95Ms;

        characterErrorRates.push(errorRate);
        readinessLeads.push(leadMs);
        exactMatches += reference === candidate ? 1 : 0;
        deadlineMisses += leadMs < 0 ? 1 : 0;
        if (examples.length < 5) {
          examples.push({ reference, candidate, errorRate: round(errorRate, 3) });
        }
      }
    }

    return {
      waitMs,
      evaluatedSegments: characterErrorRates.length,
      unavailable,
      exactMatchRate: round(exactMatches / characterErrorRates.length, 3),
      medianCharacterErrorRate: round(median(characterErrorRates), 3),
      p95CharacterErrorRate: round(percentile(characterErrorRates, 0.95), 3),
      medianReadinessLeadMs: round(median(readinessLeads)),
      p05ReadinessLeadMs: round(percentile(readinessLeads, 0.05)),
      deadlineMisses,
      examples,
    };
  });
}

function extractAlignedText(currentWords, finalWords, startIndex, endIndex) {
  return extractAlignedTokenRange(
    finalWords,
    currentWords,
    startIndex,
    endIndex,
    (word) => word.text,
  )
    .map((word) => word.text)
    .join("");
}

function normalizeForErrorRate(text) {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitution =
        previous[rightIndex - 1] +
        (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
      current[rightIndex] = Math.min(
        previous[rightIndex] + 1,
        current[rightIndex - 1] + 1,
        substitution,
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function fillAvailabilityByEndTime(target, finalWords, availableEndSec, atMs) {
  for (let index = 0; index < finalWords.length; index += 1) {
    if (
      target[index] === null &&
      finalWords[index].end <= availableEndSec + 0.2
    ) {
      target[index] = atMs;
    }
  }
}

function findPreviewIndex(segment, previewSec) {
  const targetEnd = segment.startSec + previewSec;
  const localIndex = segment.words.findIndex((word) => word.end >= targetEnd);
  return localIndex === -1
    ? segment.endIndex
    : segment.startIndex + localIndex;
}

function getObservedSpanMs(timelineList) {
  return sum(
    timelineList.map((timeline) => {
      const first = timeline.events[0]?.receivedAfterStreamMs ?? 0;
      const last = timeline.events.at(-1)?.receivedAfterStreamMs ?? first;
      return Math.max(0, last - first);
    }),
  );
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
  if (!Number.isFinite(value)) {
    return null;
  }
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
