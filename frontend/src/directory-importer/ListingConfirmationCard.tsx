import { CheckCircle2, Loader2, Sparkles, Square, X } from 'lucide-react';
import type { ListingCountSummary } from './types.ts';

interface ListingConfirmationCardProps {
  summary: ListingCountSummary;
  limitValue: number | null;
  onChangeLimit: (val: number | null) => void;
  onProceed: () => void;
  onCancel: () => void;
}

export const ListingConfirmationCard = ({
  summary,
  limitValue,
  onChangeLimit,
  onProceed,
  onCancel,
}: ListingConfirmationCardProps) => {
  const totalLabel =
    summary.totalDirectoryCount !== null ? summary.totalDirectoryCount : summary.currentPageCount;

  return (
    <div
      role="region"
      aria-label="Listing extraction confirmation"
      className="rounded-xl border border-[#00ff9d]/40 bg-[#00ff9d]/[0.08] p-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
    >
      <div className="space-y-1">
        <p className="text-sm font-bold text-white flex items-center gap-2">
          <CheckCircle2 size={17} className="text-[#00ff9d] shrink-0" />
          <span>
            Found <strong>{summary.currentPageCount}</strong> listings ({totalLabel} total
            {summary.rangeLabel ? ` — ${summary.rangeLabel}` : ''}).
          </span>
        </p>
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
          <span>Proceed to extract &amp; enrich up to</span>
          <input
            type="number"
            min={1}
            max={500}
            inputMode="numeric"
            aria-label="Confirm max leads to extract"
            value={limitValue ?? ''}
            placeholder={String(summary.currentPageCount)}
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (!raw) {
                onChangeLimit(null);
                return;
              }
              const num = Number.parseInt(raw, 10);
              if (Number.isFinite(num)) {
                onChangeLimit(Math.max(1, Math.min(500, num)));
              }
            }}
            className="w-20 bg-[#0B0F14] border border-[#2A3138] rounded-lg px-2.5 py-1 min-h-[36px] text-base sm:text-xs font-mono text-white focus:border-[#00ff9d] focus:outline-none"
          />
          <span>leads?</span>
        </div>
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        <button
          type="button"
          onClick={onCancel}
          className="min-h-[44px] px-4 py-2 rounded-xl bg-[#141A21] border border-[#2A3138] text-slate-300 hover:text-white text-xs font-bold flex items-center gap-1.5"
        >
          <X size={15} /> Cancel
        </button>
        <button
          type="button"
          onClick={onProceed}
          className="min-h-[44px] px-5 py-2 rounded-xl bg-[#00ff9d] hover:bg-[#00e68e] text-[#0B0F14] text-xs font-extrabold flex items-center gap-1.5 shadow-[0_0_15px_rgba(0,255,157,0.2)]"
        >
          <CheckCircle2 size={15} /> Proceed
        </button>
      </div>
    </div>
  );
};

interface EnrichmentProgressBarProps {
  completed: number;
  total: number;
  currentHost?: string;
  onStop: () => void;
}

export const EnrichmentProgressBar = ({
  completed,
  total,
  currentHost,
  onStop,
}: EnrichmentProgressBarProps) => {
  return (
    <div
      role="status"
      className="rounded-xl border border-sky-500/35 bg-sky-500/10 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
    >
      <div className="flex items-center gap-2.5 text-xs sm:text-sm text-sky-100 font-medium">
        <Loader2 size={16} className="animate-spin text-[#00ff9d] shrink-0" />
        <Sparkles size={15} className="text-[#00ff9d] shrink-0" />
        <span>
          Enriching {completed} / {total}
          {currentHost ? ` (${currentHost})` : '...'}
        </span>
      </div>
      <button
        type="button"
        onClick={onStop}
        className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-bold flex items-center justify-center gap-1.5 w-full sm:w-auto"
      >
        <Square size={12} className="fill-current" /> Stop
      </button>
    </div>
  );
};

export interface ExtractionProgressState {
  percent: number;
  label: string;
}

interface ExtractionProgressBannerProps {
  progress: ExtractionProgressState | null;
}

export const ExtractionProgressBanner = ({ progress }: ExtractionProgressBannerProps) => {
  if (!progress) return null;
  const safePercent = Math.max(0, Math.min(100, Math.round(progress.percent)));
  const isComplete = safePercent >= 100;

  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-xl border border-[#00ff9d]/35 bg-[#00ff9d]/[0.07] px-4 py-3 space-y-2.5"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs sm:text-sm font-semibold text-white min-w-0">
          {isComplete ? (
            <CheckCircle2 size={16} className="text-[#00ff9d] shrink-0" />
          ) : (
            <Loader2 size={16} className="animate-spin text-[#00ff9d] shrink-0" />
          )}
          <span className="truncate">{progress.label}</span>
        </div>
        <span className="text-xs font-bold tabular-nums text-[#00ff9d] shrink-0">
          {safePercent}%
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Lead extraction progress"
        aria-valuenow={safePercent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="w-full h-2.5 rounded-full bg-[#0d1117] border border-[#2A3138] overflow-hidden"
      >
        <div
          className="h-full rounded-full bg-gradient-to-r from-[#00ff9d] to-emerald-400 transition-all duration-300 ease-out"
          style={{ width: `${safePercent}%` }}
        />
      </div>
    </div>
  );
};
