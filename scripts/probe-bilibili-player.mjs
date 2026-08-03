import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const artifactsDir = resolve(root, "artifacts");
const chromePath =
  process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const pauseDurationMs = Number(process.env.PROBE_PAUSE_MS ?? 6_000);
const reportPath = resolve(
  artifactsDir,
  `bilibili-player-probe-${pauseDurationMs}ms.json`,
);
const postResumeDurationMs = Number(process.env.PROBE_POST_RESUME_MS ?? 25_000);
const roomLimit = Number(process.env.PROBE_ROOM_LIMIT ?? 3);
const headless = process.env.PROBE_HEADLESS === "1";

await mkdir(artifactsDir, { recursive: true });

const rooms = (await fetchLiveRooms()).slice(0, roomLimit);
if (rooms.length === 0) {
  throw new Error("Bilibili live room discovery returned no suitable rooms");
}

const browser = await chromium.launch({
  executablePath: chromePath,
  headless,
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

const results = [];
try {
  for (const room of rooms) {
    results.push(await probeRoom(context, room));
  }
} finally {
  await browser.close();
}

const successful = results.filter((result) => result.status === "ok");
const report = {
  generatedAt: new Date().toISOString(),
  pauseDurationMs,
  postResumeDurationMs,
  results,
  summary: {
    roomsAttempted: results.length,
    roomsProbed: successful.length,
    pausePreservedCount: successful.filter((result) => result.pausePreserved).length,
    lagRetainedCount: successful.filter((result) => result.lagRetained).length,
    captureStreamAudioTrackCount: successful.filter(
      (result) => result.media.captureStreamAudioTracks > 0,
    ).length,
  },
};

await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

async function fetchLiveRooms() {
  const response = await fetch(
    "https://api.live.bilibili.com/xlive/web-interface/v1/index/getList?platform=web&page=1",
    { headers: { "User-Agent": "Mozilla/5.0" } },
  );
  if (!response.ok) {
    throw new Error(`Bilibili room API returned ${response.status}`);
  }

  const payload = await response.json();
  if (payload.code !== 0) {
    throw new Error(`Bilibili room API error ${payload.code}: ${payload.message}`);
  }

  const candidates = payload.data.room_list.flatMap((module) => module.list ?? []);
  const preferredParents = new Set(["知识", "虚拟主播", "娱乐", "单机游戏"]);
  return candidates
    .filter((room) => room.broadcast_type === 0 && room.roomid)
    .sort((left, right) => {
      const leftPreferred = preferredParents.has(left.area_v2_parent_name) ? 1 : 0;
      const rightPreferred = preferredParents.has(right.area_v2_parent_name) ? 1 : 0;
      return rightPreferred - leftPreferred || (right.online ?? 0) - (left.online ?? 0);
    })
    .map((room) => ({
      roomId: room.roomid,
      title: room.title,
      streamer: room.uname,
      area: `${room.area_v2_parent_name}/${room.area_v2_name}`,
      url: `https://live.bilibili.com/${room.roomid}`,
    }));
}

async function probeRoom(context, room) {
  const page = await context.newPage();
  const startedAt = Date.now();
  const result = {
    ...room,
    status: "error",
    error: null,
  };

  try {
    await page.goto(room.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll("video")].some(
          (video) => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
        ),
      { timeout: 45_000 },
    );

    const media = await page.evaluate(async () => {
      const video = [...document.querySelectorAll("video")].sort(
        (left, right) =>
          right.getBoundingClientRect().width * right.getBoundingClientRect().height -
          left.getBoundingClientRect().width * left.getBoundingClientRect().height,
      )[0];
      video.muted = true;
      await video.play();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));

      return {
        currentSrcScheme: video.currentSrc.split(":", 1)[0] || null,
        readyState: video.readyState,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        captureStreamAvailable: typeof video.captureStream === "function",
        captureStreamAudioTracks: -1,
        captureStreamVideoTracks: -1,
      };
    });

    await ensureVideoAdvancing(page);
    const baseline = await sampleVideo(page, 4_000);
    const beforePause = baseline.at(-1);
    if (!beforePause) {
      throw new Error("Bilibili video disappeared during baseline sampling");
    }
    await page.evaluate(() => {
      const video = [...document.querySelectorAll("video")].sort(
        (left, right) =>
          right.getBoundingClientRect().width * right.getBoundingClientRect().height -
          left.getBoundingClientRect().width * left.getBoundingClientRect().height,
      )[0];
      if (!video) {
        throw new Error("No video element available to pause");
      }
      video.pause();
    });
    await page.waitForTimeout(pauseDurationMs);
    const afterPause = await waitForVideoState(page);
    await page.evaluate(async () => {
      const video = [...document.querySelectorAll("video")].sort(
        (left, right) =>
          right.getBoundingClientRect().width * right.getBoundingClientRect().height -
          left.getBoundingClientRect().width * left.getBoundingClientRect().height,
      )[0];
      if (!video) {
        throw new Error("No video element available to resume");
      }
      video.muted = true;
      await video.play();
    });
    const resumed = await sampleVideo(page, postResumeDurationMs);
    const firstResumed = resumed[0];
    const lastResumed = resumed.at(-1);
    if (!firstResumed || !lastResumed) {
      throw new Error("Bilibili video disappeared during resumed sampling");
    }

    const pausedMediaAdvanceSec = afterPause.currentTime - beforePause.currentTime;
    const resumedWallSec = (lastResumed.wallMs - firstResumed.wallMs) / 1_000;
    const resumedMediaSec = lastResumed.currentTime - firstResumed.currentTime;
    const resumedSlope = resumedWallSec > 0 ? resumedMediaSec / resumedWallSec : null;
    const lagAtResume = finiteOrNull(firstResumed.seekableLagSec);
    const lagAtEnd = finiteOrNull(lastResumed.seekableLagSec);
    const lagDropSec =
      lagAtResume === null || lagAtEnd === null ? null : lagAtResume - lagAtEnd;
    const largestJumpSec = largestMediaJump(resumed);
    const captureTracks = await inspectCaptureStream(page);
    media.captureStreamAudioTracks = captureTracks.audio;
    media.captureStreamVideoTracks = captureTracks.video;

    result.status = "ok";
    result.error = null;
    result.elapsedMs = Date.now() - startedAt;
    result.media = media;
    result.metrics = {
      baselineSlope: slope(baseline),
      pausedMediaAdvanceSec: round(pausedMediaAdvanceSec),
      resumedSlope: round(resumedSlope),
      lagAtResumeSec: round(lagAtResume),
      lagAtEndSec: round(lagAtEnd),
      lagDropSec: round(lagDropSec),
      largestJumpSec: round(largestJumpSec),
      playbackRates: [...new Set(resumed.map((sample) => sample.playbackRate))],
    };
    result.pausePreserved = Math.abs(pausedMediaAdvanceSec) < 0.75;
    result.lagRetained =
      baseline.length >= 5 &&
      resumed.length >= 5 &&
      Math.abs((slope(baseline) ?? 0) - 1) < 0.08 &&
      Math.abs((resumedSlope ?? 1) - 1) < 0.08 &&
      largestJumpSec < 1.5 &&
      (lagDropSec === null || lagDropSec < 1.5);
    result.samples = {
      baseline,
      afterPause,
      resumed,
    };

    await page.screenshot({
      path: resolve(
        artifactsDir,
        `bilibili-room-${room.roomId}-${pauseDurationMs}ms.png`,
      ),
      fullPage: false,
    });
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.elapsedMs = Date.now() - startedAt;
  } finally {
    await page.close();
  }

  return result;
}

async function sampleVideo(page, durationMs, intervalMs = 500) {
  const samples = [];
  const startedAt = Date.now();
  while (Date.now() - startedAt < durationMs) {
    const sample = await readVideoState(page);
    if (sample) {
      samples.push(sample);
    }
    await page.waitForTimeout(intervalMs);
  }
  return samples;
}

async function readVideoState(page) {
  return page.evaluate(() => {
    const video = [...document.querySelectorAll("video")].sort(
      (left, right) =>
        right.getBoundingClientRect().width * right.getBoundingClientRect().height -
        left.getBoundingClientRect().width * left.getBoundingClientRect().height,
    )[0];
    if (!video) {
      return null;
    }
    const lastSeekable = video.seekable.length - 1;
    const seekableEnd = lastSeekable >= 0 ? video.seekable.end(lastSeekable) : null;
    const lastBuffered = video.buffered.length - 1;
    const bufferedEnd = lastBuffered >= 0 ? video.buffered.end(lastBuffered) : null;
    return {
      wallMs: Date.now(),
      currentTime: video.currentTime,
      paused: video.paused,
      playbackRate: video.playbackRate,
      readyState: video.readyState,
      seekableEnd,
      seekableLagSec: seekableEnd === null ? null : seekableEnd - video.currentTime,
      bufferedEnd,
      bufferedAheadSec: bufferedEnd === null ? null : bufferedEnd - video.currentTime,
    };
  });
}

async function waitForVideoState(page, timeoutMs = 10_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const state = await readVideoState(page);
    if (state) {
      return state;
    }
    await page.waitForTimeout(200);
  }
  throw new Error("Timed out waiting for a Bilibili video state");
}

async function ensureVideoAdvancing(page, timeoutMs = 15_000) {
  const startedAt = Date.now();
  let previousTime = null;
  while (Date.now() - startedAt < timeoutMs) {
    const state = await readVideoState(page);
    if (state) {
      if (!state.paused && previousTime !== null && state.currentTime > previousTime + 0.2) {
        return;
      }
      previousTime = state.currentTime;
    }
    await page.evaluate(async () => {
      const video = [...document.querySelectorAll("video")].sort(
        (left, right) =>
          right.getBoundingClientRect().width * right.getBoundingClientRect().height -
          left.getBoundingClientRect().width * left.getBoundingClientRect().height,
      )[0];
      if (video) {
        video.muted = true;
        await video.play().catch(() => undefined);
      }
    });
    await page.waitForTimeout(500);
  }
  throw new Error("Bilibili video did not advance before the pause probe");
}

async function inspectCaptureStream(page) {
  return page.evaluate(() => {
    const video = [...document.querySelectorAll("video")].sort(
      (left, right) =>
        right.getBoundingClientRect().width * right.getBoundingClientRect().height -
        left.getBoundingClientRect().width * left.getBoundingClientRect().height,
    )[0];
    try {
      const stream = video?.captureStream?.();
      return {
        audio: stream ? stream.getAudioTracks().length : -1,
        video: stream ? stream.getVideoTracks().length : -1,
      };
    } catch {
      return { audio: -1, video: -1 };
    }
  });
}

function slope(samples) {
  if (samples.length < 2) {
    return null;
  }
  const first = samples[0];
  const last = samples.at(-1);
  const wall = (last.wallMs - first.wallMs) / 1_000;
  return round(wall > 0 ? (last.currentTime - first.currentTime) / wall : null);
}

function largestMediaJump(samples) {
  let largest = 0;
  for (let index = 1; index < samples.length; index += 1) {
    const wallDelta = (samples[index].wallMs - samples[index - 1].wallMs) / 1_000;
    const mediaDelta = samples[index].currentTime - samples[index - 1].currentTime;
    largest = Math.max(largest, Math.abs(mediaDelta - wallDelta));
  }
  return largest;
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function round(value) {
  return Number.isFinite(value) ? Math.round(value * 1_000) / 1_000 : null;
}
