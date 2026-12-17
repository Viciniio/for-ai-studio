import {
  GamePosition,
  HEIGHT,
  WIDTH,
  applyMove,
  createEmptyPosition,
  mirrorColumn,
} from './rules';

export const MOVE_CACHE_STORAGE_KEY = 'c5_learned_move_cache_v6';
export const MOVE_CACHE_TOMBSTONES_KEY = 'c5_move_cache_tombstones_v1';
const MAX_CACHE_ENTRIES = 600;
const MAX_TOMBSTONES = 400;

const INSTANT_SOURCES = new Set([
  'opening_book',
  'experience_instant',
  'win_in_1',
  'forced_block',
  'forced_single_legal',
  'only_safe_move',
  'double_threat_fork',
]);

export interface CachedMoveRecord {
  move: number;
  source: string;
  score: number;
  depth: number;
}

interface StoredCacheEntry extends CachedMoveRecord {
  ts?: number;
}

export function isCacheableEngineResult(
  source: string | undefined,
  depth = 0,
  score = 0
): boolean {
  if (typeof source !== 'string') return false;
  if (INSTANT_SOURCES.has(source)) return true;
  if (source === 'search') {
    return depth >= 13 || Math.abs(score) >= 90000;
  }
  return false;
}

export function canonicalMovesKey(moves: readonly number[]): { key: string; mirrored: boolean } {
  if (moves.length === 0) {
    return { key: '-', mirrored: false };
  }
  let forward = '';
  let flipped = '';
  for (let i = 0; i < moves.length; i++) {
    const col = moves[i];
    forward += String(col);
    flipped += String(mirrorColumn(col));
  }
  if (flipped < forward) {
    return { key: flipped, mirrored: true };
  }
  return { key: forward, mirrored: false };
}

export function canonicalBoardKey(pos: GamePosition): { key: string; mirrored: boolean } {
  let forward = '';
  let flipped = '';
  for (let c = 0; c < WIDTH; c++) {
    const fc = WIDTH - 1 - c;
    const base = c * HEIGHT;
    const fbase = fc * HEIGHT;
    for (let r = 0; r < HEIGHT; r++) {
      forward += String(pos.board[base + r]);
      flipped += String(pos.board[fbase + r]);
    }
  }
  const suffix = `:${pos.toMove}`;
  if (flipped < forward) {
    return { key: flipped + suffix, mirrored: true };
  }
  return { key: forward + suffix, mirrored: false };
}

export function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(8000, Math.max(750, Math.round(seconds * 1000)));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const delta = targetMs - Date.now();
    if (delta > 0) {
      return Math.min(8000, Math.max(750, delta));
    }
  }
  return null;
}

export function computeRetryDelayMs(
  status: number | null,
  attempt: number,
  retryAfterHeader: string | null = null
): number {
  const parsed = parseRetryAfterMs(retryAfterHeader);
  if (parsed !== null) return parsed;
  if (status === 429) {
    const schedule = [800, 1800, 3200, 5000];
    return schedule[Math.min(attempt, schedule.length - 1)];
  }
  const generalSchedule = [700, 1500, 2800, 4200];
  return generalSchedule[Math.min(attempt, generalSchedule.length - 1)];
}

function getSafeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export class DeterministicMoveCache {
  private map = new Map<string, StoredCacheEntry>();
  private tombstones = new Map<string, number>();
  private hydrated = false;
  private lastLoadedRaw: string | null = null;
  private lastLoadedTombRaw: string | null = null;
  private monotonicClock = 0;

  private nextTs(): number {
    const now = Date.now();
    this.monotonicClock = Math.max(now, this.monotonicClock + 1);
    return this.monotonicClock;
  }

  private mergeEntry(key: string, record: StoredCacheEntry): boolean {
    const tombTs = this.tombstones.get(key) ?? 0;
    const entryTs = typeof record.ts === 'number' && Number.isFinite(record.ts) ? record.ts : 0;
    if (tombTs > 0 && entryTs <= tombTs) {
      return false;
    }

    const existing = this.map.get(key);
    if (existing) {
      const existingMate = Math.abs(existing.score) >= 90000;
      const nextMate = Math.abs(record.score) >= 90000;
      if (existingMate && !nextMate) return false;
      if (!nextMate && existing.depth >= record.depth && existing.move === record.move) return false;
      if (!nextMate && existing.depth > record.depth && !INSTANT_SOURCES.has(record.source)) return false;
      this.map.delete(key);
    } else if (this.map.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }

    this.map.set(key, {
      move: record.move,
      source: record.source,
      score: record.score,
      depth: record.depth,
      ts: entryTs || this.nextTs(),
    });
    return true;
  }

  public syncFromStorage(): void {
    const storage = getSafeLocalStorage();
    if (!storage) {
      this.hydrated = true;
      return;
    }

    try {
      const tombRaw = storage.getItem(MOVE_CACHE_TOMBSTONES_KEY);
      if (tombRaw && (!this.hydrated || tombRaw !== this.lastLoadedTombRaw)) {
        this.lastLoadedTombRaw = tombRaw;
        const parsedTombs = JSON.parse(tombRaw) as Record<string, unknown> | null;
        if (parsedTombs && typeof parsedTombs === 'object') {
          for (const [k, rawTs] of Object.entries(parsedTombs)) {
            const ts = Number(rawTs);
            if (!Number.isFinite(ts) || ts <= 0) continue;
            const prevTomb = this.tombstones.get(k) ?? 0;
            if (ts > prevTomb) {
              this.tombstones.set(k, ts);
            }
            const cur = this.map.get(k);
            if (cur && (cur.ts ?? 0) <= Math.max(ts, prevTomb)) {
              this.map.delete(k);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt tombstone storage
    }

    try {
      const raw = storage.getItem(MOVE_CACHE_STORAGE_KEY);
      if (raw && (!this.hydrated || raw !== this.lastLoadedRaw)) {
        this.lastLoadedRaw = raw;
        const parsed = JSON.parse(raw) as Record<string, StoredCacheEntry> | null;
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            if (
              v &&
              Number.isInteger(v.move) &&
              v.move >= 0 &&
              v.move < WIDTH &&
              typeof v.source === 'string'
            ) {
              this.mergeEntry(k, v);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt cache storage
    }

    this.hydrated = true;
  }

  private persist(saveTombstones = false): void {
    const storage = getSafeLocalStorage();
    if (!storage) return;
    try {
      const obj: Record<string, StoredCacheEntry> = {};
      for (const [k, v] of this.map.entries()) {
        obj[k] = v;
      }
      const json = JSON.stringify(obj);
      storage.setItem(MOVE_CACHE_STORAGE_KEY, json);
      this.lastLoadedRaw = json;

      if (saveTombstones) {
        if (this.tombstones.size > MAX_TOMBSTONES) {
          const sorted = Array.from(this.tombstones.entries()).sort((a, b) => a[1] - b[1]);
          const trimmed = sorted.slice(sorted.length - MAX_TOMBSTONES);
          this.tombstones = new Map(trimmed);
        }
        const tombObj: Record<string, number> = {};
        for (const [k, ts] of this.tombstones.entries()) {
          tombObj[k] = ts;
        }
        const tombJson = JSON.stringify(tombObj);
        storage.setItem(MOVE_CACHE_TOMBSTONES_KEY, tombJson);
        this.lastLoadedTombRaw = tombJson;
      }
    } catch {
      // Ignore storage quota or access errors
    }
  }

  public get(pos: GamePosition): CachedMoveRecord | null {
    this.syncFromStorage();
    const { key, mirrored } = canonicalBoardKey(pos);
    const entry = this.map.get(key);
    if (!entry) return null;
    const actualMove = mirrored ? mirrorColumn(entry.move) : entry.move;
    if (actualMove < 0 || actualMove >= WIDTH || pos.heights[actualMove] >= HEIGHT) {
      return null;
    }
    return {
      move: actualMove,
      source: entry.source,
      score: entry.score,
      depth: entry.depth,
    };
  }

  public set(pos: GamePosition, record: CachedMoveRecord): void {
    if (!isCacheableEngineResult(record.source, record.depth, record.score)) return;
    if (!Number.isInteger(record.move) || record.move < 0 || record.move >= WIDTH) return;
    this.syncFromStorage();
    const { key, mirrored } = canonicalBoardKey(pos);
    const canonicalMove = mirrored ? mirrorColumn(record.move) : record.move;
    const existing = this.map.get(key);
    if (existing) {
      const existingMate = Math.abs(existing.score) >= 90000;
      const nextMate = Math.abs(record.score) >= 90000;
      if (existingMate && !nextMate) return;
      if (!nextMate && existing.depth > record.depth && !INSTANT_SOURCES.has(record.source)) return;
      this.map.delete(key);
    } else if (this.map.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    const hadTomb = this.tombstones.delete(key);
    this.map.set(key, {
      move: canonicalMove,
      source: record.source,
      score: record.score,
      depth: record.depth,
      ts: this.nextTs(),
    });
    this.persist(hadTomb);
  }

  public forgetLostLine(
    moves: readonly number[],
    loserSide: 1 | 2,
    targetPlies?: readonly number[] | 'all'
  ): number {
    this.syncFromStorage();
    const loserParity = loserSide - 1;
    const forgetSet = new Set<number>();

    if (targetPlies === 'all') {
      for (let t = 0; t < moves.length; t++) {
        if ((t & 1) === loserParity) forgetSet.add(t);
      }
    } else if (Array.isArray(targetPlies)) {
      for (const t of targetPlies) {
        if (Number.isInteger(t) && t >= 0 && t < moves.length) forgetSet.add(t);
      }
    } else {
      for (let t = moves.length - 1; t >= 0 && forgetSet.size < 3; t--) {
        if ((t & 1) === loserParity) forgetSet.add(t);
      }
    }

    if (forgetSet.size === 0) return 0;

    let removed = 0;
    let tombChanged = false;
    let cur = createEmptyPosition();
    for (let t = 0; t < moves.length; t++) {
      if (forgetSet.has(t)) {
        const { key } = canonicalBoardKey(cur);
        if (this.map.delete(key)) {
          removed++;
        }
        this.tombstones.set(key, this.nextTs());
        tombChanged = true;
      }
      if (cur.isTerminal) break;
      cur = applyMove(cur, moves[t]);
    }

    if (removed > 0 || tombChanged) {
      this.persist(tombChanged);
    }
    return removed;
  }

  public collectKeysForLine(
    moves: readonly number[],
    loserSide: 1 | 2,
    targetPlies?: readonly number[] | 'all'
  ): string[] {
    const loserParity = loserSide - 1;
    const forgetSet = new Set<number>();
    if (targetPlies === 'all') {
      for (let t = 0; t < moves.length; t++) {
        if ((t & 1) === loserParity) forgetSet.add(t);
      }
    } else if (Array.isArray(targetPlies)) {
      for (const t of targetPlies) {
        if (Number.isInteger(t) && t >= 0 && t < moves.length) forgetSet.add(t);
      }
    } else {
      for (let t = moves.length - 1; t >= 0 && forgetSet.size < 3; t--) {
        if ((t & 1) === loserParity) forgetSet.add(t);
      }
    }
    const keys: string[] = [];
    let cur = createEmptyPosition();
    for (let t = 0; t < moves.length; t++) {
      if (forgetSet.has(t)) {
        keys.push(canonicalBoardKey(cur).key);
      }
      if (cur.isTerminal) break;
      cur = applyMove(cur, moves[t]);
    }
    return keys;
  }

  public exportEntries(): Array<{ boardKey: string; record: CachedMoveRecord }> {
    this.syncFromStorage();
    return Array.from(this.map.entries()).map(([boardKey, record]) => ({
      boardKey,
      record: {
        move: record.move,
        source: record.source,
        score: record.score,
        depth: record.depth,
      },
    }));
  }

  public mergeEntries(entries: ReadonlyArray<{ boardKey: string; record: CachedMoveRecord }>): number {
    this.syncFromStorage();
    let changed = 0;
    for (const { boardKey, record } of entries) {
      if (
        !boardKey ||
        !record ||
        !Number.isInteger(record.move) ||
        record.move < 0 ||
        record.move >= WIDTH ||
        typeof record.source !== 'string'
      ) {
        continue;
      }
      if (this.mergeEntry(boardKey, { ...record, ts: this.nextTs() })) {
        changed++;
      }
    }
    if (changed > 0) {
      this.persist(false);
    }
    return changed;
  }
}
