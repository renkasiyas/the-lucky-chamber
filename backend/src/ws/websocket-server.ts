// ABOUTME: WebSocket server for real-time game communication
// ABOUTME: Handles client connections, event routing, and room subscriptions

import { WebSocketServer, WebSocket } from 'ws'
import type { IncomingMessage } from 'http'
import {
  WSEvent,
  type IdentifyPayload,
  type JoinRoomPayload,
  type LeaveRoomPayload,
  type JoinQueuePayload,
  type LeaveQueuePayload,
  type SubmitClientSeedPayload,
  type ReadyForTurnPayload,
  type PullTriggerPayload,
  type ConfirmResultsShownPayload,
  type RoomUpdatePayload,
  type ErrorPayload,
} from '../../../shared/index.js'
import {
  COVENANT_COMMIT, COVENANT_ERROR, COVENANT_OPEN, COVENANT_SHOT, COVENANT_SIGNED, COVENANT_STATE, COVENANT_SYNC,
} from '../../../shared/covenant/protocol.js'
import { roomManager } from '../game/room-manager.js'
import { queueManager } from '../game/queue-manager.js'
import { logger } from '../utils/logger.js'
import { checkWsRateLimit } from '../middleware/rate-limit.js'

interface Client {
  ws: WebSocket
  walletAddress: string | null
  subscribedRooms: Set<string>
  inQueue: boolean
  alive: boolean
}

/** A phone that loses signal never closes its connection, so silent ones are dropped after one missed answer. */
const PING_INTERVAL_MS = 15_000

export class WSServer {
  private wss: WebSocketServer
  private clients: Map<WebSocket, Client> = new Map()
  private broadcastInterval: NodeJS.Timeout | null = null
  private pingInterval: NodeJS.Timeout

  constructor(port: number) {
    this.wss = new WebSocketServer({ port, maxPayload: 64 * 1024 })
    logger.info(`WebSocket server listening on port ${port}`)

    this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.handleConnection(ws, req)
    })

    this.pingInterval = setInterval(() => {
      for (const client of this.clients.values()) {
        if (!client.alive) {
          client.ws.terminate()
          continue
        }
        client.alive = false
        client.ws.ping()
      }
    }, PING_INTERVAL_MS)

    // Broadcast room updates periodically (with error handling)
    this.broadcastInterval = setInterval(() => {
      try {
        this.broadcastRoomUpdates()
      } catch (error: any) {
        logger.error('Room broadcast failed', { error: error?.message || String(error) })
      }
    }, 1000)
  }

  /**
   * Handle room created from queue - notify matched players
   */
  handleRoomCreatedFromQueue(roomId: string, playerAddresses: string[]): void {
    logger.info('Room created from queue, notifying players', { roomId, playerCount: playerAddresses.length })

    this.clients.forEach((client) => {
      if (client.walletAddress && playerAddresses.includes(client.walletAddress)) {
        // Subscribe client to the room
        client.subscribedRooms.add(roomId)
        client.inQueue = false

        // Send room:assigned event
        this.send(client.ws, {
          event: WSEvent.ROOM_ASSIGNED,
          payload: { roomId }
        })
      }
    })
  }

  /**
   * Stop the WebSocket server and clean up resources
   */
  stop(): Promise<void> {
    return new Promise((resolve) => {
      clearInterval(this.pingInterval)
      // Clear the broadcast interval
      if (this.broadcastInterval) {
        clearInterval(this.broadcastInterval)
        this.broadcastInterval = null
      }

      // Close all client connections
      this.clients.forEach((client) => {
        client.ws.close()
      })
      this.clients.clear()

      // Close the server
      this.wss.close(() => {
        logger.info('WebSocket server stopped')
        resolve()
      })
    })
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    // Extract IP address, handling proxied requests
    const forwardedFor = req.headers['x-forwarded-for']
    const ip = (typeof forwardedFor === 'string' ? forwardedFor.split(',')[0].trim() : forwardedFor?.[0])
      || req.socket.remoteAddress
      || 'unknown'

    // Check rate limit before accepting connection
    if (!checkWsRateLimit(ip)) {
      ws.close(1008, 'Rate limit exceeded')
      return
    }

    const client: Client = {
      ws,
      walletAddress: null,
      subscribedRooms: new Set(),
      inQueue: false,
      alive: true,
    }

    this.clients.set(ws, client)
    logger.debug(`WebSocket client connected`, { total: this.clients.size, ip })

    // Broadcast updated connection count to all clients
    this.broadcastConnectionCount()

    ws.on('pong', () => { client.alive = true })

    ws.on('message', (data: string) => {
      try {
        const message = JSON.parse(data.toString())
        this.handleMessage(ws, message)
      } catch (err) {
        logger.error('Failed to parse WebSocket message', { error: err })
        this.sendError(ws, 'Invalid message format')
      }
    })

    ws.on('close', () => {
      logger.debug(`WebSocket client disconnected`, { remaining: this.clients.size - 1 })

      // Handle room cleanup if player was in a room
      if (client.walletAddress && client.subscribedRooms.size > 0) {
        client.subscribedRooms.forEach(async (roomId) => {
          try {
            const room = roomManager.getRoom(roomId)
            if (!room) return

            if (room.state === 'LOBBY') {
              // LOBBY: safe to remove
              await roomManager.leaveRoom(roomId, client.walletAddress!)
              logger.info('Player removed from room due to disconnect', { walletAddress: client.walletAddress, roomId })
            } else if (room.state === 'FUNDING') {
              // FUNDING: keep seat, let room timeout naturally for refund safety
              // Don't abort on disconnect - user might reconnect or their deposit might arrive
              logger.info('Player disconnected during FUNDING, keeping seat', { walletAddress: client.walletAddress, roomId })
            } else if (room.state === 'PLAYING') {
              // PLAYING: do NOT forfeit on disconnect - player may be refreshing
              // BUT if it's their turn, signal ready to avoid stalling the room
              // (they'll still have 30s to reconnect and pull)
              const currentShooter = roomManager.getCurrentShooter(roomId)
              if (currentShooter && client.walletAddress && currentShooter.walletAddress === client.walletAddress) {
                // It's this player's turn - signal ready to start the timer
                // This prevents the room from stalling if they don't reconnect
                const turnId = roomManager.getCurrentTurnId(roomId)
                if (turnId !== null) {
                  roomManager.readyForTurn(roomId, client.walletAddress, turnId)
                  logger.info('Player disconnected during their turn, signaling ready to start timer', { walletAddress: client.walletAddress, roomId, turnId })
                }
              } else {
                logger.info('Player disconnected during PLAYING, keeping seat (may reconnect)', { walletAddress: client.walletAddress, roomId })
              }
            }
          } catch (err) {
            logger.debug('Could not handle disconnected player', { walletAddress: client.walletAddress, roomId, error: err })
          }
        })
      }

      this.clients.delete(ws)

      // Nobody is matched, or has bots seated for them, after leaving the page. The lobby page joins again by itself.
      const stillWaiting = [...this.clients.values()].some((c) => c.inQueue && c.walletAddress === client.walletAddress)
      if (client.inQueue && !stillWaiting) {
        try {
          queueManager.leaveQueue(client.walletAddress!)
        } catch {
          // already matched
        }
      }

      // Broadcast updated connection count to all clients
      this.broadcastConnectionCount()
    })

    ws.on('error', (err) => {
      logger.error('WebSocket error', { error: err })
    })
  }

  private handleMessage(ws: WebSocket, message: any): void {
    const { event, payload } = message

    try {
      switch (event) {
        case WSEvent.IDENTIFY:
          this.handleIdentify(ws, payload as IdentifyPayload)
          break

        case WSEvent.JOIN_ROOM:
          this.handleJoinRoom(ws, payload as JoinRoomPayload)
          break

        case WSEvent.LEAVE_ROOM:
          this.handleLeaveRoom(ws, payload as LeaveRoomPayload)
          break

        case WSEvent.JOIN_QUEUE:
          this.handleJoinQueue(ws, payload as JoinQueuePayload)
          break

        case WSEvent.LEAVE_QUEUE:
          this.handleLeaveQueue(ws, payload as LeaveQueuePayload)
          break

        case WSEvent.SUBMIT_CLIENT_SEED:
          this.handleSubmitClientSeed(ws, payload as SubmitClientSeedPayload)
          break

        case WSEvent.READY_FOR_TURN:
          this.handleReadyForTurn(ws, payload as ReadyForTurnPayload)
          break

        case WSEvent.PULL_TRIGGER:
          this.handlePullTrigger(ws, payload as PullTriggerPayload)
          break

        case WSEvent.CONFIRM_RESULTS_SHOWN:
          this.handleConfirmResultsShown(ws, payload as ConfirmResultsShownPayload)
          break

        case 'subscribe_room':
          this.handleSubscribeRoom(ws, payload as { roomId: string; walletAddress: string })
          break

        case COVENANT_SYNC:
        case COVENANT_COMMIT:
        case COVENANT_SIGNED:
        case COVENANT_OPEN:
        case COVENANT_SHOT:
          void this.handleCovenant(ws, event, payload)
          break

        default:
          this.sendError(ws, `Unknown event: ${event}`)
      }
    } catch (err: any) {
      logger.error(`Error handling WebSocket event`, {
        event,
        error: err.message || err,
        stack: err.stack,
      })
      this.sendError(ws, err.message || 'Internal server error')
    }
  }

  private handleIdentify(ws: WebSocket, payload: IdentifyPayload): void {
    const { walletAddress } = payload
    const client = this.clients.get(ws)
    if (!client) return

    if (!walletAddress || typeof walletAddress !== 'string') {
      this.sendError(ws, 'Invalid wallet address')
      return
    }

    if (!this.mayUse(ws, client, walletAddress)) return

    client.walletAddress = walletAddress
    this.broadcastConnectionCount()
  }

  private mayUse(ws: WebSocket, client: Client, walletAddress: string): boolean {
    // Security: Once wallet is set, it cannot be changed for this connection
    if (client.walletAddress && client.walletAddress !== walletAddress) {
      this.sendError(ws, 'Wallet address cannot be changed for this connection')
      return false
    }
    // Security: addresses are not proven, so nobody may speak for the house's own wallets
    if ((global as any).botManager?.isHouse?.(walletAddress)) {
      this.sendError(ws, 'This address belongs to the house')
      return false
    }
    return true
  }

  private handleJoinRoom(ws: WebSocket, payload: JoinRoomPayload): void {
    const { roomId, walletAddress } = payload
    const client = this.clients.get(ws)
    if (!client) return

    if (!this.mayUse(ws, client, walletAddress)) return

    roomManager.joinRoom(roomId, walletAddress)
    client.walletAddress = walletAddress
    client.subscribedRooms.add(roomId)

    // Send room update to all subscribers
    this.broadcastRoomUpdate(roomId)
  }

  /**
   * Subscribe to room updates without joining (for reconnection after queue match)
   */
  private handleSubscribeRoom(ws: WebSocket, payload: { roomId: string; walletAddress: string }): void {
    const { roomId, walletAddress } = payload
    const client = this.clients.get(ws)
    if (!client) return

    const room = roomManager.getRoom(roomId)
    if (!room) {
      this.sendError(ws, 'Room not found')
      return
    }

    if (!this.mayUse(ws, client, walletAddress)) return

    client.walletAddress = walletAddress
    client.subscribedRooms.add(roomId)

    // Send current room state to this client
    this.send(ws, {
      event: WSEvent.ROOM_UPDATE,
      payload: { room }
    })

    logger.debug('Client subscribed to room', { roomId, walletAddress })
  }

  private async handleLeaveRoom(ws: WebSocket, payload: LeaveRoomPayload): Promise<void> {
    const { roomId } = payload
    const client = this.clients.get(ws)
    if (!client) return

    // Security: Use stored wallet address from connection state, not from payload
    if (!client.walletAddress) {
      this.sendError(ws, 'Not authenticated - join a room or queue first')
      return
    }

    try {
      const left = await roomManager.leaveRoom(roomId, client.walletAddress)
      if (!left) {
        this.sendError(ws, 'Your pot is already funded. Keep this room open until the game finishes.')
        return
      }
      client.subscribedRooms.delete(roomId)
      this.send(ws, { event: WSEvent.ROOM_LEFT, payload: { roomId } })
      this.broadcastRoomUpdate(roomId)
    } catch (err: any) {
      this.send(ws, { event: 'error', payload: { message: err.message } })
    }
  }

  private handleJoinQueue(ws: WebSocket, payload: JoinQueuePayload): void {
    const { mode, seatPrice, walletAddress, wantsBots } = payload
    const client = this.clients.get(ws)
    if (!client) return

    if (!this.mayUse(ws, client, walletAddress)) return

    client.walletAddress = walletAddress

    // Matched while their connection was down: take them to the room they are already seated in.
    const room = roomManager.getActiveRoomForUser(walletAddress)
    if (room) {
      client.subscribedRooms.add(room.id)
      this.send(ws, { event: WSEvent.ROOM_ASSIGNED, payload: { roomId: room.id } })
      return
    }

    const botsEnabled = (global as any).botManager?.enabled
    queueManager.joinQueue(walletAddress, mode, seatPrice, !!(wantsBots && botsEnabled))
    client.inQueue = true

    // Send confirmation (could include queue position)
    this.send(ws, {
      event: WSEvent.QUEUE_JOINED,
      payload: { mode, seatPrice },
    })
  }

  private handleLeaveQueue(ws: WebSocket, _payload: LeaveQueuePayload): void {
    const client = this.clients.get(ws)
    if (!client) return

    // Security: Use stored wallet address from connection state, not from payload
    if (!client.walletAddress) {
      this.sendError(ws, 'Not authenticated - join a queue first')
      return
    }

    client.inQueue = false
    queueManager.leaveQueue(client.walletAddress)

    this.send(ws, {
      event: WSEvent.QUEUE_LEFT,
      payload: {},
    })
  }

  private handleSubmitClientSeed(ws: WebSocket, payload: SubmitClientSeedPayload): void {
    const { roomId, clientSeed } = payload
    const client = this.clients.get(ws)
    if (!client) return

    // Security: Use stored wallet address from connection state, not from payload
    if (!client.walletAddress) {
      this.sendError(ws, 'Not authenticated - join a room first')
      return
    }

    roomManager.submitClientSeed(roomId, client.walletAddress, clientSeed)

    this.broadcastRoomUpdate(roomId)
  }

  /** Player messages for covenant games. The address only selects a seat: commitments, signatures and
   *  numbers are each checked against the seat itself, so a false address gains nothing. */
  private async handleCovenant(ws: WebSocket, event: string, payload: any): Promise<void> {
    const client = this.clients.get(ws)
    const games = roomManager.covenant
    const roomId = payload?.roomId
    if (!client || !games || typeof roomId !== 'string') return
    const address = client.walletAddress
    if (event === COVENANT_SYNC) {
      const state = roomManager.covenantState(roomId)
      if (state) this.send(ws, { event: COVENANT_STATE, payload: state })
      return
    }
    if (!address) {
      this.sendError(ws, 'Not authenticated - join a room first')
      return
    }
    try {
      if (event === COVENANT_COMMIT) await games.commit(roomId, address, payload.hashes)
      else if (event === COVENANT_SIGNED) await games.sign(roomId, address, payload.signatureScript)
      else if (event === COVENANT_SHOT) games.shoot(roomId, address, payload.round, payload.number)
      else if (event === COVENANT_OPEN) games.openNumber(roomId, address, payload.number)
    } catch (err: any) {
      this.send(ws, { event: COVENANT_ERROR, payload: { roomId, message: err?.message || 'Covenant request failed' } })
    }
  }

  private handleReadyForTurn(ws: WebSocket, payload: ReadyForTurnPayload): void {
    const { roomId, turnId } = payload
    const client = this.clients.get(ws)
    if (!client) return

    // Security: Use stored wallet address from connection state, not from payload
    if (!client.walletAddress) {
      this.sendError(ws, 'Not authenticated - join a room first')
      return
    }

    const result = roomManager.readyForTurn(roomId, client.walletAddress, turnId)

    if (!result.success) {
      this.sendError(ws, result.error || 'Failed to signal ready')
    }
  }

  private handlePullTrigger(ws: WebSocket, payload: PullTriggerPayload): void {
    const { roomId } = payload
    const client = this.clients.get(ws)
    if (!client) return

    // Security: Use stored wallet address from connection state, not from payload
    if (!client.walletAddress) {
      this.sendError(ws, 'Not authenticated - join a room first')
      return
    }

    const result = roomManager.pullTrigger(roomId, client.walletAddress)

    if (!result.success) {
      this.sendError(ws, result.error || 'Failed to pull trigger')
    }
  }

  private handleConfirmResultsShown(ws: WebSocket, payload: ConfirmResultsShownPayload): void {
    const { roomId } = payload
    const client = this.clients.get(ws)
    if (!client) return

    // Security: Use stored wallet address from connection state, not from payload
    if (!client.walletAddress) {
      this.sendError(ws, 'Not authenticated - join a room first')
      return
    }

    roomManager.confirmResultsShown(roomId, client.walletAddress)
  }

  private broadcastRoomUpdate(roomId: string): void {
    const room = roomManager.getRoom(roomId)
    if (!room) return

    const payload: RoomUpdatePayload = { room }

    this.clients.forEach((client) => {
      if (client.subscribedRooms.has(roomId)) {
        this.send(client.ws, {
          event: WSEvent.ROOM_UPDATE,
          payload,
        })
      }
    })
  }

  private broadcastRoomUpdates(): void {
    // Broadcast updates for all active rooms
    const rooms = roomManager.getAllRooms()
    rooms.forEach((room) => {
      this.broadcastRoomUpdate(room.id)
    })
  }

  private send(ws: WebSocket, message: any): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message))
    }
  }

  private sendError(ws: WebSocket, message: string, code?: string): void {
    const payload: ErrorPayload = { message, code }
    this.send(ws, {
      event: WSEvent.ERROR,
      payload,
    })
  }

  /**
   * Broadcast a message to all connected clients
   */
  broadcast(event: string, payload: any): void {
    this.clients.forEach((client) => {
      this.send(client.ws, { event, payload })
    })
  }

  /**
   * Broadcast a message to all clients subscribed to a specific room
   */
  broadcastToRoom(roomId: string, event: string, payload: any): void {
    this.clients.forEach((client) => {
      if (client.subscribedRooms.has(roomId)) {
        this.send(client.ws, { event, payload })
      }
    })
  }

  /**
   * Broadcast unique user count to all connected clients
   * Counts unique wallet addresses (authenticated users) rather than raw connections
   * since a single user may have multiple connections (from different pages/tabs)
   */
  private broadcastConnectionCount(): void {
    const uniqueUsers = this.getUniqueUserCount()
    this.clients.forEach((client) => {
      this.send(client.ws, {
        event: WSEvent.CONNECTION_COUNT,
        payload: { count: uniqueUsers }
      })
    })
  }

  /**
   * Get count of unique authenticated users
   * Only counts connections that have identified with a wallet address
   */
  private getUniqueUserCount(): number {
    const uniqueWallets = new Set<string>()
    this.clients.forEach((client) => {
      if (client.walletAddress) {
        uniqueWallets.add(client.walletAddress)
      }
    })
    return uniqueWallets.size
  }

  /**
   * Get unique authenticated user count
   */
  getConnectionCount(): number {
    return this.getUniqueUserCount()
  }

  /**
   * Get raw WebSocket connection count (for debugging/admin)
   */
  getRawConnectionCount(): number {
    return this.clients.size
  }

  /**
   * Get unique authenticated user count
   */
  getClientCount(): number {
    return this.getUniqueUserCount()
  }
}
