// ABOUTME: Who gets what from a covenant pot. Small and free of script templates, so any page can show it.

/** Network fee of the closing transaction: above the node's relay floor for the largest game, with a margin. */
export const SETTLE_FEE = 4_000_000n
/** Network fee of reporting a missed shot, and of answering a report. Paid from the house's share. */
export const STEP_FEE = 3_500_000n
/** Network fee of the join transaction, shared by the players. */
const JOIN_FEE = 1_000_000n

/** What each seat puts in: the stake plus its share of the join fee. */
export function seatInput(stake: bigint, seats: number): bigint {
  return stake + (JOIN_FEE + BigInt(seats) - 1n) / BigInt(seats)
}

/** What each survivor receives, however the loser was decided. */
export function survivorAmount(seats: number, stake: bigint, houseBps: number, settleFee = SETTLE_FEE): bigint {
  const distributable = BigInt(seats) * stake - settleFee
  return (distributable - (distributable * BigInt(houseBps)) / 10_000n) / BigInt(seats - 1)
}
