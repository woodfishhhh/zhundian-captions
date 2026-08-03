import { spawn } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const workDir = resolve(root, "work", "media-clock-soak");
const artifactsDir = resolve(root, "artifacts");
const durationSec = Number(process.env.SOAK_DURATION_SEC ?? 600);
const fixturePath = resolve(workDir, `clock-soak-${durationSec}s.mp4`);
const reportPath = resolve(
  artifactsDir,
  `media-clock-soak-${durationSec}s.json`,
);
const browserPath =
  process.env.BROWSER_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

await mkdir(workDir, { recursive: true });
await mkdir(artifactsDir, { recursive: true });
if (process.env.SOAK_REANALYZE === "1" && exists(reportPath)) {
  const previous = JSON.parse(await readFile(reportPath, "utf8"));
  const report = buildReport({
    durationSec,
    wallPlaybackMs: previous.wallPlaybackMs,
    samples: previous.samples,
    cueDisplays: previous.cueDisplays,
    scheduledCueCount: previous.scheduledCueCount,
    endedMediaTimeSec: previous.endedMediaTimeSec,
    mediaEvents: previous.mediaEvents,
    reanalyzedFromGeneratedAt: previous.generatedAt,
  });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  printSummary(report);
  process.exit(0);
}
if (!exists(fixturePath)) {
  await runProcess("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x111827:size=640x360:rate=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    String(durationSec),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "35",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "32k",
    "-movflags",
    "+faststart",
    fixturePath,
  ]);
}

const server = await startServer();
const browser = await chromium.launch({
  executablePath: browserPath,
  headless: true,
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
  ],
});

let snapshot;
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 560 } });
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__clockSoak?.ready === true, undefined, {
    timeout: 20_000,
  });
  await page.evaluate(() => window.__clockSoak.start());
  await page.waitForFunction(() => window.__clockSoak?.ended === true, undefined, {
    timeout: Math.ceil((durationSec + 180) * 1_000),
  });
  snapshot = await page.evaluate(() => window.__clockSoak.snapshot());
} finally {
  await browser.close();
  await server.close();
}

const report = buildReport({
  durationSec,
  wallPlaybackMs: snapshot.endedAtEpochMs - snapshot.startedAtEpochMs,
  samples: snapshot.samples,
  cueDisplays: snapshot.cueDisplays,
  scheduledCueCount: snapshot.scheduledCueCount,
  endedMediaTimeSec: snapshot.endedMediaTimeSec,
  mediaEvents: snapshot.mediaEvents,
});
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
printSummary(report);

function buildReport({
  durationSec,
  wallPlaybackMs,
  samples,
  cueDisplays,
  scheduledCueCount,
  endedMediaTimeSec,
  mediaEvents,
  reanalyzedFromGeneratedAt = null,
}) {
  const phaseErrors = samples.map((sample) => sample.phaseErrorMs);
  const firstPhaseWindow = samples
    .filter((sample) => sample.mediaTimeSec >= 2 && sample.mediaTimeSec <= 12)
    .map((sample) => sample.phaseErrorMs);
  const lastPhaseWindow = samples
    .filter(
      (sample) =>
        sample.mediaTimeSec >= durationSec - 12 &&
        sample.mediaTimeSec <= durationSec - 2,
    )
    .map((sample) => sample.phaseErrorMs);
  const signedCueErrors = cueDisplays.map((cue) => cue.syncErrorMs);
  const absoluteCueErrors = signedCueErrors.map(Math.abs);
  const edgeCueCount = Math.min(10, Math.floor(signedCueErrors.length / 2));
  const firstCueWindow = signedCueErrors.slice(0, edgeCueCount);
  const lastCueWindow = signedCueErrors.slice(-edgeCueCount);
  const captionClockDriftMs =
    edgeCueCount > 0
      ? round(median(lastCueWindow) - median(firstCueWindow))
      : null;
  const wallClockPhaseChangeMs =
    firstPhaseWindow.length > 0 && lastPhaseWindow.length > 0
      ? round(median(lastPhaseWindow) - median(firstPhaseWindow))
      : null;
  return {
    generatedAt: new Date().toISOString(),
    ...(reanalyzedFromGeneratedAt ? { reanalyzedFromGeneratedAt } : {}),
    durationSec,
    wallPlaybackMs,
    sampleCount: samples.length,
    cueCount: cueDisplays.length,
    scheduledCueCount,
    cueSyncErrorMs: distribution(absoluteCueErrors),
    signedCueSyncErrorMs: distribution(signedCueErrors),
    captionClockAccumulatedDriftMs: captionClockDriftMs,
    wallClockPhaseErrorMs: distribution(phaseErrors),
    wallClockPhaseChangeMs,
    endedMediaTimeSec,
    mediaEvents,
    acceptance: {
      playedAtLeastTenMinutes: durationSec >= 600 && endedMediaTimeSec >= 599.9,
      allCuesDisplayed: cueDisplays.length === scheduledCueCount,
      p95CueSyncErrorAtMost300Ms: percentile(absoluteCueErrors, 0.95) <= 300,
      absoluteCaptionClockDriftAtMost300Ms:
        Math.abs(captionClockDriftMs) <= 300,
    },
    samples,
    cueDisplays,
  };
}

function printSummary(report) {
  console.log(
    JSON.stringify(
      {
        durationSec: report.durationSec,
        wallPlaybackMs: report.wallPlaybackMs,
        cues: `${report.cueCount}/${report.scheduledCueCount}`,
        cueSyncP95Ms: report.cueSyncErrorMs.p95,
        captionClockAccumulatedDriftMs:
          report.captionClockAccumulatedDriftMs,
        wallClockPhaseChangeMs: report.wallClockPhaseChangeMs,
        acceptance: report.acceptance,
      },
      null,
      2,
    ),
  );
}

async function startServer() {
  const html = Buffer.from(buildHtml(durationSec));
  const server = createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
        "Cache-Control": "no-store",
      });
      response.end(html);
      return;
    }
    if (request.url === "/soak.mp4") {
      serveRangeFile(request, response, fixturePath);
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

function buildHtml(mediaDurationSec) {
  return `<!doctype html>
<html><body style="margin:0;background:#111827;color:white;font-family:system-ui">
<video id="video" src="/soak.mp4" preload="auto" style="width:100vw;height:100vh"></video>
<div id="cue" style="position:fixed;left:0;right:0;bottom:40px;text-align:center;font-size:28px"></div>
<script>
const video = document.querySelector('#video');
const cueNode = document.querySelector('#cue');
const targets = [];
for (let second = 1; second < ${JSON.stringify(mediaDurationSec)} - 1; second += 5) {
  targets.push({ id: String(second), targetSec: second, displayed: false });
}
const state = {
  ready: false,
  ended: false,
  startedAtEpochMs: null,
  startedAtMediaSec: 0,
  endedAtEpochMs: null,
  endedMediaTimeSec: null,
  samples: [],
  cueDisplays: [],
  mediaEvents: [],
};
for (const name of ['playing', 'waiting', 'stalled', 'ended']) {
  video.addEventListener(name, () => state.mediaEvents.push({
    event: name,
    atEpochMs: Date.now(),
    mediaTimeSec: video.currentTime,
  }));
}
video.addEventListener('loadedmetadata', () => { state.ready = true; }, { once: true });
video.addEventListener('ended', () => {
  state.ended = true;
  state.endedAtEpochMs = Date.now();
  state.endedMediaTimeSec = video.currentTime;
});
function frame(_now, metadata) {
  for (const cue of targets) {
    if (!cue.displayed && metadata.mediaTime >= cue.targetSec) {
      cue.displayed = true;
      cueNode.textContent = 'Media clock cue ' + cue.id;
      state.cueDisplays.push({
        cueId: cue.id,
        targetMediaTimeSec: cue.targetSec,
        displayedMediaTimeSec: metadata.mediaTime,
        syncErrorMs: (metadata.mediaTime - cue.targetSec) * 1000,
        atEpochMs: Date.now(),
      });
    }
  }
  video.requestVideoFrameCallback(frame);
}
video.requestVideoFrameCallback(frame);
window.__clockSoak = {
  get ready() { return state.ready; },
  get ended() { return state.ended; },
  async start() {
    state.startedAtEpochMs = Date.now();
    state.startedAtMediaSec = video.currentTime;
    setInterval(() => {
      if (!state.startedAtEpochMs || state.ended) return;
      const wallElapsedMs = Date.now() - state.startedAtEpochMs;
      const mediaElapsedMs = (video.currentTime - state.startedAtMediaSec) * 1000;
      state.samples.push({
        atEpochMs: Date.now(),
        mediaTimeSec: video.currentTime,
        wallElapsedMs,
        phaseErrorMs: mediaElapsedMs - wallElapsedMs,
      });
    }, 1000);
    await video.play();
  },
  snapshot() {
    return {
      ...state,
      scheduledCueCount: targets.length,
    };
  },
};
</script></body></html>`;
}

function serveRangeFile(request, response, path) {
  const size = statSync(path).size;
  const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
  if (!match) {
    response.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": size,
      "Accept-Ranges": "bytes",
    });
    createReadStream(path).pipe(response);
    return;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  response.writeHead(206, {
    "Content-Type": "video/mp4",
    "Content-Length": end - start + 1,
    "Content-Range": `bytes ${start}-${end}/${size}`,
    "Accept-Ranges": "bytes",
  });
  createReadStream(path, { start, end }).pipe(response);
}

function runProcess(command, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", rejectPromise);
    child.once("exit", (code) =>
      code === 0
        ? resolvePromise()
        : rejectPromise(new Error(`${command} exited with code ${code}`)),
    );
  });
}

function distribution(values) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  return {
    count: clean.length,
    min: clean.length ? round(clean[0]) : null,
    median: median(clean),
    p95: percentile(clean, 0.95),
    max: clean.length ? round(clean.at(-1)) : null,
  };
}

function percentile(values, quantile) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (clean.length === 0) {
    return null;
  }
  return round(clean[Math.max(0, Math.ceil(clean.length * quantile) - 1)]);
}

function median(values) {
  const clean = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (clean.length === 0) {
    return null;
  }
  const middle = Math.floor(clean.length / 2);
  return round(
    clean.length % 2
      ? clean[middle]
      : (clean[middle - 1] + clean[middle]) / 2,
  );
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function exists(path) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}
