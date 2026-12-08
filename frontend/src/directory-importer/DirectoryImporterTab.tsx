import { useEffect, useState } from 'react';
import type { ProfileRecord } from '../profileGenerator.ts';
import type { DirectoryLead } from './types.ts';
import { getDirectoryApiBaseUrl } from './apiConfig.ts';
import { TiltCard3D } from '../components/ui/TiltCard3D.tsx';
import { ExtractionConfigPanel } from './ExtractionConfigPanel.tsx';
import { ExportActionBar } from './ExportActionBar.tsx';
import { ImporterSourceControls } from './ImporterSourceControls.tsx';
import { LeadPreviewList } from './LeadPreviewList.tsx';
import {
  EnrichmentProgressBar,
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

  const apiBaseUrl = getDirectoryApiBaseUrl();
  const healthUrl = `${apiBaseUrl}/api/directory-importer/health`;
  const displayHealthUrl =
    apiBaseUrl || (typeof window !== 'undefined' ? `${window.location.origin}${healthUrl}` : healthUrl);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 8000);

    fetch(healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          if (active) setWorkerHealth('unreachable');
          return;
        }
        const data = (await res.json()) as { ok?: boolean; d1Connected?: boolean };
        if (!active) return;
        if (!data?.ok) {
          setWorkerHealth('unreachable');
        } else if (data.d1Connected) {
          setWorkerHealth('ready');
        } else {
          setWorkerHealth('d1-offline');
        }
      })
      .catch(() => {
        if (active) setWorkerHealth('unreachable');
      })
      .finally(() => {
        window.clearTimeout(timer);
      });

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [healthUrl]);

  const workerHealthBadge =
    workerHealth === 'ready' ? (
      <span
        title={`Worker endpoint: ${displayHealthUrl}`}
        className="inline-flex items-center gap-1.5 bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 px-3 py-1.5 rounded-lg font-medium"
      >
        <span className="w-2 h-2 rounded-full bg-emerald-400" aria-hidden="true" />
        Worker: Online · D1 Ready
      </span>
    ) : workerHealth === 'd1-offline' ? (
      <span
        title={`Worker endpoint reachable (${displayHealthUrl}), but D1 binding is offline`}
        className="inline-flex items-center gap-1.5 bg-amber-500/10 border border-amber-500/30 text-amber-300 px-3 py-1.5 rounded-lg font-medium"
      >
        <span className="w-2 h-2 rounded-full bg-amber-400" aria-hidden="true" />
        Worker: Online · D1 Offline
      </span>
    ) : workerHealth === 'unreachable' ? (
      <span
        title={`Unreachable Worker endpoint: ${displayHealthUrl}`}
        className="inline-flex items-center gap-1.5 bg-red-500/10 border border-red-500/30 text-red-300 px-3 py-1.5 rounded-lg font-medium"
      >
        <span className="w-2 h-2 rounded-full bg-red-400" aria-hidden="true" />
        Worker: Unreachable
      </span>
    ) : (
      <span
        title={`Checking Worker endpoint: ${displayHealthUrl}`}
        className="inline-flex items-center gap-1.5 bg-[#0B0F14] border border-[#2A3138] text-slate-400 px-3 py-1.5 rounded-lg"
      >
        <span className="w-2 h-2 rounded-full bg-slate-500 animate-pulse" aria-hidden="true" />
        Worker: Checking...
      </span>
    );

  return (
    <TiltCard3D className="bg-[#141A21]/95 border border-[#2A3138] rounded-2xl p-4 sm:p-6 md:p-8 space-y-6 shadow-2xl overflow-hidden">
      <ImporterSourceControls
        mode={state.mode}
        placesApiKey={state.placesApiKey}
        savePlacesKeyInBrowser={state.savePlacesKeyInBrowser}
        placesQuery={state.placesQuery}
        placesLocation={state.placesLocation}
        urlInput={state.urlInput}
        htmlInput={state.htmlInput}
        snapshotSource={state.snapshotSource}
        uploadedFilesCount={state.uploadedFilesCount}
        locale={state.locale}
        isProcessing={state.isProcessing}
        isDbBusy={state.isDbBusy}
        hasSelectedFields={state.extractionConfig.selectedFields.length > 0}
        onModeChange={state.setMode}
        onPlacesApiKeyChange={state.setPlacesApiKey}
        onToggleSavePlacesKey={state.setSavePlacesKeyInBrowser}
        onClearPlacesKey={state.clearPlacesApiKey}
        onPlacesQueryChange={state.setPlacesQuery}
        onPlacesLocationChange={state.setPlacesLocation}
        onUrlChange={state.setUrlInput}
        onHtmlChange={state.setHtmlInput}
        onSnapshotSourceChange={state.setSnapshotSource}
        onLocaleChange={state.setLocale}
        onUploadHtml={state.handleHtmlFileUpload}
        onSearchPlaces={state.handleSearchPlaces}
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

      <StatusBanner banner={state.statusBanner} />

      {state.evaluatedLeads.length > 0 && (
        <div className="space-y-4 pt-3 border-t border-[#2A3138]">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-bold text-white text-sm">
              Preview ({state.evaluatedLeads.length} lead
              {state.evaluatedLeads.length === 1 ? '' : 's'})
            </span>
            <span className="px-2.5 py-1 rounded-md bg-[#0B0F14] border border-[#2A3138] text-slate-300">
              Selected:{' '}
              <strong className="text-[#00ff9d]">
                {state.selectedValidLeads.length}
              </strong>
            </span>
            {state.duplicatesSkipped > 0 && (
              <span className="px-2.5 py-1 rounded-md bg-amber-500/10 border border-amber-500/25 text-amber-300 font-semibold">
                {state.duplicatesSkipped} duplicate
                {state.duplicatesSkipped === 1 ? '' : 's'} skipped
              </span>
            )}
          </div>

          <ExportActionBar
            hasSelectedFields={state.extractionConfig.selectedFields.length > 0}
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
            leads={state.evaluatedLeads}
            selectedIds={state.selectedIds}
            selectedFields={state.extractionConfig.selectedFields}
            mergedLeadIds={state.mergedLeadIds}
            editingId={state.editingId}
            editDraft={state.editDraft}
            onToggleSelect={state.toggleSelectRow}
            onToggleSelectAll={state.toggleSelectAll}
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
