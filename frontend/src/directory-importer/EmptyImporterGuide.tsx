import { FileCode2, Globe, Sparkles } from 'lucide-react';
import type { ImportMode } from './useDirectoryImporter.ts';

interface EmptyImporterGuideProps {
  activeMode: ImportMode;
  onSelectMode: (mode: ImportMode) => void;
}

const GUIDE_CARDS: Array<{
  mode: ImportMode;
  title: string;
  badge: string;
  description: string;
  icon: React.ReactNode;
}> = [
  {
    mode: 'places',
    title: 'Live Places Search (API)',
    badge: 'Recommended',
    description:
      'Paste a Google Places API (New) key to fetch real-time businesses, law firms, phones, addresses, websites, practice areas, and hours with zero bot blocks.',
    icon: <Sparkles size={18} className="text-[#00ff9d]" />,
  },
  {
    mode: 'url',
    title: 'Import from URL',
    badge: 'robots.txt Guarded',
    description:
      'Fetch public directory pages through the Cloudflare Worker proxy with automatic robots.txt verification, SSRF checks, polite delays, and firm-site enrichment.',
    icon: <Globe size={18} className="text-[#00ff9d]" />,
  },
  {
    mode: 'snapshot',
    title: 'Paste / Upload Saved HTML',
    badge: 'Zero Network',
    description:
      'Drop one or more saved .html files or paste raw directory markup directly in the browser for instant extraction and clean .xlsx, .csv, or Google Sheets export.',
    icon: <FileCode2 size={18} className="text-[#00ff9d]" />,
  },
];

export const EmptyImporterGuide = ({
  activeMode,
  onSelectMode,
}: EmptyImporterGuideProps) => {
  return (
    <div className="pt-3 border-t border-[#2A3138] space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
          Quick-Start Extraction Modes
        </h3>
        <span className="text-[11px] text-slate-500">
          Unfound fields default cleanly to <code className="text-slate-300 font-mono">-----</code>
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {GUIDE_CARDS.map((card) => {
          const isActive = activeMode === card.mode;
          return (
            <button
              key={card.mode}
              type="button"
              onClick={() => onSelectMode(card.mode)}
              className={`text-left rounded-xl p-4 border transition-all space-y-2.5 flex flex-col justify-between min-h-[132px] ${
                isActive
                  ? 'bg-[#00ff9d]/8 border-[#00ff9d]/50 shadow-[0_0_20px_rgba(0,255,157,0.08)]'
                  : 'bg-[#0B0F14]/90 border-[#2A3138] hover:border-slate-500 hover:bg-[#0B0F14]'
              }`}
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-2 font-bold text-sm text-white">
                    <span className="p-1.5 rounded-lg bg-[#141A21] border border-[#2A3138]">
                      {card.icon}
                    </span>
                    {card.title}
                  </div>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full border whitespace-nowrap ${
                      isActive
                        ? 'bg-[#00ff9d]/15 border-[#00ff9d]/40 text-[#00ff9d]'
                        : 'bg-[#141A21] border-[#2A3138] text-slate-400'
                    }`}
                  >
                    {card.badge}
                  </span>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">{card.description}</p>
              </div>
              <span className="text-[11px] font-semibold text-[#00ff9d]">
                {isActive ? 'Currently selected →' : 'Switch to this mode →'}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
