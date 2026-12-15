// ABOUTME: Plays the covenant side of a seat: prepares the entry coin, checks the pot before signing, and opens
// ABOUTME: this player's shards round by round. The secret stays in this browser until each shard is due.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  COVENANT_COMMIT, COVENANT_ERROR, COVENANT_RELEASE, COVENANT_REVEAL, COVENANT_SIGNED, COVENANT_STATE, COVENANT_SYNC,
  joinTransaction, nextAction, rejectTerms, sameTerms, type CovenantState, type PlayerRecord,
} from '../../shared/covenant/protocol'
import { SECRET_BYTES, buildPot } from '../../shared/covenant/pot'
import { toHex } from '../../shared/covenant/bytes'
import config from '../lib/config'

export type SeatPhase = 'waiting' | 'wallet-coin' | 'coin-sent' | 'wallet-sign' | 'signed'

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
  room: { seatPrice: number; houseCutPercent: number; maxPlayers: number } | null
  seated: boolean
  sendKaspa: (to: string, sompi: number) => Promise<string>
  signJoin: (txJson: string, index: number) => Promise<string>
}

const SYNC_MS = 5000
const RESEND_MS = 15_000

const storageKey = (roomId: string, address: string) => `lucky-covenant:${config.network}:${roomId}:${address}`

function loadRecord(roomId: string, address: string): PlayerRecord | null {
  const raw = localStorage.getItem(storageKey(roomId, address))
  return raw ? (JSON.parse(raw) as PlayerRecord) : null
}

function saveRecord(roomId: string, address: string, record: PlayerRecord): void {
  const key = storageKey(roomId, address)
  localStorage.setItem(key, JSON.stringify(record))
  // Losing the secret after signing could cost the stake, so prove it was stored.
  if (localStorage.getItem(key) === null) throw new Error('This browser cannot store your game secret')
}

async function independentDaaScore(): Promise<number> {
  const response = await fetch(`${config.kaspaApi.baseUrl}/info/blockdag`, { cache: 'no-store' }).catch(() => null)
  const score = response?.ok ? Number((await response.json()).virtualDaaScore) : NaN
  if (!Number.isSafeInteger(score) || score <= 0) {
    throw new Error('Could not check the pot deadlines with the Kaspa network. Nothing was signed. Try again.')
  }
  return score
}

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

  const step = useCallback(async (current: CovenantState) => {
    if (!address || !room || !seated || busy.current) return
    busy.current = true
    const send = (event: string, key: string, payload: object) => {
      if (Date.now() - (sent.current.get(key) ?? 0) < RESEND_MS) return
      sent.current.set(key, Date.now())
      ws.send(event, { roomId, ...payload })
    }
    try {
      const record = loadRecord(roomId, address)
      const action = nextAction(current, address, record, Date.now())
      if (action.kind === 'fund') {
        if (halted.current) return
        const fresh: PlayerRecord = record ?? { secret: toHex(crypto.getRandomValues(new Uint8Array(SECRET_BYTES))) }
        saveRecord(roomId, address, fresh)
        setPhase('wallet-coin')
        const coinTxid = await sendKaspa(address, Number(current.seatInput))
        saveRecord(roomId, address, { ...fresh, coinTxid })
        setPhase('coin-sent')
      } else if (action.kind === 'commit') {
        setPhase('coin-sent')
        send(COVENANT_COMMIT, 'commit', { hashes: action.hashes })
      } else if (action.kind === 'sign' && record) {
        if (record.signature && record.terms && sameTerms(record.terms, current.terms!)) {
          setPhase('signed')
          send(COVENANT_SIGNED, 'sign', { signatureScript: record.signature })
          return
        }
        if (halted.current) return
        setPhase('wallet-sign')
        const refusal = rejectTerms(current, record, {
          address,
          network: config.network,
          stake: BigInt(Math.round(room.seatPrice * 1e8)),
          houseBps: Math.round(room.houseCutPercent * 100),
          seats: room.maxPlayers,
          daaScore: await independentDaaScore(),
        })
        if (refusal) throw new Error(`Your entry was not signed: ${refusal}.`)
        const terms = current.terms!
        const seat = current.seats.findIndex((s) => s.address === address)
        const join = joinTransaction(buildPot(terms), current.seats.map((s) => s.coin!), current.joinId!)
        const signatureScript = await signJoin(JSON.stringify(join), seat)
        saveRecord(roomId, address, { ...record, terms, signedAt: Date.now(), signature: signatureScript })
        send(COVENANT_SIGNED, 'sign', { signatureScript })
        setPhase('signed')
      } else if (action.kind === 'reveal') {
        send(COVENANT_REVEAL, `reveal-${action.round}`, { round: action.round, shard: action.shard })
      } else if (action.kind === 'release') {
        send(COVENANT_RELEASE, 'release', { secret: action.secret })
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

  // The browser opens this player's numbers, so closing it mid-game can cost the stake.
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

  return { state, phase, error, retry }
}
