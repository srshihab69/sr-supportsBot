'use strict';
/**
 * SR AdNet Cloud Worker v2
 * ---------------------------------------------------------------------------
 * Express + Firebase Admin (Firestore + RTDB) + Telegram Bot API (+ optional GramJS MTProto)
 *
 *  A. Express: /health, /check-api, /webhook/support
 *  B. Smart AI auto-publisher           (60s)
 *  C. Real-time tracker / repost / completion / policy enforcement (90s)
 *  D. Online channel monitor            (120s)
 *  E. Central Support & Assistant Bot   (webhook or long polling)
 *
 * REAL views only. Nothing here simulates, randomises or timer-fakes view counts.
 * Secrets are never hardcoded and are scrubbed from every log line.
 */
try { require('dotenv').config(); } catch (_) { /* dotenv is optional on Render */ }

const crypto = require('crypto');
const express = require('express');
const admin = require('firebase-admin');

/* ========================================================================== */
/* 1. CONFIG                                                                  */
/* ========================================================================== */
const DAY_MS = 86400000;
const envStr = (k, d = '') => (process.env[k] == null ? d : String(process.env[k]).trim());
const envNum = (k, d) => { const raw = process.env[k]; if (raw == null || raw === '') return d; const n = Number(raw); return Number.isFinite(n) ? n : d; };

const CFG = {
  PORT: envNum('PORT', 3000),
  TG_DELAY_MS: Math.min(500, Math.max(300, envNum('TG_DELAY_MS', 400))),
  AI_INTERVAL_MS: 60 * 1000,
  TRACK_INTERVAL_MS: 90 * 1000,
  MONITOR_INTERVAL_MS: 120 * 1000,
  ONLINE_WINDOW_MS: 3 * 60 * 1000,
  MONITOR_MAX_CHANNELS: envNum('MONITOR_MAX_CHANNELS', 40),
  ADMIN_CHECK_MS: envNum('BOT_ADMIN_CHECK_MS', 120 * 1000),
  TZ: 'Asia/Dhaka',
  REFERRAL_RATE: 0.10,
  DEFAULT_RATE_PER_1K: 20,
  LOG_CHAT_ID: envStr('LOG_CHAT_ID'),
  INCLUDE_TITLE: envStr('POST_INCLUDE_TITLE', 'true').toLowerCase() !== 'false',
  DAYS_ONLY_MIN_PER_DAY: envNum('DAYS_ONLY_MIN_REWARD_PER_DAY_BDT', 0),
  USD_TO_BDT_ENV: envNum('USD_TO_BDT', 0),
  PAYOUT_MAX_ESCROW_RATIO: envNum('PAYOUT_MAX_ESCROW_RATIO', 1),
  MAX_REWARD_PER_ORDER_BDT: envNum('MAX_REWARD_PER_ORDER_BDT', 0),
  MAX_BANNER_BYTES: envNum('MAX_BANNER_BYTES', 8 * 1024 * 1024),
  BANNER_ALLOWED_HOSTS: envStr('BANNER_ALLOWED_HOSTS').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  GITHUB: {
    TOKEN: envStr('GITHUB_TOKEN'),
    REPO: envStr('GITHUB_REPO'),            // owner/name (must be public for Telegram to fetch raw URLs)
    BRANCH: envStr('GITHUB_BRANCH', 'main'),
    DIR: envStr('GITHUB_ASSET_DIR', 'ad-banners').replace(/^\/+|\/+$/g, ''),
  },
  CHECK_API_KEY: envStr('CHECK_API_KEY'),
  INSTANCE_ID: crypto.randomBytes(6).toString('hex'),
  SUPPORT: {
    ADMIN_GROUP_ID: envStr('SUPPORT_ADMIN_GROUP_ID'),
    MODE: envStr('SUPPORT_MODE', 'auto').toLowerCase(),            // auto | webhook | polling | off
    PUBLIC_URL: envStr('SUPPORT_WEBHOOK_URL') || envStr('RENDER_EXTERNAL_URL'),
    WEBHOOK_SECRET: envStr('SUPPORT_WEBHOOK_SECRET'),
    APP_LINK_ADVERTISER: envStr('APP_LINK_ADVERTISER'),
    APP_LINK_PUBLISHER: envStr('APP_LINK_PUBLISHER'),
    MAX_OPEN_TICKETS: envNum('SUPPORT_MAX_OPEN_TICKETS', 3),
    MAX_MSG_PER_MIN: envNum('SUPPORT_MAX_MSG_PER_MIN', 20),
  },
  UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
};

const state = {
  botToken: '',
  botId: null,
  supportToken: '',
  supportBotId: null,
  supportUsername: '',
  rate: CFG.DEFAULT_RATE_PER_1K,
  usdToBdt: CFG.USD_TO_BDT_ENV,
  mtActive: false,
  activeBroadcasts: 0,
  lastSyncAt: 0,
  rightsCache: new Map(),
  startedAt: Date.now(),
};
const mt = { client: null, lib: null };

const newMetric = (intervalMs) => ({ intervalMs, isRunning: false, runs: 0, errors: 0, lastStartAt: 0, lastEndAt: 0, lastDurationMs: 0, lastError: null, lastStats: {}, timer: null });
const metrics = {
  ai: newMetric(CFG.AI_INTERVAL_MS),
  tracker: newMetric(CFG.TRACK_INTERVAL_MS),
  monitor: newMetric(CFG.MONITOR_INTERVAL_MS),
};
const supportMetrics = { updates: 0, errors: 0, lastUpdateAt: 0, lastError: null };

/* ========================================================================== */
/* 2. UTILITIES                                                               */
/* ========================================================================== */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '\u2026' : s; };
const stripHtml = (s) => String(s || '')
  .replace(/<[^>]*>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const samePub = (a, b) => { const x = digits(a); const y = digits(b); return x && y ? x === y : String(a) === String(b); };
const isSelfSponsor = (ad, publisherId) => { const a = digits(ad && ad.userId); return !!a && a === digits(publisherId); };
const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label || 'operation'} timed out after ${ms}ms`)), ms))]);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function supportSecret() {
  return CFG.SUPPORT.WEBHOOK_SECRET || crypto.createHash('sha256').update('sr-adnet-support:' + (state.supportToken || '')).digest('hex').slice(0, 48);
}
function secretList() {
  return [state.botToken, state.supportToken, CFG.GITHUB.TOKEN, process.env.TG_SESSION_STRING, process.env.TG_API_HASH, CFG.CHECK_API_KEY, CFG.SUPPORT.WEBHOOK_SECRET]
    .filter((s) => typeof s === 'string' && s.length >= 8);
}
function scrub(x) {
  let m = String((x && x.message) || x || '');
  for (const s of secretList()) m = m.split(s).join('***');
  return m;
}
function log(level, msg, extra) {
  const line = scrub(`[${new Date().toISOString()}] [${level}] ${msg}${extra ? ' ' + scrub(extra) : ''}`);
  (level === 'ERROR' ? console.error : console.log)(line);
}
const dateStr = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: CFG.TZ }).format(new Date(ts || Date.now()));
function dhakaHour(ts) {
  const h = parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: CFG.TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ts || Date.now())), 10);
  return Number.isFinite(h) ? h % 24 : 0;
}
const isQuietHour = (ts) => dhakaHour(ts) <= 6; // 12:00 AM - 6:59 AM Asia/Dhaka
function toMs(v) {
  if (typeof v === 'number') return v < 1e11 ? v * 1000 : v;
  if (typeof v === 'string') { const n = Number(v); if (Number.isFinite(n)) return toMs(n); const d = Date.parse(v); return Number.isFinite(d) ? d : 0; }
  return 0;
}

/* ========================================================================== */
/* 3. FIREBASE                                                                */
/* ========================================================================== */
function initFirebase() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('FIREBASE_SERVICE_ACCOUNT env var is missing');
  if (!process.env.RTDB_URL) throw new Error('RTDB_URL env var is missing');
  let sa;
  try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
  catch (e) { throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON: ' + e.message); }
  if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: process.env.RTDB_URL });
}
initFirebase();
const fs = admin.firestore();
const rtdb = admin.database();
const FV = admin.firestore.FieldValue;

rtdb.ref('platform_settings/botToken').on('value', (snap) => {
  const v = snap.val();
  const t = (typeof v === 'string' && v.trim()) || envStr('BOT_TOKEN');
  if (t !== state.botToken) {
    state.botToken = t; state.botId = null; state.rightsCache.clear();
    log('INFO', t ? 'Publisher bot token loaded/updated' : 'Publisher bot token empty (set RTDB platform_settings/botToken or BOT_TOKEN)');
  }
}, (e) => log('ERROR', 'botToken listener failed:', e));

rtdb.ref('platform_settings/supportBotToken').on('value', (snap) => {
  const v = snap.val();
  const t = (typeof v === 'string' && v.trim()) || envStr('SUPPORT_BOT_TOKEN');
  if (t !== state.supportToken) {
    state.supportToken = t; state.supportBotId = null;
    log('INFO', t ? 'Support bot token loaded/updated' : 'Support bot token empty (set RTDB platform_settings/supportBotToken or SUPPORT_BOT_TOKEN)');
    startSupportBot().catch((e) => log('ERROR', 'Support bot start failed:', e));
  }
}, (e) => log('ERROR', 'supportBotToken listener failed:', e));

rtdb.ref('platform_settings/publisherRatePer1K').on('value', (snap) => {
  const n = Number(snap.val());
  state.rate = n > 0 ? n : CFG.DEFAULT_RATE_PER_1K;
}, (e) => log('ERROR', 'rate listener failed:', e));

rtdb.ref('platform_settings/usdToBdt').on('value', (snap) => {
  const n = Number(snap.val());
  state.usdToBdt = n > 0 ? n : CFG.USD_TO_BDT_ENV;
}, (e) => log('ERROR', 'usdToBdt listener failed:', e));

async function genCode(prefix) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 8; i++) {
    let s = '';
    for (let k = 0; k < 6; k++) s += chars[crypto.randomInt(chars.length)];
    const code = `${prefix}-${s}`;
    const tr = await rtdb.ref(`id_registry/${code}`).transaction((cur) => (cur ? undefined : { prefix, createdAt: Date.now() }));
    if (tr.committed) return code;
  }
  throw new Error('Could not allocate a unique code');
}

let lastActivityTs = 0;
async function logActivity(title, desc, icon, color) {
  try {
    let ts = Date.now();
    if (ts <= lastActivityTs) ts = lastActivityTs + 1;
    lastActivityTs = ts;
    await rtdb.ref(`network_activities/${ts}`).set({ title, desc, time: 'Just now', icon: icon || 'campaign', color: color || '#2563eb', timestamp: ts });
  } catch (e) { log('WARN', 'activity log failed:', e); }
}
async function notify(uid, title, message, adId) {
  if (!uid) return;
  try {
    const now = Date.now();
    await rtdb.ref(`notifications/${uid}`).push({ title, message, date: dateStr(now), read: false, timestamp: now, ...(adId ? { adId } : {}) });
  } catch (e) { log('WARN', `notify ${uid} failed:`, e); }
}
async function creditPublisherWallet(uid, amount, isReferral) {
  const res = await rtdb.ref(`publishers/${uid}/wallet`).transaction((w) => {
    w = (w && typeof w === 'object') ? w : {};
    return {
      ...w,
      balance: r2((Number(w.balance) || 0) + amount),
      totalEarnings: r2((Number(w.totalEarnings) || 0) + amount),
      pendingEarnings: Number(w.pendingEarnings) || 0,
      referralEarnings: r2((Number(w.referralEarnings) || 0) + (isReferral ? amount : 0)),
    };
  });
  if (!res.committed) throw new Error(`publisher wallet transaction not committed for ${uid}`);
  return res.snapshot.val();
}
async function creditAdvertiserWallet(uid, amount) {
  const res = await rtdb.ref(`users/${uid}/wallet`).transaction((w) => {
    w = (w && typeof w === 'object') ? w : {};
    return { ...w, balance: r2((Number(w.balance) || 0) + amount) };
  });
  if (!res.committed) throw new Error(`advertiser wallet transaction not committed for ${uid}`);
}
async function claimTransition(ref, expected, updates) {
  const exp = Array.isArray(expected) ? expected : [expected];
  return fs.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists || !exp.includes(s.data().status)) return false;
    tx.update(ref, updates);
    return true;
  });
}

/* ---- Distributed reward lock (ad_reward_locks/<adId>) ---------------------
 * Schema: { bcId, publisherId, owner, state: 'locking' | 'claimed', lockedAt, expiresAt, claimedAt }
 * One reward claim per ad, ever. Combined with credited_broadcasts/<bcId> this stops
 * double-spend from retries, multiple instances, the Publisher App and replayed orders.
 * Returns: 'acquired' | 'resume' (same order already claimed) | 'busy' (another instance mid-flight) | 'conflict' (other order owns it)
 */
async function acquireRewardLock(adId, bcId, publisherId) {
  const ref = rtdb.ref(`ad_reward_locks/${adId}`);
  const now = Date.now();
  let outcome = 'conflict';
  const tr = await ref.transaction((cur) => {
    if (!cur) { outcome = 'acquired'; return { bcId, publisherId, owner: CFG.INSTANCE_ID, state: 'locking', lockedAt: now, expiresAt: now + 120000 }; }
    if (cur.bcId !== bcId) { outcome = 'conflict'; return undefined; }
    if (cur.state === 'claimed') { outcome = 'resume'; return undefined; }
    if (cur.owner !== CFG.INSTANCE_ID && Number(cur.expiresAt) > now) { outcome = 'busy'; return undefined; }
    outcome = 'acquired';
    return { ...cur, owner: CFG.INSTANCE_ID, lockedAt: now, expiresAt: now + 120000 };
  });
  if (tr.committed) return 'acquired';
  return outcome === 'acquired' ? 'busy' : outcome;
}
async function markRewardLockClaimed(adId, bcId) {
  await rtdb.ref(`ad_reward_locks/${adId}`).transaction((cur) => (cur && cur.bcId === bcId ? { ...cur, state: 'claimed', claimedAt: Date.now() } : cur));
}
async function releaseRewardLock(adId, bcId) {
  await rtdb.ref(`ad_reward_locks/${adId}`).transaction((cur) => (cur && cur.bcId === bcId && cur.state === 'locking' ? null : cur)).catch(() => {});
}

/* ========================================================================== */
/* 4. TELEGRAM BOT API CLIENTS (serialised queue, 300-500ms spacing)           */
/* ========================================================================== */
function createTelegramClient(name, getToken) {
  let chain = Promise.resolve();
  const exec = async (method, payload, isForm, timeoutMs) => {
    const token = getToken();
    if (!token) throw new Error(`${name}: token not loaded`);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs || 25000);
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: isForm ? undefined : { 'Content-Type': 'application/json' },
        body: isForm ? payload : JSON.stringify(payload || {}),
        signal: ctl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) {
        const e = new Error(data.description || `HTTP ${res.status}`);
        e.code = data.error_code || res.status;
        e.retryAfter = data.parameters && data.parameters.retry_after;
        throw e;
      }
      return data.result;
    } finally { clearTimeout(timer); }
  };
  const queued = (method, payload, isForm) => {
    const run = async () => {
      try {
        try { return await exec(method, payload, isForm); }
        catch (e) {
          if (e.code === 429 && e.retryAfter) { await sleep((e.retryAfter + 1) * 1000); return await exec(method, payload, isForm); }
          throw e;
        }
      } finally { await sleep(CFG.TG_DELAY_MS); }
    };
    const p = chain.then(run);
    chain = p.catch(() => {});
    return p;
  };
  return {
    name,
    call: (method, params) => queued(method, params, false),
    callForm: (method, form) => queued(method, form, true),
    direct: (method, params, timeoutMs) => exec(method, params, false, timeoutMs),
  };
}
const pubBot = createTelegramClient('publisher-bot', () => state.botToken);
const supBot = createTelegramClient('support-bot', () => state.supportToken);

async function tgDelete(chatId, messageId) {
  try { await pubBot.call('deleteMessage', { chat_id: chatId, message_id: messageId }); return { ok: true }; }
  catch (e) {
    if (/message to delete not found|MESSAGE_ID_INVALID/i.test(e.message)) return { ok: true, gone: true };
    return { ok: false, error: e };
  }
}
async function tgPin(chatId, messageId) {
  try { await pubBot.call('pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: true }); }
  catch (_) { /* bot may lack pin permission: ignore */ }
}
async function getBotId() {
  if (state.botId) return state.botId;
  const me = await pubBot.call('getMe', {});
  state.botId = me.id;
  return me.id;
}

/* ---- HTML-safe truncation ------------------------------------------------ */
function truncateHtml(html, max) {
  html = String(html || '');
  if (html.length <= max) return html;
  const budget = max - 1;
  const stack = [];
  let out = '';
  let i = 0;
  const closers = (st) => st.slice().reverse().map((n) => `</${n}>`).join('');
  while (i < html.length) {
    let chunk;
    let newStack = stack;
    if (html[i] === '<') {
      const end = html.indexOf('>', i);
      if (end === -1) break;
      chunk = html.slice(i, end + 1);
      const m = /^<(\/?)([a-zA-Z][\w-]*)/.exec(chunk);
      if (m) {
        const name = m[2].toLowerCase();
        if (m[1] === '/') { const idx = stack.lastIndexOf(name); newStack = idx >= 0 ? stack.slice(0, idx) : stack; }
        else if (!/\/>$/.test(chunk)) newStack = [...stack, name];
      }
    } else if (html[i] === '&') {
      const m = /^&(#\d+|#x[0-9a-fA-F]+|\w+);/.exec(html.slice(i, i + 12));
      chunk = m ? m[0] : '&';
    } else chunk = html[i];
    if (out.length + chunk.length + closers(newStack).length > budget) break;
    out += chunk;
    if (newStack !== stack) { stack.length = 0; stack.push(...newStack); }
    i += chunk.length;
  }
  return out + '\u2026' + closers(stack);
}

/* ========================================================================== */
/* 5. BANNERS (http URL, base64 data URI, GitHub raw asset hosting)            */
/* ========================================================================== */
function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return { mime: 'image/png', ext: 'png' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}
function parseBase64Banner(value) {
  const str = String(value || '').trim();
  let b64;
  const m = /^data:([\w/+.-]+);base64,(.+)$/is.exec(str);
  if (m) b64 = m[2];
  else if (str.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(str)) b64 = str;
  else return null;
  const buf = Buffer.from(b64.replace(/\s/g, ''), 'base64');
  if (!buf.length) throw new Error('Banner is empty');
  if (buf.length > CFG.MAX_BANNER_BYTES) throw new Error('Banner exceeds size limit');
  const kind = sniffImage(buf);
  if (!kind) throw new Error('Banner is not a valid JPEG/PNG/WEBP image');
  return { buf, mime: kind.mime, ext: kind.ext };
}
function validateBannerUrl(u) {
  let url;
  try { url = new URL(u); } catch (_) { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  if (/^(localhost$|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host.endsWith('.internal') || host.endsWith('.local')) return null;
  if (CFG.BANNER_ALLOWED_HOSTS.length) {
    const ok = host === 'raw.githubusercontent.com' || CFG.BANNER_ALLOWED_HOSTS.some((h) => host === h || host.endsWith('.' + h));
    if (!ok) return null;
  }
  return url.toString();
}
async function hostBannerOnGithub(buf, ext) {
  const { TOKEN, REPO, BRANCH, DIR } = CFG.GITHUB;
  if (!TOKEN || !REPO) return null;
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 40);
  const path = `${DIR ? DIR + '/' : ''}${hash}.${ext}`;
  const api = `https://api.github.com/repos/${REPO}/contents/${path}`;
  const headers = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'sr-adnet-worker' };
  const raw = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${path}`;
  const withCtl = async (url, init) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try { return await fetch(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(timer); }
  };
  const head = await withCtl(`${api}?ref=${encodeURIComponent(BRANCH)}`, { headers });
  if (head.status === 200) return raw;
  if (head.status !== 404) throw new Error(`GitHub lookup failed: HTTP ${head.status}`);
  const put = await withCtl(api, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: `banner ${hash}`, content: buf.toString('base64'), branch: BRANCH }),
  });
  if (!put.ok && put.status !== 422) throw new Error(`GitHub upload failed: HTTP ${put.status}`);
  return raw;
}
/** Returns { type:'url', url } | { type:'upload', buf, mime, ext } | null */
async function resolveBanner(ad) {
  const hosted = validateBannerUrl(String(ad.bannerHostedUrl || '').trim());
  if (hosted) return { type: 'url', url: hosted };
  const value = String(ad.bannerUrl || '').trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    const url = validateBannerUrl(value);
    if (!url) throw new Error('Banner URL rejected by security policy');
    return { type: 'url', url };
  }
  const parsed = parseBase64Banner(value);
  if (!parsed) return null;
  try {
    const url = await hostBannerOnGithub(parsed.buf, parsed.ext);
    if (url) {
      if (ad.id) fs.collection('ads').doc(ad.id).update({ bannerHostedUrl: url }).catch(() => {});
      return { type: 'url', url };
    }
  } catch (e) { log('WARN', `GitHub banner hosting failed, uploading directly: ${scrub(e)}`); }
  return { type: 'upload', buf: parsed.buf, mime: parsed.mime, ext: parsed.ext };
}

/* ---- Ad -> Telegram payload ---------------------------------------------- */
function buildHtmlBody(ad) {
  const parts = [];
  const title = String(ad.title || '').trim();
  const desc = String(ad.desc || '').trim();
  if (title && CFG.INCLUDE_TITLE) parts.push(`<b>${esc(title)}</b>`);
  if (desc) parts.push(ad.parse_mode && String(ad.parse_mode).toUpperCase() !== 'HTML' ? esc(desc) : desc);
  return parts.join('\n\n');
}
function buildReplyMarkup(ad) {
  try {
    if (ad.reply_markup) {
      const rm = typeof ad.reply_markup === 'string' ? JSON.parse(ad.reply_markup) : ad.reply_markup;
      if (rm && Array.isArray(rm.inline_keyboard) && rm.inline_keyboard.length) return rm;
    }
  } catch (_) { /* fall through to button */ }
  if (ad.hasButton && ad.button && ad.button.text && /^(https?:\/\/|tg:\/\/)/i.test(String(ad.button.url || ''))) {
    return { inline_keyboard: [[{ text: String(ad.button.text).slice(0, 60), url: String(ad.button.url) }]] };
  }
  return null;
}
const PARSE_ERR = /can't parse entities|unsupported start tag|can't find end|unexpected end tag/i;
async function sendAd(chatId, ad) {
  const markup = buildReplyMarkup(ad);
  const html = buildHtmlBody(ad) || esc(ad.title || 'Advertisement');
  let banner = null;
  try { banner = await resolveBanner(ad); }
  catch (e) { log('WARN', `Banner skipped for ad ${ad.id}: ${scrub(e)}`); }

  if (banner) {
    const sendPhoto = (caption, useHtml) => {
      if (banner.type === 'url') {
        return pubBot.call('sendPhoto', { chat_id: chatId, photo: banner.url, caption, ...(useHtml ? { parse_mode: 'HTML' } : {}), ...(markup ? { reply_markup: markup } : {}) });
      }
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', caption);
      if (useHtml) form.append('parse_mode', 'HTML');
      if (markup) form.append('reply_markup', JSON.stringify(markup));
      form.append('photo', new Blob([banner.buf], { type: banner.mime }), `banner.${banner.ext}`);
      return pubBot.callForm('sendPhoto', form);
    };
    try {
      const caption = truncateHtml(html, 1020);
      let m;
      try { m = await sendPhoto(caption, true); }
      catch (e) { if (PARSE_ERR.test(e.message)) m = await sendPhoto(stripHtml(caption), false); else throw e; }
      return m.message_id;
    } catch (e) {
      if (!/wrong file identifier|failed to get HTTP URL content|wrong type of the web page content|IMAGE_PROCESS_FAILED|PHOTO_|photo/i.test(e.message)) throw e;
      log('WARN', `Banner rejected by Telegram, falling back to text: ${scrub(e)}`);
    }
  }
  const text = truncateHtml(html, 4000);
  const base = { chat_id: chatId, ...(markup ? { reply_markup: markup } : {}) };
  let m;
  try { m = await pubBot.call('sendMessage', { ...base, text, parse_mode: 'HTML' }); }
  catch (e) { if (PARSE_ERR.test(e.message)) m = await pubBot.call('sendMessage', { ...base, text: stripHtml(text) }); else throw e; }
  return m.message_id;
}

/* ========================================================================== */
/* 6. CHANNEL HELPERS & TRACKING MODEL                                        */
/* ========================================================================== */
function pubUsername(ch) {
  let u = String((ch && ch.username) || '').trim();
  if (!u || /^-?\d+$/.test(u)) return null;
  u = u.replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '').split(/[/?]/)[0];
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(u) ? u : null;
}
function chatTarget(ch) {
  const id = String((ch && ch.chatId) || '').trim();
  if (id) return id;
  const u = pubUsername(ch);
  return u ? `@${u}` : null;
}
function platformMatches(platform, type) {
  const p = String(platform || '').toUpperCase();
  if (p.includes('&') || (p.includes('CHANNEL') && p.includes('GROUP'))) return true;
  if (p.includes('GROUP')) return type === 'Group';
  if (p.includes('CHANNEL')) return type === 'Channel';
  return type === 'Channel';
}
function viewEligible(ch) {
  if (ch.type !== 'Channel') return false;
  return !!pubUsername(ch) || state.mtActive;
}
const NICHES = {
  'Tech & Crypto': ['tech', 'crypto', 'bitcoin', 'btc', 'eth', 'blockchain', 'nft', 'token', 'airdrop', 'web3', 'trading', 'binance', 'defi', 'wallet', 'software', 'coding', 'developer', 'ai', 'vpn', 'hosting', 'gadget', 'bot', 'earn'],
  'Apps & Games': ['app', 'apps', 'game', 'games', 'gaming', 'apk', 'android', 'ios', 'download', 'install', 'mod', 'pubg', 'free fire', 'ludo', 'esports', 'mobile', 'play store'],
  'Offers & Shopping': ['offer', 'discount', 'sale', 'shop', 'shopping', 'deal', 'coupon', 'promo', 'cashback', 'buy', 'order', 'price', 'delivery', 'store', 'voucher', 'daraz', 'off', 'bundle'],
};
function nicheMatches(ch, ad) {
  const kws = NICHES[ch.aiNiche || 'All Safe Ads'];
  if (!kws) return true;
  const text = `${ad.title || ''} ${stripHtml(ad.desc || '')}`.toLowerCase();
  return kws.some((k) => new RegExp(`\\b${escRe(k)}`, 'i').test(text));
}
const shouldPin = (ch, mode) => !!ch && (mode === 'Smart AI' ? ch.aiAutoPin === true : ch.selfAutoPin === true);

function normTracking(t, ad) {
  t = t || {}; ad = ad || {};
  const valid = ['days_only', 'views_only', 'daily_views', 'duration_total_views'];
  const mode = valid.includes(t.mode) ? t.mode : (ad.packageType === 'views' ? 'views_only' : 'days_only');
  const hasDaysLimit = typeof t.hasDaysLimit === 'boolean' ? t.hasDaysLimit : mode !== 'views_only';
  let days = Number(t.days) || 0;
  if (!days && mode === 'days_only') days = Number(ad.packageValue) || 1;
  if (!days && hasDaysLimit) days = 1;
  const dailyViews = Number(t.dailyViews) || 0;
  const totalViews = Number(t.totalViews) || (mode === 'views_only' ? Number(ad.packageValue) || 0 : 0);
  return { mode, days, dailyViews, totalViews, hasDaysLimit };
}
function targetViewsOf(tr, bc) {
  if (bc && Number(bc.targetViews) > 0) return Number(bc.targetViews);
  if (tr.totalViews > 0) return tr.totalViews;
  if (tr.dailyViews > 0 && tr.days > 0) return tr.dailyViews * tr.days;
  return 0;
}
function nextRepostOf(bc, tr) {
  if (!tr.hasDaysLimit) return 0;
  return Number(bc.nextRepostAt) || ((Number(bc.lastRepostAt) || Number(bc.timestamp) || Date.now()) + DAY_MS);
}
/** Hard safety cap: a publisher can never be paid more than the advertiser's escrow. */
function applyPayoutCaps(reward, ad) {
  let cap = Infinity;
  if (CFG.MAX_REWARD_PER_ORDER_BDT > 0) cap = Math.min(cap, CFG.MAX_REWARD_PER_ORDER_BDT);
  if (ad && !ad.isFreeReferralAd && state.usdToBdt > 0 && Number(ad.amount) > 0) {
    cap = Math.min(cap, Number(ad.amount) * state.usdToBdt * CFG.PAYOUT_MAX_ESCROW_RATIO);
  }
  return r2(Math.min(reward, cap));
}
function computeEarned(bc, tr, total, ad) {
  let reward;
  if (tr.mode === 'days_only') {
    reward = total > 0 ? (total / 1000) * state.rate : Math.max(0, Number(bc.estReward) || 0);
  } else {
    const target = targetViewsOf(tr, bc);
    const eff = target > 0 ? Math.min(total, target) : total;
    reward = (eff / 1000) * state.rate;
  }
  return applyPayoutCaps(r2(reward), ad);
}
function isComplete(bc, tr, total, now) {
  const daysDone = tr.hasDaysLimit && tr.days > 0 && (Number(bc.currentCycleDay) || 1) >= tr.days && now >= nextRepostOf(bc, tr);
  const target = targetViewsOf(tr, bc);
  const viewsDone = target > 0 && total >= target;
  if (tr.mode === 'views_only') return viewsDone;
  if (tr.mode === 'days_only') return daysDone;
  return daysDone || (tr.totalViews > 0 && total >= tr.totalViews);
}
function progressRatio(bc, tr, total, now) {
  const target = targetViewsOf(tr, bc);
  if (target > 0) return total / target;
  if (tr.hasDaysLimit && tr.days > 0) return (now - (Number(bc.timestamp) || now)) / (tr.days * DAY_MS);
  return 0;
}

/* ========================================================================== */
/* 7. REAL VIEW PROBES                                                        */
/* ========================================================================== */
function parseCount(str) {
  const s = String(str || '').trim().replace(/[,\s]/g, '');
  const m = /^([\d.]+)([KkMm])?$/.exec(s);
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  if (m[2]) n *= /k/i.test(m[2]) ? 1e3 : 1e6;
  return Math.round(n);
}
async function fetchEmbed(username, msgId) {
  const url = `https://t.me/${encodeURIComponent(username)}/${msgId}?embed=1`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': CFG.UA, Accept: 'text/html', 'Accept-Language': 'en' }, signal: ctl.signal, redirect: 'follow' });
    if (!res.ok) return { status: 'unknown' };
    const html = await res.text();
    if (/class="[^"]*tgme_widget_message_error|Post not found/i.test(html)) return { status: 'deleted' };
    const m = /class="tgme_widget_message_views">([^<]*)</i.exec(html);
    if (m) { const v = parseCount(m[1]); if (v !== null) return { status: 'ok', views: v }; }
    if (/tgme_widget_message_text|tgme_widget_message_photo|tgme_widget_message_bubble|tgme_widget_message_footer/.test(html)) return { status: 'ok', views: 0 };
    return { status: 'unknown' };
  } catch (_) { return { status: 'unknown' }; }
  finally { clearTimeout(timer); }
}
async function initMtproto() {
  const { TG_API_ID, TG_API_HASH, TG_SESSION_STRING } = process.env;
  if (!(TG_API_ID && TG_API_HASH && TG_SESSION_STRING)) { log('INFO', 'MTProto not configured (private-channel views disabled)'); return; }
  try {
    const lib = require('telegram');
    const { StringSession } = require('telegram/sessions');
    const client = new lib.TelegramClient(new StringSession(TG_SESSION_STRING), Number(TG_API_ID), TG_API_HASH, { connectionRetries: 5 });
    await client.connect();
    if (!(await client.checkAuthorization())) throw new Error('session is not authorised');
    await client.getDialogs({ limit: 500 });
    mt.client = client; mt.lib = lib; state.mtActive = true;
    log('INFO', 'MTProto active');
  } catch (e) { state.mtActive = false; log('ERROR', 'MTProto init failed (continuing without it):', e); }
}
async function mtProbe(chatId, msgId, isChannel) {
  const { Api } = mt.lib;
  const key = Number(chatId);
  let msgs;
  try { msgs = await mt.client.getMessages(key, { ids: [msgId] }); }
  catch (_) { await mt.client.getDialogs({ limit: 500 }).catch(() => {}); msgs = await mt.client.getMessages(key, { ids: [msgId] }); }
  const m = msgs && msgs[0];
  if (!m || m instanceof Api.MessageEmpty) return { exists: false, views: isChannel ? 0 : null };
  let views = typeof m.views === 'number' ? m.views : null;
  if (isChannel) {
    try {
      const peer = await mt.client.getInputEntity(key);
      const r = await mt.client.invoke(new Api.messages.GetMessagesViews({ peer, id: [msgId], increment: false }));
      const v = r && r.views && r.views[0] && r.views[0].views;
      if (typeof v === 'number') views = v;
    } catch (_) { /* keep m.views */ }
  }
  return { exists: true, views };
}
async function forwardProbe(chatId, msgId) {
  if (!CFG.LOG_CHAT_ID) return { exists: null, views: null };
  try {
    const fwd = await pubBot.call('forwardMessage', { chat_id: CFG.LOG_CHAT_ID, from_chat_id: chatId, message_id: msgId, disable_notification: true });
    if (fwd && fwd.message_id) await tgDelete(CFG.LOG_CHAT_ID, fwd.message_id);
    return { exists: true, views: null };
  } catch (e) {
    if (/message to forward not found|MESSAGE_ID_INVALID/i.test(e.message)) return { exists: false, views: null };
    return { exists: null, views: null };
  }
}
async function probeOnce(bc, ch) {
  const isChannel = ch.type === 'Channel';
  const user = pubUsername(ch);
  if (isChannel && user) {
    const r = await fetchEmbed(user, bc.telegramMessageId);
    if (r.status === 'deleted') return { exists: false, views: null };
    if (r.status === 'ok') return { exists: true, views: r.views };
    return { exists: null, views: null };
  }
  if (state.mtActive) {
    try { return await mtProbe(bc.chatId, bc.telegramMessageId, isChannel); }
    catch (e) { log('WARN', `MTProto probe failed for ${bc.id}:`, e); return { exists: null, views: null }; }
  }
  return forwardProbe(bc.chatId, bc.telegramMessageId);
}
/** Deletion is only reported after a second confirming probe. */
async function probePost(bc, ch) {
  let r = await probeOnce(bc, ch);
  if (r.exists === false) {
    await sleep(2500);
    const again = await probeOnce(bc, ch);
    if (again.exists !== false) r = again;
  }
  return r;
}

/* ---- Bot admin rights ----------------------------------------------------- */
async function inspectBotRights(chatId, isChannel) {
  try {
    const botId = await getBotId();
    const m = await pubBot.call('getChatMember', { chat_id: chatId, user_id: botId });
    if (m.status === 'creator') return { state: 'ok' };
    if (m.status !== 'administrator') return { state: 'lost', reason: `Bot is not an admin (status: ${m.status})` };
    const missing = [];
    if (isChannel && m.can_post_messages !== true) missing.push('Post Messages');
    if (m.can_delete_messages !== true) missing.push('Delete Messages');
    return missing.length ? { state: 'lost', reason: `Bot is missing permission: ${missing.join(', ')}` } : { state: 'ok' };
  } catch (e) {
    if (/bot was kicked|bot is not a member|chat not found|kicked from the/i.test(e.message)) return { state: 'lost', reason: 'Bot was removed from the chat' };
    return { state: 'unknown', error: e };
  }
}
async function markBotLost(chatId, channelDocId, ch, publisherId, name, reason) {
  try {
    if (channelDocId) await fs.collection('channels').doc(channelDocId).update({ botHasAdmin: false });
    if (chatId) await rtdb.ref(`channel_registry/${chatId}`).update({ botHasAdmin: false });
  } catch (e) { log('WARN', 'markBotLost write failed:', e); }
  if (!ch || ch.botHasAdmin !== false) {
    await notify(publisherId, 'Bot Admin Rights Lost ⚠️', `${reason || 'The bot is no longer an admin'} in "${name || chatId}". Re-add the bot with Post and Delete Messages permissions to keep receiving ads.`);
  }
}

/* ========================================================================== */
/* 8. WORKER B: SMART AI AUTO-PUBLISHER                                       */
/* ========================================================================== */
function ineligibleReason(ad, ch, opts) {
  const tr = normTracking(ad.tracking, ad);
  if (!(ch.publishMode === 'ai' || ch.publishMode === 'admin')) return 'Smart AI publishing is not enabled';
  if (ch.status !== 'Connected') return 'Channel is not connected';
  if (ch.botHasAdmin === false) return 'Bot is not admin';
  if (ch.receiveAds === false) return 'Receiving ads is switched off';
  if (!chatTarget(ch) || !ch.publisherId) return 'Channel record is incomplete';
  if (opts.busy.has('id:' + ch.id) || opts.busy.has('chat:' + chatTarget(ch))) return 'Already running an ad (1 active ad rule)';
  if (opts.excluded && opts.excluded.has(ch.id)) return 'Excluded after a failed attempt';
  if (isSelfSponsor(ad, ch.publisherId)) return 'Advertiser owns this channel (self-sponsorship blocked)';
  if (!platformMatches(ad.platform, ch.type)) return 'Platform mismatch';
  if (tr.mode !== 'days_only' && !viewEligible(ch)) return 'Real views cannot be verified here';
  if (ch.aiQuietHours !== false && opts.quietNow) return 'Quiet hours (12 AM - 7 AM Dhaka)';
  if (!nicheMatches(ch, ad)) return 'Niche mismatch';
  return null;
}

async function publishAdToChannel(ad, ch) {
  const target = chatTarget(ch);
  const adRef = fs.collection('ads').doc(ad.id);

  const claimed = await fs.runTransaction(async (tx) => {
    const s = await tx.get(adRef);
    if (!s.exists || s.data().status !== 'PROCESSING') return false;
    const busy = await tx.get(fs.collection('broadcast_orders').where('channelId', '==', ch.id).where('status', '==', 'Broadcasting').limit(1));
    if (!busy.empty) return false;
    tx.update(adRef, { status: 'ACTIVE', assignedPublisherId: ch.publisherId || '', assignedPublisherName: ch.publisherName || '', assignedChannelId: String(target) });
    return true;
  });
  if (!claimed) return { ok: false, reason: 'claim-lost' };

  const rollback = () => adRef.update({
    status: 'PROCESSING',
    assignedPublisherId: FV.delete(), assignedPublisherName: FV.delete(), assignedChannelId: FV.delete(),
    telegramMessageId: FV.delete(), publishedAt: FV.delete(),
  }).catch((e) => log('ERROR', `ROLLBACK FAILED for ad ${ad.id}:`, e));

  let msgId;
  try { msgId = await sendAd(target, ad); }
  catch (e) {
    log('WARN', `Post failed ad=${ad.id} chat=${target}: ${scrub(e)}`);
    await rollback();
    const lost = /not enough rights|have no rights|chat not found|bot was kicked|not a member|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED/i.test(e.message) || e.code === 403;
    if (lost) await markBotLost(String(target), ch.id, ch, ch.publisherId, ch.name, 'Bot cannot post');
    return { ok: false, reason: 'telegram', botLost: lost };
  }

  const now = Date.now();
  const tracking = normTracking(ad.tracking, ad);
  const targetViews = targetViewsOf(tracking, null);
  const estReward = tracking.mode === 'days_only' && targetViews === 0
    ? r2(tracking.days * CFG.DAYS_ONLY_MIN_PER_DAY)
    : applyPayoutCaps(r2((targetViews / 1000) * state.rate), ad);
  const bcRef = fs.collection('broadcast_orders').doc();
  const bcData = {
    adId: ad.id, adCode: ad.adCode || '', title: ad.title || '', desc: ad.desc || '', bannerUrl: ad.bannerHostedUrl || (/^https?:/i.test(ad.bannerUrl || '') ? ad.bannerUrl : ''),
    publisherId: ch.publisherId || '', publisherCode: ch.publisherCode || '', publisherName: ch.publisherName || '',
    channelId: ch.id, channelCode: ch.channelCode || '', chatId: String(target), channelName: ch.name || '',
    modeUsed: 'Smart AI', targetViews, deliveredViews: 0, estReward,
    status: 'Broadcasting', rewardCredited: false, postDeleted: false,
    telegramMessageId: msgId, tracking,
    currentCycleDay: 1, cycleViewsOffset: 0, lastRepostAt: now,
    nextRepostAt: tracking.hasDaysLimit ? now + DAY_MS : null,
    failReason: '', date: dateStr(now), timestamp: now,
  };
  let saved = false;
  for (let i = 0; i < 3 && !saved; i++) {
    try {
      const b = fs.batch();
      b.set(bcRef, bcData);
      b.update(adRef, { telegramMessageId: msgId, publishedAt: now, deliveredCount: 0 });
      b.update(fs.collection('channels').doc(ch.id), { postsCount: FV.increment(1) });
      await b.commit();
      saved = true;
    } catch (e) { log('WARN', `Order persist attempt ${i + 1} failed:`, e); await sleep(1000 * (i + 1)); }
  }
  if (!saved) { await tgDelete(target, msgId); await rollback(); return { ok: false, reason: 'persist' }; }

  if (ch.aiAutoPin === true) await tgPin(target, msgId);
  await notify(ad.userId, 'Campaign Live 🚀', `Your ad "${ad.title || ad.adCode}" is now live on ${ch.name || 'a channel'}.`, ad.id);
  await notify(ch.publisherId, 'New Ad Published', `Smart AI posted "${ad.title || ad.adCode}" to ${ch.name || 'your channel'}.`, ad.id);
  await logActivity('New Campaign Live', `${ad.title || ad.adCode} is now live on ${ch.name || 'a channel'}`, 'campaign', '#2563eb');
  log('INFO', `Published ad ${ad.adCode || ad.id} -> ${ch.name || target} (msg ${msgId})`);
  return { ok: true };
}

async function aiPublisherCycle() {
  const stats = { processingAds: 0, published: 0, skipped: 0, fraudBlocked: 0 };
  if (!state.botToken) return stats;
  const adsSnap = await fs.collection('ads').where('status', '==', 'PROCESSING').get();
  stats.processingAds = adsSnap.size;
  if (adsSnap.empty) return stats;

  const [chSnap, activeSnap] = await Promise.all([
    fs.collection('channels').where('status', '==', 'Connected').get(),
    fs.collection('broadcast_orders').where('status', '==', 'Broadcasting').get(),
  ]);
  state.activeBroadcasts = activeSnap.size;
  const busy = new Set();
  activeSnap.forEach((d) => { const b = d.data(); if (b.channelId) busy.add('id:' + b.channelId); if (b.chatId) busy.add('chat:' + b.chatId); });
  const channels = chSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const quietNow = isQuietHour();
  const ads = adsSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  const blocked = new Set();

  for (const ad of ads) {
    try {
      const excluded = new Set();
      if ((ad.retryCount || 0) > 0) {
        const prev = await fs.collection('broadcast_orders').where('adId', '==', ad.id).get();
        prev.forEach((d) => { const b = d.data(); if (b.status === 'Failed' && b.channelId) excluded.add(b.channelId); });
      }
      const candidates = channels.filter((c) => !blocked.has(c.id) && !ineligibleReason(ad, c, { busy, excluded, quietNow }));
      if (!candidates.length) { stats.skipped++; continue; }
      shuffle(candidates).sort((a, b) => (a.postsCount || 0) - (b.postsCount || 0));

      let tried = 0;
      for (const ch of candidates) {
        if (tried >= 3) break;
        const reg = (await rtdb.ref(`channel_registry/${chatTarget(ch)}`).once('value')).val();
        if (reg && reg.ownerId && !samePub(reg.ownerId, ch.publisherId)) {
          blocked.add(ch.id); stats.fraudBlocked++;
          log('WARN', `Ownership mismatch on channel ${ch.id}: registry owner ${reg.ownerId} != ${ch.publisherId}`);
          continue;
        }
        tried++;
        const res = await publishAdToChannel(ad, ch);
        if (res.ok) { busy.add('id:' + ch.id); busy.add('chat:' + chatTarget(ch)); state.activeBroadcasts++; stats.published++; break; }
        if (res.reason === 'claim-lost') break;
        if (res.botLost) blocked.add(ch.id);
      }
    } catch (e) { log('ERROR', `AI worker failed for ad ${ad.id}:`, e); }
  }
  return stats;
}

/* ========================================================================== */
/* 9. WORKER C: TRACKER / REPOST / INTEGRITY / COMPLETION                      */
/* ========================================================================== */
function makeCtx() {
  const chCache = new Map();
  const adCache = new Map();
  return {
    async getChannel(id) {
      if (!id) return null;
      if (!chCache.has(id)) { const s = await fs.collection('channels').doc(id).get(); chCache.set(id, s.exists ? { id: s.id, ...s.data() } : null); }
      return chCache.get(id);
    },
    async getAd(id) {
      if (!id) return null;
      if (!adCache.has(id)) { const s = await fs.collection('ads').doc(id).get(); adCache.set(id, s.exists ? { id: s.id, ...s.data() } : null); }
      return adCache.get(id);
    },
  };
}

/** Ownership / assignment / self-sponsorship validation, executed every cycle. */
async function validateAssignment(bc, ad, chDoc) {
  if (!ad) return { ok: false, code: 'inactive', reason: 'Campaign record no longer exists', touchAd: false };
  if (['COMPLETED', 'REJECTED', 'FAILED'].includes(ad.status)) return { ok: false, code: 'inactive', reason: `Campaign is already ${ad.status}`, touchAd: false };
  if (!bc.publisherId) return { ok: false, code: 'fraud', reason: 'Order has no publisher', touchAd: false };
  if (ad.assignedPublisherId && !samePub(ad.assignedPublisherId, bc.publisherId)) {
    return { ok: false, code: 'fraud', reason: 'Campaign is assigned to a different publisher', touchAd: false };
  }
  if (isSelfSponsor(ad, bc.publisherId)) return { ok: false, code: 'fraud', reason: 'Self-sponsorship is not allowed', touchAd: true };
  if (!chDoc) return { ok: false, code: 'fraud', reason: 'Channel record was removed during the campaign', touchAd: true };
  if (!samePub(chDoc.publisherId, bc.publisherId)) return { ok: false, code: 'fraud', reason: 'Channel ownership mismatch', touchAd: true };
  const reg = (await rtdb.ref(`channel_registry/${bc.chatId}`).once('value')).val();
  if (reg && reg.ownerId && !samePub(reg.ownerId, bc.publisherId)) return { ok: false, code: 'fraud', reason: 'Channel registry owner mismatch', touchAd: true };
  return { ok: true };
}

async function checkBotRights(bc, chDoc) {
  const key = String(bc.chatId);
  const cached = state.rightsCache.get(key);
  if (cached && Date.now() - cached.at < CFG.ADMIN_CHECK_MS) return cached.result;
  const isChannel = !chDoc || chDoc.type === 'Channel';
  const result = await inspectBotRights(key, isChannel);
  if (result.state !== 'unknown') state.rightsCache.set(key, { at: Date.now(), result });
  if (result.state === 'lost') await markBotLost(key, bc.channelId, chDoc, bc.publisherId, bc.channelName, result.reason);
  else if (result.state === 'unknown') log('WARN', `Rights check inconclusive for ${key}:`, result.error);
  return result;
}

async function failBroadcast(bc, ad, total, now, reason) {
  const bcRef = fs.collection('broadcast_orders').doc(bc.id);
  const deleted = reason.code === 'deleted';
  const failReason = deleted ? 'Post deleted early by publisher' : reason.text;
  const claimed = await claimTransition(bcRef, 'Broadcasting', {
    status: 'Failed', failReason, failCode: reason.code, failedAt: now, deliveredViews: total, rewardCredited: false,
    ...(deleted ? { postDeleted: true, deletedAt: now } : {}),
  });
  if (!claimed) return 'failed';
  log('WARN', `Order ${bc.id} (${bc.adCode}) FAILED [${reason.code}]: ${failReason}`);

  if (deleted) await notify(bc.publisherId, 'Policy Violation ⚠️', `You deleted the ad "${bc.title || bc.adCode}" before the campaign finished. No reward will be credited.`, bc.adId);
  else if (reason.code === 'rights') await notify(bc.publisherId, 'Campaign Terminated ⚠️', `${failReason}. The campaign "${bc.title || bc.adCode}" was stopped and no reward will be credited.`, bc.adId);
  else if (reason.code === 'fraud') await notify(bc.publisherId, 'Campaign Blocked 🚫', `"${bc.title || bc.adCode}" was blocked: ${failReason}. No reward will be credited.`, bc.adId);
  else await notify(bc.publisherId, 'Campaign Ended', `"${bc.title || bc.adCode}" is no longer active. No reward will be credited.`, bc.adId);
  await logActivity(reason.code === 'fraud' ? 'Security Block' : 'Campaign Interrupted', `${bc.title || bc.adCode}: ${failReason}`, 'warning', '#ef4444');

  if (reason.code === 'inactive' || reason.touchAd === false || !ad) return 'failed';

  const tr = normTracking(bc.tracking || ad.tracking, ad);
  const ratio = progressRatio(bc, tr, total, now);
  const adRef = fs.collection('ads').doc(ad.id);

  if (ratio < 0.2 && (ad.retryCount || 0) < 1) {
    const ok = await claimTransition(adRef, 'ACTIVE', {
      status: 'PROCESSING', retryCount: 1, deliveredCount: 0,
      assignedPublisherId: FV.delete(), assignedPublisherName: FV.delete(), assignedChannelId: FV.delete(),
      telegramMessageId: FV.delete(), publishedAt: FV.delete(),
    });
    if (ok) await notify(ad.userId, 'Campaign Reassigned', `Your ad "${ad.title || ad.adCode}" was interrupted and is being assigned to another publisher.`, ad.id);
    return 'failed';
  }

  const ok = await claimTransition(adRef, 'ACTIVE', { status: 'FAILED', deliveredCount: total, failedAt: now });
  if (!ok) return 'failed';
  const amount = r2(ad.amount);
  if (!ad.isFreeReferralAd && amount > 0) {
    let credited = false;
    for (let i = 0; i < 3 && !credited; i++) {
      try { await creditAdvertiserWallet(ad.userId, amount); credited = true; }
      catch (e) { log('WARN', `Refund attempt ${i + 1} failed for ${ad.id}:`, e); await sleep(1000 * (i + 1)); }
    }
    if (credited) {
      try {
        const trxCode = await genCode('TRX');
        await fs.collection('transactions').doc(`refund_${ad.id}`).set({
          userId: ad.userId, advertiserId: ad.advertiserId || '', userName: ad.userName || '',
          type: 'Ad Refund', gateway: 'Wallet Credit', amount, trxCode, referenceHash: ad.adCode || '',
          status: 'Completed', date: dateStr(now), timestamp: now,
        });
      } catch (e) { log('ERROR', `Refund ledger write failed for ${ad.id}:`, e); }
      await notify(ad.userId, 'Campaign Failed - Refunded', `Your ad "${ad.title || ad.adCode}" could not be completed. $${amount.toFixed(2)} was returned to your wallet.`, ad.id);
    } else {
      log('ERROR', `REFUND NOT CREDITED for ad ${ad.id} (${amount} USD) - manual action required`);
    }
  } else {
    await notify(ad.userId, 'Campaign Failed', `Your ad "${ad.title || ad.adCode}" could not be completed.`, ad.id);
  }
  return 'failed';
}

async function payReferral(bc, finalReward, now) {
  const pubId = bc.publisherId;
  const upline = (await rtdb.ref(`publishers_list/${pubId}/referredBy`).once('value')).val();
  if (!upline || typeof upline !== 'string' || upline === pubId) return;
  const commission = r2(finalReward * CFG.REFERRAL_RATE);
  if (commission <= 0) return;

  const bcRef = fs.collection('broadcast_orders').doc(bc.id);
  const claimed = await fs.runTransaction(async (tx) => {
    const s = await tx.get(bcRef);
    if (!s.exists || s.data().referralPaid) return false;
    tx.update(bcRef, { referralPaid: true });
    return true;
  });
  if (!claimed) return;

  await creditPublisherWallet(upline, commission, true);
  await rtdb.ref(`referrals/${upline}/${pubId}/totalEarnedCommission`).transaction((v) => r2((Number(v) || 0) + commission));
  await rtdb.ref(`referral_commissions/${upline}`).push({
    fromUserId: pubId, fromUserName: bc.publisherName || '', sourceIncome: finalReward, commissionAmount: commission, date: dateStr(now), timestamp: now,
  });
  const tot = (await rtdb.ref(`publishers/${pubId}/wallet/totalEarnings`).once('value')).val();
  await rtdb.ref(`publishers/${pubId}/referralSync`).update({ referredBy: upline, lastTotalEarnings: Number(tot) || 0 });
  await notify(upline, 'Referral Commission 🎉', `You earned ৳${commission.toFixed(2)} (10%) from ${bc.publisherName || 'your referral'}.`);
}

async function completeBroadcast(bc, ad, tr, total, now, alreadyDeleted) {
  const pubId = bc.publisherId;
  if (!pubId) { log('ERROR', `Order ${bc.id} has no publisherId, cannot complete`); return 'skipped'; }
  const reward = computeEarned(bc, tr, total, ad);
  let finalReward = 0;
  let ours = false;

  if (reward > 0) {
    const lock = await acquireRewardLock(bc.adId, bc.id, pubId);
    if (lock === 'busy') return 'busy';
    if (lock === 'conflict') {
      log('ERROR', `FRAUD: duplicate reward claim blocked for ad ${bc.adId} by order ${bc.id}`);
      await failBroadcast(bc, ad, total, now, { code: 'fraud', text: 'Duplicate reward claim blocked', touchAd: false });
      return 'failed';
    }
    const markerRef = rtdb.ref(`publishers/${pubId}/credited_broadcasts/${bc.id}`);
    const t1 = await markerRef.transaction((cur) => (cur ? undefined : { credited: true, amount: reward, timestamp: now, by: 'cloud-worker' }));
    const marker = t1.snapshot.val() || {};
    if (t1.committed) {
      try { await creditPublisherWallet(pubId, reward, false); ours = true; finalReward = reward; }
      catch (e) { await markerRef.remove().catch(() => {}); await releaseRewardLock(bc.adId, bc.id); throw e; }
    } else {
      finalReward = Number(marker.amount) || 0;
      ours = marker.by === 'cloud-worker';
    }
    await markRewardLockClaimed(bc.adId, bc.id);
  }

  if (ours && finalReward > 0) {
    try { await payReferral(bc, finalReward, now); }
    catch (e) { log('ERROR', `Referral payout failed for order ${bc.id}:`, e); }
  }

  const b = fs.batch();
  b.update(fs.collection('broadcast_orders').doc(bc.id), {
    status: 'Completed', rewardCredited: true, creditedAt: now, completedAt: now, deliveredViews: total,
    ...(finalReward > 0 ? { estReward: finalReward } : {}),
  });
  if (ad) b.update(fs.collection('ads').doc(ad.id), { status: 'COMPLETED', deliveredCount: total, completedAt: now });
  let chData = null;
  if (bc.channelId) {
    const chRef = fs.collection('channels').doc(bc.channelId);
    const chSnap = await chRef.get();
    if (chSnap.exists) {
      chData = chSnap.data();
      b.update(chRef, { viewsCount: FV.increment(total), ...(ours ? { totalEarnings: FV.increment(finalReward) } : {}) });
    }
  }
  await b.commit();
  log('INFO', `Completed order ${bc.id} (${bc.adCode}) views=${total} reward=${finalReward}`);

  try {
    if (alreadyDeleted) {
      await fs.collection('broadcast_orders').doc(bc.id).update({ postDeleted: true, deletedAt: now });
    } else if (chData && chData.autoDelete === true && !bc.postDeleted) {
      const d = await tgDelete(bc.chatId, bc.telegramMessageId);
      if (d.ok) await fs.collection('broadcast_orders').doc(bc.id).update({ postDeleted: true, deletedAt: Date.now() });
      else log('WARN', `Auto-delete failed for ${bc.id}:`, d.error);
    }
  } catch (e) { log('WARN', `Auto-delete step failed for ${bc.id}:`, e); }

  if (ad) await notify(ad.userId, 'Campaign Completed ✅', `Your ad "${ad.title || ad.adCode}" finished with ${total.toLocaleString('en-US')} views.`, ad.id);
  await notify(pubId, 'Reward Credited 💰', `৳${finalReward.toFixed(2)} was added to your balance for "${bc.title || bc.adCode}".`, bc.adId);
  await logActivity('Campaign Completed', `${bc.title || bc.adCode} delivered ${total.toLocaleString('en-US')} views`, 'check_circle', '#10b981');
  return 'completed';
}

async function repostCycle(bc, ad, ch, tr, msgViews, now) {
  const bcRef = fs.collection('broadcast_orders').doc(bc.id);
  const newOffset = (Number(bc.cycleViewsOffset) || 0) + msgViews;
  const nextDay = (Number(bc.currentCycleDay) || 1) + 1;
  // Send first, delete after: a failed send must never leave the order pointing at a deleted post.
  const newMsgId = await sendAd(bc.chatId, ad);
  try {
    await bcRef.update({ telegramMessageId: newMsgId, currentCycleDay: nextDay, cycleViewsOffset: newOffset, lastRepostAt: now, nextRepostAt: now + DAY_MS });
  } catch (e) { await tgDelete(bc.chatId, newMsgId); throw e; }
  await tgDelete(bc.chatId, bc.telegramMessageId);
  if (shouldPin(ch, bc.modeUsed)) await tgPin(bc.chatId, newMsgId);
  await fs.collection('ads').doc(ad.id).update({ telegramMessageId: newMsgId }).catch(() => {});
  await notify(bc.publisherId, 'Ad Reposted 🔁', `Day ${nextDay}/${tr.days} of "${bc.title || bc.adCode}" was reposted automatically.`, bc.adId);
  log('INFO', `Reposted order ${bc.id} day ${nextDay}/${tr.days}`);
}

async function processBroadcast(doc, ctx) {
  const bc = { id: doc.id, ...doc.data() };
  if (bc.status !== 'Broadcasting') return 'skipped';
  if (!bc.chatId || !bc.telegramMessageId) { log('WARN', `Order ${bc.id} missing chatId/telegramMessageId`); return 'skipped'; }
  const now = Date.now();
  const chDoc = await ctx.getChannel(bc.channelId);
  const ch = chDoc || { type: 'Channel', username: '', chatId: bc.chatId };
  const ad = await ctx.getAd(bc.adId);
  const tr = normTracking(bc.tracking || (ad && ad.tracking), ad || bc);
  const storedTotal = Number(bc.deliveredViews) || 0;

  // Security: ownership, assignment, self-sponsorship
  const sec = await validateAssignment(bc, ad, chDoc);
  if (!sec.ok) return failBroadcast(bc, ad, storedTotal, now, { code: sec.code, text: sec.reason, touchAd: sec.touchAd });

  // Bot admin rights (Post + Delete Messages)
  const rights = await checkBotRights(bc, chDoc);
  if (rights.state === 'lost') {
    if (isComplete(bc, tr, storedTotal, now)) return completeBroadcast(bc, ad, tr, storedTotal, now, false);
    return failBroadcast(bc, ad, storedTotal, now, { code: 'rights', text: rights.reason, touchAd: true });
  }

  // Real view fetch + early deletion check
  const probe = await probePost(bc, ch);
  const offset = Number(bc.cycleViewsOffset) || 0;
  const prevMsgViews = Math.max(0, storedTotal - offset);
  let msgViews = prevMsgViews;
  if (probe.exists !== false && typeof probe.views === 'number') msgViews = Math.max(prevMsgViews, probe.views);
  const total = offset + msgViews;

  if (probe.exists === false) {
    if (isComplete(bc, tr, total, now)) return completeBroadcast(bc, ad, tr, total, now, true);
    return failBroadcast(bc, ad, total, now, { code: 'deleted', text: 'Post deleted early by publisher', touchAd: true });
  }

  // Live view + amount sync (only when changed)
  const earned = computeEarned(bc, tr, total, ad);
  if (storedTotal !== total || r2(bc.estReward) !== earned) {
    const b = fs.batch();
    b.update(fs.collection('broadcast_orders').doc(bc.id), { deliveredViews: total, estReward: earned });
    if ((Number(ad.deliveredCount) || 0) !== total) b.update(fs.collection('ads').doc(ad.id), { deliveredCount: total });
    await b.commit();
    bc.deliveredViews = total; bc.estReward = earned; ad.deliveredCount = total;
  }

  if (isComplete(bc, tr, total, now)) return completeBroadcast(bc, ad, tr, total, now, false);

  if (tr.hasDaysLimit && (Number(bc.currentCycleDay) || 1) < tr.days && now >= nextRepostOf(bc, tr)) {
    await repostCycle(bc, ad, chDoc, tr, msgViews, now);
    return 'reposted';
  }
  return 'ok';
}

async function trackerCycle() {
  const stats = { orders: 0, ok: 0, completed: 0, failed: 0, reposted: 0, busy: 0, errors: 0 };
  if (!state.botToken) { log('WARN', 'Tracker skipped: bot token not loaded'); return stats; }
  const snap = await fs.collection('broadcast_orders').where('status', '==', 'Broadcasting').get();
  state.activeBroadcasts = snap.size;
  stats.orders = snap.size;
  const ctx = makeCtx();
  for (const doc of snap.docs) {
    try {
      const outcome = await processBroadcast(doc, ctx);
      if (stats[outcome] !== undefined) stats[outcome]++;
    } catch (e) { stats.errors++; log('ERROR', `Tracker failed for order ${doc.id}:`, e); }
    await sleep(300);
  }
  state.lastSyncAt = Date.now();
  return stats;
}

/* ========================================================================== */
/* 10. WORKER D: ONLINE CHANNEL MONITOR                                       */
/* ========================================================================== */
const monitorLastCheck = new Map();

async function findOnlinePublishers(since) {
  const online = [];
  try {
    const snap = await rtdb.ref('publishers_list').orderByChild('lastActive').startAt(since).once('value');
    snap.forEach((c) => { const v = c.val(); if (v && toMs(v.lastActive) >= since) online.push(c.key); });
  } catch (e) {
    log('WARN', 'Indexed online query failed, scanning publishers_list:', e);
    const snap = await rtdb.ref('publishers_list').once('value');
    snap.forEach((c) => { const v = c.val(); if (v && toMs(v.lastActive) >= since) online.push(c.key); });
  }
  return online;
}

async function monitorCycle() {
  const now = Date.now();
  const stats = { onlinePublishers: 0, checked: 0, restored: 0, flagged: 0, membersUpdated: 0, inconclusive: 0 };
  if (!state.botToken) return stats;
  const online = await findOnlinePublishers(now - CFG.ONLINE_WINDOW_MS);
  stats.onlinePublishers = online.length;
  if (!online.length) return stats;

  const busyIds = new Set();
  const active = await fs.collection('broadcast_orders').where('status', '==', 'Broadcasting').get();
  active.forEach((d) => { const b = d.data(); if (b.channelId) busyIds.add(b.channelId); });

  const channels = [];
  for (let i = 0; i < online.length; i += 10) {
    const snap = await fs.collection('channels').where('publisherId', 'in', online.slice(i, i + 10)).get();
    snap.forEach((d) => channels.push({ id: d.id, ...d.data() }));
  }
  const free = channels
    .filter((c) => c.status === 'Connected' && !busyIds.has(c.id) && chatTarget(c))
    .sort((a, b) => (monitorLastCheck.get(a.id) || 0) - (monitorLastCheck.get(b.id) || 0))
    .slice(0, CFG.MONITOR_MAX_CHANNELS);

  for (const ch of free) {
    try {
      const target = chatTarget(ch);
      monitorLastCheck.set(ch.id, Date.now());
      stats.checked++;
      const rights = await inspectBotRights(target, ch.type === 'Channel');
      const updates = {};
      if (rights.state === 'ok') {
        state.rightsCache.set(String(target), { at: Date.now(), result: rights });
        if (ch.botHasAdmin === false) {
          updates.botHasAdmin = true;
          await rtdb.ref(`channel_registry/${target}`).update({ botHasAdmin: true }).catch(() => {});
          await notify(ch.publisherId, 'Bot Access Restored ✅', `Bot admin rights were detected again in "${ch.name || target}". Your channel can receive ads.`);
          stats.restored++;
        }
      } else if (rights.state === 'lost') {
        if (ch.botHasAdmin !== false) { await markBotLost(String(target), ch.id, ch, ch.publisherId, ch.name, rights.reason); stats.flagged++; }
      } else { stats.inconclusive++; }

      if (rights.state !== 'lost') {
        try {
          const count = await pubBot.call('getChatMemberCount', { chat_id: target });
          if (typeof count === 'number' && count !== Number(ch.membersCount)) { updates.membersCount = count; stats.membersUpdated++; }
        } catch (_) { /* count is best-effort */ }
      }
      if (Object.keys(updates).length) await fs.collection('channels').doc(ch.id).update(updates);
    } catch (e) { log('WARN', `Monitor failed for channel ${ch.id}:`, e); }
  }
  return stats;
}

/* ========================================================================== */
/* 11. WORKER RUNNER                                                          */
/* ========================================================================== */
async function runWorker(name, fn) {
  const m = metrics[name];
  if (m.isRunning) return;
  m.isRunning = true; m.runs++; m.lastStartAt = Date.now();
  try { m.lastStats = (await fn()) || {}; m.lastError = null; }
  catch (e) { m.errors++; m.lastError = scrub(e); log('ERROR', `${name} worker cycle failed:`, e); }
  finally { m.lastEndAt = Date.now(); m.lastDurationMs = m.lastEndAt - m.lastStartAt; m.isRunning = false; }
}

/* ========================================================================== */
/* 12. CENTRAL SUPPORT & ASSISTANT BOT                                        */
/* ========================================================================== */
const support = { started: false, mode: 'off', polling: false, gen: 0, seen: new Set(), seenQueue: [], rate: new Map(), idCache: new Map() };

const supSend = (chatId, text, extra) => supBot.call('sendMessage', { chat_id: chatId, text: clip(text, 4000), parse_mode: 'HTML', disable_web_page_preview: true, ...(extra || {}) });
async function supView(cb, text, markup) {
  const chatId = cb.message.chat.id;
  try {
    await supBot.call('editMessageText', { chat_id: chatId, message_id: cb.message.message_id, text: clip(text, 4000), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup || { inline_keyboard: [] } });
  } catch (e) {
    if (/message is not modified/i.test(e.message)) return;
    await supSend(chatId, text, markup ? { reply_markup: markup } : {});
  }
}

const SUP_FAQ = [
  { key: 'pay', q: 'How do I get paid?', words: ['paid', 'payment', 'earning', 'withdraw', 'payout', 'balance', 'money'],
    a: () => `<b>Publisher earnings</b>\nRewards are credited to your Publisher wallet automatically the moment a campaign completes. The current rate is <b>৳${state.rate} per 1,000 real views</b>. Day-only campaigns on Groups or private channels are paid on the package terms. Referral commissions (10%) are credited to your upline instantly.` },
  { key: 'noads', q: 'Why am I not receiving ads?', words: ['no ads', 'not receiving', 'receive ads', 'no campaign', 'not getting'],
    a: () => '<b>Checklist</b>\n1. Channel status is <b>Connected</b>\n2. Publish mode is <b>Smart AI</b>\n3. Bot is admin with <b>Post</b> and <b>Delete Messages</b> permission\n4. <b>Receive Ads</b> is ON\n5. No other ad is currently running (1 active ad rule)\n6. Quiet hours (12 AM - 7 AM Dhaka) are not active\n7. Your niche filter matches available ads\n\nTap <b>Diagnostics</b> for a live check of your own channels.' },
  { key: 'failed', q: 'Why did my campaign fail?', words: ['failed', 'fail', 'terminated', 'stopped', 'violation'],
    a: () => '<b>Common reasons</b>\n• The post was deleted before the campaign finished\n• Bot admin rights (Post / Delete Messages) were removed\n• Ownership or assignment checks failed (for example advertising on your own channel)\n\nFailed campaigns pay no reward. Advertisers are refunded to their wallet automatically or the ad is reassigned to another publisher.' },
  { key: 'views', q: 'How are views counted?', words: ['views', 'counted', 'fake', 'real views', 'counter'],
    a: () => '<b>Real views only</b>\nPublic channels are read live from Telegram. Private channels use verified MTProto access when available. Groups have no native view counter, so Groups receive <b>day-based</b> campaigns only. We never simulate view counts.' },
  { key: 'refund', q: 'How do refunds work?', words: ['refund', 'money back', 'returned', 'refunded'],
    a: () => '<b>Advertiser refunds</b>\nIf a campaign fails and cannot be reassigned, the full amount is returned to your wallet automatically and a <b>Wallet Credit</b> entry appears in your transactions. Free referral ads carry no refund because nothing was charged.' },
  { key: 'human', q: 'How do I talk to a person?', words: ['human', 'agent', 'person', 'admin', 'support team'],
    a: () => 'Tap <b>🧑‍💼 Live Agent</b> in the menu. Your messages are passed directly to our team and replies arrive here as quoted threads.' },
];

function mainMenu(role) {
  const rows = [];
  const first = [];
  if (role.advertiser) first.push({ text: '📣 My Campaigns', callback_data: 'm:camps' });
  if (role.publisher) first.push({ text: '📡 My Channels', callback_data: 'm:chans' });
  if (first.length) rows.push(first);
  rows.push([{ text: '💰 Wallet', callback_data: 'm:wallet' }, { text: '🩺 Diagnostics', callback_data: 'm:diag' }]);
  rows.push([{ text: '🎫 New Ticket', callback_data: 'm:ticket' }, { text: '📋 My Tickets', callback_data: 'm:tickets' }]);
  rows.push([{ text: '🧑‍💼 Live Agent', callback_data: 'm:agent' }, { text: '❓ FAQ', callback_data: 'm:faq' }]);
  return { inline_keyboard: rows };
}
const backRow = [{ text: '⬅️ Menu', callback_data: 'm:home' }];

async function identifyUser(from) {
  const tgId = String(from.id);
  const cached = support.idCache.get(tgId);
  if (cached && Date.now() - cached.at < 60000) return cached.data;
  const advUid = `TG_${tgId}`;
  const pubUid = `PUB_${tgId}`;
  const [advSnap, pubSnap, listSnap] = await Promise.all([
    rtdb.ref(`users/${advUid}`).once('value'),
    rtdb.ref(`publishers/${pubUid}`).once('value'),
    rtdb.ref(`publishers_list/${pubUid}`).once('value'),
  ]);
  let advertiser = advSnap.exists();
  let publisher = pubSnap.exists() || listSnap.exists();
  if (!advertiser) advertiser = !(await fs.collection('ads').where('userId', '==', advUid).limit(1).get()).empty;
  if (!publisher) publisher = !(await fs.collection('channels').where('publisherId', '==', pubUid).limit(1).get()).empty;
  const list = listSnap.val() || {};
  const adv = advSnap.val() || {};
  const data = {
    tgId, advUid, pubUid, advertiser, publisher,
    name: list.name || adv.name || [from.first_name, from.last_name].filter(Boolean).join(' ') || 'User',
    username: list.username || from.username || '',
  };
  if (support.idCache.size > 5000) support.idCache.clear();
  support.idCache.set(tgId, { at: Date.now(), data });
  return data;
}
const roleLabel = (u) => (u.advertiser && u.publisher ? 'Advertiser + Publisher' : u.advertiser ? 'Advertiser' : 'Publisher');

async function sendUnauthorized(chatId) {
  const rows = [];
  if (CFG.SUPPORT.APP_LINK_ADVERTISER) rows.push([{ text: '📣 Advertiser App', url: CFG.SUPPORT.APP_LINK_ADVERTISER }]);
  if (CFG.SUPPORT.APP_LINK_PUBLISHER) rows.push([{ text: '📡 Publisher App', url: CFG.SUPPORT.APP_LINK_PUBLISHER }]);
  await supSend(chatId, '🔒 <b>Access restricted</b>\nThis assistant is only available to registered SR AdNet advertisers and publishers. Please sign up through one of our official apps first, then come back here.', rows.length ? { reply_markup: { inline_keyboard: rows } } : {});
}

/* ---- sessions, tickets, maps (Firestore) --------------------------------- */
const sessionRef = (tgId) => fs.collection('support_sessions').doc(String(tgId));
async function getSession(tgId) { const s = await sessionRef(tgId).get(); return s.exists ? s.data() : { mode: 'bot', step: null, ticketId: null }; }
const setSession = (tgId, patch) => sessionRef(tgId).set({ ...patch, updatedAt: Date.now() }, { merge: true });
const mapKey = (kind, chatId, msgId) => `${kind}_${chatId}_${msgId}`;
const setMap = (kind, chatId, msgId, data) => fs.collection('support_map').doc(mapKey(kind, chatId, msgId)).set({ ...data, createdAt: Date.now() });
async function getMap(kind, chatId, msgId) { const s = await fs.collection('support_map').doc(mapKey(kind, chatId, msgId)).get(); return s.exists ? s.data() : null; }
async function getTicket(code) { const s = await fs.collection('support_tickets').doc(String(code)).get(); return s.exists ? { id: s.id, ...s.data() } : null; }

function adminHeader(ticket, body) {
  return `🎫 <b>${ticket.ticketId}</b> • ${ticket.liveAgent ? '🔴 LIVE' : 'OPEN'}\n👤 ${esc(ticket.name)}${ticket.username ? ' (@' + esc(ticket.username) + ')' : ''} • <code>${ticket.tgId}</code>\n🏷 ${esc(ticket.role)}\n━━━━━━━━━━\n${body}\n\n<i>Reply to this message to answer the user.</i>`;
}
const adminButtons = (code) => ({ inline_keyboard: [[{ text: '✅ Close ticket', callback_data: `ad:close:${code}` }]] });

async function createTicket(user, msg, live) {
  if (!CFG.SUPPORT.ADMIN_GROUP_ID) return { unavailable: true };
  const open = await fs.collection('support_tickets').where('tgId', '==', user.tgId).where('status', '==', 'open').get();
  if (open.size >= CFG.SUPPORT.MAX_OPEN_TICKETS) return { limit: true };
  const code = await genCode('TKT');
  const now = Date.now();
  const text = msg && msg.text ? msg.text.trim() : (msg && msg.caption ? msg.caption.trim() : '');
  const ticket = {
    ticketId: code, tgId: user.tgId, chatId: String(msg ? msg.chat.id : user.tgId), role: roleLabel(user), name: user.name, username: user.username,
    subject: live && !text ? 'Live agent request' : clip(text.split('\n')[0] || 'Support request', 80),
    status: 'open', liveAgent: !!live, createdAt: now, updatedAt: now, date: dateStr(now),
  };
  await fs.collection('support_tickets').doc(code).set(ticket);
  const body = text ? esc(clip(text, 3000)) : (live ? '<i>User requested a live agent.</i>' : '<i>(attachment)</i>');
  const sent = await supSend(CFG.SUPPORT.ADMIN_GROUP_ID, adminHeader(ticket, body), { reply_markup: adminButtons(code) });
  await fs.collection('support_tickets').doc(code).update({ adminRootMsgId: sent.message_id });
  await setMap('a', CFG.SUPPORT.ADMIN_GROUP_ID, sent.message_id, { ticketId: code, userChatId: ticket.chatId, userMsgId: msg ? msg.message_id : null });
  if (msg && !msg.text && hasMedia(msg)) {
    const c = await supBot.call('copyMessage', { chat_id: CFG.SUPPORT.ADMIN_GROUP_ID, from_chat_id: msg.chat.id, message_id: msg.message_id, reply_parameters: { message_id: sent.message_id, allow_sending_without_reply: true } });
    await setMap('a', CFG.SUPPORT.ADMIN_GROUP_ID, c.message_id, { ticketId: code, userChatId: ticket.chatId, userMsgId: msg.message_id });
  }
  if (text) await fs.collection('support_messages').add({ ticketId: code, from: 'user', text: clip(text, 3500), ts: now });
  await setSession(user.tgId, { mode: live ? 'agent' : 'bot', step: null, ticketId: code });
  return { ticket: { ...ticket, adminRootMsgId: sent.message_id } };
}
const MEDIA_KEYS = ['photo', 'document', 'video', 'voice', 'audio', 'sticker', 'animation', 'video_note'];
const hasMedia = (msg) => MEDIA_KEYS.some((k) => msg[k]);

async function relayUserToAdmin(ticket, msg, user) {
  const adminChat = CFG.SUPPORT.ADMIN_GROUP_ID;
  let replyTo = ticket.adminRootMsgId;
  if (msg.reply_to_message) {
    const m = await getMap('u', msg.chat.id, msg.reply_to_message.message_id);
    if (m && m.ticketId === ticket.ticketId && m.adminMsgId) replyTo = m.adminMsgId;
  }
  const label = `💬 <b>${ticket.ticketId}</b> — ${esc(user.name)}${ticket.liveAgent ? ' 🔴 LIVE' : ''}`;
  const reply = replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {};
  let sentId;
  if (msg.text) {
    const s = await supSend(adminChat, `${label}\n\n${esc(clip(msg.text, 3500))}`, reply);
    sentId = s.message_id;
  } else if (hasMedia(msg)) {
    const h = await supSend(adminChat, `${label}\n📎 Attachment`, reply);
    await setMap('a', adminChat, h.message_id, { ticketId: ticket.ticketId, userChatId: String(msg.chat.id), userMsgId: msg.message_id });
    const c = await supBot.call('copyMessage', { chat_id: adminChat, from_chat_id: msg.chat.id, message_id: msg.message_id, reply_parameters: { message_id: h.message_id, allow_sending_without_reply: true } });
    sentId = c.message_id;
  } else return false;
  await setMap('a', adminChat, sentId, { ticketId: ticket.ticketId, userChatId: String(msg.chat.id), userMsgId: msg.message_id });
  await fs.collection('support_tickets').doc(ticket.ticketId).update({ updatedAt: Date.now() });
  if (msg.text) await fs.collection('support_messages').add({ ticketId: ticket.ticketId, from: 'user', text: clip(msg.text, 3500), ts: Date.now() });
  return true;
}

async function closeTicket(code, by) {
  const ticket = await getTicket(code);
  if (!ticket) return { ok: false, reason: 'Ticket not found' };
  if (ticket.status === 'closed') return { ok: false, reason: 'Ticket is already closed' };
  await fs.collection('support_tickets').doc(code).update({ status: 'closed', closedAt: Date.now(), closedBy: by, liveAgent: false });
  const sess = await getSession(ticket.tgId);
  if (sess.ticketId === code) await setSession(ticket.tgId, { mode: 'bot', step: null, ticketId: null });
  if (by !== 'user') await supSend(ticket.chatId, `✅ Ticket <b>${code}</b> was closed by our team. Need anything else? Open a new ticket anytime.`, { reply_markup: { inline_keyboard: [backRow] } }).catch(() => {});
  return { ok: true, ticket };
}

/* ---- diagnostics for the user -------------------------------------------- */
async function buildDiagnostics(user) {
  const lines = ['🩺 <b>Live diagnostics</b>'];
  const quietNow = isQuietHour();
  if (user.publisher) {
    const snap = await fs.collection('channels').where('publisherId', '==', user.pubUid).get();
    const active = await fs.collection('broadcast_orders').where('publisherId', '==', user.pubUid).where('status', '==', 'Broadcasting').get();
    const busy = new Set(); active.forEach((d) => { const b = d.data(); if (b.channelId) busy.add(b.channelId); });
    const processing = (await fs.collection('ads').where('status', '==', 'PROCESSING').get()).size;
    lines.push(`\n<b>📡 Your channels</b> (${snap.size}) • ${processing} ad(s) waiting platform-wide`);
    if (snap.empty) lines.push('No channels connected yet.');
    snap.forEach((d) => {
      const c = d.data();
      const issues = [];
      if (c.status !== 'Connected') issues.push(`Status is ${c.status || 'unknown'}`);
      if (c.botHasAdmin === false) issues.push('Bot is not admin (re-add with Post + Delete Messages)');
      if (c.receiveAds === false) issues.push('Receive Ads is OFF');
      if (!(c.publishMode === 'ai' || c.publishMode === 'admin')) issues.push('Publish mode is Self (Smart AI is off)');
      else if (c.aiQuietHours !== false && quietNow) issues.push('Quiet hours active until 7 AM Dhaka');
      const note = busy.has(d.id) ? ' • 📢 running an ad now' : '';
      lines.push(`• <b>${esc(c.name || d.id)}</b> (${esc(c.type || '?')})${note}\n   ${issues.length ? '⚠️ ' + issues.map(esc).join('; ') : '✅ Healthy'}`);
    });
  }
  if (user.advertiser) {
    const snap = await fs.collection('ads').where('userId', '==', user.advUid).get();
    const ads = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 6);
    lines.push(`\n<b>📣 Your recent campaigns</b> (${snap.size} total)`);
    if (!ads.length) lines.push('No campaigns yet.');
    const waiting = ads.filter((a) => a.status === 'PROCESSING');
    let channels = []; const busy = new Set();
    if (waiting.length) {
      const [chSnap, actSnap] = await Promise.all([fs.collection('channels').where('status', '==', 'Connected').get(), fs.collection('broadcast_orders').where('status', '==', 'Broadcasting').get()]);
      channels = chSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      actSnap.forEach((d) => { const b = d.data(); if (b.channelId) busy.add('id:' + b.channelId); if (b.chatId) busy.add('chat:' + b.chatId); });
    }
    for (const a of ads) {
      let extra = '';
      if (a.status === 'PROCESSING') {
        const counts = new Map(); let eligible = 0;
        for (const c of channels) { const r = ineligibleReason(a, c, { busy, excluded: null, quietNow }); if (!r) eligible++; else counts.set(r, (counts.get(r) || 0) + 1); }
        if (eligible > 0) extra = `\n   ⏳ ${eligible} channel(s) can take this ad; publishing runs every minute`;
        else {
          const top = [...counts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 2).map(([r, n]) => `${r} (${n})`);
          extra = `\n   ⏳ No eligible channel right now${top.length ? ': ' + top.map(esc).join(', ') : ''}`;
        }
      } else if (a.status === 'FAILED') extra = '\n   ↩️ Failed campaigns are refunded to your wallet automatically';
      lines.push(`• <b>${esc(a.adCode || a.id)}</b> ${esc(clip(a.title || '', 30))} — ${esc(a.status)} • ${Number(a.deliveredCount) || 0} views${extra}`);
    }
  }
  return lines.join('\n');
}

/* ---- callbacks ------------------------------------------------------------ */
async function onSupportCallback(cb) {
  const data = String(cb.data || '');
  const chatId = cb.message && cb.message.chat && cb.message.chat.id;
  if (!chatId) return;
  const ackCb = (text) => supBot.direct('answerCallbackQuery', { callback_query_id: cb.id, ...(text ? { text: clip(text, 190), show_alert: false } : {}) }, 10000).catch(() => {});

  // Admin group actions
  if (data.startsWith('ad:')) {
    if (String(chatId) !== CFG.SUPPORT.ADMIN_GROUP_ID) { await ackCb('Not allowed'); return; }
    const [, action, code] = data.split(':');
    if (action === 'close') {
      const r = await closeTicket(code, 'admin');
      await ackCb(r.ok ? 'Ticket closed' : r.reason);
      if (r.ok) await supBot.call('editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: `✅ ${code} closed`, callback_data: 'noop' }]] } }).catch(() => {});
    } else await ackCb();
    return;
  }
  if (cb.message.chat.type !== 'private') { await ackCb(); return; }
  if (data === 'noop') { await ackCb(); return; }

  const user = await identifyUser(cb.from);
  if (!user.advertiser && !user.publisher) { await ackCb('Access restricted'); await sendUnauthorized(chatId); return; }
  await ackCb();
  const menu = mainMenu(user);

  if (data === 'm:home') {
    return supView(cb, `👋 <b>SR AdNet Support</b>\nSigned in as <b>${esc(user.name)}</b> • ${roleLabel(user)}\nChoose an option:`, menu);
  }
  if (data === 'm:camps') {
    if (!user.advertiser) return supView(cb, 'You do not have an Advertiser account.', { inline_keyboard: [backRow] });
    const snap = await fs.collection('ads').where('userId', '==', user.advUid).get();
    const ads = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 8);
    const body = ads.length ? ads.map((a) => `• <b>${esc(a.adCode || a.id)}</b> ${esc(clip(a.title || '', 32))}\n   ${esc(a.status)} • ${Number(a.deliveredCount) || 0} views`).join('\n') : 'No campaigns yet.';
    return supView(cb, `📣 <b>My Campaigns</b>\n\n${body}`, { inline_keyboard: [backRow] });
  }
  if (data === 'm:chans') {
    if (!user.publisher) return supView(cb, 'You do not have a Publisher account.', { inline_keyboard: [backRow] });
    const snap = await fs.collection('channels').where('publisherId', '==', user.pubUid).get();
    const body = snap.empty ? 'No channels connected yet.' : snap.docs.map((d) => { const c = d.data(); return `• <b>${esc(c.name || d.id)}</b> (${esc(c.type || '?')})\n   Bot admin ${c.botHasAdmin === false ? '❌' : '✅'} • Ads ${c.receiveAds === false ? 'OFF' : 'ON'} • ${c.publishMode === 'self' ? 'Self' : 'Smart AI'} • ${Number(c.membersCount) || 0} members`; }).join('\n');
    return supView(cb, `📡 <b>My Channels</b>\n\n${body}`, { inline_keyboard: [backRow] });
  }
  if (data === 'm:wallet') {
    const parts = ['💰 <b>Wallet</b>\n'];
    if (user.advertiser) { const w = (await rtdb.ref(`users/${user.advUid}/wallet`).once('value')).val() || {}; parts.push(`Advertiser balance: <b>$${r2(w.balance).toFixed(2)}</b>`); }
    if (user.publisher) {
      const w = (await rtdb.ref(`publishers/${user.pubUid}/wallet`).once('value')).val() || {};
      parts.push(`Publisher balance: <b>৳${r2(w.balance).toFixed(2)}</b>\nTotal earned: ৳${r2(w.totalEarnings).toFixed(2)} • Referral: ৳${r2(w.referralEarnings).toFixed(2)} • Pending: ৳${r2(w.pendingEarnings).toFixed(2)}`);
    }
    return supView(cb, parts.join('\n'), { inline_keyboard: [backRow] });
  }
  if (data === 'm:diag') {
    await supView(cb, '🩺 Running diagnostics…', null);
    return supView(cb, await buildDiagnostics(user), { inline_keyboard: [backRow] });
  }
  if (data === 'm:faq') {
    const rows = SUP_FAQ.map((f) => [{ text: f.q, callback_data: `faq:${f.key}` }]);
    rows.push(backRow);
    return supView(cb, '❓ <b>Frequently asked questions</b>', { inline_keyboard: rows });
  }
  if (data.startsWith('faq:')) {
    const f = SUP_FAQ.find((x) => x.key === data.slice(4));
    if (!f) return undefined;
    return supView(cb, `${f.a()}`, { inline_keyboard: [[{ text: '⬅️ FAQ', callback_data: 'm:faq' }, { text: '🎫 Still need help', callback_data: 'm:ticket' }]] });
  }
  if (data === 'm:ticket') {
    await setSession(user.tgId, { step: 'ticket_compose' });
    return supView(cb, '🎫 <b>New ticket</b>\nDescribe your issue in one message (text, screenshot or file). Our team will reply here.', { inline_keyboard: [[{ text: '✖️ Cancel', callback_data: 'm:cancel' }]] });
  }
  if (data === 'm:cancel') {
    await setSession(user.tgId, { step: null });
    return supView(cb, 'Cancelled. Choose an option:', menu);
  }
  if (data === 'm:tickets') {
    const snap = await fs.collection('support_tickets').where('tgId', '==', user.tgId).get();
    const list = snap.docs.map((d) => d.data()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 8);
    const rows = list.filter((t) => t.status === 'open').map((t) => [{ text: `✖️ Close ${t.ticketId}`, callback_data: `tk:close:${t.ticketId}` }]);
    rows.push(backRow);
    const body = list.length ? list.map((t) => `• <b>${t.ticketId}</b> — ${t.status === 'open' ? '🟢 open' : '⚪ closed'}${t.liveAgent ? ' 🔴 live' : ''}\n   ${esc(clip(t.subject || '', 50))}`).join('\n') : 'You have no tickets yet.';
    return supView(cb, `📋 <b>My Tickets</b>\n\n${body}`, { inline_keyboard: rows });
  }
  if (data.startsWith('tk:close:')) {
    const code = data.slice(9);
    const t = await getTicket(code);
    if (!t || t.tgId !== user.tgId) return supView(cb, 'Ticket not found.', { inline_keyboard: [backRow] });
    const r = await closeTicket(code, 'user');
    if (r.ok && CFG.SUPPORT.ADMIN_GROUP_ID) await supSend(CFG.SUPPORT.ADMIN_GROUP_ID, `ℹ️ <b>${code}</b> was closed by the user.`, t.adminRootMsgId ? { reply_parameters: { message_id: t.adminRootMsgId, allow_sending_without_reply: true } } : {}).catch(() => {});
    return supView(cb, r.ok ? `✅ Ticket <b>${code}</b> closed.` : esc(r.reason), { inline_keyboard: [backRow] });
  }
  if (data === 'm:agent') {
    const sess = await getSession(user.tgId);
    let ticket = sess.ticketId ? await getTicket(sess.ticketId) : null;
    if (ticket && ticket.status !== 'open') ticket = null;
    if (ticket) {
      await fs.collection('support_tickets').doc(ticket.ticketId).update({ liveAgent: true, updatedAt: Date.now() });
      await setSession(user.tgId, { mode: 'agent', step: null, ticketId: ticket.ticketId });
      if (CFG.SUPPORT.ADMIN_GROUP_ID) await supSend(CFG.SUPPORT.ADMIN_GROUP_ID, `🔴 <b>LIVE handoff</b> requested on <b>${ticket.ticketId}</b> by ${esc(user.name)}.`, ticket.adminRootMsgId ? { reply_parameters: { message_id: ticket.adminRootMsgId, allow_sending_without_reply: true } } : {}).catch(() => {});
    } else {
      const r = await createTicket(user, { chat: { id: cb.message.chat.id }, message_id: null }, true);
      if (r.unavailable) return supView(cb, 'Live support is temporarily unavailable. Please try again later.', { inline_keyboard: [backRow] });
      if (r.limit) return supView(cb, `You already have ${CFG.SUPPORT.MAX_OPEN_TICKETS} open tickets. Close one first from <b>My Tickets</b>.`, { inline_keyboard: [backRow] });
      ticket = r.ticket;
    }
    return supView(cb, `🧑‍💼 <b>Live agent connected</b> (${ticket.ticketId})\nEverything you type now goes straight to our team. Replies appear here as quoted messages.`, { inline_keyboard: [[{ text: '🔚 End live chat', callback_data: 'ag:end' }]] });
  }
  if (data === 'ag:end') {
    const sess = await getSession(user.tgId);
    if (sess.ticketId) await fs.collection('support_tickets').doc(sess.ticketId).update({ liveAgent: false, updatedAt: Date.now() }).catch(() => {});
    await setSession(user.tgId, { mode: 'bot' });
    return supView(cb, 'Live chat ended. Your ticket stays open for follow-ups.', menu);
  }
  return undefined;
}

/* ---- messages ------------------------------------------------------------- */
function supportRateOk(tgId) {
  const now = Date.now();
  const arr = (support.rate.get(tgId) || []).filter((t) => now - t < 60000);
  arr.push(now);
  support.rate.set(tgId, arr);
  if (support.rate.size > 5000) support.rate.clear();
  return arr.length <= CFG.SUPPORT.MAX_MSG_PER_MIN;
}
function matchFaq(text) {
  const t = String(text || '').toLowerCase();
  if (t.length < 3) return null;
  return SUP_FAQ.find((f) => f.words.some((w) => t.includes(w))) || null;
}

async function onUserMessage(msg) {
  const chatId = msg.chat.id;
  if (!msg.from || msg.from.is_bot) return;
  if (!supportRateOk(String(msg.from.id))) {
    if (support.rate.get(String(msg.from.id)).length === CFG.SUPPORT.MAX_MSG_PER_MIN + 1) await supSend(chatId, '⏳ You are sending messages too quickly. Please wait a minute.');
    return;
  }
  const user = await identifyUser(msg.from);
  if (!user.advertiser && !user.publisher) return sendUnauthorized(chatId);
  const text = (msg.text || '').trim();
  const menu = mainMenu(user);

  if (/^\/(start|menu|help)(@\w+)?$/i.test(text)) {
    await setSession(user.tgId, { step: null });
    return supSend(chatId, `👋 <b>SR AdNet Support</b>\nSigned in as <b>${esc(user.name)}</b> • ${roleLabel(user)}\nChoose an option:`, { reply_markup: menu });
  }
  const sess = await getSession(user.tgId);

  if (sess.step === 'ticket_compose') {
    if (!text && !hasMedia(msg)) return supSend(chatId, 'Please send text, a screenshot or a file describing the issue.');
    const r = await createTicket(user, msg, false);
    if (r.unavailable) return supSend(chatId, 'Support desk is temporarily unavailable. Please try again later.', { reply_markup: menu });
    if (r.limit) { await setSession(user.tgId, { step: null }); return supSend(chatId, `You already have ${CFG.SUPPORT.MAX_OPEN_TICKETS} open tickets. Close one from <b>My Tickets</b> first.`, { reply_markup: menu }); }
    return supSend(chatId, `✅ Ticket <b>${r.ticket.ticketId}</b> created. Our team will reply here. You can keep sending messages and they will be added to the ticket.`, { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }, reply_markup: { inline_keyboard: [backRow] } });
  }

  if (sess.ticketId) {
    const ticket = await getTicket(sess.ticketId);
    if (ticket && ticket.status === 'open') {
      const ok = await relayUserToAdmin(ticket, msg, user);
      if (!ok) return supSend(chatId, 'This message type is not supported. Please send text, photos, documents or voice.');
      return supBot.direct('setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👀' }] }, 8000).catch(() => {});
    }
    await setSession(user.tgId, { mode: 'bot', step: null, ticketId: null });
  }

  const faq = matchFaq(text);
  if (faq) return supSend(chatId, faq.a(), { reply_markup: { inline_keyboard: [[{ text: '🩺 Run diagnostics', callback_data: 'm:diag' }, { text: '🎫 Open ticket', callback_data: 'm:ticket' }], backRow] } });
  return supSend(chatId, 'I can help with campaigns, channels, wallet and support. Pick an option below, or open a ticket to reach our team.', { reply_markup: menu });
}

async function adminListTickets(chatId) {
  const snap = await fs.collection('support_tickets').where('status', '==', 'open').get();
  const list = snap.docs.map((d) => d.data()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 15);
  const body = list.length ? list.map((t) => `• <b>${t.ticketId}</b>${t.liveAgent ? ' 🔴' : ''} — ${esc(t.name)} (${esc(t.role)})\n   ${esc(clip(t.subject || '', 60))}`).join('\n') : 'No open tickets 🎉';
  return supSend(chatId, `🎫 <b>Open tickets</b> (${snap.size})\n\n${body}`);
}

async function onAdminMessage(msg) {
  const chatId = msg.chat.id;
  if (!msg.from || msg.from.is_bot) return;
  const text = (msg.text || '').trim();
  if (/^\/tickets(@\w+)?$/i.test(text)) return adminListTickets(chatId);

  let target = null;
  if (msg.reply_to_message) target = await getMap('a', chatId, msg.reply_to_message.message_id);

  if (/^\/close(@\w+)?(\s|$)/i.test(text)) {
    const arg = text.split(/\s+/)[1];
    const code = arg || (target && target.ticketId);
    if (!code) return supSend(chatId, 'Usage: reply to a ticket message with /close, or send /close TKT-XXXXXX');
    const r = await closeTicket(code.toUpperCase(), 'admin');
    return supSend(chatId, r.ok ? `✅ ${code.toUpperCase()} closed.` : `⚠️ ${esc(r.reason)}`);
  }
  if (!target) return undefined;
  const ticket = await getTicket(target.ticketId);
  if (!ticket) return undefined;
  if (ticket.status === 'closed') return supSend(chatId, `⚠️ ${ticket.ticketId} is closed. The user was not messaged.`, { reply_parameters: { message_id: msg.message_id } });
  if (/^\/end(@\w+)?$/i.test(text)) {
    await fs.collection('support_tickets').doc(ticket.ticketId).update({ liveAgent: false });
    await setSession(ticket.tgId, { mode: 'bot' });
    await supSend(ticket.chatId, '🔚 The agent ended the live chat. Your ticket stays open for follow-ups.', { reply_markup: { inline_keyboard: [backRow] } });
    return supSend(chatId, `🔚 Live chat ended for ${ticket.ticketId}.`);
  }
  const quote = target.userMsgId ? { reply_parameters: { message_id: target.userMsgId, allow_sending_without_reply: true } } : {};
  let sent;
  if (msg.text) {
    sent = await supSend(ticket.chatId, `👨‍💼 <b>Support</b> • ${ticket.ticketId}\n\n${esc(clip(msg.text, 3500))}`, quote);
    await fs.collection('support_messages').add({ ticketId: ticket.ticketId, from: 'admin', text: clip(msg.text, 3500), ts: Date.now() });
  } else if (hasMedia(msg)) {
    sent = await supBot.call('copyMessage', { chat_id: ticket.chatId, from_chat_id: chatId, message_id: msg.message_id, ...quote });
  } else return undefined;
  await setMap('u', ticket.chatId, sent.message_id, { ticketId: ticket.ticketId, adminMsgId: msg.message_id });
  await fs.collection('support_tickets').doc(ticket.ticketId).update({ updatedAt: Date.now() });
  return supBot.direct('setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👍' }] }, 8000).catch(() => {});
}

async function dispatchSupportUpdate(update) {
  if (!update || typeof update.update_id !== 'number') return;
  if (support.seen.has(update.update_id)) return;
  support.seen.add(update.update_id); support.seenQueue.push(update.update_id);
  if (support.seenQueue.length > 2000) support.seen.delete(support.seenQueue.shift());
  supportMetrics.updates++; supportMetrics.lastUpdateAt = Date.now();
  try {
    if (update.callback_query) await onSupportCallback(update.callback_query);
    else if (update.message && update.message.chat) {
      const type = update.message.chat.type;
      if (type === 'private') await onUserMessage(update.message);
      else if (String(update.message.chat.id) === CFG.SUPPORT.ADMIN_GROUP_ID) await onAdminMessage(update.message);
    }
  } catch (e) {
    supportMetrics.errors++; supportMetrics.lastError = scrub(e);
    log('ERROR', 'Support update failed:', e);
  }
}

async function supportPollLoop(gen) {
  let offset = 0;
  while (support.polling && support.gen === gen) {
    try {
      const updates = await supBot.direct('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 40000);
      for (const u of updates) { offset = u.update_id + 1; await dispatchSupportUpdate(u); }
    } catch (e) {
      if (support.gen !== gen) return;
      log('WARN', 'Support polling error:', e);
      await sleep(e.code === 409 ? 10000 : 3000);
    }
  }
}

async function stopSupportBot() { support.polling = false; support.gen++; support.started = false; support.mode = 'off'; }

async function startSupportBot() {
  await stopSupportBot();
  if (!state.supportToken || CFG.SUPPORT.MODE === 'off') return;
  try {
    const me = await supBot.direct('getMe', {}, 15000);
    state.supportBotId = me.id; state.supportUsername = me.username || '';
  } catch (e) { support.mode = 'error'; log('ERROR', 'Support bot getMe failed:', e); return; }

  const wantWebhook = CFG.SUPPORT.MODE === 'webhook' || (CFG.SUPPORT.MODE === 'auto' && !!CFG.SUPPORT.PUBLIC_URL);
  try {
    if (wantWebhook) {
      if (!CFG.SUPPORT.PUBLIC_URL) throw new Error('SUPPORT_MODE=webhook needs SUPPORT_WEBHOOK_URL or RENDER_EXTERNAL_URL');
      const url = `${CFG.SUPPORT.PUBLIC_URL.replace(/\/+$/, '')}/webhook/support`;
      await supBot.direct('setWebhook', { url, secret_token: supportSecret(), allowed_updates: ['message', 'callback_query'], max_connections: 20 }, 20000);
      support.mode = 'webhook';
    } else {
      await supBot.direct('deleteWebhook', { drop_pending_updates: false }, 15000);
      support.mode = 'polling'; support.polling = true;
      supportPollLoop(support.gen).catch((e) => log('ERROR', 'Support poll loop crashed:', e));
    }
    support.started = true;
    log('INFO', `Support bot @${state.supportUsername} running in ${support.mode} mode`);
    if (!CFG.SUPPORT.ADMIN_GROUP_ID) log('WARN', 'SUPPORT_ADMIN_GROUP_ID is not set: tickets and live agent handoff are disabled');
  } catch (e) { support.mode = 'error'; log('ERROR', 'Support bot start failed:', e); }
}

/* ========================================================================== */
/* 13. EXPRESS: /health, /check-api, /webhook/support                         */
/* ========================================================================== */
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
  next();
});

const workerSummary = () => Object.fromEntries(Object.entries(metrics).map(([k, m]) => [k, {
  running: m.isRunning, runs: m.runs, errors: m.errors, intervalMs: m.intervalMs,
  lastStartAt: m.lastStartAt ? new Date(m.lastStartAt).toISOString() : null,
  lastEndAt: m.lastEndAt ? new Date(m.lastEndAt).toISOString() : null,
  lastDurationMs: m.lastDurationMs, lastError: m.lastError, lastStats: m.lastStats,
}]));

app.get(['/', '/health'], (req, res) => {
  res.status(200).json({
    ok: true,
    uptime: Math.round(process.uptime()),
    activeBroadcasts: state.activeBroadcasts,
    botTokenLoaded: !!state.botToken,
    supportBotLoaded: !!state.supportToken,
    supportMode: support.mode,
    mtprotoActive: state.mtActive,
    lastSyncAt: state.lastSyncAt ? new Date(state.lastSyncAt).toISOString() : null,
  });
});

const checkHits = new Map();
async function collectDiagnostics() {
  const out = { ok: true, time: new Date().toISOString(), instance: CFG.INSTANCE_ID, uptimeSec: Math.round(process.uptime()), node: process.version, checks: {}, workers: workerSummary(), support: {}, problems: [] };
  const problem = (severity, code, message) => out.problems.push({ severity, code, message });
  const timed = async (name, fn) => {
    const t0 = Date.now();
    try { const detail = await withTimeout(fn(), 8000, name); out.checks[name] = { ok: true, latencyMs: Date.now() - t0, ...(detail || {}) }; }
    catch (e) { out.checks[name] = { ok: false, latencyMs: Date.now() - t0, error: scrub(e) }; problem('critical', `${name}_failed`, scrub(e)); }
  };
  await timed('firestore', async () => { await fs.collection('ads').limit(1).get(); });
  await timed('rtdb', async () => { await rtdb.ref('platform_settings/publisherRatePer1K').once('value'); return { ratePer1K: state.rate }; });

  if (state.botToken) await timed('publisherBot', async () => { const me = await pubBot.direct('getMe', {}, 8000); return { username: me.username, id: me.id }; });
  else { out.checks.publisherBot = { ok: false, error: 'token not loaded' }; problem('critical', 'publisher_token_missing', 'Publisher bot token is not loaded'); }

  if (state.supportToken) {
    await timed('supportBot', async () => {
      const me = await supBot.direct('getMe', {}, 8000);
      const wh = await supBot.direct('getWebhookInfo', {}, 8000);
      out.support = { mode: support.mode, username: me.username, webhookUrlSet: !!wh.url, pendingUpdates: wh.pending_update_count || 0, lastWebhookError: wh.last_error_message || null, adminGroupConfigured: !!CFG.SUPPORT.ADMIN_GROUP_ID, ...supportMetrics };
      if (support.mode === 'webhook' && !wh.url) problem('critical', 'support_webhook_missing', 'Support bot is in webhook mode but no webhook is registered');
      if (wh.last_error_message) problem('warning', 'support_webhook_error', clip(wh.last_error_message, 200));
      if ((wh.pending_update_count || 0) > 50) problem('warning', 'support_backlog', `${wh.pending_update_count} updates pending`);
      return { username: me.username };
    });
    if (!CFG.SUPPORT.ADMIN_GROUP_ID) problem('warning', 'support_admin_group_missing', 'SUPPORT_ADMIN_GROUP_ID not set: tickets/live agent disabled');
    if (support.mode === 'error') problem('critical', 'support_start_failed', 'Support bot failed to start');
  } else { out.checks.supportBot = { ok: false, error: 'token not loaded' }; problem('warning', 'support_token_missing', 'Support bot token is not loaded'); }

  out.checks.mtproto = { configured: !!(process.env.TG_API_ID && process.env.TG_API_HASH && process.env.TG_SESSION_STRING), active: state.mtActive };
  if (out.checks.mtproto.configured && !state.mtActive) problem('warning', 'mtproto_inactive', 'MTProto is configured but not connected');
  if (!CFG.LOG_CHAT_ID && !state.mtActive) problem('info', 'no_integrity_probe', 'No LOG_CHAT_ID or MTProto: Groups/private channels cannot be integrity-checked');
  if (CFG.GITHUB.TOKEN && !CFG.GITHUB.REPO) problem('warning', 'github_repo_missing', 'GITHUB_TOKEN set without GITHUB_REPO: base64 banners will be uploaded directly');
  if (!(state.usdToBdt > 0)) problem('info', 'no_escrow_cap', 'USD_TO_BDT / platform_settings/usdToBdt not set: escrow payout cap is disabled');

  const now = Date.now();
  for (const [name, m] of Object.entries(metrics)) {
    if (out.uptimeSec * 1000 > m.intervalMs * 3 && (!m.lastEndAt || now - m.lastEndAt > m.intervalMs * 4)) problem('critical', `${name}_stalled`, `${name} worker has not finished a cycle in ${Math.round((now - (m.lastEndAt || state.startedAt)) / 1000)}s`);
    if (m.lastError) problem('warning', `${name}_last_error`, clip(m.lastError, 200));
  }
  try {
    const stuck = await withTimeout(fs.collection('ads').where('status', '==', 'PROCESSING').limit(100).get(), 8000, 'stuck-ads');
    const old = stuck.docs.filter((d) => now - (Number(d.data().timestamp) || now) > 30 * 60 * 1000).length;
    out.checks.processingAds = { total: stuck.size, olderThan30min: old };
    if (old > 0) problem('warning', 'ads_waiting', `${old} ad(s) have been PROCESSING for over 30 minutes (check eligible channels, quiet hours, niche)`);
  } catch (e) { problem('warning', 'ads_scan_failed', scrub(e)); }

  out.ok = !out.problems.some((p) => p.severity === 'critical');
  return out;
}
app.get('/check-api', async (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const hits = (checkHits.get(ip) || []).filter((t) => now - t < 60000);
  hits.push(now); checkHits.set(ip, hits);
  if (checkHits.size > 2000) checkHits.clear();
  if (hits.length > 10) return res.status(429).json({ ok: false, error: 'rate limited' });
  if (CFG.CHECK_API_KEY) {
    const given = String(req.get('x-api-key') || req.query.key || '');
    if (!safeEqual(given, CFG.CHECK_API_KEY)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  try {
    const d = await collectDiagnostics();
    res.status(d.ok ? 200 : 503).json(d);
  } catch (e) { res.status(500).json({ ok: false, error: scrub(e) }); }
});

app.post('/webhook/support', express.json({ limit: '1mb' }), (req, res) => {
  if (support.mode !== 'webhook') return res.sendStatus(404);
  const got = String(req.get('x-telegram-bot-api-secret-token') || '');
  if (!safeEqual(got, supportSecret())) return res.sendStatus(401);
  res.sendStatus(200);
  dispatchSupportUpdate(req.body).catch((e) => log('ERROR', 'Webhook dispatch failed:', e));
});
app.use((req, res) => res.sendStatus(404));

const server = app.listen(CFG.PORT, '0.0.0.0', () => log('INFO', `HTTP server listening on :${CFG.PORT}`));

/* ========================================================================== */
/* 14. BOOT & SHUTDOWN                                                        */
/* ========================================================================== */
(async () => {
  await initMtproto();
  metrics.ai.timer = setInterval(() => runWorker('ai', aiPublisherCycle), CFG.AI_INTERVAL_MS);
  metrics.tracker.timer = setInterval(() => runWorker('tracker', trackerCycle), CFG.TRACK_INTERVAL_MS);
  metrics.monitor.timer = setInterval(() => runWorker('monitor', monitorCycle), CFG.MONITOR_INTERVAL_MS);
  setTimeout(() => runWorker('ai', aiPublisherCycle), 8000);
  setTimeout(() => runWorker('tracker', trackerCycle), 15000);
  setTimeout(() => runWorker('monitor', monitorCycle), 25000);
  log('INFO', `Workers scheduled (AI 60s, Tracker 90s, Monitor 120s) instance=${CFG.INSTANCE_ID}`);
})();

async function shutdown(sig) {
  log('INFO', `${sig} received, shutting down`);
  Object.values(metrics).forEach((m) => clearInterval(m.timer));
  support.polling = false; support.gen++;
  const force = setTimeout(() => process.exit(0), 10000);
  try { if (mt.client) await mt.client.disconnect(); } catch (_) { /* ignore */ }
  server.close(() => { clearTimeout(force); process.exit(0); });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log('ERROR', 'unhandledRejection:', e));
process.on('uncaughtException', (e) => log('ERROR', 'uncaughtException:', e));
