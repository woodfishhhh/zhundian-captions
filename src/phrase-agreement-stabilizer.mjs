import { getLatestSpeechAnchorSec } from "./caption-strategy.mjs";

export class PhraseAgreementStabilizer {
  constructor({ agreementMs = 600, minWords = 3, vadPreRollMs = 0 } = {}) {
    this.agreementMs = agreementMs;
    this.minWords = minWords;
    this.vadPreRollMs = vadPreRollMs;
    this.states = new Map();
  }

  push(
    event,
    { speechStartTimesSec = [], preferredSpeechStartSec = null } = {},
  ) {
    if (event.kind !== "delta" && event.kind !== "completed") {
      return [];
    }
    const words = event.words ?? [];
    const hypothesis = `${event.text ?? ""}${event.stash ?? ""}`.trim();
    if (!hypothesis || words.length === 0) {
      return [];
    }
    const state = this.#getState(event.itemId);
    if (state.committed) {
      return [];
    }

    const agreementKey = normalizeAgreementText(hypothesis);
    if (agreementKey !== state.agreementKey) {
      state.agreementKey = agreementKey;
      state.firstSeenAtMs = event.receivedAtEpochMs;
      state.updates = 1;
    } else {
      state.updates += 1;
    }
    state.hypothesis = hypothesis;
    const stableForMs = event.receivedAtEpochMs - state.firstSeenAtMs;
    const locallyStable =
      event.kind === "delta" &&
      state.updates >= 2 &&
      stableForMs >= this.agreementMs &&
      /[.!?。！？]$/u.test(hypothesis) &&
      words.length >= this.minWords;
    if (!locallyStable && event.kind !== "completed") {
      return [];
    }

    const sourceEndSec = Number(words.at(-1)?.end);
    const speechAnchorSec =
      getClosestSpeechAnchorSec(
        speechStartTimesSec,
        preferredSpeechStartSec,
      ) ?? getLatestSpeechAnchorSec(speechStartTimesSec, sourceEndSec);
    const sourceStartSec = Number.isFinite(speechAnchorSec)
      ? Math.max(0, speechAnchorSec - this.vadPreRollMs / 1_000)
      : Number(words[0]?.start);
    if (!Number.isFinite(sourceStartSec) || !Number.isFinite(sourceEndSec)) {
      return [];
    }
    state.committed = true;
    return [
      {
        id: `${event.itemId}:phrase`,
        itemId: event.itemId,
        sourceText: hypothesis,
        speechAnchorSec: Number.isFinite(speechAnchorSec)
          ? speechAnchorSec
          : null,
        sourceStartSec,
        sourceEndSec: Math.max(sourceEndSec, sourceStartSec + 0.05),
        asrKind: event.kind,
        stabilizationWaitMs:
          event.kind === "completed" ? 0 : Math.round(stableForMs),
      },
    ];
  }

  #getState(itemId) {
    let state = this.states.get(itemId);
    if (!state) {
      state = {
        hypothesis: "",
        agreementKey: "",
        firstSeenAtMs: null,
        updates: 0,
        committed: false,
      };
      this.states.set(itemId, state);
    }
    return state;
  }
}

function normalizeAgreementText(text) {
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase("en");
}

function getClosestSpeechAnchorSec(anchors, targetSec, toleranceSec = 0.5) {
  if (!Number.isFinite(targetSec)) {
    return null;
  }
  const closest = anchors.reduce(
    (best, anchor) =>
      Number.isFinite(anchor) &&
      (!Number.isFinite(best) ||
        Math.abs(anchor - targetSec) < Math.abs(best - targetSec))
        ? anchor
        : best,
    null,
  );
  return Number.isFinite(closest) && Math.abs(closest - targetSec) <= toleranceSec
    ? closest
    : null;
}
