-- Migration: 0001_directory_importer.sql
-- Adds D1 persistence for imported directory leads and cross-isolate host compliance caching.

CREATE TABLE IF NOT EXISTS directory_leads (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  company_or_firm TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  locale TEXT DEFAULT 'auto',
  source_url TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_directory_leads_created_at
  ON directory_leads (created_at DESC);

CREATE TABLE IF NOT EXISTS host_compliance_cache (
  origin TEXT PRIMARY KEY,
  robots_txt TEXT,
  robots_fetched_at INTEGER,
  last_request_at INTEGER,
  crawl_delay_ms INTEGER DEFAULT 2000
);
