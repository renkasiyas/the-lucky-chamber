import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { Room } from '../../../../shared/index'
import { ChamberGame } from '../../../components/game/ChamberGame'
const play = vi.fn(), stop = vi.fn()
let reduced = false
vi.mock('../../../hooks/useSound', () => ({ useSound: () => ({ play, stop }) }))
vi.mock('framer-motion', async () => {
  const React = await import('react')
  const element = (tag: string) => React.forwardRef(({ children, animate, initial, exit, transition, onUpdate, ...props }: any, ref: any) => React.createElement(tag, { ...props, ref }, children))
  return { motion: { div: element('div'), p: element('p') }, AnimatePresence: ({ children }: any) => children,
    useReducedMotion: () => reduced,
    useAnimation: () => { const ref = React.useRef({ start: vi.fn(async () => {}), stop: vi.fn() }); return ref.current },
  }
})
function room(change: Partial<Room> = {}): Room {
  return { id: 'motion-test', mode: 'REGULAR', state: 'PLAYING', seatPrice: 25, maxPlayers: 6, minPlayers: 6, houseCutPercent: 5, currentTurnSeatIndex: 2, rounds: [], seats: Array.from({ length: 6 }, (_, index) => ({ index, walletAddress: index === 2 ? 'human' : `bot-${index}`, confirmed: true, confirmedAt: index, alive: true, isBot: index !== 2 })), ...change } as Room
}
const shot = (index: number, shooterSeatIndex: number, died = false) => ({ index, shooterSeatIndex, targetSeatIndex: shooterSeatIndex, died, randomness: 'visual-test', timestamp: Date.now() })
const callbacks = () => ({ onPullTrigger: vi.fn(), onReadyForTurn: vi.fn(), onRoundRevealed: vi.fn(), onFinalDeathAnimationComplete: vi.fn() })
async function advance(ms: number) { await act(async () => { vi.advanceTimersByTime(ms) }) }

describe('Live chamber timing', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); reduced = false })
  afterEach(() => { vi.useRealTimers() })
  it('makes the trigger usable immediately and signals readiness once per turn', () => {
    const cb = callbacks(); const data = room()
    const { rerender } = render(<ChamberGame room={data} myAddress="human" {...cb} />)
    expect(screen.getByRole('button', { name: 'PULL TRIGGER' })).toBeEnabled()
    expect(cb.onReadyForTurn).toHaveBeenCalledTimes(1)
    rerender(<ChamberGame room={{ ...data, seats: [...data.seats] }} myAddress="human" {...cb} />)
    expect(cb.onReadyForTurn).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'PULL TRIGGER' }))
    fireEvent.click(screen.getByRole('button', { name: 'Waiting for result…' }))
    expect(cb.onPullTrigger).toHaveBeenCalledTimes(1)
    expect(play.mock.calls.filter(([name]) => name === 'cock')).toHaveLength(1)
    expect(stop).toHaveBeenCalledWith('cylinder-spin')
  })
  it('does not re-enable a completed turn while the server snapshot still names that shooter', async () => {
    const cb = callbacks(); const { rerender } = render(<ChamberGame room={room()} myAddress="human" {...cb} />)
    fireEvent.click(screen.getByRole('button', { name: 'PULL TRIGGER' }))
    await act(async () => rerender(<ChamberGame room={room({ rounds: [shot(0, 2)] })} myAddress="human" {...cb} />))
    await advance(700)
    expect(cb.onReadyForTurn).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'PULL TRIGGER' })).toBeNull()
  })
  it('reveals and sounds a shot once, without multi-second suspense or replay on snapshots', async () => {
    const cb = callbacks(); const { rerender } = render(<ChamberGame room={room({ currentTurnSeatIndex: 0 })} myAddress="human" {...cb} />)
    const next = room({ currentTurnSeatIndex: 0, rounds: [shot(0, 0)] })
    await act(async () => rerender(<ChamberGame room={next} myAddress="human" {...cb} />))
    expect(cb.onRoundRevealed).toHaveBeenCalledWith(0)
    expect(play.mock.calls.filter(([name]) => name === 'empty-click')).toHaveLength(1)
    await advance(700)
    rerender(<ChamberGame room={{ ...next }} myAddress="human" {...cb} />)
    expect(cb.onRoundRevealed).toHaveBeenCalledTimes(1)
    expect(play.mock.calls.filter(([name]) => name === 'empty-click')).toHaveLength(1)
  })
  it('lets the user interrupt queued spectator presentation without a second trigger or stale cue', async () => {
    const cb = callbacks(); const { rerender } = render(<ChamberGame room={room({ currentTurnSeatIndex: 0 })} myAddress="human" {...cb} />)
    const burst = room({ rounds: [shot(0, 0), shot(1, 1), shot(2, 3)], currentTurnSeatIndex: 2 })
    await act(async () => rerender(<ChamberGame room={burst} myAddress="human" {...cb} />))
    fireEvent.click(screen.getByRole('button', { name: 'PULL TRIGGER' }))
    expect(cb.onPullTrigger).toHaveBeenCalledTimes(1)
    expect(cb.onRoundRevealed.mock.calls.map(([index]) => index)).toEqual([0, 1, 2])
    const sounds = play.mock.calls.length
    await advance(4000)
    expect(play.mock.calls.length).toBe(sounds)
    expect(screen.getByRole('button', { name: 'Waiting for result…' })).toBeDisabled()
  })
  it('reports final death completion within a second and never repeats it at SETTLED', async () => {
    const cb = callbacks(); const { rerender } = render(<ChamberGame room={room({ currentTurnSeatIndex: 0 })} myAddress="human" {...cb} />)
    const dead = room({ currentTurnSeatIndex: 0, rounds: [shot(0, 0, true)] })
    await act(async () => rerender(<ChamberGame room={dead} myAddress="human" {...cb} />))
    await advance(850)
    expect(cb.onFinalDeathAnimationComplete).toHaveBeenCalledExactlyOnceWith(0)
    rerender(<ChamberGame room={{ ...dead, state: 'SETTLED' }} myAddress="human" {...cb} />)
    await advance(2000)
    expect(cb.onFinalDeathAnimationComplete).toHaveBeenCalledTimes(1)
  })
  it('marks a death already present on reload complete without replaying its sound', () => {
    const cb = callbacks()
    const { rerender } = render(<ChamberGame room={room({ rounds: [shot(0, 0, true)] })} myAddress="human" {...cb} />)
    expect(cb.onFinalDeathAnimationComplete).toHaveBeenCalledExactlyOnceWith(0)
    expect(play).not.toHaveBeenCalledWith('eliminated', expect.anything())
    rerender(<ChamberGame room={room({ state: 'SETTLED', rounds: [shot(0, 0, true)] })} myAddress="human" {...cb} />)
    expect(cb.onFinalDeathAnimationComplete).toHaveBeenCalledTimes(1)
  })
  it('uses static feedback for reduced motion while retaining immediate interaction', async () => {
    reduced = true; const cb = callbacks()
    const { rerender } = render(<ChamberGame room={room()} myAddress="human" {...cb} />)
    expect(screen.getByRole('button', { name: 'PULL TRIGGER' })).toBeEnabled()
    expect(play.mock.calls.some(([name]) => name === 'cylinder-spin')).toBe(false)
    await act(async () => rerender(<ChamberGame room={room({ rounds: [shot(0, 2, true)] })} myAddress="human" {...cb} />))
    await advance(180)
    expect(cb.onFinalDeathAnimationComplete).toHaveBeenCalledWith(0)
  })
  it('cancels pending presentation and sounds when unmounted', async () => {
    const cb = callbacks(); const { rerender, unmount } = render(<ChamberGame room={room({ currentTurnSeatIndex: 0 })} myAddress="human" {...cb} />)
    await act(async () => rerender(<ChamberGame room={room({ rounds: [shot(0, 0, true)] })} myAddress="human" {...cb} />))
    unmount(); await advance(2000)
    expect(cb.onFinalDeathAnimationComplete).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalledWith('eliminated')
  })
})
