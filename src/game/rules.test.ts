import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DeterministicMoveCache,
  canonicalBoardKey,
  canonicalMovesKey,
  computeRetryDelayMs,
  isCacheableEngineResult,
  parseRetryAfterMs,
} from './moveCache';
import { MatchHistoryStore, buildPlacesFromMoves } from './matchLog';
import { mergeExperienceText, mergeLossText, parseExperienceLine, parseLossLine } from './memoryCodec';
import {
  boardKeyToDocId,
  buildClientMoveSig,
  docIdToBoardKey,
  isNotFoundError,
  isPermissionDeniedError,
  mergeUnifiedMatches,
  sanitizeMatchId,
  shouldUpdateExistingMatch,
} from './cloudSyncPlanner';
import {
  CELLS,
  HEIGHT,
  WIDTH,
  WIN_WINDOWS,
  applyMove,
  createEmptyPosition,
  formatPlace,
  getLegalColumns,
  mirrorColumn,
  replayMoves,
} from './rules';

test('board geometry and winning window count match 9x7 Connect-5', () => {
  assert.equal(WIDTH, 9);
  assert.equal(HEIGHT, 7);
  assert.equal(CELLS, 63);
  assert.equal(WIN_WINDOWS.length, 92);
});

test('gravity stacks stones bottom-up and rejects full columns', () => {
  let pos = createEmptyPosition();
  for (let r = 0; r < HEIGHT; r++) {
    pos = applyMove(pos, 4);
  }
  assert.equal(pos.heights[4], HEIGHT);
  assert.equal(getLegalColumns(pos).includes(4), false);
  assert.throws(() => applyMove(pos, 4), /full/);
});

test('detects horizontal, vertical, and diagonal 5-in-a-row wins', () => {
  // Horizontal win on row 0 by Player 1
  const hPos = replayMoves([1, 1, 2, 2, 3, 3, 4, 4, 5]);
  assert.equal(hPos.winner, 1);
  assert.equal(hPos.isTerminal, true);
  assert.equal(hPos.winningLine?.length, 5);

  // Vertical win in col 0 by Player 1
  const vPos = replayMoves([0, 1, 0, 1, 0, 1, 0, 1, 0]);
  assert.equal(vPos.winner, 1);
  assert.equal(vPos.isTerminal, true);
  assert.deepEqual(vPos.winningLine, [
    [0, 0],
    [0, 1],
    [0, 2],
    [0, 3],
    [0, 4],
  ]);

  // Diagonal up-right win by Player 2: (1,1), (2,2), (3,3), (4,4), (5,5)
  const diagMoves = [
    1, 1, // col1: P1@(1,0), P2@(1,1)
    2, 3, // col2: P1@(2,0), P2@(3,0)
    2, 2, // col2: P1@(2,1), P2@(2,2)
    3, 7, // col3: P1@(3,1), P2@(7,0)
    3, 3, // col3: P1@(3,2), P2@(3,3)
    4, 4, // col4: P1@(4,0), P2@(4,1)
    4, 4, // col4: P1@(4,2), P2@(4,3)
    8, 4, // col8: P1@(8,0), P2@(4,4)
    5, 5, // col5: P1@(5,0), P2@(5,1)
    5, 5, // col5: P1@(5,2), P2@(5,3)
    5, 5, // col5: P1@(5,4), P2@(5,5) -> P2 completes (1,1)-(5,5)
  ];
  const dPos = replayMoves(diagMoves);
  assert.equal(dPos.winner, 2);
  assert.equal(dPos.isTerminal, true);
  assert.deepEqual(dPos.winningLine, [
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 4],
    [5, 5],
  ]);
});

test('detects full-board draw with no 5-in-a-row', () => {
  const moves = [
    5, 8, 5, 3, 7, 3, 2, 6, 8, 1, 8, 2, 1, 0, 1, 2, 4, 0, 1, 0, 8, 8, 8, 7, 7, 5, 7, 5, 3, 4, 5, 2,
    8, 2, 4, 0, 4, 4, 6, 7, 3, 4, 6, 5, 6, 6, 1, 5, 2, 3, 0, 7, 2, 4, 0, 6, 7, 6, 0, 1, 3, 1, 3,
  ];
  assert.equal(moves.length, CELLS);
  const drawPos = replayMoves(moves);
  assert.equal(drawPos.ply, CELLS);
  assert.equal(drawPos.winner, null);
  assert.equal(drawPos.isDraw, true);
  assert.equal(drawPos.isTerminal, true);
});

test('rejects invalid columns and moves after terminal state', () => {
  assert.throws(() => replayMoves([-1]), /Invalid column/);
  assert.throws(() => replayMoves([9]), /Invalid column/);
  assert.throws(() => replayMoves([1, 1, 2, 2, 3, 3, 4, 4, 5, 0]), /ended/);
});

test('algebraic coordinate formatting and horizontal mirror symmetry', () => {
  assert.equal(formatPlace(4, 0), 'E1');
  assert.equal(formatPlace(0, 6), 'A7');
  assert.equal(formatPlace(8, 3), 'I4');
  assert.equal(mirrorColumn(0), 8);
  assert.equal(mirrorColumn(4), 4);
  assert.equal(mirrorColumn(3), 5);
});

test('deterministic move cache handles mirror symmetry, transpositions, and saves deep search moves immediately', () => {
  const emptyKey = canonicalMovesKey([]);
  assert.equal(emptyKey.key, '-');
  assert.equal(emptyKey.mirrored, false);

  const kLeft = canonicalMovesKey([2, 2]);
  const kRight = canonicalMovesKey([6, 6]);
  assert.equal(kLeft.key, kRight.key);
  assert.notEqual(kLeft.mirrored, kRight.mirrored);

  // Transposition invariance: [4, 3, 2, 5] reaches identical board as [2, 5, 4, 3]
  const transA = replayMoves([4, 3, 2, 5]);
  const transB = replayMoves([2, 5, 4, 3]);
  assert.equal(canonicalBoardKey(transA).key, canonicalBoardKey(transB).key);

  const cache = new DeterministicMoveCache();
  const posLeft = replayMoves([2, 2]);
  cache.set(posLeft, { move: 2, source: 'opening_book', score: 65, depth: 19 });

  const posRight = replayMoves([6, 6]);
  const hit = cache.get(posRight);
  assert.ok(hit);
  assert.equal(hit.move, 6);
  assert.equal(hit.source, 'opening_book');

  // Shallow fallback/incomplete search moves are skipped; real deep search (>=13) is saved immediately
  assert.equal(isCacheableEngineResult('search', 8, 10), false);
  assert.equal(isCacheableEngineResult('search', 16, 120), true);
  assert.equal(isCacheableEngineResult('experience_instant', 16, 0), true);
  const searchPos = replayMoves([4, 4, 3]);
  cache.set(searchPos, { move: 5, source: 'search', score: 12, depth: 16 });
  const searchHit = cache.get(searchPos);
  assert.ok(searchHit);
  assert.equal(searchHit.move, 5);
});

test('HTTP 429 retry delay respects Retry-After and schedules snappy backoff', () => {
  assert.equal(parseRetryAfterMs('3'), 3000);
  assert.equal(parseRetryAfterMs('0'), 750);
  assert.equal(computeRetryDelayMs(429, 0, '4'), 4000);
  assert.equal(computeRetryDelayMs(429, 0, null), 800);
  assert.equal(computeRetryDelayMs(429, 1, null), 1800);
  assert.equal(computeRetryDelayMs(429, 2, null), 3200);
});

test('forgetLostLine invalidates targeted lost moves, mirrors, and transpositions while preserving other lines', () => {
  const cache = new DeterministicMoveCache();
  const lostLine = [1, 1, 2, 2, 3, 3, 4, 4, 5];
  cache.set(replayMoves([1]), { move: 1, source: 'opening_book', score: 0, depth: 18 });
  cache.set(replayMoves([1, 1, 2]), { move: 2, source: 'search', score: 20, depth: 16 });
  cache.set(replayMoves([1, 1, 2, 2, 3]), { move: 3, source: 'search', score: 15, depth: 17 });
  cache.set(replayMoves([1, 1, 2, 2, 3, 3, 4]), { move: 4, source: 'search', score: -400, depth: 17 });
  cache.set(replayMoves([4]), { move: 4, source: 'opening_book', score: 30, depth: 19 });

  const removed = cache.forgetLostLine(lostLine, 2, [5, 7]);
  assert.equal(removed, 2);

  assert.ok(cache.get(replayMoves([1])));
  assert.ok(cache.get(replayMoves([4])));
  // Exact, mirrored, and transposed versions of ply 5 are all invalidated
  assert.equal(cache.get(replayMoves([1, 1, 2, 2, 3])), null);
  assert.equal(cache.get(replayMoves([7, 7, 6, 6, 5])), null);
  assert.equal(cache.get(replayMoves([3, 1, 2, 2, 1])), null);
  assert.equal(cache.get(replayMoves([1, 1, 2, 2, 3, 3, 4])), null);
});

test('MatchHistoryStore builds algebraic coordinates and deduplicates/updates matches by matchId', () => {
  const places = buildPlacesFromMoves([4, 4, 3, 4]);
  assert.deepEqual(places, ['E1', 'E2', 'D1', 'E3']);

  const store = new MatchHistoryStore();
  store.upsert({
    matchId: 'm-test-1',
    timestamp: '2026-12-09T12:00:00.000Z',
    outcome: 'ai_loss',
    aiSide: 2,
    humanSide: 1,
    moves: [4, 4, 3, 4],
    places,
    ply: 4,
    aiMoves: [{ ply: 1, move: 4, place: 'E2', score: 32, depth: 16, thinkingMs: 420, source: 'search' }],
  });
  store.upsert({
    matchId: 'm-test-1',
    timestamp: '2026-12-09T12:00:01.000Z',
    outcome: 'ai_loss',
    aiSide: 2,
    humanSide: 1,
    moves: [4, 4, 3, 4],
    places,
    ply: 4,
    aiMoves: [{ ply: 1, move: 4, place: 'E2', score: 32, depth: 16, thinkingMs: 420, source: 'search' }],
    invalidatedPlies: [3, 1],
  });

  const all = store.getAll();
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].invalidatedPlies, [3, 1]);
  assert.deepEqual(all[0].places, ['E1', 'E2', 'D1', 'E3']);
});

test('memoryCodec parses and merges C5EXP_V2 and C5LOSS_V2 idempotently without data loss', () => {
  const existingExp = [
    '# C5EXP_V2',
    '88396bfc0fae749 5 199 9 17 8 5 6 5 3 3 3 3 7',
    '90702443bea8836a 3 99998 3 7 1 3',
  ].join('\n');

  const mergedExp = mergeExperienceText(existingExp, [
    // Deeper replacement for 88396bfc0fae749
    '88396bfc0fae749 4 240 16 17 2 4 4',
    // Shallower non-mate must NOT overwrite mate entry 90702443bea8836a
    '90702443bea8836a 2 10 20 7 1 2',
    // Brand new entry
    '41fe130a191de281 1 57 22 12 1 1',
  ]);
  assert.equal(mergedExp.entries.length, 3);
  assert.equal(mergedExp.addedOrUpdated, 2);
  assert.equal(parseExperienceLine(mergedExp.entries[0].rawLine)?.bestMove, 4);
  assert.equal(parseExperienceLine(mergedExp.entries[1].rawLine)?.score, 99998);

  const existingLoss = [
    '# C5LOSS_V2',
    'M 5662562ac69ae3f5 7 0 2',
    'P a8be31c0f8cbc06d 2200',
  ].join('\n');

  const mergedLoss = mergeLossText(existingLoss, [
    'M 5662562ac69ae3f5 7 1 2',
    'M 501f406e2c45bcaf 5 1 0',
    'P a8be31c0f8cbc06d 2200',
    'P 7b9b92426cef44c1 -2200',
  ]);
  assert.equal(mergedLoss.entries.length, 4);
  assert.equal(mergedLoss.addedOrUpdated, 3);
  assert.equal(parseLossLine('M 5662562ac69ae3f5 7 1 2')?.lossCount, 1);

  // Re-merging identical lines is 100% idempotent
  const idempotent = mergeLossText(mergedLoss.text, mergedLoss.entries.map((e) => e.rawLine));
  assert.equal(idempotent.addedOrUpdated, 0);
  assert.equal(idempotent.entries.length, 4);
});

test('MatchHistoryStore.mergeMany preserves completed matches over incomplete updates', () => {
  const store = new MatchHistoryStore();
  store.upsert({
    matchId: 'm-cloud-1',
    timestamp: '2026-12-14T10:00:00.000Z',
    outcome: 'ai_loss',
    aiSide: 1,
    humanSide: 2,
    moves: [4, 4, 3, 4],
    places: buildPlacesFromMoves([4, 4, 3, 4]),
    ply: 4,
    aiMoves: [],
  });
  store.mergeMany([
    {
      matchId: 'm-cloud-1',
      timestamp: '2026-12-14T10:01:00.000Z',
      outcome: 'incomplete',
      aiSide: 1,
      humanSide: 2,
      moves: [4, 4],
      places: buildPlacesFromMoves([4, 4]),
      ply: 2,
      aiMoves: [],
    },
    {
      matchId: 'm-cloud-2',
      timestamp: '2026-12-14T10:02:00.000Z',
      outcome: 'incomplete',
      aiSide: 2,
      humanSide: 1,
      moves: [4, 3],
      places: buildPlacesFromMoves([4, 3]),
      ply: 2,
      aiMoves: [],
    },
  ]);

  const all = store.getAll();
  assert.equal(all.length, 2);
  assert.equal(all[0].outcome, 'ai_loss');
  assert.equal(all[0].ply, 4);
  assert.equal(all[1].matchId, 'm-cloud-2');
});

test('cloudSyncPlanner validates clientMoves IDs, signatures, match merge invariants, and permission errors', () => {
  const { key } = canonicalBoardKey(replayMoves([4, 4, 3]));
  const docId = boardKeyToDocId(key);
  assert.ok(docId);
  assert.equal(docId.length, 65);
  assert.equal(docIdToBoardKey(docId), key);
  assert.equal(boardKeyToDocId('invalid:1'), null);

  assert.equal(buildClientMoveSig(4, 'opening_book', -143, 19), '4:opening_book:-143:19');
  assert.equal(sanitizeMatchId('m/bad id?'), 'm-bad-id-');

  const merged = mergeUnifiedMatches([
    {
      matchId: 'm-sync-1',
      timestamp: '2026-12-14T10:00:00.000Z',
      outcome: 'ai_loss',
      aiSide: 2,
      humanSide: 1,
      moves: [4, 4, 3, 4],
      places: buildPlacesFromMoves([4, 4, 3, 4]),
      ply: 4,
      aiMoves: [],
    },
    {
      matchId: 'm-sync-1',
      timestamp: '2026-12-14T10:01:00.000Z',
      outcome: 'incomplete',
      aiSide: 2,
      humanSide: 1,
      moves: [4, 4, 3, 4],
      places: buildPlacesFromMoves([4, 4, 3, 4]),
      ply: 4,
      aiMoves: [],
    },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].outcome, 'ai_loss');

  assert.equal(
    shouldUpdateExistingMatch(
      { outcome: 'ai_loss', len: 10, invLen: 1, evalSummary: 'p1:E2(sc=0,d=19,search)' },
      { outcome: 'incomplete', len: 10, invLen: 1, evalSummary: 'p1:E2(sc=0,d=19,search)' }
    ),
    false
  );
  assert.equal(
    shouldUpdateExistingMatch(
      { outcome: 'ai_loss', len: 10, invLen: 0, evalSummary: 'p1:E2(sc=0,d=19,search)' },
      { outcome: 'ai_loss', len: 10, invLen: 1, evalSummary: 'p1:E2(sc=0,d=19,search)' }
    ),
    true
  );

  assert.equal(isPermissionDeniedError({ code: 'permission-denied', message: 'Missing or insufficient permissions.' }), true);
  assert.equal(isPermissionDeniedError(new Error('Missing or insufficient permissions.')), true);
  assert.equal(isPermissionDeniedError(new Error('network timeout')), false);
});

test('mergeExperienceText deduplicates repeated keyHex rows keeping deepest entry', () => {
  const dupExp = [
    '# C5EXP_V2',
    '81ade105a02b56f9 0 -108 18 32 8 0 1 0 0 1 1 1 1',
    '81ade105a02b56f9 0 -120 19 32 8 0 1 0 0 1 1 1 1',
    '81ade105a02b56f9 0 -106 20 32 8 0 1 0 1 0 0 1 1',
    '81ade105a02b56f9 0 2 21 32 8 0 8 8 8 8 8 1 1',
  ].join('\n');
  const res = mergeExperienceText(dupExp, []);
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].keyHex, '81ade105a02b56f9');
  assert.equal(res.entries[0].depth, 21);
  assert.equal(res.entries[0].score, 2);
});

test('two browser tab stores merge localStorage without overwriting matches or resurrecting forgotten lines', () => {
  const backing = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(k: string) {
      return backing.get(k) ?? null;
    },
    key(i: number) {
      return Array.from(backing.keys())[i] ?? null;
    },
    removeItem(k: string) {
      backing.delete(k);
    },
    setItem(k: string, v: string) {
      backing.set(k, String(v));
    },
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { localStorage: mockStorage };
  try {
    const tab1Matches = new MatchHistoryStore();
    const tab2Matches = new MatchHistoryStore();

    tab1Matches.upsert({
      matchId: 'm-tab1',
      timestamp: '2026-12-15T10:00:00.000Z',
      outcome: 'ai_win',
      aiSide: 1,
      humanSide: 2,
      moves: [4, 4, 3, 4, 2, 4, 5, 4, 1],
      places: buildPlacesFromMoves([4, 4, 3, 4, 2, 4, 5, 4, 1]),
      ply: 9,
      aiMoves: [],
    });

    // Tab 2 saves a different match without erasing Tab 1's match
    tab2Matches.upsert({
      matchId: 'm-tab2',
      timestamp: '2026-12-15T10:01:00.000Z',
      outcome: 'ai_loss',
      aiSide: 2,
      humanSide: 1,
      moves: [1, 1, 2, 2, 3, 3, 4, 4, 5],
      places: buildPlacesFromMoves([1, 1, 2, 2, 3, 3, 4, 4, 5]),
      ply: 9,
      aiMoves: [],
    });

    assert.equal(tab1Matches.getAll().length, 2);
    assert.equal(tab2Matches.getAll().length, 2);

    const tab1Cache = new DeterministicMoveCache();
    const tab2Cache = new DeterministicMoveCache();

    tab1Cache.set(replayMoves([4]), { move: 4, source: 'opening_book', score: 30, depth: 19 });
    tab2Cache.set(replayMoves([4, 4, 3]), { move: 5, source: 'search', score: 25, depth: 16 });
    assert.ok(tab1Cache.get(replayMoves([4, 4, 3])));
    assert.ok(tab2Cache.get(replayMoves([4])));

    // Tab 1 forgets [4] line (AI=P2); Tab 2 must drop it and never resurrect it on later writes
    tab1Cache.forgetLostLine([4, 4], 2, [1]);
    tab2Cache.set(replayMoves([2]), { move: 2, source: 'opening_book', score: 10, depth: 18 });
    assert.equal(tab2Cache.get(replayMoves([4])), null);
    assert.equal(tab1Cache.get(replayMoves([4])), null);
    assert.ok(tab1Cache.get(replayMoves([2])));

    assert.equal(isNotFoundError({ code: 'not-found', message: 'No document to update' }), true);
    assert.equal(isNotFoundError(new Error('permission-denied')), false);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});





