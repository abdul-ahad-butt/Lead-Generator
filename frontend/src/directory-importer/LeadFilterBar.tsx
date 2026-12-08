import { CheckSquare, Filter, Search, Square, Trash2, X } from 'lucide-react';

export type LeadQuickFilter = 'all' | 'email' | 'phone' | 'website';

interface LeadFilterBarProps {
  totalLeads: number;
  selectedCount: number;
  emailCount: number;
  phoneCount: number;
  websiteCount: number;
  duplicatesSkipped: number;
  filteredCount: number;
  filteredSelectableCount: number;
  searchQuery: string;
  quickFilter: LeadQuickFilter;
  onSearchChange: (value: string) => void;
  onQuickFilterChange: (filter: LeadQuickFilter) => void;
  onSelectAllFiltered: () => void;
  onDeselectAll: () => void;
  onClearResults: () => void;
}

const FILTER_OPTIONS: Array<{ value: LeadQuickFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'email', label: 'Has Email' },
  { value: 'phone', label: 'Has Phone' },
  { value: 'website', label: 'Has Website' },
];

export const LeadFilterBar = ({
  totalLeads,
  selectedCount,
  emailCount,
  phoneCount,
  websiteCount,
  duplicatesSkipped,
  filteredCount,
  filteredSelectableCount,
  searchQuery,
  quickFilter,
  onSearchChange,
  onQuickFilterChange,
  onSelectAllFiltered,
  onDeselectAll,
  onClearResults,
}: LeadFilterBarProps) => {
  return (
    <div className="space-y-3">
      {/* Compact Stats Strip */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-bold text-white text-sm mr-1">Extracted Leads</span>
        <span className="px-2.5 py-1 rounded-lg bg-[#0B0F14] border border-[#2A3138] text-slate-300">
          Total: <strong className="text-white">{totalLeads}</strong>
        </span>
        <span className="px-2.5 py-1 rounded-lg bg-[#0B0F14] border border-[#2A3138] text-slate-300">
          Selected: <strong className="text-[#00ff9d]">{selectedCount}</strong>
        </span>
        <span className="px-2.5 py-1 rounded-lg bg-[#0B0F14] border border-[#2A3138] text-slate-300">
          Has Email: <strong className="text-slate-100">{emailCount}</strong>
        </span>
        <span className="px-2.5 py-1 rounded-lg bg-[#0B0F14] border border-[#2A3138] text-slate-300">
          Has Phone: <strong className="text-slate-100">{phoneCount}</strong>
        </span>
        <span className="px-2.5 py-1 rounded-lg bg-[#0B0F14] border border-[#2A3138] text-slate-300">
          Has Website: <strong className="text-slate-100">{websiteCount}</strong>
        </span>
        {duplicatesSkipped > 0 && (
          <span className="px-2.5 py-1 rounded-lg bg-amber-500/10 border border-amber-500/25 text-amber-300 font-semibold">
            {duplicatesSkipped} duplicate{duplicatesSkipped === 1 ? '' : 's'} skipped
          </span>
        )}
      </div>

      {/* Live Search, Quick Filters & Bulk Action Controls */}
      <div className="bg-[#0B0F14] border border-[#2A3138] rounded-xl p-3 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-3 justify-between">
          {/* Live Search Input */}
          <div className="relative flex-1 min-w-0">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Search size={15} className="text-slate-500" />
            </div>
            <input
              id="lead-preview-search"
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Filter by firm, contact name, practice area, email, phone, or address..."
              aria-label="Filter extracted leads"
              className="w-full bg-[#141A21] border border-[#2A3138] rounded-lg pl-9 pr-9 py-2.5 min-h-[44px] text-base sm:text-xs text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchChange('')}
                aria-label="Clear search filter"
                className="absolute inset-y-0 right-0 px-3 flex items-center justify-center text-slate-400 hover:text-white"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* Quick Filter Pills */}
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Lead quick filters">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 inline-flex items-center gap-1 mr-1">
              <Filter size={12} /> Filter:
            </span>
            {FILTER_OPTIONS.map((opt) => {
              const active = quickFilter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onQuickFilterChange(opt.value)}
                  className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#00ff9d]/15 border-[#00ff9d] text-[#00ff9d]'
                      : 'bg-[#141A21] border-[#2A3138] text-slate-400 hover:text-white hover:border-slate-500'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Bulk Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#2A3138]/70">
          <span className="text-xs text-slate-400">
            Showing <strong className="text-white">{filteredCount}</strong> of{' '}
            <strong className="text-white">{totalLeads}</strong> leads
          </span>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={filteredSelectableCount === 0}
              onClick={onSelectAllFiltered}
              className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#141A21] hover:bg-[#1b232d] disabled:opacity-40 border border-[#2A3138] text-xs font-bold text-[#00ff9d] flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <CheckSquare size={14} />
              Select All Filtered ({filteredSelectableCount})
            </button>

            <button
              type="button"
              disabled={selectedCount === 0}
              onClick={onDeselectAll}
              className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#141A21] hover:bg-[#1b232d] disabled:opacity-40 border border-[#2A3138] text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <Square size={14} />
              Deselect All
            </button>

            <button
              type="button"
              onClick={onClearResults}
              className="min-h-[38px] px-3 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-xs font-bold text-rose-300 flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <Trash2 size={14} />
              Clear Results
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
