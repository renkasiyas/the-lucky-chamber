// ABOUTME: Fairness check for covenant games. Rebuilds the pot script and every shot in the player's browser
// ABOUTME: from the opened numbers, instead of showing the server's own verdict.

'use client'

import { useMemo } from 'react'
import type { Room } from '../../../shared'
import type { CovenantState } from '../../../shared/covenant/protocol'
import { DRAWS, allOpened, buildPot, hashesMatchTerms, matches, roundFires } from '../../../shared/covenant/pot'
import { TxLink } from './TxLink'

function check(room: Room, state: CovenantState) {
  if (!state.terms) return null
  const { terms, open } = state
  const pot = buildPot(terms)
  const commitsMatch = hashesMatchTerms(terms, state.serverHashes, state.seats.map((s) => s.hashes))
  const openingsMatch = allOpened(open) && open.openings.every((e, i) => matches(terms.seatHashes[i][0], e))
  const rounds = room.rounds.map((round) => {
    const k = round.index + 1
    const missed = state.missed === k && state.result?.kind === 'missed'
    // The sixth player is dead without a draw once five shots clicked.
    if (missed || k > DRAWS) return { round, missed, valid: round.died && (missed || room.rounds.filter((r) => !r.died).length === DRAWS) }
    const house = open.house[k - 1]
    const shot = open.shots[k - 1]
    const valid =
      openingsMatch &&
      matches(terms.serverHashes[k], house) &&
      matches(terms.seatHashes[round.shooterSeatIndex][k], shot) &&
      roundFires(k, house, shot, open.openings as string[]) === round.died
    return { round, missed, valid }
  })
  return { pot, commitsMatch, rounds }
}

function Verdict({ ok, yes, no }: { ok: boolean; yes: string; no: string }) {
  return (
    <p className={`text-sm rounded-lg border p-3 ${ok ? 'text-alive-light border-alive/30 bg-alive/10' : 'text-blood-light border-blood/30 bg-blood/10'}`}>
      {ok ? yes : no}
    </p>
  )
}

export function CovenantFairness({ room, state, explorerBaseUrl }: { room: Room; state: CovenantState | null; explorerBaseUrl: string }) {
  const result = useMemo(() => (state ? check(room, state) : null), [room, state])

  return (
    <div className="space-y-6">
      <p className="text-sm text-ash">
        Every player and the house lock in secret numbers before anyone pays. Each shot mixes numbers from all of them,
        so nobody can pick the outcome. The stakes sit in a Kaspa script that pays the survivors. A player who is not
        there for their own shot loses.
      </p>
      {!result || !state ? (
        <p className="text-sm text-ember">The check appears once every player has locked in their numbers.</p>
      ) : (
        <>
          <Verdict ok={result.commitsMatch} yes="Every locked number matches the pot script." no="A locked number does not match the pot script." />
          <div className="space-y-2">
            <h3 className="text-sm font-display tracking-wide text-chalk">Pot address</h3>
            <TxLink value={result.pot.pots[0].address} type="address" explorerBaseUrl={explorerBaseUrl} />
          </div>
          {state.potTxid && (
            <div className="space-y-2">
              <h3 className="text-sm font-display tracking-wide text-chalk">Funding transaction</h3>
              <TxLink value={state.potTxid} type="tx" explorerBaseUrl={explorerBaseUrl} />
            </div>
          )}
          {result.rounds.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-display tracking-wide text-chalk">Shots recomputed in your browser</h3>
              <ul className="space-y-2">
                {result.rounds.map(({ round, valid, missed }) => (
                  <li key={round.index} className="flex items-center justify-between gap-3 bg-smoke border border-edge rounded-lg p-3 text-sm">
                    <span className="text-chalk">
                      Round {round.index + 1}, seat {round.shooterSeatIndex + 1}: {missed ? 'not there' : round.died ? 'bang' : 'click'}
                    </span>
                    <span className={valid ? 'text-alive-light' : 'text-blood-light'}>{!valid ? 'Does not match' : missed ? 'Lost' : 'Verified'}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {state.result?.txid && (
            <div className="space-y-2">
              <h3 className="text-sm font-display tracking-wide text-chalk">Closing transaction</h3>
              <TxLink value={state.result.txid} type="tx" explorerBaseUrl={explorerBaseUrl} />
            </div>
          )}
        </>
      )}
    </div>
  )
}
