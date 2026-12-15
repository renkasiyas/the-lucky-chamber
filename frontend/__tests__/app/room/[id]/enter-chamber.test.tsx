// ABOUTME: Regression tests for Enter Chamber deposit/funding status honesty
// ABOUTME: "Deposit sent" copy may appear only after the wallet returns a real txid

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import RoomPage from '../../../../app/room/[id]/page'
import config from '../../../../lib/config'
import { addressFromP2sh } from '../../../../../shared/covenant/address'
import { commitOf, buildPot, shardHashes, shardOf, type PotTerms } from '../../../../../shared/covenant/pot'
import { seatInput, settleFee } from '../../../../../shared/covenant/amounts'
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

vi.mock('../../../../components/game/ChamberGame', () => ({
  ChamberGame: () => <div data-testid="chamber-game" />,
}))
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
        roomId: ROOM_ID, stage: 'committing', serverHashes: shardHashes(HOUSE),
        seats: [
          { index: 0, address: ADDRESS, hashes: null, coin: null, signed: false },
          { index: 1, address: addressFor('22'), hashes: shardHashes(OTHER), coin: { transactionId: 'b'.repeat(64), index: 0 }, signed: true },
        ],
        seatInput: seatInput(2_500_000_000n, 2).toString(), terms: null, joinId: null, potTxid: null,
        open: { server: [], seats: [[], []] }, fired: 0, releaseRequested: false, waitingFor: [], result: null, ...change,
      }
    }
    function signingState(change: Partial<PotTerms> = {}): CovenantState {
      const hashes = shardHashes(record().secret)
      const terms: PotTerms = {
        network: config.network, stake: '2500000000', fee: settleFee(2).toString(), houseBps: 500,
        serverCommit: commitOf(shardHashes(HOUSE)), commits: [commitOf(hashes), commitOf(shardHashes(OTHER))],
        payoutAddresses: [ADDRESS, addressFor('22')], houseAddress: addressFor('33'),
        forfeitDaa: [DAA + 9_000], refundDaa: DAA + 45_000, ...change,
      }
      const base = state()
      base.seats[0] = { ...base.seats[0], hashes, coin: { transactionId: TXID, index: 0 } }
      return { ...base, stage: 'signing', terms, joinId: 'c'.repeat(64) }
    }
    const push = (next: CovenantState) => act(async () => emit('covenant:state', next))
    const messages = (event: string) => sent.filter((m) => m.event === event)
    const signer = () => wallet({ signJoin: vi.fn(async () => SIGNATURE) })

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
      expect(messages('covenant:commit')[0].payload.hashes).toEqual(shardHashes(secret))

      const next = signingState()
      await push(next)
      await waitFor(() => expect(messages('covenant:signed')).toHaveLength(1))
      const [json, index] = (kasware.signJoin as any).mock.calls[0]
      expect(index).toBe(0)
      expect(JSON.parse(json).outputs).toEqual([{ value: '5000000000', scriptPublicKey: `0000${buildPot(next.terms!).scriptHex}` }])
      expect(JSON.stringify(sent)).not.toContain(shardOf(secret, 1))

      await push(next) // the server has not confirmed yet: no second wallet prompt
      expect(kasware.signJoin).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['another payout address', { payoutAddresses: [addressFor('44'), addressFor('22')] }],
      ['a past deadline', { forfeitDaa: [DAA - 1] }],
      ['a bigger house cut', { houseBps: 9900 }],
      ['a higher fee', { fee: '2000000000' }],
    ])('refuses to sign a pot with %s', async (_name, change) => {
      const kasware = signer()
      await reachSigning(kasware)
      await push(signingState(change))
      expect(await screen.findByText(/Your entry was not signed/)).toBeInTheDocument()
      expect(kasware.signJoin).not.toHaveBeenCalled()
    })

    it('opens its number only after the trigger, for the pot it signed', async () => {
      const kasware = signer()
      await reachSigning(kasware)
      const signing = signingState()
      await push(signing)
      await waitFor(() => expect(record().terms).toBeTruthy())
      const playing: CovenantState = { ...signing, stage: 'playing', potTxid: signing.joinId, open: { server: [shardOf(HOUSE, 1)], seats: [[], []] } }
      await push(playing)
      expect(messages('covenant:reveal')).toHaveLength(0)
      await push({ ...playing, fired: 1 })
      expect(messages('covenant:reveal')).toHaveLength(0) // the server says funded, the network does not
      potCoins = [{ utxoEntry: { amount: '5000000000', blockDaaScore: String(DAA - 200) } }]
      await push({ ...playing, fired: 1 })
      await waitFor(() => expect(record().potVerified).toBe(true))
      await push({ ...playing, fired: 1 })
      expect(messages('covenant:reveal')[0].payload).toEqual({ roomId: ROOM_ID, round: 1, shard: shardOf(record().secret, 1) })
    })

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
