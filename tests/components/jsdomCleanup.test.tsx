// @vitest-environment jsdom
import { useEffect } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// Guards tests/setup/jsdom/cleanup.ts, which unmounts every React tree after
// each test (#837). Delete the setup file or drop it from vitest.config.ts and
// the second test fails. Do not add a cleanup() call to this file: it would
// pass with the setup file gone.
//
// The two tests are one check in two halves and must run in this order. The
// first leaves a component mounted; only what runs between tests can unmount it
// before the second looks.

const onUnmount = vi.fn()

function Nightjar() {
  useEffect(() => onUnmount, [])
  return <p>nightjar</p>
}

describe('jsdom React cleanup', () => {
  it('mounts a component and leaves it mounted', () => {
    render(<Nightjar />)
    expect(screen.queryByText('nightjar')).not.toBeNull()
    expect(onUnmount).not.toHaveBeenCalled()
  })

  it('finds that component unmounted and out of the document', () => {
    expect(onUnmount).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('nightjar')).toBeNull()
  })
})
