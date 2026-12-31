// What may cross the relay, and its proofs (#2379). The proofs were computed apart from this code,
// with Python's hmac and hashlib.
import { describe, expect, it } from 'vitest'
import { SCROLL_STEP_SCRIPT, scrollResetScript } from '@main/services/backgroundRenderer'
import { BIRDBRAIN_NODES_SCRIPT } from '@main/services/birdbrainUi'
import {
  CONTENT_TYPE_SCRIPT,
  FINISHED_LOADS_SCRIPT,
  PAGE_TEXT_SCRIPT,
  PIXEL_RATIO_SCRIPT
} from '@main/services/companionCapture'
import { importPairingSecret } from '@shared/companionPairing'
import {
  checkRelay,
  createRelayGuard,
  proveRelay,
  RELAY_COMMANDS,
  RELAY_SCRIPTS,
  sha256Hex,
  type RelayTurn
} from '@shared/companionRelay'

const SECRET = '6sMlS5iBGgReUNI+jvFsBxikHrWX2AZNZsV4OhNSe7g='
const TURN: RelayTurn = { kind: 'step', id: 'relay-1', seq: 1 }
const STEP = '{"relayId":"relay-1","results":[],"events":[]}'
const STEP_PROOF = 'gUU0d0lF1zGD3ChFTacC9MuUm6KTDYA+2lMGrm3uvgU='
const ANSWER = '{"commands":[]}'
const ANSWER_PROOF = 'D7TpS6QILRhLcPA7M2w3zjJIpI0DalekeaLodrUw75A='

describe('the fixed list', () => {
  it('names these commands with these parameters, and no more', () => {
    expect(RELAY_COMMANDS).toEqual({
      'Page.getFrameTree': [],
      'Page.createIsolatedWorld': ['frameId', 'worldName'],
      'Runtime.evaluate': ['contextId', 'expression', 'returnByValue'],
      'Page.getNavigationHistory': [],
      'Page.getLayoutMetrics': [],
      'Page.captureScreenshot': ['format', 'fromSurface', 'captureBeyondViewport', 'clip'],
      'Page.captureSnapshot': ['format'],
      'Page.printToPDF': []
    })
  })

  // A change to a script's text has to change its hash on the list too, or the Companion refuses it.
  it('files each script the engine runs under the hash of its text', async () => {
    const scripts: [string, string][] = [
      ['device pixel ratio', PIXEL_RATIO_SCRIPT],
      ['content type', CONTENT_TYPE_SCRIPT],
      ['finished loads', FINISHED_LOADS_SCRIPT],
      ['Birdbrain nodes', BIRDBRAIN_NODES_SCRIPT],
      ['page text', PAGE_TEXT_SCRIPT],
      ['scroll step', SCROLL_STEP_SCRIPT],
      ['scroll reset', scrollResetScript(null)]
    ]
    const hashed = scripts.map(async ([name, text]) => [await sha256Hex(text), name])
    expect([...RELAY_SCRIPTS]).toEqual(await Promise.all(hashed))
  })

  it('lets a script run only in an isolated world the browser made in this session', () => {
    const [[hash]] = RELAY_SCRIPTS
    const expression = PIXEL_RATIO_SCRIPT
    const guard = createRelayGuard()
    const refusal = () => guard.refusal('Runtime.evaluate', { expression, contextId: 3 }, hash)
    expect(refusal()).toContain('isolated world')
    guard.answered('Runtime.evaluate', { executionContextId: 3 })
    guard.answered('Page.createIsolatedWorld', undefined)
    expect(refusal()).toContain('isolated world')
    guard.answered('Page.createIsolatedWorld', { executionContextId: 3 })
    expect(refusal()).toBeNull()
    expect(createRelayGuard().refusal('Runtime.evaluate', { contextId: 3 }, hash)).not.toBeNull()
  })
})

describe('the proofs', () => {
  it('are the known ones, and pass', async () => {
    const key = await importPairingSecret(SECRET)
    expect(await proveRelay(key, 'companion', TURN, STEP)).toBe(STEP_PROOF)
    expect(await proveRelay(key, 'app', TURN, ANSWER)).toBe(ANSWER_PROOF)
    expect(await checkRelay(key, 'companion', TURN, STEP, STEP_PROOF)).toBe(true)
    expect(await checkRelay(key, 'app', TURN, ANSWER, ANSWER_PROOF)).toBe(true)
  })

  it.each([
    ['the other side', 'app', TURN, STEP, STEP_PROOF],
    ['another kind', 'companion', { ...TURN, kind: 'close' }, STEP, STEP_PROOF],
    ['another session', 'companion', { ...TURN, id: 'relay-2' }, STEP, STEP_PROOF],
    ['another turn', 'companion', { ...TURN, seq: 2 }, STEP, STEP_PROOF],
    ['another body', 'companion', TURN, `${STEP} `, STEP_PROOF],
    ['no proof', 'companion', TURN, STEP, '']
  ] as const)('are refused for %s', async (_what, side, turn, body, proof) => {
    const key = await importPairingSecret(SECRET)
    expect(await checkRelay(key, side, turn, body, proof)).toBe(false)
  })
})
