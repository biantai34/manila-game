import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      max_players INTEGER NOT NULL,
      turn_timeout_sec INTEGER NOT NULL,
      invite_code TEXT NOT NULL DEFAULT '',
      state_version INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS seats (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      seat_index INTEGER NOT NULL,
      name TEXT NOT NULL,
      is_agent INTEGER NOT NULL DEFAULT 0,
      is_bot INTEGER NOT NULL DEFAULT 0,
      token_hash TEXT,
      webhook_url TEXT,
      client_nonce TEXT,
      joined_at TEXT NOT NULL,
      FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE,
      UNIQUE(room_id, seat_index)
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      room_id TEXT NOT NULL,
      player_id TEXT NOT NULL,
      idem_key TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(room_id, player_id, idem_key),
      FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS talk_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      phase TEXT NOT NULL,
      player_id TEXT NOT NULL,
      player_name TEXT NOT NULL,
      is_agent INTEGER NOT NULL DEFAULT 0,
      is_bot INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'TALK',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_talk_room ON talk_messages(room_id, id);
    CREATE INDEX IF NOT EXISTS idx_seats_token ON seats(room_id, token_hash);
  `);

  // Backward-compatible migration for existing databases
  const cols = db.prepare('PRAGMA table_info(rooms)').all();
  if (!cols.some((c) => c.name === 'invite_code')) {
    db.exec("ALTER TABLE rooms ADD COLUMN invite_code TEXT NOT NULL DEFAULT ''");
  }

  return db;
}

export function pruneRoomsIfNeeded(db, maxRooms = 50) {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM rooms').get();
  let count = row ? Number(row.cnt) : 0;
  if (count < maxRooms) return 0;

  const toDelete = count - maxRooms + 1;
  const victims = db
    .prepare(
      `SELECT id FROM rooms
       ORDER BY CASE WHEN status = 'FINISHED' THEN 0 ELSE 1 END ASC,
                updated_at ASC
       LIMIT ?`
    )
    .all(toDelete);

  const delStmt = db.prepare('DELETE FROM rooms WHERE id = ?');
  for (const v of victims) {
    delStmt.run(v.id);
  }
  return victims.length;
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure if already closed
    }
    throw err;
  }
}

export function getRoomRow(db, roomId) {
  return db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) || null;
}

export function listSeatRows(db, roomId) {
  return db.prepare('SELECT * FROM seats WHERE room_id = ? ORDER BY seat_index ASC').all(roomId);
}

export function getSeatByTokenHash(db, roomId, tokenHash) {
  return (
    db.prepare('SELECT * FROM seats WHERE room_id = ? AND token_hash = ?').get(roomId, tokenHash) ||
    null
  );
}

export function listTalkRows(db, roomId, limit = 120) {
  const rows = db
    .prepare(
      'SELECT * FROM talk_messages WHERE room_id = ? ORDER BY id DESC LIMIT ?'
    )
    .all(roomId, limit);
  return rows.reverse();
}

export function countTalkInPhase(db, roomId, round, phase, playerId) {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM talk_messages WHERE room_id = ? AND round = ? AND phase = ? AND player_id = ? AND kind = 'TALK'"
    )
    .get(roomId, round, phase, playerId);
  return row ? Number(row.cnt) : 0;
}

export function insertTalk(db, entry) {
  const info = db
    .prepare(
      `INSERT INTO talk_messages (room_id, round, phase, player_id, player_name, is_agent, is_bot, kind, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      entry.roomId,
      entry.round,
      entry.phase,
      entry.playerId,
      entry.playerName,
      entry.isAgent ? 1 : 0,
      entry.isBot ? 1 : 0,
      entry.kind || 'TALK',
      entry.message,
      entry.createdAt || new Date().toISOString()
    );
  return Number(info.lastInsertRowid);
}
