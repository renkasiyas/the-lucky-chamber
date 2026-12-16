// ABOUTME: The house's bots: they take empty quick-match seats one at a time when not enough people are waiting
// ABOUTME: They play with the house's money, so they stop at a daily loss limit or when the bank runs low

import { logger } from '../utils/logger.js'
import { queueManager } from '../game/queue-manager.js'
import { roomManager } from '../game/room-manager.js'
import { walletManager } from '../crypto/wallet.js'
import { config } from '../config.js'
import { getGameConfig } from '../config/game-config.js'
import { store } from '../db/store.js'
import { kaspaChain } from '../covenant/chain.js'
import { BANK_ID, BotBank } from './bot-bank.js'
import { GameMode, RoomState, type QueueUpdatePayload } from '../../../shared/index.js'

// Bot identifiers used for deterministic address derivation
// Expanded pool to support multiple simultaneous games
const BOT_IDS = [
  'bot1', 'bot2', 'bot3', 'bot4', 'bot5',
  'bot6', 'bot7', 'bot8', 'bot9', 'bot10',
  'bot11', 'bot12', 'bot13', 'bot14', 'bot15',
  'bot16', 'bot17', 'bot18', 'bot19', 'bot20'
]

const DAY_MS = 24 * 60 * 60 * 1000
const LEVEL_INTERVAL_MS = 30_000
const PAYOUT_WAIT_MS = 10_000

export class BotManager {
  public enabled: boolean
  private network: string
  private bank: BotBank | null = null
  /** Idle bots whose entry money is in place. */
  private ready = new Set<string>()
  private levelling = false
  private lastSeatedAt = 0
  private timers: NodeJS.Timeout[] = []
  private pausedFor: string | null = null
  private announced: string | null = null
  private botAddresses: string[] = []

  constructor(network: string, enabled: boolean = false) {
    this.network = network
    this.enabled = enabled
  }

  /**
   * Initialize bot addresses by deriving from wallet
   * Must be called after walletManager.initialize()
   */
  initializeBotAddresses(): void {
    this.botAddresses = BOT_IDS.map(botId => {
      // Derive address using the same method as rooms, but with bot ID
      return walletManager.deriveRoomAddress(botId)
    })
    this.bank = new BotBank(kaspaChain, walletManager.deriveRoomAddress(BANK_ID))
    logger.info('Bot addresses initialized', { count: this.botAddresses.length, bank: this.bank.address })
  }

  /**
   * Check if an address is a bot
   */
  isBot(address: string): boolean {
    return this.botAddresses.includes(address)
  }

  /** The house's own wallets: bots and their bank. */
  isHouse(address: string): boolean {
    return this.isBot(address) || address === this.bank?.address
  }

  /**
   * Map a bot's wallet address back to its bot id (for the covenant orchestrator's key derivation).
   */
  getBotId(address: string): string | null {
    const i = this.botAddresses.indexOf(address)
    return i >= 0 ? BOT_IDS[i] : null
  }

  /**
   * Get all bot addresses
   */
  getBotAddresses(): string[] {
    return this.botAddresses
  }

  /**
   * Start bot manager
   */
  start(): void {
    this.enabled = true
    this.clearTimers()
    this.timers = [setInterval(() => this.fillLobby(), 1000), setInterval(() => void this.levelBots(), LEVEL_INTERVAL_MS)]
    void this.levelBots()
    logger.info('Bot manager started', { network: this.network, botCount: this.botAddresses.length })
  }

  /**
   * Stop bot manager
   */
  stop(): void {
    this.enabled = false
    this.clearTimers()
    this.ready.clear()
    logger.info('Bot manager stopped')
  }

  private clearTimers(): void {
    this.timers.forEach(clearInterval)
    this.timers = []
  }

  /** Bots that are neither in a game nor waiting for one. The database knows this even after a restart. */
  private idleBots(): string[] {
    const { seatPrice } = getGameConfig().quickMatch
    const busy = new Set(queueManager.getLobby(GameMode.REGULAR, seatPrice)?.bots)
    for (const state of [RoomState.LOBBY, RoomState.FUNDING, RoomState.LOCKED, RoomState.PLAYING]) {
      for (const room of store.getRoomsByState(state)) {
        for (const seat of room.seats) if (seat.walletAddress) busy.add(seat.walletAddress)
      }
    }
    return this.botAddresses.filter((address) => !busy.has(address))
  }

  /** Brings idle bots to their entry money, one transaction at a time because they share the bank's coins. */
  async levelBots(): Promise<void> {
    if (!this.enabled || !config.covenantEnabled || !this.bank || this.levelling) return
    this.levelling = true
    const { seatPrice, minPlayers } = getGameConfig().quickMatch
    const before = this.ready.size
    const entry = BigInt(Math.round(seatPrice * 1e8))
    // Checked right before its coins move: the bot may have sat down while an earlier one was levelled.
    const level = async (address: string, spare: bigint) => {
      if (!this.idleBots().includes(address)) return
      this.ready.delete(address)
      if (await this.bank!.prepare(this.getBotId(address)!, address, entry, minPlayers, spare)) this.ready.add(address)
    }
    try {
      for (const address of this.idleBots()) {
        if (!this.enabled) return
        if (!this.ready.has(address)) await level(address, entry)
      }
      // Too few to fill a lobby: collect what the ready ones can spare, for the next round. Not while people wait for them.
      if (this.ready.size < minPlayers - 1 && !queueManager.getLobby(GameMode.REGULAR, seatPrice)) {
        for (const address of [...this.ready]) if (this.enabled) await level(address, 0n)
      }
    } catch (err: any) {
      logger.warn('Bots could not be levelled', { error: err?.message || String(err) })
    } finally {
      this.levelling = false
    }
    if (this.ready.size !== before) {
      logger.info('Bots ready to play', { ready: this.ready.size, of: this.botAddresses.length, bank: this.bank.address })
      queueManager.refresh(GameMode.REGULAR, seatPrice)
    }
  }

  /** When the next bot sits down and when the lobby is full, or null while no bots are coming. */
  private schedule(): { nextAt: number; fullAt: number } | null {
    if (!this.enabled) return null
    const { seatPrice, minPlayers, lobbySeconds, botsAfterSeconds } = getGameConfig().quickMatch
    const lobby = queueManager.getLobby(GameMode.REGULAR, seatPrice)
    if (!lobby) return null
    const empty = minPlayers - lobby.people - lobby.bots.length
    if (empty <= 0) return null

    // The loss limit only stops new lobbies; one that has started filling is finished.
    const reason = !lobby.bots.length && store.botGamesResultSince(Date.now() - DAY_MS) <= -config.botDailyLossLimitKas ? 'daily loss limit reached'
      : this.ready.size < empty ? 'not enough funded bots' : null
    if (reason !== this.pausedFor) {
      this.pausedFor = reason
      if (reason) logger.warn('Bots are not filling lobbies', { reason, ready: this.ready.size, needed: empty, bank: this.bank?.address })
    }
    if (reason) return null

    const every = ((lobbySeconds - botsAfterSeconds) * 1000) / (minPlayers - 1)
    const due = lobby.openedAt + botsAfterSeconds * 1000 + every * (lobby.bots.length + 1)
    const nextAt = lobby.bots.length ? Math.max(due, this.lastSeatedAt + every) : due
    return { nextAt, fullAt: nextAt + every * (empty - 1) }
  }

  /** Seats the next bot once it is due. */
  fillLobby(): void {
    try {
      const plan = this.schedule()
      if (this.pausedFor !== this.announced) {
        this.announced = this.pausedFor
        queueManager.refresh(GameMode.REGULAR, getGameConfig().quickMatch.seatPrice)
      }
      if (!plan || Date.now() < plan.nextAt) return
      const [address] = this.ready
      if (!address) return
      this.ready.delete(address)
      this.lastSeatedAt = Date.now()
      queueManager.seatBot(address, GameMode.REGULAR, getGameConfig().quickMatch.seatPrice)
    } catch (err: any) {
      logger.error('Lobby could not be filled', { error: err?.message || String(err) })
    }
  }

  /** What people waiting in a queue are told. */
  describeQueue(queueKey: string, count: number): QueueUpdatePayload {
    const { seatPrice } = getGameConfig().quickMatch
    const isQuickMatch = queueKey === `${GameMode.REGULAR}:${seatPrice}`
    const lobby = isQuickMatch ? queueManager.getLobby(GameMode.REGULAR, seatPrice) : null
    const plan = lobby && this.schedule()
    const now = Date.now()
    return {
      queueKey,
      count,
      bots: lobby?.bots.length ?? 0,
      botsInMs: plan ? Math.max(0, plan.nextAt - now) : null,
      fullInMs: plan ? Math.max(0, plan.fullAt - now) : null,
    }
  }

  /** A game ended, so its bots are idle again and may need topping up. */
  handleRoomCompleted(): void {
    if (this.enabled) setTimeout(() => void this.levelBots(), PAYOUT_WAIT_MS).unref() // once the winnings have arrived
  }

  /**
   * Handle turn start - bot signals ready immediately, then auto-pulls trigger
   */
  handleTurnStart(roomId: string, walletAddress: string): void {
    if (!this.enabled) return

    // Check if it's a bot's turn
    if (!this.isBot(walletAddress)) return

    logger.debug('Bot turn detected', { roomId, walletAddress })

    // Signal ready immediately (bots don't need animation time)
    const readyResult = roomManager.readyForTurn(roomId, walletAddress)
    if (!readyResult.success) {
      logger.debug('Bot ready signal failed', { roomId, walletAddress, error: readyResult.error })
    }

    // Auto-pull after a random delay (1-3 seconds) to feel more natural
    const delay = 1000 + Math.random() * 2000
    setTimeout(() => {
      this.autoPullTrigger(roomId, walletAddress)
    }, delay)
  }

  /**
   * Auto-pull trigger for bot
   */
  private autoPullTrigger(roomId: string, walletAddress: string): void {
    if (!this.enabled) return

    const room = roomManager.getRoom(roomId)
    if (!room) return

    // Re-verify it's still this bot's turn (turn may have advanced during delay)
    const currentShooter = roomManager.getCurrentShooter(roomId)
    if (!currentShooter || currentShooter.walletAddress !== walletAddress) {
      logger.debug('Bot auto-pull skipped - no longer this bot\'s turn', { roomId, walletAddress })
      return
    }

    try {
      const result = roomManager.pullTrigger(roomId, walletAddress)
      if (result.success) {
        logger.debug('Bot auto-pulled trigger', { roomId, walletAddress })
      } else {
        logger.debug('Bot pull trigger skipped', { roomId, walletAddress, error: result.error })
      }
    } catch (err: any) {
      logger.error('Bot failed to pull trigger', {
        roomId,
        walletAddress,
        error: err?.message
      })
    }
  }
}

// Singleton instance for simple cases
export const botManager = new BotManager('testnet-10', false)
