import { useId, type RefObject } from 'react'
import { CircleAlert } from 'lucide-react'
import { Input, Label, Switch } from '@renderer/components/ui'

/** What was typed to encrypt a Case Archive with. It is used exactly so, spaces included. */
export interface ArchivePassphrase {
  first: string
  second: string
}

type PassphraseField = keyof ArchivePassphrase

/** What stops an export with this passphrase, and the field to correct. Null when nothing does. */
export function passphraseProblem({
  first,
  second
}: ArchivePassphrase): { field: PassphraseField; message: string } | null {
  if (first === '') return { field: 'first', message: 'Enter a passphrase.' }
  if (first !== second) return { field: 'second', message: 'The two passphrases do not match.' }
  return null
}

interface ArchiveEncryptionProps {
  // Null while the archive is not to be encrypted.
  passphrase: ArchivePassphrase | null
  onChange: (passphrase: ArchivePassphrase | null) => void
  // The field to correct, and the element that says what is wrong with it.
  problem: { field: PassphraseField; messageId: string } | null
  fieldRefs: Record<PassphraseField, RefObject<HTMLInputElement | null>>
}

/** Under the Case Archive choice: whether to encrypt the file, and with what (#418, ADR-0071). */
export function ArchiveEncryption({
  passphrase,
  onChange,
  problem,
  fieldRefs
}: ArchiveEncryptionProps) {
  const id = useId()
  const fieldProps = (field: PassphraseField, describedBy: string[]) => {
    const invalid = problem?.field === field
    const ids = invalid ? [...describedBy, problem.messageId] : describedBy
    return {
      ref: fieldRefs[field],
      id: `${id}-${field}`,
      type: 'password',
      autoComplete: 'off',
      'aria-invalid': invalid || undefined,
      'aria-describedby': ids.join(' ') || undefined
    }
  }

  return (
    <div className="mt-2 pl-5">
      <div className="flex items-center gap-2">
        <span id={`${id}-switch`} className="text-xs text-text-secondary">
          Encrypt with a passphrase
        </span>
        <Switch
          className="ml-auto"
          aria-labelledby={`${id}-switch`}
          checked={passphrase !== null}
          onChange={(on) => onChange(on ? { first: '', second: '' } : null)}
        />
      </div>
      {passphrase && (
        <div className="mt-2 space-y-2 pb-1">
          {/* Above the fields, so that a small window shows it before anything is typed. */}
          <p id={`${id}-lost`} className="flex gap-1.5 text-xs text-warning-fg">
            <CircleAlert aria-hidden className="mt-px h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
            <span className="min-w-0">
              Birdbrain cannot recover a lost passphrase. Without it, nobody can open this file.
            </span>
          </p>
          <div>
            <Label htmlFor={`${id}-first`} className="text-xs text-text-secondary">
              Passphrase
            </Label>
            <Input
              {...fieldProps('first', [`${id}-lost`, `${id}-advice`])}
              value={passphrase.first}
              onChange={(e) => onChange({ ...passphrase, first: e.target.value })}
            />
            <p id={`${id}-advice`} className="mt-1 text-[11px] text-text-muted">
              Use four or more random words.
            </p>
          </div>
          <div>
            <Label htmlFor={`${id}-second`} className="text-xs text-text-secondary">
              Repeat the passphrase
            </Label>
            <Input
              {...fieldProps('second', [])}
              value={passphrase.second}
              onChange={(e) => onChange({ ...passphrase, second: e.target.value })}
            />
          </div>
        </div>
      )}
    </div>
  )
}
