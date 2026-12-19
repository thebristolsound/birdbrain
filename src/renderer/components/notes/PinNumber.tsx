import { pinColorFor, type RosterHue } from '@shared/memberHues'

// A pin's number in its author's color, as its badge on the screenshot and in the Pins tab.
export function PinNumber({ number, hue }: { number: number; hue: RosterHue }) {
  return (
    <span
      data-testid="pin-number"
      className="grid h-5 w-5 shrink-0 place-items-center rounded-full font-display text-[10px] font-bold text-white"
      style={{ backgroundColor: pinColorFor(hue) }}
    >
      {number}
    </span>
  )
}
