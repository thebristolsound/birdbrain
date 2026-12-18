import { Rect, Text } from 'react-konva'
import {
  labelLayout,
  LABEL_LINE_HEIGHT,
  LABEL_PAD_X,
  LABEL_PAD_Y,
  type Label
} from '@shared/annotationLabel'

export function TextShape({ shape, listening }: { shape: Label; listening: boolean }) {
  const { x, y, w, h, lines, fontSize, ink } = labelLayout(shape)
  return (
    <>
      <Rect
        x={x}
        y={y}
        width={w}
        height={h}
        fill={shape.color}
        cornerRadius={4}
        listening={listening}
      />
      <Text
        x={x + LABEL_PAD_X}
        y={y + LABEL_PAD_Y}
        text={lines.join('\n')}
        wrap="none"
        fontFamily="Inter Variable"
        fontSize={fontSize}
        fontStyle="600"
        lineHeight={LABEL_LINE_HEIGHT}
        fill={ink}
        listening={false}
      />
    </>
  )
}
