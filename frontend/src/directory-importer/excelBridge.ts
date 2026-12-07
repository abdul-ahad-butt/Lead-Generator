import * as XLSX from 'xlsx';
import { exportProfilesToExcel, type ExportOptions } from '../excelExporter.ts';
import type { ProfileRecord } from '../profileGenerator.ts';
import type { DirectoryLead } from './types.ts';
import { getProfilePhoneKeys, normalizePhoneDigits, normalizeWhitespace } from './deduplicator.ts';

export interface CombinedExportOptions {
  fileName?: string;
  profilesSheetName?: string;
  directorySheetName?: string;
  appendDirectoryToProfilesSheet?: boolean;
}

const US_STATE_ZIP_PARSE_REGEX =
  /\b([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\b/;

function splitName(fullName: string, companyOrFirm: string): {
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
  const phoneKey = normalizePhoneDigits(lead.phone, lead.locale);
  const rawPhone = phoneKey.includes(':') ? phoneKey.split(':')[1] : phoneKey;
  const addrParts = parseAddressParts(lead.address, lead.locale);

  return {
    rawPhone: rawPhone || lead.phone.replace(/\D/g, ''),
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
    const key = normalizePhoneDigits(lead.phone, lead.locale);
    if (key && seenPhones.has(key)) continue;
    if (key) seenPhones.add(key);
    newProfiles.push(directoryLeadToProfileRecord(lead));
  }

  return {
    merged: [...existingProfiles, ...newProfiles],
    addedCount: newProfiles.length,
  };
}

function autoFitColumns(rows: Record<string, string>[]): XLSX.ColInfo[] {
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]);
  return headers.map((header) => {
    const maxLen = Math.max(
      header.length,
      ...rows.map((row) => (row[header] ? String(row[header]).length : 0))
    );
    return { wch: Math.min(maxLen + 4, 65) };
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

function mapDirectoryLeadsToSheetRows(leads: DirectoryLead[]): Record<string, string>[] {
  return leads.map((lead) => ({
    'Full Name': lead.fullName,
    'Firm / Company': lead.companyOrFirm,
    'Phone Number': lead.phone,
    'Email Address': lead.email,
    'Physical Address': lead.address,
    'Locale': lead.locale,
    'Source URL': lead.sourceUrl,
    'Status': lead.isDuplicate
      ? 'Duplicate'
      : lead.isValid !== false
      ? '✓ Valid'
      : 'Needs Review',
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
 * Builds an Excel workbook combining existing generated US profiles and/or imported directory leads.
 */
export function buildCombinedWorkbook(
  profiles: ProfileRecord[],
  directoryLeads: DirectoryLead[],
  options: CombinedExportOptions = {}
): XLSX.WorkBook {
  const {
    profilesSheetName = 'Profiles',
    directorySheetName = 'Directory Leads',
    appendDirectoryToProfilesSheet = false,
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
    const directoryRows = mapDirectoryLeadsToSheetRows(directoryLeads);
    const directorySheet = XLSX.utils.json_to_sheet(directoryRows);
    directorySheet['!cols'] = autoFitColumns(directoryRows);
    XLSX.utils.book_append_sheet(workbook, directorySheet, directorySheetName);
  }

  return workbook;
}

export function exportCombinedWorkbookToExcel(
  profiles: ProfileRecord[],
  directoryLeads: DirectoryLead[],
  options: CombinedExportOptions = {}
): void {
  if (profiles.length === 0 && directoryLeads.length === 0) {
    console.warn('Combined export canceled: no active or directory leads to export.');
    return;
  }

  const workbook = buildCombinedWorkbook(profiles, directoryLeads, options);
  const rawName = options.fileName?.trim() || 'combined_leads.xlsx';
  const safeFileName = rawName.endsWith('.xlsx') ? rawName : `${rawName}.xlsx`;

  XLSX.writeFile(workbook, safeFileName);
}
