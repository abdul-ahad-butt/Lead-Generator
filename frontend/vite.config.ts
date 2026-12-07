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
})
