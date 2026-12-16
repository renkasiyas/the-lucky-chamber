// ABOUTME: Tests for the bots' bank
// ABOUTME: Covers refills, returning winnings, merging coins and an empty bank

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BANK_ID, BotBank } from './bot-bank.js'
import { seatInput } from '../../../shared/covenant/amounts.js'
import type { Chain, Coin, TxSpec } from '../covenant/chain.js'
import { addressFromP2sh, scriptFromAddress } from '../../../shared/covenant/address.js'

vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const KAS = 100_000_000n
const [BOT, BANK] = ['11', '22'].map((b) => addressFromP2sh(`aa20${b.repeat(32)}87`, 'testnet-10'))

describe('BotBank', () => {
  let coins: Record<string, Coin[]>
  let sent: TxSpec[]
  let signers: string[]
  let bank: BotBank
  const coin = (kas: number, id = `${kas}`): Coin => ({ transactionId: id, index: 0, amount: BigInt(Math.round(kas * 1e8)), blockDaaScore: 1 })
  const prepare = (spare = 25n * KAS) => bank.prepare('bot1', BOT, 25n * KAS, 6, spare)

  beforeEach(() => {
    coins = { [BOT]: [], [BANK]: [] }
    sent = []
    signers = []
    bank = new BotBank({
      coins: async (address: string) => coins[address],
      signAsBot: async (_tx: TxSpec, _i: number, id: string) => (signers.push(id), 'sig'),
      submit: async (tx: TxSpec) => {
        sent.push(tx)
        for (const a of [BOT, BANK]) {
          coins[a] = coins[a].filter((c) => !tx.inputs.some((i) => i.transactionId === c.transactionId))
          tx.outputs.forEach((o, index) => o.scriptHex === scriptFromAddress(a) && coins[a].push({ transactionId: 'new', index, amount: o.value, blockDaaScore: 2 }))
        }
        return 'new'
      },
    } as unknown as Chain, BANK)
  })
  const fee = (tx: TxSpec) => tx.inputs.reduce((n, i) => n + i.amount!, 0n) - tx.outputs.reduce((n, o) => n + o.value, 0n)

  it('leaves a bot alone that can already play', async () => {
    coins[BOT] = [coin(28.49)]
    expect(await prepare()).toBe(true)
    expect(sent).toHaveLength(0)
  })

  it('reuses an entry coin whose game never started, for free', async () => {
    coins[BOT] = [{ ...coin(0, 'entry'), amount: seatInput(25n * KAS, 6) }, coin(2)]
    expect(await prepare()).toBe(true)
    expect(sent).toHaveLength(0)
  })

  it('collects what a bot can spare when asked', async () => {
    coins[BOT] = [coin(40)]
    expect(await prepare()).toBe(true)
    expect(sent).toHaveLength(0)
    expect(await prepare(0n)).toBe(true)
    expect(coins[BANK][0].amount).toBeGreaterThan(12n * KAS)
  })

  it('refills a bot that lost, using what it has left', async () => {
    coins[BOT] = [coin(2)]
    coins[BANK] = [coin(100)]
    expect(await prepare()).toBe(true)
    expect(signers).toEqual(['bot1', BANK_ID])
    expect(coins[BOT][0].amount).toBe(BotBank.coinToPlay(25n * KAS, 6))
    expect(fee(sent[0])).toBe(430_000n)
    expect(await prepare()).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('returns winnings to the bank', async () => {
    coins[BOT] = [coin(28.49, 'a'), coin(28.49, 'b'), coin(28.49, 'c')]
    expect(await prepare()).toBe(true)
    expect(coins[BOT][0].amount).toBe(BotBank.coinToPlay(25n * KAS, 6))
    expect(coins[BANK][0].amount).toBeGreaterThan(58n * KAS)
    expect(signers).toEqual(['bot1', 'bot1', 'bot1'])
  })

  it('merges small coins without touching the bank', async () => {
    coins[BOT] = [coin(20, 'a'), coin(10, 'b')]
    coins[BANK] = [coin(100)]
    expect(await prepare()).toBe(true)
    expect(signers).toEqual(['bot1', 'bot1'])
  })

  it('sends nothing when the bank is too low', async () => {
    coins[BANK] = [coin(20)]
    expect(await prepare()).toBe(false)
    expect(sent).toHaveLength(0)
  })
})
