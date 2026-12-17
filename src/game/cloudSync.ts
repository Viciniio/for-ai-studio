import {
  DocumentData,
  DocumentReference,
  Query,
  QueryDocumentSnapshot,
  QuerySnapshot,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  startAfter,
  where,
  writeBatch,
} from 'firebase/firestore';
import { OperationType, db, handleFirestoreError } from '../firebase';
import {
  MatchHistoryStore,
  MatchOutcome,
  MatchRecord,
  buildPlacesFromMoves,
} from './matchLog';
import {
  ExperienceEntryData,
  LossAvoidanceEntryData,
  mergeLossEntry,
  parseExperienceLine,
  parseLossLine,
  shouldReplaceExperience,
} from './memoryCodec';
import { CachedMoveRecord, DeterministicMoveCache } from './moveCache';
import { replayMoves } from './rules';
import {
  HEX_KEY_RE,
  KnownMatchMeta,
  LOSS_ID_RE,
  MATCH_ID_RE,
  boardKeyToDocId,
  buildClientMoveSig,
  clampInt,
  docIdToBoardKey,
  formatAiEvalSummary,
  isNotFoundError,
  isPermissionDeniedError,
  mergeUnifiedMatches,
  parseAiEvalSummary,
  sanitizeMatchId,
  shouldUpdateExistingMatch,
} from './cloudSyncPlanner';

export {
  sanitizeMatchId,
  formatAiEvalSummary,
  parseAiEvalSummary,
  boardKeyToDocId,
  docIdToBoardKey,
};

interface BatchedWriteOp {
  ref: DocumentReference;
  kind: 'set' | 'update';
  setData: Record<string, unknown>;
  updateData: Record<string, unknown>;
  onCommit: () => void;
  resolveExisting?: (existingData: Record<string, unknown>) => 'skip' | 'update';
}

interface CloudSyncBroadcastPatch {
  type: 'known_patch';
  senderId: string;
  uid: string;
  matches?: Array<[string, KnownMatchMeta]>;
  exp?: Array<[string, string]>;
  loss?: Array<[string, string]>;
  clientSet?: Array<[string, string]>;
  clientDel?: string[];
}

const READ_PAGE_SIZE = 1000;
const READ_MAX_PAGES = 20;
const CLOUD_SYNC_CHANNEL = 'c5_cloud_sync_v1';

async function withCrossTabLock<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request(`c5-cloud-sync-${uid}`, fn);
  }
  return fn();
}

function createFetchSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

class CloudSyncController {
  private activeUid: string | null = null;
  private hydratedUid: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  private knownMatches = new Map<string, KnownMatchMeta>();
  private knownExperience = new Map<string, string>();
  private knownLoss = new Map<string, string>();
  private knownClientMoves = new Map<string, string>();
  private readonly tabId = `t-${Math.random().toString(36).slice(2, 10)}`;
  private channel: BroadcastChannel | null = null;

  constructor() {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(CLOUD_SYNC_CHANNEL);
        this.channel.onmessage = (event: MessageEvent<CloudSyncBroadcastPatch>) => {
          const msg = event.data;
          if (!msg || msg.type !== 'known_patch' || msg.senderId === this.tabId) return;
          if (this.activeUid !== msg.uid || this.hydratedUid !== msg.uid) return;
          if (Array.isArray(msg.matches)) {
            for (const [k, v] of msg.matches) {
              const prev = this.knownMatches.get(k);
              if (!prev || shouldUpdateExistingMatch(prev, v)) {
                this.knownMatches.set(k, v);
              }
            }
          }
          if (Array.isArray(msg.exp)) {
            for (const [k, v] of msg.exp) {
              this.knownExperience.set(k, v);
            }
          }
          if (Array.isArray(msg.loss)) {
            for (const [k, v] of msg.loss) {
              this.knownLoss.set(k, v);
            }
          }
          if (Array.isArray(msg.clientSet)) {
            for (const [k, v] of msg.clientSet) {
              this.knownClientMoves.set(k, v);
            }
          }
          if (Array.isArray(msg.clientDel)) {
            for (const k of msg.clientDel) {
              this.knownClientMoves.delete(k);
            }
          }
        };
      } catch {
        this.channel = null;
      }
    }
  }

  private broadcastPatch(patch: Omit<CloudSyncBroadcastPatch, 'type' | 'senderId'>): void {
    if (!this.channel) return;
    const hasContent =
      (patch.matches?.length ?? 0) > 0 ||
      (patch.exp?.length ?? 0) > 0 ||
      (patch.loss?.length ?? 0) > 0 ||
      (patch.clientSet?.length ?? 0) > 0 ||
      (patch.clientDel?.length ?? 0) > 0;
    if (!hasContent) return;
    try {
      this.channel.postMessage({
        type: 'known_patch',
        senderId: this.tabId,
        ...patch,
      } satisfies CloudSyncBroadcastPatch);
    } catch {
      // ignore broadcast errors
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private enqueueForUser<T>(uid: string, fn: () => Promise<T>): Promise<T> {
    return this.enqueue(() => withCrossTabLock(uid, fn));
  }

  private clearKnownState(): void {
    this.hydratedUid = null;
    this.knownMatches.clear();
    this.knownExperience.clear();
    this.knownLoss.clear();
    this.knownClientMoves.clear();
  }

  public resetForUser(uid: string | null): void {
    if (this.activeUid === uid) return;
    this.activeUid = uid;
    this.clearKnownState();
  }

  private async fetchOwnerDocs(
    collectionPath: string,
    uid: string,
    pageSize = READ_PAGE_SIZE,
    maxPages = READ_MAX_PAGES
  ): Promise<QueryDocumentSnapshot<DocumentData>[]> {
    const docs: QueryDocumentSnapshot<DocumentData>[] = [];
    let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;

    for (let page = 0; page < maxPages; page++) {
      if (this.activeUid !== uid) break;
      const q: Query<DocumentData> = lastDoc
        ? query(
            collection(db, collectionPath),
            where('ownerId', '==', uid),
            startAfter(lastDoc),
            limit(pageSize)
          )
        : query(
            collection(db, collectionPath),
            where('ownerId', '==', uid),
            limit(pageSize)
          );
      const snap: QuerySnapshot<DocumentData> = await getDocs(q);
      if (snap.empty) break;
      docs.push(...snap.docs);
      if (snap.docs.length < pageSize) break;
      lastDoc = snap.docs[snap.docs.length - 1];
    }

    return docs;
  }

  private async commitSlice(slice: readonly BatchedWriteOp[]): Promise<void> {
    if (slice.length === 0) return;
    const batch = writeBatch(db);
    for (const op of slice) {
      if (op.kind === 'update') {
        batch.update(op.ref, op.updateData);
      } else {
        batch.set(op.ref, op.setData);
      }
    }
    await batch.commit();
    for (const op of slice) {
      op.onCommit();
    }
  }

  private async resolveOpsAgainstServer(ops: readonly BatchedWriteOp[]): Promise<{
    remainingOps: BatchedWriteOp[];
    changed: boolean;
  }> {
    const snaps = await Promise.all(ops.map((op) => getDoc(op.ref)));
    let changed = false;
    const remainingOps: BatchedWriteOp[] = [];
    for (let idx = 0; idx < ops.length; idx++) {
      const op = ops[idx];
      const snap = snaps[idx];
      const existingData = snap.exists() ? (snap.data() as Record<string, unknown>) : null;
      if (existingData) {
        const action = op.resolveExisting ? op.resolveExisting(existingData) : 'update';
        if (action === 'skip') {
          changed = true;
          continue;
        }
        if (op.kind !== 'update') {
          changed = true;
        }
        remainingOps.push({ ...op, kind: 'update' });
      } else {
        if (op.kind !== 'set') {
          changed = true;
        }
        remainingOps.push({ ...op, kind: 'set' });
      }
    }
    return { remainingOps, changed };
  }

  private async commitSingleOpWithResolution(
    uid: string,
    op: BatchedWriteOp,
    opType: OperationType,
    path: string
  ): Promise<void> {
    let current: BatchedWriteOp | null = { ...op };
    for (let attempt = 0; attempt < 3 && current; attempt++) {
      if (this.activeUid !== uid) return;
      try {
        await this.commitSlice([current]);
        return;
      } catch (err) {
        if (isPermissionDeniedError(err) || isNotFoundError(err)) {
          try {
            const { remainingOps } = await this.resolveOpsAgainstServer([current]);
            if (remainingOps.length === 0) return;
            current = remainingOps[0];
            if (attempt < 2) continue;
          } catch (innerErr) {
            handleFirestoreError(innerErr, opType, path);
          }
        }
        handleFirestoreError(err, opType, path);
      }
    }
  }

  private async commitBatchedWrites(
    uid: string,
    ops: readonly BatchedWriteOp[],
    opType: OperationType,
    path: string
  ): Promise<void> {
    if (ops.length === 0 || this.activeUid !== uid) return;
    const CHUNK = 150;
    for (let i = 0; i < ops.length; i += CHUNK) {
      if (this.activeUid !== uid) return;
      let slice = ops.slice(i, i + CHUNK).map((op) => ({ ...op }));
      let committed = false;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (slice.length === 0 || this.activeUid !== uid) {
          committed = true;
          break;
        }
        try {
          await this.commitSlice(slice);
          committed = true;
          break;
        } catch (error) {
          if (isPermissionDeniedError(error) || isNotFoundError(error)) {
            let resolved: { remainingOps: BatchedWriteOp[]; changed: boolean };
            try {
              resolved = await this.resolveOpsAgainstServer(slice);
            } catch (resolveError) {
              handleFirestoreError(resolveError, opType, path);
            }
            slice = resolved.remainingOps;
            if (slice.length === 0) {
              committed = true;
              break;
            }
            if (resolved.changed && slice.length > 1 && attempt < 2) {
              continue;
            }
            // Fall back to single-op isolation so one stale/conflicting document never blocks valid ops
            for (const singleOp of slice) {
              await this.commitSingleOpWithResolution(uid, singleOp, opType, path);
            }
            committed = true;
            break;
          }
          handleFirestoreError(error, opType, path);
        }
      }

      if (!committed && slice.length > 0) {
        for (const singleOp of slice) {
          await this.commitSingleOpWithResolution(uid, singleOp, opType, path);
        }
      }
    }
  }

  public async runFullSync(
    uid: string,
    matchStore: MatchHistoryStore,
    moveCache: DeterministicMoveCache
  ): Promise<{ expCount: number; lossCount: number; matchCount: number }> {
    return this.enqueueForUser(uid, async () => {
      this.activeUid = uid;
      this.clearKnownState();

      const matchesPath = `users/${uid}/matches`;
      const expPath = `users/${uid}/experience`;
      const lossPath = `users/${uid}/lossAvoidances`;
      const clientPath = `users/${uid}/clientMoves`;

      const cloudMatches: MatchRecord[] = [];
      const cloudExpLines: string[] = [];
      const cloudLossLines: string[] = [];
      const cloudClientMoves: Array<{ boardKey: string; record: CachedMoveRecord }> = [];

      // 1. Paginated parallel cloud reads (loads full collections without truncation)
      try {
        const [matchDocs, expDocs, lossDocs, clientDocs] = await Promise.all([
          this.fetchOwnerDocs(matchesPath, uid),
          this.fetchOwnerDocs(expPath, uid),
          this.fetchOwnerDocs(lossPath, uid),
          this.fetchOwnerDocs(clientPath, uid),
        ]);

        for (const d of matchDocs) {
          const data = d.data() as Record<string, unknown>;
          const matchId = sanitizeMatchId(String(data.matchId || d.id));
          const rawMoves = Array.isArray(data.moves) ? data.moves.map(Number) : [];
          if (rawMoves.length === 0 || rawMoves.length > 63) continue;
          const aiSide: 1 | 2 = data.aiSide === 1 ? 1 : 2;
          const humanSide: 1 | 2 = aiSide === 1 ? 2 : 1;
          const outcome: MatchOutcome =
            data.outcome === 'ai_win' || data.outcome === 'ai_loss' || data.outcome === 'draw' || data.outcome === 'incomplete'
              ? data.outcome
              : 'incomplete';
          const evalSummary = typeof data.aiEvalSummary === 'string' ? data.aiEvalSummary : '';
          const invalidatedPlies = Array.isArray(data.invalidatedPlies)
            ? data.invalidatedPlies.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 63)
            : [];
          const timestamp = typeof data.clientTimestamp === 'string' ? data.clientTimestamp : new Date().toISOString();

          this.knownMatches.set(matchId, {
            outcome,
            len: rawMoves.length,
            invLen: invalidatedPlies.length,
            evalSummary,
          });
          cloudMatches.push({
            matchId,
            timestamp,
            outcome,
            aiSide,
            humanSide,
            moves: rawMoves,
            places: buildPlacesFromMoves(rawMoves),
            ply: rawMoves.length,
            aiMoves: parseAiEvalSummary(evalSummary),
            invalidatedPlies,
          });
        }

        for (const d of expDocs) {
          const data = d.data() as Record<string, unknown>;
          const rawLine = typeof data.rawLine === 'string' ? data.rawLine : '';
          const parsed = parseExperienceLine(rawLine);
          if (parsed) {
            this.knownExperience.set(parsed.keyHex, parsed.rawLine);
            cloudExpLines.push(parsed.rawLine);
          }
        }

        for (const d of lossDocs) {
          const data = d.data() as Record<string, unknown>;
          const rawLine = typeof data.rawLine === 'string' ? data.rawLine : '';
          const parsed = parseLossLine(rawLine);
          if (parsed) {
            this.knownLoss.set(parsed.entryId, parsed.rawLine);
            cloudLossLines.push(parsed.rawLine);
          }
        }

        for (const d of clientDocs) {
          const data = d.data() as Record<string, unknown>;
          const boardKey = docIdToBoardKey(d.id);
          if (!boardKey) continue;
          const move = Number(data.move);
          const source = typeof data.source === 'string' ? data.source : 'search';
          const score = Number(data.score) || 0;
          const depth = Number(data.depth) || 0;
          if (!Number.isInteger(move) || move < 0 || move > 8) continue;
          const sig = buildClientMoveSig(move, source, score, depth);
          this.knownClientMoves.set(d.id, sig);
          cloudClientMoves.push({
            boardKey,
            record: { move, source, score, depth },
          });
        }

        this.hydratedUid = uid;
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, `users/${uid}`);
      }

      if (this.activeUid !== uid) {
        return { expCount: 0, lossCount: 0, matchCount: 0 };
      }

      // 2. Merge Cloud -> Local (client cache & match history)
      if (cloudClientMoves.length > 0) {
        moveCache.mergeEntries(cloudClientMoves);
      }
      if (cloudMatches.length > 0) {
        matchStore.mergeMany(cloudMatches);
      }

      // 3. Hydrate Server C++ engine & disk files with Cloud + Local matches
      const localMatches = matchStore.getAll();
      await fetch('/api/engine-memory/hydrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: createFetchSignal(12000),
        body: JSON.stringify({
          experienceLines: cloudExpLines,
          lossLines: cloudLossLines,
          matches: [...cloudMatches, ...localMatches],
        }),
      }).catch(() => {});

      // 4. Read unified Server + Local state and push any missing/upgraded items back to Firestore
      const memResp = await fetch('/api/engine-memory', {
        cache: 'no-store',
        signal: createFetchSignal(10000),
      }).catch(() => null);
      const serverSnap = memResp && memResp.ok
        ? ((await memResp.json()) as {
            experience?: ExperienceEntryData[];
            lossAvoidances?: LossAvoidanceEntryData[];
            matches?: MatchRecord[];
          })
        : null;

      if (this.activeUid !== uid) {
        return { expCount: 0, lossCount: 0, matchCount: 0 };
      }

      if (serverSnap?.matches?.length) {
        matchStore.mergeMany(serverSnap.matches);
      }

      const unifiedMatches = mergeUnifiedMatches([
        ...(serverSnap?.matches ?? []),
        ...matchStore.getAll(),
      ]);

      const committedMatches: Array<[string, KnownMatchMeta]> = [];
      const committedExp: Array<[string, string]> = [];
      const committedLoss: Array<[string, string]> = [];
      const committedClient: Array<[string, string]> = [];

      const matchOps = this.buildMatchWriteOps(uid, unifiedMatches, committedMatches);
      const expOps = this.buildExperienceWriteOps(uid, serverSnap?.experience ?? [], committedExp);
      const lossOps = this.buildLossWriteOps(uid, serverSnap?.lossAvoidances ?? [], committedLoss);
      const clientOps = this.buildClientMoveWriteOps(uid, moveCache.exportEntries(), committedClient);

      await this.commitBatchedWrites(uid, matchOps, OperationType.WRITE, matchesPath);
      await this.commitBatchedWrites(uid, expOps, OperationType.WRITE, expPath);
      await this.commitBatchedWrites(uid, lossOps, OperationType.WRITE, lossPath);
      await this.commitBatchedWrites(uid, clientOps, OperationType.WRITE, clientPath);

      this.broadcastPatch({
        uid,
        matches: committedMatches,
        exp: committedExp,
        loss: committedLoss,
        clientSet: committedClient,
      });

      return {
        expCount: Math.max(this.knownExperience.size, serverSnap?.experience?.length ?? 0),
        lossCount: Math.max(this.knownLoss.size, serverSnap?.lossAvoidances?.length ?? 0),
        matchCount: unifiedMatches.length,
      };
    });
  }

  private buildMatchWriteOps(
    uid: string,
    records: readonly MatchRecord[],
    committedOut?: Array<[string, KnownMatchMeta]>
  ): BatchedWriteOp[] {
    const ops: BatchedWriteOp[] = [];
    for (const rec of records) {
      const matchId = sanitizeMatchId(rec.matchId);
      if (!MATCH_ID_RE.test(matchId)) continue;
      const moves = rec.moves
        .map((n) => clampInt(n, 0, 8))
        .slice(0, 63);
      if (moves.length === 0) continue;
      try {
        replayMoves(moves);
      } catch {
        continue;
      }

      const aiSide: 1 | 2 = rec.aiSide === 1 ? 1 : 2;
      const humanSide: 1 | 2 = aiSide === 1 ? 2 : 1;
      const outcome: MatchOutcome = rec.outcome;
      const places = buildPlacesFromMoves(moves);
      const aiEvalSummary = formatAiEvalSummary(rec.aiMoves);
      const invalidatedPlies = Array.isArray(rec.invalidatedPlies)
        ? rec.invalidatedPlies.map((n) => clampInt(n, 0, 62)).slice(0, 63)
        : [];
      const rawTs = (rec.timestamp || new Date().toISOString()).slice(0, 40);
      const clientTimestamp = rawTs.length >= 10 ? rawTs : new Date().toISOString();

      const nextMeta: KnownMatchMeta = {
        outcome,
        len: moves.length,
        invLen: invalidatedPlies.length,
        evalSummary: aiEvalSummary,
      };
      const known = this.knownMatches.get(matchId);
      if (known && !shouldUpdateExistingMatch(known, nextMeta)) {
        continue;
      }

      const ref = doc(db, `users/${uid}/matches`, matchId);
      const updateData: Record<string, unknown> = {
        outcome,
        moves,
        places,
        ply: moves.length,
        aiEvalSummary,
        invalidatedPlies,
        clientTimestamp,
        updatedAt: serverTimestamp(),
      };
      const setData: Record<string, unknown> = {
        ownerId: uid,
        matchId,
        aiSide,
        humanSide,
        ...updateData,
        createdAt: serverTimestamp(),
      };

      ops.push({
        ref,
        kind: known ? 'update' : 'set',
        setData,
        updateData,
        onCommit: () => {
          this.knownMatches.set(matchId, nextMeta);
          committedOut?.push([matchId, nextMeta]);
        },
        resolveExisting: (existingData) => {
          const exOutcome: MatchOutcome =
            existingData.outcome === 'ai_win' ||
            existingData.outcome === 'ai_loss' ||
            existingData.outcome === 'draw' ||
            existingData.outcome === 'incomplete'
              ? existingData.outcome
              : 'incomplete';
          const exLen = Array.isArray(existingData.moves) ? existingData.moves.length : 0;
          const exInvLen = Array.isArray(existingData.invalidatedPlies)
            ? existingData.invalidatedPlies.length
            : 0;
          const exEval =
            typeof existingData.aiEvalSummary === 'string' ? existingData.aiEvalSummary : '';
          const exMeta: KnownMatchMeta = {
            outcome: exOutcome,
            len: exLen,
            invLen: exInvLen,
            evalSummary: exEval,
          };
          if (!shouldUpdateExistingMatch(exMeta, nextMeta)) {
            this.knownMatches.set(matchId, exMeta);
            committedOut?.push([matchId, exMeta]);
            return 'skip';
          }
          return 'update';
        },
      });
    }
    return ops;
  }

  private buildExperienceWriteOps(
    uid: string,
    entries: readonly ExperienceEntryData[],
    committedOut?: Array<[string, string]>
  ): BatchedWriteOp[] {
    const deduped = new Map<string, ExperienceEntryData>();
    for (const ent of entries) {
      if (!ent || !HEX_KEY_RE.test(ent.keyHex) || ent.rawLine.length < 7 || ent.rawLine.length > 256) continue;
      const prev = deduped.get(ent.keyHex);
      if (!prev || shouldReplaceExperience(prev, ent)) {
        deduped.set(ent.keyHex, ent);
      }
    }

    const ops: BatchedWriteOp[] = [];
    for (const ent of deduped.values()) {
      const knownRaw = this.knownExperience.get(ent.keyHex);
      if (knownRaw === ent.rawLine) continue;

      const bestMove = clampInt(ent.bestMove, 0, 8);
      const score = clampInt(ent.score, -200000, 200000);
      const depth = clampInt(ent.depth, 0, 64);
      const ply = clampInt(ent.ply, 0, 63);
      const ref = doc(db, `users/${uid}/experience`, ent.keyHex);

      const updateData: Record<string, unknown> = {
        rawLine: ent.rawLine,
        bestMove,
        score,
        depth,
        ply,
        updatedAt: serverTimestamp(),
      };
      const setData: Record<string, unknown> = {
        ownerId: uid,
        keyHex: ent.keyHex,
        ...updateData,
        createdAt: serverTimestamp(),
      };

      ops.push({
        ref,
        kind: knownRaw !== undefined ? 'update' : 'set',
        setData,
        updateData,
        onCommit: () => {
          this.knownExperience.set(ent.keyHex, ent.rawLine);
          committedOut?.push([ent.keyHex, ent.rawLine]);
        },
        resolveExisting: (existingData) => {
          const exRaw = typeof existingData.rawLine === 'string' ? existingData.rawLine : '';
          const exParsed = parseExperienceLine(exRaw);
          if (exParsed) {
            if (exParsed.rawLine === ent.rawLine || !shouldReplaceExperience(exParsed, ent)) {
              this.knownExperience.set(ent.keyHex, exParsed.rawLine);
              committedOut?.push([ent.keyHex, exParsed.rawLine]);
              return 'skip';
            }
          }
          return 'update';
        },
      });
    }
    return ops;
  }

  private buildLossWriteOps(
    uid: string,
    entries: readonly LossAvoidanceEntryData[],
    committedOut?: Array<[string, string]>
  ): BatchedWriteOp[] {
    const deduped = new Map<string, LossAvoidanceEntryData>();
    for (const ent of entries) {
      if (
        !ent ||
        !LOSS_ID_RE.test(ent.entryId) ||
        ent.entryId.length > 30 ||
        !HEX_KEY_RE.test(ent.keyHex) ||
        ent.rawLine.length < 5 ||
        ent.rawLine.length > 128
      ) {
        continue;
      }
      const prev = deduped.get(ent.entryId);
      deduped.set(ent.entryId, prev ? mergeLossEntry(prev, ent) : ent);
    }

    const ops: BatchedWriteOp[] = [];
    for (const ent of deduped.values()) {
      const knownRaw = this.knownLoss.get(ent.entryId);
      if (knownRaw === ent.rawLine) continue;

      const move = clampInt(ent.move, -1, 8);
      const lossCount = clampInt(ent.lossCount, 0, 1000);
      const drawCount = clampInt(ent.drawCount, 0, 1000);
      const bias = clampInt(ent.bias, -50000, 50000);
      const ref = doc(db, `users/${uid}/lossAvoidances`, ent.entryId);

      const updateData: Record<string, unknown> = {
        rawLine: ent.rawLine,
        lossCount,
        drawCount,
        bias,
        updatedAt: serverTimestamp(),
      };
      const setData: Record<string, unknown> = {
        ownerId: uid,
        entryId: ent.entryId,
        kind: ent.kind,
        keyHex: ent.keyHex,
        move,
        ...updateData,
        createdAt: serverTimestamp(),
      };

      ops.push({
        ref,
        kind: knownRaw !== undefined ? 'update' : 'set',
        setData,
        updateData,
        onCommit: () => {
          this.knownLoss.set(ent.entryId, ent.rawLine);
          committedOut?.push([ent.entryId, ent.rawLine]);
        },
        resolveExisting: (existingData) => {
          const exRaw = typeof existingData.rawLine === 'string' ? existingData.rawLine : '';
          const exParsed = parseLossLine(exRaw);
          if (exParsed) {
            const merged = mergeLossEntry(exParsed, ent);
            if (exParsed.rawLine === ent.rawLine || merged.rawLine === exParsed.rawLine) {
              this.knownLoss.set(ent.entryId, exParsed.rawLine);
              committedOut?.push([ent.entryId, exParsed.rawLine]);
              return 'skip';
            }
          }
          return 'update';
        },
      });
    }
    return ops;
  }

  private buildClientMoveWriteOps(
    uid: string,
    entries: ReadonlyArray<{ boardKey: string; record: CachedMoveRecord }>,
    committedOut?: Array<[string, string]>
  ): BatchedWriteOp[] {
    const deduped = new Map<string, CachedMoveRecord>();
    for (const { boardKey, record } of entries) {
      const docId = boardKeyToDocId(boardKey);
      if (!docId || !record) continue;
      deduped.set(docId, record);
    }

    const ops: BatchedWriteOp[] = [];
    for (const [docId, record] of deduped.entries()) {
      const move = clampInt(record.move, 0, 8);
      const source = (record.source || 'search').slice(0, 40) || 'search';
      const score = clampInt(record.score, -200000, 200000);
      const depth = clampInt(record.depth, 0, 64);
      const sig = buildClientMoveSig(move, source, score, depth);
      const knownSig = this.knownClientMoves.get(docId);
      if (knownSig === sig) continue;

      const ref = doc(db, `users/${uid}/clientMoves`, docId);
      const updateData: Record<string, unknown> = {
        move,
        source,
        score,
        depth,
        updatedAt: serverTimestamp(),
      };
      const setData: Record<string, unknown> = {
        ownerId: uid,
        boardKey: docId,
        ...updateData,
        createdAt: serverTimestamp(),
      };

      ops.push({
        ref,
        kind: knownSig !== undefined ? 'update' : 'set',
        setData,
        updateData,
        onCommit: () => {
          this.knownClientMoves.set(docId, sig);
          committedOut?.push([docId, sig]);
        },
        resolveExisting: (existingData) => {
          const exMove = Number(existingData.move);
          const exSource = typeof existingData.source === 'string' ? existingData.source : 'search';
          const exScore = Number(existingData.score) || 0;
          const exDepth = Number(existingData.depth) || 0;
          if (Number.isInteger(exMove) && exMove >= 0 && exMove <= 8) {
            const exSig = buildClientMoveSig(exMove, exSource, exScore, exDepth);
            if (exSig === sig) {
              this.knownClientMoves.set(docId, exSig);
              committedOut?.push([docId, exSig]);
              return 'skip';
            }
          }
          return 'update';
        },
      });
    }
    return ops;
  }

  public async syncMatch(uid: string, record: MatchRecord): Promise<void> {
    return this.enqueueForUser(uid, async () => {
      if (this.activeUid !== uid) return;
      const committedMatches: Array<[string, KnownMatchMeta]> = [];
      const ops = this.buildMatchWriteOps(uid, [record], committedMatches);
      if (this.hydratedUid !== uid && ops.length === 1 && ops[0].kind === 'set') {
        const snap = await getDoc(ops[0].ref).catch(() => null);
        if (snap?.exists()) {
          const action = ops[0].resolveExisting
            ? ops[0].resolveExisting(snap.data() as Record<string, unknown>)
            : 'update';
          if (action === 'skip') return;
          ops[0].kind = 'update';
        }
      }
      await this.commitBatchedWrites(uid, ops, OperationType.WRITE, `users/${uid}/matches`);
      this.broadcastPatch({ uid, matches: committedMatches });
    });
  }

  public async syncClientMove(uid: string, boardKey: string, record: CachedMoveRecord): Promise<void> {
    return this.enqueueForUser(uid, async () => {
      if (this.activeUid !== uid) return;
      const committedClient: Array<[string, string]> = [];
      const ops = this.buildClientMoveWriteOps(uid, [{ boardKey, record }], committedClient);
      if (this.hydratedUid !== uid && ops.length === 1 && ops[0].kind === 'set') {
        const snap = await getDoc(ops[0].ref).catch(() => null);
        if (snap?.exists()) {
          const action = ops[0].resolveExisting
            ? ops[0].resolveExisting(snap.data() as Record<string, unknown>)
            : 'update';
          if (action === 'skip') return;
          ops[0].kind = 'update';
        }
      }
      await this.commitBatchedWrites(uid, ops, OperationType.WRITE, `users/${uid}/clientMoves`);
      this.broadcastPatch({ uid, clientSet: committedClient });
    });
  }

  public async deleteClientMoves(uid: string, boardKeys: readonly string[]): Promise<void> {
    return this.enqueueForUser(uid, async () => {
      if (this.activeUid !== uid || boardKeys.length === 0) return;
      const uniqueIds = Array.from(
        new Set(boardKeys.map((bk) => boardKeyToDocId(bk)).filter((id): id is string => Boolean(id)))
      );
      const deletedIds: string[] = [];
      for (const docId of uniqueIds) {
        if (this.activeUid !== uid) break;
        if (this.hydratedUid === uid && !this.knownClientMoves.has(docId)) continue;
        const ref = doc(db, `users/${uid}/clientMoves`, docId);
        const path = `users/${uid}/clientMoves/${docId}`;
        try {
          const snap = await getDoc(ref);
          if (!snap.exists()) {
            this.knownClientMoves.delete(docId);
            deletedIds.push(docId);
            continue;
          }
          await deleteDoc(ref);
          this.knownClientMoves.delete(docId);
          deletedIds.push(docId);
        } catch (error) {
          if (isNotFoundError(error)) {
            this.knownClientMoves.delete(docId);
            deletedIds.push(docId);
            continue;
          }
          if (isPermissionDeniedError(error)) {
            const verifySnap = await getDoc(ref).catch(() => null);
            if (verifySnap && !verifySnap.exists()) {
              this.knownClientMoves.delete(docId);
              deletedIds.push(docId);
              continue;
            }
          }
          handleFirestoreError(error, OperationType.DELETE, path);
        }
      }
      this.broadcastPatch({ uid, clientDel: deletedIds });
    });
  }

  public async syncEngineMemoryDiff(uid: string): Promise<void> {
    return this.enqueueForUser(uid, async () => {
      if (this.activeUid !== uid) return;
      const resp = await fetch('/api/engine-memory', {
        cache: 'no-store',
        signal: createFetchSignal(10000),
      }).catch(() => null);
      if (!resp || !resp.ok || this.activeUid !== uid) return;
      const snap = (await resp.json()) as {
        experience?: ExperienceEntryData[];
        lossAvoidances?: LossAvoidanceEntryData[];
      };
      const committedExp: Array<[string, string]> = [];
      const committedLoss: Array<[string, string]> = [];
      const expOps = this.buildExperienceWriteOps(uid, snap.experience ?? [], committedExp);
      const lossOps = this.buildLossWriteOps(uid, snap.lossAvoidances ?? [], committedLoss);
      await this.commitBatchedWrites(uid, expOps, OperationType.WRITE, `users/${uid}/experience`);
      await this.commitBatchedWrites(uid, lossOps, OperationType.WRITE, `users/${uid}/lossAvoidances`);
      this.broadcastPatch({
        uid,
        exp: committedExp,
        loss: committedLoss,
      });
    });
  }
}

export const cloudSync = new CloudSyncController();
