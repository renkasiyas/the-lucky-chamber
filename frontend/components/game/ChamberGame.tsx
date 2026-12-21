// ABOUTME: Live chamber presentation. Motion follows server events and never holds up a player's turn.
'use client'

import { useState, useEffect, useRef, useMemo } from 'react'
import { motion, useAnimation, useReducedMotion } from 'framer-motion'
import type { Room } from '../../../shared/index'
import { useSound } from '../../hooks/useSound'

interface ChamberGameProps {
  room: Room
  myAddress: string | null
  onPullTrigger?: () => void
  onReadyForTurn?: () => void
  onFinalDeathAnimationComplete?: (roundIndex?: number) => void
  onRoundRevealed?: (roundIndex: number) => void
  readiness?: { opened: number; total: number }
  serverTimerDeadline?: number | null
}
const TURN_MS = 620
const REVEAL_MS = 620
const DEATH_MS = 850
const ease = [0.22, 1, 0.36, 1] as const
const modulo = (n: number, size: number) => ((n % size) + size) % size

export function ChamberGame({ room, myAddress, onPullTrigger, onReadyForTurn, onFinalDeathAnimationComplete, onRoundRevealed, serverTimerDeadline, readiness }: ChamberGameProps) {
  const reduceMotion = useReducedMotion()
  const { play, stop } = useSound()
  const barrel = useAnimation()
  const pointer = useAnimation()
  const hammer = useAnimation()
  const [awaitingShot, setAwaitingShot] = useState(false)
  const [outcome, setOutcome] = useState<{ died: boolean; shooter: number; index: number; slot: number } | null>(null)
  const [displayedRound, setDisplayedRound] = useState(room.rounds.length)
  const [dead, setDead] = useState(() => new Set(room.seats.filter(s => !s.alive).map(s => s.index)))
  const [countdown, setCountdown] = useState(30)
  const [countdownMax, setCountdownMax] = useState(30)
  const [cueVersion, setCueVersion] = useState(0)
  const timers = useRef<ReturnType<typeof setTimeout>[]>([])
  const mounted = useRef(true)
  const processing = useRef(false)
  const presentationGeneration = useRef(0)
  const revealed = useRef(new Set(room.rounds.map(round => round.index)))
  const lastRound = useRef(room.rounds.at(-1)?.index ?? -1)
  const readyKey = useRef('')
  const pulledKey = useRef('')
  const motionGeneration = useRef(0)
  const barrelAngle = useRef(0)
  const pointerAngle = useRef(0)
  const localDeadline = useRef(Date.now() + 30_000)
  const lastTick = useRef(30)
  const callbacks = useRef({ onPullTrigger, onReadyForTurn, onFinalDeathAnimationComplete, onRoundRevealed })
  callbacks.current = { onPullTrigger, onReadyForTurn, onFinalDeathAnimationComplete, onRoundRevealed }
  const current = useRef(room)
  current.current = room
  const players = useMemo(() => [...room.seats].filter(s => s.walletAddress).sort((a, b) => (a.confirmedAt ?? a.index) - (b.confirmedAt ?? b.index)), [room.seats])
  const mine = players.find(s => s.walletAddress === myAddress)
  const shooter = players.find(s => s.index === room.currentTurnSeatIndex)
  const gameEnded = room.state === 'SETTLED' || room.state === 'ABORTED' || (room.mode === 'REGULAR' && room.rounds.some(r => r.died))
  const justShot = !!shooter && room.rounds.at(-1)?.shooterSeatIndex === shooter.index
  const myTurn = !justShot && !!mine?.alive && shooter?.index === mine.index && room.state === 'PLAYING' && !gameEnded
  const turnKey = `${room.id}:${room.currentTurnSeatIndex}:${room.rounds.length}`
  const activeShooter = outcome ? players.find(s => s.index === outcome.shooter) : shooter
  const activePosition = players.findIndex(s => s.index === activeShooter?.index)

  useEffect(() => {
    mounted.current = true
    const historicalDeath = [...room.rounds].reverse().find(round => round.died)
    if (historicalDeath) callbacks.current.onFinalDeathAnimationComplete?.(historicalDeath.index)
    return () => {
      mounted.current = false
      motionGeneration.current++
      presentationGeneration.current++
      timers.current.forEach(clearTimeout)
      barrel.stop(); pointer.stop(); hammer.stop()
      stop('cylinder-spin'); stop('cock'); stop('countdown'); stop('empty-click')
    }
  }, [barrel, pointer, hammer, stop])

  // Cosmetic movement and the ready message start together. Input is usable from the first frame.
  useEffect(() => {
    if (room.state !== 'PLAYING' || gameEnded || justShot || !shooter) return
    const position = players.findIndex(s => s.index === shooter.index)
    const target = position * 360 / players.length
    const delta = modulo(target - pointerAngle.current + 180, 360) - 180
    void pointer.start({ rotate: pointerAngle.current + delta, transition: { duration: reduceMotion ? 0 : .3, ease } })
    const generation = ++motionGeneration.current
    if (!reduceMotion && !document.hidden) {
      play('cylinder-spin', { loop: true, volume: .32 })
      const targetBarrel = Math.ceil((barrelAngle.current - target) / 60) * 60 + target + 360
      void barrel.start({ rotate: targetBarrel, transition: { duration: TURN_MS / 1000, ease } }).then(() => {
        if (mounted.current && motionGeneration.current === generation) stop('cylinder-spin')
      }).catch(() => {})
    }
    if (myTurn && readyKey.current !== turnKey) {
      readyKey.current = turnKey
      pulledKey.current = ''
      setAwaitingShot(false)
      localDeadline.current = Date.now() + 30_000
      setCountdown(30); setCountdownMax(30); lastTick.current = 30
      callbacks.current.onReadyForTurn?.()
    }
    return () => { motionGeneration.current++; barrel.stop(); stop('cylinder-spin') }
    // Seat ordering is fixed by payment; a snapshot refresh must not replay a cue.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.state, room.currentTurnSeatIndex, room.rounds.length, myTurn, gameEnded, justShot, reduceMotion, turnKey, play, stop, barrel, pointer])

  // Reveal one authoritative result at a time, faster than the server's round pacing.
  useEffect(() => {
    if (processing.current || room.state === 'ABORTED') return
    const next = room.rounds.find(round => round.index > lastRound.current)
    if (!next) return
    processing.current = true
    const presentation = ++presentationGeneration.current
    lastRound.current = next.index
    motionGeneration.current++
    barrel.stop(); stop('cylinder-spin'); stop('cock')
    if (next.shooterSeatIndex === mine?.index) setAwaitingShot(false)
    const slot = modulo(Math.round((pointerAngle.current - barrelAngle.current) / 60), 6)
    const reveal = () => {
      if (!mounted.current || presentationGeneration.current !== presentation) return
      if (next.shooterSeatIndex === mine?.index) setAwaitingShot(false)
      setOutcome({ died: next.died, shooter: next.shooterSeatIndex, index: next.index, slot })
      setDisplayedRound(next.index + 1)
      const hit = next.shooterSeatIndex === mine?.index ? 'eliminated' : 'impact'
      play(next.died ? hit : 'empty-click', { volume: next.died ? .75 : .58 })
      if (!revealed.current.has(next.index)) {
        revealed.current.add(next.index)
        callbacks.current.onRoundRevealed?.(next.index)
      }
      if (next.died) setDead(previous => new Set([...previous, next.shooterSeatIndex]))
      const timer = setTimeout(() => {
        if (!mounted.current || presentationGeneration.current !== presentation) return
        if (!next.died) stop('empty-click')
        processing.current = false
        setOutcome(null)
        setCueVersion(value => value + 1)
        if (next.died) callbacks.current.onFinalDeathAnimationComplete?.(next.index)
      }, reduceMotion ? 180 : next.died ? DEATH_MS : REVEAL_MS)
      timers.current.push(timer)
    }
    if (reduceMotion) reveal()
    else {
      // The barrel detent and hammer land together; that completion causes both picture and sound.
      const aligned = pointerAngle.current - slot * 60
      void Promise.all([
        barrel.start({ rotate: aligned + Math.round((barrelAngle.current - aligned) / 360) * 360, transition: { duration: .07 } }),
        hammer.start({ y: 0, transition: { duration: .07 } }),
      ]).then(reveal).catch(() => { if (mounted.current) reveal() })
    }
  }, [room.rounds, room.state, cueVersion, reduceMotion, barrel, hammer, play, stop, mine?.index])

  useEffect(() => {
    if (!myTurn || !serverTimerDeadline) return
    const remaining = Math.max(0, Math.ceil((serverTimerDeadline - Date.now()) / 1000))
    setCountdownMax(Math.max(1, remaining)); setCountdown(remaining)
  }, [myTurn, serverTimerDeadline])

  useEffect(() => {
    if (!myTurn || awaitingShot) return
    const update = () => {
      const seconds = Math.max(0, Math.ceil(((serverTimerDeadline ?? localDeadline.current) - Date.now()) / 1000))
      setCountdown(seconds)
      if (seconds > 0 && seconds <= 5 && lastTick.current !== seconds) play('countdown', { volume: .35 })
      lastTick.current = seconds
    }
    update()
    const timer = setInterval(update, 100)
    return () => clearInterval(timer)
  }, [myTurn, awaitingShot, serverTimerDeadline, play])

  const pull = () => {
    if (!myTurn || awaitingShot || pulledKey.current === turnKey || countdown <= 0) return
    pulledKey.current = turnKey
    presentationGeneration.current++
    processing.current = false
    timers.current.forEach(clearTimeout)
    timers.current = []
    // Catch up silently to already-known shots if the user acts during a spectator cue.
    for (const round of current.current.rounds) {
      if (!revealed.current.has(round.index)) {
        revealed.current.add(round.index)
        callbacks.current.onRoundRevealed?.(round.index)
        if (round.died) setDead(previous => new Set([...previous, round.shooterSeatIndex]))
      }
    }
    lastRound.current = current.current.rounds.at(-1)?.index ?? -1
    setOutcome(null)
    setDisplayedRound(current.current.rounds.length)
    stop('empty-click')
    setAwaitingShot(true)
    motionGeneration.current++
    barrel.stop(); stop('cylinder-spin')
    play('cock', { volume: .7 })
    void hammer.start({ y: -9, transition: { duration: reduceMotion ? 0 : .12, ease } })
    callbacks.current.onPullTrigger?.()
  }

  const status = outcome
    ? outcome.died ? `Seat ${players.findIndex(s => s.index === outcome.shooter) + 1} eliminated` : `Seat ${players.findIndex(s => s.index === outcome.shooter) + 1} survives`
    : awaitingShot ? 'Shot submitted. Waiting for the result…'
    : myTurn ? 'Your turn'
    : gameEnded ? 'Round complete'
    : justShot ? 'Waiting for the next seat…'
    : shooter ? `Seat ${players.findIndex(s => s.index === shooter.index) + 1} is taking their shot` : readiness ? `Preparing the first shot: ${readiness.opened} of ${readiness.total} players ready` : 'Preparing the first shot…'

  return (
    <section aria-label="Live chamber" data-phase={outcome ? 'reveal' : awaitingShot ? 'pulling' : myTurn ? 'ready' : 'watching'} className="overflow-hidden rounded-2xl border border-edge bg-noir">
      <div className="flex justify-between items-center px-5 pt-5 text-sm">
        <span className="text-ash"><span className="text-alive-light font-semibold tabular-nums">{players.filter(s => !dead.has(s.index)).length}</span> alive</span>
        <span className="text-ash">Round <span className="text-chalk tabular-nums">{displayedRound}</span></span>
      </div>
      <div className="relative mx-auto my-5 w-[min(78vw,340px)] aspect-square">
        <motion.div aria-hidden="true" animate={barrel} onUpdate={value => { if (typeof value.rotate === 'number') barrelAngle.current = value.rotate }} className="absolute inset-[8%] rounded-full border-[10px] border-gunmetal" style={{ background: 'radial-gradient(circle at 36% 28%, #33353a, #111215 58%, #08090b)', boxShadow: 'inset 0 0 0 2px #42444a, 0 12px 24px #0007' }}>
          {Array.from({ length: 6 }, (_, i) => {
            const angle = (i * 60 - 90) * Math.PI / 180
            const hit = outcome?.slot === i
            return <motion.div key={i} animate={{ backgroundColor: hit ? outcome.died ? '#f27682' : '#77d7ab' : '#08090b', scale: hit && !reduceMotion ? [1, .88, 1] : 1 }} transition={{ duration: .2 }} className="absolute w-[19%] aspect-square rounded-full border border-white/5 shadow-[inset_0_3px_8px_#000]" style={{ left: `${50 + 34 * Math.cos(angle)}%`, top: `${50 + 34 * Math.sin(angle)}%`, marginLeft: '-9.5%', marginTop: '-9.5%' }} />
          })}
          <div className="absolute inset-[42%] rounded-full bg-steel border border-edge-light shadow-[inset_0_1px_4px_#000]" />
        </motion.div>
        <motion.div aria-hidden="true" animate={pointer} onUpdate={value => { if (typeof value.rotate === 'number') pointerAngle.current = value.rotate }} className="absolute inset-[3%] pointer-events-none">
          <motion.div animate={hammer} className="absolute left-1/2 top-[2%] -ml-2 w-4 h-9 rounded-t-md bg-gradient-to-b from-gold-light to-gold-dark shadow-sm" style={{ clipPath: 'polygon(0 0,100% 0,100% 65%,50% 100%,0 65%)' }} />
        </motion.div>
        {myTurn && <button onClick={pull} disabled={awaitingShot || countdown <= 0} className="absolute z-10 left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[64%] min-h-14 rounded-xl bg-gold text-void font-semibold text-sm active:scale-[.98] transition-transform duration-100 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-light focus-visible:ring-offset-2 focus-visible:ring-offset-noir">{awaitingShot ? 'Waiting for result…' : 'PULL TRIGGER'}</button>}
        {players.map((seat, position) => {
          const angle = (position * 360 / players.length - 90) * Math.PI / 180
          const active = seat.index === activeShooter?.index
          const lost = dead.has(seat.index)
          return <div key={seat.index} className="absolute flex flex-col items-center -translate-x-1/2 -translate-y-1/2" style={{ left: `${50 + 47 * Math.cos(angle)}%`, top: `${50 + 47 * Math.sin(angle)}%` }}>
            <span className={`flex items-center justify-center w-8 h-8 rounded-full border text-sm font-semibold transition-colors ${lost ? 'bg-noir border-blood-light/40 text-blood-light' : active ? 'bg-gold text-void border-gold' : 'bg-noir border-edge-light text-ash'}`}>{lost ? '×' : position + 1}</span>
            <span className={`mt-1 text-[10px] font-medium ${seat.walletAddress === myAddress ? 'text-gold' : 'text-ash'}`}>{seat.walletAddress === myAddress ? 'YOU' : ''}</span>
          </div>
        })}
      </div>
      <div className="relative border-t border-edge p-5 space-y-4 min-h-28">
        <p role="status" className={`min-h-6 text-center text-base font-semibold ${outcome?.died ? 'text-blood-light' : outcome ? 'text-alive-light' : myTurn ? 'text-gold' : 'text-chalk'}`}>{status}</p>
        {myTurn && <div className="space-y-3">

          <div className="flex items-center gap-3 text-xs text-ash"><span className="tabular-nums shrink-0">{countdown}s to shoot</span><div role="progressbar" aria-label="Time to shoot" aria-valuemin={0} aria-valuemax={countdownMax} aria-valuenow={countdown} className="h-1 w-full overflow-hidden rounded-full bg-steel"><div className={`h-full transition-[width] duration-100 ${countdown <= 5 ? 'bg-blood-light' : 'bg-gold'}`} style={{ width: `${Math.min(100, countdown / countdownMax * 100)}%` }} /></div></div>
        </div>}
        {!myTurn && <p className="text-center text-sm text-ash">{gameEnded ? 'The table is settling the result.' : !shooter ? 'Keep this page open while the table becomes ready.' : 'Your turn will be ready as soon as the table reaches your seat.'}</p>}
      </div>
    </section>
  )
}
