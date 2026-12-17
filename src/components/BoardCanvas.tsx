import { useEffect, useRef } from 'react';
import { COL_LABELS, GamePosition, HEIGHT, Player, WIDTH, cellIndex } from '../game/rules';

interface DropAnim {
  col: number;
  row: number;
  player: Player;
  startTime: number;
  duration: number;
}

interface BoardCanvasProps {
  position: GamePosition;
  humanSide: Player;
  hoverCol: number | null;
  interactive: boolean;
  lastMove: { col: number; row: number; player: Player } | null;
  onColumnHover: (col: number | null) => void;
  onColumnSelect: (col: number) => void;
  onGridLayout?: (metrics: { leftPx: number; widthPx: number }) => void;
}

function getStoneColors(player: Player, humanSide: Player) {
  const isHuman = player === humanSide;
  if (isHuman) {
    return {
      fill: '#2563EB',
      highlight: '#60A5FA',
      shadow: '#1D4ED8',
      ring: '#DBEAFE',
    };
  }
  return {
    fill: '#E11D48',
    highlight: '#FB7185',
    shadow: '#9F1239',
    ring: '#FFE4E6',
  };
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

export default function BoardCanvas({
  position,
  humanSide,
  hoverCol,
  interactive,
  lastMove,
  onColumnHover,
  onColumnSelect,
  onGridLayout,
}: BoardCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const propsRef = useRef({
    position,
    humanSide,
    hoverCol,
    interactive,
    lastMove,
    onColumnHover,
    onColumnSelect,
    onGridLayout,
  });
  propsRef.current = {
    position,
    humanSide,
    hoverCol,
    interactive,
    lastMove,
    onColumnHover,
    onColumnSelect,
    onGridLayout,
  };

  const animRef = useRef<DropAnim | null>(null);
  const prevPlyRef = useRef<number>(position.ply);
  const dirtyRef = useRef<boolean>(true);
  const sizeRef = useRef<{ width: number; height: number; dpr: number }>({
    width: 640,
    height: 510,
    dpr: 1,
  });

  // Trigger drop animation when ply increases by 1
  useEffect(() => {
    const prevPly = prevPlyRef.current;
    prevPlyRef.current = position.ply;
    if (position.ply === prevPly + 1 && lastMove) {
      animRef.current = {
        col: lastMove.col,
        row: lastMove.row,
        player: lastMove.player,
        startTime: performance.now(),
        duration: 210,
      };
    } else if (position.ply <= prevPly) {
      animRef.current = null;
    }
    dirtyRef.current = true;
  }, [position, lastMove]);

  useEffect(() => {
    dirtyRef.current = true;
  }, [hoverCol, interactive, humanSide]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const updateSize = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(300, Math.floor(rect.width));
      const height = Math.max(240, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      sizeRef.current = { width, height, dpr };
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      dirtyRef.current = true;

      const padX = Math.max(14, Math.round(width * 0.036));
      const padTop = Math.max(14, Math.round(height * 0.04));
      const padBottom = Math.max(26, Math.round(height * 0.068));
      const gridW = width - padX * 2;
      const gridH = height - padTop - padBottom;
      const cellSize = Math.min(gridW / WIDTH, gridH / HEIGHT);
      const totalW = cellSize * WIDTH;
      const originX = (width - totalW) / 2;
      propsRef.current.onGridLayout?.({ leftPx: originX, widthPx: totalW });
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(container);

    let rafId = 0;

    const draw = (now: number) => {
      const anim = animRef.current;
      if (anim || dirtyRef.current) {
        dirtyRef.current = false;
        const { width, height, dpr } = sizeRef.current;
        const {
          position: pos,
          humanSide: hSide,
          hoverCol: hCol,
          interactive: isInteractive,
          lastMove: lMove,
        } = propsRef.current;

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, width, height);

        const padX = Math.max(14, Math.round(width * 0.036));
        const padTop = Math.max(14, Math.round(height * 0.04));
        const padBottom = Math.max(26, Math.round(height * 0.068));

        const gridW = width - padX * 2;
        const gridH = height - padTop - padBottom;
        const cellSize = Math.min(gridW / WIDTH, gridH / HEIGHT);
        const totalW = cellSize * WIDTH;
        const totalH = cellSize * HEIGHT;
        const originX = (width - totalW) / 2;
        const originY = padTop + (gridH - totalH) / 2;

        // Board housing
        const frameRadius = Math.max(12, Math.round(cellSize * 0.28));
        ctx.fillStyle = '#13222E';
        traceRoundedRect(ctx, 0, 0, width, height, frameRadius);
        ctx.fill();

        // Subtle inner board slab
        ctx.fillStyle = '#192C3B';
        traceRoundedRect(
          ctx,
          originX - 8,
          originY - 8,
          totalW + 16,
          totalH + 16,
          Math.max(8, frameRadius - 6)
        );
        ctx.fill();

        // Column hover guide highlight
        if (isInteractive && hCol !== null && hCol >= 0 && hCol < WIDTH && pos.heights[hCol] < HEIGHT) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
          traceRoundedRect(ctx, originX + hCol * cellSize + 2, originY + 2, cellSize - 4, totalH - 4, 8);
          ctx.fill();
        }

        const holeRadius = cellSize * 0.375;

        // Animation progress if active
        let animProgress = 1;
        let animActive = false;
        if (anim) {
          const t = Math.min(1, Math.max(0, (now - anim.startTime) / anim.duration));
          if (t < 1) {
            animActive = true;
            // Gravity ease-out with subtle micro-settle
            if (t < 0.82) {
              const p = t / 0.82;
              animProgress = p * p * 1.015;
            } else {
              const p = (t - 0.82) / 0.18;
              animProgress = 1.015 - Math.sin(p * Math.PI) * 0.015;
              if (animProgress > 1) animProgress = 1;
            }
          } else {
            animRef.current = null;
          }
        }

        const winSet = new Set<number>();
        if (pos.winningLine) {
          for (const [wc, wr] of pos.winningLine) {
            winSet.add(wc * HEIGHT + wr);
          }
        }

        const drawStone = (cx: number, cy: number, player: Player, isWinner: boolean, isLast: boolean) => {
          const palette = getStoneColors(player, hSide);
          const r = holeRadius * 0.94;

          // Outer shadow rim
          ctx.fillStyle = palette.shadow;
          ctx.beginPath();
          ctx.arc(cx, cy + 1.2, r, 0, Math.PI * 2);
          ctx.fill();

          // Main disc body
          ctx.fillStyle = palette.fill;
          ctx.beginPath();
          ctx.arc(cx, cy, r * 0.96, 0, Math.PI * 2);
          ctx.fill();

          // Upper specular arc
          ctx.strokeStyle = palette.highlight;
          ctx.lineWidth = Math.max(1.4, r * 0.1);
          ctx.beginPath();
          ctx.arc(cx, cy, r * 0.78, Math.PI * 1.15, Math.PI * 1.85);
          ctx.stroke();

          // Distinct inner geometric emblem for color-blind accessibility
          ctx.strokeStyle = palette.ring;
          ctx.lineWidth = Math.max(1.4, r * 0.09);
          if (player === hSide) {
            ctx.beginPath();
            ctx.arc(cx, cy, r * 0.42, 0, Math.PI * 2);
            ctx.stroke();
          } else {
            const d = r * 0.25;
            ctx.beginPath();
            ctx.moveTo(cx - d, cy - d);
            ctx.lineTo(cx + d, cy + d);
            ctx.moveTo(cx + d, cy - d);
            ctx.lineTo(cx - d, cy + d);
            ctx.stroke();
          }

          if (isLast && !isWinner) {
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = Math.max(2, r * 0.12);
            ctx.beginPath();
            ctx.arc(cx, cy, r * 0.98, 0, Math.PI * 2);
            ctx.stroke();
          }

          if (isWinner) {
            ctx.strokeStyle = '#FACC15';
            ctx.lineWidth = Math.max(2.6, r * 0.17);
            ctx.beginPath();
            ctx.arc(cx, cy, r * 1.03, 0, Math.PI * 2);
            ctx.stroke();
          }
        };

        // Draw slots & static stones
        for (let c = 0; c < WIDTH; c++) {
          for (let r = 0; r < HEIGHT; r++) {
            const visualRow = HEIGHT - 1 - r;
            const cx = originX + (c + 0.5) * cellSize;
            const cy = originY + (visualRow + 0.5) * cellSize;

            // Recessed slot cavity
            ctx.fillStyle = '#0D1821';
            ctx.beginPath();
            ctx.arc(cx, cy, holeRadius, 0, Math.PI * 2);
            ctx.fill();

            ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(cx, cy, holeRadius, 0, Math.PI * 2);
            ctx.stroke();

            const cellVal = pos.board[cellIndex(c, r)];
            const isAnimatedCell = animActive && anim && anim.col === c && anim.row === r;
            if (cellVal !== 0 && !isAnimatedCell) {
              const isWin = winSet.has(c * HEIGHT + r);
              const isLast = Boolean(lMove && lMove.col === c && lMove.row === r);
              drawStone(cx, cy, cellVal, isWin, isLast);
            }
          }
        }

        // Draw falling stone animation
        if (animActive && anim) {
          const targetVisualRow = HEIGHT - 1 - anim.row;
          const startY = originY - cellSize * 0.45;
          const endY = originY + (targetVisualRow + 0.5) * cellSize;
          const cx = originX + (anim.col + 0.5) * cellSize;
          const cy = startY + (endY - startY) * animProgress;
          drawStone(cx, cy, anim.player, false, true);
        }

        // Hover ghost indicator on target landing slot
        if (
          isInteractive &&
          hCol !== null &&
          hCol >= 0 &&
          hCol < WIDTH &&
          pos.heights[hCol] < HEIGHT &&
          !pos.isTerminal
        ) {
          const targetRow = pos.heights[hCol];
          const visualRow = HEIGHT - 1 - targetRow;
          const cx = originX + (hCol + 0.5) * cellSize;
          const cy = originY + (visualRow + 0.5) * cellSize;
          const palette = getStoneColors(pos.toMove, hSide);
          ctx.save();
          ctx.globalAlpha = 0.34;
          ctx.fillStyle = palette.fill;
          ctx.beginPath();
          ctx.arc(cx, cy, holeRadius * 0.9, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();

          ctx.strokeStyle = palette.highlight;
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.arc(cx, cy, holeRadius * 0.9, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Winning 5-in-a-row connecting bar
        if (pos.winningLine && pos.winningLine.length === 5) {
          const [c0, r0] = pos.winningLine[0];
          const [c4, r4] = pos.winningLine[4];
          const x0 = originX + (c0 + 0.5) * cellSize;
          const y0 = originY + (HEIGHT - 1 - r0 + 0.5) * cellSize;
          const x4 = originX + (c4 + 0.5) * cellSize;
          const y4 = originY + (HEIGHT - 1 - r4 + 0.5) * cellSize;
          ctx.strokeStyle = 'rgba(250, 204, 21, 0.78)';
          ctx.lineWidth = Math.max(4, cellSize * 0.11);
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x4, y4);
          ctx.stroke();
        }

        // Bottom column labels A..I (plus 1..9 subtle indicator)
        ctx.fillStyle = '#94A3B8';
        ctx.font = `600 ${Math.max(11, Math.round(cellSize * 0.22))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const labelY = originY + totalH + (height - (originY + totalH)) * 0.56;
        for (let c = 0; c < WIDTH; c++) {
          const cx = originX + (c + 0.5) * cellSize;
          ctx.fillStyle = hCol === c && isInteractive ? '#F8FAFC' : '#94A3B8';
          ctx.fillText(COL_LABELS[c], cx, labelY);
        }

        ctx.restore();
      }
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  const getColumnFromPointer = (clientX: number, clientY: number): number | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return null;

    const padX = Math.max(14, Math.round(rect.width * 0.036));
    const padTop = Math.max(14, Math.round(rect.height * 0.04));
    const padBottom = Math.max(26, Math.round(rect.height * 0.068));

    const gridW = rect.width - padX * 2;
    const gridH = rect.height - padTop - padBottom;
    const cellSize = Math.min(gridW / WIDTH, gridH / HEIGHT);
    const totalW = cellSize * WIDTH;
    const originX = (rect.width - totalW) / 2;

    const col = Math.floor((x - originX) / cellSize);
    if (col < 0 || col >= WIDTH) return null;
    return col;
  };

  return (
    <div
      ref={containerRef}
      className="relative w-full aspect-[9/7.45] max-h-[68vh] select-none"
      data-testid="board-container"
    >
      <canvas
        ref={canvasRef}
        data-testid="board-canvas"
        aria-label="9 by 7 Connect-5 gravity board"
        className={`block w-full h-full rounded-2xl shadow-lg ${
          interactive ? 'cursor-pointer' : 'cursor-default'
        }`}
        onPointerMove={(e) => {
          if (!interactive) return;
          onColumnHover(getColumnFromPointer(e.clientX, e.clientY));
        }}
        onPointerLeave={() => onColumnHover(null)}
        onClick={(e) => {
          if (!interactive) return;
          const col = getColumnFromPointer(e.clientX, e.clientY);
          if (col !== null) onColumnSelect(col);
        }}
      />
    </div>
  );
}
