import { Hono } from 'hono'
import {
  checkD1Health,
  deleteSavedLead,
  getHostCompliance,
  listSavedLeads,
  saveDirectoryLeads,
  upsertHostCompliance,
  type DirectoryImporterBindings,
  type DirectoryLeadInput,
} from './d1Store'
import { searchGooglePlacesLeads } from './googlePlaces'

const IMPORTER_USER_AGENT = 'LeadGenerator-Importer/1.0'
const MIN_POLITE_DELAY_MS = 2000
const ROBOTS_TTL_MS = 15 * 60 * 1000
const UPSTREAM_FETCH_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5
const MAX_RETRIES = 2
const MAX_BODY_BYTES = 5 * 1024 * 1024

interface RobotsRuleGroup {
  agents: string[]
  allows: string[]
  disallows: string[]
  crawlDelayMs: number | null
}

interface RobotsCacheEntry {
  fetchedAt: number
  status: number
  groups: RobotsRuleGroup[]
  allowAllOnUnavailable: boolean
  warning?: string
}

const robotsCache = new Map<string, RobotsCacheEntry>()
const lastRequestByHost = new Map<string, number>()

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  '169.254.169.254',
])

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.in-addr.arpa',
  '.ip6.arpa',
]

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseDottedIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0], nums[1], nums[2], nums[3]]
}

function isBlockedIpv4(host: string): boolean {
  const octets = parseDottedIpv4(host)
  if (!octets) return false
  const [a, b, c] = octets
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  return false
}

function isBlockedIpv6(host: string): boolean {
  const lower = host.split('%')[0].replace(/^\[|\]$/g, '').toLowerCase()
  if (lower === '::' || lower === '::1') return true
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true
  if (/^fe[89ab][0-9a-f]:/.test(lower) || lower.startsWith('fe80:')) return true
  if (lower.startsWith('ff')) return true
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7)
    if (tail.includes('.')) return isBlockedIpv4(tail)
  }
  return false
}

function validateUrl(rawUrl: string): { valid: boolean; url?: URL; error?: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { valid: false, error: 'Invalid URL format. Include http:// or https://.' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: `Unsupported URL scheme "${parsed.protocol}". Only http:// and https:// are allowed.`,
    }
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Credentials embedded in URL are blocked.' }
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!host) return { valid: false, error: 'Missing hostname.' }

  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { valid: false, error: `SSRF guard blocked internal hostname "${host}".` }
  }

  if (host.includes(':')) {
    if (isBlockedIpv6(host)) {
      return { valid: false, error: `SSRF guard blocked private/loopback IPv6 "${host}".` }
    }
  } else if (parseDottedIpv4(host)) {
    if (isBlockedIpv4(host)) {
      return { valid: false, error: `SSRF guard blocked private/loopback IPv4 "${host}".` }
    }
  } else if (!host.includes('.')) {
    return { valid: false, error: `SSRF guard blocked single-label hostname "${host}".` }
  }

  return { valid: true, url: parsed }
}

function parseRobotsTxt(content: string): RobotsRuleGroup[] {
  const groups: RobotsRuleGroup[] = []
  let current: RobotsRuleGroup | null = null
  let seenDirective = false

  for (const rawLine of content.split(/\r?\n/)) {
    const hashIdx = rawLine.indexOf('#')
    const line = (hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine).trim()
    if (!line) continue
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue

    const field = line.slice(0, colonIdx).trim().toLowerCase()
    const value = line.slice(colonIdx + 1).trim()

    if (field === 'user-agent') {
      if (!current || seenDirective) {
        current = { agents: [], allows: [], disallows: [], crawlDelayMs: null }
        groups.push(current)
        seenDirective = false
      }
      if (value) current.agents.push(value.toLowerCase())
      continue
    }

    if (!current) continue
    seenDirective = true

    if (field === 'disallow' && value) current.disallows.push(value)
    else if (field === 'allow' && value) current.allows.push(value)
    else if (field === 'crawl-delay') {
      const sec = Number.parseFloat(value)
      if (Number.isFinite(sec) && sec >= 0) current.crawlDelayMs = Math.round(sec * 1000)
    }
  }

  return groups
}

function patternMatches(pattern: string, path: string): boolean {
  if (!pattern) return false
  const anchored = pattern.endsWith('$')
  const clean = anchored ? pattern.slice(0, -1) : pattern
  const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}${anchored ? '$' : ''}`).test(path)
}

function evaluateRobots(groups: RobotsRuleGroup[], pathAndQuery: string) {
  const ua = IMPORTER_USER_AGENT.toLowerCase()
  const product = ua.split('/')[0]

  const specific = groups.filter((g) =>
    g.agents.some((a) => a !== '*' && (ua.startsWith(a) || product.startsWith(a) || a.startsWith(product)))
  )
  const applicable = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes('*'))

  let bestLen = -1
  let decision: 'allow' | 'disallow' = 'allow'
  let matchedRule: string | undefined
  let crawlDelayMs: number | null = null

  for (const g of applicable) {
    if (g.crawlDelayMs !== null) {
      crawlDelayMs = crawlDelayMs === null ? g.crawlDelayMs : Math.max(crawlDelayMs, g.crawlDelayMs)
    }
    for (const allow of g.allows) {
      if (patternMatches(allow, pathAndQuery) && allow.length >= bestLen) {
        bestLen = allow.length
        decision = 'allow'
        matchedRule = `Allow: ${allow}`
      }
    }
    for (const disallow of g.disallows) {
      if (patternMatches(disallow, pathAndQuery) && disallow.length > bestLen) {
        bestLen = disallow.length
        decision = 'disallow'
        matchedRule = `Disallow: ${disallow}`
      }
    }
  }

  return { allowed: decision === 'allow', crawlDelayMs, matchedRule }
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null
  const trimmed = headerVal.trim()
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10) * 1000
  const dateMs = Date.parse(trimmed)
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null
}

async function politeWait(
  db: D1Database | undefined,
  origin: string,
  host: string,
  delayMs: number
): Promise<void> {
  let dbLastRequest = 0
  if (db) {
    try {
      const row = await getHostCompliance(db, origin)
      if (row?.lastRequestAt) dbLastRequest = row.lastRequestAt
    } catch {
      // Fallback to in-memory tracker if D1 is unavailable
    }
  }

  const memLast = lastRequestByHost.get(host) ?? 0
  const last = Math.max(memLast, dbLastRequest)
  if (last > 0) {
    const remaining = delayMs - (Date.now() - last)
    if (remaining > 0) await sleep(remaining)
  }

  const now = Date.now()
  lastRequestByHost.set(host, now)
  if (db) {
    try {
      await upsertHostCompliance(db, {
        origin,
        lastRequestAt: now,
        crawlDelayMs: delayMs,
      })
    } catch {
      // Safe fallback to in-memory cache
    }
  }
}

async function fetchWithBackoff(
  db: D1Database | undefined,
  origin: string,
  url: string,
  host: string,
  delayMs: number
) {
  const warnings: string[] = []
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await politeWait(db, origin, host, delayMs)
    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
        headers: {
          'User-Agent': IMPORTER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/ld+json,text/plain;q=0.8',
        },
      })
    } catch (err) {
      const reason =
        err instanceof Error
          ? err.name === 'TimeoutError' || err.name === 'AbortError'
            ? `Timed out after ${UPSTREAM_FETCH_TIMEOUT_MS / 1000}s`
            : err.message
          : 'Network or TLS failure'
      if (attempt === MAX_RETRIES) {
        return { warnings, error: `Upstream request failed for ${host}: ${reason}.` }
      }
      const waitMs = Math.min(delayMs * 2 ** (attempt + 1), 15_000)
      warnings.push(`Request attempt ${attempt + 1} failed (${reason}); retrying cleanly.`)
      await sleep(waitMs)
      continue
    }

    if (response.status === 429 || response.status === 503) {
      if (attempt === MAX_RETRIES) {
        return { response, warnings, error: `HTTP ${response.status} after ${MAX_RETRIES + 1} attempts.` }
      }
      const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
      const waitMs = Math.min(retryAfter !== null ? Math.max(retryAfter, delayMs) : delayMs * 2 ** (attempt + 1), 30_000)
      warnings.push(`Received HTTP ${response.status}; backed off ${(waitMs / 1000).toFixed(1)}s.`)
      await sleep(waitMs)
      continue
    }
    return { response, warnings }
  }
  return { warnings, error: 'Retry attempts exhausted.' }
}

export const directoryImporterRoutes = new Hono<{ Bindings: DirectoryImporterBindings }>()

directoryImporterRoutes.get('/health', async (c) => {
  const db = c.env?.['lead-gen-db']
  const d1Connected = db ? await checkD1Health(db) : false
  return c.json({ ok: true, d1Connected })
})

directoryImporterRoutes.get('/leads', async (c) => {
  const db = c.env?.['lead-gen-db']
  if (!db) {
    return c.json(
      { ok: false, error: 'D1 database binding "lead-gen-db" is not available.', leads: [] },
      503
    )
  }
  try {
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const leads = await listSavedLeads(db, rawLimit)
    return c.json({ ok: true, leads })
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to query D1 saved leads.',
        leads: [],
      },
      503
    )
  }
})

directoryImporterRoutes.post('/leads/save', async (c) => {
  const db = c.env?.['lead-gen-db']
  if (!db) {
    return c.json(
      { ok: false, error: 'D1 database binding "lead-gen-db" is not available.' },
      503
    )
  }

  let body: { leads?: DirectoryLeadInput[] }
  try {
    body = await c.req.json<{ leads?: DirectoryLeadInput[] }>()
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON request body.' }, 400)
  }

  if (!Array.isArray(body?.leads)) {
    return c.json({ ok: false, error: 'Request body must include a "leads" array.' }, 400)
  }

  try {
    const result = await saveDirectoryLeads(db, body.leads)
    return c.json({ ok: true, ...result })
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to save leads to D1.',
      },
      503
    )
  }
})

directoryImporterRoutes.delete('/leads/:id', async (c) => {
  const db = c.env?.['lead-gen-db']
  if (!db) {
    return c.json(
      { ok: false, error: 'D1 database binding "lead-gen-db" is not available.' },
      503
    )
  }
  try {
    const id = c.req.param('id')
    const result = await deleteSavedLead(db, id)
    return c.json({ ok: true, ...result })
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to delete lead from D1.',
      },
      503
    )
  }
})

directoryImporterRoutes.post('/places-search', async (c) => {
  const headerKey = c.req.header('X-Google-Places-Key')?.trim()
  const envKey = c.env?.GOOGLE_PLACES_API_KEY?.trim()
  const apiKey = headerKey || envKey

  if (!apiKey) {
    return c.json(
      {
        ok: false,
        error:
          'Paste your Google Places API (New) key in the API Key field above to run a live search.',
      },
      400
    )
  }

  let body: { query?: string; location?: string; maxLeads?: number }
  try {
    body = await c.req.json<{ query?: string; location?: string; maxLeads?: number }>()
  } catch {
    return c.json({ ok: false, error: 'Invalid JSON request body.' }, 400)
  }

  const result = await searchGooglePlacesLeads(
    {
      query: typeof body?.query === 'string' ? body.query : '',
      location: typeof body?.location === 'string' ? body.location : '',
      maxLeads: body?.maxLeads,
    },
    apiKey
  )

  return c.json(result, result.ok ? 200 : (result.status as 400 | 502 | 503))
})

directoryImporterRoutes.post('/fetch', async (c) => {
  let body: { url?: string }
  try {
    body = await c.req.json<{ url?: string }>()
  } catch {
    return c.json(
      {
        ok: false,
        status: 400,
        finalUrl: '',
        contentType: '',
        html: '',
        robotsAllowed: false,
        robotsStatus: 'unknown',
        crawlDelayMs: MIN_POLITE_DELAY_MS,
        warnings: [],
        error: 'Invalid JSON request body.',
      },
      400
    )
  }

  const rawUrl = typeof body?.url === 'string' ? body.url : ''
  let validation = validateUrl(rawUrl)
  if (!validation.valid || !validation.url) {
    return c.json(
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
        error: validation.error,
      },
      400
    )
  }

  const db = c.env?.['lead-gen-db']
  let currentUrl = validation.url
  const warnings: string[] = []

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const origin = currentUrl.origin
    const host = currentUrl.hostname.toLowerCase()
    const pathAndQuery = `${currentUrl.pathname || '/'}${currentUrl.search || ''}`

    let cached = robotsCache.get(origin)
    if (!cached || Date.now() - cached.fetchedAt >= ROBOTS_TTL_MS) {
      if (db) {
        try {
          const dbRow = await getHostCompliance(db, origin)
          if (
            dbRow &&
            dbRow.robotsTxt !== null &&
            dbRow.robotsFetchedAt !== null &&
            Date.now() - dbRow.robotsFetchedAt < ROBOTS_TTL_MS
          ) {
            cached = {
              fetchedAt: dbRow.robotsFetchedAt,
              status: dbRow.robotsTxt === '' ? 404 : 200,
              groups: dbRow.robotsTxt ? parseRobotsTxt(dbRow.robotsTxt) : [],
              allowAllOnUnavailable: true,
            }
            robotsCache.set(origin, cached)
          }
        } catch {
          // Safe fallback to live fetch / in-memory cache
        }
      }
    }

    if (!cached || Date.now() - cached.fetchedAt >= ROBOTS_TTL_MS) {
      const robotsRes = await fetchWithBackoff(
        db,
        origin,
        `${origin}/robots.txt`,
        host,
        MIN_POLITE_DELAY_MS
      )
      warnings.push(...robotsRes.warnings)

      if (robotsRes.error || !robotsRes.response) {
        return c.json(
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
            error: `Could not verify ${origin}/robots.txt (${robotsRes.error ?? 'network failure'}). Use Paste / Upload Saved HTML or Live Places Search.`,
          },
          502
        )
      }

      if (robotsRes.response.status >= 500) {
        cached = {
          fetchedAt: Date.now(),
          status: robotsRes.response.status,
          groups: [],
          allowAllOnUnavailable: false,
          warning: `${origin}/robots.txt returned HTTP ${robotsRes.response.status}.`,
        }
        robotsCache.set(origin, cached)
      } else if (robotsRes.response.status >= 400) {
        const fetchedAt = Date.now()
        cached = {
          fetchedAt,
          status: robotsRes.response.status,
          groups: [],
          allowAllOnUnavailable: true,
        }
        robotsCache.set(origin, cached)
        if (db) {
          try {
            await upsertHostCompliance(db, {
              origin,
              robotsTxt: '',
              robotsFetchedAt: fetchedAt,
              crawlDelayMs: MIN_POLITE_DELAY_MS,
            })
          } catch {
            // Safe fallback
          }
        }
      } else {
        let text = ''
        try {
          text = await robotsRes.response.text()
        } catch {
          text = ''
        }
        const fetchedAt = Date.now()
        const groups = parseRobotsTxt(text)
        const preEval = evaluateRobots(groups, pathAndQuery)
        const effectiveCrawlDelay = Math.max(MIN_POLITE_DELAY_MS, preEval.crawlDelayMs ?? 0)
        cached = {
          fetchedAt,
          status: robotsRes.response.status,
          groups,
          allowAllOnUnavailable: true,
        }
        robotsCache.set(origin, cached)
        if (db) {
          try {
            await upsertHostCompliance(db, {
              origin,
              robotsTxt: text,
              robotsFetchedAt: fetchedAt,
              crawlDelayMs: effectiveCrawlDelay,
            })
          } catch {
            // Safe fallback
          }
        }
      }
    }

    if (!cached.allowAllOnUnavailable) {
      return c.json(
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
          error: `${cached.warning ?? 'robots.txt unavailable'}; use Paste / Upload Saved HTML or Live Places Search.`,
        },
        403
      )
    }

    const robotsEval = evaluateRobots(cached.groups, pathAndQuery)
    const effectiveDelay = Math.max(MIN_POLITE_DELAY_MS, robotsEval.crawlDelayMs ?? 0)
    if (!robotsEval.allowed) {
      return c.json(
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
          error: `Disallowed by robots.txt (${robotsEval.matchedRule ?? 'Disallow'}). Use Paste / Upload Saved HTML or Live Places Search.`,
        },
        403
      )
    }

    const pageRes = await fetchWithBackoff(
      db,
      origin,
      currentUrl.toString(),
      host,
      effectiveDelay
    )
    warnings.push(...pageRes.warnings)
    if (pageRes.error || !pageRes.response) {
      const errStatus = pageRes.response?.status && pageRes.response.status >= 400 ? pageRes.response.status : 502
      return new Response(
        JSON.stringify({
          ok: false,
          status: errStatus,
          finalUrl: currentUrl.toString(),
          contentType: '',
          html: '',
          robotsAllowed: true,
          robotsStatus: 'allowed',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: pageRes.error ?? 'Network failure.',
        }),
        { status: errStatus, headers: { 'Content-Type': 'application/json' } }
      )
    }

    if (pageRes.response.status >= 300 && pageRes.response.status < 400) {
      const loc = pageRes.response.headers.get('location')
      if (!loc || hop === MAX_REDIRECTS) {
        return c.json(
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
        )
      }
      let resolvedRedirect: string
      try {
        resolvedRedirect = new URL(loc, currentUrl).toString()
      } catch {
        return c.json(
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
        )
      }
      validation = validateUrl(resolvedRedirect)
      if (!validation.valid || !validation.url) {
        return c.json(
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
        )
      }
      currentUrl = validation.url
      continue
    }

    const contentType = pageRes.response.headers.get('content-type') ?? ''
    if (!pageRes.response.ok) {
      const upstreamStatus =
        pageRes.response.status >= 400 && pageRes.response.status <= 599
          ? pageRes.response.status
          : 502
      return new Response(
        JSON.stringify({
          ok: false,
          status: upstreamStatus,
          finalUrl: currentUrl.toString(),
          contentType,
          html: '',
          robotsAllowed: true,
          robotsStatus: 'allowed',
          crawlDelayMs: effectiveDelay,
          warnings,
          error: `Upstream HTTP ${pageRes.response.status} from ${currentUrl.hostname}. Try Live Places Search or Paste / Upload Saved HTML.`,
        }),
        { status: upstreamStatus, headers: { 'Content-Type': 'application/json' } }
      )
    }

    let html = ''
    try {
      html = await pageRes.response.text()
    } catch (err) {
      return c.json(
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
          error: `Failed reading upstream response body from ${currentUrl.hostname}: ${err instanceof Error ? err.message : 'stream error'}.`,
        },
        502
      )
    }
    if (html.length > MAX_BODY_BYTES) {
      return c.json(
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
      )
    }

    return c.json({
      ok: true,
      status: pageRes.response.status,
      finalUrl: currentUrl.toString(),
      contentType,
      html,
      robotsAllowed: true,
      robotsStatus: 'allowed',
      crawlDelayMs: effectiveDelay,
      warnings,
    })
  }

  return c.json(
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
  )
})
