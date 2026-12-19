import { describe, expect, it } from 'vitest'
import type { AnnotationShape } from '@shared/types'
import { contentOf, settleCopies, type HeldLayer } from '@shared/annotationCopies'

// Which layer an annotation held in two of them is drawn in, and whose it is (#2549).

const rect = (id: string, x = 0): AnnotationShape => ({
  kind: 'rect',
  id,
  x,
  y: 0,
  w: 10,
  h: 10,
  stroke: '#ef4444',
  strokeWidth: 3
})
const pin = (pinId: string, number = 1, id = `s-${pinId}`): AnnotationShape => ({
  kind: 'pin',
  id,
  pinId,
  number,
  x: 5,
  y: 5
})

const layer = (shapes: AnnotationShape[], rest: Partial<HeldLayer> = {}): HeldLayer => ({
  shapes,
  pins: [],
  deletedPinIds: [],
  own: false,
  printed: true,
  ...rest
})
const own = (shapes: AnnotationShape[], rest: Partial<HeldLayer> = {}) =>
  layer(shapes, { own: true, ...rest })

/** Each layer's as [shape id, author]. */
const settle = (...layers: HeldLayer[]) =>
  settleCopies(layers).map((settled) => settled.map(({ shape, author }) => [shape.id, author]))

describe('settleCopies', () => {
  it('leaves annotations in one layer each with their author', () => {
    expect(
      settle(
        own([rect('a'), pin('p')], { pins: [{ id: 'p', number: 1 }] }),
        layer([rect('b'), pin('q')], { pins: [{ id: 'q', number: 1 }] })
      )
    ).toEqual([
      [
        ['a', 0],
        ['s-p', 0]
      ],
      [
        ['b', 1],
        ['s-q', 1]
      ]
    ])
  })

  it('gives a whole copied layer back, and keeps what was added after it', () => {
    const theirs = [rect('a'), pin('p')]
    expect(
      settle(own([...theirs, rect('new')]), layer(theirs, { pins: [{ id: 'p', number: 1 }] }))
    ).toEqual([
      [['new', 0]],
      [
        ['a', 1],
        ['s-p', 1]
      ]
    ])
  })

  it('finds the maker when two layers hold a copy of a third', () => {
    const theirs = [rect('a'), pin('p')]
    expect(settle(own(theirs), layer(theirs, { pins: [{ id: 'p', number: 1 }] }), layer(theirs)))
      // Each is drawn in its maker's layer alone.
      .toEqual([
        [],
        [
          ['a', 1],
          ['s-p', 1]
        ],
        []
      ])
  })

  it('names nobody when two layers hold a pin of each other', () => {
    const shapes = [rect('a'), pin('p', 1), pin('q', 1)]
    expect(
      settle(
        own(shapes, { pins: [{ id: 'p', number: 1 }] }),
        layer(shapes, { pins: [{ id: 'q', number: 1 }] })
      )
    ).toEqual([
      [
        ['a', null],
        ['s-p', 0]
      ],
      [['s-q', 1]]
    ])
  })

  it('reads the layers the report leaves out, without drawing them', () => {
    const theirs = [rect('a'), pin('p')]
    const left = layer(theirs, { pins: [{ id: 'p', number: 1 }], printed: false })
    expect(settle(own([...theirs, rect('new')]), left)).toEqual([
      [
        ['a', null],
        ['new', 0]
      ],
      // The pin keeps its holder's color.
      [['s-p', null]]
    ])
  })

  it('takes a pin whose record an import renamed for its author’s, by its number', () => {
    expect(settle(own([pin('before', 2)], { pins: [{ id: 'after', number: 2 }] }))).toEqual([
      [['s-before', 0]]
    ])
    // A record another drawn pin names is that pin's.
    expect(
      settle(own([pin('before', 2), pin('after', 2)], { pins: [{ id: 'after', number: 2 }] }))
    ).toEqual([
      [
        ['s-before', null],
        ['s-after', 0]
      ]
    ])
  })

  it('draws two of one layer as two, whatever ids they have', () => {
    expect(settle(own([rect('a'), rect('a')]))).toEqual([
      [
        ['a', 0],
        ['a', 0]
      ]
    ])
  })
})

it('reads one annotation as the same in whatever order its fields are stored', () => {
  expect(contentOf({ id: 'a', x: 1 })).toBe(contentOf({ x: 1, id: 'a' }))
  expect(contentOf({ id: 'a', x: 1 })).not.toBe(contentOf({ id: 'a', x: 2 }))
})
