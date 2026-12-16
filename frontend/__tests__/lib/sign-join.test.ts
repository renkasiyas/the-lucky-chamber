// ABOUTME: The two wallet signing interfaces return the same join signature script

import { describe, expect, it, vi } from 'vitest'
import { signJoinInput } from '../../lib/wallet-result'

const SIGNATURE = `41${'ab'.repeat(64)}81`
const TX = JSON.stringify({ inputs: [{ signatureScript: '' }, { signatureScript: '' }] })
const signedWith = (script: string) => JSON.stringify({ inputs: [{ signatureScript: '' }, { signatureScript: script }] })
const hex = (text: string) => Buffer.from(text, 'utf8').toString('hex')

describe('signJoinInput', () => {
  it('uses signPskt for KasWare', async () => {
    const signPskt = vi.fn(async () => signedWith(SIGNATURE))
    expect(await signJoinInput({ signPskt }, TX, 1)).toBe(SIGNATURE)
    expect(signPskt).toHaveBeenCalledWith({ txJsonString: TX, options: { signInputs: [{ index: 1, sighashType: 129 }] } })
  })

  it('uses hex-encoded signPsbt for the Kasanova app', async () => {
    const signPsbt = vi.fn(async () => hex(signedWith(SIGNATURE)))
    expect(await signJoinInput({ signPsbt }, TX, 1)).toBe(SIGNATURE)
    expect(signPsbt).toHaveBeenCalledWith(hex(TX), { sigHashType: 129, inputIndexes: [1] })
  })

  it('rejects a signature with the wrong hash type or none at all', async () => {
    for (const script of [`41${'ab'.repeat(64)}01`, '']) {
      await expect(signJoinInput({ signPskt: async () => signedWith(script) }, TX, 1)).rejects.toThrow('unexpected signature')
    }
  })
})
