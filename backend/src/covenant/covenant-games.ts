// ABOUTME: Runs covenant games: collects commitments, funds the pot, opens numbers round by round, and closes
// ABOUTME: the pot: survivors are paid when a shot kills or when a shooter is not there. The server never holds a player's unopened secret or keys.

import crypto from 'crypto'
import { logger } from '../utils/logger.js'
import type { Chain, Coin, TxSpec } from './chain.js'
import type { GameStore } from './game-store.js'
import {
  ANSWER_WINDOW, DRAWS, ROUNDS, SECRET_BYTES, allOpened, answerSpend, buildPot, callOffSpend, deathRound, hashesOf, isHashList, matches,
  missedSpend, numberOf, payoutSpend, refundSpend, resolveSpend, shooterSeat, shotFromAnswer,
  type OpenNumbers, type Place, type Pot, type PotTerms, type Spend,
} from '../../../shared/covenant/pot.js'
import { scriptFromAddress } from '../../../shared/covenant/address.js'
import { SETTLE_FEE, STEP_FEE, seatInput } from '../../../shared/covenant/amounts.js'
import { findStakes, watchedAddresses, type CovenantState, type Outpoint, type ResultKind, type Stage } from '../../../shared/covenant/protocol.js'

interface GameSeat {
  index: number
  address: string
  botId: string | null
  /** bots only; a player's secret never leaves their browser */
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
  open: OpenNumbers
  fired: number
  /** the round whose shooter was not there; cleared only if they answer on chain */
  missed: number | null
  /** not every player opened their first number, so the stakes go back */
  calledOff: boolean
  /** the transaction last tried, saved before sending so a lost reply can be matched on chain */
  attempt: { kind: ResultKind; txid: string } | null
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
  openingWindowMs: number
  shotWindowMs: number
  /** DAA score from signing until anyone may refund the pot */
  refundDelay: number
}

export interface GameEvents {
  changed(roomId: string, state: CovenantState): void
  funded(roomId: string, joinTxid: string): void
  closed(roomId: string, result: NonNullable<CovenantState['result']>): void
}

// Fresh bank-funded bots keep about 2 KAS change; its storage mass needs more than 0.003 KAS.
const BOT_SPLIT_FEE = 1_000_000n
const COIN_WAIT_MS = 45_000
const JOIN_GRACE_MS = 60_000
/** How long a refused join must stay absent from the chain before the game is called off. */
const JOIN_GIVE_UP_MS = 5 * 60_000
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
      if (!game.joinId) this.drop(game)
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
        return { ...s, secret: own, hashes: own ? hashesOf(own) : null, coin: null, signature: null }
      }),
      terms: null, joinId: null, joinSentAt: null, funded: false,
      open: { openings: room.seats.map(() => null), house: [], shots: [] },
      fired: 0, missed: null, calledOff: false, attempt: null, absentSince: null, decidedAt: null, settlementSentAt: null, result: null, finished: false,
    }
    if (game.seats.length < 2 || game.seats.length > ROUNDS) throw new Error('unsupported seat count')
    this.games.set(room.id, game)
    this.changed(game)
    await this.exclusive(game, () => this.advance(game))
  }

  /** Before funding nobody has paid into the pot, so calling a game off needs no transaction. */
  cancel(roomId: string): boolean {
    const game = this.games.get(roomId)
    if (!game || game.finished) return true
    if (this.holdsFunds(roomId)) return false
    this.drop(game)
    return true
  }

  // ── player messages ────────────────────────────────────────────────────────

  async commit(roomId: string, address: string, hashes: unknown): Promise<void> {
    const game = this.require(roomId)
    const seat = this.playerSeat(game, address)
    if (game.stage !== 'committing') throw new Error('Commitments are closed')
    if (!isHashList(hashes)) throw new Error('Invalid commitment')
    if (seat.hashes) {
      if (seat.hashes.join() === hashes.join()) return
      throw new Error('This seat already committed')
    }
    if (game.seats.some((s) => s.hashes?.some((h) => hashes.includes(h)))) throw new Error('Commitment already used')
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

  /** A player's first number: proof that their browser is there and has checked the pot. */
  openNumber(roomId: string, address: string, number: unknown): void {
    const game = this.require(roomId)
    const seat = this.playerSeat(game, address)
    if (game.stage !== 'playing' || game.calledOff || game.open.openings[seat.index]) return
    if (!matches(seat.hashes![0], number)) throw new Error('That number does not match your commitment')
    game.open.openings[seat.index] = number
    this.changed(game)
  }

  /** The shooter's own number for this round. Being there to send it is what keeps them in the game. */
  shoot(roomId: string, address: string, round: unknown, number: unknown): void {
    const game = this.require(roomId)
    const seat = this.playerSeat(game, address)
    if (game.stage !== 'playing' || typeof round !== 'number' || round !== game.open.house.length) return
    if (seat.index !== shooterSeat(game.seats.length, round) || game.fired < round || game.open.shots[round - 1]) return
    // Too late once reported: only an answer on chain counts from there.
    if (game.missed !== null) return
    if (!matches(seat.hashes![round], number)) throw new Error('That shot does not match your commitment')
    this.recordShot(game, round, number)
  }

  // ── rounds ─────────────────────────────────────────────────────────────────

  /** Waits for every player's first number. False means the game was called off and the stakes go back. */
  async ready(roomId: string): Promise<boolean> {
    const game = this.require(roomId)
    const deadline = Date.now() + this.settings.openingWindowMs
    while (!allOpened(game.open)) {
      if (game.stage !== 'playing') return false
      if (!game.calledOff && Date.now() >= deadline) {
        game.calledOff = true
        this.changed(game)
        logger.warn('Covenant game called off: not everyone was there at the start', { roomId })
        await this.exclusive(game, () => this.advancePot(game)).catch((err) => this.willRetry(game, err))
        continue
      }
      await this.nextChange(roomId, game.calledOff ? null : deadline - Date.now())
    }
    return !game.calledOff
  }

  /** The house opens its number before the trigger, so it can never react to a player's. */
  beginRound(roomId: string, round: number): void {
    const game = this.require(roomId)
    if (game.stage !== 'playing' || game.open.house.length >= Math.min(round, DRAWS)) return
    if (game.open.house.length !== round - 1 || !allOpened(game.open)) throw new Error(`round ${round} opened out of order`)
    game.open.house.push(numberOf(game.serverSecret, round))
    this.changed(game)
  }

  /**
   * Takes the shot. A shooter who is not there loses, and this returns once the survivors are paid. Null means
   * the pot was closed another way first.
   */
  async fire(roomId: string, round: number): Promise<{ died: boolean; randomness: string } | null> {
    const game = this.require(roomId)
    if (game.fired < round) {
      game.fired = round
      this.changed(game)
    }
    const shooter = game.seats[shooterSeat(game.seats.length, round)]
    if (round <= DRAWS && shooter.secret && !game.open.shots[round - 1]) this.recordShot(game, round, numberOf(shooter.secret, round))
    const deadline = Date.now() + this.settings.shotWindowMs
    for (;;) {
      if (round > DRAWS || game.open.shots[round - 1]) {
        const died = deathRound({ ...game.open, shots: game.open.shots.slice(0, round) }) === round
        return { died, randomness: game.open.house[Math.min(round, DRAWS) - 1] }
      }
      if (game.stage !== 'playing') return game.result?.kind === 'missed' ? { died: true, randomness: '' } : null
      if (game.missed === null && Date.now() >= deadline) {
        game.missed = round
        this.changed(game)
        logger.info('Shooter was not there', { roomId, round, seat: shooter.index })
        await this.exclusive(game, () => this.advancePot(game)).catch((err) => this.willRetry(game, err))
        continue
      }
      await this.nextChange(roomId, game.missed === null ? deadline - Date.now() : null)
    }
  }

  /** The round whose shooter was already reported gone; there is no trigger left to wait for. */
  missedRound(roomId: string): number | null {
    return this.games.get(roomId)?.missed ?? null
  }

  potOf(roomId: string): Pot | null {
    const game = this.games.get(roomId) ?? this.store.find(roomId)
    return game?.terms ? this.pot(game) : null
  }

  /** Pays the survivors. Safe to call again; the watcher retries until the pot is spent. */
  async settle(roomId: string): Promise<string | null> {
    const game = this.games.get(roomId)
    if (!game) return this.store.find(roomId)?.result?.txid ?? null
    game.decidedAt = 0 // results were shown, so the watcher may retry at once
    if (!game.result) await this.exclusive(game, () => this.advancePot(game))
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
    if (!game.funded) {
      if (await this.potExists(game)) return this.markFunded(game)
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
        this.drop(game)
      }
      return
    }
    const stakes = await this.stakes(game)
    if (!stakes) return this.reconcileAbsentPot(game)
    if (game.absentSince !== null) {
      game.absentSince = null
      this.store.save(game)
    }
    if (game.result && Date.now() - (game.settlementSentAt ?? 0) < SETTLE_RETRY_MS) return
    // The room settles a decided game itself once the last shot was shown; this is the fallback.
    if (stakes.place.at === 'pot' && !game.result && game.decidedAt !== null && Date.now() - game.decidedAt < SETTLE_FALLBACK_MS) return
    await this.advancePot(game, stakes)
  }

  /**
   * A missing pot output may mean "spent" or only that this node is behind. Stop watching when a payout from
   * our closing transaction is on chain, or when the pot has stayed missing for a long time.
   */
  private async reconcileAbsentPot(game: CovenantGame): Promise<void> {
    const closing = game.result?.txid ? game.result : game.attempt
    if (closing && (await this.paidBy(game, closing.txid!))) {
      game.result = { kind: closing.kind, txid: closing.txid }
      return this.finish(game)
    }
    if (game.absentSince === null) {
      game.absentSince = Date.now()
      this.store.save(game)
    }
    if (Date.now() - game.absentSince < ABSENT_MS) return
    logger.warn('Covenant pot was closed by a transaction this server did not send', { roomId: game.roomId, pot: this.pot(game).pots[0].address })
    game.result ??= { kind: this.likelyClosing(game), txid: null }
    this.finish(game)
  }

  private async paidBy(game: CovenantGame, txid: string): Promise<boolean> {
    for (const address of [...game.terms!.payoutAddresses, game.terms!.houseAddress]) {
      if ((await this.chain.coins(address)).some((c) => c.transactionId === txid)) return true
    }
    return false
  }

  private likelyClosing(game: CovenantGame): ResultKind {
    if (deathRound(game.open) !== null) return 'resolve'
    if (game.missed !== null) return 'missed'
    return game.calledOff ? 'calledOff' : 'refund'
  }

  private async stakes(game: CovenantGame): Promise<{ place: Place; coin: Coin } | null> {
    const pot = this.pot(game)
    const at = async (address: string) => (await this.chain.coins(address)).map((c) => ({ ...c, address }))
    const start = findStakes(pot, game.joinId!, await at(pot.pots[0].address))
    if (start) return start
    // Anyone can report a missed shot, not only this server, so look everywhere the script can move the stakes.
    return findStakes(pot, game.joinId!, (await Promise.all(watchedAddresses(pot).map(at))).flat())
  }

  /** Sends the next transaction this game needs, if any. Safe to repeat. */
  private async advancePot(game: CovenantGame, known?: { place: Place; coin: Coin }): Promise<void> {
    if (game.finished || !game.funded) return
    const stakes = known ?? (await this.stakes(game))
    if (!stakes) return
    const { place, coin } = stakes
    const daa = await this.chain.daaScore()
    if (game.missed !== null && place.at === 'pot' && place.answered === game.missed) {
      await this.takeAnswer(game, coin).catch((err) => logger.warn('Answered shot could not be read yet', { roomId: game.roomId, error: message(err) }))
      if (game.missed === null || daa <= this.pot(game).terms.refundDaa) return
    }
    const next = this.nextSpend(game, place, coin, daa)
    if (!next) return
    const { kind, spend } = next
    const tx: TxSpec = {
      inputs: [{ transactionId: coin.transactionId, index: coin.index, signatureScript: spend.signatureScriptHex, sigOpCount: 1, sequence: spend.sequence }],
      outputs: spend.outputs,
      lockTime: spend.lockTime,
    }
    game.attempt = { kind, txid: await this.chain.transactionId(tx) }
    this.store.save(game)
    let txid: string
    try {
      txid = await this.chain.submit(tx)
    } catch (err) {
      // It may still have been accepted; the watcher looks for its outputs and retries if needed.
      return this.willRetry(game, err, spend.entry)
    }
    logger.info('Covenant pot moved', { roomId: game.roomId, entry: spend.entry, txid })
    if (spend.entry.startsWith('missed') || spend.entry === 'answer') return
    const firstSend = game.result === null
    game.result = { kind, txid }
    game.stage = 'closed'
    game.settlementSentAt = Date.now()
    this.changed(game)
    if (firstSend) this.events.closed(game.roomId, game.result)
  }

  private nextSpend(game: CovenantGame, place: Place, coin: Coin, daa: number): { kind: ResultKind; spend: Spend } | null {
    const pot = this.pot(game)
    if (place.at === 'missed') {
      // Anyone can make this report. Disprove it if the shot was taken, and only confirm it if this server saw the miss.
      const shot = game.open.shots[place.round - 1]
      if (shot) return { kind: 'missed', spend: answerSpend(pot, place.round, coin.amount, shot) }
      if (game.missed !== place.round) return null
      return daa - coin.blockDaaScore > ANSWER_WINDOW ? { kind: 'missed', spend: payoutSpend(pot, place.round, coin.amount) } : null
    }
    if (deathRound(game.open) !== null) return { kind: 'resolve', spend: resolveSpend(pot, place, coin.amount, game.open) }
    if (game.calledOff && place.answered === 0) return { kind: 'calledOff', spend: callOffSpend(pot, coin.amount, numberOf(game.serverSecret, 0)) }
    if (daa > pot.terms.refundDaa) return { kind: 'refund', spend: refundSpend(pot, place.answered, coin.amount) }
    if (game.missed !== null) return { kind: 'missed', spend: missedSpend(pot, place, coin.amount, game.missed, game.open) }
    return null
  }

  /** The reported shooter was connected after all and shot on chain: read the shot and play on. */
  private async takeAnswer(game: CovenantGame, coin: Coin): Promise<void> {
    const round = game.missed!
    const script = await this.chain.signatureScript(coin.transactionId)
    const shot = script && shotFromAnswer(script)
    if (!matches(game.seats[shooterSeat(game.seats.length, round)].hashes![round], shot)) return
    logger.info('Shooter answered on chain', { roomId: game.roomId, round })
    game.missed = null
    this.recordShot(game, round, shot)
  }

  private willRetry(game: CovenantGame, err: unknown, entry?: string): void {
    logger.error('Covenant transaction was not confirmed by the node; it will be checked and retried', { roomId: game.roomId, entry, error: message(err) })
  }

  // ── funding ────────────────────────────────────────────────────────────────

  private async advance(game: CovenantGame): Promise<void> {
    if (game.stage === 'committing') {
      // The house spends nothing until every player has shown their entry coin.
      if (game.seats.some((s) => !s.botId && (!s.hashes || !s.coin))) return
      try {
        await Promise.all(game.seats.filter((s) => s.botId && !s.coin).map((s) => this.fundBot(game, s)))
      } catch (err) {
        logger.error('Bots could not enter; the game is off and nobody has paid', { roomId: game.roomId, error: message(err) })
        if (!game.finished) this.drop(game)
        return
      }
      if (game.finished || game.seats.some((s) => !s.hashes || !s.coin)) return
      game.terms = {
        network: this.settings.network, stake: game.stake, houseBps: game.houseBps,
        settleFee: SETTLE_FEE.toString(), stepFee: STEP_FEE.toString(),
        serverHashes: hashesOf(game.serverSecret),
        seatHashes: game.seats.map((s) => s.hashes!),
        payoutAddresses: game.seats.map((s) => s.address),
        houseAddress: this.settings.houseAddress,
        refundDaa: (await this.chain.daaScore()) + this.settings.refundDelay,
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
    // Wait for the pot itself: opening numbers on an unconfirmed join would let a loser respend their entry.
    for (let tries = 0; tries < 10; tries++) {
      if (await this.potExists(game).catch(() => false)) return this.markFunded(game)
      await sleep(this.pollMs)
    }
  }

  private markFunded(game: CovenantGame): void {
    if (game.funded) return
    game.funded = true
    game.stage = 'playing'
    for (const seat of game.seats) if (seat.secret) game.open.openings[seat.index] = numberOf(seat.secret, 0)
    this.changed(game)
    logger.info('Covenant pot funded', { roomId: game.roomId, joinTxid: game.joinId, pot: this.pot(game).pots[0].address })
    this.events.funded(game.roomId, game.joinId!)
  }

  private joinTx(game: CovenantGame): TxSpec {
    const pot = this.pot(game)
    const amount = this.seatAmount(game)
    return {
      inputs: game.seats.map((s, i) => ({
        ...s.coin!, signatureScript: s.signature ?? '', sigOpCount: 1, amount, scriptHex: pot.payoutScripts[i], address: s.address,
      })),
      outputs: [{ scriptHex: pot.pots[0].scriptHex, value: pot.amount }],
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

  private recordShot(game: CovenantGame, round: number, number: string): void {
    game.open.shots[round - 1] = number
    if (deathRound(game.open) !== null) game.decidedAt ??= Date.now()
    this.changed(game)
  }

  private async potExists(game: CovenantGame): Promise<boolean> {
    const coins = await this.chain.coins(this.pot(game).pots[0].address)
    return coins.some((c) => c.transactionId === game.joinId && c.index === 0)
  }

  private drop(game: CovenantGame): void {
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

  /** Resolves on the next change to the game, or after `timeoutMs` if given. */
  private nextChange(roomId: string, timeoutMs: number | null = null): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(roomId) ?? new Set()
      const timer = timeoutMs === null ? undefined : setTimeout(resolve, Math.max(0, timeoutMs))
      set.add(() => (clearTimeout(timer), resolve()))
      this.waiters.set(roomId, set)
    })
  }

  private exclusive<T>(game: CovenantGame, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(game.roomId) ?? Promise.resolve()).then(work, work)
    this.queues.set(game.roomId, run.catch(() => undefined))
    return run
  }

  private publicState(game: CovenantGame): CovenantState {
    return {
      roomId: game.roomId,
      stage: game.stage,
      serverHashes: hashesOf(game.serverSecret),
      seats: game.seats.map((s) => ({ index: s.index, address: s.address, hashes: s.hashes, coin: s.coin, signed: !!s.signature })),
      seatInput: this.seatAmount(game).toString(),
      terms: game.terms,
      joinId: game.joinId,
      potTxid: game.funded ? game.joinId : null,
      open: game.open,
      fired: game.fired,
      missed: game.missed,
      result: game.result,
    }
  }
}

const key = (c: Outpoint) => `${c.transactionId}:${c.index}`
