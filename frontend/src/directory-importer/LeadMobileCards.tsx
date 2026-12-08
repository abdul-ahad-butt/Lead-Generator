import { Check, Pencil, Trash2, X } from 'lucide-react';
import type { DirectoryLead, ExtractableField } from './types.ts';
import { MISSING_FIELD_PLACEHOLDER, type DirectoryFieldDescriptor } from './excelBridge.ts';
import type { LeadEditDraft } from './LeadPreviewList.tsx';
import { LeadStatusBadge } from './LeadStatusBadge.tsx';

interface LeadMobileCardsProps {
  leads: DirectoryLead[];
  activeFields: DirectoryFieldDescriptor[];
  selectedIds: Set<string>;
  allValidSelected: boolean;
  mergedLeadIds: Set<string>;
  editingId: string | null;
  editDraft: LeadEditDraft | null;
  onToggleSelect: (id: string) => void;
  onToggleSelectAll: () => void;
  onStartEdit: (lead: DirectoryLead) => void;
  onSaveEdit: (id: string) => void;
  onCancelEdit: () => void;
  onDelete: (id: string) => void;
  renderInput: (fieldKey: ExtractableField, label: string) => React.ReactNode;
}

export const LeadMobileCards = ({
  leads,
  activeFields,
  selectedIds,
  allValidSelected,
  mergedLeadIds,
  editingId,
  editDraft,
  onToggleSelect,
  onToggleSelectAll,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onDelete,
  renderInput,
}: LeadMobileCardsProps) => {
  return (
    <div className="md:hidden space-y-3">
      <div className="flex items-center justify-between px-1">
        <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-300">
          <input
            type="checkbox"
            aria-label="Select all valid leads mobile"
            checked={allValidSelected}
            onChange={onToggleSelectAll}
            className="h-4 w-4 accent-[#00ff9d]"
          />
          Select all valid leads
        </label>
      </div>

      {leads.length === 0 ? (
        <div className="rounded-xl border border-[#2A3138] bg-[#0B0F14] p-6 text-center text-xs text-slate-400">
          No extracted leads match your current search or filter.
        </div>
      ) : (
        leads.map((lead) => {
        const isEditing = editingId === lead.id && editDraft !== null;
        const isMerged = mergedLeadIds.has(lead.id);

        return (
          <div
            key={lead.id}
            className="rounded-xl border border-[#2A3138] bg-[#0B0F14] p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-2 border-b border-[#2A3138]/70 pb-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <input
                  type="checkbox"
                  aria-label={`Select ${lead.fullName || lead.companyOrFirm}`}
                  checked={selectedIds.has(lead.id)}
                  disabled={lead.isDuplicate}
                  onChange={() => onToggleSelect(lead.id)}
                  className="h-4 w-4 accent-[#00ff9d] shrink-0"
                />
                <span className="font-bold text-sm text-white truncate">
                  {lead.companyOrFirm || lead.fullName || 'Lead'}
                </span>
              </div>
              <LeadStatusBadge lead={lead} isMerged={isMerged} />
            </div>

            <div className="space-y-2">
              {activeFields.map((field) => (
                <div key={field.key} className="space-y-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 block">
                    {field.label}
                  </span>
                  {isEditing ? (
                    renderInput(field.key, field.label)
                  ) : (
                    <p
                      className={`text-sm break-words ${
                        field.key === 'phone' ? 'font-mono text-[#00ff9d]' : 'text-slate-200'
                      }`}
                    >
                      {lead[field.key] || (
                        <span className="text-slate-500 font-mono">{MISSING_FIELD_PLACEHOLDER}</span>
                      )}
                    </p>
                  )}
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#2A3138]/60">
              {isEditing ? (
                <>
                  <button
                    type="button"
                    onClick={() => onSaveEdit(lead.id)}
                    className="min-h-[44px] px-4 py-2 rounded-lg bg-[#00ff9d]/15 text-[#00ff9d] text-xs font-bold flex items-center gap-1.5"
                  >
                    <Check size={14} /> Save
                  </button>
                  <button
                    type="button"
                    onClick={onCancelEdit}
                    className="min-h-[44px] px-4 py-2 rounded-lg bg-slate-700/40 text-slate-300 text-xs font-bold flex items-center gap-1.5"
                  >
                    <X size={14} /> Cancel
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => onStartEdit(lead)}
                    className="min-h-[44px] px-4 py-2 rounded-lg bg-[#141A21] border border-[#2A3138] text-slate-200 text-xs font-bold flex items-center gap-1.5"
                  >
                    <Pencil size={14} /> Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => onDelete(lead.id)}
                    className="min-h-[44px] px-4 py-2 rounded-lg bg-[#141A21] border border-[#2A3138] text-rose-400 text-xs font-bold flex items-center gap-1.5"
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })
      )}
    </div>
  );
};
