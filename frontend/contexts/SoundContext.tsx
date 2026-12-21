// ABOUTME: Shared, gesture-unlocked audio mixer. Cues never wait in a stale playback queue.
'use client'

import { createContext, useContext, useCallback, useEffect, useRef, useState, useMemo, ReactNode } from 'react'

export type SoundName = 'click' | 'cock' | 'countdown' | 'cylinder-spin' | 'empty-click' | 'impact' | 'eliminated' | 'player-joined' | 'reload' | 'success' | 'win'
const SOUNDS: SoundName[] = ['click', 'cock', 'countdown', 'cylinder-spin', 'empty-click', 'impact', 'eliminated', 'player-joined', 'reload', 'success', 'win']
const MUTE_KEY = 'lucky-chamber:sound-muted'
type Voice = { source: AudioBufferSourceNode; gain: GainNode }
interface SoundContextValue {
  play: (name: SoundName, options?: { loop?: boolean; volume?: number }) => void
  stop: (name: SoundName) => void
  stopAll: () => void
  allLoaded: boolean
  unlocked: boolean
  muted: boolean
  toggleMute: () => void
}
const SoundContext = createContext<SoundContextValue | null>(null)

export function SoundProvider({ children }: { children: ReactNode }) {
  const context = useRef<AudioContext | null>(null)
  const buffers = useRef(new Map<SoundName, AudioBuffer>())
  const voices = useRef(new Map<SoundName, Set<Voice>>())
  const fallback = useRef(new Map<SoundName, HTMLAudioElement>())
  const ready = useRef(new Set<SoundName>())
  const mutedRef = useRef(false)
  const generation = useRef(0)
  const cueGeneration = useRef(new Map<SoundName, number>())
  const [muted, setMuted] = useState(false)
  const [allLoaded, setAllLoaded] = useState(false)
  const [unlocked, setUnlocked] = useState(false)

  const stop = useCallback((name: SoundName) => {
    cueGeneration.current.set(name, (cueGeneration.current.get(name) ?? 0) + 1)
    const ctx = context.current
    voices.current.get(name)?.forEach(({ source, gain }) => {
      try {
        if (ctx && ctx.state !== 'closed') {
          gain.gain.cancelScheduledValues(ctx.currentTime)
          gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime)
          gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.012)
          source.stop(ctx.currentTime + 0.015)
        } else source.stop()
      } catch { /* already ended */ }
    })
    voices.current.delete(name)
    const audio = fallback.current.get(name)
    if (audio) { audio.pause(); audio.currentTime = 0; audio.loop = false }
  }, [])

  const stopAll = useCallback(() => {
    generation.current++
    SOUNDS.forEach(stop)
  }, [stop])

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current
    mutedRef.current = next
    setMuted(next)
    if (next) stopAll()
    try { localStorage.setItem(MUTE_KEY, String(next)) } catch { /* private browsing */ }
  }, [stopAll])

  useEffect(() => {
    let disposed = false
    try { mutedRef.current = localStorage.getItem(MUTE_KEY) === 'true' } catch { /* private browsing */ }
    setMuted(mutedRef.current)
    const controller = new AbortController()
    let ctx: AudioContext | null = null
    try {
      const Constructor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (Constructor) ctx = new Constructor()
    } catch { /* retain HTML audio on older webviews */ }
    context.current = ctx
    const completed = new Set<SoundName>()
    const settled = (name: SoundName) => {
      if (disposed) return
      completed.add(name)
      if (completed.size === SOUNDS.length) setAllLoaded(true)
    }
    const disposers: Array<() => void> = []
    for (const name of SOUNDS) {
      const path = `/sounds/cues/${name}.wav`
      if (ctx) {
        const decoder = ctx
        void fetch(path, { signal: controller.signal })
          .then(response => { if (!response.ok) throw new Error('Audio unavailable'); return response.arrayBuffer() })
          .then(bytes => decoder.decodeAudioData(bytes))
          .then(buffer => { if (!disposed) buffers.current.set(name, buffer) })
          .catch(() => { /* a missing sound never delays a game */ })
          .finally(() => settled(name))
      } else {
        const audio = new Audio(path)
        audio.preload = 'auto'
        ;(audio as HTMLAudioElement & { playsInline: boolean }).playsInline = true
        const loaded = () => { ready.current.add(name); settled(name) }
        const failed = () => settled(name)
        audio.addEventListener('canplaythrough', loaded, { once: true })
        audio.addEventListener('error', failed, { once: true })
        fallback.current.set(name, audio)
        disposers.push(() => { audio.removeEventListener('canplaythrough', loaded); audio.removeEventListener('error', failed) })
        audio.load()
      }
    }
    let fallbackUnlocked = false
    const unlock = () => {
      if (ctx) {
        if (ctx.state === 'running') return
        // Resume synchronously from the gesture; keep this same context for every cue.
        void ctx.resume().then(() => { if (!disposed) setUnlocked(ctx!.state === 'running') }).catch(() => {})
      } else {
        if (fallbackUnlocked) return
        fallbackUnlocked = true
        fallback.current.forEach(audio => {
          audio.muted = true
          void audio.play().then(() => { audio.pause(); audio.currentTime = 0; audio.muted = false }).catch(() => { audio.muted = false })
        })
        setUnlocked(true)
      }
    }
    const visibility = () => {
      if (document.hidden) stopAll()
      else if (ctx?.state === 'suspended') void ctx.resume().catch(() => {})
    }
    const stateChanged = () => { if (!disposed) setUnlocked(ctx?.state === 'running') }
    const events = ['pointerdown', 'touchstart', 'touchend', 'mousedown', 'keydown', 'click']
    events.forEach(event => document.addEventListener(event, unlock, { capture: true, passive: true }))
    document.addEventListener('visibilitychange', visibility)
    ctx?.addEventListener('statechange', stateChanged)
    return () => {
      disposed = true
      controller.abort()
      events.forEach(event => document.removeEventListener(event, unlock, true))
      document.removeEventListener('visibilitychange', visibility)
      ctx?.removeEventListener('statechange', stateChanged)
      stopAll()
      disposers.forEach(dispose => dispose())
      fallback.current.forEach(audio => { audio.src = ''; audio.load() })
      fallback.current.clear(); ready.current.clear(); buffers.current.clear()
      context.current = null
      if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
    }
  }, [stopAll])

  const play = useCallback((name: SoundName, options?: { loop?: boolean; volume?: number }) => {
    if (mutedRef.current || document.hidden) return
    stop(name)
    const cue = cueGeneration.current.get(name)
    const volume = Math.max(0, Math.min(1, options?.volume ?? 1))
    const ctx = context.current
    if (ctx) {
      const buffer = buffers.current.get(name)
      if (!buffer) return // Never play a cue later just because its download finished.
      const current = generation.current
      const requestedAt = performance.now()
      const start = () => {
        if (context.current !== ctx || ctx.state !== 'running' || mutedRef.current || document.hidden || generation.current !== current || cueGeneration.current.get(name) !== cue || performance.now() - requestedAt > 150) return
        const source = ctx.createBufferSource()
        const gain = ctx.createGain()
        source.buffer = buffer; source.loop = options?.loop ?? false
        gain.gain.setValueAtTime(volume, ctx.currentTime)
        source.connect(gain); gain.connect(ctx.destination)
        const voice = { source, gain }
        const group = new Set([voice]); voices.current.set(name, group)
        source.onended = () => { group.delete(voice); source.disconnect(); gain.disconnect() }
        source.start(ctx.currentTime)
      }
      if (ctx.state === 'running') start()
      else void ctx.resume().then(start).catch(() => {})
      return
    }
    const audio = fallback.current.get(name)
    if (!audio || !ready.current.has(name)) return
    audio.currentTime = 0; audio.loop = options?.loop ?? false; audio.volume = volume
    void audio.play().catch(() => {})
  }, [stop])

  const value = useMemo(() => ({ play, stop, stopAll, allLoaded, unlocked, muted, toggleMute }), [play, stop, stopAll, allLoaded, unlocked, muted, toggleMute])
  return <SoundContext.Provider value={value}>{children}</SoundContext.Provider>
}

const silent: SoundContextValue = { play: () => {}, stop: () => {}, stopAll: () => {}, allLoaded: false, unlocked: false, muted: false, toggleMute: () => {} }
export function useSound(): SoundContextValue { return useContext(SoundContext) ?? silent }
