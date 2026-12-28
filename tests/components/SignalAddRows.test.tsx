// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { AddSelectorRow, type SelectorPrefill } from '@renderer/components/signals/AddSelectorRow'
import { AddTagRow } from '@renderer/components/signals/AddTagRow'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const drawer = () => screen.queryByRole('radiogroup', { name: 'Match mode' })
const option = (name: RegExp) => screen.getByRole('radio', { name })
const focus = (element: HTMLElement) => act(() => element.focus())

function renderSelectorRow(accept = true) {
  const onAdd = vi.fn(() => accept)
  const onFocusList = vi.fn()
  const row = (prefill: SelectorPrefill | null) => (
    <>
      <AddSelectorRow onAdd={onAdd} onFocusList={onFocusList} prefill={prefill} />
      <button type="button">Outside</button>
    </>
  )
  const view = render(row(null))
  return {
    onAdd,
    onFocusList,
    input: screen.getByTestId('add-selector-input') as HTMLInputElement,
    prefillWith: (prefill: SelectorPrefill) => view.rerender(row(prefill))
  }
}

describe('AddSelectorRow', () => {
  it('adds an exact-text selector and clears for the next one', () => {
    const { onAdd, input } = renderSelectorRow()

    fireEvent.change(input, { target: { value: '  acme  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).toHaveBeenCalledWith('acme', false)
    expect((input as HTMLInputElement).value).toBe('')
  })

  it('adds a regex selector when the chip is switched on', () => {
    const { onAdd, input } = renderSelectorRow()

    fireEvent.click(screen.getByTestId('add-selector-mode'))
    fireEvent.change(input, { target: { value: 'bc1[a-z0-9]{20,}' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).toHaveBeenCalledWith('bc1[a-z0-9]{20,}', true)
  })

  it('reads a /…/ value as a regex whatever the chip says', () => {
    const { onAdd, input } = renderSelectorRow()

    fireEvent.change(input, { target: { value: '/acme\\d+/' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).toHaveBeenCalledWith('acme\\d+', true)
  })

  it('ignores Enter on an empty value', () => {
    const { onAdd, input } = renderSelectorRow()

    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).not.toHaveBeenCalled()
  })

  it('clears the field on Escape without adding', () => {
    const { onAdd, input } = renderSelectorRow()

    fireEvent.change(input, { target: { value: 'abandoned' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(onAdd).not.toHaveBeenCalled()
    expect((input as HTMLInputElement).value).toBe('')
  })

  it('hands focus to the list on ArrowDown', () => {
    const { onFocusList, input } = renderSelectorRow()

    fireEvent.keyDown(input, { key: 'ArrowDown' })

    expect(onFocusList).toHaveBeenCalledOnce()
  })

  it('opens the match-mode drawer on focus and closes it on blur', () => {
    const { input } = renderSelectorRow()
    expect(screen.queryByRole('radiogroup', { name: 'Match mode' })).toBeNull()

    fireEvent.focus(input)
    expect(screen.getByRole('radiogroup', { name: 'Match mode' })).toBeTruthy()
    expect(option(/Exact text/).textContent).toContain(
      'Finds this text in any mix of capital and small letters.'
    )

    fireEvent.blur(input)
    expect(screen.queryByRole('radiogroup', { name: 'Match mode' })).toBeNull()
  })

  it('picks a mode from the drawer without stealing focus from the input', () => {
    const { onAdd, input } = renderSelectorRow()
    fireEvent.focus(input)

    // mouseDown alone: the choice lands on the press, and the component
    // preventDefaults that press so focus stays in the input.
    fireEvent.mouseDown(screen.getByRole('radio', { name: /Regular expression/ }))

    expect(
      screen.getByRole('radio', { name: /Regular expression/ }).getAttribute('aria-checked')
    ).toBe('true')
    fireEvent.change(input, { target: { value: 'x' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAdd).toHaveBeenCalledWith('x', true)
  })

  it('keeps focus in the input when a card is pressed from it', () => {
    const { input } = renderSelectorRow()
    focus(input)

    // fireEvent returns false when the event's default was prevented.
    expect(fireEvent.mouseDown(option(/Regular expression/))).toBe(false)
    expect(document.activeElement).toBe(input)

    // From an option, the press has to move focus along with the choice.
    focus(option(/Regular expression/))
    expect(fireEvent.mouseDown(option(/Exact text/))).toBe(true)
    expect(option(/Exact text/).getAttribute('aria-checked')).toBe('true')
  })

  it('keeps the drawer open while focus moves inside the row and folds it when focus leaves', () => {
    const { input } = renderSelectorRow()

    focus(input)
    expect(drawer()).toBeTruthy()
    focus(screen.getByTestId('add-selector-mode'))
    expect(drawer()).toBeTruthy()
    focus(option(/Exact text/))
    expect(drawer()).toBeTruthy()

    focus(screen.getByRole('button', { name: 'Outside' }))
    expect(drawer()).toBeNull()
  })

  it('opens the drawer from the input only', () => {
    const { input } = renderSelectorRow()

    focus(screen.getByTestId('add-selector-mode'))
    expect(drawer()).toBeNull()

    focus(input)
    expect(drawer()).toBeTruthy()
  })

  it('keeps the drawer open after a click on the mode chip', async () => {
    const { input } = renderSelectorRow()
    focus(input)

    const chip = screen.getByTestId('add-selector-mode')
    fireEvent.pointerDown(chip)
    focus(chip)
    fireEvent.pointerUp(chip)
    fireEvent.click(chip)
    // The fold after a press waits one timer tick.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect(drawer()).toBeTruthy()
  })

  it('takes no focus for a press between the cards', () => {
    const { input } = renderSelectorRow()
    focus(input)

    // fireEvent returns false when the event's default, here moving focus, was prevented.
    expect(fireEvent.mouseDown(drawer() as HTMLElement)).toBe(false)
  })

  it('clears the invalid-pattern error when a card is pressed', () => {
    const { input } = renderSelectorRow()
    fireEvent.click(screen.getByTestId('add-selector-mode'))
    fireEvent.change(input, { target: { value: '(unclosed' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    focus(input)
    expect(screen.getByRole('alert')).toBeTruthy()

    fireEvent.mouseDown(option(/Exact text/))

    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('selects a match mode with the arrow keys as one tab stop', async () => {
    const { onAdd, input } = renderSelectorRow()
    focus(input)
    fireEvent.change(input, { target: { value: 'x' } })
    focus(option(/Exact text/))

    fireEvent.keyDown(option(/Exact text/), { key: 'ArrowRight' })
    await waitFor(() =>
      expect(option(/Regular expression/).getAttribute('aria-checked')).toBe('true')
    )
    fireEvent.keyUp(option(/Regular expression/), { key: 'ArrowRight' })

    expect(document.activeElement).toBe(option(/Regular expression/))
    expect(screen.getAllByRole('radio').filter((radio) => radio.tabIndex === 0)).toEqual([
      option(/Regular expression/)
    ])

    focus(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAdd).toHaveBeenCalledWith('x', true)
  })

  it('moves and selects with all four arrow keys, wrapping at both ends', async () => {
    const { input } = renderSelectorRow()
    focus(input)
    focus(option(/Exact text/))

    // Two options, so each key reaches the other one, and its second press wraps back.
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp']) {
      for (const expected of [/Regular expression/, /Exact text/]) {
        fireEvent.keyDown(document.activeElement as HTMLElement, { key })
        await waitFor(() => expect(option(expected).getAttribute('aria-checked')).toBe('true'))
        expect(document.activeElement).toBe(option(expected))
        fireEvent.keyUp(option(expected), { key })
      }
    }
  })

  it('clears the invalid-pattern error when the arrow keys change the mode', async () => {
    const { input } = renderSelectorRow()
    fireEvent.click(screen.getByTestId('add-selector-mode'))
    fireEvent.change(input, { target: { value: '(unclosed' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('alert')).toBeTruthy()

    focus(input)
    focus(option(/Regular expression/))
    fireEvent.keyDown(option(/Regular expression/), { key: 'ArrowRight' })
    await waitFor(() => expect(option(/Exact text/).getAttribute('aria-checked')).toBe('true'))

    expect(screen.queryByRole('alert')).toBeNull()
  })

  // The window losing focus blurs the option with no relatedTarget and leaves it
  // the active element.
  it('keeps the drawer when the window loses focus from an option', () => {
    const { input } = renderSelectorRow()
    focus(input)
    const radio = option(/Exact text/)
    focus(radio)

    fireEvent.blur(radio)

    expect(drawer()).toBeTruthy()
    expect(document.activeElement).toBe(radio)
  })

  // Radix moves focus on these keys without selecting, which would leave the
  // tab stop on an option that is not the chosen one.
  it('ignores Home, End, Page Up and Page Down on an option', async () => {
    const { input } = renderSelectorRow()
    focus(input)
    focus(option(/Exact text/))

    for (const key of ['End', 'Home', 'PageDown', 'PageUp']) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key })
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
      expect(document.activeElement).toBe(option(/Exact text/))
    }
  })

  it('tabs onto the selected option after a press on the option that had focus', () => {
    const { input } = renderSelectorRow()
    focus(input)
    focus(option(/Exact text/))
    fireEvent.mouseDown(option(/Exact text/))
    focus(screen.getByTestId('add-selector-mode'))

    // Tab reaches the group element first, and the group passes focus on.
    focus(drawer() as HTMLElement)

    expect(document.activeElement).toBe(option(/Exact text/))
  })

  // #1549: a refused pattern (a duplicate) stays in the field, so the operator
  // edits it rather than retyping it.
  it('keeps the typed value when the add is refused', () => {
    const { onAdd, input } = renderSelectorRow(false)

    fireEvent.change(input, { target: { value: 'acme' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).toHaveBeenCalledWith('acme', false)
    expect(input.value).toBe('acme')
  })

  // A selector's Duplicate action loads its pattern and mode here, focused.
  it('loads a prefill into the field with its mode, and focuses it', () => {
    const { onAdd, input, prefillWith } = renderSelectorRow()

    prefillWith({ pattern: 'bc1[a-z0-9]+', isRegex: true, seq: 1 })

    expect(input.value).toBe('bc1[a-z0-9]+')
    expect(document.activeElement).toBe(input)
    expect(screen.getByTestId('add-selector-mode').textContent).toBe('.*')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAdd).toHaveBeenCalledWith('bc1[a-z0-9]+', true)
  })

  it('names the mode in the placeholder', () => {
    const { input } = renderSelectorRow()
    expect(input.getAttribute('placeholder')).toBe('Add selector')

    fireEvent.click(screen.getByTestId('add-selector-mode'))
    expect(screen.getByTestId('add-selector-input').getAttribute('placeholder')).toBe(
      'Add regex selector'
    )
  })

  // #1754: an invalid regex would be saved and then match nothing.
  it('refuses an invalid regex with an inline error and keeps the value', () => {
    const { onAdd, input } = renderSelectorRow()

    fireEvent.click(screen.getByTestId('add-selector-mode'))
    fireEvent.change(input, { target: { value: '(unclosed' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).not.toHaveBeenCalled()
    expect(input.value).toBe('(unclosed')
    expect(screen.getByRole('alert').textContent).toMatch(/Not a valid regular expression/)
    expect(input.getAttribute('aria-invalid')).toBe('true')

    // Editing clears the error, and a fixed pattern goes through.
    fireEvent.change(input, { target: { value: '(closed)' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAdd).toHaveBeenCalledWith('(closed)', true)
  })

  it('accepts the same characters as exact text', () => {
    const { onAdd, input } = renderSelectorRow()

    fireEvent.change(input, { target: { value: '(unclosed' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).toHaveBeenCalledWith('(unclosed', false)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // #1755: folding the drawer on pointer-down moved the list under the pointer,
  // so the click meant for a row below landed elsewhere.
  it('keeps the drawer through a click elsewhere and folds it after the release', async () => {
    const { input } = renderSelectorRow()
    fireEvent.focus(input)
    expect(drawer()).toBeTruthy()

    fireEvent.pointerDown(document.body)
    fireEvent.blur(input)
    expect(drawer()).toBeTruthy()

    await act(async () => {
      fireEvent.pointerUp(document.body)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(drawer()).toBeNull()
  })

  it('stays open when the press ends back in the input', async () => {
    const { input } = renderSelectorRow()
    fireEvent.focus(input)

    fireEvent.pointerDown(document.body)
    fireEvent.blur(input)
    input.focus()
    fireEvent.focus(input)
    await act(async () => {
      fireEvent.pointerUp(document.body)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(screen.getByRole('radiogroup', { name: 'Match mode' })).toBeTruthy()
  })
})

describe('AddTagRow', () => {
  function renderTagRow(accept = true) {
    const onAdd = vi.fn(() => accept)
    const onFocusList = vi.fn()
    render(<AddTagRow onAdd={onAdd} onFocusList={onFocusList} nextColor="#22c55e" />)
    return { onAdd, onFocusList, input: screen.getByTestId('add-tag-input') as HTMLInputElement }
  }

  it('slugs the typed name before adding it', () => {
    const { onAdd, input } = renderTagRow()

    fireEvent.change(input, { target: { value: '#Bank Records' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).toHaveBeenCalledWith('bank-records')
    expect(input.value).toBe('')
  })

  it('keeps the typed value when the name is refused as taken', () => {
    const { onAdd, input } = renderTagRow(false)

    fireEvent.change(input, { target: { value: 'evidence' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).toHaveBeenCalledWith('evidence')
    expect(input.value).toBe('evidence')
  })

  it('ignores a name that slugs to nothing', () => {
    const { onAdd, input } = renderTagRow()

    fireEvent.change(input, { target: { value: '#' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onAdd).not.toHaveBeenCalled()
  })

  it('clears on Escape and moves to the list on ArrowDown', () => {
    const { onAdd, onFocusList, input } = renderTagRow()

    fireEvent.change(input, { target: { value: 'abandoned' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect((input as HTMLInputElement).value).toBe('')

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(onFocusList).toHaveBeenCalledOnce()
    expect(onAdd).not.toHaveBeenCalled()
  })
})
