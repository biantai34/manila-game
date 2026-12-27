import crypto from 'node:crypto';
import { deriveRollDice, generateRoundRng } from './crypto.js';

export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 5;
export const STARTING_CASH = 30;
export const LOAN_CASH = 12;
export const LOAN_PENALTY = 15;
export const HARBOR_LINE = 14;
export const PRICE_TRACK = Object.freeze([0, 5, 10, 20, 30]);

export const GOODS = Object.freeze({
  NUTMEG: { id: 'NUTMEG', name: '肉豆蔻', color: '#8B5A2B', seats: [2, 3, 4], cargo: 24 },
  SILK: { id: 'SILK', name: '絲綢', color: '#1D4E89', seats: [3, 4, 5], cargo: 30 },
  GINSENG: { id: 'GINSENG', name: '人參', color: '#C9971A', seats: [1, 2, 3], cargo: 18 },
  JADE: { id: 'JADE', name: '翡翠', color: '#1F7A5A', seats: [3, 4, 5, 5], cargo: 36 },
});
export const GOOD_IDS = Object.keys(GOODS);

export const HARBOR_SLOTS = Object.freeze({
  'harbor:A': { id: 'harbor:A', label: '港口 A', cost: 4, payout: 6, minBoats: 1 },
  'harbor:B': { id: 'harbor:B', label: '港口 B', cost: 3, payout: 8, minBoats: 2 },
  'harbor:C': { id: 'harbor:C', label: '港口 C', cost: 2, payout: 15, minBoats: 3 },
});

export const SHIPYARD_SLOTS = Object.freeze({
  'shipyard:A': { id: 'shipyard:A', label: '修船廠 A', cost: 4, payout: 6, minBoats: 1 },
  'shipyard:B': { id: 'shipyard:B', label: '修船廠 B', cost: 3, payout: 8, minBoats: 2 },
  'shipyard:C': { id: 'shipyard:C', label: '修船廠 C', cost: 2, payout: 15, minBoats: 3 },
});

export const SHORE_SLOTS = Object.freeze({
  'pirate:0': { id: 'pirate:0', label: '海盜船長', cost: 5, kind: 'PIRATE' },
  'pirate:1': { id: 'pirate:1', label: '海盜船員', cost: 5, kind: 'PIRATE' },
  'pilot:small': { id: 'pilot:small', label: '小領航員 ±1', cost: 2, kind: 'PILOT', maxSteps: 1 },
  'pilot:big': { id: 'pilot:big', label: '大領航員 ±2', cost: 5, kind: 'PILOT', maxSteps: 2 },
  'insurance:0': { id: 'insurance:0', label: '保險代理', cost: 0, kind: 'INSURANCE', bonus: 10 },
});

export const PLAYER_COLORS = Object.freeze([
  { id: 'crimson', hex: '#C0392B', name: '朱紅' },
  { id: 'cobalt', hex: '#2563EB', name: '寶藍' },
  { id: 'gold', hex: '#D97706', name: '琥珀' },
  { id: 'emerald', hex: '#059669', name: '翠綠' },
  { id: 'plum', hex: '#7C3AED', name: '紫晶' },
]);

export class GameError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function meeplesPerPlayer(playerCount) {
  return playerCount <= 3 ? 4 : 3;
}

export function nextMarketPrice(current) {
  const idx = PRICE_TRACK.indexOf(current);
  if (idx === -1) return PRICE_TRACK[0];
  return PRICE_TRACK[Math.min(PRICE_TRACK.length - 1, idx + 1)];
}

export function createInitialGameState(roomId) {
  return {
    roomId,
    status: 'LOBBY',
    phase: 'LOBBY',
    round: 0,
    firstPlayerSeat: 0,
    marketPrices: { NUTMEG: 0, SILK: 0, GINSENG: 0, JADE: 0 },
    bankShares: { NUTMEG: 5, SILK: 5, GINSENG: 5, JADE: 5 },
    players: {}, // playerId -> { cash, color, shares: {...}, loans, meeplesLeft }
    currentRound: null,
    ledger: [],
    standings: null,
    lastEvent: null,
  };
}

function buildInitialShareDeck() {
  const deck = [];
  for (const gid of GOOD_IDS) {
    for (let i = 0; i < 5; i++) deck.push(gid);
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function startAuctionRound(state, seats, nowIso) {
  const nextRound = state.round + 1;
  const rng = generateRoundRng(state.roomId, nextRound);
  const firstSeat = state.firstPlayerSeat % seats.length;
  const mpp = meeplesPerPlayer(seats.length);

  for (const s of seats) {
    if (state.players[s.id]) {
      state.players[s.id].meeplesLeft = mpp;
    }
  }

  state.round = nextRound;
  state.status = 'IN_PROGRESS';
  state.phase = 'AUCTION';
  state.currentRound = {
    round: nextRound,
    firstPlayerSeat: firstSeat,
    rngCommitment: rng.rngCommitment,
    serverSeed: rng.serverSeed, // PRIVATE until settlement
    publicSalt: rng.publicSalt, // PRIVATE until settlement
    bids: {}, // playerId -> { bid, at } PRIVATE until auction resolves
    revealedBids: null,
    harborMasterId: null,
    winningBid: 0,
    boughtStock: null,
    goods: [], // 3 chosen good IDs for lanes 0, 1, 2
    positions: {}, // good -> 0..14+
    startPositions: {},
    slots: {}, // slotId -> playerId
    placementCycle: 0, // 1, 2, 3
    turnQueue: [], // playerIds remaining in current placement cycle
    activePlayerId: null,
    rolls: [], // [{ rollNumber, dice: [d0,d1,d2], before, after, at }]
    pilotQueue: [], // ['pilot:big', 'pilot:small'] remaining
    pirateTargets: [], // goods that landed on exact 13 after Roll 2 or Roll 3
    pirateDecision: null,
    hijackedGood: null,
    startedAt: nowIso,
  };
  state.lastEvent = {
    type: 'ROUND_STARTED',
    round: nextRound,
    rngCommitment: rng.rngCommitment,
    at: nowIso,
  };
  return state;
}

export function startGame(state, seats, nowIso) {
  if (state.status !== 'LOBBY') {
    throw new GameError(409, 'GAME_ALREADY_STARTED', '遊戲已經開始，無法重複開局。');
  }
  if (seats.length < MIN_PLAYERS) {
    throw new GameError(
      400,
      'NOT_ENOUGH_PLAYERS',
      `至少需要 ${MIN_PLAYERS} 位玩家才能開局（目前 ${seats.length} 位）。`
    );
  }
  const deck = buildInitialShareDeck();
  state.marketPrices = { NUTMEG: 0, SILK: 0, GINSENG: 0, JADE: 0 };
  state.bankShares = { NUTMEG: 5, SILK: 5, GINSENG: 5, JADE: 5 };
  state.players = {};

  for (let i = 0; i < seats.length; i++) {
    const s = seats[i];
    const shares = { NUTMEG: 0, SILK: 0, GINSENG: 0, JADE: 0 };
    for (let k = 0; k < 2; k++) {
      const card = deck.pop();
      shares[card] += 1;
      state.bankShares[card] -= 1;
    }
    state.players[s.id] = {
      cash: STARTING_CASH,
      color: PLAYER_COLORS[i % PLAYER_COLORS.length].hex,
      colorName: PLAYER_COLORS[i % PLAYER_COLORS.length].name,
      shares,
      loans: 0,
      meeplesLeft: meeplesPerPlayer(seats.length),
    };
  }

  state.firstPlayerSeat = 0;
  state.round = 0;
  state.ledger = [];
  state.standings = null;
  return startAuctionRound(state, seats, nowIso);
}

export function getSlotInfo(state, slotId) {
  const cr = state.currentRound;
  if (!cr) return null;
  if (HARBOR_SLOTS[slotId]) return { ...HARBOR_SLOTS[slotId], kind: 'HARBOR' };
  if (SHIPYARD_SLOTS[slotId]) return { ...SHIPYARD_SLOTS[slotId], kind: 'SHIPYARD' };
  if (SHORE_SLOTS[slotId]) return { ...SHORE_SLOTS[slotId] };
  const m = String(slotId).match(/^boat:([A-Z]+):(\d+)$/);
  if (m) {
    const [, good, seatStr] = m;
    const seatIdx = Number(seatStr);
    if (cr.goods.includes(good) && GOODS[good] && seatIdx >= 0 && seatIdx < GOODS[good].seats.length) {
      return {
        id: slotId,
        label: `${GOODS[good].name} 船位 ${seatIdx + 1}`,
        cost: GOODS[good].seats[seatIdx],
        kind: 'BOAT',
        good,
        seatIndex: seatIdx,
      };
    }
  }
  return null;
}

export function listOpenSlotsForPlayer(state, playerId) {
  const cr = state.currentRound;
  const p = state.players[playerId];
  if (!cr || !p || p.meeplesLeft <= 0) return [];

  const allIds = [];
  for (const good of cr.goods) {
    const g = GOODS[good];
    for (let i = 0; i < g.seats.length; i++) {
      allIds.push(`boat:${good}:${i}`);
    }
  }
  allIds.push(...Object.keys(HARBOR_SLOTS));
  allIds.push(...Object.keys(SHIPYARD_SLOTS));
  allIds.push(...Object.keys(SHORE_SLOTS));

  const open = [];
  for (const slotId of allIds) {
    if (cr.slots[slotId]) continue;
    const info = getSlotInfo(state, slotId);
    if (!info) continue;
    if (info.cost <= p.cash) {
      open.push(info);
    }
  }
  return open;
}

function buildClockwiseOrderFrom(seats, startPlayerId) {
  const idx = seats.findIndex((s) => s.id === startPlayerId);
  const start = idx >= 0 ? idx : 0;
  const out = [];
  for (let i = 0; i < seats.length; i++) {
    out.push(seats[(start + i) % seats.length].id);
  }
  return out;
}

function computeStandings(state, seats) {
  const rows = seats.map((s) => {
    const p = state.players[s.id];
    const stockValue = GOOD_IDS.reduce((sum, gid) => sum + (p.shares[gid] || 0) * state.marketPrices[gid], 0);
    const loanDebt = (p.loans || 0) * LOAN_PENALTY;
    const netWorth = p.cash + stockValue - loanDebt;
    return {
      playerId: s.id,
      seatIndex: s.seat_index,
      name: s.name,
      color: p.color,
      colorName: p.colorName,
      isAgent: Boolean(s.is_agent),
      isBot: Boolean(s.is_bot),
      cash: p.cash,
      stockValue,
      loans: p.loans,
      loanDebt,
      shares: { ...p.shares },
      netWorth,
    };
  });

  rows.sort((a, b) => {
    if (b.netWorth !== a.netWorth) return b.netWorth - a.netWorth;
    if (b.cash !== a.cash) return b.cash - a.cash;
    return a.seatIndex - b.seatIndex;
  });

  return rows.map((row, idx) => ({ rank: idx + 1, ...row }));
}

function resolveAuction(state, seats, nowIso) {
  const cr = state.currentRound;
  const n = seats.length;
  const firstSeat = cr.firstPlayerSeat % n;
  let winner = seats[firstSeat];
  let bestBid = -1;
  let bestDist = Infinity;

  for (const s of seats) {
    const bidVal = cr.bids[s.id]?.bid ?? 0;
    const dist = (s.seat_index - firstSeat + n) % n;
    if (bidVal > bestBid || (bidVal === bestBid && dist < bestDist)) {
      bestBid = bidVal;
      bestDist = dist;
      winner = s;
    }
  }

  const winningBid = Math.max(0, bestBid);
  cr.harborMasterId = winner.id;
  cr.winningBid = winningBid;
  cr.revealedBids = seats.map((s) => ({
    playerId: s.id,
    name: s.name,
    bid: cr.bids[s.id]?.bid ?? 0,
    won: s.id === winner.id,
  }));
  state.players[winner.id].cash -= winningBid;

  state.phase = 'HARBOR_MASTER_SETUP';
  cr.activePlayerId = winner.id;
  state.lastEvent = {
    type: 'AUCTION_SETTLED',
    round: cr.round,
    harborMasterId: winner.id,
    harborMasterName: winner.name,
    winningBid,
    at: nowIso,
  };
}

function executeRoll(state, rollNumber, nowIso) {
  const cr = state.currentRound;
  const dice = deriveRollDice(cr.serverSeed, state.roomId, cr.round, cr.publicSalt, rollNumber);
  const before = { ...cr.positions };
  const after = {};
  const newlyAt13 = [];

  for (let i = 0; i < cr.goods.length; i++) {
    const good = cr.goods[i];
    const nextPos = cr.positions[good] + dice[i];
    cr.positions[good] = nextPos;
    after[good] = nextPos;
    if (rollNumber >= 2 && nextPos === 13 && !cr.pirateTargets.includes(good)) {
      newlyAt13.push(good);
      cr.pirateTargets.push(good);
    }
  }

  cr.rolls.push({ rollNumber, dice, before, after, newlyAt13, at: nowIso });
  state.lastEvent = {
    type: 'DICE_ROLLED',
    round: cr.round,
    rollNumber,
    dice,
    goods: [...cr.goods],
    at: nowIso,
  };
}

function startPlacementCycle(state, seats, cycle) {
  const cr = state.currentRound;
  cr.placementCycle = cycle;
  const ordered = buildClockwiseOrderFrom(seats, cr.harborMasterId).filter(
    (pid) => state.players[pid].meeplesLeft > 0
  );
  cr.turnQueue = ordered;
  if (ordered.length === 0) {
    return false;
  }
  state.phase = `PLACEMENT_${cycle}`;
  cr.activePlayerId = ordered[0];
  return true;
}

function advanceAfterPlacementCycle(state, seats, nowIso) {
  const cr = state.currentRound;
  if (cr.placementCycle === 1) {
    executeRoll(state, 1, nowIso);
    if (!startPlacementCycle(state, seats, 2)) {
      executeRoll(state, 2, nowIso);
      return startPilotOrRoll3(state, seats, nowIso);
    }
    return;
  }
  if (cr.placementCycle === 2) {
    executeRoll(state, 2, nowIso);
    if (!startPlacementCycle(state, seats, 3)) {
      return startPilotOrRoll3(state, seats, nowIso);
    }
    return;
  }
  if (cr.placementCycle === 3) {
    return startPilotOrRoll3(state, seats, nowIso);
  }
}

function startPilotOrRoll3(state, seats, nowIso) {
  const cr = state.currentRound;
  const pilotQueue = [];
  if (cr.slots['pilot:big']) pilotQueue.push('pilot:big');
  if (cr.slots['pilot:small']) pilotQueue.push('pilot:small');

  if (pilotQueue.length > 0) {
    cr.pilotQueue = pilotQueue;
    state.phase = 'PILOT_ACTION';
    cr.activePlayerId = cr.slots[pilotQueue[0]];
    state.lastEvent = {
      type: 'PILOT_TURN',
      round: cr.round,
      slotId: pilotQueue[0],
      playerId: cr.activePlayerId,
      at: nowIso,
    };
    return;
  }

  executeRoll(state, 3, nowIso);
  return startPirateOrSettle(state, seats, nowIso);
}

function startPirateOrSettle(state, seats, nowIso) {
  const cr = state.currentRound;
  const captainId = cr.slots['pirate:0'] || cr.slots['pirate:1'] || null;
  const validTargets = cr.pirateTargets.filter((g) => cr.positions[g] === 13);
  cr.pirateTargets = validTargets;

  if (captainId && validTargets.length > 0) {
    state.phase = 'PIRATE_ACTION';
    cr.activePlayerId = captainId;
    state.lastEvent = {
      type: 'PIRATE_TURN',
      round: cr.round,
      captainId,
      targets: validTargets,
      at: nowIso,
    };
    return;
  }

  return settleRound(state, seats, nowIso);
}

function settleRound(state, seats, nowIso) {
  const cr = state.currentRound;
  const payouts = {}; // playerId -> { delta, reasons: [] }
  const addPay = (pid, amount, reason) => {
    if (!pid || amount === 0) return;
    if (!payouts[pid]) payouts[pid] = { delta: 0, reasons: [] };
    payouts[pid].delta += amount;
    payouts[pid].reasons.push({ amount, reason });
  };

  const arrivedGoods = [];
  const sunkGoods = [];
  const priceChanges = {};

  for (const good of cr.goods) {
    const pos = cr.positions[good];
    if (pos >= HARBOR_LINE) {
      arrivedGoods.push(good);
      const before = state.marketPrices[good];
      const after = nextMarketPrice(before);
      state.marketPrices[good] = after;
      priceChanges[good] = { before, after };

      // Split cargo payout among crew (or pirates if hijacked)
      if (cr.hijackedGood === good) {
        const pirates = [cr.slots['pirate:0'], cr.slots['pirate:1']].filter(Boolean);
        if (pirates.length > 0) {
          const share = Math.floor(GOODS[good].cargo / pirates.length);
          for (const pid of pirates) addPay(pid, share, `劫船分贓 ${GOODS[good].name}`);
        }
      } else {
        const crew = [];
        for (let i = 0; i < GOODS[good].seats.length; i++) {
          const pid = cr.slots[`boat:${good}:${i}`];
          if (pid) crew.push(pid);
        }
        if (crew.length > 0) {
          const share = Math.floor(GOODS[good].cargo / crew.length);
          for (const pid of crew) addPay(pid, share, `${GOODS[good].name} 進港分紅`);
        }
      }
    } else {
      sunkGoods.push(good);
      if (cr.hijackedGood === good) {
        const pirates = [cr.slots['pirate:0'], cr.slots['pirate:1']].filter(Boolean);
        if (pirates.length > 0) {
          const share = Math.floor(GOODS[good].cargo / pirates.length);
          for (const pid of pirates) addPay(pid, share, `劫船奪貨 ${GOODS[good].name}`);
        }
      }
    }
  }

  // Harbor A/B/C
  for (const [slotId, def] of Object.entries(HARBOR_SLOTS)) {
    const pid = cr.slots[slotId];
    if (pid && arrivedGoods.length >= def.minBoats) {
      addPay(pid, def.payout, def.label);
    }
  }

  // Shipyard A/B/C & Insurance liability
  let totalShipyardPayout = 0;
  for (const [slotId, def] of Object.entries(SHIPYARD_SLOTS)) {
    const pid = cr.slots[slotId];
    if (pid && sunkGoods.length >= def.minBoats) {
      addPay(pid, def.payout, def.label);
      totalShipyardPayout += def.payout;
    }
  }

  const insurerId = cr.slots['insurance:0'];
  let insurancePaid = 0;
  if (insurerId && totalShipyardPayout > 0) {
    // Pay out from insurer's cash (including any other gains? Use current cash down to 0)
    const available = Math.max(0, state.players[insurerId].cash + (payouts[insurerId]?.delta || 0));
    insurancePaid = Math.min(totalShipyardPayout, available);
    addPay(insurerId, -insurancePaid, '保險理賠');
  }

  // Apply cash deltas
  const seatSummary = [];
  for (const s of seats) {
    const entry = payouts[s.id] || { delta: 0, reasons: [] };
    state.players[s.id].cash += entry.delta;
    seatSummary.push({
      playerId: s.id,
      name: s.name,
      color: state.players[s.id].color,
      delta: entry.delta,
      reasons: entry.reasons,
      cashAfter: state.players[s.id].cash,
    });
  }

  const hmSeat = seats.find((s) => s.id === cr.harborMasterId);
  const ledgerEntry = {
    round: cr.round,
    rngCommitment: cr.rngCommitment,
    serverSeed: cr.serverSeed,
    publicSalt: cr.publicSalt,
    harborMasterId: cr.harborMasterId,
    harborMasterName: hmSeat?.name || '',
    winningBid: cr.winningBid,
    boughtStock: cr.boughtStock,
    goods: [...cr.goods],
    startPositions: { ...cr.startPositions },
    endPositions: { ...cr.positions },
    arrivedGoods,
    sunkGoods,
    hijackedGood: cr.hijackedGood,
    pirateDecision: cr.pirateDecision,
    rolls: cr.rolls,
    priceChanges,
    insurancePaid,
    results: seatSummary,
    settledAt: nowIso,
  };
  state.ledger.push(ledgerEntry);

  const gameEnded = GOOD_IDS.some((gid) => state.marketPrices[gid] >= 30);
  if (gameEnded) {
    state.currentRound = null;
    state.status = 'FINISHED';
    state.phase = 'FINISHED';
    state.standings = computeStandings(state, seats);
    state.lastEvent = {
      type: 'GAME_FINISHED',
      round: cr.round,
      winnerName: state.standings[0]?.name || '',
      at: nowIso,
    };
  } else {
    state.firstPlayerSeat = (state.firstPlayerSeat + 1) % seats.length;
    startAuctionRound(state, seats, nowIso);
    state.lastEvent = {
      type: 'ROUND_SETTLED',
      settledRound: ledgerEntry.round,
      nextRound: state.round,
      arrivedGoods,
      sunkGoods,
      at: nowIso,
    };
  }

  return ledgerEntry;
}

export function isPlayerTurn(state, playerId) {
  if (!playerId || state.status !== 'IN_PROGRESS' || !state.currentRound) return false;
  const cr = state.currentRound;
  if (state.phase === 'AUCTION') {
    return !Object.prototype.hasOwnProperty.call(cr.bids, playerId);
  }
  return cr.activePlayerId === playerId;
}

export function computeLegalMoves(state, seats, playerId) {
  if (!isPlayerTurn(state, playerId)) return [];
  const cr = state.currentRound;
  const p = state.players[playerId];
  const moves = [];

  // Player can take a bank loan anytime on their turn
  const loanMove = {
    type: 'TAKE_LOAN',
    cashGain: LOAN_CASH,
    endPenalty: LOAN_PENALTY,
    exampleAction: { type: 'TAKE_LOAN' },
  };

  if (state.phase === 'AUCTION') {
    const maxBid = Math.max(0, p.cash);
    moves.push({
      type: 'BID',
      minBid: 0,
      maxBid,
      exampleAction: { type: 'BID', bid: Math.min(3, maxBid) },
    });
    moves.push(loanMove);
    return moves;
  }

  if (state.phase === 'HARBOR_MASTER_SETUP') {
    const buyableStocks = GOOD_IDS.filter(
      (gid) => state.bankShares[gid] > 0 && p.cash >= Math.max(5, state.marketPrices[gid])
    ).map((gid) => ({ good: gid, name: GOODS[gid].name, price: Math.max(5, state.marketPrices[gid]) }));

    moves.push({
      type: 'SETUP',
      availableGoods: GOOD_IDS,
      buyableStocks,
      sumRequired: 9,
      minPos: 0,
      maxPos: 5,
      exampleAction: {
        type: 'SETUP',
        buyStock: buyableStocks[0]?.good ?? null,
        goods: ['JADE', 'SILK', 'NUTMEG'],
        positions: { JADE: 3, SILK: 3, NUTMEG: 3 },
      },
    });
    moves.push(loanMove);
    return moves;
  }

  if (state.phase.startsWith('PLACEMENT_')) {
    const openSlots = listOpenSlotsForPlayer(state, playerId);
    moves.push({
      type: 'PLACE',
      slots: openSlots.map((s) => ({ slotId: s.id, label: s.label, cost: s.cost, kind: s.kind })),
      exampleAction: openSlots[0] ? { type: 'PLACE', slotId: openSlots[0].id } : { type: 'PASS' },
    });
    moves.push({ type: 'PASS', exampleAction: { type: 'PASS' } });
    moves.push(loanMove);
    return moves;
  }

  if (state.phase === 'PILOT_ACTION') {
    const slotId = cr.pilotQueue[0];
    const maxSteps = SHORE_SLOTS[slotId]?.maxSteps || 1;
    moves.push({
      type: 'PILOT',
      slotId,
      maxSteps,
      goods: cr.goods.map((g) => ({ good: g, pos: cr.positions[g] })),
      exampleAction: { type: 'PILOT', moves: [{ good: cr.goods[0], delta: maxSteps }] },
    });
    return moves;
  }

  if (state.phase === 'PIRATE_ACTION') {
    moves.push({
      type: 'PIRATE',
      targets: cr.pirateTargets.map((g) => ({ good: g, name: GOODS[g].name, cargo: GOODS[g].cargo })),
      decisions: ['HARBOR', 'SHIPYARD', 'PASS'],
      exampleAction: { type: 'PIRATE', good: cr.pirateTargets[0], decision: 'HARBOR' },
    });
    return moves;
  }

  return moves;
}

export function applyMove(state, seats, playerId, rawAction, nowIso) {
  if (state.status !== 'IN_PROGRESS' || !state.currentRound) {
    throw new GameError(409, 'GAME_NOT_ACTIVE', '目前不在對局進行中。');
  }
  if (!state.players[playerId]) {
    throw new GameError(403, 'NOT_SEATED', '你尚未入座此房間。');
  }
  if (!rawAction || typeof rawAction !== 'object') {
    throw new GameError(400, 'INVALID_ACTION', 'action 必須是 JSON 物件。');
  }

  const cr = state.currentRound;
  const p = state.players[playerId];
  const type = String(rawAction.type || '').toUpperCase();

  // Bank loan available anytime on player's turn
  if (type === 'TAKE_LOAN') {
    if (!isPlayerTurn(state, playerId)) {
      throw new GameError(403, 'NOT_YOUR_TURN', '目前不是你的回合，無法借款。');
    }
    p.cash += LOAN_CASH;
    p.loans += 1;
    state.lastEvent = { type: 'LOAN_TAKEN', round: cr.round, playerId, at: nowIso };
    return { state, summary: { kind: 'LOAN_TAKEN', round: cr.round, cash: p.cash, loans: p.loans } };
  }

  if (state.phase === 'AUCTION') {
    if (type !== 'BID') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是「競標港務長」階段，請送出 type: "BID"。');
    }
    if (Object.prototype.hasOwnProperty.call(cr.bids, playerId)) {
      throw new GameError(409, 'ALREADY_ACTED', '你已完成競標，請等待其他玩家。');
    }
    const maxBid = Math.max(0, p.cash);
    const bid = rawAction.bid;
    if (!Number.isInteger(bid) || bid < 0 || bid > maxBid) {
      throw new GameError(400, 'INVALID_BID', `出價必須是 0 到 ${maxBid} 之間的整數。`);
    }
    cr.bids[playerId] = { bid, at: nowIso };
    if (Object.keys(cr.bids).length === seats.length) {
      resolveAuction(state, seats, nowIso);
    }
    return { state, summary: { kind: 'BID_SUBMITTED', round: cr.round } };
  }

  if (state.phase === 'HARBOR_MASTER_SETUP') {
    if (cr.activePlayerId !== playerId) {
      throw new GameError(403, 'NOT_HARBOR_MASTER', '目前等待港務長決定出航貨物與起點。');
    }
    if (type !== 'SETUP') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是「港務長整備」階段，請送出 type: "SETUP"。');
    }

    const chosenGoods = rawAction.goods;
    if (
      !Array.isArray(chosenGoods) ||
      chosenGoods.length !== 3 ||
      new Set(chosenGoods).size !== 3 ||
      !chosenGoods.every((g) => GOODS[g])
    ) {
      throw new GameError(400, 'INVALID_GOODS', '請選擇 3 種不重複的貨物出航。');
    }

    const posObj = rawAction.positions;
    if (!posObj || typeof posObj !== 'object') {
      throw new GameError(400, 'INVALID_POSITIONS', '請設定 3 艘船的起始位置（0..5，總和 9）。');
    }

    let posSum = 0;
    const cleanPos = {};
    for (const g of chosenGoods) {
      const v = Number(posObj[g]);
      if (!Number.isInteger(v) || v < 0 || v > 5) {
        throw new GameError(400, 'INVALID_POSITIONS', `${GOODS[g].name} 的起始位置必須是 0 到 5 的整數。`);
      }
      cleanPos[g] = v;
      posSum += v;
    }
    if (posSum !== 9) {
      throw new GameError(400, 'INVALID_POSITIONS_SUM', `3 艘船的起始位置總和必須等於 9（目前為 ${posSum}）。`);
    }

    const buyStock = rawAction.buyStock ? String(rawAction.buyStock).toUpperCase() : null;
    if (buyStock) {
      if (!GOODS[buyStock]) {
        throw new GameError(400, 'INVALID_STOCK', '無效的股票種類。');
      }
      if (state.bankShares[buyStock] <= 0) {
        throw new GameError(400, 'NO_STOCK_LEFT', `${GOODS[buyStock].name} 股票已售罄。`);
      }
      const price = Math.max(5, state.marketPrices[buyStock]);
      if (p.cash < price) {
        throw new GameError(400, 'INSUFFICIENT_CASH', `現金不足，購買 ${GOODS[buyStock].name} 股票需要 ₱${price}。`);
      }
      p.cash -= price;
      p.shares[buyStock] += 1;
      state.bankShares[buyStock] -= 1;
      cr.boughtStock = { good: buyStock, price };
    }

    cr.goods = [...chosenGoods];
    cr.positions = { ...cleanPos };
    cr.startPositions = { ...cleanPos };
    startPlacementCycle(state, seats, 1);
    state.lastEvent = {
      type: 'ROUND_CONFIGURED',
      round: cr.round,
      goods: [...cr.goods],
      positions: { ...cr.positions },
      boughtStock: cr.boughtStock,
      at: nowIso,
    };
    return { state, summary: { kind: 'SETUP_DONE', round: cr.round } };
  }

  if (state.phase.startsWith('PLACEMENT_')) {
    if (cr.activePlayerId !== playerId) {
      throw new GameError(403, 'NOT_YOUR_TURN', '目前尚未輪到你放置棋子。');
    }
    if (type !== 'PLACE' && type !== 'PASS') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是放置棋子階段，請送出 type: "PLACE" 或 "PASS"。');
    }

    let summary;
    if (type === 'PLACE') {
      const slotId = String(rawAction.slotId || '');
      const info = getSlotInfo(state, slotId);
      if (!info) {
        throw new GameError(400, 'INVALID_SLOT', `無效的格位：${slotId}`);
      }
      if (cr.slots[slotId]) {
        throw new GameError(409, 'SLOT_OCCUPIED', `${info.label} 已經有棋子了。`);
      }
      if (p.meeplesLeft <= 0) {
        throw new GameError(400, 'NO_MEEPLES', '你本回合的棋子已經放完了。');
      }
      if (p.cash < info.cost) {
        throw new GameError(400, 'INSUFFICIENT_CASH', `現金不足，${info.label} 需要 ₱${info.cost}。`);
      }

      p.cash -= info.cost;
      p.meeplesLeft -= 1;
      cr.slots[slotId] = playerId;

      if (info.kind === 'INSURANCE') {
        p.cash += info.bonus;
      }

      state.lastEvent = {
        type: 'MEEPLE_PLACED',
        round: cr.round,
        playerId,
        slotId,
        label: info.label,
        cost: info.cost,
        at: nowIso,
      };
      summary = { kind: 'MEEPLE_PLACED', round: cr.round, slotId };
    } else {
      state.lastEvent = { type: 'PLAYER_PASSED', round: cr.round, playerId, at: nowIso };
      summary = { kind: 'PLAYER_PASSED', round: cr.round };
    }

    cr.turnQueue.shift();
    if (cr.turnQueue.length > 0) {
      cr.activePlayerId = cr.turnQueue[0];
    } else {
      advanceAfterPlacementCycle(state, seats, nowIso);
    }
    return { state, summary };
  }

  if (state.phase === 'PILOT_ACTION') {
    if (cr.activePlayerId !== playerId) {
      throw new GameError(403, 'NOT_YOUR_TURN', '目前等待領航員調整航道。');
    }
    if (type !== 'PILOT') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是「領航員行動」階段，請送出 type: "PILOT"。');
    }
    const slotId = cr.pilotQueue[0];
    const maxSteps = SHORE_SLOTS[slotId]?.maxSteps || 1;
    const moves = Array.isArray(rawAction.moves) ? rawAction.moves : [];
    let totalSteps = 0;

    for (const mv of moves) {
      const good = String(mv.good || '').toUpperCase();
      const delta = Number(mv.delta);
      if (!cr.goods.includes(good)) {
        throw new GameError(400, 'INVALID_GOOD', `${good} 本回合並未出航。`);
      }
      if (!Number.isInteger(delta) || Math.abs(delta) > maxSteps) {
        throw new GameError(400, 'INVALID_DELTA', `移動格數必須是 -${maxSteps} 到 +${maxSteps} 的整數。`);
      }
      totalSteps += Math.abs(delta);
    }
    if (totalSteps > maxSteps) {
      throw new GameError(400, 'TOO_MANY_STEPS', `總移動步數不能超過 ${maxSteps} 格。`);
    }

    for (const mv of moves) {
      const good = String(mv.good).toUpperCase();
      const delta = Number(mv.delta);
      cr.positions[good] = Math.max(0, Math.min(HARBOR_LINE, cr.positions[good] + delta));
    }

    cr.pilotQueue.shift();
    if (cr.pilotQueue.length > 0) {
      cr.activePlayerId = cr.slots[cr.pilotQueue[0]];
    } else {
      executeRoll(state, 3, nowIso);
      startPirateOrSettle(state, seats, nowIso);
    }
    return { state, summary: { kind: 'PILOT_MOVED', round: cr.round, slotId, moves } };
  }

  if (state.phase === 'PIRATE_ACTION') {
    if (cr.activePlayerId !== playerId) {
      throw new GameError(403, 'NOT_YOUR_TURN', '目前等待海盜船長決定是否劫船。');
    }
    if (type !== 'PIRATE') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是「海盜劫船」階段，請送出 type: "PIRATE"。');
    }
    const decision = String(rawAction.decision || 'PASS').toUpperCase();
    if (!['HARBOR', 'SHIPYARD', 'PASS'].includes(decision)) {
      throw new GameError(400, 'INVALID_DECISION', 'decision 必須是 HARBOR、SHIPYARD 或 PASS。');
    }
    if (decision !== 'PASS') {
      const good = String(rawAction.good || '').toUpperCase();
      if (!cr.pirateTargets.includes(good)) {
        throw new GameError(400, 'INVALID_TARGET', '請選擇停留在 13 格的海盜目標船隻。');
      }
      cr.hijackedGood = good;
      cr.pirateDecision = { good, decision };
      if (decision === 'HARBOR') {
        cr.positions[good] = HARBOR_LINE;
      }
    } else {
      cr.pirateDecision = { decision: 'PASS' };
    }

    const ledgerEntry = settleRound(state, seats, nowIso);
    return { state, summary: { kind: 'PIRATE_RESOLVED', round: ledgerEntry.round, decision } };
  }

  throw new GameError(409, 'UNKNOWN_PHASE', `未知階段：${state.phase}`);
}

export function buildView(roomRow, state, seats, talkRows, callerSeatId = null) {
  const cr = state.currentRound;
  const playersPublic = seats.map((s) => {
    const p = state.players[s.id];
    const hasActed =
      state.phase === 'AUCTION' && cr
        ? Object.prototype.hasOwnProperty.call(cr.bids, s.id)
        : false;
    return {
      playerId: s.id,
      seatIndex: s.seat_index,
      name: s.name,
      isAgent: Boolean(s.is_agent),
      isBot: Boolean(s.is_bot),
      color: p ? p.color : PLAYER_COLORS[s.seat_index % PLAYER_COLORS.length].hex,
      colorName: p ? p.colorName : PLAYER_COLORS[s.seat_index % PLAYER_COLORS.length].name,
      cash: p ? p.cash : STARTING_CASH,
      shares: p ? { ...p.shares } : { NUTMEG: 0, SILK: 0, GINSENG: 0, JADE: 0 },
      loans: p ? p.loans : 0,
      meeplesLeft: p ? p.meeplesLeft : meeplesPerPlayer(seats.length),
      isFirstPlayer: state.status === 'IN_PROGRESS' && s.seat_index === (cr ? cr.firstPlayerSeat : state.firstPlayerSeat),
      isHarborMaster: Boolean(cr && cr.harborMasterId === s.id),
      isActive: Boolean(cr && (state.phase === 'AUCTION' ? !hasActed : cr.activePlayerId === s.id)),
      hasActed,
    };
  });

  const roundPublic = cr
    ? {
        round: cr.round,
        firstPlayerSeat: cr.firstPlayerSeat,
        rngCommitment: cr.rngCommitment,
        bidCount: Object.keys(cr.bids).length,
        totalPlayers: seats.length,
        revealedBids: cr.revealedBids,
        harborMasterId: cr.harborMasterId,
        winningBid: cr.harborMasterId ? cr.winningBid : null,
        boughtStock: cr.boughtStock,
        goods: [...cr.goods],
        positions: { ...cr.positions },
        startPositions: { ...cr.startPositions },
        slots: { ...cr.slots },
        placementCycle: cr.placementCycle,
        activePlayerId: cr.activePlayerId,
        rolls: cr.rolls,
        pilotQueue: [...cr.pilotQueue],
        pirateTargets: [...cr.pirateTargets],
        pirateDecision: cr.pirateDecision,
        hijackedGood: cr.hijackedGood,
      }
    : null;

  const talkPublic = talkRows.map((t) => ({
    id: t.id,
    round: t.round,
    phase: t.phase,
    playerId: t.player_id,
    playerName: t.player_name,
    isAgent: Boolean(t.is_agent),
    isBot: Boolean(t.is_bot),
    kind: t.kind,
    message: t.message,
    createdAt: t.created_at,
    untrustedPlayerDialogue: true,
  }));

  const publicState = {
    roomId: roomRow.id,
    roomName: roomRow.name,
    status: state.status,
    phase: state.phase,
    round: state.round,
    maxPlayers: roomRow.max_players,
    minPlayers: MIN_PLAYERS,
    turnTimeoutSec: roomRow.turn_timeout_sec,
    isPrivate: Boolean(roomRow.invite_code),
    stateVersion: roomRow.state_version,
    firstPlayerSeat: state.firstPlayerSeat,
    marketPrices: { ...state.marketPrices },
    bankShares: { ...state.bankShares },
    players: playersPublic,
    currentRound: roundPublic,
    ledger: state.ledger,
    standings: state.standings,
    talk: talkPublic,
    lastEvent: state.lastEvent,
    meta: {
      goods: GOODS,
      priceTrack: PRICE_TRACK,
      harborLine: HARBOR_LINE,
      harborSlots: HARBOR_SLOTS,
      shipyardSlots: SHIPYARD_SLOTS,
      shoreSlots: SHORE_SLOTS,
      loanCash: LOAN_CASH,
      loanPenalty: LOAN_PENALTY,
    },
  };

  let privateState = null;
  let legalMoves = [];
  let yourTurn = false;

  if (callerSeatId) {
    const callerSeat = seats.find((s) => s.id === callerSeatId);
    if (callerSeat) {
      privateState = {
        playerId: callerSeat.id,
        seatIndex: callerSeat.seat_index,
        name: callerSeat.name,
        inviteCode: roomRow.invite_code || null,
        myBid: cr && cr.bids[callerSeatId] ? cr.bids[callerSeatId].bid : null,
      };
      legalMoves = computeLegalMoves(state, seats, callerSeatId);
      yourTurn = isPlayerTurn(state, callerSeatId);
    }
  }

  return {
    stateVersion: roomRow.state_version,
    phase: state.phase,
    status: state.status,
    round: state.round,
    isYourTurn: yourTurn,
    publicState,
    privateState,
    legalMoves,
  };
}
