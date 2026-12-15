// ABOUTME: Regression tests for Enter Chamber deposit/funding status honesty
// ABOUTME: "Deposit sent" copy may appear only after the wallet returns a real txid

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import RoomPage from '../../../../app/room/[id]/page'
import config from '../../../../lib/config'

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
const ADDRESS = 'kaspatest:qqplayer0000000000000000000000000000000000000000000000000000'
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
    maxPlayers: 6,
    minPlayers: 2,
    seats: [0, 1, 2, 3, 4, 5].map(emptySeat),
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
    signPskt: vi.fn(),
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

    it('does not claim a deposit while the room is still filling', async () => {
      const kasware = wallet()
      mockUseKasware.mockReturnValue(kasware)

      await enterChamber()

      await waitFor(() =>
        expect(sent.some((m) => m.event === 'covenant:funding_start_request')).toBe(true)
      )
      expect(await screen.findByText('Seat reserved. Waiting for players...')).toBeInTheDocument()
      expect(screen.queryByText(DEPOSIT_SENT_COPY)).not.toBeInTheDocument()
      expect(kasware.sendKaspa).not.toHaveBeenCalled()
      expect(toastSuccess).not.toHaveBeenCalled()
    })

    it('sends the real request to the wallet when funding starts', async () => {
      let resolveSend!: (value: string) => void
      const kasware = wallet({
        sendKaspa: vi.fn(() => new Promise<string>((resolve) => (resolveSend = resolve))),
      })
      mockUseKasware.mockReturnValue(kasware)

      await enterChamber()
      await screen.findByText('Seat reserved. Waiting for players...')

      await act(async () => {
        emit('covenant:funding_start', {
          roomId: ROOM_ID,
          seatIndex: 0,
          walletAddress: ADDRESS,
          perInput: '2500000000',
        })
      })

      await waitFor(() => expect(kasware.sendKaspa).toHaveBeenCalledWith(ADDRESS, 2500000000))
      expect(kasware.getPublicKey).toHaveBeenCalled()
      expect(screen.getByText('Approve in your wallet...')).toBeInTheDocument()
      expect(sent.some((m) => m.event === 'covenant:submit')).toBe(false)

      await act(async () => resolveSend(TXID))

      await waitFor(() => expect(sent.some((m) => m.event === 'covenant:submit')).toBe(true))
      expect(screen.getByText('Entry funds prepared')).toBeInTheDocument()
      expect(screen.queryByText(DEPOSIT_SENT_COPY)).not.toBeInTheDocument()
    })

    it('surfaces a wallet that returns no transaction id instead of continuing', async () => {
      const kasware = wallet({
        sendKaspa: vi.fn(async () => {
          throw new Error('Wallet did not return a transaction id')
        }),
      })
      mockUseKasware.mockReturnValue(kasware)

      await enterChamber()
      await screen.findByText('Seat reserved. Waiting for players...')
      await act(async () => {
        emit('covenant:funding_start', {
          roomId: ROOM_ID,
          seatIndex: 0,
          walletAddress: ADDRESS,
          perInput: '2500000000',
        })
      })

      await waitFor(() =>
        expect(toastError).toHaveBeenCalledWith('Funding failed: Wallet did not return a transaction id')
      )
      expect(sent.some((m) => m.event === 'covenant:submit')).toBe(false)
      expect(await screen.findByText('Deposit failed')).toBeInTheDocument()
      expect(screen.queryByText(DEPOSIT_SENT_COPY)).not.toBeInTheDocument()
      // A failed wallet request is not re-requested until the player taps Retry.
      expect(sent.filter((m) => m.event === 'covenant:funding_start_request')).toHaveLength(1)
      await act(async () => {
        fireEvent.click(screen.getByText(/Retry Deposit/))
      })
      expect(sent.filter((m) => m.event === 'covenant:funding_start_request')).toHaveLength(2)
      expect(screen.getByText('Seat reserved. Waiting for players...')).toBeInTheDocument()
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
