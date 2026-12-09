import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as XLSX from 'xlsx';

import {
  ComplianceFetcher,
  IMPORTER_USER_AGENT,
  deleteSavedDirectoryLead,
  evaluateRobotsPolicy,
  fetchDirectoryViaProxy,
  fetchSavedDirectoryLeads,
  parseRetryAfterMs,
  parseRobotsTxt,
  saveDirectoryLeadsToDb,
  searchGooglePlacesViaProxy,
  searchPlacesLeads,
  validateTargetUrl,
} from '../src/directory-importer/complianceFetcher.ts';
import { getDirectoryApiBaseUrl } from '../src/directory-importer/apiConfig.ts';
import {
  DEFAULT_EXTRACTION_CONFIG,
  detectDirectoryListingSummary,
  extractSearchHintFromUrl,
  formatPhoneForLocale,
  isRfcValidEmail,
  parseDirectoryHtml,
  parseDirectorySnapshots,
  resolveLocale,
  selectPrimaryContact,
} from '../src/directory-importer/structuredParser.ts';
import { enrichSingleLeadFromWebsite } from '../src/directory-importer/websiteEnricher.ts';
import {
  mapGooglePlaceToLead,
  searchGooglePlacesLeads,
} from '../../backend/src/directory-importer/googlePlaces.ts';
import { deduplicateLeads } from '../src/directory-importer/deduplicator.ts';
import {
  MISSING_FIELD_PLACEHOLDER,
  buildCombinedWorkbook,
  buildDirectoryLeadsCsv,
  buildDirectoryLeadsTsv,
  buildSelectedDirectoryWorkbook,
  mergeDirectoryLeadsIntoProfiles,
  sanitizeExportFileName,
} from '../src/directory-importer/excelBridge.ts';
import type { ProfileRecord } from '../src/profileGenerator.ts';
import type { DirectoryLead } from '../src/directory-importer/types.ts';
import { onRequest } from '../functions/api/directory-importer/[[route]].ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixturePath = join(
  __dirname,
  '..',
  'src',
  'directory-importer',
  'fixtures',
  'directory-sample.html'
);
const SAMPLE_HTML = readFileSync(fixturePath, 'utf8');

describe('Compliant Directory Lead Importer', () => {
  it('validates HTTP/HTTPS URLs and rejects SSRF / private / non-HTTP targets', () => {
    const blockedUrls = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'ftp://example.com/list.html',
      'http://localhost:8080/directory',
      'http://127.0.0.1/directory',
      'http://10.0.0.5/internal',
      'http://172.16.10.4/internal',
      'http://192.168.1.25/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/directory',
      'http://[fe80::1]/directory',
      'http://[fc00::1]/directory',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://internal-service/leads',
      'https://user:pass@example.com/leads',
    ];

    for (const badUrl of blockedUrls) {
      const res = validateTargetUrl(badUrl);
      assert.equal(res.valid, false, `Expected SSRF/URL guard to reject ${badUrl}`);
      assert.ok(res.error && res.error.length > 0);
    }

    const validRes = validateTargetUrl('https://directory.example.org/attorneys?state=CO');
    assert.equal(validRes.valid, true);
    assert.equal(
      validRes.normalizedUrl,
      'https://directory.example.org/attorneys?state=CO'
    );
  });

  it('enforces robots.txt disallow rules, caches robots.txt, and blocks DNS-rebinding private IPs', async () => {
    let targetFetchAttempted = false;
    let robotsFetchCount = 0;
    const seenUserAgents: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenUserAgents.push(headers.get('user-agent') ?? '');

      if (url === 'https://bar.example.org/robots.txt') {
        robotsFetchCount++;
        return new Response(
          [
            'User-agent: *',
            'Disallow: /private/',
            'Allow: /public/',
            'Crawl-delay: 3',
          ].join('\n'),
          { status: 200, headers: { 'content-type': 'text/plain' } }
        );
      }

      targetFetchAttempted = true;
      return new Response('<html><body><main>OK</main></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    const recordedSleeps: number[] = [];
    let virtualNow = 10_000;
    const fetcher = new ComplianceFetcher({
      fetchImpl: mockFetch,
      sleep: async (ms) => {
        recordedSleeps.push(ms);
        virtualNow += ms;
      },
      now: () => virtualNow,
      resolveHostIps: async () => ['93.184.216.34'],
    });

    // Disallowed path must stop before fetching target URL
    const disallowedResult = await fetcher.fetchCompliantUrl(
      'https://bar.example.org/private/members'
    );
    assert.equal(disallowedResult.ok, false);
    assert.equal(disallowedResult.robotsAllowed, false);
    assert.equal(targetFetchAttempted, false);
    assert.match(disallowedResult.error ?? '', /HTML Snapshot/i);
    assert.equal(seenUserAgents[0], IMPORTER_USER_AGENT);

    // Allowed path reuses cached robots.txt and honors Crawl-Delay (3000ms >= 2000ms)
    const allowedResult = await fetcher.fetchCompliantUrl(
      'https://bar.example.org/public/attorneys'
    );
    assert.equal(allowedResult.ok, true);
    assert.equal(allowedResult.robotsAllowed, true);
    assert.equal(robotsFetchCount, 1);
    assert.equal(targetFetchAttempted, true);
    assert.ok(recordedSleeps.some((ms) => ms >= 3000));

    // DNS resolution to private RFC1918 IP must be blocked
    const dnsBlockedFetcher = new ComplianceFetcher({
      fetchImpl: mockFetch,
      resolveHostIps: async () => ['10.12.0.99'],
    });
    const dnsRes = await dnsBlockedFetcher.fetchCompliantUrl(
      'https://rebind.example.org/directory'
    );
    assert.equal(dnsRes.ok, false);
    assert.equal(dnsRes.status, 403);
    assert.match(dnsRes.error ?? '', /non-public IP/i);
  });

  it('applies exponential backoff respecting Retry-After on 429/503 and blocks private redirects', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    let clock = 50_000;

    const retryFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nAllow: /\n', { status: 200 });
      }
      attempts++;
      if (attempts === 1) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '4' },
        });
      }
      if (attempts === 2) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response('<html><main><p>Success</p></main></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    const fetcher = new ComplianceFetcher({
      fetchImpl: retryFetch,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      maxRetries: 2,
    });

    const result = await fetcher.fetchCompliantUrl('https://ratelimit.example.org/list');
    assert.equal(result.ok, true);
    assert.equal(attempts, 3);
    // First wait is 2000ms polite delay after robots.txt, second is 4000ms Retry-After,
    // third is >= 2000ms polite delay + exponential backoff 8000ms for 503
    assert.ok(sleeps.includes(4000));
    assert.ok(sleeps.some((s) => s >= 8000));

    // Redirect to localhost must be blocked
    const redirectFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/robots.txt')) {
        return new Response('', { status: 404 });
      }
      return new Response('', {
        status: 302,
        headers: { Location: 'http://127.0.0.1:9000/secret' },
      });
    };
    const redirFetcher = new ComplianceFetcher({
      fetchImpl: redirectFetch,
      sleep: async () => {},
    });
    const redirRes = await redirFetcher.fetchCompliantUrl('https://redir.example.org/go');
    assert.equal(redirRes.ok, false);
    assert.equal(redirRes.status, 403);
    assert.match(redirRes.error ?? '', /Redirect blocked by SSRF guard/i);

    // Retry-After HTTP-date parsing
    const nowMs = Date.parse('Mon, 07 Dec 2026 12:00:00 GMT');
    assert.equal(
      parseRetryAfterMs('Mon, 07 Dec 2026 12:00:06 GMT', nowMs),
      6000
    );
    const groups = parseRobotsTxt('User-agent: LeadGenerator-Importer\nDisallow: /admin\n');
    assert.equal(evaluateRobotsPolicy(groups, '/admin/users').allowed, false);
    assert.equal(evaluateRobotsPolicy(groups, '/directory').allowed, true);
  });

  it('extracts JSON-LD and semantic HTML from fixture, formats US/UK/Spain phones, and deduplicates', () => {
    const parsed = parseDirectoryHtml(SAMPLE_HTML, {
      locale: 'auto',
      sourceUrl: 'https://directory.example.org/fixture',
    });

    assert.equal(parsed.robotsAllowed, true);
    // 5 total leads in fixture (2 JSON-LD + 3 visible semantic cards), 1 duplicate -> 4 unique
    assert.equal(parsed.duplicatesSkipped, 1);
    assert.equal(parsed.leads.length, 4);

    // Hidden trap cards must be ignored
    assert.equal(
      parsed.leads.some((l) => l.fullName.includes('Hidden')),
      false
    );

    const elena = parsed.leads.find((l) => l.fullName === 'Elena Vance');
    assert.ok(elena);
    assert.equal(elena.companyOrFirm, 'Summit Peak Counsel LLP');
    assert.equal(elena.phone, '+1 (303) 555-0142');
    assert.equal(elena.email, 'elena.vance@summitpeaklaw.com');
    assert.equal(elena.locale, 'US');
    assert.match(elena.address, /1700 Lincoln St Suite 2200, Denver, CO 80203/);

    const arthur = parsed.leads.find((l) => l.fullName === 'Arthur Pendelton');
    assert.ok(arthur);
    assert.equal(arthur.companyOrFirm, 'Thames Chambers Ltd');
    assert.equal(arthur.phone, '+44 20 7946 0958');
    assert.equal(arthur.locale, 'UK');

    const carlos = parsed.leads.find((l) => l.fullName === 'Carlos Mendoza');
    assert.ok(carlos);
    assert.equal(carlos.companyOrFirm, 'Mendoza & Asociados Abogados S.L.');
    assert.equal(carlos.phone, '+34 912 345 678');
    assert.equal(carlos.locale, 'ES');
    assert.equal(carlos.email, 'cmendoza@mendozaabogados.es');

    const marcus = parsed.leads.find((l) => l.fullName === 'Marcus Sterling');
    assert.ok(marcus);
    assert.equal(marcus.phone, '+1 (303) 555-0199');
    assert.equal(marcus.locale, 'US');
  });

  it('normalizes US, UK, and Spain phone formats and auto-detects locales accurately', () => {
    assert.equal(formatPhoneForLocale('(212) 555-0188', 'US').formatted, '+1 (212) 555-0188');
    assert.equal(formatPhoneForLocale('1-212-555-0188', 'US').formatted, '+1 (212) 555-0188');
    assert.equal(formatPhoneForLocale('+44 (0) 20 7946 0958', 'UK').formatted, '+44 20 7946 0958');
    assert.equal(formatPhoneForLocale('0161 496 0123', 'UK').formatted, '+44 161 496 0123');
    assert.equal(formatPhoneForLocale('0034 612 345 678', 'ES').formatted, '+34 612 345 678');

    assert.equal(resolveLocale('auto', { address: '10 Downing St, London SW1A 2AA' }), 'UK');
    assert.equal(resolveLocale('auto', { address: 'Calle Serrano 12, 28001 Madrid' }), 'ES');
    assert.equal(resolveLocale('auto', { address: '100 Main St, Austin, TX 78701' }), 'US');
  });

  it('deduplicates against both incoming rows and active generated US leads', () => {
    const activeProfiles: ProfileRecord[] = [
      {
        rawPhone: '3035550100',
        formattedPhone: '(303) 555-0100',
        phoneValid: true,
        firstName: 'Jordan',
        lastName: 'Blake',
        streetAddress: '100 Broadway',
        city: 'Denver',
        state: 'CO',
        zipCode: '80203',
        addressValid: true,
      },
    ];

    const incoming: DirectoryLead[] = [
      {
        id: '1',
        fullName: '  Jordan   Blake ',
        companyOrFirm: 'Blake Law PC',
        phone: '+1 (303) 555-0100', // Matches active generated lead phone!
        email: 'jordan@blakelaw.com',
        address: '100 Broadway, Denver, CO 80203',
        locale: 'US',
        sourceUrl: 'snapshot',
      },
      {
        id: '2',
        fullName: 'Sarah Connor',
        companyOrFirm: 'Cyberdyne Legal LLP',
        phone: '+1 (303) 555-0155',
        email: 'Sarah@CyberdyneLegal.com',
        address: '200 Market St, Denver, CO 80202',
        locale: 'US',
        sourceUrl: 'snapshot',
      },
      {
        id: '3',
        fullName: 'sarah   connor',
        companyOrFirm: 'cyberdyne legal llp', // Duplicate name + firm
        phone: '+1 (303) 555-0166',
        email: 'alt@cyberdynelegal.com',
        address: '200 Market St, Denver, CO 80202',
        locale: 'US',
        sourceUrl: 'snapshot',
      },
      {
        id: '4',
        fullName: 'Another Attorney',
        companyOrFirm: 'Different Firm',
        phone: '+1 (303) 555-0177',
        email: 'sarah@cyberdynelegal.com', // Duplicate normalized email
        address: '300 Market St, Denver, CO 80202',
        locale: 'US',
        sourceUrl: 'snapshot',
      },
    ];

    const result = deduplicateLeads(incoming, activeProfiles);
    assert.equal(result.leads.length, 1);
    assert.equal(result.leads[0].fullName, 'Sarah Connor');
    assert.equal(result.leads[0].email, 'sarah@cyberdynelegal.com');
    assert.equal(result.duplicatesSkipped, 3);
  });

  it('builds and verifies a combined .xlsx workbook with US profiles + 5 fixture leads (1 duplicate)', async () => {
    const activeUsProfiles: ProfileRecord[] = [
      {
        rawPhone: '3035550100',
        formattedPhone: '(303) 555-0100',
        phoneValid: true,
        firstName: 'Alex',
        lastName: 'Mercer',
        streetAddress: '123 Colfax Ave',
        city: 'Denver',
        state: 'CO',
        zipCode: '80202',
        addressValid: true,
      },
      {
        rawPhone: '3035550101',
        formattedPhone: '(303) 555-0101',
        phoneValid: true,
        firstName: 'Taylor',
        lastName: 'Reed',
        streetAddress: '456 Blake St',
        city: 'Denver',
        state: 'CO',
        zipCode: '80205',
        addressValid: true,
      },
    ];

    const parsed = parseDirectoryHtml(SAMPLE_HTML, {
      locale: 'auto',
      sourceUrl: 'https://directory.example.org/fixture',
      activeProfiles: activeUsProfiles,
    });

    assert.equal(parsed.duplicatesSkipped, 1);
    assert.equal(parsed.leads.length, 4);

    const wb = await buildCombinedWorkbook(activeUsProfiles, parsed.leads);
    const tmpXlsxPath = join(__dirname, 'tmp-combined-verify.xlsx');

    try {
      const xlsxBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      writeFileSync(tmpXlsxPath, xlsxBuffer);
      const reopened = XLSX.read(readFileSync(tmpXlsxPath), { type: 'buffer' });

      assert.deepEqual(reopened.SheetNames, ['Profiles', 'Directory Leads']);

      const profileRows = XLSX.utils.sheet_to_json<Record<string, string>>(
        reopened.Sheets['Profiles']
      );
      assert.equal(profileRows.length, 2);
      assert.deepEqual(Object.keys(profileRows[0]), [
        'Phone Number (Raw)',
        'Phone Number (Formatted)',
        'Phone Valid',
        'First Name',
        'Last Name',
        'Street Address',
        'City',
        'State',
        'ZIP Code',
        'Address Valid',
      ]);
      assert.equal(profileRows[0]['Phone Number (Raw)'], '3035550100');

      const dirRows = XLSX.utils.sheet_to_json<Record<string, string>>(
        reopened.Sheets['Directory Leads']
      );
      assert.equal(dirRows.length, 4);
      assert.deepEqual(Object.keys(dirRows[0]), [
        'Company / Law Firm Name',
        'Role / Title',
        'Contact Name',
        'Phone Number',
        'Practice Areas / What They Do',
        'Email Address',
        'Physical Address',
        'Website URL',
        'Hours / Notes',
        'Source URL',
        'Locale',
        'Status',
      ]);

      const madridRow = dirRows.find((r) => r['Contact Name'] === 'Carlos Mendoza');
      assert.ok(madridRow);
      assert.equal(madridRow['Phone Number'], '+34 912 345 678');
      assert.equal(madridRow['Locale'], 'ES');
    } finally {
      try {
        unlinkSync(tmpXlsxPath);
      } catch {
        // ignore cleanup error
      }
    }

    // Verify merge bridge preserves existing profiles and appends unique directory leads once
    const merge1 = mergeDirectoryLeadsIntoProfiles(activeUsProfiles, parsed.leads);
    assert.equal(merge1.addedCount, 4);
    assert.equal(merge1.merged.length, 6);

    const merge2 = mergeDirectoryLeadsIntoProfiles(merge1.merged, parsed.leads);
    assert.equal(merge2.addedCount, 0);
    assert.equal(merge2.merged.length, 6);
  });

  it('routes browser URL imports through the CORS-safe proxy and surfaces SSRF & robots blocks', async () => {
    let proxyCalled = false;
    const blockedRes = await fetchDirectoryViaProxy('http://192.168.1.10/admin', {
      proxyEndpoint: '/api/directory-importer/fetch',
      fetchImpl: async () => {
        proxyCalled = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(proxyCalled, false);
    assert.match(blockedRes.error ?? '', /SSRF guard/i);

    const okRes = await fetchDirectoryViaProxy('https://bar.example.org/attorneys', {
      proxyEndpoint: '/api/directory-importer/fetch',
      fetchImpl: async (input, init) => {
        proxyCalled = true;
        assert.equal(input, '/api/directory-importer/fetch');
        assert.equal(init?.method, 'POST');
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: 'https://bar.example.org/attorneys',
            contentType: 'text/html',
            html: SAMPLE_HTML,
            robotsAllowed: true,
            crawlDelayMs: 2000,
            warnings: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });
    assert.equal(proxyCalled, true);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.robotsAllowed, true);
    assert.ok(okRes.html.includes('Elena Vance'));
  });

  it('defaults to same-origin API base URL and exercises D1 save/load/delete client wrappers', async () => {
    assert.equal(getDirectoryApiBaseUrl(), '');

    const parsed = parseDirectoryHtml(SAMPLE_HTML, {
      locale: 'auto',
      sourceUrl: 'https://directory.example.org/fixture',
    });

    const saveRes = await saveDirectoryLeadsToDb(parsed.leads, {
      baseUrl: 'https://lead-generator.abdulahadbutt420.workers.dev',
      fetchImpl: async (input, init) => {
        assert.equal(
          input,
          'https://lead-generator.abdulahadbutt420.workers.dev/api/directory-importer/leads/save'
        );
        assert.equal(init?.method, 'POST');
        return new Response(
          JSON.stringify({
            ok: true,
            savedCount: 4,
            skippedCount: 0,
            savedLeads: parsed.leads.map((l, idx) => ({
              id: `uuid-${idx + 1}`,
              originalId: l.id,
              dedupeKey: `k-${idx + 1}`,
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.savedCount, 4);
    assert.equal(saveRes.savedLeads?.[0].id, 'uuid-1');

    const loadRes = await fetchSavedDirectoryLeads({
      baseUrl: 'https://lead-generator.abdulahadbutt420.workers.dev',
      fetchImpl: async (input) => {
        assert.equal(
          input,
          'https://lead-generator.abdulahadbutt420.workers.dev/api/directory-importer/leads'
        );
        return new Response(
          JSON.stringify({
            ok: true,
            leads: [
              {
                id: 'uuid-1',
                fullName: 'Elena Vance',
                companyOrFirm: 'Summit Peak Counsel LLP',
                phone: '+1 (303) 555-0142',
                email: 'elena.vance@summitpeaklaw.com',
                address: '1700 Lincoln St Suite 2200, Denver, CO 80203, US',
                locale: 'US',
                sourceUrl: 'https://directory.example.org/fixture',
                createdAt: '2026-12-07T15:00:00Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });
    assert.equal(loadRes.ok, true);
    assert.equal(loadRes.leads.length, 1);
    assert.equal(loadRes.leads[0].persistedInD1, true);
    assert.equal(loadRes.leads[0].fullName, 'Elena Vance');

    const delRes = await deleteSavedDirectoryLead('uuid-1', {
      baseUrl: 'https://lead-generator.abdulahadbutt420.workers.dev',
      fetchImpl: async (input, init) => {
        assert.equal(
          input,
          'https://lead-generator.abdulahadbutt420.workers.dev/api/directory-importer/leads/uuid-1'
        );
        assert.equal(init?.method, 'DELETE');
        return new Response(JSON.stringify({ ok: true, deleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
  });

  it('enforces maxLeads and requiredFields/skipIncompleteRows filtering cleanly', () => {
    const htmlWithIncomplete = `
      <!doctype html>
      <html><body><main>
        <article>
          <h2>Complete Lead A</h2>
          <p class="firm-name">Alpha Law LLP</p>
          <a href="tel:+13035550111">(303) 555-0111</a>
          <a href="mailto:a@alphalaw.com">a@alphalaw.com</a>
        </article>
        <article>
          <h2>No Email Lead B</h2>
          <p class="firm-name">Beta Legal LLC</p>
          <a href="tel:+13035550112">(303) 555-0112</a>
        </article>
        <article>
          <h2>Complete Lead C</h2>
          <p class="firm-name">Gamma Counsel PC</p>
          <a href="tel:+13035550113">(303) 555-0113</a>
          <a href="mailto:c@gammacounsel.com">c@gammacounsel.com</a>
        </article>
      </main></body></html>
    `;

    // Flagging without skipping
    const flaggedRes = parseDirectoryHtml(htmlWithIncomplete, {
      locale: 'US',
      config: {
        requiredFields: ['email', 'phone'],
        skipIncompleteRows: false,
      },
    });
    assert.equal(flaggedRes.leads.length, 3);
    assert.equal(flaggedRes.filteredIncompleteCount, 0);
    const incompleteLead = flaggedRes.leads.find((l) => l.fullName === 'No Email Lead B');
    assert.ok(incompleteLead);
    assert.equal(incompleteLead.isValid, false);
    assert.deepEqual(incompleteLead.missingRequiredFields, ['email']);

    // Filtering incomplete rows when skipIncompleteRows = true
    const skippedRes = parseDirectoryHtml(htmlWithIncomplete, {
      locale: 'US',
      config: {
        requiredFields: ['email', 'phone'],
        skipIncompleteRows: true,
      },
    });
    assert.equal(skippedRes.leads.length, 2);
    assert.equal(skippedRes.filteredIncompleteCount, 1);
    assert.ok(
      skippedRes.warnings.some((w) =>
        w.includes('Filtered 1 lead missing required fields: email, phone')
      )
    );

    // Enforcing maxLeads after deduplication on fixture (4 unique -> limit 2)
    const limitedRes = parseDirectoryHtml(SAMPLE_HTML, {
      locale: 'auto',
      sourceUrl: 'https://directory.example.org/fixture',
      config: { maxLeads: 2 },
    });
    assert.equal(limitedRes.leads.length, 2);
    assert.equal(limitedRes.totalFoundBeforeLimit, 4);
    assert.ok(
      limitedRes.warnings.some((w) => w.includes('Showing 2 of 4 extracted leads'))
    );
  });

  it('exports dynamic selected-column .xlsx with string phone cells, UTF-8 CSV, and Google Sheets TSV', async () => {
    const parsed = parseDirectoryHtml(SAMPLE_HTML, {
      locale: 'auto',
      sourceUrl: 'https://directory.example.org/fixture',
    });

    const selectedFields: ('fullName' | 'phone' | 'email')[] = [
      'fullName',
      'phone',
      'email',
    ];

    // 1. Selected-column .xlsx with Google Sheets-safe text cells (t === 's')
    const wb = await buildSelectedDirectoryWorkbook(parsed.leads, selectedFields);
    const xlsxBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const reopened = XLSX.read(xlsxBuffer, { type: 'buffer', cellNF: true });
    const ws = reopened.Sheets['Directory Leads'];
    assert.ok(ws);

    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(ws);
    assert.equal(rows.length, 4);
    assert.deepEqual(Object.keys(rows[0]), [
      'Contact Name',
      'Phone Number',
      'Email Address',
    ]);

    // Verify phone cells B2..B5 are strictly stored as string cells (t === 's')
    for (let r = 2; r <= 5; r++) {
      const cell = ws[`B${r}`] as XLSX.CellObject | undefined;
      assert.ok(cell, `Expected cell B${r} to exist`);
      assert.equal(cell.t, 's', `Expected phone cell B${r} to have string type 's'`);
      assert.match(String(cell.v), /^\+(1|44|34)\s/);
    }

    // 2. UTF-8 BOM RFC-4180 CSV export with Spanish address accents & commas
    const csv = buildDirectoryLeadsCsv(parsed.leads, ['fullName', 'phone', 'address']);
    assert.equal(csv.startsWith('\uFEFF'), true);
    assert.ok(csv.includes('Contact Name,Phone Number,Physical Address'));
    assert.ok(csv.includes('"+1 (303) 555-0142"') || csv.includes('+1 (303) 555-0142'));
    assert.ok(csv.includes('"Calle de Alcalá 45, 28014 Madrid, Spain"'));

    // 3. Google Sheets TSV export with selected headers
    const tsv = buildDirectoryLeadsTsv(parsed.leads, selectedFields);
    const tsvLines = tsv.split('\n');
    assert.equal(tsvLines.length, 5);
    assert.equal(tsvLines[0], 'Contact Name\tPhone Number\tEmail Address');
    assert.ok(tsvLines.some((line) => line.includes('+44 20 7946 0958')));
    assert.ok(tsvLines.some((line) => line.includes('+34 912 345 678')));

    // 4. Full 10-column .xlsx header order check
    const fullWb = await buildSelectedDirectoryWorkbook(parsed.leads, [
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
    ]);
    const fullBuf = XLSX.write(fullWb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const fullReopened = XLSX.read(fullBuf, { type: 'buffer' });
    const fullRows = XLSX.utils.sheet_to_json<Record<string, string>>(
      fullReopened.Sheets['Directory Leads']
    );
    assert.deepEqual(Object.keys(fullRows[0]), [
      'Company / Law Firm Name',
      'Role / Title',
      'Contact Name',
      'Phone Number',
      'Practice Areas / What They Do',
      'Email Address',
      'Physical Address',
      'Website URL',
      'Hours / Notes',
      'Source URL',
    ]);
    const phoneD2 = fullReopened.Sheets['Directory Leads']['D2'] as XLSX.CellObject;
    assert.equal(phoneD2.t, 's');
  });

  it('resolves leadership priority (CEO > Co-Founder > Founder > untitled) cleanly', () => {
    assert.deepEqual(
      selectPrimaryContact([
        { name: 'Alice', role: 'Founder' },
        { name: 'Bob', role: 'Co-Founder' },
        { name: 'Carol', role: 'Chief Executive Officer' },
      ]),
      { fullName: 'Carol', contactRole: 'CEO' }
    );

    assert.deepEqual(
      selectPrimaryContact([
        { name: 'Alice', role: 'Founding Attorney' },
        { name: 'Bob', role: 'Cofounder' },
      ]),
      { fullName: 'Bob', contactRole: 'Co-Founder' }
    );

    assert.deepEqual(
      selectPrimaryContact([{ name: 'Lisa R. Kane', role: 'Founder' }]),
      { fullName: 'Lisa R. Kane', contactRole: 'Founder' }
    );

    assert.deepEqual(selectPrimaryContact([{ name: 'Jordan Lee' }]), {
      fullName: 'Jordan Lee',
      contactRole: '',
    });

    assert.deepEqual(
      selectPrimaryContact([
        { name: 'First Person', role: 'Partner' },
        { name: 'Second Person', role: 'Associate' },
      ]),
      { fullName: 'First Person', contactRole: 'Partner' }
    );

    assert.deepEqual(selectPrimaryContact([]), { fullName: '', contactRole: '' });
  });

  it('ignores Email Us / Send a message links, detects Results 1 to 20 of 27, and enriches from firm site', async () => {
    const directoryPageHtml = `
      <!doctype html><html><body><main>
        <article class="firm-card">
          <h2>Lisa Kane and Associates</h2>
          <p>Employment Rights Lawyers Serving Yorkville, IL</p>
          <address>980 North Michigan Avenue, Suite 1080, Chicago, IL 60611</address>
          <a href="tel:312-606-0383">312-606-0383</a>
          <a href="/contact#send">Email Us</a>
          <a href="https://www.lisakaneassociates.com/">Visit Website</a>
          <p>Hours: 8:00 a.m. - 5:00 p.m.; Appointments: Weekday</p>
        </article>
        <p>Results 1 to 20 of 27</p>
      </main></body></html>
    `;

    assert.equal(isRfcValidEmail('Email Us'), false);
    assert.equal(isRfcValidEmail('Send a message'), false);
    assert.equal(isRfcValidEmail('avatar@2x.png'), false);
    assert.equal(isRfcValidEmail('lisakane@sbcglobal.net'), true);

    const summary = detectDirectoryListingSummary(directoryPageHtml);
    assert.equal(summary.currentPageCount, 1);
    assert.equal(summary.totalDirectoryCount, 27);
    assert.equal(summary.rangeLabel, 'Results 1 to 20 of 27');

    const parsed = parseDirectoryHtml(directoryPageHtml, {
      locale: 'US',
      sourceUrl: 'https://lawyers.findlaw.com/yorkville',
    });
    assert.equal(parsed.leads.length, 1);
    assert.equal(parsed.leads[0].companyOrFirm, 'Lisa Kane and Associates');
    assert.equal(parsed.leads[0].email, '');
    assert.equal(parsed.leads[0].website, 'https://www.lisakaneassociates.com/');
    assert.equal(
      parsed.leads[0].hoursOrNotes,
      '8:00 a.m. - 5:00 p.m.; Appointments: Weekday'
    );

    const firmSiteHtml = `
      <!doctype html><html><body><main>
        <h1>Lisa Kane &amp; Associates</h1>
        <p>Founding attorney Lisa R. Kane represents employees across Illinois.</p>
        <footer>
          <a href="tel:3126060383">Call Us: 312-606-0383</a>
          <a href="mailto:lisakane@sbcglobal.net">Email Us: lisakane@sbcglobal.net</a>
          <a href="/contact">Send a Message</a>
        </footer>
      </main></body></html>
    `;

    const enrichedRes = await enrichSingleLeadFromWebsite(parsed.leads[0], {
      proxyEndpoint: '/api/directory-importer/fetch',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: 'https://www.lisakaneassociates.com/',
            contentType: 'text/html',
            html: firmSiteHtml,
            robotsAllowed: true,
            robotsStatus: 'allowed',
            crawlDelayMs: 2000,
            warnings: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        ),
    });

    assert.equal(enrichedRes.enriched, true);
    assert.equal(enrichedRes.lead.email, 'lisakane@sbcglobal.net');
    assert.equal(enrichedRes.lead.fullName, 'Lisa R. Kane');
    assert.equal(enrichedRes.lead.contactRole, 'Founder');
  });

  it('maps Google Places API (New) responses accurately and flags unknown robotsStatus on transport error', async () => {
    const mapped = mapGooglePlaceToLead(
      {
        id: 'ChIJ123',
        displayName: { text: 'Cornfield and Feldman LLP' },
        formattedAddress: '25 E Washington St #1400, Chicago, IL 60602, USA',
        nationalPhoneNumber: '(312) 272-1234',
        internationalPhoneNumber: '+1 312-272-1234',
        websiteUri: 'https://cornfieldandfeldman.com/',
        googleMapsUri: 'https://maps.google.com/?cid=999',
        primaryTypeDisplayName: { text: 'Employment Attorney' },
        regularOpeningHours: {
          weekdayDescriptions: ['Monday: 9:00 AM - 5:00 PM', 'Tuesday: 9:00 AM - 5:00 PM'],
        },
      },
      'Employment Lawyer'
    );

    assert.equal(mapped.companyOrFirm, 'Cornfield and Feldman LLP');
    assert.equal(mapped.phone, '(312) 272-1234');
    assert.equal(mapped.practiceAreas, 'Employment Attorney');
    assert.equal(mapped.website, 'https://cornfieldandfeldman.com/');
    assert.equal(mapped.sourceUrl, 'https://maps.google.com/?cid=999');
    assert.equal(mapped.locale, 'US');
    assert.match(mapped.hoursOrNotes, /Monday: 9:00 AM - 5:00 PM/);

    const placesSearchRes = await searchGooglePlacesLeads(
      { query: 'Employment Lawyer', location: 'Yorkville, IL', maxLeads: 10 },
      'test-api-key',
      {
        fetchImpl: async (input, init) => {
          assert.equal(input, 'https://places.googleapis.com/v1/places:searchText');
          const headers = new Headers(init?.headers);
          assert.equal(headers.get('X-Goog-Api-Key'), 'test-api-key');
          return new Response(
            JSON.stringify({
              places: [
                {
                  id: 'p1',
                  displayName: { text: 'Yorkville Labor Counsel' },
                  formattedAddress: '101 Bridge St, Yorkville, IL 60560',
                  nationalPhoneNumber: '(630) 555-0140',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        },
        sleep: async () => {},
      }
    );
    assert.equal(placesSearchRes.ok, true);
    assert.equal(placesSearchRes.totalFound, 1);
    assert.equal(placesSearchRes.leads[0].companyOrFirm, 'Yorkville Labor Counsel');

    // Client wrapper surfaces 503 missing key clearly
    const missingKeyClient = await searchPlacesLeads(
      { query: 'Lawyer', location: 'Yorkville, IL' },
      {
        baseUrl: 'https://lead-generator.abdulahadbutt420.workers.dev',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: 'GOOGLE_PLACES_API_KEY secret is not configured on the Worker.',
            }),
            { status: 503, headers: { 'content-type': 'application/json' } }
          ),
      }
    );
    assert.equal(missingKeyClient.ok, false);
    assert.equal(missingKeyClient.status, 503);
    assert.match(missingKeyClient.error ?? '', /GOOGLE_PLACES_API_KEY/);

    // Transport error on proxy fetch must report robotsStatus: 'unknown' (NEVER 'allowed')
    const failedProxy = await fetchDirectoryViaProxy('https://lawyers.findlaw.com/test', {
      proxyEndpoint: 'https://lead-generator.abdulahadbutt420.workers.dev/api/directory-importer/fetch',
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    assert.equal(failedProxy.ok, false);
    assert.equal(failedProxy.robotsAllowed, false);
    assert.equal(failedProxy.robotsStatus, 'unknown');
    assert.match(failedProxy.error ?? '', /CORS\/Network error/i);
  });

  it('uses ----- placeholders in Excel/CSV/TSV, defaults skipIncompleteRows to false, and forwards X-Google-Places-Key', async () => {
    assert.equal(MISSING_FIELD_PLACEHOLDER, '-----');
    assert.equal(DEFAULT_EXTRACTION_CONFIG.skipIncompleteRows, false);

    const partialLead: DirectoryLead = {
      id: 'partial-1',
      companyOrFirm: 'Acme Legal Group',
      contactRole: '',
      fullName: '',
      phone: '(630) 555-0199',
      practiceAreas: 'Employment Law',
      email: '',
      address: '',
      website: '',
      hoursOrNotes: '',
      locale: 'US',
      sourceUrl: 'https://lawyers.findlaw.com/profile/acme',
      sourceType: 'url',
    };

    const wb = await buildSelectedDirectoryWorkbook([partialLead], [
      'companyOrFirm',
      'fullName',
      'phone',
      'email',
      'address',
      'sourceUrl',
    ]);
    const sheet = wb.Sheets['Directory Leads'];
    assert.equal(sheet['A2']?.v, 'Acme Legal Group');
    assert.equal(sheet['B2']?.v, '-----');
    assert.equal(sheet['B2']?.t, 's');
    assert.equal(sheet['B2']?.z, '@');
    assert.equal(sheet['C2']?.v, '(630) 555-0199');
    assert.equal(sheet['D2']?.v, '-----');
    assert.equal(sheet['E2']?.v, '-----');

    const csv = buildDirectoryLeadsCsv([partialLead], ['companyOrFirm', 'fullName', 'phone', 'email']);
    assert.match(csv, /Acme Legal Group,-----,\(630\) 555-0199,-----/);

    const tsv = buildDirectoryLeadsTsv([partialLead], ['companyOrFirm', 'fullName', 'phone', 'email']);
    assert.match(tsv, /Acme Legal Group\t-----\t\(630\) 555-0199\t-----/);

    let sentKey: string | null = null;
    const keyForwardRes = await searchGooglePlacesViaProxy(
      { query: 'Employment Lawyer', location: 'Yorkville, IL', maxLeads: 5 },
      {
        baseUrl: 'https://lead-generator.abdulahadbutt420.workers.dev',
        apiKey: 'AIzaTestDynamicKey123',
        fetchImpl: async (_input, init) => {
          const headers = new Headers(init?.headers);
          sentKey = headers.get('X-Google-Places-Key');
          return new Response(JSON.stringify({ ok: true, leads: [], totalFound: 0 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }
    );
    assert.equal(keyForwardRes.ok, true);
    assert.equal(sentKey, 'AIzaTestDynamicKey123');

    const file1Html = `<article class="vcard"><h2 class="firm">First Firm LLP</h2><a href="tel:3125550101">(312) 555-0101</a></article>`;
    const file2Html = `<article class="vcard"><h2 class="firm">Second Firm PC</h2><span class="attorney-name">Elena Vance</span><a href="mailto:elena@secondfirm.example">Email</a></article>`;
    const parsedMulti = [
      ...parseDirectoryHtml(file1Html, {
        sourceUrl: 'page1.html',
        locale: 'US',
        config: DEFAULT_EXTRACTION_CONFIG,
      }).leads,
      ...parseDirectoryHtml(file2Html, {
        sourceUrl: 'page2.html',
        locale: 'US',
        config: DEFAULT_EXTRACTION_CONFIG,
      }).leads,
    ];
    assert.equal(parsedMulti.length, 2);
    assert.equal(parsedMulti[0].companyOrFirm, 'First Firm LLP');
    assert.equal(parsedMulti[0].email, '');
    assert.equal(parsedMulti[1].fullName, 'Elena Vance');
  });

  it('handles Cloudflare Pages Function health, SSRF blocks, API key validation, and unbound D1 fallback', async () => {
    const healthRes = await onRequest({
      request: new Request('https://lead-generator-8wp.pages.dev/api/directory-importer/health'),
      env: {},
    });
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok?: boolean;
      d1Connected?: boolean;
      runtime?: string;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.d1Connected, false);
    assert.equal(healthJson.runtime, 'cloudflare-pages-function');

    const ssrfRes = await onRequest({
      request: new Request('https://lead-generator-8wp.pages.dev/api/directory-importer/fetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1:8080/internal' }),
      }),
      env: {},
    });
    assert.equal(ssrfRes.status, 400);
    const ssrfJson = (await ssrfRes.json()) as { ok?: boolean; error?: string };
    assert.equal(ssrfJson.ok, false);
    assert.match(ssrfJson.error ?? '', /SSRF guard blocked/i);

    const missingKeyRes = await onRequest({
      request: new Request(
        'https://lead-generator-8wp.pages.dev/api/directory-importer/places-search',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'Employment Lawyer', location: 'Yorkville, IL' }),
        }
      ),
      env: {},
    });
    assert.equal(missingKeyRes.status, 400);
    const missingKeyJson = (await missingKeyRes.json()) as { error?: string };
    assert.match(missingKeyJson.error ?? '', /Google Places API/i);

    const leadsRes = await onRequest({
      request: new Request('https://lead-generator-8wp.pages.dev/api/directory-importer/leads'),
      env: {},
    });
    assert.equal(leadsRes.status, 503);
    const leadsJson = (await leadsRes.json()) as { ok?: boolean; error?: string };
    assert.equal(leadsJson.ok, false);
    assert.match(leadsJson.error ?? '', /D1 database is not bound/i);
  });

  it('extracts search hints from URLs and exports multi-card saved HTML to exact 10-column Excel with ----- placeholders', async () => {
    assert.deepEqual(
      extractSearchHintFromUrl(
        'https://lawyers.findlaw.com/employment-law-employee/illinois/yorkville/?keyword=Employment&location=Yorkville%2C+IL%2C+USA'
      ),
      { query: 'Employment Lawyer', location: 'Yorkville, IL' }
    );
    assert.deepEqual(
      extractSearchHintFromUrl(
        'https://lawyers.findlaw.com/employment-law-employee/illinois/yorkville/'
      ),
      { query: 'Employment Lawyer', location: 'Yorkville, IL' }
    );
    assert.deepEqual(
      extractSearchHintFromUrl(
        'https://directory.example.org/search?q=Personal+Injury+Attorney&city=Chicago&state=Illinois'
      ),
      { query: 'Personal Injury Attorney', location: 'Chicago, IL' }
    );

    const savedDirectoryHtml = `
      <main>
        <article class="listing-card">
          <h3><a href="https://lawyers.findlaw.com/profile/cornfield">Cornfield and Feldman LLP</a></h3>
          <a href="tel:3122721234">(312) 272-1234</a>
          <a href="https://cornfieldandfeldman.com">Visit Website</a>
          <a href="/contact/cornfield">Email Us</a>
          <div class="practice-areas">Employment Law, Civil Rights, Labor Law</div>
          <div class="office-address">25 E Washington St #1400, Chicago, IL 60602</div>
          <p>Hours: Mon-Fri 9:00 AM - 5:00 PM</p>
          <div class="team-member"><span>Founder</span><span>Samuel Feldman</span></div>
          <div class="team-member"><span>CEO</span><span>Rachel Korn</span></div>
          <div class="team-member"><span>Co-Founder</span><span>Jordan Lee</span></div>
        </article>
        <article class="listing-card">
          <h3>Prairie State Counsel</h3>
          <p>630-555-0188</p>
          <a href="/contact/prairie">Send a message</a>
          <p>Practice Areas: Wrongful Termination, Wage &amp; Hour</p>
          <address>101 Bridge St Ste 200, Yorkville, IL 60560</address>
          <div class="team-member"><strong>Mike Feldman</strong> — Co-Founder</div>
        </article>
      </main>
    `;

    assert.equal(DEFAULT_EXTRACTION_CONFIG.skipIncompleteRows, false);
    const parsed = parseDirectoryHtml(savedDirectoryHtml, {
      locale: 'US',
      sourceUrl: 'file://saved-directory.html',
      config: DEFAULT_EXTRACTION_CONFIG,
    });

    assert.equal(parsed.leads.length, 2);
    assert.equal(parsed.leads[0].companyOrFirm, 'Cornfield and Feldman LLP');
    assert.equal(parsed.leads[0].contactRole, 'CEO');
    assert.equal(parsed.leads[0].fullName, 'Rachel Korn');
    assert.equal(parsed.leads[0].email, '');
    assert.equal(parsed.leads[0].website, 'https://cornfieldandfeldman.com');
    assert.equal(parsed.leads[0].hoursOrNotes, 'Mon-Fri 9:00 AM - 5:00 PM');
    assert.equal(parsed.leads[0].practiceAreas, 'Employment Law, Civil Rights, Labor Law');

    assert.equal(parsed.leads[1].companyOrFirm, 'Prairie State Counsel');
    assert.equal(parsed.leads[1].contactRole, 'Co-Founder');
    assert.equal(parsed.leads[1].fullName, 'Mike Feldman');
    assert.equal(parsed.leads[1].email, '');
    assert.equal(parsed.leads[1].website, '');

    const wb = await buildSelectedDirectoryWorkbook(
      parsed.leads,
      DEFAULT_EXTRACTION_CONFIG.selectedFields
    );
    const ws = wb.Sheets['Directory Leads'];
    assert.ok(ws);

    const headers = [
      ws['A1']?.v,
      ws['B1']?.v,
      ws['C1']?.v,
      ws['D1']?.v,
      ws['E1']?.v,
      ws['F1']?.v,
      ws['G1']?.v,
      ws['H1']?.v,
      ws['I1']?.v,
      ws['J1']?.v,
    ];
    assert.deepEqual(headers, [
      'Company / Law Firm Name',
      'Role / Title',
      'Contact Name',
      'Phone Number',
      'Practice Areas / What They Do',
      'Email Address',
      'Physical Address',
      'Website URL',
      'Hours / Notes',
      'Source URL',
    ]);

    assert.equal(ws['F2']?.v, '-----');
    assert.equal(ws['F2']?.t, 's');
    assert.equal(ws['F2']?.z, '@');
    assert.equal(ws['F3']?.v, '-----');
    assert.equal(ws['H3']?.v, '-----');
    assert.equal(ws['I3']?.v, '-----');

    // Verify 2-mode UI contains zero Places / API key prompts and defaults mode to 'url' + skipIncompleteRows: false
    const importerDir = join(__dirname, '..', 'src', 'directory-importer');
    const sourceControlsText = readFileSync(join(importerDir, 'ImporterSourceControls.tsx'), 'utf8');
    const statusBannerText = readFileSync(join(importerDir, 'StatusBanner.tsx'), 'utf8');
    const hookText = readFileSync(join(importerDir, 'useDirectoryImporter.ts'), 'utf8');
    assert.ok(!/Live Places Search|Google Places API Key|places-api-key-input/i.test(sourceControlsText));
    assert.ok(!/Search Live via Places API/i.test(statusBannerText));
    assert.match(hookText, /useState<ImportMode>\('url'\)/);
    assert.match(hookText, /skipIncompleteRows:\s*false/);

    // Verify Pages Function returns HTTP 504 JSON cleanly on upstream TimeoutError
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const err = new Error('Signal timed out');
      err.name = 'TimeoutError';
      throw err;
    }) as typeof fetch;
    try {
      const timeoutRes = await onRequest({
        request: new Request('https://lead-generator-8wp.pages.dev/api/directory-importer/fetch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://slow-timeout-test.example/dir' }),
        }),
        env: {},
      });
      assert.equal(timeoutRes.status, 504);
      const timeoutJson = (await timeoutRes.json()) as {
        ok?: boolean;
        robotsStatus?: string;
        error?: string;
      };
      assert.equal(timeoutJson.ok, false);
      assert.equal(timeoutJson.robotsStatus, 'unknown');
      assert.equal(
        timeoutJson.error,
        'Upstream site timed out. Use Paste / Upload Saved HTML for instant extraction.'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('merges multi-file snapshots, extracts Google Maps saved HTML, sanitizes filenames, and preserves static info & OFF defaults', () => {
    const searchHtml = `
      <html>
        <body>
          <div class="directory-card" data-testid="firm-card">
            <h2 class="firm-name"><a href="/firm/kendall-employment">Kendall Employment Law Group</a></h2>
            <div class="practice-areas">Practice Areas: Employment Law, Wrongful Termination</div>
            <a href="tel:6305550192">(630) 555-0192</a>
          </div>
        </body>
      </html>
    `;

    const profileHtml = `
      <html>
        <head>
          <link rel="canonical" href="https://lawyers.example/firm/kendall-employment" />
        </head>
        <body>
          <main class="firm-profile">
            <h1>Kendall Employment Law Group</h1>
            <div class="address">120 E Fox St, Yorkville, IL 60560</div>
            <a href="https://kendallemployment.com" rel="noopener">Visit Website</a>
            <a href="mailto:info@kendallemployment.com">info@kendallemployment.com</a>
            <div class="hours">Office Hours: Mon-Fri 8:30 AM - 5:00 PM</div>
            <section class="attorneys">
              <h3>Attorneys &amp; Staff</h3>
              <div>CEO: Elena Vance</div>
            </section>
          </main>
        </body>
      </html>
    `;

    const merged = parseDirectorySnapshots([
      { html: searchHtml, sourceUrl: 'file://search-results.html' },
      { html: profileHtml, sourceUrl: 'file://kendall-profile.html' },
    ]);

    assert.equal(merged.leads.length, 1);
    assert.equal(merged.leads[0].companyOrFirm, 'Kendall Employment Law Group');
    assert.equal(merged.leads[0].contactRole, 'CEO');
    assert.equal(merged.leads[0].fullName, 'Elena Vance');
    assert.equal(merged.leads[0].email, 'info@kendallemployment.com');
    assert.equal(merged.leads[0].website, 'https://kendallemployment.com');
    assert.match(merged.leads[0].address, /120 E Fox St, Yorkville, IL 60560/);
    assert.match(merged.leads[0].hoursOrNotes ?? '', /8:30 AM - 5:00 PM/);

    const googleMapsHtml = `
      <html>
        <body>
          <div role="feed" aria-label="Results for Employment attorney in Aurora, IL">
            <div role="article" aria-label="Aurora Legal Partners">
              <a class="hfpxzc" aria-label="Aurora Legal Partners" href="https://www.google.com/maps/place/Aurora+Legal+Partners"></a>
              <div class="qBF1Pd fontHeadlineSmall">Aurora Legal Partners</div>
              <div class="W4Efsd"><span>Employment attorney</span></div>
              <div class="W4Efsd"><span class="UsdlK">(630) 555-0144</span></div>
              <button data-item-id="phone:tel:6305550144" aria-label="Phone: (630) 555-0144"></button>
              <button data-item-id="address" aria-label="Address: 45 W Galena Blvd, Aurora, IL 60506"></button>
              <a data-item-id="authority" href="https://auroralegal.example.com" aria-label="Website: auroralegal.example.com">Website</a>
              <div data-item-id="oh" aria-label="Hours: Mon-Fri 9 AM - 5 PM" class="t39EBf">Mon-Fri 9 AM - 5 PM</div>
            </div>
          </div>
        </body>
      </html>
    `;

    const mapsParsed = parseDirectorySnapshots([
      { html: googleMapsHtml, sourceUrl: 'file://google-maps-results.html' },
    ]);
    assert.equal(mapsParsed.leads.length, 1);
    assert.equal(mapsParsed.leads[0].companyOrFirm, 'Aurora Legal Partners');
    assert.equal(mapsParsed.leads[0].phone, '+1 (630) 555-0144');
    assert.match(mapsParsed.leads[0].address, /45 W Galena Blvd, Aurora, IL 60506/);
    assert.equal(mapsParsed.leads[0].website, 'https://auroralegal.example.com');
    assert.match(mapsParsed.leads[0].practiceAreas ?? '', /Employment attorney/);

    const emptyRes = parseDirectorySnapshots([{ html: '   ', sourceUrl: 'file://empty.html' }]);
    assert.equal(emptyRes.leads.length, 0);
    assert.ok(emptyRes.warnings.includes('Upload a saved .html file or paste HTML first.'));

    const zeroCardsRes = parseDirectorySnapshots([
      { html: '<html><body><p>Nothing here</p></body></html>', sourceUrl: 'file://blank.html' },
    ]);
    assert.equal(zeroCardsRes.leads.length, 0);
    assert.ok(
      zeroCardsRes.warnings.includes(
        '0 contact cards found in this HTML—save the fully loaded listing page via Ctrl+S (Webpage, HTML Only).'
      )
    );

    assert.equal(
      sanitizeExportFileName('Yorkville/Employment*Leads.xlsx', 'xlsx'),
      'Yorkville-Employment-Leads.xlsx'
    );
    assert.equal(sanitizeExportFileName('custom_name.xlsx', 'csv'), 'custom_name.csv');
    assert.equal(sanitizeExportFileName('   ', 'xlsx', 'fallback'), 'fallback.xlsx');

    const importerDir = join(__dirname, '..', 'src', 'directory-importer');
    const hookText = readFileSync(join(importerDir, 'useDirectoryImporter.ts'), 'utf8');
    const bannerText = readFileSync(join(importerDir, 'StatusBanner.tsx'), 'utf8');
    const exportBarText = readFileSync(join(importerDir, 'ExportActionBar.tsx'), 'utf8');
    const confirmCardText = readFileSync(join(importerDir, 'ListingConfirmationCard.tsx'), 'utf8');

    assert.equal(DEFAULT_EXTRACTION_CONFIG.skipIncompleteRows, false);
    assert.match(hookText, /skipIncompleteRows:\s*false/);
    assert.match(hookText, /useState<boolean>\(false\)/);
    assert.ok(hookText.includes('saved HTML dropzone above'));
    assert.ok(!hookText.includes('drop it below'));
    assert.ok(bannerText.includes("banner.kind === 'loading'"));
    assert.ok(exportBarText.includes('id="export-filename-input"'));
    assert.ok(confirmCardText.includes('ExtractionProgressBanner'));
    assert.ok(confirmCardText.includes('role="progressbar"'));
  });
});
