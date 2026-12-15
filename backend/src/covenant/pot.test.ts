// ABOUTME: Proves the shared TypeScript pot builder matches the Rust contract byte for byte, and that its
// ABOUTME: hashes, addresses and join signatures agree with Node's crypto and kaspa-wasm.

import crypto from 'crypto'
import fs from 'fs'
import { createRequire } from 'module'
import { describe, it, expect } from 'vitest'
import { blake2b256, fromHex, sha256, toHex } from '../../../shared/covenant/bytes.js'
import { addressFromP2sh, scriptFromAddress } from '../../../shared/covenant/address.js'
import {
  buildPot, commitOf, deathRound, forfeitSettlement, refundSettlement, resolveSettlement,
  shardHashes, shardMatches, shardOf, type OpenShards, type PotTerms,
} from '../../../shared/covenant/pot.js'
import { settleFee } from '../../../shared/covenant/amounts.js'

const wasm = createRequire(import.meta.url)('kaspa-wasm') as any
const vectors = JSON.parse(
  fs.readFileSync(new URL('../../../shared/covenant/vectors.generated.json', import.meta.url), 'utf8')
) as any[]

const addressOf = (scriptHex: string, network = 'testnet-10') =>
  wasm.addressFromScriptPublicKey(new wasm.ScriptPublicKey(0, scriptHex), network).toString()

function termsOf(v: any): PotTerms {
  return {
    network: 'testnet-10', stake: v.stake, fee: v.fee, houseBps: v.houseBps,
    serverCommit: v.serverCommit, commits: v.commits,
    payoutAddresses: v.payoutScripts.map((s: string) => addressOf(s)), houseAddress: addressOf(v.houseScript),
    forfeitDaa: v.forfeitDaa, refundDaa: v.refundDaa,
  }
}

const opened = (v: any, rounds: number): OpenShards => {
  const take = (s: string) => Array.from({ length: rounds }, (_, i) => shardOf(s, i + 1))
  return { server: take(v.serverSecret), seats: v.seatSecrets.map(take) }
}
const hashHex = (hex: string) => toHex(sha256(fromHex(hex)))
/** Vectors hash the arguments only; drop the trailing redeem-script push. */
const withoutRedeem = (script: string, redeemLength: number) =>
  script.slice(0, script.length - 2 * (redeemLength + (redeemLength <= 0xffff ? 3 : 5)))

describe('hashes', () => {
  it('match known implementations at every block boundary', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 127, 128, 129, 1000]) {
      const data = new Uint8Array(crypto.randomBytes(n))
      expect(toHex(sha256(data))).toBe(crypto.createHash('sha256').update(data).digest('hex'))
    }
    expect(toHex(blake2b256(new Uint8Array()))).toBe('0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8')
    for (const n of [1, 127, 128, 129, 1000]) {
      const script = crypto.randomBytes(n).toString('hex')
      expect(`aa20${toHex(blake2b256(fromHex(script)))}87`).toBe(wasm.payToScriptHashScript(script).script)
    }
  })
})

describe('addresses', () => {
  it('agree with kaspa-wasm on both networks and reject typos', () => {
    for (const network of ['mainnet', 'testnet-10']) {
      for (let i = 0; i < 20; i++) {
        const key = crypto.randomBytes(32).toString('hex')
        for (const script of [`20${key}ac`, `2102${key}ab`, `aa20${key}87`]) {
          const address = addressOf(script, network)
          expect(scriptFromAddress(address)).toBe(script)
          const at = 12 + i
          const typo = address.slice(0, at) + (address[at] === 'q' ? 'p' : 'q') + address.slice(at + 1)
          expect(() => scriptFromAddress(typo)).toThrow()
        }
        expect(addressFromP2sh(`aa20${key}87`, network)).toBe(addressOf(`aa20${key}87`, network))
      }
    }
  })
})

describe('pot builder vs the Rust contract', () => {
  it.each(vectors.map((v, i) => [`${v.n} seats, vector ${i}`, v] as const))('%s', (_name, v) => {
    expect(commitOf(shardHashes(v.serverSecret))).toBe(v.serverCommit)
    expect(v.seatSecrets.map((s: string) => commitOf(shardHashes(s)))).toEqual(v.commits)

    const pot = buildPot(termsOf(v))
    expect(toHex(pot.ctx)).toBe(v.ctx)
    expect(pot.survivorAmount.toString()).toBe(v.survivorAmount)
    expect(pot.houseAmount.toString()).toBe(v.houseAmount)
    expect(pot.ownStakeAmount.toString()).toBe(v.ownStakeAmount)
    expect(pot.burnAmounts.map(String)).toEqual(v.burnAmounts)
    expect(pot.redeemScript.length).toBe(v.redeemLength)
    expect(toHex(sha256(pot.redeemScript))).toBe(v.redeemSha256)
    expect(pot.scriptHex).toBe(v.potScript)

    expect(deathRound(pot, opened(v, v.deathRound - 1))).toBeNull()
    expect(deathRound(pot, opened(v, v.deathRound))).toBe(v.deathRound)

    const hashes = { server: shardHashes(v.serverSecret), seats: v.seatSecrets.map(shardHashes) }
    const resolve = resolveSettlement(pot, hashes, opened(v, v.deathRound))
    expect(hashHex(withoutRedeem(resolve.signatureScriptHex, v.redeemLength))).toBe(v.resolveSigScriptSha256)
    expect(resolve.outputs.reduce((n, o) => n + o.value, 0n)).toBe(pot.amount - BigInt(v.fee))

    const secrets = v.seatSecrets.map((s: string, i: number) => (v.forfeitMask & (1 << i) ? s : null))
    const forfeit = forfeitSettlement(pot, v.serverSecret, secrets)
    expect(forfeit.entry).toBe(`forfeit${v.forfeitMask}`)
    expect(hashHex(withoutRedeem(forfeit.signatureScriptHex, v.redeemLength))).toBe(v.forfeitSigScriptSha256)
    expect(forfeit.outputs.at(-1)!.scriptHex).toBe(v.burnScript)

    const refund = refundSettlement(pot)
    expect(withoutRedeem(refund.signatureScriptHex, v.redeemLength)).toBe(v.refundSigScript)
    expect(refund.lockTime).toBe(BigInt(v.refundDaa))
  })

  it('rejects terms that do not describe a playable pot', () => {
    const terms = termsOf(vectors[0])
    expect(() => buildPot({ ...terms, commits: terms.commits.slice(1) })).toThrow()
    expect(() => buildPot({ ...terms, fee: '99999999999999' })).toThrow()
    expect(() => buildPot({ ...terms, houseAddress: 'kaspatest:nonsense' })).toThrow()
    expect(() => settleFee(7)).toThrow()
  })

  it('accepts a shard only for its own round', () => {
    const [v] = vectors
    const hashes = shardHashes(v.serverSecret)
    expect(shardMatches(hashes, 2, shardOf(v.serverSecret, 2))).toBe(true)
    expect(shardMatches(hashes, 3, shardOf(v.serverSecret, 2))).toBe(false)
    expect(shardMatches(hashes, 2, 'zz')).toBe(false)
  })
})

describe('join signature', () => {
  it('kaspa-wasm writes the consensus hash type for ALL|ANYONECANPAY', () => {
    const key = new wasm.PrivateKey(crypto.randomBytes(32).toString('hex'))
    const address = key.toAddress('testnet-10')
    const outpoint = { transactionId: '11'.repeat(32), index: 0 }
    const tx = new wasm.Transaction({
      version: 0, lockTime: 0n, subnetworkId: '00'.repeat(20), gas: 0n, payload: '',
      inputs: [{
        previousOutpoint: outpoint, signatureScript: '', sequence: 0n, sigOpCount: 1,
        utxo: { address: address.toString(), outpoint, amount: 100n, scriptPublicKey: wasm.payToAddressScript(address), blockDaaScore: 0n, isCoinbase: false },
      }],
      outputs: [{ value: 90n, scriptPublicKey: new wasm.ScriptPublicKey(0, vectors[0].potScript) }],
    })
    const signed: string = wasm.createInputSignature(tx, 0, key, wasm.SighashType.AllAnyOneCanPay)
    expect(signed).toMatch(/^41[0-9a-f]{128}81$/)
    const json = JSON.parse(tx.serializeToSafeJSON())
    expect(json.outputs[0]).toMatchObject({ value: '90', scriptPublicKey: `0000${vectors[0].potScript}` })
    expect(json.inputs[0]).toMatchObject({ transactionId: outpoint.transactionId, index: 0, sequence: '0' })
  })
})
