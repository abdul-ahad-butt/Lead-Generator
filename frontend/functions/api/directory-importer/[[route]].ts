interface D1PreparedStatementLike {
  bind: (...values: unknown[]) => D1PreparedStatementLike;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results?: T[] }>;
  run: () => Promise<{ meta?: { changes?: number } }>;
}

interface D1DatabaseLike {
  prepare: (query: string) => D1PreparedStatementLike;
  batch: (
    statements: D1PreparedStatementLike[]
  ) => Promise<Array<{ meta?: { changes?: number } }>>;
}

export interface PagesEnv {
  'lead-gen-db'?: D1DatabaseLike;
  GOOGLE_PLACES_API_KEY?: string;
}

export interface PagesFunctionContext {
  request: Request;
  env: PagesEnv;
  params?: { route?: string | string[] };
}

interface RobotsRuleGroup {
  agents: string[];
  allows: string[];
  disallows: string[];
  crawlDelayMs: number | null;
}

interface RobotsCacheEntry {
  fetchedAt: number;
  groups: RobotsRuleGroup[];
  allowAllOnUnavailable: boolean;
  warning?: string;
}

interface GooglePlaceItem {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text?: string };
  regularOpeningHours?: { weekdayDescriptions?: string[] };
}

interface DirectoryLeadInput {
  id?: string;
  fullName?: string;
  companyOrFirm?: string;
  contactRole?: string;
  phone?: string;
  practiceAreas?: string;
  email?: string;
  address?: string;
  website?: string;
  hoursOrNotes?: string;
  locale?: string;
  sourceUrl?: string;
}

const IMPORTER_USER_AGENT = 'LeadGenerator-Importer/1.0';
const MIN_POLITE_DELAY_MS = 2000;
const ROBOTS_TTL_MS = 15 * 60 * 1000;
const ROBOTS_TIMEOUT_MS = 4000;
const TARGET_TIMEOUT_MS = 10000;
const PLACES_TIMEOUT_MS = 12000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const PLACES_ENDPOINT = 'https://places.googleapis.com/v1/places:searchText';
const PLACES_FIELD_MASK =
  'places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.websiteUri,places.googleMapsUri,places.primaryTypeDisplayName,places.regularOpeningHours.weekdayDescriptions,nextPageToken';

const robotsCache = new Map<string, RobotsCacheEntry>();
const lastRequestByHost = new Map<string, number>();
let schemaReady = false;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  '169.254.169.254',
]);

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.in-addr.arpa',
  '.ip6.arpa',
];

function corsHeadersForRequest(request: Request): Record<string, string> {
  const origin = request.headers.get('origin')?.trim();
  const allowOrigin =
    origin &&
    (origin === 'https://lead-generator-8wp.pages.dev' ||
      /^https:\/\/[a-z0-9-]+\.lead-generator-8wp\.pages\.dev$/.test(origin) ||
      origin === 'http://localhost:5173' ||
      origin === 'http://127.0.0.1:5173')
      ? origin
      : 'https://lead-generator-8wp.pages.dev';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, X-Google-Places-Key',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResponse(
  request: Request,
  payload: Record<string, unknown>,
  status: number = 200
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeadersForRequest(request),
    },
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDottedIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isBlockedIpv4(host: string): boolean {
  const octets = parseDottedIpv4(host);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const lower = host.split('%')[0].replace(/^\[|\]$/g, '').toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (/^fe[89ab][0-9a-f]:/.test(lower) || lower.startsWith('fe80:')) return true;
  if (lower.startsWith('ff')) return true;
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7);
    if (tail.includes('.')) return isBlockedIpv4(tail);
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isBlockedIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
      }
    }
  }
  return false;
}

function validateTargetUrl(rawUrl: string): { valid: boolean; url?: URL; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: 'Invalid URL format. Include http:// or https://.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: `Unsupported URL scheme "${parsed.protocol}". Only http:// and https:// are allowed.`,
    };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Credentials embedded in URL are blocked.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!host) return { valid: false, error: 'Missing hostname.' };

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { valid: false, error: `SSRF guard blocked internal hostname "${host}".` };
  }

  if (host.includes(':')) {
    if (isBlockedIpv6(host)) {
      return { valid: false, error: `SSRF guard blocked private/loopback IPv6 "${host}".` };
    }
  } else if (parseDottedIpv4(host)) {
    if (isBlockedIpv4(host)) {
      return { valid: false, error: `SSRF guard blocked private/loopback IPv4 "${host}".` };
    }
  } else if (!host.includes('.')) {
    return { valid: false, error: `SSRF guard blocked single-label hostname "${host}".` };
  }

  return { valid: true, url: parsed };
}

function parseRobotsTxt(content: string): RobotsRuleGroup[] {
  const groups: RobotsRuleGroup[] = [];
  let current: RobotsRuleGroup | null = null;
  let seenDirective = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const hashIdx = rawLine.indexOf('#');
    const line = (hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine).trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const field = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      if (!current || seenDirective) {
        current = { agents: [], allows: [], disallows: [], crawlDelayMs: null };
        groups.push(current);
        seenDirective = false;
      }
      if (value) current.agents.push(value.toLowerCase());
      continue;
    }

    if (!current) continue;
    seenDirective = true;

    if (field === 'disallow' && value) current.disallows.push(value);
    else if (field === 'allow' && value) current.allows.push(value);
    else if (field === 'crawl-delay') {
      const sec = Number.parseFloat(value);
      if (Number.isFinite(sec) && sec >= 0) current.crawlDelayMs = Math.round(sec * 1000);
    }
  }

  return groups;
}

function patternMatches(pattern: string, path: string): boolean {
  if (!pattern) return false;
  const anchored = pattern.endsWith('$');
  const clean = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}${anchored ? '$' : ''}`).test(path);
}

function evaluateRobots(groups: RobotsRuleGroup[], pathAndQuery: string) {
  const ua = IMPORTER_USER_AGENT.toLowerCase();
  const product = ua.split('/')[0];

  const specific = groups.filter((g) =>
    g.agents.some(
      (a) => a !== '*' && (ua.startsWith(a) || product.startsWith(a) || a.startsWith(product))
    )
  );
  const applicable = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes('*'));

  let bestLen = -1;
  let decision: 'allow' | 'disallow' = 'allow';
  let matchedRule: string | undefined;
  let crawlDelayMs: number | null = null;

  for (const g of applicable) {
    if (g.crawlDelayMs !== null) {
      crawlDelayMs =
        crawlDelayMs === null ? g.crawlDelayMs : Math.max(crawlDelayMs, g.crawlDelayMs);
    }
    for (const allow of g.allows) {
      if (patternMatches(allow, pathAndQuery) && allow.length >= bestLen) {
        bestLen = allow.length;
        decision = 'allow';
        matchedRule = `Allow: ${allow}`;
      }
    }
    for (const disallow of g.disallows) {
      if (patternMatches(disallow, pathAndQuery) && disallow.length > bestLen) {
        bestLen = disallow.length;
        decision = 'disallow';
        matchedRule = `Disallow: ${disallow}`;
      }
    }
  }

  return { allowed: decision === 'allow', crawlDelayMs, matchedRule };
}

async function politeWaitForHost(host: string, delayMs: number): Promise<void> {
  const last = lastRequestByHost.get(host) ?? 0;
  if (last > 0) {
    const remaining = Math.min(delayMs, 5000) - (Date.now() - last);
    if (remaining > 0) await sleep(remaining);
  }
  lastRequestByHost.set(host, Date.now());
}

const UPSTREAM_TIMEOUT_ERROR =
  'Upstream site timed out. Use Paste / Upload Saved HTML for instant extraction.';

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    /timeout|timed out|aborted/i.test(err.message)
  );
}

async function safeFetchWithTimeout(
  url: string,
  host: string,
  timeoutMs: number,
  delayMs: number
): Promise<{ response?: Response; error?: string; timedOut?: boolean }> {
  await politeWaitForHost(host, delayMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': IMPORTER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/ld+json,text/plain;q=0.8',
      },
    });
    return { response };
  } catch (err) {
    if (isTimeoutError(err)) {
      return { timedOut: true, error: UPSTREAM_TIMEOUT_ERROR };
    }
    const reason = err instanceof Error ? err.message : 'Network error';
    return { error: reason };
  }
}

async function ensureD1Schema(db: D1DatabaseLike): Promise<void> {
  if (schemaReady) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS directory_leads (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT UNIQUE NOT NULL,
        full_name TEXT NOT NULL,
        company_or_firm TEXT,
        contact_role TEXT DEFAULT '',
        phone TEXT,
        practice_areas TEXT DEFAULT '',
        email TEXT,
        address TEXT,
        website TEXT DEFAULT '',
        hours_or_notes TEXT DEFAULT '',
        locale TEXT DEFAULT 'auto',
        source_url TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`
    )
    .run();

  const alters = [
    "ALTER TABLE directory_leads ADD COLUMN contact_role TEXT DEFAULT ''",
    "ALTER TABLE directory_leads ADD COLUMN practice_areas TEXT DEFAULT ''",
    "ALTER TABLE directory_leads ADD COLUMN website TEXT DEFAULT ''",
    "ALTER TABLE directory_leads ADD COLUMN hours_or_notes TEXT DEFAULT ''",
  ];
  for (const sql of alters) {
    try {
      await db.prepare(sql).run();
    } catch {
      // Ignore duplicate column error
    }
  }
  schemaReady = true;
}

function cleanText(val: unknown): string {
  return typeof val === 'string' ? val.replace(/\s+/g, ' ').trim() : '';
}

function cleanEmail(val: unknown): string {
  return cleanText(val).replace(/^mailto:/i, '').toLowerCase();
}

function computeDedupeKey(lead: DirectoryLeadInput): string {
  const email = cleanEmail(lead.email);
  if (email) return `email:${email}`;
  const digits = cleanText(lead.phone).replace(/\D/g, '');
  const locale = cleanText(lead.locale).toUpperCase() || 'AUTO';
  if (digits.length >= 7) return `phone:${locale}:${digits}`;
  return `namefirm:${cleanText(lead.fullName).toLowerCase()}|${cleanText(lead.companyOrFirm).toLowerCase()}`;
}

function inferPlaceLocale(place: GooglePlaceItem): 'US' | 'UK' | 'ES' {
  const intl = (place.internationalPhoneNumber ?? '').trim();
  if (intl.startsWith('+44')) return 'UK';
  if (intl.startsWith('+34')) return 'ES';
  if (intl.startsWith('+1')) return 'US';
  const addr = (place.formattedAddress ?? '').toLowerCase();
  if (/\b(united kingdom|uk|england|scotland|wales|london)\b/.test(addr)) return 'UK';
  if (/\b(spain|españa|madrid|barcelona|valencia|sevilla)\b/.test(addr)) return 'ES';
  return 'US';
}

function mapPlaceToLead(place: GooglePlaceItem, fallbackPracticeArea: string) {
  const weekdayLines = Array.isArray(place.regularOpeningHours?.weekdayDescriptions)
    ? place.regularOpeningHours.weekdayDescriptions
    : [];
  return {
    id: place.id ? `places-${place.id}` : crypto.randomUUID(),
    companyOrFirm: place.displayName?.text?.trim() ?? '',
    contactRole: '',
    fullName: '',
    phone: place.nationalPhoneNumber?.trim() || place.internationalPhoneNumber?.trim() || '',
    practiceAreas: place.primaryTypeDisplayName?.text?.trim() || fallbackPracticeArea,
    email: '',
    address: place.formattedAddress?.trim() ?? '',
    website: place.websiteUri?.trim() ?? '',
    hoursOrNotes: weekdayLines.join(' | '),
    sourceUrl: place.googleMapsUri?.trim() ?? '',
    locale: inferPlaceLocale(place),
  };
}

async function handleHealth(request: Request, env: PagesEnv): Promise<Response> {
  const db = env?.['lead-gen-db'];
  let d1Connected = false;
  if (db) {
    try {
      await ensureD1Schema(db);
      const row = await db.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      d1Connected = row?.ok === 1;
    } catch {
      d1Connected = false;
    }
  }
  return jsonResponse(request, {
    ok: true,
    d1Connected,
    runtime: 'cloudflare-pages-function',
  });
}

async function handleFetch(request: Request): Promise<Response> {
  let body: { url?: unknown };
  try {
    body = (await request.json()) as { url?: unknown };
  } catch {
    return jsonResponse(
      request,
      { ok: false, status: 400, robotsAllowed: false, robotsStatus: 'unknown', error: 'Invalid JSON request body.' },
      400
    );
  }

  const rawUrl = typeof body?.url === 'string' ? body.url : '';
  let validation = validateTargetUrl(rawUrl);
  if (!validation.valid || !validation.url) {
    return jsonResponse(
      request,
      {
        ok: false,
        status: 400,
        finalUrl: rawUrl,
        contentType: '',
        html: '',
        robotsAllowed: false,
        robotsStatus: 'unknown',
        crawlDelayMs: MIN_POLITE_DELAY_MS,
        warnings: [],
        error: validation.error ?? 'Invalid URL.',
      },
      400
    );
  }

  let currentUrl = validation.url;
  const warnings: string[] = [];

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const origin = currentUrl.origin;
    const host = currentUrl.hostname.toLowerCase();
    const pathAndQuery = `${currentUrl.pathname || '/'}${currentUrl.search || ''}`;

    let cached = robotsCache.get(origin);
    if (!cached || Date.now() - cached.fetchedAt >= ROBOTS_TTL_MS) {
      const robotsFetch = await safeFetchWithTimeout(
        `${origin}/robots.txt`,
        host,
        ROBOTS_TIMEOUT_MS,
        0
      );
      if (robotsFetch.timedOut) {
        return jsonResponse(
          request,
          {
            ok: false,
            status: 504,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: false,
            robotsStatus: 'unknown',
            crawlDelayMs: MIN_POLITE_DELAY_MS,
            warnings,
            error: UPSTREAM_TIMEOUT_ERROR,
          },
          504
        );
      }

      if (robotsFetch.error || !robotsFetch.response) {
        return jsonResponse(
          request,
          {
            ok: false,
            status: 502,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: false,
            robotsStatus: 'unknown',
            crawlDelayMs: MIN_POLITE_DELAY_MS,
            warnings,
            error: `Could not verify ${origin}/robots.txt (${robotsFetch.error ?? 'network error'}). Use Paste / Upload Saved HTML.`,
          },
          502
        );
      }

      if (robotsFetch.response.status >= 500) {
        cached = {
          fetchedAt: Date.now(),
          groups: [],
          allowAllOnUnavailable: false,
          warning: `${origin}/robots.txt returned HTTP ${robotsFetch.response.status}.`,
        };
      } else if (robotsFetch.response.status >= 400) {
        cached = {
          fetchedAt: Date.now(),
          groups: [],
          allowAllOnUnavailable: true,
        };
      } else {
        let robotsBody = '';
        try {
          robotsBody = await robotsFetch.response.text();
        } catch {
          robotsBody = '';
        }
        cached = {
          fetchedAt: Date.now(),
          groups: parseRobotsTxt(robotsBody),
          allowAllOnUnavailable: true,
        };
      }
      robotsCache.set(origin, cached);
    }

    if (!cached.allowAllOnUnavailable) {
      return jsonResponse(
        request,
        {
          ok: false,
          status: 403,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: false,
          robotsStatus: 'disallowed',
          crawlDelayMs: MIN_POLITE_DELAY_MS,
          warnings,
          error: `${cached.warning ?? 'robots.txt unavailable.'} Use Live Places Search (API) or Paste / Upload Saved HTML.`,
        },
        403
      );
    }

    const robotsEval = evaluateRobots(cached.groups, pathAndQuery);
    const effectiveDelay = Math.max(MIN_POLITE_DELAY_MS, robotsEval.crawlDelayMs ?? 0);
    if (!robotsEval.allowed) {
      return jsonResponse(
        request,
        {
          ok: false,
          status: 403,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: false,
          robotsStatus: 'disallowed',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: 'Disallowed by site robots.txt. Use Live Places Search (API) or Paste / Upload Saved HTML.',
        },
        403
      );
    }

    const targetFetch = await safeFetchWithTimeout(
      currentUrl.toString(),
      host,
      TARGET_TIMEOUT_MS,
      effectiveDelay
    );
    if (targetFetch.timedOut) {
      return jsonResponse(
        request,
        {
          ok: false,
          status: 504,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: false,
          robotsStatus: 'unknown',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: UPSTREAM_TIMEOUT_ERROR,
        },
        504
      );
    }

    if (targetFetch.error || !targetFetch.response) {
      return jsonResponse(
        request,
        {
          ok: false,
          status: 502,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: true,
          robotsStatus: 'allowed',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: `Upstream request failed for ${host}: ${targetFetch.error ?? 'network failure'}. Use Paste / Upload Saved HTML.`,
        },
        502
      );
    }

    const response = targetFetch.response;
    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc || hop === MAX_REDIRECTS) {
        return jsonResponse(
          request,
          {
            ok: false,
            status: 508,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: true,
            robotsStatus: 'allowed',
            crawlDelayMs: effectiveDelay,
            warnings,
            error: 'Redirect limit exceeded or missing Location header.',
          },
          508
        );
      }
      let nextUrlStr: string;
      try {
        nextUrlStr = new URL(loc, currentUrl).toString();
      } catch {
        return jsonResponse(
          request,
          {
            ok: false,
            status: 502,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: true,
            robotsStatus: 'allowed',
            crawlDelayMs: effectiveDelay,
            warnings,
            error: `Invalid redirect URL "${loc}".`,
          },
          502
        );
      }
      validation = validateTargetUrl(nextUrlStr);
      if (!validation.valid || !validation.url) {
        return jsonResponse(
          request,
          {
            ok: false,
            status: 403,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: true,
            robotsStatus: 'allowed',
            crawlDelayMs: effectiveDelay,
            warnings,
            error: `Redirect blocked by SSRF guard: ${validation.error}`,
          },
          403
        );
      }
      currentUrl = validation.url;
      continue;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok) {
      const safeStatus = response.status >= 400 && response.status <= 599 ? response.status : 502;
      return jsonResponse(
        request,
        {
          ok: false,
          status: safeStatus,
          finalUrl: currentUrl.toString(),
          contentType,
          html: '',
          robotsAllowed: true,
          robotsStatus: 'allowed',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: `Upstream HTTP ${response.status} from ${host}. Use Live Places Search (API) or Paste / Upload Saved HTML.`,
        },
        safeStatus
      );
    }

    let html = '';
    try {
      html = await response.text();
    } catch (err) {
      if (isTimeoutError(err)) {
        return jsonResponse(
          request,
          {
            ok: false,
            status: 504,
            finalUrl: currentUrl.toString(),
            contentType,
            html: '',
            robotsAllowed: false,
            robotsStatus: 'unknown',
            crawlDelayMs: effectiveDelay,
            warnings,
            error: UPSTREAM_TIMEOUT_ERROR,
          },
          504
        );
      }
      return jsonResponse(
        request,
        {
          ok: false,
          status: 502,
          finalUrl: currentUrl.toString(),
          contentType,
          html: '',
          robotsAllowed: true,
          robotsStatus: 'allowed',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: `Failed reading response body from ${host}: ${err instanceof Error ? err.message : 'stream error'}.`,
        },
        502
      );
    }

    if (html.length > MAX_BODY_BYTES) {
      return jsonResponse(
        request,
        {
          ok: false,
          status: 413,
          finalUrl: currentUrl.toString(),
          contentType,
          html: '',
          robotsAllowed: true,
          robotsStatus: 'allowed',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: 'Directory page exceeds 5MB limit.',
        },
        413
      );
    }

    return jsonResponse(request, {
      ok: true,
      status: response.status,
      finalUrl: currentUrl.toString(),
      contentType,
      html,
      robotsAllowed: true,
      robotsStatus: 'allowed',
      crawlDelayMs: effectiveDelay,
      warnings,
    });
  }

  return jsonResponse(
    request,
    {
      ok: false,
      status: 508,
      finalUrl: currentUrl.toString(),
      contentType: '',
      html: '',
      robotsAllowed: true,
      robotsStatus: 'allowed',
      crawlDelayMs: MIN_POLITE_DELAY_MS,
      warnings,
      error: 'Too many redirects.',
    },
    508
  );
}

async function handlePlacesSearch(request: Request, env: PagesEnv): Promise<Response> {
  const apiKey =
    request.headers.get('X-Google-Places-Key')?.trim() ||
    env?.GOOGLE_PLACES_API_KEY?.trim() ||
    '';

  if (!apiKey) {
    return jsonResponse(
      request,
      {
        ok: false,
        error: 'Paste your Google Places API (New) key in the API Key field above to run a live search.',
      },
      400
    );
  }

  let body: { query?: unknown; location?: unknown; maxLeads?: unknown };
  try {
    body = (await request.json()) as { query?: unknown; location?: unknown; maxLeads?: unknown };
  } catch {
    return jsonResponse(request, { ok: false, error: 'Invalid JSON request body.' }, 400);
  }

  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  const location = typeof body?.location === 'string' ? body.location.trim() : '';
  const textQuery = location ? `${query} in ${location}` : query;
  if (!textQuery) {
    return jsonResponse(request, { ok: false, error: 'Search query or location is required.' }, 400);
  }

  const maxLeads = Math.max(1, Math.min(Number(body?.maxLeads ?? 20) || 20, 60));
  const leads: Array<ReturnType<typeof mapPlaceToLead>> = [];
  let pageToken: string | undefined;
  let hasMore = false;

  for (let page = 0; page < 3 && leads.length < maxLeads; page++) {
    if (page > 0 && pageToken) {
      await sleep(1500);
    }

    const pageSize = Math.min(20, maxLeads - leads.length);
    let placesRes: Response;
    try {
      placesRes = await fetch(PLACES_ENDPOINT, {
        method: 'POST',
        signal: AbortSignal.timeout(PLACES_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': PLACES_FIELD_MASK,
        },
        body: JSON.stringify({
          textQuery,
          pageSize,
          ...(pageToken ? { pageToken } : {}),
        }),
      });
    } catch (err) {
      return jsonResponse(
        request,
        {
          ok: false,
          leads,
          totalFound: leads.length,
          hasMore: false,
          error: `Google Places network request failed: ${err instanceof Error ? err.message : 'Network error'}.`,
        },
        502
      );
    }

    let payload: {
      places?: GooglePlaceItem[];
      nextPageToken?: string;
      error?: { message?: string };
    };
    try {
      payload = (await placesRes.json()) as typeof payload;
    } catch {
      return jsonResponse(
        request,
        {
          ok: false,
          leads,
          totalFound: leads.length,
          hasMore: false,
          error: `Google Places returned invalid JSON (HTTP ${placesRes.status}).`,
        },
        502
      );
    }

    if (!placesRes.ok) {
      return jsonResponse(
        request,
        {
          ok: false,
          leads,
          totalFound: leads.length,
          hasMore: false,
          error: payload.error?.message ?? `Google Places API returned HTTP ${placesRes.status}.`,
        },
        placesRes.status >= 400 && placesRes.status <= 599 ? placesRes.status : 502
      );
    }

    const batch = Array.isArray(payload.places) ? payload.places : [];
    for (const place of batch) {
      if (leads.length >= maxLeads) break;
      leads.push(mapPlaceToLead(place, query || 'Business'));
    }

    hasMore = Boolean(payload.nextPageToken);
    if (!payload.nextPageToken || batch.length === 0) break;
    pageToken = payload.nextPageToken;
  }

  return jsonResponse(request, {
    ok: true,
    leads,
    totalFound: leads.length,
    hasMore,
  });
}

function unboundD1Response(request: Request): Response {
  return jsonResponse(
    request,
    {
      ok: false,
      error:
        'D1 database is not bound to this Pages project yet—you can still extract and download Excel / Google Sheets immediately.',
    },
    503
  );
}

async function handleGetLeads(request: Request, url: URL, db?: D1DatabaseLike): Promise<Response> {
  if (!db) return unboundD1Response(request);
  try {
    await ensureD1Schema(db);
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? '100') || 100));
    const result = await db
      .prepare(
        `SELECT id, dedupe_key, full_name, company_or_firm, contact_role, phone, practice_areas, email, address, website, hours_or_notes, locale, source_url, created_at
         FROM directory_leads
         ORDER BY datetime(created_at) DESC, rowid DESC
         LIMIT ?`
      )
      .bind(limit)
      .all<Record<string, unknown>>();

    const leads = (result.results ?? []).map((row) => ({
      id: String(row.id ?? ''),
      dedupeKey: String(row.dedupe_key ?? ''),
      fullName: String(row.full_name ?? ''),
      companyOrFirm: String(row.company_or_firm ?? ''),
      contactRole: String(row.contact_role ?? ''),
      phone: String(row.phone ?? ''),
      practiceAreas: String(row.practice_areas ?? ''),
      email: String(row.email ?? ''),
      address: String(row.address ?? ''),
      website: String(row.website ?? ''),
      hoursOrNotes: String(row.hours_or_notes ?? ''),
      locale: String(row.locale ?? 'auto'),
      sourceUrl: String(row.source_url ?? ''),
      createdAt: String(row.created_at ?? ''),
    }));
    return jsonResponse(request, { ok: true, leads });
  } catch (err) {
    return jsonResponse(
      request,
      { ok: false, error: err instanceof Error ? err.message : 'Failed querying D1 leads.', leads: [] },
      503
    );
  }
}

async function handleSaveLeads(request: Request, db?: D1DatabaseLike): Promise<Response> {
  if (!db) return unboundD1Response(request);
  let body: { leads?: DirectoryLeadInput[] };
  try {
    body = (await request.json()) as { leads?: DirectoryLeadInput[] };
  } catch {
    return jsonResponse(request, { ok: false, error: 'Invalid JSON request body.' }, 400);
  }

  if (!Array.isArray(body?.leads)) {
    return jsonResponse(request, { ok: false, error: 'Request body must include a "leads" array.' }, 400);
  }

  const normalized = body.leads
    .map((lead) => {
      const fullName = cleanText(lead.fullName);
      const companyOrFirm = cleanText(lead.companyOrFirm);
      if (!fullName && !companyOrFirm) return null;
      const rawId = cleanText(lead.id);
      const id = rawId && !/^dir-lead-\d+$/.test(rawId) ? rawId : crypto.randomUUID();
      return {
        id,
        originalId: rawId || id,
        dedupeKey: computeDedupeKey(lead),
        fullName,
        companyOrFirm,
        contactRole: cleanText(lead.contactRole),
        phone: cleanText(lead.phone),
        practiceAreas: cleanText(lead.practiceAreas),
        email: cleanEmail(lead.email),
        address: cleanText(lead.address),
        website: cleanText(lead.website),
        hoursOrNotes: cleanText(lead.hoursOrNotes),
        locale: cleanText(lead.locale) || 'auto',
        sourceUrl: cleanText(lead.sourceUrl),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (normalized.length === 0) {
    return jsonResponse(request, { ok: true, savedCount: 0, skippedCount: 0, savedLeads: [] });
  }

  try {
    await ensureD1Schema(db);
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO directory_leads (
         id, dedupe_key, full_name, company_or_firm, contact_role, phone, practice_areas, email, address, website, hours_or_notes, locale, source_url
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const results = await db.batch(
      normalized.map((row) =>
        stmt.bind(
          row.id,
          row.dedupeKey,
          row.fullName,
          row.companyOrFirm,
          row.contactRole,
          row.phone,
          row.practiceAreas,
          row.email,
          row.address,
          row.website,
          row.hoursOrNotes,
          row.locale,
          row.sourceUrl
        )
      )
    );

    const nowIso = new Date().toISOString();
    const savedLeads = normalized
      .filter((_, idx) => (results[idx]?.meta?.changes ?? 0) > 0)
      .map((item) => ({ ...item, createdAt: nowIso }));

    return jsonResponse(request, {
      ok: true,
      savedCount: savedLeads.length,
      skippedCount: normalized.length - savedLeads.length,
      savedLeads,
    });
  } catch (err) {
    return jsonResponse(
      request,
      { ok: false, error: err instanceof Error ? err.message : 'Failed saving leads to D1.' },
      503
    );
  }
}

async function handleDeleteLead(
  request: Request,
  id: string,
  db?: D1DatabaseLike
): Promise<Response> {
  if (!db) return unboundD1Response(request);
  try {
    await ensureD1Schema(db);
    const cleanId = cleanText(id);
    if (!cleanId) return jsonResponse(request, { ok: true, deleted: false });
    const res = await db.prepare('DELETE FROM directory_leads WHERE id = ?').bind(cleanId).run();
    return jsonResponse(request, { ok: true, deleted: (res.meta?.changes ?? 0) > 0 });
  } catch (err) {
    return jsonResponse(
      request,
      { ok: false, error: err instanceof Error ? err.message : 'Failed deleting lead from D1.' },
      503
    );
  }
}

export async function onRequest(context: PagesFunctionContext): Promise<Response> {
  const { request, env } = context;

  try {
    if (request.method.toUpperCase() === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeadersForRequest(request) });
    }

    const url = new URL(request.url);
    const route = url.pathname
      .replace(/^\/api\/directory-importer\/?/, '')
      .replace(/\/+$/, '');
    const method = request.method.toUpperCase();
    const db = env?.['lead-gen-db'];

    if (method === 'GET' && route === 'health') {
      return await handleHealth(request, env);
    }
    if (method === 'POST' && route === 'fetch') {
      return await handleFetch(request);
    }
    if (method === 'POST' && route === 'places-search') {
      return await handlePlacesSearch(request, env);
    }
    if (method === 'GET' && route === 'leads') {
      return await handleGetLeads(request, url, db);
    }
    if (method === 'POST' && route === 'leads/save') {
      return await handleSaveLeads(request, db);
    }
    if (method === 'DELETE' && route.startsWith('leads/')) {
      const leadId = decodeURIComponent(route.slice('leads/'.length));
      return await handleDeleteLead(request, leadId, db);
    }

    return jsonResponse(request, { ok: false, error: `Route not found: ${url.pathname}` }, 404);
  } catch (err) {
    return jsonResponse(
      request,
      {
        ok: false,
        robotsStatus: 'unknown',
        error: err instanceof Error ? err.message : 'Internal server error',
      },
      500
    );
  }
}
