export interface LyricWord {
  text: string;
  startTime: number;
  endTime: number;
}

export interface LyricLine {
  time: number; // seconds
  endTime: number; // seconds until next vocal line starts
  activeEndTime: number; // seconds when singing for this line ends (before instrumental/silence gap)
  text: string;
  words: LyricWord[];
  hasWordTimestamps?: boolean;
}

export type SyncPlaybackMode = 'empty' | 'intro' | 'vocal' | 'instrumental' | 'ended';

export interface SyncState {
  mode: SyncPlaybackMode;
  activeIndex: number;
  nextLineIndex: number;
  lastCompletedIndex: number;
  gapStart: number | null;
  gapEnd: number | null;
}

export interface LrcParseOptions {
  referenceDuration?: number | null;
  trackTitle?: string;
}

const LRC_TIME_REGEX = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const WORD_TIME_REGEX = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
const LRC_OFFSET_REGEX = /\[offset:\s*([+-]?\d+)\s*\]/i;
const LRC_LENGTH_REGEX = /\[length:\s*(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\s*\]/i;
const SPEED_EDIT_HINT_REGEX =
  /\b(sped\s*up|nightcore|slowed|reverb|fast\s*remix|double\s*tempo|1\.\d+x|0\.\d+x|remix)\b/i;
const INSTRUMENTAL_TEXT_REGEX =
  /^(?:[♪♫🎵🎶•·.~…\-–—*]+|\[\s*(?:instrumental|music|interlude|intro|outro|solo|break|silence)\s*\]|\(\s*(?:instrumental|music|interlude|intro|outro|solo|break|silence)\s*\)|(?:instrumental|music\s*break|interlude|guitar\s*solo|music\s*only))$/i;

function parseTimestampMatch(
  minStr: string,
  secStr: string,
  fracStr?: string,
  offsetSec = 0
): number {
  const minutes = Number(minStr);
  const seconds = Number(secStr);
  const fracRaw = fracStr || '0';
  const frac =
    fracRaw.length === 3
      ? Number(fracRaw) / 1000
      : fracRaw.length === 2
      ? Number(fracRaw) / 100
      : Number(fracRaw) / 10;
  return Math.max(0, minutes * 60 + seconds + frac + offsetSec);
}

function resolveTempoScale(
  actualDuration: number,
  referenceDuration: number | null | undefined,
  lastTimestamp: number,
  trackTitle?: string
): number {
  if (!Number.isFinite(actualDuration) || actualDuration < 15) {
    return 1;
  }

  const hasSpeedHint = Boolean(trackTitle && SPEED_EDIT_HINT_REGEX.test(trackTitle));

  if (referenceDuration && Number.isFinite(referenceDuration) && referenceDuration >= 15) {
    const ratio = actualDuration / referenceDuration;
    const deviation = Math.abs(1 - ratio);
    const minDeviation = hasSpeedHint ? 0.03 : 0.06;
    if (deviation >= minDeviation && ratio >= 0.45 && ratio <= 1.85) {
      return ratio;
    }
  }

  // Fallback when lyrics extend past the end of a sped-up remix audio track
  if (lastTimestamp > actualDuration - 0.5 && lastTimestamp > 15) {
    const tailMargin = Math.min(4, actualDuration * 0.04);
    const ratio = Math.max(0.45, (actualDuration - tailMargin) / (lastTimestamp + tailMargin * 0.5));
    if (ratio < 0.96) {
      return ratio;
    }
  }

  return 1;
}

function estimateNaturalVocalSpan(
  text: string,
  availableWindow: number,
  secPerWord = 0.56
): number {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return Math.min(availableWindow, 1.0);

  const clampedRate = Math.max(0.16, Math.min(0.75, secPerWord));
  const minLineFloor = Math.min(availableWindow * 0.9, Math.max(0.38, tokens.length * clampedRate * 0.72));
  const estimated = Math.max(minLineFloor, tokens.length * clampedRate + 0.18);

  if (availableWindow <= estimated * 1.35) {
    return Math.max(0.32, availableWindow * 0.94);
  }
  return Math.min(availableWindow * 0.92, Math.max(estimated, 1.15), 8.5);
}

function buildWeightedWords(text: string, lineStart: number, singingEnd: number): LyricWord[] {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const singingSpan = Math.max(0.28, singingEnd - lineStart);
  const weights = tokens.map((w) => Math.max(2, w.replace(/[^\p{L}\p{N}]/gu, '').length + 1));
  const totalWeight = weights.reduce((acc, v) => acc + v, 0);

  let cursor = lineStart;
  return tokens.map((word, idx) => {
    const share = (weights[idx] / totalWeight) * singingSpan;
    const startTime = cursor;
    const endTime = cursor + share;
    cursor = endTime;
    return { text: word, startTime, endTime };
  });
}

function parseInlineWordTags(
  body: string,
  lineStart: number,
  boundaryEnd: number,
  offsetSec: number,
  tempoScale: number
): LyricWord[] | null {
  const matches = Array.from(body.matchAll(WORD_TIME_REGEX));
  if (matches.length === 0) return null;

  const words: LyricWord[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const startTime = Math.max(
      lineStart,
      parseTimestampMatch(m[1], m[2], m[3], offsetSec) * tempoScale
    );
    const textStart = (m.index ?? 0) + m[0].length;
    const textEnd = i + 1 < matches.length ? (matches[i + 1].index ?? body.length) : body.length;
    const chunk = body.slice(textStart, textEnd).trim();
    if (!chunk) continue;

    const rawNextTime =
      i + 1 < matches.length
        ? parseTimestampMatch(matches[i + 1][1], matches[i + 1][2], matches[i + 1][3], offsetSec) *
          tempoScale
        : Math.min(boundaryEnd, startTime + Math.max(0.42, chunk.split(/\s+/).length * 0.55 * tempoScale));

    const safeEnd = Math.min(boundaryEnd, Math.max(startTime + 0.1, rawNextTime));
    const subWords = chunk.split(/\s+/).filter(Boolean);
    if (subWords.length === 1) {
      words.push({ text: subWords[0], startTime, endTime: safeEnd });
    } else {
      words.push(...buildWeightedWords(chunk, startTime, Math.max(startTime + 0.25, safeEnd)));
    }
  }

  return words.length > 0 ? words : null;
}

export function parseLrcLyrics(
  lrc: string,
  totalDuration = 0,
  options: LrcParseOptions = {}
): LyricLine[] {
  let offsetMs = 0;
  let lrcLengthSec: number | null = null;
  const rawLines = lrc.split(/\r?\n/);

  for (const rawLine of rawLines) {
    const offsetMatch = rawLine.match(LRC_OFFSET_REGEX);
    if (offsetMatch) {
      const parsedOffset = Number(offsetMatch[1]);
      if (Number.isFinite(parsedOffset)) {
        offsetMs = parsedOffset;
      }
    }
    const lenMatch = rawLine.match(LRC_LENGTH_REGEX);
    if (lenMatch) {
      lrcLengthSec = parseTimestampMatch(lenMatch[1], lenMatch[2], lenMatch[3], 0);
    }
  }

  // Per LRC specification: positive [offset:+500] shifts lyrics earlier (-0.5s), negative shifts later (+0.5s)
  const offsetSec = -offsetMs / 1000;

  interface TimelineEntry {
    time: number;
    rawBody: string;
    cleanText: string;
    isBoundary: boolean;
  }

  const timeline: TimelineEntry[] = [];

  for (const rawLine of rawLines) {
    const matches = Array.from(rawLine.matchAll(LRC_TIME_REGEX));
    if (matches.length === 0) continue;

    const rawBody = rawLine.replace(LRC_TIME_REGEX, '').trim();
    const cleanText = rawBody.replace(WORD_TIME_REGEX, '').replace(/\s+/g, ' ').trim();
    const isBoundary = !cleanText || INSTRUMENTAL_TEXT_REGEX.test(cleanText);

    for (const match of matches) {
      const time = parseTimestampMatch(match[1], match[2], match[3], offsetSec);
      if (Number.isFinite(time)) {
        timeline.push({ time, rawBody, cleanText, isBoundary });
      }
    }
  }

  timeline.sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time;
    return Number(b.isBoundary) - Number(a.isBoundary);
  });

  if (timeline.length === 0) return [];

  const lastRawTimestamp = timeline[timeline.length - 1].time;
  const referenceDuration = options.referenceDuration || lrcLengthSec;
  const tempoScale = resolveTempoScale(
    totalDuration,
    referenceDuration,
    lastRawTimestamp,
    options.trackTitle
  );

  if (tempoScale !== 1) {
    for (const entry of timeline) {
      entry.time *= tempoScale;
    }
  }

  // Collect index of each vocal entry in the sorted timeline
  const vocalIndices: number[] = [];
  for (let i = 0; i < timeline.length; i += 1) {
    if (!timeline[i].isBoundary) {
      vocalIndices.push(i);
    }
  }

  // Compute local singing tempo (seconds per word) across neighboring vocal lines so fast remixes & rap sections stay tight
  const estimateLocalSecPerWord = (vIdx: number): number => {
    let totalGap = 0;
    let totalWords = 0;
    const start = Math.max(0, vIdx - 2);
    const end = Math.min(vocalIndices.length - 2, vIdx + 1);
    for (let j = start; j <= end; j += 1) {
      const cur = timeline[vocalIndices[j]];
      const nxt = timeline[vocalIndices[j + 1]];
      const gap = nxt.time - cur.time;
      const wc = cur.cleanText.split(/\s+/).filter(Boolean).length;
      if (gap >= 0.45 && gap <= 7.5 && wc > 0) {
        totalGap += gap;
        totalWords += wc;
      }
    }
    if (totalWords >= 2) {
      return Math.max(0.16, Math.min(0.68, (totalGap * 0.88) / totalWords));
    }
    return Math.max(0.18, Math.min(0.68, 0.56 * tempoScale));
  };

  const parsedLines: LyricLine[] = [];

  for (let v = 0; v < vocalIndices.length; v += 1) {
    const tlIdx = vocalIndices[v];
    const entry = timeline[tlIdx];

    // Next vocal line determines `endTime`
    const nextVocalTime =
      v + 1 < vocalIndices.length
        ? timeline[vocalIndices[v + 1]].time
        : totalDuration > entry.time
        ? totalDuration
        : entry.time + 5.0 * tempoScale;

    // Immediate next timeline event (empty timestamp or instrumental marker) caps `activeEndTime`
    let nextBoundaryTime = nextVocalTime;
    for (let k = tlIdx + 1; k < timeline.length; k += 1) {
      if (timeline[k].time > entry.time + 0.12) {
        nextBoundaryTime = Math.min(nextVocalTime, timeline[k].time);
        break;
      }
    }

    const endTime = Math.max(entry.time + 0.4, nextVocalTime);
    const maxSingingEnd = Math.max(entry.time + 0.38, nextBoundaryTime);

    const inlineWords = parseInlineWordTags(
      entry.rawBody,
      entry.time,
      maxSingingEnd,
      offsetSec,
      tempoScale
    );
    if (inlineWords) {
      const lastWordEnd = inlineWords[inlineWords.length - 1].endTime;
      const activeEndTime = Math.min(maxSingingEnd, Math.max(entry.time + 0.35, lastWordEnd));
      parsedLines.push({
        time: entry.time,
        endTime,
        activeEndTime,
        text: entry.cleanText,
        words: inlineWords,
        hasWordTimestamps: true,
      });
    } else {
      const localSecPerWord = estimateLocalSecPerWord(v);
      const vocalSpan = estimateNaturalVocalSpan(
        entry.cleanText,
        maxSingingEnd - entry.time,
        localSecPerWord
      );
      const activeEndTime = Math.min(maxSingingEnd, Math.max(entry.time + 0.35, entry.time + vocalSpan));
      parsedLines.push({
        time: entry.time,
        endTime,
        activeEndTime,
        text: entry.cleanText,
        words: buildWeightedWords(entry.cleanText, entry.time, activeEndTime),
        hasWordTimestamps: false,
      });
    }
  }

  return parsedLines;
}

export function pacePlainLyrics(plain: string, totalDuration: number): LyricLine[] {
  const cleanLines = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !INSTRUMENTAL_TEXT_REGEX.test(line));

  if (cleanLines.length === 0) return [];

  const duration = totalDuration > 15 ? totalDuration : cleanLines.length * 4;
  const startOffset = Math.min(5.5, duration * 0.05);
  const usableWindow = Math.max(8, duration * 0.9 - startOffset);
  const step = usableWindow / cleanLines.length;
  const avgWords =
    cleanLines.reduce((acc, line) => acc + line.split(/\s+/).filter(Boolean).length, 0) /
    cleanLines.length;
  const adaptedRate = Math.max(0.18, Math.min(0.66, (step * 0.88) / Math.max(1, avgWords)));

  return cleanLines.map((text, idx) => {
    const time = startOffset + idx * step;
    const endTime = time + step;
    const activeEndTime = time + estimateNaturalVocalSpan(text, step, adaptedRate);
    return {
      time,
      endTime,
      activeEndTime,
      text,
      words: buildWeightedWords(text, time, activeEndTime),
      hasWordTimestamps: false,
    };
  });
}

export function computeSyncState(
  lines: LyricLine[],
  timeSec: number,
  playbackRate = 1
): SyncState {
  if (lines.length === 0) {
    return {
      mode: 'empty',
      activeIndex: -1,
      nextLineIndex: -1,
      lastCompletedIndex: -1,
      gapStart: null,
      gapEnd: null,
    };
  }

  const safeRate = Math.max(0.5, Math.min(3, Number.isFinite(playbackRate) ? playbackRate : 1));
  const LEAD_TOLERANCE = Math.min(0.12, 0.045 * safeRate);

  // Before the very first vocal timestamp -> intro / pre-vocal silence
  if (timeSec + LEAD_TOLERANCE < lines[0].time) {
    return {
      mode: 'intro',
      activeIndex: -1,
      nextLineIndex: 0,
      lastCompletedIndex: -1,
      gapStart: 0,
      gapEnd: lines[0].time,
    };
  }

  let idx = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (timeSec + LEAD_TOLERANCE >= lines[i].time) {
      idx = i;
    } else {
      break;
    }
  }

  const currentLine = lines[idx];
  const nextLine = idx + 1 < lines.length ? lines[idx + 1] : null;

  if (nextLine) {
    const gapBetweenLines = nextLine.time - currentLine.activeEndTime;
    if (timeSec >= currentLine.activeEndTime && gapBetweenLines >= 1.4) {
      return {
        mode: 'instrumental',
        activeIndex: -1,
        nextLineIndex: idx + 1,
        lastCompletedIndex: idx,
        gapStart: currentLine.activeEndTime,
        gapEnd: nextLine.time,
      };
    }

    return {
      mode: 'vocal',
      activeIndex: idx,
      nextLineIndex: idx + 1,
      lastCompletedIndex: idx - 1,
      gapStart: null,
      gapEnd: null,
    };
  }

  // Final lyric line -> transition cleanly to 'ended' after singing completes so outro instrumentals don't stay stuck
  if (timeSec > currentLine.activeEndTime + 0.8) {
    return {
      mode: 'ended',
      activeIndex: -1,
      nextLineIndex: -1,
      lastCompletedIndex: idx,
      gapStart: currentLine.activeEndTime,
      gapEnd: null,
    };
  }

  return {
    mode: 'vocal',
    activeIndex: idx,
    nextLineIndex: -1,
    lastCompletedIndex: idx - 1,
    gapStart: null,
    gapEnd: null,
  };
}
