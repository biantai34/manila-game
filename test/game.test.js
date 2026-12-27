import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { deriveRollDice, sha256Hex, validateWebhookUrl } from '../server/crypto.js';
import { createManilaServer } from '../server/index.js';

const TEST_PASSCODE = 'test-pass-1234';
let server;
let db;
let baseUrl;

before(async () => {
  const created = createManilaServer({
    dbPath: ':memory:',
    botDelayMs: 0,
    publicBaseUrl: 'https://manila.bt34.cc',
    hostPasscode: TEST_PASSCODE,
    generalRateLimit: 5000,
    authRateLimit: 500,
  });
  server = created.server;
  db = created.db;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
});

async function api(path, { method = 'GET', token = null, body = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== null) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, data: json };
}

describe('Classic MANILA server', () => {
  test('health, agent guide, iframe CSP header, and artwork assets', async () => {
    const h = await api('/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.data.ok, true);

    const idx = await api('/');
    assert.equal(idx.status, 200);
    assert.equal(idx.headers.get('content-security-policy'), 'frame-ancestors *');
    assert.equal(idx.headers.get('x-frame-options'), null);

    const g = await api('/agent-guide.md');
    assert.equal(g.status, 200);
    assert.match(g.data, /經典 MANILA/);
    assert.match(g.data, /boat:JADE:0/);
  });

  test('SSRF protection blocks localhost, RFC1918, and Oracle metadata IP', async () => {
    for (const url of [
      'http://127.0.0.1:8888/hook',
      'http://localhost:3456/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/hook',
      'http://192.168.1.10/hook',
    ]) {
      await assert.rejects(() => validateWebhookUrl(url));
    }
    const ok = await validateWebhookUrl('https://93.184.216.34/webhook');
    assert.equal(ok, 'https://93.184.216.34/webhook');
  });

  test('GET /api/rooms, public 1-click join, private inviteCode, host passcode, and authorized /add-bot + /start', async () => {
    const noPass = await api('/api/rooms', { method: 'POST', body: { name: 'x' } });
    assert.equal(noPass.status, 403);
    assert.equal(noPass.data.error, 'INVALID_HOST_PASSCODE');

    // Public room (default isPrivate: false) -> 1-click join WITHOUT inviteCode
    const pubRoom = await api('/api/rooms', {
      method: 'POST',
      body: { name: '公開桌', maxPlayers: 4, hostPasscode: TEST_PASSCODE },
    });
    assert.equal(pubRoom.status, 201);
    assert.equal(pubRoom.data.isPrivate, false);
    assert.equal(pubRoom.data.inviteCode, null);

    const pubJoin = await api(`/api/rooms/${pubRoom.data.roomId}/join`, {
      method: 'POST',
      body: { name: '好友A' },
    });
    assert.equal(pubJoin.status, 201);

    // Private room (isPrivate: true) -> requires 6-char inviteCode
    const created = await api('/api/rooms', {
      method: 'POST',
      body: { name: '私密桌', maxPlayers: 4, hostPasscode: TEST_PASSCODE, isPrivate: true },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.isPrivate, true);
    const { roomId, inviteCode } = created.data;
    assert.match(inviteCode, /^[A-Z0-9]{6}$/);

    // GET /api/rooms exposes safe public summaries, NEVER inviteCode
    const listRes = await api('/api/rooms');
    assert.equal(listRes.status, 200);
    const foundPriv = listRes.data.rooms.find((r) => r.roomId === roomId);
    const foundPub = listRes.data.rooms.find((r) => r.roomId === pubRoom.data.roomId);
    assert.ok(foundPub);
    assert.equal(foundPub.isPrivate, false);
    assert.equal(foundPub.playerCount, 1);
    assert.ok(foundPriv);
    assert.equal(foundPriv.isPrivate, true);
    assert.equal(foundPriv.inviteCode, undefined);

    const noCode = await api(`/api/rooms/${roomId}/join`, { method: 'POST', body: { name: '陌生人' } });
    assert.equal(noCode.status, 403);
    assert.equal(noCode.data.error, 'INVALID_INVITE_CODE');

    assert.equal((await api(`/api/rooms/${roomId}/add-bot`, { method: 'POST', body: {} })).status, 401);
    assert.equal((await api(`/api/rooms/${roomId}/start`, { method: 'POST', body: {} })).status, 401);

    const joined = await api(`/api/rooms/${roomId}/join`, {
      method: 'POST',
      body: { name: '好倫', inviteCode },
    });
    assert.equal(joined.status, 201);
    assert.equal(
      (await api(`/api/rooms/${roomId}/state`, { token: joined.data.seatToken })).data.privateState.inviteCode,
      inviteCode
    );
  });

  test('1 human + 3 bots play full Classic MANILA to completion with Commit-Reveal verification', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: { name: '經典測試', maxPlayers: 4, hostPasscode: TEST_PASSCODE },
    });
    const { roomId, inviteCode } = created.data;
    const human = (await api(`/api/rooms/${roomId}/join`, { method: 'POST', body: { name: '好倫', inviteCode } })).data;
    await api(`/api/rooms/${roomId}/add-bot`, { method: 'POST', token: human.seatToken, body: {} });
    await api(`/api/rooms/${roomId}/add-bot`, { method: 'POST', token: human.seatToken, body: {} });
    await api(`/api/rooms/${roomId}/add-bot`, { method: 'POST', token: human.seatToken, body: {} });

    const started = await api(`/api/rooms/${roomId}/start`, { method: 'POST', token: human.seatToken });
    assert.equal(started.status, 200);

    // Check starting cash = 30, 2 shares each
    const initView = await api(`/api/rooms/${roomId}/state`, { token: human.seatToken });
    const me0 = initView.data.publicState.players.find((p) => p.playerId === human.playerId);
    assert.equal(me0.cash, 30);
    const totalShares = Object.values(me0.shares).reduce((a, b) => a + b, 0);
    assert.equal(totalShares, 2);

    let steps = 0;
    while (steps < 400) {
      steps += 1;
      const view = await api(`/api/rooms/${roomId}/state`, { token: human.seatToken });
      if (view.data.status === 'FINISHED') break;

      assert.equal(view.data.isYourTurn, true, `Expected human turn at phase ${view.data.phase}`);
      const moves = view.data.legalMoves;
      let action;

      if (view.data.phase === 'AUCTION') {
        action = { type: 'BID', bid: 0 };
      } else if (view.data.phase === 'HARBOR_MASTER_SETUP') {
        action = {
          type: 'SETUP',
          buyStock: null,
          goods: ['JADE', 'SILK', 'NUTMEG'],
          positions: { JADE: 4, SILK: 3, NUTMEG: 2 },
        };
      } else if (view.data.phase.startsWith('PLACEMENT_')) {
        const placeMove = moves.find((m) => m.type === 'PLACE');
        if (placeMove && placeMove.slots.length > 0) {
          action = { type: 'PLACE', slotId: placeMove.slots[0].slotId };
        } else {
          action = { type: 'PASS' };
        }
      } else if (view.data.phase === 'PILOT_ACTION') {
        action = { type: 'PILOT', moves: [] };
      } else if (view.data.phase === 'PIRATE_ACTION') {
        action = { type: 'PIRATE', decision: 'PASS' };
      }

      const res = await api(`/api/rooms/${roomId}/move`, {
        method: 'POST',
        token: human.seatToken,
        body: { expectedStateVersion: view.data.stateVersion, action },
      });
      assert.equal(res.status, 200, `Move failed: ${JSON.stringify(res.data)}`);
    }

    const finalView = await api(`/api/rooms/${roomId}/state`, { token: human.seatToken });
    assert.equal(finalView.data.status, 'FINISHED');
    assert.ok(finalView.data.publicState.ledger.length >= 1);
    assert.ok(Object.values(finalView.data.publicState.marketPrices).some((p) => p >= 30));

    // Verify Commit-Reveal across EVERY completed round and all 3 rolls!
    for (const entry of finalView.data.publicState.ledger) {
      assert.equal(sha256Hex(entry.serverSeed), entry.rngCommitment);
      assert.equal(entry.rolls.length, 3);
      for (const r of entry.rolls) {
        const derived = deriveRollDice(entry.serverSeed, roomId, entry.round, entry.publicSalt, r.rollNumber);
        assert.deepEqual(derived, r.dice);
      }
    }

    assert.equal(finalView.data.publicState.standings.length, 4);
  });
});
