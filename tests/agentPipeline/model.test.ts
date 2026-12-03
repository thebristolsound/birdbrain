import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  modelRequest,
  checkedResponse,
  modelGateway
  // @ts-expect-error - local script has no declarations
} from '../../scripts/agent-pipeline/model-gateway.mjs'
// @ts-expect-error - local script has no declarations
import { taskTools, runModel } from '../../scripts/agent-pipeline/model.mjs'
const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'model-boundary-'))
  dirs.push(dir)
  return dir
}
const tools = [
  { name: 'pipeline_read', description: 'Read snapshot', inputSchema: { type: 'object' } }
]
const event = (item: object) =>
  `data: ${JSON.stringify({ type: 'response.output_item.added', item })}\n\ndata: ${JSON.stringify({ type: 'response.completed', response: { output: [item] } })}\n\n`
describe('model transport tool boundary', () => {
  it('replaces every supplied built-in, hosted and namespaced tool with the controller definitions', () => {
    const result = JSON.parse(
      modelRequest(
        JSON.stringify({
          model: 'gpt-6.1-sol',
          input: [{ type: 'additional_tools', tools: [{ name: 'exec' }] }],
          tools: [
            { type: 'web_search' },
            { type: 'namespace', name: 'functions', tools: [{ name: 'exec' }] }
          ],
          tool_choice: { type: 'function', name: 'exec' }
        }),
        tools,
        'gpt-6.1-sol'
      )
    )
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual(['pipeline_read'])
    expect(result.tool_choice).toBe('auto')
    expect(result.input).toEqual([])
    expect(() => modelRequest('{"model":"other","input":[]}', tools, 'gpt-6.1-sol')).toThrow(
      'unexpected'
    )
  })
  it('rejects an unauthorized call anywhere in a buffered response before forwarding any event', () => {
    const good = { type: 'function_call', name: 'pipeline_read', arguments: '{}' }
    expect(checkedResponse(event(good), ['pipeline_read'])).toBe(event(good))
    for (const item of [
      { type: 'function_call', name: 'exec_command' },
      { type: 'web_search_call' },
      { ...good, namespace: 'host' }
    ])
      expect(() => checkedResponse(event(good) + event(item), ['pipeline_read'])).toThrow(
        'unapproved'
      )
    expect(() =>
      checkedResponse(
        event({ type: 'function_call', name: 'exec_command' }).replaceAll('data: ', 'data:') +
          event(good),
        ['pipeline_read']
      )
    ).toThrow('unapproved')
    expect(() =>
      checkedResponse('data: {"type":"response.in_progress"}\n', ['pipeline_read'])
    ).toThrow('incomplete')
    expect(() =>
      checkedResponse(
        event({ type: 'custom_tool_call', name: 'apply_patch', input: 'private-payload-canary' }),
        ['pipeline_read']
      )
    ).toThrow('unapproved output item: custom_tool_call:apply_patch')
  })
  it('forwards only a checked response to the app server and never follows an upstream redirect', async () => {
    let forwarded: Record<string, unknown> | undefined
    const gateway = await modelGateway({
      tools,
      model: 'gpt-6.1-sol',
      transport: async (_url: string, options: { body: string; redirect: string }) => {
        expect(options.redirect).toBe('error')
        forwarded = JSON.parse(options.body)
        return new Response(event({ type: 'function_call', name: 'exec_command' }), { status: 200 })
      }
    })
    try {
      const response = await fetch(gateway.url + '/responses', {
        method: 'POST',
        body: JSON.stringify({ model: 'gpt-6.1-sol', input: [], tools: [{ name: 'exec_command' }] })
      })
      expect(response.status).toBe(400)
      expect(await response.text()).not.toContain('data:')
      expect(forwarded?.tools).toHaveLength(1)
      expect(gateway.audit.rejected).toBe(1)
      expect(gateway.audit.boundaryFailures).toEqual([
        'rejected tool call has no protocol identity'
      ])
    } finally {
      await gateway.close()
    }
  })
})

describe.skipIf(process.env.BIRDBRAIN_PIPELINE_PROBES !== '1')('actual routed task tools', () => {
  it('lets the installed client recover from a denied native call using only the isolated read tool', async () => {
    const work = temp()
    writeFileSync(join(work, 'source'), 'sandbox-sentinel')
    let requests = 0
    const stream = (item: Record<string, unknown>) => {
      const response = {
        id: `r${requests}`,
        object: 'response',
        status: 'completed',
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
      }
      const events: Record<string, unknown>[] = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...item, ...(item.type === 'function_call' ? { arguments: '' } : {}) }
        }
      ]
      if (item.type === 'function_call')
        events.push({
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: 0,
          delta: item.arguments
        })
      if (item.type === 'message')
        events.push({
          type: 'response.output_text.delta',
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: 'READY'
        })
      events.push(
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response }
      )
      return new Response(
        events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
        { status: 200 }
      )
    }
    const result = await runModel({
      work,
      inputs: {},
      prompt: 'Read source and return READY.',
      timeout: 30_000,
      transport: async (_url: string, options: { body: string }) => {
        const body = JSON.parse(options.body)
        expect(body.tools.map((tool: { name: string }) => tool.name)).toEqual(['pipeline_read'])
        requests++
        if (requests === 1)
          return stream({
            type: 'custom_tool_call',
            id: 'bad',
            call_id: 'bad-call',
            name: 'apply_patch',
            input: 'secret-payload'
          })
        if (requests === 2)
          return stream({
            type: 'function_call',
            id: 'read',
            call_id: 'read-call',
            name: 'pipeline_read',
            arguments: JSON.stringify({ operation: 'read', path: '/work/source' })
          })
        expect(JSON.stringify(body.input)).toContain('sandbox-sentinel')
        return stream({
          type: 'message',
          id: 'answer',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'READY' }]
        })
      }
    })
    expect(result.text).toBe('READY')
    expect(result.calls).toEqual([{ tool: 'pipeline_read', success: true }])
    expect(result.transport.denied).toEqual(['apply_patch'])
    expect(result.transport.upstreamRequests).toBe(3)
    expect(requests).toBe(3)
  }, 40_000)
  it('cannot read a host credential or write a planning snapshot, and confines candidate shell commands', () => {
    const host = temp(),
      work = temp(),
      input = temp()
    const secret = join(host, 'credential')
    writeFileSync(secret, 'outside-canary')
    writeFileSync(join(work, 'source.ts'), 'snapshot')
    copyFileSync(
      resolve('scripts/agent-pipeline/model-worker.mjs'),
      join(input, 'model-worker.mjs')
    )
    const read = taskTools({ work, input })
    expect(() => read('pipeline_read', null)).toThrow('invalid task tool arguments')
    expect(() => read('pipeline_read', { operation: 'read', path: secret })).toThrow('snapshot')
    expect(() => read('exec_command', { command: 'cat ' + secret })).toThrow('unapproved')
    expect(() => read('pipeline_exec', { command: 'touch /work/changed' })).toThrow('unapproved')
    expect(
      JSON.parse(read('pipeline_read', { operation: 'read', path: '/work/source.ts' })).text
    ).toBe('snapshot')
    expect(
      JSON.parse(read('pipeline_read', '{"operation":"read","path":"/work/source.ts"}')).text
    ).toBe('snapshot')
    const edit = taskTools({ work, input, writable: true })
    expect(() => edit('pipeline_exec', { command: 'cat ' + secret })).toThrow('worker failed')
    expect(edit('pipeline_exec', { command: 'printf fixed > /work/source.ts' })).toBe('')
    expect(
      JSON.parse(read('pipeline_read', { operation: 'read', path: '/work/source.ts' })).text
    ).toBe('fixed')
  })
})
