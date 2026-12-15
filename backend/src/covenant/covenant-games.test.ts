// ABOUTME: Plays whole covenant games against a simulated chain: payout, stall and burn, refund, lost replies,
// ABOUTME: and restarts. Script validity itself is proven by the Rust engine tests and the shared vectors.

import crypto from 'crypto'
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.hoisted(() => {
  process.env.WALLET_MNEMONIC ??= 'test only'
  process.env.TREASURY_ADDRESS ??= 'kaspatest:test'
})

import { CovenantGames, type CovenantGame, type GameSettings } from './covenant-games.js'
import { createRequire } from 'module'
import { kaspaChain, type Chain, type Coin, type TxSpec } from './chain.js'
import type { GameStore } from './game-store.js'
import { addressFromP2sh } from '../../../shared/covenant/address.js'
import { SECRET_BYTES, buildPot, shardHashes, shardOf } from '../../../shared/covenant/pot.js'
import { seatInput } from '../../../shared/covenant/amounts.js'
import { joinTransaction, nextAction, potIsFunded, rejectTerms, releaseIsDue, type CovenantState, type PlayerRecord } from '../../../shared/covenant/protocol.js'

const wasm = createRequire(import.meta.url)('kaspa-wasm') as any
const STAKE = 2_500_000_000n
const address = () => addressFromP2sh(`aa20${crypto.randomBytes(32).toString('hex')}87`, 'testnet-10')
const HOUSE = address()
const settings: GameSettings = { network: 'testnet-10', houseAddress: HOUSE, forfeitDelay: 9_000, refundDelay: 45_000 }

class FakeChain implements Chain {
  daa = 1_000_000
  utxos = new Map<string, { address: string; coin: Coin }>()
  sent: TxSpec[] = []
  failNext: 'reject' | 'lost-reply' | null = null
  private owners = new Map<string, string>()

  fund(addr: string, amount: bigint) {
    const coin = { transactionId: crypto.randomBytes(32).toString('hex'), index: 0, amount }
    this.utxos.set(`${coin.transactionId}:0`, { address: addr, coin })
  }
  async daaScore() { return this.daa }
  async coins(addr: string) { return [...this.utxos.values()].filter((u) => u.address === addr).map((u) => u.coin) }
  async transactionId(tx: TxSpec) {
    const body = JSON.stringify([tx.inputs.map((i) => [i.transactionId, i.index]), tx.outputs.map((o) => [o.scriptHex, `${o.value}`]), `${tx.lockTime}`])
    return crypto.createHash('sha256').update(body).digest('hex')
  }
  async submit(tx: TxSpec) {
    const fail = this.failNext
    this.failNext = null
    if (fail === 'reject') throw new Error('rejected')
    if (tx.lockTime >= BigInt(this.daa)) throw new Error('not final')
    for (const i of tx.inputs) if (!this.utxos.has(`${i.transactionId}:${i.index}`)) throw new Error('missing input')
    tx.inputs.forEach((i) => this.utxos.delete(`${i.transactionId}:${i.index}`))
    const id = await this.transactionId(tx)
    tx.outputs.forEach((o, index) => {
      const addr = this.owners.get(o.scriptHex) ?? (o.scriptHex.startsWith('aa20') ? addressFromP2sh(o.scriptHex, 'testnet-10') : o.scriptHex)
      this.utxos.set(`${id}:${index}`, { address: addr, coin: { transactionId: id, index, amount: o.value } })
    })
    this.sent.push(tx)
    if (fail === 'lost-reply') throw new Error('connection closed')
    return id
  }
  async signAsBot() { return `41${'ab'.repeat(64)}81` }
}

class MemoryStore implements GameStore {
  rows = new Map<string, string>()
  save(game: CovenantGame) { this.rows.set(game.roomId, JSON.stringify(game)) }
  unfinished() { return [...this.rows.values()].map((r) => JSON.parse(r) as CovenantGame).filter((g) => !g.finished) }
  find(roomId: string) { const row = this.rows.get(roomId); return row && JSON.parse(row) }
}

/** A player driven only by the shared client rules, exactly as the browser is. */
class Player {
  record: PlayerRecord = { secret: crypto.randomBytes(SECRET_BYTES).toString('hex') }
  agree(seats: number) { this.record.agreed = { stake: STAKE.toString(), houseBps: 500, seats } }
  address = address()
  silentFrom = Infinity
  refusal: string | null = null
  now = 0
  async act(games: CovenantGames, chain: FakeChain, state: CovenantState): Promise<void> {
    const action = nextAction(state, this.address, this.record, Date.now() + this.now)
    if (action.kind === 'fund') { chain.fund(this.address, BigInt(state.seatInput)); this.record.coinTxid = 'sent'; return this.act(games, chain, state) }
    if (action.kind === 'commit') return games.commit(state.roomId, this.address, action.hashes)
    if (action.kind === 'sign') {
      this.refusal = rejectTerms(state, this.record, { address: this.address, network: 'testnet-10', daaScore: chain.daa })
      if (this.refusal) return
      this.record.terms = state.terms!
      this.record.signedAt = Date.now()
      return games.sign(state.roomId, this.address, `41${'cd'.repeat(64)}81`)
    }
    if (action.kind === 'verify-pot') {
      const pot = buildPot(this.record.terms!)
      const coins = (await chain.coins(pot.address)).map((c) => ({ amount: c.amount, blockDaaScore: 0 }))
      if (!potIsFunded(pot, coins, chain.daa)) return
      this.record.potVerified = true
      return this.act(games, chain, state)
    }
    if (action.kind === 'reveal' && action.round < this.silentFrom) return games.reveal(state.roomId, this.address, action.round, action.shard)
    if (action.kind === 'release' && this.silentFrom === Infinity) return games.release(state.roomId, this.address, action.secret)
  }
}

let chain: FakeChain
let store: MemoryStore
let closed: Array<NonNullable<CovenantState['result']>>
let funded: string[]
const events = { changed: vi.fn(), funded: (id: string) => void funded.push(id), closed: (_: string, r: any) => void closed.push(r) }
const service = () => new CovenantGames(chain, store, settings, events, 1)

beforeEach(() => {
  chain = new FakeChain()
  store = new MemoryStore()
  closed = []
  funded = []
})

async function seated(games: CovenantGames, humans: number, bots: number) {
  const players = Array.from({ length: humans }, () => new Player())
  players.forEach((p) => p.agree(humans + bots))
  const botSeats = Array.from({ length: bots }, (_, i) => ({ address: address(), botId: `bot-${i}` }))
  botSeats.forEach((b) => chain.fund(b.address, 100_000_000_000n))
  const seats = [...players.map((p) => ({ address: p.address, botId: null })), ...botSeats].map((s, index) => ({ ...s, index }))
  await games.start({ id: 'room', seats, stake: STAKE, houseBps: 500 })
  return players
}
const everyoneActs = async (games: CovenantGames, players: Player[]) => {
  for (const p of players) { const s = games.state('room'); if (s) await p.act(games, chain, s) }
}
async function fundPot(games: CovenantGames, players: Player[]) {
  for (let i = 0; i < 4 && !funded.length; i++) await everyoneActs(games, players)
  expect(funded).toEqual(['room'])
}
async function playRound(games: CovenantGames, players: Player[], round: number) {
  games.beginRound('room', round)
  const shot = games.fire('room', round)
  for (let i = 0; i < players.length + 1; i++) await everyoneActs(games, players)
  return shot
}
async function playToDeath(games: CovenantGames, players: Player[], from = 1) {
  for (let round = from; round <= 6; round++) if ((await playRound(games, players, round))!.died) return round
  throw new Error('nobody died')
}
/** Runs the watcher as if `ms` had passed. */
async function tickAfter(games: CovenantGames, ms: number) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ms)
  await games.tick()
  clock.mockRestore()
}
const balance = async (addr: string) => (await chain.coins(addr)).reduce((n, c) => n + c.amount, 0n)

describe('covenant games', () => {
  it.each([[2, 0], [3, 0], [1, 5], [6, 0], [2, 2]])('%i players and %i bots: survivors are paid by the script', async (humans, bots) => {
    const games = service()
    const players = await seated(games, humans, bots)
    await fundPot(games, players)
    const death = await playToDeath(games, players)
    await games.settle('room')
    const pot = games.potOf('room')!
    const victim = (death - 1) % (humans + bots)
    for (const [i, p] of players.entries()) expect(await balance(p.address)).toBe(i === victim ? 0n : pot.survivorAmount)
    expect(await balance(HOUSE)).toBe(pot.houseAmount)
    expect(closed).toMatchObject([{ kind: 'resolve' }])
    await games.tick()
    expect(games.holdsFunds('room')).toBe(false)
    expect(store.unfinished()).toEqual([])
  })

  it('never shows an unopened secret in the public state', async () => {
    const games = service()
    const players = await seated(games, 1, 2)
    await fundPot(games, players)
    games.beginRound('room', 1)
    const saved = store.find('room') as CovenantGame
    const shown = JSON.stringify(games.state('room'))
    for (const secret of [saved.serverSecret, ...saved.seats.flatMap((s) => (s.secret ? [s.secret] : []))]) {
      expect(shown).not.toContain(shardOf(secret, 2))
    }
    expect(saved.seats[0].secret).toBeNull()
    expect(shown).not.toContain(players[0].record.secret)
  })

  it('a silent player loses their stake and the others get theirs back', async () => {
    const games = service()
    const players = await seated(games, 3, 0)
    await fundPot(games, players)
    players[2].silentFrom = 1
    games.beginRound('room', 1)
    const shot = games.fire('room', 1)
    await everyoneActs(games, players)
    const pot = games.potOf('room')!

    await games.tick()
    expect(games.state('room')!.releaseRequested).toBe(false)
    chain.daa = pot.terms.forfeitDaa[1] + 1
    await games.tick()
    expect(games.state('room')!.releaseRequested).toBe(true)
    await everyoneActs(games, players)
    expect((store.find('room') as CovenantGame).seats.some((s) => s.secret)).toBe(false) // too soon after signing
    players.forEach((p) => (p.now = 6 * 60_000))
    await everyoneActs(games, players)
    await games.tick()
    expect(closed).toEqual([]) // everyone still has time to answer
    await tickAfter(games, 3 * 60_000)

    expect(await shot).toBeNull()
    expect(closed).toMatchObject([{ kind: 'forfeit' }])
    expect(await balance(players[0].address)).toBe(pot.ownStakeAmount)
    expect(await balance(players[1].address)).toBe(pot.ownStakeAmount)
    expect(await balance(players[2].address)).toBe(0n)
  })

  it('refunds everyone when nobody releases', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await fundPot(games, players)
    players.forEach((p) => (p.silentFrom = 1))
    const pot = games.potOf('room')!
    chain.daa = pot.terms.refundDaa + 1
    await games.tick()
    expect(closed).toMatchObject([{ kind: 'refund' }])
    for (const p of players) expect(await balance(p.address)).toBe(pot.ownStakeAmount)
  })

  it('pays by outcome, not forfeit, once every secret was released', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await fundPot(games, players)
    const pot = games.potOf('room')!
    chain.daa = pot.terms.forfeitDaa[0] + 1
    await games.tick()
    players.forEach((p) => (p.now = 6 * 60_000))
    await everyoneActs(games, players)
    await games.tick()
    expect(closed).toMatchObject([{ kind: 'resolve' }])
  })

  it('resumes a funded game after a restart and finishes it', async () => {
    const before = service()
    const players = await seated(before, 2, 1)
    await fundPot(before, players)
    const first = await playRound(before, players, 1)
    const after = service()
    expect(after.resume().map((g) => g.stage)).toEqual(['playing'])
    if (!first!.died) await playToDeath(after, players, 2)
    else await after.fire('room', 1)
    await after.settle('room')
    expect(closed.at(-1)).toMatchObject({ kind: 'resolve' })
  })

  it('treats a join whose reply was lost as funded, and a refused one as called off', async () => {
    for (const fail of ['lost-reply', 'reject'] as const) {
      chain = new FakeChain(); store = new MemoryStore(); closed = []; funded = []
      const games = service()
      const players = await seated(games, 2, 0)
      await everyoneActs(games, players) // commit
      await players[0].act(games, chain, games.state('room')!)
      chain.failNext = fail
      await players[1].act(games, chain, games.state('room')!)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
      if (fail === 'reject') {
        chain.failNext = 'reject'
        chain.utxos.clear()
      }
      await games.tick()
      clock.mockRestore()
      if (fail === 'lost-reply') expect(funded).toEqual(['room'])
      else {
        expect(closed).toEqual([{ kind: 'cancelled', txid: null }])
        expect((store.find('room') as CovenantGame).seats.every((s) => s.signature === null)).toBe(true)
      }
    }
  })

  it('keeps retrying a refused settlement and will not call off a funded game', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await fundPot(games, players)
    await playToDeath(games, players)
    chain.failNext = 'reject'
    expect(await games.settle('room')).toBeNull()
    expect(games.cancel('room')).toBe(false)
    expect(await games.settle('room')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('gives a player their chance to answer before a bot-only forfeit, even after an outage', async () => {
    const before = service()
    const players = await seated(before, 1, 1)
    await fundPot(before, players)
    const pot = before.potOf('room')!
    chain.daa = pot.terms.forfeitDaa[0] + 1
    await before.tick()
    const realNow = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 60 * 60_000)
    const after = service() // back after an hour offline
    after.resume()
    await after.tick()
    expect(closed).toEqual([])
    players[0].now = 6 * 60_000
    await everyoneActs(after, players)
    await after.tick()
    expect(closed).toMatchObject([{ kind: 'resolve' }])
    clock.mockRestore()
  })

  it('keeps watching when a node briefly does not show the pot', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await fundPot(games, players)
    const pot = games.potOf('room')!
    const [key, hidden] = [...chain.utxos].find(([, u]) => u.address === pot.address)!
    chain.utxos.delete(key)
    await tickAfter(games, 2 * 60_000)
    expect(games.holdsFunds('room')).toBe(true)
    chain.utxos.set(key, hidden)
    await playToDeath(games, players)
    await games.settle('room')
    expect(closed).toMatchObject([{ kind: 'resolve' }])
  })

  it('recognises its own payout when the reply was lost', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await fundPot(games, players)
    await playToDeath(games, players)
    chain.failNext = 'lost-reply'
    expect(await games.settle('room')).toBeNull()
    await games.tick()
    expect(closed).toMatchObject([{ kind: 'resolve', txid: expect.stringMatching(/^[0-9a-f]{64}$/) }])
    expect(games.holdsFunds('room')).toBe(false)
  })

  it('refuses reveals that are early, out of turn, or wrong', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await fundPot(games, players)
    const [a, b] = players
    const opened = () => games.state('room')!.open.seats.map((s) => s.length)
    games.reveal('room', a.address, 1, shardOf(a.record.secret, 1)) // round not begun
    games.beginRound('room', 1)
    games.reveal('room', a.address, 1, shardOf(a.record.secret, 1)) // trigger not pulled
    expect(opened()).toEqual([0, 0])
    void games.fire('room', 1)
    games.reveal('room', b.address, 1, shardOf(b.record.secret, 1)) // shooter goes first
    expect(opened()).toEqual([0, 0])
    expect(() => games.reveal('room', a.address, 1, shardOf(a.record.secret, 2))).toThrow(/does not match/)
    expect(() => games.reveal('room', address(), 1, shardOf(a.record.secret, 1))).toThrow(/no seat/)
  })

  it('refuses a copied commitment', async () => {
    const games = service()
    const [a, b] = await seated(games, 2, 0)
    await a.act(games, chain, games.state('room')!)
    await expect(games.commit('room', b.address, shardHashes(a.record.secret))).rejects.toThrow(/already used/)
  })
})

describe('player rules', () => {
  async function signing() {
    const games = service()
    const players = await seated(games, 2, 0)
    await everyoneActs(games, players)
    const state = games.state('room')!
    expect(state.stage).toBe('signing')
    const expected = { address: players[0].address, network: 'testnet-10', daaScore: chain.daa }
    return { state, record: players[0].record, expected }
  }

  it('accepts honest terms and refuses every altered one', async () => {
    const { state, record, expected } = await signing()
    expect(rejectTerms(state, record, expected)).toBeNull()
    const t = state.terms!
    const bad: Array<Partial<typeof t>> = [
      { payoutAddresses: [HOUSE, t.payoutAddresses[1]] }, { payoutAddresses: [t.payoutAddresses[0], HOUSE] },
      { commits: [t.commits[1], t.commits[1]] }, { commits: [t.commits[0], t.commits[0]] }, { serverCommit: t.commits[0] },
      { stake: '1' }, { fee: '900000000' }, { houseBps: 5000 }, { network: 'mainnet' },
      { forfeitDaa: [chain.daa + 10] }, { forfeitDaa: [] }, { refundDaa: t.forfeitDaa[0] }, { refundDaa: chain.daa + 10_000_000 },
    ]
    for (const change of bad) expect(rejectTerms({ ...state, terms: { ...t, ...change } }, record, expected), JSON.stringify(change)).not.toBeNull()
    expect(seatInput(STAKE, 3) * 3n - STAKE * 3n).toBeGreaterThanOrEqual(1_000_000n)
  })

  it('holds the player to the offer they accepted and the pot they signed', async () => {
    const { state, record, expected } = await signing()
    expect(rejectTerms(state, { ...record, agreed: undefined }, expected)).not.toBeNull()
    for (const change of [{ houseBps: 400 }, { stake: '1' }, { seats: 3 }]) {
      expect(rejectTerms(state, { ...record, agreed: { ...record.agreed!, ...change } }, expected)).not.toBeNull()
    }
    const other = { ...state.terms!, refundDaa: state.terms!.refundDaa + 1 }
    expect(rejectTerms({ ...state, terms: other }, record, expected)).toBeNull()
    expect(rejectTerms({ ...state, terms: other }, { ...record, terms: state.terms! }, expected)).toMatch(/changed after/)
  })

  it('counts a pot as funded only with the full amount and enough depth', async () => {
    const { state } = await signing()
    const pot = buildPot(state.terms!)
    expect(potIsFunded(pot, [], 1000)).toBe(false)
    expect(potIsFunded(pot, [{ amount: pot.amount - 1n, blockDaaScore: 0 }], 1000)).toBe(false)
    expect(potIsFunded(pot, [{ amount: pot.amount, blockDaaScore: 950 }], 1000)).toBe(false)
    expect(potIsFunded(pot, [{ amount: pot.amount, blockDaaScore: 900 }], 1000)).toBe(true)
    expect(releaseIsDue(pot.terms, pot.terms.forfeitDaa[0] - 1)).toBe(false)
    expect(releaseIsDue(pot.terms, pot.terms.forfeitDaa[0])).toBe(true)
  })

  it('the join a player signs is the transaction the server sends, in the wallet format', async () => {
    const { state } = await signing()
    const pot = buildPot(state.terms!)
    const json = joinTransaction(pot, state.seats.map((s) => s.coin!), state.joinId!)
    const tx = wasm.Transaction.deserializeFromSafeJSON(JSON.stringify(json))
    const spec: TxSpec = {
      inputs: state.seats.map((s, i) => ({ ...s.coin!, signatureScript: '', sigOpCount: 1, amount: BigInt(state.seatInput), scriptHex: pot.payoutScripts[i], address: s.address })),
      outputs: [{ scriptHex: pot.scriptHex, value: pot.amount }],
      lockTime: 0n,
    }
    tx.finalize()
    expect(tx.id).toBe(await kaspaChain.transactionId(spec))
    expect(tx.outputs[0].scriptPublicKey.script).toBe(pot.scriptHex)
  })

  it('opens nothing for a pot that differs from the one it signed', async () => {
    const { state, record, expected } = await signing()
    const playing: CovenantState = { ...state, stage: 'playing', potTxid: 'x', fired: 1, open: { server: [], seats: [[], []] } }
    const signed = { ...record, terms: state.terms!, signedAt: 0, potVerified: true }
    const saved = store.find('room') as CovenantGame
    const begun = { ...playing, open: { server: [shardOf(saved.serverSecret, 1)], seats: [[], []] } }
    expect(nextAction(begun, expected.address, signed, 0).kind).toBe('reveal')
    expect(nextAction(playing, expected.address, signed, 0).kind).toBe('wait')
    expect(nextAction(begun, expected.address, { ...signed, potVerified: undefined }, 0).kind).toBe('verify-pot')
    expect(nextAction({ ...begun, fired: 0 }, expected.address, signed, 0).kind).toBe('wait')
    expect(nextAction({ ...begun, terms: { ...state.terms!, refundDaa: 5 } }, expected.address, signed, 0).kind).toBe('wait')
    expect(nextAction({ ...begun, open: { server: ['00'.repeat(32)], seats: [[], []] } }, expected.address, signed, 0).kind).toBe('wait')
  })
})
