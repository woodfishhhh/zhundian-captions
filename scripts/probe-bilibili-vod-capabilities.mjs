import { writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const reportPath = resolve(root, "artifacts", "bilibili-vod-capability-probe.json");
const browserPath =
  process.env.BROWSER_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const headers = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138 Safari/537.36",
  Referer: "https://www.bilibili.com/",
};

const candidate = await findPublicVideoWithoutPlatformSubtitles();
const playUrl = await fetchJson(
  `https://api.bilibili.com/x/player/playurl?bvid=${candidate.bvid}&cid=${candidate.cid}&qn=80&fnval=4048&fourk=1`,
);
const apiDash = playUrl.data?.dash ?? null;
const apiAudio = apiDash?.audio?.[0] ?? null;
const apiVideo = apiDash?.video?.[0] ?? null;
const apiAudioUrls = [
  apiAudio?.baseUrl,
  apiAudio?.base_url,
  ...(apiAudio?.backupUrl ?? []),
  ...(apiAudio?.backup_url ?? []),
].filter((value, index, values) => value && values.indexOf(value) === index);
const apiAudioUrl = apiAudioUrls[0] ?? null;
const browser = await chromium.launch({
  executablePath: browserPath,
  headless: process.env.PROBE_HEADLESS !== "0",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
  ],
});

let pageEvidence;
let pageErrors = [];
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    userAgent: headers["User-Agent"],
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`https://www.bilibili.com/video/${candidate.bvid}/`, {
    waitUntil: "domcontentloaded",
    timeout: 45_000,
  });
  await page.waitForFunction(
    () => {
      const video = [...document.querySelectorAll("video")].sort(
        (left, right) =>
          right.getBoundingClientRect().width * right.getBoundingClientRect().height -
          left.getBoundingClientRect().width * left.getBoundingClientRect().height,
      )[0];
      return video?.readyState >= HTMLMediaElement.HAVE_METADATA;
    },
    undefined,
    { timeout: 45_000 },
  );
  pageEvidence = await page.evaluate(async ({ fallbackAudioUrl }) => {
    const video = [...document.querySelectorAll("video")].sort(
      (left, right) =>
        right.getBoundingClientRect().width * right.getBoundingClientRect().height -
        left.getBoundingClientRect().width * left.getBoundingClientRect().height,
    )[0];
    let forcedResumeAttempts = 0;
    const holdPaused = () => {
      forcedResumeAttempts += 1;
      video.pause();
    };
    video.addEventListener("play", holdPaused);
    video.pause();
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    const before = video.currentTime;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    const after = video.currentTime;
    const playInfo = window.__playinfo__?.data ?? window.__playinfo__ ?? null;
    const dash = playInfo?.dash ?? null;
    const audio = dash?.audio?.[0] ?? null;
    const videoRepresentation = dash?.video?.[0] ?? null;
    const audioUrl =
      audio?.baseUrl ??
      audio?.base_url ??
      audio?.backupUrl?.[0] ??
      fallbackAudioUrl;
    let pageFetch = null;
    if (audioUrl) {
      const startedAt = performance.now();
      try {
        const response = await fetch(audioUrl, {
          headers: { Range: "bytes=0-262143" },
          credentials: "include",
        });
        const firstChunk = await response.body?.getReader().read();
        pageFetch = {
          ok: response.ok,
          status: response.status,
          firstByteMs: performance.now() - startedAt,
          firstChunkBytes: firstChunk?.value?.byteLength ?? 0,
          contentRange: response.headers.get("content-range"),
        };
      } catch (error) {
        pageFetch = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    let captureTracks = null;
    video.removeEventListener("play", holdPaused);
    if (typeof video.captureStream === "function") {
      await video.play();
      const captured = video.captureStream();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      captureTracks = {
        audio: captured.getAudioTracks().length,
        video: captured.getVideoTracks().length,
      };
      captured.getTracks().forEach((track) => track.stop());
      video.pause();
    }
    return {
      video: {
        width: video.videoWidth,
        height: video.videoHeight,
        durationSec: video.duration,
        pausedClockAdvanceMs: (after - before) * 1_000,
        forcedResumeAttempts,
        captureStreamAvailable: typeof video.captureStream === "function",
        captureTracks,
      },
      playInfo: {
        hasDash: Boolean(dash),
        videoRepresentations: dash?.video?.length ?? 0,
        audioRepresentations: dash?.audio?.length ?? 0,
        hasSeparateAudioUrl: Boolean(audioUrl),
        audioCodec: audio?.codecs ?? null,
        videoCodec: videoRepresentation?.codecs ?? null,
        audioUrl,
      },
      pageFetch,
    };
  }, { fallbackAudioUrl: apiAudioUrl });
} finally {
  await browser.close();
}

const effectiveAudioUrl = pageEvidence.playInfo.audioUrl ?? apiAudioUrl;
const nodeFetch = effectiveAudioUrl
  ? await probeIndependentAudioRequest(
      apiAudioUrls.length > 0 ? apiAudioUrls : [effectiveAudioUrl],
      `https://www.bilibili.com/video/${candidate.bvid}/`,
    )
  : null;
const sanitizedAudioUrl = effectiveAudioUrl
  ? sanitizeMediaUrl(effectiveAudioUrl)
  : null;
delete pageEvidence.playInfo.audioUrl;
const report = {
  generatedAt: new Date().toISOString(),
  candidate,
  pageEvidence: {
    ...pageEvidence,
    playInfo: {
      ...pageEvidence.playInfo,
      source: pageEvidence.playInfo.hasDash ? "page-global" : "playurl-api",
      hasDash: pageEvidence.playInfo.hasDash || Boolean(apiDash),
      videoRepresentations:
        pageEvidence.playInfo.videoRepresentations || apiDash?.video?.length || 0,
      audioRepresentations:
        pageEvidence.playInfo.audioRepresentations || apiDash?.audio?.length || 0,
      hasSeparateAudioUrl: Boolean(effectiveAudioUrl),
      audioCodec: pageEvidence.playInfo.audioCodec ?? apiAudio?.codecs ?? null,
      videoCodec: pageEvidence.playInfo.videoCodec ?? apiVideo?.codecs ?? null,
      sanitizedAudioUrl,
    },
  },
  independentAudioRequest: nodeFetch,
  pageErrors,
  conclusions: {
    noPlatformSubtitleEntries: candidate.subtitleCount === 0,
    separateDashAudioAvailable:
      Boolean(apiDash) && Boolean(effectiveAudioUrl),
    audioCanBeReadWhileVisiblePlayerIsPaused:
      Boolean(pageEvidence.pageFetch?.ok || nodeFetch?.ok) &&
      Math.abs(pageEvidence.video.pausedClockAdvanceMs) < 50,
    renderedMediaCaptureAvailable:
      pageEvidence.video.captureTracks?.audio === 1 &&
      pageEvidence.video.captureTracks?.video === 1,
  },
};
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify(
    {
      bvid: candidate.bvid,
      subtitleCount: candidate.subtitleCount,
      dash: {
        videoRepresentations: apiDash?.video?.length ?? 0,
        audioRepresentations: apiDash?.audio?.length ?? 0,
      },
      independentAudioRequest: nodeFetch,
      pausedClockAdvanceMs: pageEvidence.video.pausedClockAdvanceMs,
      captureTracks: pageEvidence.video.captureTracks,
      conclusions: report.conclusions,
    },
    null,
    2,
  ),
);

async function findPublicVideoWithoutPlatformSubtitles() {
  const popular = await fetchJson(
    "https://api.bilibili.com/x/web-interface/popular?pn=1&ps=20",
  );
  for (const item of popular.data?.list ?? []) {
    const view = await fetchJson(
      `https://api.bilibili.com/x/web-interface/view?bvid=${item.bvid}`,
    );
    const page = view.data?.pages?.[0];
    if (!page?.cid || !view.data?.aid) {
      continue;
    }
    const player = await fetchJson(
      `https://api.bilibili.com/x/player/v2?aid=${view.data.aid}&cid=${page.cid}`,
    );
    const subtitles = player.data?.subtitle?.subtitles ?? [];
    if (subtitles.length === 0) {
      return {
        bvid: item.bvid,
        aid: view.data.aid,
        cid: page.cid,
        title: view.data.title,
        durationSec: page.duration,
        subtitleCount: 0,
        selectedFrom: "Bilibili public popular list",
      };
    }
  }
  throw new Error("No subtitle-free public Bilibili VOD was found in the sample");
}

async function fetchJson(url) {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Bilibili API request failed with status ${response.status}`);
  }
  const payload = await response.json();
  if (payload.code !== 0) {
    throw new Error(`Bilibili API returned code ${payload.code}`);
  }
  return payload;
}

async function probeIndependentAudioRequest(urls, referer) {
  const attempts = [];
  for (const url of urls) {
    for (let retry = 1; retry <= 2; retry += 1) {
      const startedAt = performance.now();
      const response = await fetch(url, {
        headers: {
          ...headers,
          Origin: "https://www.bilibili.com",
          Referer: referer,
          Range: "bytes=0-262143",
        },
      });
      const reader = response.body?.getReader();
      const firstChunk = await reader?.read();
      await reader?.cancel();
      const result = {
        ok: response.ok,
        status: response.status,
        firstByteMs: round(performance.now() - startedAt),
        firstChunkBytes: firstChunk?.value?.byteLength ?? 0,
        contentRange: response.headers.get("content-range"),
        contentLength: response.headers.get("content-length"),
        endpoint: sanitizeMediaUrl(url),
        retry,
      };
      attempts.push(result);
      if (result.ok && result.firstChunkBytes > 0) {
        return { ...result, attempts };
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
    }
  }
  return { ...(attempts.at(-1) ?? { ok: false }), attempts };
}

function sanitizeMediaUrl(value) {
  const url = new URL(value);
  return {
    protocol: url.protocol,
    host: url.host,
    pathExtension: url.pathname.split(".").at(-1),
    hasSignedQuery: url.search.length > 1,
  };
}

function round(value) {
  return Math.round(value * 10) / 10;
}
