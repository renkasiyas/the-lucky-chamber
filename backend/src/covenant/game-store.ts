// ABOUTME: Durable storage for covenant games. A game is saved before each step that depends on it, so a
// ABOUTME: restarted server can always finish, forfeit or refund a funded pot.

import { db } from '../db/database.js'
import type { CovenantGame } from './covenant-games.js'

export interface GameStore {
  save(game: CovenantGame): void
  unfinished(): CovenantGame[]
  find(roomId: string): CovenantGame | undefined
}

db.exec(`
  CREATE TABLE IF NOT EXISTS covenant_games (
    room_id TEXT PRIMARY KEY,
    finished INTEGER NOT NULL DEFAULT 0,
    game TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_covenant_games_finished ON covenant_games(finished);
`)

export const sqliteGameStore: GameStore = {
  save(game) {
    db.prepare(`
      INSERT INTO covenant_games (room_id, finished, game, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(room_id) DO UPDATE SET finished = excluded.finished, game = excluded.game, updated_at = excluded.updated_at
    `).run(game.roomId, game.finished ? 1 : 0, JSON.stringify(game), Date.now())
  },
  unfinished() {
    const rows = db.prepare('SELECT game FROM covenant_games WHERE finished = 0').all() as Array<{ game: string }>
    return rows.map((r) => JSON.parse(r.game))
  },
  find(roomId) {
    const row = db.prepare('SELECT game FROM covenant_games WHERE room_id = ?').get(roomId) as { game: string } | undefined
    return row && JSON.parse(row.game)
  },
}
