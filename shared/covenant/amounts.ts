// ABOUTME: Who gets what from a covenant pot. Small and free of script templates, so any page can show it.

/** Settlement fee baked into each pot: the node's relay floor for the largest settlement, plus a margin. */
const SETTLE_FEE: Record<number, bigint> = { 2: 3_000_000n, 3: 4_000_000n, 4: 6_000_000n, 5: 9_000_000n, 6: 16_000_000n }
/** Network fee of the join transaction, shared by the players. */
const JOIN_FEE = 1_000_000n

export function settleFee(seats: number): bigint {
  const fee = SETTLE_FEE[seats]
  if (fee === undefined) throw new Error(`unsupported seat count ${seats}`)
  return fee
}

/** What each seat puts in: the stake plus its share of the join fee. */
export function seatInput(stake: bigint, seats: number): bigint {
  return stake + (JOIN_FEE + BigInt(seats) - 1n) / BigInt(seats)
}

export function potAmounts(seats: number, stake: bigint, fee: bigint, houseBps: number) {
  const n = BigInt(seats)
  const distributable = n * stake - fee
  const survivorAmount = (distributable - (distributable * BigInt(houseBps)) / 10_000n) / (n - 1n)
  const houseAmount = distributable - survivorAmount * (n - 1n)
  const ownStakeAmount = distributable / n
  const burnAmounts = Array.from({ length: seats - 1 }, (_, i) => distributable - BigInt(i + 1) * ownStakeAmount)
  return { survivorAmount, houseAmount, ownStakeAmount, burnAmounts }
}
