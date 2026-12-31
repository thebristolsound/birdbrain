import { useEffect, useState } from 'react'
import { PAIRING_CODE_LENGTH } from '@shared/companionPairing'
import {
  pairWithApp,
  readPairing,
  type Pairing,
  type PairingOutcome
} from '@extension/utils/pairing'

const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

const PROBLEM: Record<Exclude<PairingOutcome, 'paired'>, string> = {
  refused: 'That code did not match. Check it in Birdbrain, Settings, Browser extension.',
  unreachable: 'Birdbrain did not answer. Open the desktop app and enter the code again.',
  failed: 'The pairing did not finish. Show a new code in Birdbrain and enter it here.'
}

const HALF = PAIRING_CODE_LENGTH / 2

// One input for the whole code, so that it can be pasted and a screen reader meets one field. It
// lies unseen over the two boxes that draw what was typed.
function CodeForm({ onPaired }: { onPaired: () => void }) {
  const [digits, setDigits] = useState('')
  const [pairing, setPairing] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  async function enter(typed: string): Promise<void> {
    if (pairing) return
    const code = typed.replace(/\D/g, '').slice(0, PAIRING_CODE_LENGTH)
    setDigits(code)
    if (code.length < PAIRING_CODE_LENGTH) return
    setPairing(true)
    setProblem(null)
    const outcome = await pairWithApp(code)
    setPairing(false)
    setDigits('')
    if (outcome === 'paired') onPaired()
    else setProblem(PROBLEM[outcome])
  }

  return (
    <>
      <p id="pairing-hint" className="mt-[5px] text-[10.5px] text-text-faint">
        Enter the code from Birdbrain, Settings, Browser extension.
      </p>
      <div className="group relative mt-2 inline-flex gap-2">
        {[digits.slice(0, HALF), digits.slice(HALF)].map((half, box) => (
          <span
            key={box}
            aria-hidden="true"
            className="flex h-9 w-[92px] items-center rounded-md border border-border-strong bg-canvas pl-[14px] font-mono text-[17px] tracking-[0.2em] text-text-primary group-focus-within:border-accent"
          >
            {half}
          </span>
        ))}
        <input
          type="text"
          inputMode="numeric"
          autoComplete="off"
          aria-label="Pairing code"
          aria-describedby="pairing-hint"
          aria-invalid={problem !== null}
          value={digits}
          readOnly={pairing}
          onChange={(event) => void enter(event.target.value)}
          className="absolute inset-0 h-full w-full cursor-text opacity-0"
        />
      </div>
      <p role="status" className="mt-[6px] text-[10.5px] text-text-muted empty:hidden">
        {pairing ? 'Pairing with Birdbrain' : ''}
      </p>
      {problem && (
        <p role="alert" className="mt-[6px] text-[11px] leading-[1.5] text-amber-500">
          {problem}
        </p>
      )}
    </>
  )
}

/** `refused` is a running app that does not know this browser, whatever is stored here. */
export function PairingSection({ refused, onPaired }: { refused: boolean; onPaired: () => void }) {
  const [pairing, setPairing] = useState<Pairing | null>(null)
  const [again, setAgain] = useState(false)

  // Read again when `refused` changes, which it does once a new pairing is accepted.
  useEffect(() => {
    void readPairing().then(setPairing)
  }, [refused, again])

  // The app paired this browser itself, so a code has no use here (#2951).
  if (pairing?.launched) {
    return (
      <section className="border-b border-border px-4 py-[14px]">
        <h2 className="text-xs font-semibold text-text-primary">Pair with Birdbrain</h2>
        <p className="mt-2 text-[11px] text-text-secondary">
          Birdbrain opened this browser and paired with it. The pairing ends when the browser
          closes.
        </p>
      </section>
    )
  }

  const paired = pairing !== null && !refused
  return (
    <section className="border-b border-border px-4 py-[14px]">
      <h2 className="text-xs font-semibold text-text-primary">Pair with Birdbrain</h2>
      {paired && (
        <div className="mt-2 flex items-center justify-between gap-3">
          <p className="text-[11px] text-text-secondary">
            Paired with Birdbrain on this computer since {DATE.format(new Date(pairing.pairedAt))}
          </p>
          {!again && (
            <button
              type="button"
              onClick={() => setAgain(true)}
              className="h-7 shrink-0 cursor-pointer rounded border border-border-strong bg-transparent px-[10px] font-body text-[11px] font-semibold text-text-primary hover:border-text-faint"
            >
              Pair again
            </button>
          )}
        </div>
      )}
      {(!paired || again) && (
        <CodeForm
          onPaired={() => {
            setAgain(false)
            onPaired()
          }}
        />
      )}
    </section>
  )
}
