export interface ExperienceEntryData {
  keyHex: string;
  rawLine: string;
  bestMove: number;
  score: number;
  depth: number;
  ply: number;
}

export interface LossAvoidanceEntryData {
  entryId: string;
  kind: 'M' | 'P';
  keyHex: string;
  rawLine: string;
  move: number;
  lossCount: number;
  drawCount: number;
  bias: number;
}

const HEX_KEY_RE = /^[a-fA-F0-9]{1,20}$/;

export function parseExperienceLine(line: string): ExperienceEntryData | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.length > 256) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length < 6) return null;
  const keyHex = parts[0].toLowerCase().replace(/^0x/, '');
  if (!HEX_KEY_RE.test(keyHex)) return null;

  const bestMove = Number(parts[1]);
  const score = Number(parts[2]);
  const depth = Number(parts[3]);
  const ply = Number(parts[4]);
  const pvLen = Number(parts[5]);

  if (
    !Number.isInteger(bestMove) || bestMove < 0 || bestMove > 8 ||
    !Number.isInteger(score) || score < -200000 || score > 200000 ||
    !Number.isInteger(depth) || depth < 0 || depth > 64 ||
    !Number.isInteger(ply) || ply < 0 || ply > 63 ||
    !Number.isInteger(pvLen) || pvLen < 0 || pvLen > 16
  ) {
    return null;
  }

  return {
    keyHex,
    rawLine: trimmed,
    bestMove,
    score,
    depth,
    ply,
  };
}

export function shouldReplaceExperience(prev: ExperienceEntryData, next: ExperienceEntryData): boolean {
  const prevMate = Math.abs(prev.score) >= 90000;
  const nextMate = Math.abs(next.score) >= 90000;
  if (nextMate && !prevMate) return true;
  if (prevMate && !nextMate) return false;
  if (nextMate && prevMate) {
    if (next.depth !== prev.depth) return next.depth > prev.depth;
    return Math.abs(next.score) > Math.abs(prev.score);
  }
  if (next.depth !== prev.depth) return next.depth > prev.depth;
  return next.rawLine.length > prev.rawLine.length;
}

export function mergeExperienceText(
  existingText: string,
  incomingLines: readonly string[]
): { text: string; entries: ExperienceEntryData[]; addedOrUpdated: number } {
  const map = new Map<string, ExperienceEntryData>();
  for (const line of existingText.split(/\r?\n/)) {
    const parsed = parseExperienceLine(line);
    if (!parsed) continue;
    const prev = map.get(parsed.keyHex);
    if (!prev || shouldReplaceExperience(prev, parsed)) {
      map.set(parsed.keyHex, parsed);
    }
  }

  let addedOrUpdated = 0;
  for (const line of incomingLines) {
    const parsed = parseExperienceLine(line);
    if (!parsed) continue;
    const prev = map.get(parsed.keyHex);
    if (!prev) {
      map.set(parsed.keyHex, parsed);
      addedOrUpdated++;
    } else if (parsed.rawLine !== prev.rawLine && shouldReplaceExperience(prev, parsed)) {
      map.set(parsed.keyHex, parsed);
      addedOrUpdated++;
    }
  }

  const entries = Array.from(map.values());
  const text =
    '# C5EXP_V2\n' +
    entries.map((e) => e.rawLine).join('\n') +
    (entries.length > 0 ? '\n' : '');

  return { text, entries, addedOrUpdated };
}

export function parseLossLine(line: string): LossAvoidanceEntryData | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.length > 128) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length < 3) return null;

  if (parts[0] === 'M' && parts.length >= 5) {
    const keyHex = parts[1].toLowerCase().replace(/^0x/, '');
    if (!HEX_KEY_RE.test(keyHex)) return null;
    const move = Number(parts[2]);
    const lossCount = Number(parts[3]);
    const drawCount = Number(parts[4]);
    if (
      !Number.isInteger(move) || move < 0 || move > 8 ||
      !Number.isInteger(lossCount) || lossCount < 0 || lossCount > 1000 ||
      !Number.isInteger(drawCount) || drawCount < 0 || drawCount > 1000 ||
      (lossCount === 0 && drawCount === 0)
    ) {
      return null;
    }
    const entryId = `M_${keyHex}_${move}`;
    return {
      entryId,
      kind: 'M',
      keyHex,
      rawLine: `M ${keyHex} ${move} ${lossCount} ${drawCount}`,
      move,
      lossCount,
      drawCount,
      bias: 0,
    };
  }

  if (parts[0] === 'P' && parts.length >= 3) {
    const keyHex = parts[1].toLowerCase().replace(/^0x/, '');
    if (!HEX_KEY_RE.test(keyHex)) return null;
    const bias = Number(parts[2]);
    if (!Number.isInteger(bias) || bias === 0 || bias < -50000 || bias > 50000) {
      return null;
    }
    const entryId = `P_${keyHex}`;
    return {
      entryId,
      kind: 'P',
      keyHex,
      rawLine: `P ${keyHex} ${bias}`,
      move: -1,
      lossCount: 0,
      drawCount: 0,
      bias,
    };
  }

  return null;
}

export function mergeLossEntry(
  prev: LossAvoidanceEntryData,
  next: LossAvoidanceEntryData
): LossAvoidanceEntryData {
  if (prev.kind === 'M' && next.kind === 'M') {
    const lossCount = Math.max(prev.lossCount, next.lossCount);
    const drawCount = Math.max(prev.drawCount, next.drawCount);
    return {
      ...prev,
      lossCount,
      drawCount,
      rawLine: `M ${prev.keyHex} ${prev.move} ${lossCount} ${drawCount}`,
    };
  }
  if (prev.kind === 'P' && next.kind === 'P') {
    const bias = Math.abs(next.bias) > Math.abs(prev.bias) ? next.bias : prev.bias;
    return {
      ...prev,
      bias,
      rawLine: `P ${prev.keyHex} ${bias}`,
    };
  }
  return prev;
}

export function mergeLossText(
  existingText: string,
  incomingLines: readonly string[]
): { text: string; entries: LossAvoidanceEntryData[]; addedOrUpdated: number } {
  const map = new Map<string, LossAvoidanceEntryData>();
  for (const line of existingText.split(/\r?\n/)) {
    const parsed = parseLossLine(line);
    if (!parsed) continue;
    const prev = map.get(parsed.entryId);
    map.set(parsed.entryId, prev ? mergeLossEntry(prev, parsed) : parsed);
  }

  let addedOrUpdated = 0;
  for (const line of incomingLines) {
    const parsed = parseLossLine(line);
    if (!parsed) continue;
    const prev = map.get(parsed.entryId);
    if (!prev) {
      map.set(parsed.entryId, parsed);
      addedOrUpdated++;
    } else {
      const merged = mergeLossEntry(prev, parsed);
      if (merged.rawLine !== prev.rawLine) {
        map.set(parsed.entryId, merged);
        addedOrUpdated++;
      }
    }
  }

  const entries = Array.from(map.values());
  const mLines = entries.filter((e) => e.kind === 'M').map((e) => e.rawLine);
  const pLines = entries.filter((e) => e.kind === 'P').map((e) => e.rawLine);
  const allLines = [...mLines, ...pLines];
  const text =
    '# C5LOSS_V2\n' +
    allLines.join('\n') +
    (allLines.length > 0 ? '\n' : '');

  return { text, entries, addedOrUpdated };
}
