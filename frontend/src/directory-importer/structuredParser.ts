import type {
  DirectoryLead,
  ExtractableField,
  ExtractionConfig,
  ImportResponse,
  LeadLocale,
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
  /\b(llp|llc|pllc|inc\.?|ltd\.?|limited|p\.?c\.?|p\.?a\.?|s\.?l\.?|s\.?a\.?|gmbh|abogados|bufete|despacho|solicitors|chambers|barristers|associates|partners|law\s+firm|law\s+office|law\s+offices|law\s+group|legal\s+group|legal\s+services)\b|&/i;

const CTA_NOISE_REGEX =
  /^(call(\s+now)?|email|send\s+email|website|visit\s+website|view\s+profile|more\s+info|contact(\s+us)?|directions|get\s+directions|book\s+consultation|tel|phone|office|address)\b[:\s]*$/i;

const UK_POSTCODE_REGEX = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const US_STATE_ZIP_REGEX =
  /\b(?:AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\s+\d{5}(?:-\d{4})?\b/;
const ES_POSTCODE_REGEX = /\b(?:0[1-9]|[1-4]\d|5[0-2])\d{3}\b/;
const EMAIL_TEXT_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const PHONE_TEXT_REGEX =
  /(?:\+\d{1,3}[\s.-]?)?(?:\(0?\d{1,4}\)[\s.-]?)?(?:\d[\s.-]?){7,14}\d/g;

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
  phone: string;
  email: string;
  address: string;
  extractionSource: 'json-ld' | 'semantic-html';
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

  const nestedMembers = [obj.employee, obj.employees, obj.member, obj.members, obj.founder].flatMap(
    (entry) => (Array.isArray(entry) ? entry : entry ? [entry] : [])
  );

  if (isOrgOrBusiness && !isPerson && !isAttorney && nestedMembers.length > 0) {
    const orgContext = {
      name: rawLegalName || rawName || inheritedOrg?.name || '',
      address,
      phone,
      email,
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
  }

  if (fullName || companyOrFirm || phone || email) {
    out.push({
      fullName,
      companyOrFirm,
      phone,
      email,
      address,
      extractionSource: 'json-ld',
    });
  }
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

  const hasAddress =
    findElements(el, (child) => child.tag === 'address', { visibleOnly: true }).length > 0;
  if (hasAddress) return true;

  const text = getVisibleText(el);
  return EMAIL_TEXT_REGEX.test(text) || /(?:\+?\d[\d\s().-]{7,}\d)/.test(text);
}

function isCandidateCardElement(el: HtmlElementNode): boolean {
  if (el.tag === 'article') return true;
  if (el.tag === 'li' || el.tag === 'tr') return true;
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

function parseSemanticCard(card: HtmlElementNode): RawExtractedLead | null {
  if (!isElementVisible(card)) return null;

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

  const emailMatch = EMAIL_TEXT_REGEX.exec(visibleText);
  const email =
    (mailLinks[0] ? extractEmailFromHref(mailLinks[0].attrs['href']) : '') ||
    (emailMatch ? normalizeEmail(emailMatch[0]) : '');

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
      hasClassToken(el, /(?:^|\b)(?:firm|firm-name|company|org|organization|practice|law-firm)(?:\b|[-_])/i),
    { visibleOnly: true, stopAtMatch: true }
  )[0];

  let fullName = itemNameEl ? getVisibleText(itemNameEl) : '';
  let companyOrFirm = itemFirmEl ? getVisibleText(itemFirmEl) : '';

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

    const lines = getVisibleLines(card).filter(
      (line) =>
        line.length >= 2 &&
        line.length <= 120 &&
        !CTA_NOISE_REGEX.test(line) &&
        !EMAIL_TEXT_REGEX.test(line) &&
        line !== phone &&
        (!address || !address.includes(line)) &&
        !looksLikeAddressLine(line) &&
        extractPhoneCandidateFromText(line) !== line
    );

    const candidateLines = [...new Set([...headings, ...lines])];

    for (const candidate of candidateLines) {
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
    phone: normalizeWhitespace(phone),
    email,
    address: normalizeWhitespace(address),
    extractionSource: 'semantic-html',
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

function enrichRawLead(target: RawExtractedLead, source: RawExtractedLead): void {
  if (!target.fullName && source.fullName) target.fullName = source.fullName;
  if (!target.companyOrFirm && source.companyOrFirm) target.companyOrFirm = source.companyOrFirm;
  if (!target.phone && source.phone) target.phone = source.phone;
  if (!target.email && source.email) target.email = source.email;
  if (!target.address && source.address) target.address = source.address;
}

export const DEFAULT_EXTRACTION_CONFIG: ExtractionConfig = {
  maxLeads: null,
  selectedFields: ['fullName', 'companyOrFirm', 'phone', 'email', 'address', 'sourceUrl'],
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
      warnings: [...warnings, 'HTML input is empty.'],
      robotsAllowed,
    };
  }

  const root = parseHtmlDocument(html);
  const pass1 = parseJsonLdPass(root);
  warnings.push(...pass1.warnings);

  const pass2 = parseSemanticHtmlPass(root);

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

  if (combinedRaw.length === 0) {
    warnings.push(
      'No attorney or business leads with Schema.org JSON-LD or semantic contact elements were found.'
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
      phone: phoneParsed.formatted,
      email: normalizeEmail(raw.email),
      address: normalizeWhitespace(raw.address),
      locale: resolvedLocale,
      sourceUrl,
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
