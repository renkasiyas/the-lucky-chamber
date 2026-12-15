// ABOUTME: Proves the shared TypeScript pot builder matches the Rust contract byte for byte, and that its
// ABOUTME: hashes, addresses and join signatures agree with Node's crypto and kaspa-wasm.

import crypto from 'crypto'
import fs from 'fs'
import { createRequire } from 'module'
import { describe, it, expect } from 'vitest'
import { blake2b256, fromHex, sha256, toHex } from '../../../shared/covenant/bytes.js'
import { addressFromP2sh, scriptFromAddress } from '../../../shared/covenant/address.js'
import {
  ANSWER_WINDOW, answerSpend, buildPot, callOffSpend, deathRound, hashesOf, matches, missedSpend, numberOf, payoutSpend, refundSpend,
  resolveSpend, shooterSeat, shotFromAnswer, type OpenNumbers, type PotTerms,
} from '../../../shared/covenant/pot.js'

const wasm = createRequire(import.meta.url)('kaspa-wasm') as any
const vectors = JSON.parse(
  fs.readFileSync(new URL('../../../shared/covenant/vectors.generated.json', import.meta.url), 'utf8')
) as any[]

const addressOf = (scriptHex: string, network = 'testnet-10') =>
  wasm.addressFromScriptPublicKey(new wasm.ScriptPublicKey(0, scriptHex), network).toString()

function termsOf(v: any): PotTerms {
  return {
    network: 'testnet-10', stake: v.stake, settleFee: v.settleFee, stepFee: v.stepFee, houseBps: v.houseBps,
    serverHashes: v.serverHashes, seatHashes: v.seatHashes,
    payoutAddresses: v.payoutScripts.map((s: string) => addressOf(s)), houseAddress: addressOf(v.houseScript), refundDaa: v.refundDaa,
  }
}

const opened = (v: any, rounds: number): OpenNumbers => {
  const upTo = Array.from({ length: Math.min(rounds, 5) }, (_, i) => i + 1)
  return {
    openings: v.seatSecrets.map((s: string) => numberOf(s, 0)),
    house: upTo.map((k) => numberOf(v.serverSecret, k)),
    shots: upTo.map((k) => numberOf(v.seatSecrets[shooterSeat(v.n, k)], k)),
  }
}
/** Vectors hold the arguments only; every spend then pushes the script itself. */
const args = (script: string, redeem: Uint8Array) => {
  const prefix = redeem.length <= 75 ? 1 : redeem.length <= 255 ? 2 : 3
  expect(script.endsWith(toHex(redeem))).toBe(true)
  return script.slice(0, script.length - 2 * (redeem.length + prefix))
}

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
    expect(hashesOf(v.serverSecret)).toEqual(v.serverHashes)
    expect(v.seatSecrets.map(hashesOf)).toEqual(v.seatHashes)

    const pot = buildPot(termsOf(v))
    expect(pot.survivorAmount.toString()).toBe(v.survivorAmount)
    expect(pot.pots.map((p) => p.scriptHex)).toEqual(v.potScripts)
    expect(pot.missed.map((p) => p.scriptHex)).toEqual(v.missedScripts)

    if (v.deathRound < 6) expect(deathRound(opened(v, v.deathRound - 1))).toBeNull()
    expect(deathRound(opened(v, v.deathRound))).toBe(v.deathRound)

    const start = { at: 'pot', answered: 0 } as const
    const open = opened(v, v.deathRound)
    const resolve = resolveSpend(pot, start, pot.amount, open)
    expect(args(resolve.signatureScriptHex, pot.pots[0].redeem)).toBe(v.sigScripts.resolve)
    expect(resolve.outputs.reduce((n, o) => n + o.value, 0n)).toBe(pot.amount - BigInt(v.settleFee))
    expect(resolve.outputs.at(-1)).toEqual({ scriptHex: v.houseScript, value: pot.amount - BigInt(v.heldBack) })

    const missed = missedSpend(pot, start, pot.amount, v.missedRound, open)
    expect(args(missed.signatureScriptHex, pot.pots[0].redeem)).toBe(v.sigScripts.missed)
    const held = pot.amount - BigInt(v.stepFee)
    expect(missed.outputs).toEqual([{ scriptHex: v.missedScripts[v.missedRound - 1], value: held }])

    const script = pot.missed[v.missedRound - 1].redeem
    const payout = payoutSpend(pot, v.missedRound, held)
    expect(args(payout.signatureScriptHex, script)).toBe(v.sigScripts.payout)
    expect(payout.sequence).toBe(BigInt(ANSWER_WINDOW))
    const absent = v.payoutScripts[shooterSeat(v.n, v.missedRound)]
    expect(payout.outputs.map((o) => o.scriptHex)).toEqual([...v.payoutScripts.filter((x: string) => x !== absent), v.houseScript])

    const shot = numberOf(v.seatSecrets[shooterSeat(v.n, v.missedRound)], v.missedRound)
    const answer = answerSpend(pot, v.missedRound, held, shot)
    expect(args(answer.signatureScriptHex, script)).toBe(v.sigScripts.answer)
    expect(shotFromAnswer(answer.signatureScriptHex)).toBe(shot)
    expect(answer.outputs).toEqual([{ scriptHex: v.potScripts[v.missedRound], value: held - BigInt(v.stepFee) }])

    const stop = callOffSpend(pot, pot.amount, numberOf(v.serverSecret, 0))
    expect(args(stop.signatureScriptHex, pot.pots[0].redeem)).toBe(v.sigScripts.callOff)
    const refund = refundSpend(pot, 0, pot.amount)
    expect(args(refund.signatureScriptHex, pot.pots[0].redeem)).toBe(v.sigScripts.refund)
    expect(refund.lockTime).toBe(BigInt(v.refundDaa))
    expect(refund.outputs).toEqual(stop.outputs)
  })

  it('rejects terms that do not describe a playable pot', () => {
    const terms = termsOf(vectors[0])
    expect(() => buildPot({ ...terms, seatHashes: terms.seatHashes.slice(1) })).toThrow()
    expect(() => buildPot({ ...terms, settleFee: '99999999999999' })).toThrow()
    expect(() => buildPot({ ...terms, stepFee: '99999999999' })).toThrow()
    expect(() => buildPot({ ...terms, serverHashes: terms.serverHashes.slice(1) })).toThrow()
    expect(() => buildPot({ ...terms, houseAddress: 'kaspatest:nonsense' })).toThrow()
  })

  it('accepts a number only against its own hash', () => {
    const [v] = vectors
    expect(matches(v.serverHashes[2], numberOf(v.serverSecret, 2))).toBe(true)
    expect(matches(v.serverHashes[3], numberOf(v.serverSecret, 2))).toBe(false)
    expect(matches(v.serverHashes[2], 'zz')).toBe(false)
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
      outputs: [{ value: 90n, scriptPublicKey: new wasm.ScriptPublicKey(0, vectors[0].potScripts[0]) }],
    })
    const signed: string = wasm.createInputSignature(tx, 0, key, wasm.SighashType.AllAnyOneCanPay)
    expect(signed).toMatch(/^41[0-9a-f]{128}81$/)
    const json = JSON.parse(tx.serializeToSafeJSON())
    expect(json.outputs[0]).toMatchObject({ value: '90', scriptPublicKey: `0000${vectors[0].potScripts[0]}` })
    expect(json.inputs[0]).toMatchObject({ transactionId: outpoint.transactionId, index: 0, sequence: '0' })
  })
})
