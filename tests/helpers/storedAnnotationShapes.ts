import type { AnnotationShape } from '@shared/types'

// One layer as `annotations.shapes_json` holds it, key order included, with a shape of each kind
// the editor has written since v1.0.1-beta.7, the first release with annotations. Every release
// since wrote the same keys.
export const STORED_SHAPES_JSON: Record<
  Exclude<AnnotationShape['kind'], 'label' | 'draw'>,
  string
> = {
  rect: '{"kind":"rect","id":"s-rect","x":4.25,"y":6.5,"w":20.75,"h":10,"stroke":"#ef4444","strokeWidth":3}',
  arrow:
    '{"kind":"arrow","id":"s-arrow","x1":40,"y1":30.5,"x2":12.125,"y2":8,"stroke":"#22c55e","strokeWidth":5}',
  highlight: '{"kind":"highlight","id":"s-highlight","x":0,"y":0,"w":16,"h":4.5,"color":"#facc15"}',
  redact: '{"kind":"redact","id":"s-redact","x":8,"y":8,"w":12,"h":12,"mode":"solid"}',
  pin: '{"kind":"pin","id":"s-pin","pinId":"pin-1","x":33.5,"y":21,"number":7}'
}

export const STORED_LAYER_JSON = `[${Object.values(STORED_SHAPES_JSON).join(',')}]`
