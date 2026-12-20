import { describe, it, expect } from 'vitest'
import {
  labelLineKey,
  renderAnnotationsSvg as renderWithColor
} from '@main/services/renderAnnotationsSvg'
import type { Label } from '@shared/annotationLabel'
import type { AnnotationShape } from '@shared/types'
import { STORED_LAYER_JSON } from '../../helpers/storedAnnotationShapes'
import { LAYER, PRINTED_ORDER } from '../../helpers/printedAnnotationOrder'

const REDACT = { kind: 'redact', id: 'r', x: 5, y: 5, w: 20, h: 20, mode: 'solid' }

// This installation's pin color, the light-theme --color-accent.
const ACCENT = '#4346d1'
const renderAnnotationsSvg = (shapes: AnnotationShape[], width: number, height: number) =>
  renderWithColor(shapes, width, height, ACCENT)

const OUTLINE = '<path d="M0 0L-9.19-9.19A13 13 0 1 1 9.19-9.19Z" fill="#ffffff" />'
const fill = (color: string) =>
  `<path d="M0-2.83L-7.78-10.61A11 11 0 1 1 7.78-10.61Z" fill="${color}" />`
const number = (x: number, y: number, n: number) =>
  `<text x="${x}" y="${y}" text-anchor="middle" font-family="Arial, sans-serif" font-size="11" font-weight="bold" fill="#ffffff">${n}</text>`

describe('renderAnnotationsSvg', () => {
  it('uses each inner sample as the control point up to the next midpoint', () => {
    const svg = renderAnnotationsSvg(
      [
        {
          kind: 'draw',
          id: 'd',
          points: [10, 20, 20, 0, 30, 31, 50, 40],
          stroke: '#a855f7',
          strokeWidth: 4
        }
      ],
      100,
      100
    )
    expect(svg.split('</defs>')[1]).toBe(
      '<path d="M10 20 Q20 0 25 15.5 Q30 31 40 35.5 L50 40" stroke="#a855f7" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round" /></svg>'
    )
  })
  it('places wrapped label lines and explicit breaks at the same baselines, escaping XML', () => {
    const svg = renderWithColor(
      [
        {
          kind: 'label',
          id: 't',
          x: 7,
          y: 5,
          text: 'WW WW\n<&"',
          color: '#f97316',
          size: 'M',
          wrapWidth: 60
        }
      ],
      100,
      100,
      ACCENT,
      // Drawn no wider than laid out, so no line is narrowed.
      new Map([
        [labelLineKey(13, 'WW'), 20],
        [labelLineKey(13, '<&"'), 20]
      ])
    )
    expect(svg.split('</defs>')[1]).toBe(
      '<rect x="7" y="5" width="60" height="60.65" rx="4" fill="#f97316" />' +
        '<g font-family="Inter Variable, Arial, sans-serif" font-size="13" font-weight="600" fill="#09090b">' +
        '<text x="15" y="22.455" xml:space="preserve">WW</text>' +
        '<text x="15" y="40.005" xml:space="preserve">WW</text>' +
        '<text x="15" y="57.555" xml:space="preserve">&lt;&amp;&quot;</text></g></svg>'
    )
  })
  it('narrows a line drawn wider than its Inter width to that width, from where it starts', () => {
    const label: Label = {
      kind: 'label',
      id: 't',
      x: 7,
      y: 5,
      text: '111.111.111.111\n12:00',
      color: '#ef4444',
      size: 'M'
    }
    const drawn = new Map([
      [labelLineKey(13, '111.111.111.111'), 92],
      [labelLineKey(13, '12:00'), 20]
    ])
    expect(renderWithColor([label], 120, 60, ACCENT, drawn).split('</defs>')[1]).toBe(
      '<rect x="7" y="5" width="95" height="43.1" rx="4" fill="#ef4444" />' +
        '<g font-family="Inter Variable, Arial, sans-serif" font-size="13" font-weight="600" fill="#ffffff">' +
        '<text x="15" y="22.455" transform="matrix(0.852 0 0 1 2.22 0)" xml:space="preserve">111.111.111.111</text>' +
        '<text x="15" y="40.005" xml:space="preserve">12:00</text></g></svg>'
    )
  })

  it('refuses to draw a label line it has no measured width for', () => {
    const label: Label = {
      kind: 'label',
      id: 't',
      x: 0,
      y: 0,
      text: 'a\n b',
      color: '#ef4444',
      size: 'S'
    }
    const drawn = new Map([[labelLineKey(11, 'a'), 6]])
    expect(() => renderWithColor([label], 50, 50, ACCENT, drawn)).toThrow(
      'The report cannot draw a label line whose width it did not measure.'
    )
    expect(() => renderWithColor([label], 50, 50, ACCENT)).toThrow('did not measure')
  })

  it('returns empty SVG for empty shapes', () => {
    const svg = renderAnnotationsSvg([], 100, 80)
    expect(svg).toContain('<svg')
    expect(svg).toContain('width="100"')
    expect(svg).toContain('height="80"')
    expect(svg).toContain('viewBox="0 0 100 80"')
  })

  it('renders a rect', () => {
    const shapes: AnnotationShape[] = [
      { kind: 'rect', id: 'a', x: 10, y: 20, w: 30, h: 40, stroke: '#ff0000', strokeWidth: 3 }
    ]
    const svg = renderAnnotationsSvg(shapes, 100, 100)
    expect(svg).toContain('<rect')
    expect(svg).toContain('x="10"')
    expect(svg).toContain('y="20"')
    expect(svg).toContain('width="30"')
    expect(svg).toContain('height="40"')
    expect(svg).toContain('stroke="#ff0000"')
    expect(svg).toContain('fill="none"')
  })

  it('renders a highlight as a translucent rect', () => {
    const svg = renderAnnotationsSvg(
      [{ kind: 'highlight', id: 'h', x: 0, y: 0, w: 10, h: 10, color: '#ffff00' }],
      100,
      100
    )
    expect(svg).toContain('fill="#ffff00"')
    expect(svg).toContain('fill-opacity="0.4"')
  })

  it('renders a redact as solid black', () => {
    const svg = renderAnnotationsSvg(
      [{ kind: 'redact', id: 'r', x: 5, y: 5, w: 20, h: 20, mode: 'solid' }],
      100,
      100
    )
    expect(svg).toContain('fill="#000000"')
  })

  it('renders an arrow with marker-end', () => {
    const svg = renderAnnotationsSvg(
      [
        { kind: 'arrow', id: 'ar', x1: 0, y1: 0, x2: 50, y2: 50, stroke: '#00ff00', strokeWidth: 2 }
      ],
      100,
      100
    )
    expect(svg).toContain('<defs>')
    expect(svg).toContain('marker')
    expect(svg).toContain('<line')
    expect(svg).toContain('x1="0"')
    expect(svg).toContain('x2="50"')
    expect(svg).toContain('marker-end="url(#arrow)"')
  })

  it("renders a pin as a teardrop in its author's color, tip on the point", () => {
    const svg = renderWithColor(
      [{ kind: 'pin', id: 'p', x: 25, y: 35, number: 7, pinId: 'pin-7' }],
      100,
      100,
      '#be123c'
    )
    expect(svg).toContain(
      `<g transform="translate(25 35)">${OUTLINE}${fill('#be123c')}</g>${number(25, 20.6, 7)}`
    )
  })

  it('escapes the pin color', () => {
    const svg = renderWithColor(
      [{ kind: 'pin', id: 'p', x: 50, y: 50, number: 1, pinId: 'p' }],
      100,
      100,
      '"&<'
    )
    expect(svg).toContain('fill="&quot;&amp;&lt;"')
  })

  // A marker that would cross an edge of the image turns about its tip, so the
  // report draws it whole, with the number upright at the center of its circle.
  it.each([
    ['the middle', 50, 50, '', 50, 35.6],
    ['the top edge', 50, 10, ' rotate(180)', 50, 32.4],
    ['the left edge', 5, 50, ' rotate(45)', 18.01, 40.99],
    ['the right edge', 95, 50, ' rotate(-45)', 81.99, 40.99],
    ['the top left corner', 0, 0, ' rotate(135)', 13.01, 17.01],
    ['the top right corner', 100, 0, ' rotate(-135)', 86.99, 17.01],
    ['the bottom edge', 50, 100, '', 50, 85.6]
  ])('turns a pin at %s', (_where, x, y, rotate, textX, textY) => {
    const svg = renderAnnotationsSvg(
      [{ kind: 'pin', id: 'p', x, y, number: 3, pinId: 'p' }],
      100,
      100
    )
    expect(svg).toContain(
      `<g transform="translate(${x} ${y})${rotate}">${OUTLINE}${fill(ACCENT)}</g>${number(textX, textY, 3)}`
    )
  })

  it.each([
    ['a kind it does not know', { kind: 'nonsense', id: 'n' }, /kind "nonsense"/],
    ['no kind', { id: 'n' }, /no kind/],
    ['no shape at all', null, /no kind/],
    [
      'a Redaction with no width',
      { ...REDACT, w: undefined },
      /"w" of an annotation of kind "redact"/
    ],
    ['a Redaction placed at null', { ...REDACT, x: null }, /"x" of an annotation of kind "redact"/]
  ])('refuses to draw a layer holding %s', (_case, shape, message) => {
    const shapes = [REDACT, shape] as AnnotationShape[]
    expect(() => renderAnnotationsSvg(shapes, 100, 100)).toThrow(message)
  })

  // #2544: a Redaction prints over everything, pins included, whatever order it was made in.
  it('prints the layer Preview report is tested on in the order that test expects', () => {
    const svg = renderAnnotationsSvg(LAYER, 48, 36)
    // Each drawn mark, by the element that starts it; a pin's number is part of its pin.
    const kinds = [...svg.matchAll(/<(line|g|rect)[ >][^>]*/g)].map(([element, tag]) => {
      if (tag === 'line') return 'arrow'
      if (tag === 'g') return 'pin'
      if (element.includes('fill="#000000"')) return 'redact'
      return element.includes('fill="#facc15"') ? 'highlight' : 'rect'
    })
    expect(kinds).toEqual(PRINTED_ORDER)
  })

  describe('a Redaction', () => {
    const rect = (svg: string) => svg.match(/<rect [^>]*fill="#000000"[^>]*\/>/g) ?? []

    it('is drawn after every other shape, whatever order they were stored in', () => {
      const shapes: AnnotationShape[] = [
        { kind: 'redact', id: 'r1', x: 0, y: 0, w: 10, h: 10, mode: 'solid' },
        { kind: 'rect', id: 'a', x: 1, y: 1, w: 5, h: 5, stroke: '#ef4444', strokeWidth: 2 },
        { kind: 'redact', id: 'r2', x: 20, y: 20, w: 10, h: 10, mode: 'solid' },
        { kind: 'pin', id: 'p', x: 5, y: 5, number: 1, pinId: 'pin-1' },
        { kind: 'arrow', id: 'b', x1: 0, y1: 0, x2: 9, y2: 9, stroke: '#000', strokeWidth: 1 }
      ]
      const svg = renderAnnotationsSvg(shapes, 48, 36)
      const firstRedaction = svg.indexOf('fill="#000000"')
      for (const other of ['stroke="#ef4444"', '<g transform', '<text', '<line']) {
        expect(svg.indexOf(other)).toBeGreaterThan(-1)
        expect(svg.indexOf(other)).toBeLessThan(firstRedaction)
      }
      // The two Redactions keep their own order.
      expect(rect(svg)).toEqual([
        '<rect x="0" y="0" width="10" height="10" fill="#000000" stroke="none" />',
        '<rect x="20" y="20" width="10" height="10" fill="#000000" stroke="none" />'
      ])
    })

    it.each([
      ['on whole pixels', { x: 4, y: 6, w: 10, h: 8 }, [4, 6, 10, 8]],
      ['part way into its edge pixels', { x: 4.5, y: 6.25, w: 10, h: 8.5 }, [4, 6, 11, 9]],
      ['stored with a negative size', { x: 14.5, y: 14, w: -10, h: -8 }, [4, 6, 11, 8]],
      ['with no size', { x: 4.5, y: 6, w: 0, h: 8 }, [4.5, 6, 0, 8]]
    ])('covers every pixel it touches, %s', (_case, box, [x, y, w, h]) => {
      const svg = renderAnnotationsSvg([{ kind: 'redact', id: 'r', mode: 'solid', ...box }], 48, 36)
      expect(rect(svg)).toEqual([
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#000000" stroke="none" />`
      ])
    })
  })

  // Known answer (ADR-0004): the report image is composited from these exact bytes. Written
  // against the renderer as it was before #2529 and not to be regenerated from a later one.
  // The pins' bytes were rewritten once, for the marker #2542 approved.
  describe('known answer', () => {
    const svg = (body: string) =>
      '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="36" viewBox="0 0 48 36">' +
      '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">' +
      '<path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" /></marker></defs>' +
      body +
      '</svg>'

    it('draws a stored layer holding all five kinds to the same bytes', () => {
      expect(renderAnnotationsSvg(JSON.parse(STORED_LAYER_JSON), 48, 36)).toBe(
        svg(
          '<rect x="4.25" y="6.5" width="20.75" height="10" stroke="#ef4444" stroke-width="3" fill="none" />' +
            '<line x1="40" y1="30.5" x2="12.125" y2="8" stroke="#22c55e" stroke-width="5" marker-end="url(#arrow)" />' +
            '<rect x="0" y="0" width="16" height="4.5" fill="#facc15" fill-opacity="0.4" stroke="none" />' +
            `<g transform="translate(33.5 21)">${OUTLINE}${fill(ACCENT)}</g>` +
            number(33.5, 6.6, 7) +
            // #2544: the Redaction, stored before the pin, is drawn after it.
            '<rect x="8" y="8" width="12" height="12" fill="#000000" stroke="none" />'
        )
      )
    })

    // Written before #2544, which moves Redactions to the end: every other shape keeps the
    // order it was stored in.
    it('draws the shapes that are not Redactions in the order they were stored', () => {
      const shapes: AnnotationShape[] = [
        { kind: 'highlight', id: 'a', x: 1, y: 2, w: 30, h: 6, color: '#facc15' },
        { kind: 'arrow', id: 'b', x1: 2, y1: 3, x2: 40, y2: 30, stroke: '#f59e0b', strokeWidth: 2 },
        { kind: 'rect', id: 'c', x: 5, y: 5, w: 10, h: 10, stroke: '#ef4444', strokeWidth: 3 },
        { kind: 'highlight', id: 'd', x: 6, y: 6, w: 8, h: 8, color: '#22c55e' }
      ]
      expect(renderAnnotationsSvg(shapes, 48, 36)).toBe(
        svg(
          '<rect x="1" y="2" width="30" height="6" fill="#facc15" fill-opacity="0.4" stroke="none" />' +
            '<line x1="2" y1="3" x2="40" y2="30" stroke="#f59e0b" stroke-width="2" marker-end="url(#arrow)" />' +
            '<rect x="5" y="5" width="10" height="10" stroke="#ef4444" stroke-width="3" fill="none" />' +
            '<rect x="6" y="6" width="8" height="8" fill="#22c55e" fill-opacity="0.4" stroke="none" />'
        )
      )
    })

    it('draws the less usual stored values to the same bytes', () => {
      const shapes: AnnotationShape[] = [
        // Escaped colours, a filled rectangle, and the sizes a click without a drag leaves.
        {
          kind: 'rect',
          id: 'a',
          x: -3,
          y: 0,
          w: 0,
          h: 0,
          stroke: 'a&"<b',
          strokeWidth: 0.5,
          fill: '"&<'
        },
        { kind: 'rect', id: 'b', x: 1, y: 2, w: 3, h: 4, stroke: 'red', strokeWidth: 1, fill: '' },
        // A drag up and to the left, stored negative by builds before v1.0.1-beta.7.
        { kind: 'redact', id: 'c', x: 20, y: 20, w: -8, h: -6, mode: 'solid' },
        { kind: 'pin', id: 'd', x: 0, y: -5, number: 0, pinId: '' }
      ]
      expect(renderAnnotationsSvg(shapes, 48, 36)).toBe(
        svg(
          '<rect x="-3" y="0" width="0" height="0" stroke="a&amp;&quot;&lt;b" stroke-width="0.5" fill="&quot;&amp;&lt;" />' +
            '<rect x="1" y="2" width="3" height="4" stroke="red" stroke-width="1" fill="none" />' +
            `<g transform="translate(0 -5) rotate(135)">${OUTLINE}${fill(ACCENT)}</g>` +
            number(13.01, 12.01, 0) +
            // #2544: drawn last, and over the area it covers. Its negative size drew nothing before.
            '<rect x="12" y="14" width="8" height="6" fill="#000000" stroke="none" />'
        )
      )
    })
  })
})
