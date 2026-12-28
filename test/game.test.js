import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { deriveRollDice, sha256Hex, validateWebhookUrl } from '../server/crypto.js';
import {
  applyMove,
  buildView,
  computeLegalMoves,
  createInitialGameState,
  startGame,
} from '../server/game-engine.js';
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

    // Check starting cash = 30, 2 hidden shares each (privateState.myShares visible, others hidden)
    const initView = await api(`/api/rooms/${roomId}/state`, { token: human.seatToken });
    const me0 = initView.data.publicState.players.find((p) => p.playerId === human.playerId);
    assert.equal(me0.cash, 30);
    assert.equal(me0.shareCount, 2);
    assert.equal(me0.shares, null);
    const totalShares = Object.values(initView.data.privateState.myShares).reduce((a, b) => a + b, 0);
    assert.equal(totalShares, 2);

    let steps = 0;
    while (steps < 500) {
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
      } else if (view.data.phase === 'PIRATE_BOARDING') {
        action = { type: 'PIRATE_BOARD', decision: 'STAY' };
      } else if (view.data.phase === 'PILOT_ACTION') {
        action = { type: 'PILOT', moves: [] };
      } else if (view.data.phase === 'PIRATE_ACTION') {
        const pirateMove = moves.find((m) => m.type === 'PIRATE');
        const decisions = {};
        for (const t of pirateMove.targets) decisions[t.good] = 'HARBOR';
        action = { type: 'PIRATE', decisions };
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

  test('1 human + 2 bots (3-player) plays full game to completion with 4 placement rounds', async () => {
    const created = await api('/api/rooms', {
      method: 'POST',
      body: { name: '三人測試', maxPlayers: 3, hostPasscode: TEST_PASSCODE },
    });
    const { roomId, inviteCode } = created.data;
    const human = (await api(`/api/rooms/${roomId}/join`, { method: 'POST', body: { name: '玩家A', inviteCode } })).data;
    await api(`/api/rooms/${roomId}/add-bot`, { method: 'POST', token: human.seatToken, body: {} });
    await api(`/api/rooms/${roomId}/add-bot`, { method: 'POST', token: human.seatToken, body: {} });

    const started = await api(`/api/rooms/${roomId}/start`, { method: 'POST', token: human.seatToken });
    assert.equal(started.status, 200);

    let sawPlacement4 = false;
    let steps = 0;
    while (steps < 600) {
      steps += 1;
      const view = await api(`/api/rooms/${roomId}/state`, { token: human.seatToken });
      if (view.data.status === 'FINISHED') break;
      if (view.data.phase === 'PLACEMENT_4') sawPlacement4 = true;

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
        action = placeMove && placeMove.slots.length > 0 ? { type: 'PLACE', slotId: placeMove.slots[0].slotId } : { type: 'PASS' };
      } else if (view.data.phase === 'PIRATE_BOARDING') {
        action = { type: 'PIRATE_BOARD', decision: 'STAY' };
      } else if (view.data.phase === 'PILOT_ACTION') {
        action = { type: 'PILOT', moves: [] };
      } else if (view.data.phase === 'PIRATE_ACTION') {
        const pm = moves.find((m) => m.type === 'PIRATE');
        const decisions = {};
        for (const t of pm.targets) decisions[t.good] = 'HARBOR';
        action = { type: 'PIRATE', decisions };
      }

      const res = await api(`/api/rooms/${roomId}/move`, {
        method: 'POST',
        token: human.seatToken,
        body: { expectedStateVersion: view.data.stateVersion, action },
      });
      assert.equal(res.status, 200, `3p move failed: ${JSON.stringify(res.data)}`);
    }

    const finalView = await api(`/api/rooms/${roomId}/state`, { token: human.seatToken });
    assert.equal(finalView.data.status, 'FINISHED');
    assert.equal(sawPlacement4, true, '3-player game must reach PLACEMENT_4');
  });
});

describe('Official Manila rules engine unit tests', () => {
  const NOW = '2026-12-28T00:00:00.000Z';
  const makeSeats = (n) =>
    Array.from({ length: n }, (_, i) => ({
      id: `p${i + 1}`,
      seat_index: i,
      name: `P${i + 1}`,
      is_agent: 0,
      is_bot: 0,
    }));

  function setupRoundState(n = 3) {
    const seats = makeSeats(n);
    const state = createInitialGameState('test-room');
    startGame(state, seats, NOW);
    for (const s of seats) {
      applyMove(state, seats, s.id, { type: 'BID', bid: s.id === 'p1' ? 1 : 0 }, NOW);
    }
    applyMove(
      state,
      seats,
      'p1',
      {
        type: 'SETUP',
        buyStock: null,
        goods: ['JADE', 'SILK', 'NUTMEG'],
        positions: { JADE: 4, SILK: 3, NUTMEG: 2 },
      },
      NOW
    );
    return { state, seats };
  }

  test('12-card initial deck leaves at least 2 shares of every good in bank', () => {
    for (let trial = 0; trial < 30; trial++) {
      const seats = makeSeats(5);
      const state = createInitialGameState(`deck-${trial}`);
      startGame(state, seats, NOW);
      for (const gid of ['NUTMEG', 'SILK', 'GINSENG', 'JADE']) {
        assert.ok(state.bankShares[gid] >= 2, `Bank must keep >= 2 of ${gid}, got ${state.bankShares[gid]}`);
      }
    }
  });

  test('shares and boughtStock are hidden from other players during active play', () => {
    const { state, seats } = setupRoundState(3);
    state.currentRound.boughtStock = { good: 'JADE', price: 5 };
    const fakeRoom = { id: 'test-room', name: 'R', max_players: 3, turn_timeout_sec: 60, state_version: 1 };
    const viewP2 = buildView(fakeRoom, state, seats, [], 'p2');
    for (const p of viewP2.publicState.players) {
      assert.equal(p.shares, null);
      assert.equal(p.shareCount, 2);
    }
    assert.equal(viewP2.publicState.currentRound.boughtStock.good, undefined);
    assert.equal(viewP2.publicState.currentRound.boughtStock.bought, true);
    assert.equal(viewP2.privateState.myBoughtStock, null);
    assert.equal(
      Object.values(viewP2.privateState.myShares).reduce((a, b) => a + b, 0),
      2
    );
  });

  test('3-player game runs 2 placement cycles before Roll 1, then 4 cycles total', () => {
    const { state, seats } = setupRoundState(3);
    assert.equal(state.phase, 'PLACEMENT_1');
    assert.equal(state.currentRound.rolls.length, 0);

    // Cycle 1: all 3 place
    applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'boat:JADE:0' }, NOW);
    applyMove(state, seats, 'p2', { type: 'PLACE', slotId: 'boat:SILK:0' }, NOW);
    applyMove(state, seats, 'p3', { type: 'PLACE', slotId: 'boat:NUTMEG:0' }, NOW);

    // Still 0 rolls before PLACEMENT_2!
    assert.equal(state.phase, 'PLACEMENT_2');
    assert.equal(state.currentRound.rolls.length, 0);

    // Cycle 2: all 3 place
    applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'harbor:A' }, NOW);
    applyMove(state, seats, 'p2', { type: 'PLACE', slotId: 'harbor:B' }, NOW);
    applyMove(state, seats, 'p3', { type: 'PLACE', slotId: 'harbor:C' }, NOW);

    // Roll 1 happened, now PLACEMENT_3
    assert.equal(state.phase, 'PLACEMENT_3');
    assert.equal(state.currentRound.rolls.length, 1);
  });

  test('slot ordering (boats & pirates), arrived lock, and permanent round PASS', () => {
    const { state, seats } = setupRoundState(4);

    // Skipping cheapest boat seat is rejected
    assert.throws(
      () => applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'boat:JADE:1' }, NOW),
      (err) => err.code === 'INVALID_SLOT_ORDER'
    );
    // Pirate crew before captain is rejected
    assert.throws(
      () => applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'pirate:1' }, NOW),
      (err) => err.code === 'INVALID_SLOT_ORDER'
    );

    // Arrived boat cannot accept new meeples
    state.currentRound.positions.JADE = 14;
    assert.throws(
      () => applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'boat:JADE:0' }, NOW),
      (err) => err.code === 'BOAT_ALREADY_ARRIVED'
    );

    // p1 passes in cycle 1 -> must be excluded from cycle 2
    applyMove(state, seats, 'p1', { type: 'PASS' }, NOW);
    applyMove(state, seats, 'p2', { type: 'PLACE', slotId: 'harbor:A' }, NOW);
    applyMove(state, seats, 'p3', { type: 'PLACE', slotId: 'harbor:B' }, NOW);
    applyMove(state, seats, 'p4', { type: 'PLACE', slotId: 'harbor:C' }, NOW);

    assert.equal(state.phase, 'PLACEMENT_2');
    assert.equal(state.currentRound.activePlayerId, 'p2');
    assert.ok(!state.currentRound.turnQueue.includes('p1'));
  });

  test('mortgage/redeem limits, anytime availability, and blind passenger free boarding', () => {
    const { state, seats } = setupRoundState(3);
    const p2 = state.players.p2;
    // p2 can mortgage even when it is p1's turn!
    assert.equal(state.currentRound.activePlayerId, 'p1');
    applyMove(state, seats, 'p2', { type: 'TAKE_LOAN' }, NOW);
    assert.equal(p2.cash, 42);
    assert.equal(p2.loans, 1);

    // Mortgage 2nd share -> 0 unmortgaged left -> 3rd attempt fails
    applyMove(state, seats, 'p2', { type: 'TAKE_LOAN' }, NOW);
    assert.equal(p2.loans, 2);
    assert.throws(
      () => applyMove(state, seats, 'p2', { type: 'TAKE_LOAN' }, NOW),
      (err) => err.code === 'NO_UNMORTGAGED_SHARE'
    );

    // Redeem 1 share (-15) -> can mortgage again
    applyMove(state, seats, 'p2', { type: 'REDEEM_LOAN' }, NOW);
    assert.equal(p2.loans, 1);
    assert.equal(p2.cash, 39);

    // Blind passenger: p1 has 0 cash and all shares mortgaged -> free boat boarding only (no shore/insurance slots)
    const p1 = state.players.p1;
    applyMove(state, seats, 'p1', { type: 'TAKE_LOAN' }, NOW);
    applyMove(state, seats, 'p1', { type: 'TAKE_LOAN' }, NOW);
    p1.cash = 0;

    const p1PlaceSlots = computeLegalMoves(state, seats, 'p1').find((m) => m.type === 'PLACE').slots;
    assert.ok(p1PlaceSlots.length > 0);
    assert.ok(p1PlaceSlots.every((s) => s.kind === 'BOAT' && s.blindPassenger === true));
    assert.ok(!p1PlaceSlots.some((s) => s.slotId === 'insurance:0'));

    // Cannot take paid shore slot or cost-0 insurance slot as blind passenger
    assert.throws(
      () => applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'harbor:A' }, NOW),
      (err) => err.code === 'INSUFFICIENT_CASH'
    );
    assert.throws(
      () => applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'insurance:0' }, NOW),
      (err) => err.code === 'INSUFFICIENT_CASH'
    );
    // Can board boat:JADE:0 for free!
    applyMove(state, seats, 'p1', { type: 'PLACE', slotId: 'boat:JADE:0' }, NOW);
    assert.equal(p1.cash, 0);
    assert.equal(state.currentRound.slots['boat:JADE:0'], 'p1');

    // Normal insurance placement still works for non-blind player p2 (+10 bonus immediately)
    assert.equal(state.currentRound.activePlayerId, 'p2');
    const p2PlaceSlots = computeLegalMoves(state, seats, 'p2').find((m) => m.type === 'PLACE').slots;
    assert.ok(p2PlaceSlots.some((s) => s.slotId === 'insurance:0'));
    applyMove(state, seats, 'p2', { type: 'PLACE', slotId: 'insurance:0' }, NOW);
    assert.equal(state.currentRound.slots['insurance:0'], 'p2');
    assert.equal(p2.cash, 49);
  });

  test('pilot order is small -> big, cannot move arrived boats, pushing to 14 locks boat', () => {
    const { state, seats } = setupRoundState(4);
    const cr = state.currentRound;
    cr.slots['pilot:small'] = 'p1';
    cr.slots['pilot:big'] = 'p2';
    cr.positions = { JADE: 13, SILK: 14, NUTMEG: 5 };
    cr.placementCycle = 3;
    cr.turnQueue = ['p4'];
    cr.activePlayerId = 'p4';

    // End cycle 3 -> enters PILOT_ACTION with small pilot (p1) first
    applyMove(state, seats, 'p4', { type: 'PASS' }, NOW);
    assert.equal(state.phase, 'PILOT_ACTION');
    assert.equal(cr.pilotQueue[0], 'pilot:small');
    assert.equal(cr.activePlayerId, 'p1');

    // Cannot move already-arrived SILK
    assert.throws(
      () => applyMove(state, seats, 'p1', { type: 'PILOT', moves: [{ good: 'SILK', delta: -1 }] }, NOW),
      (err) => err.code === 'BOAT_ALREADY_ARRIVED'
    );

    // Small pilot pushes JADE from 13 -> 14 (immediately arrives & locks!)
    applyMove(state, seats, 'p1', { type: 'PILOT', moves: [{ good: 'JADE', delta: 1 }] }, NOW);
    assert.equal(cr.positions.JADE, 14);
    assert.equal(state.phase, 'PILOT_ACTION');
    assert.equal(cr.pilotQueue[0], 'pilot:big');
    assert.equal(cr.activePlayerId, 'p2');

    // Big pilot CANNOT pull JADE back from 14!
    assert.throws(
      () => applyMove(state, seats, 'p2', { type: 'PILOT', moves: [{ good: 'JADE', delta: -2 }] }, NOW),
      (err) => err.code === 'BOAT_ALREADY_ARRIVED'
    );
  });

  test('pirate roll 2 boarding promotes crew to captain; roll 3 no-pirate=harbor; with-pirate plunders all 13-boats', () => {
    const { state, seats } = setupRoundState(4);
    const cr = state.currentRound;
    // Simulate Roll 2 boarding phase directly
    cr.slots['pirate:0'] = 'p1';
    cr.slots['pirate:1'] = 'p2';
    cr.positions = { JADE: 13, SILK: 10, NUTMEG: 8 };
    cr.boardingTargets = ['JADE'];
    cr.pirateBoardingQueue = ['pirate:0', 'pirate:1'];
    cr.nextPlacementCycleAfterBoarding = 3;
    state.phase = 'PIRATE_BOARDING';
    cr.activePlayerId = 'p1';

    // Captain p1 boards JADE for free -> crew p2 promoted to pirate:0!
    applyMove(state, seats, 'p1', { type: 'PIRATE_BOARD', decision: 'BOARD', good: 'JADE' }, NOW);
    assert.equal(cr.slots['boat:JADE:0'], 'p1');
    assert.equal(cr.slots['pirate:0'], 'p2');
    assert.equal(cr.slots['pirate:1'], undefined);
    assert.equal(cr.activePlayerId, 'p2');

    // p2 stays on pirate ship -> moves to PLACEMENT_3
    applyMove(state, seats, 'p2', { type: 'PIRATE_BOARD', decision: 'STAY' }, NOW);
    assert.equal(state.phase, 'PLACEMENT_3');

    // Now test Roll 3 plunder of TWO boats on 13: JADE & SILK
    cr.positions = { JADE: 13, SILK: 13, NUTMEG: 5 };
    cr.pirateTargets = ['JADE', 'SILK'];
    cr.hijackedGoods = ['JADE', 'SILK'];
    state.phase = 'PIRATE_ACTION';
    cr.activePlayerId = 'p2';
    const p2CashBefore = state.players.p2.cash;
    const p1CashBefore = state.players.p1.cash;

    // PASS is rejected
    assert.throws(
      () => applyMove(state, seats, 'p2', { type: 'PIRATE', decision: 'PASS' }, NOW),
      (err) => err.code === 'INVALID_DECISION'
    );

    // Captain sends JADE to HARBOR (price rises) and SILK to SHIPYARD (price stays 0); p2 gets 36 + 30 = 66!
    applyMove(state, seats, 'p2', { type: 'PIRATE', decisions: { JADE: 'HARBOR', SILK: 'SHIPYARD' } }, NOW);
    assert.equal(state.players.p2.cash, p2CashBefore + 66);
    assert.equal(state.players.p1.cash, p1CashBefore); // crew kicked off
    assert.equal(state.marketPrices.JADE, 5);
    assert.equal(state.marketPrices.SILK, 0);
  });

  test('insurance pays full shipyard liability (6/14/29) regardless of occupancy and auto-mortgages if short', () => {
    const { state, seats } = setupRoundState(4);
    const cr = state.currentRound;
    // p1 is insurer with 10 cash + 2 unmortgaged shares (can borrow 24 -> 34 total)
    cr.slots['insurance:0'] = 'p1';
    state.players.p1.cash = 10;
    // All 3 boats sink (pos < 14), NO ONE stands on shipyard A/B/C -> liability still 6+8+15 = 29!
    cr.positions = { JADE: 1, SILK: 1, NUTMEG: 1 };
    // Trigger roll 3 via empty pilot action so all 3 boats stay < 14 (1 + max 6 = 7 < 14)
    cr.slots['pilot:small'] = 'p2';
    cr.pilotQueue = ['pilot:small'];
    state.phase = 'PILOT_ACTION';
    cr.activePlayerId = 'p2';

    applyMove(state, seats, 'p2', { type: 'PILOT', moves: [] }, NOW);
    const entry = state.ledger[state.ledger.length - 1];
    assert.equal(entry.sunkGoods.length, 3);
    assert.equal(entry.insuranceLiability, 29);
    assert.equal(entry.insurancePaid, 29);
    // Started with 10, needed 29 -> had to auto-mortgage 2 shares (+24 = 34), paid 29 -> 5 cash left!
    assert.equal(entry.insuranceAutoMortgaged, 2);
    assert.equal(state.players.p1.loans, 2);
    assert.equal(state.players.p1.cash, 5);
  });

  test('roll 3 landing on 13 with NO pirates enters harbor normally', () => {
    const { state, seats } = setupRoundState(4);
    const cr = state.currentRound;
    // Find roll 3 dice for JADE so we can place JADE at 13 - dice[0]
    const roll3Dice = deriveRollDice(cr.serverSeed, state.roomId, cr.round, cr.publicSalt, 3);
    cr.positions = { JADE: 13 - roll3Dice[0], SILK: 1, NUTMEG: 1 };
    cr.slots['boat:JADE:0'] = 'p1';
    cr.slots['pilot:small'] = 'p2';
    cr.pilotQueue = ['pilot:small'];
    state.phase = 'PILOT_ACTION';
    cr.activePlayerId = 'p2';
    const p1Before = state.players.p1.cash;

    applyMove(state, seats, 'p2', { type: 'PILOT', moves: [] }, NOW);
    const entry = state.ledger[state.ledger.length - 1];
    assert.ok(entry.arrivedGoods.includes('JADE'), '13 with no pirates must count as arrived');
    assert.equal(state.marketPrices.JADE, 5);
    assert.equal(state.players.p1.cash, p1Before + 36);
  });

  test('sealed-bid auction: all-zero bids retains previous Harbor Master for free (round 1 uses firstSeat)', () => {
    const seats = makeSeats(3);
    const state = createInitialGameState('auction-zero');
    startGame(state, seats, NOW);

    // Round 1: all bid 0 -> firstSeat (p1) wins for free
    for (const s of seats) applyMove(state, seats, s.id, { type: 'BID', bid: 0 }, NOW);
    assert.equal(state.currentRound.harborMasterId, 'p1');
    assert.equal(state.currentRound.winningBid, 0);

    // Simulate entering Round 2 where p3 was previous Harbor Master and firstPlayerSeat rotated to p2 (seat 1)
    state.lastHarborMasterId = 'p3';
    state.firstPlayerSeat = 1;
    state.phase = 'AUCTION';
    state.currentRound.bids = {};
    state.currentRound.firstPlayerSeat = 1;
    state.currentRound.harborMasterId = null;

    for (const s of seats) applyMove(state, seats, s.id, { type: 'BID', bid: 0 }, NOW);
    assert.equal(state.currentRound.harborMasterId, 'p3');
    assert.equal(state.currentRound.winningBid, 0);
  });
});
