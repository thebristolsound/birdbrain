// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  HIDDEN_MEMBERS_KEY,
  resetLayersStore,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'

// #2547: each member's switch in Layers is remembered on this installation, per Case.

afterEach(() => {
  localStorage.clear()
  resetLayersStore()
})

describe('the Layers store', () => {
  it('remembers a switched-off member for their Case alone, across a restart', () => {
    useLayersStore.getState().setHidden('case-1', 'inst-jl', true)
    useLayersStore.getState().setHidden('case-2', 'inst-mb', true)
    expect(JSON.parse(localStorage.getItem(HIDDEN_MEMBERS_KEY)!)).toEqual({
      'case-1': ['inst-jl'],
      'case-2': ['inst-mb']
    })
    resetLayersStore()
    expect(useLayersStore.getState().hidden).toEqual({
      'case-1': ['inst-jl'],
      'case-2': ['inst-mb']
    })
    useLayersStore.getState().setHidden('case-1', 'inst-jl', false)
    expect(JSON.parse(localStorage.getItem(HIDDEN_MEMBERS_KEY)!)).toEqual({
      'case-2': ['inst-mb']
    })
  })

  it('reads stored switches it cannot use as none', () => {
    localStorage.setItem(HIDDEN_MEMBERS_KEY, '{not json')
    resetLayersStore()
    expect(useLayersStore.getState().hidden).toEqual({})
    localStorage.setItem(HIDDEN_MEMBERS_KEY, JSON.stringify({ 'case-1': ['inst-jl', 4], c: 'x' }))
    resetLayersStore()
    expect(useLayersStore.getState().hidden).toEqual({ 'case-1': ['inst-jl'] })
  })

  it('opens the Layers tab on Open Layers, counting each press', () => {
    useLayersStore.getState().openLayers()
    useLayersStore.getState().openLayers()
    expect(useLayersStore.getState()).toMatchObject({ tab: 'layers', openSeq: 2 })
  })
})
