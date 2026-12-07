// The startup recovery window (#1739) opens before settings are read, so it takes the
// operating system's light or dark setting rather than the saved theme, and follows a
// change while it is open. Returns a function that stops listening.
export function followSystemTheme(win: Window = window): () => void {
  const query = win.matchMedia('(prefers-color-scheme: dark)')
  const apply = (): void => {
    win.document.documentElement.classList.toggle('dark', query.matches)
  }
  apply()
  query.addEventListener('change', apply)
  return () => query.removeEventListener('change', apply)
}
