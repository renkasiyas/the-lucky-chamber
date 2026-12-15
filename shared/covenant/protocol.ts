// ABOUTME: The covenant game as players see it: one public state object, and the rules a player's client
// ABOUTME: follows before it funds, signs, or opens part of its secret.

import {
  ROUNDS, buildPot, commitOf, deathRound, shardHashes, shardMatches, shardOf, shooterSeat,
  type OpenShards, type Pot, type PotTerms,
} from './pot.ts'
import { seatInput, settleFee } from './amounts.ts'

export const COVENANT_STATE = 'covenant:state' // server -> client: CovenantState
export const COVENANT_SYNC = 'covenant:sync' // client -> server: { roomId }
export const COVENANT_COMMIT = 'covenant:commit' // client -> server: { roomId, hashes }
export const COVENANT_SIGNED = 'covenant:signed' // client -> server: { roomId, signatureScript }
export const COVENANT_REVEAL = 'covenant:reveal' // client -> server: { roomId, round, shard }
export const COVENANT_RELEASE = 'covenant:release' // client -> server: { roomId, secret }
export const COVENANT_ERROR = 'covenant:error' // server -> client: { roomId, message }

export type Stage =
  | 'committing' // players fund an exact coin and publish their commitments
  | 'signing' // terms are fixed; players sign the join
  | 'playing' // the pot is funded
  | 'closed' // the pot was spent, or the game was called off before funding

export interface Outpoint {
  transactionId: string
  index: number
}

export interface CovenantState {
  roomId: string
  stage: Stage
  serverHashes: string[]
  seats: Array<{
    index: number
    address: string
    hashes: string[] | null
    coin: Outpoint | null
    signed: boolean
  }>
  seatInput: string
  terms: PotTerms | null
  joinId: string | null
  potTxid: string | null
  open: OpenShards
  /** rounds whose trigger has been pulled (or timed out): the shooter opens round k once fired >= k */
  fired: number
  /** set when a player stopped revealing and the forfeit deadline has passed */
  releaseRequested: boolean
  /** seats the current round is waiting for */
  waitingFor: number[]
  result: { kind: 'resolve' | 'forfeit' | 'refund' | 'cancelled'; txid: string | null } | null
}

// ── join transaction ─────────────────────────────────────────────────────────

export function joinTransaction(pot: Pot, coins: Outpoint[], id: string) {
  const amount = seatInput(BigInt(pot.terms.stake), pot.seats).toString()
  return {
    id,
    version: 0,
    inputs: coins.map((coin, seat) => ({
      transactionId: coin.transactionId,
      index: coin.index,
      sequence: '0',
      sigOpCount: 1,
      signatureScript: '',
      utxo: {
        address: pot.terms.payoutAddresses[seat],
        amount,
        scriptPublicKey: `0000${pot.payoutScripts[seat]}`,
        blockDaaScore: '0',
        isCoinbase: false,
      },
    })),
    outputs: [{ value: pot.amount.toString(), scriptPublicKey: `0000${pot.scriptHex}` }],
    subnetworkId: '00'.repeat(20),
    lockTime: '0',
    gas: '0',
    mass: '0',
    payload: '',
  }
}

// ── player rules ─────────────────────────────────────────────────────────────

export interface Agreement {
  stake: string
  houseBps: number
  seats: number
}

/** Kept by the player's browser for one room, written before the matching message is sent. */
export interface PlayerRecord {
  secret: string
  /** the offer the player accepted when they entered; later server data cannot change it */
  agreed?: Agreement
  /** set once an independent source showed the signed pot funded on chain */
  potVerified?: boolean
  coinTxid?: string
  terms?: PotTerms
  signedAt?: number
  /** kept so a lost message is resent instead of asking the wallet again */
  signature?: string
}

/** The shortest and longest waits (in DAA score, 10 per second) a player accepts. */
const MIN_FORFEIT_WAIT = 3_000
const MAX_REFUND_WAIT = 144_000

export interface Expected {
  address: string
  network: string
  daaScore: number
}

/** DAA score a funded pot must have on top of it before a player opens anything (10 seconds). */
const MIN_POT_DEPTH = 100

/**
 * Is the signed pot really on chain? Until it is, a dishonest server could collect shards, work out the
 * result, and fund the pot only when it likes the answer. `coins` must not come from the game server.
 */
export function potIsFunded(pot: Pot, coins: Array<{ amount: bigint; blockDaaScore: number }>, daaScore: number): boolean {
  return coins.some((c) => c.amount === pot.amount && daaScore - c.blockDaaScore >= MIN_POT_DEPTH)
}

/** May this player release their whole secret yet? Only once the first forfeit deadline has really passed. */
export function releaseIsDue(terms: PotTerms, daaScore: number): boolean {
  return daaScore >= terms.forfeitDaa[terms.forfeitDaa.length - 1]
}

/** Returns why these terms must not be signed, or null when they are exactly what the player agreed to. */
export function rejectTerms(state: CovenantState, record: PlayerRecord, expected: Expected): string | null {
  const terms = state.terms
  const agreed = record.agreed
  if (!terms) return 'the pot terms are missing'
  if (!agreed) return 'this browser has no record of the offer you accepted'
  if (record.terms && !sameTerms(record.terms, terms)) return 'the pot changed after you signed it'
  const n = terms.commits.length
  const mine = state.seats.findIndex((s) => s.address === expected.address)
  if (n !== agreed.seats || state.seats.length !== n) return 'the number of players changed'
  if (mine < 0 || terms.payoutAddresses[mine] !== expected.address) return 'the pot does not pay your address'
  if (terms.commits[mine] !== commitOf(shardHashes(record.secret))) return 'the pot does not use your commitment'
  if (new Set(terms.commits).size !== n) return 'two players share a commitment'
  for (let i = 0; i < n; i++) {
    const seat = state.seats[i]
    if (seat.index !== i || terms.payoutAddresses[i] !== seat.address) return 'the seats do not match the pot'
    if (!seat.hashes || commitOf(seat.hashes) !== terms.commits[i]) return 'a commitment does not match its seat'
  }
  if (commitOf(state.serverHashes) !== terms.serverCommit) return 'the house commitment does not match'
  if (terms.network !== expected.network) return 'the pot is on another network'
  if (BigInt(terms.stake) !== BigInt(agreed.stake)) return 'the entry amount changed'
  if (terms.houseBps !== agreed.houseBps) return 'the house cut changed'
  if (BigInt(terms.fee) !== settleFee(n)) return 'the network fee changed'
  if (terms.forfeitDaa.length !== n - 1) return 'the deadlines are incomplete'
  const ordered = [...terms.forfeitDaa].reverse()
  if (!ordered.every((d, i) => Number.isSafeInteger(d) && (i === 0 || d > ordered[i - 1]))) return 'the deadlines are out of order'
  if (ordered[0] - expected.daaScore < MIN_FORFEIT_WAIT) return 'the deadlines are too short'
  if (!Number.isSafeInteger(terms.refundDaa) || terms.refundDaa <= ordered[n - 2]) return 'the refund deadline is too early'
  if (terms.refundDaa - expected.daaScore > MAX_REFUND_WAIT) return 'the refund deadline is too far away'
  return null
}

export const sameTerms = (a: PotTerms, b: PotTerms) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const canonical = (t: PotTerms) => [
  t.network, t.stake, t.fee, t.houseBps, t.serverCommit, t.commits, t.payoutAddresses, t.houseAddress, t.forfeitDaa, t.refundDaa,
]

export type PlayerAction =
  | { kind: 'wait' }
  | { kind: 'fund' }
  | { kind: 'commit'; hashes: string[] }
  | { kind: 'sign' }
  | { kind: 'verify-pot' }
  | { kind: 'reveal'; round: number; shard: string }
  | { kind: 'release'; secret: string }

/** Time after signing before a player gives up the rest of their secret to close a stalled game. */
const RELEASE_AFTER_MS = 5 * 60_000

/** What the player's client should do next. Pure, so reconnecting or reloading simply asks again. */
export function nextAction(state: CovenantState, address: string, record: PlayerRecord | null, now: number): PlayerAction {
  const wait: PlayerAction = { kind: 'wait' }
  const me = state.seats.find((s) => s.address === address)
  if (!me || state.stage === 'closed') return wait
  if (state.stage === 'committing') {
    if (!record || !record.coinTxid) return { kind: 'fund' }
    return me.hashes ? wait : { kind: 'commit', hashes: shardHashes(record.secret) }
  }
  if (!record) return wait
  if (state.stage === 'signing') return me.signed ? wait : { kind: 'sign' }

  // Only ever open a secret for the exact pot this browser checked and signed.
  if (!state.terms || !record.terms || !sameTerms(state.terms, record.terms) || !state.potTxid) return wait
  if (!record.potVerified) return { kind: 'verify-pot' }
  const mySeat = me.index
  const pot = buildPot(record.terms)
  for (let round = 1; round <= ROUNDS; round++) {
    if (state.open.seats[mySeat][round - 1]) {
      const complete = state.open.server[round - 1] && state.open.seats.every((s) => s[round - 1])
      if (!complete) break
      if (deathRound(pot, upTo(state.open, round)) !== null) return wait
      continue
    }
    const shooter = shooterSeat(pot.seats, round)
    const server = state.open.server[round - 1]
    if (!server || !shardMatches(state.serverHashes, round, server)) break
    const shooterShard = state.open.seats[shooter][round - 1]
    const ready =
      shooter === mySeat
        ? state.fired >= round
        : !!shooterShard && shardMatches(state.seats[shooter].hashes ?? [], round, shooterShard)
    if (ready) return { kind: 'reveal', round, shard: shardOf(record.secret, round) }
    break
  }
  if (state.releaseRequested && record.signedAt !== undefined && now - record.signedAt >= RELEASE_AFTER_MS) {
    return { kind: 'release', secret: record.secret }
  }
  return wait
}

export function upTo(open: OpenShards, round: number): OpenShards {
  return { server: open.server.slice(0, round), seats: open.seats.map((s) => s.slice(0, round)) }
}
