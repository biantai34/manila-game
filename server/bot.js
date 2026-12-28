import {
  GOODS,
  GOOD_IDS,
  HARBOR_LINE,
  countUnmortgagedShares,
  listOpenSlotsForPlayer,
  listUnmortgagedGoods,
} from './game-engine.js';

const BOT_NAMES = ['海鷗船長', '黑胡椒阿福', '礁岩林姐', '老舵手陳伯', '南風小周'];

export function pickBotName(existingSeats) {
  const used = new Set(existingSeats.map((s) => s.name));
  for (const name of BOT_NAMES) {
    if (!used.has(name)) return name;
  }
  return `電腦 AI ${existingSeats.length + 1}`;
}

export function decideBotMove(state, seats, botSeat) {
  const cr = state.currentRound;
  if (!cr) return null;
  const p = state.players[botSeat.id];
  if (!p) return null;

  if (state.phase === 'AUCTION') {
    if (Object.prototype.hasOwnProperty.call(cr.bids, botSeat.id)) return null;
    const maxBid = Math.max(0, p.cash);
    const bid = Math.min(maxBid, Math.floor(Math.random() * Math.min(6, maxBid + 1)));
    return { action: { type: 'BID', bid } };
  }

  if (state.phase === 'HARBOR_MASTER_SETUP') {
    if (cr.activePlayerId !== botSeat.id) return null;
    // Prefer goods the bot owns shares in
    const sorted = [...GOOD_IDS].sort((a, b) => (p.shares[b] || 0) - (p.shares[a] || 0) || Math.random() - 0.5);
    const goods = sorted.slice(0, 3);
    const positions = {
      [goods[0]]: 4,
      [goods[1]]: 3,
      [goods[2]]: 2,
    };
    let buyStock = null;
    for (const g of goods) {
      const price = Math.max(5, state.marketPrices[g]);
      if (state.bankShares[g] > 0 && p.cash >= price + 6) {
        buyStock = g;
        break;
      }
    }
    return { action: { type: 'SETUP', buyStock, goods, positions } };
  }

  if (state.phase.startsWith('PLACEMENT_')) {
    if (cr.activePlayerId !== botSeat.id) return null;
    const open = listOpenSlotsForPlayer(state, botSeat.id);
    if (open.length === 0) {
      // If broke on cash but still has unmortgaged shares and meeples, mortgage a share
      if (p.meeplesLeft > 0 && countUnmortgagedShares(p) > 0) {
        const goods = listUnmortgagedGoods(p);
        return { action: { type: 'TAKE_LOAN', good: goods[0] } };
      }
      return { action: { type: 'PASS' } };
    }
    // Simple EV heuristic
    open.sort((a, b) => scoreSlot(state, a) - scoreSlot(state, b));
    const best = open[open.length - 1];
    return { action: { type: 'PLACE', slotId: best.id } };
  }

  if (state.phase === 'PIRATE_BOARDING') {
    if (cr.activePlayerId !== botSeat.id) return null;
    const boardable = (cr.boardingTargets || []).filter((g) => {
      if (cr.positions[g] !== 13) return false;
      return GOODS[g].seats.some((_, idx) => !cr.slots[`boat:${g}:${idx}`]);
    });
    if (boardable.length === 0) {
      return { action: { type: 'PIRATE_BOARD', decision: 'STAY' } };
    }
    // Board the highest-cargo boat at 13 (safe arrival on roll 3)
    const best = [...boardable].sort((a, b) => GOODS[b].cargo - GOODS[a].cargo)[0];
    return { action: { type: 'PIRATE_BOARD', decision: 'BOARD', good: best } };
  }

  if (state.phase === 'PILOT_ACTION') {
    if (cr.activePlayerId !== botSeat.id) return null;
    const slotId = cr.pilotQueue[0];
    const maxSteps = slotId === 'pilot:big' ? 2 : 1;
    const movable = cr.goods.filter((g) => cr.positions[g] < HARBOR_LINE);
    if (movable.length === 0) {
      return { action: { type: 'PILOT', moves: [] } };
    }
    const myBoat = movable.find((g) =>
      Array.from({ length: GOODS[g].seats.length }).some((_, i) => cr.slots[`boat:${g}:${i}`] === botSeat.id)
    );
    const target = myBoat || movable[0];
    return { action: { type: 'PILOT', moves: [{ good: target, delta: maxSteps }] } };
  }

  if (state.phase === 'PIRATE_ACTION') {
    if (cr.activePlayerId !== botSeat.id) return null;
    const decisions = {};
    for (const g of cr.pirateTargets) {
      // Send to harbor if bot owns shares in this good, otherwise 70% harbor / 30% shipyard
      decisions[g] = (p.shares[g] || 0) > 0 || Math.random() < 0.7 ? 'HARBOR' : 'SHIPYARD';
    }
    return { action: { type: 'PIRATE', decisions } };
  }

  return null;
}

function scoreSlot(state, slot) {
  const cr = state.currentRound;
  const cost = slot.effectiveCost ?? slot.cost;
  if (slot.kind === 'BOAT') {
    const pos = cr.positions[slot.good] ?? 0;
    const cargo = GOODS[slot.good].cargo;
    return cargo * 0.3 + pos * 1.5 - cost * 1.4 + Math.random() * 4;
  }
  if (slot.kind === 'HARBOR') {
    const avgPos = cr.goods.reduce((s, g) => s + (cr.positions[g] || 0), 0) / 3;
    return avgPos * 0.9 - cost + (slot.id === 'harbor:A' ? 6 : 2) + Math.random() * 3;
  }
  if (slot.kind === 'SHIPYARD') {
    return 4 - cost + (slot.id === 'shipyard:A' ? 4 : 1) + Math.random() * 3;
  }
  if (slot.kind === 'INSURANCE') return 3 + Math.random() * 2;
  if (slot.kind === 'PILOT') return 4 + Math.random() * 3;
  if (slot.kind === 'PIRATE') return 3 + Math.random() * 3;
  return Math.random();
}
