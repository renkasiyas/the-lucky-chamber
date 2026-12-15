// ABOUTME: Shared formatting utilities for addresses and values
// ABOUTME: Provides consistent truncation and display formatting

import config from './config'
import { potAmounts, settleFee } from '../../shared/covenant/amounts'

/**
 * Truncates a blockchain address for display
 * Shows first 8 and last 6 characters per UI.md specification
 */
export function formatAddress(addr: string): string {
  if (addr.length <= 16) return addr
  return `${addr.slice(0, 8)}...${addr.slice(-6)}`
}

/**
 * Formats a number with thousand separators
 */
export function formatNumber(value: number, decimals: number = 2): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
}

/**
 * Formats a balance in sompi to KAS with 2 decimal places and thousand separators
 */
export function formatBalance(sompi: string | number): string {
  const value = typeof sompi === 'string' ? Number(sompi) : sompi
  return formatNumber(value / 100000000, 2)
}

/**
 * Formats KAS amount with thousand separators
 */
export function formatKAS(kas: number, decimals: number = 2): string {
  return formatNumber(kas, decimals)
}

/**
 * Formats KAS amount showing meaningful decimals (trims trailing zeros)
 * e.g. 11.4 stays as "11.4", 10.00 becomes "10", 11.45 becomes "11.45"
 */
export function formatKASPrecise(kas: number, maxDecimals: number = 2): string {
  // Format with max decimals, then trim trailing zeros
  const formatted = kas.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  })
  return formatted
}

/**
 * Calculates payout values using integer math (sompi) to match backend precision.
 * Returns values in KAS for display.
 */
export function calculatePayouts(
  seatPrice: number,
  confirmedCount: number,
  houseCutPercent: number,
  survivorCount: number
): { pot: number; houseCut: number; payoutPool: number; perSurvivor: number } {
  const SOMPI_PER_KAS = 100_000_000

  // Backend uses integer math in sompi
  const seatPriceSompi = Math.floor(seatPrice * SOMPI_PER_KAS)
  const potSompi = seatPriceSompi * confirmedCount
  const houseCutSompi = Math.floor(potSompi * houseCutPercent / 100)
  const payoutPoolSompi = potSompi - houseCutSompi
  const perSurvivorSompi = survivorCount > 0 ? Math.floor(payoutPoolSompi / survivorCount) : 0

  // Covenant pots pay the network fee out of the pot and always have exactly one loser.
  if (config.deposit.covenant && confirmedCount >= 2 && confirmedCount <= 6) {
    const amounts = potAmounts(confirmedCount, BigInt(seatPriceSompi), settleFee(confirmedCount), Math.round(houseCutPercent * 100))
    return {
      pot: potSompi / SOMPI_PER_KAS,
      houseCut: Number(amounts.houseAmount) / SOMPI_PER_KAS,
      payoutPool: (Number(amounts.survivorAmount) * (confirmedCount - 1)) / SOMPI_PER_KAS,
      perSurvivor: Number(amounts.survivorAmount) / SOMPI_PER_KAS,
    }
  }

  // Convert back to KAS for display
  return {
    pot: potSompi / SOMPI_PER_KAS,
    houseCut: houseCutSompi / SOMPI_PER_KAS,
    payoutPool: payoutPoolSompi / SOMPI_PER_KAS,
    perSurvivor: perSurvivorSompi / SOMPI_PER_KAS,
  }
}
