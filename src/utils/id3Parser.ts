export interface ParsedId3Tags {
  title?: string;
  artist?: string;
  album?: string;
  lyrics?: string;
  artworkDataUrl?: string;
}

function readSynchsafeInt(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f)
  );
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function decodeEncodedBytesRaw(encoding: number, body: Uint8Array): string {
  if (body.length === 0) return '';
  try {
    if (encoding === 0) {
      return new TextDecoder('iso-8859-1').decode(body).replace(/\0+$/g, '');
    }
    if (encoding === 1) {
      if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(body.subarray(2)).replace(/\0+$/g, '');
      }
      if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(body.subarray(2)).replace(/\0+$/g, '');
      }
      return new TextDecoder('utf-16le').decode(body).replace(/\0+$/g, '');
    }
    if (encoding === 2) {
      return new TextDecoder('utf-16be').decode(body).replace(/\0+$/g, '');
    }
    return new TextDecoder('utf-8').decode(body).replace(/\0+$/g, '');
  } catch {
    return '';
  }
}

function decodeEncodedBytes(encoding: number, body: Uint8Array): string {
  return decodeEncodedBytesRaw(encoding, body).trim();
}

function decodeTextPayload(payload: Uint8Array): string {
  if (payload.length === 0) return '';
  return decodeEncodedBytes(payload[0], payload.subarray(1));
}

function formatSyltTimestamp(ms: number, open: '[' | '<', close: ']' | '>'): string {
  const clamped = Math.max(0, Math.round(ms));
  const mins = Math.floor(clamped / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const centis = Math.floor((clamped % 1000) / 10);
  return `${open}${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(
    centis
  ).padStart(2, '0')}${close}`;
}

function skipNullTerminatedString(payload: Uint8Array, startIdx: number, encoding: number): number {
  let idx = startIdx;
  if (encoding === 1 || encoding === 2) {
    while (idx + 1 < payload.length) {
      if (payload[idx] === 0 && payload[idx + 1] === 0) {
        return idx + 2;
      }
      idx += 2;
    }
    return payload.length;
  }
  while (idx < payload.length && payload[idx] !== 0) {
    idx += 1;
  }
  return Math.min(payload.length, idx + 1);
}

function parseSyltFrame(payload: Uint8Array): string | undefined {
  // ID3v2 SYLT: 1 byte encoding + 3 bytes language + 1 byte timestamp format + 1 byte content type + descriptor + (text + 4-byte BE ms)*
  if (payload.length < 8) return undefined;
  const encoding = payload[0];
  const timestampFormat = payload[4];
  const contentType = payload[5];
  if (timestampFormat !== 2) return undefined; // 0x02 = milliseconds
  if (contentType !== 1 && contentType !== 2 && contentType !== 0) return undefined;

  let idx = skipNullTerminatedString(payload, 6, encoding);
  const events: Array<{ text: string; timeMs: number }> = [];

  while (idx < payload.length) {
    let textEnd = idx;
    let nextIdx = payload.length;
    if (encoding === 1 || encoding === 2) {
      while (textEnd + 1 < payload.length) {
        if (payload[textEnd] === 0 && payload[textEnd + 1] === 0) {
          nextIdx = textEnd + 2;
          break;
        }
        textEnd += 2;
      }
    } else {
      while (textEnd < payload.length && payload[textEnd] !== 0) {
        textEnd += 1;
      }
      nextIdx = textEnd + 1;
    }

    if (nextIdx + 4 > payload.length) break;
    const text = decodeEncodedBytesRaw(encoding, payload.subarray(idx, textEnd));
    const timeMs = readUint32BE(payload, nextIdx);
    events.push({ text, timeMs });
    idx = nextIdx + 4;
  }

  if (events.length === 0) return undefined;

  const hasNewlines = events.some((ev) => /[\r\n]/.test(ev.text));
  const avgWords =
    events.reduce((sum, ev) => sum + ev.text.trim().split(/\s+/).filter(Boolean).length, 0) /
    events.length;

  const lrcLines: string[] = [];

  if (hasNewlines) {
    let lineParts: Array<{ text: string; timeMs: number }> = [];
    const flushLine = (boundaryMs?: number) => {
      const nonEmpty = lineParts.filter((p) => p.text.trim().length > 0);
      if (nonEmpty.length > 0) {
        const lineStart = nonEmpty[0].timeMs;
        if (nonEmpty.length === 1) {
          lrcLines.push(`${formatSyltTimestamp(lineStart, '[', ']')}${nonEmpty[0].text.trim()}`);
        } else {
          const joinedWords = nonEmpty
            .map((p) => `${formatSyltTimestamp(p.timeMs, '<', '>')}${p.text.trim()}`)
            .join(' ');
          lrcLines.push(`${formatSyltTimestamp(lineStart, '[', ']')}${joinedWords}`);
        }
      } else if (typeof boundaryMs === 'number') {
        lrcLines.push(formatSyltTimestamp(boundaryMs, '[', ']'));
      }
      lineParts = [];
    };

    for (const ev of events) {
      const segments = ev.text.split(/\r?\n/);
      for (let s = 0; s < segments.length; s += 1) {
        if (segments[s].length > 0) {
          lineParts.push({ text: segments[s], timeMs: ev.timeMs });
        }
        if (s < segments.length - 1) {
          flushLine(ev.timeMs);
        }
      }
    }
    flushLine();
  } else if (avgWords >= 2.2) {
    for (const ev of events) {
      const clean = ev.text.trim();
      lrcLines.push(
        clean
          ? `${formatSyltTimestamp(ev.timeMs, '[', ']')}${clean}`
          : formatSyltTimestamp(ev.timeMs, '[', ']')
      );
    }
  } else {
    // Word-by-word SYLT without embedded newlines: group into natural phrase lines
    let group: Array<{ text: string; timeMs: number }> = [];
    const flushGroup = () => {
      if (group.length === 0) return;
      const startMs = group[0].timeMs;
      const body = group
        .map((p) => `${formatSyltTimestamp(p.timeMs, '<', '>')}${p.text}`)
        .join(' ');
      lrcLines.push(`${formatSyltTimestamp(startMs, '[', ']')}${body}`);
      group = [];
    };

    for (const ev of events) {
      const clean = ev.text.trim();
      if (!clean) {
        flushGroup();
        lrcLines.push(formatSyltTimestamp(ev.timeMs, '[', ']'));
        continue;
      }
      if (group.length > 0) {
        const gapMs = ev.timeMs - group[group.length - 1].timeMs;
        if (gapMs > 1800 || group.length >= 7) {
          flushGroup();
        }
      }
      group.push({ text: clean, timeMs: ev.timeMs });
    }
    flushGroup();
  }

  const joined = lrcLines.join('\n').trim();
  return joined.length > 0 ? joined : undefined;
}

function parseUsltFrame(payload: Uint8Array): string | undefined {
  // ID3v2 USLT: 1 byte encoding + 3 bytes language + null-terminated descriptor + lyrics text
  if (payload.length < 5) return undefined;
  const encoding = payload[0];
  const idx = skipNullTerminatedString(payload, 4, encoding);

  if (idx >= payload.length) return undefined;
  const text = decodeEncodedBytes(encoding, payload.subarray(idx));
  return text.length > 0 ? text : undefined;
}

function parseApicFrame(payload: Uint8Array): string | undefined {
  if (payload.length < 4) return undefined;
  const encoding = payload[0];
  let idx = 1;

  // Read MIME type (null-terminated ASCII)
  const mimeStart = idx;
  while (idx < payload.length && payload[idx] !== 0) {
    idx += 1;
  }
  const mime =
    new TextDecoder('ascii').decode(payload.subarray(mimeStart, idx)).trim() || 'image/jpeg';
  idx += 1; // skip null
  if (idx >= payload.length) return undefined;

  // Skip picture type byte
  idx += 1;

  // Skip description (terminated by 1 or 2 null bytes depending on encoding)
  if (encoding === 1 || encoding === 2) {
    while (idx + 1 < payload.length) {
      if (payload[idx] === 0 && payload[idx + 1] === 0) {
        idx += 2;
        break;
      }
      idx += 2;
    }
  } else {
    while (idx < payload.length && payload[idx] !== 0) {
      idx += 1;
    }
    idx += 1;
  }

  if (idx >= payload.length) return undefined;
  const imageBytes = payload.subarray(idx);
  if (imageBytes.length < 16 || imageBytes.length > 2_500_000) return undefined;

  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < imageBytes.length; i += chunkSize) {
    binary += String.fromCharCode(...imageBytes.subarray(i, i + chunkSize));
  }
  const safeMime = mime.startsWith('image/') ? mime : 'image/jpeg';
  return `data:${safeMime};base64,${btoa(binary)}`;
}

export async function parseMp3Metadata(blob: Blob): Promise<ParsedId3Tags> {
  const tags: ParsedId3Tags = {};

  try {
    const headSlice = blob.slice(0, Math.min(blob.size, 524_288));
    const headBytes = new Uint8Array(await headSlice.arrayBuffer());

    if (
      headBytes.length >= 10 &&
      headBytes[0] === 0x49 &&
      headBytes[1] === 0x44 &&
      headBytes[2] === 0x33
    ) {
      const majorVersion = headBytes[3];
      const tagSize = readSynchsafeInt(headBytes, 6);
      const limit = Math.min(headBytes.length, 10 + tagSize);
      let offset = 10;

      if (majorVersion === 3 || majorVersion === 4) {
        let syltLyrics: string | undefined;
        let usltLyrics: string | undefined;

        while (offset + 10 <= limit) {
          const frameId = String.fromCharCode(
            headBytes[offset],
            headBytes[offset + 1],
            headBytes[offset + 2],
            headBytes[offset + 3]
          );
          if (!/^[A-Z0-9]{4}$/.test(frameId)) break;

          const frameSize =
            majorVersion === 4
              ? readSynchsafeInt(headBytes, offset + 4)
              : readUint32BE(headBytes, offset + 4);
          if (frameSize <= 0 || offset + 10 + frameSize > limit) break;

          const payload = headBytes.subarray(offset + 10, offset + 10 + frameSize);
          if (frameId === 'TIT2' && !tags.title) {
            tags.title = decodeTextPayload(payload) || undefined;
          } else if (frameId === 'TPE1' && !tags.artist) {
            tags.artist = decodeTextPayload(payload) || undefined;
          } else if (frameId === 'TALB' && !tags.album) {
            tags.album = decodeTextPayload(payload) || undefined;
          } else if (frameId === 'SYLT' && !syltLyrics) {
            syltLyrics = parseSyltFrame(payload);
          } else if (frameId === 'USLT' && !usltLyrics) {
            usltLyrics = parseUsltFrame(payload);
          } else if (frameId === 'APIC' && !tags.artworkDataUrl) {
            tags.artworkDataUrl = parseApicFrame(payload);
          }

          offset += 10 + frameSize;
        }

        tags.lyrics = syltLyrics || usltLyrics;
      }
    }

    // Fallback to ID3v1 at end of file if title or artist missing
    if ((!tags.title || !tags.artist) && blob.size >= 128) {
      const tailSlice = blob.slice(blob.size - 128, blob.size);
      const tailBytes = new Uint8Array(await tailSlice.arrayBuffer());
      if (tailBytes[0] === 0x54 && tailBytes[1] === 0x41 && tailBytes[2] === 0x47) {
        const decoder = new TextDecoder('iso-8859-1');
        if (!tags.title) {
          const v1Title = decoder.decode(tailBytes.subarray(3, 33)).replace(/\0+$/g, '').trim();
          if (v1Title) tags.title = v1Title;
        }
        if (!tags.artist) {
          const v1Artist = decoder.decode(tailBytes.subarray(33, 63)).replace(/\0+$/g, '').trim();
          if (v1Artist) tags.artist = v1Artist;
        }
        if (!tags.album) {
          const v1Album = decoder.decode(tailBytes.subarray(63, 93)).replace(/\0+$/g, '').trim();
          if (v1Album) tags.album = v1Album;
        }
      }
    }
  } catch {
    // Gracefully fallback to filename parsing
  }

  return tags;
}

export function probeAudioDuration(objectUrl: string): Promise<number> {
  return new Promise((resolve) => {
    const probe = new Audio();
    probe.preload = 'metadata';
    const done = (val: number) => {
      probe.removeAttribute('src');
      probe.load();
      resolve(val);
    };
    const timer = setTimeout(() => done(0), 2500);
    probe.onloadedmetadata = () => {
      clearTimeout(timer);
      const dur = Number.isFinite(probe.duration) ? Math.round(probe.duration) : 0;
      done(dur);
    };
    probe.onerror = () => {
      clearTimeout(timer);
      done(0);
    };
    probe.src = objectUrl;
  });
}
