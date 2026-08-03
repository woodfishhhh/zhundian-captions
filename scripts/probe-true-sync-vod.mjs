import { spawn } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import {
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { StepAudioStreamClient } from "../src/stepaudio-client.mjs";
import { translateText } from "../src/stepfun-translator.mjs";
import { getRevisionMetrics } from "../src/caption-strategy.mjs";
import { ClauseStabilizer } from "../src/clause-stabilizer.mjs";
import { PhraseAgreementStabilizer } from "../src/phrase-agreement-stabilizer.mjs";
import { PcmVadClock } from "../src/pcm-vad-clock.mjs";

const root = resolve(import.meta.dirname, "..");
const workDir = resolve(root, "work", "true-sync-vod");
const artifactsDir = resolve(root, "artifacts");
const htmlPath = resolve(root, "fixtures", "true-sync-vod.html");
const fixtureAudioPath = resolve(workDir, "fixture.wav");
const fixturePcmPath = resolve(workDir, "fixture.pcm");
const fixtureVideoPath = resolve(workDir, "fixture-no-subtitles.mp4");
const fixtureManifestPath = resolve(workDir, "fixture-manifest.json");
const reportPath = resolve(artifactsDir, "true-sync-vod-probe.json");
const screenshotPath = resolve(artifactsDir, "true-sync-vod-probe.png");

const targetDelaySec = Number(process.env.VOD_TARGET_DELAY_SEC ?? 5.5);
const minDelaySec = Number(process.env.VOD_MIN_DELAY_SEC ?? 3);
const captionGuardSec = Number(process.env.VOD_CAPTION_GUARD_SEC ?? 0.35);
const playbackTimeoutSec = Number(
  process.env.VOD_PLAYBACK_TIMEOUT_SEC ?? 122.8,
);
const cueMode = process.env.VOD_CUE_MODE ?? "agreement";
if (!new Set(["agreement", "clause", "final"]).has(cueMode)) {
  throw new Error("VOD_CUE_MODE must be agreement, clause, or final");
}
const chunkDurationMs = 100;
const bytesPerSecond = 16_000 * 2;
const browserPath =
  process.env.BROWSER_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const phrases = [
  "Welcome to the true sync subtitle experiment.",
  "The audio pipeline stays ahead while the visible video waits.",
  "Each stable English phrase is translated before its playback deadline.",
  "Pause, seek, speed changes, and reconnects still follow the media clock.",
];
const translationContext =
  "Technical narration about a video player and synchronized captions. In this context, seek means moving or scrubbing the playback position, not searching.";

if (!process.env.STEPFUN_API_KEY) {
  throw new Error("STEPFUN_API_KEY is not set");
}

await mkdir(workDir, { recursive: true });
await mkdir(artifactsDir, { recursive: true });
const fixtureManifest = await prepareFixture();
const pcm = await readFile(fixturePcmPath);
const fixture = addAcousticOnsets(fixtureManifest, pcm);
const server = await startFixtureServer();
const asrSessions = [];
const asrEvents = [];
const cueJobs = [];
const translationErrors = [];
const activeCuePromises = new Set();
const partialTimelines = new Map();
const cueIds = new Set();
const connectionEvents = [];
const pageErrors = [];
const localSpeechStartTimesSec = [];
const localVadEvents = [];
const providerSpeechStartTimesSec = [];
const confirmedSpeechStartTimesSec = [];
const confirmedSpeechAnchors = [];
const confirmedProviderStarts = new Set();
const activePageSignals = new Set();
const pcmVadClock = new PcmVadClock();
const clauseStabilizer = new ClauseStabilizer({
  stabilizationMs: 600,
  minDurationSec: 1.4,
  maxDurationSec: 2.8,
});
const phraseAgreementStabilizer = new PhraseAgreementStabilizer({
  agreementMs: 600,
  minWords: 3,
});
let page;
let browser;
let audioFrontierSec = 0;
let streamEnded = false;
let screenshotTaken = false;
let playbackStart = null;

try {
  browser = await chromium.launch({
    executablePath: browserPath,
    headless: process.env.PROBE_HEADLESS !== "0",
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => {
      const video = document.querySelector("video");
      return video?.readyState >= HTMLMediaElement.HAVE_METADATA;
    },
    undefined,
    { timeout: 20_000 },
  );
  const pageSetup = await page.evaluate(
    (config) => window.__svtConfigure(config),
    { targetDelaySec, minDelaySec, captionGuardSec },
  );

  const streamPromise = streamAheadAudio(pcm, fixture);
  await waitUntil(
    () =>
      audioFrontierSec >= targetDelaySec &&
      cueJobs.some((job) => job.translation && job.sourceStartSec < 2),
    15_000,
    "The first stable translated cue was not ready inside the startup window",
  );
  playbackStart = await page.evaluate(() => window.__svtStart());

  const screenshotPromise = waitUntil(
    async () => {
      const snapshot = await page.evaluate(() => window.__svtSnapshot());
      if (snapshot.displays.length === 0) {
        return false;
      }
      await page.screenshot({ path: screenshotPath, fullPage: false });
      screenshotTaken = true;
      return true;
    },
    15_000,
    "No cue became visible for the evidence screenshot",
  );

  await streamPromise;
  streamEnded = true;
  await page.evaluate(
    (frontierSec) =>
      window.__svtSetAudioFrontier({ frontierSec, ended: true }),
    audioFrontierSec,
  );
  await Promise.allSettled([...activeCuePromises]);
  await Promise.allSettled([...activePageSignals]);
  await screenshotPromise;
  await page.waitForFunction(
    () => {
      const video = document.querySelector("video");
      return Boolean(
        video &&
          (video.ended ||
            (Number.isFinite(video.duration) &&
              video.currentTime >= video.duration - 0.1)),
      );
    },
    undefined,
    {
      timeout: Math.ceil(playbackTimeoutSec * 1_000),
      polling: 250,
    },
  );
  await sleep(300);

  const pageState = await page.evaluate(() => window.__svtSnapshot());
  const mediaProbe = await probeMediaStreams(fixtureVideoPath);
  const firstDisplays = pageState.displays.filter((display) => display.firstDisplay);
  const readyLeadMs = firstDisplays.map((display) => display.stableReadyLeadMs);
  const plannedReadyLeadMs = pageState.cueArrivals.map(
    (arrival) => arrival.schedulingLeadMs,
  );
  const syncErrorsMs = firstDisplays.map((display) => display.syncErrorMs);
  const finalEvents = asrEvents.filter((event) => event.kind === "completed");
  const deltaEvents = asrEvents.filter((event) => event.kind === "delta");
  const finalAlignedSyncErrorsMs = firstDisplays.flatMap((display) => {
    const job = cueJobs.find((candidate) => candidate.id === display.cueId);
    const finalEvent = finalEvents.find((event) => event.itemId === job?.itemId);
    const finalStartSec = finalEvent?.words?.[0]?.start;
    return Number.isFinite(finalStartSec)
      ? [(display.displayedMediaTimeSec - finalStartSec) * 1_000]
      : [];
  });
  const groundTruthSyncSamples = firstDisplays.flatMap((display) => {
    const job = cueJobs.find((candidate) => candidate.id === display.cueId);
    const expectedPhrase = fixture.phrases.reduce((closest, phrase) =>
      !closest ||
      Math.abs(phrase.acousticStartSec - job.sourceStartSec) <
        Math.abs(closest.acousticStartSec - job.sourceStartSec)
        ? phrase
        : closest,
    null);
    const acousticStartSec = expectedPhrase?.acousticStartSec;
    return Number.isFinite(acousticStartSec)
      ? [
          {
            cueId: display.cueId,
            acousticStartSec,
            displayedMediaTimeSec: display.displayedMediaTimeSec,
            syncErrorMs:
              (display.displayedMediaTimeSec - acousticStartSec) * 1_000,
          },
        ]
      : [];
  });
  const groundTruthSyncErrorsMs = groundTruthSyncSamples.map(
    (sample) => sample.syncErrorMs,
  );
  const partialRevisionMetrics = [...partialTimelines.entries()].map(
    ([itemId, revisions]) => ({ itemId, ...getRevisionMetrics(revisions) }),
  );
  const lagSamples = pageState.samples
    .filter((sample) => !sample.paused && sample.mediaTimeSec > 0)
    .map((sample) => sample.lagSec);
  const drift = getPlaybackDrift(pageState.samples);
  const report = {
    generatedAt: new Date().toISOString(),
    experiment: "true-sync-vod-minimum",
    productClaim:
      "The audio/ASR/translation pipeline runs ahead, while the user A/V player waits and captions are scheduled only by media time.",
    fixture: {
      ...fixture,
      path: "work/true-sync-vod/fixture-no-subtitles.mp4",
      ffprobe: mediaProbe,
      hasSubtitleTrack: mediaProbe.streams.some(
        (stream) => stream.codec_type === "subtitle",
      ),
    },
    configuration: {
      targetDelaySec,
      minDelaySec,
      captionGuardSec,
      asrModel: "stepaudio-2.5-asr-stream",
      asrLanguage: "en",
      translationModel: process.env.TRANSLATION_MODEL ?? "stepaudio-2.5-chat",
      translationContext,
      translationGranularity:
        cueMode === "agreement"
          ? "punctuated VAD phrase after 600 ms of case-insensitive local agreement; provider-final fallback; one immutable translation per cue"
          : cueMode === "clause"
          ? "1.4-2.8 second semantic clause with 600 ms correction window; one immutable translation per cue"
          : "provider-final VAD phrase; one immutable translation per cue",
      cueMode,
      playbackControls: ["pause/resume", "seek backward", "1.25x then 1.0x"],
      forcedAsrReconnect: true,
    },
    pageSetup,
    playbackStart,
    connectionEvents,
    mediaClockAnchors: {
      localPcmVadCandidates: localVadEvents,
      providerVadStartsSec: providerSpeechStartTimesSec,
      confirmedLocalPcmVad: confirmedSpeechAnchors,
    },
    asr: {
      sessionCount: asrSessions.length,
      deltaCount: deltaEvents.length,
      finalCount: finalEvents.length,
      firstPartialAfterSessionStartMs: percentile(
        asrSessions.map((session) => session.firstDeltaAfterSessionStartMs),
        0.5,
      ),
      partialAfterAudioMs: distribution(
        deltaEvents.map((event) => event.recognitionAfterAudioMs),
      ),
      finalAfterAudioMs: distribution(
        finalEvents.map((event) => event.recognitionAfterAudioMs),
      ),
      rawPartialRevisionMetrics: {
        timelines: partialRevisionMetrics.length,
        changedUpdates: sum(
          partialRevisionMetrics.map((metric) => metric.changedUpdates),
        ),
        erasedTokens: sum(
          partialRevisionMetrics.map((metric) => metric.erasedTokens),
        ),
        normalizedErasure: round(
          sum(partialRevisionMetrics.map((metric) => metric.erasedTokens)) /
            Math.max(
              1,
              sum(partialRevisionMetrics.map((metric) => metric.finalTokenCount)),
            ),
        ),
      },
      events: asrEvents,
    },
    translation: {
      jobCount: cueJobs.length,
      successfulJobs: cueJobs.filter((job) => job.translation).length,
      errors: translationErrors,
      firstTokenMs: distribution(cueJobs.map((job) => job.firstTokenMs)),
      totalMs: distribution(cueJobs.map((job) => job.translationMs)),
      jobs: cueJobs,
    },
    synchronization: {
      audioToStableReadyMs: distribution(
        cueJobs.map((job) => job.audioToStableReadyMs),
      ),
      readyBeforeDisplayMs: distribution(readyLeadMs),
      readyBeforePlannedDisplayMs: distribution(plannedReadyLeadMs),
      displaySyncErrorMs: distribution(syncErrorsMs.map(Math.abs)),
      signedDisplaySyncErrorMs: distribution(syncErrorsMs),
      finalAlignedDisplaySyncErrorMs: distribution(
        finalAlignedSyncErrorsMs.map(Math.abs),
      ),
      signedFinalAlignedDisplaySyncErrorMs: distribution(
        finalAlignedSyncErrorsMs,
      ),
      groundTruthDisplaySyncErrorMs: distribution(
        groundTruthSyncErrorsMs.map(Math.abs),
      ),
      signedGroundTruthDisplaySyncErrorMs: distribution(
        groundTruthSyncErrorsMs,
      ),
      groundTruthSamples: groundTruthSyncSamples,
      displayedCueRewrites: pageState.revisionAttempts,
      missedStableDeadlines: plannedReadyLeadMs.filter((value) => value < 0)
        .length,
      initialMediaDelayMs: playbackStart.initialMediaDelaySec * 1_000,
      startupWallDelayMs:
        playbackStart.atEpochMs - connectionEvents[0].audioStartedAtEpochMs,
      playbackLagSec: distribution(lagSamples),
      continuousPlaybackClockDriftMs: drift,
    },
    recovery: {
      controls: pageState.controlEvents,
      mediaEvents: pageState.mediaEvents,
      safetyBufferEvents: pageState.guardEvents,
      asrReconnects: connectionEvents.filter(
        (event) => event.event === "asr-reconnected",
      ),
      cuesDisplayedAfterSeek: pageState.displays.filter(
        (display) => !display.firstDisplay,
      ).length,
      endedNormally: pageState.ended,
    },
    browser: {
      screenshot: screenshotTaken
        ? "artifacts/true-sync-vod-probe.png"
        : null,
      pageErrors,
      state: pageState,
    },
    acceptance: {
      noSubtitleTrack: !mediaProbe.streams.some(
        (stream) => stream.codec_type === "subtitle",
      ),
      everyStableCueReadyBeforeDisplay:
        plannedReadyLeadMs.length > 0 &&
        plannedReadyLeadMs.every((value) => value >= 0),
      p95SyncErrorAtMost300Ms:
        percentile(groundTruthSyncErrorsMs.map(Math.abs), 0.95) <= 300,
      displayedCuesNeverRewritten: pageState.revisionAttempts === 0,
      pauseSeekRateRecovered:
        new Set(pageState.controlEvents.map((event) => event.event)).size >= 5 &&
        pageState.ended,
      reconnectRecovered:
        connectionEvents.some((event) => event.event === "asr-reconnected") &&
        cueJobs.some((job) => job.sessionIndex === 2 && job.translation),
    },
  };
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        fixture: {
          durationSec: report.fixture.durationSec,
          streams: report.fixture.ffprobe.streams.map((stream) => stream.codec_type),
          hasSubtitleTrack: report.fixture.hasSubtitleTrack,
        },
        asr: {
          sessions: report.asr.sessionCount,
          deltas: report.asr.deltaCount,
          finals: report.asr.finalCount,
          partialP95Ms: report.asr.partialAfterAudioMs.p95,
          finalP95Ms: report.asr.finalAfterAudioMs.p95,
        },
        translationP95Ms: report.translation.totalMs.p95,
        stableReadyP95Ms: report.synchronization.audioToStableReadyMs.p95,
        readyBeforeDisplayP05Ms:
          report.synchronization.readyBeforePlannedDisplayMs.p05,
        syncErrorP95Ms:
          report.synchronization.groundTruthDisplaySyncErrorMs.p95 ??
          report.synchronization.displaySyncErrorMs.p95,
        addedDelayMs: report.synchronization.initialMediaDelayMs,
        acceptance: report.acceptance,
      },
      null,
      2,
    ),
  );
} catch (error) {
  const failureState = page
    ? await page.evaluate(() => window.__svtSnapshot?.()).catch(() => null)
    : null;
  await writeFile(
    resolve(artifactsDir, "true-sync-vod-failure-state.json"),
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        error: error.message,
        audioFrontierSec,
        connectionEvents,
        localVadEvents,
        providerSpeechStartTimesSec,
        confirmedSpeechAnchors,
        cueJobs,
        translationErrors,
        pageErrors,
        pageState: failureState,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  throw error;
} finally {
  await browser?.close();
  await server.close();
}

async function streamAheadAudio(pcm, fixtureManifest) {
  let offset = 0;
  let session = await createAsrSession(0);
  const reconnectAtSec =
    fixtureManifest.phrases[1].expectedEndSec + fixtureManifest.gapSec - 0.25;
  let reconnected = false;
  const chunkBytes = Math.round((bytesPerSecond * chunkDurationMs) / 1_000);

  connectionEvents.push({
    event: "audio-stream-started",
    audioStartedAtEpochMs: Date.now(),
    mediaOffsetSec: 0,
  });
  while (offset < pcm.length) {
    const chunk = pcm.subarray(offset, Math.min(pcm.length, offset + chunkBytes));
    const chunkStartSec = offset / bytesPerSecond;
    for (const event of pcmVadClock.push(chunk, { mediaStartSec: chunkStartSec })) {
      localSpeechStartTimesSec.push(event.mediaTimeSec);
      localVadEvents.push(event);
      await confirmSpeechAnchors();
    }
    session.client.sendPcm(chunk);
    offset += chunk.length;
    audioFrontierSec = offset / bytesPerSecond;
    await page.evaluate(
      (frontierSec) =>
        window.__svtSetAudioFrontier({ frontierSec, ended: false }),
      audioFrontierSec,
    );

    if (!reconnected && audioFrontierSec >= reconnectAtSec) {
      reconnected = true;
      const reconnectStartedAt = Date.now();
      await session.close();
      session = await createAsrSession(audioFrontierSec);
      connectionEvents.push({
        event: "asr-reconnected",
        atEpochMs: Date.now(),
        mediaOffsetSec: audioFrontierSec,
        recoveryMs: Date.now() - reconnectStartedAt,
      });
    }
    await sleep(chunkDurationMs);
  }

  for (let index = 0; index < 12; index += 1) {
    session.client.sendPcm(Buffer.alloc(chunkBytes));
    await sleep(chunkDurationMs);
  }
  await sleep(2_000);
  await session.close();
}

async function createAsrSession(mediaOffsetSec) {
  const sessionIndex = asrSessions.length + 1;
  const client = new StepAudioStreamClient({
    apiKey: process.env.STEPFUN_API_KEY,
    language: "en",
    prompt:
      "Transcribe the English technical narration accurately, including punctuation.",
    silenceDurationMs: 650,
  });
  const state = {
    sessionIndex,
    client,
    mediaOffsetSec,
    inputStartedAtEpochMs: null,
    connectedAtEpochMs: Date.now(),
    firstDeltaAfterSessionStartMs: null,
    speechStarts: new Map(),
    closed: false,
  };
  const unsubscribe = client.onEvent((event) => {
    if (event.type === "input_audio_buffer.speech_started") {
      state.speechStarts.set(event.item_id, event.audio_start_ms);
      if (Number.isFinite(event.audio_start_ms)) {
        providerSpeechStartTimesSec.push(
          state.mediaOffsetSec + event.audio_start_ms / 1_000,
        );
        void confirmSpeechAnchors();
      }
      return;
    }
    const normalized = normalizeAsrEvent(event, state);
    if (!normalized) {
      return;
    }
    asrEvents.push(normalized);
    if (normalized.kind === "delta") {
      if (state.firstDeltaAfterSessionStartMs === null) {
        state.firstDeltaAfterSessionStartMs =
          Date.now() - state.inputStartedAtEpochMs;
      }
      const revisions = partialTimelines.get(normalized.itemId) ?? [];
      revisions.push({
        atMs: normalized.receivedAtEpochMs,
        tokens: normalized.words.map((word) => word.word),
      });
      partialTimelines.set(normalized.itemId, revisions);
    }
    if (normalized.kind === "completed") {
      const revisions = partialTimelines.get(normalized.itemId) ?? [];
      revisions.push({
        atMs: normalized.receivedAtEpochMs,
        tokens: normalized.words.map((word) => word.word),
      });
      partialTimelines.set(normalized.itemId, revisions);
    }
    if (normalized.kind === "delta" || normalized.kind === "completed") {
      const stabilizer =
        cueMode === "agreement"
          ? phraseAgreementStabilizer
          : cueMode === "clause"
            ? clauseStabilizer
            : null;
      if (stabilizer) {
        for (const clause of stabilizer.push(normalized, {
          speechStartTimesSec: confirmedSpeechStartTimesSec,
          preferredSpeechStartSec: normalized.providerSpeechStartSec,
        })) {
          scheduleStableCue({
            ...clause,
            sessionIndex: normalized.sessionIndex,
            stableAtEpochMs: normalized.receivedAtEpochMs,
            contentEndSentAtEpochMs:
              normalized.sessionInputStartedAtEpochMs +
              (clause.sourceEndSec - normalized.sessionMediaOffsetSec) * 1_000,
          });
        }
      } else if (normalized.kind === "completed") {
        scheduleStableCue({
          id: normalized.itemId,
          itemId: normalized.itemId,
          sessionIndex: normalized.sessionIndex,
          sourceText: normalized.text.trim(),
          sourceStartSec: normalized.words[0]?.start,
          sourceEndSec: normalized.words.at(-1)?.end,
          asrKind: normalized.kind,
          stabilizationWaitMs: 0,
          stableAtEpochMs: normalized.receivedAtEpochMs,
          contentEndSentAtEpochMs: normalized.contentEndSentAtEpochMs,
        });
      }
    }
  });
  await client.connect();
  state.inputStartedAtEpochMs = Date.now();
  state.close = async () => {
    if (state.closed) {
      return;
    }
    state.closed = true;
    unsubscribe();
    await client.close();
  };
  asrSessions.push(state);
  return state;
}

function normalizeAsrEvent(event, session) {
  let kind;
  if (event.type === "conversation.item.input_audio_transcription.delta") {
    kind = "delta";
  } else if (
    event.type === "conversation.item.input_audio_transcription.completed"
  ) {
    kind = "completed";
  } else if (event.type === "error") {
    return {
      kind: "error",
      sessionIndex: session.sessionIndex,
      receivedAtEpochMs: Date.now(),
      error: event.error ?? event,
    };
  } else {
    return null;
  }

  const words = (event.words ?? []).map(({ word, start, end, final }) => ({
    word,
    start: Number(start) + session.mediaOffsetSec,
    end: Number(end) + session.mediaOffsetSec,
    final: Boolean(final || kind === "completed"),
  }));
  const localContentEndSec = Number(event.words?.at(-1)?.end);
  const receivedAtEpochMs = Date.now();
  const contentEndSentAtEpochMs = Number.isFinite(localContentEndSec)
    ? session.inputStartedAtEpochMs + localContentEndSec * 1_000
    : null;
  return {
    kind,
    type: event.type,
    sessionIndex: session.sessionIndex,
    itemId: `${session.sessionIndex}:${event.item_id}`,
    text: kind === "completed" ? event.transcript : event.text,
    stash: event.stash ?? "",
    words,
    providerSpeechStartSec: Number.isFinite(
      session.speechStarts.get(event.item_id),
    )
      ? session.mediaOffsetSec +
        session.speechStarts.get(event.item_id) / 1_000
      : null,
    receivedAtEpochMs,
    contentEndSentAtEpochMs,
    sessionInputStartedAtEpochMs: session.inputStartedAtEpochMs,
    sessionMediaOffsetSec: session.mediaOffsetSec,
    recognitionAfterAudioMs: Number.isFinite(contentEndSentAtEpochMs)
      ? receivedAtEpochMs - contentEndSentAtEpochMs
      : null,
  };
}

async function confirmSpeechAnchors() {
  for (const providerStartSec of providerSpeechStartTimesSec) {
    const providerKey = providerStartSec.toFixed(3);
    if (confirmedProviderStarts.has(providerKey)) {
      continue;
    }
    const localStartSec = localSpeechStartTimesSec.reduce(
      (closest, candidate) =>
        !Number.isFinite(closest) ||
        Math.abs(candidate - providerStartSec) <
          Math.abs(closest - providerStartSec)
          ? candidate
          : closest,
      null,
    );
    if (
      !Number.isFinite(localStartSec) ||
      Math.abs(localStartSec - providerStartSec) > 0.5
    ) {
      continue;
    }
    confirmedProviderStarts.add(providerKey);
    if (
      confirmedSpeechStartTimesSec.some(
        (existing) => Math.abs(existing - localStartSec) < 0.005,
      )
    ) {
      continue;
    }
    confirmedSpeechStartTimesSec.push(localStartSec);
    confirmedSpeechStartTimesSec.sort((left, right) => left - right);
    const anchor = {
      type: "speech-started",
      mediaTimeSec: localStartSec,
      providerVadStartSec: providerStartSec,
    };
    confirmedSpeechAnchors.push(anchor);
    const signal = page
      .evaluate((value) => window.__svtReceiveSpeechAnchor(value), anchor)
      .catch((error) => pageErrors.push(error.message))
      .finally(() => activePageSignals.delete(signal));
    activePageSignals.add(signal);
    await signal;
  }
}

function scheduleStableCue(request) {
  if (
    cueIds.has(request.id) ||
    !Number.isFinite(request.sourceStartSec) ||
    !Number.isFinite(request.sourceEndSec) ||
    !request.sourceText?.trim()
  ) {
    return;
  }
  cueIds.add(request.id);
  const sourceStartSec = request.sourceStartSec;
  const sourceEndSec = request.sourceEndSec;
  const promise = translateText({
    apiKey: process.env.STEPFUN_API_KEY,
    text: request.sourceText.trim(),
    sourceLanguage: "English",
    targetLanguage: "Simplified Chinese",
    context: translationContext,
    model: process.env.TRANSLATION_MODEL ?? "stepaudio-2.5-chat",
  })
    .then(async (result) => {
      const readyAtEpochMs = Date.now();
      const job = {
        id: request.id,
        itemId: request.itemId,
        sessionIndex: request.sessionIndex,
        sourceText: request.sourceText.trim(),
        translation: result.translation,
        speechAnchorSec: request.speechAnchorSec ?? null,
        sourceStartSec,
        sourceEndSec,
        asrKind: request.asrKind,
        stabilizationWaitMs: request.stabilizationWaitMs,
        asrStableAtEpochMs: request.stableAtEpochMs,
        readyAtEpochMs,
        firstTokenMs: result.firstTokenMs,
        translationMs: result.totalMs,
        audioToStableReadyMs: Number.isFinite(request.contentEndSentAtEpochMs)
          ? readyAtEpochMs - request.contentEndSentAtEpochMs
          : null,
      };
      cueJobs.push(job);
      await page.evaluate((cue) => window.__svtReceiveCue(cue), job);
    })
    .catch((error) => {
      translationErrors.push({
        cueId: request.id,
        sourceText: request.sourceText.trim(),
        error: error.message,
      });
    })
    .finally(() => activeCuePromises.delete(promise));
  activeCuePromises.add(promise);
}

function addAcousticOnsets(manifest, pcm) {
  const sampleRate = 16_000;
  const frameSamples = Math.round(sampleRate * 0.01);
  const thresholdRms = 0.01;
  const requiredConsecutiveFrames = 2;
  const phrasesWithOnsets = manifest.phrases.map((phrase) => {
    const searchStartSample = Math.max(
      0,
      Math.floor(phrase.expectedStartSec * sampleRate),
    );
    const searchEndSample = Math.min(
      pcm.length / 2 - frameSamples,
      Math.ceil(
        Math.min(phrase.expectedEndSec, phrase.expectedStartSec + 1) *
          sampleRate,
      ),
    );
    let consecutive = 0;
    let acousticStartSample = null;
    for (
      let start = searchStartSample;
      start <= searchEndSample;
      start += frameSamples
    ) {
      let energy = 0;
      for (let offset = 0; offset < frameSamples; offset += 1) {
        const normalized = pcm.readInt16LE((start + offset) * 2) / 32_768;
        energy += normalized * normalized;
      }
      const rms = Math.sqrt(energy / frameSamples);
      consecutive = rms >= thresholdRms ? consecutive + 1 : 0;
      if (consecutive >= requiredConsecutiveFrames) {
        acousticStartSample = start - frameSamples;
        break;
      }
    }
    if (!Number.isFinite(acousticStartSample)) {
      throw new Error(
        `No acoustic onset found for fixture phrase ${phrase.index}`,
      );
    }
    return {
      ...phrase,
      acousticStartSec: round(acousticStartSample / sampleRate),
    };
  });
  return {
    ...manifest,
    acousticOnsetDetection: {
      sampleRate,
      frameMs: 10,
      thresholdRms,
      requiredConsecutiveFrames,
    },
    phrases: phrasesWithOnsets,
  };
}

async function prepareFixture() {
  if (
    process.env.REGENERATE_FIXTURE !== "1" &&
    statExists(fixtureVideoPath) &&
    statExists(fixturePcmPath) &&
    statExists(fixtureManifestPath)
  ) {
    return JSON.parse(await readFile(fixtureManifestPath, "utf8"));
  }

  const leadSilenceSec = 0.8;
  const gapSec = 2.3;
  const phraseFiles = [];
  for (let index = 0; index < phrases.length; index += 1) {
    const outputPath = resolve(workDir, `phrase-${index + 1}.wav`);
    await synthesizeFixture({ text: phrases[index], outputPath });
    phraseFiles.push({
      text: phrases[index],
      path: outputPath,
      durationSec: await probeDuration(outputPath),
    });
  }

  const ffmpegArgs = ["-hide_banner", "-loglevel", "error", "-y"];
  const inputLabels = [];
  ffmpegArgs.push(
    "-f",
    "lavfi",
    "-t",
    String(leadSilenceSec),
    "-i",
    "anullsrc=r=24000:cl=mono",
  );
  inputLabels.push("[0:a]");
  for (const phrase of phraseFiles) {
    ffmpegArgs.push("-i", phrase.path);
    inputLabels.push(`[${inputLabels.length}:a]`);
    ffmpegArgs.push(
      "-f",
      "lavfi",
      "-t",
      String(gapSec),
      "-i",
      "anullsrc=r=24000:cl=mono",
    );
    inputLabels.push(`[${inputLabels.length}:a]`);
  }
  ffmpegArgs.push(
    "-filter_complex",
    `${inputLabels.join("")}concat=n=${inputLabels.length}:v=0:a=1[out]`,
    "-map",
    "[out]",
    "-ar",
    "24000",
    "-ac",
    "1",
    fixtureAudioPath,
  );
  await runProcess("ffmpeg", ffmpegArgs);

  await runProcess("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=30",
    "-i",
    fixtureAudioPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "25",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-shortest",
    "-movflags",
    "+faststart",
    fixtureVideoPath,
  ]);
  await runProcess("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    fixtureVideoPath,
    "-vn",
    "-f",
    "s16le",
    "-acodec",
    "pcm_s16le",
    "-ar",
    "16000",
    "-ac",
    "1",
    fixturePcmPath,
  ]);

  let cursorSec = leadSilenceSec;
  const timedPhrases = phraseFiles.map((phrase, index) => {
    const timed = {
      index: index + 1,
      text: phrase.text,
      expectedStartSec: round(cursorSec),
      expectedEndSec: round(cursorSec + phrase.durationSec),
      durationSec: round(phrase.durationSec),
    };
    cursorSec += phrase.durationSec + gapSec;
    return timed;
  });
  const manifest = {
    generatedAt: new Date().toISOString(),
    durationSec: round(await probeDuration(fixtureVideoPath)),
    leadSilenceSec,
    gapSec,
    phrases: timedPhrases,
  };
  await writeFile(
    fixtureManifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  return manifest;
}

async function synthesizeFixture({ text, outputPath }) {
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
      Authorization: `Bearer ${process.env.STEPFUN_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      voice,
      input: text,
      response_format: "wav",
      instruction:
        "Speak clear natural English at a normal pace, with no added introduction.",
    }),
  });
  if (!response.ok) {
    throw new Error(`TTS fixture failed with status ${response.status}`);
  }
  await writeFile(outputPath, Buffer.from(await response.arrayBuffer()));
}

async function probeMediaStreams(path) {
  const output = await runProcess("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration:stream=index,codec_type,codec_name,duration",
    "-of",
    "json",
    path,
  ], { capture: true });
  return JSON.parse(output);
}

async function probeDuration(path) {
  const output = await runProcess("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    path,
  ], { capture: true });
  return Number(output.trim());
}

async function startFixtureServer() {
  const html = await readFile(htmlPath);
  const server = createServer((request, response) => {
    if (request.url === "/" || request.url === "/index.html") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
        "Cache-Control": "no-store",
      });
      response.end(html);
      return;
    }
    if (request.url === "/fixture.mp4") {
      serveRangeFile(request, response, fixtureVideoPath, "video/mp4");
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolvePromise) =>
    server.listen(0, "127.0.0.1", resolvePromise),
  );
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () =>
      new Promise((resolvePromise, rejectPromise) =>
        server.close((error) =>
          error ? rejectPromise(error) : resolvePromise(),
        ),
      ),
  };
}

function serveRangeFile(request, response, path, contentType) {
  const size = statSync(path).size;
  const range = request.headers.range;
  if (!range) {
    response.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": size,
      "Accept-Ranges": "bytes",
    });
    createReadStream(path).pipe(response);
    return;
  }
  const match = /^bytes=(\d+)-(\d*)$/.exec(range);
  if (!match) {
    response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
    return;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  response.writeHead(206, {
    "Content-Type": contentType,
    "Content-Length": end - start + 1,
    "Content-Range": `bytes ${start}-${end}/${size}`,
    "Accept-Ranges": "bytes",
  });
  createReadStream(path, { start, end }).pipe(response);
}

function getPlaybackDrift(samples) {
  const errors = [];
  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1];
    const current = samples[index];
    if (
      previous.paused ||
      current.paused ||
      previous.playbackRate !== current.playbackRate
    ) {
      continue;
    }
    const wallDeltaMs = current.atEpochMs - previous.atEpochMs;
    const mediaDeltaMs = (current.mediaTimeSec - previous.mediaTimeSec) * 1_000;
    if (mediaDeltaMs < 0 || mediaDeltaMs > 500) {
      continue;
    }
    errors.push(mediaDeltaMs - wallDeltaMs * current.playbackRate);
  }
  return {
    sampleCount: errors.length,
    signedSumMs: round(sum(errors)),
    absoluteP95MsPer100msSample: percentile(errors.map(Math.abs), 0.95),
  };
}

function runProcess(command, args, { capture = false } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      if (code === 0) {
        resolvePromise(stdout);
      } else {
        rejectPromise(
          new Error(`${command} exited with code ${code}: ${stderr.trim()}`),
        );
      }
    });
  });
}

async function waitUntil(predicate, timeoutMs, message) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(50);
  }
  throw new Error(message);
}

function statExists(path) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function distribution(values) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  return {
    count: clean.length,
    min: clean.length ? round(clean[0]) : null,
    median: percentile(clean, 0.5),
    p95: percentile(clean, 0.95),
    p05: percentile(clean, 0.05),
    max: clean.length ? round(clean.at(-1)) : null,
  };
}

function percentile(values, quantile) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (clean.length === 0) {
    return null;
  }
  const rank = Math.max(0, Math.ceil(clean.length * quantile) - 1);
  return round(clean[rank]);
}

function sum(values) {
  return values.filter(Number.isFinite).reduce((total, value) => total + value, 0);
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) {
    return null;
  }
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
