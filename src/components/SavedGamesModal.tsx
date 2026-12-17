import { useMemo, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { MatchRecord } from '../game/matchLog';

interface SavedGamesModalProps {
  open: boolean;
  matches: readonly MatchRecord[];
  onClose: () => void;
}

type FilterMode = 'review' | 'all';

function formatOutcomeLabel(outcome: MatchRecord['outcome']): { label: string; cls: string } {
  switch (outcome) {
    case 'ai_loss':
      return { label: 'Loss', cls: 'bg-rose-50 text-rose-700 border-rose-200' };
    case 'draw':
      return { label: 'Draw', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'ai_win':
      return { label: 'Win', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
    default:
      return { label: 'Stopped', cls: 'bg-slate-100 text-slate-700 border-slate-200' };
  }
}

function formatTranscript(m: MatchRecord): string {
  const tag = m.outcome === 'ai_loss' ? 'LOSS' : m.outcome === 'draw' ? 'DRAW' : m.outcome === 'ai_win' ? 'WIN' : 'INCOMPLETE';
  const starter = m.humanSide === 1 ? 'Human(P1)' : 'Computer(P1)';
  const aiMoves = Array.isArray(m.aiMoves) ? m.aiMoves : [];
  const places = Array.isArray(m.places) ? m.places : [];
  const moves = Array.isArray(m.moves) ? m.moves : [];
  const evals =
    aiMoves.length > 0
      ? aiMoves.map((a) => `p${a.ply}:${a.place}(sc=${a.score},d=${a.depth},${a.source})`).join(' ')
      : '-';
  return [
    `=== [${tag}] ${m.timestamp || ''} | AI=P${m.aiSide} | Starter=${starter} | Plies=${m.ply ?? moves.length} | Match=${m.matchId} ===`,
    `Moves(0-8): ${JSON.stringify(moves)}`,
    `Places: ${places.join(' ')}`,
    `AI Evals: ${evals}`,
  ].join('\n');
}

export default function SavedGamesModal({ open, matches, onClose }: SavedGamesModalProps) {
  const [filter, setFilter] = useState<FilterMode>('review');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const visibleMatches = useMemo(() => {
    const sorted = [...matches].sort((a, b) =>
      String(b.timestamp || '').localeCompare(String(a.timestamp || ''))
    );
    if (filter === 'review') {
      return sorted.filter((m) => m.outcome === 'ai_loss' || m.outcome === 'draw' || m.outcome === 'incomplete');
    }
    return sorted;
  }, [filter, matches]);

  if (!open) return null;

  const handleCopy = async (m: MatchRecord) => {
    try {
      await navigator.clipboard.writeText(formatTranscript(m));
      setCopiedId(m.matchId);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === m.matchId ? null : prev));
      }, 1500);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center p-4 bg-slate-950/50">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="saved-games-title"
        className="w-full max-w-lg max-h-[82vh] bg-white border border-slate-200 rounded-2xl shadow-xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <div>
            <h2 id="saved-games-title" className="font-display text-lg font-bold text-slate-900">
              Saved Matches
            </h2>
            <p className="text-xs text-slate-500">
              Completed and stopped games saved locally and synced when signed in
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close saved matches"
            className="inline-flex items-center justify-center w-9 h-9 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-2.5 border-b border-slate-100 flex items-center gap-2 bg-slate-50/70">
          <button
            type="button"
            onClick={() => setFilter('review')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
              filter === 'review' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-200/70'
            }`}
          >
            Losses, Draws &amp; Stopped
          </button>
          <button
            type="button"
            onClick={() => setFilter('all')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
              filter === 'all' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-200/70'
            }`}
          >
            All ({matches.length})
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3 flex flex-col gap-2.5">
          {visibleMatches.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-500">
              No saved games in this view yet.
            </div>
          ) : (
            visibleMatches.map((m) => {
              const badge = formatOutcomeLabel(m.outcome);
              const places = Array.isArray(m.places) ? m.places : [];
              const lastPlace = places[places.length - 1] ?? '—';
              const dateLabel = String(m.timestamp || '').slice(0, 16).replace('T', ' ');
              const isCopied = copiedId === m.matchId;
              return (
                <div
                  key={m.matchId}
                  className="p-3 rounded-xl border border-slate-200 bg-white flex flex-col gap-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`px-2 py-0.5 text-[11px] font-semibold rounded-md border ${badge.cls}`}>
                        {badge.label}
                      </span>
                      <span className="text-xs font-semibold text-slate-800 whitespace-nowrap">
                        {m.humanSide === 1 ? 'You Started' : 'Computer Started'}
                      </span>
                      <span className="font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                        {m.ply} moves · last {lastPlace}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopy(m)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-md border border-slate-200 text-slate-700 hover:bg-slate-50 shrink-0"
                    >
                      {isCopied ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-600" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                  <div className="font-mono text-[11px] text-slate-500 break-words leading-relaxed">
                    {places.join(' ')}
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono">
                    {dateLabel} · {m.matchId}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
