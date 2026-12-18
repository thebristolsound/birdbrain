import { expect, it } from 'vitest'
import { labelLayout, type Label } from '@shared/annotationLabel'
import { AnnotationShapeSchema } from '@shared/schemas'

const label: Label = {
  kind: 'label',
  id: 'l',
  text: 'WW WW\n<&"',
  color: '#ef4444',
  size: 'M',
  x: 10,
  y: 20
}

it('lays out the same words for Konva and the report, without storing the soft breaks', () => {
  expect(labelLayout(label)).toMatchObject({
    w: 73,
    h: 43.1,
    fontSize: 13,
    lines: ['WW WW', '<&"'],
    ink: '#ffffff'
  })
  expect(labelLayout({ ...label, wrapWidth: 60 })).toMatchObject({
    w: 60,
    h: 60.65,
    lines: ['WW', 'WW', '<&"']
  })
  expect(labelLayout({ ...label, wrapWidth: 60, size: 'L', text: 'WWWW\n\n👩‍💻👩‍💻👩‍💻' }).lines).toEqual(
    ['WW', 'WW', '', '👩‍💻👩‍💻', '👩‍💻']
  )
})

it.each(['#f97316', '#22c55e', '#facc15'])('uses black on %s', (color) => {
  expect(labelLayout({ ...label, color }).ink).toBe('#09090b')
})

it('refuses unreadable labels and accepts a retired color', () => {
  expect(AnnotationShapeSchema.safeParse({ ...label, color: '#aabbcc' }).success).toBe(true)
  for (const bad of [
    { size: 'XL' },
    { wrapWidth: 59 },
    { text: '' },
    { text: '  ' },
    { color: 'url(a)' }
  ]) {
    expect(AnnotationShapeSchema.safeParse({ ...label, ...bad }).success).toBe(false)
  }
})
