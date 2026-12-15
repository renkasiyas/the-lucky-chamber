# The Lucky Chamber pot contract

Every game's stakes sit in one Kaspa script output. The script can only pay the real outcome, return stakes, or
burn the stake of a player who refuses to finish. The server never holds a player's money or keys.

## Randomness

The server and each player pick a 192-byte secret: six 32-byte shards, one per round. Before anyone pays they publish
the SHA-256 of each shard. `commit = sha256(hash1 || ... || hash6)` goes into the script.

    ctx      = sha256(sorted player commits || server commit)
    digest_k = blake2b(server_k || seat0_k || ... || ctx || byte(k))
    r_k      = first 7 bytes of digest_k as a little-endian sign-and-magnitude number

Round k fires when `r_k % (7 - k) == 0`; round 6 always fires. The shooter in round k is seat `(k - 1) % players`.

Each round the server opens its shard first, then the shooter (by pulling the trigger), then everyone else. Every
browser checks each shard against the published hashes and computes the shot itself.

## Ways to close a pot

| Entry | When | Pays |
| --- | --- | --- |
| `resolve1`..`resolve6` | shards up to the fatal round are known | survivors share the pot minus 5% and the network fee |
| `forfeit<mask>` | after that mask's deadline; needs the full secrets of the server and the seats in the mask | those seats get their own stake; the rest is burned |
| `refund` | after the refund deadline | every seat gets its own stake |

No entry needs a signature, and the outputs are fixed by the script, so anyone may send the closing transaction.
More revealing players means an earlier forfeit deadline, so a complete set always goes first.

A losing player can refuse to open their shard. They still lose their stake, but the others get their stakes back
instead of winnings.

A server that also plays a seat can stall a game and close it with a forfeit that leaves out players who did
answer, burning their stakes. It cannot take those stakes, and it loses its own cut, but the script cannot tell who
was really missing. Preventing that needs reveals recorded on chain.

Browsers check three things with a public Kaspa API rather than the game server: the deadlines before signing, that
the pot is funded before opening any shard, and that a deadline has passed before releasing a whole secret.

## Files

- `src/lib.rs` writes the Silverscript source for 2 to 6 players and turns it into templates with named slots.
- `tests/engine.rs` runs every entry through the Kaspa script engine, including altered arguments and outputs.
- `../shared/covenant/` is the TypeScript the server and browsers use. `make covenant-export` regenerates
  `templates.generated.ts` and `vectors.generated.json`; `backend/src/covenant/pot.test.ts` checks them.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `COVENANT_ENABLED` | `true` in compose | one switch for the server and the frontend build; rebuild both when changing it |
| `COVENANT_FORFEIT_DELAY_DAA` | 9000 (15 min) | signing to first forfeit; browsers refuse less than 5 min |
| `COVENANT_REFUND_DELAY_DAA` | 45000 (75 min) | signing to refund; browsers refuse more than 4 h |
| `COVENANT_LOBBY_TIMEOUT_SECONDS` | 900 | how long a room waits for players |
| `COVENANT_FUNDING_TIMEOUT_SECONDS` | 180 | how long a full room waits for coins and signatures |
