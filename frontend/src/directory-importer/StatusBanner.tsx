import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, CheckCircle2, Loader2, XCircle } from 'lucide-react';
import type { StatusBannerState } from './useDirectoryImporter.ts';

interface StatusBannerProps {
  banner: StatusBannerState | null;
}

export const StatusBanner = ({ banner }: StatusBannerProps) => {
  const robotsBadge =
    banner?.robotsStatus === 'allowed'
      ? {
          label: 'robots.txt: Allowed',
          cls: 'bg-[#00ff9d]/10 text-[#00ff9d] border-[#00ff9d]/25',
        }
      : banner?.robotsStatus === 'disallowed'
      ? {
          label: 'robots.txt: Disallowed',
          cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
        }
      : banner?.robotsStatus === 'unknown'
      ? {
          label: 'robots.txt: Unknown',
          cls: 'bg-slate-700/40 text-slate-300 border-slate-500/40',
        }
      : null;

  return (
    <AnimatePresence>
      {banner && (
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -8 }}
          role="status"
          className={`rounded-xl border p-4 space-y-2 ${
            banner.tone === 'error'
              ? 'bg-rose-500/10 border-rose-500/30 text-rose-200'
              : banner.tone === 'warning'
              ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
              : banner.tone === 'success'
              ? 'bg-[#00ff9d]/10 border-[#00ff9d]/30 text-slate-100'
              : 'bg-sky-500/10 border-sky-500/30 text-sky-100'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold text-sm">
              {banner.tone === 'error' ? (
                <XCircle size={18} className="text-rose-400 shrink-0" />
              ) : banner.tone === 'warning' ? (
                <AlertTriangle size={18} className="text-amber-400 shrink-0" />
              ) : banner.tone === 'success' ? (
                <CheckCircle2 size={18} className="text-[#00ff9d] shrink-0" />
              ) : (
                <Loader2 size={18} className="text-sky-400 animate-spin shrink-0" />
              )}
              <span>{banner.title}</span>
            </div>

            {robotsBadge && (
              <span
                className={`text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-md border ${robotsBadge.cls}`}
              >
                {robotsBadge.label}
              </span>
            )}
          </div>

          <p className="text-xs sm:text-sm opacity-90">{banner.detail}</p>

          {banner.warnings && banner.warnings.length > 0 && (
            <ul className="text-xs opacity-80 list-disc list-inside space-y-0.5 pt-1">
              {banner.warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
};
