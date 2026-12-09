import type {
  DirectoryLead,
  ExtractableField,
  ExtractionConfig,
  ImportResponse,
  LeadLocale,
  ListingCountSummary,
  ResolvedLocale,
} from './types.ts';
import {
  findElements,
  getRawText,
  getVisibleLines,
  getVisibleText,
  hasClassToken,
  isElementVisible,
  parseHtmlDocument,
  type HtmlElementNode,
} from './htmlTree.ts';
import { deduplicateLeads, normalizeEmail, normalizeWhitespace } from './deduplicator.ts';
import type { ProfileRecord } from '../profileGenerator.ts';

const CONTAINER_SCHEMA_TYPES = new Set([
  'itemlist',
  'searchresultspage',
  'collectionpage',
  'webpage',
  'profilepage',
]);

const FIRM_INDICATOR_REGEX =
  /\b(llp|llc|pllc|inc\.?|ltd\.?|limited|p\.?c\.?|p\.?a\.?|s\.?l\.?|s\.?a\.?|gmbh|abogados|bufete|despacho|solicitors|chambers|barristers|associates|partners|counsel|law\s+firm|law\s+office|law\s+offices|law\s+group|legal\s+group|legal\s+services)\b|&/i;

const CTA_NOISE_REGEX =
  /^(call(\s+now)?|email(\s+us)?|send\s+(?:a\s+)?message|send\s+email|website|visit\s+website|view\s+profile|firm\s+profile|more\s+info|contact(\s+us)?|directions|get\s+directions|book\s+consultation|tel|phone|office|address)\b[:\s]*$/i;

const UK_POSTCODE_REGEX = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const US_STATE_ZIP_REGEX =
  /\b(?:AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\s+\d{5}(?:-\d{4})?\b/;
const ES_POSTCODE_REGEX = /\b(?:0[1-9]|[1-4]\d|5[0-2])\d{3}\b/;
const EMAIL_TEXT_REGEX = /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+/;
const STRICT_EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const ASSET_EMAIL_SUFFIX_REGEX = /\.(?:png|jpe?g|gif|svg|webp|ico|css|js)$/i;
const PHONE_TEXT_REGEX =
  /(?:\+\d{1,3}[\s.-]?)?(?:\(0?\d{1,4}\)[\s.-]?)?(?:\d[\s.-]?){7,14}\d/g;

const US_STATE_NAME_TO_ABBR: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC',
  florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL',
  indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA',
  maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
  'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK',
  oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
  virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

function toTitleCase(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Extracts Google Places search keyword & location hints from directory URLs
 * (supporting both query parameters and structured path slugs).
 */
export function extractSearchHintFromUrl(rawUrl: string): { query: string; location: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { query: '', location: '' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { query: '', location: '' };
  }

  const params = parsed.searchParams;
  const hostAndPath = `${parsed.hostname} ${parsed.pathname}`.toLowerCase();
  const isLegalDirectory = /\b(?:law|lawyer|lawyers|attorney|attorneys|legal|counsel|findlaw|avvo|justia|martindale)\b/.test(
    hostAndPath
  );

  let query = normalizeWhitespace(
    params.get('keyword') ||
      params.get('q') ||
      params.get('query') ||
      params.get('practice') ||
      params.get('category') ||
      ''
  );

  let location = normalizeWhitespace(params.get('location') || params.get('loc') || '');
  if (!location) {
    const cityParam = normalizeWhitespace(params.get('city') || '');
    const stateParam = normalizeWhitespace(params.get('state') || '');
    const stateNormalized = US_STATE_NAME_TO_ABBR[stateParam.toLowerCase()] ?? stateParam;
    location = [cityParam, stateNormalized].filter(Boolean).join(', ');
  }

  const rawSegments = parsed.pathname
    .split('/')
    .map((seg) => decodeURIComponent(seg).trim())
    .filter(Boolean);

  if (!location) {
    for (let i = 0; i < rawSegments.length; i++) {
      const slugNorm = rawSegments[i].replace(/[-_+]+/g, ' ').toLowerCase().trim();
      const stateAbbr = US_STATE_NAME_TO_ABBR[slugNorm];
      if (stateAbbr) {
        const nextSeg = rawSegments[i + 1];
        if (nextSeg && !/^(?:page|p|\d+|search|all)$/i.test(nextSeg)) {
          const city = toTitleCase(nextSeg.replace(/[-_+]+/g, ' ').trim());
          location = `${city}, ${stateAbbr}`;
        } else {
          location = toTitleCase(slugNorm);
        }
        break;
      }
    }
  }

  if (!query) {
    for (const seg of rawSegments) {
      const slugNorm = seg.replace(/[-_+]+/g, ' ').toLowerCase().trim();
      if (!slugNorm || US_STATE_NAME_TO_ABBR[slugNorm]) continue;
      if (location && location.toLowerCase().startsWith(slugNorm)) continue;
      if (/^(?:search|directory|attorneys|lawyers|firms|results|page|\d+)$/i.test(slugNorm)) {
        continue;
      }
      const cleanedPractice = slugNorm
        .replace(/\b(?:employee|employer|law|legal|services|directory)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanedPractice) {
        query = toTitleCase(cleanedPractice);
        break;
      }
    }
  }

  if (
    query &&
    isLegalDirectory &&
    !/\b(?:lawyer|lawyers|attorney|attorneys|law\s+firm|counsel|solicitor|abogado)\b/i.test(query)
  ) {
    query = `${toTitleCase(query)} Lawyer`;
  }

  if (location) {
    location = location
      .replace(/,\s*(?:USA|United\s+States(?:\s+of\s+America)?)\s*$/i, '')
      .trim();
  }

  return { query, location };
}

export interface LeadershipCandidate {
  name: string;
  role?: string;
}

export function isRfcValidEmail(value: string): boolean {
  const cleaned = normalizeEmail(value);
  if (!cleaned || cleaned.length > 254) return false;
  if (!STRICT_EMAIL_REGEX.test(cleaned)) return false;
  if (ASSET_EMAIL_SUFFIX_REGEX.test(cleaned)) return false;
  const [, domain] = cleaned.split('@');
  if (!domain || !domain.includes('.') || domain.endsWith('.')) return false;
  return true;
}

export function normalizeEmailIfValid(value: string): string {
  const cleaned = normalizeEmail(value);
  return isRfcValidEmail(cleaned) ? cleaned : '';
}

function normalizeLeadershipRole(rawRole: string): { tier: number; label: string } {
  const clean = normalizeWhitespace(rawRole);
  if (!clean) return { tier: 99, label: '' };
  if (/\b(?:ceo|chief\s+executive\s+officer)\b/i.test(clean)) {
    return { tier: 1, label: 'CEO' };
  }
  if (/\b(?:co-?founder|cofounder)\b/i.test(clean)) {
    return { tier: 2, label: 'Co-Founder' };
  }
  if (/\b(?:founder|founding\s+attorney|founding\s+partner)\b/i.test(clean)) {
    return { tier: 3, label: 'Founder' };
  }
  return { tier: 10, label: clean };
}

/**
 * Resolves primary contact following leadership priority:
 * CEO -> Co-Founder -> Founder -> single untitled person -> first listed -> blank.
 */
export function selectPrimaryContact(
  candidates: LeadershipCandidate[]
): { fullName: string; contactRole: string } {
  const valid = candidates
    .map((c) => ({
      name: normalizeWhitespace(c.name),
      role: normalizeWhitespace(c.role ?? ''),
    }))
    .filter((c) => Boolean(c.name));

  if (valid.length === 0) {
    return { fullName: '', contactRole: '' };
  }

  let bestTier = 99;
  let bestCandidate: { fullName: string; contactRole: string } | null = null;

  for (const candidate of valid) {
    const parsedRole = normalizeLeadershipRole(candidate.role);
    if (parsedRole.tier <= 3 && parsedRole.tier < bestTier) {
      bestTier = parsedRole.tier;
      bestCandidate = {
        fullName: candidate.name,
        contactRole: parsedRole.label,
      };
    }
  }

  if (bestCandidate) {
    return bestCandidate;
  }

  if (valid.length === 1) {
    return {
      fullName: valid[0].name,
      contactRole: valid[0].role ? normalizeLeadershipRole(valid[0].role).label : '',
    };
  }

  return {
    fullName: valid[0].name,
    contactRole: valid[0].role ? normalizeLeadershipRole(valid[0].role).label : '',
  };
}

export interface ParsedPhoneResult {
  formatted: string;
  digits: string;
  valid: boolean;
}

export function resolveLocale(
  localeHint: LeadLocale,
  context: { phone?: string; address?: string; companyOrFirm?: string; rawText?: string }
): ResolvedLocale {
  if (localeHint === 'US' || localeHint === 'UK' || localeHint === 'ES') {
    return localeHint;
  }

  const phoneTrimmed = (context.phone ?? '').trim();
  if (/^(?:\+44|0044)\b/.test(phoneTrimmed) || phoneTrimmed.startsWith('+44')) return 'UK';
  if (/^(?:\+34|0034)\b/.test(phoneTrimmed) || phoneTrimmed.startsWith('+34')) return 'ES';
  if (/^(?:\+1|001)\b/.test(phoneTrimmed) || phoneTrimmed.startsWith('+1')) return 'US';

  const combinedText = [context.address, context.companyOrFirm, context.rawText]
    .filter(Boolean)
    .join(' ');

  if (
    UK_POSTCODE_REGEX.test(combinedText) ||
    /\b(united\s+kingdom|england|scotland|wales|london|manchester|birmingham|edinburgh|leeds|solicitors|chambers)\b/i.test(
      combinedText
    )
  ) {
    return 'UK';
  }

  if (
    /\b(spain|españa|espana|madrid|barcelona|valencia|sevilla|bilbao|málaga|malaga|abogados|bufete|despacho)\b/i.test(
      combinedText
    ) ||
    /\b(?:c\/|calle|avda\.?|avenida|paseo|plaza)\s+[a-záéíóúñ]/i.test(combinedText) ||
    (ES_POSTCODE_REGEX.test(combinedText) && !US_STATE_ZIP_REGEX.test(combinedText))
  ) {
    return 'ES';
  }

  if (
    US_STATE_ZIP_REGEX.test(combinedText) ||
    /\b(united\s+states|usa|u\.s\.a?\.)\b/i.test(combinedText)
  ) {
    return 'US';
  }

  const digits = phoneTrimmed.replace(/\D/g, '');
  if (digits.startsWith('44') && digits.length >= 11) return 'UK';
  if (digits.startsWith('34') && digits.length === 11) return 'ES';
  if (digits.startsWith('0') && (digits.length === 10 || digits.length === 11)) return 'UK';
  if (digits.length === 9 && /^[6789]/.test(digits)) return 'ES';
  if (digits.length === 10 && /^[2-9]\d{2}[2-9]/.test(digits)) return 'US';

  return 'US';
}

export function formatPhoneForLocale(rawPhone: string, locale: ResolvedLocale): ParsedPhoneResult {
  const cleaned = normalizeWhitespace(rawPhone.replace(/^tel:/i, ''));
  if (!cleaned) {
    return { formatted: '', digits: '', valid: false };
  }

  let digits = cleaned.replace(/\D/g, '');
  if (!digits) {
    return { formatted: '', digits: '', valid: false };
  }

  if (locale === 'US') {
    if (digits.startsWith('001') && digits.length === 13) {
      digits = digits.slice(3);
    } else if (digits.startsWith('1') && digits.length === 11) {
      digits = digits.slice(1);
    }

    if (digits.length === 10) {
      const valid = /^[2-9]\d{2}[2-9]\d{6}$/.test(digits);
      return {
        formatted: `+1 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
        digits,
        valid,
      };
    }

    return {
      formatted: cleaned,
      digits,
      valid: false,
    };
  }

  if (locale === 'UK') {
    if (digits.startsWith('00440') && digits.length >= 13) {
      digits = digits.slice(5);
    } else if (digits.startsWith('0044') && digits.length >= 13) {
      digits = digits.slice(4);
    } else if (digits.startsWith('440') && digits.length >= 12) {
      digits = digits.slice(3);
    } else if (digits.startsWith('44') && digits.length >= 11) {
      digits = digits.slice(2);
    } else if (digits.startsWith('0') && digits.length >= 10 && digits.length <= 11) {
      digits = digits.slice(1);
    }

    const valid = (digits.length === 9 || digits.length === 10) && !digits.startsWith('0');
    if (!valid) {
      return { formatted: cleaned, digits, valid: false };
    }

    let formatted: string;
    if (digits.startsWith('20') && digits.length === 10) {
      formatted = `+44 20 ${digits.slice(2, 6)} ${digits.slice(6)}`;
    } else if (/^(11[3-8]|1[234569]1)/.test(digits) && digits.length === 10) {
      formatted = `+44 ${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
    } else if (digits.length === 10) {
      formatted = `+44 ${digits.slice(0, 4)} ${digits.slice(4)}`;
    } else {
      formatted = `+44 ${digits.slice(0, 4)} ${digits.slice(4)}`;
    }

    return { formatted, digits, valid: true };
  }

  // Spain (+34)
  if (digits.startsWith('0034') && digits.length === 13) {
    digits = digits.slice(4);
  } else if (digits.startsWith('34') && digits.length === 11) {
    digits = digits.slice(2);
  }

  const valid = digits.length === 9 && /^[6789]/.test(digits);
  if (digits.length === 9) {
    return {
      formatted: `+34 ${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`,
      digits,
      valid,
    };
  }

  return { formatted: cleaned, digits, valid: false };
}

function normalizeSchemaTypes(rawType: unknown): string[] {
  const list = Array.isArray(rawType) ? rawType : typeof rawType === 'string' ? [rawType] : [];
  return list
    .filter((item): item is string => typeof item === 'string')
    .map((item) => {
      const stripped = item.includes('/') ? item.slice(item.lastIndexOf('/') + 1) : item;
      const withoutPrefix = stripped.includes(':')
        ? stripped.slice(stripped.lastIndexOf(':') + 1)
        : stripped;
      return withoutPrefix.trim().toLowerCase();
    });
}

function indexJsonLdIds(node: unknown, map: Map<string, Record<string, unknown>>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) indexJsonLdIds(item, map);
    return;
  }

  const obj = node as Record<string, unknown>;
  const id = typeof obj['@id'] === 'string' ? obj['@id'].trim() : '';
  if (id) {
    const existing = map.get(id);
    if (!existing || Object.keys(obj).length > Object.keys(existing).length) {
      map.set(id, obj);
    }
  }
  for (const val of Object.values(obj)) {
    indexJsonLdIds(val, map);
  }
}

function collectReferencedOrgIds(node: unknown, refIds: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectReferencedOrgIds(item, refIds);
    return;
  }

  const obj = node as Record<string, unknown>;
  for (const relKey of ['worksFor', 'affiliation', 'parentOrganization']) {
    const relVal = obj[relKey];
    const items = Array.isArray(relVal) ? relVal : relVal ? [relVal] : [];
    for (const item of items) {
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['@id'] === 'string') {
        const refId = ((item as Record<string, unknown>)['@id'] as string).trim();
        if (refId) refIds.add(refId);
      }
    }
  }

  for (const val of Object.values(obj)) {
    collectReferencedOrgIds(val, refIds);
  }
}

function resolveRef(
  value: unknown,
  idMap: Map<string, Record<string, unknown>>
): unknown {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)['@id'] === 'string'
  ) {
    const keys = Object.keys(value as Record<string, unknown>);
    const refId = ((value as Record<string, unknown>)['@id'] as string).trim();
    if (keys.length === 1 && idMap.has(refId)) {
      return idMap.get(refId);
    }
  }
  return value;
}

function extractStringField(value: unknown, idMap: Map<string, Record<string, unknown>>): string {
  const resolved = resolveRef(value, idMap);
  if (typeof resolved === 'string') return normalizeWhitespace(resolved);
  if (Array.isArray(resolved)) {
    for (const item of resolved) {
      const found = extractStringField(item, idMap);
      if (found) return found;
    }
    return '';
  }
  if (resolved && typeof resolved === 'object') {
    const obj = resolved as Record<string, unknown>;
    if (typeof obj['@value'] === 'string') return normalizeWhitespace(obj['@value']);
    if (typeof obj.name === 'string') return normalizeWhitespace(obj.name);
  }
  return '';
}

function extractAddressFromJsonLd(
  rawAddress: unknown,
  idMap: Map<string, Record<string, unknown>>
): string {
  const resolved = resolveRef(rawAddress, idMap);
  if (!resolved) return '';
  if (typeof resolved === 'string') return normalizeWhitespace(resolved);
  if (Array.isArray(resolved)) {
    for (const item of resolved) {
      const addr = extractAddressFromJsonLd(item, idMap);
      if (addr) return addr;
    }
    return '';
  }
  if (typeof resolved !== 'object') return '';

  const obj = resolved as Record<string, unknown>;
  const street = extractStringField(obj.streetAddress, idMap);
  const locality = extractStringField(obj.addressLocality, idMap);
  const region = extractStringField(obj.addressRegion, idMap);
  const postal = extractStringField(obj.postalCode, idMap);
  const country = extractStringField(obj.addressCountry, idMap);

  const regionPostal = [region, postal].filter(Boolean).join(' ');
  const parts = [street, locality, regionPostal, country].filter(Boolean);
  if (parts.length > 0) return normalizeWhitespace(parts.join(', '));

  return extractStringField(obj.name, idMap);
}

function extractOrgNameFromField(
  value: unknown,
  idMap: Map<string, Record<string, unknown>>
): { name: string; address: string; phone: string; email: string } {
  const resolved = resolveRef(value, idMap);
  if (!resolved) return { name: '', address: '', phone: '', email: '' };
  if (typeof resolved === 'string') {
    return { name: normalizeWhitespace(resolved), address: '', phone: '', email: '' };
  }
  if (Array.isArray(resolved)) {
    for (const item of resolved) {
      const parsed = extractOrgNameFromField(item, idMap);
      if (parsed.name) return parsed;
    }
    return { name: '', address: '', phone: '', email: '' };
  }
  if (typeof resolved === 'object') {
    const obj = resolved as Record<string, unknown>;
    const name =
      extractStringField(obj.legalName, idMap) || extractStringField(obj.name, idMap);
    const address = extractAddressFromJsonLd(obj.address, idMap);
    const phone = extractStringField(obj.telephone, idMap);
    const email = extractStringField(obj.email, idMap);
    return { name, address, phone, email };
  }
  return { name: '', address: '', phone: '', email: '' };
}

interface RawExtractedLead {
  fullName: string;
  companyOrFirm: string;
  contactRole: string;
  phone: string;
  practiceAreas: string;
  email: string;
  address: string;
  website: string;
  hoursOrNotes: string;
  extractionSource: 'json-ld' | 'semantic-html';
  cardSourceUrl?: string;
  profileSlug?: string;
}

function extractLeadsFromJsonLdObject(
  node: unknown,
  idMap: Map<string, Record<string, unknown>>,
  referencedOrgIds: Set<string>,
  out: RawExtractedLead[],
  inheritedOrg: { name: string; address: string; phone: string; email: string } | null = null
): void {
  const resolvedNode = resolveRef(node, idMap);
  if (!resolvedNode || typeof resolvedNode !== 'object') return;

  if (Array.isArray(resolvedNode)) {
    for (const item of resolvedNode) {
      extractLeadsFromJsonLdObject(item, idMap, referencedOrgIds, out, inheritedOrg);
    }
    return;
  }

  const obj = resolvedNode as Record<string, unknown>;

  if (Array.isArray(obj['@graph'])) {
    for (const graphItem of obj['@graph']) {
      extractLeadsFromJsonLdObject(graphItem, idMap, referencedOrgIds, out, inheritedOrg);
    }
    return;
  }

  const types = normalizeSchemaTypes(obj['@type']);
  const isPerson = types.includes('person');
  const isAttorney = types.includes('attorney');
  const isOrgOrBusiness =
    types.includes('legalservice') ||
    types.includes('localbusiness') ||
    types.includes('organization') ||
    types.includes('lawfirm');

  if (types.some((t) => CONTAINER_SCHEMA_TYPES.has(t))) {
    if (obj.mainEntity) {
      extractLeadsFromJsonLdObject(obj.mainEntity, idMap, referencedOrgIds, out, inheritedOrg);
    }
    if (obj.itemListElement) {
      const elements = Array.isArray(obj.itemListElement)
        ? obj.itemListElement
        : [obj.itemListElement];
      for (const el of elements) {
        if (el && typeof el === 'object' && 'item' in (el as Record<string, unknown>)) {
          extractLeadsFromJsonLdObject(
            (el as Record<string, unknown>).item,
            idMap,
            referencedOrgIds,
            out,
            inheritedOrg
          );
        } else {
          extractLeadsFromJsonLdObject(el, idMap, referencedOrgIds, out, inheritedOrg);
        }
      }
    }
    return;
  }

  if (!isPerson && !isAttorney && !isOrgOrBusiness) {
    for (const key of ['mainEntity', 'itemListElement', 'about', 'item']) {
      if (obj[key]) extractLeadsFromJsonLdObject(obj[key], idMap, referencedOrgIds, out, inheritedOrg);
    }
    return;
  }

  const contactPoint =
    obj.contactPoint && typeof obj.contactPoint === 'object' && !Array.isArray(obj.contactPoint)
      ? (resolveRef(obj.contactPoint, idMap) as Record<string, unknown>)
      : Array.isArray(obj.contactPoint) && obj.contactPoint.length > 0
      ? (resolveRef(obj.contactPoint[0], idMap) as Record<string, unknown>)
      : null;

  const rawName =
    extractStringField(obj.name, idMap) ||
    normalizeWhitespace(
      [extractStringField(obj.givenName, idMap), extractStringField(obj.familyName, idMap)]
        .filter(Boolean)
        .join(' ')
    );
  const rawLegalName = extractStringField(obj.legalName, idMap);
  const worksFor = extractOrgNameFromField(obj.worksFor ?? obj.affiliation ?? obj.parentOrganization, idMap);
  const phone =
    extractStringField(obj.telephone, idMap) ||
    (contactPoint ? extractStringField(contactPoint.telephone, idMap) : '') ||
    worksFor.phone ||
    inheritedOrg?.phone ||
    '';
  const email =
    normalizeEmail(
      extractStringField(obj.email, idMap) ||
        (contactPoint ? extractStringField(contactPoint.email, idMap) : '') ||
        worksFor.email ||
        inheritedOrg?.email ||
        ''
    );
  const address =
    extractAddressFromJsonLd(obj.address ?? obj.location, idMap) ||
    worksFor.address ||
    inheritedOrg?.address ||
    '';

  const rawJobTitle =
    extractStringField(obj.jobTitle ?? obj.roleName, idMap) ||
    (Array.isArray(obj.hasOccupation)
      ? extractStringField(obj.hasOccupation[0], idMap)
      : extractStringField(obj.hasOccupation, idMap));
  const rawPracticeAreas = extractListField(obj.knowsAbout ?? obj.serviceType, idMap);
  const rawWebsite = extractHttpUrlField(obj.url ?? obj.sameAs, idMap);
  const rawHours = extractOpeningHoursFromJsonLd(
    obj.openingHours ?? obj.openingHoursSpecification
  );

  const nestedMembers = [obj.employee, obj.employees, obj.member, obj.members, obj.founder].flatMap(
    (entry) => (Array.isArray(entry) ? entry : entry ? [entry] : [])
  );

  if (isOrgOrBusiness && !isPerson && !isAttorney && nestedMembers.length > 0) {
    const orgContext = {
      name: rawLegalName || rawName || inheritedOrg?.name || '',
      address,
      phone,
      email: normalizeEmailIfValid(email),
    };
    for (const member of nestedMembers) {
      extractLeadsFromJsonLdObject(member, idMap, referencedOrgIds, out, orgContext);
    }
    return;
  }

  const nodeId = typeof obj['@id'] === 'string' ? obj['@id'].trim() : '';
  if (isOrgOrBusiness && !isPerson && !isAttorney && nodeId && referencedOrgIds.has(nodeId)) {
    return;
  }

  let fullName = '';
  let companyOrFirm = '';
  let contactRole = rawJobTitle ? normalizeLeadershipRole(rawJobTitle).label : '';

  if (isPerson || isAttorney) {
    if (isAttorney && !isPerson && FIRM_INDICATOR_REGEX.test(rawName) && !worksFor.name && !rawLegalName) {
      companyOrFirm = rawName;
      fullName = contactPoint ? extractStringField(contactPoint.name, idMap) : '';
    } else {
      fullName = rawName;
      companyOrFirm = worksFor.name || rawLegalName || inheritedOrg?.name || '';
    }
  } else {
    // LegalService / LocalBusiness / Organization without nested members
    companyOrFirm = rawLegalName || rawName || worksFor.name || inheritedOrg?.name || '';
    const contactName = contactPoint ? extractStringField(contactPoint.name, idMap) : '';
    if (contactName && contactName.toLowerCase() !== companyOrFirm.toLowerCase()) {
      fullName = contactName;
    } else if (rawLegalName && rawName && rawLegalName.toLowerCase() !== rawName.toLowerCase()) {
      fullName = rawName;
    }
    if (!contactRole && contactPoint) {
      const cpRole = extractStringField(contactPoint.contactType ?? contactPoint.jobTitle, idMap);
      if (cpRole) contactRole = normalizeLeadershipRole(cpRole).label;
    }
  }

  const cleanEmail = normalizeEmailIfValid(email);

  if (fullName || companyOrFirm || phone || cleanEmail) {
    out.push({
      fullName,
      companyOrFirm,
      contactRole,
      phone,
      practiceAreas: rawPracticeAreas,
      email: cleanEmail,
      address,
      website: rawWebsite,
      hoursOrNotes: rawHours,
      extractionSource: 'json-ld',
    });
  }
}

function extractListField(
  value: unknown,
  idMap: Map<string, Record<string, unknown>>
): string {
  if (!value) return '';
  if (typeof value === 'string') return normalizeWhitespace(value);
  if (Array.isArray(value)) {
    const items = value
      .map((item) => extractStringField(item, idMap))
      .filter(Boolean);
    return [...new Set(items)].join(', ');
  }
  return extractStringField(value, idMap);
}

function extractHttpUrlField(
  value: unknown,
  idMap: Map<string, Record<string, unknown>>
): string {
  const resolved = resolveRef(value, idMap);
  const candidates = Array.isArray(resolved) ? resolved : [resolved];
  for (const item of candidates) {
    const str = typeof item === 'string' ? item.trim() : extractStringField(item, idMap);
    if (/^https?:\/\//i.test(str)) return str;
  }
  return '';
}

function extractOpeningHoursFromJsonLd(rawHours: unknown): string {
  if (!rawHours) return '';
  if (typeof rawHours === 'string') return normalizeWhitespace(rawHours);
  if (Array.isArray(rawHours)) {
    const parts: string[] = [];
    for (const item of rawHours) {
      if (typeof item === 'string') {
        parts.push(normalizeWhitespace(item));
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const days = Array.isArray(obj.dayOfWeek)
          ? obj.dayOfWeek.map((d) => String(d).replace(/https?:\/\/schema\.org\//i, '')).join(', ')
          : typeof obj.dayOfWeek === 'string'
          ? obj.dayOfWeek.replace(/https?:\/\/schema\.org\//i, '')
          : '';
        const opens = typeof obj.opens === 'string' ? obj.opens : '';
        const closes = typeof obj.closes === 'string' ? obj.closes : '';
        const span = opens && closes ? `${opens}-${closes}` : '';
        const line = [days, span].filter(Boolean).join(' ');
        if (line) parts.push(line);
      }
    }
    return parts.join(' | ');
  }
  return '';
}

function parseJsonLdPass(root: HtmlElementNode): {
  leads: RawExtractedLead[];
  warnings: string[];
} {
  const leads: RawExtractedLead[] = [];
  const warnings: string[] = [];

  const scripts = findElements(
    root,
    (el) =>
      el.tag === 'script' &&
      (el.attrs['type'] ?? '').toLowerCase().includes('application/ld+json')
  );

  for (const scriptEl of scripts) {
    let raw = getRawText(scriptEl).trim();
    if (!raw) continue;

    // Strip optional HTML comment wrappers or CDATA inside script tag
    raw = raw
      .replace(/^<!\[CDATA\[/, '')
      .replace(/\]\]>$/, '')
      .replace(/^<!--/, '')
      .replace(/-->$/, '')
      .trim();

    try {
      const parsed = JSON.parse(raw) as unknown;
      const idMap = new Map<string, Record<string, unknown>>();
      const referencedOrgIds = new Set<string>();
      indexJsonLdIds(parsed, idMap);
      collectReferencedOrgIds(parsed, referencedOrgIds);
      extractLeadsFromJsonLdObject(parsed, idMap, referencedOrgIds, leads);
    } catch {
      warnings.push('Skipped a malformed <script type="application/ld+json"> block.');
    }
  }

  return { leads, warnings };
}

function containsContactSignal(el: HtmlElementNode): boolean {
  const hasTelOrMailto =
    findElements(
      el,
      (child) =>
        child.tag === 'a' &&
        typeof child.attrs['href'] === 'string' &&
        /^(tel|mailto):/i.test(child.attrs['href'].trim()),
      { visibleOnly: true }
    ).length > 0;

  if (hasTelOrMailto) return true;

  const hasMapsSignal =
    findElements(
      el,
      (child) => {
        const dataItemId = (child.attrs['data-item-id'] ?? '').toLowerCase();
        return (
          dataItemId.startsWith('phone:') ||
          dataItemId === 'address' ||
          dataItemId === 'authority' ||
          hasClassToken(child, /(?:^|\b)(?:hfpxzc|UsdlK)(?:\b|[-_])/i)
        );
      },
      { visibleOnly: true, stopAtMatch: true }
    ).length > 0;

  if (hasMapsSignal) return true;

  const hasAddress =
    findElements(el, (child) => child.tag === 'address', { visibleOnly: true }).length > 0;
  if (hasAddress) return true;

  const text = getVisibleText(el);
  return EMAIL_TEXT_REGEX.test(text) || /(?:\+?\d[\d\s().-]{7,}\d)/.test(text);
}

function isCandidateCardElement(el: HtmlElementNode): boolean {
  if (el.tag === 'article') return true;
  if (el.tag === 'li' || el.tag === 'tr') return true;
  const role = (el.attrs['role'] ?? '').toLowerCase();
  if (role === 'article') return true;
  if (role === 'main' && Boolean(el.attrs['aria-label']?.trim())) return true;
  if (el.tag === 'section' || el.tag === 'div') {
    if (
      hasClassToken(
        el,
        /(?:^|\b)(?:card|listing|profile|attorney|lawyer|counsel|member|firm|result|entry|directory-item|contact|lead|vcard)(?:\b|[-_])/i
      )
    ) {
      return true;
    }
    const itemType = (el.attrs['itemtype'] ?? '').toLowerCase();
    if (
      itemType.includes('person') ||
      itemType.includes('attorney') ||
      itemType.includes('legalservice') ||
      itemType.includes('localbusiness') ||
      itemType.includes('organization')
    ) {
      return true;
    }
  }
  return false;
}

function extractPhoneCandidateFromText(text: string): string {
  const matches = text.match(PHONE_TEXT_REGEX);
  if (!matches) return '';
  for (const candidate of matches) {
    const digits = candidate.replace(/\D/g, '');
    if (digits.length >= 9 && digits.length <= 15) {
      return normalizeWhitespace(candidate);
    }
  }
  return '';
}

function extractEmailFromHref(href: string): string {
  const stripped = href.trim().replace(/^mailto:/i, '');
  const beforeQuery = stripped.split('?')[0];
  try {
    return normalizeEmail(decodeURIComponent(beforeQuery));
  } catch {
    return normalizeEmail(beforeQuery);
  }
}

function extractPhoneFromHref(href: string): string {
  const stripped = href.trim().replace(/^tel:/i, '');
  const beforeQuery = stripped.split(/[?;]/)[0];
  try {
    return normalizeWhitespace(decodeURIComponent(beforeQuery));
  } catch {
    return normalizeWhitespace(beforeQuery);
  }
}

function looksLikeAddressLine(line: string): boolean {
  if (
    US_STATE_ZIP_REGEX.test(line) ||
    UK_POSTCODE_REGEX.test(line) ||
    ES_POSTCODE_REGEX.test(line)
  ) {
    return true;
  }
  if (
    /\b\d{1,5}\s+[A-Za-z0-9.\s]+(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Suite|Ste|Drive|Dr|Lane|Ln|Way|Parkway|Pkwy|Floor|Fl)\b/i.test(
      line
    )
  ) {
    return true;
  }
  if (/^(?:c\/|calle|avda\.?|avenida|paseo|plaza)\s+/i.test(line)) {
    return true;
  }
  return false;
}

function extractSlugFromPath(rawUrlOrPath: string): string {
  const cleaned = rawUrlOrPath.trim().split(/[?#]/)[0].replace(/\/+$/, '');
  if (!cleaned) return '';
  const seg = cleaned.split('/').filter(Boolean).pop() ?? '';
  return seg
    .replace(/\.html?$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function extractCardProfileSlug(card: HtmlElementNode): string {
  const profileLink = findElements(
    card,
    (el) =>
      el.tag === 'a' &&
      typeof el.attrs['href'] === 'string' &&
      /(?:\/profile\/|\/attorneys?\/|\/lawyers?\/|\/firm\/|\/listing\/)/i.test(
        el.attrs['href']
      ),
    { visibleOnly: true, stopAtMatch: true }
  )[0];
  if (profileLink?.attrs['href']) {
    return extractSlugFromPath(profileLink.attrs['href']);
  }
  return '';
}

function tryParseGoogleMapsCard(card: HtmlElementNode): RawExtractedLead | null {
  const mapsAnchor = findElements(
    card,
    (el) =>
      el.tag === 'a' &&
      (hasClassToken(el, /(?:^|\b)hfpxzc(?:\b|[-_])/i) ||
        /google\.[^/]+\/maps\/place/i.test(el.attrs['href'] ?? '')),
    { visibleOnly: true, stopAtMatch: true }
  )[0];

  const phoneBtn = findElements(
    card,
    (el) => (el.attrs['data-item-id'] ?? '').toLowerCase().startsWith('phone:'),
    { visibleOnly: true, stopAtMatch: true }
  )[0];
  const addrBtn = findElements(
    card,
    (el) => (el.attrs['data-item-id'] ?? '').toLowerCase() === 'address',
    { visibleOnly: true, stopAtMatch: true }
  )[0];
  const websiteBtn = findElements(
    card,
    (el) =>
      el.tag === 'a' &&
      ((el.attrs['data-item-id'] ?? '').toLowerCase() === 'authority' ||
        /website/i.test(el.attrs['aria-label'] ?? '')),
    { visibleOnly: true, stopAtMatch: true }
  )[0];
  const hoursEl = findElements(
    card,
    (el) =>
      (el.attrs['data-item-id'] ?? '').toLowerCase() === 'oh' ||
      hasClassToken(el, /(?:^|\b)t39EBf(?:\b|[-_])/i) ||
      /hours/i.test(el.attrs['aria-label'] ?? ''),
    { visibleOnly: true, stopAtMatch: true }
  )[0];

  const role = (card.attrs['role'] ?? '').toLowerCase();
  const isMapsCard =
    Boolean(mapsAnchor || phoneBtn || addrBtn || websiteBtn) ||
    (role === 'article' &&
      Boolean(card.attrs['aria-label']) &&
      findElements(card, (el) => hasClassToken(el, /(?:^|\b)(?:W4Efsd|qBF1Pd|UsdlK)(?:\b|[-_])/i), {
        visibleOnly: true,
        stopAtMatch: true,
      }).length > 0);

  if (!isMapsCard) return null;

  const titleEl = findElements(
    card,
    (el) =>
      el.tag === 'h1' ||
      hasClassToken(el, /(?:^|\b)(?:qBF1Pd|fontHeadlineSmall|DUwDvf)(?:\b|[-_])/i),
    { visibleOnly: true, stopAtMatch: true }
  )[0];

  const companyOrFirm = normalizeWhitespace(
    mapsAnchor?.attrs['aria-label'] ??
      card.attrs['aria-label'] ??
      (titleEl ? getVisibleText(titleEl) : '')
  );

  let phone = '';
  if (phoneBtn) {
    const itemId = phoneBtn.attrs['data-item-id'] ?? '';
    const ariaPhone = (phoneBtn.attrs['aria-label'] ?? '').replace(/^phone:\s*/i, '');
    phone =
      ariaPhone ||
      itemId.replace(/^phone:(?:tel:)?/i, '') ||
      extractPhoneCandidateFromText(getVisibleText(phoneBtn));
  }
  if (!phone) {
    const usdlk = findElements(
      card,
      (el) => hasClassToken(el, /(?:^|\b)UsdlK(?:\b|[-_])/i),
      { visibleOnly: true, stopAtMatch: true }
    )[0];
    phone = (usdlk ? getVisibleText(usdlk) : '') || extractPhoneCandidateFromText(getVisibleText(card));
  }

  let address = '';
  if (addrBtn) {
    address =
      (addrBtn.attrs['aria-label'] ?? '').replace(/^address:\s*/i, '').trim() ||
      getVisibleText(addrBtn);
  }

  let website = websiteBtn?.attrs['href']?.trim() ?? '';
  if (website && /google\.[^/]+\/maps/i.test(website)) {
    website = '';
  }

  let hoursOrNotes = hoursEl
    ? (hoursEl.attrs['aria-label'] ?? getVisibleText(hoursEl)).replace(/^hours:\s*/i, '').trim()
    : '';

  const visibleLines = getVisibleLines(card);
  let practiceAreas = '';
  const metaEls = findElements(
    card,
    (el) => hasClassToken(el, /(?:^|\b)(?:W4Efsd|DkEaL)(?:\b|[-_])/i),
    { visibleOnly: true }
  );
  const metaTokens = [...metaEls.flatMap((el) => getVisibleLines(el)), ...visibleLines]
    .flatMap((l) => l.split(/\s*[·•]\s*/))
    .map((t) => normalizeWhitespace(t))
    .filter(Boolean);

  for (const token of metaTokens) {
    if (token === companyOrFirm || token === phone) continue;
    if (/^\d+(?:\.\d+)?$/.test(token) || /^\([\d,]+\)$/.test(token) || /^\$+$/.test(token)) continue;
    if (/^(?:open|closed|opens|closes|temporarily closed|permanently closed)\b/i.test(token)) {
      if (!hoursOrNotes && /(?:closes|opens|24\s*hours)/i.test(token)) {
        hoursOrNotes = token;
      }
      continue;
    }
    if (
      /\b(?:Open\s+24\s+hours|Open\b.*?\bCloses|Monday:|Tuesday:|Wednesday:|Thursday:|Friday:)\b/i.test(
        token
      )
    ) {
      if (!hoursOrNotes) hoursOrNotes = token;
      continue;
    }
    if (!address && looksLikeAddressLine(token) && extractPhoneCandidateFromText(token) !== token) {
      address = token;
      continue;
    }
    if (
      !practiceAreas &&
      token.length >= 3 &&
      token.length <= 55 &&
      !looksLikeAddressLine(token) &&
      extractPhoneCandidateFromText(token) !== token &&
      !/\b(?:reviews?|stars?|directions?|website|share|save)\b/i.test(token)
    ) {
      practiceAreas = token;
    }
  }

  if (!companyOrFirm && !phone && !address) return null;

  return {
    fullName: '',
    companyOrFirm,
    contactRole: '',
    phone: normalizeWhitespace(phone),
    practiceAreas,
    email: '',
    address: normalizeWhitespace(address),
    website,
    hoursOrNotes: normalizeWhitespace(hoursOrNotes),
    extractionSource: 'semantic-html',
    cardSourceUrl: mapsAnchor?.attrs['href']?.trim(),
  };
}

function parseSemanticCard(card: HtmlElementNode): RawExtractedLead | null {
  if (!isElementVisible(card)) return null;

  const mapsLead = tryParseGoogleMapsCard(card);
  if (mapsLead) return mapsLead;

  const telLinks = findElements(
    card,
    (el) =>
      el.tag === 'a' &&
      typeof el.attrs['href'] === 'string' &&
      el.attrs['href'].trim().toLowerCase().startsWith('tel:'),
    { visibleOnly: true }
  );
  const mailLinks = findElements(
    card,
    (el) =>
      el.tag === 'a' &&
      typeof el.attrs['href'] === 'string' &&
      el.attrs['href'].trim().toLowerCase().startsWith('mailto:'),
    { visibleOnly: true }
  );

  const visibleText = getVisibleText(card);
  const phone =
    (telLinks[0] ? extractPhoneFromHref(telLinks[0].attrs['href']) : '') ||
    extractPhoneCandidateFromText(visibleText);

  let email = '';
  for (const mLink of mailLinks) {
    const candidate = normalizeEmailIfValid(extractEmailFromHref(mLink.attrs['href']));
    if (candidate) {
      email = candidate;
      break;
    }
  }
  if (!email) {
    const emailMatch = EMAIL_TEXT_REGEX.exec(visibleText);
    if (emailMatch) {
      email = normalizeEmailIfValid(emailMatch[0]);
    }
  }

  // Extract official firm website URL (excluding directory/map/contact-form links)
  let website = '';
  const websiteLinks = findElements(
    card,
    (el) =>
      el.tag === 'a' &&
      typeof el.attrs['href'] === 'string' &&
      /^https?:\/\//i.test(el.attrs['href'].trim()),
    { visibleOnly: true }
  );
  for (const link of websiteLinks) {
    const href = link.attrs['href'].trim();
    const anchorText = getVisibleText(link);
    const isItemPropUrl = link.attrs['itemprop']?.toLowerCase() === 'url';
    const looksLikeWebsiteAnchor =
      isItemPropUrl ||
      /^(?:visit|view|official)?\s*(?:our\s+|firm\s+|company\s+)?website$/i.test(anchorText) ||
      /^https?:\/\//i.test(anchorText) ||
      hasClassToken(link, /(?:^|\b)(?:website|firm-website|url|btn-website)(?:\b|[-_])/i);
    if (
      looksLikeWebsiteAnchor &&
      !/google\.[^/]+\/maps|maps\.google|facebook\.com|linkedin\.com|twitter\.com|x\.com/i.test(href)
    ) {
      website = href;
      break;
    }
  }

  const cardLines = getVisibleLines(card);
  if (!website) {
    for (const line of cardLines) {
      const m = /^website:\s*(https?:\/\/\S+)/i.exec(line);
      if (m) {
        website = m[1];
        break;
      }
    }
  }

  // Extract Hours / Notes
  let hoursOrNotes = '';
  const hoursEl = findElements(
    card,
    (el) =>
      el.attrs['itemprop']?.toLowerCase() === 'openinghours' ||
      hasClassToken(el, /(?:^|\b)(?:hours|opening-hours|office-hours)(?:\b|[-_])/i),
    { visibleOnly: true, stopAtMatch: true }
  )[0];
  if (hoursEl) {
    hoursOrNotes = getVisibleText(hoursEl).replace(/^hours:\s*/i, '');
  } else {
    for (const line of cardLines) {
      const m = /^hours:\s*(.+)$/i.exec(line);
      if (m) {
        hoursOrNotes = normalizeWhitespace(m[1]);
        break;
      }
    }
  }

  // Extract Practice Areas / What They Do
  let practiceAreas = '';
  const practiceEl = findElements(
    card,
    (el) =>
      el.attrs['itemprop']?.toLowerCase() === 'knowsabout' ||
      hasClassToken(
        el,
        /(?:^|\b)(?:practice-areas?|areas-of-practice|specialties|services|category|practice-focus)(?:\b|[-_])/i
      ),
    { visibleOnly: true, stopAtMatch: true }
  )[0];
  if (practiceEl) {
    practiceAreas = getVisibleLines(practiceEl)
      .filter((l) => !/^areas?\s+of\s+practice$/i.test(l))
      .join(', ');
  } else {
    for (const line of cardLines) {
      const practiceMatch = /^practice\s+areas?:\s*(.+)$/i.exec(line);
      if (practiceMatch) {
        practiceAreas = normalizeWhitespace(practiceMatch[1]);
        break;
      }
      if (
        /\b(?:lawyers?|attorneys?|solicitors|abogados)\s+serving\b/i.test(line) &&
        line.length <= 120
      ) {
        practiceAreas = line;
        break;
      }
    }
  }

  const addressEls = findElements(
    card,
    (el) =>
      el.tag === 'address' ||
      el.attrs['itemprop']?.toLowerCase() === 'address' ||
      hasClassToken(el, /(?:^|\b)(?:address|office-address|location|adr)(?:\b|[-_])/i),
    { visibleOnly: true, stopAtMatch: true }
  );

  let address = '';
  if (addressEls.length > 0) {
    address = getVisibleLines(addressEls[0]).join(', ');
  } else {
    const addrLines = getVisibleLines(card).filter(
      (line) =>
        looksLikeAddressLine(line) &&
        !EMAIL_TEXT_REGEX.test(line) &&
        extractPhoneCandidateFromText(line) !== line
    );
    if (addrLines.length > 0) {
      address = addrLines.slice(0, 2).join(', ');
    }
  }

  // Extract explicit microdata / class hints first
  const itemNameEl = findElements(
    card,
    (el) =>
      el.attrs['itemprop']?.toLowerCase() === 'name' ||
      hasClassToken(el, /(?:^|\b)(?:attorney-name|lawyer-name|person-name|full-name|member-name)(?:\b|[-_])/i),
    { visibleOnly: true, stopAtMatch: true }
  )[0];

  const itemFirmEl = findElements(
    card,
    (el) =>
      el.attrs['itemprop']?.toLowerCase() === 'worksfor' ||
      el.attrs['itemprop']?.toLowerCase() === 'legalname' ||
      (hasClassToken(
        el,
        /(?:^|\b)(?:firm|firm-name|company|company-name|org|organization|practice-name|law-firm)(?:\b|[-_])/i
      ) &&
        !hasClassToken(
          el,
          /(?:^|\b)(?:practice-areas?|areas-of-practice|practice-focus|practice-list)(?:\b|[-_])/i
        )),
    { visibleOnly: true, stopAtMatch: true }
  )[0];

  let fullName = itemNameEl ? getVisibleText(itemNameEl) : '';
  let companyOrFirm = itemFirmEl ? getVisibleText(itemFirmEl) : '';

  // Extract leadership role / title if present
  const itemRoleEl = findElements(
    card,
    (el) =>
      el.attrs['itemprop']?.toLowerCase() === 'jobtitle' ||
      hasClassToken(el, /(?:^|\b)(?:role|job-title|title|position|designation)(?:\b|[-_])/i),
    { visibleOnly: true, stopAtMatch: true }
  )[0];
  let contactRole = itemRoleEl ? normalizeLeadershipRole(getVisibleText(itemRoleEl)).label : '';

  const leadershipCandidates: LeadershipCandidate[] = [];
  const memberBlocks = findElements(
    card,
    (el) =>
      el !== card &&
      hasClassToken(el, /(?:^|\b)(?:attorney-card|team-member|leader|founder|executive)(?:\b|[-_])/i),
    { visibleOnly: true, stopAtMatch: true }
  );
  for (const block of memberBlocks) {
    const childElementLines = block.children
      .filter((c): c is HtmlElementNode => c.kind === 'element' && isElementVisible(c))
      .map((c) => getVisibleText(c))
      .filter((l) => Boolean(l) && !CTA_NOISE_REGEX.test(l) && l.length >= 2 && l.length <= 100);
    const visibleLines = getVisibleLines(block).filter(
      (l) => !CTA_NOISE_REGEX.test(l) && l.length >= 2 && l.length <= 100
    );
    const memberLines = childElementLines.length >= 2 ? childElementLines : visibleLines;

    if (memberLines.length > 0) {
      const roleTokenRegex =
        /\b(?:ceo|chief\s+executive\s+officer|co-?founder|founder|founding\s+(?:attorney|partner)|partner|attorney)\b/i;
      const roleLine = memberLines.find((l) => roleTokenRegex.test(l));
      const separateNameLine = memberLines.find((l) => l !== roleLine);
      if (separateNameLine) {
        leadershipCandidates.push({ name: separateNameLine, role: roleLine ?? '' });
      } else if (roleLine) {
        const parts = roleLine
          .split(/\s*(?:—|–|\||:|,)\s*|\s+-\s+/)
          .map((p) => normalizeWhitespace(p))
          .filter(Boolean);
        if (parts.length >= 2) {
          const rolePart = parts.find((p) => roleTokenRegex.test(p)) ?? '';
          const namePart = parts.find((p) => !roleTokenRegex.test(p)) ?? '';
          if (namePart) {
            leadershipCandidates.push({ name: namePart, role: rolePart });
          }
        } else {
          const leadingMatch =
            /^(ceo|chief\s+executive\s+officer|co-?founder|founding\s+attorney|founding\s+partner|founder|partner|attorney)\s+(.+)$/i.exec(
              roleLine
            );
          if (leadingMatch) {
            leadershipCandidates.push({ name: leadingMatch[2], role: leadingMatch[1] });
          } else {
            leadershipCandidates.push({ name: memberLines[0], role: roleLine });
          }
        }
      } else {
        leadershipCandidates.push({ name: memberLines[0], role: '' });
      }
    }
  }

  // Also detect leadership prose (e.g. "Founding attorney Lisa R. Kane" or "CEO: John Doe")
  const proseLeaderRegex =
    /\b([Cc][Ee][Oo]|[Cc]hief\s+[Ee]xecutive\s+[Oo]fficer|[Cc]o-?[Ff]ounder|[Ff]ounding\s+[Aa]ttorney|[Ff]ounding\s+[Pp]artner|[Ff]ounder)(?:\s*[:—–-]\s*|\s*,\s*|\s+)([A-Z][a-zA-Z.'-]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-zA-Z.'-]+)/g;
  let proseMatch = proseLeaderRegex.exec(visibleText);
  while (proseMatch !== null) {
    leadershipCandidates.push({ role: proseMatch[1], name: proseMatch[2] });
    proseMatch = proseLeaderRegex.exec(visibleText);
  }

  if (leadershipCandidates.length > 0) {
    const primary = selectPrimaryContact(leadershipCandidates);
    if (primary.fullName) fullName = primary.fullName;
    if (primary.contactRole) contactRole = primary.contactRole;
  }

  if (!fullName || !companyOrFirm) {
    const headings = findElements(
      card,
      (el) =>
        el.tag === 'h1' ||
        el.tag === 'h2' ||
        el.tag === 'h3' ||
        el.tag === 'h4' ||
        el.tag === 'strong',
      { visibleOnly: true, stopAtMatch: true }
    )
      .map((el) => getVisibleText(el))
      .filter((t) => t && !CTA_NOISE_REGEX.test(t) && !EMAIL_TEXT_REGEX.test(t));

    const lines = cardLines.filter(
      (line) =>
        line.length >= 2 &&
        line.length <= 80 &&
        !(/[.!?]$/.test(line) && line.split(/\s+/).length > 5) &&
        !CTA_NOISE_REGEX.test(line) &&
        !EMAIL_TEXT_REGEX.test(line) &&
        !/^(?:website|hours):/i.test(line) &&
        line !== phone &&
        line !== practiceAreas &&
        (!address || !address.includes(line)) &&
        !looksLikeAddressLine(line) &&
        extractPhoneCandidateFromText(line) !== line
    );

    const candidateLines = [...new Set([...headings, ...lines])];

    for (const candidate of candidateLines) {
      if (
        !contactRole &&
        /^(?:ceo|chief\s+executive\s+officer|co-?founder|founder|founding\s+(?:attorney|partner))$/i.test(
          candidate
        )
      ) {
        contactRole = normalizeLeadershipRole(candidate).label;
        continue;
      }
      if (!companyOrFirm && FIRM_INDICATOR_REGEX.test(candidate)) {
        if (candidate !== fullName) {
          companyOrFirm = candidate;
          continue;
        }
      }
      if (!fullName) {
        fullName = candidate;
        continue;
      }
      if (!companyOrFirm && candidate !== fullName) {
        companyOrFirm = candidate;
      }
    }
  }

  // Clean accidental phone/email bleed into name/firm
  if (fullName === phone || fullName === email) fullName = '';
  if (companyOrFirm === phone || companyOrFirm === email) companyOrFirm = '';

  if (!phone && !email && !address) {
    return null;
  }
  if (!fullName && !companyOrFirm) {
    return null;
  }

  return {
    fullName: normalizeWhitespace(fullName),
    companyOrFirm: normalizeWhitespace(companyOrFirm),
    contactRole: normalizeWhitespace(contactRole),
    phone: normalizeWhitespace(phone),
    practiceAreas: normalizeWhitespace(practiceAreas),
    email,
    address: normalizeWhitespace(address),
    website,
    hoursOrNotes: normalizeWhitespace(hoursOrNotes),
    extractionSource: 'semantic-html',
    profileSlug: extractCardProfileSlug(card) || undefined,
  };
}

function parseSemanticHtmlPass(root: HtmlElementNode): RawExtractedLead[] {
  const mainRegions = findElements(root, (el) => el.tag === 'main', {
    visibleOnly: true,
    stopAtMatch: true,
  });
  const searchRoots = mainRegions.length > 0 ? mainRegions : [root];

  const candidateCards: HtmlElementNode[] = [];

  for (const region of searchRoots) {
    const potential = findElements(
      region,
      (el) => isCandidateCardElement(el) && containsContactSignal(el),
      { visibleOnly: true }
    );

    // Keep leaf-most candidate cards so a wrapper <section> doesn't duplicate child <article> cards
    const leafCards = potential.filter(
      (card) => !potential.some((other) => other !== card && isDescendant(card, other))
    );

    candidateCards.push(...leafCards);
  }

  if (candidateCards.length === 0) {
    for (const region of searchRoots) {
      if (containsContactSignal(region)) {
        candidateCards.push(region);
      }
    }
  }

  const results: RawExtractedLead[] = [];
  for (const card of candidateCards) {
    const parsed = parseSemanticCard(card);
    if (parsed) results.push(parsed);
  }
  return results;
}

function isDescendant(ancestor: HtmlElementNode, candidate: HtmlElementNode): boolean {
  let cursor = candidate.parent;
  while (cursor) {
    if (cursor === ancestor) return true;
    cursor = cursor.parent;
  }
  return false;
}

function getRawMatchKeys(lead: RawExtractedLead, localeHint: LeadLocale): string[] {
  const keys: string[] = [];
  if (lead.email) keys.push(`e:${normalizeEmail(lead.email)}`);
  const resolved = resolveLocale(localeHint, {
    phone: lead.phone,
    address: lead.address,
    companyOrFirm: lead.companyOrFirm,
  });
  const phoneDigits = formatPhoneForLocale(lead.phone, resolved).digits;
  if (phoneDigits.length >= 7) keys.push(`p:${phoneDigits}`);
  if (lead.fullName && lead.companyOrFirm) {
    keys.push(
      `nf:${normalizeWhitespace(lead.fullName).toLowerCase()}|${normalizeWhitespace(lead.companyOrFirm).toLowerCase()}`
    );
  }
  return keys;
}

function normalizeFirmMatchKey(companyOrFirm: string): string {
  return normalizeWhitespace(companyOrFirm)
    .toLowerCase()
    .replace(
      /\b(?:llp|llc|pllc|inc|ltd|limited|p\.?c\.?|p\.?a\.?|law\s+firm|law\s+office|law\s+offices|law\s+group|legal\s+group|and)\b/g,
      ' '
    )
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function enrichRawLead(target: RawExtractedLead, source: RawExtractedLead): void {
  if (source.fullName) {
    if (!target.fullName) {
      target.fullName = source.fullName;
      if (!target.contactRole && source.contactRole) {
        target.contactRole = source.contactRole;
      }
    } else if (source.contactRole) {
      const targetTier = normalizeLeadershipRole(target.contactRole).tier;
      const sourceTier = normalizeLeadershipRole(source.contactRole).tier;
      if (sourceTier <= 3 && sourceTier < targetTier) {
        target.fullName = source.fullName;
        target.contactRole = normalizeLeadershipRole(source.contactRole).label;
      }
    }
  }
  if (!target.companyOrFirm && source.companyOrFirm) target.companyOrFirm = source.companyOrFirm;
  if (!target.contactRole && source.contactRole) target.contactRole = source.contactRole;
  if (!target.phone && source.phone) target.phone = source.phone;
  if (!target.practiceAreas && source.practiceAreas) target.practiceAreas = source.practiceAreas;
  if (!target.email && source.email) target.email = source.email;
  if (!target.address && source.address) target.address = source.address;
  if (!target.website && source.website) target.website = source.website;
  if (!target.hoursOrNotes && source.hoursOrNotes) target.hoursOrNotes = source.hoursOrNotes;
  if (!target.profileSlug && source.profileSlug) target.profileSlug = source.profileSlug;
}

export function detectDirectoryListingSummary(
  html: string,
  extractedLeadCount?: number
): ListingCountSummary {
  const root = parseHtmlDocument(html);
  const text = getVisibleText(root);
  const actualCount =
    extractedLeadCount !== undefined
      ? extractedLeadCount
      : parseDirectoryHtml(html).leads.length;

  const rangeMatch =
    /\b(?:results?|showing)\s+(\d+)\s*(?:to|-|–)\s*(\d+)\s+of\s+([\d,]+)\b/i.exec(text);
  if (rangeMatch) {
    const start = Number.parseInt(rangeMatch[1], 10);
    const end = Number.parseInt(rangeMatch[2], 10);
    const total = Number.parseInt(rangeMatch[3].replace(/,/g, ''), 10);
    const spanCount = Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start + 1 : actualCount;
    return {
      currentPageCount: actualCount > 0 ? actualCount : spanCount,
      totalDirectoryCount: Number.isFinite(total) ? total : null,
      rangeLabel: rangeMatch[0],
    };
  }

  const totalMatch =
    /\b([\d,]+)\s+(?:results?|listings?|attorneys?|lawyers?|firms?|businesses?)\s+(?:found|available|total)\b/i.exec(
      text
    );
  if (totalMatch) {
    const total = Number.parseInt(totalMatch[1].replace(/,/g, ''), 10);
    return {
      currentPageCount: actualCount,
      totalDirectoryCount: Number.isFinite(total) ? total : null,
      rangeLabel: totalMatch[0],
    };
  }

  return {
    currentPageCount: actualCount,
    totalDirectoryCount: actualCount > 0 ? actualCount : null,
  };
}

export const DEFAULT_EXTRACTION_CONFIG: ExtractionConfig = {
  maxLeads: null,
  selectedFields: [
    'companyOrFirm',
    'contactRole',
    'fullName',
    'phone',
    'practiceAreas',
    'email',
    'address',
    'website',
    'hoursOrNotes',
    'sourceUrl',
  ],
  requiredFields: [],
  skipIncompleteRows: false,
};

export interface ParseDirectoryOptions {
  locale?: LeadLocale;
  sourceUrl?: string;
  activeProfiles?: ProfileRecord[];
  existingDirectoryLeads?: DirectoryLead[];
  config?: Partial<ExtractionConfig>;
}

function extractSingleDocumentRawLeads(
  html: string,
  sourceUrl: string,
  localeHint: LeadLocale,
  warnings: string[]
): Array<RawExtractedLead & { batchSourceUrl: string }> {
  const root = parseHtmlDocument(html);
  const pass1 = parseJsonLdPass(root);
  warnings.push(...pass1.warnings);

  const pass2 = parseSemanticHtmlPass(root);
  const pageCanonical = findElements(
    root,
    (el) =>
      (el.tag === 'link' && (el.attrs['rel'] ?? '').toLowerCase() === 'canonical') ||
      (el.tag === 'meta' && (el.attrs['property'] ?? '').toLowerCase() === 'og:url'),
    { stopAtMatch: true }
  )[0];
  const canonicalUrl =
    pageCanonical?.attrs['href'] ?? pageCanonical?.attrs['content'] ?? sourceUrl;
  const batchSlug = extractSlugFromPath(canonicalUrl) || extractSlugFromPath(sourceUrl);

  // Merge cross-pass dual markup (JSON-LD + visible HTML for the exact same listing)
  // while preserving intentional intra-pass duplicate listings so deduplicator counts them.
  const combinedRaw: RawExtractedLead[] = [...pass1.leads];
  const pass1KeyToLeads = new Map<string, RawExtractedLead[]>();

  for (const lead of pass1.leads) {
    for (const key of getRawMatchKeys(lead, localeHint)) {
      const arr = pass1KeyToLeads.get(key) ?? [];
      arr.push(lead);
      pass1KeyToLeads.set(key, arr);
    }
  }

  const pass2MatchedCounts = new Map<string, number>();

  for (const htmlLead of pass2) {
    const keys = getRawMatchKeys(htmlLead, localeHint);
    let matchedPass1: RawExtractedLead | null = null;
    let matchedKey = '';

    for (const key of keys) {
      const existingList = pass1KeyToLeads.get(key);
      if (existingList && existingList.length > 0) {
        const usedCount = pass2MatchedCounts.get(key) ?? 0;
        if (usedCount < existingList.length) {
          matchedPass1 = existingList[usedCount];
          matchedKey = key;
          break;
        }
      }
    }

    if (matchedPass1 && matchedKey) {
      enrichRawLead(matchedPass1, htmlLead);
      pass2MatchedCounts.set(matchedKey, (pass2MatchedCounts.get(matchedKey) ?? 0) + 1);
    } else {
      combinedRaw.push(htmlLead);
    }
  }

  return combinedRaw.map((raw) => ({
    ...raw,
    profileSlug: raw.profileSlug || batchSlug || undefined,
    batchSourceUrl: raw.cardSourceUrl || sourceUrl,
  }));
}

function finalizeParsedRawLeads(
  combinedRaw: Array<RawExtractedLead & { batchSourceUrl: string }>,
  options: ParseDirectoryOptions,
  robotsAllowed: boolean,
  warnings: string[]
): ImportResponse {
  const localeHint = options.locale ?? 'auto';

  if (combinedRaw.length === 0) {
    warnings.push(
      '0 contact cards found in this HTML—save the fully loaded listing page via Ctrl+S (Webpage, HTML Only).'
    );
  }

  const materialized: DirectoryLead[] = combinedRaw.map((raw, index) => {
    const resolvedLocale = resolveLocale(localeHint, {
      phone: raw.phone,
      address: raw.address,
      companyOrFirm: raw.companyOrFirm,
    });
    const phoneParsed = formatPhoneForLocale(raw.phone, resolvedLocale);
    const notes: string[] = [];
    if (!phoneParsed.formatted) {
      notes.push('Missing phone');
    } else if (!phoneParsed.valid) {
      notes.push(`Unverified ${resolvedLocale} phone format`);
    }
    if (!raw.email) {
      notes.push('Missing email');
    }

    return {
      id: `dir-lead-${index + 1}`,
      fullName: raw.fullName,
      companyOrFirm: raw.companyOrFirm,
      contactRole: raw.contactRole,
      phone: phoneParsed.formatted,
      practiceAreas: raw.practiceAreas,
      email: normalizeEmailIfValid(raw.email),
      address: normalizeWhitespace(raw.address),
      website: raw.website,
      hoursOrNotes: raw.hoursOrNotes,
      locale: resolvedLocale,
      sourceUrl: raw.batchSourceUrl,
      isDuplicate: false,
      isValid: Boolean(
        (raw.fullName || raw.companyOrFirm) && (phoneParsed.valid || Boolean(raw.email))
      ),
      validationNotes: notes,
      extractionSource: raw.extractionSource,
    };
  });

  const deduped = deduplicateLeads(
    materialized,
    options.activeProfiles ?? [],
    options.existingDirectoryLeads ?? []
  );

  const requiredFields: ExtractableField[] = options.config?.requiredFields ?? [];
  const skipIncompleteRows = options.config?.skipIncompleteRows ?? false;
  const maxLeads =
    options.config?.maxLeads === undefined ? null : options.config.maxLeads;

  const evaluatedLeads = deduped.leads.map((lead) => {
    const missingRequiredFields = requiredFields.filter(
      (field) => !String(lead[field] ?? '').trim()
    );
    if (missingRequiredFields.length === 0) {
      return {
        ...lead,
        missingRequiredFields: [],
      };
    }

    const existingNotes = lead.validationNotes ?? [];
    return {
      ...lead,
      isValid: false,
      missingRequiredFields,
      validationNotes: [
        ...existingNotes,
        `Missing required: ${missingRequiredFields.join(', ')}`,
      ],
    };
  });

  let filteredLeads = evaluatedLeads;
  let filteredIncompleteCount = 0;

  if (skipIncompleteRows && requiredFields.length > 0) {
    filteredLeads = evaluatedLeads.filter(
      (lead) => (lead.missingRequiredFields?.length ?? 0) === 0
    );
    filteredIncompleteCount = evaluatedLeads.length - filteredLeads.length;
    if (filteredIncompleteCount > 0) {
      warnings.push(
        `Filtered ${filteredIncompleteCount} lead${
          filteredIncompleteCount === 1 ? '' : 's'
        } missing required fields: ${requiredFields.join(', ')}`
      );
    }
  }

  const totalFoundBeforeLimit = filteredLeads.length;
  let finalLeads = filteredLeads;

  if (maxLeads !== null && Number.isFinite(maxLeads) && maxLeads > 0 && filteredLeads.length > maxLeads) {
    finalLeads = filteredLeads.slice(0, maxLeads);
    warnings.push(`Showing ${maxLeads} of ${totalFoundBeforeLimit} extracted leads`);
  }

  return {
    leads: finalLeads,
    duplicatesSkipped: deduped.duplicatesSkipped,
    warnings,
    robotsAllowed,
    totalFoundBeforeLimit,
    filteredIncompleteCount,
  };
}

export function parseDirectoryHtml(
  html: string,
  options: ParseDirectoryOptions = {},
  robotsAllowed: boolean = true,
  initialWarnings: string[] = []
): ImportResponse {
  const localeHint = options.locale ?? 'auto';
  const sourceUrl = options.sourceUrl ?? 'local-html-snapshot';
  const warnings = [...initialWarnings];

  if (!html || !html.trim()) {
    return {
      leads: [],
      duplicatesSkipped: 0,
      warnings: [...warnings, 'Upload a saved .html file or paste HTML first.'],
      robotsAllowed,
    };
  }

  const combinedRaw = extractSingleDocumentRawLeads(html, sourceUrl, localeHint, warnings);
  return finalizeParsedRawLeads(combinedRaw, options, robotsAllowed, warnings);
}

/**
 * Parses one or more saved HTML files together (e.g. a directory listing page + saved firm profile pages)
 * and intelligently merges & enriches matching firms across files before deduplication.
 */
export function parseDirectorySnapshots(
  batches: Array<{ html: string; sourceUrl: string }>,
  options: ParseDirectoryOptions = {},
  robotsAllowed: boolean = true,
  initialWarnings: string[] = []
): ImportResponse {
  const localeHint = options.locale ?? 'auto';
  const warnings = [...initialWarnings];

  const validBatches = batches.filter((b) => b.html && b.html.trim());
  if (validBatches.length === 0) {
    return {
      leads: [],
      duplicatesSkipped: 0,
      warnings: [...warnings, 'Upload a saved .html file or paste HTML first.'],
      robotsAllowed,
    };
  }

  if (validBatches.length === 1) {
    return parseDirectoryHtml(
      validBatches[0].html,
      { ...options, sourceUrl: validBatches[0].sourceUrl || options.sourceUrl },
      robotsAllowed,
      warnings
    );
  }

  const mergedRaw: Array<RawExtractedLead & { batchSourceUrl: string }> = [];

  const findCrossFileMatch = (
    incoming: RawExtractedLead & { batchSourceUrl: string }
  ): (RawExtractedLead & { batchSourceUrl: string }) | undefined => {
    const incomingEmail = incoming.email ? normalizeEmail(incoming.email) : '';
    const incomingPhone = formatPhoneForLocale(
      incoming.phone,
      resolveLocale(localeHint, incoming)
    ).digits;
    const incomingFirm = normalizeFirmMatchKey(incoming.companyOrFirm);
    const incomingSlug = incoming.profileSlug ?? '';

    return mergedRaw.find((existing) => {
      if (incomingEmail && existing.email && normalizeEmail(existing.email) === incomingEmail) {
        return true;
      }
      if (incomingPhone.length >= 7 && existing.phone) {
        const existingPhone = formatPhoneForLocale(
          existing.phone,
          resolveLocale(localeHint, existing)
        ).digits;
        if (existingPhone === incomingPhone) return true;
      }
      if (incomingSlug && existing.profileSlug && existing.profileSlug === incomingSlug) {
        return true;
      }
      if (incomingFirm.length >= 4 && existing.companyOrFirm) {
        const existingFirm = normalizeFirmMatchKey(existing.companyOrFirm);
        if (
          existingFirm === incomingFirm ||
          (existingFirm.length >= 6 && incomingFirm.includes(existingFirm)) ||
          (incomingFirm.length >= 6 && existingFirm.includes(incomingFirm))
        ) {
          return true;
        }
      }
      return false;
    });
  };

  for (let i = 0; i < validBatches.length; i++) {
    const batch = validBatches[i];
    const batchLeads = extractSingleDocumentRawLeads(batch.html, batch.sourceUrl, localeHint, warnings);

    for (const incoming of batchLeads) {
      if (i > 0) {
        const existing = findCrossFileMatch(incoming);
        if (existing) {
          enrichRawLead(existing, incoming);
          continue;
        }
      }
      mergedRaw.push(incoming);
    }
  }

  return finalizeParsedRawLeads(mergedRaw, options, robotsAllowed, warnings);
}
