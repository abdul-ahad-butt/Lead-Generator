# USA Contact Profile Generator & Compliant Directory Lead Importer

A full-stack lead generation and compliant directory extraction platform built on **React 19 + Vite + Tailwind CSS + SheetJS** (Cloudflare Pages) and **Hono + Cloudflare Workers + D1** (Cloudflare Workers).

## Live Deployment
- **Frontend & Same-Origin Pages Functions (Cloudflare Pages):** https://lead-generator-8wp.pages.dev/
- **API Endpoints (Same-Origin):** `https://lead-generator-8wp.pages.dev/api/directory-importer/*` via `frontend/functions/api/directory-importer/[[route]].ts`
- **Standalone Worker (Optional / Legacy):** `backend/` (`https://lead-generator.abdulahadbutt420.workers.dev/`)

Both the React frontend and same-origin `/api/directory-importer/*` Pages Function deploy automatically together on every push to GitHub under Cloudflare Pages (`frontend/`).

---

## Architecture

### 1. Frontend (`frontend/`)
- **USA Generator (`src/profileGenerator.ts`, `src/usePhoneStateSync.ts`, `src/excelExporter.ts`, `src/ResultsSection.tsx`):**
  Generates state-aligned NANP phone profiles synced with realistic addresses, area codes, and instant `.xlsx` export.
- **Compliant Directory Lead Importer (`src/directory-importer/` — lazy-loaded via `React.lazy`):**
  - **Live Places Search (API):** Query Google Places API (New) using an optional in-tab `X-Google-Places-Key` header (kept in memory on the Worker and never stored in D1 or logs).
  - **Import from URL:** Fetches authorized public directories through the Cloudflare Worker compliance proxy enforcing `robots.txt` (`LeadGenerator-Importer/1.0`), SSRF guards, polite per-host delays, and optional `robots.txt`-compliant firm-website enrichment.
  - **Paste / Upload Saved HTML:** Offline multi-file `.html` / pasted HTML extraction supporting 10 structured lead fields (`companyOrFirm`, `contactRole`, `fullName`, `phone`, `practiceAreas`, `email`, `address`, `website`, `hoursOrNotes`, `sourceUrl`) with `-----` placeholders for unfound fields.
  - **Exports & Filtering:** Live search, quick filters (`All`, `Has Email`, `Has Phone`, `Has Website`), bulk select/clear controls, and on-demand dynamic `xlsx` export (`.xlsx`, UTF-8 BOM `.csv`, Google Sheets TSV clipboard + `sheets.new`).

### 2. Backend (`backend/`)
- **Hono Worker Entry (`src/index.ts`):** Top-level `fetch` wrapper enforcing CORS headers across `200`, `204` preflight, `400`, `404`, `500`, and `503` responses for `https://lead-generator-8wp.pages.dev`, Pages preview subdomains, and local `http://localhost:5173` / `http://127.0.0.1:5173`.
- **Self-Bootstrapping D1 Store (`src/directory-importer/d1Store.ts`):** Idempotent schema setup (`directory_leads`, `host_compliance_cache`, and backward-compatible column additions) cached per isolate.
- **Compliance Proxy (`src/directory-importer/complianceProxy.ts`):** `/health`, `/fetch`, `/places-search`, `/leads`, `/leads/save`, and `/leads/:id`.

---

## Local Development & Verification

### Frontend (`frontend/`)
```powershell
cd frontend
npm run dev
node --test tests/directoryImporter.test.ts
.\node_modules\.bin\oxlint.cmd
.\node_modules\.bin\tsc.cmd -b
.\node_modules\.bin\vite.cmd build
```

### Backend (`backend/`)
```powershell
cd backend
.\node_modules\.bin\wrangler.cmd dev --local
..\frontend\node_modules\.bin\tsc.cmd -p tsconfig.json --noEmit
```
