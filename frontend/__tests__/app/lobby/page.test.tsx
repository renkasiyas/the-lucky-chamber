// ABOUTME: Unit tests for lobby page
// ABOUTME: Tests quick match, custom room creation, wallet checks, and queue management

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import LobbyPage from '../../../app/lobby/page'

// Mock Next.js router
const mockPush = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}))

// Mock hooks
const mockUseKasware = vi.fn()
const mockWsSubscribe = vi.fn()
const mockWsSend = vi.fn()
const mockPlay = vi.fn()
const mockToastSuccess = vi.fn()
const mockToastError = vi.fn()
const mockToastInfo = vi.fn()

vi.mock('../../../hooks/useKasware', () => ({
  useKasware: () => mockUseKasware(),
}))

vi.mock('../../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({
    connected: socketConnected,
    subscribe: mockWsSubscribe,
    send: mockWsSend,
  }),
}))

vi.mock('../../../hooks/useSound', () => ({
  useSound: () => ({ play: mockPlay }),
}))

vi.mock('../../../components/ui/Toast', async () => {
  const actual = await vi.importActual('../../../components/ui/Toast')
  return {
    ...actual,
    useToast: () => ({
      success: mockToastSuccess,
      error: mockToastError,
      info: mockToastInfo,
      warning: vi.fn(),
    }),
  }
})

// Mock fetch
global.fetch = vi.fn()

let botsEnabled = false
let socketConnected = true

describe('LobbyPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    botsEnabled = false
    socketConnected = true
    localStorage.clear()

    // Default: connected wallet
    mockUseKasware.mockReturnValue({
      connected: true,
      initializing: false,
      address: 'kaspa:qqtest1234567890',
      connecting: false,
      connect: vi.fn(),
      disconnect: vi.fn(),
      balance: { total: '1000000000', confirmed: '1000000000', unconfirmed: '0' },
      refreshBalance: vi.fn(),
      error: null,
      network: 'mainnet',
    })

    // Default: WebSocket returns unsubscribe functions
    mockWsSubscribe.mockReturnValue(vi.fn())

    // Default: Config fetch succeeds
    vi.mocked(global.fetch).mockImplementation((url) => {
      if (typeof url === 'string' && url.includes('/api/config')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              houseCutPercent: 5,
              quickMatch: {
                enabled: true,
                seatPrice: 10,
                minPlayers: 6,
                maxPlayers: 6,
                timeoutSeconds: 300,
                lobbySeconds: 60,
                botsAfterSeconds: 45,
              },
              customRoom: {
                enabled: true,
                minSeatPrice: 10,
                maxSeatPrice: 1000,
                minPlayers: 2,
                maxPlayers: 6,
                timeoutSeconds: 600,
              },
              modes: {
                REGULAR: { enabled: true, description: 'Standard mode' },
                EXTREME: { enabled: true, description: 'High risk mode' },
              },
            }),
        } as Response)
      }
      if (typeof url === 'string' && url.includes('/api/bots/status')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              enabled: botsEnabled,
            }),
        } as Response)
      }
      if (typeof url === 'string' && url.includes('/api/users/') && url.includes('/active-room')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ room: null }),
        } as Response)
      }
      return Promise.reject(new Error('Not mocked'))
    })
  })

  describe('Wallet Connection Check', () => {
    it('redirects to home if not connected', () => {
      mockUseKasware.mockReturnValue({
        connected: false,
        initializing: false,
        address: null,
        connecting: false,
        connect: vi.fn(),
        disconnect: vi.fn(),
        balance: null,
        refreshBalance: vi.fn(),
        error: null,
        network: null,
      })

      render(<LobbyPage />)

      expect(mockPush).toHaveBeenCalledWith('/')
    })

    it('does not redirect while initializing', () => {
      mockUseKasware.mockReturnValue({
        connected: false,
        initializing: true,
        address: null,
        connecting: false,
        connect: vi.fn(),
        disconnect: vi.fn(),
        balance: null,
        refreshBalance: vi.fn(),
        error: null,
        network: null,
      })

      render(<LobbyPage />)

      expect(mockPush).not.toHaveBeenCalled()
    })

    it('stays on page when connected', () => {
      render(<LobbyPage />)

      expect(mockPush).not.toHaveBeenCalled()
    })
  })

  describe('Config Loading', () => {
    it('fetches game config on mount', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/api/config')
        )
      })
    })

    it('defaults to Quick Match and keeps private rooms an explicit choice', async () => {
      render(<LobbyPage />)
      await waitFor(() => expect(screen.getByRole('tab', { name: 'QUICK MATCH' })).toHaveAttribute('aria-selected', 'true'))
      fireEvent.click(screen.getByRole('tab', { name: 'CREATE ROOM' }))
      expect(screen.getByText('Bring your own players.')).toBeInTheDocument()
      expect(screen.getByText(/Bots don’t join private rooms/)).toBeInTheDocument()
      expect(screen.getByLabelText('Seat Price')).toHaveValue(10)
    })

    it('waits for the server before confirming queue cancellation', async () => {
      render(<LobbyPage />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'FIND MATCH' })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: 'FIND MATCH' }))
      fireEvent.click(screen.getByRole('button', { name: 'CANCEL' }))
      expect(mockWsSend).toHaveBeenCalledWith('leave_queue', expect.any(Object))
      expect(screen.getByRole('button', { name: 'Leaving queue…' })).toBeDisabled()
      expect(mockToastInfo).not.toHaveBeenCalledWith('Left queue')
      act(() => mockWsSubscribe.mock.calls.filter(([event]) => event === 'queue:left').at(-1)![1]({}))
      expect(screen.getByRole('button', { name: 'FIND MATCH' })).toBeInTheDocument()
      expect(mockToastInfo).toHaveBeenCalledWith('Left queue')
    })

    it('preserves cancellation intent across a lost connection', async () => {
      const { rerender } = render(<LobbyPage />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'FIND MATCH' })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: 'FIND MATCH' }))
      fireEvent.click(screen.getByRole('button', { name: 'CANCEL' }))
      socketConnected = false
      rerender(<LobbyPage />)
      mockWsSend.mockClear()
      socketConnected = true
      rerender(<LobbyPage />)
      expect(mockWsSend).toHaveBeenCalledWith('leave_queue', expect.any(Object))
      expect(mockWsSend).not.toHaveBeenCalledWith('join_queue', expect.any(Object))
    })

    it('handles config fetch failure gracefully', async () => {
      vi.mocked(global.fetch).mockImplementation((url) => {
        if (typeof url === 'string' && url.includes('/api/config')) {
          return Promise.reject(new Error('Network error'))
        }
        return Promise.reject(new Error('Not mocked'))
      })

      render(<LobbyPage />)

      // Should not crash
      await waitFor(() => {
        expect(screen.queryByText('Loading...')).not.toBeInTheDocument()
      })
    })
  })

  describe('Tab Switching', () => {
    it('renders QUICK MATCH tab', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(screen.getByText('QUICK MATCH')).toBeInTheDocument()
      })
    })

    it('renders CREATE ROOM tab', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(screen.getByText('CREATE ROOM')).toBeInTheDocument()
      })
    })
  })

  describe('Bots', () => {
    const openQuickMatch = async () => {
      render(<LobbyPage />)
      await waitFor(() => expect(screen.getByText('QUICK MATCH')).toBeEnabled())
      fireEvent.click(screen.getByText('QUICK MATCH'))
    }
    const lobby = (payload: object) => act(() => {
      mockWsSubscribe.mock.calls.filter(([event]) => event === 'queue:update').at(-1)![1]({ queueKey: 'REGULAR:10', ...payload })
    })

    it('shows no bot option while the house runs none', async () => {
      await openQuickMatch()
      expect(screen.queryByRole('switch')).toBeNull()
      fireEvent.click(screen.getByText('FIND MATCH'))
      expect(screen.getByRole('status')).toHaveTextContent('Waiting for more players')
    })

    it('counts down to the bots and then to a full room', async () => {
      botsEnabled = true
      await openQuickMatch()
      expect(await screen.findByRole('switch')).toBeChecked()
      fireEvent.click(screen.getByText('FIND MATCH'))
      expect(mockWsSend).toHaveBeenCalledWith('join_queue', expect.objectContaining({ wantsBots: true }))
      lobby({ count: 1, bots: 0, botsInMs: 48000, fullInMs: 60000 })
      expect(screen.getByRole('status')).toHaveTextContent('Bots start joining in 48s')
      lobby({ count: 3, bots: 2, botsInMs: 3000, fullInMs: 9000 })
      expect(screen.getByRole('status')).toHaveTextContent('Room full in 9s')
      expect(screen.getByText('1 player waiting, 2 bots')).toBeInTheDocument()
      lobby({ queueKey: 'REGULAR:99', count: 7, bots: 0, botsInMs: null, fullInMs: null })
      expect(screen.getByText('1 player waiting, 2 bots')).toBeInTheDocument()
    })

    it('remembers a player who declines bots', async () => {
      botsEnabled = true
      await openQuickMatch()
      fireEvent.click(await screen.findByRole('switch'))
      expect(screen.getByRole('switch')).not.toBeChecked()
      expect(localStorage.getItem('lucky-chamber:accept-bots')).toBe('false')
      fireEvent.click(screen.getByText('FIND MATCH'))
      expect(mockWsSend).toHaveBeenCalledWith('join_queue', expect.objectContaining({ wantsBots: false }))
    })
  })

  describe('WebSocket Integration', () => {
    it('subscribes to queue updates', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(mockWsSubscribe).toHaveBeenCalledWith('queue:update', expect.any(Function))
      })
    })

    it('subscribes to room assigned events', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(mockWsSubscribe).toHaveBeenCalledWith('room:assigned', expect.any(Function))
      })
    })

    it('subscribes to queue joined events', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(mockWsSubscribe).toHaveBeenCalledWith('queue:joined', expect.any(Function))
      })
    })

    it('subscribes to connection:count events', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(mockWsSubscribe).toHaveBeenCalledWith('connection:count', expect.any(Function))
      })
    })

    it('plays player-joined sound when connection count increases', async () => {
      let connectionCountHandler: ((payload: unknown) => void) | null = null

      mockWsSubscribe.mockImplementation((event: string, handler: (payload: unknown) => void) => {
        if (event === 'connection:count') {
          connectionCountHandler = handler
        }
        return vi.fn()
      })

      render(<LobbyPage />)

      await waitFor(() => {
        expect(connectionCountHandler).not.toBeNull()
      })

      // First count (initial) — should NOT play sound
      connectionCountHandler!({ count: 3 })
      expect(mockPlay).not.toHaveBeenCalledWith('player-joined', expect.anything())

      // Count increases — should play sound
      connectionCountHandler!({ count: 4 })
      expect(mockPlay).toHaveBeenCalledWith('player-joined', { volume: 0.5 })
    })

    it('does not play sound when connection count decreases', async () => {
      let connectionCountHandler: ((payload: unknown) => void) | null = null

      mockWsSubscribe.mockImplementation((event: string, handler: (payload: unknown) => void) => {
        if (event === 'connection:count') {
          connectionCountHandler = handler
        }
        return vi.fn()
      })

      render(<LobbyPage />)

      await waitFor(() => {
        expect(connectionCountHandler).not.toBeNull()
      })

      // Initial count
      connectionCountHandler!({ count: 5 })
      mockPlay.mockClear()

      // Count decreases — no sound
      connectionCountHandler!({ count: 4 })
      expect(mockPlay).not.toHaveBeenCalledWith('player-joined', expect.anything())
    })

    it('subscribes to error events', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(mockWsSubscribe).toHaveBeenCalledWith('error', expect.any(Function))
      })
    })

    it('unsubscribes on unmount', async () => {
      const unsubscribe = vi.fn()
      mockWsSubscribe.mockReturnValue(unsubscribe)

      const { unmount } = render(<LobbyPage />)

      await waitFor(() => {
        expect(mockWsSubscribe).toHaveBeenCalled()
      })

      unmount()

      // Each subscription should be cleaned up
      expect(unsubscribe).toHaveBeenCalled()
    })
  })

  describe('Layout and UI', () => {
    it('uses div container with min-height', async () => {
      const { container } = render(<LobbyPage />)

      await waitFor(() => {
        const mainDiv = container.querySelector('.min-h-screen')
        expect(mainDiv).toBeInTheDocument()
      })
    })

    it('renders lobby heading', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        expect(screen.getByRole('heading', { name: 'Choose your table.' })).toBeInTheDocument()
      })
    })
  })

  describe('Accessibility', () => {
    it('uses semantic heading tags', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        const heading = screen.getByText('Choose your table.')
        expect(heading.closest('h1')).toBeInTheDocument()
      })
    })

    it('uses button elements for tab switching', async () => {
      render(<LobbyPage />)

      await waitFor(() => {
        const quickMatchTab = screen.getByText('QUICK MATCH').closest('button')
        expect(quickMatchTab?.tagName).toBe('BUTTON')
      })
    })
  })
})
