import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HUE_ON_IMAGE, pinColorFor, type RosterHue } from '@shared/memberHues'

const css = readFileSync(join(process.cwd(), 'src/renderer/styles/globals.css'), 'utf-8')
const light = css.split('@theme {')[1]?.split('}')[0] ?? ''

function lightToken(name: string): string | undefined {
  return new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6});`).exec(light)?.[1].toLowerCase()
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const c = parseInt(hex.slice(start, start + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const onWhite = (hex: string) => (1.05 / (luminance(hex) + 0.05)).toFixed(2)

describe('member hues on an image', () => {
  it.each([
    ['accent', 'accent'],
    [1, 'member-1'],
    [2, 'member-2'],
    [3, 'member-3'],
    [4, 'member-4']
  ] as [RosterHue, string][])('hue %s is the light-theme --color-%s', (hue, token) => {
    expect(lightToken(token)).toBeDefined()
    expect(HUE_ON_IMAGE[hue]).toBe(lightToken(token))
  })

  // White on each: the pin's number. The accent is this installation's pins.
  it.each([
    ['accent', '6.92'],
    [1, '4.10'],
    [2, '5.02'],
    [3, '5.48'],
    [4, '6.29']
  ] as [RosterHue, string][])('a white number on hue %s measures %s to 1', (hue, ratio) => {
    expect(onWhite(HUE_ON_IMAGE[hue])).toBe(ratio)
  })

  it("draws a layer with no hue in this installation's accent", () => {
    expect(pinColorFor(undefined)).toBe(HUE_ON_IMAGE.accent)
    expect(pinColorFor(3)).toBe(HUE_ON_IMAGE[3])
  })
})
