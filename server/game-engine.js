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
  NUTMEG: { id: 'NUTMEG', name: '豆蔻', shortName: '豆', color: '#8B5A2B', seats: [2, 3, 4], cargo: 24 },
  SILK: { id: 'SILK', name: '絲綢', shortName: '綢', color: '#1D4E89', seats: [3, 4, 5], cargo: 30 },
  GINSENG: { id: 'GINSENG', name: '人蔘', shortName: '蔘', color: '#C9971A', seats: [1, 2, 3], cargo: 18 },
  JADE: { id: 'JADE', name: '翡翠', shortName: '玉', color: '#1F7A5A', seats: [3, 4, 5, 5], cargo: 36 },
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

export function totalPlacementCycles(playerCount) {
  return playerCount <= 3 ? 4 : 3;
}

export function nextMarketPrice(current) {
  const idx = PRICE_TRACK.indexOf(current);
  if (idx === -1) return PRICE_TRACK[0];
  return PRICE_TRACK[Math.min(PRICE_TRACK.length - 1, idx + 1)];
}

function emptyGoodMap() {
  return { NUTMEG: 0, SILK: 0, GINSENG: 0, JADE: 0 };
}

function ensureMortgagedShares(p) {
  if (!p.mortgagedShares) {
    p.mortgagedShares = emptyGoodMap();
  }
  return p.mortgagedShares;
}

export function countTotalShares(p) {
  if (!p?.shares) return 0;
  return GOOD_IDS.reduce((sum, gid) => sum + (p.shares[gid] || 0), 0);
}

export function countMortgagedShares(p) {
  if (!p) return 0;
  if (!p.mortgagedShares) return p.loans || 0;
  return GOOD_IDS.reduce((sum, gid) => sum + (p.mortgagedShares[gid] || 0), 0);
}

export function countUnmortgagedShares(p) {
  return Math.max(0, countTotalShares(p) - countMortgagedShares(p));
}

export function listUnmortgagedGoods(p) {
  if (!p?.shares) return [];
  const ms = ensureMortgagedShares(p);
  return GOOD_IDS.filter((gid) => (p.shares[gid] || 0) - (ms[gid] || 0) > 0);
}

export function listMortgagedGoods(p) {
  if (!p) return [];
  const ms = ensureMortgagedShares(p);
  return GOOD_IDS.filter((gid) => (ms[gid] || 0) > 0);
}

export function availableCredit(p) {
  return countUnmortgagedShares(p) * LOAN_CASH;
}

export function purchasingPower(p) {
  return Math.max(0, p?.cash || 0) + availableCredit(p);
}

function mortgageOneShare(p, preferredGood = null) {
  const ms = ensureMortgagedShares(p);
  let target = preferredGood ? String(preferredGood).toUpperCase() : null;
  if (target) {
    if (!GOODS[target]) {
      throw new GameError(400, 'INVALID_STOCK', '無效的股票種類。');
    }
    if ((p.shares[target] || 0) - (ms[target] || 0) <= 0) {
      throw new GameError(400, 'NO_UNMORTGAGED_SHARE', `你沒有未抵押的 ${GOODS[target].name} 股票可供抵押。`);
    }
  } else {
    const avail = listUnmortgagedGoods(p);
    if (avail.length === 0) {
      throw new GameError(400, 'NO_UNMORTGAGED_SHARE', '你沒有未抵押的股票可供借款。');
    }
    target = avail[0];
  }
  ms[target] = (ms[target] || 0) + 1;
  p.loans = countMortgagedShares(p);
  p.cash += LOAN_CASH;
  return target;
}

function redeemOneShare(p, preferredGood = null) {
  const ms = ensureMortgagedShares(p);
  if (p.cash < LOAN_PENALTY) {
    throw new GameError(400, 'INSUFFICIENT_CASH', `贖回股票需要 ₱${LOAN_PENALTY}（目前現金 ₱${p.cash}）。`);
  }
  let target = preferredGood ? String(preferredGood).toUpperCase() : null;
  if (target) {
    if (!GOODS[target]) {
      throw new GameError(400, 'INVALID_STOCK', '無效的股票種類。');
    }
    if ((ms[target] || 0) <= 0) {
      throw new GameError(400, 'NO_MORTGAGED_SHARE', `你沒有已抵押的 ${GOODS[target].name} 股票。`);
    }
  } else {
    const mortgaged = listMortgagedGoods(p);
    if (mortgaged.length === 0) {
      throw new GameError(400, 'NO_MORTGAGED_SHARE', '你目前沒有已抵押的股票需要贖回。');
    }
    target = mortgaged[0];
  }
  ms[target] -= 1;
  p.loans = countMortgagedShares(p);
  p.cash -= LOAN_PENALTY;
  return target;
}

// ponytail: all shares have identical mortgage/redeem terms (12/15), so auto-mortgaging any unmortgaged share is equivalent to manual choice
function autoMortgageToCover(p, neededAmount) {
  const mortgaged = [];
  while (p.cash < neededAmount && countUnmortgagedShares(p) > 0) {
    mortgaged.push(mortgageOneShare(p));
  }
  return mortgaged;
}

export function createInitialGameState(roomId) {
  return {
    roomId,
    status: 'LOBBY',
    phase: 'LOBBY',
    round: 0,
    firstPlayerSeat: 0,
    lastHarborMasterId: null,
    marketPrices: emptyGoodMap(),
    bankShares: { NUTMEG: 5, SILK: 5, GINSENG: 5, JADE: 5 },
    players: {}, // playerId -> { cash, color, colorName, shares, mortgagedShares, loans, meeplesLeft }
    currentRound: null,
    ledger: [],
    standings: null,
    lastEvent: null,
  };
}

// Official rule: deal starting hands from a 12-card deck (3 of each good), never all 20
function buildInitialShareDeck() {
  const deck = [];
  for (const gid of GOOD_IDS) {
    for (let i = 0; i < 3; i++) deck.push(gid);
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
    positions: {}, // good -> 0..14
    startPositions: {},
    arrivedOrder: [], // goods in order of arrival (>= HARBOR_LINE)
    slots: {}, // slotId -> playerId
    placementCycle: 0, // 1..3 (or 1..4 in 3-player game)
    passedPlayers: [], // players who passed in placement this round
    turnQueue: [], // playerIds remaining in current placement cycle
    activePlayerId: null,
    rolls: [], // [{ rollNumber, dice: [d0,d1,d2], before, after, newlyAt13, at }]
    boardingTargets: [], // goods that landed on exact 13 after Roll 2
    pirateBoardingQueue: [], // ['pirate:0', 'pirate:1'] remaining for Roll 2 boarding
    nextPlacementCycleAfterBoarding: null,
    pilotQueue: [], // ['pilot:small', 'pilot:big'] remaining
    pirateTargets: [], // goods that landed on exact 13 after Roll 3
    pirateDecisions: null, // { [good]: 'HARBOR' | 'SHIPYARD' }
    hijackedGoods: [], // goods plundered by pirates after Roll 3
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
  state.marketPrices = emptyGoodMap();
  state.bankShares = { NUTMEG: 5, SILK: 5, GINSENG: 5, JADE: 5 };
  state.players = {};

  for (let i = 0; i < seats.length; i++) {
    const s = seats[i];
    const shares = emptyGoodMap();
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
      mortgagedShares: emptyGoodMap(),
      loans: 0,
      meeplesLeft: meeplesPerPlayer(seats.length),
    };
  }

  state.firstPlayerSeat = 0;
  state.lastHarborMasterId = null;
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

function nextOpenBoatSeat(cr, good) {
  if (!cr || !GOODS[good] || !cr.goods.includes(good)) return null;
  if ((cr.positions[good] ?? 0) >= HARBOR_LINE) return null;
  for (let i = 0; i < GOODS[good].seats.length; i++) {
    if (!cr.slots[`boat:${good}:${i}`]) return i;
  }
  return null;
}

function listStructurallyOpenSlots(state) {
  const cr = state.currentRound;
  if (!cr) return [];

  const open = [];
  // Boats: only non-arrived boats, and only the lowest-cost unoccupied seat
  for (const good of cr.goods) {
    const idx = nextOpenBoatSeat(cr, good);
    if (idx !== null) {
      const info = getSlotInfo(state, `boat:${good}:${idx}`);
      if (info) open.push(info);
    }
  }
  for (const slotId of Object.keys(HARBOR_SLOTS)) {
    if (!cr.slots[slotId]) open.push(getSlotInfo(state, slotId));
  }
  for (const slotId of Object.keys(SHIPYARD_SLOTS)) {
    if (!cr.slots[slotId]) open.push(getSlotInfo(state, slotId));
  }
  // Pirates: captain (pirate:0) must be filled before crew (pirate:1)
  if (!cr.slots['pirate:0']) {
    open.push(getSlotInfo(state, 'pirate:0'));
  } else if (!cr.slots['pirate:1']) {
    open.push(getSlotInfo(state, 'pirate:1'));
  }
  for (const slotId of ['pilot:small', 'pilot:big', 'insurance:0']) {
    if (!cr.slots[slotId]) open.push(getSlotInfo(state, slotId));
  }
  return open;
}

export function listOpenSlotsForPlayer(state, playerId) {
  const cr = state.currentRound;
  const p = state.players[playerId];
  if (!cr || !p || p.meeplesLeft <= 0) return [];

  const structural = listStructurallyOpenSlots(state);
  if (structural.length === 0) return [];

  const credit = availableCredit(p);
  const power = purchasingPower(p);
  const isBlindPassenger = p.cash === 0 && credit === 0;

  if (isBlindPassenger) {
    const out = [];
    for (const info of structural) {
      if (info.kind === 'BOAT') {
        out.push({ ...info, effectiveCost: 0, blindPassenger: true });
      } else if (info.cost === 0) {
        out.push({ ...info, effectiveCost: 0, blindPassenger: false });
      }
    }
    return out;
  }

  const minCost = Math.min(...structural.map((s) => s.cost));
  if (power < minCost) {
    // Official rule: if cash + credit < cheapest open slot, may take cheapest slot by paying all remaining cash
    return structural
      .filter((s) => s.cost === minCost)
      .map((s) => ({ ...s, effectiveCost: p.cash, allInFallback: true }));
  }

  return structural
    .filter((s) => s.cost <= p.cash)
    .map((s) => ({ ...s, effectiveCost: s.cost }));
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
    const mortgagedCount = countMortgagedShares(p);
    const loanDebt = mortgagedCount * LOAN_PENALTY;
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
      loans: mortgagedCount,
      loanDebt,
      shares: { ...p.shares },
      mortgagedShares: { ...ensureMortgagedShares(p) },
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
  if (winningBid === 0 && state.lastHarborMasterId) {
    const prevHm = seats.find((s) => s.id === state.lastHarborMasterId);
    if (prevHm) winner = prevHm;
  }
  const winnerPlayer = state.players[winner.id];
  if (winnerPlayer.cash < winningBid) {
    autoMortgageToCover(winnerPlayer, winningBid);
  }
  winnerPlayer.cash -= winningBid;

  cr.harborMasterId = winner.id;
  cr.winningBid = winningBid;
  cr.revealedBids = seats.map((s) => ({
    playerId: s.id,
    name: s.name,
    bid: cr.bids[s.id]?.bid ?? 0,
    won: s.id === winner.id,
  }));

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

function markArrived(cr, good) {
  cr.positions[good] = HARBOR_LINE;
  if (!cr.arrivedOrder.includes(good)) {
    cr.arrivedOrder.push(good);
  }
}

function executeRoll(state, rollNumber, nowIso) {
  const cr = state.currentRound;
  const dice = deriveRollDice(cr.serverSeed, state.roomId, cr.round, cr.publicSalt, rollNumber);
  const before = { ...cr.positions };
  const after = {};
  const newlyAt13 = [];

  for (let i = 0; i < cr.goods.length; i++) {
    const good = cr.goods[i];
    if (cr.positions[good] >= HARBOR_LINE) {
      after[good] = cr.positions[good];
      continue;
    }
    const rawNext = cr.positions[good] + dice[i];
    if (rawNext >= HARBOR_LINE) {
      markArrived(cr, good);
    } else {
      cr.positions[good] = rawNext;
      if (rawNext === 13) {
        newlyAt13.push(good);
      }
    }
    after[good] = cr.positions[good];
  }

  if (rollNumber === 2) {
    cr.boardingTargets = [...newlyAt13];
  } else if (rollNumber === 3) {
    cr.pirateTargets = [...newlyAt13];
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
  const passed = new Set(cr.passedPlayers || []);
  const ordered = buildClockwiseOrderFrom(seats, cr.harborMasterId).filter(
    (pid) => state.players[pid].meeplesLeft > 0 && !passed.has(pid)
  );
  cr.turnQueue = ordered;
  if (ordered.length === 0) {
    return false;
  }
  state.phase = `PLACEMENT_${cycle}`;
  cr.activePlayerId = ordered[0];
  return true;
}

function getBoardable13Goods(cr) {
  return (cr.boardingTargets || []).filter(
    (g) => cr.positions[g] === 13 && nextOpenBoatSeat(cr, g) !== null
  );
}

function startPirateBoardingOrNextCycle(state, seats, nextCycle, nowIso) {
  const cr = state.currentRound;
  const boardable = getBoardable13Goods(cr);
  const queue = ['pirate:0', 'pirate:1'].filter((slotId) => Boolean(cr.slots[slotId]));

  if (boardable.length > 0 && queue.length > 0) {
    cr.pirateBoardingQueue = queue;
    cr.nextPlacementCycleAfterBoarding = nextCycle;
    state.phase = 'PIRATE_BOARDING';
    cr.activePlayerId = cr.slots[queue[0]];
    state.lastEvent = {
      type: 'PIRATE_BOARDING_TURN',
      round: cr.round,
      slotId: queue[0],
      playerId: cr.activePlayerId,
      targets: boardable,
      at: nowIso,
    };
    return;
  }

  cr.boardingTargets = [];
  cr.pirateBoardingQueue = [];
  cr.nextPlacementCycleAfterBoarding = null;
  if (!startPlacementCycle(state, seats, nextCycle)) {
    return startPilotOrRoll3(state, seats, nowIso);
  }
}

function advanceAfterPlacementCycle(state, seats, nowIso) {
  const cr = state.currentRound;
  const isThreePlayer = seats.length <= 3;

  if (isThreePlayer) {
    // 3 players: P1 -> P2 -> Roll 1 -> P3 -> Roll 2 -> (Boarding) -> P4 -> Pilot -> Roll 3
    if (cr.placementCycle === 1) {
      if (startPlacementCycle(state, seats, 2)) return;
      // Nobody left for P2; proceed to Roll 1 -> P3
      executeRoll(state, 1, nowIso);
      if (startPlacementCycle(state, seats, 3)) return;
      executeRoll(state, 2, nowIso);
      return startPirateBoardingOrNextCycle(state, seats, 4, nowIso);
    }
    if (cr.placementCycle === 2) {
      executeRoll(state, 1, nowIso);
      if (startPlacementCycle(state, seats, 3)) return;
      executeRoll(state, 2, nowIso);
      return startPirateBoardingOrNextCycle(state, seats, 4, nowIso);
    }
    if (cr.placementCycle === 3) {
      executeRoll(state, 2, nowIso);
      return startPirateBoardingOrNextCycle(state, seats, 4, nowIso);
    }
    return startPilotOrRoll3(state, seats, nowIso);
  }

  // 4-5 players: P1 -> Roll 1 -> P2 -> Roll 2 -> (Boarding) -> P3 -> Pilot -> Roll 3
  if (cr.placementCycle === 1) {
    executeRoll(state, 1, nowIso);
    if (startPlacementCycle(state, seats, 2)) return;
    executeRoll(state, 2, nowIso);
    return startPirateBoardingOrNextCycle(state, seats, 3, nowIso);
  }
  if (cr.placementCycle === 2) {
    executeRoll(state, 2, nowIso);
    return startPirateBoardingOrNextCycle(state, seats, 3, nowIso);
  }
  return startPilotOrRoll3(state, seats, nowIso);
}

function startPilotOrRoll3(state, seats, nowIso) {
  const cr = state.currentRound;
  const movableGoods = cr.goods.filter((g) => cr.positions[g] < HARBOR_LINE);
  // Official rule: small pilot acts FIRST, then big pilot
  const pilotQueue = [];
  if (cr.slots['pilot:small']) pilotQueue.push('pilot:small');
  if (cr.slots['pilot:big']) pilotQueue.push('pilot:big');

  if (pilotQueue.length > 0 && movableGoods.length > 0) {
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
  const targets = (cr.pirateTargets || []).filter((g) => cr.positions[g] === 13);
  cr.pirateTargets = targets;

  const pirates = [cr.slots['pirate:0'], cr.slots['pirate:1']].filter(Boolean);

  if (targets.length > 0 && pirates.length === 0) {
    // Official rule: if no pirates on pirate ship, boats on 13 enter the harbor normally
    for (const g of targets) {
      markArrived(cr, g);
    }
    return settleRound(state, seats, nowIso);
  }

  if (targets.length > 0 && pirates.length > 0) {
    const captainId = cr.slots['pirate:0'] || cr.slots['pirate:1'];
    cr.hijackedGoods = [...targets];
    state.phase = 'PIRATE_ACTION';
    cr.activePlayerId = captainId;
    state.lastEvent = {
      type: 'PIRATE_TURN',
      round: cr.round,
      captainId,
      targets,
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
  const hijackedSet = new Set(cr.hijackedGoods || []);
  const pirates = [cr.slots['pirate:0'], cr.slots['pirate:1']].filter(Boolean);

  for (const good of cr.goods) {
    const pos = cr.positions[good];
    if (pos >= HARBOR_LINE) {
      arrivedGoods.push(good);
      const before = state.marketPrices[good];
      const after = nextMarketPrice(before);
      state.marketPrices[good] = after;
      priceChanges[good] = { before, after };

      if (hijackedSet.has(good)) {
        if (pirates.length > 0) {
          const share = Math.floor(GOODS[good].cargo / pirates.length);
          for (const pid of pirates) addPay(pid, share, `海盜掠奪 ${GOODS[good].name}`);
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
      if (hijackedSet.has(good) && pirates.length > 0) {
        const share = Math.floor(GOODS[good].cargo / pirates.length);
        for (const pid of pirates) addPay(pid, share, `海盜掠奪 ${GOODS[good].name}`);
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

  // Shipyard A/B/C payouts to occupants AND full insurance liability (occupied + unoccupied)
  let totalShipyardLiability = 0;
  for (const [slotId, def] of Object.entries(SHIPYARD_SLOTS)) {
    if (sunkGoods.length >= def.minBoats) {
      totalShipyardLiability += def.payout;
      const pid = cr.slots[slotId];
      if (pid) {
        addPay(pid, def.payout, def.label);
      }
    }
  }

  const insurerId = cr.slots['insurance:0'];
  let insurancePaid = 0;
  let insuranceAutoMortgaged = 0;
  if (insurerId && totalShipyardLiability > 0) {
    const insurer = state.players[insurerId];
    const roundGains = payouts[insurerId]?.delta || 0;
    // Insurer receives this round's other payouts first, then must mortgage shares if still short
    while (insurer.cash + roundGains < totalShipyardLiability && countUnmortgagedShares(insurer) > 0) {
      mortgageOneShare(insurer);
      insuranceAutoMortgaged += 1;
    }
    const available = Math.max(0, insurer.cash + roundGains);
    insurancePaid = Math.min(totalShipyardLiability, available);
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
    boughtStock: cr.boughtStock ? { bought: true, price: cr.boughtStock.price } : null,
    goods: [...cr.goods],
    startPositions: { ...cr.startPositions },
    endPositions: { ...cr.positions },
    arrivedGoods,
    sunkGoods,
    hijackedGoods: [...cr.hijackedGoods],
    pirateDecisions: cr.pirateDecisions,
    rolls: cr.rolls,
    priceChanges,
    insuranceLiability: totalShipyardLiability,
    insurancePaid,
    insuranceAutoMortgaged,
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
    state.lastHarborMasterId = cr.harborMasterId;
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
  if (!playerId || state.status !== 'IN_PROGRESS' || !state.currentRound) return [];
  const cr = state.currentRound;
  const p = state.players[playerId];
  if (!p) return [];

  const moves = [];
  const unmortgagedGoods = listUnmortgagedGoods(p);
  const mortgagedGoods = listMortgagedGoods(p);
  const loanMoves = [];

  if (unmortgagedGoods.length > 0) {
    loanMoves.push({
      type: 'TAKE_LOAN',
      cashGain: LOAN_CASH,
      endPenalty: LOAN_PENALTY,
      unmortgagedGoods,
      exampleAction: { type: 'TAKE_LOAN', good: unmortgagedGoods[0] },
    });
  }
  if (mortgagedGoods.length > 0 && p.cash >= LOAN_PENALTY) {
    loanMoves.push({
      type: 'REDEEM_LOAN',
      cost: LOAN_PENALTY,
      mortgagedGoods,
      exampleAction: { type: 'REDEEM_LOAN', good: mortgagedGoods[0] },
    });
  }

  if (!isPlayerTurn(state, playerId)) {
    return loanMoves;
  }

  if (state.phase === 'AUCTION') {
    const maxBid = purchasingPower(p);
    moves.push({
      type: 'BID',
      minBid: 0,
      maxBid,
      cash: p.cash,
      availableCredit: availableCredit(p),
      exampleAction: { type: 'BID', bid: Math.min(3, maxBid) },
    });
    moves.push(...loanMoves);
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
    moves.push(...loanMoves);
    return moves;
  }

  if (state.phase.startsWith('PLACEMENT_')) {
    const openSlots = listOpenSlotsForPlayer(state, playerId);
    moves.push({
      type: 'PLACE',
      slots: openSlots.map((s) => ({
        slotId: s.id,
        label: s.label,
        cost: s.effectiveCost ?? s.cost,
        baseCost: s.cost,
        kind: s.kind,
        blindPassenger: Boolean(s.blindPassenger),
        allInFallback: Boolean(s.allInFallback),
      })),
      exampleAction: openSlots[0] ? { type: 'PLACE', slotId: openSlots[0].id } : { type: 'PASS' },
    });
    moves.push({ type: 'PASS', exampleAction: { type: 'PASS' } });
    moves.push(...loanMoves);
    return moves;
  }

  if (state.phase === 'PIRATE_BOARDING') {
    const targets = getBoardable13Goods(cr).map((g) => ({
      good: g,
      name: GOODS[g].name,
      nextSeatIndex: nextOpenBoatSeat(cr, g),
    }));
    moves.push({
      type: 'PIRATE_BOARD',
      slotId: cr.pirateBoardingQueue[0],
      targets,
      decisions: ['BOARD', 'STAY'],
      exampleAction: targets[0]
        ? { type: 'PIRATE_BOARD', decision: 'BOARD', good: targets[0].good }
        : { type: 'PIRATE_BOARD', decision: 'STAY' },
    });
    moves.push(...loanMoves);
    return moves;
  }

  if (state.phase === 'PILOT_ACTION') {
    const slotId = cr.pilotQueue[0];
    const maxSteps = SHORE_SLOTS[slotId]?.maxSteps || 1;
    const movable = cr.goods
      .filter((g) => cr.positions[g] < HARBOR_LINE)
      .map((g) => ({ good: g, name: GOODS[g].name, pos: cr.positions[g] }));
    moves.push({
      type: 'PILOT',
      slotId,
      maxSteps,
      goods: movable,
      exampleAction: movable[0]
        ? { type: 'PILOT', moves: [{ good: movable[0].good, delta: maxSteps }] }
        : { type: 'PILOT', moves: [] },
    });
    moves.push(...loanMoves);
    return moves;
  }

  if (state.phase === 'PIRATE_ACTION') {
    const targets = cr.pirateTargets.map((g) => ({
      good: g,
      name: GOODS[g].name,
      cargo: GOODS[g].cargo,
    }));
    const exampleDecisions = {};
    for (const t of targets) exampleDecisions[t.good] = 'HARBOR';
    moves.push({
      type: 'PIRATE',
      targets,
      decisions: ['HARBOR', 'SHIPYARD'],
      exampleAction: { type: 'PIRATE', decisions: exampleDecisions },
    });
    moves.push(...loanMoves);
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

  // Official rule: mortgage / redeem shares anytime during the game
  if (type === 'TAKE_LOAN' || type === 'MORTGAGE_SHARE') {
    const good = mortgageOneShare(p, rawAction.good || null);
    state.lastEvent = { type: 'LOAN_TAKEN', round: cr.round, playerId, at: nowIso };
    return {
      state,
      summary: { kind: 'LOAN_TAKEN', round: cr.round, good, cash: p.cash, loans: p.loans },
    };
  }

  if (type === 'REDEEM_LOAN' || type === 'REDEEM_SHARE') {
    const good = redeemOneShare(p, rawAction.good || null);
    state.lastEvent = { type: 'LOAN_REDEEMED', round: cr.round, playerId, at: nowIso };
    return {
      state,
      summary: { kind: 'LOAN_REDEEMED', round: cr.round, good, cash: p.cash, loans: p.loans },
    };
  }

  if (state.phase === 'AUCTION') {
    if (type !== 'BID') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是「競標港務長」階段，請送出 type: "BID"。');
    }
    if (Object.prototype.hasOwnProperty.call(cr.bids, playerId)) {
      throw new GameError(409, 'ALREADY_ACTED', '你已完成競標，請等待其他玩家。');
    }
    const maxBid = purchasingPower(p);
    const bid = rawAction.bid;
    if (!Number.isInteger(bid) || bid < 0 || bid > maxBid) {
      throw new GameError(400, 'INVALID_BID', `出價必須是 0 到 ${maxBid} 之間的整數（含可抵押借款額度）。`);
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
        throw new GameError(400, 'INSUFFICIENT_CASH', `現金不足，購買 ${GOODS[buyStock].name} 股票需要 ₱${price}（可先抵押股票借款）。`);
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
      boughtStock: cr.boughtStock ? { bought: true, price: cr.boughtStock.price } : null,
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

      // Enforce arrived lock & slot ordering
      if (info.kind === 'BOAT') {
        if (cr.positions[info.good] >= HARBOR_LINE) {
          throw new GameError(400, 'BOAT_ALREADY_ARRIVED', `${GOODS[info.good].name} 已經進港，無法再派遣手下。`);
        }
        const expectedSeat = nextOpenBoatSeat(cr, info.good);
        if (info.seatIndex !== expectedSeat) {
          throw new GameError(
            400,
            'INVALID_SLOT_ORDER',
            `船位必須從最便宜的空位依序填滿（請先選 ${GOODS[info.good].name} 船位 ${expectedSeat + 1}）。`
          );
        }
      }
      if (slotId === 'pirate:1' && !cr.slots['pirate:0']) {
        throw new GameError(400, 'INVALID_SLOT_ORDER', '海盜船必須先站滿「海盜船長」格位。');
      }

      const allowed = listOpenSlotsForPlayer(state, playerId);
      const match = allowed.find((s) => s.id === slotId);
      if (!match) {
        throw new GameError(400, 'INSUFFICIENT_CASH', `現金不足或無法選擇 ${info.label}（需要 ₱${info.cost}）。`);
      }

      const paid = match.effectiveCost ?? info.cost;
      p.cash -= paid;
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
        cost: paid,
        blindPassenger: Boolean(match.blindPassenger),
        at: nowIso,
      };
      summary = { kind: 'MEEPLE_PLACED', round: cr.round, slotId, cost: paid };
    } else {
      // Official rule: once passed, player cannot place for the rest of this round
      if (!cr.passedPlayers.includes(playerId)) {
        cr.passedPlayers.push(playerId);
      }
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

  if (state.phase === 'PIRATE_BOARDING') {
    if (cr.activePlayerId !== playerId) {
      throw new GameError(403, 'NOT_YOUR_TURN', '目前等待海盜決定是否登船。');
    }
    if (type !== 'PIRATE_BOARD') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是「海盜登船」階段，請送出 type: "PIRATE_BOARD"。');
    }

    const currentSlot = cr.pirateBoardingQueue[0];
    const decision = String(rawAction.decision || 'STAY').toUpperCase();
    if (decision !== 'BOARD' && decision !== 'STAY') {
      throw new GameError(400, 'INVALID_DECISION', 'decision 必須是 BOARD 或 STAY。');
    }

    let boardedGood = null;
    if (decision === 'BOARD') {
      const good = String(rawAction.good || '').toUpperCase();
      const boardable = getBoardable13Goods(cr);
      if (!boardable.includes(good)) {
        throw new GameError(400, 'INVALID_TARGET', '請選擇停在第 13 格且有空位的船隻登船。');
      }
      const seatIdx = nextOpenBoatSeat(cr, good);
      delete cr.slots[currentSlot];
      cr.slots[`boat:${good}:${seatIdx}`] = playerId;
      boardedGood = good;

      // Official rule: if pirate captain boards a boat, pirate crew is promoted to captain
      if (currentSlot === 'pirate:0' && cr.slots['pirate:1']) {
        cr.slots['pirate:0'] = cr.slots['pirate:1'];
        delete cr.slots['pirate:1'];
        if (cr.pirateBoardingQueue[1] === 'pirate:1') {
          cr.pirateBoardingQueue[1] = 'pirate:0';
        }
      }
    }

    cr.pirateBoardingQueue.shift();
    const remainingBoardable = getBoardable13Goods(cr);
    if (cr.pirateBoardingQueue.length > 0 && remainingBoardable.length > 0) {
      cr.activePlayerId = cr.slots[cr.pirateBoardingQueue[0]];
      state.lastEvent = {
        type: 'PIRATE_BOARDING_TURN',
        round: cr.round,
        slotId: cr.pirateBoardingQueue[0],
        playerId: cr.activePlayerId,
        targets: remainingBoardable,
        at: nowIso,
      };
    } else {
      const nextCycle = cr.nextPlacementCycleAfterBoarding;
      cr.boardingTargets = [];
      cr.pirateBoardingQueue = [];
      cr.nextPlacementCycleAfterBoarding = null;
      if (!startPlacementCycle(state, seats, nextCycle)) {
        startPilotOrRoll3(state, seats, nowIso);
      }
    }

    return { state, summary: { kind: 'PIRATE_BOARD_RESOLVED', round: cr.round, decision, good: boardedGood } };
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
      if (cr.positions[good] >= HARBOR_LINE) {
        throw new GameError(400, 'BOAT_ALREADY_ARRIVED', `${GOODS[good].name} 已經進港，領航員無法再移動它。`);
      }
      if (!Number.isInteger(delta) || Math.abs(delta) > maxSteps) {
        throw new GameError(400, 'INVALID_DELTA', `移動格數必須是 -${maxSteps} 到 +${maxSteps} 的整數。`);
      }
      totalSteps += Math.abs(delta);
    }
    if (totalSteps > maxSteps) {
      throw new GameError(400, 'TOO_MANY_STEPS', `總移動步數不能超過 ${maxSteps} 格。`);
    }

    const deltasByGood = {};
    for (const mv of moves) {
      const good = String(mv.good).toUpperCase();
      deltasByGood[good] = (deltasByGood[good] || 0) + Number(mv.delta);
    }
    for (const [good, delta] of Object.entries(deltasByGood)) {
      const nextPos = Math.max(0, cr.positions[good] + delta);
      if (nextPos >= HARBOR_LINE) {
        // Immediately enters harbor; subsequent big pilot cannot move it
        markArrived(cr, good);
      } else {
        cr.positions[good] = nextPos;
      }
    }

    cr.pilotQueue.shift();
    const stillMovable = cr.goods.some((g) => cr.positions[g] < HARBOR_LINE);
    if (cr.pilotQueue.length > 0 && stillMovable) {
      cr.activePlayerId = cr.slots[cr.pilotQueue[0]];
      state.lastEvent = {
        type: 'PILOT_TURN',
        round: cr.round,
        slotId: cr.pilotQueue[0],
        playerId: cr.activePlayerId,
        at: nowIso,
      };
    } else {
      cr.pilotQueue = [];
      executeRoll(state, 3, nowIso);
      startPirateOrSettle(state, seats, nowIso);
    }
    return { state, summary: { kind: 'PILOT_MOVED', round: cr.round, slotId, moves } };
  }

  if (state.phase === 'PIRATE_ACTION') {
    if (cr.activePlayerId !== playerId) {
      throw new GameError(403, 'NOT_YOUR_TURN', '目前等待海盜船長決定被掠奪船隻去向。');
    }
    if (type !== 'PIRATE') {
      throw new GameError(400, 'WRONG_ACTION_TYPE', '目前是「海盜掠奪」階段，請送出 type: "PIRATE"。');
    }

    const targets = cr.pirateTargets;
    let decisionsMap = null;

    if (rawAction.decisions && typeof rawAction.decisions === 'object') {
      decisionsMap = {};
      for (const g of targets) {
        const d = String(rawAction.decisions[g] || '').toUpperCase();
        if (d !== 'HARBOR' && d !== 'SHIPYARD') {
          throw new GameError(400, 'INVALID_DECISION', `必須為每艘停在 13 格的船指定 HARBOR 或 SHIPYARD（缺少 ${GOODS[g].name}）。`);
        }
        decisionsMap[g] = d;
      }
    } else if (targets.length === 1) {
      const good = String(rawAction.good || targets[0]).toUpperCase();
      const d = String(rawAction.decision || '').toUpperCase();
      if (good !== targets[0]) {
        throw new GameError(400, 'INVALID_TARGET', '請選擇停留在 13 格的被掠奪船隻。');
      }
      if (d !== 'HARBOR' && d !== 'SHIPYARD') {
        throw new GameError(400, 'INVALID_DECISION', '海盜船長必須決定該船進 HARBOR（港口）或 SHIPYARD（修船廠），不可放棄。');
      }
      decisionsMap = { [good]: d };
    } else {
      throw new GameError(400, 'INVALID_DECISION', '有多艘船停在 13 格，請以 decisions 物件為每艘船指定 HARBOR 或 SHIPYARD。');
    }

    cr.pirateDecisions = decisionsMap;
    for (const [good, dec] of Object.entries(decisionsMap)) {
      if (dec === 'HARBOR') {
        markArrived(cr, good);
      }
    }

    const ledgerEntry = settleRound(state, seats, nowIso);
    return { state, summary: { kind: 'PIRATE_RESOLVED', round: ledgerEntry.round, decisions: decisionsMap } };
  }

  throw new GameError(409, 'UNKNOWN_PHASE', `未知階段：${state.phase}`);
}

export function buildView(roomRow, state, seats, talkRows, callerSeatId = null) {
  const cr = state.currentRound;
  const isFinished = state.status === 'FINISHED';

  const playersPublic = seats.map((s) => {
    const p = state.players[s.id];
    const hasActed =
      state.phase === 'AUCTION' && cr
        ? Object.prototype.hasOwnProperty.call(cr.bids, s.id)
        : false;
    const shareCount = p ? countTotalShares(p) : 0;
    const loans = p ? countMortgagedShares(p) : 0;
    return {
      playerId: s.id,
      seatIndex: s.seat_index,
      name: s.name,
      isAgent: Boolean(s.is_agent),
      isBot: Boolean(s.is_bot),
      color: p ? p.color : PLAYER_COLORS[s.seat_index % PLAYER_COLORS.length].hex,
      colorName: p ? p.colorName : PLAYER_COLORS[s.seat_index % PLAYER_COLORS.length].name,
      cash: p ? p.cash : STARTING_CASH,
      shareCount,
      shares: isFinished && p ? { ...p.shares } : null,
      loans,
      meeplesLeft: p ? p.meeplesLeft : meeplesPerPlayer(seats.length),
      hasPassed: Boolean(cr && (cr.passedPlayers || []).includes(s.id)),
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
        boughtStock: cr.boughtStock ? { bought: true, price: cr.boughtStock.price } : null,
        goods: [...cr.goods],
        positions: { ...cr.positions },
        startPositions: { ...cr.startPositions },
        arrivedOrder: [...(cr.arrivedOrder || [])],
        slots: { ...cr.slots },
        placementCycle: cr.placementCycle,
        totalPlacementCycles: totalPlacementCycles(seats.length),
        passedPlayers: [...(cr.passedPlayers || [])],
        activePlayerId: cr.activePlayerId,
        rolls: cr.rolls,
        boardingTargets: getBoardable13Goods(cr),
        pirateBoardingQueue: [...(cr.pirateBoardingQueue || [])],
        pilotQueue: [...cr.pilotQueue],
        pirateTargets: [...cr.pirateTargets],
        pirateDecisions: cr.pirateDecisions,
        hijackedGoods: [...(cr.hijackedGoods || [])],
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
      const p = state.players[callerSeatId];
      privateState = {
        playerId: callerSeat.id,
        seatIndex: callerSeat.seat_index,
        name: callerSeat.name,
        inviteCode: roomRow.invite_code || null,
        myBid: cr && cr.bids[callerSeatId] ? cr.bids[callerSeatId].bid : null,
        myShares: p ? { ...p.shares } : emptyGoodMap(),
        myMortgagedShares: p ? { ...ensureMortgagedShares(p) } : emptyGoodMap(),
        unmortgagedCount: p ? countUnmortgagedShares(p) : 0,
        mortgagedCount: p ? countMortgagedShares(p) : 0,
        availableCredit: p ? availableCredit(p) : 0,
        purchasingPower: p ? purchasingPower(p) : 0,
        isBlindPassenger: Boolean(p && p.cash === 0 && availableCredit(p) === 0),
        myBoughtStock: cr && cr.harborMasterId === callerSeatId ? cr.boughtStock : null,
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
