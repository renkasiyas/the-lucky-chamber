// ABOUTME: Regression tests for Enter Chamber deposit/funding status honesty
// ABOUTME: "Deposit sent" copy may appear only after the wallet returns a real txid

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent, cleanup } from '@testing-library/react'
import RoomPage from '../../../../app/room/[id]/page'
import config from '../../../../lib/config'
import { addressFromP2sh } from '../../../../../shared/covenant/address'
import { ANSWER_WINDOW, buildPot, hashesOf, numberOf, type PotTerms } from '../../../../../shared/covenant/pot'
import { SETTLE_FEE, STEP_FEE, seatInput } from '../../../../../shared/covenant/amounts'
import type { CovenantState } from '../../../../../shared/covenant/protocol'

// config is `as const`; the build bakes this flag, tests switch it per case.
const deposit = config.deposit as { covenant: boolean }

// A stable router, like Next's: the page's fetch effect depends on its identity.
const mockRouter = { push: vi.fn() }
vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
}))

const mockUseKasware = vi.fn()
vi.mock('../../../../hooks/useKasware', () => ({
  useKasware: () => mockUseKasware(),
}))

type Handler = (payload: any) => void
const handlers = new Map<string, Set<Handler>>()
const sent: Array<{ event: string; payload: any }> = []
let onSend: (event: string, payload: any) => void = () => {}
const subscribe = vi.fn((event: string, handler: Handler) => {
  if (!handlers.has(event)) handlers.set(event, new Set())
  handlers.get(event)!.add(handler)
  return () => handlers.get(event)?.delete(handler)
})
const send = vi.fn((event: string, payload: any) => {
  sent.push({ event, payload })
  onSend(event, payload)
})
function emit(event: string, payload: any) {
  for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
}

vi.mock('../../../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connected: true, subscribe, send }),
}))

vi.mock('../../../../hooks/useSound', () => ({
  useSound: () => ({ play: vi.fn() }),
}))

const toastSuccess = vi.fn()
const toastError = vi.fn()
const toastInfo = vi.fn()
vi.mock('../../../../components/ui/Toast', async () => {
  const actual = await vi.importActual('../../../../components/ui/Toast')
  return {
    ...actual,
    useToast: () => ({ success: toastSuccess, error: toastError, info: toastInfo, warning: vi.fn() }),
  }
})

let reportHistoricalDeath = false
vi.mock('../../../../components/game/ChamberGame', async () => {
  const { useEffect } = await import('react')
  return { ChamberGame: ({ onFinalDeathAnimationComplete }: any) => {
    useEffect(() => { if (reportHistoricalDeath) onFinalDeathAnimationComplete?.(0) }, [])
    return <div data-testid="chamber-game" />
  } }
})
vi.mock('../../../../components/game/GameFinishedOverlay', () => ({
  GameFinishedOverlay: () => <div data-testid="game-finished-overlay" />,
}))
vi.mock('../../../../components/ui/ProvablyFairModal', () => ({
  ProvablyFairButton: () => <button>Provably Fair</button>,
}))

const ROOM_ID = 'room-enter-1'
const addressFor = (byte: string) => addressFromP2sh(`aa20${byte.repeat(32)}87`, 'testnet-10')
const ADDRESS = addressFor('11')
const TXID = 'a'.repeat(64)
const DEPOSIT_SENT_COPY = 'Your deposit was sent. This usually takes a few seconds.'

function emptySeat(index: number) {
  return { index, walletAddress: null, depositAddress: null, confirmed: false, alive: true }
}

function lobbyRoom() {
  return {
    id: ROOM_ID,
    mode: 'REGULAR',
    state: 'LOBBY',
    seatPrice: 25,
    houseCutPercent: 5,
    maxPlayers: 2,
    minPlayers: 2,
    seats: [0, 1].map(emptySeat),
    confirmedSeats: 0,
    currentRound: 0,
    serverCommit: 'commit',
    rounds: [],
    payoutTxId: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + 120_000,
    lockedAt: null,
    playingAt: null,
    settledAt: null,
  }
}

function joinedRoom() {
  const room = lobbyRoom()
  room.state = 'FUNDING'
  room.seats[0] = {
    ...emptySeat(0),
    walletAddress: ADDRESS as any,
    depositAddress: 'kaspatest:qqseatdeposit000000000000000000000000000000000000000000000' as any,
  }
  return room
}

function wallet(overrides: Record<string, unknown> = {}) {
  return {
    connected: true,
    initializing: false,
    address: ADDRESS,
    connecting: false,
    connect: vi.fn(),
    disconnect: vi.fn(),
    balance: { total: '10000000000', confirmed: '10000000000', unconfirmed: '0' },
    refreshBalance: vi.fn(),
    sendKaspa: vi.fn(async () => TXID),
    signMessage: vi.fn(async () => 'signature'),
    signJoin: vi.fn(),
    getPublicKey: vi.fn(async () => '02' + 'b'.repeat(64)),
    canSignPskt: vi.fn(() => true),
    error: null,
    network: 'kaspa_testnet_10',
    ...overrides,
  }
}

async function enterChamber() {
  const params = Promise.resolve({ id: ROOM_ID })
  await act(async () => {
    render(<RoomPage params={params} />)
  })
  const button = await screen.findByText(/ENTER CHAMBER/)
  await act(async () => {
    fireEvent.click(button)
  })
}

describe('Enter Chamber', () => {
  const originalCovenant = deposit.covenant

  beforeEach(() => {
    vi.clearAllMocks()
    reportHistoricalDeath = false
    handlers.clear()
    sent.length = 0
    onSend = (event) => {
      if (event === 'join_room') {
        queueMicrotask(() => emit('room:update', { room: joinedRoom() }))
      }
    }
    vi.mocked(global.fetch = vi.fn()).mockImplementation(async () =>
      ({ ok: true, json: async () => ({ room: lobbyRoom() }) }) as Response
    )
  })

  afterEach(() => {
    deposit.covenant = originalCovenant
  })

  describe('covenant rooms', () => {
    beforeEach(() => {
      deposit.covenant = true
    })

    const OTHER = 'cd'.repeat(192)
    const HOUSE = 'ef'.repeat(192)
    const DAA = 650_000_000
    const SIGNATURE = `41${'ab'.repeat(64)}81`
    const record = () => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('lucky-covenant:'))!)!)

    function state(change: Partial<CovenantState> = {}): CovenantState {
      return {
        roomId: ROOM_ID, stage: 'committing', serverHashes: hashesOf(HOUSE),
        seats: [
          { index: 0, address: ADDRESS, hashes: null, coin: null, signed: false },
          { index: 1, address: addressFor('22'), hashes: hashesOf(OTHER), coin: { transactionId: 'b'.repeat(64), index: 0 }, signed: true },
        ],
        seatInput: seatInput(2_500_000_000n, 2).toString(), terms: null, joinId: null, potTxid: null,
        open: { openings: [null, null], house: [], shots: [] }, fired: 0, missed: null, result: null, ...change,
      }
    }
    function signingState(change: Partial<PotTerms> = {}): CovenantState {
      const hashes = hashesOf(record().secret)
      const terms: PotTerms = {
        network: config.network, stake: '2500000000', settleFee: SETTLE_FEE.toString(), stepFee: STEP_FEE.toString(), houseBps: 500,
        serverHashes: hashesOf(HOUSE), seatHashes: [hashes, hashesOf(OTHER)],
        payoutAddresses: [ADDRESS, addressFor('22')], houseAddress: addressFor('33'), refundDaa: DAA + 45_000, ...change,
      }
      const base = state()
      base.seats[0] = { ...base.seats[0], hashes, coin: { transactionId: TXID, index: 0 } }
      return { ...base, stage: 'signing', terms, joinId: 'c'.repeat(64) }
    }
    const push = (next: CovenantState) => act(async () => emit('covenant:state', next))
    const messages = (event: string) => sent.filter((m) => m.event === event)
    const signer = () => wallet({ signJoin: vi.fn(async () => SIGNATURE) })

    it('releases a waiting seat and navigates only after this room is acknowledged', async () => {
      const kasware = signer()
      mockUseKasware.mockReturnValue(kasware)
      await enterChamber()
      expect(screen.getByText('Players').parentElement).toHaveTextContent('1/2')
      onSend = () => {}
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /leave room/i })) })
      expect(messages('leave_room')).toEqual([{ event: 'leave_room', payload: { roomId: ROOM_ID } }])
      expect(mockRouter.push).not.toHaveBeenCalledWith('/lobby')
      await act(async () => emit('room:left', { roomId: 'another-room' }))
      expect(mockRouter.push).not.toHaveBeenCalledWith('/lobby')
      await act(async () => emit('room:left', { roomId: ROOM_ID }))
      expect(mockRouter.push).toHaveBeenCalledWith('/lobby')
      expect(kasware.sendKaspa).not.toHaveBeenCalled()
      expect(kasware.signJoin).not.toHaveBeenCalled()
    })

    it('keeps the waiting room visible and allows retry when leaving fails', async () => {
      mockUseKasware.mockReturnValue(signer())
      await enterChamber()
      onSend = event => { if (event === 'leave_room') queueMicrotask(() => emit('error', { message: 'Your pot is already funded.' })) }
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /leave room/i })) })
      expect(toastError).toHaveBeenCalledWith('Your pot is already funded.')
      expect(mockRouter.push).not.toHaveBeenCalledWith('/lobby')
      expect(screen.getByRole('button', { name: /leave room/i })).toBeEnabled()
    })

    let potCoins: unknown[] = []

    beforeEach(() => {
      localStorage.clear()
      potCoins = []
      vi.mocked(global.fetch).mockImplementation(async (url) =>
        (String(url).includes('/info/blockdag')
          ? { ok: true, json: async () => ({ virtualDaaScore: String(DAA) }) }
          : String(url).includes('/utxos')
          ? { ok: true, json: async () => potCoins }
          : { ok: true, json: async () => ({ room: lobbyRoom() }) }) as Response
      )
    })

    async function reachSigning(kasware: ReturnType<typeof wallet>) {
      mockUseKasware.mockReturnValue(kasware)
      await enterChamber()
      await push(state())
      await waitFor(() => expect(record().coinTxid).toBe(TXID))
    }

    it('asks for nothing while the room is still filling', async () => {
      const kasware = wallet()
      mockUseKasware.mockReturnValue(kasware)
      await enterChamber()
      expect(await screen.findByText('Seat reserved. Waiting for players...')).toBeInTheDocument()
      expect(messages('covenant:sync').length).toBeGreaterThan(0)
      expect(kasware.sendKaspa).not.toHaveBeenCalled()
      expect(screen.queryByText(DEPOSIT_SENT_COPY)).not.toBeInTheDocument()
    })

    it('prepares the coin, commits without the secret, and signs the pot it rebuilt itself', async () => {
      const kasware = signer()
      await reachSigning(kasware)
      expect(kasware.sendKaspa).toHaveBeenCalledWith(ADDRESS, 2_500_500_000)
      await push(state())
      const { secret } = record()
      expect(messages('covenant:commit')[0].payload.hashes).toEqual(hashesOf(secret))

      const next = signingState()
      await push(next)
      expect(kasware.signJoin).not.toHaveBeenCalled()
      expect(await screen.findByText('25.005 KAS')).toBeInTheDocument()
      expect(screen.getByText(/50 KAS under/)).toBeInTheDocument()
      fireEvent.click(screen.getByText('Review in wallet'))
      await waitFor(() => expect(messages('covenant:signed')).toHaveLength(1))
      const [json, index] = (kasware.signJoin as any).mock.calls[0]
      expect(index).toBe(0)
      expect(JSON.parse(json).outputs).toEqual([{ value: '5000000000', scriptPublicKey: `0000${buildPot(next.terms!).pots[0].scriptHex}` }])
      expect(JSON.stringify(sent)).not.toContain(numberOf(secret, 1))

      await push(next) // the server has not confirmed yet: no second wallet prompt
      expect(kasware.signJoin).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['another payout address', { payoutAddresses: [addressFor('44'), addressFor('22')] }],
      ['a past deadline', { refundDaa: DAA - 1 }],
      ['a bigger house cut', { houseBps: 9900 }],
      ['a higher fee', { settleFee: '2000000000' }],
    ])('refuses to sign a pot with %s', async (_name, change) => {
      const kasware = signer()
      await reachSigning(kasware)
      await push(signingState(change))
      fireEvent.click(await screen.findByText('Review in wallet'))
      expect(await screen.findByText(/Your entry was not signed/)).toBeInTheDocument()
      expect(kasware.signJoin).not.toHaveBeenCalled()
    })

    async function reachPlaying() {
      await reachSigning(signer())
      const signing = signingState()
      await push(signing)
      fireEvent.click(await screen.findByText('Review in wallet'))
      await waitFor(() => expect(record().terms).toBeTruthy())
      return { ...signing, stage: 'playing', potTxid: signing.joinId } as CovenantState
    }
    const coin = (address: string, amount: bigint, transactionId: string, age: number) => ({
      address, outpoint: { transactionId, index: 0 }, utxoEntry: { amount: amount.toString(), blockDaaScore: String(DAA - age) },
    })
    const broadcasts = () => vi.mocked(global.fetch).mock.calls.filter(([url]) => String(url).endsWith('/transactions')).map(([, init]) => JSON.parse(String(init!.body)))

    it('opens numbers only for the funded pot it signed, and shoots only after the trigger', async () => {
      const playing = await reachPlaying()
      await push(playing)
      expect(messages('covenant:open')).toHaveLength(0) // the server says funded, the network does not
      const pot = buildPot(playing.terms!)
      potCoins = [coin(pot.pots[0].address, pot.amount, playing.joinId!, 200)]
      await push(playing)
      await waitFor(() => expect(record().potTxid).toBe(playing.joinId))
      await push(playing)
      expect(messages('covenant:open')[0].payload).toEqual({ roomId: ROOM_ID, number: numberOf(record().secret, 0) })

      const round: CovenantState = { ...playing, open: { openings: [numberOf(record().secret, 0), numberOf(OTHER, 0)], house: [numberOf(HOUSE, 1)], shots: [] } }
      await push(round)
      expect(messages('covenant:shot')).toHaveLength(0)
      await push({ ...round, fired: 1 })
      expect(messages('covenant:shot')[0].payload).toEqual({ roomId: ROOM_ID, round: 1, number: numberOf(record().secret, 1) })
      expect(broadcasts()).toHaveLength(0)
    })

    it('tells everyone who missed their shot, and does not answer for a player who was away', async () => {
      const playing = await reachPlaying()
      const pot = buildPot(playing.terms!)
      localStorage.setItem(Object.keys(localStorage).find((k) => k.startsWith('lucky-covenant:'))!, JSON.stringify({ ...record(), potTxid: playing.joinId }))
      potCoins = [coin(pot.missed[0].address, pot.amount - STEP_FEE, 'd'.repeat(64), 50)]
      await push({ ...playing, fired: 1, missed: 1 })
      expect(await screen.findByText('You missed your shot')).toBeInTheDocument()
      expect(broadcasts()).toHaveLength(0)
    })

    it('answers a false report even after the server claims the game is over', async () => {
      const playing = await reachPlaying()
      const pot = buildPot(playing.terms!)
      localStorage.setItem(Object.keys(localStorage).find((k) => k.startsWith('lucky-covenant:'))!, JSON.stringify({ ...record(), potTxid: playing.joinId }))
      await push({ ...playing, stage: 'closed', result: { kind: 'refund', txid: null } })
      potCoins = [coin(pot.missed[0].address, pot.amount - STEP_FEE, 'd'.repeat(64), -50)] // reported after this page opened
      await waitFor(() => expect(broadcasts().length).toBeGreaterThan(0), { timeout: 12_000 })
      expect(broadcasts()[0].transaction.inputs[0].signatureScript).toContain(numberOf(record().secret, 1))
    }, 15_000)

    it('keeps a player with a signed pot on the page when the room cannot be loaded', async () => {
      mockUseKasware.mockReturnValue(signer())
      const down = vi.fn(async () => ({ ok: false, json: async () => ({}) }) as Response)
      localStorage.setItem(`lucky-covenant:${config.network}:${ROOM_ID}:${ADDRESS}`, JSON.stringify({ secret: OTHER, terms: {} }))
      mockRouter.push.mockClear()
      vi.mocked(global.fetch).mockImplementation(down as typeof fetch)
      await act(async () => { render(<RoomPage params={Promise.resolve({ id: ROOM_ID })} />) })
      await waitFor(() => expect(down.mock.calls.length).toBeGreaterThan(1), { timeout: 5_000 })
      expect(mockRouter.push).not.toHaveBeenCalled()
    })

    it.each([
      ['disconnects', { connected: false, address: null }],
      ['switches account', { address: addressFor('77') }],
    ])('keeps playing the signed seat when the wallet %s', async (_name, change) => {
      const playing = await reachPlaying()
      const pot = buildPot(playing.terms!)
      mockRouter.push.mockClear()
      mockUseKasware.mockReturnValue({ ...signer(), ...change })
      potCoins = [coin(pot.pots[0].address, pot.amount, playing.joinId!, 200)]
      await push(playing)
      await act(async () => emit('room:update', { room: joinedRoom() }))
      await push({ ...playing })
      await waitFor(() => expect(record().potTxid).toBe(playing.joinId))
      await push({ ...playing })
      expect(messages('covenant:open')[0].payload).toEqual({ roomId: ROOM_ID, number: numberOf(record().secret, 0) })
      expect(mockRouter.push).not.toHaveBeenCalled()
    })

    it('resumes a signed game after a reload without the wallet, even if only the socket delivers the room', async () => {
      const playing = await reachPlaying()
      cleanup()
      handlers.clear()
      mockRouter.push.mockClear()
      mockUseKasware.mockReturnValue({ ...signer(), connected: false, address: null })
      const pot = buildPot(playing.terms!)
      vi.mocked(global.fetch).mockImplementation(async (url) =>
        (String(url).includes('/info/blockdag')
          ? { ok: true, json: async () => ({ virtualDaaScore: String(DAA) }) }
          : String(url).includes('/utxos')
          ? { ok: true, json: async () => [coin(pot.missed[0].address, pot.amount - STEP_FEE, 'd'.repeat(64), -50)] }
          : { ok: false, json: async () => ({}) }) as Response)
      await act(async () => { render(<RoomPage params={Promise.resolve({ id: ROOM_ID })} />) })
      await act(async () => emit('room:update', { room: joinedRoom() }))
      expect(screen.queryByText('Loading chamber...')).not.toBeInTheDocument()
      // This browser never saw the pot funded, yet it still answers the false report.
      expect(record().potTxid).toBeUndefined()
      await waitFor(() => expect(broadcasts().length).toBeGreaterThan(0), { timeout: 12_000 })
      expect(mockRouter.push).not.toHaveBeenCalled()
    }, 15_000)

    it('pays the survivors itself when the server never does', async () => {
      const playing = await reachPlaying()
      const pot = buildPot(playing.terms!)
      localStorage.setItem(Object.keys(localStorage).find((k) => k.startsWith('lucky-covenant:'))!, JSON.stringify({ ...record(), potTxid: playing.joinId }))
      potCoins = [coin(pot.missed[1].address, pot.amount - STEP_FEE, 'd'.repeat(64), ANSWER_WINDOW + 700)]
      await push({ ...playing, fired: 2, missed: 2 })
      expect(await screen.findByText('Seat 2 missed their shot')).toBeInTheDocument()
      await waitFor(() => expect(broadcasts().length).toBeGreaterThan(0), { timeout: 12_000 })
      expect(broadcasts()[0].transaction.inputs[0]).toMatchObject({ sequence: ANSWER_WINDOW, previousOutpoint: { transactionId: 'd'.repeat(64), index: 0 } })
    }, 15_000)

    it('stops after a declined wallet request until the player tries again', async () => {
      const kasware = wallet({ sendKaspa: vi.fn(async () => { throw { code: 4001, message: 'User rejected' } }) })
      mockUseKasware.mockReturnValue(kasware)
      await enterChamber()
      await push(state())
      expect(await screen.findByText('User rejected')).toBeInTheDocument()
      await push(state())
      expect(kasware.sendKaspa).toHaveBeenCalledTimes(1)
      await act(async () => { fireEvent.click(screen.getByText('Try again')) })
      await push(state())
      expect(kasware.sendKaspa).toHaveBeenCalledTimes(2)
    })

    it('refuses to reserve a seat when the wallet cannot sign the pot', async () => {
      const kasware = wallet({ canSignPskt: vi.fn(() => false) })
      mockUseKasware.mockReturnValue(kasware)

      await enterChamber()

      expect(toastError).toHaveBeenCalledWith(
        'This wallet cannot sign the chamber pot transaction, so it cannot enter covenant rooms yet.'
      )
      expect(sent.some((m) => m.event === 'join_room')).toBe(false)
      expect(kasware.sendKaspa).not.toHaveBeenCalled()
      expect(screen.queryByText(DEPOSIT_SENT_COPY)).not.toBeInTheDocument()
    })
  })

  describe('result handoff', () => {
    it('shows results immediately when a death was already presented before SETTLED arrives', async () => {
      deposit.covenant = false
      reportHistoricalDeath = true
      mockUseKasware.mockReturnValue(wallet())
      const playing = { ...joinedRoom(), state: 'PLAYING', seats: [
        { ...joinedRoom().seats[0], confirmed: true, alive: true },
        { ...joinedRoom().seats[1], walletAddress: addressFor('22'), confirmed: true, alive: false },
      ], rounds: [{ index: 0, shooterSeatIndex: 1, targetSeatIndex: 1, died: true, randomness: 'visual-test', timestamp: Date.now() }] }
      vi.mocked(global.fetch).mockResolvedValue({ ok: true, json: async () => ({ room: playing }) } as Response)
      await act(async () => { render(<RoomPage params={Promise.resolve({ id: ROOM_ID })} />) })
      expect(await screen.findByTestId('chamber-game')).toBeInTheDocument()
      await act(async () => emit('room:update', { room: { ...playing, state: 'SETTLED' } }))
      expect(screen.getByTestId('game-finished-overlay')).toBeInTheDocument()
    })
  })

  describe('custodial rooms', () => {
    beforeEach(() => {
      deposit.covenant = false
    })

    it('shows the sent state only after the wallet returns a txid', async () => {
      const kasware = wallet()
      mockUseKasware.mockReturnValue(kasware)

      await enterChamber()

      await waitFor(() => expect(kasware.sendKaspa).toHaveBeenCalled())
      expect(await screen.findByText(DEPOSIT_SENT_COPY)).toBeInTheDocument()
      expect(toastSuccess).toHaveBeenCalledWith('Deposit sent! Waiting for confirmation...')
    })

    it('keeps Leave unavailable while a deposit is in flight or awaiting confirmation', async () => {
      let finishSend!: (txid: string) => void
      const kasware = wallet({ sendKaspa: vi.fn(() => new Promise<string>(resolve => { finishSend = resolve })) })
      mockUseKasware.mockReturnValue(kasware)
      await enterChamber()
      await waitFor(() => expect(kasware.sendKaspa).toHaveBeenCalled())
      const leave = screen.queryByRole('button', { name: /Leave room/ })
      if (leave) expect(leave).toBeDisabled()
      await act(async () => { finishSend(TXID) })
      expect(await screen.findByText(DEPOSIT_SENT_COPY)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Leave room/ })).not.toBeInTheDocument()
      expect(sent.filter(m => m.event === 'leave_room')).toHaveLength(0)
    })

    it('never shows the sent state when the wallet send fails', async () => {
      const kasware = wallet({
        sendKaspa: vi.fn(async () => {
          throw new Error('Wallet did not return a transaction id')
        }),
      })
      mockUseKasware.mockReturnValue(kasware)

      await enterChamber()

      await waitFor(() => expect(toastError).toHaveBeenCalled())
      expect(toastSuccess).not.toHaveBeenCalled()
      expect(screen.queryByText(DEPOSIT_SENT_COPY)).not.toBeInTheDocument()
      expect(sent.some((m) => m.event === 'submit_client_seed')).toBe(false)
    })
  })
})
