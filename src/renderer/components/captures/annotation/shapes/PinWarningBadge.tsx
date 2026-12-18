import { Circle, Group, Text } from 'react-konva'
import type Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import { PIN_WIDTH, pinNumberCenter, pinTilt } from '@shared/pinMarker'
import { PIN_UNDER_REDACTION } from '@renderer/components/captures/annotation/pinWarning'

interface Props {
  shape: Extract<AnnotationShape, { kind: 'pin' }>
  scale: number
  imageWidth: number
  imageHeight: number
  onSelect?: () => void
}

const RADIUS = 6
const FILL = '#b45309'
// On the marker's head, up and to the right of its number.
const OFFSET = PIN_WIDTH / 2 - 3

function setTitle(e: Konva.KonvaEventObject<MouseEvent>, title: string) {
  const container = e.target.getStage()?.container()
  if (container) container.title = title
}

/**
 * The warning on a pin under a Redaction. It is drawn over the Redaction, so the hatching never
 * hides it, and a click on it opens the pin the Redaction covers.
 */
export function PinWarningBadge({ shape, scale, imageWidth, imageHeight, onSelect }: Props) {
  const center = pinNumberCenter(pinTilt(shape.x, shape.y, imageWidth, imageHeight, scale))
  return (
    <Group
      name="pin-warning"
      x={shape.x}
      y={shape.y}
      scaleX={1 / scale}
      scaleY={1 / scale}
      onClick={onSelect}
      onTap={onSelect}
      onMouseEnter={(e) => setTitle(e, PIN_UNDER_REDACTION)}
      onMouseLeave={(e) => setTitle(e, '')}
    >
      <Circle
        x={center.x + OFFSET}
        y={center.y - OFFSET}
        radius={RADIUS}
        fill={FILL}
        stroke="#ffffff"
        strokeWidth={1.5}
      />
      <Text
        text="!"
        x={center.x + OFFSET - RADIUS}
        y={center.y - OFFSET - RADIUS}
        width={RADIUS * 2}
        height={RADIUS * 2}
        align="center"
        verticalAlign="middle"
        fontSize={9}
        fontStyle="bold"
        fill="#ffffff"
        listening={false}
      />
    </Group>
  )
}
