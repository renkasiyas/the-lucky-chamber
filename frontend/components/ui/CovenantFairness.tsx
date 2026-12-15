// ABOUTME: Fairness check for covenant games. Rebuilds the pot script and every shot in the player's browser
// ABOUTME: from the opened numbers, instead of showing the server's own verdict.

'use client'

import { useMemo } from 'react'
import type { Room } from '../../../shared'
import type { CovenantState } from '../../../shared/covenant/protocol'
import { buildPot, commitOf, roundFires, shardMatches } from '../../../shared/covenant/pot'
import { TxLink } from './TxLink'

function check(room: Room, state: CovenantState) {
  if (!state.terms) return null
  const { terms, open } = state
  const pot = buildPot(terms)
  const commitsMatch =
    commitOf(state.serverHashes) === terms.serverCommit &&
    state.seats.every((s, i) => s.hashes !== null && commitOf(s.hashes) === terms.commits[i])
  const rounds = room.rounds.map((round) => {
    const k = round.index + 1
    const server = open.server[k - 1]
    const seats = open.seats.map((s) => s[k - 1])
    const complete = !!server && seats.every(Boolean)
    const valid =
      complete &&
      shardMatches(state.serverHashes, k, server) &&
      seats.every((shard, i) => shardMatches(state.seats[i].hashes ?? [], k, shard)) &&
      roundFires(pot, k, server, seats) === round.died
    return { round, valid }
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
        Every player and the house lock in secret numbers before anyone pays. Each shot mixes one number from all of
        them, so nobody can pick the outcome. The stakes sit in a Kaspa script that can only pay what those numbers decide.
      </p>
      {!result || !state ? (
        <p className="text-sm text-ember">The check appears once every player has locked in their numbers.</p>
      ) : (
        <>
          <Verdict ok={result.commitsMatch} yes="Every locked number matches the pot script." no="A locked number does not match the pot script." />
          <div className="space-y-2">
            <h3 className="text-sm font-display tracking-wide text-chalk">Pot address</h3>
            <TxLink value={result.pot.address} type="address" explorerBaseUrl={explorerBaseUrl} />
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
                {result.rounds.map(({ round, valid }) => (
                  <li key={round.index} className="flex items-center justify-between gap-3 bg-smoke border border-edge rounded-lg p-3 text-sm">
                    <span className="text-chalk">
                      Round {round.index + 1}, seat {round.shooterSeatIndex + 1}: {round.died ? 'bang' : 'click'}
                    </span>
                    <span className={valid ? 'text-alive-light' : 'text-blood-light'}>{valid ? 'Verified' : 'Does not match'}</span>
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
