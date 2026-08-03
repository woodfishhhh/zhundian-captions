import {
  extractAlignedTokenRange,
  getLatestSpeechAnchorSec,
  getTranscriptWords,
  hasImplausibleWordTiming,
  mapAlignedBoundary,
} from "./caption-strategy.mjs";

export class ClauseStabilizer {
  constructor({
    stabilizationMs = 600,
    minDurationSec = 1.4,
    maxDurationSec = 2.8,
  } = {}) {
    this.stabilizationMs = stabilizationMs;
    this.minDurationSec = minDurationSec;
    this.maxDurationSec = maxDurationSec;
    this.states = new Map();
  }

  push(event, { speechStartTimesSec = [] } = {}) {
    if (
      event.kind !== "completed" &&
      hasImplausibleWordTiming(event.words ?? [])
    ) {
      return [];
    }
    const currentWords = getTranscriptWords(event);
    if (currentWords.length === 0) {
      return [];
    }

    const state = this.#getState(event.itemId);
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
            durationSec >= this.minDurationSec) ||
          (hardBoundary && stableBoundary && durationSec >= 0.6) ||
          durationSec >= this.maxDurationSec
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
        readyAfterSec: endSec + this.stabilizationMs / 1_000,
        queued: false,
      });
      state.lastDetectedEndSec = endSec;
      processedIndex = boundaryIndex + 1;
      startIndex = boundaryIndex + 1;
    }

    if (
      event.kind === "completed" &&
      startIndex >= 0 &&
      startIndex < currentWords.length
    ) {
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
    const ready = [];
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
      ready.push({
        id: `${event.itemId}:${clause.sourceStartSec.toFixed(3)}`,
        itemId: event.itemId,
        sourceText,
        sourceStartSec: clause.sourceStartSec,
        sourceEndSec: clause.sourceEndSec,
        asrKind: event.kind,
        stabilizationWaitMs: this.stabilizationMs,
      });
    }
    return ready;
  }

  #getState(itemId) {
    let state = this.states.get(itemId);
    if (!state) {
      state = {
        clauses: [],
        basisWords: [],
        processedIndex: 0,
        lastDetectedEndSec: null,
        speechAnchorSec: null,
      };
      this.states.set(itemId, state);
    }
    return state;
  }
}
