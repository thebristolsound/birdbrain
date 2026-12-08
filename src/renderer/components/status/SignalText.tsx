import { EXTENSIONS_PAGE } from '@renderer/components/status/statusGroupModel'

// A signal's text, with the address of Chrome's extensions page in the code face, as the
// out-of-date extension drawing sets it.
export function SignalText({ text }: { text: string }) {
  const at = text.indexOf(EXTENSIONS_PAGE)
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <span className="font-mono">{EXTENSIONS_PAGE}</span>
      {text.slice(at + EXTENSIONS_PAGE.length)}
    </>
  )
}
