export function getCueTargetSec(event) {
  const firstWordStart = event.words?.[0]?.start;
  if (Number.isFinite(firstWordStart)) {
    return firstWordStart;
  }
  if (Number.isFinite(event.audioStartMs)) {
    return event.audioStartMs / 1_000;
  }
  return null;
}

export function getContentEndMs(event) {
  const lastWordEnd = event.words?.at(-1)?.end;
  return Number.isFinite(lastWordEnd) ? lastWordEnd * 1_000 : null;
}

export function getRecognitionAfterAudioMs(event) {
  const contentEndMs = getContentEndMs(event);
  if (!Number.isFinite(contentEndMs) || !Number.isFinite(event.receivedAfterStreamMs)) {
    return null;
  }
  return event.receivedAfterStreamMs - contentEndMs;
}

export function getSchedulingLeadMs(event, delayedCurrentTimeSec) {
  const cueTargetSec = getCueTargetSec(event);
  if (!Number.isFinite(cueTargetSec) || !Number.isFinite(delayedCurrentTimeSec)) {
    return null;
  }
  return (cueTargetSec - delayedCurrentTimeSec) * 1_000;
}
