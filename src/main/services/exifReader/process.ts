import { handleExifMessage } from '@main/services/exifReader/handler'

// Entry of the process that reads one stored image's EXIF data (#47), built as its own main-side
// entry in electron.vite.config.ts. processClient.ts forks one for each image, sends it one
// message, and stops it once it has answered.
process.parentPort.on('message', ({ data }) => {
  void handleExifMessage(data).then((reply) => process.parentPort.postMessage(reply))
})
