import { Circle, Group, Path, Text } from 'react-konva'
import { pinColorFor, type RosterHue } from '@shared/memberHues'
import type { AnnotationShape } from '@shared/types'
import {
  PIN_BORDER_COLOR,
  PIN_FILL_PATH,
  PIN_NUMBER_COLOR,
  PIN_NUMBER_SIZE,
  PIN_OUTLINE_PATH,
  PIN_WIDTH,
  pinNumberCenter,
  pinTilt
} from '@shared/pinMarker'

interface Props {
  shape: Extract<AnnotationShape, { kind: 'pin' }>
  // The member hue of the layer's author (CaptureAnnotations.authorHue).
  hue?: RosterHue
  // The stage's screen pixels per image pixel. The marker divides it out, so
  // it keeps its size at every zoom while its tip follows the point.
  scale: number
  imageWidth: number
  imageHeight: number
  listening?: boolean
  onSelect?: () => void
  draggable?: boolean
  onChange?: (next: AnnotationShape) => void
  selected?: boolean
}

// The box the number is centered in, inside the 22 px the border leaves.
const LABEL_BOX = PIN_WIDTH - 4

export function PinShape({
  shape,
  hue,
  scale,
  imageWidth,
  imageHeight,
  listening = true,
  onSelect,
  draggable = false,
  onChange,
  selected = false
}: Props) {
  const label = shape.number > 0 ? String(shape.number) : '…'
  const tilt = pinTilt(shape.x, shape.y, imageWidth, imageHeight, scale)
  const center = pinNumberCenter(tilt)
  return (
    <Group
      x={shape.x}
      y={shape.y}
      scaleX={1 / scale}
      scaleY={1 / scale}
      listening={listening}
      draggable={draggable}
      onClick={onSelect}
      onTap={onSelect}
      onDragEnd={(e) => {
        if (!onChange) return
        onChange({ ...shape, x: e.target.x(), y: e.target.y() })
      }}
    >
      {selected && (
        <Circle
          x={center.x}
          y={center.y}
          radius={PIN_WIDTH / 2 + 4}
          stroke="#3b82f6"
          strokeWidth={1.5}
          dash={[4, 4]}
          listening={false}
        />
      )}
      <Group rotation={tilt}>
        <Path
          data={PIN_OUTLINE_PATH}
          fill={PIN_BORDER_COLOR}
          shadowColor="#000000"
          shadowOpacity={0.3}
          shadowBlur={4}
          shadowOffsetY={1}
        />
        <Path data={PIN_FILL_PATH} fill={pinColorFor(hue)} />
      </Group>
      <Text
        text={label}
        x={center.x}
        y={center.y}
        offsetX={LABEL_BOX / 2}
        offsetY={LABEL_BOX / 2}
        width={LABEL_BOX}
        height={LABEL_BOX}
        align="center"
        verticalAlign="middle"
        fontSize={PIN_NUMBER_SIZE}
        fontStyle="bold"
        fill={PIN_NUMBER_COLOR}
      />
    </Group>
  )
}
