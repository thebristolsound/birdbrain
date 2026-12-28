// @vitest-environment jsdom
import { useEffect } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { notifyManager } from '@tanstack/react-query'

// Guards tests/setup/jsdom/cleanup.ts, which after each test unmounts every
// React tree and then lets queued React Query notifications run (#837). Do not
// add a cleanup() call or a wait to this file: it would pass with the setup
// file gone.
//
// Each describe is one check in two halves that must run in this order. The
// first test leaves something behind; only what runs between tests can clear it
// before the second looks.

describe('jsdom React cleanup', () => {
  const onUnmount = vi.fn()

  function Nightjar() {
    useEffect(() => onUnmount, [])
    return <p>nightjar</p>
  }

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

describe('jsdom React Query notifications', () => {
  const onNotify = vi.fn()

  it('queues a notification and ends before it is delivered', () => {
    notifyManager.schedule(onNotify)
    expect(onNotify).not.toHaveBeenCalled()
  })

  it('finds that notification already delivered', () => {
    expect(onNotify).toHaveBeenCalledTimes(1)
  })
})
