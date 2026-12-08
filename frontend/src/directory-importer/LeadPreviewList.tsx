import { Check, Pencil, Trash2, X } from 'lucide-react';
import type { DirectoryLead, ExtractableField } from './types.ts';
import {
  DIRECTORY_FIELD_ORDER,
  MISSING_FIELD_PLACEHOLDER,
} from './excelBridge.ts';
import { LeadStatusBadge } from './LeadStatusBadge.tsx';
import { LeadMobileCards } from './LeadMobileCards.tsx';

export interface LeadEditDraft {
  companyOrFirm: string;
  contactRole: string;
  fullName: string;
  phone: string;
  practiceAreas: string;
  email: string;
  address: string;
  website: string;
  hoursOrNotes: string;
  sourceUrl: string;
}

interface LeadPreviewListProps {
  leads: DirectoryLead[];
  selectedIds: Set<string>;
  selectedFields: ExtractableField[];
  mergedLeadIds: Set<string>;
  editingId: string | null;
  editDraft: LeadEditDraft | null;
  onToggleSelect: (id: string) => void;
  onToggleSelectAll: () => void;
  onStartEdit: (lead: DirectoryLead) => void;
  onSaveEdit: (id: string) => void;
  onCancelEdit: () => void;
  onChangeDraft: (next: LeadEditDraft) => void;
  onDelete: (id: string) => void;
}

export const LeadPreviewList = ({
  leads,
  selectedIds,
  selectedFields,
  mergedLeadIds,
  editingId,
  editDraft,
  onToggleSelect,
  onToggleSelectAll,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onChangeDraft,
  onDelete,
}: LeadPreviewListProps) => {
  const visibleFields = DIRECTORY_FIELD_ORDER.filter((d) =>
    selectedFields.includes(d.key)
  );
  const activeFields =
    visibleFields.length > 0 ? visibleFields : DIRECTORY_FIELD_ORDER;

  const allValidSelected =
    leads.length > 0 &&
    leads.every((l) => l.isDuplicate || selectedIds.has(l.id));

  const renderInputForField = (fieldKey: ExtractableField, label: string) => {
    if (!editDraft) return null;
    return (
      <input
        type={fieldKey === 'email' ? 'email' : 'text'}
        value={editDraft[fieldKey]}
        onChange={(e) =>
          onChangeDraft({ ...editDraft, [fieldKey]: e.target.value })
        }
        aria-label={`Edit ${label}`}
        className="w-full bg-[#141A21] border border-[#2A3138] rounded-lg px-2.5 py-2 text-base sm:text-xs text-white focus:border-[#00ff9d] focus:outline-none"
      />
    );
  };

  return (
    <>
      <div
        className="hidden md:block overflow-x-auto rounded-xl border border-[#2A3138] bg-[#0B0F14] shadow-inner"
        style={{ WebkitOverflowScrolling: 'touch' }}
      >
        <table className="w-full text-left text-xs sm:text-sm border-collapse">
          <thead>
            <tr className="bg-[#141A21] border-b border-[#2A3138] text-slate-400 font-semibold text-xs uppercase tracking-wider">
              <th className="py-3.5 px-3 w-10 text-center">
                <input
                  type="checkbox"
                  aria-label="Select all valid leads"
                  checked={allValidSelected}
                  onChange={onToggleSelectAll}
                  className="h-4 w-4 accent-[#00ff9d] cursor-pointer"
                />
              </th>
              {activeFields.map((field) => (
                <th key={field.key} className="py-3.5 px-4 min-w-[140px]">
                  {field.label}
                </th>
              ))}
              <th className="py-3.5 px-4 text-center min-w-[120px]">Status</th>
              <th className="py-3.5 px-4 text-right min-w-[100px]">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#2A3138]/60 text-slate-200">
            {leads.length === 0 ? (
              <tr>
                <td
                  colSpan={activeFields.length + 3}
                  className="py-8 px-4 text-center text-xs sm:text-sm text-slate-400"
                >
                  No extracted leads match your current search or filter.
                </td>
              </tr>
            ) : (
              leads.map((lead) => {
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
                      onChange={() => onToggleSelect(lead.id)}
                      className="h-4 w-4 accent-[#00ff9d] cursor-pointer disabled:opacity-40"
                    />
                  </td>

                  {activeFields.map((field) => {
                    const value = lead[field.key] ?? '';
                    return (
                      <td
                        key={field.key}
                        className={`py-3 px-4 ${
                          field.key === 'companyOrFirm' || field.key === 'fullName'
                            ? 'font-semibold text-white'
                            : field.key === 'phone'
                            ? 'font-mono text-xs whitespace-nowrap'
                            : field.key === 'email' || field.key === 'website' || field.key === 'sourceUrl'
                            ? 'text-xs text-slate-300 break-all'
                            : 'text-xs text-slate-300'
                        }`}
                      >
                        {isEditing
                          ? renderInputForField(field.key, field.label)
                          : value || (
                              <span className="text-slate-500 font-mono">
                                {MISSING_FIELD_PLACEHOLDER}
                              </span>
                            )}
                      </td>
                    );
                  })}

                  <td className="py-3 px-4 text-center whitespace-nowrap">
                    <LeadStatusBadge lead={lead} isMerged={isMerged} />
                  </td>

                  <td className="py-3 px-4 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1.5">
                      {isEditing ? (
                        <>
                          <button
                            type="button"
                            onClick={() => onSaveEdit(lead.id)}
                            aria-label="Save row edits"
                            className="p-2 rounded-lg bg-[#00ff9d]/15 text-[#00ff9d] hover:bg-[#00ff9d]/25 transition-colors"
                          >
                            <Check size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={onCancelEdit}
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
                            onClick={() => onStartEdit(lead)}
                            aria-label={`Edit ${lead.fullName || lead.companyOrFirm}`}
                            className="p-2 rounded-lg bg-[#141A21] border border-[#2A3138] text-slate-300 hover:text-[#00ff9d] hover:border-[#00ff9d]/50 transition-colors"
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => onDelete(lead.id)}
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
            })
            )}
          </tbody>
        </table>
      </div>

      <LeadMobileCards
        leads={leads}
        activeFields={activeFields}
        selectedIds={selectedIds}
        allValidSelected={allValidSelected}
        mergedLeadIds={mergedLeadIds}
        editingId={editingId}
        editDraft={editDraft}
        onToggleSelect={onToggleSelect}
        onToggleSelectAll={onToggleSelectAll}
        onStartEdit={onStartEdit}
        onSaveEdit={onSaveEdit}
        onCancelEdit={onCancelEdit}
        onDelete={onDelete}
        renderInput={renderInputForField}
      />
    </>
  );
};
