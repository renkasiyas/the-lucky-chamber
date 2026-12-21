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
  const [activeTab, setActiveTab] = useState<LobbyTab>('quickmatch')
  const [loading, setLoading] = useState(false)
  const [customMode, setCustomMode] = useState<'REGULAR' | 'EXTREME'>('REGULAR')
  const [customPlayerCount, setCustomPlayerCount] = useState(6)
  const [customPrice, setCustomPrice] = useState<string>('25')
  const [configError, setConfigError] = useState(false)
  const [configAttempt, setConfigAttempt] = useState(0)
  const [config, setConfig] = useState<GameConfig | null>(null)
  // Deadlines are kept in this browser's own time, so a wrong clock does not matter.
  const [queue, setQueue] = useState<{ people: number; bots: number; botsAt: number | null; fullAt: number | null }>({ people: 0, bots: 0, botsAt: null, fullAt: null })
  const [now, setNow] = useState(() => Date.now())
  const [inQueue, setInQueue] = useState(false)
  const [queueLeaving, setQueueLeaving] = useState(false)
  const [botsEnabled, setBotsEnabled] = useState<boolean | null>(null) // null until the server has answered
  const [acceptBots, setAcceptBots] = useState(true)
  const withBots = botsEnabled === true && acceptBots
  const droppedFromQueue = useRef(false)
  const queueExitRequested = useRef(false)
  const prevOnlineCountRef = useRef<number | null>(null)
  const toast = useToast()
  const { play } = useSound()
  const activeRoomChecked = useRef<string | null>(null)

  const ws = useWebSocket(appConfig.ws.url)

  // Check if user is already in an active room and redirect (runs once per address)
  useEffect(() => {
    if (!address || activeRoomChecked.current === address) return
    activeRoomChecked.current = address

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
        setConfigError(false)
        const response = await fetch(`${appConfig.api.baseUrl}/api/config`)
        if (response.ok) {
          const data = await response.json()
          setConfig(data)
          setActiveTab(data.quickMatch.enabled ? 'quickmatch' : 'custom')
          setCustomPrice(String(data.customRoom.minSeatPrice))
          setCustomPlayerCount(data.customRoom.maxPlayers)
        } else { setConfigError(true) }
      } catch (err) {
        console.error('Failed to fetch config:', err)
        setConfigError(true)
      }
    }
    fetchConfig()
  }, [configAttempt])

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
      setQueueLeaving(false)
      setInQueue(false)
      toast.info('Left queue')
    })

    const unsubError = ws.subscribe('error', (payload: { message: string }) => {
      // If there's an error while in queue, reset state
      if (inQueue) {
        if (!queueLeaving) setInQueue(false)
        setQueueLeaving(false)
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
  }, [ws.connected, ws.subscribe, address, router, toast, inQueue, queueLeaving, config?.quickMatch.seatPrice])

  // The server drops people who disconnect while waiting, so take the place again after a connection loss.
  useEffect(() => {
    if (!ws.connected) {
      droppedFromQueue.current = inQueue
    } else if (droppedFromQueue.current) {
      droppedFromQueue.current = false
      if (queueExitRequested.current) handleLeaveQueue()
      else joinQueue()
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

    queueExitRequested.current = false
    setInQueue(true)
    joinQueue()
    toast.info('Searching for players...')
  }

  const handleLeaveQueue = () => {
    if (!ws.connected) {
      toast.error('Reconnecting. Try again when connected.')
      return
    }
    queueExitRequested.current = true
    droppedFromQueue.current = false
    setQueueLeaving(true)
    ws.send('leave_queue', { walletAddress: address })
  }

  useEffect(() => {
    if (!queueLeaving) return
    const timeout = setTimeout(() => {
      setQueueLeaving(false)
      toast.error('Could not confirm leaving. Please try again.')
    }, 8000)
    return () => clearTimeout(timeout)
  }, [queueLeaving, toast])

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
    <div className="min-h-screen bg-void flow-shell">
      <div className="relative max-w-xl mx-auto px-5 space-y-6">
        <header className="pt-3 md:pt-6">
          <p className="flow-eyebrow mb-2">The Lucky Chamber</p>
          <h1 className="font-display text-3xl md:text-4xl text-chalk">Choose your table.</h1>
          <p className="text-ash text-sm mt-3">Find other players or bring your own.</p>
        </header>

        <div role="tablist" aria-label="Table type" className="grid grid-cols-2 p-1 bg-smoke rounded-xl border border-edge">
          {(['quickmatch', 'custom'] as const).map(tab => (
            <button key={tab} role="tab" id={`tab-${tab}`} aria-selected={activeTab === tab} aria-controls={`panel-${tab}`}
              disabled={inQueue || !config || !(tab === 'quickmatch' ? config.quickMatch.enabled : config.customRoom.enabled)}
              onClick={() => { play('click'); setActiveTab(tab) }}
              className={`rounded-lg px-3 py-3 text-sm font-medium transition-colors disabled:cursor-not-allowed ${activeTab === tab ? 'bg-gold text-void shadow-sm' : 'text-ash hover:text-chalk'}`}>
              {tab === 'quickmatch' ? 'QUICK MATCH' : 'CREATE ROOM'}
            </button>
          ))}
        </div>
        {!config && (configError ? <div className="text-center py-8 space-y-4"><p role="alert" className="text-ash">Couldn’t load tables. Check your connection and try again.</p><Button variant="secondary" onClick={() => setConfigAttempt(n => n + 1)}>Try again</Button></div> : <p role="status" className="text-ash text-center py-10">Loading tables…</p>)}

        {activeTab === 'quickmatch' && config?.quickMatch.enabled && (
          <Card variant="elevated" id="panel-quickmatch" role="tabpanel" aria-labelledby="tab-quickmatch">
            <CardContent className="space-y-6 !p-5 md:!p-7">
              <div>
                <h2 className="font-display text-2xl text-chalk">A seat at the next table.</h2>
                <p className="text-sm text-ash mt-2">{queue.people} {queue.people === 1 ? 'player' : 'players'} waiting{withBots && queue.bots > 0 ? `, ${queue.bots} ${queue.bots === 1 ? 'bot' : 'bots'}` : ''}</p>
              </div>
              <dl className="grid grid-cols-3 gap-3 border-y border-edge py-5">
                <div><dt className="text-xs text-ash mb-2">Your stake</dt><dd className="text-lg font-semibold text-gold tabular-nums">{config.quickMatch.seatPrice} <span className="text-xs font-normal">KAS</span></dd></div>
                <div><dt className="text-xs text-ash mb-2">Players</dt><dd className="text-lg font-semibold text-chalk">{config.quickMatch.minPlayers}</dd></div>
                <div><dt className="text-xs text-ash mb-2">Survivor payout*</dt><dd className="text-lg font-semibold text-chalk tabular-nums">{formatKASPrecise(calculatePayouts(config.quickMatch.seatPrice, config.quickMatch.minPlayers, config.houseCutPercent, config.quickMatch.minPlayers - 1).perSurvivor, 2)} <span className="text-xs font-normal">KAS</span></dd></div>
              </dl>
              {botsEnabled && (
                <button role="switch" aria-checked={acceptBots} aria-label="Play with bots" disabled={inQueue}
                  onClick={() => { play('click'); toggleBots() }}
                  className="w-full flex items-center gap-4 text-left rounded-xl bg-smoke p-4 disabled:opacity-60">
                  <span className="flex-1"><span className="block text-sm font-medium text-chalk">Play with bots</span><span className="block text-xs text-ash mt-1">The house runs the bots and bets its own money</span></span>
                  <span aria-hidden="true" className={`relative shrink-0 w-11 h-6 rounded-full transition-colors ${acceptBots ? 'bg-gold' : 'bg-gunmetal'}`}><span className={`absolute top-0.5 w-5 h-5 rounded-full shadow-sm transition-transform ${acceptBots ? 'bg-void translate-x-5' : 'bg-chalk translate-x-0.5'}`} /></span>
                </button>
              )}
              <p className="text-sm text-ash">{withBots ? config.quickMatch.botsAfterSeconds === 0 ? `Available bots fill empty seats in about ${config.quickMatch.lobbySeconds} seconds.` : `People get ${config.quickMatch.botsAfterSeconds} seconds to join. Then bots take the empty seats.` : `The room starts when ${config.quickMatch.minPlayers} players have joined.`}</p>
              {!inQueue ? (
                <Button variant="primary" size="lg" fullWidth loading={loading || botsEnabled === null} disabled={!ws.connected} onClick={handleQuickMatch}>FIND MATCH</Button>
              ) : (
                <div className="space-y-3">
                  <p role="status" className="text-gold text-sm text-center tabular-nums">{!ws.connected ? 'Reconnecting to your queue…' : waitingFor}</p>
                  <Button variant="secondary" size="lg" fullWidth loading={queueLeaving} disabled={!ws.connected} onClick={handleLeaveQueue}>{queueLeaving ? 'Leaving queue…' : 'CANCEL'}</Button>
                </div>
              )}
              <p className="text-xs text-ash">The {formatKAS(config.quickMatch.seatPrice * config.quickMatch.minPlayers, 0)} KAS table pot combines every player’s stake. You sign only your own input.</p>
              <p className="text-xs text-ember">*Estimated after the {config.houseCutPercent}% house fee, before network fees. Review the exact amount in your wallet.</p>
            </CardContent>
          </Card>
        )}

        {activeTab === 'custom' && config?.customRoom.enabled && (
          <Card variant="elevated" id="panel-custom" role="tabpanel" aria-labelledby="tab-custom">
            <CardContent className="space-y-6 !p-5 md:!p-7">
              <div><h2 className="font-display text-2xl text-chalk">Bring your own players.</h2><p className="text-sm text-ash mt-2">Share a private room link with friends. Bots don’t join private rooms.</p></div>
              <fieldset>
                <legend className="text-sm font-medium text-chalk mb-3">Game mode</legend>
                <div className="flex gap-2">{(['REGULAR', 'EXTREME'] as const).filter(mode => config.modes[mode].enabled).map(mode => <button key={mode} aria-pressed={customMode === mode} onClick={() => { play('click'); setCustomMode(mode) }} className={`px-4 py-2 rounded-lg border text-sm ${customMode === mode ? 'border-gold/50 bg-gold/10 text-gold' : 'border-edge text-ash'}`}>{mode === 'REGULAR' ? 'REGULAR' : 'LAST MAN STANDING'}</button>)}</div>
                <p className="text-xs text-ash mt-3">{customMode === 'REGULAR' ? `${customPlayerCount} players. One falls; survivors split the pot.` : config.modes[customMode].description}</p>
              </fieldset>
              <fieldset>
                <legend className="text-sm font-medium text-chalk mb-3">Players</legend>
                <div className="flex gap-2">{Array.from({ length: config.customRoom.maxPlayers - config.customRoom.minPlayers + 1 }, (_, i) => config.customRoom.minPlayers + i).map(n => <button key={n} aria-pressed={customPlayerCount === n} onClick={() => { play('click'); setCustomPlayerCount(n) }} className={`flex-1 rounded-lg border py-2 text-sm font-medium ${customPlayerCount === n ? 'border-gold/50 bg-gold/10 text-gold' : 'border-edge bg-smoke text-ash'}`}>{n}</button>)}</div>
              </fieldset>
              <div>
                <label htmlFor="seat-price" className="block text-sm font-medium text-chalk mb-3">Seat Price</label>
                <div className="relative"><input id="seat-price" type="number" inputMode="decimal" min={minPrice} max={maxPrice} step="1" value={customPrice} onChange={e => setCustomPrice(e.target.value)} aria-describedby="price-limits" className="w-full px-4 py-3 pr-16 bg-smoke border border-edge rounded-xl text-chalk tabular-nums focus:outline-none focus:border-gold focus:ring-1 focus:ring-gold" placeholder="Enter amount..." /><span className="absolute right-4 top-1/2 -translate-y-1/2 text-sm text-gold">KAS</span></div>
                <p id="price-limits" className="text-xs text-ash mt-2">{minPrice}–{formatKAS(maxPrice, 0)} KAS per player</p>
              </div>
              <dl className="space-y-3 border-t border-edge pt-5 text-sm">
                <div className="flex justify-between gap-3"><dt className="text-ash">Total Pot</dt><dd className="font-semibold text-chalk tabular-nums">{formatKAS(parseFloat(customPrice) * customPlayerCount || 0, 0)} KAS</dd></div>
                <div className="flex justify-between gap-3"><dt className="text-ash">Estimated survivor payout*</dt><dd className="font-semibold text-gold tabular-nums">{formatKAS(calculatePayouts(parseFloat(customPrice) || 0, customPlayerCount, config.houseCutPercent, customPlayerCount - 1).perSurvivor, 1)} KAS</dd></div>
              </dl>
              <Button variant="primary" size="lg" fullWidth loading={loading} onClick={handleCreateCustomRoom}>CREATE CHAMBER</Button>
              <p className="text-xs text-ember">*After the {config.houseCutPercent}% house fee, before network fees. Creating a room does not spend funds.</p>
            </CardContent>
          </Card>
        )}
        <p className="text-xs text-ember text-center pb-3">Only play with funds you can afford to lose. 18+ only.</p>
      </div>
    </div>
  )
}
