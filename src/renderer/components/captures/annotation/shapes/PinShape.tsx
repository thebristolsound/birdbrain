import { useLayoutEffect, useRef } from 'react'
import { Circle, Group, Path, Text } from 'react-konva'
import type Konva from 'konva'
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
import {
  ACCENT,
  motionReduced,
  run,
  SPRING
} from '@renderer/components/captures/annotation/canvasMotion'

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
  // Just dropped: the marker falls into place and a ripple spreads from its tip (#2540).
  dropped?: boolean
}

// The approved drop: from 18 px above over 460 ms, and a ripple of 620 ms from 160 ms.
export const PIN_DROP_FROM = -18
export const PIN_DROP_MS = 460
export const PIN_RIPPLE_DELAY_MS = 160
export const PIN_RIPPLE_MS = 620
const RIPPLE_FROM = 4
const RIPPLE_TO = 22
const RIPPLE_OPACITY = 0.5

// The box the number is centered in, inside the 22 px the border leaves.
const LABEL_BOX = PIN_WIDTH - 4

export function PinShape({
  shape,
  hue,
  scale,
  imageWidth,
  imageHeight,
  listening = true,
  dropped = false
}: Props) {
  const label = shape.number > 0 ? String(shape.number) : '…'
  const tilt = pinTilt(shape.x, shape.y, imageWidth, imageHeight, scale)
  const center = pinNumberCenter(tilt)
  const markerRef = useRef<Konva.Group>(null)
  const rippleRef = useRef<Konva.Circle>(null)

  useLayoutEffect(() => {
    const marker = markerRef.current
    const ripple = rippleRef.current
    if (!dropped || !marker || !ripple || motionReduced()) return
    marker.y(PIN_DROP_FROM)
    const stops = [
      run({
        from: PIN_DROP_FROM,
        to: 0,
        duration: PIN_DROP_MS / 1000,
        ease: SPRING,
        onUpdate: (y) => marker.y(y),
        onComplete: () => marker.y(0)
      }),
      run({
        from: 0,
        to: 1,
        duration: PIN_RIPPLE_MS / 1000,
        delay: PIN_RIPPLE_DELAY_MS / 1000,
        onUpdate: (t) => {
          ripple.radius(RIPPLE_FROM + (RIPPLE_TO - RIPPLE_FROM) * t)
          ripple.opacity(RIPPLE_OPACITY * (1 - t))
        },
        onComplete: () => ripple.opacity(0)
      })
    ]
    return () => {
      stops.forEach((stop) => stop())
      marker.y(0)
      ripple.opacity(0)
    }
    // Only the drop plays it, not a later move of the pin.
  }, [dropped])

  return (
    <Group x={shape.x} y={shape.y} scaleX={1 / scale} scaleY={1 / scale} listening={listening}>
      {dropped && (
        <Circle
          ref={rippleRef}
          radius={RIPPLE_FROM}
          stroke={ACCENT}
          strokeWidth={2}
          opacity={0}
          listening={false}
        />
      )}
      <Group ref={markerRef}>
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
    </Group>
  )
}
