const PHASE_LABELS = {
  LOBBY: '大廳等待中',
  AUCTION: '競標港務長',
  HARBOR_MASTER_SETUP: '港務長整備',
  PLACEMENT_1: '第一輪放棋',
  PLACEMENT_2: '第二輪放棋',
  PLACEMENT_3: '第三輪放棋',
  PLACEMENT_4: '第四輪放棋',
  PIRATE_BOARDING: '海盜登船',
  PILOT_ACTION: '領航員調整',
  PIRATE_ACTION: '海盜掠奪',
  FINISHED: '結算完成',
};

const GOODS_META = {
  NUTMEG: { name: '豆蔻', shortName: '豆', color: '#8B5A2B', seats: [2, 3, 4], cargo: 24 },
  SILK: { name: '絲綢', shortName: '綢', color: '#1D4E89', seats: [3, 4, 5], cargo: 30 },
  GINSENG: { name: '人蔘', shortName: '蔘', color: '#C9971A', seats: [1, 2, 3], cargo: 18 },
  JADE: { name: '翡翠', shortName: '玉', color: '#1F7A5A', seats: [3, 4, 5, 5], cargo: 36 },
};
const GOOD_IDS = Object.keys(GOODS_META);
const PRICE_TRACK = [0, 5, 10, 20, 30];

const STORAGE_KEY_PREFIX = 'manila_seat_';
const HOST_PASSCODE_KEY = 'manila_host_passcode';
const PLAYER_NAME_KEY = 'manila_player_name';

const params = new URLSearchParams(window.location.search);
const IS_EMBED = params.get('embed') === '1';
if (IS_EMBED) {
  document.body.classList.add('is-embed');
}

let activeRoomId = null;
let activeToken = null;
let latestView = null;
let pollAbortController = null;
let pollActive = false;
let lobbyTimer = null;

// Draft state for forms
let draftBid = null;
let draftSetupGoods = ['JADE', 'SILK', 'NUTMEG'];
let draftSetupPos = { JADE: 3, SILK: 3, NUTMEG: 3 };
let draftSetupStock = '';
let lastActionKey = '';

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, durationMs = 2800) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.hidden = true;
  }, durationMs);
}

function saveSeat(roomId, seatToken) {
  localStorage.setItem(STORAGE_KEY_PREFIX + roomId, seatToken);
}
function loadSeat(roomId) {
  return localStorage.getItem(STORAGE_KEY_PREFIX + roomId) || null;
}
function clearSeat(roomId) {
  localStorage.removeItem(STORAGE_KEY_PREFIX + roomId);
}

function meepleSvg(hex, size = 20) {
  return `<svg width="${size}" height="${size + 3}" viewBox="0 0 24 28" aria-hidden="true">
    <circle cx="12" cy="6.5" r="5" fill="${hex}" stroke="#1b242c" stroke-width="1.6"/>
    <path d="M5 25 L7.5 14 Q12 11 16.5 14 L19 25 Z" fill="${hex}" stroke="#1b242c" stroke-width="1.6" stroke-linejoin="round"/>
  </svg>`;
}

function lanePercentY(pos) {
  // pos 0 at 89% (bottom), pos 13 at 22% (reef line), pos 14+ at 11% (harbor)
  const clamped = Math.max(0, Math.min(14, Number(pos) || 0));
  if (clamped >= 14) return 11;
  return 89 - (clamped / 13) * 67;
}

const API_BASE = window.MANILA_API_BASE || '';

async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (activeToken && !headers.Authorization) {
    headers.Authorization = `Bearer ${activeToken}`;
  }
  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `請求失敗（${res.status}）`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function notifyEmbedParent(view) {
  if (!IS_EMBED || window.parent === window) return;
  try {
    window.parent.postMessage(
      {
        source: 'manila-game',
        type: 'STATE_UPDATE',
        roomId: view.publicState.roomId,
        phase: view.phase,
        status: view.status,
        round: view.round,
      },
      '*'
    );
  } catch {
    // ignore cross-origin postMessage restrictions
  }
}

function stopPolling() {
  pollActive = false;
  if (pollAbortController) {
    pollAbortController.abort();
    pollAbortController = null;
  }
}

async function startPolling() {
  stopPolling();
  pollActive = true;
  while (pollActive && activeRoomId) {
    const since = latestView?.stateVersion || 0;
    pollAbortController = new AbortController();
    try {
      const headers = activeToken ? { Authorization: `Bearer ${activeToken}` } : {};
      const res = await fetch(
        `${API_BASE}/api/rooms/${encodeURIComponent(activeRoomId)}/events?sinceStateVersion=${since}&waitSeconds=20`,
        { headers, signal: pollAbortController.signal }
      );
      if (!res.ok) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const data = await res.json();
      if (!pollActive) break;
      if (data.changed || !latestView) {
        renderView(data);
      }
    } catch (err) {
      if (err.name === 'AbortError') break;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

function setUrlRoom(roomId, inviteCode = null) {
  const url = new URL(window.location.href);
  if (roomId) url.searchParams.set('room', roomId);
  else url.searchParams.delete('room');
  if (inviteCode) url.searchParams.set('code', inviteCode);
  else if (!roomId) url.searchParams.delete('code');
  window.history.replaceState({}, '', url.toString());
}

function stopLobbyPolling() {
  if (lobbyTimer) {
    clearInterval(lobbyTimer);
    lobbyTimer = null;
  }
}

function startLobbyPolling() {
  stopLobbyPolling();
  loadOpenTables();
  lobbyTimer = setInterval(loadOpenTables, 4000);
}

async function loadOpenTables() {
  const host = $('openTablesList');
  if (!host || $('entryForms').hidden) return;
  try {
    const res = await fetch(`${API_BASE}/api/rooms`);
    const data = await res.json().catch(() => ({ rooms: [] }));
    const rooms = Array.isArray(data.rooms) ? data.rooms : [];
    if (rooms.length === 0) {
      host.innerHTML = `<p class="muted">目前沒有開放中的牌桌，可以在右側開一桌邀請大家！</p>`;
      return;
    }

    host.innerHTML = rooms
      .map((r) => {
        const savedToken = loadSeat(r.roomId);
        const names = r.players
          .map((p) => (p.isBot ? `${escapeHtml(p.name)}（電腦）` : escapeHtml(p.name)))
          .join('、') || '尚無人入座';
        const statusText = r.status === 'PLAYING' ? '對局中' : '等待入座';
        const privacyText = r.isPrivate ? ' · 私密房' : '';

        let actionHtml = '';
        if (savedToken) {
          actionHtml = `<button type="button" class="btn-compact btn-rejoin" data-rejoin="${r.roomId}">回到牌桌</button>`;
        } else if (r.status === 'LOBBY' && r.playerCount < r.maxPlayers) {
          const codeField = r.isPrivate
            ? `<input type="text" class="table-code-input" data-code-for="${r.roomId}" placeholder="邀請碼" maxlength="12" />`
            : '';
          actionHtml = `${codeField}<button type="button" class="btn-compact" data-join-room="${r.roomId}" data-private="${r.isPrivate ? '1' : '0'}">加入牌桌</button>`;
        } else {
          actionHtml = `<span class="muted">${r.status === 'PLAYING' ? '進行中' : '已滿'}</span>`;
        }

        return `<div class="table-card ${savedToken ? 'is-mine' : ''}">
          <div class="table-info">
            <div class="table-title">${escapeHtml(r.roomName)}（${r.roomId}）</div>
            <div class="table-meta">${r.playerCount} / ${r.maxPlayers} 人 · ${statusText}${privacyText}</div>
            <div class="table-meta">${names}</div>
          </div>
          <div class="table-actions">${actionHtml}</div>
        </div>`;
      })
      .join('');

    host.querySelectorAll('[data-rejoin]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rid = btn.dataset.rejoin;
        const tok = loadSeat(rid);
        if (tok) enterRoom(rid, tok);
      });
    });

    host.querySelectorAll('[data-join-room]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const rid = btn.dataset.joinRoom;
        const isPriv = btn.dataset.private === '1';
        const name = ($('lobbyNickname').value || $('createPlayerName').value || '').trim();
        if (!name) {
          showToast('請先輸入你的稱呼。');
          $('lobbyNickname').focus();
          return;
        }
        let inviteCode = '';
        if (isPriv) {
          const inp = host.querySelector(`[data-code-for="${rid}"]`);
          inviteCode = (inp?.value || '').trim().toUpperCase();
          if (!inviteCode) {
            showToast('此為私密房，請輸入邀請碼。');
            inp?.focus();
            return;
          }
        }
        try {
          localStorage.setItem(PLAYER_NAME_KEY, name);
          $('createPlayerName').value = name;
          const joined = await apiFetch(`/api/rooms/${encodeURIComponent(rid)}/join`, {
            method: 'POST',
            body: JSON.stringify({ name, inviteCode: inviteCode || undefined }),
          });
          await enterRoom(rid, joined.seatToken);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  } catch {
    host.innerHTML = `<p class="muted">無法載入牌桌列表，請稍候再試。</p>`;
  }
}

async function enterRoom(roomId, token) {
  stopLobbyPolling();
  activeRoomId = roomId.toUpperCase();
  activeToken = token;
  if (token) saveSeat(activeRoomId, token);
  setUrlRoom(activeRoomId);

  try {
    const view = await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/state`);
    renderView(view);
    startPolling();
  } catch (err) {
    showToast(err.message);
    if (err.status === 404) {
      clearSeat(activeRoomId);
      activeRoomId = null;
      activeToken = null;
      setUrlRoom(null);
      showEntryForms();
    }
  }
}

function showEntryForms() {
  stopPolling();
  $('lobbyView').hidden = false;
  $('gameView').hidden = true;
  $('entryForms').hidden = false;
  $('waitingRoom').hidden = true;
  $('topbarMeta').hidden = true;
  $('openVerifyBtn').hidden = true;
  startLobbyPolling();
}

function getOpenSlotSet(view) {
  const set = new Set();
  if (!view.isYourTurn || !view.phase.startsWith('PLACEMENT_')) return set;
  const placeMove = (view.legalMoves || []).find((m) => m.type === 'PLACE');
  if (placeMove && Array.isArray(placeMove.slots)) {
    for (const s of placeMove.slots) set.add(s.slotId);
  }
  return set;
}

function renderView(view) {
  latestView = view;
  notifyEmbedParent(view);
  const pub = view.publicState;
  const priv = view.privateState;

  $('topbarMeta').hidden = false;
  $('metaRoom').textContent = `房間 ${pub.roomId}`;
  $('metaRound').textContent = `回合 ${pub.round}`;
  $('metaPhase').textContent = PHASE_LABELS[pub.phase] || pub.phase;
  $('openVerifyBtn').hidden = pub.ledger.length === 0 && !pub.currentRound;

  if (pub.status === 'LOBBY') {
    $('lobbyView').hidden = false;
    $('gameView').hidden = true;
    $('entryForms').hidden = true;
    $('waitingRoom').hidden = false;

    const isPrivate = Boolean(pub.isPrivate);
    const inviteCode = isPrivate ? (priv?.inviteCode || '') : '';
    const baseQuery = inviteCode ? `room=${pub.roomId}&code=${inviteCode}` : `room=${pub.roomId}`;
    $('waitingRoomTitle').textContent = pub.roomName;
    $('waitingRoomSub').textContent = isPrivate && inviteCode
      ? `房號 ${pub.roomId} · 邀請碼 ${inviteCode} · ${pub.players.length} / ${pub.maxPlayers} 人`
      : `房號 ${pub.roomId} · ${pub.players.length} / ${pub.maxPlayers} 人`;
    $('humanInviteInput').value = `${window.location.origin}/?${baseQuery}`;
    $('waitingPrivacyNote').textContent = isPrivate
      ? '這是私密牌桌，好友需要透過含邀請碼的連結或輸入邀請碼才能入座。'
      : '這是公開牌桌，空間內的朋友也可以直接從大廳點擊入座。';

    $('lobbySeatList').innerHTML = pub.players
      .map((p) => {
        const role = p.isBot ? '電腦 AI' : '真人玩家';
        const mine = priv && priv.playerId === p.playerId ? '（你）' : '';
        return `<div class="lobby-seat-row">
          <span class="lobby-seat-left">
            <span class="color-dot" style="background:${p.color}"></span>
            <span>${escapeHtml(p.name)}${mine}</span>
          </span>
          <span class="muted">${role}</span>
        </div>`;
      })
      .join('');

    $('addBotBtn').disabled = pub.players.length >= pub.maxPlayers;
    $('startGameBtn').disabled = pub.players.length < pub.minPlayers;
    $('waitingHint').textContent =
      pub.players.length < pub.minPlayers
        ? `還差 ${pub.minPlayers - pub.players.length} 位玩家即可開局，可先加入電腦 AI 補位。`
        : '人數已足夠，隨時可以開局。';
    return;
  }

  $('lobbyView').hidden = true;
  $('gameView').hidden = false;

  renderTurnBanner(view);
  renderBoardHud(view);
  renderVisualBoard(view);
  renderActionPanel(view);
  renderPlayersList(view);
  renderStandings(view);
  renderTalk(pub.talk);
  renderLedger(pub.ledger);
}

function renderTurnBanner(view) {
  const banner = $('turnBanner');
  if (!view.isYourTurn || view.status !== 'IN_PROGRESS') {
    banner.hidden = true;
    return;
  }
  const map = {
    AUCTION: '請在右側暗標競標港務長（出價上限含未抵押股票可借額度）。',
    HARBOR_MASTER_SETUP: '你是港務長！請在右側挑選 3 艘船與起點（總和 9）。',
    PLACEMENT_1: '點擊棋盤亮起的空位，或拖曳上方人偶放上棋盤。',
    PLACEMENT_2: '點擊棋盤亮起的空位，或拖曳上方人偶放上棋盤。',
    PLACEMENT_3: '點擊棋盤亮起的空位，或拖曳上方人偶放上棋盤。',
    PLACEMENT_4: '最後一輪放棋！點擊亮起的空位或拖曳人偶。',
    PIRATE_BOARDING: '第 2 次擲骰有船停在 13 格，請決定免費登船或留守海盜船。',
    PILOT_ACTION: '你是領航員，請在右側調整未進港船隻的位置。',
    PIRATE_ACTION: '你是海盜船長，請逐艘決定被掠奪船隻進港口或修船廠。',
  };
  $('turnBannerTitle').textContent = `輪到你：${PHASE_LABELS[view.phase] || view.phase}`;
  $('turnBannerDesc').textContent = map[view.phase] || '';
  banner.hidden = false;
}

function renderBoardHud(view) {
  const pub = view.publicState;
  const cr = pub.currentRound;
  const lastRoll = cr?.rolls?.[cr.rolls.length - 1];

  const diceBox = $('diceBalls');
  if (lastRoll && cr.goods.length === 3) {
    diceBox.innerHTML = lastRoll.dice
      .map((val, idx) => {
        const g = GOODS_META[cr.goods[idx]];
        return `<span class="die-chip" style="background:${g.color}">${g.name} ${val}</span>`;
      })
      .join('');
  } else {
    diceBox.innerHTML = `<span class="muted">等待擲骰</span>`;
  }

  const me = view.privateState ? pub.players.find((p) => p.playerId === view.privateState.playerId) : null;
  const tray = $('trayPieces');
  if (me && pub.status === 'IN_PROGRESS') {
    const pieces = [];
    for (let i = 0; i < me.meeplesLeft; i++) {
      pieces.push(
        `<div class="tray-meeple" draggable="${view.isYourTurn && view.phase.startsWith('PLACEMENT_')}" title="拖曳到棋盤空位">${meepleSvg(me.color, 26)}</div>`
      );
    }
    tray.innerHTML = pieces.length ? pieces.join('') : `<span class="muted">已放完</span>`;
  } else {
    tray.innerHTML = `<span class="muted">-</span>`;
  }
}

function renderTrackTicks() {
  const host = $('trackLabels');
  if (host.dataset.ready === '1') return;
  const items = [];
  for (let p = 0; p <= 13; p++) {
    items.push(`<span class="track-tick ${p === 13 ? 'is-reef' : ''}" style="top:${lanePercentY(p)}%">${p}</span>`);
  }
  items.push(`<div class="harbor-line-bar" style="top:${lanePercentY(13.5)}%"></div>`);
  items.push(`<span class="track-tick is-reef" style="top:${lanePercentY(14)}%">進港</span>`);
  host.innerHTML = items.join('');
  host.dataset.ready = '1';
}

function renderSlotButton(slotId, title, sub, occupantPlayer, isOpen) {
  const tokenHtml = occupantPlayer
    ? `<span class="slot-token" title="${escapeHtml(occupantPlayer.name)}">${meepleSvg(occupantPlayer.color, 20)}</span>`
    : '';
  return `<button type="button" class="board-slot ${isOpen ? 'is-open' : ''}" data-slot="${slotId}" ${isOpen ? '' : 'tabindex="-1"'}>
    <span class="slot-meta">
      <span class="slot-title">${title}</span>
      <span class="slot-sub">${sub}</span>
    </span>
    ${tokenHtml}
  </button>`;
}

function renderVisualBoard(view) {
  renderTrackTicks();
  const pub = view.publicState;
  const cr = pub.currentRound;
  const openSet = getOpenSlotSet(view);
  const playerById = new Map(pub.players.map((p) => [p.playerId, p]));
  const occ = (slotId) => (cr?.slots?.[slotId] ? playerById.get(cr.slots[slotId]) : null);

  // Upper-Left Piers: Harbor A/B/C
  $('harborZone').innerHTML = [
    renderSlotButton('harbor:A', '港口 A', '付 4 / 賺 6', occ('harbor:A'), openSet.has('harbor:A')),
    renderSlotButton('harbor:B', '港口 B', '付 3 / 賺 8', occ('harbor:B'), openSet.has('harbor:B')),
    renderSlotButton('harbor:C', '港口 C', '付 2 / 賺 15', occ('harbor:C'), openSet.has('harbor:C')),
  ].join('');

  // Upper-Right Piers: Shipyard A/B/C
  $('shipyardZone').innerHTML = [
    renderSlotButton('shipyard:A', '修船廠 A', '付 4 / 賺 6', occ('shipyard:A'), openSet.has('shipyard:A')),
    renderSlotButton('shipyard:B', '修船廠 B', '付 3 / 賺 8', occ('shipyard:B'), openSet.has('shipyard:B')),
    renderSlotButton('shipyard:C', '修船廠 C', '付 2 / 賺 15', occ('shipyard:C'), openSet.has('shipyard:C')),
  ].join('');

  // Lower-Left Shore: Pirate & Pilots
  $('leftShoreZone').innerHTML = `
    <div class="shore-card">
      <div class="shore-heading">海盜船（第 13 格劫船）</div>
      ${renderSlotButton('pirate:0', '海盜船長', '付 5', occ('pirate:0'), openSet.has('pirate:0'))}
      ${renderSlotButton('pirate:1', '海盜船員', '付 5', occ('pirate:1'), openSet.has('pirate:1'))}
    </div>
    <div class="shore-card">
      <div class="shore-heading">領航員（擲骰 3 前調整）</div>
      ${renderSlotButton('pilot:small', '小領航員 ±1', '付 2', occ('pilot:small'), openSet.has('pilot:small'))}
      ${renderSlotButton('pilot:big', '大領航員 ±2', '付 5', occ('pilot:big'), openSet.has('pilot:big'))}
    </div>
  `;

  // Lower-Right Shore: Insurance & Black Market Price Track
  $('insuranceSlotHost').innerHTML = `
    <div class="shore-card">
      <div class="shore-heading">保險代理</div>
      ${renderSlotButton('insurance:0', '保險屋', '領 +₱10', occ('insurance:0'), openSet.has('insurance:0'))}
    </div>
  `;

  $('marketBoard').innerHTML = `
    <div class="shore-heading">黑市股價</div>
    <div class="market-grid">
      ${GOOD_IDS.map((gid) => {
        const g = GOODS_META[gid];
        const cur = pub.marketPrices[gid] || 0;
        return `<div class="market-col">
          <div class="market-col-head" style="background:${g.color}">${g.shortName}</div>
          ${PRICE_TRACK.map((step) => {
            const active = cur === step;
            return `<div class="market-step ${active ? 'is-active' : ''}" style="${active ? `background:${g.color}` : ''}">${step}</div>`;
          }).join('')}
        </div>`;
      }).join('')}
    </div>
  `;

  // Gliding Boats inside the 3 sea lanes
  const lanesHost = $('lanesLayer');
  if (!cr || cr.goods.length === 0) {
    lanesHost.innerHTML = '';
  } else {
    const laneCenters = ['17%', '50%', '83%'];
    // Reuse DOM nodes by good ID so CSS top transition smoothly glides!
    const existing = new Map();
    lanesHost.querySelectorAll('.boat-entity').forEach((el) => existing.set(el.dataset.good, el));
    const keep = new Set();

    cr.goods.forEach((good, idx) => {
      keep.add(good);
      const g = GOODS_META[good];
      const pos = cr.positions[good] ?? 0;
      const topPct = lanePercentY(pos);

      let el = existing.get(good);
      if (!el) {
        el = document.createElement('div');
        el.className = 'boat-entity';
        el.dataset.good = good;
        lanesHost.appendChild(el);
      }
      el.style.left = laneCenters[idx];
      el.style.top = `${topPct}%`;

      const seatsHtml = g.seats
        .map((cost, sIdx) => {
          const slotId = `boat:${good}:${sIdx}`;
          const occupant = occ(slotId);
          const isOpen = openSet.has(slotId);
          return `<button type="button" class="boat-seat-btn ${isOpen ? 'is-open' : ''}" data-slot="${slotId}" title="${g.name} 船位 ${sIdx + 1}（成本 ${cost}）">
            ${occupant ? meepleSvg(occupant.color, 18) : `₱${cost}`}
          </button>`;
        })
        .join('');

      el.innerHTML = `
        <div class="boat-hull" style="background:${g.color}">
          <span class="boat-name">${g.name}</span>
          <div class="boat-seats">${seatsHtml}</div>
        </div>
        <span class="boat-pos-tag">${pos >= 14 ? '進港' : pos}</span>
      `;
    });

    for (const [gid, el] of existing) {
      if (!keep.has(gid)) el.remove();
    }
  }

  // Bind click & drag-drop handlers to all open slots
  $('boardCanvas').querySelectorAll('[data-slot].is-open').forEach((btn) => {
    btn.addEventListener('click', () => placeMeeple(btn.dataset.slot));
    btn.addEventListener('dragover', (e) => {
      e.preventDefault();
      btn.classList.add('is-dragover');
    });
    btn.addEventListener('dragleave', () => btn.classList.remove('is-dragover'));
    btn.addEventListener('drop', (e) => {
      e.preventDefault();
      btn.classList.remove('is-dragover');
      placeMeeple(btn.dataset.slot);
    });
  });
}

async function placeMeeple(slotId) {
  await submitMove({ type: 'PLACE', slotId });
}

function renderLoanControlsHtml(priv, myCash) {
  if (!priv) return '';
  const canBorrow = (priv.unmortgagedCount || 0) > 0;
  const canRedeem = (priv.mortgagedCount || 0) > 0 && myCash >= 15;
  if (!canBorrow && !canRedeem) return '';
  return `<div class="action-btn-row" style="margin-top:8px;">
    ${canBorrow ? `<button type="button" class="btn-secondary" id="loanBtn">抵押股票借 +₱12（可押 ${priv.unmortgagedCount} 張）</button>` : ''}
    ${canRedeem ? `<button type="button" class="btn-secondary" id="redeemBtn">贖回股票 -₱15（已押 ${priv.mortgagedCount} 張）</button>` : ''}
  </div>`;
}

function bindLoanControls() {
  const loanBtn = $('loanBtn');
  if (loanBtn) loanBtn.addEventListener('click', () => submitMove({ type: 'TAKE_LOAN' }));
  const redeemBtn = $('redeemBtn');
  if (redeemBtn) redeemBtn.addEventListener('click', () => submitMove({ type: 'REDEEM_LOAN' }));
}

function renderActionPanel(view) {
  const box = $('actionPanelContent');
  const pub = view.publicState;
  const priv = view.privateState;

  if (pub.status === 'FINISHED') {
    box.innerHTML = `<h2 class="section-heading">對局已結束</h2><p class="muted">請查看左側最終淨資產結算表。</p>`;
    return;
  }
  if (!priv) {
    box.innerHTML = `<h2 class="section-heading">觀戰模式</h2><p class="muted">你目前未入座此房間。</p>`;
    return;
  }

  const mePub = pub.players.find((p) => p.playerId === priv.playerId);
  const myCash = mePub?.cash ?? 0;
  const loanHtml = renderLoanControlsHtml(priv, myCash);

  const key = `${pub.round}:${pub.phase}:${view.isYourTurn}:${priv.myBid}:${pub.currentRound?.activePlayerId}:${myCash}:${priv.unmortgagedCount}:${priv.mortgagedCount}`;
  if (key === lastActionKey && !pub.phase.startsWith('PLACEMENT_')) {
    return;
  }
  lastActionKey = key;

  if (pub.phase === 'AUCTION') {
    if (!view.isYourTurn) {
      box.innerHTML = `<h2 class="section-heading">已完成競標</h2><p class="muted">你出價 ₱${priv.myBid ?? 0}，等待其他船長暗標（${pub.currentRound.bidCount} / ${pub.currentRound.totalPlayers}）。</p>${loanHtml}`;
      bindLoanControls();
      return;
    }
    const maxBid = view.legalMoves.find((m) => m.type === 'BID')?.maxBid ?? 0;
    if (draftBid === null || draftBid > maxBid) draftBid = Math.min(3, maxBid);
    box.innerHTML = `
      <h2 class="section-heading">暗標競標港務長</h2>
      <p class="muted" style="margin-bottom:10px;">最高價者成為本回合港務長（可出 0 到 ${maxBid}，含可抵押股票額度）。</p>
      <div class="bid-row">
        <input type="number" id="bidInput" min="0" max="${maxBid}" step="1" value="${draftBid}" />
        <button type="button" class="btn-primary" id="submitBidBtn" style="width:auto;flex:1;">送出出價</button>
      </div>
      ${loanHtml}
    `;
    $('bidInput').addEventListener('input', (e) => {
      draftBid = Math.max(0, Math.min(maxBid, parseInt(e.target.value, 10) || 0));
    });
    $('submitBidBtn').addEventListener('click', () => {
      submitMove({ type: 'BID', bid: Math.max(0, Math.min(maxBid, parseInt($('bidInput').value, 10) || 0)) });
      draftBid = null;
    });
    bindLoanControls();
    return;
  }

  if (pub.phase === 'HARBOR_MASTER_SETUP') {
    if (!view.isYourTurn) {
      box.innerHTML = `<h2 class="section-heading">等待港務長整備</h2><p class="muted">港務長正在挑選本回合出航的 3 艘貨船與起點。</p>${loanHtml}`;
      bindLoanControls();
      return;
    }
    const setupMove = view.legalMoves.find((m) => m.type === 'SETUP');
    const buyable = setupMove?.buyableStocks || [];
    box.innerHTML = `
      <h2 class="section-heading">港務長整備</h2>
      <p class="muted" style="margin-bottom:8px;">勾選 3 種出航貨物，並分配起點（每艘 0 到 5，總和必須等於 9）。</p>
      <div class="good-checks">
        ${GOOD_IDS.map((gid) => {
          const checked = draftSetupGoods.includes(gid) ? 'checked' : '';
          return `<label class="good-check">
            <input type="checkbox" name="setupGood" value="${gid}" ${checked} />
            <span class="color-dot" style="background:${GOODS_META[gid].color}"></span>
            <span>${GOODS_META[gid].name}</span>
          </label>`;
        }).join('')}
      </div>
      <div class="setup-grid" id="setupPosGrid">
        ${draftSetupGoods.map((gid) => `
          <div class="setup-row">
            <span>${GOODS_META[gid].name} 起點</span>
            <input type="number" class="setup-pos-input" data-good="${gid}" min="0" max="5" value="${draftSetupPos[gid] ?? 3}" />
          </div>
        `).join('')}
      </div>
      <label class="field">
        <span>選購 1 張股票（可選）</span>
        <select id="setupStockSelect">
          <option value="">不購買</option>
          ${buyable.map((b) => `<option value="${b.good}" ${draftSetupStock === b.good ? 'selected' : ''}>${b.name}（₱${b.price}）</option>`).join('')}
        </select>
      </label>
      <button type="button" class="btn-primary" id="submitSetupBtn">確認出航</button>
      ${loanHtml}
    `;
    box.querySelectorAll('input[name="setupGood"]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const picked = Array.from(box.querySelectorAll('input[name="setupGood"]:checked')).map((el) => el.value);
        if (picked.length > 3) {
          cb.checked = false;
          showToast('最多只能選 3 種貨物出航。');
          return;
        }
        draftSetupGoods = picked;
        if (picked.length === 3) {
          draftSetupPos = { [picked[0]]: 3, [picked[1]]: 3, [picked[2]]: 3 };
        }
        lastActionKey = '';
        renderActionPanel(view);
      });
    });
    box.querySelectorAll('.setup-pos-input').forEach((inp) => {
      inp.addEventListener('input', () => {
        draftSetupPos[inp.dataset.good] = Math.max(0, Math.min(5, parseInt(inp.value, 10) || 0));
      });
    });
    $('setupStockSelect').addEventListener('change', (e) => {
      draftSetupStock = e.target.value;
    });
    $('submitSetupBtn').addEventListener('click', () => {
      if (draftSetupGoods.length !== 3) {
        showToast('請剛好勾選 3 種貨物出航。');
        return;
      }
      const positions = {};
      let sum = 0;
      for (const g of draftSetupGoods) {
        const v = Number(draftSetupPos[g] ?? 0);
        positions[g] = v;
        sum += v;
      }
      if (sum !== 9) {
        showToast(`起始位置總和必須是 9（目前 ${sum}）。`);
        return;
      }
      const stockChoice = draftSetupStock || null;
      draftSetupStock = '';
      submitMove({
        type: 'SETUP',
        goods: draftSetupGoods,
        positions,
        buyStock: stockChoice,
      });
    });
    bindLoanControls();
    return;
  }

  if (pub.phase.startsWith('PLACEMENT_')) {
    if (!view.isYourTurn) {
      const activeP = pub.players.find((p) => p.playerId === pub.currentRound?.activePlayerId);
      box.innerHTML = `<h2 class="section-heading">${PHASE_LABELS[pub.phase] || pub.phase}</h2><p class="muted">等待 ${escapeHtml(activeP?.name || '其他玩家')} 放置棋子。</p>${loanHtml}`;
      bindLoanControls();
      return;
    }
    const blindHint = priv.isBlindPassenger
      ? `<p class="muted" style="color:var(--accent-strong,#b45309);margin-bottom:6px;">偷渡客模式：無現金且無可抵押股票，可免費登上未進港船隻的下一個空位。</p>`
      : '';
    box.innerHTML = `
      <h2 class="section-heading">${PHASE_LABELS[pub.phase] || pub.phase}</h2>
      ${blindHint}
      <p class="muted">直接點擊棋盤上亮起的空位，或將上方木頭人偶拖曳至該格位。注意：選擇放棄後本回合剩餘派遣輪皆不可再放棋。</p>
      <div class="action-btn-row">
        <button type="button" class="btn-secondary" id="passTurnBtn">放棄本回合放棋</button>
      </div>
      ${loanHtml}
    `;
    $('passTurnBtn').addEventListener('click', () => submitMove({ type: 'PASS' }));
    bindLoanControls();
    return;
  }

  if (pub.phase === 'PIRATE_BOARDING') {
    if (!view.isYourTurn) {
      box.innerHTML = `<h2 class="section-heading">等待海盜登船</h2><p class="muted">第 2 次擲骰有船停在 13 格，海盜正在決定是否免費登船。</p>${loanHtml}`;
      bindLoanControls();
      return;
    }
    const targets = pub.currentRound.boardingTargets || [];
    box.innerHTML = `
      <h2 class="section-heading">海盜登船（免費）</h2>
      <p class="muted" style="margin-bottom:8px;">可免費登上停在 13 格且有空位的船，或留在海盜船等待第 3 次擲骰掠奪。</p>
      <label class="field">
        <span>選擇登船目標</span>
        <select id="boardGood">${targets.map((g) => `<option value="${g}">${GOODS_META[g].name}（貨值 ₱${GOODS_META[g].cargo}）</option>`).join('')}</select>
      </label>
      <div class="action-btn-row">
        <button type="button" class="btn-primary" id="pirateBoardBtn">免費登船</button>
        <button type="button" class="btn-secondary" id="pirateStayBtn">留在海盜船</button>
      </div>
      ${loanHtml}
    `;
    $('pirateBoardBtn').addEventListener('click', () =>
      submitMove({ type: 'PIRATE_BOARD', decision: 'BOARD', good: $('boardGood').value })
    );
    $('pirateStayBtn').addEventListener('click', () => submitMove({ type: 'PIRATE_BOARD', decision: 'STAY' }));
    bindLoanControls();
    return;
  }

  if (pub.phase === 'PILOT_ACTION') {
    if (!view.isYourTurn) {
      box.innerHTML = `<h2 class="section-heading">等待領航員</h2><p class="muted">領航員正在調整未進港船隻的位置（小領航員先、大領航員後）。</p>${loanHtml}`;
      bindLoanControls();
      return;
    }
    const pm = view.legalMoves.find((m) => m.type === 'PILOT');
    const maxSteps = pm?.maxSteps || 1;
    const movable = (pm?.goods || []).length
      ? pm.goods
      : pub.currentRound.goods
          .filter((g) => (pub.currentRound.positions[g] ?? 0) < 14)
          .map((g) => ({ good: g, name: GOODS_META[g].name, pos: pub.currentRound.positions[g] }));

    const boatOptions = movable.map((b) => `<option value="${b.good}">${b.name}（目前 ${b.pos}）</option>`).join('');
    const splitHtml =
      maxSteps === 2 && movable.length >= 2
        ? `<label class="field check-field" style="margin:6px 0;">
            <input type="checkbox" id="pilotSplitMode" />
            <span>改為移動 2 艘船各 ±1 格</span>
          </label>
          <div id="pilotSecondRow" hidden>
            <label class="field">
              <span>第 2 艘船</span>
              <select id="pilotGood2">${boatOptions}</select>
            </label>
            <label class="field">
              <span>第 2 艘移動</span>
              <select id="pilotDelta2">
                <option value="1">+1</option>
                <option value="-1">-1</option>
              </select>
            </label>
          </div>`
        : '';

    box.innerHTML = `
      <h2 class="section-heading">${maxSteps === 1 ? '小領航員調整（±1）' : '大領航員調整（±2）'}</h2>
      <p class="muted" style="margin-bottom:8px;">僅可移動尚未進港的船隻；移動到 14 即立即進港。</p>
      <label class="field">
        <span>選擇船隻</span>
        <select id="pilotGood">${boatOptions}</select>
      </label>
      <label class="field">
        <span id="pilotDeltaLabel">移動格數</span>
        <select id="pilotDelta">
          ${Array.from({ length: maxSteps * 2 + 1 }, (_, i) => i - maxSteps)
            .map((d) => `<option value="${d}" ${d === maxSteps ? 'selected' : ''}>${d > 0 ? `+${d}` : d}</option>`)
            .join('')}
        </select>
      </label>
      ${splitHtml}
      <button type="button" class="btn-primary" id="submitPilotBtn">執行調整</button>
      ${loanHtml}
    `;

    const splitCb = $('pilotSplitMode');
    if (splitCb) {
      if (movable.length >= 2) $('pilotGood2').value = movable[1].good;
      splitCb.addEventListener('change', () => {
        const split = splitCb.checked;
        $('pilotSecondRow').hidden = !split;
        $('pilotDelta').innerHTML = split
          ? `<option value="1" selected>+1</option><option value="-1">-1</option>`
          : Array.from({ length: maxSteps * 2 + 1 }, (_, i) => i - maxSteps)
              .map((d) => `<option value="${d}" ${d === maxSteps ? 'selected' : ''}>${d > 0 ? `+${d}` : d}</option>`)
              .join('');
      });
    }

    $('submitPilotBtn').addEventListener('click', () => {
      if (movable.length === 0) {
        submitMove({ type: 'PILOT', moves: [] });
        return;
      }
      if (splitCb && splitCb.checked) {
        const g1 = $('pilotGood').value;
        const d1 = Number($('pilotDelta').value);
        const g2 = $('pilotGood2').value;
        const d2 = Number($('pilotDelta2').value);
        submitMove({ type: 'PILOT', moves: [{ good: g1, delta: d1 }, { good: g2, delta: d2 }] });
        return;
      }
      const good = $('pilotGood').value;
      const delta = Number($('pilotDelta').value);
      submitMove({ type: 'PILOT', moves: delta === 0 ? [] : [{ good, delta }] });
    });
    bindLoanControls();
    return;
  }

  if (pub.phase === 'PIRATE_ACTION') {
    if (!view.isYourTurn) {
      box.innerHTML = `<h2 class="section-heading">等待海盜船長</h2><p class="muted">有船隻在第 3 次擲骰停在暗礁第 13 格，海盜正在決定掠奪去向。</p>${loanHtml}`;
      bindLoanControls();
      return;
    }
    const targets = pub.currentRound.pirateTargets || [];
    box.innerHTML = `
      <h2 class="section-heading">海盜掠奪（13 格）</h2>
      <p class="muted" style="margin-bottom:8px;">海盜將平分所有被掠奪船隻貨值；請為每艘船決定送往港口（漲價）或修船廠（不漲價）。</p>
      ${targets
        .map(
          (g) => `<label class="field">
            <span>${GOODS_META[g].name}（貨值 ₱${GOODS_META[g].cargo}）</span>
            <select class="pirate-dec-select" data-good="${g}">
              <option value="HARBOR">送往港口（漲價）</option>
              <option value="SHIPYARD">送往修船廠（不漲價）</option>
            </select>
          </label>`
        )
        .join('')}
      <button type="button" class="btn-primary" id="pirateConfirmBtn">確認掠奪去向</button>
      ${loanHtml}
    `;
    $('pirateConfirmBtn').addEventListener('click', () => {
      const decisions = {};
      box.querySelectorAll('.pirate-dec-select').forEach((sel) => {
        decisions[sel.dataset.good] = sel.value;
      });
      submitMove({ type: 'PIRATE', decisions });
    });
    bindLoanControls();
  }
}

function renderPlayersList(view) {
  const pub = view.publicState;
  const priv = view.privateState;
  $('playersList').innerHTML = pub.players
    .map((p) => {
      const isMe = Boolean(priv && priv.playerId === p.playerId);
      const visibleShares = p.shares || (isMe ? priv.myShares : null);
      let sharesText;
      if (visibleShares) {
        const list = GOOD_IDS.filter((g) => (visibleShares[g] || 0) > 0)
          .map((g) => {
            const total = visibleShares[g];
            const m = isMe ? priv.myMortgagedShares?.[g] || 0 : 0;
            return m > 0 ? `${GOODS_META[g].name}${total}(押${m})` : `${GOODS_META[g].name}${total}`;
          })
          .join('、');
        sharesText = `持股：${list || '無'}`;
      } else {
        sharesText = `持股：${p.shareCount ?? 0} 張（隱藏）`;
      }
      const role = p.isHarborMaster ? ' · 港務長' : p.isBot ? ' · 電腦 AI' : '';
      const passTag = p.hasPassed ? ' · 已放棄放棋' : '';
      return `<div class="player-row ${p.isActive ? 'is-active' : ''}">
        <div class="player-top">
          <span class="player-name"><span class="color-dot" style="background:${p.color}"></span>${escapeHtml(p.name)}${role}${passTag}</span>
          <span class="player-cash">₱${p.cash}</span>
        </div>
        <div class="player-meta">餘 ${p.meeplesLeft} 棋 · 抵押 ${p.loans} 張 · ${sharesText}</div>
      </div>`;
    })
    .join('');
}

function renderStandings(view) {
  const pub = view.publicState;
  const panel = $('standingsPanel');
  if (pub.status !== 'FINISHED' || !pub.standings) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  $('standingsBody').innerHTML = pub.standings
    .map(
      (s) => `<tr>
        <td>${s.rank}</td>
        <td><span class="color-dot" style="background:${s.color};margin-right:6px"></span><strong>${escapeHtml(s.name)}</strong></td>
        <td>₱${s.cash}</td>
        <td>₱${s.stockValue}</td>
        <td>-₱${s.loanDebt}</td>
        <td><strong>₱${s.netWorth}</strong></td>
      </tr>`
    )
    .join('');
}

function renderTalk(talks) {
  const list = $('talkList');
  if (!talks || talks.length === 0) {
    list.innerHTML = `<p class="muted">目前尚未有人發言。</p>`;
    return;
  }
  list.innerHTML = talks
    .map(
      (t) => `<div class="talk-item">
        <div class="talk-meta"><strong>${escapeHtml(t.playerName)}</strong><span>回合 ${t.round}</span></div>
        <p class="talk-msg">${escapeHtml(t.message)}</p>
      </div>`
    )
    .join('');
  list.scrollTop = list.scrollHeight;
}

function renderLedger(ledger) {
  const list = $('ledgerList');
  if (!ledger || ledger.length === 0) {
    list.innerHTML = `<p class="muted">第一回合結算後會顯示分紅與骰子記錄。</p>`;
    return;
  }
  list.innerHTML = [...ledger]
    .reverse()
    .map((entry) => {
      const arrived = entry.arrivedGoods.map((g) => GOODS_META[g].name).join('、') || '無';
      const rows = entry.results
        .map((r) => `<div>${escapeHtml(r.name)}：<strong>${r.delta >= 0 ? `+₱${r.delta}` : `-₱${Math.abs(r.delta)}`}</strong>（現有 ₱${r.cashAfter}）</div>`)
        .join('');
      return `<div class="ledger-round">
        <div class="ledger-head"><strong>第 ${entry.round} 回合</strong><span>進港：${arrived}</span></div>
        ${rows}
      </div>`;
    })
    .join('');
}

async function submitMove(action) {
  if (!activeRoomId || !latestView) return;
  try {
    const idem = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const data = await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/move`, {
      method: 'POST',
      body: JSON.stringify({
        expectedStateVersion: latestView.stateVersion,
        idempotencyKey: idem,
        action,
      }),
    });
    lastActionKey = '';
    renderView(data);
  } catch (err) {
    showToast(err.message);
    if (err.data?.stateVersion) {
      const refreshed = await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/state`).catch(() => null);
      if (refreshed) {
        lastActionKey = '';
        renderView(refreshed);
      }
    }
  }
}

async function sha256HexClient(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacDieClient(keyHex, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return (parseInt(hex.slice(0, 8), 16) % 6) + 1;
}

async function openVerifyModal() {
  const modal = $('verifyModal');
  const box = $('verifyResultsList');
  box.innerHTML = `<p class="muted">正在驗證…</p>`;
  modal.showModal();
  const pub = latestView?.publicState;
  if (!pub) return;

  const items = [];
  if (pub.currentRound) {
    items.push(`<div class="verify-item"><strong>第 ${pub.currentRound.round} 回合（進行中）</strong><div class="muted">rngCommitment：${escapeHtml(pub.currentRound.rngCommitment)}</div></div>`);
  }
  for (const entry of [...pub.ledger].reverse()) {
    const calcCommit = await sha256HexClient(entry.serverSeed);
    let rollsOk = calcCommit === entry.rngCommitment;
    for (const r of entry.rolls) {
      for (let i = 0; i < 3; i++) {
        const d = await hmacDieClient(entry.serverSeed, `${pub.roomId}:${entry.round}:${entry.publicSalt}:${r.rollNumber}:${i}`);
        if (d !== r.dice[i]) rollsOk = false;
      }
    }
    items.push(`<div class="verify-item">
      <strong>第 ${entry.round} 回合</strong> · <span class="${rollsOk ? 'verify-ok' : 'verify-fail'}">${rollsOk ? '全部 3 次擲骰驗證通過' : '驗證不符'}</span>
      <div class="muted">serverSeed：${escapeHtml(entry.serverSeed)}</div>
    </div>`);
  }
  box.innerHTML = items.join('') || `<p class="muted">尚無已結算回合。</p>`;
}

// Event bindings
$('homeLink').addEventListener('click', (e) => {
  e.preventDefault();
  stopPolling();
  activeRoomId = null;
  activeToken = null;
  latestView = null;
  setUrlRoom(null);
  showEntryForms();
});

$('refreshTablesBtn').addEventListener('click', () => loadOpenTables());
$('lobbyNickname').addEventListener('input', (e) => {
  const val = e.target.value.trim();
  if (val) localStorage.setItem(PLAYER_NAME_KEY, val);
  $('createPlayerName').value = e.target.value;
});
$('createPlayerName').addEventListener('input', (e) => {
  const val = e.target.value.trim();
  if (val) localStorage.setItem(PLAYER_NAME_KEY, val);
  $('lobbyNickname').value = e.target.value;
});

$('createRoomForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const playerName = $('createPlayerName').value.trim();
  const roomName = $('createRoomName').value.trim() || '馬尼拉港口局';
  const hostPasscode = $('createHostPasscode').value.trim();
  const isPrivate = $('createIsPrivate').checked;
  const maxPlayers = Number(document.querySelector('input[name="maxPlayers"]:checked')?.value || 4);
  try {
    const room = await apiFetch('/api/rooms', {
      method: 'POST',
      headers: { 'X-Host-Passcode': hostPasscode },
      body: JSON.stringify({ name: roomName, maxPlayers, hostPasscode, isPrivate }),
    });
    if (hostPasscode) localStorage.setItem(HOST_PASSCODE_KEY, hostPasscode);
    if (playerName) localStorage.setItem(PLAYER_NAME_KEY, playerName);
    const joined = await apiFetch(`/api/rooms/${room.roomId}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: playerName, inviteCode: room.inviteCode || undefined }),
    });
    await enterRoom(room.roomId, joined.seatToken);
  } catch (err) {
    showToast(err.message);
  }
});

$('leaveRoomBtn').addEventListener('click', () => {
  stopPolling();
  activeRoomId = null;
  activeToken = null;
  setUrlRoom(null);
  showEntryForms();
});

$('newGameBtn').addEventListener('click', () => {
  stopPolling();
  activeRoomId = null;
  activeToken = null;
  setUrlRoom(null);
  showEntryForms();
});

$('addBotBtn').addEventListener('click', async () => {
  if (!activeRoomId) return;
  try {
    const res = await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/add-bot`, { method: 'POST', body: JSON.stringify({}) });
    showToast(`已加入電腦 AI「${res.name}」`);
    renderView(await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/state`));
  } catch (err) {
    showToast(err.message);
  }
});

$('startGameBtn').addEventListener('click', async () => {
  if (!activeRoomId) return;
  try {
    await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/start`, { method: 'POST', body: JSON.stringify({}) });
    lastActionKey = '';
    renderView(await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/state`));
  } catch (err) {
    showToast(err.message);
  }
});

$('copyHumanInviteBtn').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('humanInviteInput').value).catch(() => {});
  showToast('已複製邀請連結');
});

$('talkForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('talkInput');
  const message = input.value.trim();
  if (!message || !activeRoomId) return;
  try {
    await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/talk`, { method: 'POST', body: JSON.stringify({ message }) });
    input.value = '';
    renderView(await apiFetch(`/api/rooms/${encodeURIComponent(activeRoomId)}/state`));
  } catch (err) {
    showToast(err.message);
  }
});

$('tabTalkBtn').addEventListener('click', () => {
  $('tabTalkBtn').classList.add('active');
  $('tabLedgerBtn').classList.remove('active');
  $('talkPane').hidden = false;
  $('ledgerPane').hidden = true;
});
$('tabLedgerBtn').addEventListener('click', () => {
  $('tabLedgerBtn').classList.add('active');
  $('tabTalkBtn').classList.remove('active');
  $('ledgerPane').hidden = false;
  $('talkPane').hidden = true;
});

$('openRulesBtn').addEventListener('click', () => $('rulesModal').showModal());
$('openVerifyBtn').addEventListener('click', openVerifyModal);
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => $(btn.dataset.close)?.close());
});

(function boot() {
  const savedPasscode = localStorage.getItem(HOST_PASSCODE_KEY);
  if (savedPasscode) $('createHostPasscode').value = savedPasscode;
  const savedName = localStorage.getItem(PLAYER_NAME_KEY);
  if (savedName) {
    $('lobbyNickname').value = savedName;
    $('createPlayerName').value = savedName;
  }

  const urlRoom = params.get('room')?.trim().toUpperCase();
  const urlCode = params.get('code')?.trim().toUpperCase();

  if (urlRoom) {
    const saved = loadSeat(urlRoom);
    if (saved) {
      enterRoom(urlRoom, saved);
      return;
    }
    // If opened via ?room=XXXX (& optional &code=YYYY) with a saved nickname, join automatically
    if (savedName) {
      apiFetch(`/api/rooms/${encodeURIComponent(urlRoom)}/join`, {
        method: 'POST',
        body: JSON.stringify({ name: savedName, inviteCode: urlCode || undefined }),
      })
        .then((joined) => enterRoom(urlRoom, joined.seatToken))
        .catch(() => startLobbyPolling());
      return;
    }
  }
  startLobbyPolling();
})();
