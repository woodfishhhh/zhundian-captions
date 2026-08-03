import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const artifactsDir = resolve(root, "artifacts");
const delayMs = Number(process.env.BUFFER_DELAY_MS ?? 6_000);
const playbackProbeMs = Number(process.env.BUFFER_PROBE_MS ?? 20_000);
const preferredCodec = process.env.BUFFER_CODEC ?? "vp9";
const chromePath =
  process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const reportPath = resolve(
  artifactsDir,
  `bilibili-media-buffer-${delayMs}ms.json`,
);

await mkdir(artifactsDir, { recursive: true });
const room = await pickLiveRoom();
const browser = await chromium.launch({
  executablePath: chromePath,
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

let probe;
try {
  await page.goto(room.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("video")].some(
        (video) => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
      ),
    undefined,
    { timeout: 45_000 },
  );

  probe = await page.evaluate(
    async ({ delayMs: targetDelayMs, playbackProbeMs: targetProbeMs, preferredCodec }) => {
      const sleep = (ms) =>
        new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
      const largestVideo = () =>
        [...document.querySelectorAll("video")].sort(
          (left, right) =>
            right.getBoundingClientRect().width * right.getBoundingClientRect().height -
            left.getBoundingClientRect().width * left.getBoundingClientRect().height,
        )[0];

      const source = largestVideo();
      if (!source || typeof source.captureStream !== "function") {
        throw new Error("The Bilibili player does not expose video.captureStream()");
      }
      source.muted = true;
      await source.play();
      await sleep(1_000);

      const captured = source.captureStream();
      const supportedMimeTypes = [
        `video/webm;codecs=${preferredCodec},opus`,
        preferredCodec === "vp8"
          ? "video/webm;codecs=vp9,opus"
          : "video/webm;codecs=vp8,opus",
        "video/webm",
      ];
      const mimeType = supportedMimeTypes.find((type) => MediaRecorder.isTypeSupported(type));
      if (!mimeType || !MediaSource.isTypeSupported(mimeType)) {
        throw new Error("No MediaRecorder WebM format is also supported by MediaSource");
      }

      const delayed = document.createElement("video");
      delayed.id = "svt-delayed-player";
      delayed.autoplay = true;
      delayed.playsInline = true;
      delayed.controls = true;
      delayed.style.cssText = [
        "position:fixed",
        "z-index:2147483646",
        "right:16px",
        "bottom:16px",
        "width:min(720px,55vw)",
        "aspect-ratio:16/9",
        "background:#000",
        "border:2px solid #22c55e",
        "box-shadow:0 12px 40px rgba(0,0,0,.45)",
      ].join(";");
      document.body.append(delayed);

      const badge = document.createElement("div");
      badge.id = "svt-buffer-badge";
      badge.textContent = `同步缓冲实验 ${Math.round(targetDelayMs / 100) / 10}s`;
      badge.style.cssText = [
        "position:fixed",
        "z-index:2147483647",
        "right:28px",
        "bottom:min(440px,calc(55vw * 9 / 16 + 28px))",
        "padding:7px 10px",
        "font:600 13px system-ui",
        "color:#fff",
        "background:#15803d",
        "border-radius:4px",
      ].join(";");
      document.body.append(badge);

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
      sourceBuffer.addEventListener("error", () => {
        appendErrors.push("SourceBuffer error event");
      });

      const recorderErrors = [];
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

      const sourceStartTime = source.currentTime;
      const captureStartedAt = performance.now();
      recorder.start(250);
      await sleep(targetDelayMs);
      appendStarted = true;
      await pump();

      const playbackDeadline = performance.now() + 8_000;
      let fatalError = null;
      while (delayed.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        if (performance.now() > playbackDeadline) {
          fatalError = "Delayed MediaSource player did not receive a playable frame";
          break;
        }
        await sleep(100);
      }
      if (!fatalError) {
        await delayed.play();
      }

      const samples = [];
      const recoveryEvents = [];
      const sampleStartedAt = performance.now();
      let lastDelayedTime = delayed.currentTime;
      let lastProgressAt = performance.now();
      while (!fatalError && performance.now() - sampleStartedAt < targetProbeMs) {
        const liveSource = largestVideo();
        const sourceMediaTime = liveSource?.currentTime ?? null;
        const delayedContentTime = sourceStartTime + delayed.currentTime;
        const captureElapsedSec = (performance.now() - captureStartedAt) / 1_000;
        if (delayed.currentTime > lastDelayedTime + 0.03) {
          lastDelayedTime = delayed.currentTime;
          lastProgressAt = performance.now();
        }
        const stalledForMs = performance.now() - lastProgressAt;
        const bufferedEnd =
          delayed.buffered.length > 0
            ? delayed.buffered.end(delayed.buffered.length - 1)
            : null;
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
          await delayed.play();
          recoveryEvents.push({
            wallMs: Date.now(),
            stalledForMs: Math.round(stalledForMs),
            before,
            target,
            bufferedEnd,
          });
          lastDelayedTime = target;
          lastProgressAt = performance.now();
        }
        const quality = delayed.getVideoPlaybackQuality?.();
        samples.push({
          wallMs: Date.now(),
          sourceCurrentTime: sourceMediaTime,
          delayedCurrentTime: delayed.currentTime,
          estimatedLagSec:
            sourceMediaTime === null ? null : sourceMediaTime - delayedContentTime,
          wallClockLagSec: captureElapsedSec - delayed.currentTime,
          sourcePaused: liveSource?.paused ?? null,
          delayedPaused: delayed.paused,
          delayedReadyState: delayed.readyState,
          delayedBufferedEnd: bufferedEnd,
          stalledForMs: Math.round(stalledForMs),
          totalVideoFrames: quality?.totalVideoFrames ?? null,
          droppedVideoFrames: quality?.droppedVideoFrames ?? null,
          pendingChunks: chunks.length,
          appendedCount,
        });
        await sleep(500);
      }

      recorder.stop();
      return {
        fatalError,
        mimeType,
        captureStartedAt,
        sourceStartTime,
        sourceTracks: {
          audio: captured.getAudioTracks().map((track) => ({
            label: track.label,
            readyState: track.readyState,
            muted: track.muted,
          })),
          video: captured.getVideoTracks().map((track) => ({
            label: track.label,
            readyState: track.readyState,
            muted: track.muted,
          })),
        },
        delayedVideo: {
          width: delayed.videoWidth,
          height: delayed.videoHeight,
          readyState: delayed.readyState,
        },
        chunkCount,
        appendedCount,
        pendingChunks: chunks.length,
        recordedBytes,
        recorderErrors,
        appendErrors,
        recoveryEvents,
        samples,
      };
    },
    { delayMs, playbackProbeMs, preferredCodec },
  );

  await page.screenshot({
    path: resolve(artifactsDir, `bilibili-media-buffer-${room.roomId}-${delayMs}ms.png`),
    fullPage: false,
  });
} finally {
  await browser.close();
}

const lagValues = (probe?.samples ?? [])
  .map((sample) => sample.wallClockLagSec)
  .filter(Number.isFinite);
const mediaClockLagValues = (probe?.samples ?? [])
  .map((sample) => sample.estimatedLagSec)
  .filter(Number.isFinite);
const report = {
  generatedAt: new Date().toISOString(),
  room,
  targetDelayMs: delayMs,
  playbackProbeMs,
  probe,
  pageErrors,
  summary: {
    playable: Boolean(probe?.delayedVideo?.width && probe?.delayedVideo?.height),
    medianLagSec: median(lagValues),
    minLagSec: lagValues.length > 0 ? round(Math.min(...lagValues)) : null,
    maxLagSec: lagValues.length > 0 ? round(Math.max(...lagValues)) : null,
    lagRangeSec:
      lagValues.length > 0 ? round(Math.max(...lagValues) - Math.min(...lagValues)) : null,
    mediaClockMedianLagSec: median(mediaClockLagValues),
    mediaClockLagRangeSec:
      mediaClockLagValues.length > 0
        ? round(Math.max(...mediaClockLagValues) - Math.min(...mediaClockLagValues))
        : null,
    recorderErrors: probe?.recorderErrors?.length ?? null,
    appendErrors: probe?.appendErrors?.length ?? null,
    finalDroppedFrames: probe?.samples?.at(-1)?.droppedVideoFrames ?? null,
    recoveries: probe?.recoveryEvents?.length ?? null,
  },
};
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

async function pickLiveRoom() {
  const response = await fetch(
    "https://api.live.bilibili.com/xlive/web-interface/v1/index/getList?platform=web&page=1",
    { headers: { "User-Agent": "Mozilla/5.0" } },
  );
  const payload = await response.json();
  const rooms = payload.data.room_list.flatMap((module) => module.list ?? []);
  const preferredParents = new Set(["知识", "虚拟主播", "娱乐", "单机游戏"]);
  const selected = rooms
    .filter((room) => room.broadcast_type === 0 && room.roomid)
    .sort((left, right) => {
      const autoplayDelta = (right.is_auto_play ?? 0) - (left.is_auto_play ?? 0);
      if (autoplayDelta !== 0) {
        return autoplayDelta;
      }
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
    url:
      process.env.BILIBILI_BLANC === "1"
        ? `https://live.bilibili.com/blanc/${selected.roomid}`
        : `https://live.bilibili.com/${selected.roomid}`,
  };
}

function median(values) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return round(
    sorted.length % 2 === 0
      ? (sorted[middle - 1] + sorted[middle]) / 2
      : sorted[middle],
  );
}

function round(value) {
  return Number.isFinite(value) ? Math.round(value * 1_000) / 1_000 : null;
}
