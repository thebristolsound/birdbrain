import { McpServer } from '@modelcontextprotocol/server'
import { registerAnalysisTools } from './tools/analysis'
import { registerCaptureTools } from './tools/captures'
import { registerCaseTools } from './tools/cases'
import { registerCustodyTools } from './tools/custody'
import { registerNoteTools } from './tools/notes'
import type { McpConfig } from './config'
import { connectPerCall } from './session'
import { WITHHELD_RULE } from './withheld'

const INSTRUCTIONS = `Birdbrain is a web investigation tool. This server reads its Cases and never \
changes them.

A Case holds Captures (web pages acquired as MHTML with page text and a screenshot), uploaded \
files, Notes, Tags, selectors and extracted indicators. Every Capture and file is an Exhibit \
with an Exhibit Number. Signed, hash-chained manifests, one per Case or one per member of a \
Shared Case, record who acquired what and when.

To support a claim from a Case, cite the Capture's exhibitCitation and id, quote its page \
text, and run verify_capture. Integrity and trusted time are separate: "verified" with \
trustedTime "none" means the stored page matches the hash recorded for it, with no independent \
timestamp. That is not a failure. No result shows that the page was genuine.

The Operator can withhold an Exhibit from analysis. ${WITHHELD_RULE} Nor are its page title, the \
selectors it matches, a passage quoted from it, or a count that includes any of these. Its record, \
hashes, verification and Tags, and the Operator's Notes about it, are still returned.`

export function createBirdbrainServer(
  version: string,
  { dbPath, userDataPath }: Pick<McpConfig, 'dbPath' | 'userDataPath'>
): McpServer {
  const server = new McpServer(
    { name: 'birdbrain', version },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  )
  connectPerCall(server, dbPath)
  registerCaseTools(server)
  registerCaptureTools(server)
  registerCustodyTools(server, userDataPath)
  registerNoteTools(server)
  registerAnalysisTools(server)
  return server
}
