// server.js — Servidor WebSocket MMO do Ashes of War (pronto para Render.com + cliente no itch.io)
// Um único processo serve HTTP (health check / "acordar" o servidor) e WebSocket na mesma porta.
// No itch.io o jogo roda em HTTPS, então o cliente PRECISA usar wss://SEU-SERVICO.onrender.com
const http = require('http');
const { WebSocketServer } = require('ws');
const db = require('./database');

const PORT = Number(process.env.PORT || 8080);
const WORLD_LIMIT = 1680;          // 3,360m x 3,360m (15x15 chunks = 225x world!)
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 64);
const MAX_MSGS_PER_SEC = 75;       // suporta ~18 move/s + rajada de Minigun (~18 tiros/s) + chat
const HEARTBEAT_MS = 25000;        // derruba conexões mortas (aba fechada, wifi caiu)
const PVP_ENABLED = process.env.PVP_ENABLED === 'true'; // PvP desligado por padrão (Co-op PvE)

// Origens permitidas (opcional). Ex.: ALLOWED_ORIGINS="itch.zone,itch.io,localhost"
// Vazio = aceita qualquer origem.
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

let nextPlayerId = 1;
const players = new Map(); // ws -> playerState

// =========================================================================
// AUTHORITATIVE MMO ZOMBIE HORDE (100% synced positions, HP, variants & ragdoll across ALL clients!)
// =========================================================================
const SAFE_ZONE_X = -1344;
const SAFE_ZONE_Z = 0;
const SAFE_ZONE_RADIUS = 24.5;
const ZOMBIE_COUNT = 34;
const ZOMBIE_VARIANTS = ['civilian', 'survivor', 'worker', 'swat', 'street'];
let nextZombieId = 1;
const serverZombies = [];

function distToSafeZone(x, z) {
  return Math.hypot(x - SAFE_ZONE_X, z - SAFE_ZONE_Z);
}

function getServerDangerZone(x, z) {
  const warp = Math.sin(x * 0.0022) * 95 + Math.cos(z * 0.0025) * 95;
  const dist = distToSafeZone(x, z) + warp;
  if (dist < 480)  return { id: 'blue',   levelMin: 1,  levelMax: 10, hpMult: 0.92, dmgMult: 0.85, spdMult: 0.92 };
  if (dist < 960)  return { id: 'green',  levelMin: 11, levelMax: 20, hpMult: 1.25, dmgMult: 1.08, spdMult: 1.00 };
  if (dist < 1460) return { id: 'yellow', levelMin: 21, levelMax: 30, hpMult: 1.65, dmgMult: 1.26, spdMult: 1.08 };
  if (dist < 1980) return { id: 'orange', levelMin: 31, levelMax: 40, hpMult: 2.15, dmgMult: 1.50, spdMult: 1.15 };
  if (dist < 2520) return { id: 'red',    levelMin: 41, levelMax: 50, hpMult: 2.85, dmgMult: 1.82, spdMult: 1.22 };
  return           { id: 'purple', levelMin: 51, levelMax: 60, hpMult: 3.70, dmgMult: 2.20, spdMult: 1.28 };
}

function createServerZombie(x, z) {
  // Keep strictly outside West Safe Zone (r >= SAFE_ZONE_RADIUS + 3.5m)
  const r0 = distToSafeZone(x, z);
  if (r0 < SAFE_ZONE_RADIUS + 3.5) {
    const a = r0 > 0.1 ? Math.atan2(x - SAFE_ZONE_X, z - SAFE_ZONE_Z) : Math.random() * Math.PI * 2;
    x = SAFE_ZONE_X + Math.sin(a) * (SAFE_ZONE_RADIUS + 5.5);
    z = SAFE_ZONE_Z + Math.cos(a) * (SAFE_ZONE_RADIUS + 5.5);
  }
  const variant = ZOMBIE_VARIANTS[Math.floor(Math.random() * ZOMBIE_VARIANTS.length)];
  const roll = Math.random();
  const isCrawler = variant !== 'swat' && roll < 0.14;
  const isRunner = !isCrawler && (variant === 'street' ? Math.random() < 0.60 : roll < 0.40);
  const scale = Number((variant === 'swat' ? (1.06 + Math.random() * 0.08) : (isRunner ? 0.93 : (0.97 + Math.random() * 0.10))).toFixed(2));
  const dz = getServerDangerZone(x, z);
  const level = dz.levelMin + Math.floor(Math.random() * (dz.levelMax - dz.levelMin + 1));
  const levelRatio = (level - 1) / 59;
  const levelHpScale = 0.84 + levelRatio * 0.48;
  const levelDamageScale = 0.86 + levelRatio * 0.46;
  const levelSpeedScale = 0.92 + levelRatio * 0.18;
  const rawHp = variant === 'swat' ? 145 : (isRunner ? 75 : (isCrawler ? 60 : 100));
  const maxHp = Math.round(rawHp * dz.hpMult * levelHpScale);
  const baseSpeed = (isCrawler ? 1.35 : (variant === 'swat' ? 2.15 : (isRunner ? 4.35 : (2.25 + Math.random() * 0.60)))) * dz.spdMult * levelSpeedScale;

  return {
    id: `z_${nextZombieId++}`,
    x: clampWorld(x),
    z: clampWorld(z),
    yaw: Math.random() * Math.PI * 2,
    hp: maxHp,
    maxHp,
    baseSpeed,
    speed: 0,
    variant,
    isRunner,
    isCrawler,
    scale,
    skinIdx: Math.floor(Math.random() * 5),
    shirtIdx: Math.floor(Math.random() * 5),
    pantsIdx: Math.floor(Math.random() * 5),
    level,
    dmgMult: dz.dmgMult * levelDamageScale,
    state: 'wander',
    dead: false,
    despawnTimer: 0,
    staggerTimer: 0,
    attackCooldown: 0,
    wanderTimer: 2 + Math.random() * 4,
    wanderAngle: Math.random() * Math.PI * 2,
  };
}

function initServerZombies() {
  if (serverZombies.length > 0) return;
  const roadAnchors = [
    [0, 32], [3, 44], [-4, 58], [2, 76], [-3, 94],
    [0, -32], [-3, -44], [4, -58], [-2, -76], [3, -94],
    [32, 0], [44, 3], [58, -3], [76, 2], [94, -2],
    [-32, 0], [-44, -3], [-58, 4], [-76, -2], [-94, 3],
    [58, 30], [58, -30], [-58, 30], [-58, -30],
    [30, 58], [-30, 58], [30, -58], [-30, -58],
    [60, 64], [-60, -64], [64, -60], [-64, 60],
    [22, 30], [-22, 30],
  ];
  for (let i = 0; i < Math.min(ZOMBIE_COUNT, roadAnchors.length); i++) {
    const [ax, az] = roadAnchors[i];
    serverZombies.push(createServerZombie(
      SAFE_ZONE_X + ax + (Math.random() - 0.5) * 5,
      SAFE_ZONE_Z + az + (Math.random() - 0.5) * 5,
    ));
  }
}

function respawnServerZombieNearPlayers() {
  const active = Array.from(players.values()).filter((p) => p.joined && p.alive);
  const anchor = active.length > 0 ? active[Math.floor(Math.random() * active.length)] : { x: SAFE_ZONE_X + 28, z: SAFE_ZONE_Z + 12 };
  for (let tries = 0; tries < 10; tries++) {
    const a = Math.random() * Math.PI * 2;
    const dist = 30 + Math.random() * 36;
    const rx = clampWorld(anchor.x + Math.sin(a) * dist);
    const rz = clampWorld(anchor.z + Math.cos(a) * dist);
    if (distToSafeZone(rx, rz) >= SAFE_ZONE_RADIUS + 4.0) {
      return createServerZombie(rx, rz);
    }
  }
  return createServerZombie(SAFE_ZONE_X + 34, SAFE_ZONE_Z + 26);
}

initServerZombies();

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function getBearerToken(req, body) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  if (body && typeof body.token === 'string') return body.token.trim();
  return '';
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && (urlPath === '/' || urlPath === '/api/health')) {
    const dbStats = db.getDbStats();
    sendJson(res, 200, {
      game: 'Ashes of War MMO',
      status: 'online',
      players: Array.from(players.values()).filter((p) => p.joined).length,
      db: dbStats.engine,
      accounts: dbStats.accounts,
      characters: dbStats.characters,
    });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/auth/register') {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
    const result = db.registerAccount(body.username, body.password);
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (req.method === 'POST' && urlPath === '/api/auth/login') {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
    const result = db.loginAccount(body.username, body.password);
    return sendJson(res, result.ok ? 200 : 401, result);
  }

  if (req.method === 'POST' && urlPath === '/api/auth/logout') {
    const body = await readJsonBody(req);
    const token = getBearerToken(req, body);
    db.logoutSession(token);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && urlPath === '/api/auth/me') {
    const token = getBearerToken(req, null);
    const sess = db.resolveSessionInfo(token);
    if (!sess) return sendJson(res, 401, { ok: false, error: 'Sessão expirada.' });
    const account = db.getAccountPayload(sess.username, sess.isAdmin);
    return sendJson(res, 200, { ok: true, account });
  }

  if (req.method === 'POST' && urlPath === '/api/admin/verify') {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
    const token = getBearerToken(req, body);
    const resAdm = db.verifyAdminUnlock(token, body.username, body.password);
    if (!resAdm.ok) return sendJson(res, 403, resAdm);
    // Eleva imediatamente conexões WS abertas deste usuário
    const sess = db.resolveSessionInfo(token);
    if (sess && sess.isAdmin) {
      for (const st of players.values()) {
        if (st.authUsername === sess.username) st.isAdmin = true;
      }
    }
    return sendJson(res, 200, { ok: true, isAdmin: true });
  }

  if (req.method === 'POST' && urlPath === '/api/character/save') {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
    const token = getBearerToken(req, body);
    const username = db.resolveSession(token);
    if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
    const charData = body.character && typeof body.character === 'object' ? body.character : body;
    const saved = db.saveCharacterState(username, charData);
    return sendJson(res, 200, { ok: true, character: saved });
  }

  if (req.method === 'GET' && urlPath === '/api/market/listings') {
    return sendJson(res, 200, { ok: true, listings: db.listMarketListings() });
  }

  if (req.method === 'POST' && urlPath === '/api/market/sell') {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
    const token = getBearerToken(req, body);
    const username = db.resolveSession(token);
    if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
    if (body.character && typeof body.character === 'object') {
      db.saveCharacterState(username, body.character);
    }
    const result = db.createMarketListing(username, body.itemType, body.qty, body.price, body.bagIndex);
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (req.method === 'POST' && urlPath === '/api/market/buy') {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
    const token = getBearerToken(req, body);
    const username = db.resolveSession(token);
    if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
    if (body.character && typeof body.character === 'object') {
      db.saveCharacterState(username, body.character);
    }
    const result = db.buyMarketListing(username, body.listingId);
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (req.method === 'POST' && urlPath === '/api/market/cancel') {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
    const token = getBearerToken(req, body);
    const username = db.resolveSession(token);
    if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
    const result = db.cancelMarketListing(username, body.listingId);
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  sendJson(res, 404, { ok: false, error: 'Endpoint não encontrado.' });
});

const wss = new WebSocketServer({
  server,
  maxPayload: 16 * 1024,
  verifyClient: ({ origin }) => {
    if (ALLOWED_ORIGINS.length === 0 || !origin) return true;
    try {
      const host = new URL(origin).hostname.toLowerCase();
      return ALLOWED_ORIGINS.some((o) => host === o || host.endsWith('.' + o));
    } catch {
      return false;
    }
  },
});

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clampWorld(v) {
  return Math.max(-WORLD_LIMIT, Math.min(WORLD_LIMIT, num(v)));
}

function cleanText(v, max) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
}

function cleanColor(v, fallback) {
  const s = String(v || '');
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
}

function cleanEquipped(eq) {
  if (!eq || typeof eq !== 'object' || Array.isArray(eq)) return {};
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(eq)) {
    if (n++ >= 12) break;
    out[cleanText(k, 24)] = v == null ? null : cleanText(v, 40);
  }
  return out;
}

function broadcast(payload, excludeWs = null) {
  const raw = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client !== excludeWs && client.readyState === 1) {
      client.send(raw);
    }
  }
}

wss.on('connection', (ws) => {
  if (players.size >= MAX_PLAYERS) {
    ws.send(JSON.stringify({ type: 'chat', name: 'RÁDIO', text: 'Servidor cheio. Tente mais tarde.' }));
    ws.close(1013, 'server full');
    return;
  }

  const num_ = nextPlayerId++;
  const id = `p_${num_}`;
  const state = {
    id,
    joined: false,
    authUsername: null,
    isAdmin: false,
    invisible: false,
    godMode: false,
    username: `user_${num_}`,
    name: `Sobrevivente_${num_}`,
    gender: 'female',
    skinHex: '#dfb08a',
    hairStyle: 0,
    hairColor: '#4e3320',
    x: SAFE_ZONE_X,
    z: 9.5,
    hasPositionUpdate: false,
    yaw: 0,
    speed: 0,
    hasGun: false,
    weaponMode: 'unarmed',
    weaponId: null,
    isFiring: false,
    inSafezoneUi: false,
    hp: 100,
    maxHp: 100,
    alive: true,
    equipped: {},
  };
  players.set(ws, state);

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  // Limite simples de mensagens por segundo (anti-spam / anti-flood)
  let msgWindowStart = Date.now();
  let msgCount = 0;

  ws.send(JSON.stringify({ type: 'welcome', id }));
  console.log(`[+] Connected: ${id} (online: ${players.size})`);

  ws.on('message', (data) => {
    const now = Date.now();
    if (now - msgWindowStart > 1000) { msgWindowStart = now; msgCount = 0; }
    if (++msgCount > MAX_MSGS_PER_SEC) return;

    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'join') {
      if (msg.token) {
        const sess = db.resolveSessionInfo(msg.token);
        if (sess) {
          state.authUsername = sess.username;
          state.isAdmin = Boolean(sess.isAdmin);
        }
      }
      state.username = state.authUsername || cleanText(msg.username, 20) || state.username;
      state.name = cleanText(msg.name, 16) || state.name;
      state.gender = msg.gender === 'male' ? 'male' : 'female';
      state.skinHex = cleanColor(msg.skinHex, state.skinHex);
      if (msg.hairStyle !== undefined) state.hairStyle = Math.max(0, Math.min(5, Math.floor(num(msg.hairStyle))));
      state.hairColor = cleanColor(msg.hairColor, state.hairColor);
      if (msg.equipped !== undefined) state.equipped = cleanEquipped(msg.equipped);
      if (!state.joined) {
        state.joined = true;
        if (!state.invisible) {
          broadcast({ type: 'chat', name: 'RÁDIO', text: `${state.name} (@${state.username}) entrou na Zona Morta.` });
        }
      }
    } else if (msg.type === 'admin_state') {
      if (msg.token && !state.isAdmin) {
        const sess = db.resolveSessionInfo(msg.token);
        if (sess && sess.isAdmin) {
          state.authUsername = sess.username;
          state.isAdmin = true;
        }
      }
      if (!state.isAdmin) return;
      if (msg.invisible !== undefined) state.invisible = Boolean(msg.invisible);
      if (msg.godMode !== undefined) state.godMode = Boolean(msg.godMode);
    } else if (msg.type === 'save_state') {
      const targetUser = state.authUsername || (msg.token ? db.resolveSession(msg.token) : null);
      if (targetUser && msg.character && typeof msg.character === 'object') {
        state.authUsername = targetUser;
        db.saveCharacterState(targetUser, msg.character);
      }
    } else if (msg.type === 'move') {
      state.x = clampWorld(msg.x);
      state.z = clampWorld(msg.z);
      state.hasPositionUpdate = true;
      state.yaw = num(msg.yaw);
      state.speed = Math.max(0, Math.min(20, num(msg.speed)));
      state.hasGun = Boolean(msg.hasGun);
      if (msg.weaponMode !== undefined) {
        const wm = cleanText(msg.weaponMode, 12);
        state.weaponMode = (wm === 'rifle' || wm === 'pistol' || wm === 'knife') ? wm : 'unarmed';
      }
      if (msg.weaponId !== undefined) {
        state.weaponId = msg.weaponId == null ? null : cleanText(msg.weaponId, 40);
      }
      state.isFiring = Boolean(msg.isFiring);
      if (msg.inSafezoneUi !== undefined) state.inSafezoneUi = Boolean(msg.inSafezoneUi);
      if (msg.maxHp !== undefined) {
        state.maxHp = Math.max(100, Math.min(250, Math.round(num(msg.maxHp, state.maxHp))));
      }
      if (msg.hp !== undefined && state.alive) {
        const reportedHp = Math.max(0, Math.min(state.maxHp, Math.round(num(msg.hp, state.hp))));
        // Allow healing sync (bandages/food) while server still remains authoritative on PvP damage
        if (reportedHp > state.hp) state.hp = reportedHp;
      }
      if (msg.equipped !== undefined) state.equipped = cleanEquipped(msg.equipped);
    } else if (msg.type === 'respawn') {
      state.hp = state.maxHp;
      state.alive = true;
      state.x = SAFE_ZONE_X;
      state.z = 9.5;
      broadcast({ type: 'chat', name: 'RÁDIO', text: `${state.name} voltou para a luta!` });
    } else if (msg.type === 'pvp_hit') {
      if (!PVP_ENABLED || !state.alive || state.inSafezoneUi) return;
      if (distToSafeZone(state.x, state.z) <= SAFE_ZONE_RADIUS) return;
      const targetId = cleanText(msg.targetId, 24);
      let targetState = null;
      for (const st of players.values()) {
        if (st.id === targetId) { targetState = st; break; }
      }
      if (!targetState || targetState.id === state.id || !targetState.alive || targetState.inSafezoneUi || targetState.godMode || targetState.invisible) return;
      if (distToSafeZone(targetState.x, targetState.z) <= SAFE_ZONE_RADIUS) return;
      const rawDmg = Math.max(1, Math.min(260, Math.round(num(msg.damage, 10))));
      // Balanced PvP scaling (~45% of PvE zombie damage) so firefights feel tense and tactical!
      const pvpDmg = Math.max(3, Math.round(rawDmg * 0.45));
      targetState.hp = Math.max(0, targetState.hp - pvpDmg);
      const dx = Math.max(-1, Math.min(1, num(msg.dx, 0)));
      const dz = Math.max(-1, Math.min(1, num(msg.dz, 0)));
      const crit = Boolean(msg.crit);
      const weapon = cleanText(msg.weapon, 32) || 'Arma';

      broadcast({
        type: 'pvp_damage',
        attackerId: state.id,
        attackerName: state.name,
        targetId: targetState.id,
        targetName: targetState.name,
        damage: pvpDmg,
        crit,
        hp: targetState.hp,
        maxHp: targetState.maxHp,
        dx,
        dz,
        weapon,
      });

      if (targetState.hp <= 0) {
        targetState.alive = false;
        broadcast({
          type: 'pvp_kill',
          attackerId: state.id,
          attackerName: state.name,
          targetId: targetState.id,
          targetName: targetState.name,
          weapon,
        });
        broadcast({
          type: 'chat',
          name: 'RÁDIO',
          text: `⚔ ${state.name} eliminou ${targetState.name} no PvP (${weapon})!`,
        });
      }
    } else if (msg.type === 'chat') {
      const text = cleanText(msg.text, 100);
      if (text) {
        broadcast({ type: 'chat', name: state.name, text }, ws);
      }
    } else if (msg.type === 'shoot') {
      const ox = clampWorld(msg.ox);
      const oz = clampWorld(msg.oz);
      if (!state.invisible) {
        broadcast({
          type: 'shoot',
          id: state.id,
          ox,
          oz,
          ex: clampWorld(msg.ex),
          ez: clampWorld(msg.ez),
        }, ws);
        // Gunshot noise alerts nearby authoritative zombies across all clients!
        for (const z of serverZombies) {
          if (z.dead) continue;
          if (Math.hypot(z.x - ox, z.z - oz) < 34) {
            z.state = 'chase';
          }
        }
      }
    } else if (msg.type === 'zombie_hit') {
      const zId = cleanText(msg.zombieId, 24);
      const z = serverZombies.find((item) => item.id === zId);
      if (!z || z.dead) return;
      const dmg = Math.max(1, Math.min(500, Math.round(num(msg.damage, 10))));
      const dx = Math.max(-1, Math.min(1, num(msg.dx, 0)));
      const dz = Math.max(-1, Math.min(1, num(msg.dz, 0)));
      const kb = Math.max(0.35, Math.min(2.6, num(msg.knockback, 1.0)));
      const crit = Boolean(msg.crit);

      z.hp = Math.max(0, z.hp - dmg);
      z.state = 'chase';
      const pushDist = 0.25 * kb;
      const nx = clampWorld(z.x + dx * pushDist);
      const nz = clampWorld(z.z + dz * pushDist);
      if (distToSafeZone(nx, nz) >= SAFE_ZONE_RADIUS + 0.5) {
        z.x = nx;
        z.z = nz;
      }
      if (kb >= 1.35) {
        z.staggerTimer = Math.max(z.staggerTimer, Math.min(0.26, 0.08 * kb));
      }
      if (!z.isCrawler && z.hp > 0 && z.hp < z.maxHp * 0.28 && Math.random() < 0.35) {
        z.isCrawler = true;
        z.isRunner = false;
        z.baseSpeed = Math.min(z.baseSpeed, 1.4);
      }

      broadcast({
        type: 'zombie_damage',
        zombieId: z.id,
        attackerId: state.id,
        damage: dmg,
        crit,
        hp: z.hp,
        maxHp: z.maxHp,
        isCrawler: z.isCrawler,
        dx,
        dz,
        knockback: kb,
      });

      if (z.hp <= 0) {
        z.dead = true;
        z.despawnTimer = 14.0;
        const xp = Math.round((16 + z.level * 2.2) * (z.variant === 'swat' ? 1.4 : 1.0));
        broadcast({
          type: 'zombie_kill',
          zombieId: z.id,
          killerId: state.id,
          xp,
          level: z.level,
          dx,
          dz,
          knockback: kb,
        });
      }
    }
  });

  ws.on('close', () => {
    const leaving = players.get(ws);
    players.delete(ws);
    if (leaving) {
      // Salva automaticamente no SQLite a última posição exata onde o personagem estava antes de quitar!
      if (leaving.authUsername && leaving.joined && leaving.hasPositionUpdate) {
        try {
          db.saveCharacterState(leaving.authUsername, {
            x: leaving.x,
            z: leaving.z,
            hp: Math.max(1, Math.round(leaving.hp || 100)),
          });
        } catch { /* ignore */ }
      }
      if (leaving.joined && !leaving.invisible) {
        broadcast({ type: 'chat', name: 'RÁDIO', text: `${leaving.name} desconectou.` });
      }
      console.log(`[-] Disconnected: ${leaving.id} (online: ${players.size})`);
    }
  });

  ws.on('error', () => { /* evita crash do processo em socket quebrado */ });
});

// Heartbeat: encerra conexões que pararam de responder (libera o slot e some com o "fantasma")
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, HEARTBEAT_MS);
wss.on('close', () => clearInterval(heartbeat));

// Simulação autoritativa dos zumbis + Snapshot do mundo a 15 Hz
let lastSimMs = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.12, (now - lastSimMs) / 1000);
  lastSimMs = now;
  if (players.size === 0) return;

  const activePlayers = Array.from(players.values()).filter((p) => p.joined);
  if (activePlayers.length === 0) return;
  const validTargets = activePlayers.filter(
    (p) => p.alive && !p.inSafezoneUi && !p.invisible && !p.godMode && distToSafeZone(p.x, p.z) > SAFE_ZONE_RADIUS
  );

  for (let i = serverZombies.length - 1; i >= 0; i--) {
    const z = serverZombies[i];
    if (z.dead) {
      z.despawnTimer -= dt;
      if (z.despawnTimer <= 0) {
        serverZombies[i] = respawnServerZombieNearPlayers();
      }
      continue;
    }

    // Recycle zombies that are very far (> 98m) from every connected player
    let minAnyDist = Infinity;
    for (const p of activePlayers) {
      const d = Math.hypot(z.x - p.x, z.z - p.z);
      if (d < minAnyDist) minAnyDist = d;
    }
    if (minAnyDist > 98) {
      serverZombies[i] = respawnServerZombieNearPlayers();
      continue;
    }

    if (z.attackCooldown > 0) z.attackCooldown = Math.max(0, z.attackCooldown - dt);
    if (z.staggerTimer > 0) z.staggerTimer = Math.max(0, z.staggerTimer - dt);

    // Find closest living player outside Safe Zone
    let target = null;
    let bestDist = Infinity;
    for (const p of validTargets) {
      const d = Math.hypot(p.x - z.x, p.z - z.z);
      if (d < bestDist) {
        bestDist = d;
        target = p;
      }
    }

    if (target && bestDist < 24.0) {
      z.state = 'chase';
    } else if (!target || bestDist > 42.0) {
      z.state = 'wander';
    }

    let moveSpd = 0;
    let mx = 0;
    let mz = 0;
    if (z.state === 'chase' && target) {
      const dx = target.x - z.x;
      const dz = target.z - z.z;
      const d = Math.max(0.01, bestDist);
      z.yaw = Math.atan2(dx, dz);
      if (d > 1.34) {
        moveSpd = z.staggerTimer > 0 ? z.baseSpeed * 0.22 : z.baseSpeed;
        mx = (dx / d) * moveSpd;
        mz = (dz / d) * moveSpd;
      } else if (z.attackCooldown <= 0) {
        z.attackCooldown = 1.15;
        const zDmg = Math.round(12 * z.dmgMult);
        broadcast({
          type: 'zombie_attack',
          zombieId: z.id,
          targetId: target.id,
          damage: zDmg,
          dx: Number((dx / d).toFixed(2)),
          dz: Number((dz / d).toFixed(2)),
        });
      }
    } else {
      z.wanderTimer -= dt;
      if (z.wanderTimer <= 0) {
        z.wanderTimer = 3.0 + Math.random() * 4.5;
        z.wanderAngle = Math.random() * Math.PI * 2;
      }
      moveSpd = z.isCrawler ? 0.45 : 0.72;
      z.yaw = z.wanderAngle;
      mx = Math.sin(z.wanderAngle) * moveSpd;
      mz = Math.cos(z.wanderAngle) * moveSpd;
    }

    z.speed = moveSpd;
    if (moveSpd > 0.01) {
      let nx = clampWorld(z.x + mx * dt);
      let nz = clampWorld(z.z + mz * dt);
      // Keep zombies outside West Quarantine Safe Zone perimeter
      const dxS = nx - SAFE_ZONE_X;
      const dzS = nz - SAFE_ZONE_Z;
      const rSafe = Math.hypot(dxS, dzS);
      if (rSafe < SAFE_ZONE_RADIUS + 0.8 && rSafe > 0.01) {
        nx = SAFE_ZONE_X + (dxS / rSafe) * (SAFE_ZONE_RADIUS + 0.8);
        nz = SAFE_ZONE_Z + (dzS / rSafe) * (SAFE_ZONE_RADIUS + 0.8);
        z.wanderAngle = Math.atan2(dxS, dzS);
      }
      z.x = nx;
      z.z = nz;
    }
  }

  // Pack compact authoritative zombies for broadcast
  const packedZombies = serverZombies.map((z) => ({
    id: z.id,
    x: Number(z.x.toFixed(2)),
    z: Number(z.z.toFixed(2)),
    yaw: Number(z.yaw.toFixed(2)),
    hp: z.hp,
    maxHp: z.maxHp,
    spd: Number(z.speed.toFixed(2)),
    v: z.variant,
    run: z.isRunner ? 1 : 0,
    crw: z.isCrawler ? 1 : 0,
    sc: z.scale,
    si: z.skinIdx,
    shi: z.shirtIdx,
    pi: z.pantsIdx,
    lvl: z.level,
    dead: z.dead ? 1 : 0,
  }));

  // Envio por cliente: ADM vê todos os jogadores; jogadores comuns NUNCA recebem o ADM quando está invisível!
  const visiblePublicPlayers = activePlayers.filter((p) => !p.invisible);
  const rawAdminPayload = JSON.stringify({
    type: 'state',
    players: activePlayers,
    zombies: packedZombies,
  });
  const rawPublicPayload = JSON.stringify({
    type: 'state',
    players: visiblePublicPlayers,
    zombies: packedZombies,
  });
  for (const [clientWs, clientState] of players.entries()) {
    if (clientWs.readyState === 1) {
      clientWs.send(clientState.isAdmin ? rawAdminPayload : rawPublicPayload);
    }
  }
}, 66);

server.listen(PORT, () => {
  console.log(`Ashes of War MMO Server running on port ${PORT} (HTTP + WebSocket)`);
});
