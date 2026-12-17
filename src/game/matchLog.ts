import {
  Player,
  applyMove,
  createEmptyPosition,
  formatPlace,
} from './rules';

export const MATCH_HISTORY_STORAGE_KEY = 'c5_match_history_v1';
const MAX_LOCAL_MATCHES = 200;

export type MatchOutcome = 'ai_loss' | 'draw' | 'ai_win' | 'incomplete';

export interface AiMoveTelemetry {
  ply: number;
  move: number;
  place: string;
  score: number;
  depth: number;
  thinkingMs: number;
  source: string;
}

export interface MatchRecord {
  matchId: string;
  timestamp: string;
  outcome: MatchOutcome;
  aiSide: Player;
  humanSide: Player;
  moves: number[];
  places: string[];
  ply: number;
  aiMoves: AiMoveTelemetry[];
  invalidatedPlies?: number[];
}

export function buildPlacesFromMoves(moves: readonly number[]): string[] {
  const places: string[] = [];
  let pos = createEmptyPosition();
  for (let i = 0; i < moves.length; i++) {
    const col = moves[i];
    if (pos.isTerminal) break;
    const row = pos.heights[col];
    places.push(formatPlace(col, row));
    pos = applyMove(pos, col);
  }
  return places;
}

function normalizeMatchRecord(raw: unknown): MatchRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<MatchRecord>;
  if (typeof r.matchId !== 'string' || !r.matchId || !Array.isArray(r.moves) || r.moves.length === 0) {
    return null;
  }
  const moves = r.moves.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 8).slice(0, 63);
  if (moves.length === 0) return null;
  const aiSide: Player = r.aiSide === 1 ? 1 : 2;
  const humanSide: Player = aiSide === 1 ? 2 : 1;
  const outcome: MatchOutcome =
    r.outcome === 'ai_win' || r.outcome === 'ai_loss' || r.outcome === 'draw' || r.outcome === 'incomplete'
      ? r.outcome
      : 'incomplete';
  const places =
    Array.isArray(r.places) && r.places.length === moves.length && r.places.every((p) => typeof p === 'string')
      ? r.places
      : buildPlacesFromMoves(moves);
  const timestamp = typeof r.timestamp === 'string' && r.timestamp.length > 0 ? r.timestamp : '';
  const aiMoves = Array.isArray(r.aiMoves) ? r.aiMoves : [];
  const invalidatedPlies = Array.isArray(r.invalidatedPlies)
    ? r.invalidatedPlies.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 63)
    : undefined;
  return {
    matchId: r.matchId,
    timestamp,
    outcome,
    aiSide,
    humanSide,
    moves,
    places,
    ply: moves.length,
    aiMoves,
    invalidatedPlies,
  };
}

function getSafeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export class MatchHistoryStore {
  private records = new Map<string, MatchRecord>();
  private hydrated = false;
  private lastLoadedRaw: string | null = null;

  private mergeIntoRecords(incoming: readonly unknown[]): number {
    let changed = 0;
    const rankOutcome = (o: MatchOutcome): number => (o === 'incomplete' ? 0 : 1);
    for (const rawRec of incoming) {
      const rec = normalizeMatchRecord(rawRec);
      if (!rec) continue;
      const prev = this.records.get(rec.matchId);
      if (!prev) {
        this.records.set(rec.matchId, rec);
        changed++;
        continue;
      }
      const keepPrevOutcome = rankOutcome(prev.outcome) > rankOutcome(rec.outcome);
      const keepPrevMoves = prev.moves.length > rec.moves.length;
      const prevTs = prev.timestamp || '';
      const recTs = rec.timestamp || '';
      const merged: MatchRecord = {
        ...prev,
        ...rec,
        outcome: keepPrevOutcome ? prev.outcome : rec.outcome,
        moves: keepPrevMoves ? prev.moves : rec.moves,
        places: keepPrevMoves ? prev.places : rec.places,
        ply: keepPrevMoves ? prev.ply : rec.ply,
        aiMoves: prev.aiMoves.length >= rec.aiMoves.length ? prev.aiMoves : rec.aiMoves,
        invalidatedPlies:
          (rec.invalidatedPlies?.length ?? 0) >= (prev.invalidatedPlies?.length ?? 0)
            ? rec.invalidatedPlies
            : prev.invalidatedPlies,
        timestamp: prevTs && recTs ? (prevTs < recTs ? prevTs : recTs) : prevTs || recTs,
      };
      if (
        merged.outcome !== prev.outcome ||
        merged.moves.length !== prev.moves.length ||
        merged.aiMoves.length !== prev.aiMoves.length ||
        (merged.invalidatedPlies?.length ?? 0) !== (prev.invalidatedPlies?.length ?? 0)
      ) {
        this.records.set(rec.matchId, merged);
        changed++;
      }
    }
    if (changed > 0 && this.records.size > MAX_LOCAL_MATCHES) {
      const sorted = Array.from(this.records.values()).sort((a, b) =>
        String(a.timestamp || '').localeCompare(String(b.timestamp || ''))
      );
      const trimmed = sorted.slice(sorted.length - MAX_LOCAL_MATCHES);
      this.records.clear();
      for (const item of trimmed) this.records.set(item.matchId, item);
    }
    return changed;
  }

  public syncFromStorage(): boolean {
    const storage = getSafeLocalStorage();
    if (!storage) {
      this.hydrated = true;
      return false;
    }
    try {
      const raw = storage.getItem(MATCH_HISTORY_STORAGE_KEY);
      if (!this.hydrated) {
        this.hydrated = true;
        if (!raw) {
          this.lastLoadedRaw = null;
          return false;
        }
        this.lastLoadedRaw = raw;
        const parsed = JSON.parse(raw) as unknown[] | null;
        if (!Array.isArray(parsed)) return false;
        return this.mergeIntoRecords(parsed) > 0;
      }
      if (!raw || raw === this.lastLoadedRaw) return false;
      this.lastLoadedRaw = raw;
      const parsed = JSON.parse(raw) as unknown[] | null;
      if (!Array.isArray(parsed)) return false;
      return this.mergeIntoRecords(parsed) > 0;
    } catch {
      this.hydrated = true;
      return false;
    }
  }

  private persist(): void {
    const storage = getSafeLocalStorage();
    if (!storage) return;
    try {
      const list = Array.from(this.records.values());
      const json = JSON.stringify(list);
      storage.setItem(MATCH_HISTORY_STORAGE_KEY, json);
      this.lastLoadedRaw = json;
    } catch {
      // Ignore quota or storage access errors
    }
  }

  public upsert(record: MatchRecord): void {
    this.syncFromStorage();
    const safeRec = normalizeMatchRecord(record);
    if (!safeRec) return;
    if (this.records.has(safeRec.matchId)) {
      const prev = this.records.get(safeRec.matchId)!;
      const keepPrevOutcome = prev.outcome !== 'incomplete' && safeRec.outcome === 'incomplete';
      const keepPrevMoves = prev.moves.length > safeRec.moves.length;
      this.records.delete(safeRec.matchId);
      this.records.set(safeRec.matchId, {
        ...prev,
        ...safeRec,
        outcome: keepPrevOutcome ? prev.outcome : safeRec.outcome,
        moves: keepPrevMoves ? prev.moves : safeRec.moves,
        places: keepPrevMoves ? prev.places : safeRec.places,
        ply: keepPrevMoves ? prev.ply : safeRec.ply,
        aiMoves: prev.aiMoves.length > safeRec.aiMoves.length ? prev.aiMoves : safeRec.aiMoves,
        invalidatedPlies: safeRec.invalidatedPlies ?? prev.invalidatedPlies,
      });
    } else {
      if (this.records.size >= MAX_LOCAL_MATCHES) {
        const oldest = this.records.keys().next().value;
        if (oldest !== undefined) this.records.delete(oldest);
      }
      this.records.set(safeRec.matchId, safeRec);
    }
    this.persist();
  }

  public mergeMany(incoming: readonly MatchRecord[]): number {
    this.syncFromStorage();
    const changed = this.mergeIntoRecords(incoming);
    if (changed > 0) {
      const sorted = Array.from(this.records.values()).sort((a, b) =>
        String(a.timestamp || '').localeCompare(String(b.timestamp || ''))
      );
      const trimmed = sorted.length > MAX_LOCAL_MATCHES ? sorted.slice(sorted.length - MAX_LOCAL_MATCHES) : sorted;
      this.records.clear();
      for (const item of trimmed) this.records.set(item.matchId, item);
      this.persist();
    }
    return changed;
  }

  public getAll(): MatchRecord[] {
    this.syncFromStorage();
    return Array.from(this.records.values());
  }
}
