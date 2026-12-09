import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ProfileRecord } from '../profileGenerator.ts';
import type { DirectoryLead } from './types.ts';
import { getDirectoryApiBaseUrl } from './apiConfig.ts';
import { TiltCard3D } from '../components/ui/TiltCard3D.tsx';
import { ExtractionConfigPanel } from './ExtractionConfigPanel.tsx';
import { ExportActionBar } from './ExportActionBar.tsx';
import { ImporterSourceControls } from './ImporterSourceControls.tsx';
import { LeadFilterBar, type LeadQuickFilter } from './LeadFilterBar.tsx';
import { LeadPreviewList } from './LeadPreviewList.tsx';
import {
  EnrichmentProgressBar,
  ExtractionProgressBanner,
  ListingConfirmationCard,
} from './ListingConfirmationCard.tsx';
import { StatusBanner } from './StatusBanner.tsx';
import { useDirectoryImporter } from './useDirectoryImporter.ts';

interface DirectoryImporterTabProps {
  activeProfiles: ProfileRecord[];
  outputFileName: string;
  onMergeLeads: (leads: DirectoryLead[]) => number;
}

export const DirectoryImporterTab = ({
  activeProfiles,
  outputFileName,
  onMergeLeads,
}: DirectoryImporterTabProps) => {
  const state = useDirectoryImporter(activeProfiles, outputFileName, onMergeLeads);
  const [workerHealth, setWorkerHealth] = useState<
    'checking' | 'ready' | 'd1-offline' | 'unreachable'
  >('checking');
  const [isRefreshingHealth, setIsRefreshingHealth] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [quickFilter, setQuickFilter] = useState<LeadQuickFilter>('all');
  const healthAbortRef = useRef<AbortController | null>(null);
  const resultsSectionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (state.scrollToResultsSignal === 0) return;
    const timer = window.setTimeout(() => {
      resultsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 100);
    return () => window.clearTimeout(timer);
  }, [state.scrollToResultsSignal]);

  const apiBaseUrl = getDirectoryApiBaseUrl();
  const healthUrl = `${apiBaseUrl}/api/directory-importer/health`;
  const displayHealthUrl =
    apiBaseUrl || (typeof window !== 'undefined' ? `${window.location.origin}${healthUrl}` : healthUrl);

  const pingWorkerHealth = useCallback(async () => {
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;
    setIsRefreshingHealth(true);
    const timer = window.setTimeout(() => controller.abort(), 8000);

    try {
      const res = await fetch(healthUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        setWorkerHealth('unreachable');
        return;
      }
      const data = (await res.json()) as { ok?: boolean; d1Connected?: boolean };
      if (!data?.ok) {
        setWorkerHealth('unreachable');
      } else if (data.d1Connected) {
        setWorkerHealth('ready');
      } else {
        setWorkerHealth('d1-offline');
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError' && controller !== healthAbortRef.current) {
        return;
      }
      setWorkerHealth('unreachable');
    } finally {
      window.clearTimeout(timer);
      if (healthAbortRef.current === controller) {
        setIsRefreshingHealth(false);
      }
    }
  }, [healthUrl]);

  useEffect(() => {
    void pingWorkerHealth();
    return () => {
      healthAbortRef.current?.abort();
    };
  }, [pingWorkerHealth]);

  const leadStats = useMemo(() => {
    let emailCount = 0;
    let phoneCount = 0;
    let websiteCount = 0;
    for (const lead of state.evaluatedLeads) {
      if (lead.email.trim()) emailCount += 1;
      if (lead.phone.trim()) phoneCount += 1;
      if (lead.website?.trim()) websiteCount += 1;
    }
    return { emailCount, phoneCount, websiteCount };
  }, [state.evaluatedLeads]);

  const filteredLeads = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return state.evaluatedLeads.filter((lead) => {
      if (quickFilter === 'email' && !lead.email.trim()) return false;
      if (quickFilter === 'phone' && !lead.phone.trim()) return false;
      if (quickFilter === 'website' && !lead.website?.trim()) return false;
      if (!query) return true;
      const haystack = [
        lead.companyOrFirm,
        lead.fullName,
        lead.contactRole ?? '',
        lead.practiceAreas ?? '',
        lead.email,
        lead.phone,
        lead.address,
        lead.website ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [state.evaluatedLeads, searchQuery, quickFilter]);

  const filteredSelectableIds = useMemo(
    () => filteredLeads.filter((l) => !l.isDuplicate).map((l) => l.id),
    [filteredLeads]
  );

  const workerHealthBadge =
    workerHealth === 'ready' ? (
      <button
        type="button"
        onClick={() => void pingWorkerHealth()}
        disabled={isRefreshingHealth}
        title={`Same-origin API endpoint: ${displayHealthUrl} (click to re-check)`}
        className="inline-flex items-center gap-1.5 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer disabled:opacity-75"
      >
        <span className="w-2 h-2 rounded-full bg-emerald-400" aria-hidden="true" />
        <span>API: Online · D1 Ready</span>
        <RefreshCw size={12} className={isRefreshingHealth ? 'animate-spin' : 'opacity-75'} />
      </button>
    ) : workerHealth === 'd1-offline' ? (
      <button
        type="button"
        onClick={() => void pingWorkerHealth()}
        disabled={isRefreshingHealth}
        title={`Same-origin proxy ready at ${displayHealthUrl}; D1 binding optional (click to re-check)`}
        className="inline-flex items-center gap-1.5 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer disabled:opacity-75"
      >
        <span className="w-2 h-2 rounded-full bg-emerald-400" aria-hidden="true" />
        <span>API: Online · Proxy Ready</span>
        <RefreshCw size={12} className={isRefreshingHealth ? 'animate-spin' : 'opacity-75'} />
      </button>
    ) : workerHealth === 'unreachable' ? (
      <button
        type="button"
        onClick={() => void pingWorkerHealth()}
        disabled={isRefreshingHealth}
        title={`Unreachable API endpoint: ${displayHealthUrl} (click to retry)`}
        className="inline-flex items-center gap-1.5 bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-300 px-3 py-1.5 rounded-lg font-medium transition-colors cursor-pointer disabled:opacity-75"
      >
        <span className="w-2 h-2 rounded-full bg-red-400" aria-hidden="true" />
        <span>API: Unreachable</span>
        <RefreshCw size={12} className={isRefreshingHealth ? 'animate-spin' : 'opacity-75'} />
      </button>
    ) : (
      <button
        type="button"
        onClick={() => void pingWorkerHealth()}
        title={`Checking API endpoint: ${displayHealthUrl}`}
        className="inline-flex items-center gap-1.5 bg-[#0B0F14] hover:border-slate-500 border border-[#2A3138] text-slate-400 px-3 py-1.5 rounded-lg transition-colors cursor-pointer"
      >
        <RefreshCw size={12} className="animate-spin text-slate-400" />
        <span>API: Checking...</span>
      </button>
    );

  return (
    <TiltCard3D className="bg-[#141A21]/95 border border-[#2A3138] rounded-2xl p-4 sm:p-6 md:p-8 space-y-6 shadow-2xl overflow-hidden">
      <ImporterSourceControls
        mode={state.mode}
        urlInput={state.urlInput}
        htmlInput={state.htmlInput}
        snapshotSource={state.snapshotSource}
        uploadedFilesCount={state.uploadedFilesCount}
        uploadedFileNames={state.uploadedFileNames}
        locale={state.locale}
        isProcessing={state.isProcessing}
        isDbBusy={state.isDbBusy}
        hasSelectedFields={state.extractionConfig.selectedFields.length > 0}
        onModeChange={state.setMode}
        onUrlChange={state.setUrlInput}
        onHtmlChange={state.setHtmlInput}
        onSnapshotSourceChange={state.setSnapshotSource}
        onLocaleChange={state.setLocale}
        onUploadHtml={state.handleHtmlFileUpload}
        onDropHtmlFiles={(files) => void state.handleHtmlFileDrop(files)}
        onClearUploadedFiles={state.clearUploadedFiles}
        onFetchUrl={state.handleImportFromUrl}
        onParseSnapshot={state.handleParseSnapshot}
        onLoadSaved={state.handleLoadSavedLeads}
        configPanel={
          <ExtractionConfigPanel
            config={state.extractionConfig}
            enrichFromWebsite={state.enrichFromWebsite}
            onChange={state.setExtractionConfig}
            onToggleEnrich={state.setEnrichFromWebsite}
          />
        }
        workerHealthBadge={workerHealthBadge}
      />

      {state.pendingConfirmation && (
        <ListingConfirmationCard
          summary={state.pendingConfirmation.summary}
          limitValue={state.pendingConfirmation.confirmLimit}
          onChangeLimit={state.updatePendingLimit}
          onProceed={state.proceedPendingImport}
          onCancel={state.cancelPendingImport}
        />
      )}

      {state.enrichmentProgress && (
        <EnrichmentProgressBar
          completed={state.enrichmentProgress.completed}
          total={state.enrichmentProgress.total}
          currentHost={state.enrichmentProgress.currentHost}
          onStop={state.stopEnrichment}
        />
      )}

      <ExtractionProgressBanner progress={state.extractionProgress} />

      <StatusBanner
        banner={state.statusBanner}
        onSwitchToHtml={() => {
          state.switchToSnapshotHtml();
          window.setTimeout(() => {
            const dropzoneEl = document.getElementById('snapshot-dropzone');
            const textareaEl =
              document.getElementById('snapshot-html-textarea') ??
              document.getElementById('snapshot-source-input');
            const targetEl = dropzoneEl ?? textareaEl;
            if (targetEl) {
              targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            if (textareaEl) {
              textareaEl.focus();
            }
          }, 120);
        }}
      />

      {state.evaluatedLeads.length > 0 && (
        <div
          ref={resultsSectionRef}
          id="directory-results-section"
          className="space-y-4 pt-3 border-t border-[#2A3138] scroll-mt-4"
        >
          <LeadFilterBar
            totalLeads={state.evaluatedLeads.length}
            selectedCount={state.selectedValidLeads.length}
            emailCount={leadStats.emailCount}
            phoneCount={leadStats.phoneCount}
            websiteCount={leadStats.websiteCount}
            duplicatesSkipped={state.duplicatesSkipped}
            filteredCount={filteredLeads.length}
            filteredSelectableCount={filteredSelectableIds.length}
            searchQuery={searchQuery}
            quickFilter={quickFilter}
            onSearchChange={setSearchQuery}
            onQuickFilterChange={setQuickFilter}
            onSelectAllFiltered={() => state.selectFilteredLeads(filteredSelectableIds)}
            onDeselectAll={state.deselectAllLeads}
            onClearResults={() => {
              state.clearResults();
              setSearchQuery('');
              setQuickFilter('all');
            }}
          />

          <ExportActionBar
            hasSelectedFields={state.extractionConfig.selectedFields.length > 0}
            exportCount={state.exportTargetCount}
            exportFileName={state.exportFileName}
            onExportFileNameChange={state.setExportFileName}
            isDbBusy={state.isDbBusy}
            sheetsToast={state.sheetsToast}
            onDownloadExcel={state.downloadSelectedExcel}
            onOpenGoogleSheets={state.handleOpenGoogleSheets}
            onDownloadCsv={state.downloadCsv}
            onExportCombined={state.downloadCombinedExcel}
            onMergeActive={state.handleMergeClick}
            onSaveToD1={state.handleSaveToD1}
            onLoadSaved={state.handleLoadSavedLeads}
          />

          <LeadPreviewList
            leads={filteredLeads}
            selectedIds={state.selectedIds}
            selectedFields={state.extractionConfig.selectedFields}
            mergedLeadIds={state.mergedLeadIds}
            editingId={state.editingId}
            editDraft={state.editDraft}
            onToggleSelect={state.toggleSelectRow}
            onToggleSelectAll={() =>
              state.toggleSelectAll(filteredLeads.map((l) => l.id))
            }
            onStartEdit={state.startEditRow}
            onSaveEdit={state.saveEditRow}
            onCancelEdit={state.cancelEditRow}
            onChangeDraft={state.setEditDraft}
            onDelete={state.handleDeleteRow}
          />
        </div>
      )}
    </TiltCard3D>
  );
};
