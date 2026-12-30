import { handleMhtmlPartsMessage } from '@main/services/mhtmlPartsHandler'

// Entry of the process that lists one stored archive's parts (#2183), built as its own main-side
// entry in electron.vite.config.ts. mhtmlPartsClient.ts forks one for each read, sends it one
// message, and stops it once it has answered.
process.parentPort.on('message', ({ data }) => {
  void handleMhtmlPartsMessage(data).then((reply) => process.parentPort.postMessage(reply))
})
