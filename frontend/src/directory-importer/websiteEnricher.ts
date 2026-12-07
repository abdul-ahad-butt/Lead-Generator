import type { DirectoryLead } from './types.ts';
import { fetchDirectoryViaProxy } from './complianceFetcher.ts';
import { findElements, getVisibleText, parseHtmlDocument } from './htmlTree.ts';
import {
  formatPhoneForLocale,
  normalizeEmailIfValid,
  parseDirectoryHtml,
  resolveLocale,
  selectPrimaryContact,
} from './structuredParser.ts';
import { normalizeWhitespace } from './deduplicator.ts';

const CONTACT_PAGE_LINK_REGEX =
  /\/(?:contact(?:-us)?|about(?:-us)?|team|attorneys|lawyers|people|leadership|staff)(?:[/?#]|$)/i;

const EMAIL_SCAN_REGEX =
  /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+/g;

function extractCandidateContactUrl(html: string, baseUrl: string): string | null {
  let originUrl: URL;
  try {
    originUrl = new URL(baseUrl);
  } catch {
    return null;
  }

  const root = parseHtmlDocument(html);
  const anchors = findElements(
    root,
    (el) => el.tag === 'a' && typeof el.attrs['href'] === 'string',
    { visibleOnly: true }
  );

  for (const anchor of anchors) {
    const href = anchor.attrs['href'].trim();
    if (!href || href.startsWith('#') || /^(?:tel|mailto|javascript):/i.test(href)) {
      continue;
    }

    let resolved: URL;
    try {
      resolved = new URL(href, originUrl);
    } catch {
      continue;
    }

    if (resolved.origin !== originUrl.origin || resolved.pathname === originUrl.pathname) {
      continue;
    }

    const anchorText = getVisibleText(anchor);
    if (
      CONTACT_PAGE_LINK_REGEX.test(resolved.pathname) ||
      /\b(?:contact(?:\s+us)?|about(?:\s+us)?|team|attorneys|leadership)\b/i.test(anchorText)
    ) {
      return resolved.toString();
    }
  }

  return null;
}

function extractDetailsFromWebsiteHtml(
  html: string,
  lead: DirectoryLead,
  pageUrl: string
): Partial<DirectoryLead> {
  const parsed = parseDirectoryHtml(html, {
    locale: lead.locale,
    sourceUrl: pageUrl,
  });

  const root = parseHtmlDocument(html);
  const visibleText = getVisibleText(root);

  let foundEmail = parsed.leads.find((l) => l.email)?.email ?? '';
  if (!foundEmail) {
    const mailtoEl = findElements(
      root,
      (el) =>
        el.tag === 'a' &&
        typeof el.attrs['href'] === 'string' &&
        el.attrs['href'].trim().toLowerCase().startsWith('mailto:'),
      { visibleOnly: true }
    );
    for (const el of mailtoEl) {
      const candidate = normalizeEmailIfValid(
        el.attrs['href'].trim().replace(/^mailto:/i, '').split('?')[0]
      );
      if (candidate) {
        foundEmail = candidate;
        break;
      }
    }
  }
  if (!foundEmail) {
    const matches = visibleText.match(EMAIL_SCAN_REGEX) ?? [];
    for (const m of matches) {
      const valid = normalizeEmailIfValid(m);
      if (valid) {
        foundEmail = valid;
        break;
      }
    }
  }

  const leadershipCandidates = parsed.leads
    .filter((l) => l.fullName)
    .map((l) => ({ name: l.fullName, role: l.contactRole ?? '' }));
  const primaryContact = selectPrimaryContact(leadershipCandidates);

  let foundPhone = parsed.leads.find((l) => l.phone)?.phone ?? '';
  if (foundPhone) {
    const loc = resolveLocale(lead.locale, { phone: foundPhone, address: lead.address });
    foundPhone = formatPhoneForLocale(foundPhone, loc).formatted || foundPhone;
  }

  const foundHours = parsed.leads.find((l) => l.hoursOrNotes)?.hoursOrNotes ?? '';
  const foundPractice = parsed.leads.find((l) => l.practiceAreas)?.practiceAreas ?? '';

  return {
    email: lead.email || foundEmail,
    phone: lead.phone || foundPhone,
    fullName: lead.fullName || primaryContact.fullName,
    contactRole: lead.contactRole || primaryContact.contactRole,
    hoursOrNotes: lead.hoursOrNotes || normalizeWhitespace(foundHours),
    practiceAreas: lead.practiceAreas || normalizeWhitespace(foundPractice),
  };
}

export async function enrichSingleLeadFromWebsite(
  lead: DirectoryLead,
  options: {
    proxyEndpoint?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {}
): Promise<{ lead: DirectoryLead; enriched: boolean; note?: string }> {
  const website = (lead.website ?? '').trim();
  if (!website || !/^https?:\/\//i.test(website)) {
    return { lead, enriched: false };
  }

  const needsContact = !lead.email || !lead.phone || !lead.fullName;
  if (!needsContact) {
    return { lead, enriched: false };
  }

  if (options.signal?.aborted) {
    return { lead, enriched: false };
  }

  const homeFetch = await fetchDirectoryViaProxy(website, {
    proxyEndpoint: options.proxyEndpoint,
    fetchImpl: options.fetchImpl,
  });

  if (!homeFetch.ok) {
    return {
      lead,
      enriched: false,
      note:
        homeFetch.robotsStatus === 'disallowed'
          ? `Website enrichment skipped (robots.txt disallowed for ${website})`
          : `Website enrichment skipped (${homeFetch.error ?? 'fetch failed'})`,
    };
  }

  const homePatch = extractDetailsFromWebsiteHtml(
    homeFetch.html,
    lead,
    homeFetch.finalUrl || website
  );
  let updated: DirectoryLead = { ...lead, ...homePatch };

  const stillMissing = !updated.email || !updated.fullName;
  if (stillMissing && !options.signal?.aborted) {
    const contactUrl = extractCandidateContactUrl(
      homeFetch.html,
      homeFetch.finalUrl || website
    );
    if (contactUrl) {
      const subFetch = await fetchDirectoryViaProxy(contactUrl, {
        proxyEndpoint: options.proxyEndpoint,
        fetchImpl: options.fetchImpl,
      });
      if (subFetch.ok) {
        const subPatch = extractDetailsFromWebsiteHtml(
          subFetch.html,
          updated,
          subFetch.finalUrl || contactUrl
        );
        updated = { ...updated, ...subPatch };
      }
    }
  }

  const changed =
    updated.email !== lead.email ||
    updated.phone !== lead.phone ||
    updated.fullName !== lead.fullName ||
    updated.contactRole !== lead.contactRole;

  return {
    lead: {
      ...updated,
      isValid: Boolean(
        (updated.companyOrFirm || updated.fullName) &&
          (updated.phone || updated.email || updated.address)
      ),
    },
    enriched: changed,
  };
}
