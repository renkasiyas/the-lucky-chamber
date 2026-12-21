// ABOUTME: Plays the covenant side of a seat: prepares the entry coin, checks the pot before signing, and opens
// ABOUTME: this player's numbers when they are due. It also watches the pot itself, in case the server stops or lies.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  COVENANT_COMMIT, COVENANT_ERROR, COVENANT_OPEN, COVENANT_SHOT, COVENANT_SIGNED, COVENANT_STATE, COVENANT_SYNC,
  joinTransaction, keepNumbers, nextAction, findStakes, potIsFunded, rejectTerms, restTransaction, sameTerms, stepIn, watchedAddresses,
  type Agreement, type ChainCoin, type CovenantState, type PlayerRecord,
} from '../../shared/covenant/protocol'
import { SECRET_BYTES, buildPot, deathRound, type OpenNumbers } from '../../shared/covenant/pot'
import { seatInput } from '../../shared/covenant/amounts'
import { toHex } from '../../shared/covenant/bytes'
import config from '../lib/config'
import { readIndependentDaaScore } from '../lib/kaspa-read'

export type SeatPhase = 'waiting' | 'wallet-coin' | 'coin-sent' | 'checking-network' | 'wallet-sign' | 'signed'

interface Socket {
  connected: boolean
  send: (event: string, payload: any) => void
  subscribe: (event: string, handler: (payload: any) => void) => () => void
}

interface Options {
  ws: Socket
  roomId: string
  address: string | null
  /** what the player saw when they entered */
  room: Offer | null
  seated: boolean
  sendKaspa: (to: string, sompi: number) => Promise<string>
  signJoin: (txJson: string, index: number) => Promise<string>
}

const SYNC_MS = 5000
const RESEND_MS = 15_000
const WATCH_MS = 10_000
const REQUEST_MS = 8_000
/** A reload takes less than this; a longer break means the player was away. */
const RELOAD_MS = 20_000
/** Browsers slow timers in background tabs to once a minute; a longer gap means this player was away. */
const AWAY_MS = 75_000
/** Failing to reach the network for this long also means away; a single failed request does not. */
const UNREACHABLE_MS = 30_000
/** Stop watching after the stakes have been gone for this many checks in a row (5 minutes). */
const GONE_CHECKS = 30

const storageKey = (roomId: string, address: string) => `lucky-covenant:${config.network}:${roomId}:${address}`

function loadRecord(roomId: string, address: string): PlayerRecord | null {
  const raw = localStorage.getItem(storageKey(roomId, address))
  return raw ? (JSON.parse(raw) as PlayerRecord) : null
}

/**
 * The address this browser signed a pot with in the room, if any. The game no longer needs the wallet after that, so
 * the player keeps this seat and must not be sent away, even if the wallet locks, disconnects or switches account.
 */
export function signedAddress(roomId: string, walletAddress: string | null): string | null {
  if (typeof window === 'undefined' || !config.deposit.covenant) return null
  const prefix = storageKey(roomId, '')
  const signed = Object.keys(localStorage)
    .filter((key) => key.startsWith(prefix) && JSON.parse(localStorage.getItem(key)!).terms)
    .map((key) => key.slice(prefix.length))
  return signed.find((a) => a === walletAddress) ?? signed[0] ?? null
}

function saveRecord(roomId: string, address: string, record: PlayerRecord): void {
  const key = storageKey(roomId, address)
  localStorage.setItem(key, JSON.stringify(record))
  // Losing the secret after signing could cost the stake, so prove it was stored.
  if (localStorage.getItem(key) === null) throw new Error('This browser cannot store your game secret')
}

interface Offer {
  seatPrice: number
  houseCutPercent: number
  maxPlayers: number
}

const agreementFor = (offer: Offer): Agreement => ({
  stake: String(Math.round(offer.seatPrice * 1e8)),
  houseBps: Math.round(offer.houseCutPercent * 100),
  seats: offer.maxPlayers,
})

/** Records the offer on screen, with a fresh secret. The first offer a player accepts for a room is the only one. */
export function acceptOffer(roomId: string, address: string, offer: Offer): PlayerRecord {
  const existing = loadRecord(roomId, address)
  if (existing) return existing
  const record = { secret: toHex(crypto.getRandomValues(new Uint8Array(SECRET_BYTES))), agreed: agreementFor(offer) }
  saveRecord(roomId, address, record)
  return record
}

function timeout(): AbortSignal {
  const controller = new AbortController()
  setTimeout(() => controller.abort(), REQUEST_MS)
  return controller.signal
}

// Remembered for this tab, so reloading the page does not count as leaving.
const presenceKey = (roomId: string) => `lucky-online:${roomId}`
function resumePresence(roomId: string): number {
  const last = JSON.parse(sessionStorage.getItem(presenceKey(roomId)) ?? 'null') as { since: number; seen: number } | null
  return last && Date.now() - last.seen < RELOAD_MS ? last.since : Date.now()
}
function savePresence(roomId: string, since: number | null): void {
  if (since === null) sessionStorage.removeItem(presenceKey(roomId))
  else sessionStorage.setItem(presenceKey(roomId), JSON.stringify({ since, seen: Date.now() }))
}

async function coinsAt(addresses: string[]): Promise<ChainCoin[]> {
  const response = await fetch(`${config.kaspaApi.baseUrl}/addresses/utxos`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ addresses }), cache: 'no-store', signal: timeout(),
  })
  if (!response.ok) throw new Error('The Kaspa network check is unavailable')
  const coins = (await response.json()) as Array<{
    address: string
    outpoint: { transactionId: string; index: number }
    utxoEntry: { amount: string; blockDaaScore: string }
  }>
  return coins.map(({ address, outpoint, utxoEntry }) => ({
    address, transactionId: outpoint.transactionId, index: outpoint.index ?? 0,
    amount: BigInt(utxoEntry.amount), blockDaaScore: Number(utxoEntry.blockDaaScore),
  }))
}

async function broadcast(body: ReturnType<typeof restTransaction>): Promise<void> {
  await fetch(`${config.kaspaApi.baseUrl}/transactions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: timeout() })
}

const independentDaaScore = () => readIndependentDaaScore(config.kaspaApi.baseUrl)

const messageOf = (err: unknown) => {
  const e = err as { message?: string; error?: string } | null
  return typeof err === 'string' ? err : e?.message || e?.error || 'Wallet request failed'
}

export function useCovenantSeat({ ws, roomId, address, room, seated, sendKaspa, signJoin }: Options) {
  const [state, setState] = useState<CovenantState | null>(null)
  const [phase, setPhase] = useState<SeatPhase>('waiting')
  const [error, setError] = useState<string | null>(null)
  const busy = useRef(false)
  const halted = useRef(false) // a wallet request failed or was declined; only the player restarts it
  const sent = useRef(new Map<string, number>())
  const enabled = config.deposit.covenant

  const [review, setReview] = useState<{ joinId: string; address: string; input: string; pot: string; index: number } | null>(null)
  const step = useCallback(async (current: CovenantState, approvedJoin?: string) => {
    if (!address || !room || !seated || busy.current) return
    busy.current = true
    const send = (event: string, key: string, payload: object) => {
      if (Date.now() - (sent.current.get(key) ?? 0) < RESEND_MS) return
      sent.current.set(key, Date.now())
      ws.send(event, { roomId, ...payload })
    }
    try {
      // Quick-match players land here already seated, so the first offer shown is the one they accepted.
      const record = acceptOffer(roomId, address, room)
      const action = nextAction(current, address, record)
      if (action.kind === 'fund') {
        if (halted.current) return
        const { stake, seats } = record.agreed!
        setPhase('wallet-coin')
        const coinTxid = await sendKaspa(address, Number(seatInput(BigInt(stake), seats)))
        saveRecord(roomId, address, { ...record, coinTxid })
        setPhase('coin-sent')
        ws.send(COVENANT_SYNC, { roomId })
      } else if (action.kind === 'commit') {
        setPhase('coin-sent')
        send(COVENANT_COMMIT, 'commit', { hashes: action.hashes })
      } else if (action.kind === 'sign') {
        if (record.signature && record.terms && sameTerms(record.terms, current.terms!)) {
          setPhase('signed')
          send(COVENANT_SIGNED, 'sign', { signatureScript: record.signature })
          return
        }
        if (halted.current) return
        if (!approvedJoin || approvedJoin !== current.joinId) {
          const { stake, seats } = record.agreed!
          setReview({ joinId: current.joinId!, address, input: seatInput(BigInt(stake), seats).toString(),
            pot: (BigInt(stake) * BigInt(seats)).toString(), index: current.seats.findIndex(s => s.address === address) })
          return
        }
        setReview(null)
        setPhase('checking-network')
        const refusal = rejectTerms(current, record, {
          address,
          network: config.network,
          daaScore: await independentDaaScore(),
        })
        if (refusal) throw new Error(`Your entry was not signed: ${refusal}.`)
        const terms = current.terms!
        const seat = current.seats.findIndex((s) => s.address === address)
        const join = joinTransaction(buildPot(terms), current.seats.map((s) => s.coin!), current.joinId!)
        setPhase('wallet-sign')
        const signatureScript = await signJoin(JSON.stringify(join), seat)
        saveRecord(roomId, address, { ...record, terms, signature: signatureScript, joinId: current.joinId! })
        send(COVENANT_SIGNED, 'sign', { signatureScript })
        setPhase('signed')
      } else if (action.kind === 'verify-pot') {
        // An outage here only delays the first number; the next sync tries again.
        const pot = buildPot(record.terms!)
        const checks = await Promise.all([coinsAt([pot.pots[0].address]), independentDaaScore()]).catch(() => null)
        if (!checks || !potIsFunded(pot, current.potTxid!, checks[0], checks[1])) return
        const verified = { ...record, potTxid: current.potTxid! }
        saveRecord(roomId, address, verified)
        const next = nextAction(current, address, verified)
        if (next.kind === 'open') send(COVENANT_OPEN, 'open', { number: next.number })
      } else if (action.kind === 'open') {
        send(COVENANT_OPEN, 'open', { number: action.number })
      } else if (action.kind === 'shoot') {
        send(COVENANT_SHOT, `shot-${action.round}`, { round: action.round, number: action.number })
      } else if (current.seats.some((s) => s.address === address && s.signed)) {
        setPhase('signed')
      }
    } catch (err) {
      halted.current = true
      setError(messageOf(err))
    } finally {
      busy.current = false
    }
  }, [address, room, roomId, seated, sendKaspa, signJoin, ws.send])

  const stepRef = useRef(step)
  stepRef.current = step

  useEffect(() => {
    if (!enabled || !ws.connected) return
    sent.current.clear() // messages may have been lost with the old connection
    const unsubscribeState = ws.subscribe(COVENANT_STATE, (next: CovenantState) => {
      if (next.roomId !== roomId) return
      setState(next)
      void stepRef.current(next)
    })
    const unsubscribeError = ws.subscribe(COVENANT_ERROR, (payload: { roomId: string; message: string }) => {
      if (payload.roomId !== roomId) return
      halted.current = true
      setError(payload.message)
    })
    const sync = () => ws.send(COVENANT_SYNC, { roomId })
    sync()
    const timer = setInterval(sync, SYNC_MS)
    return () => {
      unsubscribeState()
      unsubscribeError()
      clearInterval(timer)
    }
  }, [enabled, ws.connected, ws.send, ws.subscribe, roomId, address, seated])

  // Recheck only during the short interval before our opening. Keep the normal heartbeat for idle rooms.
  const awaitingDepth = state?.stage === 'playing' && !!address &&
    state.seats.some(s => s.address === address && !state.open.openings[s.index])
  useEffect(() => {
    if (!enabled || !ws.connected || !seated || !awaitingDepth) return
    const timer = setInterval(() => ws.send(COVENANT_SYNC, { roomId }), 1200)
    return () => clearInterval(timer)
  }, [enabled, ws.connected, ws.send, roomId, seated, awaitingDepth])

  // Watch the pot through the public API, not the game server. If a player is reported missing although they were
  // here, or the server stops, the browser sends the transaction itself. Nothing the server says ends the watch.
  const latest = useRef(state)
  latest.current = state
  const onlineAt = useRef<number | null>(null)
  useEffect(() => {
    onlineAt.current = resumePresence(roomId)
    const offline = () => {
      onlineAt.current = null
      savePresence(roomId, null)
    }
    const online = () => (onlineAt.current ??= Date.now())
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
    }
  }, [roomId])
  useEffect(() => {
    if (!enabled || !address) return
    let decidedSince: number | null = null
    let lastTick = Date.now()
    let lastReached: number | null = null
    let gone = 0
    let checking = false
    let seen: OpenNumbers = { openings: [], house: [], shots: [] }
    const watch = async () => {
      if (Date.now() - lastTick > AWAY_MS) onlineAt.current = Date.now() // the page was asleep
      lastTick = Date.now()
      const record = loadRecord(roomId, address)
      const joinId = record?.potTxid ?? record?.joinId
      if (checking || !record?.terms || !joinId || gone >= GONE_CHECKS) return
      checking = true
      lastReached ??= Date.now()
      try {
        const pot = buildPot(record.terms)
        const [coins, daaScore] = await Promise.all([coinsAt(watchedAddresses(pot)), independentDaaScore()])
        lastReached = Date.now()
        if (navigator.onLine) onlineAt.current ??= Date.now()
        savePresence(roomId, onlineAt.current)
        // Before the pot is seen funded, finding nothing only means the others are still signing.
        gone = !record.potTxid || findStakes(pot, joinId, coins) ? 0 : gone + 1
        if (latest.current) seen = keepNumbers(record.terms, seen, latest.current.open)
        if (deathRound(seen) !== null) decidedSince ??= daaScore
        const onlineSince = onlineAt.current === null ? null : daaScore - Math.floor((Date.now() - onlineAt.current) / 100)
        const seat = record.terms.payoutAddresses.indexOf(address)
        const move = stepIn({ pot, joinId, secret: record.secret, seat, open: seen }, coins, { daaScore, onlineSince, decidedSince })
        if (move) await broadcast(restTransaction(move.coin, move.spend))
      } catch {
        if (Date.now() - lastReached > UNREACHABLE_MS) {
          onlineAt.current = null
          savePresence(roomId, null)
        }
      } finally {
        checking = false
      }
    }
    void watch()
    const timer = setInterval(() => void watch(), WATCH_MS)
    return () => clearInterval(timer)
  }, [enabled, address, roomId])

  // The browser takes this player's shots, so closing it mid-game can cost the stake.
  const atRisk = enabled && seated && state !== null && (state.stage === 'playing' || phase === 'signed') && state.stage !== 'closed'
  useEffect(() => {
    if (!atRisk) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [atRisk])

  const retry = useCallback(() => {
    halted.current = false
    sent.current.clear()
    setError(null)
    setPhase('waiting')
    ws.send(COVENANT_SYNC, { roomId })
  }, [ws.send, roomId])

  const pending = review && review.address === address && state?.stage === 'signing' &&
    state.joinId === review.joinId && state.roomId === roomId && !error ? review : null
  const continueToWallet = () => {
    if (pending && state && ws.connected) void step(state, pending.joinId)
  }
  return { state, phase, error, retry, review: pending, continueToWallet }
}
