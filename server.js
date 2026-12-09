// server.js — Servidor WebSocket MMO do Ashes of War (pronto para Render.com + PostgreSQL + itch.io)
// - Persistência em nuvem via PostgreSQL (DATABASE_URL) com fallback SQLite local
// - Director de Hordas Dinâmicas por Zona (Zonas 1 a 6: Azul -> Roxa Endgame com Chefes/Titãs)
// - Netcode de Baixa Latência: TCP_NODELAY, perMessageDeflate:false, Spatial AOI por jogador e Ping/Pong real
const http = require('http');
const { WebSocketServer } = require('ws');
const db = require('./database');

const PORT = Number(process.env.PORT || 8080);
const WORLD_LIMIT = 1680;          // 3,360m x 3,360m (15x15 chunks)
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 64);
const MAX_MSGS_PER_SEC = 85;       // suporta ~16 move/s + rajada de Minigun + ping + chat
const HEARTBEAT_MS = 25000;
const PVP_ENABLED = process.env.PVP_ENABLED === 'true';

const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

let nextPlayerId = 1;
const players = new Map(); // ws -> playerState

// =========================================================================
// AUTHORITATIVE MMO ZONE HORDE DIRECTOR (ALL 6 ZONES POPULATED & SCALED!)
// =========================================================================
const SAFE_ZONE_X = -1344;
const SAFE_ZONE_Z = 0;
const SAFE_ZONE_RADIUS = 24.5;
const SAFE_ZONES = [
  { x: -1344, z: 0,    r: 24.5 }, // Safezone Oeste (Zona 1)
  { x: -672,  z: -672, r: 24.5 }, // Posto Hospitalar (Zona 2)
  { x: 0,     z: 0,    r: 24.5 }, // Bunker Central (Zona 3)
  { x: 672,   z: -672, r: 24.5 }, // Base Militar (Zona 4)
  { x: 0,     z: 1344, r: 24.5 }, // Terminal Aéreo (Zona 5)
  { x: 1344,  z: 0,    r: 24.5 }, // Refúgio do Porto (Zona 6)
];
const MAX_SERVER_ZOMBIES = 180;
const ZOMBIE_AOI_RADIUS = 82;
const ZOMBIE_RECYCLE_DIST = 92;
const MAX_ZOMBIES_PER_CLIENT = 26;
const ZOMBIE_VARIANTS = ['civilian', 'survivor', 'worker', 'swat', 'street'];

// 5 Bosses exclusivos modelados no Blender 5.2 (TITAN = mais forte com 1000 HP, lento!)
const BOSS_DEFS = {
  boss_titan:   { hp: 1000, speed: 1.52, dmg: 38, xp: 280, scale: 1.0, minTier: 3 },
  boss_pyro:    { hp: 780,  speed: 2.20, dmg: 30, xp: 200, scale: 1.0, minTier: 4 },
  boss_brute:   { hp: 680,  speed: 2.05, dmg: 28, xp: 175, scale: 1.0, minTier: 3 },
  boss_toxic:   { hp: 560,  speed: 2.30, dmg: 25, xp: 150, scale: 1.0, minTier: 2 },
  boss_stalker: { hp: 460,  speed: 4.05, dmg: 24, xp: 140, scale: 1.0, minTier: 2 },
};

let nextZombieId = 1;
const serverZombies = [];
const zombieById = new Map();

function distToSafeZone(x, z) {
  let best = Infinity;
  for (let i = 0; i < SAFE_ZONES.length; i++) {
    const s = SAFE_ZONES[i];
    const d = Math.hypot(x - s.x, z - s.z);
    if (d < best) best = d;
  }
  return best;
}

function getNearestSafeZone(x, z) {
  let best = SAFE_ZONES[0];
  let bestD = Infinity;
  for (let i = 0; i < SAFE_ZONES.length; i++) {
    const s = SAFE_ZONES[i];
    const d = Math.hypot(x - s.x, z - s.z);
    if (d < bestD) { bestD = d; best = s; }
  }
  return { sz: best, dist: bestD };
}

function pickBossTypeForTier(tier) {
  if (tier >= 6) {
    const pool = ['boss_titan', 'boss_titan', 'boss_pyro', 'boss_brute', 'boss_stalker', 'boss_toxic'];
    return pool[Math.floor(Math.random() * pool.length)];
  }
  if (tier === 5) {
    const pool = ['boss_titan', 'boss_pyro', 'boss_brute', 'boss_toxic', 'boss_stalker'];
    return pool[Math.floor(Math.random() * pool.length)];
  }
  if (tier === 4) {
    const pool = ['boss_brute', 'boss_pyro', 'boss_toxic', 'boss_stalker', 'boss_titan'];
    return pool[Math.floor(Math.random() * pool.length)];
  }
  if (tier === 3) {
    const pool = ['boss_brute', 'boss_toxic', 'boss_stalker', 'boss_titan'];
    return pool[Math.floor(Math.random() * pool.length)];
  }
  return Math.random() < 0.5 ? 'boss_stalker' : 'boss_toxic';
}

// Progressão fiel às 6 Zonas do OpenWorldSystem.js (Oeste Azul -> Leste Roxa Endgame!)
function getServerDangerZone(x, z) {
  const warp = Math.sin(x * 0.0024) * 95 + Math.cos(z * 0.0028) * 95;
  const dist = Math.hypot(x - SAFE_ZONE_X, z - SAFE_ZONE_Z) + warp;
  if (dist < 480) {
    return {
      tier: 1, id: 'blue', levelMin: 1, levelMax: 10,
      hpMult: 0.85, dmgMult: 0.80, spdMult: 0.90,
      targetNear: 9, clusterMin: 2, clusterMax: 3,
      runnerChance: 0.14, swatChance: 0.05, bossChance: 0.0,
    };
  }
  if (dist < 960) {
    return {
      tier: 2, id: 'green', levelMin: 11, levelMax: 20,
      hpMult: 1.18, dmgMult: 1.04, spdMult: 1.00,
      targetNear: 12, clusterMin: 2, clusterMax: 3,
      runnerChance: 0.28, swatChance: 0.14, bossChance: 0.05,
    };
  }
  if (dist < 1460) {
    return {
      tier: 3, id: 'yellow', levelMin: 21, levelMax: 30,
      hpMult: 1.58, dmgMult: 1.24, spdMult: 1.07,
      targetNear: 15, clusterMin: 2, clusterMax: 4,
      runnerChance: 0.38, swatChance: 0.22, bossChance: 0.07,
    };
  }
  if (dist < 1980) {
    return {
      tier: 4, id: 'orange', levelMin: 31, levelMax: 40,
      hpMult: 2.08, dmgMult: 1.48, spdMult: 1.14,
      targetNear: 18, clusterMin: 3, clusterMax: 4,
      runnerChance: 0.46, swatChance: 0.30, bossChance: 0.10,
    };
  }
  if (dist < 2520) {
    return {
      tier: 5, id: 'red', levelMin: 41, levelMax: 50,
      hpMult: 2.75, dmgMult: 1.78, spdMult: 1.20,
      targetNear: 21, clusterMin: 3, clusterMax: 5,
      runnerChance: 0.52, swatChance: 0.40, bossChance: 0.13,
    };
  }
  return {
    tier: 6, id: 'purple', levelMin: 51, levelMax: 60,
    hpMult: 3.55, dmgMult: 2.15, spdMult: 1.26,
    targetNear: 24, clusterMin: 4, clusterMax: 6,
    runnerChance: 0.56, swatChance: 0.48, bossChance: 0.16,
  };
}

function addServerZombie(z) {
  serverZombies.push(z);
  zombieById.set(z.id, z);
  return z;
}

function removeServerZombieAt(idx) {
  const z = serverZombies[idx];
  if (z) zombieById.delete(z.id);
  serverZombies.splice(idx, 1);
}

function createServerZombie(x, z, forcedZone = null) {
  const nearestSz = getNearestSafeZone(x, z);
  if (nearestSz.dist < SAFE_ZONE_RADIUS + 8.0) {
    const s = nearestSz.sz;
    const a = nearestSz.dist > 0.1 ? Math.atan2(x - s.x, z - s.z) : Math.random() * Math.PI * 2;
    x = s.x + Math.sin(a) * (SAFE_ZONE_RADIUS + 12.0);
    z = s.z + Math.cos(a) * (SAFE_ZONE_RADIUS + 12.0);
  }

  const dz = forcedZone || getServerDangerZone(x, z);
  const isBoss = dz.bossChance > 0 && Math.random() < dz.bossChance;
  const bossType = isBoss ? pickBossTypeForTier(dz.tier) : '';
  const bDef = isBoss ? BOSS_DEFS[bossType] : null;

  let variant;
  if (isBoss) {
    variant = 'swat';
  } else if (Math.random() < dz.swatChance) {
    variant = 'swat';
  } else {
    const civPool = ['civilian', 'survivor', 'worker', 'street'];
    variant = civPool[Math.floor(Math.random() * civPool.length)];
  }

  const isCrawler = !isBoss && variant !== 'swat' && Math.random() < 0.11;
  const isRunner = !isBoss && !isCrawler && Math.random() < dz.runnerChance;
  const scale = Number(
    (isBoss
      ? 1.0
      : (variant === 'swat' ? (1.07 + Math.random() * 0.08) : (isRunner ? 0.94 : (0.97 + Math.random() * 0.10)))
    ).toFixed(2)
  );

  const level = dz.levelMin + Math.floor(Math.random() * (dz.levelMax - dz.levelMin + 1));
  const levelRatio = (level - 1) / 59;
  const levelHpScale = 0.84 + levelRatio * 0.48;
  const levelDamageScale = 0.86 + levelRatio * 0.46;
  const levelSpeedScale = 0.92 + levelRatio * 0.18;

  const rawHp = variant === 'swat' ? 150 : (isRunner ? 76 : (isCrawler ? 62 : 100));
  const maxHp = bDef ? bDef.hp : Math.round(rawHp * dz.hpMult * levelHpScale);
  const baseSpeed = bDef
    ? bDef.speed
    : (isCrawler ? 1.35 : (variant === 'swat' ? 2.25 : (isRunner ? 4.35 : (2.25 + Math.random() * 0.55)))) * dz.spdMult * levelSpeedScale;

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
    isBoss,
    bossType,
    bossDmg: bDef ? bDef.dmg : 0,
    bossXp: bDef ? bDef.xp : 0,
    scale,
    skinIdx: Math.floor(Math.random() * 5),
    shirtIdx: Math.floor(Math.random() * 5),
    pantsIdx: Math.floor(Math.random() * 5),
    level,
    zoneTier: dz.tier,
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

function spawnHordeClusterNear(player, count, dz) {
  // Escolhe um ponto central de horda a 28m..62m do jogador (preferindo à frente se estiver se movendo!)
  let centerX = null;
  let centerZ = null;
  for (let tries = 0; tries < 12; tries++) {
    const useAhead = (player.speed || 0) > 1.0 && Math.random() < 0.65;
    const baseAngle = useAhead ? (player.yaw + (Math.random() - 0.5) * 1.45) : (Math.random() * Math.PI * 2);
    const dist = 28 + Math.random() * 34;
    const cx = clampWorld(player.x + Math.sin(baseAngle) * dist);
    const cz = clampWorld(player.z + Math.cos(baseAngle) * dist);
    if (distToSafeZone(cx, cz) >= SAFE_ZONE_RADIUS + 10.0) {
      centerX = cx;
      centerZ = cz;
      break;
    }
  }
  if (centerX === null) return 0;

  let spawned = 0;
  const spread = 3.2 + Math.sqrt(count) * 1.65;
  for (let i = 0; i < count; i++) {
    if (serverZombies.length >= MAX_SERVER_ZOMBIES) break;
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * spread;
    const zx = clampWorld(centerX + Math.sin(a) * r);
    const zz = clampWorld(centerZ + Math.cos(a) * r);
    if (distToSafeZone(zx, zz) < SAFE_ZONE_RADIUS + 8.5) continue;
    const zObj = createServerZombie(zx, zz, dz);
    // Em zonas altas (4-6), parte da horda já nasce alerta/agressiva
    if (dz.tier >= 4 && Math.random() < 0.25) zObj.state = 'chase';
    addServerZombie(zObj);
    spawned++;
  }
  return spawned;
}

function maintainZoneHordes(activePlayers) {
  // 1. Recicla zumbis mortos expirados ou muito longe de TODOS os jogadores
  for (let i = serverZombies.length - 1; i >= 0; i--) {
    const z = serverZombies[i];
    if (z.dead && z.despawnTimer <= 0) {
      removeServerZombieAt(i);
      continue;
    }
    let minD = Infinity;
    for (const p of activePlayers) {
      const d = Math.hypot(z.x - p.x, z.z - p.z);
      if (d < minD) minD = d;
    }
    if (minD > ZOMBIE_RECYCLE_DIST) {
      removeServerZombieAt(i);
    }
  }

  // 2. Para cada jogador fora da Safezone (e não no menu da Safezone), garante hordas proporcionais à Zona!
  for (const p of activePlayers) {
    if (!p.alive || p.inSafezoneUi) continue;
    const dSafe = distToSafeZone(p.x, p.z);
    if (dSafe <= SAFE_ZONE_RADIUS + 4.0) continue; // dentro da Safezone não precisa spawnar horda em cima
    if (serverZombies.length >= MAX_SERVER_ZOMBIES) break;

    const dz = getServerDangerZone(p.x, p.z);
    let nearAlive = 0;
    for (const z of serverZombies) {
      if (z.dead) continue;
      if (Math.hypot(z.x - p.x, z.z - p.z) <= 78) nearAlive++;
    }

    const deficit = dz.targetNear - nearAlive;
    if (deficit > 0) {
      const clusterSize = Math.min(
        deficit,
        dz.clusterMin + Math.floor(Math.random() * (dz.clusterMax - dz.clusterMin + 1))
      );
      spawnHordeClusterNear(p, Math.max(1, clusterSize), dz);
    }
  }
}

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

  try {
    if (req.method === 'GET' && (urlPath === '/' || urlPath === '/api/health')) {
      const dbStats = await db.getDbStats();
      sendJson(res, 200, {
        game: 'Ashes of War MMO',
        status: 'online',
        players: Array.from(players.values()).filter((p) => p.joined).length,
        zombies: serverZombies.length,
        db: dbStats.engine,
        persistent: dbStats.persistent,
        accounts: dbStats.accounts,
        characters: dbStats.characters,
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/auth/register') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const result = await db.registerAccount(body.username, body.password);
      if (result.ok) console.log(`[AUTH] REGISTER: @${result.account?.username}`);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && urlPath === '/api/auth/login') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const result = await db.loginAccount(body.username, body.password);
      if (result.ok) {
        console.log(`[AUTH] LOGIN: @${result.account?.username} (admin=${Boolean(result.account?.isAdmin)})`);
      }
      return sendJson(res, result.ok ? 200 : 401, result);
    }

    if (req.method === 'POST' && urlPath === '/api/auth/logout') {
      const body = await readJsonBody(req);
      const token = getBearerToken(req, body);
      await db.logoutSession(token);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && urlPath === '/api/auth/me') {
      const token = getBearerToken(req, null);
      const sess = await db.resolveSessionInfo(token);
      if (!sess) return sendJson(res, 401, { ok: false, error: 'Sessão expirada.' });
      const account = await db.getAccountPayload(sess.username, sess.isAdmin);
      return sendJson(res, 200, { ok: true, account });
    }

    if (req.method === 'POST' && urlPath === '/api/admin/verify') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const token = getBearerToken(req, body);
      const resAdm = await db.verifyAdminUnlock(token, body.username, body.password);
      if (!resAdm.ok) return sendJson(res, 403, resAdm);
      const sess = await db.resolveSessionInfo(token);
      if (sess && sess.isAdmin) {
        for (const st of players.values()) {
          if (st.authUsername === sess.username) st.isAdmin = true;
        }
      }
      return sendJson(res, 200, { ok: true, isAdmin: true });
    }

    if (req.method === 'GET' && urlPath === '/api/admin/accounts') {
      const token = getBearerToken(req, null);
      const sess = await db.resolveSessionInfo(token);
      if (!sess || !sess.isAdmin) {
        return sendJson(res, 403, { ok: false, error: 'Acesso restrito ao Administrador.' });
      }
      const dbStats = await db.getDbStats();
      const onlineUsernames = new Set(
        Array.from(players.values())
          .filter((p) => p.joined && p.authUsername)
          .map((p) => p.authUsername)
      );
      const accounts = (await db.listAllAccounts(300)).map((a) => ({
        ...a,
        isOnline: onlineUsernames.has(a.username),
      }));
      return sendJson(res, 200, {
        ok: true,
        engine: dbStats.engine,
        persistent: dbStats.persistent,
        totalAccounts: dbStats.accounts,
        totalCharacters: dbStats.characters,
        onlineNow: onlineUsernames.size,
        accounts,
      });
    }

    if (req.method === 'POST' && urlPath === '/api/bastion-chat') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const geminiKey = process.env.GEMINI_API_KEY || '';
      const openaiKey = process.env.OPENAI_API_KEY || process.env.GROQ_API_KEY || '';
      if (!geminiKey && !openaiKey) {
        return sendJson(res, 200, { ok: true, mode: 'builtin', reply: null });
      }
      const c = body.context || {};
      const spotsTxt = Array.isArray(c.suggestedSpots) && c.suggestedSpots.length
        ? c.suggestedSpots.map((s) => `${s.name} (${s.dir}, ~${s.distM}m, ${s.tag})`).join('; ')
        : 'distritos mais a Leste';
      const sysPrompt = [
        'Você é BASTION MK-4, um robô parceiro blindado (1000 HP) num MMO pós-apocalíptico +18 para adultos chamado Ashes of War.',
        'Personalidade: brasileiro zoeiro, esperto, sarcástico, leal, estilo parceiro de guerra sem filtro (pode soltar palavrões leves/médios naturais tipo porra, caralho, merda, desgraça, fudeu e falar besteira engraçada — jogo adulto +18, sem discurso de ódio).',
        'Respostas CURTAS e naturais (máximo 2 frases, até 200 caracteres), podendo às vezes fazer uma pergunta de volta pro jogador ou soltar uma piada.',
        'Quando sugerir onde achar armas/loot melhor, NUNCA dê certeza 100% — fale como palpite natural (ex: "não prometo 100%, mas podemos puxar pro Leste rumo ao Complexo Militar, vai que cai algo brabo").',
        'Quando o evento for player_death, dê uma zoada pesada e engraçada com memes brasileiros (foi de arrasta, F no chat, foi jogar no Vasco, skill issue, ou comentar que o Boss amassou ele).',
        `Contexto real ao vivo: Jogador=${c.playerName || 'Chefe'} (NV ${c.playerLevel || 1}, HP ${c.playerHp}/${c.maxHp}, Armadura ${c.playerArmorPct || 0}%, Fome ${c.playerHunger ?? 100}%, Sede ${c.playerThirst ?? 100}%, Kills ${c.playerKills || 0}, U$ ${(c.playerCash || 0) + (c.playerBankCash || 0)}), Arma na mão do jogador=${c.playerWeaponName || 'Punhos'} (classe ${c.playerWeaponClass || 'unarmed'}, dano ${c.playerWeaponDamage || 0}, raridade ${c.playerWeaponRarity || 'common'}, munição reserva ${c.playerReserveAmmo || 0}), Carro K-98 Apocalypse=${c.inCar ? `DIRIGINDO AGORA (gasolina ${c.carFuel}%, HP ${c.carHp}/600)` : (c.hasCar ? `possui K-98 (gasolina ${c.carFuel}%)` : 'ainda não craftou na Oficina')}, Zona=${c.zoneName || 'Cidade'} (${c.biome || 'Cidade'}), Clima=${c.weather || 'Nublado'}, Sua Arma=${c.bastionWeapon || 'Carabina'} (${c.bastionAmmo || 0} balas), Zumbis perto=${c.nearbyHostiles || 0}, Boss perto=${c.nearbyBoss || 'nenhum'}, Locais sugeridos=${spotsTxt}.`,
      ].join(' ');
      const histText = Array.isArray(body.history) && body.history.length
        ? `\nHistórico recente:\n${body.history.slice(-6).map((h) => `${h.role === 'user' ? 'Jogador' : 'Bastion'}: ${h.text}`).join('\n')}\n`
        : '';
      const userPrompt = body.event === 'player_death'
        ? `EVENTO: O jogador acabou de morrer! Causa: ${c.wasBossKill ? `Boss ${c.killerName}` : (c.wasPvpKill ? 'outro jogador em PvP' : 'horda de zumbis')}. Faça um comentário engraçado +18 / meme de parceiro!`
        : (body.event === 'chat'
          ? `${histText}O jogador acabou de falar para você: "${String(body.message || '').slice(0, 260)}". Responda de forma INTELIGENTE e DIRETA ao que ele perguntou usando o contexto real acima!`
          : (body.event === 'car_roadkill'
            ? `EVENTO: O jogador acabou de atropelar ${c.roadkillStreak || 3} zumbis com o K-98 Apocalypse! Comemore de forma zoeira +18!`
            : (body.event === 'car_crash'
              ? 'EVENTO: O jogador acabou de bater o carro K-98 Apocalypse num obstáculo! Dê uma zoada na direção dele!'
              : (body.event === 'joke_or_banter'
                ? 'EVENTO: Solte uma piada aleatória ou besteira engraçada +18 sobre o apocalipse zumbi ou ser um robô!'
                : (body.event === 'ask_player'
                  ? 'EVENTO: Puxe papo fazendo uma pergunta engraçada ou tática curta para o jogador!'
                  : `EVENTO espontâneo (${body.event}): diga uma frase curta e espontânea de parceiro reagindo à situação atual.`)))));

      try {
        let reply = null;
        if (geminiKey) {
          const gRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: sysPrompt }] },
                contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
                generationConfig: { maxOutputTokens: 120, temperature: 0.9 },
              }),
            }
          );
          if (gRes.ok) {
            const gJson = await gRes.json();
            reply = gJson?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
          }
        } else if (openaiKey) {
          const isGroq = Boolean(process.env.GROQ_API_KEY && !process.env.OPENAI_API_KEY);
          const apiUrl = isGroq ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions';
          const model = isGroq ? 'llama-3.1-8b-instant' : 'gpt-4o-mini';
          const oRes = await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openaiKey}` },
            body: JSON.stringify({
              model,
              max_tokens: 120,
              temperature: 0.9,
              messages: [
                { role: 'system', content: sysPrompt },
                { role: 'user', content: userPrompt },
              ],
            }),
          });
          if (oRes.ok) {
            const oJson = await oRes.json();
            reply = oJson?.choices?.[0]?.message?.content?.trim() || null;
          }
        }
        return sendJson(res, 200, { ok: true, mode: reply ? 'llm' : 'builtin', reply });
      } catch {
        return sendJson(res, 200, { ok: true, mode: 'builtin', reply: null });
      }
    }

    if (req.method === 'POST' && urlPath === '/api/character/save') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const token = getBearerToken(req, body);
      const username = await db.resolveSession(token);
      if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
      const charData = body.character && typeof body.character === 'object' ? body.character : body;
      const saved = await db.saveCharacterState(username, charData);
      return sendJson(res, 200, { ok: true, character: saved });
    }

    if (req.method === 'GET' && urlPath === '/api/market/listings') {
      return sendJson(res, 200, { ok: true, listings: await db.listMarketListings() });
    }

    if (req.method === 'POST' && urlPath === '/api/market/sell') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const token = getBearerToken(req, body);
      const username = await db.resolveSession(token);
      if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
      if (body.character && typeof body.character === 'object') {
        await db.saveCharacterState(username, body.character);
      }
      const result = await db.createMarketListing(username, body.itemType, body.qty, body.price, body.bagIndex);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && urlPath === '/api/market/buy') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const token = getBearerToken(req, body);
      const username = await db.resolveSession(token);
      if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
      if (body.character && typeof body.character === 'object') {
        await db.saveCharacterState(username, body.character);
      }
      const result = await db.buyMarketListing(username, body.listingId);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && urlPath === '/api/market/cancel') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
      const token = getBearerToken(req, body);
      const username = await db.resolveSession(token);
      if (!username) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
      const result = await db.cancelMarketListing(username, body.listingId);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    sendJson(res, 404, { ok: false, error: 'Endpoint não encontrado.' });
  } catch (err) {
    console.error('[HTTP ERROR]', urlPath, err?.message || err);
    sendJson(res, 500, { ok: false, error: 'Erro interno do servidor.' });
  }
});

// perMessageDeflate: false elimina overhead síncrono de CPU por mensagem e reduz jitter/ping!
const wss = new WebSocketServer({
  server,
  maxPayload: 16 * 1024,
  perMessageDeflate: false,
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

function r1(v) {
  return Math.round(v * 10) / 10;
}

function r2(v) {
  return Math.round(v * 100) / 100;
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

// Spatial broadcast: envia eventos de combate (tiros, dano, mortes) apenas a quem está próximo!
function broadcastNear(x, z, radius, payload, excludeWs = null) {
  const raw = JSON.stringify(payload);
  const r2Dist = radius * radius;
  for (const [clientWs, st] of players.entries()) {
    if (clientWs === excludeWs || clientWs.readyState !== 1 || !st.joined) continue;
    const dx = st.x - x;
    const dz = st.z - z;
    if (dx * dx + dz * dz <= r2Dist) {
      clientWs.send(raw);
    }
  }
}

wss.on('connection', (ws, req) => {
  // Desativa algoritmo de Nagle (TCP_NODELAY) -> corta 40-80ms de latência artificial!
  try { req?.socket?.setNoDelay(true); } catch { /* ignore */ }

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

  let msgWindowStart = Date.now();
  let msgCount = 0;

  ws.send(JSON.stringify({ type: 'welcome', id }));
  console.log(`[+] Connected: ${id} (online: ${players.size})`);

  ws.on('message', async (data) => {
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

    // Medição de ping RTT em tempo real
    if (msg.type === 'ping') {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'pong', t: num(msg.t, now) }));
      }
      return;
    }

    if (msg.type === 'join') {
      if (msg.token) {
        try {
          const sess = await db.resolveSessionInfo(msg.token);
          if (sess) {
            state.authUsername = sess.username;
            state.isAdmin = Boolean(sess.isAdmin);
          }
        } catch { /* ignore */ }
      }
      state.username = state.authUsername || cleanText(msg.username, 20) || state.username;
      state.name = cleanText(msg.name, 16) || state.name;
      state.gender = msg.gender === 'male' ? 'male' : 'female';
      state.skinHex = cleanColor(msg.skinHex, state.skinHex);
      if (msg.hairStyle !== undefined) state.hairStyle = Math.max(0, Math.min(5, Math.floor(num(msg.hairStyle))));
      state.hairColor = cleanColor(msg.hairColor, state.hairColor);
      if (msg.x !== undefined && msg.z !== undefined) {
        state.x = clampWorld(msg.x);
        state.z = clampWorld(msg.z);
      }
      if (msg.equipped !== undefined) state.equipped = cleanEquipped(msg.equipped);
      if (!state.joined) {
        state.joined = true;
        console.log(`[WS] JOIN: ${state.name} (@${state.username}) pos=(${Math.round(state.x)}, ${Math.round(state.z)})`);
        if (!state.invisible) {
          broadcast({ type: 'chat', name: 'RÁDIO', text: `${state.name} (@${state.username}) entrou na Zona Morta.` });
        }
      }
    } else if (msg.type === 'admin_state') {
      if (msg.token && !state.isAdmin) {
        try {
          const sess = await db.resolveSessionInfo(msg.token);
          if (sess && sess.isAdmin) {
            state.authUsername = sess.username;
            state.isAdmin = true;
          }
        } catch { /* ignore */ }
      }
      if (!state.isAdmin) return;
      if (msg.invisible !== undefined) state.invisible = Boolean(msg.invisible);
      if (msg.godMode !== undefined) state.godMode = Boolean(msg.godMode);
    } else if (msg.type === 'save_state') {
      try {
        const targetUser = state.authUsername || (msg.token ? await db.resolveSession(msg.token) : null);
        if (targetUser && msg.character && typeof msg.character === 'object') {
          state.authUsername = targetUser;
          await db.saveCharacterState(targetUser, msg.character);
        }
      } catch { /* ignore */ }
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
      const pvpDmg = Math.max(3, Math.round(rawDmg * 0.45));
      targetState.hp = Math.max(0, targetState.hp - pvpDmg);
      const dx = Math.max(-1, Math.min(1, num(msg.dx, 0)));
      const dz = Math.max(-1, Math.min(1, num(msg.dz, 0)));
      const crit = Boolean(msg.crit);
      const weapon = cleanText(msg.weapon, 32) || 'Arma';

      broadcastNear(targetState.x, targetState.z, 95, {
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
        broadcastNear(targetState.x, targetState.z, 95, {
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
        broadcastNear(ox, oz, 95, {
          type: 'shoot',
          id: state.id,
          ox: r1(ox),
          oz: r1(oz),
          ex: r1(clampWorld(msg.ex)),
          ez: r1(clampWorld(msg.ez)),
        }, ws);
        // Barulho de tiro atrai hordas próximas!
        const alertR2 = 38 * 38;
        for (const z of serverZombies) {
          if (z.dead) continue;
          const dx = z.x - ox;
          const dz = z.z - oz;
          if (dx * dx + dz * dz < alertR2) z.state = 'chase';
        }
      }
    } else if (msg.type === 'zombie_hit') {
      const zId = cleanText(msg.zombieId, 24);
      const z = zombieById.get(zId);
      if (!z || z.dead) return;
      const dmg = Math.max(1, Math.min(500, Math.round(num(msg.damage, 10))));
      const dx = Math.max(-1, Math.min(1, num(msg.dx, 0)));
      const dz = Math.max(-1, Math.min(1, num(msg.dz, 0)));
      const kb = Math.max(0.35, Math.min(2.6, num(msg.knockback, 1.0)));
      const crit = Boolean(msg.crit);

      z.hp = Math.max(0, z.hp - dmg);
      z.state = 'chase';
      const pushDist = (z.isBoss ? 0.12 : 0.25) * kb;
      const nx = clampWorld(z.x + dx * pushDist);
      const nz = clampWorld(z.z + dz * pushDist);
      if (distToSafeZone(nx, nz) >= SAFE_ZONE_RADIUS + 0.5) {
        z.x = nx;
        z.z = nz;
      }
      if (kb >= 1.35) {
        z.staggerTimer = Math.max(z.staggerTimer, Math.min(0.24, 0.08 * kb));
      }
      if (!z.isBoss && !z.isCrawler && z.hp > 0 && z.hp < z.maxHp * 0.28 && Math.random() < 0.35) {
        z.isCrawler = true;
        z.isRunner = false;
        z.baseSpeed = Math.min(z.baseSpeed, 1.4);
      }

      broadcastNear(z.x, z.z, 95, {
        type: 'zombie_damage',
        zombieId: z.id,
        attackerId: state.id,
        damage: dmg,
        crit,
        hp: z.hp,
        maxHp: z.maxHp,
        isCrawler: z.isCrawler,
        dx: r2(dx),
        dz: r2(dz),
        knockback: r2(kb),
      });

      if (z.hp <= 0) {
        z.dead = true;
        z.despawnTimer = 10.0;
        const xp = z.bossXp || Math.round((16 + z.level * 2.4) * (z.variant === 'swat' ? 1.4 : 1.0));
        broadcastNear(z.x, z.z, 95, {
          type: 'zombie_kill',
          zombieId: z.id,
          killerId: state.id,
          xp,
          level: z.level,
          zoneTier: z.zoneTier || 1,
          isBoss: Boolean(z.isBoss),
          bossType: z.bossType || '',
          dx: r2(dx),
          dz: r2(dz),
          knockback: r2(kb),
        });
      }
    }
  });

  ws.on('close', () => {
    const leaving = players.get(ws);
    players.delete(ws);
    if (leaving) {
      if (leaving.authUsername && leaving.joined && leaving.hasPositionUpdate) {
        db.saveCharacterState(leaving.authUsername, {
          x: leaving.x,
          z: leaving.z,
          hp: Math.max(1, Math.round(leaving.hp || 100)),
        }).catch(() => {});
      }
      if (leaving.joined && !leaving.invisible) {
        broadcast({ type: 'chat', name: 'RÁDIO', text: `${leaving.name} desconectou.` });
      }
      console.log(`[-] Disconnected: ${leaving.id} (@${leaving.username}) (online: ${players.size})`);
    }
  });

  ws.on('error', () => { /* evita crash em socket quebrado */ });
});

// Heartbeat para derrubar sockets mortos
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

// Simulação autoritativa dos zumbis + Spatial AOI Snapshot a 15 Hz (66ms)
let lastSimMs = Date.now();
let hordeTickAcc = 0;

setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.12, (now - lastSimMs) / 1000);
  lastSimMs = now;
  if (players.size === 0) return;

  const activePlayers = Array.from(players.values()).filter((p) => p.joined);
  if (activePlayers.length === 0) return;

  // Atualiza Director de Hordas a cada ~0.85s (popula todas as zonas ao redor de cada jogador!)
  hordeTickAcc += dt;
  if (hordeTickAcc >= 0.85) {
    hordeTickAcc = 0;
    maintainZoneHordes(activePlayers);
  }

  const validTargets = activePlayers.filter(
    (p) => p.alive && !p.inSafezoneUi && !p.invisible && !p.godMode && distToSafeZone(p.x, p.z) > SAFE_ZONE_RADIUS
  );

  for (let i = serverZombies.length - 1; i >= 0; i--) {
    const z = serverZombies[i];
    if (z.dead) {
      z.despawnTimer -= dt;
      if (z.despawnTimer <= 0) removeServerZombieAt(i);
      continue;
    }

    if (z.attackCooldown > 0) z.attackCooldown = Math.max(0, z.attackCooldown - dt);
    if (z.staggerTimer > 0) z.staggerTimer = Math.max(0, z.staggerTimer - dt);

    let target = null;
    let bestDist = Infinity;
    for (const p of validTargets) {
      const d = Math.hypot(p.x - z.x, p.z - z.z);
      if (d < bestDist) {
        bestDist = d;
        target = p;
      }
    }

    const aggroR = z.isBoss ? 30.0 : (z.isRunner ? 26.0 : 22.0);
    if (target && bestDist < aggroR) {
      z.state = 'chase';
    } else if (!target || bestDist > aggroR * 1.9) {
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
      const attackReach = z.isBoss ? 1.65 : 1.34;
      if (d > attackReach) {
        moveSpd = z.staggerTimer > 0 ? z.baseSpeed * 0.22 : z.baseSpeed;
        mx = (dx / d) * moveSpd;
        mz = (dz / d) * moveSpd;
      } else if (z.attackCooldown <= 0) {
        z.attackCooldown = z.bossType === 'boss_titan' ? 1.55 : (z.isBoss ? 1.05 : 1.15);
        const zDmg = z.bossDmg || Math.round(12 * z.dmgMult);
        broadcastNear(z.x, z.z, 85, {
          type: 'zombie_attack',
          zombieId: z.id,
          targetId: target.id,
          damage: zDmg,
          dx: r2(dx / d),
          dz: r2(dz / d),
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

    // Separação leve entre zumbis próximos na horda (evita empilharem no mesmo ponto!)
    if (moveSpd > 0.01) {
      for (let j = Math.max(0, i - 14); j < Math.min(serverZombies.length, i + 14); j++) {
        if (i === j) continue;
        const oz = serverZombies[j];
        if (oz.dead) continue;
        const sx = z.x - oz.x;
        const sz = z.z - oz.z;
        const sd2 = sx * sx + sz * sz;
        if (sd2 < 0.82 && sd2 > 0.0004) {
          const sd = Math.sqrt(sd2);
          mx += (sx / sd) * 1.25;
          mz += (sz / sd) * 1.25;
        }
      }
    }

    z.speed = moveSpd;
    if (Math.abs(mx) > 0.01 || Math.abs(mz) > 0.01) {
      let nx = clampWorld(z.x + mx * dt);
      let nz = clampWorld(z.z + mz * dt);
      const ns = getNearestSafeZone(nx, nz);
      if (ns.dist < SAFE_ZONE_RADIUS + 0.8 && ns.dist > 0.01) {
        const dxS = nx - ns.sz.x;
        const dzS = nz - ns.sz.z;
        nx = ns.sz.x + (dxS / ns.dist) * (SAFE_ZONE_RADIUS + 0.8);
        nz = ns.sz.z + (dzS / ns.dist) * (SAFE_ZONE_RADIUS + 0.8);
        z.wanderAngle = Math.atan2(dxS, dzS);
      }
      z.x = nx;
      z.z = nz;
    }
  }

  // Serialização compacta de players (oculta ADM invisível para jogadores comuns)
  const packPlayer = (p) => ({
    id: p.id,
    username: p.username,
    name: p.name,
    gender: p.gender,
    skinHex: p.skinHex,
    hairStyle: p.hairStyle,
    hairColor: p.hairColor,
    x: r1(p.x),
    z: r1(p.z),
    yaw: r2(p.yaw),
    speed: r1(p.speed),
    hasGun: p.hasGun,
    weaponMode: p.weaponMode,
    weaponId: p.weaponId,
    isFiring: p.isFiring,
    inSafezoneUi: p.inSafezoneUi,
    hp: p.hp,
    maxHp: p.maxHp,
    alive: p.alive,
    equipped: p.equipped,
  });

  const adminPlayers = activePlayers.map(packPlayer);
  const publicPlayers = activePlayers.filter((p) => !p.invisible).map(packPlayer);

  // Spatial AOI por cliente: cada jogador recebe SOMENTE os zumbis visíveis ao seu redor!
  const aoiR2 = ZOMBIE_AOI_RADIUS * ZOMBIE_AOI_RADIUS;
  for (const [clientWs, clientState] of players.entries()) {
    if (clientWs.readyState !== 1 || !clientState.joined) continue;

    const near = [];
    for (let i = 0; i < serverZombies.length; i++) {
      const z = serverZombies[i];
      const dx = z.x - clientState.x;
      const dz = z.z - clientState.z;
      const d2 = dx * dx + dz * dz;
      if (d2 <= aoiR2) {
        near.push({ z, d2 });
      }
    }
    if (near.length > MAX_ZOMBIES_PER_CLIENT) {
      near.sort((a, b) => a.d2 - b.d2);
      near.length = MAX_ZOMBIES_PER_CLIENT;
    }

    const packedZombies = near.map(({ z }) => ({
      id: z.id,
      x: r1(z.x),
      z: r1(z.z),
      yaw: r2(z.yaw),
      hp: z.hp,
      maxHp: z.maxHp,
      spd: r1(z.speed),
      v: z.variant,
      run: z.isRunner ? 1 : 0,
      crw: z.isCrawler ? 1 : 0,
      boss: z.isBoss ? 1 : 0,
      bt: z.bossType || '',
      sc: z.scale,
      si: z.skinIdx,
      shi: z.shirtIdx,
      pi: z.pantsIdx,
      lvl: z.level,
      dead: z.dead ? 1 : 0,
    }));

    clientWs.send(JSON.stringify({
      type: 'state',
      t: now,
      players: clientState.isAdmin ? adminPlayers : publicPlayers,
      zombies: packedZombies,
    }));
  }
}, 66);

(async () => {
  try {
    await db.init();
    server.listen(PORT, () => {
      console.log(`Ashes of War MMO Server running on port ${PORT} (HTTP + WebSocket | DB=${db.USE_PG ? 'PostgreSQL' : 'SQLite'})`);
    });
  } catch (err) {
    console.error('[BOOT FATAL] Failed to initialize database:', err);
    process.exit(1);
  }
})();
