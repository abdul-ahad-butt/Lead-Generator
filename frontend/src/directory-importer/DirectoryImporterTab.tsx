import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Database,
  Download,
  FileCode2,
  GitMerge,
  Globe,
  Loader2,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type { ProfileRecord } from '../profileGenerator.ts';
import type { DirectoryLead, FetchStatusEvent, LeadLocale } from './types.ts';
import {
  deleteSavedDirectoryLead,
  fetchDirectoryViaProxy,
  fetchSavedDirectoryLeads,
  IMPORTER_USER_AGENT,
  saveDirectoryLeadsToDb,
} from './complianceFetcher.ts';
import { parseDirectoryHtml } from './structuredParser.ts';
import {
  buildNameFirmKey,
  getProfilePhoneKeys,
  normalizeEmail,
  normalizePhoneDigits,
  normalizeWhitespace,
} from './deduplicator.ts';
import { exportCombinedWorkbookToExcel } from './excelBridge.ts';

interface DirectoryImporterTabProps {
  activeProfiles: ProfileRecord[];
  outputFileName: string;
  onMergeLeads: (leads: DirectoryLead[]) => number;
}

type ImportMode = 'url' | 'snapshot';

interface StatusBannerState {
  tone: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail: string;
  robotsAllowed?: boolean;
  warnings?: string[];
}

interface EditDraft {
  fullName: string;
  companyOrFirm: string;
  phone: string;
  email: string;
  address: string;
}

const LOCALE_OPTIONS: { value: LeadLocale; label: string }[] = [
  { value: 'auto', label: 'Auto Detect' },
  { value: 'US', label: 'US (+1)' },
  { value: 'UK', label: 'UK (+44)' },
  { value: 'ES', label: 'Spain (+34)' },
];

export const DirectoryImporterTab = ({
  activeProfiles,
  outputFileName,
  onMergeLeads,
}: DirectoryImporterTabProps) => {
  const [mode, setMode] = useState<ImportMode>('url');
  const [urlInput, setUrlInput] = useState<string>('');
  const [htmlInput, setHtmlInput] = useState<string>('');
  const [snapshotSource, setSnapshotSource] = useState<string>('local-html-snapshot');
  const [locale, setLocale] = useState<LeadLocale>('auto');

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isDbBusy, setIsDbBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);

  const [leads, setLeads] = useState<DirectoryLead[]>([]);
  const [duplicatesSkipped, setDuplicatesSkipped] = useState<number>(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [mergedSessionPhoneKeys, setMergedSessionPhoneKeys] = useState<Set<string>>(new Set());
  const [mergedLeadIds, setMergedLeadIds] = useState<Set<string>>(new Set());

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Live evaluation of duplicate / validity badges across current table + pre-existing active US leads
  const evaluatedLeads = useMemo(() => {
    const activePhoneKeys = new Set<string>();
    for (const profile of activeProfiles) {
      for (const key of getProfilePhoneKeys(profile)) {
        if (!mergedSessionPhoneKeys.has(key)) {
          activePhoneKeys.add(key);
        }
      }
    }

    const seenTableEmails = new Set<string>();
    const seenTablePhones = new Set<string>();
    const seenTableNameFirms = new Set<string>();

    return leads.map((lead) => {
      const email = normalizeEmail(lead.email);
      const phoneKey = normalizePhoneDigits(lead.phone, lead.locale);
      const nameFirmKey = buildNameFirmKey(lead.fullName, lead.companyOrFirm);

      let duplicateReason: string | undefined;
      if (phoneKey && activePhoneKeys.has(phoneKey)) {
        duplicateReason = 'Matches active generated lead phone';
      } else if (email && seenTableEmails.has(email)) {
        duplicateReason = `Duplicate email (${email})`;
      } else if (phoneKey && seenTablePhones.has(phoneKey)) {
        duplicateReason = `Duplicate phone (${lead.phone})`;
      } else if (nameFirmKey && seenTableNameFirms.has(nameFirmKey)) {
        duplicateReason = 'Duplicate name + firm';
      }

      if (email) seenTableEmails.add(email);
      if (phoneKey) seenTablePhones.add(phoneKey);
      if (nameFirmKey) seenTableNameFirms.add(nameFirmKey);

      const hasIdentity = Boolean(lead.fullName.trim() || lead.companyOrFirm.trim());
      const hasContact = Boolean(lead.phone.trim() || lead.email.trim());
      const isValid = hasIdentity && hasContact && !duplicateReason;

      return {
        ...lead,
        isDuplicate: Boolean(duplicateReason),
        duplicateReason,
        isValid,
      };
    });
  }, [leads, activeProfiles, mergedSessionPhoneKeys]);

  const applyParsedResult = (
    html: string,
    sourceUrl: string,
    robotsAllowed: boolean,
    fetchWarnings: string[] = []
  ) => {
    const response = parseDirectoryHtml(
      html,
      {
        locale,
        sourceUrl,
        activeProfiles,
      },
      robotsAllowed,
      fetchWarnings
    );

    setLeads(response.leads);
    setDuplicatesSkipped(response.duplicatesSkipped);
    setSelectedIds(new Set(response.leads.filter((l) => !l.isDuplicate).map((l) => l.id)));
    setMergedSessionPhoneKeys(new Set());
    setMergedLeadIds(new Set());
    setEditingId(null);
    setEditDraft(null);

    if (response.leads.length === 0) {
      setStatusBanner({
        tone: 'warning',
        title: 'No Structured Leads Extracted',
        detail:
          response.warnings[response.warnings.length - 1] ??
          'Verify the page contains Schema.org JSON-LD or semantic HTML contact markup.',
        robotsAllowed: response.robotsAllowed,
        warnings: response.warnings,
      });
      return;
    }

    setStatusBanner({
      tone: 'success',
      title: `Extracted ${response.leads.length} Compliant Lead${response.leads.length === 1 ? '' : 's'}`,
      detail:
        response.duplicatesSkipped > 0
          ? `Deduplicated and skipped ${response.duplicatesSkipped} duplicate row${response.duplicatesSkipped === 1 ? '' : 's'} against imported and active leads.`
          : 'All extracted leads passed deduplication and locale normalization.',
      robotsAllowed: response.robotsAllowed,
      warnings: response.warnings,
    });
  };

  const handleStatusProgress = (event: FetchStatusEvent) => {
    setStatusBanner({
      tone: event.stage === 'blocked' || event.stage === 'error' ? 'error' : 'info',
      title:
        event.stage === 'checking_robots'
          ? 'Checking robots.txt'
          : event.stage === 'rate_limit_wait'
          ? 'Polite Rate Limit Pause'
          : event.stage === 'retrying_backoff'
          ? 'Rate-Limit Backoff'
          : event.stage === 'fetching'
          ? 'Fetching Directory Page'
          : 'Validating URL',
      detail: event.message,
    });
  };

  const handleImportFromUrl = async () => {
    setIsProcessing(true);
    setStatusBanner({
      tone: 'info',
      title: 'Starting Compliant Fetch',
      detail: `Validating URL, checking robots.txt, and identifying as ${IMPORTER_USER_AGENT}...`,
    });

    const result = await fetchDirectoryViaProxy(urlInput, {
      onStatus: handleStatusProgress,
    });

    if (!result.ok) {
      setIsProcessing(false);
      setStatusBanner({
        tone: 'error',
        title: result.robotsAllowed === false ? 'Blocked by robots.txt Policy' : 'Import Blocked / Failed',
        detail:
          result.error ??
          'Unable to fetch this directory URL. Use Paste / Upload Saved HTML instead.',
        robotsAllowed: result.robotsAllowed,
        warnings: result.warnings,
      });
      return;
    }

    applyParsedResult(result.html, result.finalUrl || urlInput, result.robotsAllowed, result.warnings);
    setIsProcessing(false);
  };

  const handleParseSnapshot = () => {
    if (!htmlInput.trim()) {
      setStatusBanner({
        tone: 'error',
        title: 'Empty HTML Snapshot',
        detail: 'Paste raw HTML markup or upload a saved .html directory file first.',
      });
      return;
    }

    setIsProcessing(true);
    applyParsedResult(
      htmlInput,
      snapshotSource.trim() || 'local-html-snapshot',
      true,
      ['Parsed offline from authorized HTML snapshot (zero network requests).']
    );
    setIsProcessing(false);
  };

  const handleHtmlFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setHtmlInput(content);
      setSnapshotSource(`file://${file.name}`);
      setStatusBanner({
        tone: 'info',
        title: `Loaded Snapshot "${file.name}"`,
        detail: `${(file.size / 1024).toFixed(1)} KB ready. Click "Parse HTML Snapshot" to extract leads offline.`,
      });
    } catch {
      setStatusBanner({
        tone: 'error',
        title: 'File Read Error',
        detail: 'Could not read the selected HTML file.',
      });
    } finally {
      e.target.value = '';
    }
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (evaluatedLeads.length === 0) return;
    const allSelected = evaluatedLeads.every((l) => selectedIds.has(l.id));
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(evaluatedLeads.filter((l) => !l.isDuplicate).map((l) => l.id)));
    }
  };

  const handleDeleteRow = async (id: string) => {
    const targetLead = leads.find((l) => l.id === id);
    if (targetLead?.persistedInD1) {
      setIsDbBusy(true);
      const delRes = await deleteSavedDirectoryLead(id);
      setIsDbBusy(false);
      if (!delRes.ok) {
        setStatusBanner({
          tone: 'error',
          title: 'D1 Delete Failed',
          detail: delRes.error ?? 'Could not remove lead from D1.',
        });
        return;
      }
      setStatusBanner({
        tone: 'info',
        title: 'Removed Saved Lead',
        detail: 'Deleted lead from Cloudflare D1 and preview table.',
      });
    }

    setLeads((prev) => prev.filter((l) => l.id !== id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    if (editingId === id) {
      setEditingId(null);
      setEditDraft(null);
    }
  };

  const startEditingRow = (lead: DirectoryLead) => {
    setEditingId(lead.id);
    setEditDraft({
      fullName: lead.fullName,
      companyOrFirm: lead.companyOrFirm,
      phone: lead.phone,
      email: lead.email,
      address: lead.address,
    });
  };

  const saveEditRow = (id: string) => {
    if (!editDraft) return;
    setLeads((prev) =>
      prev.map((lead) =>
        lead.id === id
          ? {
              ...lead,
              fullName: normalizeWhitespace(editDraft.fullName),
              companyOrFirm: normalizeWhitespace(editDraft.companyOrFirm),
              phone: normalizeWhitespace(editDraft.phone),
              email: normalizeEmail(editDraft.email),
              address: normalizeWhitespace(editDraft.address),
            }
          : lead
      )
    );
    setEditingId(null);
    setEditDraft(null);
  };

  const selectedValidLeads = useMemo(
    () => evaluatedLeads.filter((lead) => selectedIds.has(lead.id) && !lead.isDuplicate),
    [evaluatedLeads, selectedIds]
  );

  const handleMergeClick = () => {
    if (selectedValidLeads.length === 0) {
      setStatusBanner({
        tone: 'warning',
        title: 'No Valid Rows Selected',
        detail: 'Select at least one non-duplicate directory lead to merge with Active Leads.',
      });
      return;
    }

    const addedCount = onMergeLeads(selectedValidLeads);
    setMergedSessionPhoneKeys((prev) => {
      const next = new Set(prev);
      for (const lead of selectedValidLeads) {
        const key = normalizePhoneDigits(lead.phone, lead.locale);
        if (key) next.add(key);
      }
      return next;
    });
    setMergedLeadIds((prev) => {
      const next = new Set(prev);
      for (const lead of selectedValidLeads) next.add(lead.id);
      return next;
    });

    setStatusBanner({
      tone: 'success',
      title: `Merged ${addedCount} Lead${addedCount === 1 ? '' : 's'} into Active Leads`,
      detail:
        addedCount > 0
          ? 'The Results Overview below now includes the merged leads and can be exported via Download Excel or Export Combined .xlsx.'
          : 'Selected leads already exist in Active Leads (skipped duplicates).',
      robotsAllowed: statusBanner?.robotsAllowed,
    });
  };

  const handleExportCombined = () => {
    const exportList = selectedValidLeads.length > 0 ? selectedValidLeads : evaluatedLeads.filter((l) => !l.isDuplicate);
    if (exportList.length === 0 && activeProfiles.length === 0) {
      setStatusBanner({
        tone: 'warning',
        title: 'Nothing to Export',
        detail: 'Generate US profiles or extract directory leads before exporting a combined workbook.',
      });
      return;
    }

    const baseName = outputFileName.replace(/\.xlsx$/i, '') || 'usa_profiles';
    exportCombinedWorkbookToExcel(activeProfiles, exportList, {
      fileName: `${baseName}_combined.xlsx`,
    });

    setStatusBanner({
      tone: 'success',
      title: 'Combined Workbook Downloaded',
      detail: `Exported ${activeProfiles.length} active profile${activeProfiles.length === 1 ? '' : 's'} and ${exportList.length} directory lead${exportList.length === 1 ? '' : 's'} to ${baseName}_combined.xlsx.`,
      robotsAllowed: statusBanner?.robotsAllowed,
    });
  };

  const handleSaveToD1 = async () => {
    const targetLeads =
      selectedValidLeads.length > 0
        ? selectedValidLeads
        : evaluatedLeads.filter((lead) => !lead.isDuplicate);

    if (targetLeads.length === 0) {
      setStatusBanner({
        tone: 'warning',
        title: 'No Valid Leads to Save',
        detail: 'Select at least one non-duplicate directory lead to persist to Cloudflare D1.',
      });
      return;
    }

    setIsDbBusy(true);
    const res = await saveDirectoryLeadsToDb(targetLeads);
    setIsDbBusy(false);

    if (!res.ok) {
      setStatusBanner({
        tone: 'error',
        title: 'D1 Save Failed',
        detail: res.error ?? 'Unable to persist leads to Cloudflare D1.',
      });
      return;
    }

    if (res.savedLeads && res.savedLeads.length > 0) {
      const idRemap = new Map<string, string>();
      for (const saved of res.savedLeads) {
        if (saved.originalId) idRemap.set(saved.originalId, saved.id);
        idRemap.set(saved.id, saved.id);
      }

      setLeads((prev) =>
        prev.map((lead) => {
          const newId = idRemap.get(lead.id);
          if (!newId) return lead;
          return {
            ...lead,
            id: newId,
            persistedInD1: true,
          };
        })
      );

      setSelectedIds((prev) => {
        const next = new Set<string>();
        for (const id of prev) {
          next.add(idRemap.get(id) ?? id);
        }
        return next;
      });
    }

    setStatusBanner({
      tone: 'success',
      title: `Saved ${res.savedCount} Lead${res.savedCount === 1 ? '' : 's'} to D1`,
      detail:
        res.skippedCount > 0
          ? `Persisted ${res.savedCount} new lead${res.savedCount === 1 ? '' : 's'} and skipped ${res.skippedCount} duplicate${res.skippedCount === 1 ? '' : 's'} already in D1.`
          : 'All selected leads were saved to Cloudflare D1.',
      robotsAllowed: statusBanner?.robotsAllowed,
    });
  };

  const handleLoadSavedLeads = async () => {
    setIsDbBusy(true);
    const res = await fetchSavedDirectoryLeads();
    setIsDbBusy(false);

    if (!res.ok) {
      setStatusBanner({
        tone: 'error',
        title: 'Load from D1 Failed',
        detail: res.error ?? 'Could not retrieve saved leads from Cloudflare D1.',
      });
      return;
    }

    setLeads(res.leads);
    setDuplicatesSkipped(0);
    setSelectedIds(new Set(res.leads.map((l) => l.id)));
    setMergedSessionPhoneKeys(new Set());
    setMergedLeadIds(new Set());
    setEditingId(null);
    setEditDraft(null);

    setStatusBanner({
      tone: res.leads.length > 0 ? 'success' : 'info',
      title: `Loaded ${res.leads.length} Saved Lead${res.leads.length === 1 ? '' : 's'} from D1`,
      detail:
        res.leads.length > 0
          ? 'Saved leads loaded into preview table. You can merge them with Active Leads, export combined .xlsx, or delete records.'
          : 'No saved directory leads found in Cloudflare D1 yet.',
    });
  };

  return (
    <motion.section
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="bg-[#141A21] border border-[#2A3138] rounded-2xl p-4 sm:p-6 md:p-8 space-y-6 shadow-2xl relative overflow-hidden"
    >
      <div className="absolute top-0 right-0 -mt-20 -mr-20 w-64 h-64 bg-[#00ff9d]/5 rounded-full blur-3xl pointer-events-none" />

      {/* Panel Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-[#2A3138] pb-5">
        <div>
          <h2 className="text-xl font-bold text-white tracking-wide flex items-center gap-2.5">
            <ShieldCheck className="text-[#00ff9d] shrink-0" size={22} />
            Compliant Directory Lead Importer
          </h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Extracts attorney & business leads via JSON-LD / semantic HTML with{' '}
            <code className="text-[#00ff9d] font-mono text-xs">robots.txt</code>, SSRF guard, and polite rate limiting.
          </p>
        </div>

        {/* Mode Toggle */}
        <div
          role="tablist"
          aria-label="Import Mode"
          className="flex flex-col sm:inline-flex sm:flex-row bg-[#0B0F14] p-1 rounded-xl border border-[#2A3138] w-full sm:w-auto gap-1 sm:gap-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'url'}
            onClick={() => setMode('url')}
            className={`flex-1 sm:flex-initial min-h-[44px] px-4 py-2 rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition-all ${
              mode === 'url'
                ? 'bg-[#00ff9d] text-[#0B0F14] shadow-[0_0_12px_rgba(0,255,157,0.25)]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Globe size={15} />
            Import from URL
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'snapshot'}
            onClick={() => setMode('snapshot')}
            className={`flex-1 sm:flex-initial min-h-[44px] px-4 py-2 rounded-lg text-xs font-bold flex items-center justify-center gap-2 transition-all ${
              mode === 'snapshot'
                ? 'bg-[#00ff9d] text-[#0B0F14] shadow-[0_0_12px_rgba(0,255,157,0.25)]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <FileCode2 size={15} />
            Paste / Upload Saved HTML
          </button>
        </div>
      </div>

      {/* Controls Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-4 items-end">
        {mode === 'url' ? (
          <div className="lg:col-span-3 space-y-2 min-w-0">
            <label
              htmlFor="directory-url-input"
              className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
            >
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
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://example-bar-directory.org/attorneys"
                className="w-full bg-[#0B0F14] border border-[#2A3138] rounded-xl pl-10 pr-4 py-3 min-h-[44px] text-sm sm:text-base text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all shadow-inner"
              />
            </div>
          </div>
        ) : (
          <div className="lg:col-span-3 space-y-2 min-w-0">
            <label
              htmlFor="snapshot-source-input"
              className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
            >
              Snapshot Source Label <span className="text-slate-500 font-normal normal-case">(Optional)</span>
            </label>
            <div className="flex flex-col sm:flex-row gap-3">
              <input
                id="snapshot-source-input"
                type="text"
                value={snapshotSource}
                onChange={(e) => setSnapshotSource(e.target.value)}
                placeholder="local-html-snapshot"
                className="flex-1 bg-[#0B0F14] border border-[#2A3138] rounded-xl px-4 py-3 min-h-[44px] text-sm text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all"
              />
              <input
                ref={fileInputRef}
                type="file"
                accept=".html,.htm,text/html"
                onChange={handleHtmlFileUpload}
                className="hidden"
                aria-label="Upload Saved HTML File"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0B0F14] border border-[#2A3138] hover:border-[#00ff9d] text-xs font-bold text-slate-200 flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
              >
                <Upload size={15} className="text-[#00ff9d]" />
                Upload .html File
              </button>
            </div>
          </div>
        )}

        {/* Locale Selector */}
        <div className="space-y-2">
          <label
            htmlFor="directory-locale-select"
            className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
          >
            Phone / Address Locale
          </label>
          <select
            id="directory-locale-select"
            value={locale}
            onChange={(e) => setLocale(e.target.value as LeadLocale)}
            className="w-full bg-[#0B0F14] border border-[#2A3138] rounded-xl px-4 py-3 min-h-[44px] text-sm sm:text-base text-white focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all"
          >
            {LOCALE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Snapshot Textarea */}
      {mode === 'snapshot' && (
        <div className="space-y-2">
          <label
            htmlFor="snapshot-html-textarea"
            className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
          >
            Saved Directory HTML Content (Zero Network Requests)
          </label>
          <textarea
            id="snapshot-html-textarea"
            rows={6}
            value={htmlInput}
            onChange={(e) => setHtmlInput(e.target.value)}
            placeholder="Paste HTML containing Schema.org JSON-LD (<script type='application/ld+json'>) or semantic directory cards (<article>, <address>, tel:, mailto:)..."
            className="w-full bg-[#0B0F14] border border-[#2A3138] rounded-xl p-4 text-xs sm:text-sm font-mono text-slate-200 focus:outline-none focus:border-[#00ff9d] focus:ring-1 focus:ring-[#00ff9d] transition-all shadow-inner"
          />
        </div>
      )}

      {/* Primary Extract Trigger + Compliance Metadata */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-2">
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
            onClick={handleLoadSavedLeads}
            className="min-h-[44px] bg-[#0B0F14] hover:bg-[#1b232d] disabled:opacity-50 text-slate-200 border border-[#2A3138] hover:border-[#00ff9d]/60 font-bold px-4 py-3 rounded-xl transition-colors flex items-center justify-center gap-2 w-full sm:w-auto text-xs sm:text-sm"
          >
            {isDbBusy ? (
              <Loader2 size={16} className="animate-spin text-[#00ff9d]" />
            ) : (
              <RefreshCw size={16} className="text-[#00ff9d]" />
            )}
            Load Saved Leads
          </button>

          <button
            type="button"
            disabled={isProcessing}
            onClick={mode === 'url' ? handleImportFromUrl : handleParseSnapshot}
            className="min-h-[44px] bg-[#00ff9d] hover:bg-[#00e68e] disabled:opacity-50 text-[#0B0F14] font-extrabold px-6 py-3 rounded-xl transition-colors shadow-[0_0_20px_rgba(0,255,157,0.2)] flex items-center justify-center gap-2 w-full sm:w-auto"
          >
            {isProcessing ? (
              <>
                <Loader2 size={17} className="animate-spin" />
                Processing...
              </>
            ) : mode === 'url' ? (
              <>
                <Globe size={17} />
                Fetch & Extract Leads
              </>
            ) : (
              <>
                <FileCode2 size={17} />
                Parse HTML Snapshot
              </>
            )}
          </button>
        </div>
      </div>

      {/* Status Feedback Banner */}
      <AnimatePresence>
        {statusBanner && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            role="status"
            className={`rounded-xl border p-4 space-y-2 ${
              statusBanner.tone === 'error'
                ? 'bg-rose-500/10 border-rose-500/30 text-rose-200'
                : statusBanner.tone === 'warning'
                ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
                : statusBanner.tone === 'success'
                ? 'bg-[#00ff9d]/10 border-[#00ff9d]/30 text-slate-100'
                : 'bg-sky-500/10 border-sky-500/30 text-sky-100'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-bold text-sm">
                {statusBanner.tone === 'error' ? (
                  <XCircle size={18} className="text-rose-400 shrink-0" />
                ) : statusBanner.tone === 'warning' ? (
                  <AlertTriangle size={18} className="text-amber-400 shrink-0" />
                ) : statusBanner.tone === 'success' ? (
                  <CheckCircle2 size={18} className="text-[#00ff9d] shrink-0" />
                ) : (
                  <Loader2 size={18} className="text-sky-400 animate-spin shrink-0" />
                )}
                <span>{statusBanner.title}</span>
              </div>

              {statusBanner.robotsAllowed !== undefined && (
                <span
                  className={`text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-md border ${
                    statusBanner.robotsAllowed
                      ? 'bg-[#00ff9d]/10 text-[#00ff9d] border-[#00ff9d]/25'
                      : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                  }`}
                >
                  robots.txt: {statusBanner.robotsAllowed ? 'Allowed' : 'Disallowed'}
                </span>
              )}
            </div>

            <p className="text-xs sm:text-sm opacity-90">{statusBanner.detail}</p>

            {statusBanner.warnings && statusBanner.warnings.length > 0 && (
              <ul className="text-xs opacity-80 list-disc list-inside space-y-0.5 pt-1">
                {statusBanner.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Extracted Preview Table & Export Bridge */}
      {evaluatedLeads.length > 0 && (
        <div className="space-y-4 pt-2 border-t border-[#2A3138]">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-bold text-white text-sm">
                Preview ({evaluatedLeads.length} lead{evaluatedLeads.length === 1 ? '' : 's'})
              </span>
              <span className="px-2.5 py-1 rounded-md bg-[#0B0F14] border border-[#2A3138] text-slate-300">
                Selected: <strong className="text-[#00ff9d]">{selectedValidLeads.length}</strong>
              </span>
              {duplicatesSkipped > 0 && (
                <span className="px-2.5 py-1 rounded-md bg-amber-500/10 border border-amber-500/25 text-amber-300 font-semibold">
                  {duplicatesSkipped} duplicate{duplicatesSkipped === 1 ? '' : 's'} skipped
                </span>
              )}
            </div>

            <div className="flex flex-col sm:flex-row flex-wrap gap-2.5">
              <button
                type="button"
                disabled={isDbBusy}
                onClick={handleSaveToD1}
                className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0B0F14] hover:bg-[#1b232d] disabled:opacity-50 border border-[#00ff9d]/40 text-[#00ff9d] text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors"
              >
                <Database size={16} />
                Save to D1
              </button>
              <button
                type="button"
                disabled={isDbBusy}
                onClick={handleLoadSavedLeads}
                className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#0B0F14] hover:bg-[#1b232d] disabled:opacity-50 border border-[#2A3138] text-slate-200 text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors"
              >
                <RefreshCw size={16} className="text-[#00ff9d]" />
                Load Saved Leads
              </button>
              <button
                type="button"
                onClick={handleMergeClick}
                className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#2A3138] hover:bg-[#323A44] border border-[#3E4752] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-colors"
              >
                <GitMerge size={16} className="text-[#00ff9d]" />
                Merge with Active Leads
              </button>
              <button
                type="button"
                onClick={handleExportCombined}
                className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#00ff9d] hover:bg-[#00e68e] text-[#0B0F14] text-xs sm:text-sm font-extrabold flex items-center justify-center gap-2 transition-colors shadow-[0_0_15px_rgba(0,255,157,0.2)]"
              >
                <Download size={16} />
                Export Combined .xlsx
              </button>
            </div>
          </div>

          <div
            className="overflow-x-auto rounded-xl border border-[#2A3138] bg-[#0B0F14] shadow-inner"
            style={{ WebkitOverflowScrolling: 'touch' }}
          >
            <table className="w-full text-left text-xs sm:text-sm border-collapse">
              <thead>
                <tr className="bg-[#141A21] border-b border-[#2A3138] text-slate-400 font-semibold text-xs uppercase tracking-wider">
                  <th className="py-3.5 px-3 w-10 text-center">
                    <input
                      type="checkbox"
                      aria-label="Select all valid leads"
                      checked={
                        evaluatedLeads.length > 0 &&
                        evaluatedLeads.every((l) => l.isDuplicate || selectedIds.has(l.id))
                      }
                      onChange={toggleSelectAll}
                      className="h-4 w-4 accent-[#00ff9d] cursor-pointer"
                    />
                  </th>
                  <th className="py-3.5 px-4 min-w-[140px]">Full Name</th>
                  <th className="py-3.5 px-4 min-w-[160px]">Firm / Company</th>
                  <th className="py-3.5 px-4 min-w-[155px]">Phone</th>
                  <th className="py-3.5 px-4 min-w-[180px]">Email</th>
                  <th className="py-3.5 px-4 min-w-[200px]">Address</th>
                  <th className="py-3.5 px-4 text-center min-w-[120px]">Status</th>
                  <th className="py-3.5 px-4 text-right min-w-[100px]">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2A3138]/60 text-slate-200">
                {evaluatedLeads.map((lead) => {
                  const isEditing = editingId === lead.id && editDraft !== null;
                  const isMerged = mergedLeadIds.has(lead.id);

                  return (
                    <tr key={lead.id} className="hover:bg-[#141A21]/70 transition-colors">
                      <td className="py-3 px-3 text-center">
                        <input
                          type="checkbox"
                          aria-label={`Select ${lead.fullName || lead.companyOrFirm}`}
                          checked={selectedIds.has(lead.id)}
                          disabled={lead.isDuplicate}
                          onChange={() => toggleSelectRow(lead.id)}
                          className="h-4 w-4 accent-[#00ff9d] cursor-pointer disabled:opacity-40"
                        />
                      </td>

                      <td className="py-3 px-4 font-semibold text-white">
                        {isEditing ? (
                          <input
                            type="text"
                            value={editDraft.fullName}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, fullName: e.target.value })
                            }
                            aria-label="Edit Full Name"
                            className="w-full bg-[#141A21] border border-[#2A3138] rounded-lg px-2.5 py-1.5 text-xs text-white focus:border-[#00ff9d] focus:outline-none"
                          />
                        ) : (
                          lead.fullName || <span className="text-slate-500 italic">—</span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-slate-300">
                        {isEditing ? (
                          <input
                            type="text"
                            value={editDraft.companyOrFirm}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, companyOrFirm: e.target.value })
                            }
                            aria-label="Edit Firm or Company"
                            className="w-full bg-[#141A21] border border-[#2A3138] rounded-lg px-2.5 py-1.5 text-xs text-white focus:border-[#00ff9d] focus:outline-none"
                          />
                        ) : (
                          lead.companyOrFirm || <span className="text-slate-500 italic">—</span>
                        )}
                      </td>

                      <td className="py-3 px-4 font-mono text-xs whitespace-nowrap">
                        {isEditing ? (
                          <input
                            type="text"
                            value={editDraft.phone}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, phone: e.target.value })
                            }
                            aria-label="Edit Phone"
                            className="w-full bg-[#141A21] border border-[#2A3138] rounded-lg px-2.5 py-1.5 text-xs text-white focus:border-[#00ff9d] focus:outline-none"
                          />
                        ) : (
                          lead.phone || <span className="text-slate-500 italic">—</span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-xs text-slate-300 break-all">
                        {isEditing ? (
                          <input
                            type="email"
                            value={editDraft.email}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, email: e.target.value })
                            }
                            aria-label="Edit Email"
                            className="w-full bg-[#141A21] border border-[#2A3138] rounded-lg px-2.5 py-1.5 text-xs text-white focus:border-[#00ff9d] focus:outline-none"
                          />
                        ) : (
                          lead.email || <span className="text-slate-500 italic">—</span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-xs text-slate-400">
                        {isEditing ? (
                          <input
                            type="text"
                            value={editDraft.address}
                            onChange={(e) =>
                              setEditDraft({ ...editDraft, address: e.target.value })
                            }
                            aria-label="Edit Address"
                            className="w-full bg-[#141A21] border border-[#2A3138] rounded-lg px-2.5 py-1.5 text-xs text-white focus:border-[#00ff9d] focus:outline-none"
                          />
                        ) : (
                          lead.address || <span className="text-slate-500 italic">—</span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-center whitespace-nowrap">
                        {lead.isDuplicate ? (
                          <span
                            title={lead.duplicateReason}
                            className="inline-flex items-center bg-rose-500/10 text-rose-400 border border-rose-500/25 rounded-md px-2 py-0.5 text-[11px] uppercase font-bold"
                          >
                            <XCircle size={12} className="mr-1" /> Duplicate
                          </span>
                        ) : lead.isValid ? (
                          <span className="inline-flex items-center bg-[#00ff9d]/10 text-[#00ff9d] border border-[#00ff9d]/25 rounded-md px-2 py-0.5 text-[11px] uppercase font-bold">
                            <CheckCircle2 size={12} className="mr-1" />{' '}
                            {isMerged ? `Merged (${lead.locale})` : `Valid (${lead.locale})`}
                          </span>
                        ) : (
                          <span className="inline-flex items-center bg-amber-500/10 text-amber-300 border border-amber-500/25 rounded-md px-2 py-0.5 text-[11px] uppercase font-bold">
                            <AlertTriangle size={12} className="mr-1" /> Review
                          </span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {isEditing ? (
                            <>
                              <button
                                type="button"
                                onClick={() => saveEditRow(lead.id)}
                                aria-label="Save row edits"
                                className="p-2 rounded-lg bg-[#00ff9d]/15 text-[#00ff9d] hover:bg-[#00ff9d]/25 transition-colors"
                              >
                                <Check size={14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingId(null);
                                  setEditDraft(null);
                                }}
                                aria-label="Cancel row edits"
                                className="p-2 rounded-lg bg-slate-700/40 text-slate-300 hover:bg-slate-700/70 transition-colors"
                              >
                                <X size={14} />
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => startEditingRow(lead)}
                                aria-label={`Edit ${lead.fullName || lead.companyOrFirm}`}
                                className="p-2 rounded-lg bg-[#141A21] border border-[#2A3138] text-slate-300 hover:text-[#00ff9d] hover:border-[#00ff9d]/50 transition-colors"
                              >
                                <Pencil size={14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteRow(lead.id)}
                                aria-label={`Delete ${lead.fullName || lead.companyOrFirm}`}
                                className="p-2 rounded-lg bg-[#141A21] border border-[#2A3138] text-slate-300 hover:text-rose-400 hover:border-rose-500/50 transition-colors"
                              >
                                <Trash2 size={14} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </motion.section>
  );
};
