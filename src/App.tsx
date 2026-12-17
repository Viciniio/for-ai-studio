import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { Cloud, CloudOff, History, RotateCcw, Undo2, Volume2, VolumeX } from 'lucide-react';
import BoardCanvas from './components/BoardCanvas';
import SavedGamesModal from './components/SavedGamesModal';
import { auth, logOut, signInWithGoogle } from './firebase';
import { cloudSync } from './game/cloudSync';
import {
  COL_LABELS,
  GamePosition,
  HEIGHT,
  Player,
  WIDTH,
  applyMove,
  createEmptyPosition,
  formatPlace,
  replayMoves,
} from './game/rules';
import {
  DeterministicMoveCache,
  MOVE_CACHE_STORAGE_KEY,
  MOVE_CACHE_TOMBSTONES_KEY,
  canonicalBoardKey,
  computeRetryDelayMs,
  isCacheableEngineResult,
} from './game/moveCache';
import {
  AiMoveTelemetry,
  MATCH_HISTORY_STORAGE_KEY,
  MatchHistoryStore,
  MatchOutcome,
  MatchRecord,
  buildPlacesFromMoves,
} from './game/matchLog';
import { soundFX } from './utils/sound';

type GamePhase = 'title' | 'playing' | 'gameover';

interface MoveApiResponse {
  move: number;
  row: number;
  place: string;
  score: number;
  depth: number;
  nodes: number;
  nps: number;
  thinkingMs: number;
  source: string;
  winner: Player | null;
  winningLine: [number, number][] | null;
  isDraw: boolean;
  isTerminal: boolean;
}

interface MatchSummary {
  winner: Player | null;
  isDraw: boolean;
  ply: number;
  lastPlace: string;
  humanSide: Player;
}

export default function App() {
  const [phase, setPhase] = useState<GamePhase>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('autostart') === '1') return 'playing';
    }
    return 'title';
  });
  const [humanSide, setHumanSide] = useState<Player>(1);
  const [position, setPosition] = useState<GamePosition>(() => createEmptyPosition());
  const [hoverCol, setHoverCol] = useState<number | null>(null);
  const [isThinking, setIsThinking] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [muted, setMuted] = useState<boolean>(false);
  const [lastMove, setLastMove] = useState<{ col: number; row: number; player: Player } | null>(null);
  const [summary, setSummary] = useState<MatchSummary | null>(null);
  const [inspectingBoard, setInspectingBoard] = useState<boolean>(false);
  const [gridLayout, setGridLayout] = useState<{ leftPx: number; widthPx: number } | null>(null);
  const [cloudUser, setCloudUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [cloudBusy, setCloudBusy] = useState<boolean>(false);
  const [savedGamesOpen, setSavedGamesOpen] = useState<boolean>(false);
  const [savedMatches, setSavedMatches] = useState<MatchRecord[]>([]);

  const matchEpochRef = useRef<number>(0);
  const matchIdRef = useRef<string>(`m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);
  const aiMoveMetaRef = useRef<Map<number, AiMoveTelemetry>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const learnLossPromiseRef = useRef<Promise<void> | null>(null);
  const moveCacheRef = useRef<DeterministicMoveCache | null>(null);
  if (!moveCacheRef.current) {
    moveCacheRef.current = new DeterministicMoveCache();
  }
  const matchHistoryRef = useRef<MatchHistoryStore | null>(null);
  if (!matchHistoryRef.current) {
    matchHistoryRef.current = new MatchHistoryStore();
  }

  const computerSide: Player = humanSide === 1 ? 2 : 1;
  const isHumanTurn = phase === 'playing' && !position.isTerminal && position.toMove === humanSide && !isThinking;

  // Sync body dataset state for testability and shell coherence
  useEffect(() => {
    document.body.dataset.state = phase;
  }, [phase]);

  const refreshSavedMatches = useCallback(() => {
    setSavedMatches(matchHistoryRef.current?.getAll() ?? []);
  }, []);

  // Keep local match history and move cache in sync across simultaneous tabs
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === MATCH_HISTORY_STORAGE_KEY) {
        if (matchHistoryRef.current?.syncFromStorage()) {
          refreshSavedMatches();
        }
      }
      if (
        e.key === null ||
        e.key === MOVE_CACHE_STORAGE_KEY ||
        e.key === MOVE_CACHE_TOMBSTONES_KEY
      ) {
        moveCacheRef.current?.syncFromStorage();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [refreshSavedMatches]);

  // Subscribe to Firebase Auth and perform two-way Cloud Sync on sign-in
  useEffect(() => {
    refreshSavedMatches();
    let unsubscribe = () => {};
    try {
      unsubscribe = onAuthStateChanged(auth, (user) => {
        setCloudUser(user);
        setAuthReady(true);
        if (user && matchHistoryRef.current && moveCacheRef.current) {
          setCloudBusy(true);
          void cloudSync
            .runFullSync(user.uid, matchHistoryRef.current, moveCacheRef.current)
            .then(() => {
              refreshSavedMatches();
            })
            .catch((err) => {
              console.error('[cloud-sync] sync error:', err instanceof Error ? err.message : err);
            })
            .finally(() => {
              setCloudBusy(false);
            });
        } else {
          cloudSync.resetForUser(null);
        }
      });
    } catch {
      setAuthReady(true);
    }
    return () => {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    };
  }, [refreshSavedMatches]);

  // Recover any server-archived matches + push recent browser-saved losses/draws not yet on server
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const localRecords = matchHistoryRef.current?.getAll() ?? [];
        const logsResp = await fetch('/api/match-logs', { cache: 'no-store' });
        if (!logsResp.ok || cancelled) return;
        const data = (await logsResp.json()) as { matches?: MatchRecord[] };
        const serverMatches = Array.isArray(data.matches) ? data.matches : [];
        if (serverMatches.length > 0 && matchHistoryRef.current) {
          matchHistoryRef.current.mergeMany(serverMatches);
          refreshSavedMatches();
        }
        const serverIds = new Set(
          serverMatches.map((m) => m.matchId).filter((id): id is string => typeof id === 'string')
        );
        const unsaved = localRecords.filter(
          (r) =>
            (r.outcome === 'ai_loss' || r.outcome === 'draw') &&
            r.moves.length >= 2 &&
            r.timestamp > '2026-12-11T00:06:00.000Z'
        );
        for (const rec of unsaved) {
          if (cancelled || serverIds.has(rec.matchId)) continue;
          await fetch('/api/learn-loss', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              moves: rec.moves,
              aiSide: rec.aiSide,
              matchId: rec.matchId,
              aiMoves: rec.aiMoves,
            }),
          }).catch(() => {});
        }
      } catch {
        // ignore background sync failures
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshSavedMatches]);

  const cancelPendingAi = useCallback(() => {
    matchEpochRef.current += 1;
    inFlightRef.current = false;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setIsThinking(false);
  }, []);

  const collectAiMoves = useCallback((plyLimit: number): AiMoveTelemetry[] => {
    const items: AiMoveTelemetry[] = [];
    for (const [ply, meta] of aiMoveMetaRef.current.entries()) {
      if (ply < plyLimit) items.push(meta);
    }
    items.sort((a, b) => a.ply - b.ply);
    return items;
  }, []);

  const persistMatchRecord = useCallback(
    (
      moves: readonly number[],
      sideHuman: Player,
      outcome: MatchOutcome,
      matchId: string,
      invalidatedPlies: number[] | undefined,
      sendToServer: boolean
    ) => {
      if (moves.length === 0) return;
      const aiSide: Player = sideHuman === 1 ? 2 : 1;
      const aiMoves = collectAiMoves(moves.length);
      const recordMoves = [...moves];
      const record: MatchRecord = {
        matchId,
        timestamp: new Date().toISOString(),
        outcome,
        aiSide,
        humanSide: sideHuman,
        moves: recordMoves,
        places: buildPlacesFromMoves(recordMoves),
        ply: recordMoves.length,
        aiMoves,
        invalidatedPlies,
      };
      matchHistoryRef.current?.upsert(record);
      refreshSavedMatches();

      if (sendToServer) {
        void fetch('/api/match-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
          body: JSON.stringify({
            matchId,
            aiSide,
            humanSide: sideHuman,
            moves: recordMoves,
            aiMoves,
            invalidatedPlies,
          }),
        }).catch(() => {});
      }
      if (auth.currentUser) {
        void cloudSync.syncMatch(auth.currentUser.uid, record).catch(() => {});
      }
    },
    [collectAiMoves, refreshSavedMatches]
  );

  const finalizeIfTerminal = useCallback(
    (nextPos: GamePosition, moveCol: number, moveRow: number, sideHuman: Player) => {
      if (!nextPos.isTerminal) return;
      const snapshot: MatchSummary = {
        winner: nextPos.winner,
        isDraw: nextPos.isDraw,
        ply: nextPos.ply,
        lastPlace: formatPlace(moveCol, moveRow),
        humanSide: sideHuman,
      };
      setSummary(snapshot);
      setInspectingBoard(false);

      const currentMatchId = matchIdRef.current;
      const aiSide: Player = sideHuman === 1 ? 2 : 1;
      const finishedMoves = [...nextPos.moves];
      const aiMoves = collectAiMoves(finishedMoves.length);

      if (nextPos.isDraw || nextPos.winner === sideHuman) {
        const outcome: MatchOutcome = nextPos.isDraw ? 'draw' : 'ai_loss';
        soundFX.playOutcome(nextPos.isDraw ? 'draw' : 'win');
        const initialKeys = moveCacheRef.current?.collectKeysForLine(finishedMoves, aiSide) ?? [];
        moveCacheRef.current?.forgetLostLine(finishedMoves, aiSide);
        if (auth.currentUser && initialKeys.length > 0) {
          void cloudSync.deleteClientMoves(auth.currentUser.uid, initialKeys).catch(() => {});
        }
        persistMatchRecord(finishedMoves, sideHuman, outcome, currentMatchId, undefined, true);

        let learnTask: Promise<void> | null = null;
        learnTask = (async () => {
          try {
            let resp: Response | null = null;
            for (let attempt = 0; attempt < 4; attempt++) {
              resp = await fetch('/api/learn-loss', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  moves: finishedMoves,
                  aiSide,
                  matchId: currentMatchId,
                  aiMoves,
                }),
              });
              if (resp.ok) break;
              if (resp.status === 429 || resp.status >= 500) {
                const waitMs = computeRetryDelayMs(resp.status, attempt, resp.headers.get('retry-after'));
                await new Promise((r) => window.setTimeout(r, waitMs));
                continue;
              }
              break;
            }
            if (!resp || !resp.ok) {
              const allKeys = moveCacheRef.current?.collectKeysForLine(finishedMoves, aiSide, 'all') ?? [];
              moveCacheRef.current?.forgetLostLine(finishedMoves, aiSide, 'all');
              if (auth.currentUser && allKeys.length > 0) {
                void cloudSync.deleteClientMoves(auth.currentUser.uid, allKeys).catch(() => {});
              }
              persistMatchRecord(finishedMoves, sideHuman, outcome, currentMatchId, undefined, true);
              return;
            }
            const parsed = (await resp.json()) as { invalidatedPlies?: number[] };
            if (Array.isArray(parsed.invalidatedPlies) && parsed.invalidatedPlies.length > 0) {
              const invKeys =
                moveCacheRef.current?.collectKeysForLine(finishedMoves, aiSide, parsed.invalidatedPlies) ?? [];
              moveCacheRef.current?.forgetLostLine(finishedMoves, aiSide, parsed.invalidatedPlies);
              if (auth.currentUser && invKeys.length > 0) {
                void cloudSync.deleteClientMoves(auth.currentUser.uid, invKeys).catch(() => {});
              }
              persistMatchRecord(finishedMoves, sideHuman, outcome, currentMatchId, parsed.invalidatedPlies, false);
            }
            if (auth.currentUser) {
              void cloudSync.syncEngineMemoryDiff(auth.currentUser.uid).catch(() => {});
            }
          } catch {
            const allKeys = moveCacheRef.current?.collectKeysForLine(finishedMoves, aiSide, 'all') ?? [];
            moveCacheRef.current?.forgetLostLine(finishedMoves, aiSide, 'all');
            if (auth.currentUser && allKeys.length > 0) {
              void cloudSync.deleteClientMoves(auth.currentUser.uid, allKeys).catch(() => {});
            }
            persistMatchRecord(finishedMoves, sideHuman, outcome, currentMatchId, undefined, true);
          } finally {
            if (learnLossPromiseRef.current === learnTask) {
              learnLossPromiseRef.current = null;
            }
          }
        })();
        learnLossPromiseRef.current = learnTask;
      } else {
        soundFX.playOutcome('loss');
        persistMatchRecord(finishedMoves, sideHuman, 'ai_win', currentMatchId, undefined, true);
      }

      // Brief 350ms beat so player sees the final stone drop and winning line highlight
      const epoch = matchEpochRef.current;
      window.setTimeout(() => {
        if (matchEpochRef.current === epoch) {
          setPhase('gameover');
        }
      }, 350);
    },
    [collectAiMoves, persistMatchRecord]
  );

  const requestComputerMove = useCallback(
    async (currentPos: GamePosition, sideHuman: Player, epoch: number) => {
      if (currentPos.isTerminal) return;
      if (abortRef.current) {
        abortRef.current.abort();
      }
      inFlightRef.current = true;
      setIsThinking(true);
      setErrorMsg(null);

      if (learnLossPromiseRef.current) {
        await learnLossPromiseRef.current.catch(() => {});
        if (matchEpochRef.current !== epoch) return;
      }

      const cached = moveCacheRef.current?.get(currentPos);
      if (cached) {
        await new Promise((r) => window.setTimeout(r, 120));
        if (matchEpochRef.current !== epoch) return;
        const aiPlayer = currentPos.toMove;
        const row = currentPos.heights[cached.move];
        aiMoveMetaRef.current.set(currentPos.ply, {
          ply: currentPos.ply,
          move: cached.move,
          place: formatPlace(cached.move, row),
          score: cached.score,
          depth: cached.depth,
          thinkingMs: 0,
          source: `${cached.source}:cache`,
        });
        const nextPos = applyMove(currentPos, cached.move);
        inFlightRef.current = false;
        setPosition(nextPos);
        setLastMove({ col: cached.move, row, player: aiPlayer });
        setIsThinking(false);
        soundFX.playDrop(true);
        finalizeIfTerminal(nextPos, cached.move, row, sideHuman);
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      let timedOut = false;
      const timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 45000);

      try {
        let res: Response | null = null;
        let data: MoveApiResponse | null = null;
        let usedAuthRefresh = false;
        const maxAttempts = 5;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          let shouldRetry = false;
          let needsHealthRefresh = false;
          let waitMs = 1500;

          try {
            res = await fetch('/api/move', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ moves: currentPos.moves, budgetMs: 4800 }),
              signal: controller.signal,
            });
            const contentType = res.headers.get('content-type') || '';
            const isJson = contentType.includes('application/json');
            if (res.ok && isJson && !res.redirected) {
              data = (await res.json()) as MoveApiResponse;
              break;
            }
            if (attempt + 1 < maxAttempts) {
              if (res.status === 429) {
                shouldRetry = true;
                waitMs = computeRetryDelayMs(429, attempt, res.headers.get('retry-after'));
              } else if (
                !usedAuthRefresh &&
                (res.redirected || !isJson || res.status === 401 || res.status === 403)
              ) {
                usedAuthRefresh = true;
                shouldRetry = true;
                needsHealthRefresh = true;
                waitMs = 400;
              } else if (res.status >= 500) {
                shouldRetry = true;
                waitMs = computeRetryDelayMs(res.status, attempt);
              }
            }
            if (!shouldRetry) break;
          } catch (fetchErr) {
            if (
              attempt + 1 >= maxAttempts ||
              (fetchErr instanceof DOMException && fetchErr.name === 'AbortError')
            ) {
              throw fetchErr;
            }
            shouldRetry = true;
            waitMs = computeRetryDelayMs(null, attempt);
          }

          if (!shouldRetry || matchEpochRef.current !== epoch) break;
          if (needsHealthRefresh) {
            await fetch('/api/health', { cache: 'no-store', signal: controller.signal }).catch(() => {});
            if (matchEpochRef.current !== epoch) return;
          }
          await new Promise((r) => window.setTimeout(r, waitMs));
          if (matchEpochRef.current !== epoch) return;
        }

        if (!res) {
          throw new Error('Engine request failed');
        }
        if (!res.ok) {
          if (res.status === 429) {
            throw new Error('Server rate limit reached (HTTP 429). Please wait a few seconds and tap Retry.');
          }
          const errBody = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error || `Engine request failed (HTTP ${res.status})`);
        }
        if (!data) {
          throw new Error('Engine returned an unexpected response. Please retry.');
        }
        if (matchEpochRef.current !== epoch) return;

        if (isCacheableEngineResult(data.source, data.depth, data.score)) {
          const cachedRec = {
            move: data.move,
            source: data.source,
            score: data.score,
            depth: data.depth,
          };
          moveCacheRef.current?.set(currentPos, cachedRec);
          if (auth.currentUser) {
            const { key, mirrored } = canonicalBoardKey(currentPos);
            const canonicalMove = mirrored ? WIDTH - 1 - data.move : data.move;
            void cloudSync
              .syncClientMove(auth.currentUser.uid, key, { ...cachedRec, move: canonicalMove })
              .catch(() => {});
          }
        }
        if (auth.currentUser) {
          void cloudSync.syncEngineMemoryDiff(auth.currentUser.uid).catch(() => {});
        }

        const aiPlayer = currentPos.toMove;
        const row = currentPos.heights[data.move];
        aiMoveMetaRef.current.set(currentPos.ply, {
          ply: currentPos.ply,
          move: data.move,
          place: data.place,
          score: data.score,
          depth: data.depth,
          thinkingMs: data.thinkingMs,
          source: data.source,
        });
        const nextPos = applyMove(currentPos, data.move);

        inFlightRef.current = false;
        setPosition(nextPos);
        setLastMove({ col: data.move, row, player: aiPlayer });
        setIsThinking(false);
        soundFX.playDrop(true);
        finalizeIfTerminal(nextPos, data.move, row, sideHuman);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError' && !timedOut) return;
        if (matchEpochRef.current !== epoch) return;
        inFlightRef.current = false;
        setIsThinking(false);
        setErrorMsg(
          timedOut
            ? 'Engine request timed out. Please retry.'
            : err instanceof Error
              ? err.message
              : 'Unable to reach move engine'
        );
      } finally {
        window.clearTimeout(timeoutId);
      }
    },
    [finalizeIfTerminal]
  );

  const startMatch = useCallback(
    (sideHuman: Player = humanSide) => {
      if (phase === 'playing' && !position.isTerminal && position.moves.length >= 1) {
        persistMatchRecord(position.moves, humanSide, 'incomplete', matchIdRef.current, undefined, true);
      }
      cancelPendingAi();
      matchIdRef.current = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      aiMoveMetaRef.current.clear();
      const empty = createEmptyPosition();
      setHumanSide(sideHuman);
      setPosition(empty);
      setLastMove(null);
      setSummary(null);
      setErrorMsg(null);
      setHoverCol(null);
      setInspectingBoard(false);
      setPhase('playing');

      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }

      if (sideHuman === 2) {
        const epoch = matchEpochRef.current;
        void requestComputerMove(empty, sideHuman, epoch);
      }
    },
    [cancelPendingAi, humanSide, persistMatchRecord, phase, position.isTerminal, position.moves, requestComputerMove]
  );

  // Trigger opening move if loaded with ?autostart=1 and computer starts
  useEffect(() => {
    if (phase === 'playing' && position.ply === 0 && humanSide === 2 && !isThinking) {
      const epoch = matchEpochRef.current;
      void requestComputerMove(position, humanSide, epoch);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleHumanDrop = useCallback(
    (col: number) => {
      if (!isHumanTurn || inFlightRef.current) return;
      if (col < 0 || col >= WIDTH || position.heights[col] >= HEIGHT) return;

      inFlightRef.current = true;
      const row = position.heights[col];
      const nextPos = applyMove(position, col);
      setPosition(nextPos);
      setLastMove({ col, row, player: humanSide });
      setHoverCol(null);
      setErrorMsg(null);
      soundFX.playDrop(false);

      if (nextPos.isTerminal) {
        inFlightRef.current = false;
        finalizeIfTerminal(nextPos, col, row, humanSide);
        return;
      }

      const epoch = matchEpochRef.current;
      void requestComputerMove(nextPos, humanSide, epoch);
    },
    [finalizeIfTerminal, humanSide, isHumanTurn, position, requestComputerMove]
  );

  const canUndo = useMemo(() => {
    if (phase !== 'playing' || isThinking) return false;
    // Allow undoing back to human's previous turn
    if (humanSide === 1) return position.moves.length >= 2;
    return position.moves.length >= 3;
  }, [humanSide, isThinking, phase, position.moves.length]);

  const handleUndo = useCallback(() => {
    if (!canUndo) return;
    cancelPendingAi();
    const targetLen = position.moves.length - 2;
    for (const k of Array.from(aiMoveMetaRef.current.keys())) {
      if (k >= targetLen) aiMoveMetaRef.current.delete(k);
    }
    const trimmed = position.moves.slice(0, targetLen);
    const restored = replayMoves(trimmed);

    let restoredLast: { col: number; row: number; player: Player } | null = null;
    if (trimmed.length > 0) {
      const prev = replayMoves(trimmed.slice(0, -1));
      const lc = trimmed[trimmed.length - 1];
      restoredLast = {
        col: lc,
        row: prev.heights[lc],
        player: prev.toMove,
      };
    }

    setPosition(restored);
    setLastMove(restoredLast);
    setSummary(null);
    setErrorMsg(null);
  }, [canUndo, cancelPendingAi, position.moves]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      soundFX.setMuted(next);
      return next;
    });
  }, []);

  const returnToTitle = useCallback(() => {
    if (phase === 'playing' && !position.isTerminal && position.moves.length >= 1) {
      persistMatchRecord(position.moves, humanSide, 'incomplete', matchIdRef.current, undefined, true);
    }
    cancelPendingAi();
    matchIdRef.current = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    aiMoveMetaRef.current.clear();
    setPosition(createEmptyPosition());
    setLastMove(null);
    setSummary(null);
    setErrorMsg(null);
    setInspectingBoard(false);
    setPhase('title');
  }, [cancelPendingAi, humanSide, persistMatchRecord, phase, position.isTerminal, position.moves]);

  // Flush mid-game moves if the browser tab is closed or refreshed
  useEffect(() => {
    const flushOnPageHide = () => {
      if (phase === 'playing' && !position.isTerminal && position.moves.length >= 1) {
        const aiSide: Player = humanSide === 1 ? 2 : 1;
        const aiMoves = collectAiMoves(position.moves.length);
        const recordMoves = [...position.moves];
        const matchId = matchIdRef.current;
        matchHistoryRef.current?.upsert({
          matchId,
          timestamp: new Date().toISOString(),
          outcome: 'incomplete',
          aiSide,
          humanSide,
          moves: recordMoves,
          places: buildPlacesFromMoves(recordMoves),
          ply: recordMoves.length,
          aiMoves,
        });
        if (navigator.sendBeacon) {
          const payload = JSON.stringify({
            matchId,
            aiSide,
            humanSide,
            moves: recordMoves,
            aiMoves,
          });
          navigator.sendBeacon('/api/match-log', new Blob([payload], { type: 'application/json' }));
        }
        if (auth.currentUser) {
          void cloudSync
            .syncMatch(auth.currentUser.uid, {
              matchId,
              timestamp: new Date().toISOString(),
              outcome: 'incomplete',
              aiSide,
              humanSide,
              moves: recordMoves,
              places: buildPlacesFromMoves(recordMoves),
              ply: recordMoves.length,
              aiMoves,
            })
            .catch(() => {});
        }
      }
    };
    window.addEventListener('pagehide', flushOnPageHide);
    return () => window.removeEventListener('pagehide', flushOnPageHide);
  }, [collectAiMoves, humanSide, phase, position.isTerminal, position.moves]);

  const handleCloudAuthClick = useCallback(async () => {
    if (cloudBusy) return;
    setCloudBusy(true);
    try {
      if (cloudUser) {
        await logOut();
      } else {
        await signInWithGoogle();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign-in could not be completed';
      if (!msg.includes('popup-closed-by-user')) {
        setErrorMsg(msg);
      }
    } finally {
      setCloudBusy(false);
    }
  }, [cloudBusy, cloudUser]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (savedGamesOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setSavedGamesOpen(false);
        }
        return;
      }
      if (phase === 'title') {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          startMatch(humanSide);
        }
        return;
      }

      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        toggleMute();
        return;
      }

      if (phase === 'gameover') {
        if (e.key === 'Enter') {
          e.preventDefault();
          startMatch(humanSide);
        }
        return;
      }

      if (phase !== 'playing') return;

      if (e.key >= '1' && e.key <= '9') {
        e.preventDefault();
        handleHumanDrop(Number(e.key) - 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setHoverCol((c) => (c === null ? 4 : (c + WIDTH - 1) % WIDTH));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setHoverCol((c) => (c === null ? 4 : (c + 1) % WIDTH));
      } else if (e.key === 'Enter' && hoverCol !== null) {
        e.preventDefault();
        handleHumanDrop(hoverCol);
      } else if ((e.key === 'u' || e.key === 'U' || e.key === 'z' || e.key === 'Z') && canUndo) {
        e.preventDefault();
        handleUndo();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canUndo, handleHumanDrop, handleUndo, hoverCol, humanSide, phase, savedGamesOpen, startMatch, toggleMute]);

  const lastPlaceLabel = lastMove ? formatPlace(lastMove.col, lastMove.row) : '—';

  const statusText = useMemo(() => {
    if (phase === 'gameover' && summary) {
      if (summary.isDraw) return 'Draw · 63 Moves';
      return summary.winner === summary.humanSide ? 'You Win' : 'Computer Wins';
    }
    if (isThinking) return 'Computer Thinking…';
    if (position.isTerminal) {
      if (position.isDraw) return 'Draw';
      return position.winner === humanSide ? 'You Win' : 'Computer Wins';
    }
    return position.toMove === humanSide ? 'Your Turn' : 'Computer Turn';
  }, [humanSide, isThinking, phase, position.isDraw, position.isTerminal, position.toMove, position.winner, summary]);

  return (
    <main className="min-h-screen w-full flex flex-col items-center justify-center px-3 sm:px-6 py-4 bg-[#f4f6f8] text-slate-900">
      <div className="w-full max-w-[720px] flex flex-col items-center gap-3">
        {/* Unified Perimeter Control Dock (shown during active play and gameover) */}
        {phase !== 'title' && (
          <section
            aria-label="Match controls"
            className="w-full flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 px-3.5 sm:px-4 py-2.5 bg-white border border-slate-200 rounded-xl shadow-sm"
          >
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
              <span
                aria-hidden="true"
                className={`inline-flex items-center justify-center w-6 h-6 rounded-full shrink-0 border ${
                  isThinking || (phase === 'playing' && position.toMove === computerSide)
                    ? 'bg-[#E11D48] border-[#9F1239] text-white'
                    : 'bg-[#2563EB] border-[#1D4ED8] text-white'
                }`}
              >
                {isThinking || (phase === 'playing' && position.toMove === computerSide) ? (
                  <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2.2">
                    <circle cx="8" cy="8" r="4" />
                  </svg>
                )}
              </span>

              <div className="flex items-center gap-2 text-sm min-w-0">
                <span className="font-semibold text-slate-900 whitespace-nowrap" data-testid="turn-status">
                  {statusText}
                </span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap" data-testid="move-count">
                  Move {position.ply}
                </span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                  Last {lastPlaceLabel}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleUndo}
                disabled={!canUndo}
                className="inline-flex items-center gap-1.5 px-3 min-h-[44px] sm:min-h-[38px] text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                <Undo2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Undo</span>
              </button>

              <button
                type="button"
                onClick={returnToTitle}
                className="inline-flex items-center gap-1.5 px-3 min-h-[44px] sm:min-h-[38px] text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>New Game</span>
              </button>

              <button
                type="button"
                onClick={() => void handleCloudAuthClick()}
                disabled={!authReady || cloudBusy}
                title={cloudUser ? `Cloud Sync on (${cloudUser.email ?? 'Signed in'}) · Click to sign out` : 'Sign in with Google for Cloud Sync'}
                aria-label={cloudUser ? 'Cloud Sync signed in' : 'Sign in for Cloud Sync'}
                className={`inline-flex items-center justify-center w-11 h-11 sm:w-[38px] sm:h-[38px] rounded-lg border transition-colors shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                  cloudUser
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                    : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-700'
                }`}
              >
                {cloudUser ? <Cloud className="w-4 h-4" aria-hidden="true" /> : <CloudOff className="w-4 h-4" aria-hidden="true" />}
              </button>

              <button
                type="button"
                onClick={toggleMute}
                aria-label={muted ? 'Unmute sound' : 'Mute sound'}
                className="inline-flex items-center justify-center w-11 h-11 sm:w-[38px] sm:h-[38px] rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 transition-colors shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                {muted ? <VolumeX className="w-4 h-4" aria-hidden="true" /> : <Volume2 className="w-4 h-4" aria-hidden="true" />}
              </button>
            </div>
          </section>
        )}

        {/* Inline Error Notice if API fails */}
        {errorMsg && (
          <div
            role="alert"
            className="w-full px-4 py-2.5 text-sm text-rose-800 bg-rose-50 border border-rose-200 rounded-xl flex items-center justify-between gap-3"
          >
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={() => {
                const epoch = matchEpochRef.current;
                void requestComputerMove(position, humanSide, epoch);
              }}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-rose-700 text-white hover:bg-rose-800 whitespace-nowrap shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {/* Focal Board Stage */}
        <div className="relative w-full">
          <BoardCanvas
            position={position}
            humanSide={humanSide}
            hoverCol={hoverCol}
            interactive={isHumanTurn}
            lastMove={lastMove}
            onColumnHover={setHoverCol}
            onColumnSelect={handleHumanDrop}
            onGridLayout={setGridLayout}
          />

          {/* Title Screen Overlay Card (no backdrop-blur over canvas) */}
          {phase === 'title' && (
            <div className="fixed inset-0 z-20 flex items-center justify-center p-4 bg-slate-950/45">
              <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl p-6 sm:p-7 flex flex-col gap-5">
                <div className="flex items-center gap-3.5">
                  <svg viewBox="0 0 48 48" className="w-11 h-11 shrink-0" aria-hidden="true">
                    <rect x="2" y="2" width="44" height="44" rx="10" fill="#13222E" />
                    <circle cx="14" cy="34" r="4.2" fill="#2563EB" />
                    <circle cx="24" cy="24" r="4.2" fill="#2563EB" />
                    <circle cx="34" cy="14" r="4.2" fill="#2563EB" />
                    <circle cx="14" cy="24" r="4.2" fill="#E11D48" />
                    <circle cx="24" cy="34" r="4.2" fill="#E11D48" />
                    <circle cx="34" cy="24" r="4.2" fill="#E11D48" />
                  </svg>
                  <div>
                    <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
                      Five in Gravity
                    </h1>
                    <p className="text-sm text-slate-600">
                      9×7 gravity board · Connect 5 in any direction
                    </p>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <span className="text-xs font-semibold text-slate-500">First Move</span>
                  <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl" role="radiogroup" aria-label="First player">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={humanSide === 1}
                      onClick={() => setHumanSide(1)}
                      className={`min-h-[42px] px-3 py-2 text-sm font-semibold rounded-lg transition-colors whitespace-nowrap ${
                        humanSide === 1
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      You Start
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={humanSide === 2}
                      onClick={() => setHumanSide(2)}
                      className={`min-h-[42px] px-3 py-2 text-sm font-semibold rounded-lg transition-colors whitespace-nowrap ${
                        humanSide === 2
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Computer Starts
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between text-xs text-slate-600 px-1">
                  <span className="inline-flex items-center gap-2">
                    <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-[#2563EB] text-white" aria-hidden="true">
                      <svg viewBox="0 0 12 12" className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="1.8">
                        <circle cx="6" cy="6" r="2.8" />
                      </svg>
                    </span>
                    <span>You (Ring)</span>
                  </span>
                  <span className="inline-flex items-center gap-2">
                    <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-[#E11D48] text-white" aria-hidden="true">
                      <svg viewBox="0 0 12 12" className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="1.8">
                        <path d="M3.5 3.5l5 5M8.5 3.5l-5 5" strokeLinecap="round" />
                      </svg>
                    </span>
                    <span>Computer (Cross)</span>
                  </span>
                </div>

                <button
                  type="button"
                  data-start="true"
                  onClick={() => startMatch(humanSide)}
                  className="w-full min-h-[46px] px-5 py-2.5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                >
                  Start Match
                </button>

                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => void handleCloudAuthClick()}
                    disabled={!authReady || cloudBusy}
                    className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3 py-2 text-xs font-semibold rounded-xl border transition-colors whitespace-nowrap ${
                      cloudUser
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {cloudUser ? <Cloud className="w-3.5 h-3.5 shrink-0" /> : <CloudOff className="w-3.5 h-3.5 shrink-0" />}
                    <span>{cloudBusy ? 'Syncing…' : cloudUser ? 'Cloud Sync On' : 'Cloud Sync'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSavedGamesOpen(true)}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 transition-colors whitespace-nowrap"
                  >
                    <History className="w-3.5 h-3.5 shrink-0" />
                    <span>Saved ({savedMatches.length})</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Game Over Modal Card */}
          {phase === 'gameover' && summary && !inspectingBoard && (
            <div className="fixed inset-0 z-20 flex items-center justify-center p-4 bg-slate-950/45">
              <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="gameover-title"
                className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl shadow-xl p-6 flex flex-col gap-5"
              >
                <div>
                  <h2 id="gameover-title" className="font-display text-2xl font-bold text-slate-900">
                    {summary.isDraw
                      ? 'Match Drawn'
                      : summary.winner === summary.humanSide
                        ? 'You Win'
                        : 'Computer Wins'}
                  </h2>
                  <p className="text-sm text-slate-600 mt-1">
                    {summary.isDraw ? 'All 63 board cells filled without a 5-in-a-row.' : 'Five stones connected.'}
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2 py-3 border-y border-slate-100">
                  <div>
                    <div className="text-xs text-slate-500">Moves</div>
                    <div className="font-mono text-lg font-semibold text-slate-900 tabular-nums">
                      {summary.ply}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Last</div>
                    <div className="font-mono text-lg font-semibold text-slate-900 tabular-nums">
                      {summary.lastPlace}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Opened</div>
                    <div className="text-sm font-semibold text-slate-900 mt-1">
                      {summary.humanSide === 1 ? 'You' : 'Computer'}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    data-start="true"
                    onClick={() => startMatch(humanSide)}
                    className="w-full min-h-[44px] px-4 py-2.5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition-colors"
                  >
                    Play Again
                  </button>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setInspectingBoard(true)}
                      className="min-h-[42px] px-3 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors whitespace-nowrap"
                    >
                      Inspect Board
                    </button>
                    <button
                      type="button"
                      onClick={returnToTitle}
                      className="min-h-[42px] px-3 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors whitespace-nowrap"
                    >
                      Switch Side
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSavedGamesOpen(true)}
                    className="w-full min-h-[38px] px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-50 rounded-xl transition-colors inline-flex items-center justify-center gap-1.5"
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>Saved Matches ({savedMatches.length})</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Accessible Column Drop Strip aligned pixel-for-pixel with columns A-I */}
        {phase !== 'title' && (
          <div className="w-full">
            <div
              className="grid grid-cols-9 gap-1 sm:gap-1.5"
              style={
                gridLayout
                  ? { marginLeft: `${gridLayout.leftPx}px`, width: `${gridLayout.widthPx}px` }
                  : undefined
              }
              role="group"
              aria-label="Drop stone by column"
            >
              {COL_LABELS.map((label, colIdx) => {
                const full = position.heights[colIdx] >= HEIGHT;
                const disabled = !isHumanTurn || full;
                return (
                  <button
                    key={label}
                    type="button"
                    disabled={disabled}
                    aria-label={`Drop in column ${label}`}
                    onMouseEnter={() => isHumanTurn && setHoverCol(colIdx)}
                    onMouseLeave={() => setHoverCol(null)}
                    onClick={(e) => {
                      e.currentTarget.blur();
                      handleHumanDrop(colIdx);
                    }}
                    className={`min-h-[44px] sm:min-h-[40px] rounded-lg font-mono text-xs sm:text-sm font-semibold border transition-colors tabular-nums focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ${
                      disabled
                        ? 'bg-slate-100 border-slate-200 text-slate-400 cursor-not-allowed'
                        : hoverCol === colIdx
                          ? 'bg-slate-900 border-slate-900 text-white'
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {colIdx + 1}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Quiet Single-Line Control Hint */}
        {phase === 'gameover' && inspectingBoard ? (
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setInspectingBoard(false)}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800"
            >
              Show Summary
            </button>
            <button
              type="button"
              data-start="true"
              onClick={() => startMatch(humanSide)}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50"
            >
              Play Again
            </button>
          </div>
        ) : (
          <p className="text-xs text-slate-500 text-center">
            Click board or press 1–9 · Arrow keys + Enter · U Undo · M Mute
          </p>
        )}
      </div>

      <SavedGamesModal
        open={savedGamesOpen}
        matches={savedMatches}
        onClose={() => setSavedGamesOpen(false)}
      />
    </main>
  );
}
