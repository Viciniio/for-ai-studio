import { AiMoveTelemetry, MatchOutcome, MatchRecord } from './matchLog';

export const MATCH_ID_RE = /^[a-zA-Z0-9_\-]{3,80}$/;
export const HEX_KEY_RE = /^[a-fA-F0-9]{1,20}$/;
export const LOSS_ID_RE = /^[MP]_[a-fA-F0-9]{1,20}(_[0-8])?$/;
export const BOARD_DOC_RE = /^[012]{63}_[12]$/;

export function clampInt(val: number, min: number, max: number): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeMatchId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80);
  if (cleaned.length >= 3 && MATCH_ID_RE.test(cleaned)) return cleaned;
  return `m-${cleaned || '000'}`.slice(0, 80);
}

export function formatAiEvalSummary(aiMoves: readonly AiMoveTelemetry[]): string {
  if (!Array.isArray(aiMoves) || aiMoves.length === 0) return '';
  return aiMoves
    .map((m) => `p${m.ply}:${m.place}(sc=${m.score},d=${m.depth},${m.source})`)
    .join(' ')
    .slice(0, 6000);
}

export function parseAiEvalSummary(summary: string): AiMoveTelemetry[] {
  if (!summary) return [];
  const out: AiMoveTelemetry[] = [];
  const re = /p(\d+):([a-i][1-7])\(sc=(-?\d+),d=(\d+),([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(summary)) !== null) {
    const ply = Number(match[1]);
    const place = match[2];
    const col = place.charCodeAt(0) - 97;
    if (!Number.isInteger(ply) || col < 0 || col > 8) continue;
    out.push({
      ply,
      move: col,
      place,
      score: Number(match[3]) || 0,
      depth: Number(match[4]) || 0,
      thinkingMs: 0,
      source: match[5] || 'search',
    });
  }
  return out;
}

export function boardKeyToDocId(boardKey: string): string | null {
  const docId = boardKey.replace(':', '_');
  return BOARD_DOC_RE.test(docId) ? docId : null;
}

export function docIdToBoardKey(docId: string): string | null {
  if (!BOARD_DOC_RE.test(docId)) return null;
  return `${docId.slice(0, 63)}:${docId.slice(64)}`;
}

export function buildClientMoveSig(move: number, source: string, score: number, depth: number): string {
  const m = clampInt(move, 0, 8);
  const src = (source || 'search').slice(0, 40) || 'search';
  const sc = clampInt(score, -200000, 200000);
  const d = clampInt(depth, 0, 64);
  return `${m}:${src}:${sc}:${d}`;
}

export function mergeUnifiedMatches(records: readonly MatchRecord[]): MatchRecord[] {
  const unifiedMatches = new Map<string, MatchRecord>();
  for (const m of records) {
    if (!m?.matchId || !Array.isArray(m.moves) || m.moves.length === 0) continue;
    const id = sanitizeMatchId(m.matchId);
    const prev = unifiedMatches.get(id);
    if (!prev) {
      unifiedMatches.set(id, { ...m, matchId: id });
      continue;
    }
    const prevTerminal = prev.outcome !== 'incomplete';
    const nextTerminal = m.outcome !== 'incomplete';
    if (prevTerminal && !nextTerminal) {
      continue;
    }
    if (!prevTerminal && nextTerminal) {
      unifiedMatches.set(id, { ...m, matchId: id });
      continue;
    }
    if (m.moves.length > prev.moves.length) {
      unifiedMatches.set(id, { ...m, matchId: id });
      continue;
    }
    if (m.moves.length === prev.moves.length) {
      const prevInv = prev.invalidatedPlies?.length ?? 0;
      const nextInv = m.invalidatedPlies?.length ?? 0;
      const prevAi = prev.aiMoves?.length ?? 0;
      const nextAi = m.aiMoves?.length ?? 0;
      if (nextInv > prevInv || (nextInv === prevInv && nextAi >= prevAi)) {
        unifiedMatches.set(id, { ...m, matchId: id });
      }
    }
  }
  return Array.from(unifiedMatches.values());
}

export function isPermissionDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return typeof error === 'string' && error.toLowerCase().includes('permission');
  }
  const err = error as { code?: unknown; message?: unknown };
  if (typeof err.code === 'string' && err.code.includes('permission-denied')) {
    return true;
  }
  if (typeof err.message === 'string') {
    const msg = err.message.toLowerCase();
    return msg.includes('missing or insufficient permissions') || msg.includes('permission-denied');
  }
  return false;
}

export function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return typeof error === 'string' && error.toLowerCase().includes('no document to update');
  }
  const err = error as { code?: unknown; message?: unknown };
  if (typeof err.code === 'string' && err.code.includes('not-found')) {
    return true;
  }
  if (typeof err.message === 'string') {
    const msg = err.message.toLowerCase();
    return msg.includes('no document to update') || msg.includes('not-found');
  }
  return false;
}

export interface KnownMatchMeta {
  outcome: MatchOutcome;
  len: number;
  invLen: number;
  evalSummary: string;
}

export function shouldUpdateExistingMatch(
  existing: KnownMatchMeta,
  incoming: KnownMatchMeta
): boolean {
  if (existing.outcome !== 'incomplete' && incoming.outcome === 'incomplete') return false;
  if (incoming.len < existing.len) return false;
  return !(
    existing.outcome === incoming.outcome &&
    existing.len === incoming.len &&
    existing.invLen === incoming.invLen &&
    existing.evalSummary === incoming.evalSummary
  );
}
