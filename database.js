// database.js — Persistent MMO Database for Ashes of War (SQLite via built-in node:sqlite + scrypt password hashing)
// Stores Accounts, Auth Sessions, Characters (6 stats, stat points, bank cash, storage slots), Equipment, Weapons, Ammo, Backpack, Storage Vault & Player Marketplace!
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'ashes_of_war.db');
const DEFAULT_SPAWN_X = -1344;
const DEFAULT_SPAWN_Z = 9.5;
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'shady').toLowerCase();
const ADMIN_SECRET_HASH = process.env.ADMIN_SECRET_HASH || 'aow_adm_salt_2026:201012a639500adf616b4b164bb0d8d289ed414c626f605882a3c9613d1a43f4';

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS accounts (
    username TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_login INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (username) REFERENCES accounts(username) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS characters (
    username TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    gender TEXT NOT NULL DEFAULT 'female',
    skin_hex TEXT NOT NULL DEFAULT '#dfb08a',
    hair_style INTEGER NOT NULL DEFAULT 0,
    hair_color TEXT NOT NULL DEFAULT '#4e3320',
    level INTEGER NOT NULL DEFAULT 1,
    xp INTEGER NOT NULL DEFAULT 0,
    kills INTEGER NOT NULL DEFAULT 0,
    cash INTEGER NOT NULL DEFAULT 0,
    bank_cash INTEGER NOT NULL DEFAULT 0,
    storage_slots INTEGER NOT NULL DEFAULT 40,
    stat_points INTEGER NOT NULL DEFAULT 0,
    hp REAL NOT NULL DEFAULT 100,
    hunger REAL NOT NULL DEFAULT 100,
    thirst REAL NOT NULL DEFAULT 100,
    pos_x REAL NOT NULL DEFAULT ${DEFAULT_SPAWN_X},
    pos_z REAL NOT NULL DEFAULT ${DEFAULT_SPAWN_Z},
    weapon_slot INTEGER NOT NULL DEFAULT 1,
    has_knife INTEGER NOT NULL DEFAULT 0,
    knife_id TEXT,
    has_pistol INTEGER NOT NULL DEFAULT 0,
    pistol_id TEXT,
    pistol_mag INTEGER NOT NULL DEFAULT 0,
    has_rifle INTEGER NOT NULL DEFAULT 0,
    rifle_id TEXT,
    mag_ammo INTEGER NOT NULL DEFAULT 0,
    reserve_ammo INTEGER NOT NULL DEFAULT 0,
    equipped_json TEXT NOT NULL DEFAULT '{}',
    bag_json TEXT NOT NULL DEFAULT '[]',
    bank_json TEXT NOT NULL DEFAULT '[]',
    stats_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (username) REFERENCES accounts(username) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS marketplace_listings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_username TEXT NOT NULL,
    seller_name TEXT NOT NULL,
    item_type TEXT NOT NULL,
    qty INTEGER NOT NULL DEFAULT 1,
    price INTEGER NOT NULL,
    zone TEXT NOT NULL DEFAULT 'Safezone Oeste',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (seller_username) REFERENCES accounts(username) ON DELETE CASCADE
  );
`);

// Safe incremental schema migrations for existing SQLite databases
for (const ddl of [
  'ALTER TABLE characters ADD COLUMN bank_cash INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE characters ADD COLUMN storage_slots INTEGER NOT NULL DEFAULT 40',
  'ALTER TABLE characters ADD COLUMN stat_points INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE sessions ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0',
]) {
  try { db.exec(ddl); } catch { /* column already exists */ }
}

// Garante que a conta ADM exista mesmo num banco novo (ex.: deploy limpo no Render)
if (!db.prepare('SELECT username FROM accounts WHERE username = ?').get(ADMIN_USERNAME)) {
  const now = Date.now();
  db.prepare('INSERT INTO accounts (username, password_hash, created_at, last_login) VALUES (?, ?, ?, ?)')
    .run(ADMIN_USERNAME, ADMIN_SECRET_HASH, now, now);
}

// One-time migration: move characters previously saved near old center (0, 0) to new West Safezone (-1344, 9.5)
const migratedWest = db.prepare("SELECT value FROM schema_meta WHERE key = 'west_safezone_migrated'").get();
if (!migratedWest) {
  db.prepare(`
    UPDATE characters
    SET pos_x = ?, pos_z = ?
    WHERE (pos_x * pos_x + pos_z * pos_z) < 900
  `).run(DEFAULT_SPAWN_X, DEFAULT_SPAWN_Z);
  db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('west_safezone_migrated', '1')").run();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, origHex] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 32);
  const orig = Buffer.from(origHex, 'hex');
  if (derived.length !== orig.length) return false;
  return crypto.timingSafeEqual(derived, orig);
}

function cleanText(v, max) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
}

function cleanColor(v, fallback) {
  const s = String(v || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function safeJsonParse(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function sanitizeEquipped(eq) {
  if (!eq || typeof eq !== 'object' || Array.isArray(eq)) return {};
  const allowedSlots = ['head', 'torso', 'legs', 'feet', 'backpack'];
  const out = {};
  for (const k of allowedSlots) {
    out[k] = eq[k] ? cleanText(eq[k], 40) : null;
  }
  return out;
}

function sanitizeItemList(list, maxItems = 120) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < Math.min(list.length, maxItems); i++) {
    const it = list[i];
    if (!it || typeof it !== 'object' || !it.type) continue;
    const type = cleanText(it.type, 40);
    if (!type) continue;
    const qty = Math.max(1, Math.min(9999, Math.floor(num(it.qty, 1))));
    out.push({ type, qty });
  }
  return out;
}

function normalizeStats(raw, prev = null) {
  const p = prev || {};
  const src = raw && typeof raw === 'object' ? raw : {};
  const clampStat = (v, fb = 0) => Math.max(0, Math.min(100, Math.floor(num(v, fb))));
  return {
    reload: clampStat(src.reload ?? src.reloading, p.reload ?? p.reloading ?? 0),
    accuracy: clampStat(src.accuracy, p.accuracy ?? 0),
    agility: clampStat(src.agility, p.agility ?? 0),
    critical: clampStat(src.critical, p.critical ?? 0),
    endurance: clampStat(src.endurance ?? src.strength, p.endurance ?? 0),
    attackSpeed: clampStat(src.attackSpeed, p.attackSpeed ?? 0),
  };
}

function rowToCharacter(row) {
  if (!row) return null;
  return {
    username: row.username,
    name: row.name,
    gender: row.gender === 'male' ? 'male' : 'female',
    skinHex: row.skin_hex,
    hairStyle: row.hair_style,
    hairColor: row.hair_color,
    level: row.level,
    xp: row.xp,
    kills: row.kills,
    cash: row.cash,
    bankCash: row.bank_cash ?? 0,
    storageSlots: row.storage_slots ?? 40,
    statPoints: row.stat_points ?? 0,
    hp: row.hp,
    hunger: row.hunger,
    thirst: row.thirst,
    x: row.pos_x,
    z: row.pos_z,
    weaponSlot: row.weapon_slot,
    hasKnife: Boolean(row.has_knife),
    knifeId: row.knife_id || null,
    hasPistol: Boolean(row.has_pistol),
    pistolId: row.pistol_id || null,
    pistolMag: row.pistol_mag || 0,
    hasRifle: Boolean(row.has_rifle),
    rifleId: row.rifle_id || null,
    magAmmo: row.mag_ammo || 0,
    reserveAmmo: row.reserve_ammo || 0,
    equipped: safeJsonParse(row.equipped_json, { head: null, torso: null, legs: null, feet: null, backpack: null }),
    bag: safeJsonParse(row.bag_json, []),
    bank: safeJsonParse(row.bank_json, []),
    stats: normalizeStats(safeJsonParse(row.stats_json, {})),
    updatedAt: row.updated_at,
  };
}

// Node 22.15 node:sqlite compatibility: prepare on demand so statements never get finalized across calls
function mkStmt(sql) {
  return {
    get: (...args) => db.prepare(sql).get(...args),
    all: (...args) => db.prepare(sql).all(...args),
    run: (...args) => db.prepare(sql).run(...args),
  };
}

const stmtGetAccount = mkStmt('SELECT username, password_hash, created_at, last_login FROM accounts WHERE username = ?');
const stmtInsertAccount = mkStmt('INSERT INTO accounts (username, password_hash, created_at, last_login) VALUES (?, ?, ?, ?)');
const stmtTouchLogin = mkStmt('UPDATE accounts SET last_login = ? WHERE username = ?');
const stmtCountAccounts = mkStmt('SELECT COUNT(*) AS cnt FROM accounts');
const stmtCountCharacters = mkStmt('SELECT COUNT(*) AS cnt FROM characters');
const stmtCountListings = mkStmt('SELECT COUNT(*) AS cnt FROM marketplace_listings');

const stmtInsertSession = mkStmt('INSERT INTO sessions (token, username, created_at, expires_at, is_admin) VALUES (?, ?, ?, ?, ?)');
const stmtGetSession = mkStmt('SELECT token, username, expires_at, is_admin FROM sessions WHERE token = ?');
const stmtSetSessionAdmin = mkStmt('UPDATE sessions SET is_admin = ? WHERE token = ?');
const stmtDeleteSession = mkStmt('DELETE FROM sessions WHERE token = ?');

const stmtGetChar = mkStmt('SELECT * FROM characters WHERE username = ?');
const stmtUpsertChar = mkStmt(`
  INSERT INTO characters (
    username, name, gender, skin_hex, hair_style, hair_color,
    level, xp, kills, cash, bank_cash, storage_slots, stat_points,
    hp, hunger, thirst, pos_x, pos_z,
    weapon_slot, has_knife, knife_id, has_pistol, pistol_id, pistol_mag,
    has_rifle, rifle_id, mag_ammo, reserve_ammo,
    equipped_json, bag_json, bank_json, stats_json, updated_at
  ) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?, ?, ?
  )
  ON CONFLICT(username) DO UPDATE SET
    name = excluded.name,
    gender = excluded.gender,
    skin_hex = excluded.skin_hex,
    hair_style = excluded.hair_style,
    hair_color = excluded.hair_color,
    level = excluded.level,
    xp = excluded.xp,
    kills = excluded.kills,
    cash = excluded.cash,
    bank_cash = excluded.bank_cash,
    storage_slots = excluded.storage_slots,
    stat_points = excluded.stat_points,
    hp = excluded.hp,
    hunger = excluded.hunger,
    thirst = excluded.thirst,
    pos_x = excluded.pos_x,
    pos_z = excluded.pos_z,
    weapon_slot = excluded.weapon_slot,
    has_knife = excluded.has_knife,
    knife_id = excluded.knife_id,
    has_pistol = excluded.has_pistol,
    pistol_id = excluded.pistol_id,
    pistol_mag = excluded.pistol_mag,
    has_rifle = excluded.has_rifle,
    rifle_id = excluded.rifle_id,
    mag_ammo = excluded.mag_ammo,
    reserve_ammo = excluded.reserve_ammo,
    equipped_json = excluded.equipped_json,
    bag_json = excluded.bag_json,
    bank_json = excluded.bank_json,
    stats_json = excluded.stats_json,
    updated_at = excluded.updated_at
`);

const stmtListMarket = mkStmt(`
  SELECT id, seller_username, seller_name, item_type, qty, price, zone, created_at
  FROM marketplace_listings
  ORDER BY price ASC, created_at DESC
  LIMIT 200
`);
const stmtGetListing = mkStmt('SELECT * FROM marketplace_listings WHERE id = ?');
const stmtInsertListing = mkStmt(`
  INSERT INTO marketplace_listings (seller_username, seller_name, item_type, qty, price, zone, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const stmtDeleteListing = mkStmt('DELETE FROM marketplace_listings WHERE id = ?');
const stmtAddBankCash = mkStmt('UPDATE characters SET bank_cash = bank_cash + ?, updated_at = ? WHERE username = ?');

function isValidAdminCredentials(username, password) {
  if (cleanText(username, 20).toLowerCase() !== ADMIN_USERNAME) return false;
  return verifyPassword(String(password || '').trim(), ADMIN_SECRET_HASH);
}

function createSession(username, isAdmin = false) {
  const now = Date.now();
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = now + 30 * 24 * 60 * 60 * 1000; // 30 dias
  stmtInsertSession.run(token, username, now, expiresAt, isAdmin ? 1 : 0);
  return token;
}

function getAccountPayload(username, isAdmin = false) {
  const acc = stmtGetAccount.get(username);
  if (!acc) return null;
  const charRow = stmtGetChar.get(username);
  return {
    username: acc.username,
    createdAt: acc.created_at,
    isAdmin: Boolean(isAdmin && acc.username === ADMIN_USERNAME),
    character: rowToCharacter(charRow),
  };
}

function registerAccount(usernameRaw, passwordRaw) {
  const username = cleanText(usernameRaw, 20).toLowerCase();
  const pass = String(passwordRaw || '').trim();
  if (username.length < 3) return { ok: false, error: 'O usuário precisa ter pelo menos 3 caracteres.' };
  if (!/^[a-z0-9_.-]+$/.test(username)) return { ok: false, error: 'Use apenas letras, números, ponto ou _ no usuário.' };
  if (pass.length < 4) return { ok: false, error: 'A senha precisa ter pelo menos 4 caracteres.' };
  if (stmtGetAccount.get(username)) return { ok: false, error: 'Esta conta já existe! Faça login na aba Entrar.' };

  const now = Date.now();
  stmtInsertAccount.run(username, hashPassword(pass), now, now);
  const token = createSession(username, false);
  return { ok: true, token, account: getAccountPayload(username, false) };
}

function loginAccount(usernameRaw, passwordRaw) {
  const username = cleanText(usernameRaw, 20).toLowerCase();
  const pass = String(passwordRaw || '').trim();
  const acc = stmtGetAccount.get(username);
  if (!acc) return { ok: false, error: 'Conta não encontrada. Crie uma conta na aba Criar Conta.' };
  if (!verifyPassword(pass, acc.password_hash)) return { ok: false, error: 'Senha incorreta. Tente novamente.' };

  const isAdmin = isValidAdminCredentials(username, pass);
  stmtTouchLogin.run(Date.now(), username);
  const token = createSession(username, isAdmin);
  return { ok: true, token, account: getAccountPayload(username, isAdmin) };
}

function resolveSessionInfo(tokenRaw) {
  const token = cleanText(tokenRaw, 80);
  if (!token) return null;
  const s = stmtGetSession.get(token);
  if (!s) return null;
  if (s.expires_at < Date.now()) {
    stmtDeleteSession.run(token);
    return null;
  }
  return {
    username: s.username,
    isAdmin: Boolean(s.is_admin && s.username === ADMIN_USERNAME),
  };
}

function resolveSession(tokenRaw) {
  const info = resolveSessionInfo(tokenRaw);
  return info ? info.username : null;
}

function verifyAdminUnlock(tokenRaw, usernameRaw, passwordRaw) {
  const info = resolveSessionInfo(tokenRaw);
  if (!info || info.username !== ADMIN_USERNAME) {
    return { ok: false, error: 'Acesso negado.' };
  }
  if (!isValidAdminCredentials(usernameRaw, passwordRaw)) {
    return { ok: false, error: 'Login ou senha ADM inválidos.' };
  }
  stmtSetSessionAdmin.run(1, cleanText(tokenRaw, 80));
  return { ok: true, isAdmin: true };
}

function logoutSession(tokenRaw) {
  const token = cleanText(tokenRaw, 80);
  if (token) stmtDeleteSession.run(token);
}

function saveCharacterState(username, data) {
  if (!username || !stmtGetAccount.get(username)) return null;
  const existingChar = rowToCharacter(stmtGetChar.get(username));
  const prev = existingChar || {
    name: username.charAt(0).toUpperCase() + username.slice(1),
    gender: 'female',
    skinHex: '#dfb08a',
    hairStyle: 0,
    hairColor: '#4e3320',
    level: 1,
    xp: 0,
    kills: 0,
    cash: 0,
    bankCash: 0,
    storageSlots: 40,
    statPoints: 0,
    hp: 100,
    hunger: 100,
    thirst: 100,
    x: DEFAULT_SPAWN_X,
    z: DEFAULT_SPAWN_Z,
    weaponSlot: 1,
    hasKnife: false,
    knifeId: null,
    hasPistol: false,
    pistolId: null,
    pistolMag: 0,
    hasRifle: false,
    rifleId: null,
    magAmmo: 0,
    reserveAmmo: 0,
    equipped: { head: null, torso: null, legs: null, feet: null, backpack: null },
    bag: [{ type: 'bandage', qty: 1 }],
    bank: [],
    stats: normalizeStats({}),
  };

  const mergedStats = data.stats !== undefined ? normalizeStats(data.stats, prev.stats) : prev.stats;
  const maxAllowedHp = 100 + Math.round((mergedStats.endurance || 0) * 1.2);

  // Nome e gênero são definitivos após a criação inicial do personagem!
  const lockedName = existingChar ? existingChar.name : (cleanText(data.name ?? prev.name, 16) || prev.name);
  const lockedGender = existingChar ? existingChar.gender : ((data.gender ?? prev.gender) === 'male' ? 'male' : 'female');

  const merged = {
    name: lockedName,
    gender: lockedGender,
    skinHex: cleanColor(data.skinHex ?? prev.skinHex, prev.skinHex),
    hairStyle: Math.max(0, Math.min(5, Math.floor(num(data.hairStyle, prev.hairStyle)))),
    hairColor: cleanColor(data.hairColor ?? prev.hairColor, prev.hairColor),
    level: Math.max(1, Math.min(60, Math.floor(num(data.level, prev.level)))),
    xp: Math.max(0, Math.floor(num(data.xp, prev.xp))),
    kills: Math.max(0, Math.floor(num(data.kills, prev.kills))),
    cash: Math.max(0, Math.floor(num(data.cash, prev.cash))),
    bankCash: Math.max(0, Math.floor(num(data.bankCash, prev.bankCash))),
    storageSlots: Math.max(40, Math.min(120, Math.floor(num(data.storageSlots, prev.storageSlots)))),
    statPoints: Math.max(0, Math.min(300, Math.floor(num(data.statPoints, prev.statPoints)))),
    hp: Math.max(1, Math.min(maxAllowedHp, num(data.hp, prev.hp))),
    hunger: Math.max(0, Math.min(100, num(data.hunger, prev.hunger))),
    thirst: Math.max(0, Math.min(100, num(data.thirst, prev.thirst))),
    x: Math.max(-1680, Math.min(1680, num(data.x, prev.x))),
    z: Math.max(-1680, Math.min(1680, num(data.z, prev.z))),
    weaponSlot: Math.max(1, Math.min(4, Math.floor(num(data.weaponSlot, prev.weaponSlot)))),
    hasKnife: data.hasKnife !== undefined ? Boolean(data.hasKnife) : prev.hasKnife,
    knifeId: data.knifeId !== undefined ? (data.knifeId ? cleanText(data.knifeId, 40) : null) : prev.knifeId,
    hasPistol: data.hasPistol !== undefined ? Boolean(data.hasPistol) : prev.hasPistol,
    pistolId: data.pistolId !== undefined ? (data.pistolId ? cleanText(data.pistolId, 40) : null) : prev.pistolId,
    pistolMag: Math.max(0, Math.min(200, Math.floor(num(data.pistolMag, prev.pistolMag)))),
    hasRifle: data.hasRifle !== undefined ? Boolean(data.hasRifle) : prev.hasRifle,
    rifleId: data.rifleId !== undefined ? (data.rifleId ? cleanText(data.rifleId, 40) : null) : prev.rifleId,
    magAmmo: Math.max(0, Math.min(500, Math.floor(num(data.magAmmo, prev.magAmmo)))),
    reserveAmmo: Math.max(0, Math.min(99999, Math.floor(num(data.reserveAmmo, prev.reserveAmmo)))),
    equipped: data.equipped !== undefined ? sanitizeEquipped(data.equipped) : prev.equipped,
    bag: data.bag !== undefined ? sanitizeItemList(data.bag, 40) : prev.bag,
    bank: data.bank !== undefined ? sanitizeItemList(data.bank, 120) : prev.bank,
    stats: mergedStats,
  };

  stmtUpsertChar.run(
    username,
    merged.name,
    merged.gender,
    merged.skinHex,
    merged.hairStyle,
    merged.hairColor,
    merged.level,
    merged.xp,
    merged.kills,
    merged.cash,
    merged.bankCash,
    merged.storageSlots,
    merged.statPoints,
    merged.hp,
    merged.hunger,
    merged.thirst,
    merged.x,
    merged.z,
    merged.weaponSlot,
    merged.hasKnife ? 1 : 0,
    merged.knifeId,
    merged.hasPistol ? 1 : 0,
    merged.pistolId,
    merged.pistolMag,
    merged.hasRifle ? 1 : 0,
    merged.rifleId,
    merged.magAmmo,
    merged.reserveAmmo,
    JSON.stringify(merged.equipped),
    JSON.stringify(merged.bag),
    JSON.stringify(merged.bank),
    JSON.stringify(merged.stats),
    Date.now(),
  );

  return rowToCharacter(stmtGetChar.get(username));
}

// =========================================================================
// PLAYER-TO-PLAYER MARKETPLACE (SQLite backed!)
// =========================================================================
function listMarketListings() {
  return stmtListMarket.all().map((r) => ({
    id: r.id,
    sellerUsername: r.seller_username,
    sellerName: r.seller_name,
    itemType: r.item_type,
    qty: r.qty,
    price: r.price,
    zone: r.zone,
    createdAt: r.created_at,
  }));
}

function createMarketListing(username, itemTypeRaw, qtyRaw, priceRaw, bagIndexRaw = -1) {
  const char = rowToCharacter(stmtGetChar.get(username));
  if (!char) return { ok: false, error: 'Personagem não encontrado.' };

  const itemType = cleanText(itemTypeRaw, 40);
  const qty = Math.max(1, Math.min(9999, Math.floor(num(qtyRaw, 1))));
  const price = Math.max(1, Math.min(99999999, Math.floor(num(priceRaw, 10))));
  if (!itemType) return { ok: false, error: 'Item inválido.' };

  const bag = Array.isArray(char.bag) ? [...char.bag] : [];
  let idx = Number.isInteger(bagIndexRaw) && bagIndexRaw >= 0 && bagIndexRaw < bag.length && bag[bagIndexRaw]?.type === itemType
    ? bagIndexRaw
    : bag.findIndex((it) => it && it.type === itemType && (it.qty || 1) >= qty);
  if (idx < 0) return { ok: false, error: 'Item não encontrado na sua mochila.' };

  const entry = { ...bag[idx] };
  const avail = Math.max(1, Math.floor(num(entry.qty, 1)));
  const sellQty = Math.min(avail, qty);
  if (avail > sellQty) {
    bag[idx] = { type: entry.type, qty: avail - sellQty };
  } else {
    bag.splice(idx, 1);
  }

  const now = Date.now();
  const res = stmtInsertListing.run(username, char.name, itemType, sellQty, price, 'Safezone Oeste', now);
  const updatedChar = saveCharacterState(username, { bag });

  return {
    ok: true,
    listing: {
      id: Number(res.lastInsertRowid),
      sellerUsername: username,
      sellerName: char.name,
      itemType,
      qty: sellQty,
      price,
      zone: 'Safezone Oeste',
      createdAt: now,
    },
    character: updatedChar,
  };
}

function buyMarketListing(buyerUsername, listingIdRaw) {
  const listingId = Math.floor(num(listingIdRaw, -1));
  const listing = stmtGetListing.get(listingId);
  if (!listing) return { ok: false, error: 'Este anúncio já foi vendido ou removido.' };
  if (listing.seller_username === buyerUsername) {
    return { ok: false, error: 'Você não pode comprar seu próprio anúncio. Use Cancelar.' };
  }

  const buyer = rowToCharacter(stmtGetChar.get(buyerUsername));
  if (!buyer) return { ok: false, error: 'Personagem comprador não encontrado.' };
  if (buyer.cash < listing.price) {
    return { ok: false, error: `U$ ${listing.price} necessários em mãos (saque no Banco se tiver guardado).` };
  }

  const bag = Array.isArray(buyer.bag) ? [...buyer.bag] : [];
  bag.push({ type: listing.item_type, qty: listing.qty });

  stmtDeleteListing.run(listingId);
  // Credit seller's bank_cash atomically!
  stmtAddBankCash.run(listing.price, Date.now(), listing.seller_username);
  const updatedBuyer = saveCharacterState(buyerUsername, {
    cash: buyer.cash - listing.price,
    bag,
  });

  return {
    ok: true,
    bought: {
      id: listing.id,
      itemType: listing.item_type,
      qty: listing.qty,
      price: listing.price,
      sellerName: listing.seller_name,
    },
    character: updatedBuyer,
  };
}

function cancelMarketListing(username, listingIdRaw) {
  const listingId = Math.floor(num(listingIdRaw, -1));
  const listing = stmtGetListing.get(listingId);
  if (!listing) return { ok: false, error: 'Anúncio não encontrado.' };
  if (listing.seller_username !== username) return { ok: false, error: 'Você só pode cancelar seus próprios anúncios.' };

  const char = rowToCharacter(stmtGetChar.get(username));
  if (!char) return { ok: false, error: 'Personagem não encontrado.' };

  const bag = Array.isArray(char.bag) ? [...char.bag] : [];
  bag.push({ type: listing.item_type, qty: listing.qty });
  stmtDeleteListing.run(listingId);
  const updatedChar = saveCharacterState(username, { bag });

  return { ok: true, character: updatedChar };
}

function getDbStats() {
  return {
    engine: 'sqlite',
    path: DB_PATH,
    accounts: stmtCountAccounts.get().cnt,
    characters: stmtCountCharacters.get().cnt,
    marketListings: stmtCountListings.get().cnt,
  };
}

module.exports = {
  DB_PATH,
  DEFAULT_SPAWN_X,
  DEFAULT_SPAWN_Z,
  ADMIN_USERNAME,
  registerAccount,
  loginAccount,
  resolveSession,
  resolveSessionInfo,
  verifyAdminUnlock,
  logoutSession,
  getAccountPayload,
  saveCharacterState,
  listMarketListings,
  createMarketListing,
  buyMarketListing,
  cancelMarketListing,
  getDbStats,
};
