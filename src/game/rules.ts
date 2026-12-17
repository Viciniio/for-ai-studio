export const WIDTH = 9;
export const HEIGHT = 7;
export const CONNECT = 5;
export const CELLS = WIDTH * HEIGHT;

export type Player = 1 | 2; // 1 = First Player (X), 2 = Second Player (O)
export type CellValue = 0 | Player;

export interface WinResult {
  winner: Player | null;
  winningLine: [number, number][] | null; // Array of [col, row] pairs
}

export interface GamePosition {
  board: CellValue[]; // length 63: col * HEIGHT + row, row 0 = bottom
  heights: number[]; // length 9
  moves: number[]; // column history 0..8
  toMove: Player;
  ply: number;
  winner: Player | null;
  winningLine: [number, number][] | null;
  isDraw: boolean;
  isTerminal: boolean;
}

export const COL_LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'] as const;

export function buildWinningWindows(): readonly (readonly number[])[] {
  const windows: number[][] = [];
  const dirs: readonly [number, number][] = [
    [1, 0],
    [0, 1],
    [1, 1],
    [1, -1],
  ];
  for (let c = 0; c < WIDTH; c++) {
    for (let r = 0; r < HEIGHT; r++) {
      for (const [dc, dr] of dirs) {
        const ec = c + (CONNECT - 1) * dc;
        const er = r + (CONNECT - 1) * dr;
        if (ec >= 0 && ec < WIDTH && er >= 0 && er < HEIGHT) {
          const line: number[] = [];
          for (let k = 0; k < CONNECT; k++) {
            line.push((c + k * dc) * HEIGHT + (r + k * dr));
          }
          windows.push(line);
        }
      }
    }
  }
  return windows;
}

export const WIN_WINDOWS = buildWinningWindows();

export function cellIndex(col: number, row: number): number {
  return col * HEIGHT + row;
}

export function formatPlace(col: number, row: number): string {
  return `${COL_LABELS[col]}${row + 1}`;
}

export function detectWin(board: readonly CellValue[]): WinResult {
  for (let i = 0; i < WIN_WINDOWS.length; i++) {
    const line = WIN_WINDOWS[i];
    const first = board[line[0]];
    if (first === 0) continue;
    if (
      board[line[1]] === first &&
      board[line[2]] === first &&
      board[line[3]] === first &&
      board[line[4]] === first
    ) {
      return {
        winner: first,
        winningLine: line.map((idx) => [Math.floor(idx / HEIGHT), idx % HEIGHT]),
      };
    }
  }
  return { winner: null, winningLine: null };
}

export function createEmptyPosition(): GamePosition {
  return {
    board: new Array<CellValue>(CELLS).fill(0),
    heights: new Array<number>(WIDTH).fill(0),
    moves: [],
    toMove: 1,
    ply: 0,
    winner: null,
    winningLine: null,
    isDraw: false,
    isTerminal: false,
  };
}

export function getLegalColumns(pos: GamePosition): number[] {
  if (pos.isTerminal) return [];
  const cols: number[] = [];
  for (let c = 0; c < WIDTH; c++) {
    if (pos.heights[c] < HEIGHT) cols.push(c);
  }
  return cols;
}

export function applyMove(pos: GamePosition, col: number): GamePosition {
  if (pos.isTerminal) {
    throw new Error('Cannot play a move after the game has ended');
  }
  if (!Number.isInteger(col) || col < 0 || col >= WIDTH) {
    throw new Error(`Invalid column index: ${col}`);
  }
  const row = pos.heights[col];
  if (row >= HEIGHT) {
    throw new Error(`Column ${col} is full`);
  }

  const nextBoard = pos.board.slice();
  nextBoard[cellIndex(col, row)] = pos.toMove;

  const nextHeights = pos.heights.slice();
  nextHeights[col] = row + 1;

  const nextMoves = pos.moves.concat(col);
  const nextPly = pos.ply + 1;
  const win = detectWin(nextBoard);
  const isDraw = win.winner === null && nextPly === CELLS;
  const isTerminal = win.winner !== null || isDraw;

  return {
    board: nextBoard,
    heights: nextHeights,
    moves: nextMoves,
    toMove: pos.toMove === 1 ? 2 : 1,
    ply: nextPly,
    winner: win.winner,
    winningLine: win.winningLine,
    isDraw,
    isTerminal,
  };
}

export function replayMoves(moves: readonly number[]): GamePosition {
  let pos = createEmptyPosition();
  for (let i = 0; i < moves.length; i++) {
    pos = applyMove(pos, moves[i]);
  }
  return pos;
}

export function mirrorColumn(col: number): number {
  return WIDTH - 1 - col;
}
