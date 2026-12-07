import type { DirectoryLead, ExtractableField, ResolvedLocale } from './types.ts';
import type { ProfileRecord } from '../profileGenerator.ts';

export interface DeduplicationResult {
  leads: DirectoryLead[];
  duplicates: DirectoryLead[];
  duplicatesSkipped: number;
}

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function normalizeEmail(email: string): string {
  const cleaned = normalizeWhitespace(email.replace(/^mailto:/i, '')).toLowerCase();
  return cleaned;
}

export function normalizePhoneDigits(
  phone: string,
  locale: ResolvedLocale | 'auto' = 'auto'
): string {
  const trimmed = normalizeWhitespace(phone.replace(/^tel:/i, ''));
  if (!trimmed) return '';

  let digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';

  const effectiveLocale: ResolvedLocale | null =
    locale !== 'auto'
      ? locale
      : trimmed.startsWith('+44') || trimmed.startsWith('0044')
      ? 'UK'
      : trimmed.startsWith('+34') || trimmed.startsWith('0034')
      ? 'ES'
      : trimmed.startsWith('+1') || trimmed.startsWith('001')
      ? 'US'
      : digits.length === 10 && /^[2-9]\d{2}[2-9]/.test(digits)
      ? 'US'
      : digits.length === 11 && digits.startsWith('1') && /^[2-9]\d{2}[2-9]/.test(digits.slice(1))
      ? 'US'
      : null;

  if (effectiveLocale === 'US') {
    if (digits.startsWith('001') && digits.length === 13) digits = digits.slice(3);
    else if (digits.startsWith('1') && digits.length === 11) digits = digits.slice(1);
    return digits.length >= 7 ? `us:${digits}` : '';
  }

  if (effectiveLocale === 'UK') {
    if (digits.startsWith('00440') && digits.length >= 13) digits = digits.slice(5);
    else if (digits.startsWith('0044') && digits.length >= 13) digits = digits.slice(4);
    else if (digits.startsWith('440') && digits.length >= 12) digits = digits.slice(3);
    else if (digits.startsWith('44') && digits.length >= 11) digits = digits.slice(2);
    else if (digits.startsWith('0') && (digits.length === 10 || digits.length === 11)) {
      digits = digits.slice(1);
    }
    return digits.length >= 7 ? `uk:${digits}` : '';
  }

  if (effectiveLocale === 'ES') {
    if (digits.startsWith('0034') && digits.length === 13) digits = digits.slice(4);
    else if (digits.startsWith('34') && digits.length === 11) digits = digits.slice(2);
    return digits.length >= 7 ? `es:${digits}` : '';
  }

  return digits.length >= 7 ? `raw:${digits}` : '';
}

export function buildNameFirmKey(fullName: string, companyOrFirm: string): string {
  const normName = normalizeWhitespace(fullName).toLowerCase();
  const normFirm = normalizeWhitespace(companyOrFirm).toLowerCase();
  if (!normName && !normFirm) return '';
  return `${normName}|${normFirm}`;
}

export function cleanDirectoryLead(lead: DirectoryLead): DirectoryLead {
  return {
    ...lead,
    fullName: normalizeWhitespace(lead.fullName),
    companyOrFirm: normalizeWhitespace(lead.companyOrFirm),
    phone: normalizeWhitespace(lead.phone),
    email: normalizeEmail(lead.email),
    address: normalizeWhitespace(lead.address),
  };
}

export function findDuplicateReason(
  lead: DirectoryLead,
  seenEmails: Set<string>,
  seenPhones: Set<string>,
  seenNameFirms: Set<string>
): string | null {
  const email = normalizeEmail(lead.email);
  if (email && seenEmails.has(email)) {
    return `Duplicate email (${email})`;
  }

  const phoneKey = normalizePhoneDigits(lead.phone, lead.locale);
  if (phoneKey && seenPhones.has(phoneKey)) {
    return `Duplicate phone (${lead.phone})`;
  }

  const nameFirmKey = buildNameFirmKey(lead.fullName, lead.companyOrFirm);
  if (nameFirmKey && seenNameFirms.has(nameFirmKey)) {
    return 'Duplicate name + firm';
  }

  return null;
}

export function registerSeenLead(
  lead: Pick<DirectoryLead, 'fullName' | 'companyOrFirm' | 'phone' | 'email' | 'locale'>,
  seenEmails: Set<string>,
  seenPhones: Set<string>,
  seenNameFirms: Set<string>
): void {
  const email = normalizeEmail(lead.email);
  if (email) seenEmails.add(email);

  const phoneKey = normalizePhoneDigits(lead.phone, lead.locale);
  if (phoneKey) seenPhones.add(phoneKey);

  const nameFirmKey = buildNameFirmKey(lead.fullName, lead.companyOrFirm);
  if (nameFirmKey) seenNameFirms.add(nameFirmKey);
}

export function getProfilePhoneKeys(profile: ProfileRecord): string[] {
  const keys: string[] = [];
  const inferredLocale: ResolvedLocale | 'auto' =
    profile.state === 'UK' || profile.state === 'ES' ? profile.state : 'auto';
  const formattedKey = normalizePhoneDigits(profile.formattedPhone, inferredLocale);
  if (formattedKey) keys.push(formattedKey);
  const rawKey = normalizePhoneDigits(profile.rawPhone, inferredLocale === 'auto' ? 'US' : inferredLocale);
  if (rawKey && !keys.includes(rawKey)) keys.push(rawKey);
  return keys;
}

export function seedSeenSets(
  activeProfiles: ProfileRecord[] = [],
  existingDirectoryLeads: DirectoryLead[] = []
): {
  seenEmails: Set<string>;
  seenPhones: Set<string>;
  seenNameFirms: Set<string>;
} {
  const seenEmails = new Set<string>();
  const seenPhones = new Set<string>();
  const seenNameFirms = new Set<string>();

  for (const profile of activeProfiles) {
    for (const phoneKey of getProfilePhoneKeys(profile)) {
      seenPhones.add(phoneKey);
    }
    const fullName = normalizeWhitespace(`${profile.firstName} ${profile.lastName}`);
    if (fullName) {
      seenNameFirms.add(`${fullName.toLowerCase()}|`);
    }
  }

  for (const existing of existingDirectoryLeads) {
    registerSeenLead(existing, seenEmails, seenPhones, seenNameFirms);
  }

  return { seenEmails, seenPhones, seenNameFirms };
}

export function deduplicateLeads(
  incomingLeads: DirectoryLead[],
  activeProfiles: ProfileRecord[] = [],
  existingDirectoryLeads: DirectoryLead[] = []
): DeduplicationResult {
  const { seenEmails, seenPhones, seenNameFirms } = seedSeenSets(
    activeProfiles,
    existingDirectoryLeads
  );

  const leads: DirectoryLead[] = [];
  const duplicates: DirectoryLead[] = [];

  for (const rawLead of incomingLeads) {
    const cleaned = cleanDirectoryLead(rawLead);
    const reason = findDuplicateReason(cleaned, seenEmails, seenPhones, seenNameFirms);

    if (reason) {
      duplicates.push({
        ...cleaned,
        isDuplicate: true,
        duplicateReason: reason,
      });
    } else {
      registerSeenLead(cleaned, seenEmails, seenPhones, seenNameFirms);
      leads.push({
        ...cleaned,
        isDuplicate: false,
        duplicateReason: undefined,
      });
    }
  }

  return {
    leads,
    duplicates,
    duplicatesSkipped: duplicates.length,
  };
}

export function evaluatePreviewLeads(
  leads: DirectoryLead[],
  activeProfiles: ProfileRecord[],
  mergedSessionPhoneKeys: Set<string>,
  requiredFields: ExtractableField[]
): DirectoryLead[] {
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

    const missingRequiredFields = requiredFields.filter(
      (field) => !String(lead[field] ?? '').trim()
    );
    const hasIdentity = Boolean(lead.fullName.trim() || lead.companyOrFirm.trim());
    const hasContact = Boolean(lead.phone.trim() || lead.email.trim());
    const isValid =
      hasIdentity && hasContact && !duplicateReason && missingRequiredFields.length === 0;

    return {
      ...lead,
      isDuplicate: Boolean(duplicateReason),
      duplicateReason,
      missingRequiredFields,
      isValid,
    };
  });
}
