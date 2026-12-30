export const captureCount = (count: number): string =>
  `${count} ${count === 1 ? 'Capture' : 'Captures'}`

/** The image Exhibits that are no Capture: the files an Operator added. */
export const imageCount = (count: number): string =>
  `${count} uploaded ${count === 1 ? 'image' : 'images'}`
