// ABOUTME: Tests for KNS (Kaspa Name Service) client
// ABOUTME: Covers profile fetching and name resolution

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { knsClient } from './kns-client.js'

// Mock fetch globally
const mockFetch = vi.fn()
global.fetch = mockFetch

// Mock logger
vi.mock('../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}))

describe('KNSClient', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('getAddressProfile', () => {
    it('uses the primary domain belonging to this wallet', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
        data: { ownerAddress: 'kaspatest:wallet1', domain: { fullName: 'primary.kas' } }
      }) })
      expect((await knsClient.getAddressProfile('kaspatest:wallet1')).domain).toBe('primary.kas')
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('falls back to an owned domain, skipping unrelated assets', async () => {
      const address = 'kaspa:other'
      mockFetch.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({
        data: { assets: [{ owner: 'another', asset: 'wrong.kas', isDomain: true },
          { owner: address, asset: 'right.k', isDomain: true }] }
      }) })
      expect((await knsClient.getAddressProfile(address)).domain).toBe('right.k')
    })

    it('uses the Kasanova thumbnail even without a domain', async () => {
      vi.stubEnv('NETWORK', 'mainnet')
      vi.stubEnv('KASANOVA_PROFILE_API_KEY', 'fixture')
      try {
        mockFetch.mockImplementation(async (url: string) => ({
          ok: true, json: async () => url.endsWith('/lookup/') ? { user_id: 'viewer' }
            : url.endsWith('/viewer/profile') ? { avatar_thumbnail_url: 'https://example.org/thumb.jpg' } : {}
        }))
        expect(await knsClient.getAddressProfile('kaspa:viewer')).toEqual({
          domain: null, avatar: 'https://example.org/thumb.jpg'
        })
      } finally {
        mockFetch.mockReset()
        vi.unstubAllEnvs()
      }
    })

    it('leaves the checksum available when both lookups fail', async () => {
      mockFetch.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
      expect(await knsClient.getAddressProfile('kaspatest:offline')).toEqual({ domain: null, avatar: null })
    })
  })

  describe('resolveKNSName', () => {
    it('should resolve a KNS name to an address', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ address: 'kaspatest:qzresolvedaddr' }),
      })

      const address = await knsClient.resolveKNSName('test.kas')

      expect(address).toBe('kaspatest:qzresolvedaddr')
    })

    it('should return null for non-existent name', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
      })

      const address = await knsClient.resolveKNSName('nonexistent.kas')

      expect(address).toBeNull()
    })

    it('should return null on fetch error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'))

      const address = await knsClient.resolveKNSName('offline.kas')

      expect(address).toBeNull()
    })

    it('should return null if response has no address', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({}),
      })

      const address = await knsClient.resolveKNSName('empty.kas')

      expect(address).toBeNull()
    })
  })
})
