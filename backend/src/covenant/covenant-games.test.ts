// ABOUTME: Plays whole covenant games against a simulated chain: payout, missed shots, answers,
// ABOUTME: refunds, lost replies and restarts. Script validity itself is proven by the Rust engine tests and the shared vectors.

import crypto from 'crypto'
import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.hoisted(() => {
  process.env.WALLET_MNEMONIC ??= 'test only'
  process.env.TREASURY_ADDRESS ??= 'kaspatest:test'
})

import { CovenantGames, type CovenantGame, type GameSettings } from './covenant-games.js'
import { createRequire } from 'module'
import { BotBank } from '../bots/bot-bank.js'
import { kaspaChain, type Chain, type Coin, type TxSpec } from './chain.js'
import type { GameStore } from './game-store.js'
import { addressFromP2sh } from '../../../shared/covenant/address.js'
import { ANSWER_WINDOW, SECRET_BYTES, answerSpend, buildPot, hashesOf, missedSpend, numberOf, type Pot, type Spend } from '../../../shared/covenant/pot.js'
import { STEP_FEE, seatInput } from '../../../shared/covenant/amounts.js'
import {
  findStakes, joinTransaction, keepNumbers, nextAction, potIsFunded, rejectTerms, restTransaction, stepIn, watchedAddresses,
  type ChainCoin, type CovenantState, type PlayerRecord,
} from '../../../shared/covenant/protocol.js'

const wasm = createRequire(import.meta.url)('kaspa-wasm') as any
const STAKE = 2_500_000_000n
const address = () => addressFromP2sh(`aa20${crypto.randomBytes(32).toString('hex')}87`, 'testnet-10')
const HOUSE = address()
const settings: GameSettings = { network: 'testnet-10', houseAddress: HOUSE, refundDelay: 45_000, openingWindowMs: 400, shotWindowMs: 150 }

class FakeChain implements Chain {
  daa = 1_000_000
  utxos = new Map<string, { address: string; coin: Coin }>()
  sent: TxSpec[] = []
  failNext: 'reject' | 'lost-reply' | null = null
  private owners = new Map<string, string>()

  fund(addr: string, amount: bigint) {
    const coin = { transactionId: crypto.randomBytes(32).toString('hex'), index: 0, amount, blockDaaScore: this.daa }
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
    for (const i of tx.inputs) {
      const spent = this.utxos.get(`${i.transactionId}:${i.index}`)
      if (!spent) throw new Error('missing input')
      if (this.daa - spent.coin.blockDaaScore < Number(i.sequence ?? 0n)) throw new Error('sequence lock')
    }
    tx.inputs.forEach((i) => this.utxos.delete(`${i.transactionId}:${i.index}`))
    const id = await this.transactionId(tx)
    tx.outputs.forEach((o, index) => {
      const addr = this.owners.get(o.scriptHex) ?? (o.scriptHex.startsWith('aa20') ? addressFromP2sh(o.scriptHex, 'testnet-10') : o.scriptHex)
      this.utxos.set(`${id}:${index}`, { address: addr, coin: { transactionId: id, index, amount: o.value, blockDaaScore: this.daa } })
    })
    this.sent.push(tx)
    if (fail === 'lost-reply') throw new Error('connection closed')
    return id
  }
  async signatureScript(id: string) {
    for (const tx of this.sent) if ((await this.transactionId(tx)) === id) return tx.inputs[0].signatureScript
    return null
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
  /** rounds from this one on find the player gone */
  goneFrom = Infinity
  refusal: string | null = null
  async act(games: CovenantGames, chain: FakeChain, state: CovenantState): Promise<void> {
    const action = nextAction(state, this.address, this.record)
    if (action.kind === 'fund') { chain.fund(this.address, BigInt(state.seatInput)); this.record.coinTxid = 'sent'; return this.act(games, chain, state) }
    if (action.kind === 'commit') return games.commit(state.roomId, this.address, action.hashes)
    if (action.kind === 'sign') {
      this.refusal = rejectTerms(state, this.record, { address: this.address, network: 'testnet-10', daaScore: chain.daa })
      if (this.refusal) return
      this.record.terms = state.terms!
      return games.sign(state.roomId, this.address, `41${'cd'.repeat(64)}81`)
    }
    if (action.kind === 'verify-pot') {
      const pot = buildPot(this.record.terms!)
      if (!potIsFunded(pot, state.joinId!, await coinsOf(pot), chain.daa + 100)) return
      this.record.potTxid = state.joinId!
      return this.act(games, chain, games.state(state.roomId)!)
    }
    if (action.kind === 'open' && this.goneFrom > 0) return games.openNumber(state.roomId, this.address, action.number)
    if (action.kind === 'shoot' && action.round < this.goneFrom) return games.shoot(state.roomId, this.address, action.round, action.number)
  }
}

let chain: FakeChain
let store: MemoryStore
let closed: Array<NonNullable<CovenantState['result']>>
let funded: string[]
const events = { changed: vi.fn(), funded: (id: string) => void funded.push(id), closed: (_: string, r: any) => void closed.push(r) }
const coinsOf = async (pot: Pot): Promise<ChainCoin[]> =>
  (await Promise.all(watchedAddresses(pot).map(async (a) => (await chain.coins(a)).map((c) => ({ ...c, address: a }))))).flat()
/** Sends a browser's own transaction. */
const broadcast = (coin: ChainCoin, spend: Spend) => chain.submit({
  inputs: [{ ...coin, signatureScript: spend.signatureScriptHex, sigOpCount: 1, sequence: spend.sequence }], outputs: spend.outputs, lockTime: spend.lockTime,
})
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
async function begin(games: CovenantGames, players: Player[]) {
  await fundPot(games, players)
  await everyoneActs(games, players)
  expect(await games.ready('room')).toBe(true)
}
async function playRound(games: CovenantGames, players: Player[], round: number) {
  games.beginRound('room', round)
  const shot = games.fire('room', round)
  await everyoneActs(games, players)
  return shot
}
async function playToDeath(games: CovenantGames, players: Player[], from = 1) {
  for (let round = from; round <= 6; round++) if ((await playRound(games, players, round))!.died) return round
  throw new Error('nobody died')
}
/** Seats a game whose first shot will click, so there is a second round to play. */
async function clickFirst(games: () => CovenantGames, humans: number, bots = 0) {
  for (;;) {
    chain = new FakeChain(); store = new MemoryStore(); funded = []; closed = []
    const g = games()
    const players = await seated(g, humans, bots)
    await begin(g, players)
    if (!(await playRound(g, players, 1))!.died) return { games: g, players, pot: g.potOf('room')! }
  }
}
const until = async (ready: () => boolean) => { while (!ready()) await new Promise((r) => setTimeout(r, 5)) }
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
    await begin(games, players)
    const death = await playToDeath(games, players)
    await games.settle('room')
    const pot = games.potOf('room')!
    const victim = (death - 1) % (humans + bots)
    for (const [i, p] of players.entries()) expect(await balance(p.address)).toBe(i === victim ? 0n : pot.survivorAmount)
    expect(await balance(HOUSE)).toBe(pot.amount - BigInt(pot.terms.settleFee) - pot.survivorAmount * BigInt(pot.seats - 1))
    expect(closed).toMatchObject([{ kind: 'resolve' }])
    await games.tick()
    expect(games.holdsFunds('room')).toBe(false)
    expect(store.unfinished()).toEqual([])
    expect(await games.settle('room')).toBe(closed[0].txid) // still known after the game is done
  })

  it('spends nothing on bots until every player has shown their entry coin', async () => {
    const games = service()
    const players = await seated(games, 2, 2)
    await players[0].act(games, chain, games.state('room')!)
    expect(chain.sent).toHaveLength(0)
    await players[1].act(games, chain, games.state('room')!)
    expect(chain.sent).toHaveLength(2)
    expect(games.state('room')!.stage).toBe('signing')
  })

  it('covers the storage fee when fresh bank-funded bots split their entries', async () => {
    const games = service()
    const players = await seated(games, 1, 5)
    for (const { coin } of chain.utxos.values()) coin.amount = BotBank.coinToPlay(STAKE, 6)
    await players[0].act(games, chain, games.state('room')!)
    expect(chain.sent).toHaveLength(5)
    for (const tx of chain.sent) {
      const input = tx.inputs[0].amount!
      const values = tx.outputs.map((o) => o.value)
      const storageMass = wasm.calculateStorageMass('testnet-10', [Number(input)], values.map(Number))
      const fee = input - values.reduce((sum, value) => sum + value, 0n)
      expect(fee).toBeGreaterThanOrEqual(storageMass * 100n)
      expect(values[0]).toBe(seatInput(STAKE, 6))
    }
    expect(games.state('room')!.stage).toBe('signing')
  })

  it('closes the game at once when a bot cannot pay its entry', async () => {
    const games = service()
    const players = await seated(games, 1, 1)
    vi.spyOn(chain, 'submit').mockRejectedValue(new Error('node unavailable'))
    await players[0].act(games, chain, games.state('room')!)
    expect(closed).toEqual([{ kind: 'cancelled', txid: null }])
    expect(games.holdsFunds('room')).toBe(false)
  })

  it('never shows an unopened number in the public state', async () => {
    const games = service()
    const players = await seated(games, 1, 2)
    await begin(games, players)
    games.beginRound('room', 1)
    const saved = store.find('room') as CovenantGame
    const shown = JSON.stringify(games.state('room'))
    for (const secret of [saved.serverSecret, ...saved.seats.flatMap((s) => (s.secret ? [s.secret] : []))]) {
      expect(shown).not.toContain(numberOf(secret, 2))
    }
    expect(shown).not.toContain(numberOf(saved.serverSecret, 0))
    expect(saved.seats[0].secret).toBeNull()
    expect(JSON.stringify(saved)).not.toContain(numberOf(players[0].record.secret, 1))
  })

  it('a shooter who is gone loses and the survivors get the stake', async () => {
    const { games, players, pot } = await clickFirst(service, 3)
    players[1].goneFrom = 2
    const shot = playRound(games, players, 2)
    await until(() => games.state('room')!.missed === 2)
    await games.tick()
    expect(closed).toEqual([]) // they still have the answer window
    chain.daa += ANSWER_WINDOW + 1
    await games.tick()
    expect(await shot).toEqual({ died: true, randomness: '' })
    expect(closed).toMatchObject([{ kind: 'missed' }])
    expect(await balance(players[0].address)).toBe(pot.survivorAmount)
    expect(await balance(players[2].address)).toBe(pot.survivorAmount)
    expect(await balance(players[1].address)).toBe(0n)
    expect(await balance(HOUSE)).toBe(pot.amount - BigInt(pot.terms.settleFee) - STEP_FEE - pot.survivorAmount * 2n)
    expect(await games.settle('room')).toBe(closed[0].txid)
  })

  it('a player who is gone while someone else shoots loses nothing', async () => {
    const { games, players } = await clickFirst(service, 3)
    players[0].goneFrom = 2
    players[2].goneFrom = 2
    const shot = await playRound(games, players, 2)
    expect(shot).not.toBeNull()
    expect(games.state('room')!.missed).toBeNull()
  })

  it('a shooter who comes back after being reported has still lost', async () => {
    const { games, players } = await clickFirst(service, 2)
    players[1].goneFrom = 2
    void playRound(games, players, 2)
    await until(() => games.state('room')!.missed === 2)
    players[1].goneFrom = Infinity
    await everyoneActs(games, players)
    games.shoot('room', players[1].address, 2, numberOf(players[1].record.secret, 2))
    expect(games.state('room')!.open.shots).toHaveLength(1)
  })

  it('a connected shooter reported by mistake answers on chain and the game goes on', async () => {
    const { games, players, pot } = await clickFirst(service, 2)
    players[1].goneFrom = 2 // the server never hears them
    const shot = playRound(games, players, 2)
    await until(() => games.state('room')!.missed === 2)
    const record = players[1].record
    const game = { pot, joinId: record.potTxid!, secret: record.secret, seat: 1, open: games.state('room')!.open }
    const online = { daaScore: chain.daa, onlineSince: chain.daa - 5_000, decidedSince: null }
    const move = stepIn(game, await coinsOf(pot), online)!
    expect(move.spend.entry).toBe('answer')
    await broadcast(move.coin, move.spend)
    await games.tick()
    const result = (await shot)!
    expect(games.state('room')!.missed).toBeNull()
    players[1].goneFrom = Infinity
    if (!result.died) await playToDeath(games, players, 3)
    await games.settle('room')
    expect(closed).toMatchObject([{ kind: 'resolve' }])
    expect((await balance(players[0].address)) + (await balance(players[1].address))).toBe(pot.survivorAmount)
  })

  it('disproves a false report made by another player about a shot that was taken', async () => {
    const { games, players, pot } = await clickFirst(service, 2)
    const report = async () => {
      const [coin] = await coinsOf(pot)
      await broadcast(coin, missedSpend(pot, { at: 'pot', answered: 0 }, coin.amount, 1, games.state('room')!.open))
    }
    games.beginRound('room', 2)
    await report()
    chain.daa += ANSWER_WINDOW + 1
    await games.tick()
    const [back] = await coinsOf(pot)
    expect(findStakes(pot, players[0].record.potTxid!, [back])!.place).toEqual({ at: 'pot', answered: 1 })
    expect(closed).toEqual([])
    await playToDeath(games, players, 2)
    await games.settle('room')
    expect(closed).toMatchObject([{ kind: 'resolve' }])
  })

  it('still pays by outcome when the false report comes after the fatal shot', async () => {
    const { games, players, pot } = await clickFirst(service, 2)
    const death = await playToDeath(games, players, 2)
    const [coin] = await coinsOf(pot)
    await broadcast(coin, missedSpend(pot, { at: 'pot', answered: 0 }, coin.amount, 1, games.state('room')!.open))
    expect(await games.settle('room')).toBeNull() // answers first
    await games.tick()
    expect(closed).toMatchObject([{ kind: 'resolve' }])
    expect(await balance(players[(death - 1) % 2].address)).toBe(0n)
    expect(await balance(players[death % 2].address)).toBe(pot.survivorAmount)
  })

  it('does not pay out on a report about a shooter it has not missed', async () => {
    const { games, players, pot } = await clickFirst(service, 2)
    games.beginRound('room', 2)
    const [coin] = await coinsOf(pot)
    await broadcast(coin, missedSpend(pot, { at: 'pot', answered: 0 }, coin.amount, 2, games.state('room')!.open))
    chain.daa += ANSWER_WINDOW + 1
    await games.tick()
    expect(closed).toEqual([])
    expect((await playRound(games, players, 2))).not.toBeNull()
    await games.tick()
    expect((await coinsOf(pot))[0].address).toBe(pot.pots[2].address)
  })

  it('refunds after the deadline even when an answered shot cannot be read', async () => {
    const { games, players, pot } = await clickFirst(service, 2)
    players[1].goneFrom = 2
    void playRound(games, players, 2)
    await until(() => games.state('room')!.missed === 2)
    const { record } = players[1]
    const game = { pot, joinId: record.potTxid!, secret: record.secret, seat: 1, open: games.state('room')!.open }
    const move = stepIn(game, await coinsOf(pot), { daaScore: chain.daa, onlineSince: 0, decidedSince: null })!
    await broadcast(move.coin, move.spend)
    chain.signatureScript = async () => { throw new Error('API down') }
    await games.tick()
    expect(closed).toEqual([])
    chain.daa = pot.terms.refundDaa + 1
    await games.tick()
    expect(closed).toMatchObject([{ kind: 'refund' }])
  })

  it('gives every stake back when someone is not there at the start', async () => {
    const games = service()
    const players = await seated(games, 2, 1)
    players[1].goneFrom = 0
    await fundPot(games, players)
    await everyoneActs(games, players)
    expect(await games.ready('room')).toBe(false)
    expect(closed).toMatchObject([{ kind: 'calledOff' }])
    const pot = games.potOf('room')!
    for (const p of players) expect(await balance(p.address)).toBe((pot.amount - BigInt(pot.terms.settleFee)) / 3n)
  })

  it('refunds everyone after the deadline when the game stopped', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await begin(games, players)
    const pot = games.potOf('room')!
    chain.daa = pot.terms.refundDaa + 1
    await games.tick()
    expect(closed).toMatchObject([{ kind: 'refund' }])
    for (const p of players) expect(await balance(p.address)).toBe((pot.amount - BigInt(pot.terms.settleFee)) / 2n)
  })

  it('resumes a funded game after a restart and finishes it', async () => {
    const { players } = await clickFirst(service, 2, 1)
    const after = service()
    expect(after.resume().map((g) => g.stage)).toEqual(['playing'])
    expect(await after.ready('room')).toBe(true)
    await playToDeath(after, players, 2)
    await after.settle('room')
    expect(closed.at(-1)).toMatchObject({ kind: 'resolve' })
  })

  it('finishes a reported miss after a restart', async () => {
    const { games, players } = await clickFirst(service, 2)
    players[1].goneFrom = 2
    chain.failNext = 'reject' // the report itself never arrived
    void playRound(games, players, 2)
    await until(() => games.state('room')!.missed === 2)
    const after = service()
    after.resume()
    const shot = after.fire('room', 2)
    await after.tick()
    chain.daa += ANSWER_WINDOW + 1
    await after.tick()
    expect(await shot).toMatchObject({ died: true })
    expect(closed).toMatchObject([{ kind: 'missed' }])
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
    await begin(games, players)
    await playToDeath(games, players)
    chain.failNext = 'reject'
    expect(await games.settle('room')).toBeNull()
    expect(games.cancel('room')).toBe(false)
    expect(await games.settle('room')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('keeps watching when a node briefly does not show the pot', async () => {
    const games = service()
    const players = await seated(games, 2, 0)
    await begin(games, players)
    const pot = games.potOf('room')!
    const [key, hidden] = [...chain.utxos].find(([, u]) => u.address === pot.pots[0].address)!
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
    await begin(games, players)
    await playToDeath(games, players)
    chain.failNext = 'lost-reply'
    expect(await games.settle('room')).toBeNull()
    await games.tick()
    expect(closed).toMatchObject([{ kind: 'resolve', txid: expect.stringMatching(/^[0-9a-f]{64}$/) }])
    expect(games.holdsFunds('room')).toBe(false)
  })

  it('refuses shots that are early, out of turn, or wrong', async () => {
    const games = service()
    const [a, b] = await seated(games, 2, 0)
    await begin(games, [a, b])
    const shoot = (p: Player, round: number, k = round) => games.shoot('room', p.address, round, numberOf(p.record.secret, k))
    const shots = () => games.state('room')!.open.shots.length
    shoot(a, 1) // round not begun
    games.beginRound('room', 1)
    shoot(a, 1) // trigger not pulled
    void games.fire('room', 1)
    shoot(b, 1) // not their turn
    expect(shots()).toBe(0)
    expect(() => shoot(a, 1, 2)).toThrow(/does not match/)
    expect(() => games.shoot('room', address(), 1, numberOf(a.record.secret, 1))).toThrow(/no seat/)
    shoot(a, 1)
    expect(shots()).toBe(1)
  })

  it('refuses a copied commitment', async () => {
    const games = service()
    const [a, b] = await seated(games, 2, 0)
    await a.act(games, chain, games.state('room')!)
    await expect(games.commit('room', b.address, hashesOf(a.record.secret))).rejects.toThrow(/already used/)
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
    return { state, record: players[0].record, others: players.slice(1), expected }
  }

  it('accepts honest terms and refuses every altered one', async () => {
    const { state, record, expected } = await signing()
    expect(rejectTerms(state, record, expected)).toBeNull()
    const t = state.terms!
    const bad: Array<Partial<typeof t>> = [
      { payoutAddresses: [HOUSE, t.payoutAddresses[1]] }, { payoutAddresses: [t.payoutAddresses[0], HOUSE] },
      { seatHashes: [t.seatHashes[1], t.seatHashes[1]] }, { seatHashes: [t.seatHashes[0], t.seatHashes[0]] },
      { stake: '1' }, { settleFee: '900000000' }, { stepFee: '1' }, { houseBps: 5000 }, { network: 'mainnet' },
      { refundDaa: chain.daa + 10 }, { refundDaa: chain.daa + 10_000_000 },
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
    const coin = { transactionId: 'ab', index: 0, address: pot.pots[0].address, amount: pot.amount, blockDaaScore: 900 }
    const funded = (change: Partial<ChainCoin>) => potIsFunded(pot, 'ab', [{ ...coin, ...change }], 1000)
    expect(funded({})).toBe(true)
    expect(potIsFunded(pot, 'ab', [], 1000)).toBe(false)
    expect(funded({ amount: pot.amount - 1n })).toBe(false)
    expect(funded({ blockDaaScore: 950 })).toBe(false)
    expect(funded({ transactionId: 'cd' })).toBe(false)
  })

  it('the join a player signs is the transaction the server sends, in the wallet format', async () => {
    const { state } = await signing()
    const pot = buildPot(state.terms!)
    const json = joinTransaction(pot, state.seats.map((s) => s.coin!), state.joinId!)
    const tx = wasm.Transaction.deserializeFromSafeJSON(JSON.stringify(json))
    const spec: TxSpec = {
      inputs: state.seats.map((s, i) => ({ ...s.coin!, signatureScript: '', sigOpCount: 1, amount: BigInt(state.seatInput), scriptHex: pot.payoutScripts[i], address: s.address })),
      outputs: [{ scriptHex: pot.pots[0].scriptHex, value: pot.amount }],
      lockTime: 0n,
    }
    tx.finalize()
    expect(tx.id).toBe(await kaspaChain.transactionId(spec))
    expect(tx.outputs[0].scriptPublicKey.script).toBe(pot.pots[0].scriptHex)
  })

  it('opens nothing for a pot that differs from the one it signed', async () => {
    const { state, record, others, expected } = await signing()
    const openings = state.seats.map((x) => numberOf(x.address === expected.address ? record.secret : others[0].record.secret, 0))
    const saved = store.find('room') as CovenantGame
    const house = [numberOf(saved.serverSecret, 1)]
    const playing: CovenantState = { ...state, stage: 'playing', potTxid: 'x', fired: 1, open: { openings, house, shots: [] } }
    const signed = { ...record, terms: state.terms!, potTxid: 'x' }
    const next = (s: Partial<CovenantState>, r: PlayerRecord = signed) => nextAction({ ...playing, ...s }, expected.address, r).kind
    expect(next({})).toBe('shoot')
    expect(next({ open: { openings: [null, null], house: [], shots: [] } })).toBe('open')
    expect(next({ open: { openings: [openings[0], null], house, shots: [] } })).toBe('wait')
    expect(next({ open: { openings: [openings[0], '00'.repeat(32)], house, shots: [] } })).toBe('wait')
    expect(next({ open: { openings, house: [], shots: [] } })).toBe('wait')
    expect(next({ open: { openings, house: ['00'.repeat(32)], shots: [] } })).toBe('wait')
    expect(next({ fired: 0 })).toBe('wait')
    const early = { openings, house: [house[0], numberOf(saved.serverSecret, 2), numberOf(saved.serverSecret, 3)], shots: [] }
    expect(next({ fired: 3, open: early })).toBe('wait') // rounds 1 and 2 were never shown
    expect(next({ missed: 1 })).toBe('wait')
    expect(next({ terms: { ...state.terms!, refundDaa: 5 } })).toBe('wait')
    expect(next({}, { ...signed, potTxid: undefined })).toBe('verify-pot')
  })

  it('a browser steps in only for real stakes, and only when it should', async () => {
    const { state, record } = await signing()
    const pot = buildPot(state.terms!)
    const coin = (address: string, amount: bigint, transactionId = 'cd'): ChainCoin => ({ transactionId, index: 0, address, amount, blockDaaScore: 10_000 })
    const step = STEP_FEE
    const miss = coin(pot.missed[0].address, pot.amount - step)
    const game = { pot, joinId: 'ab', secret: record.secret, seat: 0, open: { openings: [null, null], house: [], shots: [] } }
    const at = (coins: ChainCoin[], clock: Partial<Parameters<typeof stepIn>[2]> = {}, seat = 0) =>
      stepIn({ ...game, seat }, coins, { daaScore: 10_100, onlineSince: 5_000, decidedSince: null, ...clock })?.spend.entry ?? null

    expect(at([miss])).toBe('answer')
    expect(at([miss], { onlineSince: null })).toBeNull() // was away: lost
    expect(at([miss], { onlineSince: 10_050 })).toBeNull() // came back after the report
    expect(at([miss], { onlineSince: 9_990 })).toBe('answer')
    expect(at([miss, coin(pot.pots[1].address, pot.amount - 2n * step)])).toBe('answer') // a decoy does not hide it
    const shot = numberOf(record.secret, 1)
    const saw = { ...game, seat: 1, open: { ...game.open, shots: [shot] } }
    const away = { daaScore: 10_100, onlineSince: null, decidedSince: null }
    expect(stepIn(saw, [miss], away)!.spend.entry).toBe('answer') // the shot was taken; anyone proves it
    const kept = keepNumbers(pot.terms, saw.open, game.open)
    expect(kept.shots[0]).toBe(shot) // the server cannot take it back
    expect(keepNumbers(pot.terms, game.open, { ...game.open, shots: ['00'.repeat(32)] }).shots[0]).toBeUndefined()
    expect(at([coin(pot.missed[0].address, 1_000n)])).toBeNull() // bait, not the stakes
    expect(at([miss, coin(pot.pots[0].address, pot.amount, 'ab')])).toBeNull() // the stakes never moved
    expect(at([miss], {}, 1)).toBeNull() // not their shot, window still open
    expect(at([miss], { daaScore: 10_000 + ANSWER_WINDOW + 601 }, 1)).toBe('payout')
    expect(findStakes(pot, 'ab', [coin(pot.pots[1].address, pot.amount - 2n * step)])!.place).toEqual({ at: 'pot', answered: 1 })
    const start = coin(pot.pots[0].address, pot.amount, 'ab')
    expect(at([start], { daaScore: pot.terms.refundDaa })).toBeNull()
    expect(at([start], { daaScore: pot.terms.refundDaa + 601 })).toBe('refund')
    const rest = restTransaction(miss, answerSpend(pot, 1, miss.amount, numberOf(record.secret, 1)))
    expect(rest.transaction.outputs[0].amount).toBe(Number(pot.amount - 2n * step))
  })
})
