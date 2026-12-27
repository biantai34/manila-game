import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderAgentGuide } from './agent-guide.js';
import { decideBotMove, pickBotName } from './bot.js';
import {
  generateRoomCode,
  generateToken,
  safeEqual,
  sha256Hex,
  validateWebhookUrl,
} from './crypto.js';
import {
  countTalkInPhase,
  getRoomRow,
  getSeatByTokenHash,
  insertTalk,
  listSeatRows,
  listTalkRows,
  openDatabase,
  pruneRoomsIfNeeded,
  withTransaction,
} from './db.js';
import {
  dispatchWebhooks,
  notifyRoomUpdate,
  waitForRoomUpdate,
} from './events.js';
import {
  GameError,
  MAX_PLAYERS,
  MIN_PLAYERS,
  applyMove,
  buildView,
  computeLegalMoves,
  createInitialGameState,
  isPlayerTurn,
  startGame,
} from './game-engine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ROOMS = 50;
const BOT_SCHEDULED = new Set();

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (cfIp && typeof cfIp === 'string') return cfIp.trim();
  const fwd = req.headers['x-forwarded-for'];
  if (fwd && typeof fwd === 'string') return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function createRateLimiter(limit, windowMs = 60_000) {
  const buckets = new Map(); // ip -> { count, resetAt }
  return function check(ip) {
    const now = Date.now();
    // Periodic lightweight cleanup to keep Map bounded
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }
    let entry = buckets.get(ip);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, entry);
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Host-Passcode, X-Invite-Code',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new GameError(413, 'PAYLOAD_TOO_LARGE', '請求內容過大。'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new GameError(400, 'INVALID_JSON', 'JSON 必須是物件。'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new GameError(400, 'INVALID_JSON', '無法解析 JSON 請求。'));
      }
    });
    req.on('error', reject);
  });
}

function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  const m = String(auth).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function sanitizeName(raw, fallback) {
  const clean = String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, 24);
  return clean || fallback;
}

function sanitizeMessage(raw, maxLen = 280) {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function buildSelfHealingError(db, roomId, callerSeatId, err) {
  const body = {
    error: err.code || 'BAD_REQUEST',
    message: err.message,
  };
  const roomRow = getRoomRow(db, roomId);
  if (roomRow) {
    const state = JSON.parse(roomRow.state_json);
    const seats = listSeatRows(db, roomId);
    body.stateVersion = roomRow.state_version;
    body.phase = state.phase;
    body.status = state.status;
    body.isYourTurn = callerSeatId ? isPlayerTurn(state, callerSeatId) : false;
    body.legalMoves = callerSeatId ? computeLegalMoves(state, seats, callerSeatId) : [];
  }
  return body;
}

function getBaseUrl(req, defaultBaseUrl) {
  if (defaultBaseUrl) return defaultBaseUrl;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3456';
  return `${proto}://${host}`;
}

export function createManilaServer(options = {}) {
  const dbPath = options.dbPath || process.env.MANILA_DB_PATH || path.resolve(__dirname, '..', 'data', 'manila.sqlite');
  const botDelayMs = options.botDelayMs ?? Number(process.env.MANILA_BOT_DELAY_MS ?? 350);
  const publicBaseUrl = options.publicBaseUrl || process.env.MANILA_PUBLIC_URL || null;
  const hostPasscode =
    options.hostPasscode !== undefined
      ? String(options.hostPasscode)
      : String(process.env.MANILA_HOST_PASSCODE || '');
  const generalRateOk = createRateLimiter(options.generalRateLimit ?? 120, 60_000);
  const authRateOk = createRateLimiter(options.authRateLimit ?? 15, 60_000);
  const db = openDatabase(dbPath);

  function saveRoomState(roomId, state, nextVersion, nowIso) {
    db.prepare(
      `UPDATE rooms
       SET status = ?, state_version = ?, state_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(state.status, nextVersion, JSON.stringify(state), nowIso, roomId);
  }

  function advanceBotsSync(roomId) {
    let progressed = false;
    let safety = 0;

    while (safety < 40) {
      safety += 1;
      const stepResult = withTransaction(db, () => {
        const roomRow = getRoomRow(db, roomId);
        if (!roomRow) return { done: true };
        const state = JSON.parse(roomRow.state_json);
        if (state.status !== 'IN_PROGRESS') return { done: true };
        const seats = listSeatRows(db, roomId);

        let moved = false;
        let nextVersion = roomRow.state_version;
        const nowIso = new Date().toISOString();

        for (const seat of seats) {
          if (!seat.is_bot) continue;
          const decision = decideBotMove(state, seats, seat);
          if (!decision) continue;

          const res = applyMove(state, seats, seat.id, decision.action, nowIso);
          nextVersion += 1;
          if (res.summary?.kind === 'BULLETIN_POSTED' && !res.summary.skipped && res.summary.text) {
            insertTalk(db, {
              roomId,
              round: res.summary.round,
              phase: 'BULLETIN',
              playerId: seat.id,
              playerName: seat.name,
              isAgent: false,
              isBot: true,
              kind: 'BULLETIN',
              message: res.summary.text,
              createdAt: nowIso,
            });
          }
          saveRoomState(roomId, state, nextVersion, nowIso);
          moved = true;
          break; // Re-evaluate loop from fresh state after each bot action
        }

        return {
          done: !moved,
          moved,
          nextVersion,
          phase: state.phase,
          status: state.status,
          round: state.round,
          seats,
        };
      });

      if (stepResult.moved) {
        progressed = true;
        notifyRoomUpdate(roomId, stepResult.nextVersion);
        dispatchWebhooks(stepResult.seats, {
          event: 'STATE_UPDATED',
          roomId,
          stateVersion: stepResult.nextVersion,
          phase: stepResult.phase,
          status: stepResult.status,
          round: stepResult.round,
        });
      } else {
        break;
      }
    }

    return progressed;
  }

  function scheduleBots(roomId) {
    if (botDelayMs <= 0) {
      advanceBotsSync(roomId);
      return;
    }
    if (BOT_SCHEDULED.has(roomId)) return;
    BOT_SCHEDULED.add(roomId);
    setTimeout(() => {
      BOT_SCHEDULED.delete(roomId);
      try {
        advanceBotsSync(roomId);
      } catch (err) {
        console.error('[bot-error]', roomId, err);
      }
    }, botDelayMs);
  }

  function serveStatic(reqPath, res) {
    const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
    const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
    if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
      sendText(res, 403, 'Forbidden');
      return;
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      const indexFile = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': 'frame-ancestors *',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(indexFile).pipe(res);
        return;
      }
      sendText(res, 404, 'Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
      'Content-Security-Policy': 'frame-ancestors *',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(resolved).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      const pathname = parsedUrl.pathname;
      const method = req.method || 'GET';

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Host-Passcode, X-Invite-Code',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      if (pathname.startsWith('/api/')) {
        const clientIp = getClientIp(req);
        if (!generalRateOk(clientIp)) {
          throw new GameError(429, 'RATE_LIMITED', '請求過於頻繁，請稍候再試。');
        }
      }

      // Health check
      if (method === 'GET' && pathname === '/muse-space.html') {
        const baseUrl = getBaseUrl(req, publicBaseUrl).replace(/\/+$/, '');
        const htmlRaw = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        const cssRaw = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');
        const jsRaw = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
        const bundled = htmlRaw
          .replace(/<link rel="stylesheet" href="\/styles\.css[^"]*"\s*\/>/, `<style>\n${cssRaw}\n</style>`)
          .replace(/src="\/assets\//g, `src="${baseUrl}/assets/`)
          .replace(/<body([^>]*)>/, `<body$1 class="embed-mode">`)
          .replace(
            /<script type="module" src="\/app\.js[^"]*"><\/script>/,
            `<script>window.MANILA_API_BASE = ${JSON.stringify(baseUrl)};</script>\n<script type="module">\n${jsRaw}\n</script>`
          );
        sendText(res, 200, bundled, 'text/html; charset=utf-8');
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'manila-hidden-tides',
          version: '1.0.0',
          time: new Date().toISOString(),
        });
        return;
      }

      // Agent quick-start guide
      if (method === 'GET' && pathname === '/agent-guide.md') {
        const base = getBaseUrl(req, publicBaseUrl);
        sendText(res, 200, renderAgentGuide(base), 'text/markdown; charset=utf-8');
        return;
      }

      // List open & active rooms: GET /api/rooms
      if (method === 'GET' && pathname === '/api/rooms') {
        const rows = db
          .prepare(
            `SELECT id, name, status, max_players, invite_code, updated_at
             FROM rooms
             WHERE status IN ('LOBBY', 'IN_PROGRESS')
             ORDER BY updated_at DESC
             LIMIT 30`
          )
          .all();

        const rooms = rows.map((row) => {
          const seats = listSeatRows(db, row.id);
          return {
            roomId: row.id,
            roomName: row.name,
            status: row.status === 'IN_PROGRESS' ? 'PLAYING' : row.status,
            playerCount: seats.length,
            maxPlayers: row.max_players,
            players: seats.map((s) => ({
              name: s.name,
              isBot: Boolean(s.is_bot),
            })),
            isPrivate: Boolean(row.invite_code),
            updatedAt: row.updated_at,
          };
        });

        sendJson(res, 200, { rooms });
        return;
      }

      // Create room: POST /api/rooms
      if (method === 'POST' && pathname === '/api/rooms') {
        if (!authRateOk(getClientIp(req))) {
          throw new GameError(429, 'RATE_LIMITED', '開房請求過於頻繁，請稍候再試。');
        }
        const body = await readJsonBody(req);
        if (hostPasscode) {
          const provided = String(
            req.headers['x-host-passcode'] ?? body.hostPasscode ?? ''
          ).trim();
          if (!provided || !safeEqual(provided, hostPasscode)) {
            throw new GameError(403, 'INVALID_HOST_PASSCODE', '房主通行碼錯誤或未提供，無法開新房。');
          }
        }
        const maxPlayers = Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, Number(body.maxPlayers) || 4));
        const turnTimeoutSec = Math.max(30, Math.min(86400, Number(body.turnTimeoutSec) || 120));
        const roomName = sanitizeName(body.name, '馬尼拉港口局');
        const isPrivate = Boolean(body.isPrivate);
        const nowIso = new Date().toISOString();

        let roomId;
        let inviteCode = '';
        const initialState = withTransaction(db, () => {
          pruneRoomsIfNeeded(db, MAX_ROOMS);
          roomId = generateRoomCode();
          while (getRoomRow(db, roomId)) {
            roomId = generateRoomCode();
          }
          inviteCode = isPrivate ? generateRoomCode() : '';
          const state = createInitialGameState(roomId);
          db.prepare(
            `INSERT INTO rooms (id, name, status, max_players, turn_timeout_sec, invite_code, state_version, state_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            roomId,
            roomName,
            state.status,
            maxPlayers,
            turnTimeoutSec,
            inviteCode,
            1,
            JSON.stringify(state),
            nowIso,
            nowIso
          );
          return state;
        });

        const inviteUrl = isPrivate
          ? `${getBaseUrl(req, publicBaseUrl)}/?room=${roomId}&code=${inviteCode}`
          : `${getBaseUrl(req, publicBaseUrl)}/?room=${roomId}`;

        sendJson(res, 201, {
          roomId,
          isPrivate,
          inviteCode: isPrivate ? inviteCode : null,
          name: roomName,
          maxPlayers,
          turnTimeoutSec,
          status: initialState.status,
          stateVersion: 1,
          inviteUrl,
        });
        return;
      }

      // Room sub-routes: /api/rooms/:id/...
      const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]{3,24})(?:\/([a-z-]+))?$/);
      if (roomMatch) {
        const roomId = roomMatch[1].toUpperCase();
        const subRoute = roomMatch[2] || '';

        // POST /api/rooms/:id/join
        if (method === 'POST' && subRoute === 'join') {
          if (!authRateOk(getClientIp(req))) {
            throw new GameError(429, 'RATE_LIMITED', '加入房間請求過於頻繁，請稍候再試。');
          }
          const body = await readJsonBody(req);
          const safeWebhook = await validateWebhookUrl(body.webhookUrl).catch((err) => {
            throw new GameError(400, 'INVALID_WEBHOOK_URL', err.message);
          });
          const providedInviteCode = String(
            req.headers['x-invite-code'] ?? body.inviteCode ?? ''
          )
            .trim()
            .toUpperCase();
          const clientNonce = body.clientNonce ? String(body.clientNonce).slice(0, 80) : null;
          const isAgent = Boolean(body.isAgent);
          const nowIso = new Date().toISOString();

          const result = withTransaction(db, () => {
            const roomRow = getRoomRow(db, roomId);
            if (!roomRow) {
              throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
            }
            if (roomRow.invite_code) {
              if (!providedInviteCode || !safeEqual(providedInviteCode, roomRow.invite_code)) {
                throw new GameError(403, 'INVALID_INVITE_CODE', '邀請碼錯誤或未提供，請向房主確認。');
              }
            }
            const state = JSON.parse(roomRow.state_json);
            if (state.status !== 'LOBBY') {
              throw new GameError(409, 'GAME_ALREADY_STARTED', '此房間已經開局，無法加入新玩家。');
            }
            const seats = listSeatRows(db, roomId);
            if (seats.length >= roomRow.max_players) {
              throw new GameError(409, 'ROOM_FULL', `房間已滿（上限 ${roomRow.max_players} 人）。`);
            }

            const seatIndex = seats.length;
            const playerId = `p_${crypto.randomBytes(6).toString('hex')}`;
            const seatToken = generateToken();
            const tokenHash = sha256Hex(seatToken);
            const name = sanitizeName(body.name, isAgent ? `Agent ${seatIndex + 1}` : `船長 ${seatIndex + 1}`);

            db.prepare(
              `INSERT INTO seats (id, room_id, seat_index, name, is_agent, is_bot, token_hash, webhook_url, client_nonce, joined_at)
               VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
            ).run(playerId, roomId, seatIndex, name, isAgent ? 1 : 0, tokenHash, safeWebhook, clientNonce, nowIso);

            const nextVersion = roomRow.state_version + 1;
            state.lastEvent = {
              type: 'PLAYER_JOINED',
              playerId,
              name,
              isAgent,
              at: nowIso,
            };
            saveRoomState(roomId, state, nextVersion, nowIso);

            return {
              roomId,
              playerId,
              seatIndex,
              name,
              isAgent,
              seatToken,
              stateVersion: nextVersion,
            };
          });

          notifyRoomUpdate(roomId, result.stateVersion);
          sendJson(res, 201, result);
          return;
        }

        // POST /api/rooms/:id/add-bot
        if (method === 'POST' && subRoute === 'add-bot') {
          const token = extractBearerToken(req);
          if (!token) {
            throw new GameError(401, 'MISSING_TOKEN', '請在 Header 帶入已入座者的 Authorization: Bearer <seatToken>。');
          }
          const callerSeat = getSeatByTokenHash(db, roomId, sha256Hex(token));
          if (!callerSeat) {
            throw new GameError(401, 'INVALID_TOKEN', '無效的 seatToken，無法加入電腦 AI。');
          }
          const body = await readJsonBody(req);
          const nowIso = new Date().toISOString();

          const result = withTransaction(db, () => {
            const roomRow = getRoomRow(db, roomId);
            if (!roomRow) {
              throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
            }
            const state = JSON.parse(roomRow.state_json);
            if (state.status !== 'LOBBY') {
              throw new GameError(409, 'GAME_ALREADY_STARTED', '此房間已經開局，無法再加入機器人。');
            }
            const seats = listSeatRows(db, roomId);
            if (seats.length >= roomRow.max_players) {
              throw new GameError(409, 'ROOM_FULL', `房間已滿（上限 ${roomRow.max_players} 人）。`);
            }
            const seatIndex = seats.length;
            const playerId = `bot_${crypto.randomBytes(5).toString('hex')}`;
            const name = sanitizeName(body.name, pickBotName(seats));

            db.prepare(
              `INSERT INTO seats (id, room_id, seat_index, name, is_agent, is_bot, token_hash, webhook_url, client_nonce, joined_at)
               VALUES (?, ?, ?, ?, 1, 1, NULL, NULL, NULL, ?)`
            ).run(playerId, roomId, seatIndex, name, nowIso);

            const nextVersion = roomRow.state_version + 1;
            state.lastEvent = {
              type: 'BOT_JOINED',
              playerId,
              name,
              at: nowIso,
            };
            saveRoomState(roomId, state, nextVersion, nowIso);

            return {
              roomId,
              playerId,
              seatIndex,
              name,
              isBot: true,
              stateVersion: nextVersion,
            };
          });

          notifyRoomUpdate(roomId, result.stateVersion);
          sendJson(res, 201, result);
          return;
        }

        // POST /api/rooms/:id/start
        if (method === 'POST' && subRoute === 'start') {
          const token = extractBearerToken(req);
          if (!token) {
            throw new GameError(401, 'MISSING_TOKEN', '請在 Header 帶入已入座者的 Authorization: Bearer <seatToken>。');
          }
          const callerSeat = getSeatByTokenHash(db, roomId, sha256Hex(token));
          if (!callerSeat) {
            throw new GameError(401, 'INVALID_TOKEN', '無效的 seatToken，無法開始對局。');
          }
          const nowIso = new Date().toISOString();
          const result = withTransaction(db, () => {
            const roomRow = getRoomRow(db, roomId);
            if (!roomRow) {
              throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
            }
            const state = JSON.parse(roomRow.state_json);
            const seats = listSeatRows(db, roomId);
            startGame(state, seats, nowIso);
            const nextVersion = roomRow.state_version + 1;
            saveRoomState(roomId, state, nextVersion, nowIso);
            return { roomId, status: state.status, phase: state.phase, round: state.round, stateVersion: nextVersion, seats };
          });

          notifyRoomUpdate(roomId, result.stateVersion);
          dispatchWebhooks(result.seats, {
            event: 'GAME_STARTED',
            roomId,
            stateVersion: result.stateVersion,
            phase: result.phase,
            round: result.round,
          });
          scheduleBots(roomId);

          const latestRow = getRoomRow(db, roomId);
          const latestState = JSON.parse(latestRow.state_json);
          sendJson(res, 200, {
            roomId,
            status: latestState.status,
            phase: latestState.phase,
            round: latestState.round,
            stateVersion: latestRow.state_version,
          });
          return;
        }

        // GET /api/rooms/:id/state
        if (method === 'GET' && subRoute === 'state') {
          const roomRow = getRoomRow(db, roomId);
          if (!roomRow) {
            throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
          }
          const token = extractBearerToken(req);
          let callerSeatId = null;
          if (token) {
            const seat = getSeatByTokenHash(db, roomId, sha256Hex(token));
            if (seat) callerSeatId = seat.id;
          }
          const state = JSON.parse(roomRow.state_json);
          const seats = listSeatRows(db, roomId);
          const talks = listTalkRows(db, roomId);
          sendJson(res, 200, buildView(roomRow, state, seats, talks, callerSeatId));
          return;
        }

        // GET /api/rooms/:id/legal-moves
        if (method === 'GET' && subRoute === 'legal-moves') {
          const roomRow = getRoomRow(db, roomId);
          if (!roomRow) {
            throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
          }
          const token = extractBearerToken(req);
          if (!token) {
            throw new GameError(401, 'MISSING_TOKEN', '請在 Header 帶入 Authorization: Bearer <seatToken>。');
          }
          const seat = getSeatByTokenHash(db, roomId, sha256Hex(token));
          if (!seat) {
            throw new GameError(401, 'INVALID_TOKEN', '無效的 seatToken。');
          }
          const state = JSON.parse(roomRow.state_json);
          const seats = listSeatRows(db, roomId);
          sendJson(res, 200, {
            roomId,
            stateVersion: roomRow.state_version,
            phase: state.phase,
            round: state.round,
            isYourTurn: isPlayerTurn(state, seat.id),
            legalMoves: computeLegalMoves(state, seats, seat.id),
          });
          return;
        }

        // GET /api/rooms/:id/events?sinceStateVersion=N&waitSeconds=20
        if (method === 'GET' && subRoute === 'events') {
          const roomRow0 = getRoomRow(db, roomId);
          if (!roomRow0) {
            throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
          }
          const sinceVersion = Number(parsedUrl.searchParams.get('sinceStateVersion') ?? 0);
          const waitSeconds = Number(parsedUrl.searchParams.get('waitSeconds') ?? 20);

          if (roomRow0.state_version <= sinceVersion) {
            await waitForRoomUpdate(roomId, sinceVersion, waitSeconds);
          }

          const roomRow = getRoomRow(db, roomId);
          const token = extractBearerToken(req);
          let callerSeatId = null;
          if (token) {
            const seat = getSeatByTokenHash(db, roomId, sha256Hex(token));
            if (seat) callerSeatId = seat.id;
          }
          const state = JSON.parse(roomRow.state_json);
          const seats = listSeatRows(db, roomId);
          const talks = listTalkRows(db, roomId);
          sendJson(res, 200, {
            changed: roomRow.state_version > sinceVersion,
            ...buildView(roomRow, state, seats, talks, callerSeatId),
          });
          return;
        }

        // POST /api/rooms/:id/move
        if (method === 'POST' && subRoute === 'move') {
          const token = extractBearerToken(req);
          if (!token) {
            throw new GameError(401, 'MISSING_TOKEN', '請在 Header 帶入 Authorization: Bearer <seatToken>。');
          }
          const seat = getSeatByTokenHash(db, roomId, sha256Hex(token));
          if (!seat) {
            throw new GameError(401, 'INVALID_TOKEN', '無效的 seatToken。');
          }
          const body = await readJsonBody(req);
          const nowIso = new Date().toISOString();
          const idemKey = body.idempotencyKey ? String(body.idempotencyKey).slice(0, 120) : null;

          let txResult;
          try {
            txResult = withTransaction(db, () => {
              const roomRow = getRoomRow(db, roomId);
              if (!roomRow) {
                throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
              }

              // Check idempotency key first
              if (idemKey) {
                const existing = db
                  .prepare(
                    'SELECT response_json FROM idempotency_keys WHERE room_id = ? AND player_id = ? AND idem_key = ?'
                  )
                  .get(roomId, seat.id, idemKey);
                if (existing) {
                  return { cached: true, payload: JSON.parse(existing.response_json) };
                }
              }

              const expectedVersion = body.expectedStateVersion;
              if (
                expectedVersion !== undefined &&
                expectedVersion !== null &&
                Number(expectedVersion) !== roomRow.state_version
              ) {
                throw new GameError(
                  409,
                  'STATE_VERSION_CONFLICT',
                  `狀態已更新（你送出 ${expectedVersion}，目前為 ${roomRow.state_version}）。請依最新 legalMoves 重試。`
                );
              }

              const state = JSON.parse(roomRow.state_json);
              const seats = listSeatRows(db, roomId);
              const moveRes = applyMove(state, seats, seat.id, body.action, nowIso);

              // Optional statement stored as talk message
              const statement = sanitizeMessage(body.statement, 280);
              if (statement) {
                insertTalk(db, {
                  roomId,
                  round: state.round || 0,
                  phase: state.phase,
                  playerId: seat.id,
                  playerName: seat.name,
                  isAgent: Boolean(seat.is_agent),
                  isBot: false,
                  kind: 'TALK',
                  message: statement,
                  createdAt: nowIso,
                });
              }

              // Bulletin also appears in talk feed for human visibility
              if (moveRes.summary?.kind === 'BULLETIN_POSTED' && !moveRes.summary.skipped && moveRes.summary.text) {
                insertTalk(db, {
                  roomId,
                  round: moveRes.summary.round,
                  phase: 'BULLETIN',
                  playerId: seat.id,
                  playerName: seat.name,
                  isAgent: Boolean(seat.is_agent),
                  isBot: false,
                  kind: 'BULLETIN',
                  message: moveRes.summary.text,
                  createdAt: nowIso,
                });
              }

              const nextVersion = roomRow.state_version + 1;
              saveRoomState(roomId, state, nextVersion, nowIso);

              const updatedRoomRow = getRoomRow(db, roomId);
              const talks = listTalkRows(db, roomId);
              const view = buildView(updatedRoomRow, state, seats, talks, seat.id);
              const payload = {
                ok: true,
                summary: moveRes.summary,
                ...view,
              };

              if (idemKey) {
                db.prepare(
                  `INSERT INTO idempotency_keys (room_id, player_id, idem_key, response_json, created_at)
                   VALUES (?, ?, ?, ?, ?)`
                ).run(roomId, seat.id, idemKey, JSON.stringify(payload), nowIso);
              }

              return {
                cached: false,
                payload,
                nextVersion,
                phase: state.phase,
                status: state.status,
                round: state.round,
                seats,
              };
            });
          } catch (err) {
            if (err instanceof GameError && (err.status === 400 || err.status === 409 || err.status === 403)) {
              sendJson(res, err.status, buildSelfHealingError(db, roomId, seat.id, err));
              return;
            }
            throw err;
          }

          if (txResult.cached) {
            sendJson(res, 200, txResult.payload);
            return;
          }

          notifyRoomUpdate(roomId, txResult.nextVersion);
          dispatchWebhooks(txResult.seats, {
            event: 'STATE_UPDATED',
            roomId,
            stateVersion: txResult.nextVersion,
            phase: txResult.phase,
            status: txResult.status,
            round: txResult.round,
          });
          scheduleBots(roomId);

          // If bots ran synchronously (tests), return fresh view
          const latestRow = getRoomRow(db, roomId);
          const latestState = JSON.parse(latestRow.state_json);
          const latestSeats = listSeatRows(db, roomId);
          const latestTalks = listTalkRows(db, roomId);
          sendJson(res, 200, {
            ok: true,
            summary: txResult.payload.summary,
            ...buildView(latestRow, latestState, latestSeats, latestTalks, seat.id),
          });
          return;
        }

        // POST /api/rooms/:id/talk
        if (method === 'POST' && subRoute === 'talk') {
          const token = extractBearerToken(req);
          if (!token) {
            throw new GameError(401, 'MISSING_TOKEN', '請在 Header 帶入 Authorization: Bearer <seatToken>。');
          }
          const seat = getSeatByTokenHash(db, roomId, sha256Hex(token));
          if (!seat) {
            throw new GameError(401, 'INVALID_TOKEN', '無效的 seatToken。');
          }
          const body = await readJsonBody(req);
          const message = sanitizeMessage(body.message, 280);
          if (!message) {
            throw new GameError(400, 'EMPTY_MESSAGE', '訊息不能為空（上限 280 字）。');
          }
          const nowIso = new Date().toISOString();

          const result = withTransaction(db, () => {
            const roomRow = getRoomRow(db, roomId);
            if (!roomRow) {
              throw new GameError(404, 'ROOM_NOT_FOUND', `找不到房間 ${roomId}。`);
            }
            const state = JSON.parse(roomRow.state_json);
            const used = countTalkInPhase(db, roomId, state.round, state.phase, seat.id);
            if (used >= 2) {
              throw new GameError(429, 'TALK_RATE_LIMIT', '每個階段最多發言 2 則。');
            }
            const id = insertTalk(db, {
              roomId,
              round: state.round,
              phase: state.phase,
              playerId: seat.id,
              playerName: seat.name,
              isAgent: Boolean(seat.is_agent),
              isBot: false,
              kind: 'TALK',
              message,
              createdAt: nowIso,
            });
            const nextVersion = roomRow.state_version + 1;
            saveRoomState(roomId, state, nextVersion, nowIso);
            return {
              ok: true,
              id,
              message,
              untrustedPlayerDialogue: true,
              stateVersion: nextVersion,
            };
          });

          notifyRoomUpdate(roomId, result.stateVersion);
          sendJson(res, 201, result);
          return;
        }
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'NOT_FOUND', message: '找不到此 API 端點。' });
        return;
      }

      // Static frontend
      serveStatic(pathname, res);
    } catch (err) {
      if (err instanceof GameError) {
        sendJson(res, err.status, {
          error: err.code,
          message: err.message,
          ...err.extra,
        });
        return;
      }
      console.error('[server-error]', err);
      sendJson(res, 500, {
        error: 'INTERNAL_ERROR',
        message: '伺服器發生預期外錯誤。',
      });
    }
  });

  return { server, db, advanceBotsSync };
}

// Run standalone when invoked directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3456);
  const { server, db } = createManilaServer();

  server.listen(port, host, () => {
    console.log(`MANILA server listening on http://${host}:${port}`);
  });

  const shutdown = () => {
    console.log('Shutting down MANILA server...');
    server.close(() => {
      try {
        db.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
