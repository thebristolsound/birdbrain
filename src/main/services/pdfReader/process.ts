import { handlePdfMessage } from '@main/services/pdfReader/handler'

// Entry of the process that reads one stored PDF (#1190), built as its own main-side entry in
// electron.vite.config.ts. processClient.ts forks one for each PDF, sends it one message, and
// stops it once it has answered.
process.parentPort.on('message', ({ data }) => {
  void handlePdfMessage(data).then((reply) => process.parentPort.postMessage(reply))
})
