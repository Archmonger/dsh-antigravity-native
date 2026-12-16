/**
 * Bridge the Antigravity child's model HTTP through the host's fetch.
 *
 * `agy` makes its own outbound requests, so a plugin that intercepts the
 * host's fetch never sees them. This loopback forwarder gives the child a
 * `CLOUD_CODE_URL` that points back into the host, then performs the real
 * request with `globalThis.fetch` in the async context captured from the DSH
 * stream. Any fetch-level plugin (compression, logging, routing) can therefore
 * observe and rewrite the model traffic without provider-specific code here.
 *
 * @module dsh-antigravity-native/host-fetch-bridge
 */

import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'

const DEFAULT_UPSTREAM = 'https://daily-cloudcode-pa.googleapis.com'
const MAX_REQUEST_BYTES = 64 * 1024 * 1024
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'content-encoding',
])

/**
 * Capture the current async-context chain (including plugin-owned
 * AsyncLocalStorage stores) so the forwarder can run a fetch as though it
 * were issued directly by the current DSH model stream.
 *
 * @returns {(fn: () => any) => any}
 */
export function captureHostContext() {
  if (typeof AsyncLocalStorage.snapshot === 'function') return AsyncLocalStorage.snapshot()
  return (fn) => fn()
}

function trimSlash(value) {
  return value.replace(/\/+$/, '')
}

/**
 * One loopback HTTP bridge shared by every Antigravity child of a plugin
 * instance. Each child gets an unguessable route token; requests are mapped
 * back to the upstream base (agy's normal Google endpoint unless the host
 * explicitly points `CLOUD_CODE_URL` elsewhere).
 */
export class HostFetchBridge {
  #server
  #origin
  #routes = new Map()
  #upstream
  #starting
  #log

  constructor({ upstream, log } = {}) {
    const configured = typeof upstream === 'string' && upstream.length > 0
      ? upstream
      : typeof process.env.CLOUD_CODE_URL === 'string' && process.env.CLOUD_CODE_URL.length > 0
        ? process.env.CLOUD_CODE_URL
        : DEFAULT_UPSTREAM
    this.#upstream = trimSlash(configured)
    this.#log = log
  }

  get origin() {
    return this.#origin
  }

  async ensure() {
    if (this.#origin !== undefined) return this.#origin
    if (this.#starting === undefined) {
      this.#starting = new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
          void this.#handle(req, res)
        })
        server.on('clientError', (_error, socket) => socket.destroy())
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          const address = server.address()
          if (address === null || typeof address === 'string') {
            server.close()
            reject(new Error('host fetch bridge did not bind a TCP port'))
            return
          }
          this.#server = server
          this.#origin = `http://127.0.0.1:${address.port}`
          server.unref?.()
          resolve(this.#origin)
        })
      })
    }
    try {
      return await this.#starting
    } catch (error) {
      this.#starting = undefined
      throw error
    }
  }

  /**
   * Allocate a route for one child process. `run` is the captured DSH stream
   * context; `update` refreshes it when the same process starts another turn.
   */
  route(run) {
    if (this.#origin === undefined) throw new Error('host fetch bridge is not started')
    const token = randomBytes(24).toString('hex')
    const state = { run: typeof run === 'function' ? run : (fn) => fn() }
    const routes = this.#routes
    routes.set(token, state)
    return {
      baseUrl: `${this.#origin}/${token}`,
      update(next) {
        if (typeof next === 'function') state.run = next
      },
      release() {
        routes.delete(token)
      },
    }
  }

  async close() {
    this.#routes.clear()
    const server = this.#server
    this.#server = undefined
    this.#origin = undefined
    this.#starting = undefined
    if (server === undefined) return
    await new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  async #handle(req, res) {
    let parsed
    try {
      parsed = new URL(req.url ?? '/', this.#origin ?? 'http://127.0.0.1')
    } catch {
      res.writeHead(400)
      res.end('bad request')
      return
    }
    const segments = parsed.pathname.split('/').filter((part, index) => index > 0)
    const token = segments[0]
    const route = token === undefined ? undefined : this.#routes.get(token)
    if (route === undefined) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const targetPath = segments.length > 1 ? `/${segments.slice(1).join('/')}` : '/'
    const method = req.method ?? 'GET'
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    let body
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        const chunks = []
        let total = 0
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        for (const chunk of chunks) {
          total += chunk.length
          if (total > MAX_REQUEST_BYTES) {
            res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('request body too large')
            return
          }
        }
        body = Buffer.concat(chunks)
      } catch (error) {
        if (!res.headersSent) res.writeHead(400)
        res.end('request body unreadable')
        this.#log?.debug?.('antigravity-native: host fetch bridge request body failed: %s', error?.message ?? error)
        return
      }
    }

    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower) || lower === 'accept-encoding') continue
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item)
      } else {
        headers.set(name, value)
      }
    }

    const target = `${this.#upstream}${targetPath}${parsed.search}`
    try {
      await route.run(async () => {
        const response = await globalThis.fetch(target, {
          method,
          headers,
          body: body !== undefined && body.length > 0 ? body : undefined,
          signal: controller.signal,
          redirect: 'manual',
        })
        const out = {}
        for (const [name, value] of response.headers) {
          if (!HOP_BY_HOP.has(name.toLowerCase())) out[name] = value
        }
        res.writeHead(response.status, out)
        if (method === 'HEAD' || response.body === null || response.status === 204 || response.status === 304) {
          res.end()
          return
        }
        const reader = response.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!res.write(value)) {
              await new Promise((resolve) => {
                const finish = () => {
                  res.off('drain', finish)
                  res.off('close', finish)
                  resolve()
                }
                res.once('drain', finish)
                res.once('close', finish)
              })
            }
          }
          res.end()
        } finally {
          reader.cancel().catch(() => {})
        }
      })
    } catch (error) {
      if (controller.signal.aborted) {
        res.destroy()
        return
      }
      this.#log?.debug?.('antigravity-native: host fetch bridge %s %s failed: %s', method, targetPath, error?.message ?? error)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`host fetch bridge failed: ${error?.message ?? error}`)
    }
  }
}
