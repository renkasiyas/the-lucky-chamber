// ABOUTME: Builds and opens Lucky Chamber pots from public terms. The server and every player's browser run
// ABOUTME: this same code, so a player derives the pot script instead of trusting the server's copy of it.

import { blake2b256, concat, fromHex, isHex, sha256, toHex } from './bytes.ts'
import { potAmounts } from './amounts.ts'
import { scriptFromAddress, addressFromP2sh } from './address.ts'
import { TEMPLATES } from './templates.generated.ts'

export const ROUNDS = 6
export const SHARD_BYTES = 32
export const SECRET_BYTES = ROUNDS * SHARD_BYTES
export const MIN_SEATS = 2
export const MAX_SEATS = 6

/** Script units of the costliest settlement fit in this many v0 signature operations. */
const SIG_OPS: Record<number, number> = { 2: 1, 3: 1, 4: 1, 5: 1, 6: 2 }

/** Everything that defines a pot. Amounts are decimal sompi strings so the object survives JSON. */
export interface PotTerms {
  network: string
  stake: string
  fee: string
  houseBps: number
  serverCommit: string
  commits: string[]
  payoutAddresses: string[]
  houseAddress: string
  /** forfeitDaa[m - 1]: first DAA score at which m revealing players may close the game without the others */
  forfeitDaa: number[]
  refundDaa: number
}

export interface Output {
  scriptHex: string
  value: bigint
}

export interface Pot {
  terms: PotTerms
  seats: number
  amount: bigint
  ctx: Uint8Array
  survivorAmount: bigint
  houseAmount: bigint
  ownStakeAmount: bigint
  burnAmounts: bigint[]
  redeemScript: Uint8Array
  scriptHex: string
  address: string
  payoutScripts: string[]
  houseScript: string
}

export interface Settlement {
  entry: string
  signatureScriptHex: string
  outputs: Output[]
  lockTime: bigint
  sigOpCount: number
}

// ── secrets ──────────────────────────────────────────────────────────────────

export function shardHashes(secretHex: string): string[] {
  if (!isHex(secretHex, SECRET_BYTES)) throw new Error('a secret is 192 bytes of lowercase hex')
  const secret = fromHex(secretHex)
  return Array.from({ length: ROUNDS }, (_, i) => toHex(sha256(secret.slice(i * SHARD_BYTES, (i + 1) * SHARD_BYTES))))
}

export function commitOf(hashes: string[]): string {
  if (hashes.length !== ROUNDS || !hashes.every((h) => isHex(h, 32))) throw new Error('expected six shard hashes')
  return toHex(sha256(fromHex(hashes.join(''))))
}

/** `round` is 1-based. */
export function shardOf(secretHex: string, round: number): string {
  return secretHex.slice((round - 1) * SHARD_BYTES * 2, round * SHARD_BYTES * 2)
}

export function shardMatches(hashes: string[], round: number, shardHex: string): boolean {
  return isHex(shardHex, SHARD_BYTES) && toHex(sha256(fromHex(shardHex))) === hashes[round - 1]
}

// ── pot ──────────────────────────────────────────────────────────────────────

const BURN_SCRIPT = `aa20${toHex(blake2b256(Uint8Array.of(0x6a)))}87` // P2SH of a lone OP_RETURN

function pushData(data: Uint8Array): Uint8Array {
  const n = data.length
  if (n === 0 || (n === 1 && data[0] <= 16)) throw new Error('unexpected short push')
  if (n <= 75) return concat(Uint8Array.of(n), data)
  if (n <= 0xff) return concat(Uint8Array.of(0x4c, n), data)
  if (n <= 0xffff) return concat(Uint8Array.of(0x4d, n & 0xff, n >> 8), data)
  return concat(Uint8Array.of(0x4e, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24), data)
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

const versioned = (scriptHex: string) => fromHex(`0000${scriptHex}`)

export function buildPot(terms: PotTerms): Pot {
  const n = terms.commits.length
  const template = TEMPLATES[n]
  if (!template) throw new Error(`unsupported seat count ${n}`)
  if (terms.payoutAddresses.length !== n || terms.forfeitDaa.length !== n - 1) throw new Error('terms do not match the seat count')
  if (![terms.serverCommit, ...terms.commits].every((c) => isHex(c, 32))) throw new Error('invalid commitment')

  const stake = BigInt(terms.stake)
  const fee = BigInt(terms.fee)
  const { survivorAmount, houseAmount, ownStakeAmount, burnAmounts } = potAmounts(n, stake, fee, terms.houseBps)
  if (stake <= 0n || fee <= 0n || houseAmount <= 0n || ownStakeAmount <= 0n) throw new Error('invalid pot amounts')

  const ctx = sha256(fromHex([...terms.commits].sort().join('') + terms.serverCommit))
  const payoutScripts = terms.payoutAddresses.map(scriptFromAddress)
  const houseScript = scriptFromAddress(terms.houseAddress)

  const slots: Record<string, Uint8Array> = {
    serverCommit: pushData(fromHex(terms.serverCommit)),
    houseSpk: pushData(versioned(houseScript)),
    burnSpk: pushData(versioned(BURN_SCRIPT)),
    ctx: pushData(ctx),
    survivorAmount: pushInt(survivorAmount),
    houseAmount: pushInt(houseAmount),
    ownStakeAmount: pushInt(ownStakeAmount),
    refundDaa: pushInt(BigInt(terms.refundDaa)),
  }
  terms.commits.forEach((c, i) => (slots[`commit${i}`] = pushData(fromHex(c))))
  payoutScripts.forEach((s, i) => (slots[`payoutSpk${i}`] = pushData(versioned(s))))
  burnAmounts.forEach((b, i) => (slots[`burnAmount${i + 1}`] = pushInt(b)))
  terms.forfeitDaa.forEach((d, i) => (slots[`forfeitDaa${i + 1}`] = pushInt(BigInt(d))))

  const pieces = [fromHex(template.parts[0])]
  template.slots.forEach((slot, i) => pieces.push(slots[slot], fromHex(template.parts[i + 1])))
  const redeemScript = concat(...pieces)
  const scriptHex = `aa20${toHex(blake2b256(redeemScript))}87`

  return {
    terms, seats: n, amount: BigInt(n) * stake, ctx, survivorAmount, houseAmount, ownStakeAmount, burnAmounts,
    redeemScript, scriptHex, address: addressFromP2sh(scriptHex, terms.network), payoutScripts, houseScript,
  }
}

// ── outcome ──────────────────────────────────────────────────────────────────

/** Does the gun fire in this round? Pass the round's shards: the server's and every seat's, in seat order. */
export function roundFires(pot: Pot, round: number, serverShard: string, seatShards: string[]): boolean {
  if (round >= ROUNDS) return true
  const digest = blake2b256(concat(fromHex(serverShard + seatShards.join('')), pot.ctx, Uint8Array.of(round)))
  let magnitude = 0n
  for (let i = 6; i >= 0; i--) magnitude = (magnitude << 8n) | BigInt(i === 6 ? digest[i] & 0x7f : digest[i])
  return magnitude % BigInt(ROUNDS + 1 - round) === 0n
}

export const shooterSeat = (seats: number, round: number) => (round - 1) % seats

/** The shards every party has opened so far; entry [k - 1] is round k. */
export interface OpenShards {
  server: string[]
  seats: string[][]
}

/** The round that killed someone, or null while the opened shards do not decide the game. */
export function deathRound(pot: Pot, open: OpenShards): number | null {
  for (let round = 1; round <= ROUNDS; round++) {
    const server = open.server[round - 1]
    const seats = open.seats.map((s) => s[round - 1])
    if (!server || seats.length !== pot.seats || seats.some((s) => !s)) return null
    if (roundFires(pot, round, server, seats)) return round
  }
  return null
}

// ── settlements ──────────────────────────────────────────────────────────────

function settlement(pot: Pot, entry: string, args: string[], outputs: Output[], lockTime: number): Settlement {
  const tag = TEMPLATES[pot.seats].tags[entry]
  if (!tag) throw new Error(`no entry ${entry}`)
  const script = concat(...args.map((a) => pushData(fromHex(a))), pushData(fromHex(tag)), pushData(pot.redeemScript))
  return { entry, signatureScriptHex: toHex(script), outputs, lockTime: BigInt(lockTime), sigOpCount: SIG_OPS[pot.seats] }
}

export function resolveSettlement(pot: Pot, hashes: { server: string[]; seats: string[][] }, open: OpenShards): Settlement {
  const death = deathRound(pot, open)
  if (death === null) throw new Error('the game is not decided yet')
  const all = [open.server, ...open.seats]
  const args = [hashes.server, ...hashes.seats].map((h) => h.join(''))
  for (const shards of all) args.push(...shards.slice(0, death))
  const victim = shooterSeat(pot.seats, death)
  const outputs = pot.payoutScripts
    .filter((_, seat) => seat !== victim)
    .map((scriptHex) => ({ scriptHex, value: pot.survivorAmount }))
  outputs.push({ scriptHex: pot.houseScript, value: pot.houseAmount })
  return settlement(pot, `resolve${death}`, args, outputs, 0)
}

/** `secrets[seat]` is the seat's full secret, or null when that player never released it. */
export function forfeitSettlement(pot: Pot, serverSecret: string, secrets: Array<string | null>): Settlement {
  const present = secrets.flatMap((s, seat) => (s ? [{ seat, secret: s }] : []))
  const m = present.length
  if (m === 0 || m === pot.seats) throw new Error('a forfeit needs some, but not all, players')
  const mask = present.reduce((bits, p) => bits | (1 << p.seat), 0)
  const outputs = present.map((p) => ({ scriptHex: pot.payoutScripts[p.seat], value: pot.ownStakeAmount }))
  outputs.push({ scriptHex: BURN_SCRIPT, value: pot.burnAmounts[m - 1] })
  return settlement(pot, `forfeit${mask}`, [serverSecret, ...present.map((p) => p.secret)], outputs, pot.terms.forfeitDaa[m - 1])
}

export function refundSettlement(pot: Pot): Settlement {
  const outputs = pot.payoutScripts.map((scriptHex) => ({ scriptHex, value: pot.ownStakeAmount }))
  return settlement(pot, 'refund', [], outputs, pot.terms.refundDaa)
}
