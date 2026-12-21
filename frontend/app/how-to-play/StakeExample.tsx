'use client'

import { useState } from 'react'
import { seatInput, survivorAmount } from '../../../shared/covenant/amounts'
import { formatKASPrecise } from '../../lib/format'

export default function StakeExample() {
  const [seats, setSeats] = useState(6)
  const [price, setPrice] = useState(25)
  const stake = BigInt(price) * 100_000_000n
  const input = seatInput(stake, seats)
  const amounts = [
    ['Your stake', stake],
    ['Your share of the join fee', input - stake],
    ['Your signed input', input],
    ['Combined pot', stake * BigInt(seats)],
    ['Each survivor receives', survivorAmount(seats, stake, 500)],
  ] as const

  return <fieldset className="my-5 min-w-0">
    <legend className="text-chalk font-semibold">Check a sample table</legend>
    <div className="grid grid-cols-2 gap-3 my-3">
      <label>Seats
        <select className="block w-full bg-black rounded-lg border border-edge min-h-11 px-2 text-chalk" value={seats} onChange={e => setSeats(Number(e.target.value))}>
          {[2, 3, 4, 5, 6].map(n => <option key={n}>{n}</option>)}
        </select>
      </label>
      <label>Stake in KAS
        <select className="block w-full bg-black rounded-lg border border-edge min-h-11 px-2 text-chalk" value={price} onChange={e => setPrice(Number(e.target.value))}>
          {[25, 50, 100, 250, 500, 1000].map(n => <option key={n}>{n}</option>)}
        </select>
      </label>
    </div>
    <table aria-live="polite" className="w-full text-sm text-chalk">
      <caption className="text-left pb-2 text-ash">Example with a 5% house cut and 0.04 KAS closing fee</caption>
      <tbody>{amounts.map(([label, amount]) =>
        <tr key={label} className="border-t border-edge"><th scope="row" className="font-normal text-left py-3 pr-2">{label}</th><td className="text-right tabular-nums whitespace-nowrap">{formatKASPrecise(Number(amount) / 1e8, 8)} KAS</td></tr>)}</tbody>
    </table>
  </fieldset>
}
