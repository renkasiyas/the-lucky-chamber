// ABOUTME: React hook for KNS (Kaspa Name Service) domain resolution
// ABOUTME: Fetches .kas domain names for wallet addresses

'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import config from '../lib/config'

interface UseKNSReturn {
  domain: string | null
  loading: boolean
  error: string | null
  refetch: () => void
}

// Cache for domain lookups to avoid repeated API calls
const domainCache: Map<string, { domain: string | null; until: number }> = new Map()

// Export for testing - allows tests to clear the cache
export const __clearDomainCache = () => domainCache.clear()

export function useKNS(address: string | null): UseKNSReturn {
  const [result, setResult] = useState<{ address: string; domain: string | null } | null>(null)
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)

  const fetchDomain = useCallback(async () => {
    const request = ++generation.current
    if (!address) {
      setResult(null)
      setLoading(false)
      return
    }
    const cached = domainCache.get(address)
    if (cached && cached.until > Date.now()) {
      setResult({ address, domain: cached.domain })
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const response = await fetch(`${config.api.baseUrl}/api/kns/${address}`)
      if (!response.ok) throw new Error('Profile unavailable')
      const data = await response.json()
      if (request !== generation.current) return
      const domain = data.domain || null
      domainCache.set(address, { domain, until: Date.now() + 60_000 })
      setResult({ address, domain })
    } catch {
      if (request === generation.current) setResult(null)
    } finally {
      if (request === generation.current) setLoading(false)
    }
  }, [address])

  useEffect(() => {
    void fetchDomain()
    return () => { generation.current++ }
  }, [fetchDomain])

  return {
    domain: result?.address === address ? result.domain : null,
    loading,
    error: null,
    refetch: fetchDomain,
  }
}

/**
 * Format address with KNS domain if available
 */
export function formatAddressWithKNS(address: string | null, domain: string | null): string {
  if (!address) return ''
  if (domain) return domain
  return `${address.slice(0, 12)}...${address.slice(-6)}`
}
