// The model never receives a built-in Codex tool, and no unapproved call reaches its router.
import { createServer } from 'node:http'
import { Buffer } from 'node:buffer'

const MAX_BYTES = 16 * 1024 * 1024
class BoundaryError extends Error {}
const identifier = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : 'invalid'
function events(text) {
  return text
    .split(/\r?\n\r?\n/)
    .filter(Boolean)
    .flatMap((block) => {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      return data && data !== '[DONE]' ? [JSON.parse(data)] : []
    })
}

export function blockedCalls(text, names) {
  const complete = events(text).find((event) => event.type === 'response.completed')?.response
  if (!Array.isArray(complete?.output)) throw new BoundaryError('missing completed model output')
  const bad = complete.output.filter(
    (item) =>
      item.type === 'custom_tool_call' ||
      (item.type === 'function_call' &&
        (!names.includes(item.name) || (item.namespace && item.namespace !== 'functions')))
  )
  if (!bad.length) return null
  const calls = complete.output.filter((item) =>
    ['custom_tool_call', 'function_call'].includes(item.type)
  )
  for (const call of calls)
    if (typeof call.call_id !== 'string' || !call.call_id)
      throw new BoundaryError('rejected tool call has no protocol identity')
  return { output: complete.output, calls, bad }
}
export function modelRequest(text, tools, model) {
  const body = JSON.parse(text)
  if (body.model !== model || !Array.isArray(body.input))
    throw new BoundaryError('unexpected model request')
  body.input = body.input.filter((item) => item?.type !== 'additional_tools')
  body.tools = tools.map(({ name, description, inputSchema }) => ({
    type: 'function',
    name,
    description,
    parameters: inputSchema,
    strict: false
  }))
  body.tool_choice = 'auto'
  body.parallel_tool_calls = false
  return JSON.stringify(body)
}

export function checkedResponse(text, names) {
  const allowed = new Set(names)
  const item = (value) => {
    if (!value || !['message', 'reasoning', 'function_call'].includes(value.type)) {
      throw new BoundaryError(
        `model returned an unapproved output item: ${identifier(value?.type)}${value?.name ? ':' + identifier(value.name) : ''}`
      )
    }
    if (value.type === 'function_call' && !allowed.has(value.name)) {
      throw new BoundaryError(`model returned an unapproved tool call: ${identifier(value.name)}`)
    }
    if (value.namespace && value.namespace !== 'functions')
      throw new BoundaryError('unapproved tool namespace')
  }
  let completed = false
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data || data === '[DONE]') continue
    const event = JSON.parse(data)
    if (event.name && !allowed.has(event.name)) throw new BoundaryError('unapproved tool event')
    if (event.item) item(event.item)
    if (event.response?.output) event.response.output.forEach(item)
    if (event.type === 'response.completed') completed = true
    if (event.type === 'error' || event.type === 'response.failed')
      throw new Error('model response failed')
  }
  if (!completed) throw new BoundaryError('incomplete model response')
  return text
}

async function bounded(stream) {
  const parts = []
  let size = 0
  for await (const part of stream) {
    const bytes = Buffer.from(part)
    size += bytes.length
    if (size > MAX_BYTES) throw new Error('model transport exceeds 16 MiB')
    parts.push(bytes)
  }
  return Buffer.concat(parts).toString('utf8')
}

export async function modelGateway({ tools, model, transport = fetch, dryRun = false }) {
  const shutdown = new globalThis.AbortController()
  const audit = {
    requests: 0,
    upstreamRequests: 0,
    toolNames: tools.map(({ name }) => name),
    rejected: 0,
    denied: [],
    boundaryFailures: []
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/responses')
        throw new BoundaryError('unapproved model endpoint')
      if (req.headers['content-encoding'])
        throw new BoundaryError('compressed model requests are unsupported')
      const body = modelRequest(await bounded(req), tools, model)
      audit.requests++
      if (dryRun) throw new BoundaryError('dry-run request captured; no upstream model call')
      // Redirects cannot carry an authentication header to another host.
      const headers = { ...req.headers, host: 'chatgpt.com', 'content-type': 'application/json' }
      delete headers['content-length']
      delete headers.connection
      let request = JSON.parse(body)
      let response
      for (let attempt = 0; ; attempt++) {
        audit.upstreamRequests++
        const upstream = await transport('https://chatgpt.com/backend-api/codex/responses', {
          method: 'POST',
          headers,
          body: JSON.stringify(request),
          redirect: 'error',
          signal: globalThis.AbortSignal.any([
            shutdown.signal,
            globalThis.AbortSignal.timeout(600_000)
          ])
        })
        if (!upstream.ok) {
          const payload = await bounded(upstream.body)
          let detail
          try {
            detail = JSON.parse(payload).error?.message ?? 'unspecified backend error'
          } catch {
            detail = 'non-JSON backend error'
          }
          detail = String(detail)
            .replace(/(sk-ant-|ghp_|gho_|ghs_|ghu_|github_pat_)[A-Za-z0-9_.-]+/g, '$1<REDACTED>')
            .slice(0, 500)
          const ErrorType = upstream.status < 500 ? BoundaryError : Error
          throw new ErrorType(`model backend returned HTTP ${upstream.status}: ${detail}`)
        }
        const raw = await bounded(upstream.body)
        const denied = blockedCalls(raw, audit.toolNames)
        if (!denied) {
          response = checkedResponse(raw, audit.toolNames)
          break
        }
        if (attempt >= 10 || audit.denied.length + denied.bad.length > 100)
          throw new BoundaryError('denied tool ceiling exhausted')
        audit.denied.push(...denied.bad.map((call) => identifier(call.name)))
        // Continue the same model task with error results. Rejected calls never reach Codex.
        request = {
          ...request,
          input: [
            ...request.input,
            ...denied.output,
            ...denied.calls.map((call) => ({
              type:
                call.type === 'custom_tool_call'
                  ? 'custom_tool_call_output'
                  : 'function_call_output',
              call_id: call.call_id,
              output:
                'Tool denied without execution. Use only these function tools: ' +
                audit.toolNames.join(', ')
            }))
          ]
        }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(response)
    } catch (error) {
      audit.rejected++
      if (error instanceof BoundaryError && audit.boundaryFailures.length < 20)
        audit.boundaryFailures.push(error.message)
      res.writeHead(error instanceof BoundaryError ? 400 : 502, {
        'content-type': 'application/json'
      })
      res.end(JSON.stringify({ error: { message: error.message } }))
    }
  })
  server.on('upgrade', (_req, socket) =>
    socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n')
  )
  await new Promise((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    audit,
    close: async () => {
      shutdown.abort()
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  }
}
