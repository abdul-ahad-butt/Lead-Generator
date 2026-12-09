import type * as XLSXTypes from 'xlsx';
import { exportProfilesToExcel, type ExportOptions } from '../excelExporter.ts';
import type { ProfileRecord } from '../profileGenerator.ts';
import type { DirectoryLead, ExtractableField } from './types.ts';
import { getProfilePhoneKeys, normalizeWhitespace } from './deduplicator.ts';

type XlsxNamespace = typeof XLSXTypes;

async function loadXlsx(): Promise<XlsxNamespace> {
  const mod = (await import('xlsx')) as XlsxNamespace & { default?: XlsxNamespace };
  return mod.utils ? mod : (mod.default ?? mod);
}

export interface CombinedExportOptions {
  fileName?: string;
  profilesSheetName?: string;
  directorySheetName?: string;
  appendDirectoryToProfilesSheet?: boolean;
  selectedFields?: ExtractableField[];
}

export interface SelectedExcelExportOptions {
  fileName?: string;
  sheetName?: string;
}

export interface DirectoryFieldDescriptor {
  key: ExtractableField;
  label: string;
}

export const DIRECTORY_FIELD_ORDER: DirectoryFieldDescriptor[] = [
  { key: 'companyOrFirm', label: 'Company / Law Firm Name' },
  { key: 'contactRole', label: 'Role / Title' },
  { key: 'fullName', label: 'Contact Name' },
  { key: 'phone', label: 'Phone Number' },
  { key: 'practiceAreas', label: 'Practice Areas / What They Do' },
  { key: 'email', label: 'Email Address' },
  { key: 'address', label: 'Physical Address' },
  { key: 'website', label: 'Website URL' },
  { key: 'hoursOrNotes', label: 'Hours / Notes' },
  { key: 'sourceUrl', label: 'Source URL' },
];

type FreezeExtendedWorksheet = XLSXTypes.WorkSheet & {
  '!freeze'?: { xSplit: number; ySplit: number };
  '!views'?: Array<{ state: string; xSplit: number; ySplit: number }>;
};

const US_STATE_ZIP_PARSE_REGEX = /\b([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\b/;

function splitName(
  fullName: string,
  companyOrFirm: string
): {
  firstName: string;
  lastName: string;
} {
  const cleanName = normalizeWhitespace(fullName);
  if (!cleanName) {
    return {
      firstName: normalizeWhitespace(companyOrFirm) || 'Directory',
      lastName: companyOrFirm ? '(Firm)' : 'Lead',
    };
  }
  const parts = cleanName.split(' ');
  if (parts.length === 1) {
    return { firstName: parts[0], lastName: '' };
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
}

function parseAddressParts(
  address: string,
  locale: DirectoryLead['locale']
): {
  streetAddress: string;
  city: string;
  state: string;
  zipCode: string;
} {
  const clean = normalizeWhitespace(address);
  if (!clean) {
    return { streetAddress: '', city: '', state: locale, zipCode: '' };
  }

  const segments = clean
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (locale === 'US') {
    const stateZipMatch = US_STATE_ZIP_PARSE_REGEX.exec(clean);
    const state = stateZipMatch ? stateZipMatch[1] : 'US';
    const zipCode = stateZipMatch ? stateZipMatch[2] : '';

    if (segments.length >= 3) {
      return {
        streetAddress: segments.slice(0, -2).join(', '),
        city: segments[segments.length - 2],
        state,
        zipCode,
      };
    }
    if (segments.length === 2) {
      return {
        streetAddress: segments[0],
        city: segments[1].replace(US_STATE_ZIP_PARSE_REGEX, '').trim(),
        state,
        zipCode,
      };
    }
    return { streetAddress: clean, city: '', state, zipCode };
  }

  const ukMatch = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i.exec(clean);
  const esMatch = /\b((?:0[1-9]|[1-4]\d|5[0-2])\d{3})\b/.exec(clean);
  const postal = locale === 'UK' ? (ukMatch?.[1].toUpperCase() ?? '') : (esMatch?.[1] ?? '');

  if (segments.length >= 2) {
    return {
      streetAddress: segments[0],
      city: segments[1].replace(postal, '').trim(),
      state: locale,
      zipCode: postal,
    };
  }

  return {
    streetAddress: clean,
    city: '',
    state: locale,
    zipCode: postal,
  };
}

export function directoryLeadToProfileRecord(lead: DirectoryLead): ProfileRecord {
  const { firstName, lastName } = splitName(lead.fullName, lead.companyOrFirm);
  const digitsOnly = lead.phone.replace(/\D/g, '');
  const rawPhone =
    lead.locale === 'US' && digitsOnly.length === 11 && digitsOnly.startsWith('1')
      ? digitsOnly.slice(1)
      : digitsOnly;
  const addrParts = parseAddressParts(lead.address, lead.locale);

  return {
    rawPhone,
    formattedPhone: lead.phone,
    phoneValid: Boolean(rawPhone.length >= 9),
    firstName,
    lastName,
    streetAddress: addrParts.streetAddress,
    city: addrParts.city,
    state: addrParts.state,
    zipCode: addrParts.zipCode,
    addressValid: Boolean(lead.address.trim()),
  };
}

export function mergeDirectoryLeadsIntoProfiles(
  existingProfiles: ProfileRecord[],
  selectedDirectoryLeads: DirectoryLead[]
): { merged: ProfileRecord[]; addedCount: number } {
  const seenPhones = new Set<string>();
  for (const profile of existingProfiles) {
    for (const key of getProfilePhoneKeys(profile)) {
      seenPhones.add(key);
    }
  }

  const newProfiles: ProfileRecord[] = [];
  for (const lead of selectedDirectoryLeads) {
    if (lead.isDuplicate) continue;
    const candidateProfile = directoryLeadToProfileRecord(lead);
    const candidateKeys = getProfilePhoneKeys(candidateProfile);
    if (candidateKeys.some((key) => seenPhones.has(key))) continue;
    for (const key of candidateKeys) seenPhones.add(key);
    newProfiles.push(candidateProfile);
  }

  return {
    merged: [...existingProfiles, ...newProfiles],
    addedCount: newProfiles.length,
  };
}

export const MISSING_FIELD_PLACEHOLDER = '-----';

function formatExportCellValue(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
  return trimmed.length > 0 ? trimmed : MISSING_FIELD_PLACEHOLDER;
}

function resolveSelectedDescriptors(
  selectedFields?: ExtractableField[]
): DirectoryFieldDescriptor[] {
  if (!selectedFields || selectedFields.length === 0) {
    return DIRECTORY_FIELD_ORDER;
  }
  const activeSet = new Set(selectedFields);
  const ordered = DIRECTORY_FIELD_ORDER.filter((desc) => activeSet.has(desc.key));
  return ordered.length > 0 ? ordered : DIRECTORY_FIELD_ORDER;
}

function buildTextCellSheet(
  XLSX: XlsxNamespace,
  headers: string[],
  dataRows: string[][],
  clampWidths: boolean
): FreezeExtendedWorksheet {
  const aoa: string[][] = [headers, ...dataRows];
  const worksheet = XLSX.utils.aoa_to_sheet(aoa) as FreezeExtendedWorksheet;

  for (let r = 0; r < aoa.length; r++) {
    for (let c = 0; c < headers.length; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const rawVal = aoa[r]?.[c] ?? '';
      worksheet[addr] = {
        v: String(rawVal),
        t: 's',
        z: '@',
      };
    }
  }

  worksheet['!cols'] = headers.map((header, colIdx) => {
    const maxLen = Math.max(
      header.length,
      ...dataRows.map((row) => (row[colIdx] ? String(row[colIdx]).length : 0))
    );
    const padded = maxLen + 4;
    return {
      wch: clampWidths ? Math.max(14, Math.min(48, padded)) : Math.min(padded, 65),
    };
  });

  if (worksheet['!ref']) {
    worksheet['!autofilter'] = { ref: worksheet['!ref'] };
  }
  worksheet['!freeze'] = { xSplit: 0, ySplit: 1 };
  worksheet['!views'] = [{ state: 'frozen', xSplit: 0, ySplit: 1 }];

  return worksheet;
}

function autoFitColumns(rows: Record<string, string>[]): XLSXTypes.ColInfo[] {
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]);
  return headers.map((header) => {
    const maxLen = Math.max(
      header.length,
      ...rows.map((row) => (row[header] ? String(row[header]).length : 0))
    );
    return { wch: Math.max(14, Math.min(maxLen + 4, 48)) };
  });
}

function mapProfilesToExistingSchema(records: ProfileRecord[]): Record<string, string>[] {
  return records.map((record) => ({
    'Phone Number (Raw)': record.rawPhone,
    'Phone Number (Formatted)': record.formattedPhone,
    'Phone Valid': record.phoneValid ? '✓ Valid' : '✗ Invalid',
    'First Name': record.firstName,
    'Last Name': record.lastName,
    'Street Address': record.streetAddress,
    'City': record.city,
    'State': record.state,
    'ZIP Code': record.zipCode,
    'Address Valid': record.addressValid ? '✓ Valid' : '✗ Invalid',
  }));
}

/**
 * Unchanged pass-through wrapper to the existing US profile Excel exporter.
 */
export function exportExistingProfilesUnchanged(
  records: ProfileRecord[],
  options: ExportOptions = {}
): void {
  exportProfilesToExcel(records, options);
}

/**
 * Builds an Excel workbook containing only selected directory lead fields with Google Sheets-safe text cells.
 */
export async function buildSelectedDirectoryWorkbook(
  directoryLeads: DirectoryLead[],
  selectedFields: ExtractableField[],
  options: SelectedExcelExportOptions = {}
): Promise<XLSXTypes.WorkBook> {
  const XLSX = await loadXlsx();
  const { sheetName = 'Directory Leads' } = options;
  const descriptors = resolveSelectedDescriptors(selectedFields);
  const headers = descriptors.map((d) => d.label);
  const rows = directoryLeads.map((lead) =>
    descriptors.map((d) => formatExportCellValue(lead[d.key]))
  );

  const worksheet = buildTextCellSheet(XLSX, headers, rows, true);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
  return workbook;
}

/**
 * Sanitize a user-supplied export filename and enforce the requested file extension.
 */
export function sanitizeExportFileName(
  rawName: string | undefined | null,
  extension: 'xlsx' | 'csv',
  fallbackBase: string = 'directory-leads'
): string {
  const withoutExt = (rawName ?? '')
    .trim()
    .replace(/\.(xlsx|csv)$/i, '')
    .trim();

  let sanitized = '';
  for (let i = 0; i < withoutExt.length; i++) {
    const ch = withoutExt[i];
    const code = withoutExt.charCodeAt(i);
    if (code < 32 || '<>:"/\\|?*'.includes(ch)) {
      sanitized += '-';
    } else {
      sanitized += ch;
    }
  }

  const normalized = sanitized
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
    .slice(0, 120)
    .replace(/[.\-\s]+$/g, '');

  const base = normalized.length > 0 ? normalized : fallbackBase;
  return `${base}.${extension}`;
}

export async function exportSelectedDirectoryLeadsToExcel(
  directoryLeads: DirectoryLead[],
  selectedFields: ExtractableField[],
  options: SelectedExcelExportOptions = {}
): Promise<void> {
  if (directoryLeads.length === 0) return;
  const XLSX = await loadXlsx();
  const workbook = await buildSelectedDirectoryWorkbook(directoryLeads, selectedFields, options);
  const safeFileName = sanitizeExportFileName(options.fileName, 'xlsx', 'directory_leads');
  XLSX.writeFile(workbook, safeFileName);
}

function escapeCsvValue(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Generates RFC-4180 CSV with UTF-8 BOM for Google Sheets and Excel compatibility.
 */
export function buildDirectoryLeadsCsv(
  directoryLeads: DirectoryLead[],
  selectedFields: ExtractableField[]
): string {
  const descriptors = resolveSelectedDescriptors(selectedFields);
  const headerLine = descriptors.map((d) => escapeCsvValue(d.label)).join(',');
  const bodyLines = directoryLeads.map((lead) =>
    descriptors.map((d) => escapeCsvValue(formatExportCellValue(lead[d.key]))).join(',')
  );
  return `\uFEFF${[headerLine, ...bodyLines].join('\r\n')}`;
}

export function exportDirectoryLeadsToCsv(
  directoryLeads: DirectoryLead[],
  selectedFields: ExtractableField[],
  fileName: string = 'directory_leads.csv'
): void {
  if (directoryLeads.length === 0 || typeof document === 'undefined') return;
  const csvContent = buildDirectoryLeadsCsv(directoryLeads, selectedFields);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const safeFileName = sanitizeExportFileName(fileName, 'csv', 'directory_leads');
  link.href = url;
  link.setAttribute('download', safeFileName);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Generates clean TSV with headers for instant pasting into Google Sheets.
 */
export function buildDirectoryLeadsTsv(
  directoryLeads: DirectoryLead[],
  selectedFields: ExtractableField[]
): string {
  const descriptors = resolveSelectedDescriptors(selectedFields);
  const sanitizeTsvCell = (val: string) => val.replace(/[\t\r\n]+/g, ' ').trim();
  const headerLine = descriptors.map((d) => sanitizeTsvCell(d.label)).join('\t');
  const dataLines = directoryLeads.map((lead) =>
    descriptors.map((d) => sanitizeTsvCell(formatExportCellValue(lead[d.key]))).join('\t')
  );
  return [headerLine, ...dataLines].join('\n');
}

export async function copyLeadsForGoogleSheets(
  directoryLeads: DirectoryLead[],
  selectedFields: ExtractableField[]
): Promise<{ copiedCount: number; tsv: string; openedWindow: boolean }> {
  const tsv = buildDirectoryLeadsTsv(directoryLeads, selectedFields);

  let copied = false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(tsv);
      copied = true;
    } catch {
      copied = false;
    }
  }

  if (!copied && typeof document !== 'undefined') {
    const textarea = document.createElement('textarea');
    textarea.value = tsv;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    try {
      document.execCommand('copy');
    } finally {
      document.body.removeChild(textarea);
    }
  }

  let openedWindow = false;
  if (typeof window !== 'undefined') {
    const win = window.open('https://sheets.new', '_blank', 'noopener,noreferrer');
    openedWindow = win !== null;
  }

  return {
    copiedCount: directoryLeads.length,
    tsv,
    openedWindow,
  };
}

/**
 * Builds an Excel workbook combining existing generated US profiles and/or imported directory leads.
 */
export async function buildCombinedWorkbook(
  profiles: ProfileRecord[],
  directoryLeads: DirectoryLead[],
  options: CombinedExportOptions = {}
): Promise<XLSXTypes.WorkBook> {
  const XLSX = await loadXlsx();
  const {
    profilesSheetName = 'Profiles',
    directorySheetName = 'Directory Leads',
    appendDirectoryToProfilesSheet = false,
    selectedFields,
  } = options;

  const workbook = XLSX.utils.book_new();

  const combinedProfileRecords = appendDirectoryToProfilesSheet
    ? mergeDirectoryLeadsIntoProfiles(profiles, directoryLeads).merged
    : profiles;

  if (combinedProfileRecords.length > 0) {
    const profileRows = mapProfilesToExistingSchema(combinedProfileRecords);
    const profilesSheet = XLSX.utils.json_to_sheet(profileRows);
    profilesSheet['!cols'] = autoFitColumns(profileRows);
    XLSX.utils.book_append_sheet(workbook, profilesSheet, profilesSheetName);
  }

  if (directoryLeads.length > 0) {
    const activeDescriptors =
      selectedFields && selectedFields.length > 0
        ? resolveSelectedDescriptors(selectedFields)
        : DIRECTORY_FIELD_ORDER;
    const headers = [...activeDescriptors.map((d) => d.label), 'Locale', 'Status'];
    const rows = directoryLeads.map((lead) => [
      ...activeDescriptors.map((d) => formatExportCellValue(lead[d.key])),
      lead.locale,
      lead.isDuplicate ? 'Duplicate' : lead.isValid !== false ? '✓ Valid' : 'Needs Review',
    ]);
    const dirSheet = buildTextCellSheet(XLSX, headers, rows, true);
    XLSX.utils.book_append_sheet(workbook, dirSheet, directorySheetName);
  }

  return workbook;
}

export async function exportCombinedWorkbookToExcel(
  profiles: ProfileRecord[],
  directoryLeads: DirectoryLead[],
  options: CombinedExportOptions = {}
): Promise<void> {
  if (profiles.length === 0 && directoryLeads.length === 0) {
    console.warn('Combined export canceled: no active or directory leads to export.');
    return;
  }

  const XLSX = await loadXlsx();
  const workbook = await buildCombinedWorkbook(profiles, directoryLeads, options);
  const safeFileName = sanitizeExportFileName(options.fileName, 'xlsx', 'combined_leads');

  XLSX.writeFile(workbook, safeFileName);
}
