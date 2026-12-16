// ABOUTME: Quick-match queue system for auto-matching players
// ABOUTME: Manages queues per game mode/seat price tier and auto-creates rooms when enough players join

import { GameMode, GameConfig } from '../../../shared/index.js'
import { roomManager } from './room-manager.js'
import { logger } from '../utils/logger.js'
import { getGameConfig } from '../config/game-config.js'

interface QueueEntry {
  walletAddress: string
  mode: GameMode
  seatPrice: number
  joinedAt: number
  wantsBots: boolean // Whether this user accepts bots in their game
  isBot: boolean
}

// Callback type for when a room is created from the queue
export type RoomCreatedCallback = (roomId: string, playerAddresses: string[], addBots: boolean) => void

// Callback type for when queue status changes
export type QueueUpdateCallback = (queueKey: string, count: number) => void

export class QueueManager {
  // Queue structure: Map<queueKey, QueueEntry[]>
  // queueKey format: "{mode}:{seatPrice}"
  private queues: Map<string, QueueEntry[]> = new Map()
  private onRoomCreated: RoomCreatedCallback | null = null
  private onQueueUpdate: QueueUpdateCallback | null = null
  private creatingRoom = new Set<string>()
  /** When the first person who accepts bots started waiting in each queue. */
  private lobbyOpenedAt = new Map<string, number>()

  /**
   * Set callback for when a room is created from queue
   */
  setRoomCreatedCallback(callback: RoomCreatedCallback): void {
    this.onRoomCreated = callback
  }

  /**
   * Set callback for when queue status changes
   */
  setQueueUpdateCallback(callback: QueueUpdateCallback): void {
    this.onQueueUpdate = callback
  }

  /**
   * Emit queue update event
   */
  private emitQueueUpdate(queueKey: string): void {
    if (this.onQueueUpdate) {
      const queue = this.queues.get(queueKey) || []
      this.onQueueUpdate(queueKey, queue.length)
    }
  }

  /**
   * Generate queue key for a mode/price combination
   */
  private getQueueKey(mode: GameMode, seatPrice: number): string {
    return `${mode}:${seatPrice}`
  }

  /**
   * Join quick-match queue
   */
  joinQueue(walletAddress: string, mode: GameMode, seatPrice?: number, wantsBots: boolean = false): string {
    const existingRoom = roomManager.getActiveRoomForUser(walletAddress)
    if (existingRoom) {
      throw new Error(`Already in active room: ${existingRoom.id}`)
    }

    // Determine seat price
    let price: number
    if (mode === GameMode.REGULAR) {
      if (!seatPrice) {
        throw new Error('Regular mode requires seat price')
      }
      price = seatPrice
    } else {
      price = GameConfig.EXTREME.SEAT_PRICE_KAS
    }

    const queueKey = this.getQueueKey(mode, price)

    // Check if user already in this queue - silently remove them first
    const queue = this.queues.get(queueKey) || []
    const existingIndex = queue.findIndex((e) => e.walletAddress === walletAddress)
    if (existingIndex !== -1) {
      queue.splice(existingIndex, 1)
      logger.info('Removed stale queue entry before re-join', { walletAddress, queueKey })
    }

    // Add to queue
    const entry: QueueEntry = {
      walletAddress,
      mode,
      seatPrice: price,
      joinedAt: Date.now(),
      wantsBots,
      isBot: false,
    }

    queue.push(entry)
    this.queues.set(queueKey, queue)

    logger.info(`User joined queue`, { walletAddress, queueKey, waitingCount: queue.length, wantsBots: entry.wantsBots })

    this.settleLobby(queueKey)
    this.emitQueueUpdate(queueKey)

    // Check if we can create a room
    this.tryCreateRoom(queueKey)

    return queueKey
  }

  /** Seats one of the house's bots in a waiting lobby. */
  seatBot(walletAddress: string, mode: GameMode, seatPrice: number): void {
    const queueKey = this.getQueueKey(mode, seatPrice)
    const queue = this.queues.get(queueKey)
    if (!queue || !this.lobbyOpenedAt.has(queueKey) || queue.some((e) => e.walletAddress === walletAddress)) return
    queue.push({ walletAddress, mode, seatPrice, joinedAt: Date.now(), wantsBots: true, isBot: true })
    logger.info('Bot joined queue', { walletAddress, queueKey, waitingCount: queue.length })
    this.emitQueueUpdate(queueKey)
    this.tryCreateRoom(queueKey)
  }

  /** The lobby bots may fill, or null while nobody who accepts bots is waiting. */
  getLobby(mode: GameMode, seatPrice: number): { openedAt: number; people: number; bots: string[] } | null {
    const queueKey = this.getQueueKey(mode, seatPrice)
    const openedAt = this.lobbyOpenedAt.get(queueKey)
    if (openedAt === undefined) return null
    const queue = this.queues.get(queueKey) || []
    return {
      openedAt,
      people: queue.filter((e) => !e.isBot && e.wantsBots).length,
      bots: queue.filter((e) => e.isBot).map((e) => e.walletAddress),
    }
  }

  /** Bots only wait alongside people who accept them. */
  private settleLobby(queueKey: string): void {
    const queue = this.queues.get(queueKey) || []
    const waiting = queue.filter((e) => !e.isBot && e.wantsBots)
    if (!waiting.length) {
      this.lobbyOpenedAt.delete(queueKey)
      this.queues.set(queueKey, queue.filter((e) => !e.isBot))
    } else if (!this.lobbyOpenedAt.has(queueKey)) {
      this.lobbyOpenedAt.set(queueKey, Math.min(...waiting.map((e) => e.joinedAt)))
    }
  }

  /** Sends everyone the lobby again, after something other than a join or leave changed it. */
  refresh(mode: GameMode, seatPrice: number): void {
    this.emitQueueUpdate(this.getQueueKey(mode, seatPrice))
  }

  /**
   * Leave quick-match queue
   */
  leaveQueue(walletAddress: string): void {
    // Find user in all queues
    for (const [queueKey, queue] of this.queues.entries()) {
      const index = queue.findIndex((e) => e.walletAddress === walletAddress)
      if (index !== -1) {
        queue.splice(index, 1)
        this.queues.set(queueKey, queue)
        logger.info(`User left queue`, { walletAddress, queueKey })
        this.settleLobby(queueKey)
        // Emit queue update
        this.emitQueueUpdate(queueKey)
        return
      }
    }

    throw new Error('User not in any queue')
  }

  /**
   * Try to create a room if enough players in queue
   * People always play each other when there are enough of them. Bots only complete
   * rooms for people who accept bots.
   */
  private tryCreateRoom(queueKey: string): void {
    if (this.creatingRoom.has(queueKey)) return  // Already creating
    this.creatingRoom.add(queueKey)

    try {
      const waiting = this.queues.get(queueKey)
      if (!waiting) return
      // Someone who entered another room while waiting must not leave an empty seat here.
      const queue = waiting.filter((e) => e.isBot || !roomManager.getActiveRoomForUser(e.walletAddress))
      if (queue.length !== waiting.length) {
        this.queues.set(queueKey, queue)
        this.settleLobby(queueKey)
      }

      const [modeStr, priceStr] = queueKey.split(':')
      const mode = modeStr as GameMode
      const seatPrice = parseFloat(priceStr)

      // Load config to get minPlayers for quick match
      const config = getGameConfig()
      const minPlayers = config.quickMatch?.minPlayers || 2

      const people = queue.filter(e => !e.isBot)
      if (people.length >= minPlayers) {
        this.createRoomForPlayers(queueKey, queue, people.slice(0, minPlayers), mode, seatPrice, false)
        return
      }

      const withBots = [...people.filter(e => e.wantsBots), ...queue.filter(e => e.isBot)]
      if (withBots.length >= minPlayers && this.lobbyOpenedAt.has(queueKey)) {
        this.createRoomForPlayers(queueKey, queue, withBots.slice(0, minPlayers), mode, seatPrice, true)
      }
    } finally {
      this.creatingRoom.delete(queueKey)
    }
  }

  /**
   * Create a room for a group of players
   */
  private createRoomForPlayers(
    queueKey: string,
    queue: QueueEntry[],
    players: QueueEntry[],
    mode: GameMode,
    seatPrice: number,
    addBots: boolean
  ): void {
    logger.info('Creating room from queue', { queueKey, playerCount: players.length, addBots })

    // Remove selected players from queue
    const playerAddresses = new Set(players.map(p => p.walletAddress))
    const remainingQueue = queue.filter(e => !playerAddresses.has(e.walletAddress))
    this.queues.set(queueKey, remainingQueue)
    this.lobbyOpenedAt.delete(queueKey)
    this.settleLobby(queueKey)

    // Shuffle players before adding to room for random seat assignment
    const shuffledPlayers = [...players]
    for (let i = shuffledPlayers.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[shuffledPlayers[i], shuffledPlayers[j]] = [shuffledPlayers[j], shuffledPlayers[i]]
    }

    // Create room
    let room
    try {
      room = roomManager.createRoom(mode, mode === GameMode.REGULAR ? seatPrice : undefined)
    } catch (err: any) {
      logger.error('Failed to create room from queue', { queueKey, error: err?.message || String(err) })
      // Return players to queue
      const currentQueue = this.queues.get(queueKey) || []
      this.queues.set(queueKey, [...shuffledPlayers, ...currentQueue])
      return
    }

    // Add all players to room, track failures
    const failedPlayers: QueueEntry[] = []
    shuffledPlayers.forEach((player) => {
      try {
        roomManager.joinRoom(room.id, player.walletAddress, player.isBot)
      } catch (err) {
        logger.error(`Failed to add player to auto-created room`, { err, walletAddress: player.walletAddress, roomId: room.id })
        failedPlayers.push(player)
      }
    })

    // Return failed players to queue so they can try again
    if (failedPlayers.length > 0) {
      const currentQueue = this.queues.get(queueKey) || []
      this.queues.set(queueKey, [...failedPlayers, ...currentQueue])
      logger.warn(`Returned ${failedPlayers.length} players to queue after join failure`, { queueKey })
    }

    // Get successful players
    const successfulPlayers = shuffledPlayers.filter(p => !failedPlayers.includes(p))
    const successfulAddresses = successfulPlayers.map(p => p.walletAddress)

    logger.info(`Auto-created room from queue`, { roomId: room.id, queueKey, playerCount: successfulAddresses.length, addBots })

    // Notify about room creation
    if (this.onRoomCreated && successfulAddresses.length > 0) {
      this.onRoomCreated(room.id, successfulAddresses, addBots)
    }

    // Emit queue update after room creation
    this.emitQueueUpdate(queueKey)
  }

  /**
   * Get queue status
   */
  getQueueStatus(mode: GameMode, seatPrice: number): { position: number; total: number } {
    const queueKey = this.getQueueKey(mode, seatPrice)
    const queue = this.queues.get(queueKey) || []
    return {
      position: 0, // Would need walletAddress to calculate position
      total: queue.length,
    }
  }

  /**
   * Get all queues (for admin/debugging)
   */
  getAllQueues(): Map<string, QueueEntry[]> {
    return this.queues
  }

}

export const queueManager = new QueueManager()
