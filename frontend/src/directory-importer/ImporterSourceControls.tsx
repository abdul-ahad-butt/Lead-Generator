import { useRef, type ChangeEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronDown,
  FileCode2,
  Globe,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type { LeadLocale } from './types.ts';
import type { ImportMode } from './useDirectoryImporter.ts';
import { IMPORTER_USER_AGENT } from './complianceFetcher.ts';

interface ImporterSourceControlsProps {
  mode: ImportMode;
  urlInput: string;
  htmlInput: string;
  snapshotSource: string;
  locale: LeadLocale;
  isProcessing: boolean;
  isDbBusy: boolean;
  hasSelectedFields: boolean;
  onModeChange: (mode: ImportMode) => void;
  onUrlChange: (url: string) => void;
  onHtmlChange: (html: string) => void;
  onSnapshotSourceChange: (src: string) => void;
  onLocaleChange: (locale: LeadLocale) => void;
  onUploadHtml: (e: ChangeEvent<HTMLInputElement>) => void;
  onFetchUrl: () => void;
  onParseSnapshot: () => void;
  onLoadSaved: () => void;
  configPanel: React.ReactNode;
}

const LOCALE_OPTIONS: { value: LeadLocale; label: string }[] = [
  { value: 'auto', label: 'Auto Detect' },
  { value: 'US', label: 'US (+1)' },
  { value: 'UK', label: 'UK (+44)' },
  { value: 'ES', label: 'Spain (+34)' },
];

export const ImporterSourceControls = ({
  mode, urlInput, htmlInput, snapshotSource, locale, isProcessing, isDbBusy, hasSelectedFields,
  onModeChange, onUrlChange, onHtmlChange, onSnapshotSourceChange, onLocaleChange,
  onUploadHtml, onFetchUrl, onParseSnapshot, onLoadSaved, configPanel,
}: ImporterSourceControlsProps) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  return (
    <div className="space-y-6">
      {/* Header & Mode Switcher */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-[#2A3138] pb-5">
        <div>
          <h2 className="text-xl font-bold text-white tracking-wide flex items-center gap-2.5">
            <ShieldCheck className="text-[#00ff9d] shrink-0" size={22} />
            Compliant Directory Lead Importer
          </h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Extracts attorney &amp; business leads via JSON-LD / semantic HTML with{' '}
            <code className="text-[#00ff9d] font-mono text-xs">robots.txt</code>, SSRF guard, and polite rate limiting.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Import Mode"
          className="flex flex-col sm:inline-flex sm:flex-row bg-[#0B0F14] p-1 rounded-xl border border-[#2A3138] w-full lg:w-auto gap-1 sm:gap-0 shrink-0"
        >
          <button
            type="button" role="tab" aria-selected={mode === 'url'} onClick={() => onModeChange('url')}
            className={`min-h-[44px] px-4 py-2 rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition-all whitespace-nowrap ${
              mode === 'url' ? 'bg-[#00ff9d] text-[#0B0F14] shadow-[0_0_12px_rgba(0,255,157,0.25)]' : 'text-slate-400 hover:text-white'
            }`}
          >
            <Globe size={15} /> Import from URL
          </button>
          <button
            type="button" role="tab" aria-selected={mode === 'snapshot'} onClick={() => onModeChange('snapshot')}
            className={`min-h-[44px] px-4 py-2 rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition-all whitespace-nowrap ${
              mode === 'snapshot' ? 'bg-[#00ff9d] text-[#0B0F14] shadow-[0_0_12px_rgba(0,255,157,0.25)]' : 'text-slate-400 hover:text-white'
            }`}
          >
            <FileCode2 size={15} /> Paste / Upload HTML
          </button>
        </div>
      </div>

      {/* Mode Input Area + Locale Selector */}
      <div style={{ perspective: '900px' }}>
        <AnimatePresence mode="wait">
          <motion.div
            key={mode}
            initial={{ opacity: 0, y: 8, rotateX: -3 }}
            animate={{ opacity: 1, y: 0, rotateX: 0 }}
            exit={{ opacity: 0, y: -6, rotateX: 3 }}
            transition={{ duration: 0.22 }}
            className="space-y-4"
          >
            <div className="grid grid-cols-1 lg:grid-cols-4 gap-4 items-end">
              {mode === 'url' ? (
                <div className="lg:col-span-3 space-y-2 min-w-0">
                  <label htmlFor="directory-url-input" className="text-xs font-bold text-slate-400 uppercase tracking-wider block">
                    Authorized Directory URL
                  </label>
                  <div className="relative">
                    <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
                      <Globe size={16} className="text-slate-500" />
                    </div>
                    <input
                      id="directory-url-input"
                      type="url"
                      value={urlInput}
                      onChange={(e) => onUrlChange(e.target.value)}
                      placeholder="https://example-bar-directory.org/attorneys"
                      className="w-full bg-[#0B0F14] border border-[#2A3138] rounded-xl pl-10 pr-4 py-3 min-h-[44px] text-base sm:text-sm text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all shadow-inner"
                    />
                  </div>
                </div>
              ) : (
                <div className="lg:col-span-3 space-y-2 min-w-0">
                  <label htmlFor="snapshot-source-input" className="text-xs font-bold text-slate-400 uppercase tracking-wider block">
                    Snapshot Source Label <span className="text-slate-500 font-normal normal-case">(Optional)</span>
                  </label>
                  <div className="flex flex-col sm:flex-row gap-3">
                    <input
                      id="snapshot-source-input"
                      type="text"
                      value={snapshotSource}
                      onChange={(e) => onSnapshotSourceChange(e.target.value)}
                      placeholder="local-html-snapshot"
                      className="flex-1 bg-[#0B0F14] border border-[#2A3138] rounded-xl px-4 py-3 min-h-[44px] text-base sm:text-sm text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all"
                    />
                    <input
                      ref={fileInputRef} type="file" accept=".html,.htm,text/html"
                      onChange={onUploadHtml} className="hidden" aria-label="Upload Saved HTML File"
                    />
                    <button
                      type="button" onClick={() => fileInputRef.current?.click()}
                      className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0B0F14] border border-[#2A3138] hover:border-[#00ff9d] text-xs font-bold text-slate-200 flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                    >
                      <Upload size={15} className="text-[#00ff9d]" /> Upload .html File
                    </button>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <label htmlFor="directory-locale-select" className="text-xs font-bold text-slate-400 uppercase tracking-wider block">
                  Phone / Address Locale
                </label>
                <div className="relative">
                  <select
                    id="directory-locale-select"
                    value={locale}
                    onChange={(e) => onLocaleChange(e.target.value as LeadLocale)}
                    className="w-full bg-[#0B0F14] border border-[#2A3138] rounded-xl pl-4 pr-10 py-3 min-h-[44px] text-base sm:text-sm text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all appearance-none shadow-inner"
                  >
                    {LOCALE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <div className="absolute inset-y-0 right-0 flex items-center px-3 pointer-events-none">
                    <ChevronDown size={16} className="text-slate-400" />
                  </div>
                </div>
              </div>
            </div>

            {mode === 'snapshot' && (
              <div className="space-y-2">
                <label htmlFor="snapshot-html-textarea" className="text-xs font-bold text-slate-400 uppercase tracking-wider block">
                  Saved Directory HTML Content (Zero Network Requests)
                </label>
                <textarea
                  id="snapshot-html-textarea"
                  rows={5}
                  value={htmlInput}
                  onChange={(e) => onHtmlChange(e.target.value)}
                  placeholder="Paste HTML containing Schema.org JSON-LD or semantic directory cards..."
                  className="w-full bg-[#0B0F14] border border-[#2A3138] rounded-xl p-4 text-base sm:text-sm font-mono text-slate-200 focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all shadow-inner"
                />
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      {configPanel}

      {/* Trigger Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-1">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 bg-[#0B0F14] border border-[#2A3138] px-3 py-1.5 rounded-lg">
            <ShieldCheck size={14} className="text-[#00ff9d]" />
            UA: <strong className="text-slate-200 font-mono">{IMPORTER_USER_AGENT}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5 bg-[#0B0F14] border border-[#2A3138] px-3 py-1.5 rounded-lg">
            Min Delay: <strong className="text-slate-200">2.0s / host</strong>
          </span>
        </div>

        <div className="flex flex-col sm:flex-row gap-3 w-full sm:w-auto">
          <button
            type="button"
            disabled={isDbBusy || isProcessing}
            onClick={onLoadSaved}
            className="min-h-[44px] bg-[#0B0F14] hover:bg-[#1b232d] disabled:opacity-50 text-slate-200 border border-[#2A3138] hover:border-[#00ff9d]/60 font-bold px-4 py-3 rounded-xl transition-colors flex items-center justify-center gap-2 w-full sm:w-auto text-xs sm:text-sm whitespace-nowrap"
          >
            {isDbBusy ? <Loader2 size={16} className="animate-spin text-[#00ff9d]" /> : <RefreshCw size={16} className="text-[#00ff9d]" />}
            Load Saved Leads
          </button>
          <button
            type="button"
            disabled={isProcessing || !hasSelectedFields}
            onClick={mode === 'url' ? onFetchUrl : onParseSnapshot}
            className="min-h-[44px] bg-[#00ff9d] hover:bg-[#00e68e] disabled:opacity-50 text-[#0B0F14] font-extrabold px-6 py-3 rounded-xl transition-colors shadow-[0_0_20px_rgba(0,255,157,0.2)] flex items-center justify-center gap-2 w-full sm:w-auto whitespace-nowrap"
          >
            {isProcessing ? (
              <>
                <Loader2 size={17} className="animate-spin" /> Processing...
              </>
            ) : mode === 'url' ? (
              <>
                <Globe size={17} /> Fetch &amp; Extract Leads
              </>
            ) : (
              <>
                <FileCode2 size={17} /> Parse HTML Snapshot
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
