import { afterEach, describe, expect, it } from 'vitest'
import {
  IMPLICIT_SEND_GESTURE, matchesSendGesture, sendGesture, setSendGestureSource,
} from '../src/client/input/send-gesture.ts'

/** A keydown-shaped record; the matcher only reads code and modifier state. */
function keydown(code: string, modifiers: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}): KeyboardEvent {
  return {
    code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...modifiers,
  } as unknown as KeyboardEvent
}

let restore: (() => void) | undefined
afterEach(() => {
  restore?.()
  restore = undefined
})

describe('send gesture', () => {
  it('keeps the shipped default lenient for either primary modifier', () => {
    expect(sendGesture()).toEqual(IMPLICIT_SEND_GESTURE)
    expect(matchesSendGesture(keydown('Enter', { ctrlKey: true }))).toBe(true)
    expect(matchesSendGesture(keydown('Enter', { metaKey: true }))).toBe(true)
    expect(matchesSendGesture(keydown('Enter'))).toBe(false)
    expect(matchesSendGesture(keydown('Enter', { altKey: true }))).toBe(false)
    expect(matchesSendGesture(keydown('Enter', { shiftKey: true }))).toBe(false)
    expect(matchesSendGesture(keydown('Enter', { ctrlKey: true, metaKey: true }))).toBe(false)
  })

  it('matches a rebound gesture exactly', () => {
    restore = setSendGestureSource(() => ({ binding: { code: 'Enter', modifiers: [] }, modified: true }))
    expect(matchesSendGesture(keydown('Enter'))).toBe(true)
    expect(matchesSendGesture(keydown('Enter', { ctrlKey: true }))).toBe(false)
    expect(matchesSendGesture(keydown('Enter', { shiftKey: true }))).toBe(false)
    expect(matchesSendGesture(keydown('KeyS', { ctrlKey: true }))).toBe(false)
  })

  it('honours a non-Enter rebound code and its modifier order', () => {
    restore = setSendGestureSource(() => ({ binding: { code: 'KeyS', modifiers: ['meta', 'shift'] }, modified: true }))
    expect(matchesSendGesture(keydown('KeyS', { metaKey: true, shiftKey: true }))).toBe(true)
    expect(matchesSendGesture(keydown('KeyS', { metaKey: true }))).toBe(false)
    expect(matchesSendGesture(keydown('KeyS', { ctrlKey: true, shiftKey: true }))).toBe(false)
  })

  it('restores the previous source when disposed', () => {
    const dispose = setSendGestureSource(() => ({ binding: { code: 'Enter', modifiers: [] }, modified: true }))
    dispose()
    expect(sendGesture()).toEqual(IMPLICIT_SEND_GESTURE)
  })
})
