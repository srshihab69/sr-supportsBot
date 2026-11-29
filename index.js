/**
 * SR AdNet — Telegram Support & In-House "SR-Brain" AI Assistant
 * Stack: Express + node-telegram-bot-api + Firebase Admin (Firestore + RTDB)
 * No third-party AI APIs. All NLP/diagnostics run locally in this process.
 */
'use strict';
require('dotenv').config();

const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const admin = require('firebase-admin');

/* =====================================================================
 * 1. CONFIGURATION
 * ===================================================================== */
const CONFIG = {
  BOT_TOKEN: process.env.BOT_TOKEN || '',
  BOT_MODE: (process.env.BOT_MODE || 'polling').toLowerCase(),
  WEBHOOK_URL: (process.env.WEBHOOK_URL || '').replace(/\/+$/, ''),
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || crypto.randomBytes(24).toString('hex'),
  PORT: Number(process.env.PORT || 3000),
  ADMIN_GROUP_ID: process.env.ADMIN_GROUP_ID ? Number(process.env.ADMIN_GROUP_ID) : null,
  BOT_OWNER_ID: process.env.BOT_OWNER_ID ? Number(process.env.BOT_OWNER_ID) : null,
  AUTHORIZED_ADMIN_IDS: (process.env.AUTHORIZED_ADMIN_IDS || '')
    .split(',').map((s) => s.trim()).filter(Boolean).map(Number).filter(Number.isFinite),
  FIREBASE_DATABASE_URL: process.env.FIREBASE_DATABASE_URL || '',
  FIREBASE_SERVICE_ACCOUNT_PATH: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
  FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
  ADVERTISER_WEBAPP_URL: process.env.ADVERTISER_WEBAPP_URL || 'https://t.me',
  PUBLISHER_WEBAPP_URL: process.env.PUBLISHER_WEBAPP_URL || 'https://t.me',
  AI_CONFIDENCE_THRESHOLD: Number(process.env.AI_CONFIDENCE_THRESHOLD || 70),
  PAYOUT_SLA_HOURS: Number(process.env.PAYOUT_SLA_HOURS || 24),
  PAYOUT_SLA_HARD_HOURS: Number(process.env.PAYOUT_SLA_HARD_HOURS || 48),
  CURRENCY: process.env.CURRENCY_SYMBOL || '৳',
  SESSION_TTL_MS: 6 * 60 * 60 * 1000,
  CACHE_TTL_MS: 60 * 1000,
  DB_TIMEOUT_MS: 8000,
  DB_RETRIES: 3,
  RATE_BUCKET_CAPACITY: 8,
  RATE_REFILL_PER_SEC: 0.5,
  FRUSTRATION_ESCALATE_AT: 3,
  MAX_LIST_ITEMS: 8,
};

if (!CONFIG.BOT_TOKEN) {
  console.error('[FATAL] BOT_TOKEN is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

/* =====================================================================
 * 2. CENTRALIZED FIREBASE SCHEMA MAP
 *    Change names here to match production; nothing else needs editing.
 * ===================================================================== */
const DB_SCHEMA_MAP = {
  rtdb: {
    advertisers: 'users',                 // users/{TG_ID}
    publishers: 'publishers_list',        // publishers_list/{PUB_ID}
    publisherTgIdField: 'tg_id',          // orderByChild('tg_id')
    campaigns: 'campaigns',               // campaigns/{CAMPAIGN_ID}
    orders: 'orders',                     // orders/{ORDER_ID}
    channels: 'channels',                 // channels/{CHANNEL_ID}
    deposits: 'deposits',                 // deposits/{ID}
    withdrawals: 'withdrawals',           // withdrawals/{ID}
  },
  firestore: {
    adAudits: 'ad_audits',
    tickets: 'tickets',
    aiAuditLogs: 'ai_audit_logs',
    sessions: 'bot_sessions',
  },
  fields: {
    // shared
    tgId: 'tg_id',
    name: 'name',
    status: 'status',
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    // wallet
    balance: 'balance',
    escrow: 'escrow_balance',
    // advertiser / campaign
    advertiserId: 'advertiser_id',
    campaignTitle: 'title',
    budget: 'budget',
    spent: 'spent',
    rejectionReason: 'rejection_reason',
    flaggedKeywords: 'flagged_keywords',
    // publisher / channel
    publisherId: 'publisher_id',
    pubId: 'pub_id',
    channelUsername: 'username',
    channelChatId: 'chat_id',
    // orders
    orderCampaignId: 'campaign_id',
    targetViews: 'target_views',
    deliveredViews: 'delivered_views',
    terminationReason: 'termination_reason',
    // money
    amount: 'amount',
    method: 'method',
    txId: 'tx_id',
    // account
    accountStatus: 'account_status',
    banReason: 'ban_reason',
  },
  statusValues: {
    campaignRejected: ['rejected', 'declined'],
    campaignActive: ['active', 'running', 'approved'],
    orderTerminated: ['terminated', 'cancelled', 'removed'],
    pending: ['pending', 'processing', 'queued'],
    completed: ['completed', 'paid', 'success', 'approved'],
    failed: ['failed', 'rejected', 'declined'],
  },
};
const F = DB_SCHEMA_MAP.fields;
const S = DB_SCHEMA_MAP.statusValues;

/* =====================================================================
 * 3. SECURE LOGGER (masks tokens & keys)
 * ===================================================================== */
const SECRET_PATTERNS = [
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g,                         // bot tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /"private_key"\s*:\s*"[^"]+"/g,
  /AIza[0-9A-Za-z_-]{35}/g,                                    // Google API keys
];
function scrub(input) {
  let s = typeof input === 'string' ? input : (() => {
    try { return input instanceof Error ? `${input.message}\n${input.stack || ''}` : JSON.stringify(input); }
    catch { return String(input); }
  })();
  for (const p of SECRET_PATTERNS) s = s.replace(p, '[REDACTED]');
  if (CONFIG.BOT_TOKEN) s = s.split(CONFIG.BOT_TOKEN).join('[REDACTED_TOKEN]');
  if (CONFIG.WEBHOOK_SECRET) s = s.split(CONFIG.WEBHOOK_SECRET).join('[REDACTED_SECRET]');
  return s;
}
const log = {
  info: (...a) => console.log(new Date().toISOString(), '[INFO]', ...a.map(scrub)),
  warn: (...a) => console.warn(new Date().toISOString(), '[WARN]', ...a.map(scrub)),
  error: (...a) => console.error(new Date().toISOString(), '[ERROR]', ...a.map(scrub)),
};

/* =====================================================================
 * 4. FIREBASE INIT + RESILIENT WRAPPERS
 * ===================================================================== */
function loadServiceAccount() {
  if (CONFIG.FIREBASE_SERVICE_ACCOUNT_JSON) return JSON.parse(CONFIG.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (CONFIG.FIREBASE_SERVICE_ACCOUNT_PATH && fs.existsSync(CONFIG.FIREBASE_SERVICE_ACCOUNT_PATH)) {
    return JSON.parse(fs.readFileSync(CONFIG.FIREBASE_SERVICE_ACCOUNT_PATH, 'utf8'));
  }
  return null;
}
let firebaseReady = false;
try {
  const sa = loadServiceAccount();
  admin.initializeApp({
    credential: sa ? admin.credential.cert(sa) : admin.credential.applicationDefault(),
    databaseURL: CONFIG.FIREBASE_DATABASE_URL || undefined,
  });
  firebaseReady = true;
} catch (e) {
  log.error('Firebase init failed:', e);
}
const rtdb = firebaseReady && CONFIG.FIREBASE_DATABASE_URL ? admin.database() : null;
const firestore = firebaseReady ? admin.firestore() : null;
const FieldValue = admin.firestore.FieldValue;

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`Timeout after ${ms}ms: ${label}`)), ms); }),
  ]).finally(() => clearTimeout(t));
}
async function withRetry(fn, label, retries = CONFIG.DB_RETRIES) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try { return await withTimeout(fn(), CONFIG.DB_TIMEOUT_MS, label); }
    catch (e) {
      lastErr = e;
      log.warn(`DB attempt ${i + 1}/${retries} failed for ${label}:`, e.message);
      await new Promise((r) => setTimeout(r, 300 * 2 ** i));
    }
  }
  throw lastErr;
}

const cache = new Map();
function cacheGet(k) { const v = cache.get(k); if (!v) return undefined; if (Date.now() > v.exp) { cache.delete(k); return undefined; } return v.val; }
function cacheSet(k, val, ttl = CONFIG.CACHE_TTL_MS) { cache.set(k, { val, exp: Date.now() + ttl }); }
function cacheDel(prefix) { for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k); }

const DB = {
  async rtGet(path, { cached = true } = {}) {
    if (!rtdb) return null;
    const key = `rt:${path}`;
    if (cached) { const c = cacheGet(key); if (c !== undefined) return c; }
    const snap = await withRetry(() => rtdb.ref(path).once('value'), `rtGet ${path}`);
    const val = snap.exists() ? snap.val() : null;
    cacheSet(key, val);
    return val;
  },
  async rtQuery(path, child, value, limit = 50) {
    if (!rtdb) return {};
    const key = `rtq:${path}:${child}:${value}`;
    const c = cacheGet(key); if (c !== undefined) return c;
    const run = async (v) => {
      const snap = await withRetry(
        () => rtdb.ref(path).orderByChild(child).equalTo(v).limitToLast(limit).once('value'),
        `rtQuery ${path}.${child}`);
      return snap.exists() ? snap.val() : null;
    };
    // tg_id may be stored as number or string in production — try both.
    let val = await run(value);
    if (!val && typeof value === 'number') val = await run(String(value));
    if (!val && typeof value === 'string' && /^\d+$/.test(value)) val = await run(Number(value));
    val = val || {};
    cacheSet(key, val);
    return val;
  },
  async fsGet(col, id) {
    if (!firestore) return null;
    const doc = await withRetry(() => firestore.collection(col).doc(String(id)).get(), `fsGet ${col}/${id}`);
    return doc.exists ? { id: doc.id, ...doc.data() } : null;
  },
  async fsSet(col, id, data, merge = true) {
    if (!firestore) return;
    await withRetry(() => firestore.collection(col).doc(String(id)).set(data, { merge }), `fsSet ${col}/${id}`);
  },
  async fsAdd(col, data) {
    if (!firestore) return { id: `local_${Date.now()}` };
    return withRetry(() => firestore.collection(col).add(data), `fsAdd ${col}`);
  },
  async fsQuery(col, field, value, limit = 20) {
    if (!firestore) return [];
    const q = await withRetry(() => firestore.collection(col).where(field, '==', value).limit(limit).get(), `fsQuery ${col}`);
    return q.docs.map((d) => ({ id: d.id, ...d.data() }));
  },
  async fsTransaction(fn) {
    if (!firestore) return fn(null);
    return withRetry(() => firestore.runTransaction(fn), 'fsTransaction', 2);
  },
};

/* =====================================================================
 * 5. HTML HELPERS & UI CARDS
 * ===================================================================== */
function escapeHtml(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const e = escapeHtml;
function card(title, body) { return `<blockquote><b>${e(title)}</b>\n${body}</blockquote>`; }
function money(n) { const x = Number(n || 0); return `${CONFIG.CURRENCY}${x.toLocaleString('en-US', { maximumFractionDigits: 2 })}`; }
function toMs(ts) {
  if (!ts) return null;
  if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
  if (typeof ts === 'string') { const d = Date.parse(ts); return Number.isNaN(d) ? null : d; }
  if (ts.toMillis) return ts.toMillis();
  if (ts._seconds) return ts._seconds * 1000;
  return null;
}
function fmtTime(ts) { const ms = toMs(ts); return ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'unknown'; }
function hoursSince(ts) { const ms = toMs(ts); return ms ? (Date.now() - ms) / 3600000 : null; }
function statusIcon(st) {
  const s = String(st || '').toLowerCase();
  if (S.completed.includes(s) || S.campaignActive.includes(s)) return '✅';
  if (S.pending.includes(s)) return '⏳';
  if (S.failed.includes(s) || S.campaignRejected.includes(s) || S.orderTerminated.includes(s)) return '❌';
  return '⚠️';
}
function entries(obj) { return obj ? Object.entries(obj).map(([id, v]) => ({ id, ...(v || {}) })) : []; }
function newest(list) { return [...list].sort((a, b) => (toMs(b[F.createdAt]) || 0) - (toMs(a[F.createdAt]) || 0)); }
function lc(v) { return String(v || '').toLowerCase(); }
function progressBar(done, total, width = 10) {
  const pct = total > 0 ? Math.min(1, done / total) : 0;
  const fill = Math.round(pct * width);
  return `${'▰'.repeat(fill)}${'▱'.repeat(width - fill)} ${Math.round(pct * 100)}%`;
}

/* =====================================================================
 * 6. ANTI-FLOOD TOKEN BUCKET + SESSIONS
 * ===================================================================== */
const buckets = new Map();
function allowRequest(userId) {
  const now = Date.now();
  let b = buckets.get(userId);
  if (!b) { b = { tokens: CONFIG.RATE_BUCKET_CAPACITY, last: now, warned: 0 }; buckets.set(userId, b); }
  b.tokens = Math.min(CONFIG.RATE_BUCKET_CAPACITY, b.tokens + ((now - b.last) / 1000) * CONFIG.RATE_REFILL_PER_SEC);
  b.last = now;
  if (b.tokens >= 1) { b.tokens -= 1; return { ok: true }; }
  const warn = now - b.warned > 10000; if (warn) b.warned = now;
  return { ok: false, warn };
}

const sessions = new Map();
function getSession(userId) {
  let s = sessions.get(userId);
  if (!s) {
    s = {
      userId, portal: null, roles: null, mode: 'MENU', // MENU | AI | TICKET
      activeTicketId: null, frustration: 0, lowConfCount: 0,
      ctx: { lastIntent: null, campaignId: null, orderId: null, channel: null, amount: null, method: null, turns: [] },
      lastSeen: Date.now(),
    };
    sessions.set(userId, s);
  }
  s.lastSeen = Date.now();
  return s;
}
async function persistSession(s) {
  try {
    await DB.fsSet(DB_SCHEMA_MAP.firestore.sessions, s.userId, {
      portal: s.portal, mode: s.mode, activeTicketId: s.activeTicketId, updated_at: Date.now(),
    });
  } catch (err) { log.warn('persistSession failed', err.message); }
}
async function hydrateSession(userId) {
  const s = getSession(userId);
  if (s._hydrated) return s;
  s._hydrated = true;
  try {
    const saved = await DB.fsGet(DB_SCHEMA_MAP.firestore.sessions, userId);
    if (saved) { s.portal = saved.portal || null; s.mode = saved.mode || 'MENU'; s.activeTicketId = saved.activeTicketId || null; }
    if (s.activeTicketId) {
      const t = await DB.fsGet(DB_SCHEMA_MAP.firestore.tickets, s.activeTicketId);
      if (!t || t.status === 'resolved') { s.activeTicketId = null; if (s.mode === 'TICKET') s.mode = 'MENU'; }
    }
  } catch (err) { log.warn('hydrateSession failed', err.message); }
  return s;
}

// Admin-side routing state
const adminReplyTarget = new Map();   // adminId -> ticketId (Direct Reply mode)
const adminMsgToTicket = new Map();   // `${chatId}:${messageId}` -> ticketId (native reply)

setInterval(() => {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.lastSeen > CONFIG.SESSION_TTL_MS && s.mode !== 'TICKET') sessions.delete(k);
  for (const [k, b] of buckets) if (now - b.last > 10 * 60 * 1000) buckets.delete(k);
  for (const [k, v] of cache) if (now > v.exp) cache.delete(k);
  if (adminMsgToTicket.size > 20000) adminMsgToTicket.clear();
}, 5 * 60 * 1000).unref();

function ack(q, opts) {
  if (!q || !q.id) return Promise.resolve(opts?.text ? send(q?.message?.chat?.id, e(opts.text)) : null);
  return bot.answerCallbackQuery(q.id, opts).catch(() => null);
}
function isAdmin(userId) {
  return userId === CONFIG.BOT_OWNER_ID || CONFIG.AUTHORIZED_ADMIN_IDS.includes(userId);
}

/* =====================================================================
 * 7. ROLE DETECTION & DATA ACCESS LAYER
 * ===================================================================== */
async function getAdvertiser(tgId) {
  return DB.rtGet(`${DB_SCHEMA_MAP.rtdb.advertisers}/${tgId}`);
}
async function getPublisher(tgId, pubIdHint) {
  const R = DB_SCHEMA_MAP.rtdb;
  if (pubIdHint) {
    const p = await DB.rtGet(`${R.publishers}/${pubIdHint}`);
    if (p) return { pubId: pubIdHint, ...p };
  }
  const direct = await DB.rtGet(`${R.publishers}/${tgId}`);
  if (direct) return { pubId: String(tgId), ...direct };
  const found = await DB.rtQuery(R.publishers, R.publisherTgIdField, Number(tgId), 1);
  const first = entries(found)[0];
  return first ? { pubId: first.id, ...first } : null;
}
async function detectRoles(tgId) {
  const [adv, pub] = await Promise.all([
    getAdvertiser(tgId).catch((err) => { log.warn('adv lookup', err.message); return null; }),
    getPublisher(tgId).catch((err) => { log.warn('pub lookup', err.message); return null; }),
  ]);
  const role = adv && pub ? 'BOTH' : adv ? 'ADVERTISER' : pub ? 'PUBLISHER' : 'NONE';
  return { role, advertiser: adv, publisher: pub };
}
function wallet(rec) {
  return { available: Number(rec?.[F.balance] || 0), escrow: Number(rec?.[F.escrow] || 0) };
}
async function listByOwner(path, ownerField, ownerId) {
  return newest(entries(await DB.rtQuery(path, ownerField, ownerId)));
}
async function getCampaigns(tgId) { return listByOwner(DB_SCHEMA_MAP.rtdb.campaigns, F.advertiserId, Number(tgId)); }
async function getDeposits(tgId) { return listByOwner(DB_SCHEMA_MAP.rtdb.deposits, F.tgId, Number(tgId)); }
async function getWithdrawals(tgId) { return listByOwner(DB_SCHEMA_MAP.rtdb.withdrawals, F.tgId, Number(tgId)); }
async function getChannels(pubId) { return listByOwner(DB_SCHEMA_MAP.rtdb.channels, F.publisherId, pubId); }
async function getOrdersForPublisher(pubId) { return listByOwner(DB_SCHEMA_MAP.rtdb.orders, F.publisherId, pubId); }
async function getCampaign(id) { const c = await DB.rtGet(`${DB_SCHEMA_MAP.rtdb.campaigns}/${id}`); return c ? { id, ...c } : null; }
async function getOrder(id) { const o = await DB.rtGet(`${DB_SCHEMA_MAP.rtdb.orders}/${id}`); return o ? { id, ...o } : null; }
async function getAdAudit(campaignId) {
  const direct = await DB.fsGet(DB_SCHEMA_MAP.firestore.adAudits, campaignId).catch(() => null);
  if (direct) return direct;
  const q = await DB.fsQuery(DB_SCHEMA_MAP.firestore.adAudits, 'campaign_id', String(campaignId), 1).catch(() => []);
  return q[0] || null;
}

/* =====================================================================
 * 8. LIVE TELEGRAM CHANNEL HEALTH
 * ===================================================================== */
let BOT_ID = null;
const REQUIRED_ADMIN_RIGHTS = ['can_post_messages', 'can_edit_messages', 'can_delete_messages'];
async function checkChannelHealth(channel) {
  const chatRef = channel[F.channelChatId] || (channel[F.channelUsername] ? `@${String(channel[F.channelUsername]).replace(/^@/, '')}` : null);
  const out = { chatRef, reachable: false, isAdmin: false, missingRights: [], members: null, error: null };
  if (!chatRef) { out.error = 'No chat_id or username stored'; return out; }
  try {
    const member = await withTimeout(bot.getChatMember(chatRef, BOT_ID), 6000, 'getChatMember');
    out.reachable = true;
    out.isAdmin = ['administrator', 'creator'].includes(member.status);
    if (member.status === 'administrator') {
      out.missingRights = REQUIRED_ADMIN_RIGHTS.filter((r) => member[r] === false);
    } else if (!out.isAdmin) {
      out.missingRights = [...REQUIRED_ADMIN_RIGHTS];
    }
  } catch (err) { out.error = err.response?.body?.description || err.message; }
  try { out.members = await withTimeout(bot.getChatMemberCount(chatRef), 6000, 'getChatMemberCount'); }
  catch (err) { if (!out.error) out.error = err.response?.body?.description || err.message; }
  return out;
}
function healthLine(ch, h) {
  const name = ch[F.channelUsername] ? `@${String(ch[F.channelUsername]).replace(/^@/, '')}` : (ch[F.name] || ch.id);
  const status = !h.reachable ? '❌ Unreachable' : !h.isAdmin ? '❌ Bot is NOT admin' : h.missingRights.length ? '⚠️ Missing rights' : '✅ Healthy';
  let s = `• <b>${e(name)}</b> — ${status}`;
  if (h.members !== null) s += `\n   👥 ${e(h.members.toLocaleString())} subscribers`;
  if (h.missingRights.length) s += `\n   🔒 Missing: <code>${e(h.missingRights.join(', '))}</code>`;
  if (h.error) s += `\n   ⚠️ <i>${e(h.error)}</i>`;
  return s;
}

/* =====================================================================
 * 9. KEYBOARDS
 * ===================================================================== */
const KB = {
  roleChooser: () => ({ inline_keyboard: [[{ text: '📢 Advertiser Portal', callback_data: 'portal:ADVERTISER' }, { text: '📻 Publisher Portal', callback_data: 'portal:PUBLISHER' }]] }),
  register: () => ({ inline_keyboard: [
    [{ text: '📢 Register as Advertiser', web_app: { url: CONFIG.ADVERTISER_WEBAPP_URL } }],
    [{ text: '📻 Register as Publisher', web_app: { url: CONFIG.PUBLISHER_WEBAPP_URL } }],
    [{ text: '🔄 I have registered — Check again', callback_data: 'nav:start' }],
  ] }),
  advertiser: (dual) => ({ inline_keyboard: [
    [{ text: '💰 Wallet', callback_data: 'adv:wallet' }, { text: '📢 Campaigns', callback_data: 'adv:campaigns' }],
    [{ text: '❌ Why Was My Ad Rejected?', callback_data: 'adv:rejected' }],
    [{ text: '🧾 Deposits & Ledger', callback_data: 'adv:deposits' }, { text: '📜 Rules', callback_data: 'adv:rules' }],
    [{ text: '🤖 Ask SR-Brain AI / Support', callback_data: 'ai:start' }],
    ...(dual ? [[{ text: '🔁 Switch to 📻 Publisher Portal', callback_data: 'portal:PUBLISHER' }]] : []),
  ] }),
  publisher: (dual) => ({ inline_keyboard: [
    [{ text: '💰 Wallet', callback_data: 'pub:wallet' }, { text: '📡 Channel Health', callback_data: 'pub:channels' }],
    [{ text: '📊 Live Orders', callback_data: 'pub:orders' }, { text: '❌ Why Was My Post Terminated?', callback_data: 'pub:terminated' }],
    [{ text: '💸 Withdrawals', callback_data: 'pub:withdrawals' }, { text: '📜 Rules', callback_data: 'pub:rules' }],
    [{ text: '🤖 Ask SR-Brain AI / Support', callback_data: 'ai:start' }],
    ...(dual ? [[{ text: '🔁 Switch to 📢 Advertiser Portal', callback_data: 'portal:ADVERTISER' }]] : []),
  ] }),
  back: () => ({ inline_keyboard: [[{ text: '🔙 Back to Portal', callback_data: 'nav:portal' }]] }),
  ai: () => ({ inline_keyboard: [[{ text: '🎫 Talk to a Human Agent', callback_data: 'ai:escalate' }], [{ text: '🔙 Back to Portal', callback_data: 'nav:portal' }]] }),
  ticketAdmin: (tid) => ({ inline_keyboard: [
    [{ text: '🙋 Claim Ticket', callback_data: `tk:claim:${tid}` }, { text: '✍️ Direct Reply', callback_data: `tk:reply:${tid}` }],
    [{ text: '✅ Mark Resolved', callback_data: `tk:resolve:${tid}` }],
  ] }),
};

/* =====================================================================
 * 10. SEND HELPERS
 * ===================================================================== */
async function send(chatId, text, kb, extra = {}) {
  try {
    return await bot.sendMessage(chatId, text, { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb, ...extra });
  } catch (err) {
    log.error('sendMessage failed:', err.response?.body?.description || err.message);
    try { return await bot.sendMessage(chatId, text.replace(/<[^>]+>/g, ''), { reply_markup: kb }); } catch { return null; }
  }
}
async function editOrSend(q, text, kb) {
  try {
    return await bot.editMessageText(text, { chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb });
  } catch (err) {
    const d = err.response?.body?.description || '';
    if (d.includes('message is not modified')) return null;
    return send(q.message.chat.id, text, kb);
  }
}
function ticketBanner(s) {
  return s.activeTicketId
    ? card('🎫 Live Ticket Open', `Active Ticket <code>#${e(s.activeTicketId)}</code> is locked &amp; open — any text or media you send goes directly to your Support Agent.`) + '\n\n'
    : '';
}

/* =====================================================================
 * 11. /start & PORTALS
 * ===================================================================== */
async function handleStart(chatId, user, q) {
  const s = await hydrateSession(user.id);
  cacheDel(`rt:${DB_SCHEMA_MAP.rtdb.advertisers}/${user.id}`);
  cacheDel(`rtq:${DB_SCHEMA_MAP.rtdb.publishers}`);
  const r = await detectRoles(user.id);
  s.roles = r;
  const hello = `👋 Hello <b>${e(user.first_name || 'there')}</b>, welcome to <b>SR AdNet Support</b>.`;
  const banner = ticketBanner(s);
  let text, kb;
  if (r.role === 'NONE') {
    s.portal = null;
    text = banner + card('🚫 No SR AdNet Account Found', `${hello}\n\nWe couldn't find an Advertiser or Publisher account linked to your Telegram ID <code>${e(user.id)}</code>.\n\nRegister using the official apps below, then tap <b>Check again</b>.`);
    kb = KB.register();
  } else if (r.role === 'BOTH') {
    text = banner + card('🔀 Choose Your Portal', `${hello}\n\nYou're registered as both an <b>Advertiser</b> and a <b>Publisher</b>.${s.portal ? `\nLast used: <b>${e(s.portal)}</b>` : ''}\n\nPick the portal you want to manage:`);
    kb = KB.roleChooser();
  } else {
    s.portal = r.role;
    if (s.mode !== 'TICKET') s.mode = 'MENU';
    await persistSession(s);
    return showPortal(chatId, s, user, q, `${hello}\n\n`);
  }
  if (s.mode !== 'TICKET') s.mode = 'MENU';
  await persistSession(s);
  return q ? editOrSend(q, text, kb) : send(chatId, text, kb);
}

async function showPortal(chatId, s, user, q, prefix = '') {
  if (!s.roles) s.roles = await detectRoles(user.id);
  const dual = s.roles.role === 'BOTH';
  if (!s.portal) return handleStart(chatId, user, q);
  if (s.mode === 'AI') s.mode = 'MENU';
  let text, kb;
  if (s.portal === 'ADVERTISER') {
    const w = wallet(s.roles.advertiser);
    text = ticketBanner(s) + card('📢 Advertiser Portal', `${prefix}💰 Available: <b>${e(money(w.available))}</b>\n🔒 Escrow: <b>${e(money(w.escrow))}</b>\n\nSelect an option below.`);
    kb = KB.advertiser(dual);
  } else {
    const w = wallet(s.roles.publisher);
    text = ticketBanner(s) + card('📻 Publisher Portal', `${prefix}🆔 Publisher ID: <code>${e(s.roles.publisher?.pubId)}</code>\n💰 Available: <b>${e(money(w.available))}</b>\n🔒 Escrow: <b>${e(money(w.escrow))}</b>\n\nSelect an option below.`);
    kb = KB.publisher(dual);
  }
  await persistSession(s);
  return q ? editOrSend(q, text, kb) : send(chatId, text, kb);
}

/* ---------- Advertiser screens ---------- */
async function advWallet(tgId) {
  cacheDel(`rt:${DB_SCHEMA_MAP.rtdb.advertisers}/${tgId}`);
  const adv = await getAdvertiser(tgId);
  const w = wallet(adv);
  return card('💰 Advertiser Wallet (Live)', `✅ Available: <b>${e(money(w.available))}</b>\n🔒 In Escrow: <b>${e(money(w.escrow))}</b>\n📊 Total: <b>${e(money(w.available + w.escrow))}</b>\n\n<i>Escrow holds budget reserved for running campaigns. Unused escrow returns to Available when a campaign ends.</i>`);
}
async function advCampaigns(tgId) {
  const list = (await getCampaigns(tgId)).slice(0, CONFIG.MAX_LIST_ITEMS);
  if (!list.length) return card('📢 Your Campaigns', 'You have no campaigns yet.');
  const lines = list.map((c) => `${statusIcon(c[F.status])} <code>#${e(c.id)}</code> ${e(c[F.campaignTitle] || 'Untitled')}\n   Status: <b>${e(c[F.status] || 'unknown')}</b> · Spent ${e(money(c[F.spent]))} / ${e(money(c[F.budget]))}`);
  return card('📢 Your Campaigns', lines.join('\n'));
}
async function advRejected(tgId, campaignId) {
  let list = await getCampaigns(tgId);
  let target = campaignId ? list.find((c) => String(c.id) === String(campaignId)) : list.find((c) => S.campaignRejected.includes(lc(c[F.status])));
  if (!target) return card('✅ No Rejected Ads', campaignId ? `Campaign <code>#${e(campaignId)}</code> wasn't found on your account.` : 'None of your recent campaigns are rejected.');
  return renderRejectionAudit(target, await getAdAudit(target.id));
}
function renderRejectionAudit(c, audit) {
  const reason = audit?.reason || audit?.rejection_reason || c[F.rejectionReason] || 'No reason was recorded by the reviewer.';
  const kw = audit?.flagged_keywords || c[F.flaggedKeywords] || [];
  const kwList = Array.isArray(kw) ? kw : Object.values(kw || {});
  const reviewer = audit?.reviewed_by ? `\n👮 Reviewed by: ${e(audit.reviewed_by)}` : '';
  const when = audit?.created_at || c[F.updatedAt];
  return card(`❌ Rejection Audit — #${c.id}`,
    `📌 Campaign: <b>${e(c[F.campaignTitle] || 'Untitled')}</b>\n🕒 Reviewed: ${e(fmtTime(when))}${reviewer}\n\n<b>Reason:</b> ${e(reason)}` +
    (kwList.length ? `\n<b>Flagged words:</b> ${kwList.map((k) => `<code>${e(k)}</code>`).join(', ')}` : '') +
    `\n\n<b>How to fix:</b>\n1. Remove or rephrase the flagged content.\n2. Check the Advertiser Rules.\n3. Resubmit the campaign from the Advertiser app.`);
}
async function advDeposits(tgId) {
  const list = (await getDeposits(tgId)).slice(0, CONFIG.MAX_LIST_ITEMS);
  if (!list.length) return card('🧾 Deposits & Ledger', 'No deposits found.');
  return card('🧾 Deposits & Ledger', list.map((d) =>
    `${statusIcon(d[F.status])} ${e(money(d[F.amount]))} via <b>${e(d[F.method] || '—')}</b> · ${e(d[F.status] || 'unknown')}\n   TX: <code>${e(d[F.txId] || '—')}</code> · ${e(fmtTime(d[F.createdAt]))}`).join('\n'));
}
const ADV_RULES = card('📜 Advertiser Rules & Compliance',
  '1. No adult, gambling, scam, or illegal content.\n2. No misleading claims or fake guarantees ("100% profit", "double money").\n3. Links must be working and match the ad text.\n4. No hate speech or political attack ads.\n5. Budget is held in escrow and released as views are delivered.\n6. Rejected ads can be edited and resubmitted.');

/* ---------- Publisher screens ---------- */
async function pubWallet(s) {
  const pub = await getPublisher(s.userId, s.roles?.publisher?.pubId);
  const w = wallet(pub);
  return card('💰 Publisher Wallet (Live)', `✅ Withdrawable: <b>${e(money(w.available))}</b>\n🔒 In Escrow: <b>${e(money(w.escrow))}</b>\n\n<i>Earnings move from Escrow to Withdrawable after an order is verified complete.</i>`);
}
async function pubChannels(s) {
  const chs = (await getChannels(s.roles?.publisher?.pubId)).slice(0, CONFIG.MAX_LIST_ITEMS);
  if (!chs.length) return card('📡 Channel Health', 'No connected channels found.');
  const results = await Promise.all(chs.map(async (c) => healthLine(c, await checkChannelHealth(c))));
  return card('📡 Connected Channels — Live Health', results.join('\n\n'));
}
async function pubOrders(s) {
  const list = (await getOrdersForPublisher(s.roles?.publisher?.pubId)).slice(0, CONFIG.MAX_LIST_ITEMS);
  if (!list.length) return card('📊 Broadcast Orders', 'No orders found.');
  return card('📊 Live Broadcast Orders', list.map((o) => {
    const done = Number(o[F.deliveredViews] || 0), total = Number(o[F.targetViews] || 0);
    return `${statusIcon(o[F.status])} <code>#${e(o.id)}</code> · ${e(o[F.status] || 'unknown')}\n   ${e(progressBar(done, total))} (${e(done)}/${e(total)} views)`;
  }).join('\n'));
}
async function pubTerminated(s, orderId) {
  const list = await getOrdersForPublisher(s.roles?.publisher?.pubId);
  const o = orderId ? list.find((x) => String(x.id) === String(orderId)) : list.find((x) => S.orderTerminated.includes(lc(x[F.status])));
  if (!o) return card('✅ No Terminated Posts', orderId ? `Order <code>#${e(orderId)}</code> wasn't found on your account.` : 'None of your recent posts were terminated.');
  return renderTerminationAudit(o, s);
}
async function renderTerminationAudit(o, s) {
  let healthTxt = '';
  const chId = o.channel_id;
  if (chId) {
    const ch = await DB.rtGet(`${DB_SCHEMA_MAP.rtdb.channels}/${chId}`);
    if (ch) healthTxt = `\n\n<b>Live channel check:</b>\n${healthLine({ id: chId, ...ch }, await checkChannelHealth(ch))}`;
  }
  return card(`❌ Termination Audit — #${o.id}`,
    `🕒 Last update: ${e(fmtTime(o[F.updatedAt]))}\n<b>Reason:</b> ${e(o[F.terminationReason] || 'No reason recorded.')}\n📊 Delivered ${e(o[F.deliveredViews] || 0)}/${e(o[F.targetViews] || 0)} views${healthTxt}\n\n<b>Common causes:</b> post deleted early, bot lost admin rights, or the channel went private.`);
}
async function pubWithdrawals(tgId) {
  const list = (await getWithdrawals(tgId)).slice(0, CONFIG.MAX_LIST_ITEMS);
  if (!list.length) return card('💸 Withdrawals', 'No withdrawal requests found.');
  return card('💸 Withdrawal & Payout Status', list.map((w) => {
    const h = hoursSince(w[F.createdAt]);
    const pending = S.pending.includes(lc(w[F.status]));
    const sla = pending && h !== null ? ` · ⏱ ${Math.floor(h)}h / ${CONFIG.PAYOUT_SLA_HOURS}h SLA${h > CONFIG.PAYOUT_SLA_HARD_HOURS ? ' ⚠️ OVERDUE' : ''}` : '';
    return `${statusIcon(w[F.status])} ${e(money(w[F.amount]))} via <b>${e(w[F.method] || '—')}</b> · ${e(w[F.status] || 'unknown')}${e(sla)}\n   Requested ${e(fmtTime(w[F.createdAt]))}`;
  }).join('\n'));
}
const PUB_RULES = card('📜 Publisher Rules & Compliance',
  '1. Keep the SR AdNet bot as admin with post/edit/delete rights.\n2. Do not delete or edit ad posts before the order finishes.\n3. No fake views, bots, or view-buying services.\n4. Channel must stay public during an order.\n5. Payouts are processed within 24h (max 48h) after request.\n6. Repeated violations can suspend payouts.');

/* =====================================================================
 * 12. SR-BRAIN — LAYER 1: NORMALIZER, DICTIONARY, FUZZY MATCHING
 * ===================================================================== */
// Maps variants (English, Bengali script, Banglish, typos) -> canonical token.
const SYNONYMS = {
  money: ['tk', 'taka', 'poisa', 'paisa', 'tak', 'টাকা', 'পয়সা', 'balance', 'blance', 'balanc', 'ballance', 'fund', 'funds', 'cash', 'wallet', 'walet', 'ওয়ালেট', 'ব্যালেন্স', 'earning', 'earnings', 'income', 'ay', 'aay', 'আয়'],
  why: ['kno', 'keno', 'kn', 'kene', 'kyano', 'কেন', 'why', 'y', 'wy', 'whyy', 'reason', 'karon', 'karone', 'কারণ'],
  how: ['kivabe', 'kivaabe', 'kibhabe', 'kemne', 'kemon', 'kemone', 'কিভাবে', 'কীভাবে', 'how', 'hw', 'howto'],
  what: ['ki', 'kii', 'kী', 'কি', 'কী', 'what', 'wat', 'wht'],
  not_received: ['ashe nai', 'ase nai', 'asheni', 'aseni', 'ashenai', 'painai', 'pai nai', 'paini', 'pay nai', 'পাইনি', 'আসেনি', 'আসে নাই', 'পাই নাই', 'not received', 'not recieved', 'didnt get', 'didn\'t get', 'not get', 'not came', 'not come', 'missing', 'misng', 'not credited', 'not added', 'add hoy nai', 'add hoini', 'jog hoy nai', 'জমা হয়নি'],
  deleted: ['katse', 'kete dise', 'kate dise', 'kete', 'bondho', 'bondo', 'bandh', 'বন্ধ', 'কেটে', 'delete', 'deleted', 'delet', 'deleteed', 'removed', 'remove', 'muche', 'muche dise', 'মুছে', 'terminated', 'terminate', 'termnated', 'cancel', 'cancelled', 'canceled', 'stop', 'stopped', 'off'],
  reject: ['rejet', 'rejct', 'rejeect', 'reject', 'rejected', 'rejekt', 'reject hoise', 'reject korse', 'decline', 'declined', 'denied', 'disapproved', 'approve hoy nai', 'approve hoini', 'বাতিল', 'রিজেক্ট', 'baatil', 'batil'],
  withdraw: ['withdrw', 'withdraw', 'withdrawl', 'withdrawal', 'withdrawel', 'wd', 'payout', 'pay out', 'payment', 'paymnt', 'cashout', 'cash out', 'tola', 'tulbo', 'tulte', 'uttolon', 'উত্তোলন', 'তুলতে', 'তুলব', 'pay'],
  deposit: ['deposit', 'deposite', 'depost', 'dposit', 'add money', 'add fund', 'topup', 'top up', 'recharge', 'joma', 'jama', 'জমা', 'ডিপোজিট', 'send money', 'pathaisi', 'pathiyechi', 'পাঠিয়েছি', 'dilam', 'disi', 'diyechi'],
  admin: ['admn', 'admin', 'admim', 'adm', 'adminship', 'এডমিন', 'অ্যাডমিন', 'permission', 'permisson', 'right', 'rights', 'access'],
  views: ['view', 'views', 'veiw', 'vew', 'reach', 'impression', 'impressions', 'ভিউ', 'rich', 'riche', 'count'],
  low: ['kom', 'kam', 'কম', 'low', 'less', 'fewer', 'drop', 'dropped', 'kome gese', 'kome geche', 'kome', 'barena', 'bare na', 'not increasing', 'stuck'],
  late: ['late', 'delay', 'delayed', 'deri', 'dery', 'দেরি', 'pending', 'pendin', 'pnding', 'wait', 'waiting', 'still', 'akhono', 'ekhono', 'এখনো', 'ekhon o', 'kobe', 'কবে', 'when', 'kokhon', 'কখন'],
  escrow: ['escrow', 'escro', 'eskrow', 'hold', 'holding', 'locked', 'lock', 'atke', 'atke ase', 'atkano', 'আটকে', 'freeze', 'frozen', 'blocked', 'reserved'],
  channel: ['channel', 'chanel', 'channle', 'chnl', 'চ্যানেল', 'group', 'grup', 'গ্রুপ', 'page'],
  rules: ['rule', 'rules', 'rul', 'policy', 'policies', 'niyom', 'niom', 'নিয়ম', 'terms', 'guideline', 'guidelines', 'allowed', 'allow', 'jabe', 'cholbe'],
  account: ['account', 'acount', 'acc', 'accnt', 'id', 'profile', 'একাউন্ট', 'অ্যাকাউন্ট', 'ban', 'banned', 'suspend', 'suspended', 'block', 'disable', 'disabled'],
  ad: ['ad', 'ads', 'add', 'advert', 'advertisement', 'campaign', 'campain', 'campaing', 'cmpaign', 'বিজ্ঞাপন', 'ক্যাম্পেইন', 'promotion', 'promo', 'boost'],
  post: ['post', 'posts', 'pst', 'পোস্ট', 'broadcast', 'order', 'orders', 'ordar', 'অর্ডার', 'job'],
  greet: ['hi', 'hii', 'hello', 'helo', 'hey', 'salam', 'assalamualaikum', 'আসসালামু', 'হাই', 'হ্যালো', 'start', 'menu', 'help', 'sahajjo', 'সাহায্য', 'please help'],
  human: ['human', 'agent', 'admin bhai', 'support', 'manush', 'মানুষ', 'real person', 'live', 'talk', 'contact', 'call', 'operator', 'staff'],
  angry: ['scam', 'fraud', 'cheat', 'chor', 'চোর', 'batpar', 'bakwas', 'faltu', 'ফালতু', 'worst', 'useless', 'angry', 'fake', 'boring', 'joke', 'wtf', 'shit', 'damn', 'bad', 'kharap', 'খারাপ', 'baje', 'বাজে', 'dhoka', 'ধোকা'],
  that: ['oita', 'oi', 'eta', 'ota', 'that', 'it', 'this', 'same', 'seta', 'sheta', 'ওটা', 'এটা', 'সেটা', 'about', 'what about'],
  status: ['status', 'stats', 'state', 'obostha', 'অবস্থা', 'update', 'progress', 'koto', 'কত', 'how much', 'how many'],
};
const PHRASE_TABLE = [];
const TOKEN_TABLE = new Map();
for (const [canon, variants] of Object.entries(SYNONYMS)) {
  for (const v of variants) {
    const nv = v.toLowerCase();
    if (nv.includes(' ')) PHRASE_TABLE.push([nv, canon]);
    else TOKEN_TABLE.set(nv, canon);
  }
}
PHRASE_TABLE.sort((a, b) => b[0].length - a[0].length);
const FUZZY_VOCAB = [...TOKEN_TABLE.keys()].filter((k) => /^[a-z]{4,}$/.test(k));

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = new Array(n + 1); let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}
function trigrams(s) {
  const p = `  ${s} `; const set = new Set();
  for (let i = 0; i < p.length - 2; i++) set.add(p.slice(i, i + 3));
  return set;
}
function trigramSimilarity(a, b) {
  const A = trigrams(a), B = trigrams(b); let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter || 1);
}
const fuzzyCache = new Map();
function fuzzyCanon(tok) {
  if (TOKEN_TABLE.has(tok)) return TOKEN_TABLE.get(tok);
  if (tok.length < 4 || !/^[a-z]+$/.test(tok)) return null;
  if (fuzzyCache.has(tok)) return fuzzyCache.get(tok);
  let best = null, bestScore = 0;
  const maxDist = tok.length <= 5 ? 1 : 2;
  for (const v of FUZZY_VOCAB) {
    if (Math.abs(v.length - tok.length) > maxDist) continue;
    const d = levenshtein(tok, v);
    if (d > maxDist) continue;
    const score = (1 - d / Math.max(v.length, tok.length)) * 0.6 + trigramSimilarity(tok, v) * 0.4;
    if (score > bestScore) { bestScore = score; best = TOKEN_TABLE.get(v); }
  }
  const res = bestScore >= 0.55 ? best : null;
  if (fuzzyCache.size > 5000) fuzzyCache.clear();
  fuzzyCache.set(tok, res);
  return res;
}
function detectLanguage(raw) {
  if (/[\u0980-\u09FF]/.test(raw)) return 'bn';
  const banglishHits = (raw.toLowerCase().match(/\b(ki|keno|kno|kivabe|nai|ase|ashe|hoise|hoy|korbo|korse|dise|taka|bhai|vai|amar|ami|apni|tumi|ekhono|akhono|kobe|kom)\b/g) || []).length;
  return banglishHits >= 1 ? 'banglish' : 'en';
}
function normalize(raw) {
  let text = ` ${String(raw || '').toLowerCase().replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ')} `;
  const concepts = new Set();
  for (const [phrase, canon] of PHRASE_TABLE) {
    if (text.includes(` ${phrase} `) || text.includes(phrase)) { concepts.add(canon); text = text.split(phrase).join(' '); }
  }
  const tokens = text.split(/[^\p{L}\p{N}@#_]+/u).filter(Boolean);
  for (const t of tokens) {
    const c = TOKEN_TABLE.get(t) || fuzzyCanon(t);
    if (c) concepts.add(c);
  }
  return { tokens, concepts, lang: detectLanguage(raw) };
}

/* =====================================================================
 * 13. SR-BRAIN — LAYER 2: ENTITY EXTRACTION & CONTEXT MEMORY
 * ===================================================================== */
const PAYMENT_METHODS = [
  ['bKash', /\b(bkash|bkas|bikash|বিকাশ)\b/i],
  ['Nagad', /\b(nagad|nogod|nagod|নগদ)\b/i],
  ['Rocket', /\b(rocket|roket|রকেট)\b/i],
  ['USDT', /\b(usdt|tether|trc20|bep20)\b/i],
  ['Binance', /\b(binance|binanse|bnb|binance pay)\b/i],
  ['Payeer', /\b(payeer|payer|peyer)\b/i],
];
function extractEntities(raw) {
  const out = { ids: [], channels: [], amount: null, method: null, timeHours: null, txId: null };
  for (const m of raw.matchAll(/#\s?([A-Za-z0-9_-]{2,40})/g)) out.ids.push(m[1]);
  for (const m of raw.matchAll(/\b(?:id|order|campaign|camp|ord|cmp)\s*[:#-]?\s*([A-Za-z0-9_-]{3,40})\b/gi)) if (!out.ids.includes(m[1]) && /\d/.test(m[1])) out.ids.push(m[1]);
  for (const m of raw.matchAll(/@([A-Za-z][A-Za-z0-9_]{3,31})/g)) out.channels.push(m[1]);
  for (const m of raw.matchAll(/t\.me\/([A-Za-z][A-Za-z0-9_]{3,31})/g)) out.channels.push(m[1]);
  const amt = raw.match(/(?:৳|tk|taka|\$|usdt|bdt)?\s?(\d{2,7}(?:[.,]\d{1,2})?)\s?(?:৳|tk|taka|\$|usdt|bdt|টাকা)?/i);
  if (amt && /(৳|tk|taka|\$|usdt|bdt|টাকা)/i.test(amt[0])) out.amount = Number(amt[1].replace(',', '.'));
  for (const [name, re] of PAYMENT_METHODS) if (re.test(raw)) { out.method = name; break; }
  const tm = raw.match(/(\d{1,3})\s?(h|hr|hrs|hour|hours|ghonta|ঘন্টা|d|day|days|din|দিন)\b/i);
  if (tm) out.timeHours = /d|day|din|দিন/i.test(tm[2]) ? Number(tm[1]) * 24 : Number(tm[1]);
  const tx = raw.match(/\b(?:tx|trx|txid|trxid|transaction)\s*(?:id)?\s*[:#-]?\s*([A-Za-z0-9]{6,80})\b/i);
  if (tx) out.txId = tx[1];
  return out;
}
function updateContext(s, ent, intent, raw) {
  const c = s.ctx;
  if (ent.ids.length) {
    if (['AD_REJECTION', 'ACCOUNT_STATUS'].includes(intent) || s.portal === 'ADVERTISER') c.campaignId = ent.ids[0];
    else c.orderId = ent.ids[0];
  }
  if (ent.channels.length) c.channel = ent.channels[0];
  if (ent.amount) c.amount = ent.amount;
  if (ent.method) c.method = ent.method;
  if (intent && intent !== 'FOLLOW_UP_CLARIFICATION' && intent !== 'GREETING_HELP') c.lastIntent = intent;
  c.turns.push({ t: Date.now(), raw: raw.slice(0, 300), intent });
  if (c.turns.length > 12) c.turns.shift();
}

/* =====================================================================
 * 14. SR-BRAIN — LAYER 3: WEIGHTED MULTI-INTENT SCORING
 * ===================================================================== */
const INTENTS = {
  AD_REJECTION:      { roles: ['ADVERTISER'], w: { reject: 50, ad: 25, why: 15, what: 5 } },
  POST_TERMINATED:   { roles: ['PUBLISHER'],  w: { deleted: 45, post: 30, why: 15, channel: 5 } },
  VIEW_DISPUTE:      { roles: ['ADVERTISER', 'PUBLISHER'], w: { views: 50, low: 30, why: 10, post: 5, ad: 5 } },
  PAYOUT_DELAY:      { roles: ['PUBLISHER'],  w: { withdraw: 50, late: 25, not_received: 20, money: 5 } },
  DEPOSIT_MISSING:   { roles: ['ADVERTISER'], w: { deposit: 50, not_received: 30, money: 10, late: 10 } },
  BOT_ADMIN_LOST:    { roles: ['PUBLISHER'],  w: { admin: 65, channel: 20, deleted: 10, why: 5 } },
  ESCROW_LOCKED:     { roles: ['ADVERTISER', 'PUBLISHER'], w: { escrow: 60, money: 25, why: 10 } },
  CHANNEL_HEALTH:    { roles: ['PUBLISHER'],  w: { channel: 50, status: 25, admin: 10, views: 5 } },
  RULES_COMPLIANCE:  { roles: ['ADVERTISER', 'PUBLISHER'], w: { rules: 70, how: 10, what: 10 } },
  ACCOUNT_STATUS:    { roles: ['ADVERTISER', 'PUBLISHER'], w: { account: 60, status: 20, why: 10 } },
  WALLET_BALANCE:    { roles: ['ADVERTISER', 'PUBLISHER'], w: { money: 60, status: 25, what: 10 } },
  HUMAN_REQUEST:     { roles: ['ADVERTISER', 'PUBLISHER'], w: { human: 90 } },
  GREETING_HELP:     { roles: ['ADVERTISER', 'PUBLISHER'], w: { greet: 85 } },
  FOLLOW_UP_CLARIFICATION: { roles: ['ADVERTISER', 'PUBLISHER'], w: { that: 45, why: 25, status: 15 } },
};
function scoreIntents(norm, ent, s) {
  const scores = {};
  for (const [name, def] of Object.entries(INTENTS)) {
    let sc = 0;
    for (const [concept, weight] of Object.entries(def.w)) if (norm.concepts.has(concept)) sc += weight;
    if (!def.roles.includes(s.portal)) sc *= 0.55;
    scores[name] = sc;
  }
  // Entity boosts
  if (ent.method) { scores.PAYOUT_DELAY += s.portal === 'PUBLISHER' ? 15 : 0; scores.DEPOSIT_MISSING += s.portal === 'ADVERTISER' ? 15 : 0; }
  if (ent.txId) scores.DEPOSIT_MISSING += 20;
  if (ent.channels.length) { scores.CHANNEL_HEALTH += 15; scores.BOT_ADMIN_LOST += 10; }
  // Follow-up: short message with an ID or pronoun and prior intent
  if (s.ctx.lastIntent && (ent.ids.length || norm.concepts.has('that')) && norm.tokens.length <= 6) {
    scores.FOLLOW_UP_CLARIFICATION += 40;
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  let [top, topScore] = ranked[0];
  const second = ranked[1][1];
  // Margin bonus: clear winner gets more confidence
  let confidence = Math.min(100, topScore + Math.max(0, (topScore - second) * 0.25));
  if (topScore === 0) { top = 'UNKNOWN'; confidence = 0; }
  if (top === 'FOLLOW_UP_CLARIFICATION' && s.ctx.lastIntent) {
    return { intent: s.ctx.lastIntent, confidence: Math.max(confidence, 75), followUp: true, ranked };
  }
  return { intent: top, confidence: Math.round(confidence), followUp: false, ranked };
}

/* =====================================================================
 * 15. SR-BRAIN — LAYER 4: LIVE FACT-FINDER (zero hallucination)
 *     Returns { evidence:[], cause, steps:[], anomaly:boolean, anomalyNote }
 * ===================================================================== */
async function findFacts(intent, s, ent) {
  const tgId = s.userId;
  const pubId = s.roles?.publisher?.pubId;
  const R = { evidence: [], cause: null, steps: [], anomaly: false, anomalyNote: null, found: false };
  switch (intent) {
    case 'AD_REJECTION': {
      const camps = await getCampaigns(tgId);
      const id = ent.ids[0] || s.ctx.campaignId;
      const c = id ? camps.find((x) => String(x.id) === String(id)) : camps.find((x) => S.campaignRejected.includes(lc(x[F.status])));
      if (!c) { R.cause = id ? `I couldn't find campaign #${id} on your account.` : 'None of your recent campaigns are marked as rejected.'; R.found = true; break; }
      s.ctx.campaignId = c.id; R.found = true;
      const audit = await getAdAudit(c.id);
      const reason = audit?.reason || audit?.rejection_reason || c[F.rejectionReason];
      const kw = audit?.flagged_keywords || c[F.flaggedKeywords] || [];
      const kwList = Array.isArray(kw) ? kw : Object.values(kw || {});
      R.evidence.push(`Campaign #${c.id} "${c[F.campaignTitle] || 'Untitled'}"`, `Status: ${c[F.status] || 'unknown'}`, `Reviewed: ${fmtTime(audit?.created_at || c[F.updatedAt])}`);
      if (kwList.length) R.evidence.push(`Flagged words: ${kwList.join(', ')}`);
      if (!S.campaignRejected.includes(lc(c[F.status]))) { R.cause = `Campaign #${c.id} is not rejected — its status is "${c[F.status]}".`; break; }
      R.cause = reason || 'The reviewer did not record a reason.';
      if (!reason) { R.anomaly = true; R.anomalyNote = 'Rejected campaign has no recorded reason.'; }
      R.steps = ['Edit the ad and remove the flagged words or claims.', 'Make sure the link works and matches the ad text.', 'Resubmit from the Advertiser app.'];
      break;
    }
    case 'POST_TERMINATED': {
      const orders = await getOrdersForPublisher(pubId);
      const id = ent.ids[0] || s.ctx.orderId;
      const o = id ? orders.find((x) => String(x.id) === String(id)) : orders.find((x) => S.orderTerminated.includes(lc(x[F.status])));
      if (!o) { R.cause = id ? `I couldn't find order #${id} on your account.` : 'None of your recent orders were terminated.'; R.found = true; break; }
      s.ctx.orderId = o.id; R.found = true;
      R.evidence.push(`Order #${o.id}`, `Status: ${o[F.status]}`, `Delivered ${o[F.deliveredViews] || 0}/${o[F.targetViews] || 0} views`, `Updated: ${fmtTime(o[F.updatedAt])}`);
      if (o.channel_id) {
        const ch = await DB.rtGet(`${DB_SCHEMA_MAP.rtdb.channels}/${o.channel_id}`);
        if (ch) {
          const h = await checkChannelHealth(ch);
          R.evidence.push(`Bot admin now: ${h.isAdmin ? 'yes' : 'NO'}${h.missingRights.length ? ` (missing ${h.missingRights.join(', ')})` : ''}`);
          if (!h.isAdmin) R.steps.push('Re-add the SR AdNet bot as admin with post/edit/delete rights.');
        }
      }
      R.cause = o[F.terminationReason] || 'No termination reason was recorded.';
      if (!o[F.terminationReason]) { R.anomaly = true; R.anomalyNote = 'Terminated order has no recorded reason.'; }
      R.steps.push('Keep future ad posts live until the order completes.', 'Do not edit or delete the post during delivery.');
      break;
    }
    case 'VIEW_DISPUTE': {
      R.found = true;
      if (s.portal === 'PUBLISHER') {
        const orders = await getOrdersForPublisher(pubId);
        const id = ent.ids[0] || s.ctx.orderId;
        const o = id ? orders.find((x) => String(x.id) === String(id)) : orders[0];
        if (!o) { R.cause = 'No orders found to check views on.'; break; }
        s.ctx.orderId = o.id;
        R.evidence.push(`Order #${o.id}: ${o[F.deliveredViews] || 0}/${o[F.targetViews] || 0} views (${progressBar(o[F.deliveredViews], o[F.targetViews])})`);
        R.cause = 'Views are counted from the live post. Only organic views from your channel count.';
      } else {
        const camps = await getCampaigns(tgId);
        const id = ent.ids[0] || s.ctx.campaignId;
        const c = id ? camps.find((x) => String(x.id) === String(id)) : camps.find((x) => S.campaignActive.includes(lc(x[F.status]))) || camps[0];
        if (!c) { R.cause = 'No campaigns found to check views on.'; break; }
        s.ctx.campaignId = c.id;
        const orders = newest(entries(await DB.rtQuery(DB_SCHEMA_MAP.rtdb.orders, F.orderCampaignId, c.id)));
        const delivered = orders.reduce((a, o) => a + Number(o[F.deliveredViews] || 0), 0);
        const target = orders.reduce((a, o) => a + Number(o[F.targetViews] || 0), 0);
        R.evidence.push(`Campaign #${c.id}`, `${orders.length} channel orders`, `Delivered ${delivered}/${target} views`);
        R.cause = 'Views are delivered across several channels and update as posts get seen. Escrow is only charged for delivered views.';
      }
      R.steps = ['Allow up to 24 hours for views to settle.', 'If numbers stay flat after 24h, ask for a human agent with the order or campaign ID.'];
      break;
    }
    case 'PAYOUT_DELAY': {
      R.found = true;
      const list = await getWithdrawals(tgId);
      const pending = list.filter((w) => S.pending.includes(lc(w[F.status])));
      const target = pending[0] || list[0];
      if (!target) { R.cause = 'I found no withdrawal requests on your account.'; R.steps = ['Request a withdrawal from the Publisher app.']; break; }
      const h = hoursSince(target[F.createdAt]);
      R.evidence.push(`Withdrawal ${money(target[F.amount])} via ${target[F.method] || '—'}`, `Status: ${target[F.status]}`, `Requested ${fmtTime(target[F.createdAt])}${h !== null ? ` (${Math.floor(h)}h ago)` : ''}`);
      if (S.completed.includes(lc(target[F.status]))) {
        R.cause = `This payout is marked as paid${target[F.txId] ? ` (TX ${target[F.txId]})` : ''}.`;
        R.steps = ['Check your wallet app history for the transaction.', 'If it is not there, send a screenshot to a human agent.'];
        if (ent.method || SYN_has(s, 'not_received')) { R.anomaly = true; R.anomalyNote = 'Payout marked paid but user reports not receiving it.'; }
      } else if (S.pending.includes(lc(target[F.status]))) {
        if (h !== null && h > CONFIG.PAYOUT_SLA_HARD_HOURS) {
          R.cause = `Your payout is past our ${CONFIG.PAYOUT_SLA_HARD_HOURS}h limit. That is our delay, not yours.`;
          R.anomaly = true; R.anomalyNote = `Withdrawal pending ${Math.floor(h)}h (> ${CONFIG.PAYOUT_SLA_HARD_HOURS}h SLA).`;
        } else {
          R.cause = `Your payout is in the queue. Normal processing time is ${CONFIG.PAYOUT_SLA_HOURS}h (max ${CONFIG.PAYOUT_SLA_HARD_HOURS}h).`;
          R.steps = [`Expected by ${fmtTime(toMs(target[F.createdAt]) + CONFIG.PAYOUT_SLA_HOURS * 3600000)}.`, 'No action needed — you will be notified when it is sent.'];
        }
      } else {
        R.cause = `This payout was ${target[F.status]}${target.reason ? `: ${target.reason}` : ''}.`;
        R.steps = ['Check your payout account details.', 'The amount returns to your wallet if a payout fails.'];
      }
      break;
    }
    case 'DEPOSIT_MISSING': {
      R.found = true;
      const list = await getDeposits(tgId);
      let d = null;
      if (ent.txId) d = list.find((x) => lc(x[F.txId]) === lc(ent.txId));
      if (!d && (ent.amount || s.ctx.amount)) d = list.find((x) => Number(x[F.amount]) === Number(ent.amount || s.ctx.amount));
      if (!d) d = list[0];
      if (!d) { R.cause = 'I found no deposit records on your account.'; R.steps = ['Send your payment screenshot and TX ID to a human agent.']; R.anomaly = !!(ent.txId || ent.amount); R.anomalyNote = R.anomaly ? 'User claims a deposit but no record exists.' : null; break; }
      R.evidence.push(`Deposit ${money(d[F.amount])} via ${d[F.method] || '—'}`, `TX: ${d[F.txId] || '—'}`, `Status: ${d[F.status]}`, `Submitted ${fmtTime(d[F.createdAt])}`);
      if (S.completed.includes(lc(d[F.status]))) {
        const w = wallet(await getAdvertiser(tgId));
        R.evidence.push(`Current wallet: ${money(w.available)} available, ${money(w.escrow)} escrow`);
        R.cause = 'This deposit is marked as completed and credited.';
        R.anomaly = true; R.anomalyNote = 'Deposit marked completed in DB but user reports it missing.';
      } else if (S.pending.includes(lc(d[F.status]))) {
        const h = hoursSince(d[F.createdAt]);
        R.cause = 'Your deposit is still being verified.';
        R.steps = ['Verification usually takes up to 2 hours.', 'Make sure the TX ID you entered is correct.'];
        if (h !== null && h > 12) { R.anomaly = true; R.anomalyNote = `Deposit pending ${Math.floor(h)}h.`; }
      } else {
        R.cause = `This deposit was ${d[F.status]}${d.reason ? `: ${d.reason}` : ''}.`;
        R.steps = ['Check the TX ID and amount.', 'Send the payment screenshot to a human agent.'];
      }
      break;
    }
    case 'BOT_ADMIN_LOST':
    case 'CHANNEL_HEALTH': {
      R.found = true;
      let chs = await getChannels(pubId);
      const want = ent.channels[0] || s.ctx.channel;
      if (want) chs = chs.filter((c) => lc(c[F.channelUsername]).replace(/^@/, '') === lc(want));
      if (!chs.length) { R.cause = want ? `@${want} is not connected to your publisher account.` : 'You have no connected channels.'; break; }
      const bad = [];
      for (const c of chs.slice(0, CONFIG.MAX_LIST_ITEMS)) {
        const h = await checkChannelHealth(c);
        const name = c[F.channelUsername] ? `@${String(c[F.channelUsername]).replace(/^@/, '')}` : c.id;
        R.evidence.push(`${name}: ${!h.reachable ? 'unreachable' : h.isAdmin ? (h.missingRights.length ? `admin, missing ${h.missingRights.join(', ')}` : 'healthy') : 'bot NOT admin'}${h.members !== null ? `, ${h.members} subs` : ''}`);
        if (!h.isAdmin || h.missingRights.length || !h.reachable) bad.push(name);
      }
      if (bad.length) {
        R.cause = `The bot has lost access or rights in ${bad.join(', ')}. Orders cannot be delivered there until this is fixed.`;
        R.steps = ['Open channel settings → Administrators.', 'Add the SR AdNet bot as admin.', 'Enable Post, Edit and Delete messages.', 'Come back and tap Channel Health to re-check.'];
      } else {
        R.cause = 'All checked channels are healthy and the bot has the right permissions.';
      }
      break;
    }
    case 'ESCROW_LOCKED': {
      R.found = true;
      const rec = s.portal === 'ADVERTISER' ? await getAdvertiser(tgId) : await getPublisher(tgId, pubId);
      const w = wallet(rec);
      R.evidence.push(`Available: ${money(w.available)}`, `Escrow: ${money(w.escrow)}`);
      if (s.portal === 'ADVERTISER') {
        const active = (await getCampaigns(tgId)).filter((c) => S.campaignActive.includes(lc(c[F.status])) || S.pending.includes(lc(c[F.status])));
        R.evidence.push(`${active.length} active or pending campaigns`);
        R.cause = active.length ? 'Your escrow is the budget reserved for your running campaigns. It is released as views are delivered, and the rest returns when they end.' : 'You have escrow but no active campaigns.';
        if (!active.length && w.escrow > 0) { R.anomaly = true; R.anomalyNote = 'Escrow held with no active campaigns.'; }
      } else {
        const running = (await getOrdersForPublisher(pubId)).filter((o) => !S.completed.includes(lc(o[F.status])) && !S.orderTerminated.includes(lc(o[F.status])));
        R.evidence.push(`${running.length} orders still in progress`);
        R.cause = running.length ? 'Escrow holds earnings from orders still running. It moves to withdrawable once each order is verified.' : 'You have escrow but no running orders.';
        if (!running.length && w.escrow > 0) { R.anomaly = true; R.anomalyNote = 'Publisher escrow held with no running orders.'; }
      }
      break;
    }
    case 'ACCOUNT_STATUS': {
      R.found = true;
      const rec = s.portal === 'ADVERTISER' ? s.roles?.advertiser : s.roles?.publisher;
      const st = rec?.[F.accountStatus] || rec?.[F.status] || 'active';
      R.evidence.push(`Account status: ${st}`);
      if (/ban|suspend|block|disable/i.test(st)) {
        R.cause = `Your account is ${st}${rec?.[F.banReason] ? `: ${rec[F.banReason]}` : ''}.`;
        R.anomaly = true; R.anomalyNote = 'Restricted account — needs human review.';
      } else R.cause = 'Your account is in good standing.';
      break;
    }
    case 'WALLET_BALANCE': {
      R.found = true;
      const rec = s.portal === 'ADVERTISER' ? await getAdvertiser(tgId) : await getPublisher(tgId, pubId);
      const w = wallet(rec);
      R.evidence.push(`Available: ${money(w.available)}`, `Escrow: ${money(w.escrow)}`);
      R.cause = `You have ${money(w.available)} available and ${money(w.escrow)} held in escrow.`;
      break;
    }
    default: break;
  }
  return R;
}
function SYN_has(s, concept) { return !!s._lastNorm?.concepts?.has(concept); }

/* =====================================================================
 * 16. SR-BRAIN — LAYER 5: HUMAN-LIKE RESPONSE SYNTHESIZER
 * ===================================================================== */
const OPENERS = {
  en: {
    AD_REJECTION: 'I understand — a rejected ad is frustrating. I checked your campaign directly.',
    POST_TERMINATED: 'Sorry about that. I pulled up the order and checked your channel live.',
    VIEW_DISPUTE: 'Let\'s look at the real view numbers together.',
    PAYOUT_DELAY: 'I know waiting for money is stressful. Here is exactly where your payout is.',
    DEPOSIT_MISSING: 'Let me check that deposit for you right now.',
    BOT_ADMIN_LOST: 'I ran a live permission check on your channels.',
    CHANNEL_HEALTH: 'I ran a live health check on your channels.',
    ESCROW_LOCKED: 'Here\'s why part of your balance is in escrow.',
    ACCOUNT_STATUS: 'I checked your account status.',
    WALLET_BALANCE: 'Here is your live balance.',
  },
  bn: {
    AD_REJECTION: 'বুঝতে পারছি ভাই, বিজ্ঞাপন রিজেক্ট হলে খারাপ লাগে। আমি সরাসরি চেক করেছি।',
    POST_TERMINATED: 'দুঃখিত। আমি অর্ডার আর আপনার চ্যানেল লাইভ চেক করেছি।',
    VIEW_DISPUTE: 'চলুন আসল ভিউ সংখ্যা দেখি।',
    PAYOUT_DELAY: 'টাকার জন্য অপেক্ষা কষ্টের, বুঝি। আপনার পেমেন্ট এখন কোথায় আছে দেখুন।',
    DEPOSIT_MISSING: 'আপনার ডিপোজিট এখনই চেক করছি।',
    BOT_ADMIN_LOST: 'আপনার চ্যানেলের এডমিন পারমিশন লাইভ চেক করেছি।',
    CHANNEL_HEALTH: 'আপনার চ্যানেলগুলো লাইভ চেক করেছি।',
    ESCROW_LOCKED: 'আপনার ব্যালেন্সের কিছু অংশ কেন এসক্রোতে আছে দেখুন।',
    ACCOUNT_STATUS: 'আপনার একাউন্টের অবস্থা চেক করেছি।',
    WALLET_BALANCE: 'আপনার লাইভ ব্যালেন্স:',
  },
  banglish: {
    AD_REJECTION: 'Bujhte parchi bhai, ad reject hole kharap lage. Ami direct check korechi.',
    POST_TERMINATED: 'Sorry bhai. Order ar apnar channel live check korechi.',
    VIEW_DISPUTE: 'Cholen asol view number ta dekhi.',
    PAYOUT_DELAY: 'Takar jonno wait kora kosto, bujhi. Apnar payout ekhon kothay ache dekhen.',
    DEPOSIT_MISSING: 'Apnar deposit ta ekhoni check korchi.',
    BOT_ADMIN_LOST: 'Apnar channel er admin permission live check korechi.',
    CHANNEL_HEALTH: 'Apnar channel gulo live check korechi.',
    ESCROW_LOCKED: 'Balance er kichu ongsho keno escrow te ache dekhen.',
    ACCOUNT_STATUS: 'Apnar account er obostha check korechi.',
    WALLET_BALANCE: 'Apnar live balance:',
  },
};
const LABELS = {
  en: { evidence: '🔎 What I found', cause: '🧠 Why this happened', steps: '🛠 What to do next' },
  bn: { evidence: '🔎 যা পেয়েছি', cause: '🧠 কেন হয়েছে', steps: '🛠 এখন কী করবেন' },
  banglish: { evidence: '🔎 Ja peyechi', cause: '🧠 Keno hoyeche', steps: '🛠 Ekhon ki korben' },
};
function synthesize(intent, facts, lang) {
  const L = LABELS[lang] || LABELS.en;
  const opener = (OPENERS[lang] || OPENERS.en)[intent] || OPENERS.en[intent] || 'Here is what I found.';
  let out = `🤖 <b>SR-Brain</b>\n${e(opener)}\n\n`;
  if (facts.evidence.length) out += card(L.evidence, facts.evidence.map((x) => `• ${e(x)}`).join('\n')) + '\n';
  if (facts.cause) out += card(L.cause, e(facts.cause)) + '\n';
  if (facts.steps.length) out += card(L.steps, facts.steps.map((x, i) => `${i + 1}. ${e(x)}`).join('\n'));
  return out.trim();
}
function greetingReply(s, lang) {
  const msg = lang === 'bn' ? 'আসসালামু আলাইকুম! আমি SR-Brain। আপনার সমস্যা নিজের ভাষায় লিখুন।'
    : lang === 'banglish' ? 'Assalamu alaikum! Ami SR-Brain. Apnar problem ta nijer moto likhen.'
      : 'Hi! I\'m SR-Brain. Describe your problem in your own words.';
  const ex = s.portal === 'ADVERTISER'
    ? '• "amar ad keno reject hoise?"\n• "deposit 500tk bkash ashe nai"\n• "escrow e taka atke ache keno"'
    : '• "withdraw ekhono ashe nai"\n• "@mychannel e post keno delete hoise"\n• "bot admin ache ki?"';
  return `🤖 <b>SR-Brain</b>\n${e(msg)}\n\n` + card('💡 Examples', e(ex));
}
function rulesReply(s) { return s.portal === 'ADVERTISER' ? ADV_RULES : PUB_RULES; }

/* =====================================================================
 * 17. SR-BRAIN — LAYER 6: CONFIDENCE GATE & PIPELINE
 * ===================================================================== */
async function aiAudit(s, raw, result, facts, escalated) {
  try {
    await DB.fsAdd(DB_SCHEMA_MAP.firestore.aiAuditLogs, {
      tg_id: s.userId, portal: s.portal, text: raw.slice(0, 1000), intent: result.intent, confidence: result.confidence,
      follow_up: result.followUp, anomaly: facts?.anomaly || false, anomaly_note: facts?.anomalyNote || null, escalated, created_at: FieldValue.serverTimestamp(),
    });
  } catch (err) { log.warn('aiAudit failed', err.message); }
}
async function runSRBrain(chatId, user, s, raw) {
  const norm = normalize(raw);
  s._lastNorm = norm;
  const ent = extractEntities(raw);
  const result = scoreIntents(norm, ent, s);
  updateContext(s, ent, result.intent, raw);
  if (norm.concepts.has('angry')) s.frustration++;
  if (s.ctx.turns.length >= 3 && s.ctx.turns.slice(-3).every((t) => t.intent === result.intent) && result.intent !== 'GREETING_HELP') s.frustration++;

  if (result.intent === 'HUMAN_REQUEST' && result.confidence >= 60) {
    await aiAudit(s, raw, result, null, true);
    return escalate(chatId, user, s, 'User asked for a human agent.', raw, null, result);
  }
  if (result.intent === 'GREETING_HELP' && result.confidence >= 60) {
    await aiAudit(s, raw, result, null, false);
    return send(chatId, greetingReply(s, norm.lang), KB.ai());
  }
  if (result.intent === 'RULES_COMPLIANCE' && result.confidence >= 60) {
    await aiAudit(s, raw, result, null, false);
    return send(chatId, rulesReply(s), KB.ai());
  }
  if (result.confidence < CONFIG.AI_CONFIDENCE_THRESHOLD || result.intent === 'UNKNOWN') {
    s.lowConfCount++;
    await aiAudit(s, raw, result, null, s.lowConfCount >= 2);
    if (s.lowConfCount >= 2) return escalate(chatId, user, s, `Low confidence (${result.confidence}%) twice in a row.`, raw, null, result);
    const msg = norm.lang === 'en' ? 'I\'m not fully sure I understood. Could you add a bit more detail — like the order or campaign ID, the amount, or the channel name?'
      : 'Puropuri bujhte parini. Order/campaign ID, amount ba channel er naam soho aro ektu likhen?';
    return send(chatId, `🤖 <b>SR-Brain</b>\n${e(msg)}`, KB.ai());
  }
  s.lowConfCount = 0;

  let facts;
  try { facts = await findFacts(result.intent, s, ent); }
  catch (err) {
    log.error('findFacts failed', err);
    await aiAudit(s, raw, result, null, true);
    return escalate(chatId, user, s, 'Database check failed during diagnosis.', raw, null, result);
  }
  const reply = synthesize(result.intent, facts, norm.lang);
  await send(chatId, reply, KB.ai());

  const shouldEscalate = facts.anomaly || s.frustration >= CONFIG.FRUSTRATION_ESCALATE_AT;
  await aiAudit(s, raw, result, facts, shouldEscalate);
  if (shouldEscalate) {
    const reason = facts.anomaly ? `Anomaly: ${facts.anomalyNote}` : 'Repeated frustration detected.';
    return escalate(chatId, user, s, reason, raw, facts, result);
  }
  return null;
}

/* =====================================================================
 * 18. LIVE HUMAN TICKETS
 * ===================================================================== */
function adminTargets() {
  if (CONFIG.ADMIN_GROUP_ID) return [CONFIG.ADMIN_GROUP_ID];
  return [...new Set([CONFIG.BOT_OWNER_ID, ...CONFIG.AUTHORIZED_ADMIN_IDS].filter(Boolean))];
}
function newTicketId() { return `${Date.now().toString(36).toUpperCase().slice(-5)}${crypto.randomBytes(2).toString('hex').toUpperCase()}`; }
function userLabel(u) { return `${u.first_name || ''} ${u.last_name || ''}`.trim() + (u.username ? ` (@${u.username})` : ''); }

function buildDiagnosticReport(s, facts, result) {
  const lines = [];
  lines.push(`Portal: ${s.portal || 'none'} · Roles: ${s.roles?.role || 'unknown'}`);
  if (s.portal === 'ADVERTISER' || s.roles?.advertiser) { const w = wallet(s.roles?.advertiser); lines.push(`Adv wallet: ${money(w.available)} / escrow ${money(w.escrow)}`); }
  if (s.roles?.publisher) { const w = wallet(s.roles.publisher); lines.push(`Pub ${s.roles.publisher.pubId}: ${money(w.available)} / escrow ${money(w.escrow)}`); }
  if (result) lines.push(`AI intent: ${result.intent} (${result.confidence}%)`);
  if (s.ctx.campaignId) lines.push(`Context campaign: #${s.ctx.campaignId}`);
  if (s.ctx.orderId) lines.push(`Context order: #${s.ctx.orderId}`);
  if (s.ctx.channel) lines.push(`Context channel: @${s.ctx.channel}`);
  if (s.ctx.method) lines.push(`Payment method: ${s.ctx.method}`);
  if (facts?.evidence?.length) lines.push('Evidence:', ...facts.evidence.map((x) => `  • ${x}`));
  if (facts?.anomalyNote) lines.push(`⚠️ ${facts.anomalyNote}`);
  lines.push(`Frustration score: ${s.frustration}`);
  return lines;
}

async function escalate(chatId, user, s, reason, raw, facts, result) {
  if (s.activeTicketId) {
    return send(chatId, card('🎫 Ticket Already Open', `Your ticket <code>#${e(s.activeTicketId)}</code> is still open. Send any message or screenshot here and it goes straight to support.`));
  }
  const ticketId = newTicketId();
  const report = buildDiagnosticReport(s, facts, result);
  const ticket = {
    ticket_id: ticketId, tg_id: user.id, chat_id: chatId, user_name: userLabel(user), portal: s.portal,
    status: 'open', reason, first_message: (raw || '').slice(0, 2000), diagnostic_report: report,
    claimed_by: null, claimed_at: null, admin_messages: [], created_at: FieldValue.serverTimestamp(), updated_at: FieldValue.serverTimestamp(),
  };
  try { await DB.fsSet(DB_SCHEMA_MAP.firestore.tickets, ticketId, ticket, false); }
  catch (err) { log.error('Ticket create failed', err); return send(chatId, card('⚠️ Support Unavailable', 'We could not open a ticket right now. Please try again in a minute.'), KB.back()); }

  s.activeTicketId = ticketId; s.mode = 'TICKET'; s.frustration = 0; s.lowConfCount = 0;
  await persistSession(s);

  const adminText = card(`🎫 New Ticket #${ticketId}`,
    `👤 ${e(userLabel(user))} · ID <code>${e(user.id)}</code>\n🧭 Portal: <b>${e(s.portal || '—')}</b>\n📌 Reason: ${e(reason)}\n\n💬 <i>${e((raw || '').slice(0, 800))}</i>`) +
    '\n' + card('🧾 Pre-Audited Diagnostic Report', report.map((l) => e(l)).join('\n'));
  await notifyAdmins(ticketId, adminText, KB.ticketAdmin(ticketId));

  return send(chatId, card('🎫 Connected to a Human Agent',
    `I'm sorry I couldn't solve this fully myself. I've opened ticket <code>#${e(ticketId)}</code> and sent our support team everything I found, so you won't need to repeat yourself.\n\n📎 You can now send text, screenshots, documents or videos — they go straight to your agent.\n🔒 This ticket stays open until an agent marks it resolved.`));
}

async function notifyAdmins(ticketId, text, kb) {
  const ids = [];
  for (const target of adminTargets()) {
    const m = await send(target, text, kb);
    if (m) { adminMsgToTicket.set(`${m.chat.id}:${m.message_id}`, ticketId); ids.push(`${m.chat.id}:${m.message_id}`); }
  }
  if (ids.length) DB.fsSet(DB_SCHEMA_MAP.firestore.tickets, ticketId, { admin_messages: FieldValue.arrayUnion(...ids) }).catch(() => {});
  return ids;
}
async function lookupTicketByAdminMsg(chatId, messageId) {
  const key = `${chatId}:${messageId}`;
  if (adminMsgToTicket.has(key)) return adminMsgToTicket.get(key);
  if (!firestore) return null;
  try {
    const snap = await withRetry(() => firestore.collection(DB_SCHEMA_MAP.firestore.tickets).where('admin_messages', 'array-contains', key).limit(1).get(), 'ticket by admin msg');
    if (!snap.empty) { adminMsgToTicket.set(key, snap.docs[0].id); return snap.docs[0].id; }
  } catch (err) { log.warn('lookupTicketByAdminMsg failed', err.message); }
  return null;
}

function mediaKind(msg) {
  if (msg.photo) return 'photo'; if (msg.document) return 'document'; if (msg.video) return 'video';
  if (msg.voice) return 'voice'; if (msg.audio) return 'audio'; if (msg.sticker) return 'sticker'; if (msg.animation) return 'animation';
  if (msg.text) return 'text'; return 'other';
}

async function forwardUserToTicket(msg, s) {
  const ticket = await DB.fsGet(DB_SCHEMA_MAP.firestore.tickets, s.activeTicketId).catch(() => null);
  if (!ticket || ticket.status === 'resolved') {
    s.activeTicketId = null; s.mode = 'MENU'; await persistSession(s);
    return send(msg.chat.id, card('✅ Ticket Closed', 'Your previous ticket was resolved. Send /start to open your portal.'));
  }
  const kind = mediaKind(msg);
  const header = `🎫 <b>#${e(s.activeTicketId)}</b> · ${e(userLabel(msg.from))} · <code>${e(msg.from.id)}</code>${ticket.claimed_by ? ` · 🙋 ${e(ticket.claimed_by_name || ticket.claimed_by)}` : ' · unclaimed'}`;
  let targets = adminTargets();
  if (!CONFIG.ADMIN_GROUP_ID && ticket.claimed_by) targets = [ticket.claimed_by];
  for (const t of targets) {
    if (kind === 'text') {
      const m = await send(t, `${header}\n\n${card('💬 Message', e(msg.text))}`, KB.ticketAdmin(s.activeTicketId));
      if (m) adminMsgToTicket.set(`${m.chat.id}:${m.message_id}`, s.activeTicketId);
    } else {
      const h = await send(t, `${header}\n📎 <i>${e(kind)} attached below</i>`, KB.ticketAdmin(s.activeTicketId));
      if (h) adminMsgToTicket.set(`${h.chat.id}:${h.message_id}`, s.activeTicketId);
      try {
        const c = await bot.copyMessage(t, msg.chat.id, msg.message_id);
        adminMsgToTicket.set(`${t}:${c.message_id}`, s.activeTicketId);
      } catch (err) { log.warn('copyMessage to admin failed', err.message); }
    }
  }
  DB.fsSet(DB_SCHEMA_MAP.firestore.tickets, s.activeTicketId, { updated_at: FieldValue.serverTimestamp(), last_user_message_kind: kind }).catch(() => {});
  return null;
}

async function claimTicket(q, ticketId) {
  const adminId = q.from.id;
  const name = userLabel(q.from);
  const ref = firestore ? firestore.collection(DB_SCHEMA_MAP.firestore.tickets).doc(ticketId) : null;
  let outcome = 'ok', claimedBy = null;
  if (ref) {
    await DB.fsTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) { outcome = 'missing'; return; }
      const d = snap.data();
      if (d.status === 'resolved') { outcome = 'resolved'; return; }
      if (d.claimed_by && d.claimed_by !== adminId) { outcome = 'taken'; claimedBy = d.claimed_by_name || d.claimed_by; return; }
      tx.update(ref, { claimed_by: adminId, claimed_by_name: name, claimed_at: FieldValue.serverTimestamp(), status: 'claimed', updated_at: FieldValue.serverTimestamp() });
    });
  }
  if (outcome === 'missing') return ack(q, { text: 'Ticket not found.', show_alert: true });
  if (outcome === 'resolved') return ack(q, { text: 'Ticket is already resolved.', show_alert: true });
  if (outcome === 'taken') return ack(q, { text: `Already claimed by ${claimedBy}.`, show_alert: true });
  await ack(q, { text: '🙋 Ticket claimed. Tap ✍️ Direct Reply or reply to this message.' });
  await notifyAdmins(ticketId, card(`🙋 Ticket #${ticketId} Claimed`, `Claimed by <b>${e(name)}</b>. Other admins: hands off.`), KB.ticketAdmin(ticketId));
  const t = await DB.fsGet(DB_SCHEMA_MAP.firestore.tickets, ticketId);
  if (t?.chat_id) send(t.chat_id, card('🙋 Agent Assigned', `A support agent is now handling ticket <code>#${e(ticketId)}</code>.`));
}

async function ensureCanAct(q, ticketId) {
  const t = await DB.fsGet(DB_SCHEMA_MAP.firestore.tickets, ticketId);
  if (!t) { await ack(q, { text: 'Ticket not found.', show_alert: true }); return null; }
  if (t.status === 'resolved') { await ack(q, { text: 'Ticket is already resolved.', show_alert: true }); return null; }
  if (t.claimed_by && t.claimed_by !== q.from.id && q.from.id !== CONFIG.BOT_OWNER_ID) {
    await ack(q, { text: `Claimed by ${t.claimed_by_name || t.claimed_by}. Only they or the owner can act.`, show_alert: true });
    return null;
  }
  return t;
}

async function startDirectReply(q, ticketId) {
  const t = await ensureCanAct(q, ticketId); if (!t) return;
  if (!t.claimed_by) {
    await DB.fsSet(DB_SCHEMA_MAP.firestore.tickets, ticketId, { claimed_by: q.from.id, claimed_by_name: userLabel(q.from), claimed_at: FieldValue.serverTimestamp(), status: 'claimed' });
  }
  adminReplyTarget.set(q.from.id, ticketId);
  await ack(q, { text: `✍️ Reply mode ON for #${ticketId}` });
  const where = CONFIG.ADMIN_GROUP_ID && q.message.chat.id === CONFIG.ADMIN_GROUP_ID ? q.message.chat.id : q.from.id;
  await send(where, card(`✍️ Direct Reply — #${ticketId}`, `<b>${e(userLabel(q.from))}</b>, your next text, photo, document or video ${where === q.from.id ? 'here' : 'in this group'} goes to the client.\nSend /done to stop reply mode.`));
}

async function deliverAdminReply(msg, ticketId) {
  const t = await DB.fsGet(DB_SCHEMA_MAP.firestore.tickets, ticketId);
  if (!t || t.status === 'resolved') { adminReplyTarget.delete(msg.from.id); return send(msg.chat.id, `⚠️ Ticket #${e(ticketId)} is not open.`); }
  if (t.claimed_by && t.claimed_by !== msg.from.id && msg.from.id !== CONFIG.BOT_OWNER_ID) {
    return send(msg.chat.id, `⚠️ Ticket #${e(ticketId)} is claimed by ${e(t.claimed_by_name || t.claimed_by)}.`);
  }
  const prefix = '🛡️ <b>SR AdNet Support:</b>';
  try {
    if (msg.text) {
      await send(t.chat_id, `${prefix}\n${card(`Ticket #${ticketId}`, e(msg.text))}`);
    } else {
      const caption = msg.caption ? `${prefix}\n${e(msg.caption)}` : prefix;
      await bot.copyMessage(t.chat_id, msg.chat.id, msg.message_id, { caption, parse_mode: 'HTML' });
    }
    DB.fsSet(DB_SCHEMA_MAP.firestore.tickets, ticketId, { updated_at: FieldValue.serverTimestamp(), last_admin_reply_by: msg.from.id }).catch(() => {});
    await bot.sendMessage(msg.chat.id, `✅ Delivered to #${ticketId}`, { reply_to_message_id: msg.message_id });
  } catch (err) {
    log.error('Admin reply delivery failed', err.message);
    await send(msg.chat.id, `❌ Could not deliver: ${e(err.response?.body?.description || err.message)}`);
  }
}

async function resolveTicket(q, ticketId) {
  const t = await ensureCanAct(q, ticketId); if (!t) return;
  const createdMs = toMs(t.created_at);
  await DB.fsSet(DB_SCHEMA_MAP.firestore.tickets, ticketId, {
    status: 'resolved', resolved_by: q.from.id, resolved_by_name: userLabel(q.from),
    resolved_at: FieldValue.serverTimestamp(), resolution_minutes: createdMs ? Math.round((Date.now() - createdMs) / 60000) : null, updated_at: FieldValue.serverTimestamp(),
  });
  for (const [aid, tid] of adminReplyTarget) if (tid === ticketId) adminReplyTarget.delete(aid);
  const s = getSession(t.tg_id);
  s.activeTicketId = null; s.mode = 'MENU'; s.frustration = 0;
  await persistSession(s);
  await ack(q, { text: '✅ Resolved' });
  await notifyAdmins(ticketId, card(`✅ Ticket #${ticketId} Resolved`, `Closed by <b>${e(userLabel(q.from))}</b>.`));
  await send(t.chat_id, card('✅ Ticket Resolved', `Your ticket <code>#${e(ticketId)}</code> has been marked resolved by our support team. Thank you for your patience! 🙏\n\nSend /start anytime to open your portal again.`));
}

/* =====================================================================
 * 19. BOT INIT
 * ===================================================================== */
const useWebhook = CONFIG.BOT_MODE === 'webhook';
const bot = new TelegramBot(CONFIG.BOT_TOKEN, useWebhook ? { webHook: false } : { polling: { interval: 300, autoStart: false, params: { timeout: 30 } } });
const stats = { startedAt: Date.now(), updates: 0, errors: 0, tickets: 0 };

bot.on('polling_error', (err) => { stats.errors++; log.error('polling_error', err.code || '', err.message); });
bot.on('webhook_error', (err) => { stats.errors++; log.error('webhook_error', err.message); });

/* =====================================================================
 * 20. CALLBACK QUERIES
 * ===================================================================== */
bot.on('callback_query', async (q) => {
  stats.updates++;
  const userId = q.from.id;
  const data = String(q.data || '').slice(0, 64);
  try {
    // ---- Admin ticket actions ----
    if (data.startsWith('tk:')) {
      if (!isAdmin(userId)) return ack(q, { text: '⛔ Admins only.', show_alert: true });
      const [, action, ticketId] = data.split(':');
      if (!/^[A-Z0-9]{4,20}$/.test(ticketId || '')) return ack(q, { text: 'Bad ticket id.' });
      if (action === 'claim') return claimTicket(q, ticketId);
      if (action === 'reply') return startDirectReply(q, ticketId);
      if (action === 'resolve') return resolveTicket(q, ticketId);
      return ack(q);
    }

    const rl = allowRequest(userId);
    if (!rl.ok) return ack(q, { text: '⏳ Slow down a little, please.' });

    const s = await hydrateSession(userId);
    const chatId = q.message.chat.id;
    await ack(q).catch(() => {});

    if (data === 'nav:start') return handleStart(chatId, q.from, q);
    if (data === 'nav:portal') { if (s.mode === 'AI') s.mode = 'MENU'; return showPortal(chatId, s, q.from, q); }

    if (data.startsWith('portal:')) {
      const want = data.split(':')[1];
      if (!s.roles) s.roles = await detectRoles(userId);
      const allowed = s.roles.role === 'BOTH' || s.roles.role === want;
      if (!allowed) return send(chatId, card('⛔ Not Registered', `You don't have a ${e(want.toLowerCase())} account.`), KB.register());
      s.portal = want;
      return showPortal(chatId, s, q.from, q);
    }

    if (!s.portal) return handleStart(chatId, q.from, q);

    if (data === 'ai:start') {
      if (s.mode !== 'TICKET') s.mode = 'AI';
      await persistSession(s);
      const lang = q.from.language_code === 'bn' ? 'bn' : 'en';
      return editOrSend(q, ticketBanner(s) + greetingReply(s, lang), KB.ai());
    }
    if (data === 'ai:escalate') {
      return escalate(chatId, q.from, s, 'User pressed "Talk to a Human Agent".', s.ctx.turns.slice(-1)[0]?.raw || '(no message yet)', null, s.ctx.lastIntent ? { intent: s.ctx.lastIntent, confidence: 0 } : null);
    }

    const banner = ticketBanner(s);
    const renderers = {
      'adv:wallet': () => advWallet(userId),
      'adv:campaigns': () => advCampaigns(userId),
      'adv:rejected': () => advRejected(userId),
      'adv:deposits': () => advDeposits(userId),
      'adv:rules': async () => ADV_RULES,
      'pub:wallet': () => pubWallet(s),
      'pub:channels': () => pubChannels(s),
      'pub:orders': () => pubOrders(s),
      'pub:terminated': () => pubTerminated(s),
      'pub:withdrawals': () => pubWithdrawals(userId),
      'pub:rules': async () => PUB_RULES,
    };
    const fn = renderers[data];
    if (!fn) return null;
    const needs = data.startsWith('adv:') ? 'ADVERTISER' : 'PUBLISHER';
    if (s.portal !== needs) return showPortal(chatId, s, q.from, q);
    if (data === 'pub:channels') await editOrSend(q, banner + card('📡 Checking…', 'Running live checks on your channels…'), KB.back());
    return editOrSend(q, banner + (await fn()), KB.back());
  } catch (err) {
    stats.errors++;
    log.error('callback error', err);
    ack(q, { text: '⚠️ Something went wrong. Please try again.' }).catch(() => {});
    return null;
  }
});

/* =====================================================================
 * 21. MESSAGES
 * ===================================================================== */
bot.on('message', async (msg) => {
  stats.updates++;
  const from = msg.from;
  if (!from || from.is_bot) return;
  const chatId = msg.chat.id;
  const text = typeof msg.text === 'string' ? msg.text.slice(0, 4000) : '';
  try {
    // ---------- ADMIN SIDE ----------
    if (isAdmin(from.id)) {
      if (text === '/done') { adminReplyTarget.delete(from.id); return send(chatId, '✍️ Reply mode OFF.'); }
      if (text.startsWith('/resolve ')) {
        const tid = text.split(/\s+/)[1];
        return resolveTicket({ id: null, from, message: msg }, tid).catch(() => {});
      }
      // Native reply to a ticket message
      if (msg.reply_to_message) {
        const tid = await lookupTicketByAdminMsg(chatId, msg.reply_to_message.message_id);
        if (tid) return deliverAdminReply(msg, tid);
      }
      // Direct Reply mode
      const target = adminReplyTarget.get(from.id);
      const inAdminChat = chatId === from.id || chatId === CONFIG.ADMIN_GROUP_ID;
      if (target && inAdminChat && !text.startsWith('/')) return deliverAdminReply(msg, target);
      if (chatId === CONFIG.ADMIN_GROUP_ID) return null; // ignore normal group chatter
    } else if (chatId === CONFIG.ADMIN_GROUP_ID || msg.chat.type !== 'private') {
      return null; // bot only serves users in private chat
    }

    // ---------- USER SIDE ----------
    const rl = allowRequest(from.id);
    if (!rl.ok) { if (rl.warn) send(chatId, '⏳ You are sending messages too fast. Please wait a few seconds.'); return null; }

    const s = await hydrateSession(from.id);

    if (text === '/start' || text.startsWith('/start ')) return handleStart(chatId, from);
    if (text === '/menu') return s.portal ? showPortal(chatId, s, from) : handleStart(chatId, from);
    if (text === '/help') return send(chatId, card('ℹ️ Help', '/start — open your portal\n/menu — back to menu\n/ticket — your ticket status\n\nOr just type your problem and SR-Brain will check it.'));
    if (text === '/ticket') {
      return send(chatId, s.activeTicketId ? ticketBanner(s).trim() : card('🎫 No Open Ticket', 'You have no open support ticket.'));
    }
    if (['/close', '/cancel', '/stop', '/abort'].includes(text) && s.activeTicketId) {
      return send(chatId, card('🔒 Ticket Locked', `Ticket <code>#${e(s.activeTicketId)}</code> can only be closed by a support agent once your issue is solved.`));
    }

    // Live ticket: everything (text + media) goes to support
    if (s.activeTicketId) {
      await forwardUserToTicket(msg, s);
      return null;
    }

    if (!text) {
      return send(chatId, card('📎 Attachment Received', 'To send screenshots or files to support, first open a ticket with <b>🎫 Talk to a Human Agent</b>.'), KB.ai());
    }
    if (text.startsWith('/')) return send(chatId, 'Unknown command. Try /start.');

    if (!s.roles) s.roles = await detectRoles(from.id);
    if (s.roles.role === 'NONE') return handleStart(chatId, from);
    if (!s.portal) {
      if (s.roles.role === 'BOTH') return send(chatId, card('🔀 Choose a Portal First', 'Pick which account this question is about:'), KB.roleChooser());
      s.portal = s.roles.role;
    }
    s.mode = 'AI';
    await bot.sendChatAction(chatId, 'typing').catch(() => {});
    return runSRBrain(chatId, from, s, text);
  } catch (err) {
    stats.errors++;
    log.error('message handler error', err);
    return send(chatId, card('⚠️ Temporary Problem', 'Something went wrong on our side. Please try again in a moment.'));
  }
});

/* =====================================================================
 * 22. EXPRESS SERVER (health + webhook)
 * ===================================================================== */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'sr-adnet-support-bot',
    mode: useWebhook ? 'webhook' : 'polling',
    uptime_sec: Math.round((Date.now() - stats.startedAt) / 1000),
    firebase: { firestore: !!firestore, rtdb: !!rtdb },
    sessions: sessions.size,
    admin_reply_modes: adminReplyTarget.size,
    updates: stats.updates,
    errors: stats.errors,
    memory_mb: Math.round(process.memoryUsage().rss / 1048576),
  });
});

const WEBHOOK_PATH = `/telegram/webhook/${crypto.createHash('sha256').update(CONFIG.WEBHOOK_SECRET).digest('hex').slice(0, 32)}`;
app.post(WEBHOOK_PATH, (req, res) => {
  const header = req.get('X-Telegram-Bot-Api-Secret-Token') || '';
  const a = Buffer.from(header), b = Buffer.from(CONFIG.WEBHOOK_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
  res.sendStatus(200);
  try { bot.processUpdate(req.body); } catch (err) { log.error('processUpdate failed', err); }
});
app.use((_req, res) => res.status(404).json({ ok: false, error: 'not_found' }));

/* =====================================================================
 * 23. BOOT & ERROR BOUNDARIES
 * ===================================================================== */
process.on('unhandledRejection', (reason) => { stats.errors++; log.error('unhandledRejection', reason); });
process.on('uncaughtException', (err) => { stats.errors++; log.error('uncaughtException', err); });

let server;
async function boot() {
  const me = await bot.getMe();
  BOT_ID = me.id;
  log.info(`Bot @${me.username} (${me.id}) starting in ${useWebhook ? 'WEBHOOK' : 'POLLING'} mode`);
  server = app.listen(CONFIG.PORT, () => log.info(`Express listening on :${CONFIG.PORT}`));
  if (useWebhook) {
    if (!CONFIG.WEBHOOK_URL) throw new Error('WEBHOOK_URL is required in webhook mode');
    await bot.setWebHook(`${CONFIG.WEBHOOK_URL}${WEBHOOK_PATH}`, {
      secret_token: CONFIG.WEBHOOK_SECRET,
      allowed_updates: JSON.stringify(['message', 'callback_query']),
      drop_pending_updates: false,
    });
    log.info('Webhook registered');
  } else {
    await bot.deleteWebHook().catch(() => {});
    await bot.startPolling();
    log.info('Polling started');
  }
  await bot.setMyCommands([
    { command: 'start', description: 'Open your SR AdNet portal' },
    { command: 'menu', description: 'Back to menu' },
    { command: 'ticket', description: 'Support ticket status' },
    { command: 'help', description: 'Help' },
  ]).catch(() => {});
}
boot().catch((err) => { log.error('Boot failed', err); process.exit(1); });

async function shutdown(sig) {
  log.info(`${sig} received, shutting down`);
  try { if (!useWebhook) await bot.stopPolling(); } catch { /* ignore */ }
  if (server) server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { normalize, extractEntities, scoreIntents, levenshtein, trigramSimilarity, escapeHtml, DB_SCHEMA_MAP };
