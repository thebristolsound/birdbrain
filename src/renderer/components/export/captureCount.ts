export const captureCount = (count: number): string =>
  `${count} ${count === 1 ? 'Capture' : 'Captures'}`
