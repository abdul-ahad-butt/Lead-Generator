import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import type { ProfileRecord } from '../profileGenerator.ts';
import type {
  DirectoryLead,
  ExtractionConfig,
  FetchStatusEvent,
  LeadLocale,
  ListingCountSummary,
} from './types.ts';
import {
  deleteSavedDirectoryLead,
  fetchDirectoryViaProxy,
  fetchSavedDirectoryLeads,
  IMPORTER_USER_AGENT,
  saveDirectoryLeadsToDb,
  searchPlacesLeads,
} from './complianceFetcher.ts';
import {
  DEFAULT_EXTRACTION_CONFIG,
  detectDirectoryListingSummary,
  extractSearchHintFromUrl,
  parseDirectoryHtml,
} from './structuredParser.ts';
import {
  deduplicateLeads,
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
import { enrichSingleLeadFromWebsite } from './websiteEnricher.ts';
import type { LeadEditDraft } from './LeadPreviewList.tsx';

export type ImportMode = 'places' | 'url' | 'snapshot';

const PLACES_API_KEY_STORAGE_KEY = 'leadgen_google_places_api_key';

function readStoredPlacesApiKey(): string {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return '';
    return window.localStorage.getItem(PLACES_API_KEY_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeStoredPlacesApiKey(apiKey: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (apiKey.trim()) {
      window.localStorage.setItem(PLACES_API_KEY_STORAGE_KEY, apiKey.trim());
    } else {
      window.localStorage.removeItem(PLACES_API_KEY_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function removeStoredPlacesApiKey(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(PLACES_API_KEY_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions
  }
}

export interface StatusBannerState {
  tone: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail: string;
  robotsStatus?: 'allowed' | 'disallowed' | 'unknown';
  warnings?: string[];
  sourceUrl?: string;
  showFallbackActions?: boolean;
}

interface PendingImportState {
  batches: Array<{ html: string; sourceUrl: string }>;
  robotsStatus: 'allowed' | 'disallowed' | 'unknown';
  warnings: string[];
  summary: ListingCountSummary;
  confirmLimit: number | null;
}

interface EnrichmentProgressState {
  completed: number;
  total: number;
  currentHost?: string;
}

export function useDirectoryImporter(
  activeProfiles: ProfileRecord[],
  outputFileName: string,
  onMergeLeads: (leads: DirectoryLead[]) => number
) {
  const [mode, setMode] = useState<ImportMode>('places');
  const [placesApiKey, setPlacesApiKey] = useState<string>(() => readStoredPlacesApiKey());
  const [savePlacesKeyInBrowser, setSavePlacesKeyInBrowser] = useState<boolean>(
    () => readStoredPlacesApiKey().length > 0
  );
  const [placesQuery, setPlacesQuery] = useState<string>('Employment Lawyer');
  const [placesLocation, setPlacesLocation] = useState<string>('Yorkville, IL');
  const [urlInput, setUrlInput] = useState<string>('');
  const [htmlInput, setHtmlInput] = useState<string>('');
  const [snapshotSource, setSnapshotSource] = useState<string>('local-html-snapshot');
  const [uploadedSnapshots, setUploadedSnapshots] = useState<Array<{ name: string; html: string }>>([]);
  const [locale, setLocale] = useState<LeadLocale>('auto');
  const [extractionConfig, setExtractionConfig] =
    useState<ExtractionConfig>(DEFAULT_EXTRACTION_CONFIG);
  const [enrichFromWebsite, setEnrichFromWebsite] = useState<boolean>(false);

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isDbBusy, setIsDbBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);
  const [sheetsToast, setSheetsToast] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingImportState | null>(null);
  const [enrichmentProgress, setEnrichmentProgress] = useState<EnrichmentProgressState | null>(null);

  const [leads, setLeads] = useState<DirectoryLead[]>([]);
  const [duplicatesSkipped, setDuplicatesSkipped] = useState<number>(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [mergedSessionPhoneKeys, setMergedSessionPhoneKeys] = useState<Set<string>>(new Set());
  const [mergedLeadIds, setMergedLeadIds] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<LeadEditDraft | null>(null);

  const enrichAbortRef = useRef<AbortController | null>(null);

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

  const runWebsiteEnrichment = async (initialLeads: DirectoryLead[]) => {
    const candidates = initialLeads.filter(
      (l) => !l.isDuplicate && l.website && (!l.email || !l.phone || !l.fullName)
    );
    if (candidates.length === 0) return;

    enrichAbortRef.current?.abort();
    const controller = new AbortController();
    enrichAbortRef.current = controller;

    let currentList = [...initialLeads];
    let enrichedCount = 0;

    setEnrichmentProgress({ completed: 0, total: candidates.length });

    for (let i = 0; i < candidates.length; i++) {
      if (controller.signal.aborted) break;
      const target = candidates[i];
      let hostLabel = '';
      try {
        hostLabel = target.website ? new URL(target.website).hostname : '';
      } catch {
        hostLabel = target.website ?? '';
      }
      setEnrichmentProgress({
        completed: i + 1,
        total: candidates.length,
        currentHost: hostLabel,
      });

      const res = await enrichSingleLeadFromWebsite(target, { signal: controller.signal });
      if (res.enriched) {
        enrichedCount += 1;
        currentList = currentList.map((item) => (item.id === target.id ? res.lead : item));
        setLeads(currentList);
      }
    }

    setEnrichmentProgress(null);
    if (controller.signal.aborted) {
      setStatusBanner({
        tone: 'info',
        title: 'Website Enrichment Stopped',
        detail: `Enriched ${enrichedCount} lead${enrichedCount === 1 ? '' : 's'} before stopping.`,
      });
    } else if (enrichedCount > 0) {
      setStatusBanner({
        tone: 'success',
        title: `Enriched ${enrichedCount} Firm Website${enrichedCount === 1 ? '' : 's'}`,
        detail: 'Filled missing email, contact name, or leadership role via robots.txt-compliant lookup.',
      });
    }
  };

  const executePendingImport = async (pending: PendingImportState) => {
    const effectiveMax = pending.confirmLimit;
    const allWarnings: string[] = [...pending.warnings];
    let rawCollected: DirectoryLead[] = [];

    for (const batch of pending.batches) {
      const res = parseDirectoryHtml(
        batch.html,
        {
          locale,
          sourceUrl: batch.sourceUrl,
          activeProfiles,
          config: { ...extractionConfig, maxLeads: null },
        },
        pending.robotsStatus === 'allowed',
        []
      );
      allWarnings.push(...res.warnings);
      rawCollected.push(...res.leads);
    }

    // Re-assign unique IDs across multi-file batches & deduplicate across files
    rawCollected = rawCollected.map((l, idx) => ({ ...l, id: `dir-lead-${idx + 1}` }));
    const crossDedup = deduplicateLeads(rawCollected, activeProfiles);
    let finalLeads = crossDedup.leads;

    if (effectiveMax !== null && effectiveMax > 0 && finalLeads.length > effectiveMax) {
      allWarnings.push(`Showing ${effectiveMax} of ${finalLeads.length} extracted leads`);
      finalLeads = finalLeads.slice(0, effectiveMax);
    }

    setPendingConfirmation(null);
    setLeads(finalLeads);
    setDuplicatesSkipped(crossDedup.duplicatesSkipped);
    setSelectedIds(new Set(finalLeads.filter((l) => !l.isDuplicate).map((l) => l.id)));
    setMergedSessionPhoneKeys(new Set());
    setMergedLeadIds(new Set());
    setEditingId(null);
    setEditDraft(null);

    const dedupWarnings = [...new Set(allWarnings)];

    if (finalLeads.length === 0) {
      setStatusBanner({
        tone: 'warning',
        title: 'No Matching Leads Extracted',
        detail:
          dedupWarnings[dedupWarnings.length - 1] ??
          'Verify Schema.org JSON-LD or semantic HTML markup, or relax required field filters.',
        robotsStatus: pending.robotsStatus,
        warnings: dedupWarnings,
      });
      return;
    }

    setStatusBanner({
      tone: 'success',
      title: `Extracted ${finalLeads.length} Compliant Lead${finalLeads.length === 1 ? '' : 's'}`,
      detail:
        crossDedup.duplicatesSkipped > 0
          ? `Deduplicated and skipped ${crossDedup.duplicatesSkipped} duplicate row${crossDedup.duplicatesSkipped === 1 ? '' : 's'}.`
          : 'All extracted leads passed deduplication and locale normalization.',
      robotsStatus: pending.robotsStatus,
      warnings: dedupWarnings,
    });

    if (enrichFromWebsite) {
      await runWebsiteEnrichment(finalLeads);
    }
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

  const handleSearchPlaces = async () => {
    if (!placesQuery.trim() && !placesLocation.trim()) {
      setStatusBanner({
        tone: 'error',
        title: 'Missing Search Terms',
        detail: 'Enter a business/practice keyword or location to search via Google Places API.',
      });
      return;
    }

    setPendingConfirmation(null);
    setIsProcessing(true);
    setStatusBanner({
      tone: 'info',
      title: 'Searching Google Places API (New)',
      detail: `Searching "${placesQuery.trim()}" in "${placesLocation.trim() || 'any location'}"...`,
    });

    const res = await searchPlacesLeads(
      {
        query: placesQuery,
        location: placesLocation,
        maxLeads: extractionConfig.maxLeads ?? 20,
      },
      { apiKey: placesApiKey.trim() || undefined }
    );
    setIsProcessing(false);

    if (!res.ok) {
      setStatusBanner({
        tone: 'error',
        title:
          res.status === 400 || res.status === 503
            ? 'Google Places API Key Required'
            : 'Live Places Search Failed',
        detail: res.error ?? 'Could not complete Google Places search.',
      });
      return;
    }

    const dedup = deduplicateLeads(res.leads, activeProfiles);
    setLeads(dedup.leads);
    setDuplicatesSkipped(dedup.duplicatesSkipped);
    setSelectedIds(new Set(dedup.leads.filter((l) => !l.isDuplicate).map((l) => l.id)));
    setMergedSessionPhoneKeys(new Set());
    setMergedLeadIds(new Set());
    setEditingId(null);
    setEditDraft(null);

    setStatusBanner({
      tone: dedup.leads.length > 0 ? 'success' : 'warning',
      title: `Found ${dedup.leads.length} Live Business Lead${dedup.leads.length === 1 ? '' : 's'}`,
      detail:
        dedup.leads.length > 0
          ? `Loaded from Google Places API (New)${res.hasMore ? ' (more pages available via higher lead count)' : ''}.`
          : 'No matching businesses found for this query/location.',
    });

    if (enrichFromWebsite && dedup.leads.length > 0) {
      await runWebsiteEnrichment(dedup.leads);
    }
  };

  const handleImportFromUrl = async () => {
    setPendingConfirmation(null);
    setIsProcessing(true);
    setStatusBanner({
      tone: 'info',
      title: 'Starting Compliant Fetch',
      detail: `Validating URL, checking robots.txt, and identifying as ${IMPORTER_USER_AGENT}...`,
    });

    const result = await fetchDirectoryViaProxy(urlInput, { onStatus: handleStatusProgress });
    setIsProcessing(false);

    if (!result.ok) {
      const blockedByPolicy =
        result.robotsStatus === 'disallowed' || result.status === 403;
      setStatusBanner({
        tone: 'error',
        title:
          result.robotsStatus === 'disallowed'
            ? 'Disallowed by robots.txt'
            : result.status === 0
            ? 'CORS / Network Error'
            : `Upstream HTTP ${result.status || 'Error'}`,
        detail:
          result.error ?? 'Unable to fetch this directory URL. Use Paste / Upload Saved HTML instead.',
        robotsStatus: result.robotsStatus ?? 'unknown',
        warnings: result.warnings,
        sourceUrl: urlInput.trim(),
        showFallbackActions: blockedByPolicy,
      });
      return;
    }

    const summary = detectDirectoryListingSummary(result.html);
    setPendingConfirmation({
      batches: [{ html: result.html, sourceUrl: result.finalUrl || urlInput }],
      robotsStatus: result.robotsStatus ?? 'allowed',
      warnings: result.warnings,
      summary,
      confirmLimit: extractionConfig.maxLeads,
    });
    setStatusBanner({
      tone: 'info',
      title: 'Directory Page Fetched',
      detail: `Confirm extraction below (${summary.currentPageCount} listing${summary.currentPageCount === 1 ? '' : 's'} detected on page).`,
      robotsStatus: result.robotsStatus ?? 'allowed',
    });
  };

  const handleParseSnapshot = () => {
    const batches: Array<{ html: string; sourceUrl: string }> =
      uploadedSnapshots.length > 0
        ? uploadedSnapshots.map((file) => ({
            html: file.html,
            sourceUrl: `file://${file.name}`,
          }))
        : htmlInput.trim()
        ? [{ html: htmlInput, sourceUrl: snapshotSource.trim() || 'local-html-snapshot' }]
        : [];

    if (batches.length === 0) {
      setStatusBanner({
        tone: 'error',
        title: 'Empty HTML Snapshot',
        detail: 'Paste raw HTML markup or upload one or more saved .html directory files first.',
      });
      return;
    }

    let totalPageCount = 0;
    let totalDirCount: number | null = null;
    let rangeLabel: string | undefined;

    for (const batch of batches) {
      const summary = detectDirectoryListingSummary(batch.html);
      totalPageCount += summary.currentPageCount;
      if (summary.totalDirectoryCount !== null) {
        totalDirCount = (totalDirCount ?? 0) + summary.totalDirectoryCount;
      }
      if (!rangeLabel && summary.rangeLabel) {
        rangeLabel = summary.rangeLabel;
      }
    }

    setPendingConfirmation({
      batches,
      robotsStatus: 'allowed',
      warnings: [
        `Parsed offline from ${batches.length} saved HTML snapshot${batches.length === 1 ? '' : 's'} (zero network requests).`,
      ],
      summary: {
        currentPageCount: totalPageCount,
        totalDirectoryCount: totalDirCount,
        rangeLabel,
      },
      confirmLimit: extractionConfig.maxLeads,
    });
  };

  const handleHtmlFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;

    try {
      const loaded = await Promise.all(
        files.map(async (file) => ({ name: file.name, html: await file.text() }))
      );
      setUploadedSnapshots(loaded);
      const totalKb = files.reduce((acc, f) => acc + f.size, 0) / 1024;
      if (loaded.length === 1) {
        setHtmlInput(loaded[0].html);
        setSnapshotSource(`file://${loaded[0].name}`);
      } else {
        setHtmlInput(loaded.map((f) => `<!-- ${f.name} -->\n${f.html}`).join('\n\n'));
        setSnapshotSource(`${loaded.length} saved HTML files`);
      }
      setStatusBanner({
        tone: 'info',
        title: `Loaded ${loaded.length} Snapshot File${loaded.length === 1 ? '' : 's'}`,
        detail: `${totalKb.toFixed(1)} KB ready. Click "Parse HTML Snapshot" to extract leads offline.`,
      });
    } catch {
      setStatusBanner({
        tone: 'error',
        title: 'File Read Error',
        detail: 'Could not read one or more selected HTML files.',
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
      robotsStatus: statusBanner?.robotsStatus,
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
      robotsStatus: statusBanner?.robotsStatus,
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
              companyOrFirm: normalizeWhitespace(editDraft.companyOrFirm),
              contactRole: normalizeWhitespace(editDraft.contactRole),
              fullName: normalizeWhitespace(editDraft.fullName),
              phone: normalizeWhitespace(editDraft.phone),
              practiceAreas: normalizeWhitespace(editDraft.practiceAreas),
              email: normalizeEmail(editDraft.email),
              address: normalizeWhitespace(editDraft.address),
              website: normalizeWhitespace(editDraft.website),
              hoursOrNotes: normalizeWhitespace(editDraft.hoursOrNotes),
              sourceUrl: normalizeWhitespace(editDraft.sourceUrl),
            }
          : lead
      )
    );
    setEditingId(null);
    setEditDraft(null);
  };

  const updatePlacesApiKey = (nextKey: string) => {
    setPlacesApiKey(nextKey);
    if (savePlacesKeyInBrowser) {
      writeStoredPlacesApiKey(nextKey);
    }
  };

  const toggleSavePlacesKeyInBrowser = (save: boolean) => {
    setSavePlacesKeyInBrowser(save);
    if (save) {
      writeStoredPlacesApiKey(placesApiKey);
    } else {
      removeStoredPlacesApiKey();
    }
  };

  const clearPlacesApiKey = () => {
    setPlacesApiKey('');
    removeStoredPlacesApiKey();
  };

  return {
    mode,
    setMode,
    placesApiKey,
    setPlacesApiKey: updatePlacesApiKey,
    savePlacesKeyInBrowser,
    setSavePlacesKeyInBrowser: toggleSavePlacesKeyInBrowser,
    clearPlacesApiKey,
    placesQuery,
    setPlacesQuery,
    placesLocation,
    setPlacesLocation,
    urlInput,
    setUrlInput,
    htmlInput,
    setHtmlInput: (val: string) => {
      setUploadedSnapshots([]);
      setHtmlInput(val);
    },
    snapshotSource,
    setSnapshotSource,
    uploadedFilesCount: uploadedSnapshots.length,
    locale,
    setLocale,
    extractionConfig,
    setExtractionConfig,
    enrichFromWebsite,
    setEnrichFromWebsite,
    isProcessing,
    isDbBusy,
    statusBanner,
    sheetsToast,
    pendingConfirmation,
    updatePendingLimit: (limit: number | null) =>
      setPendingConfirmation((prev) => (prev ? { ...prev, confirmLimit: limit } : null)),
    proceedPendingImport: () => {
      if (pendingConfirmation) void executePendingImport(pendingConfirmation);
    },
    cancelPendingImport: () => setPendingConfirmation(null),
    enrichmentProgress,
    stopEnrichment: () => enrichAbortRef.current?.abort(),
    evaluatedLeads,
    selectedValidLeads,
    exportTargetCount: exportTargetLeads.length,
    duplicatesSkipped,
    selectedIds,
    mergedLeadIds,
    editingId,
    editDraft,
    setEditDraft,
    handleSearchPlaces,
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
        companyOrFirm: lead.companyOrFirm,
        contactRole: lead.contactRole ?? '',
        fullName: lead.fullName,
        phone: lead.phone,
        practiceAreas: lead.practiceAreas ?? '',
        email: lead.email,
        address: lead.address,
        website: lead.website ?? '',
        hoursOrNotes: lead.hoursOrNotes ?? '',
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
    toggleSelectAll: (targetIds?: string[]) => {
      const pool = targetIds
        ? evaluatedLeads.filter((l) => !l.isDuplicate && targetIds.includes(l.id))
        : evaluatedLeads.filter((l) => !l.isDuplicate);
      const allSelected = pool.length > 0 && pool.every((l) => selectedIds.has(l.id));
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (allSelected) {
          for (const l of pool) next.delete(l.id);
        } else {
          for (const l of pool) next.add(l.id);
        }
        return next;
      });
    },
    selectFilteredLeads: (ids: string[]) =>
      setSelectedIds((prev) => new Set([...prev, ...ids])),
    deselectAllLeads: () => setSelectedIds(new Set()),
    clearResults: () => {
      enrichAbortRef.current?.abort();
      setLeads([]);
      setSelectedIds(new Set());
      setDuplicatesSkipped(0);
      setMergedSessionPhoneKeys(new Set());
      setMergedLeadIds(new Set());
      setEditingId(null);
      setEditDraft(null);
      setPendingConfirmation(null);
      setStatusBanner(null);
    },
    switchFromUrlToPlaces: (blockedUrl?: string) => {
      const hint = extractSearchHintFromUrl(blockedUrl || urlInput);
      if (hint.query) setPlacesQuery(hint.query);
      if (hint.location) setPlacesLocation(hint.location);
      setMode('places');
      setStatusBanner({
        tone: 'info',
        title: 'Switched to Live Places Search (API)',
        detail:
          hint.query || hint.location
            ? `Pre-filled "${hint.query || placesQuery}"${hint.location ? ` in "${hint.location}"` : ''} from your URL. Paste a Google Places API Key and click Search Live Leads.`
            : 'Paste a Google Places API Key and click Search Live Leads.',
      });
    },
    switchToSnapshotHtml: () => {
      setMode('snapshot');
      setStatusBanner({
        tone: 'info',
        title: 'Switched to Paste / Upload Saved HTML',
        detail:
          'Press Ctrl+S (Cmd+S on Mac) in your open directory browser tab to save as .html, then upload or paste it below.',
      });
    },
    downloadSelectedExcel: () => {
      void exportSelectedDirectoryLeadsToExcel(
        exportTargetLeads,
        extractionConfig.selectedFields,
        {
          fileName: `${baseFileName}_directory_leads.xlsx`,
        }
      );
    },
    downloadCsv: () =>
      exportDirectoryLeadsToCsv(
        exportTargetLeads,
        extractionConfig.selectedFields,
        `${baseFileName}_directory_leads.csv`
      ),
    downloadCombinedExcel: () => {
      void exportCombinedWorkbookToExcel(activeProfiles, exportTargetLeads, {
        fileName: `${baseFileName}_combined.xlsx`,
        selectedFields: extractionConfig.selectedFields,
      });
    },
  };
}
