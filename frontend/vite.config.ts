import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { lookup } from 'node:dns/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ComplianceFetcher } from './src/directory-importer/complianceFetcher.ts'

function directoryImporterDevProxy(): Plugin {
  const fetcher = new ComplianceFetcher({
    resolveHostIps: async (hostname) => {
      const records = await lookup(hostname, { all: true })
      return records.map((r) => r.address)
    },
  })

  const attachMiddleware = (middlewares: {
    use: (
      path: string,
      handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void
    ) => void
  }) => {
    middlewares.use('/api/directory-importer/fetch', async (req, res, next) => {
      if (req.method !== 'POST') {
        next()
        return
      }

      const chunks: Buffer[] = []
      let totalSize = 0
      req.on('data', (chunk: Buffer) => {
        totalSize += chunk.length
        if (totalSize <= 64 * 1024) {
          chunks.push(chunk)
        }
      })

      req.on('end', async () => {
        res.setHeader('Content-Type', 'application/json')
        if (totalSize > 64 * 1024) {
          res.statusCode = 413
          res.end(JSON.stringify({ ok: false, status: 413, error: 'Request payload too large.' }))
          return
        }

        let targetUrl = ''
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { url?: unknown }
          targetUrl = typeof parsed?.url === 'string' ? parsed.url : ''
        } catch {
          res.statusCode = 400
          res.end(JSON.stringify({ ok: false, status: 400, error: 'Invalid JSON request body.' }))
          return
        }

        const result = await fetcher.fetchCompliantUrl(targetUrl)
        res.statusCode = result.ok ? 200 : result.status || 400
        res.end(JSON.stringify(result))
      })
    })

    // Forward D1 persistence, Places Search & health routes in local dev to Wrangler (`127.0.0.1:8787`)
    middlewares.use('/api/directory-importer', async (req, res, next) => {
      const reqUrl = req.url ?? ''
      if (
        !reqUrl.startsWith('/leads') &&
        !reqUrl.startsWith('/health') &&
        !reqUrl.startsWith('/places-search')
      ) {
        next()
        return
      }

      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', async () => {
        res.setHeader('Content-Type', 'application/json')
        try {
          const target = `http://127.0.0.1:8787/api/directory-importer${reqUrl}`
          const method = req.method ?? 'GET'
          const bodyBuffer =
            method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks)
          const upstreamHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          }
          const placesKeyHeader = req.headers['x-google-places-key']
          if (typeof placesKeyHeader === 'string' && placesKeyHeader.trim()) {
            upstreamHeaders['X-Google-Places-Key'] = placesKeyHeader.trim()
          }
          const upstream = await fetch(target, {
            method,
            headers: upstreamHeaders,
            body: bodyBuffer,
          })
          res.statusCode = upstream.status
          res.end(await upstream.text())
        } catch {
          res.statusCode = 503
          res.end(
            JSON.stringify({
              ok: false,
              error:
                'Local Wrangler dev server is not running on http://127.0.0.1:8787. Start backend with `npm run dev` in backend/ or set VITE_API_BASE_URL.',
            })
          )
        }
      })
    })
  }

  return {
    name: 'directory-importer-compliant-proxy',
    configureServer(server) {
      attachMiddleware(server.middlewares)
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares)
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    directoryImporterDevProxy(),
  ],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('/node_modules/xlsx/') || id.includes('\\node_modules\\xlsx\\')) {
            return 'vendor-xlsx';
          }
          if (
            id.includes('/node_modules/framer-motion/') ||
            id.includes('\\node_modules\\framer-motion\\') ||
            id.includes('/node_modules/motion-dom/') ||
            id.includes('\\node_modules\\motion-dom\\') ||
            id.includes('/node_modules/motion-utils/') ||
            id.includes('\\node_modules\\motion-utils\\')
          ) {
            return 'vendor-motion';
          }
          if (
            id.includes('/node_modules/lucide-react/') ||
            id.includes('\\node_modules\\lucide-react\\')
          ) {
            return 'vendor-lucide';
          }
        },
      },
    },
  },
})
