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

interface JoinSigner {
  signPskt?: (params: { txJsonString: string; options: { signInputs: Array<{ index: number; sighashType: number }> } }) => Promise<string>
  signPsbt?: (psbtHex: string, options: { sigHashType: number; inputIndexes: number[] }) => Promise<string>
}

const ALL_ANYONE_CAN_PAY = 0x81

/** True when the injected wallet can sign the covenant join input. */
export function walletCanSignPskt(wallet: unknown): boolean {
  const signer = wallet as JoinSigner | null | undefined
  return typeof signer?.signPskt === 'function' || typeof signer?.signPsbt === 'function'
}

/**
 * Signs one join input and returns its signature script. KasWare takes the transaction JSON through
 * signPskt; the Kasanova app takes the same JSON hex-encoded through signPsbt.
 */
export async function signJoinInput(wallet: unknown, txJsonString: string, index: number): Promise<string> {
  const signer = wallet as JoinSigner
  let signed: string
  if (typeof signer.signPskt === 'function') {
    signed = await signer.signPskt({ txJsonString, options: { signInputs: [{ index, sighashType: ALL_ANYONE_CAN_PAY }] } })
  } else if (typeof signer.signPsbt === 'function') {
    const bytes = new TextEncoder().encode(txJsonString)
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    signed = await signer.signPsbt(hex, { sigHashType: ALL_ANYONE_CAN_PAY, inputIndexes: [index] })
  } else {
    throw new Error('This wallet cannot sign the chamber pot transaction')
  }
  const text = /^([0-9a-f]{2})+$/i.test(signed)
    ? new TextDecoder().decode(Uint8Array.from(signed.match(/../g)!, (b) => parseInt(b, 16)))
    : signed
  const script = JSON.parse(text)?.inputs?.[index]?.signatureScript
  if (typeof script !== 'string' || !/^41[0-9a-f]{128}81$/i.test(script)) {
    throw new Error('Your wallet returned an unexpected signature. Nothing was sent.')
  }
  return script.toLowerCase()
}
