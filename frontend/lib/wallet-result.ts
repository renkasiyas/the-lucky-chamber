// ABOUTME: Normalizes wallet sendKaspa results to a verified transaction id
// ABOUTME: A deposit is only "sent" once the wallet returns a real 64-hex txid

const TXID = /^[0-9a-f]{64}$/i

/**
 * Returns the transaction id carried by a wallet's sendKaspa result, or null.
 * Wallets return either the txid string (KasWare, Kasanova) or the broadcast
 * transaction as JSON with an id. Anything else is not proof of a broadcast.
 */
export function transactionIdFrom(result: unknown): string | null {
  if (typeof result === 'string') {
    const trimmed = result.trim()
    if (TXID.test(trimmed)) return trimmed.toLowerCase()
    if (!trimmed.startsWith('{')) return null
    try {
      return transactionIdFrom(JSON.parse(trimmed))
    } catch {
      return null
    }
  }
  if (result && typeof result === 'object') {
    const record = result as Record<string, unknown>
    for (const key of ['id', 'txid', 'txId', 'transactionId']) {
      const value = record[key]
      if (typeof value === 'string' && TXID.test(value)) return value.toLowerCase()
    }
  }
  return null
}

/** True when the injected wallet can sign the covenant join input. */
export function walletCanSignPskt(wallet: unknown): boolean {
  return !!wallet && typeof (wallet as { signPskt?: unknown }).signPskt === 'function'
}
