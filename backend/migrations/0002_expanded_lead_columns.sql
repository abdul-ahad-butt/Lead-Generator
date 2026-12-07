-- Migration: 0002_expanded_lead_columns.sql
-- Adds expanded 10-column schema fields to directory_leads.

ALTER TABLE directory_leads ADD COLUMN contact_role TEXT DEFAULT '';
ALTER TABLE directory_leads ADD COLUMN practice_areas TEXT DEFAULT '';
ALTER TABLE directory_leads ADD COLUMN website TEXT DEFAULT '';
ALTER TABLE directory_leads ADD COLUMN hours_or_notes TEXT DEFAULT '';
