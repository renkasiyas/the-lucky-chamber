// ABOUTME: Keeps the house's bots funded from one wallet, the bank, and returns their winnings to it
// ABOUTME: What the bank and the bots hold is all the house can ever lose to players

import type { Chain, Coin, TxSpec } from '../covenant/chain.js'
import { seatInput } from '../../../shared/covenant/amounts.js'
import { scriptFromAddress } from '../../../shared/covenant/address.js'
import { logger } from '../utils/logger.js'

/** Key-derivation id of the bank, next to the bots' own ids. */
export const BANK_ID = 'bot-bank'
/** Smallest coin worth making: smaller outputs make a transaction expensive to relay. */
const SMALLEST_COIN = 200_000_000n
const SPLIT_FEE = 300_000n
const MAX_INPUTS = 20
const SPENT_WAIT_MS = 30_000

const total = (coins: Coin[]) => coins.reduce((sum, c) => sum + c.amount, 0n)
const biggestFirst = (coins: Coin[]) => [...coins].sort((a, b) => (a.amount > b.amount ? -1 : 1))
const feeFor = (inputs: number) => SPLIT_FEE + 130_000n * BigInt(inputs - 1)

export class BotBank {
  constructor(private chain: Chain, readonly address: string) {}

  /** One coin this large lets a bot split off its entry and keep the change. */
  static coinToPlay(stake: bigint, seats: number): bigint {
    return seatInput(stake, seats) + SPLIT_FEE + SMALLEST_COIN
  }

  /**
   * Makes one idle bot ready to play, moving money to or from the bank if needed. False if the bank cannot cover it.
   * A bot keeps up to `spare` beyond its entry, which saves fees.
   */
  async prepare(botId: string, address: string, stake: bigint, seats: number, spare: bigint): Promise<boolean> {
    const needed = BotBank.coinToPlay(stake, seats)
    const own = biggestFirst(await this.chain.coins(address)).slice(0, MAX_INPUTS / 2)
    // An entry coin left over from a game that never started is used again as it is.
    const canPlay = own.some((c) => c.amount >= needed || c.amount === seatInput(stake, seats))
    if (canPlay && total(own) < needed + spare + SMALLEST_COIN) return true

    const spent = own.map((coin) => ({ coin, id: botId, address }))
    const bank = biggestFirst(await this.chain.coins(this.address))
    const sum = () => total(spent.map((s) => s.coin))
    while (sum() < needed + feeFor(spent.length || 1) && bank.length && spent.length < MAX_INPUTS) {
      spent.push({ coin: bank.shift()!, id: BANK_ID, address: this.address })
    }
    const rest = sum() - feeFor(spent.length || 1) - needed
    if (rest < 0n) return false

    const botScript = scriptFromAddress(address)
    const toBank = rest >= SMALLEST_COIN
    const tx: TxSpec = {
      inputs: spent.map((s) => ({ ...s.coin, signatureScript: '', sigOpCount: 1, scriptHex: scriptFromAddress(s.address), address: s.address })),
      outputs: [
        { scriptHex: botScript, value: toBank ? needed : needed + rest },
        ...(toBank ? [{ scriptHex: scriptFromAddress(this.address), value: rest }] : []),
      ],
      lockTime: 0n,
    }
    const signatures = await Promise.all(spent.map((s, i) => this.chain.signAsBot(tx, i, s.id, false)))
    signatures.forEach((signature, i) => { tx.inputs[i].signatureScript = signature })
    const txid = await this.chain.submit(tx)
    logger.info('Bot balance levelled', { botId, txid, fromBank: spent.some((s) => s.id === BANK_ID), toBank: toBank ? rest.toString() : '0' })

    // The next bot spends the bank's change, so wait until the node shows it.
    const until = Date.now() + SPENT_WAIT_MS
    while (Date.now() < until) {
      if ((await this.chain.coins(address)).some((c) => c.transactionId === txid)) return true
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    return false
  }
}
