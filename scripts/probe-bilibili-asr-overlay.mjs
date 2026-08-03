import { mkdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { StepAudioStreamClient } from "../src/stepaudio-client.mjs";
import {
  shouldPassThroughTranslation,
  translateText,
} from "../src/stepfun-translator.mjs";
import {
  extractAlignedTokenRange,
  getLatestSpeechAnchorSec,
  getTranscriptWords,
  hasImplausibleWordTiming,
  mapAlignedBoundary,
} from "../src/caption-strategy.mjs";
import {
  getContentEndMs,
  getRecognitionAfterAudioMs,
} from "../src/sync-timeline.mjs";

const root = resolve(import.meta.dirname, "..");
const artifactsDir = resolve(root, "artifacts");
const delayMs = Number(process.env.BUFFER_DELAY_MS ?? 6_000);
const probeMs = Number(process.env.ASR_PROBE_MS ?? 45_000);
const enableTranslation =
  process.env.ENABLE_TRANSLATION === "1" || process.argv.includes("--translation");
const translationSource = process.env.TRANSLATION_SOURCE ?? "Chinese";
const translationTarget = process.env.TRANSLATION_TARGET ?? "English";
const translationModel = process.env.TRANSLATION_MODEL ?? "stepaudio-2.5-chat";
const translationIntervalMs = Number(process.env.TRANSLATION_INTERVAL_MS ?? 2_000);
const clauseStabilizationMs = Number(
  process.env.CLAUSE_STABILIZATION_MS ?? 600,
);
const clauseMinDurationSec = Number(
  process.env.CLAUSE_MIN_DURATION_SEC ?? 1.4,
);
const clauseMaxDurationSec = Number(
  process.env.CLAUSE_MAX_DURATION_SEC ?? 2.8,
);
const translationMode = process.argv.includes("--speculative")
  ? "speculative"
  : process.argv.includes("--windowed")
    ? "windowed"
    : process.argv.includes("--clause")
      ? "clause"
  : process.env.TRANSLATION_MODE ?? "stable";
if (!new Set(["stable", "speculative", "windowed", "clause"]).has(translationMode)) {
  throw new Error(
    "TRANSLATION_MODE must be stable, speculative, windowed, or clause",
  );
}
const browserPath =
  process.env.BROWSER_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const artifactStem = enableTranslation
  ? `bilibili-live-translation-${translationMode}-probe`
  : "bilibili-asr-overlay-probe";
const reportPath = resolve(artifactsDir, `${artifactStem}.json`);
const screenshotPath = resolve(artifactsDir, `${artifactStem}.png`);

await mkdir(artifactsDir, { recursive: true });
if (!process.env.STEPFUN_API_KEY) {
  throw new Error("STEPFUN_API_KEY is not set");
}

const room = await pickLiveRoom();
const asr = new StepAudioStreamClient({
  apiKey: process.env.STEPFUN_API_KEY,
  language: process.env.ASR_LANGUAGE ?? "zh",
  prompt: "请准确记录直播中的人声，忽略游戏音效、背景音乐和弹幕提示音。",
  silenceDurationMs: 650,
});
await asr.connect();

const browser = await chromium.launch({
  executablePath: browserPath,
  headless: process.env.PROBE_HEADLESS === "1",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--disable-blink-features=AutomationControlled",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--mute-audio",
  ],
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: "zh-CN",
});
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(error.message));

let firstPcmAt = null;
let pcmBytes = 0;
let pcmChunks = 0;
let peakRms = 0;
const audioSamples = [];
const speechStarts = new Map();
const speechStartTimesSec = [];
const asrEvents = [];
const overlayUpdateErrors = [];
const recognitionLagsMs = [];
const translationJobs = [];
const translationErrors = [];
const translationState = new Map();
const activeTranslationPromises = new Set();

await page.exposeBinding("__svtPushPcm", (_source, payload) => {
  if (!payload?.pcm) {
    return;
  }
  const chunk = Buffer.from(payload.pcm, "base64");
  if (firstPcmAt === null) {
    firstPcmAt = performance.now();
  }
  pcmBytes += chunk.length;
  pcmChunks += 1;
  peakRms = Math.max(peakRms, Number(payload.rms) || 0);
  if (audioSamples.length < 240) {
    audioSamples.push({
      captureMs: round(payload.captureMs),
      rms: round(payload.rms, 5),
      bytes: chunk.length,
    });
  }
  asr.sendPcm(chunk);
});

const unsubscribe = asr.onEvent((event) => {
  if (event.type === "input_audio_buffer.speech_started") {
    speechStarts.set(event.item_id, event.audio_start_ms);
    if (Number.isFinite(event.audio_start_ms)) {
      speechStartTimesSec.push(event.audio_start_ms / 1_000);
    }
  }

  const normalized = normalizeAsrEvent(event, speechStarts, firstPcmAt);
  if (!normalized) {
    return;
  }
  asrEvents.push(normalized);
  if (Number.isFinite(normalized.recognitionAfterAudioMs)) {
    recognitionLagsMs.push(normalized.recognitionAfterAudioMs);
  }
  void page
    .evaluate((payload) => window.__svtReceiveAsr?.(payload), normalized)
    .catch((error) => overlayUpdateErrors.push(error.message));
  if (enableTranslation) {
    maybeScheduleTranslation(normalized);
  }
});

let setup;
let pageState;
try {
  await page.goto(room.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("video")].some(
        (video) =>
          video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          video.videoWidth >= 640,
      ),
    undefined,
    { timeout: 45_000 },
  );

  setup = await page.evaluate(setupPageExperiment, {
    delayMs,
    enableTranslation,
    translationTarget,
  });
  await sleep(probeMs);
  while (activeTranslationPromises.size > 0) {
    await Promise.allSettled([...activeTranslationPromises]);
  }
  await sleep(500);
  pageState = await page.evaluate(() => window.__svtSnapshot?.());
  await page.screenshot({ path: screenshotPath, fullPage: false });
  await page.evaluate(() => window.__svtStop?.());
} finally {
  unsubscribe();
  await asr.close();
  await browser.close();
}

const deltas = asrEvents.filter((event) => event.kind === "delta");
const completed = asrEvents.filter((event) => event.kind === "completed");
const translationPromptTokens = sum(
  translationJobs.map((job) => job.usage?.prompt_tokens),
);
const translationCompletionTokens = sum(
  translationJobs.map((job) => job.usage?.completion_tokens),
);
const successfulTranslationJobs = translationJobs.filter((job) => job.translation);
const providerTranslationJobs = successfulTranslationJobs.filter(
  (job) => !job.passthrough,
);
const targetRequiresHan = /chinese|中文|简体/iu.test(translationTarget);
const targetScriptCompliantJobs = targetRequiresHan
  ? successfulTranslationJobs.filter((job) => /\p{Script=Han}/u.test(job.translation))
  : [];
const translationPricing =
  translationModel === "stepaudio-2.5-chat"
    ? { inputPerMillionRmb: 10, outputPerMillionRmb: 25 }
    : null;
const translationCostRmb = translationPricing
  ? (translationPromptTokens / 1_000_000) * translationPricing.inputPerMillionRmb +
    (translationCompletionTokens / 1_000_000) *
      translationPricing.outputPerMillionRmb
  : null;
const streamedAudioSec = pcmBytes / (16_000 * 2);
const report = {
  generatedAt: new Date().toISOString(),
  room,
  model: "stepaudio-2.5-asr-stream",
  targetDelayMs: delayMs,
  probeMs,
  setup,
  capture: {
    pcmChunks,
    pcmBytes,
    streamedAudioSec: round(pcmBytes / (16_000 * 2)),
    peakRms: round(peakRms, 5),
    nonSilentSamples: audioSamples.filter((sample) => sample.rms > 0.003).length,
    sampledChunks: audioSamples,
  },
  asr: {
    eventCount: asrEvents.length,
    deltaCount: deltas.length,
    completedCount: completed.length,
    transcript: completed.map((event) => event.text).join(" "),
    firstDeltaAfterStreamMs:
      deltas.length > 0 ? deltas[0].receivedAfterStreamMs : null,
    medianRecognitionAfterAudioMs: median(recognitionLagsMs),
    maxRecognitionAfterAudioMs:
      recognitionLagsMs.length > 0
        ? round(Math.max(...recognitionLagsMs))
        : null,
    errors: asrEvents.filter((event) => event.kind === "error"),
    events: asrEvents,
  },
  translation: {
    enabled: enableTranslation,
    model: translationModel,
    mode: translationMode,
    sourceLanguage: translationSource,
    targetLanguage: translationTarget,
    intervalMs: translationIntervalMs,
    stabilizationWaitMs:
      translationMode === "clause" ? clauseStabilizationMs : null,
    jobCount: translationJobs.length,
    successfulJobs: successfulTranslationJobs.length,
    providerJobs: providerTranslationJobs.length,
    passthroughJobs: successfulTranslationJobs.length - providerTranslationJobs.length,
    targetScriptCompliantJobs: targetRequiresHan
      ? targetScriptCompliantJobs.length
      : null,
    targetScriptComplianceRate:
      targetRequiresHan && successfulTranslationJobs.length > 0
        ? round(targetScriptCompliantJobs.length / successfulTranslationJobs.length)
        : null,
    medianFirstTokenMs: median(
      providerTranslationJobs.map((job) => job.firstTokenMs),
    ),
    p95FirstTokenMs: percentile(
      providerTranslationJobs.map((job) => job.firstTokenMs),
      0.95,
    ),
    medianTotalMs: median(providerTranslationJobs.map((job) => job.totalMs)),
    p95TotalMs: percentile(
      providerTranslationJobs.map((job) => job.totalMs),
      0.95,
    ),
    usage: {
      promptTokens: translationPromptTokens,
      completionTokens: translationCompletionTokens,
      totalTokens: translationPromptTokens + translationCompletionTokens,
      pricing: translationPricing,
      estimatedProbeCostRmb: round(translationCostRmb, 6),
      projectedCostPerHourRmb:
        translationCostRmb === null || streamedAudioSec <= 0
          ? null
          : round(translationCostRmb / (streamedAudioSec / 3_600)),
    },
    errors: translationErrors,
    jobs: translationJobs,
  },
  delayedPlayer: pageState,
  pageErrors,
  overlayUpdateErrors,
  summary: {
    capturedRealAudio: pcmBytes > 16000 * 2 && peakRms > 0.003,
    delayedAudioAndVideo:
      setup?.captureTracks?.audio === 1 &&
      setup?.captureTracks?.video === 1 &&
      Boolean(pageState?.delayedVideo?.width),
    receivedLiveTranscript: deltas.length > 0 || completed.length > 0,
    receivedLiveTranslation: translationJobs.some((job) => job.translation),
    translationJobs: translationJobs.length,
    targetScriptComplianceRate:
      targetRequiresHan && successfulTranslationJobs.length > 0
        ? round(targetScriptCompliantJobs.length / successfulTranslationJobs.length)
        : null,
    cuesDisplayed: pageState?.scheduler?.displayedCues ?? 0,
    missedCueDeadlines: pageState?.scheduler?.missedDeadlines ?? null,
    translationsDisplayed:
      pageState?.translationScheduler?.displayedTranslations ?? 0,
    missedTranslationDeadlines:
      pageState?.translationScheduler?.missedDeadlines ?? null,
    medianTranslationSchedulingLeadMs: median(
      pageState?.translationScheduler?.schedulingLeadMs ?? [],
    ),
    medianDisplayTimingErrorMs: median(
      pageState?.scheduler?.displayTimingErrorsMs ?? [],
    ),
    stableDelayMedianSec: median(
      (pageState?.samples ?? []).map((sample) => sample.wallClockLagSec),
    ),
    stableDelayRangeSec: range(
      (pageState?.samples ?? []).map((sample) => sample.wallClockLagSec),
    ),
    recorderErrors: pageState?.recorderErrors?.length ?? null,
    appendErrors: pageState?.appendErrors?.length ?? null,
    playbackRecoveries: pageState?.recoveryEvents?.length ?? null,
  },
};

await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report.summary, null, 2));

function maybeScheduleTranslation(event) {
  if (event.kind !== "delta" && event.kind !== "completed") {
    return;
  }
  const allWords = event.words ?? [];
  const state = getTranslationState(event.itemId);
  if (translationMode === "clause") {
    maybeScheduleClauseTranslations(event, state);
    return;
  }
  const lastWordEnd = allWords.at(-1)?.end;
  const windowedWords = Number.isFinite(lastWordEnd)
    ? allWords.filter((word) => word.end >= lastWordEnd - 2.8)
    : [];
  const text =
    translationMode === "windowed"
      ? windowedWords.map((word) => word.word).join("").trim()
      : translationMode === "speculative"
        ? `${event.text ?? ""}${event.stash ?? ""}`.trim()
        : event.text?.trim();
  if (!text || text.length < 2) {
    return;
  }
  const stableWords = (event.words ?? []).filter((word) => word.final);
  const alignedWords =
    translationMode === "windowed"
      ? windowedWords
      : translationMode === "speculative"
      ? event.words ?? []
      : stableWords.length > 0
      ? stableWords
      : event.kind === "completed"
        ? event.words ?? []
        : [];
  if (alignedWords.length === 0) {
    return;
  }

  const growth = text.length - state.lastSubmittedText.length;
  const endsPhrase = /[，。！？；,.!?;:]$/.test(text);
  const sinceLastSubmissionMs = performance.now() - state.lastSubmittedAt;
  const shouldSkipStable =
    translationMode === "stable" &&
    state.lastSubmittedText &&
    growth < 6 &&
    !endsPhrase &&
    event.kind !== "completed";
  const shouldSkipFastMode =
    translationMode !== "stable" &&
    state.lastSubmittedText &&
    sinceLastSubmissionMs < translationIntervalMs;
  if (text === state.lastSubmittedText || shouldSkipStable || shouldSkipFastMode) {
    return;
  }

  state.pending = {
    itemId: event.itemId,
    sourceText: text,
    sourceStartSec: alignedWords[0].start,
    sourceEndSec: alignedWords.at(-1).end,
    asrKind: event.kind,
    mode: translationMode,
  };
  if (!state.inFlight) {
    startTranslation(state);
  }
}

function startTranslation(state) {
  const request =
    translationMode === "clause" ? state.queue.shift() : state.pending;
  if (!request) {
    return;
  }
  state.pending = null;
  state.inFlight = true;
  state.lastSubmittedText = request.sourceText;
  state.lastSubmittedAt = performance.now();
  state.version += 1;
  const version = state.version;
  const jobId = `${request.itemId}:${version}`;

  const resultPromise = shouldPassThroughTranslation(
    request.sourceText,
    translationTarget,
  )
    ? Promise.resolve({
        model: "passthrough",
        sourceLanguage: translationSource,
        targetLanguage: translationTarget,
        sourceText: request.sourceText,
        translation: request.sourceText,
        responseHeadersMs: 0,
        firstTokenMs: 0,
        totalMs: 0,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        passthrough: true,
      })
    : translateText({
        apiKey: process.env.STEPFUN_API_KEY,
        text: request.sourceText,
        sourceLanguage: translationSource,
        targetLanguage: translationTarget,
        model: translationModel,
        onDelta:
          translationMode === "clause"
            ? undefined
            : ({ translation }) => {
                void page
                  .evaluate(
                    (payload) => window.__svtReceiveTranslation?.(payload),
                    {
                      ...request,
                      jobId,
                      version,
                      translation,
                      completed: false,
                    },
                  )
                  .catch((error) => overlayUpdateErrors.push(error.message));
              },
      });
  const promise = resultPromise
    .then((result) => {
      const job = { ...request, jobId, version, ...result };
      translationJobs.push(job);
      return page.evaluate(
        (payload) => window.__svtReceiveTranslation?.(payload),
        {
          ...request,
          jobId,
          version,
          translation: result.translation,
          completed: true,
          firstTokenMs: result.firstTokenMs,
          totalMs: result.totalMs,
        },
      );
    })
    .catch((error) => {
      translationErrors.push({ jobId, sourceText: request.sourceText, error: error.message });
    })
    .finally(() => {
      state.inFlight = false;
      activeTranslationPromises.delete(promise);
      if (translationMode === "clause" && state.queue.length > 0) {
        startTranslation(state);
      } else if (
        state.pending &&
        state.pending.sourceText !== state.lastSubmittedText
      ) {
        startTranslation(state);
      }
    });
  activeTranslationPromises.add(promise);
}

function getTranslationState(itemId) {
  let state = translationState.get(itemId);
  if (!state) {
    state = {
      itemId,
      inFlight: false,
      lastSubmittedText: "",
      pending: null,
      queue: [],
      clauses: [],
      basisWords: [],
      processedIndex: 0,
      lastDetectedEndSec: null,
      speechAnchorSec: null,
      version: 0,
      lastSubmittedAt: -Infinity,
    };
    translationState.set(itemId, state);
  }
  return state;
}

function maybeScheduleClauseTranslations(event, state) {
  if (
    event.kind !== "completed" &&
    hasImplausibleWordTiming(event.words ?? [])
  ) {
    return;
  }
  const currentWords = getTranscriptWords(event);
  if (currentWords.length === 0) {
    return;
  }
  const eventEndSec = currentWords.at(-1).end;
  const speechAnchorSec = getLatestSpeechAnchorSec(
    speechStartTimesSec,
    eventEndSec,
  );
  const anchorAdvanced =
    Number.isFinite(speechAnchorSec) &&
    (!Number.isFinite(state.speechAnchorSec) ||
      speechAnchorSec > state.speechAnchorSec + 0.1);
  let boundaryToMap = state.processedIndex;
  if (anchorAdvanced) {
    const unqueuedStartIndexes = state.clauses
      .filter((clause) => !clause.queued)
      .map((clause) => clause.startIndex);
    if (unqueuedStartIndexes.length > 0) {
      boundaryToMap = Math.min(...unqueuedStartIndexes);
    }
  }
  let startIndex = mapAlignedBoundary(
    state.basisWords,
    currentWords,
    boundaryToMap,
    (word) => word.text,
  );
  if (anchorAdvanced) {
    state.clauses = [];
    state.speechAnchorSec = speechAnchorSec;
    state.lastDetectedEndSec = Number.isFinite(state.lastDetectedEndSec)
      ? Math.max(state.lastDetectedEndSec, speechAnchorSec)
      : speechAnchorSec;
  }
  let processedIndex = startIndex;
  while (startIndex >= 0 && startIndex < currentWords.length) {
    const observedStartSec = currentWords[startIndex].start;
    const startSec = Number.isFinite(state.lastDetectedEndSec)
      ? Math.max(
          observedStartSec,
          state.lastDetectedEndSec,
          speechAnchorSec ?? -Infinity,
        )
      : Math.max(observedStartSec, speechAnchorSec ?? -Infinity);
    let boundaryIndex = -1;
    for (let index = startIndex; index < currentWords.length; index += 1) {
      const word = currentWords[index];
      const durationSec = word.end - startSec;
      const hardBoundary = /[.!?。！？]$/u.test(word.text);
      const softBoundary = /[,;:，；：、]$/u.test(word.text);
      const stableBoundary = word.final || event.kind === "completed";
      if (
        ((hardBoundary || softBoundary) &&
          durationSec >= clauseMinDurationSec) ||
        (hardBoundary && stableBoundary && durationSec >= 0.6) ||
        durationSec >= clauseMaxDurationSec
      ) {
        boundaryIndex = index;
        break;
      }
    }
    if (boundaryIndex === -1) {
      break;
    }

    const endSec = Math.max(currentWords[boundaryIndex].end, startSec + 0.05);
    state.clauses.push({
      basisWords: currentWords,
      startIndex,
      endIndex: boundaryIndex,
      sourceStartSec: startSec,
      sourceEndSec: endSec,
      readyAfterSec: endSec + clauseStabilizationMs / 1_000,
      queued: false,
    });
    state.lastDetectedEndSec = endSec;
    processedIndex = boundaryIndex + 1;
    startIndex = boundaryIndex + 1;
  }

  if (event.kind === "completed" && startIndex >= 0 && startIndex < currentWords.length) {
    const tailStart = Number.isFinite(state.lastDetectedEndSec)
      ? Math.max(currentWords[startIndex].start, state.lastDetectedEndSec)
      : currentWords[startIndex].start;
    const tailEnd = Math.max(currentWords.at(-1).end, tailStart + 0.05);
    state.clauses.push({
      basisWords: currentWords,
      startIndex,
      endIndex: currentWords.length - 1,
      sourceStartSec: tailStart,
      sourceEndSec: tailEnd,
      readyAfterSec: tailEnd,
      queued: false,
    });
    state.lastDetectedEndSec = tailEnd;
    processedIndex = currentWords.length;
  }

  state.basisWords = currentWords;
  state.processedIndex = processedIndex;

  const observedEndSec = currentWords.at(-1).end;
  for (const clause of state.clauses) {
    if (
      clause.queued ||
      (event.kind !== "completed" && observedEndSec < clause.readyAfterSec)
    ) {
      continue;
    }
    const revisedWords = extractAlignedTokenRange(
      clause.basisWords,
      currentWords,
      clause.startIndex,
      clause.endIndex,
      (word) => word.text,
    );
    const sourceText = revisedWords.map((word) => word.text).join("").trim();
    if (sourceText.length < 2) {
      continue;
    }
    clause.queued = true;
    state.queue.push({
      itemId: event.itemId,
      sourceText,
      sourceStartSec: clause.sourceStartSec,
      sourceEndSec: clause.sourceEndSec,
      asrKind: event.kind,
      mode: translationMode,
      stabilizationWaitMs: clauseStabilizationMs,
    });
  }

  if (!state.inFlight && state.queue.length > 0) {
    startTranslation(state);
  }
}

async function pickLiveRoom() {
  const preferredRoomId = process.env.BILIBILI_ROOM_ID;
  if (preferredRoomId) {
    const response = await fetch(
      `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(preferredRoomId)}`,
      { headers: { "User-Agent": "Mozilla/5.0" } },
    );
    const payload = await response.json();
    if (payload.data?.live_status !== 1) {
      throw new Error(`Bilibili room ${preferredRoomId} is not live`);
    }
    return {
      roomId: payload.data.room_id,
      title: payload.data.title,
      streamer: String(payload.data.uid),
      area: `${payload.data.parent_area_name}/${payload.data.area_name}`,
      url: `https://live.bilibili.com/${payload.data.room_id}`,
    };
  }
  const response = await fetch(
    "https://api.live.bilibili.com/xlive/web-interface/v1/index/getList?platform=web&page=1",
    { headers: { "User-Agent": "Mozilla/5.0" } },
  );
  const payload = await response.json();
  const rooms = payload.data.room_list.flatMap((module) => module.list ?? []);
  const preferredParents = new Set(["知识", "虚拟主播", "娱乐", "单机游戏"]);
  const selected = rooms
    .filter((candidate) => candidate.broadcast_type === 0 && candidate.roomid)
    .sort((left, right) => {
      const preferredDelta =
        Number(preferredParents.has(right.area_v2_parent_name)) -
        Number(preferredParents.has(left.area_v2_parent_name));
      return preferredDelta || (right.online ?? 0) - (left.online ?? 0);
    })[0];
  if (!selected) {
    throw new Error("No active Bilibili video room was found");
  }
  return {
    roomId: selected.roomid,
    title: selected.title,
    streamer: selected.uname,
    area: `${selected.area_v2_parent_name}/${selected.area_v2_name}`,
    url: `https://live.bilibili.com/${selected.roomid}`,
  };
}

function normalizeAsrEvent(event, speechStartsByItem, streamStartedAt) {
  const common = {
    type: event.type,
    itemId: event.item_id ?? null,
    serverTimestamp: event.meta?.timestamp ?? null,
    receivedAfterStreamMs:
      streamStartedAt === null ? null : round(event._receivedAt - streamStartedAt),
  };

  if (event.type === "input_audio_buffer.speech_started") {
    return {
      ...common,
      kind: "speech_started",
      audioStartMs: event.audio_start_ms,
    };
  }
  if (event.type === "input_audio_buffer.speech_stopped") {
    return {
      ...common,
      kind: "speech_stopped",
      audioStartMs: event.audio_start_ms,
    };
  }
  if (event.type === "conversation.item.input_audio_transcription.delta") {
    return transcriptEvent("delta", event, common, speechStartsByItem);
  }
  if (event.type === "conversation.item.input_audio_transcription.completed") {
    return transcriptEvent("completed", event, common, speechStartsByItem);
  }
  if (event.type === "error") {
    return { ...common, kind: "error", error: event.error ?? event };
  }
  return null;
}

function transcriptEvent(kind, event, common, speechStartsByItem) {
  const words = (event.words ?? []).map(({ word, start, end, final }) => ({
    word,
    start,
    end,
    final,
  }));
  const normalized = {
    ...common,
    kind,
    audioStartMs: speechStartsByItem.get(event.item_id) ?? null,
    text: kind === "completed" ? event.transcript : event.text,
    stash: event.stash ?? "",
    words,
  };
  // StepAudio's live word timestamps are aligned to the session input clock.
  normalized.contentEndMs = round(getContentEndMs(normalized));
  normalized.recognitionAfterAudioMs = round(
    getRecognitionAfterAudioMs(normalized),
  );
  return normalized;
}

async function setupPageExperiment({
  delayMs: targetDelayMs,
  enableTranslation: shouldTranslate,
  translationTarget: targetLanguage,
}) {
  const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  const largestVideo = () =>
    [...document.querySelectorAll("video")]
      .filter((video) => video.videoWidth >= 640)
      .sort(
        (left, right) =>
          right.getBoundingClientRect().width * right.getBoundingClientRect().height -
          left.getBoundingClientRect().width * left.getBoundingClientRect().height,
      )[0];
  const source = largestVideo();
  if (!source || typeof source.captureStream !== "function") {
    throw new Error("Bilibili's active player does not expose captureStream()");
  }

  const previousSourceState = { muted: source.muted, volume: source.volume };
  source.muted = false;
  source.volume = 1;
  await source.play();
  const captured = source.captureStream();
  if (captured.getAudioTracks().length === 0 || captured.getVideoTracks().length === 0) {
    throw new Error("captureStream() did not expose both audio and video tracks");
  }

  const wrapper = document.createElement("div");
  wrapper.id = "svt-experiment";
  wrapper.style.cssText = [
    "position:fixed",
    "z-index:2147483646",
    "right:16px",
    "bottom:16px",
    "width:min(760px,58vw)",
    "aspect-ratio:16/9",
    "background:#000",
    "border:2px solid #16a34a",
    "box-shadow:0 12px 40px rgba(0,0,0,.48)",
    "overflow:hidden",
  ].join(";");

  const delayed = document.createElement("video");
  delayed.id = "svt-delayed-player";
  delayed.autoplay = true;
  delayed.playsInline = true;
  delayed.muted = true;
  delayed.style.cssText = "width:100%;height:100%;object-fit:contain;background:#000";
  wrapper.append(delayed);

  const badge = document.createElement("div");
  badge.textContent = `A/V 延迟 ${Math.round(targetDelayMs / 100) / 10}s${
    shouldTranslate ? ` · ${targetLanguage}` : ""
  } · 实验静音`;
  badge.style.cssText = [
    "position:absolute",
    "top:10px",
    "right:10px",
    "padding:6px 9px",
    "font:600 13px system-ui",
    "color:#fff",
    "background:rgba(21,128,61,.92)",
    "border-radius:4px",
  ].join(";");
  wrapper.append(badge);

  const caption = document.createElement("div");
  caption.id = "svt-caption";
  caption.style.cssText = [
    "position:absolute",
    "left:5%",
    "right:5%",
    "bottom:7%",
    "padding:6px 10px",
    "text-align:center",
    "text-shadow:0 2px 4px #000,0 0 2px #000",
    "background:rgba(0,0,0,.56)",
    "border-radius:4px",
  ].join(";");
  const sourceCaption = document.createElement("div");
  sourceCaption.textContent = "等待实时语音...";
  sourceCaption.style.cssText = "font:700 21px/1.35 system-ui;color:#fff";
  caption.append(sourceCaption);
  const translationCaption = document.createElement("div");
  translationCaption.textContent = shouldTranslate ? "Waiting for translation..." : "";
  translationCaption.style.cssText = [
    "margin-top:3px",
    "font:650 18px/1.32 system-ui",
    "color:#fde68a",
    shouldTranslate ? "display:block" : "display:none",
  ].join(";");
  caption.append(translationCaption);
  wrapper.append(caption);
  document.body.append(wrapper);

  const supportedMimeTypes = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  const mimeType = supportedMimeTypes.find(
    (type) => MediaRecorder.isTypeSupported(type) && MediaSource.isTypeSupported(type),
  );
  if (!mimeType) {
    throw new Error("No shared MediaRecorder/MediaSource WebM codec is available");
  }

  const mediaSource = new MediaSource();
  delayed.src = URL.createObjectURL(mediaSource);
  await new Promise((resolvePromise, rejectPromise) => {
    mediaSource.addEventListener("sourceopen", resolvePromise, { once: true });
    mediaSource.addEventListener(
      "error",
      () => rejectPromise(new Error("MediaSource failed to open")),
      { once: true },
    );
  });
  const sourceBuffer = mediaSource.addSourceBuffer(mimeType);
  sourceBuffer.mode = "sequence";
  const chunks = [];
  const appendErrors = [];
  const recorderErrors = [];
  let appendStarted = false;
  let appending = false;
  let chunkCount = 0;
  let appendedCount = 0;
  let recordedBytes = 0;
  const pump = async () => {
    if (!appendStarted || appending || sourceBuffer.updating || chunks.length === 0) {
      return;
    }
    appending = true;
    const chunk = chunks.shift();
    try {
      sourceBuffer.appendBuffer(await chunk.arrayBuffer());
    } catch (error) {
      appending = false;
      appendErrors.push(error instanceof Error ? error.message : String(error));
    }
  };
  sourceBuffer.addEventListener("updateend", () => {
    appendedCount += 1;
    appending = false;
    void pump();
  });
  sourceBuffer.addEventListener("error", () => appendErrors.push("SourceBuffer error"));

  const recorder = new MediaRecorder(captured, {
    mimeType,
    videoBitsPerSecond: 2_500_000,
    audioBitsPerSecond: 96_000,
  });
  recorder.addEventListener("error", (event) => {
    recorderErrors.push(event.error?.message ?? "MediaRecorder error");
  });
  recorder.addEventListener("dataavailable", (event) => {
    if (!event.data || event.data.size === 0) {
      return;
    }
    chunkCount += 1;
    recordedBytes += event.data.size;
    chunks.push(event.data);
    void pump();
  });

  const audioContext = new AudioContext();
  const audioSource = audioContext.createMediaStreamSource(
    new MediaStream(captured.getAudioTracks()),
  );
  const processor = audioContext.createScriptProcessor(4096, 2, 1);
  const silence = audioContext.createGain();
  silence.gain.value = 0;
  let captureStartedAt = performance.now();
  let bindingErrors = 0;
  processor.onaudioprocess = (event) => {
    const channels = event.inputBuffer.numberOfChannels;
    const length = event.inputBuffer.length;
    const mono = new Float32Array(length);
    for (let channel = 0; channel < channels; channel += 1) {
      const input = event.inputBuffer.getChannelData(channel);
      for (let index = 0; index < length; index += 1) {
        mono[index] += input[index] / channels;
      }
    }
    const downsampled = downsample(mono, audioContext.sampleRate, 16_000);
    const pcm = new Int16Array(downsampled.length);
    let squareSum = 0;
    for (let index = 0; index < downsampled.length; index += 1) {
      const sample = Math.max(-1, Math.min(1, downsampled[index]));
      squareSum += sample * sample;
      pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
    const bytes = new Uint8Array(pcm.buffer);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    window
      .__svtPushPcm({
        pcm: btoa(binary),
        captureMs: performance.now() - captureStartedAt,
        rms: Math.sqrt(squareSum / Math.max(1, downsampled.length)),
      })
      .catch(() => {
        bindingErrors += 1;
      });
  };
  audioSource.connect(processor);
  processor.connect(silence);
  silence.connect(audioContext.destination);
  await audioContext.resume();

  const speechStarts = new Map();
  const cues = new Map();
  const schedulerEvents = [];
  const displayTimingErrorsMs = [];
  const samples = [];
  let displayedCues = 0;
  let missedDeadlines = 0;
  let lastRenderedText = "";
  const translationCues = new Map();
  const translationJobIds = new Set();
  const translationSchedulerEvents = [];
  const translationSchedulingLeadMs = [];
  const translationDisplayTimingErrorsMs = [];
  let displayedTranslations = 0;
  let missedTranslationDeadlines = 0;
  let lastRenderedTranslation = "";

  window.__svtReceiveAsr = (event) => {
    if (event.kind === "speech_started") {
      speechStarts.set(event.itemId, event.audioStartMs);
      return;
    }
    if (event.kind !== "delta" && event.kind !== "completed") {
      return;
    }
    const audioStartMs = event.audioStartMs ?? speechStarts.get(event.itemId);
    const firstWordStart = event.words?.[0]?.start;
    const targetMediaTime = Number.isFinite(firstWordStart)
      ? firstWordStart
      : Number.isFinite(audioStartMs)
        ? audioStartMs / 1_000
        : null;
    if (!Number.isFinite(targetMediaTime)) {
      return;
    }
    const existing = cues.get(event.itemId);
    const arrivedMediaTime = delayed.currentTime;
    if (!existing && arrivedMediaTime > targetMediaTime + 0.15) {
      missedDeadlines += 1;
    }
    cues.set(event.itemId, {
      ...(existing ?? {}),
      itemId: event.itemId,
      audioStartMs,
      targetMediaTime,
      text: event.text || existing?.text || "",
      stash: event.stash || "",
      words: event.words?.length ? event.words : existing?.words ?? [],
      completed: event.kind === "completed" || existing?.completed,
      firstRendered: existing?.firstRendered ?? false,
    });
    schedulerEvents.push({
      kind: event.kind,
      itemId: event.itemId,
      targetMediaTime,
      arrivedMediaTime,
      schedulingLeadMs: Math.round((targetMediaTime - arrivedMediaTime) * 1_000),
    });
  };

  window.__svtReceiveTranslation = (event) => {
    if (!event.translation || !Number.isFinite(event.sourceStartSec)) {
      return;
    }
    const existing = translationCues.get(event.jobId);
    const arrivedMediaTime = delayed.currentTime;
    const firstForJob = !translationJobIds.has(event.jobId);
    if (firstForJob) {
      translationJobIds.add(event.jobId);
      const schedulingLead = Math.round(
        (event.sourceStartSec - arrivedMediaTime) * 1_000,
      );
      if (!existing && arrivedMediaTime > event.sourceStartSec + 0.15) {
        missedTranslationDeadlines += 1;
      }
      if (!existing) {
        translationSchedulingLeadMs.push(schedulingLead);
      }
      translationSchedulerEvents.push({
        kind: "arrived",
        jobId: event.jobId,
        itemId: event.itemId,
        sourceStartSec: event.sourceStartSec,
        sourceEndSec: event.sourceEndSec,
        arrivedMediaTime,
        schedulingLeadMs: schedulingLead,
      });
    }
    translationCues.set(event.jobId, {
      ...(existing ?? {}),
      itemId: event.itemId,
      jobId: event.jobId,
      version: event.version,
      sourceStartSec: event.sourceStartSec,
      sourceEndSec: event.sourceEndSec,
      translation: event.translation,
      completed: event.completed,
      firstRendered: existing?.firstRendered ?? false,
    });
  };

  const render = () => {
    const mediaTime = delayed.currentTime;
    const ordered = [...cues.values()].sort(
      (left, right) => left.targetMediaTime - right.targetMediaTime,
    );
    const active = ordered
      .filter((cue) => cue.targetMediaTime <= mediaTime + 0.15)
      .at(-1);
    if (active) {
      const visibleWords = active.words.filter(
        (word) => word.start <= mediaTime + 0.15,
      );
      const renderedText =
        visibleWords.length > 0
          ? visibleWords
              .slice(-28)
              .map((word) => word.word)
              .join("")
          : `${active.text}${active.stash}`.slice(-56);
      if (renderedText && renderedText !== lastRenderedText) {
        sourceCaption.textContent = renderedText;
        lastRenderedText = renderedText;
      }
      if (!active.firstRendered && renderedText) {
        active.firstRendered = true;
        displayedCues += 1;
        const timingErrorMs = Math.round(
          (mediaTime - active.targetMediaTime) * 1_000,
        );
        displayTimingErrorsMs.push(timingErrorMs);
        schedulerEvents.push({
          kind: "displayed",
          itemId: active.itemId,
          targetMediaTime: active.targetMediaTime,
          displayedMediaTime: mediaTime,
          timingErrorMs,
        });
      }
    }
    if (shouldTranslate) {
      const activeTranslation = [...translationCues.values()]
        .filter((cue) => cue.sourceStartSec <= mediaTime + 0.15)
        .sort((left, right) => left.sourceStartSec - right.sourceStartSec)
        .at(-1);
      if (
        activeTranslation?.translation &&
        activeTranslation.translation !== lastRenderedTranslation
      ) {
        translationCaption.textContent = activeTranslation.translation;
        lastRenderedTranslation = activeTranslation.translation;
      }
      if (
        activeTranslation &&
        !activeTranslation.firstRendered &&
        activeTranslation.translation
      ) {
        activeTranslation.firstRendered = true;
        displayedTranslations += 1;
        const timingErrorMs = Math.round(
          (mediaTime - activeTranslation.sourceStartSec) * 1_000,
        );
        translationDisplayTimingErrorsMs.push(timingErrorMs);
        translationSchedulerEvents.push({
          kind: "displayed",
          jobId: activeTranslation.jobId,
          itemId: activeTranslation.itemId,
          sourceStartSec: activeTranslation.sourceStartSec,
          displayedMediaTime: mediaTime,
          timingErrorMs,
        });
      }
    }
    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);

  recorder.start(250);
  await sleep(targetDelayMs);
  appendStarted = true;
  await pump();
  const playbackDeadline = performance.now() + 8_000;
  while (delayed.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    if (performance.now() > playbackDeadline) {
      throw new Error("Delayed player did not receive a playable frame");
    }
    await sleep(100);
  }
  await delayed.play();

  const recoveryEvents = [];
  let lastDelayedTime = delayed.currentTime;
  let lastProgressAt = performance.now();
  const sampleTimer = setInterval(() => {
    const captureElapsedSec = (performance.now() - captureStartedAt) / 1_000;
    if (delayed.currentTime > lastDelayedTime + 0.03) {
      lastDelayedTime = delayed.currentTime;
      lastProgressAt = performance.now();
    }
    const bufferedEnd =
      delayed.buffered.length > 0
        ? delayed.buffered.end(delayed.buffered.length - 1)
        : null;
    const stalledForMs = performance.now() - lastProgressAt;
    if (
      stalledForMs > 1_500 &&
      bufferedEnd !== null &&
      bufferedEnd - delayed.currentTime > 1
    ) {
      const before = delayed.currentTime;
      const expected = Math.max(0, captureElapsedSec - targetDelayMs / 1_000);
      const target = Math.min(
        Math.max(before + 0.5, expected),
        bufferedEnd - 0.25,
      );
      delayed.currentTime = target;
      void delayed.play();
      recoveryEvents.push({
        before,
        target,
        bufferedEnd,
        stalledForMs: Math.round(stalledForMs),
      });
      lastDelayedTime = target;
      lastProgressAt = performance.now();
    }
    samples.push({
      captureElapsedSec,
      delayedCurrentTime: delayed.currentTime,
      wallClockLagSec: captureElapsedSec - delayed.currentTime,
      delayedReadyState: delayed.readyState,
      bufferedEnd,
      stalledForMs: Math.round(stalledForMs),
    });
  }, 500);

  window.__svtSnapshot = () => ({
    mimeType,
    delayedVideo: {
      width: delayed.videoWidth,
      height: delayed.videoHeight,
      readyState: delayed.readyState,
      currentTime: delayed.currentTime,
    },
    captureTracks: {
      audio: captured.getAudioTracks().length,
      video: captured.getVideoTracks().length,
    },
    recorder: { chunkCount, appendedCount, pendingChunks: chunks.length, recordedBytes },
    recorderErrors,
    appendErrors,
    recoveryEvents,
    bindingErrors,
    scheduler: {
      displayedCues,
      missedDeadlines,
      displayTimingErrorsMs,
      events: schedulerEvents,
      lastRenderedText,
    },
    translationScheduler: {
      displayedTranslations,
      missedDeadlines: missedTranslationDeadlines,
      schedulingLeadMs: translationSchedulingLeadMs,
      displayTimingErrorsMs: translationDisplayTimingErrorsMs,
      events: translationSchedulerEvents,
      lastRenderedTranslation,
    },
    samples,
  });
  window.__svtStop = () => {
    clearInterval(sampleTimer);
    processor.disconnect();
    audioSource.disconnect();
    silence.disconnect();
    void audioContext.close();
    if (recorder.state !== "inactive") {
      recorder.stop();
    }
    captured.getTracks().forEach((track) => track.stop());
    source.muted = previousSourceState.muted;
    source.volume = previousSourceState.volume;
    wrapper.remove();
    delete window.__svtReceiveAsr;
    delete window.__svtReceiveTranslation;
    delete window.__svtSnapshot;
    delete window.__svtStop;
  };

  return {
    mimeType,
    sourceVideo: { width: source.videoWidth, height: source.videoHeight },
    captureTracks: {
      audio: captured.getAudioTracks().length,
      video: captured.getVideoTracks().length,
    },
    audioContextSampleRate: audioContext.sampleRate,
    translationEnabled: shouldTranslate,
    delayedVideo: { width: delayed.videoWidth, height: delayed.videoHeight },
  };

  function downsample(input, inputRate, outputRate) {
    if (inputRate === outputRate) {
      return input;
    }
    const ratio = inputRate / outputRate;
    const outputLength = Math.round(input.length / ratio);
    const output = new Float32Array(outputLength);
    for (let index = 0; index < outputLength; index += 1) {
      const start = Math.floor(index * ratio);
      const end = Math.min(input.length, Math.floor((index + 1) * ratio));
      let sum = 0;
      for (let sourceIndex = start; sourceIndex < end; sourceIndex += 1) {
        sum += input[sourceIndex];
      }
      output[index] = sum / Math.max(1, end - start);
    }
    return output;
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function median(values) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (clean.length === 0) {
    return null;
  }
  const middle = Math.floor(clean.length / 2);
  return round(
    clean.length % 2 === 0
      ? (clean[middle - 1] + clean[middle]) / 2
      : clean[middle],
  );
}

function percentile(values, quantile) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (clean.length === 0) {
    return null;
  }
  const index = Math.ceil(quantile * clean.length) - 1;
  return round(clean[Math.max(0, index)]);
}

function sum(values) {
  return values.filter(Number.isFinite).reduce((total, value) => total + value, 0);
}

function range(values) {
  const clean = values.filter(Number.isFinite);
  return clean.length === 0 ? null : round(Math.max(...clean) - Math.min(...clean));
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) {
    return null;
  }
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
