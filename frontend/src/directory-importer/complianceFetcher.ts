import type { CompliantFetchResult, DirectoryLead, FetchStatusEvent, ResolvedLocale } from './types.ts';
import { getDirectoryApiBaseUrl } from './apiConfig.ts';

export const IMPORTER_USER_AGENT = 'LeadGenerator-Importer/1.0';
export const MIN_POLITE_DELAY_MS = 2000;
const DEFAULT_ROBOTS_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;

export interface UrlValidationResult {
  valid: boolean;
  normalizedUrl?: string;
  url?: URL;
  error?: string;
}

export interface RobotsRuleGroup {
  agents: string[];
  allows: string[];
  disallows: string[];
  crawlDelayMs: number | null;
}

export interface RobotsEvaluation {
  allowed: boolean;
  crawlDelayMs: number | null;
  matchedRule?: string;
}

interface RobotsCacheEntry {
  fetchedAt: number;
  status: number;
  groups: RobotsRuleGroup[];
  allowAllOnUnavailable: boolean;
  errorWarning?: string;
}

export interface ComplianceFetcherOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minDelayMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  maxBodyBytes?: number;
  robotsTtlMs?: number;
  resolveHostIps?: (hostname: string) => Promise<string[]>;
  onStatus?: (event: FetchStatusEvent) => void;
}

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

function defaultSleep(ms: number): Promise<void> {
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

function parseNumericIpv4(host: string): [number, number, number, number] | null {
  if (/^\d+$/.test(host)) {
    const val = Number(host);
    if (!Number.isInteger(val) || val < 0 || val > 0xffffffff) return null;
    return [
      (val >>> 24) & 0xff,
      (val >>> 16) & 0xff,
      (val >>> 8) & 0xff,
      val & 0xff,
    ];
  }
  if (/^0x[0-9a-f]+$/i.test(host)) {
    const val = Number.parseInt(host, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffffffff) return null;
    return [
      (val >>> 24) & 0xff,
      (val >>> 16) & 0xff,
      (val >>> 8) & 0xff,
      val & 0xff,
    ];
  }
  return null;
}

export function isBlockedIpv4(ip: string): boolean {
  const octets = parseDottedIpv4(ip) ?? parseNumericIpv4(ip);
  if (!octets) return false;
  const [a, b, c] = octets;

  if (a === 0) return true; // 0.0.0.0/8 current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast & reserved/broadcast

  return false;
}

function expandIpv6Hextets(rawIp: string): number[] | null {
  const withoutZone = rawIp.split('%')[0].replace(/^\[|\]$/g, '').toLowerCase();
  if (!withoutZone.includes(':')) return null;

  let working = withoutZone;
  // Convert embedded IPv4 tail like ::ffff:127.0.0.1 to two hextets
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const ipv4 = parseDottedIpv4(tail);
    if (!ipv4) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const seg = parseSegment(doubleColonParts[0]);
    return seg && seg.length === 8 ? seg : null;
  }

  const head = parseSegment(doubleColonParts[0]);
  const tailSeg = parseSegment(doubleColonParts[1]);
  if (!head || !tailSeg) return null;

  const missing = 8 - (head.length + tailSeg.length);
  if (missing < 1) return null;

  return [...head, ...new Array<number>(missing).fill(0), ...tailSeg];
}

export function isBlockedIpv6(ip: string): boolean {
  const hextets = expandIpv6Hextets(ip);
  if (!hextets) return false;

  const isAllZero = hextets.every((h) => h === 0);
  if (isAllZero) return true; // ::

  const isLoopback =
    hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1;
  if (isLoopback) return true; // ::1

  const first = hextets[0];
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first === 0x2001 && hextets[1] === 0x0db8) return true; // documentation
  if (first === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) {
    return true; // 100::/64 discard
  }

  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), or NAT64 (64:ff9b::/96)
  const isIpv4Mapped =
    hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff;
  const isIpv4Compat = hextets.slice(0, 6).every((h) => h === 0);
  const isNat64 =
    first === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;

  if (isIpv4Mapped || isIpv4Compat || isNat64) {
    const embeddedIpv4 = [
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ].join('.');
    return isBlockedIpv4(embeddedIpv4);
  }

  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  if (!cleaned) return true;
  if (cleaned.includes(':')) {
    return isBlockedIpv6(cleaned);
  }
  return isBlockedIpv4(cleaned);
}

export function validateTargetUrl(rawUrl: string): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Please enter a directory URL to import.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: 'Invalid URL format. Include https:// or http:// (e.g., https://example.com/directory).',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: `Unsupported URL scheme "${parsed.protocol}". Only http:// and https:// URLs are permitted.`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error: 'URLs with embedded username/password credentials are blocked for security.',
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!host) {
    return { valid: false, error: 'URL must contain a valid hostname.' };
  }

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return {
      valid: false,
      error: `SSRF guard blocked local or internal hostname "${host}". Paste a saved HTML snapshot for local files instead.`,
    };
  }

  const looksLikeIpv6 = host.includes(':');
  const looksLikeIpv4 = parseDottedIpv4(host) !== null || parseNumericIpv4(host) !== null;

  if (looksLikeIpv6) {
    if (isBlockedIpv6(host)) {
      return {
        valid: false,
        error: `SSRF guard blocked loopback, link-local, or private IPv6 address "${host}".`,
      };
    }
  } else if (looksLikeIpv4) {
    if (isBlockedIpv4(host)) {
      return {
        valid: false,
        error: `SSRF guard blocked private, loopback, or link-local IP address "${host}".`,
      };
    }
  } else if (!host.includes('.')) {
    return {
      valid: false,
      error: `SSRF guard blocked single-label internal hostname "${host}".`,
    };
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    url: parsed,
  };
}

export function parseRobotsTxt(content: string): RobotsRuleGroup[] {
  const groups: RobotsRuleGroup[] = [];
  let currentGroup: RobotsRuleGroup | null = null;
  let seenNonAgentDirective = false;

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const commentIndex = rawLine.indexOf('#');
    const line = (commentIndex >= 0 ? rawLine.slice(0, commentIndex) : rawLine).trim();
    if (!line) continue;

    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) continue;

    const field = line.slice(0, colonIndex).trim().toLowerCase();
    const value = line.slice(colonIndex + 1).trim();

    if (field === 'user-agent') {
      if (!currentGroup || seenNonAgentDirective) {
        currentGroup = {
          agents: [],
          allows: [],
          disallows: [],
          crawlDelayMs: null,
        };
        groups.push(currentGroup);
        seenNonAgentDirective = false;
      }
      if (value) {
        currentGroup.agents.push(value.toLowerCase());
      }
      continue;
    }

    if (!currentGroup) {
      continue;
    }

    seenNonAgentDirective = true;

    if (field === 'disallow') {
      if (value) {
        currentGroup.disallows.push(value);
      }
    } else if (field === 'allow') {
      if (value) {
        currentGroup.allows.push(value);
      }
    } else if (field === 'crawl-delay') {
      const seconds = Number.parseFloat(value);
      if (Number.isFinite(seconds) && seconds >= 0) {
        currentGroup.crawlDelayMs = Math.round(seconds * 1000);
      }
    }
  }

  return groups;
}

function robotsPatternMatches(pattern: string, pathAndQuery: string): boolean {
  if (!pattern) return false;

  const anchoredEnd = pattern.endsWith('$');
  const cleanPattern = anchoredEnd ? pattern.slice(0, -1) : pattern;
  const escaped = cleanPattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const regexStr = `^${escaped}${anchoredEnd ? '$' : ''}`;
  return new RegExp(regexStr).test(pathAndQuery);
}

export function evaluateRobotsPolicy(
  groups: RobotsRuleGroup[],
  pathAndQuery: string,
  userAgent: string = IMPORTER_USER_AGENT
): RobotsEvaluation {
  const normalizedUa = userAgent.toLowerCase();
  const productToken = normalizedUa.split('/')[0];

  const specificGroups = groups.filter((group) =>
    group.agents.some(
      (agent) =>
        agent !== '*' &&
        (normalizedUa.startsWith(agent) || productToken.startsWith(agent) || agent.startsWith(productToken))
    )
  );

  const applicableGroups =
    specificGroups.length > 0
      ? specificGroups
      : groups.filter((group) => group.agents.includes('*'));

  if (applicableGroups.length === 0) {
    return { allowed: true, crawlDelayMs: null };
  }

  let bestLength = -1;
  let bestDecision: 'allow' | 'disallow' = 'allow';
  let matchedRule: string | undefined;
  let maxCrawlDelayMs: number | null = null;

  for (const group of applicableGroups) {
    if (group.crawlDelayMs !== null) {
      maxCrawlDelayMs =
        maxCrawlDelayMs === null
          ? group.crawlDelayMs
          : Math.max(maxCrawlDelayMs, group.crawlDelayMs);
    }

    for (const allowPattern of group.allows) {
      if (robotsPatternMatches(allowPattern, pathAndQuery)) {
        if (allowPattern.length >= bestLength) {
          bestLength = allowPattern.length;
          bestDecision = 'allow';
          matchedRule = `Allow: ${allowPattern}`;
        }
      }
    }

    for (const disallowPattern of group.disallows) {
      if (robotsPatternMatches(disallowPattern, pathAndQuery)) {
        if (disallowPattern.length > bestLength) {
          bestLength = disallowPattern.length;
          bestDecision = 'disallow';
          matchedRule = `Disallow: ${disallowPattern}`;
        }
      }
    }
  }

  return {
    allowed: bestDecision === 'allow',
    crawlDelayMs: maxCrawlDelayMs,
    matchedRule,
  };
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Number.parseInt(trimmed, 10) * 1000);
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }

  return null;
}

export class ComplianceFetcher {
  private readonly robotsCache = new Map<string, RobotsCacheEntry>();
  private readonly lastRequestByHost = new Map<string, number>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly minDelayMs: number;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly maxBodyBytes: number;
  private readonly robotsTtlMs: number;
  private readonly resolveHostIps?: (hostname: string) => Promise<string[]>;

  constructor(options: ComplianceFetcherOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.minDelayMs = Math.max(MIN_POLITE_DELAY_MS, options.minDelayMs ?? MIN_POLITE_DELAY_MS);
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.robotsTtlMs = options.robotsTtlMs ?? DEFAULT_ROBOTS_TTL_MS;
    this.resolveHostIps = options.resolveHostIps;
  }

  clearCaches(): void {
    this.robotsCache.clear();
    this.lastRequestByHost.clear();
  }

  private async verifyResolvedHostIps(hostname: string): Promise<string | null> {
    if (!this.resolveHostIps) return null;
    const cleanHost = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if (parseDottedIpv4(cleanHost) || parseNumericIpv4(cleanHost) || cleanHost.includes(':')) {
      return isBlockedIpAddress(cleanHost)
        ? `SSRF guard blocked private/loopback IP address "${cleanHost}".`
        : null;
    }

    let ips: string[] = [];
    try {
      ips = await this.resolveHostIps(cleanHost);
    } catch {
      return `Unable to safely resolve hostname "${cleanHost}".`;
    }

    for (const ip of ips) {
      if (isBlockedIpAddress(ip)) {
        return `SSRF guard blocked "${cleanHost}" because it resolves to non-public IP "${ip}".`;
      }
    }
    return null;
  }

  private async enforcePoliteDelay(
    host: string,
    requiredDelayMs: number,
    onStatus?: (event: FetchStatusEvent) => void
  ): Promise<void> {
    const last = this.lastRequestByHost.get(host);
    if (last !== undefined) {
      const elapsed = this.now() - last;
      const remaining = requiredDelayMs - elapsed;
      if (remaining > 0) {
        onStatus?.({
          stage: 'rate_limit_wait',
          message: `Polite rate limit: waiting ${(remaining / 1000).toFixed(1)}s before contacting ${host}...`,
          delayMs: remaining,
        });
        await this.sleep(remaining);
      }
    }
    this.lastRequestByHost.set(host, this.now());
  }

  private async fetchWithBackoff(
    url: string,
    host: string,
    requiredDelayMs: number,
    onStatus?: (event: FetchStatusEvent) => void
  ): Promise<{ response?: Response; error?: string; warnings: string[] }> {
    const warnings: string[] = [];

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.enforcePoliteDelay(host, requiredDelayMs, onStatus);

      onStatus?.({
        stage: 'fetching',
        message: `Fetching ${url} as ${IMPORTER_USER_AGENT}...`,
        attempt: attempt + 1,
      });

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent': IMPORTER_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/ld+json,text/plain;q=0.8',
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Network error';
        return { error: `Failed to fetch URL: ${message}`, warnings };
      }

      if (response.status === 429 || response.status === 503) {
        if (attempt === this.maxRetries) {
          return {
            response,
            error: `Server returned HTTP ${response.status} after ${this.maxRetries + 1} attempts. Please retry later or use HTML Snapshot import.`,
            warnings,
          };
        }

        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), this.now());
        const exponentialMs = this.minDelayMs * 2 ** (attempt + 1);
        const rawBackoff = retryAfterMs !== null ? Math.max(retryAfterMs, this.minDelayMs) : exponentialMs;
        const cappedBackoff = Math.min(rawBackoff, this.maxRetryDelayMs);

        warnings.push(
          `Received HTTP ${response.status}; backing off ${(cappedBackoff / 1000).toFixed(1)}s before retry ${attempt + 1}/${this.maxRetries}.`
        );
        onStatus?.({
          stage: 'retrying_backoff',
          message: `HTTP ${response.status} rate-limit response — waiting ${(cappedBackoff / 1000).toFixed(1)}s before retry...`,
          delayMs: cappedBackoff,
          statusCode: response.status,
          attempt: attempt + 1,
        });

        await this.sleep(cappedBackoff);
        continue;
      }

      return { response, warnings };
    }

    return { error: 'Exhausted retry attempts.', warnings };
  }

  private async getRobotsPolicy(
    targetUrl: URL,
    onStatus?: (event: FetchStatusEvent) => void
  ): Promise<{ allowed: boolean; crawlDelayMs: number; warnings: string[]; reason?: string }> {
    const origin = targetUrl.origin;
    const pathAndQuery = `${targetUrl.pathname || '/'}${targetUrl.search || ''}`;
    const cached = this.robotsCache.get(origin);
    const warnings: string[] = [];

    if (cached && this.now() - cached.fetchedAt < this.robotsTtlMs) {
      if (cached.errorWarning) warnings.push(cached.errorWarning);
      if (!cached.allowAllOnUnavailable) {
        return {
          allowed: false,
          crawlDelayMs: this.minDelayMs,
          warnings,
          reason: cached.errorWarning ?? `robots.txt at ${origin}/robots.txt is unavailable (HTTP ${cached.status}).`,
        };
      }
      const evalCached = evaluateRobotsPolicy(cached.groups, pathAndQuery, IMPORTER_USER_AGENT);
      const crawlDelayMs = Math.max(this.minDelayMs, evalCached.crawlDelayMs ?? 0);
      return {
        allowed: evalCached.allowed,
        crawlDelayMs,
        warnings,
        reason: evalCached.allowed
          ? undefined
          : `Disallowed by ${origin}/robots.txt (${evalCached.matchedRule ?? 'Disallow rule'}). Use the authorized HTML Snapshot import (Paste / Upload Saved HTML) or an official API instead.`,
      };
    }

    onStatus?.({
      stage: 'checking_robots',
      message: `Checking ${origin}/robots.txt policy...`,
    });

    const robotsUrl = `${origin}/robots.txt`;
    const host = targetUrl.hostname.toLowerCase();
    const { response, error, warnings: fetchWarnings } = await this.fetchWithBackoff(
      robotsUrl,
      host,
      this.minDelayMs,
      onStatus
    );
    warnings.push(...fetchWarnings);

    if (error || !response) {
      return {
        allowed: false,
        crawlDelayMs: this.minDelayMs,
        warnings,
        reason: `Unable to verify ${robotsUrl} (${error ?? 'network failure'}). Use Paste / Upload Saved HTML snapshot or an official API.`,
      };
    }

    if (response.status >= 500) {
      const entry: RobotsCacheEntry = {
        fetchedAt: this.now(),
        status: response.status,
        groups: [],
        allowAllOnUnavailable: false,
        errorWarning: `${robotsUrl} returned HTTP ${response.status}; stopping per RFC 9309 compliance.`,
      };
      this.robotsCache.set(origin, entry);
      return {
        allowed: false,
        crawlDelayMs: this.minDelayMs,
        warnings,
        reason: `${robotsUrl} returned HTTP ${response.status}. Per RFC 9309 compliance, automated fetching is halted; use Paste / Upload Saved HTML or an official API.`,
      };
    }

    if (response.status === 404 || response.status === 410 || (response.status >= 400 && response.status < 500)) {
      const note = `No robots.txt restrictions found at ${robotsUrl} (HTTP ${response.status}); applying polite ${this.minDelayMs}ms delay.`;
      this.robotsCache.set(origin, {
        fetchedAt: this.now(),
        status: response.status,
        groups: [],
        allowAllOnUnavailable: true,
        errorWarning: note,
      });
      warnings.push(note);
      return {
        allowed: true,
        crawlDelayMs: this.minDelayMs,
        warnings,
      };
    }

    const robotsText = await response.text();
    const groups = parseRobotsTxt(robotsText);
    this.robotsCache.set(origin, {
      fetchedAt: this.now(),
      status: response.status,
      groups,
      allowAllOnUnavailable: true,
    });

    const evaluation = evaluateRobotsPolicy(groups, pathAndQuery, IMPORTER_USER_AGENT);
    const effectiveDelay = Math.max(this.minDelayMs, evaluation.crawlDelayMs ?? 0);

    if (evaluation.crawlDelayMs !== null && evaluation.crawlDelayMs > this.minDelayMs) {
      warnings.push(`Honoring Crawl-Delay: ${(evaluation.crawlDelayMs / 1000).toFixed(1)}s from ${robotsUrl}.`);
    }

    if (!evaluation.allowed) {
      return {
        allowed: false,
        crawlDelayMs: effectiveDelay,
        warnings,
        reason: `Access to "${pathAndQuery}" is disallowed by ${robotsUrl} (${evaluation.matchedRule ?? 'Disallow rule'}). Please use the authorized HTML Snapshot import (Paste / Upload Saved HTML) or an official API.`,
      };
    }

    return {
      allowed: true,
      crawlDelayMs: effectiveDelay,
      warnings,
    };
  }

  async fetchCompliantUrl(
    rawUrl: string,
    onStatus?: (event: FetchStatusEvent) => void
  ): Promise<CompliantFetchResult> {
    const warnings: string[] = [];

    onStatus?.({
      stage: 'validating_url',
      message: 'Validating URL scheme and SSRF safety rules...',
    });

    let currentValidation = validateTargetUrl(rawUrl);
    if (!currentValidation.valid || !currentValidation.url) {
      onStatus?.({
        stage: 'blocked',
        message: currentValidation.error ?? 'Invalid URL.',
      });
      return {
        ok: false,
        status: 400,
        finalUrl: rawUrl,
        contentType: '',
        html: '',
        robotsAllowed: false,
        robotsStatus: 'unknown',
        crawlDelayMs: this.minDelayMs,
        warnings,
        error: currentValidation.error,
      };
    }

    let currentUrl = currentValidation.url;

    for (let redirectHop = 0; redirectHop <= DEFAULT_MAX_REDIRECTS; redirectHop++) {
      const dnsError = await this.verifyResolvedHostIps(currentUrl.hostname);
      if (dnsError) {
        onStatus?.({ stage: 'blocked', message: dnsError });
        return {
          ok: false,
          status: 403,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: false,
          robotsStatus: 'unknown',
          crawlDelayMs: this.minDelayMs,
          warnings,
          error: dnsError,
        };
      }

      const robots = await this.getRobotsPolicy(currentUrl, onStatus);
      warnings.push(...robots.warnings);

      if (!robots.allowed) {
        onStatus?.({
          stage: 'blocked',
          message: robots.reason ?? 'Disallowed by robots.txt.',
        });
        return {
          ok: false,
          status: 403,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: false,
          robotsStatus: 'disallowed',
          crawlDelayMs: robots.crawlDelayMs,
          warnings,
          error: robots.reason,
        };
      }

      const { response, error, warnings: fetchWarnings } = await this.fetchWithBackoff(
        currentUrl.toString(),
        currentUrl.hostname.toLowerCase(),
        robots.crawlDelayMs,
        onStatus
      );
      warnings.push(...fetchWarnings);

      if (error || !response) {
        onStatus?.({
          stage: 'error',
          message: error ?? 'Failed to fetch directory URL.',
        });
        return {
          ok: false,
          status: response?.status ?? 502,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: true,
          crawlDelayMs: robots.crawlDelayMs,
          warnings,
          error: error ?? 'Failed to fetch directory URL.',
        };
      }

      // Safely validate redirect targets through SSRF + robots.txt before following
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          return {
            ok: false,
            status: response.status,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: true,
            crawlDelayMs: robots.crawlDelayMs,
            warnings,
            error: `Received redirect HTTP ${response.status} without a Location header.`,
          };
        }

        if (redirectHop === DEFAULT_MAX_REDIRECTS) {
          return {
            ok: false,
            status: 508,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: true,
            crawlDelayMs: robots.crawlDelayMs,
            warnings,
            error: `Exceeded maximum redirect limit (${DEFAULT_MAX_REDIRECTS}).`,
          };
        }

        let resolvedRedirect: string;
        try {
          resolvedRedirect = new URL(location, currentUrl).toString();
        } catch {
          return {
            ok: false,
            status: 400,
            finalUrl: currentUrl.toString(),
            contentType: '',
            html: '',
            robotsAllowed: true,
            crawlDelayMs: robots.crawlDelayMs,
            warnings,
            error: `Invalid redirect Location header "${location}".`,
          };
        }

        currentValidation = validateTargetUrl(resolvedRedirect);
        if (!currentValidation.valid || !currentValidation.url) {
          return {
            ok: false,
            status: 403,
            finalUrl: resolvedRedirect,
            contentType: '',
            html: '',
            robotsAllowed: true,
            crawlDelayMs: robots.crawlDelayMs,
            warnings,
            error: `Redirect blocked by SSRF guard: ${currentValidation.error}`,
          };
        }

        currentUrl = currentValidation.url;
        continue;
      }

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          finalUrl: currentUrl.toString(),
          contentType: response.headers.get('content-type') ?? '',
          html: '',
          robotsAllowed: true,
          crawlDelayMs: robots.crawlDelayMs,
          warnings,
          error: `Target directory returned HTTP ${response.status} (${response.statusText || 'Error'}).`,
        };
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      const isSupportedType =
        !contentType ||
        contentType.includes('text/html') ||
        contentType.includes('application/xhtml+xml') ||
        contentType.includes('text/plain') ||
        contentType.includes('application/ld+json') ||
        contentType.includes('application/json');

      if (!isSupportedType) {
        return {
          ok: false,
          status: 415,
          finalUrl: currentUrl.toString(),
          contentType,
          html: '',
          robotsAllowed: true,
          crawlDelayMs: robots.crawlDelayMs,
          warnings,
          error: `Unsupported response Content-Type "${contentType}". Expected HTML or JSON-LD content.`,
        };
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader && Number(contentLengthHeader) > this.maxBodyBytes) {
        return {
          ok: false,
          status: 413,
          finalUrl: currentUrl.toString(),
          contentType,
          html: '',
          robotsAllowed: true,
          crawlDelayMs: robots.crawlDelayMs,
          warnings,
          error: `Directory page exceeds ${Math.round(this.maxBodyBytes / (1024 * 1024))}MB safety limit.`,
        };
      }

      const html = await response.text();
      if (html.length > this.maxBodyBytes) {
        return {
          ok: false,
          status: 413,
          finalUrl: currentUrl.toString(),
          contentType,
          html: '',
          robotsAllowed: true,
          crawlDelayMs: robots.crawlDelayMs,
          warnings,
          error: `Directory page exceeds ${Math.round(this.maxBodyBytes / (1024 * 1024))}MB safety limit.`,
        };
      }

      return {
        ok: true,
        status: response.status,
        finalUrl: currentUrl.toString(),
        contentType,
        html,
        robotsAllowed: true,
        robotsStatus: 'allowed',
        crawlDelayMs: robots.crawlDelayMs,
        warnings,
      };
    }

    return {
      ok: false,
      status: 508,
      finalUrl: currentUrl.toString(),
      contentType: '',
      html: '',
      robotsAllowed: true,
      crawlDelayMs: this.minDelayMs,
      warnings,
      error: 'Too many redirects.',
    };
  }
}

export const sharedComplianceFetcher = new ComplianceFetcher();

export function resolveProxyEndpoint(explicitEndpoint?: string): string {
  if (explicitEndpoint) return explicitEndpoint;
  return `${getDirectoryApiBaseUrl()}/api/directory-importer/fetch`;
}

function normalizePersistedLocale(raw: unknown): ResolvedLocale {
  if (raw === 'UK' || raw === 'ES' || raw === 'US') return raw;
  return 'US';
}

export async function fetchSavedDirectoryLeads(
  options: { baseUrl?: string; fetchImpl?: typeof fetch; limit?: number } = {}
): Promise<{ ok: boolean; leads: DirectoryLead[]; error?: string }> {
  const baseUrl = (options.baseUrl ?? getDirectoryApiBaseUrl()).replace(/\/+$/, '');
  const fetcher = options.fetchImpl ?? fetch;
  const limitParam = options.limit ? `?limit=${encodeURIComponent(String(options.limit))}` : '';

  try {
    const response = await fetcher(`${baseUrl}/api/directory-importer/leads${limitParam}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        leads: [],
        error: `Saved leads endpoint returned non-JSON response (HTTP ${response.status}).`,
      };
    }

    const payload = (await response.json()) as {
      ok?: boolean;
      error?: string;
      leads?: Array<{
        id: string;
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
        createdAt?: string;
      }>;
    };

    if (!response.ok || !payload.ok) {
      return {
        ok: false,
        leads: [],
        error: payload.error ?? `Failed to load saved leads (HTTP ${response.status}).`,
      };
    }

    const leads: DirectoryLead[] = (payload.leads ?? []).map((row) => {
      const fullName = row.fullName ?? '';
      const companyOrFirm = row.companyOrFirm ?? '';
      const phone = row.phone ?? '';
      const email = row.email ?? '';
      return {
        id: row.id,
        fullName,
        companyOrFirm,
        contactRole: row.contactRole ?? '',
        phone,
        practiceAreas: row.practiceAreas ?? '',
        email,
        address: row.address ?? '',
        website: row.website ?? '',
        hoursOrNotes: row.hoursOrNotes ?? '',
        locale: normalizePersistedLocale(row.locale),
        sourceUrl: row.sourceUrl ?? 'd1-saved-lead',
        isDuplicate: false,
        isValid: Boolean((fullName || companyOrFirm) && (phone || email)),
        persistedInD1: true,
        createdAt: row.createdAt,
      };
    });

    return { ok: true, leads };
  } catch (err) {
    return {
      ok: false,
      leads: [],
      error: `Unable to reach D1 saved leads endpoint: ${err instanceof Error ? err.message : 'Network error'}`,
    };
  }
}

export async function saveDirectoryLeadsToDb(
  leads: DirectoryLead[],
  options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}
): Promise<{
  ok: boolean;
  savedCount: number;
  skippedCount: number;
  savedLeads?: Array<{ id: string; originalId?: string; dedupeKey: string }>;
  error?: string;
}> {
  const baseUrl = (options.baseUrl ?? getDirectoryApiBaseUrl()).replace(/\/+$/, '');
  const fetcher = options.fetchImpl ?? fetch;

  try {
    const response = await fetcher(`${baseUrl}/api/directory-importer/leads/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ leads }),
    });

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        savedCount: 0,
        skippedCount: 0,
        error: `Save endpoint returned non-JSON response (HTTP ${response.status}).`,
      };
    }

    const payload = (await response.json()) as {
      ok?: boolean;
      savedCount?: number;
      skippedCount?: number;
      savedLeads?: Array<{ id: string; originalId?: string; dedupeKey: string }>;
      error?: string;
    };

    if (!response.ok || !payload.ok) {
      return {
        ok: false,
        savedCount: 0,
        skippedCount: 0,
        error: payload.error ?? `Failed to save leads to D1 (HTTP ${response.status}).`,
      };
    }

    return {
      ok: true,
      savedCount: payload.savedCount ?? 0,
      skippedCount: payload.skippedCount ?? 0,
      savedLeads: payload.savedLeads,
    };
  } catch (err) {
    return {
      ok: false,
      savedCount: 0,
      skippedCount: 0,
      error: `Unable to reach D1 save endpoint: ${err instanceof Error ? err.message : 'Network error'}`,
    };
  }
}

export async function deleteSavedDirectoryLead(
  id: string,
  options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}
): Promise<{ ok: boolean; deleted: boolean; error?: string }> {
  const baseUrl = (options.baseUrl ?? getDirectoryApiBaseUrl()).replace(/\/+$/, '');
  const fetcher = options.fetchImpl ?? fetch;

  try {
    const response = await fetcher(
      `${baseUrl}/api/directory-importer/leads/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        headers: { Accept: 'application/json' },
      }
    );

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        deleted: false,
        error: `Delete endpoint returned non-JSON response (HTTP ${response.status}).`,
      };
    }

    const payload = (await response.json()) as {
      ok?: boolean;
      deleted?: boolean;
      error?: string;
    };

    if (!response.ok || !payload.ok) {
      return {
        ok: false,
        deleted: false,
        error: payload.error ?? `Failed to delete lead from D1 (HTTP ${response.status}).`,
      };
    }

    return {
      ok: true,
      deleted: Boolean(payload.deleted),
    };
  } catch (err) {
    return {
      ok: false,
      deleted: false,
      error: `Unable to reach D1 delete endpoint: ${err instanceof Error ? err.message : 'Network error'}`,
    };
  }
}

export async function fetchDirectoryViaProxy(
  rawUrl: string,
  options: {
    proxyEndpoint?: string;
    fetchImpl?: typeof fetch;
    onStatus?: (event: FetchStatusEvent) => void;
  } = {}
): Promise<CompliantFetchResult> {
  const validation = validateTargetUrl(rawUrl);
  options.onStatus?.({
    stage: 'validating_url',
    message: 'Validating URL scheme and SSRF protection rules...',
  });

  if (!validation.valid || !validation.normalizedUrl) {
    options.onStatus?.({
      stage: 'blocked',
      message: validation.error ?? 'Invalid URL.',
    });
    return {
      ok: false,
      status: 400,
      finalUrl: rawUrl,
      contentType: '',
      html: '',
      robotsAllowed: false,
      robotsStatus: 'unknown',
      crawlDelayMs: MIN_POLITE_DELAY_MS,
      warnings: [],
      error: validation.error,
    };
  }

  const endpoint = resolveProxyEndpoint(options.proxyEndpoint);
  const fetcher = options.fetchImpl ?? fetch;

  options.onStatus?.({
    stage: 'checking_robots',
    message: `Checking robots.txt and fetching politely (${IMPORTER_USER_AGENT}) via compliant proxy...`,
  });

  try {
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: validation.normalizedUrl }),
    });

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        status: response.status,
        finalUrl: validation.normalizedUrl,
        contentType,
        html: '',
        robotsAllowed: false,
        robotsStatus: 'unknown',
        crawlDelayMs: MIN_POLITE_DELAY_MS,
        warnings: [],
        error: `Upstream HTTP ${response.status}: Proxy endpoint returned non-JSON response (${contentType || 'unknown'}). Ensure the Worker is deployed or use Paste / Upload Saved HTML.`,
      };
    }

    const payload = (await response.json()) as CompliantFetchResult;
    const resolvedRobotsStatus =
      payload.robotsStatus ??
      (payload.robotsAllowed ? 'allowed' : payload.status === 403 ? 'disallowed' : 'unknown');

    if (resolvedRobotsStatus === 'disallowed') {
      options.onStatus?.({
        stage: 'blocked',
        message: payload.error ?? 'Disallowed by robots.txt.',
      });
    } else if (!payload.ok) {
      options.onStatus?.({
        stage: 'error',
        message: payload.error ?? `Upstream HTTP ${payload.status}.`,
        statusCode: payload.status,
      });
    }
    return {
      ...payload,
      robotsStatus: resolvedRobotsStatus,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Network error';
    options.onStatus?.({
      stage: 'error',
      message: `CORS/Network error reaching ${endpoint}: ${message}`,
    });
    return {
      ok: false,
      status: 0,
      finalUrl: validation.normalizedUrl,
      contentType: '',
      html: '',
      robotsAllowed: false,
      robotsStatus: 'unknown',
      crawlDelayMs: MIN_POLITE_DELAY_MS,
      warnings: [],
      error: `CORS/Network error (${message}) reaching ${endpoint}. Ensure the Cloudflare Worker is deployed with CORS enabled, or use Paste / Upload Saved HTML.`,
    };
  }
}

export async function searchPlacesLeads(
  params: { query: string; location: string; maxLeads?: number },
  options: { baseUrl?: string; apiKey?: string; fetchImpl?: typeof fetch } = {}
): Promise<{
  ok: boolean;
  status: number;
  leads: DirectoryLead[];
  totalFound: number;
  hasMore: boolean;
  error?: string;
}> {
  const baseUrl = (options.baseUrl ?? getDirectoryApiBaseUrl()).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/api/directory-importer/places-search`;
  const fetcher = options.fetchImpl ?? fetch;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (options.apiKey?.trim()) {
    headers['X-Google-Places-Key'] = options.apiKey.trim();
  }

  try {
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        query: params.query,
        location: params.location,
        maxLeads: params.maxLeads ?? 20,
      }),
    });

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        status: response.status,
        leads: [],
        totalFound: 0,
        hasMore: false,
        error: `Upstream HTTP ${response.status} from ${endpoint} (non-JSON response).`,
      };
    }

    const payload = (await response.json()) as {
      ok?: boolean;
      status?: number;
      leads?: Array<Partial<DirectoryLead>>;
      totalFound?: number;
      hasMore?: boolean;
      error?: string;
    };

    if (!response.ok || !payload.ok) {
      return {
        ok: false,
        status: response.status,
        leads: [],
        totalFound: 0,
        hasMore: false,
        error:
          payload.error ??
          (response.status === 400 || response.status === 503
            ? 'Missing Google Places API key. Paste your key in Live Places Search or configure GOOGLE_PLACES_API_KEY on Cloudflare Worker.'
            : `Upstream HTTP ${response.status} from Places Search.`),
      };
    }

    const mappedLeads: DirectoryLead[] = (payload.leads ?? []).map((item, idx) => ({
      id: item.id || `places-${idx + 1}`,
      companyOrFirm: item.companyOrFirm ?? '',
      contactRole: item.contactRole ?? '',
      fullName: item.fullName ?? '',
      phone: item.phone ?? '',
      practiceAreas: item.practiceAreas ?? params.query,
      email: item.email ?? '',
      address: item.address ?? '',
      website: item.website ?? '',
      hoursOrNotes: item.hoursOrNotes ?? '',
      locale: normalizePersistedLocale(item.locale),
      sourceUrl: item.sourceUrl ?? '',
      isDuplicate: false,
      isValid: Boolean((item.companyOrFirm || item.fullName) && (item.phone || item.address)),
      extractionSource: 'google-places',
    }));

    return {
      ok: true,
      status: response.status,
      leads: mappedLeads,
      totalFound: payload.totalFound ?? mappedLeads.length,
      hasMore: Boolean(payload.hasMore),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      status: 0,
      leads: [],
      totalFound: 0,
      hasMore: false,
      error: `CORS/Network error reaching ${endpoint}: ${message}`,
    };
  }
}

export const searchGooglePlacesViaProxy = searchPlacesLeads;
