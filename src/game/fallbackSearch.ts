import {
  CELLS,
  type GamePosition,
  HEIGHT,
  type Player,
  WIDTH,
  WIN_WINDOWS,
  applyMove,
  cellIndex,
  getLegalColumns,
} from './rules.ts';

const COL_ORDER = [4, 3, 5, 2, 6, 1, 7, 0, 8];
const MATE = 100000;

function evaluateStatic(pos: GamePosition): number {
  const me: Player = pos.toMove;
  const opp: Player = me === 1 ? 2 : 1;
  let score = 0;

  for (let c = 0; c < WIDTH; c++) {
    const centerBonus = 4 - Math.abs(c - 4);
    for (let r = 0; r < pos.heights[c]; r++) {
      const v = pos.board[cellIndex(c, r)];
      if (v === me) score += centerBonus * 3 + (HEIGHT - r);
      else if (v === opp) score -= centerBonus * 3 + (HEIGHT - r);
    }
  }

  for (let i = 0; i < WIN_WINDOWS.length; i++) {
    const w = WIN_WINDOWS[i];
    let mc = 0;
    let oc = 0;
    for (let k = 0; k < 5; k++) {
      const v = pos.board[w[k]];
      if (v === me) mc++;
      else if (v === opp) oc++;
    }
    if (mc > 0 && oc > 0) continue;
    if (mc === 4) score += 450;
    else if (mc === 3) score += 75;
    else if (mc === 2) score += 16;
    else if (mc === 1) score += 3;
    else if (oc === 4) score -= 450;
    else if (oc === 3) score -= 75;
    else if (oc === 2) score -= 16;
    else if (oc === 1) score -= 3;
  }

  return score;
}

export interface FallbackSearchResult {
  move: number;
  score: number;
  depth: number;
  nodes: number;
  elapsedMs: number;
  source: string;
}

export function runFallbackSearch(pos: GamePosition, budgetMs = 1500): FallbackSearchResult {
  const start = Date.now();
  const legal = getLegalColumns(pos);
  if (legal.length === 0) {
    return { move: -1, score: 0, depth: 0, nodes: 0, elapsedMs: 0, source: 'terminal' };
  }
  if (legal.length === 1) {
    return { move: legal[0], score: 0, depth: 1, nodes: 1, elapsedMs: 0, source: 'fallback_forced' };
  }

  // Immediate win check
  for (const c of COL_ORDER) {
    if (pos.heights[c] >= HEIGHT) continue;
    const child = applyMove(pos, c);
    if (child.winner === pos.toMove) {
      return { move: c, score: MATE, depth: 1, nodes: 1, elapsedMs: Date.now() - start, source: 'fallback_win1' };
    }
  }

  // Immediate block check
  const oppTurn: Player = pos.toMove === 1 ? 2 : 1;
  const oppPos: GamePosition = { ...pos, toMove: oppTurn };
  for (const c of COL_ORDER) {
    if (pos.heights[c] >= HEIGHT) continue;
    const child = applyMove(oppPos, c);
    if (child.winner === oppTurn) {
      return { move: c, score: 0, depth: 1, nodes: 1, elapsedMs: Date.now() - start, source: 'fallback_block' };
    }
  }

  let nodes = 0;
  let aborted = false;

  const orderedLegal = COL_ORDER.filter((c) => pos.heights[c] < HEIGHT);

  function alphabeta(node: GamePosition, depth: number, alpha: number, beta: number, ply: number): number {
    nodes++;
    if ((nodes & 1023) === 0 && Date.now() - start >= budgetMs) {
      aborted = true;
      return 0;
    }
    if (node.winner !== null) {
      return node.winner === node.toMove ? MATE - ply : -(MATE - ply);
    }
    if (node.ply >= CELLS) return 0;
    if (depth <= 0) return evaluateStatic(node);

    let best = -MATE - 10;
    for (const c of COL_ORDER) {
      if (node.heights[c] >= HEIGHT) continue;
      const child = applyMove(node, c);
      const val = child.winner !== null ? MATE - (ply + 1) : -alphabeta(child, depth - 1, -beta, -alpha, ply + 1);
      if (aborted) return 0;
      if (val > best) best = val;
      if (val > alpha) alpha = val;
      if (alpha >= beta) break;
    }
    return best;
  }

  let bestMove = orderedLegal[0];
  let bestScore = 0;
  let completedDepth = 0;

  for (let d = 1; d <= 10; d++) {
    let iterBestMove = bestMove;
    let iterBestScore = -MATE - 10;
    let alpha = -MATE - 10;
    const beta = MATE + 10;

    for (const c of orderedLegal) {
      const child = applyMove(pos, c);
      const val = child.winner !== null ? MATE - 1 : -alphabeta(child, d - 1, -beta, -alpha, 1);
      if (aborted) break;
      if (val > iterBestScore) {
        iterBestScore = val;
        iterBestMove = c;
      }
      if (val > alpha) alpha = val;
    }

    if (aborted) break;
    bestMove = iterBestMove;
    bestScore = iterBestScore;
    completedDepth = d;
    if (bestScore >= MATE - 100 || Date.now() - start > budgetMs * 0.65) break;
  }

  return {
    move: bestMove,
    score: bestScore,
    depth: completedDepth,
    nodes,
    elapsedMs: Date.now() - start,
    source: 'fallback_ts',
  };
}
