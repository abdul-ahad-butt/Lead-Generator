import { AnimatePresence, motion } from 'framer-motion';
import {
  CheckCircle2,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  GitMerge,
  RefreshCw,
  Table2,
} from 'lucide-react';

interface ExportActionBarProps {
  hasSelectedFields: boolean;
  exportCount: number;
  exportFileName: string;
  onExportFileNameChange: (name: string) => void;
  isDbBusy: boolean;
  sheetsToast: string | null;
  onDownloadExcel: () => void;
  onOpenGoogleSheets: () => void;
  onDownloadCsv: () => void;
  onExportCombined: () => void;
  onMergeActive: () => void;
  onSaveToD1: () => void;
  onLoadSaved: () => void;
}

export const ExportActionBar = ({
  hasSelectedFields,
  exportCount,
  exportFileName,
  onExportFileNameChange,
  isDbBusy,
  sheetsToast,
  onDownloadExcel,
  onOpenGoogleSheets,
  onDownloadCsv,
  onExportCombined,
  onMergeActive,
  onSaveToD1,
  onLoadSaved,
}: ExportActionBarProps) => {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2.5">
        {/* Editable Custom Export Filename */}
        <div className="flex items-center gap-2 min-h-[44px] px-3 py-1.5 rounded-xl bg-[#0d1117] border border-[#2A3138] focus-within:border-[#00ff9d]/60 transition-colors w-full sm:w-auto sm:min-w-[260px] sm:max-w-[340px]">
          <FileSpreadsheet size={15} className="text-[#00ff9d] shrink-0" />
          <label htmlFor="export-filename-input" className="sr-only">
            Export Filename
          </label>
          <input
            id="export-filename-input"
            type="text"
            value={exportFileName}
            onChange={(e) => onExportFileNameChange(e.target.value)}
            placeholder="directory-leads"
            aria-label="Export filename"
            className="bg-transparent text-xs sm:text-sm text-white placeholder-slate-500 focus:outline-none w-full min-w-0"
          />
          <span className="text-[11px] font-mono text-slate-400 shrink-0">.xlsx/.csv</span>
        </div>

        {/* Primary CTA: Selected Columns Excel */}
        <button
          type="button"
          disabled={!hasSelectedFields || exportCount === 0}
          onClick={onDownloadExcel}
          className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#00ff9d] hover:bg-[#00e68e] disabled:opacity-45 text-[#0B0F14] text-xs sm:text-sm font-extrabold flex items-center justify-center gap-2 transition-colors shadow-[0_0_16px_rgba(0,255,157,0.22)] whitespace-nowrap w-full sm:w-auto"
        >
          <FileSpreadsheet size={16} />
          Download Excel ({exportCount})
        </button>

        {/* Secondary CTA: One-Click Google Sheets */}
        <button
          type="button"
          disabled={!hasSelectedFields || exportCount === 0}
          onClick={onOpenGoogleSheets}
          className="min-h-[44px] px-4 py-2.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-45 border border-emerald-400/45 text-emerald-300 text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors whitespace-nowrap w-full sm:w-auto"
        >
          <Table2 size={16} />
          Open in Google Sheets ({exportCount})
        </button>

        {/* CSV Export */}
        <button
          type="button"
          disabled={!hasSelectedFields || exportCount === 0}
          onClick={onDownloadCsv}
          className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#141A21] hover:bg-[#1c242d] disabled:opacity-45 border border-[#2A3138] text-slate-200 text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors whitespace-nowrap w-full sm:w-auto"
        >
          <FileText size={16} className="text-[#00ff9d]" />
          Download CSV ({exportCount})
        </button>

        {/* Combined Workbook */}
        <button
          type="button"
          disabled={!hasSelectedFields}
          onClick={onExportCombined}
          className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#2A3138] hover:bg-[#323A44] disabled:opacity-45 border border-[#3E4752] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors whitespace-nowrap w-full sm:w-auto"
        >
          <Download size={16} className="text-[#00ff9d]" />
          Export Combined .xlsx
        </button>

        {/* Merge & D1 Controls */}
        <button
          type="button"
          onClick={onMergeActive}
          className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#141A21] hover:bg-[#1c242d] border border-[#2A3138] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors whitespace-nowrap w-full sm:w-auto"
        >
          <GitMerge size={16} className="text-[#00ff9d]" />
          Merge with Active Leads
        </button>

        <button
          type="button"
          disabled={isDbBusy}
          onClick={onSaveToD1}
          className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0B0F14] hover:bg-[#1b232d] disabled:opacity-50 border border-[#00ff9d]/40 text-[#00ff9d] text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors whitespace-nowrap w-full sm:w-auto"
        >
          <Database size={16} />
          Save to D1
        </button>

        <button
          type="button"
          disabled={isDbBusy}
          onClick={onLoadSaved}
          className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0B0F14] hover:bg-[#1b232d] disabled:opacity-50 border border-[#2A3138] text-slate-200 text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors whitespace-nowrap w-full sm:w-auto"
        >
          <RefreshCw size={16} className="text-[#00ff9d]" />
          Load Saved Leads
        </button>
      </div>

      <AnimatePresence>
        {sheetsToast && (
          <motion.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            role="status"
            className="rounded-xl bg-[#00ff9d]/12 border border-[#00ff9d]/35 px-4 py-3 text-xs sm:text-sm text-emerald-100 flex items-center gap-2 font-medium"
          >
            <CheckCircle2 size={16} className="text-[#00ff9d] shrink-0" />
            <span>{sheetsToast}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
