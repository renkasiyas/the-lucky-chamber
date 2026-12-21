// ABOUTME: Tests for the house's bots
// ABOUTME: Covers when bots fill a lobby, what stops them, and taking their shots

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BotManager } from './bot-manager.js'
import { BotBank } from './bot-bank.js'
import { roomManager } from '../game/room-manager.js'
import { queueManager } from '../game/queue-manager.js'
import { store } from '../db/store.js'
import { GameMode } from '../../../shared/index.js'

vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../config.js', () => ({ config: { network: 'testnet-10', covenantEnabled: true, botDailyLossLimitKas: 100 }, covenant: {} }))
vi.mock('../config/game-config.js', () => ({
  getGameConfig: () => ({ quickMatch: { seatPrice: 25, minPlayers: 6, lobbySeconds: 60, botsAfterSeconds: 45 } }),
}))
vi.mock('../crypto/wallet.js', () => ({ walletManager: { deriveRoomAddress: (id: string) => `addr-${id}` } }))
vi.mock('../covenant/chain.js', () => ({ kaspaChain: {} }))
vi.mock('../db/store.js', () => ({ store: { getRoomsByState: vi.fn(), botGamesResultSince: vi.fn() } }))
vi.mock('../game/room-manager.js', () => ({
  roomManager: {
    createRoom: vi.fn(() => ({ id: 'room' })),
    joinRoom: vi.fn(),
    getActiveRoomForUser: vi.fn(),
    readyForTurn: vi.fn(() => ({ success: true })),
    pullTrigger: vi.fn(() => ({ success: true })),
    getRoom: vi.fn(() => ({})),
    getCurrentShooter: vi.fn(),
  },
}))

describe('BotManager', () => {
  let bots: BotManager
  const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000)
  const join = (who: string, acceptsBots = true) => queueManager.joinQueue(who, GameMode.REGULAR, 25, acceptsBots)
  const seated = () => queueManager.getLobby(GameMode.REGULAR, 25)?.bots.length ?? 0
  const rooms = () => vi.mocked(roomManager.createRoom).mock.calls.length
  let funded: number

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    vi.mocked(store.getRoomsByState).mockReturnValue([])
    vi.mocked(store.botGamesResultSince).mockReturnValue(0)
    funded = 20
    vi.spyOn(BotBank.prototype, 'prepare').mockImplementation(async (id) => Number(id.slice(3)) <= funded)
    bots = new BotManager('testnet-10')
    bots.initializeBotAddresses()
  })
  afterEach(() => {
    bots.stop()
    queueManager.getAllQueues().clear()
    for (const who of ['a', 'b', 'c']) try { queueManager.leaveQueue(who) } catch { /* not waiting */ }
    ;(queueManager as any).lobbyOpenedAt.clear()
    vi.useRealTimers()
  })
  const start = async () => {
    bots.start()
    await seconds(0)
  }

  it('fills five seats in five seconds with the fast Quick Match settings', async () => {
    const { getGameConfig } = await import('../config/game-config.js')
    const settings = getGameConfig().quickMatch
    // Use the shipped config with the actual scheduler.
    const { getGameConfig: readConfig } = await vi.importActual<typeof import('../config/game-config.js')>('../config/game-config.js')
    const { lobbySeconds, botsAfterSeconds } = readConfig().quickMatch
    expect([lobbySeconds, botsAfterSeconds]).toEqual([5, 0])
    await start()
    join('a')
    const spy = vi.spyOn(await import('../config/game-config.js'), 'getGameConfig')
      .mockReturnValue({ quickMatch: { ...settings, lobbySeconds, botsAfterSeconds } } as ReturnType<typeof getGameConfig>)
    try {
      await seconds(5)
      expect(rooms()).toBe(1)
    } finally { spy.mockRestore() }
  })

  it('gives people 45 seconds, then seats a bot every 3 seconds until the lobby is full at 60', async () => {
    await start()
    join('a')
    const at: number[] = []
    for (let s = 1; s <= 60; s++) {
      const before = seated()
      await seconds(1)
      if (seated() > before || rooms()) at.push(s)
      if (rooms()) break
    }
    expect(at).toEqual([48, 51, 54, 57, 60])
    expect(vi.mocked(roomManager.joinRoom)).toHaveBeenCalledTimes(6)
  })

  it('needs fewer bots when more people are waiting', async () => {
    await start()
    join('a')
    await seconds(30)
    join('b')
    await seconds(26)
    expect(rooms()).toBe(0)
    await seconds(1)
    expect(rooms()).toBe(1)
  })

  it('stays away from people who declined bots', async () => {
    await start()
    join('a', false)
    await seconds(300)
    expect(rooms()).toBe(0)
    expect(bots.describeQueue('REGULAR:25', 1)).toMatchObject({ bots: 0, botsInMs: null, fullInMs: null })
  })

  it('tells people when bots come', async () => {
    await start()
    join('a')
    expect(bots.describeQueue('REGULAR:25', 1)).toMatchObject({ bots: 0, botsInMs: 48_000, fullInMs: 60_000 })
    await seconds(48)
    expect(bots.describeQueue('REGULAR:25', 2)).toMatchObject({ bots: 1, botsInMs: 3_000, fullInMs: 12_000 })
    expect(bots.describeQueue('REGULAR:999', 1)).toMatchObject({ bots: 0, botsInMs: null })
  })

  it('stops at the daily loss limit', async () => {
    vi.mocked(store.botGamesResultSince).mockReturnValue(-100)
    await start()
    join('a')
    await seconds(120)
    expect(seated()).toBe(0)
    expect(bots.describeQueue('REGULAR:25', 1).botsInMs).toBeNull()
  })

  it('does not start filling a lobby it cannot finish', async () => {
    funded = 4
    await start()
    join('a')
    await seconds(120)
    expect(seated()).toBe(0)
  })

  it('does not reuse a bot that is in a game', async () => {
    vi.mocked(store.getRoomsByState).mockReturnValue([{ seats: [{ walletAddress: 'addr-bot1' }] }] as any)
    await start()
    expect(BotBank.prototype.prepare).toHaveBeenCalledTimes(19)
    expect(vi.mocked(BotBank.prototype.prepare).mock.calls.map(([id]) => id)).not.toContain('bot1')
  })

  it('never touches or reuses a bot that sat down while others were being topped up', async () => {
    await start()
    const touchedWhileSeated: string[] = []
    let slow = false
    vi.mocked(BotBank.prototype.prepare).mockImplementation(async (_id, address) => {
      if (queueManager.getLobby(GameMode.REGULAR, 25)?.bots.includes(address)) touchedWhileSeated.push(address)
      if (slow) await new Promise((r) => setTimeout(r, 4000))
      return true
    })
    slow = true
    join('a')
    for (const n of [1, 2, 3, 6, 7, 8]) (bots as any).ready.delete(`addr-bot${n}`)
    await seconds(44)
    for (const n of [1, 2, 3]) (bots as any).ready.delete(`addr-bot${n}`)
    void bots.levelBots()
    for (let i = 0; i < 15; i++) {
      await seconds(1)
      const lobby = queueManager.getLobby(GameMode.REGULAR, 25)?.bots ?? []
      expect(lobby.filter((b) => (bots as any).ready.has(b))).toEqual([])
    }
    expect(touchedWhileSeated).toEqual([])
  })

  it('tells people when it can no longer finish a lobby', async () => {
    funded = 3
    await start()
    const refresh = vi.spyOn(queueManager, 'refresh')
    for (const who of ['a', 'b', 'c']) join(who)
    await seconds(48)
    expect(seated()).toBe(1)
    queueManager.leaveQueue('b')
    queueManager.leaveQueue('c')
    await seconds(10)
    expect(seated()).toBe(1)
    expect(refresh).toHaveBeenCalled()
    expect(bots.describeQueue('REGULAR:25', 2)).toMatchObject({ bots: 1, fullInMs: null })
  })

  it('knows every wallet of the house', () => {
    expect(['addr-bot1', 'addr-bot20', 'addr-bot-bank', 'person'].map((a) => bots.isHouse(a))).toEqual([true, true, true, false])
  })

  it('does nothing until it is started', async () => {
    join('a')
    await seconds(120)
    expect(seated()).toBe(0)
    expect(bots.enabled).toBe(false)
  })

  it('shoots when it is a bot\'s turn, and only then', async () => {
    await start()
    vi.mocked(roomManager.getCurrentShooter).mockReturnValue({ walletAddress: 'addr-bot1' } as any)
    bots.handleTurnStart('room', 'person')
    await seconds(5)
    expect(roomManager.pullTrigger).not.toHaveBeenCalled()
    bots.handleTurnStart('room', 'addr-bot1')
    await seconds(5)
    expect(roomManager.pullTrigger).toHaveBeenCalledWith('room', 'addr-bot1')
  })
})
