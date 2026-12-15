// ABOUTME: The few chain operations covenant games need, behind an interface so tests can run whole games offline.
// ABOUTME: The real implementation uses kaspa-wasm and the shared RPC connection.

import { config, covenant } from '../config.js'
import { kaspaClient } from '../crypto/kaspa-client.js'
import { walletManager } from '../crypto/wallet.js'
import type { Outpoint } from '../../../shared/covenant/protocol.js'

export interface Coin extends Outpoint {
  amount: bigint
  blockDaaScore: number
}

export interface TxSpec {
  inputs: Array<Outpoint & { signatureScript: string; sigOpCount: number; sequence?: bigint; amount?: bigint; scriptHex?: string; address?: string }>
  outputs: Array<{ scriptHex: string; value: bigint }>
  lockTime: bigint
}

export interface Chain {
  daaScore(): Promise<number>
  coins(address: string): Promise<Coin[]>
  transactionId(tx: TxSpec): Promise<string>
  submit(tx: TxSpec): Promise<string>
  /** The signature script of a confirmed transaction's first input, or null while it cannot be read. */
  signatureScript(transactionId: string): Promise<string | null>
  /** Signature script for one bot input. `joinOnly` commits to the outputs and this input alone (0x81). */
  signAsBot(tx: TxSpec, input: number, botId: string, joinOnly: boolean): Promise<string>
}

let wasm: any = null
async function loadWasm(): Promise<any> {
  if (!wasm) wasm = await import('kaspa-wasm')
  return wasm
}

async function toWasm(spec: TxSpec): Promise<any> {
  const w = await loadWasm()
  return new w.Transaction({
    version: 0,
    inputs: spec.inputs.map((i) => ({
      previousOutpoint: { transactionId: i.transactionId, index: i.index },
      signatureScript: i.signatureScript,
      sequence: i.sequence ?? 0n,
      sigOpCount: i.sigOpCount,
      ...(i.amount !== undefined && {
        utxo: {
          address: i.address,
          outpoint: { transactionId: i.transactionId, index: i.index },
          amount: i.amount,
          scriptPublicKey: new w.ScriptPublicKey(0, i.scriptHex),
          blockDaaScore: 0n,
          isCoinbase: false,
        },
      }),
    })),
    outputs: spec.outputs.map((o) => ({ value: o.value, scriptPublicKey: new w.ScriptPublicKey(0, o.scriptHex) })),
    lockTime: spec.lockTime,
    subnetworkId: '00'.repeat(20),
    gas: 0n,
    payload: '',
  })
}

export const kaspaChain: Chain = {
  async daaScore() {
    const score = Number(await kaspaClient.getCurrentBlockHeight())
    if (!score) throw new Error(`no DAA score from the ${config.network} node`)
    return score
  },

  async coins(address) {
    const { utxos } = await kaspaClient.getUtxosByAddress(address)
    return utxos.map((u) => ({
      transactionId: u.outpoint.transactionId,
      index: u.outpoint.index,
      amount: BigInt(u.amount),
      blockDaaScore: Number(u.blockDaaScore),
    }))
  },

  async transactionId(spec) {
    return (await toWasm(spec)).id
  },

  async submit(spec) {
    const transaction = await toWasm(spec)
    const { transactionId } = await kaspaClient.getRpcClient().submitTransaction({ transaction, allowOrphan: false })
    return transactionId
  },

  async signatureScript(transactionId) {
    // Nodes do not index transactions, so this one lookup uses the public API.
    const response = await fetch(`${covenant.kaspaApiUrl}/transactions/${transactionId}?inputs=true&outputs=false`, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return null
    const { inputs } = (await response.json()) as { inputs?: Array<{ signature_script?: string }> }
    return inputs?.[0]?.signature_script ?? null
  },

  async signAsBot(spec, input, botId, joinOnly) {
    const w = await loadWasm()
    const { privateKey } = walletManager.deriveRoomKeypair(botId)
    const type = joinOnly ? w.SighashType.AllAnyOneCanPay : w.SighashType.All
    return w.createInputSignature(await toWasm(spec), input, privateKey, type)
  },
}
