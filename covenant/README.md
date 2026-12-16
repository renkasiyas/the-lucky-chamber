# The Lucky Chamber pot contract

Every game's stakes sit in one Kaspa script output. The script pays the survivors, or returns every stake if the
game never started or stopped. The server never holds a player's money or keys.

A player who is not there when it is their turn to shoot loses, and their stake goes to the survivors. Being away
while someone else shoots costs nothing.

## Numbers

The house and each player pick six secret 32-byte numbers and publish the SHA-256 of each before anyone pays. The
hashes go into the script.

- A player's number 0 is opened once the pot is funded, before the first shot, and is mixed into every draw.
- The shooter of round k opens their number k. The house opens its number k first, so it cannot react.
- The house's number 0 calls off a game that never started.

      digest_k = blake2b(house_k || shooter_k || player0_0 || ... || playerN_0 || byte(k))
      r_k      = first 7 bytes of digest_k as a little-endian sign-and-magnitude number

Round k fires when `r_k % (7 - k) == 0`, for k = 1 to 5. If all five click, the sixth shooter is dead without a
draw. The shooter in round k is seat `(k - 1) % players`. Every browser computes each shot itself.

## Ways the stakes can move

| From | Entry | Needs | Result |
| --- | --- | --- | --- |
| pot | `resolve1`..`resolve6` | every number up to the fatal shot | survivors share the pot minus 5% and the network fee |
| pot | `missed1`..`missed5` | the house's number for that round, and proof that every earlier shot clicked | stakes move to that round's waiting script |
| waiting script | `answer` | the reported shooter's number | stakes return to a pot where that round cannot be reported again |
| waiting script | `payout` | 2 minutes without an answer | the same payout as a fatal shot |
| pot | `callOff` | the house's number 0 | every stake goes back |
| pot | `refund` | the refund deadline | every stake goes back |

No entry needs a signature and the script fixes every output, so anyone may send any of these. The answer step is
there so the server cannot take a connected player's stake by claiming they were gone: their browser watches the pot
through a public Kaspa API and answers by itself. It does not answer for a player who really was offline. If the
reported shot had in fact been taken, any player's browser that saw it answers. If the
server stops, the browsers also send the payout or the refund. Survivors get the same amount in every case; the
house's share pays for the extra steps.

## Limits

- The house can return every stake instead of finishing a game, by calling it off or by stopping before the
  deadline. It can never move a stake to itself.
- A shot that clicked is not written on chain, so anyone can report it as missed. The server and every open browser
  disprove that with the recorded shot. It succeeds only if, for 2 minutes, the server is down or dishonest and no
  other honest player is watching. Staying until the end protects a player who has already shot.
- If the public Kaspa API is unreachable from a player's browser for over 30 seconds, the browser treats them as away.
- A reported shooter with a modified browser can still answer during the 2 minutes. It only opens the number they
  locked in before the game.

Browsers check three things with a public Kaspa API rather than the game server: the deadline before signing, that
the pot is funded before opening any number, and where the stakes are during the game.

## Bots

With `BOTS_ENABLED=true`, quick match fills empty seats with bots the house runs and pays for. People get 45 seconds
to join; then one bot sits down every 3 seconds, so the room is full 60 seconds after the first person arrived. Both
times are in `backend/config/game-config.json`. Six waiting people always play each other, and a player can decline
bots. Bot seats are marked in the lobby, the room and the game. Created rooms never get bots.

- The house's money for bots starts in one wallet, the bank, whose address the server logs at startup. The server tops
  up bots that lost and returns large winnings to the bank. It does not refill the bank: the 5% cut goes to the treasury.
- Bots stop filling lobbies when games with bots have cost the house `BOT_DAILY_LOSS_LIMIT_KAS` within 24 hours,
  counting its 5%, or when too few bots have their entry money. Games already running can pass the limit slightly.
- The house knows its bots' numbers. Together with its power to call a game off, a dishonest server could see early
  that a person will survive and return every stake instead. The contract does not prevent this; this server never
  does it, and a call-off is visible on chain.

## Files

- `src/lib.rs` writes the Silverscript source for 2 to 6 players and turns it into templates with named slots.
- `tests/engine.rs` runs every entry through the Kaspa script engine, including altered arguments and outputs.
- `../shared/covenant/` is the TypeScript the server and browsers use. `make covenant-export` regenerates
  `templates.generated.ts` and `vectors.generated.json`; `backend/src/covenant/pot.test.ts` checks them.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `COVENANT_ENABLED` | `true` in compose | one switch for the server and the frontend build; rebuild both when changing it |
| `BOTS_ENABLED` | `false` in production, `true` on dev | whether bots fill quick-match lobbies |
| `BOT_DAILY_LOSS_LIMIT_KAS` | 100 | see Bots |
| `COVENANT_OPENING_WINDOW_SECONDS` | 90 | how long players have to open their first number before the game is called off |
| `COVENANT_SHOT_WINDOW_SECONDS` | 20 | after the trigger, how long the shooter has before they are reported gone |
| `COVENANT_REFUND_DELAY_DAA` | 45000 (75 min) | signing to refund; browsers refuse less than 20 min or more than 4 h |
| `KASPA_API_URL` | the network's public API | where the server reads an answered shot |
| `COVENANT_LOBBY_TIMEOUT_SECONDS` | 900 | how long a room waits for players |
| `COVENANT_FUNDING_TIMEOUT_SECONDS` | 180 | how long a full room waits for coins and signatures |
