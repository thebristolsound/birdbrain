// Entry point of the PDF reader (#1190), and the only code that may load unpdf:
// .dependency-cruiser.cjs refuses the import anywhere else, so the library can be replaced here.
// A caller that only shows a reading imports ./types instead.
export { readPdfFiles } from './lib/files'
export { readPdf } from './lib/read'
export { readPdfVersions } from './lib/versions'
