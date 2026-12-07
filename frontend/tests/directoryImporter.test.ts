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
  validateTargetUrl,
} from '../src/directory-importer/complianceFetcher.ts';
import { getDirectoryApiBaseUrl } from '../src/directory-importer/apiConfig.ts';
import {
  formatPhoneForLocale,
  parseDirectoryHtml,
  resolveLocale,
} from '../src/directory-importer/structuredParser.ts';
import { deduplicateLeads } from '../src/directory-importer/deduplicator.ts';
import {
  buildCombinedWorkbook,
  buildDirectoryLeadsCsv,
  buildDirectoryLeadsTsv,
  buildSelectedDirectoryWorkbook,
  mergeDirectoryLeadsIntoProfiles,
} from '../src/directory-importer/excelBridge.ts';
import type { ProfileRecord } from '../src/profileGenerator.ts';
import type { DirectoryLead } from '../src/directory-importer/types.ts';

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

  it('builds and verifies a combined .xlsx workbook with US profiles + 5 fixture leads (1 duplicate)', () => {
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

    const wb = buildCombinedWorkbook(activeUsProfiles, parsed.leads);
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
        'Full Name',
        'Firm / Company',
        'Phone Number',
        'Email Address',
        'Physical Address',
        'Locale',
        'Source URL',
        'Status',
      ]);

      const madridRow = dirRows.find((r) => r['Full Name'] === 'Carlos Mendoza');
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

  it('resolves production worker API base URL and exercises D1 save/load/delete client wrappers', async () => {
    assert.equal(
      getDirectoryApiBaseUrl(),
      'https://lead-generator.abdulahadbutt420.workers.dev'
    );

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

  it('exports dynamic selected-column .xlsx with string phone cells, UTF-8 CSV, and Google Sheets TSV', () => {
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
    const wb = buildSelectedDirectoryWorkbook(parsed.leads, selectedFields);
    const xlsxBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const reopened = XLSX.read(xlsxBuffer, { type: 'buffer', cellNF: true });
    const ws = reopened.Sheets['Directory Leads'];
    assert.ok(ws);

    const rows = XLSX.utils.sheet_to_json<Record<string, string>>(ws);
    assert.equal(rows.length, 4);
    assert.deepEqual(Object.keys(rows[0]), [
      'Full Name',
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
    assert.ok(csv.includes('Full Name,Phone Number,Physical Address'));
    assert.ok(csv.includes('"+1 (303) 555-0142"') || csv.includes('+1 (303) 555-0142'));
    assert.ok(csv.includes('"Calle de Alcalá 45, 28014 Madrid, Spain"'));

    // 3. Google Sheets TSV export with selected headers
    const tsv = buildDirectoryLeadsTsv(parsed.leads, selectedFields);
    const tsvLines = tsv.split('\n');
    assert.equal(tsvLines.length, 5);
    assert.equal(tsvLines[0], 'Full Name\tPhone Number\tEmail Address');
    assert.ok(tsvLines.some((line) => line.includes('+44 20 7946 0958')));
    assert.ok(tsvLines.some((line) => line.includes('+34 912 345 678')));
  });
});
