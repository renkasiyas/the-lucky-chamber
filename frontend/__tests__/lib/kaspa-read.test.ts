import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { readIndependentDaaScore } from '../../lib/kaspa-read'
const ok = (score: unknown = '123456') => ({ ok: true, status: 200, json: async () => ({ virtualDaaScore: score }) })
describe('Independent Kaspa deadline reads', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  it('recovers one transient failure using the same independent API', async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('network lost')).mockResolvedValueOnce(ok())
    vi.stubGlobal('fetch', fetcher)
    const read = readIndependentDaaScore('https://independent.example')
    await vi.advanceTimersByTimeAsync(300)
    await expect(read).resolves.toBe(123456)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('https://independent.example/info/blockdag'))
  })
  it('does not use stale or zero data as a fallback', async () => {
    const fetcher = vi.fn().mockResolvedValue(ok(0)); vi.stubGlobal('fetch', fetcher)
    await expect(readIndependentDaaScore('https://independent.example')).rejects.toThrow('Nothing was signed')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('honors a long Retry-After instead of immediately hammering a throttled API', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 429, headers: new Headers({ 'retry-after': '30' }) });vi.stubGlobal('fetch',fetcher)
    await expect(readIndependentDaaScore('https://independent.example')).rejects.toThrow('Nothing was signed')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('remains a refusal after two unavailable responses', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 503 });vi.stubGlobal('fetch',fetcher)
    const read = readIndependentDaaScore('https://independent.example');const check=expect(read).rejects.toThrow('Nothing was signed')
    await vi.advanceTimersByTimeAsync(300);await check;expect(fetcher).toHaveBeenCalledTimes(2)
  })
})
