// ABOUTME: Frontend configuration constants
// ABOUTME: Centralizes environment-dependent and tunable values

export const config = {
  // WebSocket configuration
  ws: {
    url: process.env.NEXT_PUBLIC_WS_URL || 'ws://127.0.0.1:4202',
    reconnectDelay: Number(process.env.NEXT_PUBLIC_WS_RECONNECT_DELAY) || 3000,
  },

  // API configuration
  api: {
    baseUrl: process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:4201',
  },

  // Deposit mode configuration
  // When covenant is true, deposits fund an L1 P2SH pot (non-custodial) instead
  // of the per-seat custodial deposit address. Defaults to false (custodial).
  deposit: {
    covenant: process.env.NEXT_PUBLIC_COVENANT_DEPOSITS === 'true',
  },

  // A public Kaspa API, independent of our server, used to check pot deadlines before signing.
  kaspaApi: {
    baseUrl:
      process.env.NEXT_PUBLIC_KASPA_API_URL ||
      ((process.env.NEXT_PUBLIC_NETWORK || 'mainnet') === 'mainnet' ? 'https://api.kaspa.org' : 'https://api-tn10.kaspa.org'),
  },
  network: process.env.NEXT_PUBLIC_NETWORK || 'mainnet',

  // Wallet polling intervals
  wallet: {
    balanceRefreshInterval: 10000, // 10 seconds
  },

  // Animation timings (in ms) - matches CSS tokens
  animation: {
    fast: 150,
    normal: 250,
    slow: 400,
    pulseGold: 2000,
    pulseBlood: 1500,
    spinChamber: 800,
    fadeIn: 400,
    slideUp: 500,
    glow: 2000,
    staggerDelay: 50,
  },
} as const

export default config
