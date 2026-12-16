// ABOUTME: Configuration loader for backend environment variables
// ABOUTME: Validates and exports config for Kaspa network, wallet, and server settings

import dotenv from 'dotenv'
import path from 'path'
import { fileURLToPath } from 'url'
import { Network, type Config } from '../../shared/index.js'
import { logger } from './utils/logger.js'

// Determine env file based on NODE_ENV
const nodeEnv = process.env.NODE_ENV || 'local'
const envMap: Record<string, string> = {
  production: '.env.prod',
  development: '.env.dev',
  local: '.env.local',
}
const envFile = envMap[nodeEnv] || '.env.local'

// Load the appropriate env file
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const envPath = path.resolve(__dirname, '..', envFile)
dotenv.config({ path: envPath })

function getEnv(key: string, defaultValue?: string): string {
  const value = process.env[key] || defaultValue
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`)
  }
  return value
}

function getEnvNumber(key: string, defaultValue: number): number {
  const value = process.env[key]
  if (!value) return defaultValue
  const num = parseInt(value, 10)
  if (isNaN(num)) {
    throw new Error(`Invalid number for environment variable ${key}: ${value}`)
  }
  return num
}

function getEnvBoolean(key: string, defaultValue: boolean): boolean {
  const value = process.env[key]
  if (!value) return defaultValue
  return value.toLowerCase() === 'true' || value === '1'
}

// Game timing configuration (milliseconds)
export const gameTimings = {
  // Time allowed for player to signal ready (animations to complete)
  readyTimeoutMs: getEnvNumber('READY_TIMEOUT_MS', 60000), // 60 seconds
  // Time allowed for player to pull trigger after ready
  pullTimeoutMs: getEnvNumber('PULL_TIMEOUT_MS', 30000), // 30 seconds
}

// Covenant pots: each game's stakes sit in an L1 script that can only pay the players' real outcome, so
// the server never holds them. Delays are in DAA score, which advances by 10 per second.
export const covenant = {
  enabled: getEnvBoolean('COVENANT_ENABLED', false),
  openingWindowSeconds: getEnvNumber('COVENANT_OPENING_WINDOW_SECONDS', 90), // before the first shot; then stakes go back
  shotWindowSeconds: getEnvNumber('COVENANT_SHOT_WINDOW_SECONDS', 20), // after the trigger; then the shooter has lost
  refundDelayDaa: getEnvNumber('COVENANT_REFUND_DELAY_DAA', 36_000), // 60 min: anyone may refund everyone
  potDepthDaa: getEnvNumber('COVENANT_POT_DEPTH_DAA', 120), // 12 s: players' browsers want 10 s on top of the pot
  lobbyTimeoutSeconds: getEnvNumber('COVENANT_LOBBY_TIMEOUT_SECONDS', 900),
  fundingTimeoutSeconds: getEnvNumber('COVENANT_FUNDING_TIMEOUT_SECONDS', 180),
  kaspaApiUrl: getEnv('KASPA_API_URL', getEnv('NETWORK', Network.TESTNET) === Network.MAINNET ? 'https://api.kaspa.org' : 'https://api-tn10.kaspa.org'),
}

export const config: Config & { botsEnabled: boolean; botDailyLossLimitKas: number; covenantEnabled: boolean } = {
  network: getEnv('NETWORK', Network.TESTNET) as Network,
  rpcUrl: '', // Not used - Resolver auto-discovers nodes
  walletMnemonic: getEnv('WALLET_MNEMONIC'),
  treasuryAddress: getEnv('TREASURY_ADDRESS'),
  houseCutPercent: getEnvNumber('HOUSE_CUT_PERCENT', 5),
  port: getEnvNumber('PORT', 4201),
  botsEnabled: getEnvBoolean('BOTS_ENABLED', false),
  // Bots stop taking seats once games with bots have cost the house this much in 24 hours.
  botDailyLossLimitKas: getEnvNumber('BOT_DAILY_LOSS_LIMIT_KAS', 100),
  covenantEnabled: covenant.enabled,
}

// Validation
if (![Network.MAINNET, Network.TESTNET].includes(config.network)) {
  throw new Error(`Invalid NETWORK: ${config.network}. Must be 'mainnet' or 'testnet-10'`)
}

if (config.houseCutPercent < 0 || config.houseCutPercent > 100) {
  throw new Error(`Invalid HOUSE_CUT_PERCENT: ${config.houseCutPercent}. Must be 0-100`)
}

logger.info(`Config loaded`, {
  envFile,
  nodeEnv,
  network: config.network,
  port: config.port,
  houseCutPercent: config.houseCutPercent,
  treasury: config.treasuryAddress,
})
