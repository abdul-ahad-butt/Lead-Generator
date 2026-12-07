import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import type { DirectoryLead } from './types.ts';

export const LeadStatusBadge = ({
  lead,
  isMerged,
}: {
  lead: DirectoryLead;
  isMerged: boolean;
}) => {
  if (lead.isDuplicate) {
    return (
      <span
        title={lead.duplicateReason}
        className="inline-flex items-center bg-rose-500/10 text-rose-400 border border-rose-500/25 rounded-md px-2 py-0.5 text-[11px] uppercase font-bold"
      >
        <XCircle size={12} className="mr-1" /> Duplicate
      </span>
    );
  }
  if (lead.missingRequiredFields && lead.missingRequiredFields.length > 0) {
    return (
      <span
        title={`Missing required: ${lead.missingRequiredFields.join(', ')}`}
        className="inline-flex items-center bg-amber-500/10 text-amber-300 border border-amber-500/25 rounded-md px-2 py-0.5 text-[11px] uppercase font-bold"
      >
        <AlertTriangle size={12} className="mr-1" /> Incomplete
      </span>
    );
  }
  if (lead.isValid) {
    return (
      <span className="inline-flex items-center bg-[#00ff9d]/10 text-[#00ff9d] border border-[#00ff9d]/25 rounded-md px-2 py-0.5 text-[11px] uppercase font-bold">
        <CheckCircle2 size={12} className="mr-1" />{' '}
        {isMerged ? `Merged (${lead.locale})` : `Valid (${lead.locale})`}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center bg-amber-500/10 text-amber-300 border border-amber-500/25 rounded-md px-2 py-0.5 text-[11px] uppercase font-bold">
      <AlertTriangle size={12} className="mr-1" /> Review
    </span>
  );
};
