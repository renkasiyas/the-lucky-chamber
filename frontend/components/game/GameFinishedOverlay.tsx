// ABOUTME: One result reveal, synchronized to its sound. Actions and payout status are available immediately.
'use client'

import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { motion, useReducedMotion } from 'framer-motion'
import type { Room } from '../../../shared/index'
import { formatKAS, calculatePayouts } from '../../lib/format'
import { transactionIdFrom } from '../../lib/wallet-result'
import { useSound } from '../../hooks/useSound'
import { ProvablyFairModal } from '../ui/ProvablyFairModal'

interface GameFinishedOverlayProps {
  room: Room
  myAddress: string | null
  explorerUrl: string
  onDismiss: () => void
  onPlayAgain: () => void
  onResultsShown?: () => void
}
export function GameFinishedOverlay({ room, myAddress, explorerUrl, onDismiss, onPlayAgain, onResultsShown }: GameFinishedOverlayProps) {
  const reduced = useReducedMotion()
  const { play, stop } = useSound()
  const [mounted, setMounted] = useState(false)
  const [showVerifier, setShowVerifier] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const signalled = useRef(false)
  const acted = useRef(false)
  const verifierOpen = useRef(false)
  verifierOpen.current = showVerifier
  const callbacks = useRef({ onDismiss, onPlayAgain, onResultsShown })
  callbacks.current = { onDismiss, onPlayAgain, onResultsShown }
  const survivors = room.seats.filter(seat => seat.walletAddress && seat.alive)
  const eliminated = room.seats.filter(seat => seat.walletAddress && !seat.alive)
  const me = room.seats.find(seat => seat.walletAddress === myAddress)
  const won = !!me?.alive
  const { pot, perSurvivor } = calculatePayouts(room.seatPrice, room.seats.filter(seat => seat.confirmed).length, room.houseCutPercent, survivors.length)
  const txid = transactionIdFrom(room.payoutTxId)
  const players = [...room.seats].filter(seat => seat.walletAddress).sort((a, b) => (a.confirmedAt ?? a.index) - (b.confirmedAt ?? b.index))

  const act = (action: 'onDismiss' | 'onPlayAgain') => {
    if (acted.current) return
    acted.current = true
    play('click', { volume: .6 })
    callbacks.current[action]()
  }
  const actRef = useRef(act)
  actRef.current = act
  useEffect(() => { setMounted(true) }, [])
  useEffect(() => {
    if (!mounted) return
    const previousFocus = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    root.current?.querySelector<HTMLElement>('button')?.focus()
    const key = (event: KeyboardEvent) => {
      if (verifierOpen.current) return
      if (event.key === 'Escape') { event.preventDefault(); actRef.current('onDismiss') }
      if (event.key !== 'Tab') return
      const controls = Array.from(root.current?.querySelectorAll<HTMLElement>('button:not([disabled]),a[href]') ?? [])
      const first = controls[0], last = controls.at(-1)
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    document.addEventListener('keydown', key)
    if (!signalled.current) {
      signalled.current = true
      stop('eliminated'); stop('cylinder-spin'); stop('cock')
      if (won) play('win', { volume: .65 })
      callbacks.current.onResultsShown?.()
    }
    return () => { document.removeEventListener('keydown', key); document.body.style.overflow = overflow; previousFocus?.focus(); stop('win') }
    // One lifecycle per result, even as the payout transaction arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted, play, stop])
  useEffect(() => { if (mounted && !showVerifier) document.body.style.overflow = 'hidden' }, [mounted, showVerifier])
  if (!mounted) return null

  return createPortal(
    <div className="fixed inset-0 z-[60] bg-void/95 backdrop-blur-md overflow-y-auto overscroll-contain px-4 py-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <motion.div ref={root} role="dialog" aria-modal="true" aria-label="Game result" aria-hidden={showVerifier || undefined} initial={{ opacity: reduced ? 1 : 0, scale: reduced ? 1 : .985 }} animate={{ opacity: 1, scale: 1 }} transition={{ type: 'spring', stiffness: 380, damping: 32, mass: .8 }} className="relative mx-auto my-4 max-w-lg rounded-2xl bg-noir border border-edge shadow-xl">
        {!showVerifier && <button aria-label="Close results" onClick={() => act('onDismiss')} className="absolute right-3 top-3 min-h-11 min-w-11 rounded-full text-ash hover:text-chalk hover:bg-smoke focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold">×</button>}
        <div className="p-6 pt-12 text-center space-y-5">
          <div className={`mx-auto flex h-14 w-14 items-center justify-center rounded-full border text-2xl ${won ? 'bg-gold/10 border-gold/30 text-gold' : 'bg-blood/10 border-blood-light/30 text-blood-light'}`} aria-hidden="true">{won ? '✓' : '×'}</div>
          <div><p className="flow-eyebrow mb-2">Table settled</p><h1 className={`font-display text-3xl sm:text-4xl ${won ? 'text-gold' : 'text-chalk'}`}>{won ? 'VICTORY' : me ? 'DEFEATED' : 'GAME OVER'}</h1><p className="text-sm text-ash mt-3">{won ? 'You walked away alive!' : me ? 'Your seat was eliminated.' : 'The survivors split the pot.'}</p></div>
          <div className="flex justify-center gap-2 text-sm text-ash"><span className="text-alive-light font-semibold">{survivors.length}</span><span>survived</span><span className="mx-1 text-edge-light">·</span><span className="text-blood-light font-semibold">{eliminated.length}</span><span>eliminated</span></div>
          <div className="flex justify-center gap-2" aria-label="Final seats">{players.map((seat, position) => <span key={seat.index} aria-label={`Seat ${position + 1}${seat.walletAddress === myAddress ? ', you' : ''}${seat.alive ? ', survived' : ', eliminated'}`} className={`inline-flex w-9 h-9 items-center justify-center rounded-full text-sm border ${seat.walletAddress === myAddress ? 'border-gold text-gold bg-gold/10' : seat.alive ? 'border-edge-light text-chalk' : 'border-blood-light/30 text-blood-light'}`}>{seat.alive ? position + 1 : '✕'}</span>)}</div>
          {won && <div className="rounded-xl bg-gold/5 border border-gold/20 p-5"><p className="text-xs text-ash mb-2">Your Winnings</p><p className="text-gold text-4xl font-semibold tabular-nums">{formatKAS(perSurvivor, 2)} <span className="text-base font-normal">KAS</span></p><p role="status" className="mt-2 text-xs text-ash">{txid ? 'Payout transaction recorded' : 'Waiting for payout confirmation'}</p></div>}
          <dl className="grid grid-cols-2 gap-3 text-left border-y border-edge py-4"><div><dt className="text-xs text-ash">Total Pot</dt><dd className="text-lg font-semibold text-chalk mt-1">{formatKAS(pot, 2)} <span className="text-xs font-normal">KAS</span></dd></div><div><dt className="text-xs text-ash">Per Survivor</dt><dd className="text-lg font-semibold text-chalk mt-1">{formatKAS(perSurvivor, 2)} <span className="text-xs font-normal">KAS</span></dd></div></dl>
          {txid && <div className="text-xs"><span className="block text-ash mb-1">Transaction</span><a className="text-gold underline underline-offset-4 break-all" href={`${explorerUrl}/transactions/${txid}`} target="_blank" rel="noopener noreferrer">{txid.slice(0, 12)}…{txid.slice(-8)} ↗</a></div>}
          <div className="grid grid-cols-2 gap-3"><button onClick={() => act('onDismiss')} className="min-h-13 rounded-xl border border-edge-light text-ash hover:bg-smoke text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold">DETAILS</button><button onClick={() => act('onPlayAgain')} className="min-h-13 rounded-xl bg-gold text-void font-semibold text-sm active:scale-[.98] transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-light">PLAY AGAIN</button></div>
          <button onClick={() => { play('click', { volume: .6 }); setShowVerifier(true) }} className="min-h-11 w-full text-sm text-gold rounded-lg hover:bg-gold/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold">VERIFY FAIRNESS</button>
        </div>
      </motion.div>
      <ProvablyFairModal room={room} isOpen={showVerifier} onClose={() => setShowVerifier(false)} explorerBaseUrl={explorerUrl} />
    </div>, document.body,
  )
}
