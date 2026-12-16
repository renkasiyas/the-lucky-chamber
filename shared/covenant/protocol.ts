// ABOUTME: The covenant game as players see it: one public state object, and the rules a player's client
// ABOUTME: follows before it funds, signs, opens a number, or steps in on chain.

import {
  ANSWER_WINDOW, DRAWS, allOpened, answerSpend, deathRound, hashesOf, matches, numberOf, payoutSpend, refundSpend, resolveSpend, roundFires, shooterSeat,
  type OpenNumbers, type Place, type Pot, type PotTerms, type Spend,
} from './pot.ts'
import { SETTLE_FEE, STEP_FEE, seatInput } from './amounts.ts'

export const COVENANT_STATE = 'covenant:state' // server -> client: CovenantState
export const COVENANT_SYNC = 'covenant:sync' // client -> server: { roomId }
export const COVENANT_COMMIT = 'covenant:commit' // client -> server: { roomId, hashes }
export const COVENANT_SIGNED = 'covenant:signed' // client -> server: { roomId, signatureScript }
export const COVENANT_OPEN = 'covenant:open' // client -> server: { roomId, number }
export const COVENANT_SHOT = 'covenant:shot' // client -> server: { roomId, round, number }
export const COVENANT_ERROR = 'covenant:error' // server -> client: { roomId, message }

export type Stage =
  | 'committing' // players fund an exact coin and publish the hashes of their numbers
  | 'signing' // terms are fixed; players sign the join
  | 'playing' // the pot is funded
  | 'closed' // the pot was spent, or the game was called off before funding

export interface Outpoint {
  transactionId: string
  index: number
}

export type ResultKind =
  | 'resolve' // a shot decided it
  | 'missed' // a shooter was not there
  | 'calledOff' // someone left before the first shot
  | 'refund' // the deadline passed
  | 'cancelled' // never funded

export interface CovenantState {
  roomId: string
  stage: Stage
  serverHashes: string[]
  seats: Array<{ index: number; address: string; hashes: string[] | null; coin: Outpoint | null; signed: boolean }>
  seatInput: string
  terms: PotTerms | null
  joinId: string | null
  potTxid: string | null
  open: OpenNumbers
  /** rounds whose trigger has been pulled, by the player or by the clock */
  fired: number
  /** the round whose shooter was reported missing, until they answer on chain */
  missed: number | null
  result: { kind: ResultKind; txid: string | null } | null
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
    outputs: [{ value: pot.amount.toString(), scriptPublicKey: `0000${pot.pots[0].scriptHex}` }],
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
  coinTxid?: string
  terms?: PotTerms
  /** kept so a lost message is resent instead of asking the wallet again */
  signature?: string
  /** the transaction that will fund the signed pot; lets this browser watch it even if the server stops right after */
  joinId?: string
  /** the join transaction, once an independent source showed it holding the stakes in the signed pot */
  potTxid?: string
}

/** The shortest and longest waits for a full refund (in DAA score, 10 per second) a player accepts. */
const MIN_REFUND_WAIT = 12_000
const MAX_REFUND_WAIT = 144_000
/** DAA score a funded pot must have on top of it before a player opens anything (10 seconds). */
const MIN_POT_DEPTH = 100

/** A coin as reported by an independent network source, never by the game server. */
export interface ChainCoin extends Outpoint {
  address: string
  amount: bigint
  blockDaaScore: number
}

/**
 * Is the signed pot really on chain? Until it is, a dishonest server could collect numbers, work out the
 * result, and fund the pot only when it likes the answer.
 */
export const potIsFunded = (pot: Pot, joinId: string, coins: ChainCoin[], daaScore: number): boolean =>
  coins.some((c) => c.transactionId === joinId && c.index === 0 && c.address === pot.pots[0].address && c.amount === pot.amount && daaScore - c.blockDaaScore >= MIN_POT_DEPTH)

/**
 * Finds the stakes among coins at the game's addresses. Anyone can send coins to these addresses, so a coin
 * counts only with an amount the game can really hold there, and nothing else counts while the original pot is unspent.
 * Faking a later one costs the sender a whole pot, which then pays the players.
 */
export function findStakes<C extends ChainCoin>(pot: Pot, joinId: string, coins: C[]): { place: Place; coin: C } | null {
  const step = BigInt(pot.terms.stepFee)
  const at = (address: string, steps: number[]) => coins.find((c) => c.address === address && steps.some((n) => c.amount === pot.amount - BigInt(n) * step))
  const start = coins.find((c) => c.transactionId === joinId && c.index === 0 && c.address === pot.pots[0].address)
  if (start) return { place: { at: 'pot', answered: 0 }, coin: start }
  for (let round = 1; round <= DRAWS; round++) {
    const coin = at(pot.missed[round - 1].address, Array.from({ length: round }, (_, i) => 2 * i + 1))
    if (coin) return { place: { at: 'missed', round }, coin }
  }
  for (let round = 1; round <= DRAWS; round++) {
    const coin = at(pot.pots[round].address, Array.from({ length: round }, (_, i) => 2 * i + 2))
    if (coin) return { place: { at: 'pot', answered: round }, coin }
  }
  return null
}

/** Returns why these terms must not be signed, or null when they are exactly what the player agreed to. */
export function rejectTerms(
  state: CovenantState,
  record: PlayerRecord,
  expected: { address: string; network: string; daaScore: number }
): string | null {
  const { terms } = state
  const { agreed } = record
  if (!terms) return 'the pot terms are missing'
  if (!agreed) return 'this browser has no record of the offer you accepted'
  if (record.terms && !sameTerms(record.terms, terms)) return 'the pot changed after you signed it'
  const n = terms.seatHashes.length
  const mine = state.seats.findIndex((s) => s.address === expected.address)
  if (n !== agreed.seats || state.seats.length !== n) return 'the number of players changed'
  if (mine < 0 || terms.payoutAddresses[mine] !== expected.address) return 'the pot does not pay your address'
  if (terms.seatHashes[mine].join() !== hashesOf(record.secret).join()) return 'the pot does not use your numbers'
  if (new Set(terms.seatHashes.map((h) => h[0])).size !== n) return 'two players share a number'
  if (state.seats.some((s, i) => s.index !== i || s.address !== terms.payoutAddresses[i])) return 'the seats do not match the pot'
  if (terms.network !== expected.network) return 'the pot is on another network'
  if (BigInt(terms.stake) !== BigInt(agreed.stake)) return 'the entry amount changed'
  if (terms.houseBps !== agreed.houseBps) return 'the house cut changed'
  if (BigInt(terms.settleFee) !== SETTLE_FEE || BigInt(terms.stepFee) !== STEP_FEE) return 'the network fee changed'
  const wait = terms.refundDaa - expected.daaScore
  if (!Number.isSafeInteger(terms.refundDaa) || wait < MIN_REFUND_WAIT) return 'the refund deadline is too early'
  if (wait > MAX_REFUND_WAIT) return 'the refund deadline is too far away'
  return null
}

export const sameTerms = (a: PotTerms, b: PotTerms) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const canonical = (t: PotTerms) => [
  t.network, t.stake, t.settleFee, t.stepFee, t.houseBps, t.serverHashes, t.seatHashes, t.payoutAddresses, t.houseAddress, t.refundDaa,
]

export type PlayerAction =
  | { kind: 'wait' }
  | { kind: 'fund' }
  | { kind: 'commit'; hashes: string[] }
  | { kind: 'sign' }
  | { kind: 'verify-pot' }
  | { kind: 'open'; number: string }
  | { kind: 'shoot'; round: number; number: string }

/** What the player's client should do next. Pure, so reconnecting or reloading simply asks again. */
export function nextAction(state: CovenantState, address: string, record: PlayerRecord | null): PlayerAction {
  const wait: PlayerAction = { kind: 'wait' }
  const me = state.seats.find((s) => s.address === address)
  if (!me || state.stage === 'closed') return wait
  if (state.stage === 'committing') {
    if (!record || !record.coinTxid) return { kind: 'fund' }
    return me.hashes ? wait : { kind: 'commit', hashes: hashesOf(record.secret) }
  }
  if (!record) return wait
  if (state.stage === 'signing') return me.signed ? wait : { kind: 'sign' }

  // Only ever open a number for the exact pot this browser checked and signed.
  const { terms } = record
  if (!terms || !state.terms || !sameTerms(state.terms, terms) || !state.potTxid) return wait
  if (record.potTxid !== state.potTxid) return { kind: 'verify-pot' }
  if (!state.open.openings[me.index]) return { kind: 'open', number: numberOf(record.secret, 0) }
  if (!allOpened(state.open) || !state.open.openings.every((e, i) => matches(terms.seatHashes[i][0], e))) return wait
  const round = state.open.house.length
  const mine = round >= 1 && round <= DRAWS && shooterSeat(state.seats.length, round) === me.index
  const due = mine && state.fired >= round && !state.open.shots[round - 1] && state.missed !== round
  // The house goes first, so it can never react to a player's number. Every earlier shot must be shown to have
  // clicked: opening a number out of turn would let the server work out the result early.
  const proven = numbersHold(terms, state.open, round - 1) && matches(terms.serverHashes[round], state.open.house[round - 1])
  if (due && proven) return { kind: 'shoot', round, number: numberOf(record.secret, round) }
  return wait
}

/** Are the first `rounds` rounds open, true to their hashes, and all clicks? */
function numbersHold(terms: PotTerms, open: OpenNumbers, rounds: number): boolean {
  const n = terms.seatHashes.length
  for (let k = 1; k <= rounds; k++) {
    const [house, shot] = [open.house[k - 1], open.shots[k - 1]]
    if (!matches(terms.serverHashes[k], house) || !matches(terms.seatHashes[shooterSeat(n, k)][k], shot)) return false
    if (roundFires(k, house, shot, open.openings as string[])) return false
  }
  return true
}

/** Adds numbers that match the pot's hashes to the ones already seen, so the server cannot take one back. */
export function keepNumbers(terms: PotTerms, seen: OpenNumbers, next: OpenNumbers): OpenNumbers {
  const n = terms.seatHashes.length
  const keep = (hash: string, old: string | null | undefined, now: unknown) => old ?? (matches(hash, now) ? now : undefined)
  const rounds = Array.from({ length: DRAWS }, (_, i) => i + 1)
  return {
    openings: terms.seatHashes.map((h, i) => keep(h[0], seen.openings[i], next.openings[i]) ?? null),
    house: rounds.map((k) => keep(terms.serverHashes[k], seen.house[k - 1], next.house[k - 1]) as string),
    shots: rounds.map((k) => keep(terms.seatHashes[shooterSeat(n, k)][k], seen.shots[k - 1], next.shots[k - 1]) as string),
  }
}

/** Extra time the server gets to act before a player's browser does it instead (one minute). */
const SERVER_HEAD_START = 600

/** Every address this player's browser watches during a game. */
export const watchedAddresses = (pot: Pot) => [...pot.pots, ...pot.missed].map((s) => s.address)

/**
 * What a player's browser should send to the chain itself, without the server's help: answer a false report, or
 * finish a game the server left open. `onlineSince` is the DAA score since which this browser has been online
 * without a break; a shooter who really was away has lost and does not answer. `decidedSince` is when this browser
 * first saw the last number of a decided game.
 */
export function stepIn(
  game: { pot: Pot; joinId: string; secret: string; seat: number; open: OpenNumbers },
  coins: ChainCoin[],
  clock: { daaScore: number; onlineSince: number | null; decidedSince: number | null }
): { coin: ChainCoin; spend: Spend } | null {
  const { pot, seat } = game
  const found = findStakes(pot, game.joinId, coins)
  if (!found) return null
  const { place, coin } = found
  if (place.at === 'missed') {
    // This shot was already taken, so the report is false. Anyone who saw it can prove that.
    const taken = game.open.shots[place.round - 1]
    if (matches(pot.terms.seatHashes[shooterSeat(pot.seats, place.round)][place.round], taken)) {
      return { coin, spend: answerSpend(pot, place.round, coin.amount, taken) }
    }
    if (shooterSeat(pot.seats, place.round) === seat) {
      const wasOnline = clock.onlineSince !== null && clock.onlineSince <= coin.blockDaaScore
      return wasOnline ? { coin, spend: answerSpend(pot, place.round, coin.amount, numberOf(game.secret, place.round)) } : null
    }
    const due = clock.daaScore - coin.blockDaaScore > ANSWER_WINDOW + SERVER_HEAD_START
    return due ? { coin, spend: payoutSpend(pot, place.round, coin.amount) } : null
  }
  if (deathRound(game.open) !== null) {
    const due = clock.decidedSince !== null && clock.daaScore - clock.decidedSince > 3 * SERVER_HEAD_START
    return due ? { coin, spend: resolveSpend(pot, place, coin.amount, game.open) } : null
  }
  const due = clock.daaScore > pot.terms.refundDaa + SERVER_HEAD_START
  return due ? { coin, spend: refundSpend(pot, place.answered, coin.amount) } : null
}

/** The transaction in the format of the public Kaspa REST API. */
export function restTransaction(coin: Outpoint, spend: Spend) {
  return {
    transaction: {
      version: 0,
      inputs: [{
        previousOutpoint: { transactionId: coin.transactionId, index: coin.index },
        signatureScript: spend.signatureScriptHex,
        sequence: Number(spend.sequence),
        sigOpCount: 1,
      }],
      outputs: spend.outputs.map((o) => ({ amount: Number(o.value), scriptPublicKey: { version: 0, scriptPublicKey: o.scriptHex } })),
      lockTime: Number(spend.lockTime),
      subnetworkId: '00'.repeat(20),
    },
    allowOrphan: false,
  }
}
