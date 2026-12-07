import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import type { ProfileRecord } from '../profileGenerator.ts';
import type {
  DirectoryLead,
  ExtractionConfig,
  FetchStatusEvent,
  LeadLocale,
} from './types.ts';
import {
  deleteSavedDirectoryLead,
  fetchDirectoryViaProxy,
  fetchSavedDirectoryLeads,
  IMPORTER_USER_AGENT,
  saveDirectoryLeadsToDb,
} from './complianceFetcher.ts';
import { DEFAULT_EXTRACTION_CONFIG, parseDirectoryHtml } from './structuredParser.ts';
import {
  evaluatePreviewLeads,
  normalizeEmail,
  normalizePhoneDigits,
  normalizeWhitespace,
} from './deduplicator.ts';
import {
  copyLeadsForGoogleSheets,
  exportCombinedWorkbookToExcel,
  exportDirectoryLeadsToCsv,
  exportSelectedDirectoryLeadsToExcel,
} from './excelBridge.ts';
import type { LeadEditDraft } from './LeadPreviewList.tsx';

export type ImportMode = 'url' | 'snapshot';

export interface StatusBannerState {
  tone: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail: string;
  robotsAllowed?: boolean;
  warnings?: string[];
}

export function useDirectoryImporter(
  activeProfiles: ProfileRecord[],
  outputFileName: string,
  onMergeLeads: (leads: DirectoryLead[]) => number
) {
  const [mode, setMode] = useState<ImportMode>('url');
  const [urlInput, setUrlInput] = useState<string>('');
  const [htmlInput, setHtmlInput] = useState<string>('');
  const [snapshotSource, setSnapshotSource] = useState<string>('local-html-snapshot');
  const [locale, setLocale] = useState<LeadLocale>('auto');
  const [extractionConfig, setExtractionConfig] =
    useState<ExtractionConfig>(DEFAULT_EXTRACTION_CONFIG);

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isDbBusy, setIsDbBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);
  const [sheetsToast, setSheetsToast] = useState<string | null>(null);

  const [leads, setLeads] = useState<DirectoryLead[]>([]);
  const [duplicatesSkipped, setDuplicatesSkipped] = useState<number>(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [mergedSessionPhoneKeys, setMergedSessionPhoneKeys] = useState<Set<string>>(new Set());
  const [mergedLeadIds, setMergedLeadIds] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<LeadEditDraft | null>(null);

  useEffect(() => {
    if (!sheetsToast) return;
    const timer = window.setTimeout(() => setSheetsToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [sheetsToast]);

  const evaluatedLeads = useMemo(
    () =>
      evaluatePreviewLeads(
        leads,
        activeProfiles,
        mergedSessionPhoneKeys,
        extractionConfig.requiredFields
      ),
    [leads, activeProfiles, mergedSessionPhoneKeys, extractionConfig.requiredFields]
  );

  const selectedValidLeads = useMemo(
    () => evaluatedLeads.filter((lead) => selectedIds.has(lead.id) && !lead.isDuplicate),
    [evaluatedLeads, selectedIds]
  );

  const exportTargetLeads = useMemo(
    () =>
      selectedValidLeads.length > 0
        ? selectedValidLeads
        : evaluatedLeads.filter((lead) => !lead.isDuplicate),
    [selectedValidLeads, evaluatedLeads]
  );

  const applyParsedResult = (
    html: string,
    sourceUrl: string,
    robotsAllowed: boolean,
    fetchWarnings: string[] = []
  ) => {
    const response = parseDirectoryHtml(
      html,
      { locale, sourceUrl, activeProfiles, config: extractionConfig },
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
        title: 'No Matching Leads Extracted',
        detail:
          response.warnings[response.warnings.length - 1] ??
          'Verify Schema.org JSON-LD or semantic HTML markup, or relax required field filters.',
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
          ? `Deduplicated and skipped ${response.duplicatesSkipped} duplicate row${response.duplicatesSkipped === 1 ? '' : 's'}.`
          : 'All extracted leads passed deduplication and locale normalization.',
      robotsAllowed: response.robotsAllowed,
      warnings: response.warnings,
    });
  };

  const handleStatusProgress = (event: FetchStatusEvent) => {
    const titles: Record<string, string> = {
      checking_robots: 'Checking robots.txt',
      rate_limit_wait: 'Polite Rate Limit Pause',
      retrying_backoff: 'Rate-Limit Backoff',
      fetching: 'Fetching Directory Page',
    };
    setStatusBanner({
      tone: event.stage === 'blocked' || event.stage === 'error' ? 'error' : 'info',
      title: titles[event.stage] ?? 'Validating URL',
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
    const result = await fetchDirectoryViaProxy(urlInput, { onStatus: handleStatusProgress });
    if (!result.ok) {
      setIsProcessing(false);
      setStatusBanner({
        tone: 'error',
        title: result.robotsAllowed === false ? 'Blocked by robots.txt Policy' : 'Import Blocked / Failed',
        detail: result.error ?? 'Unable to fetch this directory URL. Use Paste / Upload HTML instead.',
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
    applyParsedResult(htmlInput, snapshotSource.trim() || 'local-html-snapshot', true, [
      'Parsed offline from authorized HTML snapshot (zero network requests).',
    ]);
    setIsProcessing(false);
  };

  const handleHtmlFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setHtmlInput(await file.text());
      setSnapshotSource(`file://${file.name}`);
      setStatusBanner({
        tone: 'info',
        title: `Loaded Snapshot "${file.name}"`,
        detail: `${(file.size / 1024).toFixed(1)} KB ready. Click "Parse HTML Snapshot" to extract offline.`,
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

  const handleDeleteRow = async (id: string) => {
    if (leads.find((l) => l.id === id)?.persistedInD1) {
      setIsDbBusy(true);
      const delRes = await deleteSavedDirectoryLead(id);
      setIsDbBusy(false);
      if (!delRes.ok) {
        setStatusBanner({ tone: 'error', title: 'D1 Delete Failed', detail: delRes.error ?? 'Delete failed.' });
        return;
      }
      setStatusBanner({ tone: 'info', title: 'Removed Saved Lead', detail: 'Deleted from D1 and preview.' });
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
    setMergedLeadIds((prev) => new Set([...prev, ...selectedValidLeads.map((l) => l.id)]));
    setStatusBanner({
      tone: 'success',
      title: `Merged ${addedCount} Lead${addedCount === 1 ? '' : 's'} into Active Leads`,
      detail: addedCount > 0 ? 'Results Overview below now includes the merged leads.' : 'Selected leads already active.',
      robotsAllowed: statusBanner?.robotsAllowed,
    });
  };

  const handleSaveToD1 = async () => {
    if (exportTargetLeads.length === 0) {
      setStatusBanner({
        tone: 'warning',
        title: 'No Valid Leads to Save',
        detail: 'Select at least one non-duplicate directory lead to persist to Cloudflare D1.',
      });
      return;
    }
    setIsDbBusy(true);
    const res = await saveDirectoryLeadsToDb(exportTargetLeads);
    setIsDbBusy(false);
    if (!res.ok) {
      setStatusBanner({ tone: 'error', title: 'D1 Save Failed', detail: res.error ?? 'Unable to save to D1.' });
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
          return newId ? { ...lead, id: newId, persistedInD1: true } : lead;
        })
      );
      setSelectedIds((prev) => new Set([...prev].map((id) => idRemap.get(id) ?? id)));
    }
    setStatusBanner({
      tone: 'success',
      title: `Saved ${res.savedCount} Lead${res.savedCount === 1 ? '' : 's'} to D1`,
      detail:
        res.skippedCount > 0
          ? `Persisted ${res.savedCount} new and skipped ${res.skippedCount} duplicate(s) already in D1.`
          : 'All selected leads saved to Cloudflare D1.',
      robotsAllowed: statusBanner?.robotsAllowed,
    });
  };

  const handleLoadSavedLeads = async () => {
    setIsDbBusy(true);
    const res = await fetchSavedDirectoryLeads();
    setIsDbBusy(false);
    if (!res.ok) {
      setStatusBanner({ tone: 'error', title: 'Load from D1 Failed', detail: res.error ?? 'Load failed.' });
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
      detail: res.leads.length > 0 ? 'Saved leads loaded into preview.' : 'No saved directory leads in D1 yet.',
    });
  };

  const baseFileName = outputFileName.replace(/\.xlsx$/i, '') || 'usa_profiles';

  const handleOpenGoogleSheets = async () => {
    if (exportTargetLeads.length === 0) return;
    const res = await copyLeadsForGoogleSheets(exportTargetLeads, extractionConfig.selectedFields);
    setSheetsToast(
      `Copied ${res.copiedCount} lead${res.copiedCount === 1 ? '' : 's'}! Press Ctrl+V (or Cmd+V) in the new Google Sheet.`
    );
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
              sourceUrl: normalizeWhitespace(editDraft.sourceUrl),
            }
          : lead
      )
    );
    setEditingId(null);
    setEditDraft(null);
  };

  return {
    mode,
    setMode,
    urlInput,
    setUrlInput,
    htmlInput,
    setHtmlInput,
    snapshotSource,
    setSnapshotSource,
    locale,
    setLocale,
    extractionConfig,
    setExtractionConfig,
    isProcessing,
    isDbBusy,
    statusBanner,
    sheetsToast,
    evaluatedLeads,
    selectedValidLeads,
    duplicatesSkipped,
    selectedIds,
    mergedLeadIds,
    editingId,
    editDraft,
    setEditDraft,
    handleImportFromUrl,
    handleParseSnapshot,
    handleHtmlFileUpload,
    handleDeleteRow,
    handleMergeClick,
    handleSaveToD1,
    handleLoadSavedLeads,
    handleOpenGoogleSheets,
    saveEditRow,
    cancelEditRow: () => {
      setEditingId(null);
      setEditDraft(null);
    },
    startEditRow: (lead: DirectoryLead) => {
      setEditingId(lead.id);
      setEditDraft({
        fullName: lead.fullName,
        companyOrFirm: lead.companyOrFirm,
        phone: lead.phone,
        email: lead.email,
        address: lead.address,
        sourceUrl: lead.sourceUrl,
      });
    },
    toggleSelectRow: (id: string) =>
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    toggleSelectAll: () => {
      const allSelected = evaluatedLeads.every((l) => l.isDuplicate || selectedIds.has(l.id));
      setSelectedIds(
        allSelected
          ? new Set()
          : new Set(evaluatedLeads.filter((l) => !l.isDuplicate).map((l) => l.id))
      );
    },
    downloadSelectedExcel: () =>
      exportSelectedDirectoryLeadsToExcel(exportTargetLeads, extractionConfig.selectedFields, {
        fileName: `${baseFileName}_directory_leads.xlsx`,
      }),
    downloadCsv: () =>
      exportDirectoryLeadsToCsv(
        exportTargetLeads,
        extractionConfig.selectedFields,
        `${baseFileName}_directory_leads.csv`
      ),
    downloadCombinedExcel: () =>
      exportCombinedWorkbookToExcel(activeProfiles, exportTargetLeads, {
        fileName: `${baseFileName}_combined.xlsx`,
        selectedFields: extractionConfig.selectedFields,
      }),
  };
}
