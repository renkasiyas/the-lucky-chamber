// ABOUTME: Lobby page for quick match and custom room creation
// ABOUTME: Streamlined UX with two main options: quick match or create custom room

'use client'

import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { useKasware } from '../../hooks/useKasware'
import { useWebSocket } from '../../hooks/useWebSocket'
import { useSound } from '../../hooks/useSound'
import { Button } from '../../components/ui/Button'
import { Card, CardContent } from '../../components/ui/Card'
import { useToast } from '../../components/ui/Toast'
import { formatKAS, formatKASPrecise, calculatePayouts } from '../../lib/format'
import appConfig from '../../lib/config'
import type { QueueUpdatePayload } from '../../../shared/index'

const BOTS_KEY = 'lucky-chamber:accept-bots'

type LobbyTab = 'quickmatch' | 'custom'

interface GameConfig {
  houseCutPercent: number
  quickMatch: {
    enabled: boolean
    seatPrice: number
    minPlayers: number
    maxPlayers: number
    timeoutSeconds: number
    lobbySeconds: number
    botsAfterSeconds: number
  }
  customRoom: {
    enabled: boolean
    minSeatPrice: number
    maxSeatPrice: number
    minPlayers: number
    maxPlayers: number
    timeoutSeconds: number
  }
  modes: {
    REGULAR: { enabled: boolean; description: string }
    EXTREME: { enabled: boolean; description: string }
  }
}

export default function LobbyPage() {
  const router = useRouter()
  const { connected, initializing, address } = useKasware()
  const [activeTab, setActiveTab] = useState<LobbyTab>('custom')
  const [loading, setLoading] = useState(false)
  const [customMode, setCustomMode] = useState<'REGULAR' | 'EXTREME'>('REGULAR')
  const [customPlayerCount, setCustomPlayerCount] = useState(6)
  const [customPrice, setCustomPrice] = useState<string>('25')
  const [config, setConfig] = useState<GameConfig | null>(null)
  // Deadlines are kept in this browser's own time, so a wrong clock does not matter.
  const [queue, setQueue] = useState<{ people: number; bots: number; botsAt: number | null; fullAt: number | null }>({ people: 0, bots: 0, botsAt: null, fullAt: null })
  const [now, setNow] = useState(() => Date.now())
  const [inQueue, setInQueue] = useState(false)
  const [botsEnabled, setBotsEnabled] = useState<boolean | null>(null) // null until the server has answered
  const [acceptBots, setAcceptBots] = useState(true)
  const withBots = botsEnabled === true && acceptBots
  const droppedFromQueue = useRef(false)
  const prevOnlineCountRef = useRef<number | null>(null)
  const toast = useToast()
  const { play } = useSound()
  const activeRoomChecked = useRef(false)

  const ws = useWebSocket(appConfig.ws.url)

  // Check if user is already in an active room and redirect (runs once per address)
  useEffect(() => {
    if (!address || activeRoomChecked.current) return
    activeRoomChecked.current = true

    const checkActiveRoom = async () => {
      try {
        const response = await fetch(`${appConfig.api.baseUrl}/api/users/${address}/active-room`)
        if (response.ok) {
          const data = await response.json()
          if (data.room) {
            toast.info('Rejoining your active game...')
            router.push(`/room/${data.room.id}`)
          }
        }
      } catch (err) {
        console.error('Failed to check active room:', err)
      }
    }
    checkActiveRoom()
  }, [address, router, toast])

  // Fetch game config
  useEffect(() => {
    const fetchConfig = async () => {
      try {
        const response = await fetch(`${appConfig.api.baseUrl}/api/config`)
        if (response.ok) {
          const data = await response.json()
          setConfig(data)
          // Default to custom if enabled, otherwise quickmatch
          if (data.customRoom.enabled) {
            setActiveTab('custom')
          } else {
            setActiveTab('quickmatch')
          }
        }
      } catch (err) {
        console.error('Failed to fetch config:', err)
      }
    }
    fetchConfig()
  }, [])

  useEffect(() => {
    setAcceptBots(localStorage.getItem(BOTS_KEY) !== 'false')
    const fetchBotStatus = async () => {
      try {
        const response = await fetch(`${appConfig.api.baseUrl}/api/bots/status`)
        setBotsEnabled(response.ok && (await response.json()).enabled === true)
      } catch (err) {
        console.error('Failed to fetch bot status:', err)
        setBotsEnabled(false)
      }
    }
    fetchBotStatus()
  }, [])

  const toggleBots = () => {
    localStorage.setItem(BOTS_KEY, String(!acceptBots))
    setAcceptBots(!acceptBots)
  }

  useEffect(() => {
    if (!inQueue) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [inQueue])

  useEffect(() => {
    if (!initializing && !connected) {
      router.push('/')
    }
  }, [connected, initializing, router])

  // Listen for connection count changes and play sound when someone joins
  useEffect(() => {
    if (!ws.connected) return

    const unsubConnectionCount = ws.subscribe('connection:count', (payload: { count?: number }) => {
      const count = payload.count || 0

      // Play sound when count increases (skip the initial value)
      if (prevOnlineCountRef.current !== null && count > prevOnlineCountRef.current) {
        play('player-joined', { volume: 0.5 })
      }
      prevOnlineCountRef.current = count
    })

    return () => unsubConnectionCount()
  }, [ws.connected, ws.subscribe, play])

  // Listen for queue updates and room assignments
  useEffect(() => {
    if (!ws.connected || !address) return

    const unsubQueueUpdate = ws.subscribe('queue:update', (payload: QueueUpdatePayload) => {
      if (payload.queueKey !== `REGULAR:${config?.quickMatch.seatPrice}`) return
      const at = Date.now()
      setNow(at)
      setQueue({
        people: payload.count - payload.bots,
        bots: payload.bots,
        botsAt: payload.botsInMs === null ? null : at + payload.botsInMs,
        fullAt: payload.fullInMs === null ? null : at + payload.fullInMs,
      })
    })

    const unsubRoomAssigned = ws.subscribe('room:assigned', (payload: { roomId: string }) => {
      toast.success('Your room is ready')
      setInQueue(false)
      router.push(`/room/${payload.roomId}`)
    })

    const unsubQueueJoined = ws.subscribe('queue:joined', () => {
      // Confirmation that we're in the queue
      setInQueue(true)
    })

    const unsubQueueLeft = ws.subscribe('queue:left', () => {
      setInQueue(false)
    })

    const unsubError = ws.subscribe('error', (payload: { message: string }) => {
      // If there's an error while in queue, reset state
      if (inQueue) {
        setInQueue(false)
        toast.error(payload.message || 'Queue error')
      }
    })

    return () => {
      unsubQueueUpdate()
      unsubRoomAssigned()
      unsubQueueJoined()
      unsubQueueLeft()
      unsubError()
    }
  }, [ws.connected, ws.subscribe, address, router, toast, inQueue, config?.quickMatch.seatPrice])

  // The server drops people who disconnect while waiting, so take the place again after a connection loss.
  useEffect(() => {
    if (!ws.connected) {
      droppedFromQueue.current = inQueue
    } else if (droppedFromQueue.current) {
      droppedFromQueue.current = false
      joinQueue()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.connected])

  const createRoom = async (mode: 'REGULAR' | 'EXTREME', seatPrice: number, playerCount: number) => {
    const minPrice = config?.customRoom.minSeatPrice || 25
    if (seatPrice < minPrice) {
      toast.error(`Minimum seat price is ${minPrice} KAS`)
      return
    }

    try {
      setLoading(true)
      const response = await fetch(`${appConfig.api.baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, seatPrice, playerCount }),
      })

      if (!response.ok) {
        throw new Error('Failed to create room')
      }

      const data = await response.json()
      toast.success('Room created!')
      router.push(`/room/${data.room.id}`)
    } catch {
      toast.error('Failed to create room. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  const joinQueue = () => {
    if (!config) return
    ws.send('join_queue', {
      walletAddress: address,
      mode: 'REGULAR',
      seatPrice: config.quickMatch.seatPrice,
      wantsBots: withBots, // only after the player was shown the choice
    })
  }

  const handleQuickMatch = () => {
    if (!ws.connected || !address || !config) {
      toast.error('Not connected')
      return
    }

    setInQueue(true)
    joinQueue()
    toast.info('Searching for players...')
  }

  const handleLeaveQueue = () => {
    droppedFromQueue.current = false
    if (ws.connected) ws.send('leave_queue', { walletAddress: address })
    setInQueue(false)
    toast.info('Left queue')
  }

  const handleCreateCustomRoom = () => {
    const price = parseFloat(customPrice)
    const minPrice = config?.customRoom.minSeatPrice || 25
    const maxPrice = config?.customRoom.maxSeatPrice || 10000

    if (isNaN(price) || price < 0) {
      toast.error('Please enter a valid price')
      return
    }
    if (price < minPrice) {
      toast.error(`Minimum seat price is ${minPrice} KAS`)
      return
    }
    if (price > maxPrice) {
      toast.error(`Maximum seat price is ${formatKAS(maxPrice, 0)} KAS`)
      return
    }
    createRoom(customMode, price, customPlayerCount)
  }

  if (initializing) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-void">
        <div className="text-center">
          <div className="relative w-16 h-16 mx-auto mb-6">
            <div className="absolute inset-0 rounded-full border-2 border-edge animate-spin" style={{ animationDuration: '3s' }} />
            <div className="absolute inset-2 rounded-full border border-gold/30" />
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-gold/50" />
          </div>
          <p className="text-ash font-mono text-sm">LOADING CHAMBER...</p>
        </div>
      </div>
    )
  }

  const minPrice = config?.customRoom.minSeatPrice || 25
  const maxPrice = config?.customRoom.maxSeatPrice || 10000

  const secondsTo = (at: number) => Math.max(0, Math.ceil((at - now) / 1000))
  const waitingFor = !withBots || queue.fullAt === null || queue.botsAt === null
    ? 'Waiting for more players'
    : queue.bots === 0
      ? `Bots start joining in ${secondsTo(queue.botsAt)}s`
      : `Room full in ${secondsTo(queue.fullAt)}s`

  return (
    <div className="min-h-screen bg-void pt-14 md:pt-20 pb-4 md:pb-8">
      {/* Background effects */}
      <div className="fixed inset-0 bg-gradient-to-b from-void via-noir to-void pointer-events-none" />
      <div className="fixed top-1/3 left-1/2 -translate-x-1/2 w-[800px] h-[400px] bg-gold/3 rounded-full blur-[150px] pointer-events-none" />

      <div className="relative z-10 max-w-2xl mx-auto px-3 md:px-4 space-y-4 md:space-y-8">
        {/* Header - compact on mobile */}
        <div className="text-center animate-fade-in">
          <h1 className="font-display text-3xl md:text-5xl tracking-wider mb-1 md:mb-2">
            <span className="text-gradient-gold">GAME</span>
            <span className="text-chalk ml-2 md:ml-3">LOBBY</span>
          </h1>
          <div className="divider-gold w-24 md:w-32 mx-auto" />
        </div>

        {/* Tab Selector - compact on mobile */}
        <div className="flex gap-1 p-1 md:p-1.5 bg-noir border border-edge rounded-lg md:rounded-xl animate-slide-up" style={{ animationDelay: '0.1s', opacity: 0 }}>
          <button
            onClick={() => { play('click'); setActiveTab('custom') }}
            className={`flex-1 py-2 md:py-3 px-3 md:px-4 rounded-md md:rounded-lg font-display text-sm md:text-base tracking-wide transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold ${
              activeTab === 'custom'
                ? 'bg-gradient-to-r from-gold to-gold-dark text-void shadow-gold'
                : 'text-ash hover:text-chalk'
            }`}
          >
            CREATE ROOM
          </button>
          <button
            onClick={() => { play('click'); config?.quickMatch.enabled && setActiveTab('quickmatch') }}
            disabled={!config?.quickMatch.enabled}
            className={`flex-1 py-2 md:py-3 px-3 md:px-4 rounded-md md:rounded-lg font-display text-sm md:text-base tracking-wide transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold ${
              !config?.quickMatch.enabled
                ? 'text-ember cursor-not-allowed opacity-50'
                : activeTab === 'quickmatch'
                  ? 'bg-gradient-to-r from-gold to-gold-dark text-void shadow-gold'
                  : 'text-ash hover:text-chalk'
            }`}
          >
            QUICK MATCH
          </button>
        </div>

        {/* Quick Match Panel */}
        {activeTab === 'quickmatch' && config?.quickMatch.enabled && (
          <Card variant="elevated" className="animate-slide-up" style={{ animationDelay: '0.2s', opacity: 0 }}>
            <CardContent className="!p-4 md:!p-6 space-y-4 md:space-y-6">
              <div className="text-center">
                <div className="inline-flex items-center gap-2 md:gap-3 px-3 md:px-4 py-1.5 md:py-2 bg-smoke/50 border border-edge rounded-full mb-2 md:mb-4">
                  <div className="relative">
                    <div className="w-2 h-2 bg-alive-light rounded-full" />
                    <div className="absolute inset-0 w-2 h-2 bg-alive-light rounded-full animate-ping opacity-75" />
                  </div>
                  <span className="text-xs md:text-sm font-mono text-ash">
                    {queue.people} {queue.people === 1 ? 'player' : 'players'} waiting{withBots && queue.bots > 0 ? `, ${queue.bots} ${queue.bots === 1 ? 'bot' : 'bots'}` : ''}
                  </span>
                </div>
                <p className="text-ash text-xs md:text-sm">
                  {withBots
                    ? `People get ${config.quickMatch.botsAfterSeconds} seconds to join. Then bots take the empty seats.`
                    : `The room starts when ${config.quickMatch.minPlayers} players have joined.`}
                </p>
              </div>

              {/* Quick Match Info - compact on mobile */}
              <div className="grid grid-cols-3 gap-2 md:gap-3">
                <div className="bg-smoke/50 border border-edge p-2 md:p-4 rounded-lg md:rounded-xl text-center">
                  <span className="text-[8px] md:text-[10px] font-mono text-ember uppercase tracking-wider block mb-0.5 md:mb-1">Entry</span>
                  <span className="font-display text-lg md:text-2xl text-gold">{config.quickMatch.seatPrice}</span>
                  <span className="text-[10px] md:text-xs text-ash ml-0.5 md:ml-1">KAS</span>
                </div>
                <div className="bg-smoke/50 border border-edge p-2 md:p-4 rounded-lg md:rounded-xl text-center">
                  <span className="text-[8px] md:text-[10px] font-mono text-ember uppercase tracking-wider block mb-0.5 md:mb-1">Players</span>
                  <span className="font-display text-lg md:text-2xl text-chalk">{config.quickMatch.minPlayers}</span>
                </div>
                <div className="bg-smoke/50 border border-edge p-2 md:p-4 rounded-lg md:rounded-xl text-center">
                  <span className="text-[8px] md:text-[10px] font-mono text-ember uppercase tracking-wider block mb-0.5 md:mb-1">Win</span>
                  <span className="font-display text-lg md:text-2xl text-alive-light">
                    {formatKASPrecise(calculatePayouts(
                      config.quickMatch.seatPrice,
                      config.quickMatch.minPlayers,
                      config.houseCutPercent,
                      config.quickMatch.minPlayers - 1
                    ).perSurvivor, 2)}
                  </span>
                  <span className="text-[10px] md:text-xs text-ash ml-0.5 md:ml-1 hidden md:inline">KAS</span>
                </div>
              </div>

              {/* Quick Match Button */}
              {!inQueue ? (
                <Button
                  variant="primary"
                  size="lg"
                  fullWidth
                  loading={loading || botsEnabled === null}
                  onClick={handleQuickMatch}
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                  </svg>
                  <span>FIND MATCH</span>
                </Button>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-center gap-3 py-4">
                    <div className="w-5 h-5 border-2 border-gold border-t-transparent rounded-full animate-spin" />
                    <span className="text-gold font-display tracking-wider tabular-nums" role="status">{waitingFor}</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="lg"
                    fullWidth
                    onClick={handleLeaveQueue}
                  >
                    CANCEL
                  </Button>
                </div>
              )}

              {/* Whether bots may take empty seats in this player's game */}
              {botsEnabled && (
                <div className="border-t border-edge pt-4 mt-2">
                  <button
                    role="switch"
                    aria-checked={acceptBots}
                    aria-label="Play with bots"
                    disabled={inQueue}
                    onClick={() => { play('click'); toggleBots() }}
                    className="w-full disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-between p-3 bg-smoke/30 border border-edge hover:border-edge-light rounded-lg transition-colors group"
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-lg bg-gunmetal flex items-center justify-center">
                        <svg className="w-4 h-4 text-ember" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                        </svg>
                      </div>
                      <div className="text-left">
                        <span className="text-xs font-mono text-ember uppercase tracking-wider block">Play with bots</span>
                        <span className="text-xs text-ash">The house runs the bots and bets its own money</span>
                      </div>
                    </div>
                    <div className={`relative w-11 h-6 rounded-full transition-colors ${acceptBots ? 'bg-alive' : 'bg-gunmetal'}`}>
                      <div className={`absolute top-0.5 w-5 h-5 rounded-full bg-chalk shadow transition-transform ${acceptBots ? 'translate-x-5' : 'translate-x-0.5'}`} />
                    </div>
                  </button>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Custom Room Panel */}
        {activeTab === 'custom' && (
          <Card variant="elevated" className="animate-slide-up" style={{ animationDelay: '0.2s', opacity: 0 }}>
            <CardContent className="space-y-6">
              {!config?.customRoom.enabled ? (
                <div className="text-center py-12">
                  <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-smoke/50 border border-edge mb-4">
                    <svg className="w-8 h-8 text-gold" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </div>
                  <h3 className="font-display text-2xl text-gold tracking-wider mb-2">COMING SOON</h3>
                  <p className="text-ash text-sm max-w-xs mx-auto">
                    Custom rooms are being prepared. Use Quick Match to start playing now.
                  </p>
                </div>
              ) : (
              <>
              <p className="text-ash text-sm text-center">
                Configure your private chamber and await your challengers.
              </p>

              {/* Mode Selector */}
              <div>
                <label className="block text-xs font-mono text-ember uppercase tracking-wider mb-3">
                  Game Mode
                </label>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {/* Regular Mode */}
                  <button
                    onClick={() => { play('click'); setCustomMode('REGULAR') }}
                    disabled={!config?.modes.REGULAR.enabled}
                    className={`group relative p-5 rounded-xl border-2 transition-all text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold focus-visible:ring-offset-2 focus-visible:ring-offset-noir ${
                      !config?.modes.REGULAR.enabled
                        ? 'border-edge bg-smoke/30 cursor-not-allowed opacity-50'
                        : customMode === 'REGULAR'
                          ? 'border-gold bg-gold/10'
                          : 'border-edge bg-smoke/50 hover:border-edge-light'
                    }`}
                  >
                    {customMode === 'REGULAR' && config?.modes.REGULAR.enabled && (
                      <div className="absolute inset-0 rounded-xl bg-gold/5 blur-xl" />
                    )}
                    <div className="relative">
                      <div className="flex items-center gap-2 mb-2">
                        <span className={`font-display text-lg tracking-wider ${customMode === 'REGULAR' && config?.modes.REGULAR.enabled ? 'text-gold' : 'text-chalk'}`}>
                          REGULAR
                        </span>
                        <div className="flex gap-0.5">
                          {Array.from({ length: 6 }, (_, i) => (
                            <div
                              key={i}
                              className={`w-1.5 h-1.5 rounded-full ${i === 3 ? 'bg-blood-light' : 'bg-edge-light'}`}
                            />
                          ))}
                        </div>
                      </div>
                      <div className="text-xs text-ash font-mono mb-2">{customPlayerCount} PLAYERS</div>
                      <div className="text-sm text-ember">
                        {config?.modes.REGULAR.description || 'Classic chamber. One bullet, six souls. One falls, five split the pot.'}
                      </div>
                    </div>
                  </button>

                  {/* Extreme Mode */}
                  <button
                    onClick={() => { play('click'); config?.modes.EXTREME.enabled && setCustomMode('EXTREME') }}
                    disabled={!config?.modes.EXTREME.enabled}
                    className={`relative p-5 rounded-xl border-2 transition-all text-left ${
                      !config?.modes.EXTREME.enabled
                        ? 'border-edge bg-smoke/30 cursor-not-allowed opacity-50'
                        : customMode === 'EXTREME'
                          ? 'border-blood bg-blood/10'
                          : 'border-edge bg-smoke/50 hover:border-edge-light'
                    }`}
                  >
                    <div className="flex items-center gap-2 mb-2">
                      <span className="font-display text-lg tracking-wider text-blood-light">
                        LAST MAN STANDING
                      </span>
                      {!config?.modes.EXTREME.enabled && (
                        <span className="text-[10px] bg-steel/50 px-2 py-0.5 rounded-full font-mono uppercase text-ember">
                          Soon
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-ash font-mono mb-2">6-50 PLAYERS</div>
                    <div className="text-sm text-ember">
                      {config?.modes.EXTREME.description || 'High stakes elimination. Multiple rounds until one survivor takes all.'}
                    </div>
                  </button>
                </div>
              </div>

              {/* Player Count */}
              {customMode === 'REGULAR' && (
                <div>
                  <label className="block text-xs font-mono text-ember uppercase tracking-wider mb-3">
                    Players
                  </label>
                  <div className="flex gap-2">
                    {[2, 3, 4, 5, 6].map(n => (
                      <button
                        key={n}
                        onClick={() => { play('click'); setCustomPlayerCount(n) }}
                        className={`flex-1 py-3 rounded-xl border-2 font-display text-lg transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold focus-visible:ring-offset-2 focus-visible:ring-offset-noir ${
                          customPlayerCount === n
                            ? 'border-gold bg-gold/10 text-gold'
                            : 'border-edge bg-smoke/50 text-ash hover:border-edge-light'
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Price Input */}
              <div>
                <label className="block text-xs font-mono text-ember uppercase tracking-wider mb-3">
                  Seat Price
                </label>
                <div className="relative">
                  <input
                    type="number"
                    min={minPrice}
                    step="1"
                    value={customPrice}
                    onChange={(e) => setCustomPrice(e.target.value)}
                    className="w-full px-5 py-4 bg-smoke border border-edge rounded-xl text-chalk font-mono text-lg
                      focus:outline-none focus:border-gold focus:ring-1 focus:ring-gold
                      placeholder:text-ember"
                    placeholder="Enter amount..."
                  />
                  <div className="absolute right-4 top-1/2 -translate-y-1/2 flex items-center gap-2">
                    <span className="text-gold font-display tracking-wider">KAS</span>
                  </div>
                </div>
                <div className="flex items-center justify-between mt-2 text-xs text-ember">
                  <span>Minimum: {minPrice} KAS</span>
                  <span>Maximum: {formatKAS(maxPrice, 0)} KAS</span>
                </div>
              </div>

              {/* Pot Preview */}
              <div className="border border-edge bg-smoke/50 rounded-xl p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-mono text-ember uppercase tracking-wider">Total Pot</span>
                  <div className="flex items-baseline gap-2">
                    <span className="font-display text-2xl text-gold">
                      {formatKAS(parseFloat(customPrice) * customPlayerCount || 0, 0)}
                    </span>
                    <span className="text-sm text-ash">KAS</span>
                  </div>
                </div>
                <div className="flex items-center justify-between mt-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono text-ember uppercase tracking-wider">Survivor Wins</span>
                    {(() => {
                      const price = parseFloat(customPrice) || 0
                      const wins = calculatePayouts(price, customPlayerCount, config?.houseCutPercent ?? 5, customPlayerCount - 1).perSurvivor
                      const profit = price > 0 ? Math.round((wins - price) / price * 100) : 0
                      return <span className="text-xs font-mono text-alive-light">+{profit}%</span>
                    })()}
                  </div>
                  <div className="flex items-baseline gap-2">
                    <span className="font-display text-xl text-alive-light">
                      {formatKAS(calculatePayouts(
                        parseFloat(customPrice) || 0,
                        customPlayerCount,
                        config?.houseCutPercent ?? 5,
                        customPlayerCount - 1
                      ).perSurvivor, 1)}
                    </span>
                    <span className="text-sm text-ash">KAS</span>
                  </div>
                </div>
              </div>

              {/* Create Button */}
              <Button
                variant="primary"
                size="lg"
                fullWidth
                loading={loading}
                onClick={handleCreateCustomRoom}
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6v6m0 0v6m0-6h6m-6 0H6" />
                </svg>
                <span>CREATE CHAMBER</span>
              </Button>

              {/* Warning */}
              <div className="flex items-start gap-3 p-3 border border-blood/20 bg-blood/5 rounded-lg">
                <svg className="w-4 h-4 text-blood-light flex-shrink-0 mt-0.5" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
                </svg>
                <p className="text-xs text-ash">
                  <span className="text-blood-light font-medium">Remember:</span>{' '}
                  Only play with funds you can afford to lose. The chamber shows no mercy.
                </p>
              </div>
              </>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  )
}
