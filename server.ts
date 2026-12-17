import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { applyMove, formatPlace, replayMoves } from './src/game/rules.ts';
import { runFallbackSearch } from './src/game/fallbackSearch.ts';
import {
  mergeExperienceText,
  mergeLossText,
  parseExperienceLine,
  parseLossLine,
} from './src/game/memoryCodec.ts';

const ROOT = process.cwd();
const ENGINE_CPP = path.join(ROOT, 'engine', 'connect5_engine.cpp');
const ENGINE_BIN = path.join(ROOT, 'engine', 'connect5_engine');
const ENGINE_BOOK = path.join(ROOT, 'engine', 'opening_book.txt');
const ENGINE_EXP = path.join(ROOT, 'engine', 'experience_cache.txt');
const ENGINE_LOSS = path.join(ROOT, 'engine', 'loss_memory.txt');
const ENGINE_MATCH_HISTORY = path.join(ROOT, 'engine', 'match_history.jsonl');
const ENGINE_LOSS_DRAW_TXT = path.join(ROOT, 'engine', 'losses_and_draws.txt');
const PORT = Number(process.env.PORT) || 3000;

interface MatchAiMoveLog {
  ply: number;
  move: number;
  place: string;
  score: number;
  depth: number;
  thinkingMs: number;
  source: string;
}

interface ServerMatchLogEntry {
  matchId: string;
  timestamp: string;
  outcome: 'ai_loss' | 'draw' | 'ai_win' | 'incomplete';
  aiSide: 1 | 2;
  humanSide: 1 | 2;
  moves: number[];
  places: string[];
  ply: number;
  aiMoves: MatchAiMoveLog[];
  invalidatedPlies?: number[];
}

class MatchArchive {
  private entries = new Map<string, ServerMatchLogEntry>();
  private loaded = false;

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(ENGINE_MATCH_HISTORY)) return;
      const lines = fs.readFileSync(ENGINE_MATCH_HISTORY, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as ServerMatchLogEntry;
          if (parsed && typeof parsed.matchId === 'string' && Array.isArray(parsed.moves)) {
            this.entries.set(parsed.matchId, parsed);
          }
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // ignore initial read error
    }
  }

  private flush(): void {
    try {
      fs.mkdirSync(path.dirname(ENGINE_MATCH_HISTORY), { recursive: true });
      const all = Array.from(this.entries.values());
      const trimmed = all.length > 500 ? all.slice(all.length - 500) : all;
      if (trimmed.length !== all.length) {
        this.entries.clear();
        for (const item of trimmed) this.entries.set(item.matchId, item);
      }
      const jsonl = trimmed.map((e) => JSON.stringify(e)).join('\n') + (trimmed.length ? '\n' : '');
      fs.writeFileSync(ENGINE_MATCH_HISTORY, jsonl, 'utf8');

      const reviewItems = trimmed.filter(
        (e) => e.outcome === 'ai_loss' || e.outcome === 'draw' || (e.outcome === 'incomplete' && e.moves.length >= 2)
      );
      const blocks = reviewItems.map((e) => {
        const tag = e.outcome === 'ai_loss' ? 'LOSS' : e.outcome === 'draw' ? 'DRAW' : 'INCOMPLETE';
        const starter = e.humanSide === 1 ? 'Human/Pro(P1)' : 'Computer(P1)';
        const evalStr =
          e.aiMoves.length > 0
            ? e.aiMoves
                .map((m) => `p${m.ply}:${m.place}(sc=${m.score},d=${m.depth},${m.source})`)
                .join(' ')
            : '-';
        const invStr =
          Array.isArray(e.invalidatedPlies) && e.invalidatedPlies.length > 0
            ? e.invalidatedPlies.join(',')
            : '-';
        return [
          `=== [${tag}] ${e.timestamp} | AI=P${e.aiSide} | Starter=${starter} | Plies=${e.ply} | Match=${e.matchId} ===`,
          `Moves(0-8): ${JSON.stringify(e.moves)}`,
          `Places: ${e.places.join(' ')}`,
          `AI Evals: ${evalStr}`,
          `Invalidated Plies: ${invStr}`,
        ].join('\n');
      });
      const txtHeader = '# Connect-5 Saved Losses, Draws & Incomplete Games (Newest Last)\n\n';
      fs.writeFileSync(ENGINE_LOSS_DRAW_TXT, txtHeader + blocks.join('\n\n') + (blocks.length ? '\n' : ''), 'utf8');
    } catch (err) {
      console.error('[match-archive] failed to write logs:', err instanceof Error ? err.message : err);
    }
  }

  public record(entry: ServerMatchLogEntry): ServerMatchLogEntry {
    this.ensureLoaded();
    const prev = this.entries.get(entry.matchId);
    const merged: ServerMatchLogEntry = prev
      ? {
          ...prev,
          ...entry,
          aiMoves: entry.aiMoves.length >= prev.aiMoves.length ? entry.aiMoves : prev.aiMoves,
          invalidatedPlies: entry.invalidatedPlies ?? prev.invalidatedPlies,
        }
      : entry;
    if (prev) this.entries.delete(entry.matchId);
    this.entries.set(entry.matchId, merged);
    this.flush();
    return merged;
  }

  public mergeMany(entries: readonly ServerMatchLogEntry[]): number {
    this.ensureLoaded();
    let changed = 0;
    const outcomeRank = (o: ServerMatchLogEntry['outcome']): number => (o === 'incomplete' ? 0 : 1);
    for (const incoming of entries) {
      if (!incoming || typeof incoming.matchId !== 'string' || !Array.isArray(incoming.moves) || incoming.moves.length === 0) {
        continue;
      }
      const prev = this.entries.get(incoming.matchId);
      if (!prev) {
        this.entries.set(incoming.matchId, incoming);
        changed++;
        continue;
      }
      const keepPrevOutcome = outcomeRank(prev.outcome) > outcomeRank(incoming.outcome);
      const keepPrevMoves = prev.moves.length > incoming.moves.length;
      const merged: ServerMatchLogEntry = {
        ...prev,
        ...incoming,
        outcome: keepPrevOutcome ? prev.outcome : incoming.outcome,
        moves: keepPrevMoves ? prev.moves : incoming.moves,
        places: keepPrevMoves ? prev.places : incoming.places,
        ply: keepPrevMoves ? prev.ply : incoming.ply,
        aiMoves: prev.aiMoves.length >= incoming.aiMoves.length ? prev.aiMoves : incoming.aiMoves,
        invalidatedPlies:
          (incoming.invalidatedPlies?.length ?? 0) >= (prev.invalidatedPlies?.length ?? 0)
            ? incoming.invalidatedPlies
            : prev.invalidatedPlies,
        timestamp: prev.timestamp < incoming.timestamp ? prev.timestamp : incoming.timestamp,
      };
      if (
        merged.outcome !== prev.outcome ||
        merged.moves.length !== prev.moves.length ||
        (merged.invalidatedPlies?.length ?? 0) !== (prev.invalidatedPlies?.length ?? 0)
      ) {
        this.entries.set(incoming.matchId, merged);
        changed++;
      }
    }
    if (changed > 0) {
      const sorted = Array.from(this.entries.values()).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      this.entries.clear();
      for (const item of sorted) this.entries.set(item.matchId, item);
      this.flush();
    }
    return changed;
  }

  public get(matchId: string): ServerMatchLogEntry | undefined {
    this.ensureLoaded();
    return this.entries.get(matchId);
  }

  public listAll(): ServerMatchLogEntry[] {
    this.ensureLoaded();
    return Array.from(this.entries.values());
  }

  public readTextSummary(): string {
    this.ensureLoaded();
    try {
      if (fs.existsSync(ENGINE_LOSS_DRAW_TXT)) {
        return fs.readFileSync(ENGINE_LOSS_DRAW_TXT, 'utf8');
      }
    } catch {
      // ignore
    }
    return '# No losses or draws recorded yet.\n';
  }
}

function detectEngineThreads(): string | undefined {
  if (process.env.C5_THREADS) return process.env.C5_THREADS;
  const hostCpus = Math.max(1, os.cpus().length || 4);
  try {
    // cgroup v2: "<quota> <period>"
    if (fs.existsSync('/sys/fs/cgroup/cpu.max')) {
      const raw = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim();
      const [quotaStr, periodStr] = raw.split(/\s+/);
      const quota = Number(quotaStr);
      const period = Number(periodStr);
      if (quotaStr !== 'max' && Number.isFinite(quota) && Number.isFinite(period) && period > 0) {
        const cgroupCpus = Math.max(1, Math.min(8, Math.floor(quota / period)));
        return String(Math.min(hostCpus, cgroupCpus));
      }
    }
    // cgroup v1 fallback
    if (
      fs.existsSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us') &&
      fs.existsSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us')
    ) {
      const quota = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8').trim());
      const period = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8').trim());
      if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
        const cgroupCpus = Math.max(1, Math.min(8, Math.floor(quota / period)));
        return String(Math.min(hostCpus, cgroupCpus));
      }
    }
  } catch {
    // ignore cgroup detection failure
  }
  return undefined;
}

interface NativeResult {
  move: number;
  score: number;
  depth: number;
  nodes: number;
  nps: number;
  thinkingMs: number;
  source: string;
}

interface LineWaiter {
  resolve: (line: string) => void;
  reject: (err: Error) => void;
}

class NativeEngineClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private lineWaiters: LineWaiter[] = [];
  private queue: Promise<void> = Promise.resolve();
  private ready = false;
  private available = false;
  private pendingMoveCount = 0;
  private ponderTicket = 0;

  constructor() {
    this.ensureBinary();
  }

  private isExecutable(filePath: string): boolean {
    try {
      fs.accessSync(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  private ensureBinary(): void {
    try {
      if (fs.existsSync(ENGINE_BIN)) {
        try {
          fs.chmodSync(ENGINE_BIN, 0o755);
        } catch {
          // ignore chmod error and check X_OK below
        }
      }

      if ((!fs.existsSync(ENGINE_BIN) || !this.isExecutable(ENGINE_BIN)) && fs.existsSync(ENGINE_CPP)) {
        execFileSync(
          'g++',
          ['-O3', '-march=native', '-DNDEBUG', '-std=c++17', '-pthread', ENGINE_CPP, '-o', ENGINE_BIN],
          { cwd: ROOT, stdio: 'pipe' }
        );
        try {
          fs.chmodSync(ENGINE_BIN, 0o755);
        } catch {
          // ignore
        }
      }

      this.available = fs.existsSync(ENGINE_BIN) && this.isExecutable(ENGINE_BIN);
    } catch {
      this.available = false;
    }
  }

  private spawnProcess(): void {
    if (!this.available) return;
    if (this.proc) return;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      C5_TT_MB: process.env.C5_TT_MB || '128',
    };
    const detectedThreads = detectEngineThreads();
    if (detectedThreads) {
      env.C5_THREADS = detectedThreads;
    }

    const proc = spawn(ENGINE_BIN, [], {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (this.rl !== rl) return;
      const waiter = this.lineWaiters.shift();
      if (waiter) waiter.resolve(line);
    });
    rl.on('error', () => {});

    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1024);
    });

    const cleanup = (errLine: string) => {
      // Only clean up shared client state if this process is still the active one.
      if (this.proc !== proc) {
        try {
          rl.close();
        } catch {
          // ignore
        }
        return;
      }
      this.proc = null;
      this.rl = null;
      this.ready = false;
      try {
        rl.close();
      } catch {
        // ignore
      }
      while (this.lineWaiters.length > 0) {
        const w = this.lineWaiters.shift();
        if (w) w.reject(new Error(errLine));
      }
      if (stderrTail.trim()) {
        console.error(`[engine] stderr on ${errLine}:`, stderrTail.trim());
      }
    };

    proc.stdin.on('error', () => {});
    proc.stdout.on('error', () => {});
    proc.stderr.on('error', () => {});
    proc.on('error', (err) => {
      console.error('[engine] process error:', err.message);
      cleanup('ERR ENGINE_SPAWN');
    });
    proc.on('close', (code, signal) => {
      if (this.proc === proc && (code !== 0 || signal)) {
        console.error(`[engine] exited unexpectedly (code=${code}, signal=${signal})`);
      }
      cleanup('ERR ENGINE_EXITED');
    });

    this.proc = proc;
    this.rl = rl;
  }

  private sendAndReadLine(cmd: string, timeoutMs = 10000): Promise<string> {
    return new Promise((resolve, reject) => {
      this.spawnProcess();
      const activeProc = this.proc;
      if (!activeProc) {
        reject(new Error('Native engine unavailable'));
        return;
      }
      let settled = false;
      const waiter: LineWaiter = {
        resolve: (line: string) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(line);
          }
        },
        reject: (err: Error) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        },
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          const idx = this.lineWaiters.indexOf(waiter);
          if (idx >= 0) this.lineWaiters.splice(idx, 1);
          console.error(`[engine] command timeout (${timeoutMs}ms): ${cmd.split(' ')[0]}`);
          this.kill();
          reject(new Error('Engine command timeout'));
        }
      }, timeoutMs);

      this.lineWaiters.push(waiter);

      try {
        activeProc.stdin.write(`${cmd}\n`);
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const idx = this.lineWaiters.indexOf(waiter);
          if (idx >= 0) this.lineWaiters.splice(idx, 1);
          this.kill();
          reject(err instanceof Error ? err : new Error('Engine write failed'));
        }
      }
    });
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.available) throw new Error('Native engine unavailable');
    if (this.ready && this.proc) return;

    const pingLine = await this.sendAndReadLine('READY', 8000);
    if (!pingLine.startsWith('OK')) {
      throw new Error(`Unexpected READY response: ${pingLine}`);
    }
    if (fs.existsSync(ENGINE_BOOK)) {
      const bookLine = await this.sendAndReadLine(`BOOKLOAD ${ENGINE_BOOK}`, 8000);
      if (!bookLine.startsWith('OK')) {
        console.error('[engine] book load warning:', bookLine);
      }
    }
    const expLine = await this.sendAndReadLine(`EXPLOAD ${ENGINE_EXP}`, 8000);
    if (!expLine.startsWith('OK')) {
      console.error('[engine] experience load warning:', expLine);
    }
    const lossLine = await this.sendAndReadLine(`LOSSLOAD ${ENGINE_LOSS}`, 8000);
    if (!lossLine.startsWith('OK')) {
      console.error('[engine] loss memory load warning:', lossLine);
    }
    this.ready = true;
  }

  public isAvailable(): boolean {
    return this.available;
  }

  public async warmUp(): Promise<void> {
    if (!this.available) return;
    await this.runExclusive(async () => {
      await this.ensureInitialized();
    });
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  public async findBestMove(
    moves: readonly number[],
    budgetMs: number,
    isAborted?: () => boolean
  ): Promise<NativeResult> {
    this.pendingMoveCount++;
    try {
      return await this.runExclusive(async () => {
        if (isAborted?.()) {
          throw new Error('Request aborted by client');
        }
        await this.ensureInitialized();
        if (isAborted?.()) {
          throw new Error('Request aborted by client');
        }
        const csv = moves.length === 0 ? '-' : moves.join(',');
        const line = await this.sendAndReadLine(`GO ${csv} ${budgetMs}`, budgetMs + 6000);
        if (!line.startsWith('BESTMOVE ')) {
          throw new Error(`Engine error: ${line}`);
        }
        const tokens = line.trim().split(/\s+/);
        const move = Number(tokens[1]);
        const kv: Record<string, string> = {};
        for (let i = 2; i < tokens.length; i++) {
          const eq = tokens[i].indexOf('=');
          if (eq > 0) {
            kv[tokens[i].slice(0, eq)] = tokens[i].slice(eq + 1);
          }
        }
        return {
          move,
          score: Number(kv.score ?? 0),
          depth: Number(kv.depth ?? 0),
          nodes: Number(kv.nodes ?? 0),
          nps: Number(kv.nps ?? 0),
          thinkingMs: Number(kv.ms ?? 0),
          source: kv.src ?? 'native',
        };
      });
    } finally {
      this.pendingMoveCount = Math.max(0, this.pendingMoveCount - 1);
    }
  }

  public async startPonder(moves: readonly number[], maxMs = 12000): Promise<void> {
    if (!this.available || this.pendingMoveCount > 0) return;
    const ticket = ++this.ponderTicket;
    return this.runExclusive(async () => {
      if (this.pendingMoveCount > 0 || ticket !== this.ponderTicket) return;
      await this.ensureInitialized();
      if (this.pendingMoveCount > 0 || ticket !== this.ponderTicket) return;
      const csv = moves.length === 0 ? '-' : moves.join(',');
      await this.sendAndReadLine(`PONDER ${csv} ${maxMs}`, 8000);
    });
  }

  public async learnLoss(moves: readonly number[], targetIdx = -1): Promise<number[]> {
    if (!this.available || moves.length < 2) return [];
    return this.runExclusive(async () => {
      await this.ensureInitialized();
      const csv = moves.join(',');
      const cmd = targetIdx === 0 || targetIdx === 1 ? `LEARNLOSS ${csv} ${targetIdx}` : `LEARNLOSS ${csv}`;
      const line = await this.sendAndReadLine(cmd, 15000);
      if (!line.startsWith('OK LEARNED')) return [];
      const match = /plies=([^\s]+)/.exec(line);
      if (!match || match[1] === '-') return [];
      return match[1]
        .split(',')
        .map((s) => Number(s))
        .filter((n) => Number.isInteger(n) && n >= 0);
    });
  }

  private async stopPonderLocked(): Promise<void> {
    if (this.available && this.ready && this.proc) {
      await this.sendAndReadLine('SETOPTION ponder_stop 0', 4000).catch(() => {});
    }
  }

  public async readMemorySnapshot(): Promise<{
    experience: ReturnType<typeof parseExperienceLine>[];
    lossAvoidances: ReturnType<typeof parseLossLine>[];
  }> {
    return this.runExclusive(async () => {
      await this.stopPonderLocked();
      const expText = fs.existsSync(ENGINE_EXP) ? fs.readFileSync(ENGINE_EXP, 'utf8') : '';
      const lossText = fs.existsSync(ENGINE_LOSS) ? fs.readFileSync(ENGINE_LOSS, 'utf8') : '';
      const experience = mergeExperienceText(expText, []).entries;
      const lossAvoidances = mergeLossText(lossText, []).entries;
      return { experience, lossAvoidances };
    });
  }

  public async hydrateMemory(
    expLines: readonly string[],
    lossLines: readonly string[]
  ): Promise<{ expCount: number; lossCount: number; addedExp: number; addedLoss: number }> {
    return this.runExclusive(async () => {
      await this.stopPonderLocked();
      fs.mkdirSync(path.dirname(ENGINE_EXP), { recursive: true });
      const prevExpText = fs.existsSync(ENGINE_EXP) ? fs.readFileSync(ENGINE_EXP, 'utf8') : '';
      const prevLossText = fs.existsSync(ENGINE_LOSS) ? fs.readFileSync(ENGINE_LOSS, 'utf8') : '';

      const mergedExp = mergeExperienceText(prevExpText, expLines);
      const mergedLoss = mergeLossText(prevLossText, lossLines);

      if (mergedExp.addedOrUpdated > 0 || !fs.existsSync(ENGINE_EXP)) {
        fs.writeFileSync(ENGINE_EXP, mergedExp.text, 'utf8');
        if (this.available && this.ready && this.proc) {
          await this.sendAndReadLine(`EXPLOAD ${ENGINE_EXP}`, 8000).catch(() => {});
        }
      }
      if (mergedLoss.addedOrUpdated > 0 || !fs.existsSync(ENGINE_LOSS)) {
        fs.writeFileSync(ENGINE_LOSS, mergedLoss.text, 'utf8');
        if (this.available && this.ready && this.proc) {
          await this.sendAndReadLine(`LOSSLOAD ${ENGINE_LOSS}`, 8000).catch(() => {});
        }
      }

      return {
        expCount: mergedExp.entries.length,
        lossCount: mergedLoss.entries.length,
        addedExp: mergedExp.addedOrUpdated,
        addedLoss: mergedLoss.addedOrUpdated,
      };
    });
  }

  public kill(): void {
    const proc = this.proc;
    const rl = this.rl;
    this.proc = null;
    this.rl = null;
    this.ready = false;

    try {
      rl?.close();
    } catch {
      // ignore
    }

    while (this.lineWaiters.length > 0) {
      const w = this.lineWaiters.shift();
      if (w) w.reject(new Error('Engine process restarted'));
    }

    if (proc) {
      let exited = false;
      proc.once('exit', () => {
        exited = true;
      });
      try {
        proc.stdin.write('QUIT\n');
      } catch {
        // ignore
      }
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      const forceTimer = setTimeout(() => {
        if (!exited && proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 500);
      forceTimer.unref();
    }
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '512kb' }));

  const nativeEngine = new NativeEngineClient();
  const matchArchive = new MatchArchive();
  void nativeEngine.warmUp().catch(() => {});

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      engine: nativeEngine.isAvailable() ? 'native' : 'fallback',
    });
  });

  app.post('/api/move', async (req, res) => {
    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
      }
    });

    try {
      const body = req.body as { moves?: unknown; budgetMs?: unknown } | undefined;
      if (!body || !Array.isArray(body.moves)) {
        res.status(400).json({ error: 'moves must be an array of column indices' });
        return;
      }

      const moves = body.moves.map((m) => Number(m));
      const pos = replayMoves(moves);
      if (pos.isTerminal) {
        res.status(400).json({ error: 'Game is already terminal' });
        return;
      }

      const rawBudget = Number(body.budgetMs);
      const budgetMs = Number.isFinite(rawBudget)
        ? Math.min(5900, Math.max(250, Math.round(rawBudget)))
        : 4800;

      let result: NativeResult;
      try {
        result = await nativeEngine.findBestMove(moves, budgetMs, () => clientClosed);
      } catch (err) {
        if (clientClosed) return;
        console.error('[api/move] native engine fallback:', err instanceof Error ? err.message : err);
        const fb = runFallbackSearch(pos, Math.min(budgetMs, 1500));
        result = {
          move: fb.move,
          score: fb.score,
          depth: fb.depth,
          nodes: fb.nodes,
          nps: 0,
          thinkingMs: fb.elapsedMs,
          source: fb.source,
        };
      }

      if (clientClosed || res.writableEnded) return;

      const row = pos.heights[result.move];
      const nextPos = applyMove(pos, result.move);

      res.json({
        move: result.move,
        row,
        place: formatPlace(result.move, row),
        score: result.score,
        depth: result.depth,
        nodes: result.nodes,
        nps: result.nps,
        thinkingMs: result.thinkingMs,
        source: result.source,
        winner: nextPos.winner,
        winningLine: nextPos.winningLine,
        isDraw: nextPos.isDraw,
        isTerminal: nextPos.isTerminal,
      });

      if (!nextPos.isTerminal && nextPos.moves.length > 0 && nativeEngine.isAvailable()) {
        void nativeEngine.startPonder(nextPos.moves, 4000).catch(() => {});
      }
    } catch (err) {
      if (clientClosed || res.writableEnded) return;
      const message = err instanceof Error ? err.message : 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/ponder', (req, res) => {
    try {
      const body = req.body as { moves?: unknown } | undefined;
      if (!body || !Array.isArray(body.moves)) {
        res.status(400).json({ error: 'moves must be an array of column indices' });
        return;
      }
      const moves = body.moves.map((m) => Number(m));
      const pos = replayMoves(moves);
      if (!pos.isTerminal && moves.length > 0 && nativeEngine.isAvailable()) {
        void nativeEngine.startPonder(moves, 5000).catch(() => {});
      }
      res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  const sanitizeAiMoves = (raw: unknown): MatchAiMoveLog[] => {
    if (!Array.isArray(raw)) return [];
    const out: MatchAiMoveLog[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const ply = Number(r.ply);
      const move = Number(r.move);
      if (!Number.isInteger(ply) || ply < 0 || !Number.isInteger(move) || move < 0 || move > 8) continue;
      out.push({
        ply,
        move,
        place: typeof r.place === 'string' ? r.place : '',
        score: Number.isFinite(Number(r.score)) ? Number(r.score) : 0,
        depth: Number.isFinite(Number(r.depth)) ? Number(r.depth) : 0,
        thinkingMs: Number.isFinite(Number(r.thinkingMs)) ? Number(r.thinkingMs) : 0,
        source: typeof r.source === 'string' ? r.source : 'search',
      });
    }
    return out;
  };

  const buildPlaces = (moves: readonly number[]): string[] => {
    const places: string[] = [];
    const heights = new Array<number>(9).fill(0);
    for (const col of moves) {
      const row = heights[col];
      heights[col]++;
      places.push(formatPlace(col, row));
    }
    return places;
  };

  app.post('/api/learn-loss', async (req, res) => {
    try {
      const body = req.body as
        | { moves?: unknown; aiSide?: unknown; matchId?: unknown; aiMoves?: unknown }
        | undefined;
      if (!body || !Array.isArray(body.moves)) {
        res.status(400).json({ error: 'moves must be an array of column indices' });
        return;
      }
      const moves = body.moves.map((m) => Number(m));
      const pos = replayMoves(moves);
      if (!pos.isTerminal || (!pos.isDraw && !pos.winner)) {
        res.json({ ok: true, invalidatedPlies: [] });
        return;
      }
      const aiSide: 1 | 2 = body.aiSide === 1 ? 1 : body.aiSide === 2 ? 2 : pos.winner === 1 ? 2 : 1;
      const humanSide: 1 | 2 = aiSide === 1 ? 2 : 1;
      const targetIdx = body.aiSide === 1 || body.aiSide === 2 ? Number(body.aiSide) - 1 : -1;

      const outcome: 'ai_loss' | 'draw' | 'ai_win' = pos.isDraw
        ? 'draw'
        : pos.winner === aiSide
          ? 'ai_win'
          : 'ai_loss';
      const matchId =
        typeof body.matchId === 'string' && body.matchId.trim()
          ? body.matchId.trim().slice(0, 80)
          : `m-${Date.now()}-${moves.slice(0, 8).join('')}`;
      const places = buildPlaces(moves);
      const aiMoves = sanitizeAiMoves(body.aiMoves);
      const timestamp = new Date().toISOString();

      const existingEntry = matchArchive.get(matchId);
      if (
        existingEntry &&
        existingEntry.outcome !== 'incomplete' &&
        Array.isArray(existingEntry.invalidatedPlies) &&
        existingEntry.moves.length === moves.length
      ) {
        res.json({ ok: true, invalidatedPlies: existingEntry.invalidatedPlies, deduplicated: true });
        return;
      }

      matchArchive.record({
        matchId,
        timestamp,
        outcome,
        aiSide,
        humanSide,
        moves,
        places,
        ply: pos.ply,
        aiMoves,
      });

      const invalidatedPlies = await nativeEngine.learnLoss(moves, targetIdx);
      matchArchive.record({
        matchId,
        timestamp,
        outcome,
        aiSide,
        humanSide,
        moves,
        places,
        ply: pos.ply,
        aiMoves,
        invalidatedPlies,
      });

      res.json({ ok: true, invalidatedPlies });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/match-log', (req, res) => {
    try {
      const body = req.body as
        | {
            matchId?: unknown;
            aiSide?: unknown;
            humanSide?: unknown;
            moves?: unknown;
            aiMoves?: unknown;
            invalidatedPlies?: unknown;
          }
        | undefined;
      if (!body || !Array.isArray(body.moves)) {
        res.status(400).json({ error: 'moves must be an array of column indices' });
        return;
      }
      const moves = body.moves.map((m) => Number(m));
      if (moves.length === 0) {
        res.json({ ok: true });
        return;
      }
      const pos = replayMoves(moves);
      const aiSide: 1 | 2 = body.aiSide === 1 ? 1 : 2;
      const humanSide: 1 | 2 = aiSide === 1 ? 2 : 1;
      const outcome: ServerMatchLogEntry['outcome'] = !pos.isTerminal
        ? 'incomplete'
        : pos.isDraw
          ? 'draw'
          : pos.winner === aiSide
            ? 'ai_win'
            : 'ai_loss';
      const matchId =
        typeof body.matchId === 'string' && body.matchId.trim()
          ? body.matchId.trim().slice(0, 80)
          : `m-${Date.now()}-${moves.slice(0, 8).join('')}`;
      const invalidatedPlies = Array.isArray(body.invalidatedPlies)
        ? body.invalidatedPlies.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
        : undefined;

      const saved = matchArchive.record({
        matchId,
        timestamp: new Date().toISOString(),
        outcome,
        aiSide,
        humanSide,
        moves,
        places: buildPlaces(moves),
        ply: pos.ply,
        aiMoves: sanitizeAiMoves(body.aiMoves),
        invalidatedPlies,
      });
      res.json({ ok: true, matchId: saved.matchId, outcome: saved.outcome });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/match-logs', (req, res) => {
    if (req.query.format === 'text') {
      res.type('text/plain; charset=utf-8').send(matchArchive.readTextSummary());
      return;
    }
    const matches = matchArchive.listAll();
    const losses = matches.filter((m) => m.outcome === 'ai_loss').length;
    const draws = matches.filter((m) => m.outcome === 'draw').length;
    const wins = matches.filter((m) => m.outcome === 'ai_win').length;
    const incomplete = matches.filter((m) => m.outcome === 'incomplete').length;
    res.json({
      total: matches.length,
      losses,
      draws,
      wins,
      incomplete,
      matches,
    });
  });

  app.get('/api/engine-memory', async (_req, res) => {
    try {
      const snap = await nativeEngine.readMemorySnapshot();
      res.json({
        experience: snap.experience,
        lossAvoidances: snap.lossAvoidances,
        matches: matchArchive.listAll(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to read engine memory';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/engine-memory/hydrate', async (req, res) => {
    try {
      const body = req.body as
        | {
            experienceLines?: unknown;
            lossLines?: unknown;
            matches?: unknown;
          }
        | undefined;
      const expLines = Array.isArray(body?.experienceLines)
        ? body.experienceLines.filter((s): s is string => typeof s === 'string')
        : [];
      const lossLines = Array.isArray(body?.lossLines)
        ? body.lossLines.filter((s): s is string => typeof s === 'string')
        : [];

      const incomingMatches: ServerMatchLogEntry[] = [];
      if (Array.isArray(body?.matches)) {
        for (const raw of body.matches) {
          if (!raw || typeof raw !== 'object') continue;
          const m = raw as Record<string, unknown>;
          if (typeof m.matchId !== 'string' || !Array.isArray(m.moves)) continue;
          const moves = m.moves.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 8);
          if (moves.length === 0 || moves.length > 63) continue;
          let posOk = true;
          try {
            replayMoves(moves);
          } catch {
            posOk = false;
          }
          if (!posOk) continue;
          const aiSide: 1 | 2 = m.aiSide === 1 ? 1 : 2;
          const humanSide: 1 | 2 = aiSide === 1 ? 2 : 1;
          const outcome: ServerMatchLogEntry['outcome'] =
            m.outcome === 'ai_win' || m.outcome === 'ai_loss' || m.outcome === 'draw' || m.outcome === 'incomplete'
              ? m.outcome
              : 'incomplete';
          const invalidatedPlies = Array.isArray(m.invalidatedPlies)
            ? m.invalidatedPlies.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < 63)
            : undefined;
          incomingMatches.push({
            matchId: m.matchId.slice(0, 80),
            timestamp: typeof m.timestamp === 'string' && m.timestamp ? m.timestamp : new Date().toISOString(),
            outcome,
            aiSide,
            humanSide,
            moves,
            places: buildPlaces(moves),
            ply: moves.length,
            aiMoves: sanitizeAiMoves(m.aiMoves),
            invalidatedPlies,
          });
        }
      }

      const memStats = await nativeEngine.hydrateMemory(expLines, lossLines);
      const addedMatches = matchArchive.mergeMany(incomingMatches);
      res.json({
        ok: true,
        ...memStats,
        addedMatches,
        totalMatches: matchArchive.listAll().length,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to hydrate engine memory';
      res.status(400).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        allowedHosts: true,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(ROOT, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });

  const shutdown = () => {
    nativeEngine.kill();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('uncaughtException', (err) => {
    console.error('[server] uncaughtException:', err instanceof Error ? err.stack || err.message : err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[server] unhandledRejection:', reason instanceof Error ? reason.stack || reason.message : reason);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
