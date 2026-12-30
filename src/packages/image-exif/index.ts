// Entry point of the EXIF reader (#47), and the only code that may load exif-reader:
// .dependency-cruiser.cjs refuses the import anywhere else, so the library can be replaced here.
// A caller that only shows a reading imports ./types instead.
export { readExif } from './lib/read'
