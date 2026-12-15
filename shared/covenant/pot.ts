// ABOUTME: Builds and spends Lucky Chamber pots from public terms. The server and every player's browser run
// ABOUTME: this same code, so a player derives the pot script instead of trusting the server's copy of it.

import { blake2b256, concat, fromHex, isHex, sha256, toHex } from './bytes.ts'
import { survivorAmount } from './amounts.ts'
import { scriptFromAddress, addressFromP2sh } from './address.ts'
import { ANSWER_WINDOW, TEMPLATES, type ScriptTemplate } from './templates.generated.ts'

export { ANSWER_WINDOW }
export const ROUNDS = 6
/** Shots that are drawn. If all five click, the sixth player is dead without a draw. */
export const DRAWS = 5
export const SHARD_BYTES = 32
export const SECRET_BYTES = ROUNDS * SHARD_BYTES

/** Everything that defines a pot. Amounts are decimal sompi strings so the object survives JSON. */
export interface PotTerms {
  network: string
  stake: string
  settleFee: string
  stepFee: string
  houseBps: number
  serverHashes: string[]
  seatHashes: string[][]
  payoutAddresses: string[]
  houseAddress: string
  refundDaa: number
}

export interface Script {
  redeem: Uint8Array
  scriptHex: string
  address: string
}

export interface Pot {
  terms: PotTerms
  seats: number
  amount: bigint
  survivorAmount: bigint
  /** pots[answered]: where the stakes are after the shooter of round `answered` answered a report (0: none) */
  pots: Script[]
  /** missed[round - 1]: where the stakes go when that round's shooter is reported missing */
  missed: Script[]
  payoutScripts: string[]
  houseScript: string
}

/** Where the stakes are right now. */
export type Place = { at: 'pot'; answered: number } | { at: 'missed'; round: number }

export interface Output {
  scriptHex: string
  value: bigint
}

export interface Spend {
  entry: string
  signatureScriptHex: string
  outputs: Output[]
  lockTime: bigint
  sequence: bigint
}

/** Numbers opened so far: each player's opening number, the house's draws and the shooters' draws, by round. */
export interface OpenNumbers {
  openings: Array<string | null>
  house: string[]
  shots: string[]
}

// ── secrets ──────────────────────────────────────────────────────────────────

/** Number 0 is opened before the first shot (the house's calls a game off); number k belongs to round k. */
export function numberOf(secretHex: string, index: number): string {
  return secretHex.slice(index * SHARD_BYTES * 2, (index + 1) * SHARD_BYTES * 2)
}

export function hashesOf(secretHex: string): string[] {
  if (!isHex(secretHex, SECRET_BYTES)) throw new Error('a secret is 192 bytes of lowercase hex')
  return Array.from({ length: ROUNDS }, (_, i) => toHex(sha256(fromHex(numberOf(secretHex, i)))))
}

export function isHashList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === ROUNDS && value.every((h) => isHex(h, 32))
}

export function matches(hash: string, number: unknown): number is string {
  return isHex(number, SHARD_BYTES) && toHex(sha256(fromHex(number))) === hash
}

/** Do the published hashes equal the ones the pot script was built from? */
export const hashesMatchTerms = (terms: PotTerms, server: string[], seats: Array<string[] | null>): boolean =>
  server.join() === terms.serverHashes.join() && seats.every((h, i) => h?.join() === terms.seatHashes[i]?.join())

// ── scripts ──────────────────────────────────────────────────────────────────

function pushData(data: Uint8Array): Uint8Array {
  const n = data.length
  if (n === 0 || (n === 1 && data[0] <= 16)) throw new Error('unexpected short push')
  if (n <= 75) return concat(Uint8Array.of(n), data)
  if (n <= 0xff) return concat(Uint8Array.of(0x4c, n), data)
  if (n <= 0xffff) return concat(Uint8Array.of(0x4d, n & 0xff, n >> 8), data)
  throw new Error('push too large')
}

function pushInt(value: bigint): Uint8Array {
  if (value < 0n) throw new Error('negative script integer')
  if (value === 0n) return Uint8Array.of(0)
  if (value <= 16n) return Uint8Array.of(0x50 + Number(value))
  const bytes: number[] = []
  for (let v = value; v > 0n; v >>= 8n) bytes.push(Number(v & 0xffn))
  if (bytes[bytes.length - 1] & 0x80) bytes.push(0)
  return pushData(Uint8Array.from(bytes))
}

const versioned = (scriptHex: string) => pushData(fromHex(`0000${scriptHex}`))

export const shooterSeat = (seats: number, round: number) => (round - 1) % seats

export function buildPot(terms: PotTerms): Pot {
  const n = terms.seatHashes.length
  const templates = TEMPLATES[n]
  if (!templates) throw new Error(`unsupported seat count ${n}`)
  if (terms.payoutAddresses.length !== n) throw new Error('terms do not match the seat count')
  if (![terms.serverHashes, ...terms.seatHashes].every(isHashList)) throw new Error('invalid number hashes')

  const stake = BigInt(terms.stake)
  const settleFee = BigInt(terms.settleFee)
  const stepFee = BigInt(terms.stepFee)
  const amount = BigInt(n) * stake
  const survivor = survivorAmount(n, stake, terms.houseBps, settleFee)
  const heldBack = settleFee + BigInt(n - 1) * survivor
  // Every shot may be reported and answered once; the house's share has to cover all of it.
  if (stake <= 0n || settleFee <= 0n || stepFee <= 0n || survivor <= 0n || amount - heldBack <= 2n * BigInt(DRAWS) * stepFee) {
    throw new Error('invalid pot amounts')
  }

  const payoutScripts = terms.payoutAddresses.map(scriptFromAddress)
  const houseScript = scriptFromAddress(terms.houseAddress)
  const slots: Record<string, Uint8Array> = {
    h_stop: pushData(fromHex(terms.serverHashes[0])),
    houseSpk: versioned(houseScript),
    survivorAmount: pushInt(survivor),
    heldBack: pushInt(heldBack),
    settleFee: pushInt(settleFee),
    stepFee: pushInt(stepFee),
    refundDaa: pushInt(BigInt(terms.refundDaa)),
  }
  for (let k = 1; k <= DRAWS; k++) {
    slots[`h_a${k}`] = pushData(fromHex(terms.serverHashes[k]))
    slots[`h_s${k}`] = pushData(fromHex(terms.seatHashes[shooterSeat(n, k)][k]))
  }
  for (let i = 0; i < n; i++) {
    slots[`h_e${i}`] = pushData(fromHex(terms.seatHashes[i][0]))
    slots[`spk${i}`] = versioned(payoutScripts[i])
  }

  const fill = (template: ScriptTemplate): Script => {
    const pieces = [fromHex(template.parts[0])]
    template.slots.forEach((slot, i) => pieces.push(slots[slot], fromHex(template.parts[i + 1])))
    const redeem = concat(...pieces)
    const scriptHex = `aa20${toHex(blake2b256(redeem))}87`
    return { redeem, scriptHex, address: addressFromP2sh(scriptHex, terms.network) }
  }
  // Each script names the ones it can move to, so build from the last round back.
  const pots = [fill(templates.pots[DRAWS])]
  const missed: Script[] = []
  for (let k = DRAWS; k >= 1; k--) {
    slots.backSpk = versioned(pots[0].scriptHex)
    missed.unshift(fill(templates.missed[k - 1]))
    slots[`missedSpk${k}`] = versioned(missed[0].scriptHex)
    pots.unshift(fill(templates.pots[k - 1]))
  }
  return { terms, seats: n, amount, survivorAmount: survivor, pots, missed, payoutScripts, houseScript }
}

export const scriptAt = (pot: Pot, place: Place): Script => (place.at === 'pot' ? pot.pots[place.answered] : pot.missed[place.round - 1])

// ── outcome ──────────────────────────────────────────────────────────────────

/** Does the gun fire? Mixes the house's number, the shooter's number and every player's opening number. */
export function roundFires(round: number, house: string, shot: string, openings: string[]): boolean {
  if (round >= ROUNDS) return true
  const digest = blake2b256(concat(fromHex(house + shot + openings.join('')), Uint8Array.of(round)))
  let magnitude = 0n
  for (let i = 6; i >= 0; i--) magnitude = (magnitude << 8n) | BigInt(i === 6 ? digest[i] & 0x7f : digest[i])
  return magnitude % BigInt(ROUNDS + 1 - round) === 0n
}

export const allOpened = (open: OpenNumbers): open is OpenNumbers & { openings: string[] } => open.openings.every((e) => !!e)

/** The round that killed someone, or null while the opened numbers do not decide the game. */
export function deathRound(open: OpenNumbers): number | null {
  if (!allOpened(open)) return null
  for (let k = 1; k <= DRAWS; k++) {
    if (!open.house[k - 1] || !open.shots[k - 1]) return null
    if (roundFires(k, open.house[k - 1], open.shots[k - 1], open.openings)) return k
  }
  return ROUNDS
}

// ── spends ───────────────────────────────────────────────────────────────────

function spend(pot: Pot, place: Place, entry: string, args: string[], outputs: Output[], lock: { time?: number; age?: number } = {}): Spend {
  const templates = TEMPLATES[pot.seats]
  const tag = (place.at === 'pot' ? templates.pots[place.answered] : templates.missed[place.round - 1]).tags[entry]
  if (!tag) throw new Error(`${entry} is not possible here`)
  const script = concat(...args.map((a) => pushData(fromHex(a))), pushData(fromHex(tag)), pushData(scriptAt(pot, place).redeem))
  return { entry, signatureScriptHex: toHex(script), outputs, lockTime: BigInt(lock.time ?? 0), sequence: BigInt(lock.age ?? 0) }
}

function survivorOutputs(pot: Pot, victim: number, value: bigint): Output[] {
  const outputs = pot.payoutScripts.filter((_, seat) => seat !== victim).map((scriptHex) => ({ scriptHex, value: pot.survivorAmount }))
  const paid = pot.survivorAmount * BigInt(pot.seats - 1) + BigInt(pot.terms.settleFee)
  return [...outputs, { scriptHex: pot.houseScript, value: value - paid }]
}

const stakesBack = (pot: Pot, value: bigint): Output[] =>
  pot.payoutScripts.map((scriptHex) => ({ scriptHex, value: (value - BigInt(pot.terms.settleFee)) / BigInt(pot.seats) }))

const step = (pot: Pot, to: Place, value: bigint): Output[] => [{ scriptHex: scriptAt(pot, to).scriptHex, value: value - BigInt(pot.terms.stepFee) }]

/** Pays the survivors of a decided game. */
export function resolveSpend(pot: Pot, place: Place, value: bigint, open: OpenNumbers): Spend {
  const death = deathRound(open)
  if (death === null || !allOpened(open)) throw new Error('the game is not decided yet')
  const drawn = Math.min(death, DRAWS)
  const args = [...open.openings, ...open.house.slice(0, drawn), ...open.shots.slice(0, drawn)]
  return spend(pot, place, `resolve${death}`, args, survivorOutputs(pot, shooterSeat(pot.seats, death), value))
}

/** Reports that the shooter of `round` did not shoot. */
export function missedSpend(pot: Pot, place: Place, value: bigint, round: number, open: OpenNumbers): Spend {
  if (!allOpened(open)) throw new Error('the opening numbers are missing')
  const args = [...open.openings, ...open.house.slice(0, round), ...open.shots.slice(0, round - 1)]
  return spend(pot, place, `missed${round}`, args, step(pot, { at: 'missed', round }, value))
}

/** After the answer window, the shooter who was reported has lost. */
export function payoutSpend(pot: Pot, round: number, value: bigint): Spend {
  return spend(pot, { at: 'missed', round }, 'payout', [], survivorOutputs(pot, shooterSeat(pot.seats, round), value), { age: ANSWER_WINDOW })
}

/** The reported shooter was there after all: opens the shot on chain and puts the game back. */
export function answerSpend(pot: Pot, round: number, value: bigint, shot: string): Spend {
  return spend(pot, { at: 'missed', round }, 'answer', [shot], step(pot, { at: 'pot', answered: round }, value))
}

/** The shot inside a confirmed answer transaction. */
export const shotFromAnswer = (signatureScriptHex: string) => signatureScriptHex.slice(2, 2 + SHARD_BYTES * 2)

/** Ends a game that never started. */
export function callOffSpend(pot: Pot, value: bigint, stopNumber: string): Spend {
  return spend(pot, { at: 'pot', answered: 0 }, 'callOff', [stopNumber], stakesBack(pot, value))
}

export function refundSpend(pot: Pot, answered: number, value: bigint): Spend {
  return spend(pot, { at: 'pot', answered }, 'refund', [], stakesBack(pot, value), { time: pot.terms.refundDaa })
}
