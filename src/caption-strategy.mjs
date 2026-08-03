const HARD_BOUNDARY = /[.!?。！？]$/u;
const SOFT_BOUNDARY = /[,;:，；：、]$/u;

export function longestCommonPrefixLength(left, right, value = (item) => item) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && value(left[index]) === value(right[index])) {
    index += 1;
  }
  return index;
}

export function countLeadingFinalWords(words) {
  let count = 0;
  while (count < words.length && words[count].final) {
    count += 1;
  }
  return count;
}

export function getTranscriptWords(event) {
  const sourceWords = event.words ?? [];
  return sourceWords.flatMap((word) => {
    const useGraphemes = /\p{Script=Han}/u.test(word.word);
    const textUnits = useGraphemes ? splitGraphemes(word.word) : [word.word];
    const start = Number(word.start);
    const end = Number(word.end);
    const duration = end - start;
    return textUnits.map((text, index) => ({
      text,
      start: start + (duration * index) / textUnits.length,
      end: start + (duration * (index + 1)) / textUnits.length,
      final: Boolean(word.final || event.kind === "completed"),
    }));
  });
}

export function hasImplausibleWordTiming(
  words,
  { maxWordDurationSec = 2.4 } = {},
) {
  return words.some((word) => {
    const start = Number(word.start);
    const end = Number(word.end);
    return (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end < start ||
      end - start > maxWordDurationSec
    );
  });
}

export function getLatestSpeechAnchorSec(
  speechStartsSec,
  eventEndSec,
  { toleranceSec = 0.25 } = {},
) {
  if (!Number.isFinite(eventEndSec)) {
    return null;
  }
  for (let index = speechStartsSec.length - 1; index >= 0; index -= 1) {
    const startSec = Number(speechStartsSec[index]);
    if (Number.isFinite(startSec) && startSec <= eventEndSec + toleranceSec) {
      return startSec;
    }
  }
  return null;
}

export function getHybridStableCount({
  previousWords = [],
  currentWords,
  maskTokens = 1,
}) {
  const nativeStable = countLeadingFinalWords(currentWords);
  const agreement = longestCommonPrefixLength(
    previousWords,
    currentWords,
    (word) => word.text,
  );
  return Math.max(nativeStable, Math.max(0, agreement - maskTokens));
}

export function getRevisionMetrics(revisions) {
  let previous = [];
  let erasedTokens = 0;
  let changedUpdates = 0;
  let firstVisibleAtMs = null;

  for (const revision of revisions) {
    const tokens = revision.tokens ?? [];
    if (sameTokens(previous, tokens)) {
      continue;
    }
    if (tokens.length > 0 && firstVisibleAtMs === null) {
      firstVisibleAtMs = revision.atMs;
    }
    if (previous.length > 0) {
      erasedTokens +=
        previous.length - longestCommonPrefixLength(previous, tokens);
    }
    previous = tokens;
    changedUpdates += 1;
  }

  return {
    changedUpdates,
    erasedTokens,
    finalTokenCount: previous.length,
    normalizedErasure:
      previous.length === 0 ? 0 : erasedTokens / previous.length,
    firstVisibleAtMs,
  };
}

export function extractAlignedTokenRange(
  referenceTokens,
  currentTokens,
  startIndex,
  endIndex,
  value = (item) => item,
) {
  const reference = referenceTokens.map(value);
  const current = currentTokens.map(value);
  const aligned = alignTokenIndexes(reference, current)
    .filter(
      ({ referenceIndex }) =>
        referenceIndex >= startIndex && referenceIndex <= endIndex,
    )
    .map(({ currentIndex }) => currentIndex);
  if (aligned.length === 0) {
    return [];
  }
  return currentTokens.slice(Math.min(...aligned), Math.max(...aligned) + 1);
}

export function mapAlignedBoundary(
  referenceTokens,
  currentTokens,
  boundaryIndex,
  value = (item) => item,
) {
  if (boundaryIndex <= 0 || referenceTokens.length === 0) {
    return 0;
  }
  const pairs = alignTokenIndexes(
    referenceTokens.map(value),
    currentTokens.map(value),
  ).filter(({ referenceIndex }) => referenceIndex < boundaryIndex);
  if (pairs.length === 0) {
    return Math.min(boundaryIndex, currentTokens.length);
  }
  return Math.min(
    currentTokens.length,
    Math.max(...pairs.map(({ currentIndex }) => currentIndex)) + 1,
  );
}

export function segmentTimedWords(
  words,
  {
    softMinSec = 1.4,
    targetMaxSec = 2.8,
    hardMaxSec = 3.6,
    minTailSec = 0.8,
  } = {},
) {
  if (words.length === 0) {
    return [];
  }

  const segments = [];
  let segmentStart = 0;

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const startSec = words[segmentStart].start;
    const durationSec = word.end - startSec;
    const hardBoundary = HARD_BOUNDARY.test(word.text);
    const softBoundary = SOFT_BOUNDARY.test(word.text);
    const shouldCut =
      hardBoundary ||
      (softBoundary && durationSec >= softMinSec) ||
      durationSec >= targetMaxSec ||
      durationSec >= hardMaxSec;

    if (!shouldCut) {
      continue;
    }

    segments.push(createSegment(words, segmentStart, index));
    segmentStart = index + 1;
  }

  if (segmentStart < words.length) {
    segments.push(createSegment(words, segmentStart, words.length - 1));
  }

  const tail = segments.at(-1);
  const previous = segments.at(-2);
  if (
    tail &&
    previous &&
    tail.durationSec < minTailSec &&
    tail.endSec - previous.startSec <= hardMaxSec + minTailSec
  ) {
    segments.splice(
      -2,
      2,
      createSegment(words, previous.startIndex, tail.endIndex),
    );
  }

  return segments;
}

function createSegment(words, startIndex, endIndex) {
  const segmentWords = words.slice(startIndex, endIndex + 1);
  const startSec = segmentWords[0].start;
  const endSec = segmentWords.at(-1).end;
  return {
    startIndex,
    endIndex,
    startSec,
    endSec,
    durationSec: endSec - startSec,
    text: segmentWords.map((word) => word.text).join(""),
    words: segmentWords,
  };
}

function sameTokens(left, right) {
  return (
    left.length === right.length &&
    left.every((token, index) => token === right[index])
  );
}

function splitGraphemes(text) {
  return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map(
    (segment) => segment.segment,
  );
}

function alignTokenIndexes(reference, current) {
  const rows = Array.from({ length: reference.length + 1 }, () =>
    Array(current.length + 1).fill(0),
  );
  for (let row = 0; row <= reference.length; row += 1) {
    rows[row][0] = row;
  }
  for (let column = 0; column <= current.length; column += 1) {
    rows[0][column] = column;
  }
  for (let row = 1; row <= reference.length; row += 1) {
    for (let column = 1; column <= current.length; column += 1) {
      rows[row][column] = Math.min(
        rows[row - 1][column] + 1,
        rows[row][column - 1] + 1,
        rows[row - 1][column - 1] +
          (reference[row - 1] === current[column - 1] ? 0 : 1),
      );
    }
  }

  const pairs = [];
  let row = reference.length;
  let column = current.length;
  while (row > 0 && column > 0) {
    const substitutionCost =
      reference[row - 1] === current[column - 1] ? 0 : 1;
    if (rows[row][column] === rows[row - 1][column - 1] + substitutionCost) {
      pairs.push({ referenceIndex: row - 1, currentIndex: column - 1 });
      row -= 1;
      column -= 1;
    } else if (rows[row][column] === rows[row - 1][column] + 1) {
      row -= 1;
    } else {
      column -= 1;
    }
  }
  return pairs.reverse();
}
