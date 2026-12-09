import { AlertCircle, Check, SlidersHorizontal } from 'lucide-react';
import type { ExtractableField, ExtractionConfig } from './types.ts';
import { DIRECTORY_FIELD_ORDER } from './excelBridge.ts';

interface ExtractionConfigPanelProps {
  config: ExtractionConfig;
  enrichFromWebsite: boolean;
  onChange: (next: ExtractionConfig) => void;
  onToggleEnrich: (next: boolean) => void;
}

const FIELD_UI_LABELS: Partial<Record<ExtractableField, string>> = {
  practiceAreas: 'Practice Areas',
};

const COUNT_PRESETS: { label: string; value: number | null }[] = [
  { label: '10', value: 10 },
  { label: '25', value: 25 },
  { label: '50', value: 50 },
  { label: '100', value: 100 },
  { label: 'All', value: null },
];

const FIELD_PRESETS: { label: string; fields: ExtractableField[] }[] = [
  {
    label: 'All Fields',
    fields: [
      'companyOrFirm',
      'contactRole',
      'fullName',
      'phone',
      'practiceAreas',
      'email',
      'address',
      'website',
      'hoursOrNotes',
      'sourceUrl',
    ],
  },
  {
    label: 'Contact Essentials',
    fields: ['companyOrFirm', 'contactRole', 'fullName', 'phone', 'email'],
  },
  {
    label: 'Business Card',
    fields: ['companyOrFirm', 'fullName', 'phone', 'practiceAreas', 'address', 'website'],
  },
];

export const ExtractionConfigPanel = ({
  config,
  enrichFromWebsite,
  onChange,
  onToggleEnrich,
}: ExtractionConfigPanelProps) => {
  const toggleFieldIncluded = (field: ExtractableField) => {
    const isIncluded = config.selectedFields.includes(field);
    onChange({
      ...config,
      selectedFields: isIncluded
        ? config.selectedFields.filter((f) => f !== field)
        : [...config.selectedFields, field],
      requiredFields: isIncluded
        ? config.requiredFields.filter((f) => f !== field)
        : config.requiredFields,
    });
  };

  const toggleFieldRequired = (field: ExtractableField) => {
    const isRequired = config.requiredFields.includes(field);
    onChange({
      ...config,
      selectedFields:
        !isRequired && !config.selectedFields.includes(field)
          ? [...config.selectedFields, field]
          : config.selectedFields,
      requiredFields: isRequired
        ? config.requiredFields.filter((f) => f !== field)
        : [...config.requiredFields, field],
    });
  };

  const applyPreset = (fields: ExtractableField[]) => {
    const allowed = new Set(fields);
    onChange({
      ...config,
      selectedFields: fields,
      requiredFields: config.requiredFields.filter((f) => allowed.has(f)),
    });
  };

  return (
    <div className="rounded-xl bg-[#0B0F14]/75 border border-[#2A3138] p-4 sm:p-5 space-y-5">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-[#2A3138]/80">
        <div>
          <span className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
            <SlidersHorizontal size={14} className="text-[#00ff9d]" />
            HOW MANY LEADS TO EXTRACT
          </span>
          <p className="text-xs text-slate-500 mt-0.5">
            Cap extracted results after deduplication or extract every valid match.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {COUNT_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => onChange({ ...config, maxLeads: preset.value })}
              className={`min-h-[44px] px-3.5 py-2 rounded-lg text-xs font-bold border transition-all whitespace-nowrap ${
                config.maxLeads === preset.value
                  ? 'bg-[#00ff9d] border-[#00ff9d] text-[#0B0F14] shadow-[0_0_12px_rgba(0,255,157,0.25)]'
                  : 'bg-[#141A21] border-[#2A3138] text-slate-300 hover:border-[#00ff9d]/50 hover:text-white'
              }`}
            >
              {preset.label}
            </button>
          ))}
          <label htmlFor="extraction-max-leads" className="sr-only">
            Custom max leads
          </label>
          <input
            id="extraction-max-leads"
            type="number"
            min={1}
            max={500}
            inputMode="numeric"
            value={config.maxLeads ?? ''}
            placeholder="All"
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (!raw) {
                onChange({ ...config, maxLeads: null });
                return;
              }
              const parsed = Number.parseInt(raw, 10);
              if (Number.isFinite(parsed)) {
                onChange({ ...config, maxLeads: Math.max(1, Math.min(500, parsed)) });
              }
            }}
            className="w-24 bg-[#141A21] border border-[#2A3138] rounded-lg px-3 py-2 min-h-[44px] text-base sm:text-sm font-mono text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d]"
          />
        </div>
      </div>

      <div className="space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <span className="text-xs font-bold text-slate-400 uppercase tracking-wider block">
              WHAT FIELDS DO YOU NEED?
            </span>
            <p className="text-xs text-slate-500 mt-0.5">
              Choose which columns appear in the preview and exports, and mark required fields.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {FIELD_PRESETS.map((preset) => {
              const active =
                preset.fields.length === config.selectedFields.length &&
                preset.fields.every((f) => config.selectedFields.includes(f));
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => applyPreset(preset.fields)}
                  className={`min-h-[36px] px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#00ff9d]/15 border-[#00ff9d]/60 text-[#00ff9d]'
                      : 'bg-[#141A21] border-[#2A3138] text-slate-300 hover:border-slate-500 hover:text-white'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {DIRECTORY_FIELD_ORDER.map((field) => {
            const included = config.selectedFields.includes(field.key);
            const required = config.requiredFields.includes(field.key);
            return (
              <div
                key={field.key}
                className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 transition-colors ${
                  included ? 'bg-[#141A21] border-[#00ff9d]/40 text-white' : 'bg-[#0B0F14] border-[#2A3138] text-slate-400'
                }`}
              >
                <button
                  type="button"
                  onClick={() => toggleFieldIncluded(field.key)}
                  aria-pressed={included}
                  className="flex items-center gap-2.5 min-h-[36px] text-left flex-1 min-w-0"
                >
                  <span
                    className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                      included ? 'bg-[#00ff9d] border-[#00ff9d] text-[#0B0F14]' : 'bg-[#0B0F14] border-[#2A3138] text-transparent'
                    }`}
                  >
                    <Check size={13} strokeWidth={3} />
                  </span>
                  <span className="text-xs sm:text-sm font-semibold truncate">
                    {FIELD_UI_LABELS[field.key] ?? field.label}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => toggleFieldRequired(field.key)}
                  aria-pressed={required}
                  className={`px-2.5 py-1 min-h-[32px] rounded-full text-[11px] font-bold uppercase tracking-wide border transition-colors shrink-0 ${
                    required ? 'bg-amber-500/15 border-amber-400/50 text-amber-300' : 'bg-[#0B0F14] border-[#2A3138] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Required
                </button>
              </div>
            );
          })}
        </div>

        {config.selectedFields.length === 0 && (
          <p className="text-xs text-rose-400 font-semibold flex items-center gap-1.5">
            <AlertCircle size={14} /> Select at least one field to preview and export leads.
          </p>
        )}

        <div className="space-y-3 pt-1">
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <label htmlFor="skip-incomplete-toggle" className="text-xs sm:text-sm font-medium text-slate-300 cursor-pointer select-none block">
                Skip leads missing required fields
              </label>
              <p className="text-[11px] text-slate-500">
                Keep OFF to include every extracted lead and output <code className="font-mono text-slate-300">-----</code> for unfound columns.
              </p>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <span
                className={`text-[11px] font-bold uppercase tracking-wider ${
                  config.skipIncompleteRows ? 'text-[#00ff9d]' : 'text-slate-400'
                }`}
              >
                {config.skipIncompleteRows ? 'ON' : 'OFF'}
              </span>
              <button
                id="skip-incomplete-toggle"
                type="button"
                role="switch"
                aria-checked={config.skipIncompleteRows}
                onClick={() => onChange({ ...config, skipIncompleteRows: !config.skipIncompleteRows })}
                style={{
                  backgroundColor: config.skipIncompleteRows ? '#00ff9d' : '#1e293b',
                  borderColor: config.skipIncompleteRows ? '#00ff9d' : '#475569',
                }}
                className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors cursor-pointer"
              >
                <span
                  style={{
                    backgroundColor: config.skipIncompleteRows ? '#0B0F14' : '#cbd5e1',
                  }}
                  className={`inline-block h-5 w-5 rounded-full shadow transition-transform ${
                    config.skipIncompleteRows ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3">
            <label htmlFor="enrich-website-toggle" className="text-xs sm:text-sm font-medium text-slate-300 cursor-pointer select-none">
              Enrich Missing Email / Contact from Firm Website (robots.txt compliant)
            </label>
            <div className="flex items-center gap-2.5 shrink-0">
              <span
                className={`text-[11px] font-bold uppercase tracking-wider ${
                  enrichFromWebsite ? 'text-[#00ff9d]' : 'text-slate-400'
                }`}
              >
                {enrichFromWebsite ? 'ON' : 'OFF'}
              </span>
              <button
                id="enrich-website-toggle"
                type="button"
                role="switch"
                aria-checked={enrichFromWebsite}
                onClick={() => onToggleEnrich(!enrichFromWebsite)}
                style={{
                  backgroundColor: enrichFromWebsite ? '#00ff9d' : '#1e293b',
                  borderColor: enrichFromWebsite ? '#00ff9d' : '#475569',
                }}
                className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors cursor-pointer"
              >
                <span
                  style={{
                    backgroundColor: enrichFromWebsite ? '#0B0F14' : '#cbd5e1',
                  }}
                  className={`inline-block h-5 w-5 rounded-full shadow transition-transform ${
                    enrichFromWebsite ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
