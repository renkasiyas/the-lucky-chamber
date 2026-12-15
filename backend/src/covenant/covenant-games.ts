// ABOUTME: Runs covenant games: collects commitments, funds the pot, opens reveals round by round, and closes
// ABOUTME: the pot by payout, forfeit or refund. The server never holds a player's unopened secret or keys.

import crypto from 'crypto'
import { logger } from '../utils/logger.js'
import type { Chain, TxSpec } from './chain.js'
import type { GameStore } from './game-store.js'
import {
  ROUNDS, SECRET_BYTES, buildPot, commitOf, deathRound, forfeitSettlement, refundSettlement, resolveSettlement,
  shardHashes, shardMatches, shardOf, shooterSeat, type OpenShards, type Pot, type PotTerms, type Settlement,
} from '../../../shared/covenant/pot.js'
import { scriptFromAddress } from '../../../shared/covenant/address.js'
import { isHex } from '../../../shared/covenant/bytes.js'
import { seatInput, settleFee } from '../../../shared/covenant/amounts.js'
import { type CovenantState, type Outpoint, type Stage } from '../../../shared/covenant/protocol.js'

interface GameSeat {
  index: number
  address: string
  botId: string | null
  /** bots: from the start. players: only if they release it to close a stalled game. */
  secret: string | null
  hashes: string[] | null
  coin: Outpoint | null
  signature: string | null
}

export interface CovenantGame {
  roomId: string
  stage: Stage
  stake: string
  houseBps: number
  serverSecret: string
  seats: GameSeat[]
  terms: PotTerms | null
  /** set, and saved, before the join is sent, so a crash in between can be reconciled */
  joinId: string | null
  joinSentAt: number | null
  funded: boolean
  open: OpenShards
  fired: number
  releaseRequestedAt: number | null
  /** the closing transaction last tried, saved before sending so a lost reply can be matched on chain */
  attempt: { kind: 'resolve' | 'forfeit' | 'refund'; txid: string } | null
  /** since when every check has found no pot output */
  absentSince: number | null
  decidedAt: number | null
  settlementSentAt: number | null
  result: CovenantState['result']
  /** true once the pot output is gone from the chain, or the game was called off before funding */
  finished: boolean
}

export interface GameSettings {
  network: string
  houseAddress: string
  /** DAA score from signing until all-but-one players may close a stalled game */
  forfeitDelay: number
  /** DAA score from signing until anyone may refund the pot */
  refundDelay: number
}

export interface GameEvents {
  changed(roomId: string, state: CovenantState): void
  funded(roomId: string, joinTxid: string): void
  closed(roomId: string, result: NonNullable<CovenantState['result']>): void
}

const FORFEIT_STEP = 600 // each further missing player delays the forfeit by a minute
const BOT_SPLIT_FEE = 300_000n
const COIN_WAIT_MS = 45_000
const JOIN_GRACE_MS = 60_000
/** How long a refused join must stay absent from the chain before the game is called off. */
const JOIN_GIVE_UP_MS = 5 * 60_000
/** How long connected players get to answer a release request before anyone's stake can be burned. */
const RELEASE_WINDOW_MS = 2 * 60_000
/** Without proof of the closing transaction, a pot must stay absent this long before we stop watching it. */
const ABSENT_MS = 30 * 60_000
const SETTLE_RETRY_MS = 30_000
/** A decided game is settled by the room once results are shown; after this the watcher does it. */
const SETTLE_FALLBACK_MS = 120_000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

export class CovenantGames {
  private games = new Map<string, CovenantGame>()
  private pots = new Map<string, Pot>()
  private queues = new Map<string, Promise<unknown>>()
  private waiters = new Map<string, Set<() => void>>()
  private timer: NodeJS.Timeout | null = null
  private watching = false
  private readonly startedAt = Date.now()

  constructor(
    private chain: Chain,
    private store: GameStore,
    private settings: GameSettings,
    private events: GameEvents,
    private pollMs = 3000
  ) {}

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /** Loads unfinished games. Anything that never reached the chain is called off. */
  resume(): CovenantGame[] {
    for (const game of this.store.unfinished()) {
      this.games.set(game.roomId, game)
      if (!game.joinId) this.callOff(game)
    }
    return [...this.games.values()]
  }

  watch(intervalMs = 10_000): void {
    this.timer = setInterval(() => void this.tick(), intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  has(roomId: string): boolean {
    return this.games.has(roomId)
  }

  /** True from the moment the join may be on chain until the pot is spent. */
  holdsFunds(roomId: string): boolean {
    const game = this.games.get(roomId)
    return !!game && !game.finished && game.joinId !== null && game.joinSentAt !== null
  }

  state(roomId: string): CovenantState | null {
    const game = this.games.get(roomId) ?? this.store.find(roomId)
    return game ? this.publicState(game) : null
  }

  async start(room: { id: string; seats: Array<{ index: number; address: string; botId: string | null }>; stake: bigint; houseBps: number }): Promise<void> {
    if (this.games.has(room.id)) return
    const secret = () => crypto.randomBytes(SECRET_BYTES).toString('hex')
    const game: CovenantGame = {
      roomId: room.id, stage: 'committing', stake: room.stake.toString(), houseBps: room.houseBps, serverSecret: secret(),
      seats: room.seats.map((s) => {
        const own = s.botId ? secret() : null
        return { ...s, secret: own, hashes: own ? shardHashes(own) : null, coin: null, signature: null }
      }),
      terms: null, joinId: null, joinSentAt: null, funded: false,
      open: { server: [], seats: room.seats.map(() => []) },
      fired: 0, releaseRequestedAt: null, attempt: null, absentSince: null, decidedAt: null, settlementSentAt: null, result: null, finished: false,
    }
    settleFee(game.seats.length) // throws on an unsupported seat count
    this.games.set(room.id, game)
    this.changed(game)
    await Promise.all(game.seats.filter((s) => s.botId).map((s) => this.fundBot(game, s)))
    await this.exclusive(game, () => this.advance(game))
  }

  /** Before funding nobody has paid into the pot, so calling a game off needs no transaction. */
  cancel(roomId: string): boolean {
    const game = this.games.get(roomId)
    if (!game || game.finished) return true
    if (this.holdsFunds(roomId)) return false
    this.callOff(game)
    return true
  }

  // ── player messages ────────────────────────────────────────────────────────

  async commit(roomId: string, address: string, hashes: unknown): Promise<void> {
    const game = this.require(roomId)
    const seat = this.playerSeat(game, address)
    if (game.stage !== 'committing') throw new Error('Commitments are closed')
    if (!Array.isArray(hashes) || hashes.length !== ROUNDS || !hashes.every((h) => isHex(h, 32))) throw new Error('Invalid commitment')
    if (seat.hashes) {
      if (commitOf(seat.hashes) === commitOf(hashes)) return
      throw new Error('This seat already committed')
    }
    if (game.seats.some((s) => s.hashes && commitOf(s.hashes) === commitOf(hashes))) throw new Error('Commitment already used')
    const coin = await this.findCoin(game, seat, COIN_WAIT_MS)
    if (!coin) throw new Error('Your entry coin has not reached the network yet. Try again in a moment.')
    await this.exclusive(game, async () => {
      if (game.stage !== 'committing' || seat.hashes) return
      seat.coin = coin
      seat.hashes = hashes
      this.changed(game)
      await this.advance(game)
    })
  }

  async sign(roomId: string, address: string, signature: unknown): Promise<void> {
    const game = this.require(roomId)
    const seat = this.playerSeat(game, address)
    if (typeof signature !== 'string' || !/^41[0-9a-f]{128}81$/.test(signature)) throw new Error('Invalid entry signature')
    await this.exclusive(game, async () => {
      if (game.stage !== 'signing' || seat.signature) return
      seat.signature = signature
      this.changed(game)
      await this.advance(game)
    })
  }

  reveal(roomId: string, address: string, round: unknown, shard: unknown): void {
    const game = this.require(roomId)
    const seat = this.playerSeat(game, address)
    if (game.stage !== 'playing' || typeof round !== 'number' || typeof shard !== 'string') return
    if (round !== game.open.server.length || game.open.seats[seat.index][round - 1]) return
    // The shooter opens first, after the trigger; everyone else follows. This keeps the last word away from
    // the only player who could be hurt by it.
    const shooter = shooterSeat(game.seats.length, round)
    if (seat.index === shooter ? game.fired < round : !game.open.seats[shooter][round - 1]) return
    if (!shardMatches(seat.hashes!, round, shard)) throw new Error('The reveal does not match your commitment')
    this.openShard(game, seat.index, round, shard)
  }

  release(roomId: string, address: string, secret: unknown): void {
    const game = this.require(roomId)
    const seat = this.playerSeat(game, address)
    if (game.stage !== 'playing' || game.releaseRequestedAt === null || seat.secret) return
    if (!isHex(secret, SECRET_BYTES) || commitOf(shardHashes(secret)) !== commitOf(seat.hashes!)) throw new Error('Invalid secret')
    seat.secret = secret
    // A released secret can also complete the rounds this player still owed.
    for (let r = game.open.seats[seat.index].length + 1; r <= game.open.server.length; r++) {
      game.open.seats[seat.index][r - 1] = shardOf(secret, r)
    }
    this.changed(game)
  }

  // ── rounds ─────────────────────────────────────────────────────────────────

  /** The house opens its shard before the trigger, so it can never react to a player's. */
  beginRound(roomId: string, round: number): void {
    const game = this.require(roomId)
    if (game.stage !== 'playing' || game.open.server.length >= round) return
    if (game.open.server.length !== round - 1) throw new Error(`round ${round} opened out of order`)
    game.open.server.push(shardOf(game.serverSecret, round))
    this.changed(game)
  }

  /** Waits until every seat opened this round. Null means the pot was closed another way first. */
  async fire(roomId: string, round: number): Promise<{ died: boolean; randomness: string } | null> {
    const game = this.require(roomId)
    if (game.fired < round) {
      game.fired = round
      this.changed(game)
    }
    for (;;) {
      if (game.stage !== 'playing') return null
      this.openBots(game, round)
      if (this.roundComplete(game, round)) {
        const pot = this.pot(game)
        const died = deathRound(pot, { server: game.open.server.slice(0, round), seats: game.open.seats.map((s) => s.slice(0, round)) }) === round
        if (died && game.decidedAt === null) {
          game.decidedAt = Date.now()
          this.changed(game)
        }
        return { died, randomness: game.open.server[round - 1] }
      }
      await this.nextChange(roomId)
    }
  }

  potOf(roomId: string): Pot | null {
    const game = this.games.get(roomId) ?? this.store.find(roomId)
    return game?.terms ? this.pot(game) : null
  }

  /** Pays the survivors. Safe to call again; the watcher retries until the pot is spent. */
  async settle(roomId: string): Promise<string | null> {
    const game = this.require(roomId)
    await this.exclusive(game, () => this.close(game))
    return game.result?.txid ?? null
  }

  // ── watcher ────────────────────────────────────────────────────────────────

  /** Drives every unfinished funded game towards a spent pot. */
  async tick(): Promise<void> {
    if (this.watching) return
    this.watching = true
    try {
      for (const game of [...this.games.values()]) {
        if (game.finished || !game.joinId || game.joinSentAt === null) continue
        await this.exclusive(game, () => this.reconcile(game)).catch((err) =>
          logger.error('Covenant game check failed', { roomId: game.roomId, error: message(err) })
        )
      }
    } finally {
      this.watching = false
    }
  }

  private async reconcile(game: CovenantGame): Promise<void> {
    const potExists = await this.potExists(game)
    if (!game.funded) {
      if (potExists) return this.markFunded(game)
      if (Date.now() - game.joinSentAt! < JOIN_GRACE_MS) return
      // Give up only when the node refuses the join again and there is still no pot. A join that is merely
      // slow to confirm is accepted, or reported as already known, and the game keeps waiting for it.
      try {
        await this.chain.submit(this.joinTx(game))
      } catch (err) {
        if (/already|timeout|timed out|disconnect|connection|not connected/i.test(message(err))) return
        if (await this.potExists(game)) return this.markFunded(game)
        if (Date.now() - game.joinSentAt! < JOIN_GIVE_UP_MS) return
        logger.warn('Covenant join refused, game called off', { roomId: game.roomId, error: message(err) })
        this.callOff(game)
      }
      return
    }
    if (!potExists) return this.reconcileAbsentPot(game)
    if (game.absentSince !== null) {
      game.absentSince = null
      this.store.save(game)
    }
    if (game.result) {
      if (Date.now() - (game.settlementSentAt ?? 0) > SETTLE_RETRY_MS) await this.close(game)
      return
    }
    if (game.decidedAt !== null) {
      if (Date.now() - game.decidedAt > SETTLE_FALLBACK_MS) await this.close(game)
      return
    }
    const daa = await this.chain.daaScore()
    if (game.releaseRequestedAt === null && daa >= game.terms!.forfeitDaa[game.seats.length - 2]) {
      game.releaseRequestedAt = Date.now()
      this.changed(game)
    }
    if (game.releaseRequestedAt !== null) await this.close(game, daa)
  }

  /**
   * A missing pot output may mean "spent" or only that this node is behind. Stop watching when a payout from
   * our closing transaction is on chain, or when the pot has stayed missing for a long time.
   */
  private async reconcileAbsentPot(game: CovenantGame): Promise<void> {
    const closing = game.result?.txid ? game.result : game.attempt
    if (closing && (await this.paidBy(game, closing.txid!))) {
      game.result = closing
      return this.finish(game)
    }
    if (game.absentSince === null) {
      game.absentSince = Date.now()
      this.store.save(game)
    }
    if (Date.now() - game.absentSince < ABSENT_MS) return
    logger.warn('Covenant pot was closed by a transaction this server did not send', { roomId: game.roomId, pot: this.pot(game).address })
    game.result ??= { kind: deathRound(this.pot(game), game.open) !== null ? 'resolve' : 'refund', txid: null }
    this.finish(game)
  }

  private async paidBy(game: CovenantGame, txid: string): Promise<boolean> {
    for (const address of [...game.terms!.payoutAddresses, game.terms!.houseAddress]) {
      if ((await this.chain.coins(address)).some((c) => c.transactionId === txid)) return true
    }
    return false
  }

  /** Counted from this process's start too, so time spent offline never uses up a player's chance to answer. */
  private releaseWindowOver(game: CovenantGame): boolean {
    return game.releaseRequestedAt !== null && Date.now() - Math.max(game.releaseRequestedAt, this.startedAt) >= RELEASE_WINDOW_MS
  }

  /** Picks the best closing the opened secrets and the clock allow, and sends it. */
  private async close(game: CovenantGame, knownDaa?: number): Promise<void> {
    if (game.finished || !game.funded) return
    const choice = this.chooseSettlement(game, knownDaa ?? (await this.chain.daaScore()))
    if (!choice) return
    const { kind, settlement } = choice
    const tx: TxSpec = {
      inputs: [{ transactionId: game.joinId!, index: 0, signatureScript: settlement.signatureScriptHex, sigOpCount: settlement.sigOpCount }],
      outputs: settlement.outputs,
      lockTime: settlement.lockTime,
    }
    const firstSend = game.result === null
    game.attempt = { kind, txid: await this.chain.transactionId(tx) }
    this.store.save(game)
    let txid: string
    try {
      txid = await this.chain.submit(tx)
    } catch (err) {
      // It may still have been accepted; the watcher looks for this transaction's payouts and retries if needed.
      logger.error('Covenant settlement was not confirmed by the node; it will be checked and retried', { roomId: game.roomId, kind, error: message(err) })
      return
    }
    game.result = { kind, txid }
    game.stage = 'closed'
    game.settlementSentAt = Date.now()
    this.changed(game)
    logger.info('Covenant pot closed', { roomId: game.roomId, kind, entry: settlement.entry, txid })
    if (firstSend) this.events.closed(game.roomId, game.result)
  }

  private chooseSettlement(game: CovenantGame, daa: number): { kind: 'resolve' | 'forfeit' | 'refund'; settlement: Settlement } | null {
    const pot = this.pot(game)
    const open = this.knownShards(game)
    if (deathRound(pot, open) !== null) {
      const hashes = { server: shardHashes(game.serverSecret), seats: game.seats.map((s) => s.hashes!) }
      return { kind: 'resolve', settlement: resolveSettlement(pot, hashes, open) }
    }
    const secrets = game.seats.map((s) => s.secret)
    const released = secrets.filter(Boolean).length
    if (this.releaseWindowOver(game) && released > 0 && released < pot.seats && daa > pot.terms.forfeitDaa[released - 1]) {
      return { kind: 'forfeit', settlement: forfeitSettlement(pot, game.serverSecret, secrets) }
    }
    return daa > pot.terms.refundDaa ? { kind: 'refund', settlement: refundSettlement(pot) } : null
  }

  /** Opened shards, extended by released secrets once a stalled game is being closed. */
  private knownShards(game: CovenantGame): OpenShards {
    if (game.releaseRequestedAt === null) return game.open
    const all = (secret: string) => Array.from({ length: ROUNDS }, (_, i) => shardOf(secret, i + 1))
    return { server: all(game.serverSecret), seats: game.seats.map((s, i) => (s.secret ? all(s.secret) : game.open.seats[i])) }
  }

  // ── funding ────────────────────────────────────────────────────────────────

  private async advance(game: CovenantGame): Promise<void> {
    if (game.stage === 'committing') {
      if (game.seats.some((s) => !s.hashes || !s.coin)) return
      const n = game.seats.length
      const daa = await this.chain.daaScore()
      game.terms = {
        network: this.settings.network, stake: game.stake, fee: settleFee(n).toString(), houseBps: game.houseBps,
        serverCommit: commitOf(shardHashes(game.serverSecret)),
        commits: game.seats.map((s) => commitOf(s.hashes!)),
        payoutAddresses: game.seats.map((s) => s.address),
        houseAddress: this.settings.houseAddress,
        forfeitDaa: Array.from({ length: n - 1 }, (_, i) => daa + this.settings.forfeitDelay + FORFEIT_STEP * (n - 2 - i)),
        refundDaa: daa + this.settings.refundDelay,
      }
      game.joinId = await this.chain.transactionId(this.joinTx(game))
      game.stage = 'signing'
      for (const seat of game.seats) {
        if (seat.botId) seat.signature = await this.chain.signAsBot(this.joinTx(game), seat.index, seat.botId, true)
      }
      this.changed(game)
    }
    if (game.stage !== 'signing' || game.joinSentAt !== null || game.seats.some((s) => !s.signature)) return
    game.joinSentAt = Date.now()
    this.store.save(game)
    try {
      await this.chain.submit(this.joinTx(game))
    } catch (err) {
      logger.error('Covenant join was not accepted', { roomId: game.roomId, error: message(err) })
      // A lost reply is possible, so only the chain decides; the watcher calls the game off if no pot appears.
    }
    // Wait for the pot itself: opening reveals on an unconfirmed join would let a loser respend their entry.
    for (let tries = 0; tries < 10; tries++) {
      if (await this.potExists(game).catch(() => false)) return this.markFunded(game)
      await sleep(this.pollMs)
    }
  }

  private markFunded(game: CovenantGame): void {
    if (game.funded) return
    game.funded = true
    game.stage = 'playing'
    this.changed(game)
    logger.info('Covenant pot funded', { roomId: game.roomId, joinTxid: game.joinId, pot: this.pot(game).address })
    this.events.funded(game.roomId, game.joinId!)
  }

  private joinTx(game: CovenantGame): TxSpec {
    const pot = this.pot(game)
    const amount = this.seatAmount(game)
    return {
      inputs: game.seats.map((s, i) => ({
        ...s.coin!, signatureScript: s.signature ?? '', sigOpCount: 1, amount, scriptHex: pot.payoutScripts[i], address: s.address,
      })),
      outputs: [{ scriptHex: pot.scriptHex, value: pot.amount }],
      lockTime: 0n,
    }
  }

  private seatAmount(game: CovenantGame): bigint {
    return seatInput(BigInt(game.stake), game.seats.length)
  }

  private async findCoin(game: CovenantGame, seat: GameSeat, waitMs: number): Promise<Outpoint | null> {
    const until = Date.now() + waitMs
    for (;;) {
      const used = new Set([...this.games.values()].filter((g) => !g.finished).flatMap((g) => g.seats.flatMap((s) => (s.coin ? [key(s.coin)] : []))))
      const coin = (await this.chain.coins(seat.address)).find((c) => c.amount === this.seatAmount(game) && !used.has(key(c)))
      if (coin) return { transactionId: coin.transactionId, index: coin.index }
      if (Date.now() >= until) return null
      await sleep(this.pollMs)
    }
  }

  private async fundBot(game: CovenantGame, seat: GameSeat): Promise<void> {
    const amount = this.seatAmount(game)
    let coin = await this.findCoin(game, seat, 0)
    if (!coin) {
      const scriptHex = scriptFromAddress(seat.address)
      const [source] = (await this.chain.coins(seat.address)).sort((a, b) => (a.amount > b.amount ? -1 : 1))
      const change = (source?.amount ?? 0n) - amount - BOT_SPLIT_FEE
      if (!source || change < 20_000_000n) throw new Error(`bot ${seat.botId} has no coin large enough to play`)
      const split: TxSpec = {
        inputs: [{ ...source, signatureScript: '', sigOpCount: 1, scriptHex, address: seat.address }],
        outputs: [{ scriptHex, value: amount }, { scriptHex, value: change }],
        lockTime: 0n,
      }
      split.inputs[0].signatureScript = await this.chain.signAsBot(split, 0, seat.botId!, false)
      await this.chain.submit(split)
      coin = await this.findCoin(game, seat, COIN_WAIT_MS)
      if (!coin) throw new Error(`bot ${seat.botId} entry coin did not confirm`)
    }
    seat.coin = coin
    this.changed(game)
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private openShard(game: CovenantGame, seat: number, round: number, shard: string): void {
    game.open.seats[seat][round - 1] = shard
    this.changed(game)
  }

  private openBots(game: CovenantGame, round: number): void {
    const shooter = shooterSeat(game.seats.length, round)
    const order = [shooter, ...game.seats.map((s) => s.index).filter((i) => i !== shooter)]
    for (const index of order) {
      const seat = game.seats[index]
      if (game.open.seats[index][round - 1]) continue
      if (index !== shooter && !game.open.seats[shooter][round - 1]) return
      if (seat.botId) this.openShard(game, index, round, shardOf(seat.secret!, round))
    }
  }

  private roundComplete(game: CovenantGame, round: number): boolean {
    return game.open.server.length >= round && game.open.seats.every((s) => !!s[round - 1])
  }

  private async potExists(game: CovenantGame): Promise<boolean> {
    const coins = await this.chain.coins(this.pot(game).address)
    return coins.some((c) => c.transactionId === game.joinId && c.index === 0)
  }

  private callOff(game: CovenantGame): void {
    game.result = { kind: 'cancelled', txid: null }
    this.finish(game)
  }

  private finish(game: CovenantGame): void {
    const announce = game.stage !== 'closed'
    game.stage = 'closed'
    game.finished = true
    // Signatures for a join that never happened must not outlive the game.
    if (!game.funded) game.seats.forEach((s) => (s.signature = null))
    this.changed(game)
    this.games.delete(game.roomId)
    this.pots.delete(game.roomId)
    this.queues.delete(game.roomId)
    if (announce) this.events.closed(game.roomId, game.result!)
  }

  private pot(game: CovenantGame): Pot {
    const cached = this.pots.get(game.roomId)
    if (cached) return cached
    if (!game.terms) throw new Error('the pot terms are not fixed yet')
    const pot = buildPot(game.terms)
    if (!game.finished) this.pots.set(game.roomId, pot)
    return pot
  }

  private require(roomId: string): CovenantGame {
    const game = this.games.get(roomId)
    if (!game) throw new Error('No open game in this room')
    return game
  }

  private playerSeat(game: CovenantGame, address: string): GameSeat {
    const seat = game.seats.find((s) => s.address === address && !s.botId)
    if (!seat) throw new Error('You have no seat in this game')
    return seat
  }

  /** Saves, wakes anyone waiting on the game, and publishes the public state. */
  private changed(game: CovenantGame): void {
    this.store.save(game)
    const waiting = this.waiters.get(game.roomId)
    this.waiters.delete(game.roomId)
    waiting?.forEach((wake) => wake())
    this.events.changed(game.roomId, this.publicState(game))
  }

  private nextChange(roomId: string): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(roomId) ?? new Set()
      set.add(resolve)
      this.waiters.set(roomId, set)
    })
  }

  private exclusive<T>(game: CovenantGame, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(game.roomId) ?? Promise.resolve()).then(work, work)
    this.queues.set(game.roomId, run.catch(() => undefined))
    return run
  }

  private publicState(game: CovenantGame): CovenantState {
    const round = game.open.server.length
    const shooter = round > 0 ? shooterSeat(game.seats.length, round) : -1
    const missing = game.seats.filter((s) => round > 0 && !game.open.seats[s.index][round - 1]).map((s) => s.index)
    return {
      roomId: game.roomId,
      stage: game.stage,
      serverHashes: shardHashes(game.serverSecret),
      seats: game.seats.map((s) => ({ index: s.index, address: s.address, hashes: s.hashes, coin: s.coin, signed: !!s.signature })),
      seatInput: this.seatAmount(game).toString(),
      terms: game.terms,
      joinId: game.joinId,
      potTxid: game.funded ? game.joinId : null,
      open: game.open,
      fired: game.fired,
      releaseRequested: game.releaseRequestedAt !== null,
      waitingFor: game.stage === 'playing' && game.fired >= round ? (missing.includes(shooter) ? [shooter] : missing) : [],
      result: game.result,
    }
  }
}

const key = (c: Outpoint) => `${c.transactionId}:${c.index}`
