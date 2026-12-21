// ABOUTME: KNS (Kaspa Name Service) client for resolving domain profiles
// ABOUTME: Fetches KNS names and avatar URLs for wallet addresses

import { logger } from '../utils/logger.js'

export interface KNSProfile {
  domain: string | null
  avatar: string | null
}

class KNSClient {
  private baseUrl: string = 'https://api.kns.social'

  private readonly profiles = new Map<string, { until: number; value: Promise<KNSProfile> }>()

  getAddressProfile(address: string): Promise<KNSProfile> {
    const cached = this.profiles.get(address)
    if (cached && cached.until > Date.now()) return cached.value
    const value = this.fetchProfile(address)
    if (this.profiles.size >= 500) this.profiles.delete(this.profiles.keys().next().value!)
    this.profiles.set(address, { until: Date.now() + 60_000, value })
    return value
  }

  private async fetchProfile(address: string): Promise<KNSProfile> {
    const test = address.startsWith('kaspatest:')
    const kns = 'https://api.knsdomains.org/' + (test ? 'tn10' : 'mainnet') + '/api/v1'
    const owner = encodeURIComponent(address)
    const read = async (url: string, options?: RequestInit) => {
      try {
        const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(3000) })
        return response.ok ? await response.json() : null
      } catch { return null }
    }
    const name = async () => {
      const primary = (await read(kns + '/primary-name/' + owner))?.data
      if (primary?.ownerAddress === address && typeof primary.domain?.fullName === 'string' && primary.domain.fullName) return primary.domain.fullName
      const assets = (await read(kns + '/assets?type=domain&pageSize=100&owner=' + owner))?.data?.assets
      return Array.isArray(assets) ? assets.find(a => a?.owner === address && a.isDomain &&
        typeof a.asset === 'string' && /[.](kas|k)$/i.test(a.asset))?.asset ?? null : null
    }
    const avatar = async () => {
      const key = process.env.KASANOVA_PROFILE_API_KEY
      if (!key || (process.env.NETWORK === 'testnet-10') !== test) return null
      const api = (test ? 'https://dev-api.kasanova.io' : 'https://api.kasanova.io') + '/api/v1/users/'
      const headers = { 'X-API-Key': key, 'Content-Type': 'application/json' }
      const user = await read(api + 'lookup/', { method: 'POST', headers, body: JSON.stringify({ address }) })
      if (!user?.user_id) return null
      const profile = await read(api + encodeURIComponent(user.user_id) + '/profile', { headers })
      const url = profile?.avatar_thumbnail_url || profile?.avatar_url
      return typeof url === 'string' && url.startsWith('https://') ? url : null
    }
    const [domain, image] = await Promise.all([name(), avatar()])
    return { domain, avatar: image }
  }

  /**
   * Resolve a KNS name to an address
   */
  async resolveKNSName(name: string): Promise<string | null> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/name/${name}`)

      if (!response.ok) {
        return null
      }

      const data = await response.json()
      return data.address || null
    } catch (error: any) {
      logger.debug('Failed to resolve KNS name', {
        name,
        error: error?.message || String(error)
      })
      return null
    }
  }
}

// Singleton instance
export const knsClient = new KNSClient()
