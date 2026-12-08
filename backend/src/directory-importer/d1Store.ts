export type DirectoryImporterBindings = {
  'lead-gen-db': D1Database
  GOOGLE_PLACES_API_KEY?: string
}

export interface DirectoryLeadInput {
  id?: string
  fullName?: string
  companyOrFirm?: string
  contactRole?: string
  phone?: string
  practiceAreas?: string
  email?: string
  address?: string
  website?: string
  hoursOrNotes?: string
  locale?: string
  sourceUrl?: string
}

export interface SavedDirectoryLead {
  id: string
  originalId?: string
  dedupeKey: string
  fullName: string
  companyOrFirm: string
  contactRole: string
  phone: string
  practiceAreas: string
  email: string
  address: string
  website: string
  hoursOrNotes: string
  locale: string
  sourceUrl: string
  createdAt: string
}

export interface HostComplianceRecord {
  origin: string
  robotsTxt: string | null
  robotsFetchedAt: number | null
  lastRequestAt: number | null
  crawlDelayMs: number
}

function cleanText(val: unknown): string {
  return typeof val === 'string' ? val.replace(/\s+/g, ' ').trim() : ''
}

function cleanEmail(val: unknown): string {
  return cleanText(val).replace(/^mailto:/i, '').toLowerCase()
}

function canonicalPhoneDigits(phone: string, locale: string): string {
  let digits = phone.replace(/\D/g, '')
  if (!digits) return ''
  if (locale === 'US' || (!locale && digits.length === 11 && digits.startsWith('1'))) {
    if (digits.startsWith('001') && digits.length === 13) digits = digits.slice(3)
    else if (digits.startsWith('1') && digits.length === 11) digits = digits.slice(1)
  } else if (locale === 'UK') {
    if (digits.startsWith('00440') && digits.length >= 13) digits = digits.slice(5)
    else if (digits.startsWith('0044') && digits.length >= 13) digits = digits.slice(4)
    else if (digits.startsWith('440') && digits.length >= 12) digits = digits.slice(3)
    else if (digits.startsWith('44') && digits.length >= 11) digits = digits.slice(2)
    else if (digits.startsWith('0') && (digits.length === 10 || digits.length === 11)) {
      digits = digits.slice(1)
    }
  } else if (locale === 'ES') {
    if (digits.startsWith('0034') && digits.length === 13) digits = digits.slice(4)
    else if (digits.startsWith('34') && digits.length === 11) digits = digits.slice(2)
  }
  return digits
}

export function computeLeadDedupeKey(lead: DirectoryLeadInput): string {
  const email = cleanEmail(lead.email)
  if (email) {
    return `email:${email}`
  }

  const locale = cleanText(lead.locale).toUpperCase()
  const phone = cleanText(lead.phone)
  const phoneDigits = canonicalPhoneDigits(phone, locale)
  if (phoneDigits.length >= 7) {
    return `phone:${locale || 'AUTO'}:${phoneDigits}`
  }

  const fullName = cleanText(lead.fullName).toLowerCase()
  const firm = cleanText(lead.companyOrFirm).toLowerCase()
  if (fullName || firm) {
    return `namefirm:${fullName}|${firm}`
  }

  return `anon:${crypto.randomUUID()}`
}

const EXTRA_LEAD_COLUMNS = [
  "ALTER TABLE directory_leads ADD COLUMN contact_role TEXT DEFAULT ''",
  "ALTER TABLE directory_leads ADD COLUMN practice_areas TEXT DEFAULT ''",
  "ALTER TABLE directory_leads ADD COLUMN website TEXT DEFAULT ''",
  "ALTER TABLE directory_leads ADD COLUMN hours_or_notes TEXT DEFAULT ''",
]

let schemaReady = false
let schemaInitPromise: Promise<void> | null = null

export async function ensureDirectoryImporterSchema(db: D1Database): Promise<void> {
  if (schemaReady) return
  if (schemaInitPromise) {
    await schemaInitPromise
    return
  }

  schemaInitPromise = (async () => {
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
      .run()

    await db
      .prepare(
        `CREATE INDEX IF NOT EXISTS idx_directory_leads_created_at
         ON directory_leads (created_at DESC)`
      )
      .run()

    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS host_compliance_cache (
          origin TEXT PRIMARY KEY,
          robots_txt TEXT,
          robots_fetched_at INTEGER,
          last_request_at INTEGER,
          crawl_delay_ms INTEGER DEFAULT 2000
        )`
      )
      .run()

    for (const alterSql of EXTRA_LEAD_COLUMNS) {
      try {
        await db.prepare(alterSql).run()
      } catch {
        // Ignore duplicate column error if schema already contains this column
      }
    }

    schemaReady = true
  })()

  try {
    await schemaInitPromise
  } finally {
    schemaInitPromise = null
  }
}

export async function checkD1Health(db: D1Database): Promise<boolean> {
  try {
    await ensureDirectoryImporterSchema(db)
    const row = await db.prepare('SELECT 1 AS ok').first<{ ok: number }>()
    return row?.ok === 1
  } catch {
    return false
  }
}

export async function listSavedLeads(
  db: D1Database,
  limit: number = 100
): Promise<SavedDirectoryLead[]> {
  await ensureDirectoryImporterSchema(db)
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit) || 100))

  try {
    const result = await db
      .prepare(
        `SELECT id, dedupe_key, full_name, company_or_firm, contact_role, phone, practice_areas, email, address, website, hours_or_notes, locale, source_url, created_at
         FROM directory_leads
         ORDER BY datetime(created_at) DESC, rowid DESC
         LIMIT ?`
      )
      .bind(safeLimit)
      .all<{
        id: string
        dedupe_key: string
        full_name: string
        company_or_firm: string | null
        contact_role: string | null
        phone: string | null
        practice_areas: string | null
        email: string | null
        address: string | null
        website: string | null
        hours_or_notes: string | null
        locale: string | null
        source_url: string | null
        created_at: string
      }>()

    return (result.results ?? []).map((row) => ({
      id: row.id,
      dedupeKey: row.dedupe_key,
      fullName: row.full_name,
      companyOrFirm: row.company_or_firm ?? '',
      contactRole: row.contact_role ?? '',
      phone: row.phone ?? '',
      practiceAreas: row.practice_areas ?? '',
      email: row.email ?? '',
      address: row.address ?? '',
      website: row.website ?? '',
      hoursOrNotes: row.hours_or_notes ?? '',
      locale: row.locale ?? 'auto',
      sourceUrl: row.source_url ?? '',
      createdAt: row.created_at,
    }))
  } catch {
    // Fallback if 0002_expanded_lead_columns.sql has not been applied yet
    const result = await db
      .prepare(
        `SELECT id, dedupe_key, full_name, company_or_firm, phone, email, address, locale, source_url, created_at
         FROM directory_leads
         ORDER BY datetime(created_at) DESC, rowid DESC
         LIMIT ?`
      )
      .bind(safeLimit)
      .all<{
        id: string
        dedupe_key: string
        full_name: string
        company_or_firm: string | null
        phone: string | null
        email: string | null
        address: string | null
        locale: string | null
        source_url: string | null
        created_at: string
      }>()

    return (result.results ?? []).map((row) => ({
      id: row.id,
      dedupeKey: row.dedupe_key,
      fullName: row.full_name,
      companyOrFirm: row.company_or_firm ?? '',
      contactRole: '',
      phone: row.phone ?? '',
      practiceAreas: '',
      email: row.email ?? '',
      address: row.address ?? '',
      website: '',
      hoursOrNotes: '',
      locale: row.locale ?? 'auto',
      sourceUrl: row.source_url ?? '',
      createdAt: row.created_at,
    }))
  }
}

export async function saveDirectoryLeads(
  db: D1Database,
  leads: DirectoryLeadInput[]
): Promise<{ savedCount: number; skippedCount: number; savedLeads: SavedDirectoryLead[] }> {
  await ensureDirectoryImporterSchema(db)
  const normalized = leads
    .map((lead) => {
      const fullName = cleanText(lead.fullName)
      const companyOrFirm = cleanText(lead.companyOrFirm)
      const contactRole = cleanText(lead.contactRole)
      const phone = cleanText(lead.phone)
      const practiceAreas = cleanText(lead.practiceAreas)
      const email = cleanEmail(lead.email)
      const address = cleanText(lead.address)
      const website = cleanText(lead.website)
      const hoursOrNotes = cleanText(lead.hoursOrNotes)
      const locale = cleanText(lead.locale) || 'auto'
      const sourceUrl = cleanText(lead.sourceUrl)

      if (!fullName && !companyOrFirm) return null

      const rawId = cleanText(lead.id)
      const id =
        rawId && !/^dir-lead-\d+$/.test(rawId) ? rawId : crypto.randomUUID()
      const dedupeKey = computeLeadDedupeKey({
        fullName,
        companyOrFirm,
        phone,
        email,
        locale,
      })

      return {
        id,
        originalId: rawId || id,
        dedupeKey,
        fullName,
        companyOrFirm,
        contactRole,
        phone,
        practiceAreas,
        email,
        address,
        website,
        hoursOrNotes,
        locale,
        sourceUrl,
      }
    })
    .filter((row): row is NonNullable<typeof row> => row !== null)

  if (normalized.length === 0) {
    return { savedCount: 0, skippedCount: 0, savedLeads: [] }
  }

  let batchResults: D1Result<unknown>[]
  try {
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO directory_leads (
         id, dedupe_key, full_name, company_or_firm, contact_role, phone, practice_areas, email, address, website, hours_or_notes, locale, source_url
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    batchResults = await db.batch(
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
    )
  } catch {
    const fallbackStmt = db.prepare(
      `INSERT OR IGNORE INTO directory_leads (
         id, dedupe_key, full_name, company_or_firm, phone, email, address, locale, source_url
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    batchResults = await db.batch(
      normalized.map((row) =>
        fallbackStmt.bind(
          row.id,
          row.dedupeKey,
          row.fullName,
          row.companyOrFirm,
          row.phone,
          row.email,
          row.address,
          row.locale,
          row.sourceUrl
        )
      )
    )
  }

  let savedCount = 0
  const savedLeads: SavedDirectoryLead[] = []
  const nowIso = new Date().toISOString()

  batchResults.forEach((res, idx) => {
    const changes = res.meta?.changes ?? 0
    if (changes > 0) {
      savedCount += 1
      const item = normalized[idx]
      savedLeads.push({
        id: item.id,
        originalId: item.originalId,
        dedupeKey: item.dedupeKey,
        fullName: item.fullName,
        companyOrFirm: item.companyOrFirm,
        contactRole: item.contactRole,
        phone: item.phone,
        practiceAreas: item.practiceAreas,
        email: item.email,
        address: item.address,
        website: item.website,
        hoursOrNotes: item.hoursOrNotes,
        locale: item.locale,
        sourceUrl: item.sourceUrl,
        createdAt: nowIso,
      })
    }
  })

  return {
    savedCount,
    skippedCount: normalized.length - savedCount,
    savedLeads,
  }
}

export async function deleteSavedLead(
  db: D1Database,
  id: string
): Promise<{ deleted: boolean }> {
  await ensureDirectoryImporterSchema(db)
  const cleanId = cleanText(id)
  if (!cleanId) return { deleted: false }

  const res = await db
    .prepare('DELETE FROM directory_leads WHERE id = ?')
    .bind(cleanId)
    .run()

  return { deleted: (res.meta?.changes ?? 0) > 0 }
}

export async function getHostCompliance(
  db: D1Database,
  origin: string
): Promise<HostComplianceRecord | null> {
  try {
    await ensureDirectoryImporterSchema(db)
    const row = await db
      .prepare(
        `SELECT origin, robots_txt, robots_fetched_at, last_request_at, crawl_delay_ms
         FROM host_compliance_cache
         WHERE origin = ?`
      )
      .bind(origin)
      .first<{
        origin: string
        robots_txt: string | null
        robots_fetched_at: number | null
        last_request_at: number | null
        crawl_delay_ms: number | null
      }>()

    if (!row) return null

    return {
      origin: row.origin,
      robotsTxt: row.robots_txt,
      robotsFetchedAt: row.robots_fetched_at,
      lastRequestAt: row.last_request_at,
      crawlDelayMs: row.crawl_delay_ms ?? 2000,
    }
  } catch {
    return null
  }
}

export async function upsertHostCompliance(
  db: D1Database,
  record: {
    origin: string
    robotsTxt?: string | null
    robotsFetchedAt?: number | null
    lastRequestAt?: number | null
    crawlDelayMs?: number | null
  }
): Promise<void> {
  try {
    await ensureDirectoryImporterSchema(db)
    await db
      .prepare(
        `INSERT INTO host_compliance_cache (
           origin, robots_txt, robots_fetched_at, last_request_at, crawl_delay_ms
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(origin) DO UPDATE SET
           robots_txt = COALESCE(excluded.robots_txt, host_compliance_cache.robots_txt),
           robots_fetched_at = COALESCE(excluded.robots_fetched_at, host_compliance_cache.robots_fetched_at),
           last_request_at = COALESCE(excluded.last_request_at, host_compliance_cache.last_request_at),
           crawl_delay_ms = COALESCE(excluded.crawl_delay_ms, host_compliance_cache.crawl_delay_ms)`
      )
      .bind(
        record.origin,
        record.robotsTxt ?? null,
        record.robotsFetchedAt ?? null,
        record.lastRequestAt ?? null,
        record.crawlDelayMs ?? 2000
      )
      .run()
  } catch {
    // Gracefully degrade to in-memory compliance cache if D1 table is missing/unavailable
  }
}
