import { act, fireEvent, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { SoundProvider, useSound } from '../../contexts/SoundContext'
const contexts: FakeContext[] = []
class FakeContext {
  state = 'running'
  currentTime = 10
  destination = {}
  sources: any[] = []
  constructor() { contexts.push(this) }
  resume = vi.fn(async () => { this.state = 'running' })
  close = vi.fn(async () => { this.state = 'closed' })
  addEventListener = vi.fn()
  removeEventListener = vi.fn()
  decodeAudioData = vi.fn(async () => ({ duration: .2 }))
  createGain = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1, setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(), linearRampToValueAtTime: vi.fn() } }))
  createBufferSource = vi.fn(() => { const source = { buffer: null, loop: false, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null }; this.sources.push(source); return source })
}
const response = () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) })
async function audio() {
  const hook = renderHook(() => useSound(), { wrapper: SoundProvider })
  await waitFor(() => expect(hook.result.current.allLoaded).toBe(true))
  return { ...hook, ctx: contexts[0] }
}
describe('Web Audio cue timing', () => {
  beforeEach(() => { contexts.length = 0; localStorage.clear(); vi.stubGlobal('AudioContext', FakeContext); vi.stubGlobal('fetch', vi.fn(async () => response())) })
  afterEach(() => { vi.unstubAllGlobals() })
  it('uses one reusable decoded mixer and starts a cue on its audio clock', async () => {
    const { result, ctx } = await audio()
    act(() => result.current.play('empty-click', { volume: .5 }))
    expect(contexts).toHaveLength(1)
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(10)
    expect(ctx.sources[0].start).toHaveBeenCalledExactlyOnceWith(10)
  })
  it('does not resurrect a stopped loop when mobile resume resolves later', async () => {
    const { result, ctx } = await audio()
    ctx.state = 'suspended'
    let resolve!: () => void
    ctx.resume.mockImplementation(() => new Promise<void>(done => { resolve = () => { ctx.state = 'running'; done() } }))
    act(() => { result.current.play('cylinder-spin', { loop: true }); result.current.stop('cylinder-spin') })
    await act(async () => resolve())
    expect(ctx.createBufferSource).not.toHaveBeenCalled()
  })
  it('keeps only the latest request when two cues wait for the same resume', async () => {
    const { result, ctx } = await audio();ctx.state='suspended'
    let resolve!:()=>void;const pending=new Promise<void>(done=>{resolve=()=>{ctx.state='running';done()}})
    ctx.resume.mockImplementation(()=>pending)
    act(()=>{result.current.play('cock');result.current.play('cock')})
    await act(async()=>resolve())
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1)
  })
  it('drops an unloaded cue instead of playing it after its event has passed', async () => {
    let resolve!: (value: ReturnType<typeof response>) => void
    const pending = new Promise<ReturnType<typeof response>>(done => { resolve = done })
    vi.stubGlobal('fetch',vi.fn(()=>pending))
    const { result } = renderHook(()=>useSound(), { wrapper:SoundProvider })
    act(()=>result.current.play('eliminated'))
    await act(async()=>resolve(response()))
    await waitFor(()=>expect(result.current.allLoaded).toBe(true))
    expect(contexts[0].createBufferSource).not.toHaveBeenCalled()
  })
  it('stops current cues when hidden and never replays them on return', async () => {
    const { result,ctx }=await audio()
    act(()=>result.current.play('cylinder-spin',{loop:true}))
    const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true)
    fireEvent(document,new Event('visibilitychange'))
    expect(ctx.sources[0].stop).toHaveBeenCalled()
    hidden.mockReturnValue(false);fireEvent(document,new Event('visibilitychange'))
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1)
    hidden.mockRestore()
  })
  it('persists mute, stops playing voices and leaves unmute quiet until the next event', async () => {
    const { result,ctx }=await audio()
    act(()=>result.current.play('win'))
    act(()=>result.current.toggleMute())
    expect(result.current.muted).toBe(true)
    expect(localStorage.getItem('lucky-chamber:sound-muted')).toBe('true')
    expect(ctx.sources[0].stop).toHaveBeenCalled()
    act(()=>result.current.play('click'))
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1)
    act(()=>result.current.toggleMute())
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(1)
  })
  it('closes its mixer on unmount and invalidates pending playback', async () => {
    const { result,ctx,unmount }=await audio();ctx.state='suspended'
    let resolve!:()=>void;ctx.resume.mockImplementation(()=>new Promise<void>(done=>{resolve=()=>{ctx.state='running';done()}}))
    act(()=>result.current.play('win'));unmount();await act(async()=>resolve())
    expect(ctx.createBufferSource).not.toHaveBeenCalled()
    expect(ctx.close).toHaveBeenCalledTimes(1)
  })
})
