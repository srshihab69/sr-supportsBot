'use strict';
require('dotenv').config();
process.env.NTBA_FIX_319 = process.env.NTBA_FIX_319 || '1';
process.env.NTBA_FIX_350 = process.env.NTBA_FIX_350 || '1';

const crypto = require('crypto');
const https = require('https');
const path = require('path');
const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const admin = require('firebase-admin');

const VERSION = '1.0.0';
const BOOT_TIME = Date.now();
const DIVIDER = '\n━━━━━━━━━━━━━━━━━━━━━━━━\n';

const envStr = (k, d = '') => { const v = process.env[k]; return v === undefined || v === '' ? d : String(v).trim(); };
const envInt = (k, d = null) => { const n = parseInt(envStr(k), 10); return Number.isFinite(n) ? n : d; };
const envNum = (k, d) => { const n = parseFloat(envStr(k)); return Number.isFinite(n) ? n : d; };
const envBool = (k, d = false) => { const v = envStr(k); return v ? /^(1|true|yes|on)$/i.test(v) : d; };
const envIdList = (k) => envStr(k).split(/[,\s;]+/).map((s) => parseInt(s, 10)).filter(Number.isFinite);

const CONFIG = {
  BRAND: 'SR AdNet',
  BOT_TOKEN: envStr('BOT_TOKEN') || envStr('TELEGRAM_BOT_TOKEN'),
  PORT: envInt('PORT', 3000),
  USE_WEBHOOK: envBool('USE_WEBHOOK', false),
  WEBHOOK_URL: envStr('WEBHOOK_URL').replace(/\/+$/, ''),
  WEBHOOK_SECRET: envStr('WEBHOOK_SECRET'),
  ADMIN_GROUP_ID: envInt('ADMIN_GROUP_ID', null),
  BOT_OWNER_ID: envInt('BOT_OWNER_ID', null),
  AUTHORIZED_ADMIN_IDS: envIdList('AUTHORIZED_ADMIN_IDS'),
  FIREBASE_DATABASE_URL: envStr('FIREBASE_DATABASE_URL'),
  ADVERTISER_WEBAPP_URL: envStr('ADVERTISER_WEBAPP_URL'),
  PUBLISHER_WEBAPP_URL: envStr('PUBLISHER_WEBAPP_URL'),
  DEBUG: envBool('DEBUG', false),
};
if (!CONFIG.WEBHOOK_SECRET && CONFIG.BOT_TOKEN) {
  CONFIG.WEBHOOK_SECRET = crypto.createHash('sha256').update('srwh:' + CONFIG.BOT_TOKEN).digest('hex').slice(0, 48);
}
const ADMIN_IDS = new Set([CONFIG.BOT_OWNER_ID, ...CONFIG.AUTHORIZED_ADMIN_IDS].filter((x) => Number.isFinite(x)));
const isAdmin = (uid) => ADMIN_IDS.has(Number(uid));
const isOwner = (uid) => CONFIG.BOT_OWNER_ID !== null && Number(uid) === CONFIG.BOT_OWNER_ID;

const POLICY = {
  PAYOUT_SLA_HOURS: envNum('PAYOUT_SLA_HOURS', 24),
  PAYOUT_ESCALATION_HOURS: envNum('PAYOUT_ESCALATION_HOURS', 48),
  DEPOSIT_PENDING_WARN_HOURS: envNum('DEPOSIT_PENDING_WARN_HOURS', 6),
  DEPOSIT_PENDING_ESCALATE_HOURS: envNum('DEPOSIT_PENDING_ESCALATE_HOURS', 24),
  MIN_POST_LIVE_HOURS: envNum('MIN_POST_LIVE_HOURS', 24),
  CONFIDENCE_THRESHOLD: envNum('CONFIDENCE_THRESHOLD', 70),
  SESSION_TTL_MS: 30 * 60 * 1000,
  CONTEXT_TTL_MS: 20 * 60 * 1000,
  PROFILE_TTL_MS: 45 * 1000,
  LIVE_CHECK_TTL_MS: 30 * 1000,
  ADMIN_REPLY_TTL_MS: 10 * 60 * 1000,
  CURRENCY_BDT: '৳',
  CURRENCY_USD: '$',
};

const DB_SCHEMA_MAP = {
  rtdb: {
    users: {
      path: 'users',
      listPath: 'adv_users_list',
      lookupPath: 'adv_id_lookup',
      fields: {
        name: ['name', 'full_name', 'first_name', 'display_name'],
        username: ['username', 'tg_username'],
        advCode: ['advertiserId', 'adv_id'],
        balance: ['balance', 'wallet_balance', 'available_balance', 'main_balance'],
        escrow: ['escrow', 'escrow_balance', 'locked_balance', 'hold_balance', 'on_hold', 'frozen_balance'],
        status: ['status', 'account_status', 'state'],
        verified: ['verified', 'is_verified', 'kyc_verified', 'kyc_status'],
        createdAt: ['joinedAt', 'created_at', 'createdAt', 'registered_at', 'timestamp'],
        statusReason: ['status_reason', 'suspend_reason', 'ban_reason', 'block_reason', 'remarks', 'note'],
      },
    },
    publishers: {
      path: 'publishers',
      listPath: 'publishers_list',
      lookupPath: 'pub_id_lookup',
      fields: {
        name: ['name', 'full_name', 'publisher_name', 'display_name'],
        username: ['username', 'tg_username'],
        pubCode: ['publisherCode', 'pub_id', 'publisher_id'],
        balance: ['balance', 'earnings', 'available_balance', 'wallet_balance', 'withdrawable'],
        escrow: ['pendingEarnings', 'escrow', 'escrow_balance', 'pending_balance', 'locked_balance', 'on_hold'],
        status: ['status', 'account_status', 'state'],
        verified: ['verified', 'is_verified', 'kyc_verified', 'kyc_status'],
        createdAt: ['joinedAt', 'created_at', 'createdAt', 'registered_at', 'timestamp'],
        statusReason: ['status_reason', 'suspend_reason', 'ban_reason', 'block_reason', 'remarks', 'note'],
        totalEarned: ['totalEarnings', 'total_earned', 'lifetime_earnings', 'total_earnings'],
      },
    },
    platformSettings: 'platform_settings',
    botConfig: 'bot_config',
    ad_audits: {
      path: 'ad_audits',
      campaignKeyField: 'campaign_id',
      fields: {
        reason: ['reason', 'rejection_reason', 'reject_reason', 'message'],
        flagged: ['flagged_keywords', 'flagged', 'keywords', 'flags'],
        rule: ['rule_violated', 'rule', 'violation', 'policy'],
        reviewer: ['reviewer', 'reviewed_by', 'admin', 'auditor'],
        reviewedAt: ['reviewed_at', 'reviewedAt', 'created_at', 'timestamp'],
        details: ['details', 'notes', 'description', 'comment'],
        status: ['status', 'result', 'decision'],
      },
    },
  },
  firestore: {
    ads: 'ads',
    transactions: 'transactions',
    channels: 'channels',
    broadcastOrders: 'broadcast_orders',
    payouts: 'payouts',
    tickets: 'tickets',
    ticketMessages: 'messages',
    activeTickets: 'active_tickets',
    ticketEvents: 'ticket_events',
    aiAuditLogs: 'ai_audit_logs',
    adAudits: 'ad_audits',
    meta: 'meta',
    ticketCounterDoc: 'ticket_counter',
  },
  statusSets: {
    rejected: ['rejected', 'declined', 'denied', 'disapproved', 'failed_review', 'refused', 'failed', 'cancelled'],
    terminated: ['terminated', 'stopped', 'removed', 'deleted', 'cancelled', 'canceled', 'killed', 'failed', 'aborted', 'rejected'],
    pending: ['pending', 'processing', 'in_review', 'under_review', 'queued', 'waiting', 'requested', 'submitted', 'on_hold', 'hold', 'awaiting'],
    completed: ['completed', 'complete', 'success', 'successful', 'approved', 'paid', 'done', 'credited', 'confirmed', 'finished'],
    active: ['active', 'running', 'live', 'ongoing', 'in_progress', 'started', 'approved', 'published', 'broadcasting', 'processing'],
    failed: ['failed', 'rejected', 'declined', 'invalid', 'cancelled', 'canceled', 'expired', 'refunded'],
    suspended: ['suspended', 'banned', 'blocked', 'restricted', 'disabled', 'frozen'],
  },
};
const FS_COL = DB_SCHEMA_MAP.firestore;

const SECRET_VALUES = new Set();
function registerSecret(v) { if (v && String(v).length >= 8) SECRET_VALUES.add(String(v)); }
const SECRET_PATTERNS = [
  /\bbot\d{6,12}:[A-Za-z0-9_-]{30,}/g,
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /"private_key(_id)?"\s*:\s*"[^"]*"/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /(secret_token|X-Telegram-Bot-Api-Secret-Token)["':=\s]+[A-Za-z0-9_-]{16,}/gi,
];
function maskSecrets(input) {
  let out = String(input);
  for (const v of SECRET_VALUES) out = out.split(v).join('[REDACTED]');
  for (const p of SECRET_PATTERNS) out = out.replace(p, '[REDACTED]');
  return out;
}
function fmtLogArg(a) {
  if (a instanceof Error) return a.stack || a.message;
  if (a && typeof a === 'object') { try { return JSON.stringify(a); } catch (_) { return String(a); } }
  return String(a);
}
function emit(level, args) {
  const line = `${new Date().toISOString()} [${level}] ${maskSecrets(args.map(fmtLogArg).join(' '))}`;
  (level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log)(line);
}
const log = {
  info: (...a) => emit('INFO', a),
  warn: (...a) => emit('WARN', a),
  error: (...a) => emit('ERROR', a),
  debug: (...a) => { if (CONFIG.DEBUG) emit('DEBUG', a); },
};
registerSecret(CONFIG.BOT_TOKEN);
registerSecret(CONFIG.WEBHOOK_SECRET);

function escapeHtml(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const esc = escapeHtml;
function stripHtml(s) {
  return String(s).replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}
function sanitizeInput(t, max = 1500) {
  return String(t === null || t === undefined ? '' : t)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}
function clip(s, n) { s = String(s === null || s === undefined ? '' : s); return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(p, ms, label = 'op') {
  let t;
  const to = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`Timeout after ${ms}ms: ${label}`)), ms); });
  return Promise.race([Promise.resolve(p), to]).finally(() => clearTimeout(t));
}
async function retry(fn, { retries = 2, baseDelay = 300, timeout = 8000, label = 'op' } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try { return await withTimeout(fn(), timeout, label); } catch (e) { last = e; if (i < retries) await sleep(baseDelay * 2 ** i); }
  }
  throw last;
}
const uniq = (arr) => [...new Set(arr)];
function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'object') {
    if (typeof v.toMillis === 'function') return v.toMillis();
    const s = v.seconds !== undefined ? v.seconds : v._seconds;
    return s !== undefined ? Number(s) * 1000 : null;
  }
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) {
    const n = Number(v); if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e12 ? n * 1000 : n;
  }
  const d = Date.parse(String(v));
  return Number.isFinite(d) ? d : null;
}
function num(v, d = 0) {
  if (v === null || v === undefined || v === '') return d;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? n : d;
}
function pick(obj, aliases, def = undefined) {
  if (!obj || typeof obj !== 'object') return def;
  for (const k of aliases) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  return def;
}
const normStatus = (s) => String(s === undefined || s === null ? '' : s).trim().toLowerCase().replace(/[\s-]+/g, '_');
const statusIn = (status, setName) => DB_SCHEMA_MAP.statusSets[setName].includes(normStatus(status));
const safeKey = (k) => (/^[A-Za-z0-9_\-]{1,64}$/.test(String(k)) ? String(k) : null);
function typeVariants(v) {
  const s = String(v);
  return /^-?\d+$/.test(s) ? [s, Number(s)] : [s];
}
function fmtDate(ms, fallback = 'N/A') {
  if (!ms) return fallback;
  try {
    return new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' (BDT)';
  } catch (_) { return new Date(ms).toISOString(); }
}
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'N/A';
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const fmtUsd = (n) => `${POLICY.CURRENCY_USD}${num(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtBdt = (n) => `${POLICY.CURRENCY_BDT}${num(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtMoney = (n, role = 'publisher') => (role === 'advertiser' ? fmtUsd(n) : fmtBdt(n));
const hoursSince = (ms) => (ms ? (Date.now() - ms) / 3600000 : null);
const kv = (label, value) => `<b>${esc(label)}:</b> ${esc(value === undefined || value === null || value === '' ? 'N/A' : value)}`;
const card = (title, bodyHtml) => `<blockquote><b>${esc(title)}</b>\n${bodyHtml}</blockquote>`;
const X = (en, bn) => ({ en, bn });
function pickLang(x, lang) {
  if (x === null || x === undefined) return '';
  if (typeof x === 'string') return x;
  if (lang === 'bn') return x.bn || x.en;
  return x.en;
}
const fill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? vars[k] : ''));
const rand = (arr) => arr[Math.floor(Math.random() * arr.length)];
const errMsg = (e) => String((e && (e.message || (e.response && e.response.body && e.response.body.description))) || e || 'unknown error');

let bot = null;
let BOT_ID = null;
let BOT_USERNAME = '';

let RT = null;
let FS = null;

function initFirebase() {
  let cred;
  const raw = envStr('FIREBASE_SERVICE_ACCOUNT_JSON') || envStr('FIREBASE_SERVICE_ACCOUNT');
  if (raw) {
    let txt = raw.trim();
    if (!txt.startsWith('{')) txt = Buffer.from(txt, 'base64').toString('utf8');
    const sa = JSON.parse(txt);
    if (sa.private_key) { sa.private_key = sa.private_key.replace(/\\n/g, '\n'); registerSecret(sa.private_key); }
    registerSecret(sa.private_key_id);
    cred = admin.credential.cert(sa);
  } else if (envStr('FIREBASE_SERVICE_ACCOUNT_PATH')) {
    cred = admin.credential.cert(require(path.resolve(envStr('FIREBASE_SERVICE_ACCOUNT_PATH'))));
  } else {
    cred = admin.credential.applicationDefault();
  }
  admin.initializeApp({ credential: cred, databaseURL: CONFIG.FIREBASE_DATABASE_URL });
  RT = admin.database();
  FS = admin.firestore();
  FS.settings({ ignoreUndefinedProperties: true });
}

const fbCall = (label, fn) => retry(fn, { retries: 2, baseDelay: 400, timeout: 9000, label });
const rtGet = (p) => fbCall('rtdb.get ' + p, async () => (await RT.ref(p).once('value')).val());
const rtQueryEq = (p, field, value, limit = 50) =>
  fbCall(`rtdb.query ${p}.${field}`, async () => (await RT.ref(p).orderByChild(field).equalTo(value).limitToLast(limit).once('value')).val());
const fsGet = (col, id) => fbCall(`fs.get ${col}/${id}`, async () => { const s = await FS.collection(col).doc(String(id)).get(); return s.exists ? s.data() : null; });
const fsSet = (col, id, data, merge = true) => fbCall(`fs.set ${col}/${id}`, () => FS.collection(col).doc(String(id)).set(data, { merge }));
const fsUpdate = (col, id, data) => fbCall(`fs.update ${col}/${id}`, () => FS.collection(col).doc(String(id)).update(data));
const fsDelete = (col, id) => fbCall(`fs.delete ${col}/${id}`, () => FS.collection(col).doc(String(id)).delete());
const fsAdd = (col, data) => fbCall(`fs.add ${col}`, () => FS.collection(col).add(data));
const fsWhere = (col, field, val, limit = 100) =>
  fbCall(`fs.where ${col}.${field}`, async () => {
    const snap = await FS.collection(col).where(field, '==', val).limit(limit).get();
    return snap.docs.map((d) => ({ id: d.id, raw: d.data() }));
  });

const R = DB_SCHEMA_MAP.rtdb;
const byCreatedDesc = (a, b) => (b.createdAt || 0) - (a.createdAt || 0);

function normWallet(rec, section) {
  if (!rec || typeof rec !== 'object') return { balance: 0, escrow: 0, totalEarned: 0 };
  const f = R[section].fields;
  const nested = rec.wallet;
  if (typeof nested === 'number') {
    return { balance: num(nested), escrow: num(pick(rec, f.escrow)), totalEarned: num(pick(rec, f.totalEarned || [])) };
  }
  if (nested && typeof nested === 'object') {
    return {
      balance: num(pick(nested, f.balance, pick(rec, f.balance))),
      escrow: num(pick(nested, f.escrow, pick(rec, f.escrow))),
      totalEarned: num(pick(nested, f.totalEarned || [], pick(rec, f.totalEarned || []))),
    };
  }
  return {
    balance: num(pick(rec, f.balance)),
    escrow: num(pick(rec, f.escrow)),
    totalEarned: num(pick(rec, f.totalEarned || [])),
  };
}

function normCampaign(id, raw) {
  const tr = raw.tracking || {};
  const targetViews = num(tr.totalViews || raw.packageValue || raw.targetViews || 0);
  const views = num(raw.deliveredCount || raw.views || 0);
  return {
    id: String(id),
    adCode: String(raw.adCode || id),
    title: String(raw.title || `Campaign ${id}`),
    platform: String(raw.platform || 'TELEGRAM CHANNEL'),
    status: normStatus(raw.status || 'unknown'),
    budget: num(raw.amount || raw.budget || 0),
    isFreeReferralAd: Boolean(raw.isFreeReferralAd),
    packageType: String(raw.packageType || 'views'),
    packageTitle: String(raw.packageTitle || ''),
    packageDayTitle: String(raw.packageDayTitle || ''),
    views,
    targetViews,
    createdAt: toMs(raw.timestamp || raw.createdAt || raw.date),
    rejectionReason: String(raw.failReason || raw.rejectionReason || raw.rejection_reason || ''),
    rejectedAt: toMs(raw.failedAt || raw.rejectedAt || raw.rejected_at || raw.reviewedAt),
    flaggedKeywords: raw.flaggedKeywords || raw.flagged_keywords || '',
    link: String(raw.link || ''),
    raw,
  };
}

function normOrder(id, raw) {
  const tr = raw.tracking || {};
  const days = num(tr.days || 0);
  return {
    id: String(id),
    adCode: String(raw.adCode || id),
    campaignId: String(raw.adId || raw.campaignId || ''),
    channelId: String(raw.channelId || ''),
    channelCode: String(raw.channelCode || ''),
    channelUsername: String(raw.channelName || raw.channelUsername || ''),
    chatId: raw.chatId || null,
    status: normStatus(raw.status || 'broadcasting'),
    terminationReason: String(raw.failReason || raw.terminationReason || raw.termination_reason || ''),
    terminatedAt: toMs(raw.deletedAt || raw.failedAt || raw.terminatedAt),
    startedAt: toMs(raw.timestamp || raw.startedAt),
    completedAt: toMs(raw.completedAt),
    minLiveHours: days > 0 ? days * 24 : POLICY.MIN_POST_LIVE_HOURS,
    postDeletedAt: toMs(raw.deletedAt),
    views: num(raw.deliveredViews || 0),
    targetViews: num(raw.targetViews || tr.totalViews || 0),
    payout: num(raw.estReward || 0),
    currentCycleDay: num(raw.currentCycleDay || 1),
    mode: String(tr.mode || ''),
    createdAt: toMs(raw.timestamp || raw.createdAt || raw.date),
    date: String(raw.date || ''),
    title: String(raw.title || ''),
    raw,
  };
}

function normChannel(id, raw) {
  let username = String(raw.username || '');
  const link = String(raw.link || '');
  if (!username && /t\.me\/([A-Za-z0-9_]{4,})/.test(link)) username = RegExp.$1;
  if (username && !username.startsWith('@') && !/^-?\d+$/.test(username) && !/^https?:/i.test(username)) username = '@' + username;
  return {
    id: String(id),
    channelCode: String(raw.channelCode || ''),
    title: String(raw.name || raw.title || username || `Channel ${id}`),
    username,
    chatId: raw.chatId || null,
    type: String(raw.type || 'Channel'),
    publishMode: String(raw.publishMode || 'self'),
    botHasAdmin: raw.botHasAdmin !== false,
    receiveAds: raw.receiveAds !== false,
    subscribers: num(raw.membersCount || raw.subscribers || 0),
    postsCount: num(raw.postsCount || 0),
    totalEarnings: num(raw.totalEarnings || 0),
    status: normStatus(raw.status || 'connected'),
    raw,
  };
}

function normTransaction(id, raw) {
  return {
    id: String(id),
    trxCode: String(raw.trxCode || raw.transactionId || id),
    orderCode: String(raw.orderCode || ''),
    type: String(raw.type || 'Transaction'),
    amount: num(raw.amount || 0),
    bdtAmount: raw.bdtAmount !== undefined && raw.bdtAmount !== null ? num(raw.bdtAmount) : null,
    method: String(raw.gateway || raw.method || 'Internal Ledger'),
    status: normStatus(raw.status || 'completed'),
    txId: String(raw.referenceHash || raw.transactionId || raw.trxCode || ''),
    createdAt: toMs(raw.timestamp || raw.createdAt || raw.date),
    completedAt: toMs(raw.completedAt || raw.approvedAt),
    date: String(raw.date || ''),
    note: String(raw.note || raw.reason || raw.failReason || ''),
  };
}

function normWithdrawal(id, raw) {
  return {
    id: String(id),
    payoutCode: String(raw.payoutCode || id),
    amount: num(raw.amount || 0),
    feeAmount: num(raw.feeAmount || 0),
    netPayout: num(raw.netPayout || raw.amount || 0),
    method: String(raw.gateway || raw.method || 'N/A'),
    status: normStatus(raw.status || 'pending'),
    account: String(raw.account || ''),
    createdAt: toMs(raw.timestamp || raw.createdAt || raw.date),
    processedAt: toMs(raw.paidAt || raw.approvedAt || raw.rejectedAt || raw.updatedAt),
    date: String(raw.date || ''),
    note: String(raw.reason || raw.failReason || raw.note || ''),
    txId: String(raw.txId || raw.payoutCode || ''),
  };
}

function normAudit(raw) {
  const f = R.ad_audits.fields;
  let flagged = pick(raw, f.flagged, '');
  if (Array.isArray(flagged)) flagged = flagged.join(', ');
  else if (flagged && typeof flagged === 'object') flagged = Object.values(flagged).join(', ');
  return {
    reason: String(pick(raw, f.reason, '') || ''),
    flagged: String(flagged || ''),
    rule: String(pick(raw, f.rule, '') || ''),
    reviewer: String(pick(raw, f.reviewer, '') || ''),
    reviewedAt: toMs(pick(raw, f.reviewedAt)),
    details: String(pick(raw, f.details, '') || ''),
    status: normStatus(pick(raw, f.status, '')),
  };
}

const profileCache = new Map();

async function loadProfile(tgId, force = false) {
  const c = profileCache.get(tgId);
  if (!force && c && Date.now() - c.ts < POLICY.PROFILE_TTL_MS) return c.data;
  const tgStr = String(tgId);
  const advKey = tgStr.startsWith('TG_') ? tgStr : `TG_${tgStr}`;
  const pubKey = tgStr.startsWith('PUB_') ? tgStr : `PUB_${tgStr}`;

  const [uNode, uListNode, rawUNode, pNode, pListNode, rawPNode] = await Promise.all([
    rtGet(`${R.users.path}/${advKey}`).catch(() => null),
    rtGet(`${R.users.listPath}/${advKey}`).catch(() => null),
    rtGet(`${R.users.path}/${tgStr}`).catch(() => null),
    rtGet(`${R.publishers.path}/${pubKey}`).catch(() => null),
    rtGet(`${R.publishers.listPath}/${pubKey}`).catch(() => null),
    rtGet(`${R.publishers.path}/${tgStr}`).catch(() => null),
  ]);

  let advertiser = null;
  if (uNode || uListNode) {
    const merged = Object.assign({}, uListNode || {}, uNode || {});
    advertiser = { id: advKey, advCode: merged.advertiserId || advKey, data: merged };
  } else if (rawUNode && typeof rawUNode === 'object') {
    advertiser = { id: tgStr, advCode: rawUNode.advertiserId || tgStr, data: rawUNode };
  }

  let publisher = null;
  if (pNode || pListNode) {
    const merged = Object.assign({}, pListNode || {}, pNode || {});
    publisher = { id: pubKey, pubCode: merged.publisherCode || pubKey, data: merged };
  } else if (rawPNode && typeof rawPNode === 'object') {
    publisher = { id: tgStr, pubCode: rawPNode.publisherCode || tgStr, data: rawPNode };
  }

  const roles = advertiser && publisher ? 'both' : advertiser ? 'advertiser' : publisher ? 'publisher' : 'none';
  const data = { tgId: tgStr, advertiser, publisher, roles, fetchedAt: Date.now() };
  profileCache.set(tgId, { ts: Date.now(), data });
  return data;
}

async function getCampaigns(profile) {
  if (!profile.advertiser) return [];
  const rows = await fsWhere(FS_COL.ads, 'userId', profile.advertiser.id, 100);
  return rows.map((r) => normCampaign(r.id, r.raw)).sort(byCreatedDesc);
}

async function getTransactions(profile) {
  if (!profile.advertiser) return [];
  const rows = await fsWhere(FS_COL.transactions, 'userId', profile.advertiser.id, 100);
  return rows.map((r) => normTransaction(r.id, r.raw)).sort(byCreatedDesc);
}

async function getDeposits(profile) {
  const all = await getTransactions(profile);
  return all.filter((tx) => tx.type.toLowerCase().includes('deposit'));
}

async function getWithdrawals(profile) {
  if (!profile.publisher) return [];
  const rows = await fsWhere(FS_COL.payouts, 'publisherId', profile.publisher.id, 100);
  return rows.map((r) => normWithdrawal(r.id, r.raw)).sort(byCreatedDesc);
}

async function getChannels(profile) {
  if (!profile.publisher) return [];
  const rows = await fsWhere(FS_COL.channels, 'publisherId', profile.publisher.id, 100);
  return rows.map((r) => normChannel(r.id, r.raw)).sort(byCreatedDesc);
}

async function getOrders(profile, side, campaignIds = []) {
  if (side === 'publisher') {
    if (!profile.publisher) return [];
    const rows = await fsWhere(FS_COL.broadcastOrders, 'publisherId', profile.publisher.id, 100);
    return rows.map((r) => normOrder(r.id, r.raw)).sort(byCreatedDesc);
  }
  const out = [];
  for (const adId of campaignIds.slice(0, 10)) {
    const rows = await fsWhere(FS_COL.broadcastOrders, 'adId', adId, 20).catch(() => []);
    for (const r of rows) out.push(normOrder(r.id, r.raw));
  }
  return out.sort(byCreatedDesc);
}

function channelRef(ch) {
  if (ch.chatId !== null && ch.chatId !== undefined && /^-?\d+$/.test(String(ch.chatId))) return Number(ch.chatId);
  if (ch.username && ch.username.startsWith('@')) return ch.username;
  return null;
}

function pickAuditEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const f = R.ad_audits.fields;
  const keys = Object.keys(raw);
  const known = [...f.reason, ...f.flagged, ...f.rule, ...f.reviewer, ...f.status];
  if (keys.some((k) => known.includes(k))) return raw;
  const vals = Object.values(raw).filter((v) => v && typeof v === 'object');
  if (!vals.length) return null;
  vals.sort((a, b) => (toMs(pick(b, f.reviewedAt)) || 0) - (toMs(pick(a, f.reviewedAt)) || 0));
  return vals[0];
}

async function getAudit(campaignId) {
  const A = R.ad_audits;
  const key = safeKey(campaignId);
  if (!key) return null;
  let entry = null;
  try { entry = pickAuditEntry(await rtGet(`${A.path}/${key}`)); } catch (e) { log.warn('audit direct: ' + errMsg(e)); }
  if (!entry) {
    try {
      for (const v of typeVariants(key)) {
        const r = await rtQueryEq(A.path, A.campaignKeyField, v, 10);
        if (r) { entry = pickAuditEntry(r); if (entry) break; }
      }
    } catch (e) { log.warn('audit query: ' + errMsg(e)); }
  }
  if (!entry && FS_COL.adAudits) {
    try {
      const snap = await fbCall('fs audit', () => FS.collection(FS_COL.adAudits).where(A.campaignKeyField, '==', key).limit(10).get());
      const docs = snap.docs.map((d) => d.data());
      entry = docs.length ? docs.sort((a, b) => (toMs(pick(b, A.fields.reviewedAt)) || 0) - (toMs(pick(a, A.fields.reviewedAt)) || 0))[0] : null;
    } catch (e) { log.debug('audit fs: ' + errMsg(e)); }
  }
  return entry ? normAudit(entry) : null;
}

const liveCache = new Map();
const PERM_LABELS = {
  can_post_messages: 'Post messages',
  can_edit_messages: 'Edit messages',
  can_delete_messages: 'Delete messages',
};
const requiredPerms = (type) => (type === 'channel' ? ['can_post_messages', 'can_delete_messages'] : ['can_delete_messages']);

function tgApiHttps(token, method, params = {}) {
  return new Promise((resolve, reject) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.append(k, String(v));
    }
    const urlPath = `/bot${token}/${method}?${qs.toString()}`;
    const req = https.get({ hostname: 'api.telegram.org', path: urlPath, timeout: 7000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Telegram API timeout')); });
  });
}

let pubBotTokenCache = { token: null, botId: null, username: '', ts: 0 };
async function getPublisherBotInfo() {
  if (Date.now() - pubBotTokenCache.ts < 5 * 60 * 1000 && pubBotTokenCache.token) return pubBotTokenCache;
  const paths = [`${R.platformSettings}/botToken`, `${R.platformSettings}/telegramBotToken`, `${R.botConfig}/token`];
  for (const p of paths) {
    try {
      const val = await rtGet(p);
      if (val && String(val).includes(':')) {
        const token = String(val).trim();
        registerSecret(token);
        const me = await tgApiHttps(token, 'getMe');
        if (me && me.ok && me.result && me.result.id) {
          pubBotTokenCache = { token, botId: me.result.id, username: me.result.username || 'sr_adpub_bot', ts: Date.now() };
          return pubBotTokenCache;
        }
      }
    } catch (_) {}
  }
  return { token: null, botId: null, username: 'sr_adpub_bot', ts: Date.now() };
}

async function liveChannelCheck(ref, force = false) {
  const key = String(ref).toLowerCase();
  const c = liveCache.get(key);
  if (!force && c && Date.now() - c.ts < POLICY.LIVE_CHECK_TTL_MS) return c.data;
  const out = { ref, reachable: false, ok: false, title: null, type: null, username: null, chatId: null, memberCount: null, botStatus: 'unknown', perms: {}, missing: [], error: null, checkedAt: Date.now() };
  const pubBot = await getPublisherBotInfo();
  try {
    let chat;
    if (pubBot.token) {
      const r = await tgApiHttps(pubBot.token, 'getChat', { chat_id: ref });
      if (!r || !r.ok) throw new Error((r && r.description) || 'getChat failed');
      chat = r.result;
    } else {
      chat = await withTimeout(bot.getChat(ref), 7000, 'getChat');
    }
    out.reachable = true; out.title = chat.title || null; out.type = chat.type; out.chatId = chat.id;
    out.username = chat.username ? '@' + chat.username : null;

    const targetBotId = pubBot.botId || BOT_ID;
    const [memRes, cntRes] = await Promise.allSettled([
      pubBot.token
        ? tgApiHttps(pubBot.token, 'getChatMember', { chat_id: chat.id, user_id: targetBotId }).then((r) => { if (!r.ok) throw new Error(r.description); return r.result; })
        : withTimeout(bot.getChatMember(chat.id, targetBotId), 7000, 'getChatMember'),
      pubBot.token
        ? tgApiHttps(pubBot.token, 'getChatMemberCount', { chat_id: chat.id }).then((r) => { if (!r.ok) throw new Error(r.description); return r.result; })
        : withTimeout(bot.getChatMemberCount(chat.id), 7000, 'getChatMemberCount'),
    ]);
    if (cntRes.status === 'fulfilled') out.memberCount = Number(cntRes.value);
    const req = requiredPerms(chat.type);
    if (memRes.status === 'fulfilled') {
      const m = memRes.value;
      out.botStatus = m.status;
      if (m.status === 'creator') req.forEach((p) => { out.perms[p] = true; });
      else if (m.status === 'administrator') req.forEach((p) => { out.perms[p] = m[p] === true; });
      out.missing = m.status === 'creator' ? [] : m.status === 'administrator' ? req.filter((p) => out.perms[p] !== true) : req;
    } else {
      out.botStatus = 'unreachable'; out.error = errMsg(memRes.reason); out.missing = req;
    }
    out.ok = (out.botStatus === 'administrator' || out.botStatus === 'creator') && out.missing.length === 0;
  } catch (e) {
    out.error = errMsg(e);
    out.botStatus = /kicked/i.test(out.error) ? 'kicked' : /not found|forbidden|chat not found/i.test(out.error) ? 'removed_or_unreachable' : 'unknown';
    out.missing = requiredPerms('channel');
  }
  liveCache.set(key, { ts: Date.now(), data: out });
  return out;
}
const botStatusLabel = (s) => ({ administrator: '✅ Admin', creator: '✅ Owner', member: '⚠️ Member only (not admin)', restricted: '⚠️ Restricted', left: '❌ Removed (left)', kicked: '❌ Kicked', removed_or_unreachable: '❌ Removed / chat unreachable', unreachable: '❌ Unreachable', unknown: '⚠️ Unknown' }[s] || s);

const VOCAB = {
  greet: ['hi', 'hii', 'hello', 'helo', 'hlw', 'hey', 'heyy', 'salam', 'assalamualaikum', 'assalamu', 'slm', 'namaste', 'নমস্কার', 'সালাম', 'আসসালামু', 'আসসালামুআলাইকুম', 'হ্যালো', 'হাই', 'হেই', 'goodmorning', 'gm'],
  thanks: ['thanks', 'thank', 'thx', 'tnx', 'thanx', 'tysm', 'dhonnobad', 'dhonnobaad', 'ধন্যবাদ', 'শুকরিয়া', 'shukriya', 'jazakallah', 'জাজাকাল্লাহ'],
  help: ['help', 'sahajjo', 'sahayyo', 'sahajyo', 'সাহায্য', 'হেল্প', 'assist', 'assistance', 'guidance'],
  menu: ['menu', 'start', 'home', 'options', 'মেনু'],
  human: ['human', 'agent', 'person', 'manush', 'মানুষ', 'support', 'representative', 'owner', 'boss', 'moderator', 'এজেন্ট', 'সাপোর্ট'],
  talk: ['talk', 'speak', 'chat', 'contact', 'call', 'katha', 'কথা', 'bolbo', 'বলব', 'বলতে', 'connect'],
  complain: ['complain', 'complaint', 'complaints', 'অভিযোগ', 'ovijog', 'abhijog'],
  angry: ['scam', 'scammer', 'fraud', 'fraudster', 'cheat', 'cheater', 'cheating', 'chor', 'চোর', 'প্রতারণা', 'প্রতারক', 'worst', 'useless', 'bekar', 'বেকার', 'বাজে', 'baje', 'faltu', 'ফালতু', 'shame', 'pathetic', 'nonsense', 'rubbish', 'tokai', 'ঠকাচ্ছেন', 'ঠকাইছেন', 'thokai', 'dhoka', 'ধোঁকা', 'irritating', 'annoying', 'disgusting', 'horrible', 'terrible'],
  again: ['again', 'abar', 'আবার', 'still', 'ekhono', 'ekhno', 'এখনো', 'এখনও', 'repeatedly', 'everytime', 'always', 'protibar', 'প্রতিবার', 'twice', 'barbar', 'বারবার'],
  followup: ['followup', 'tahole', 'তাহলে', 'also', 'then', 'oitar', 'otar', 'eitar', 'ওটার', 'এটার', 'related'],
  that: ['that', 'this', 'it', 'oita', 'ota', 'eta', 'eita', 'oi', 'ei', 'ওটা', 'এটা', 'ওই', 'এই', 'ওইটা', 'এইটা', 'same', 'sei', 'সেই', 'seta', 'sheta'],
  why: ['why', 'y', 'keno', 'kno', 'kan', 'kano', 'কেন', 'কেনো', 'kn', 'karon', 'কারণ', 'reason', 'reasons', 'karone', 'কারণে', 'cause'],
  how: ['how', 'kivabe', 'kibhabe', 'kibabe', 'kemne', 'kmne', 'kemone', 'কিভাবে', 'কীভাবে', 'kvabe', 'upay', 'উপায়', 'process', 'steps', 'procedure'],
  when: ['when', 'kobe', 'kokhon', 'kokhn', 'kkhn', 'কবে', 'কখন'],
  not: ['not', 'no', 'nai', 'nei', 'na', 'ni', 'নাই', 'নেই', 'না', 'নি', 'nahi', 'nah', 'never', 'without'],
  missing: ['missing', 'miss', 'lost', 'gayeb', 'গায়েব', 'painai', 'paini', 'missed', 'absent', 'notreceived', 'asheni', 'aseni', 'ashenai'],
  notdone: ['notdone', 'undone', 'incomplete', 'unfinished', 'failed', 'fail', 'failing', 'failure', 'ব্যর্থ'],
  problem: ['problem', 'problems', 'issue', 'issues', 'error', 'errors', 'bug', 'broken', 'somossa', 'somoshya', 'shomossha', 'সমস্যা', 'ঝামেলা', 'jhamela', 'trouble', 'glitch', 'kharap', 'খারাপ', 'crash'],
  reject: ['reject', 'rejected', 'rejects', 'rejecting', 'rejection', 'rejet', 'rejeted', 'rejct', 'rijekt', 'rijected', 'রিজেক্ট', 'রিজেক্টেড', 'বাতিল', 'batil', 'declined', 'decline', 'denied', 'deny', 'disapproved', 'disapprove', 'refused', 'refuse', 'refusal', 'নামঞ্জুর', 'namanjur', 'প্রত্যাখ্যান', 'প্রত্যাখ্যাত'],
  approve: ['approve', 'approved', 'approval', 'aprove', 'অনুমোদন', 'onumodon', 'anumodon', 'accept', 'accepted'],
  live: ['live', 'golive', 'লাইভ', 'online'],
  review: ['review', 'reviewed', 'reviewing', 'audit', 'audited', 'moderation', 'moderated', 'রিভিউ'],
  flag: ['flag', 'flagged', 'flags', 'violation', 'violations', 'violate', 'violated', 'violating'],
  terminate: ['terminate', 'terminated', 'termination', 'terminating', 'stop', 'stopped', 'stoped', 'stopping', 'bondho', 'bandho', 'bondo', 'বন্ধ', 'katse', 'kate', 'kete', 'kata', 'katsi', 'কেটে', 'কাটছে', 'কেটেছে', 'কাটা', 'delete', 'deleted', 'deleting', 'delet', 'dlt', 'dleted', 'মুছে', 'মুছেছে', 'muche', 'muse', 'cancel', 'cancelled', 'canceled', 'cancelation', 'cancellation', 'killed', 'takedown', 'pulled'],
  remove: ['remove', 'removed', 'removing', 'removal', 'kick', 'kicked', 'kicking', 'revoked', 'revoke', 'left', 'leave', 'সরানো', 'soriye', 'soriyeche', 'shoriye', 'অপসারণ'],
  post: ['post', 'posts', 'posted', 'posting', 'broadcast', 'broadcasts', 'bcast', 'boardcast', 'পোস্ট', 'ব্রডকাস্ট', 'প্রচার', 'procar'],
  ad: ['ad', 'ads', 'advert', 'adverts', 'advertise', 'advertising', 'advertisement', 'advertisements', 'bigyapon', 'bigapon', 'বিজ্ঞাপন', 'বিজ্ঞাপণ', 'promo', 'promotion', 'banner', 'creative'],
  campaign: ['campaign', 'campaigns', 'camp', 'campain', 'campaing', 'kampain', 'ক্যাম্পেইন', 'ক্যাম্পেন', 'কেম্পেইন', 'cmp'],
  order: ['order', 'orders', 'oder', 'ordr', 'অর্ডার', 'অর্ডারে', 'booking', 'bookings'],
  channel: ['channel', 'channels', 'chanel', 'chnl', 'channl', 'চ্যানেল', 'চ্যানেলে', 'group', 'groups', 'grp', 'গ্রুপ', 'গ্রুপে', 'supergroup'],
  member: ['member', 'members', 'subscriber', 'subscribers', 'sub', 'subs', 'subscribe', 'মেম্বার', 'সাবস্ক্রাইবার', 'সাবস্ক্রাইব', 'follower', 'followers', 'mbr', 'membrs'],
  view: ['view', 'views', 'vew', 'viws', 'reach', 'reaches', 'impression', 'impressions', 'ভিউ', 'ভিউজ', 'ভিউস', 'vue', 'seen'],
  less: ['less', 'low', 'lower', 'kom', 'kome', 'komche', 'komse', 'komeche', 'কম', 'কমে', 'কমেছে', 'কমছে', 'drop', 'dropped', 'decrease', 'decreased', 'dropping', 'small', 'few'],
  count: ['count', 'number', 'total', 'koyta', 'koita', 'koto', 'কত', 'কয়টা', 'কতটা', 'কতগুলো'],
  money: ['money', 'tk', 'taka', 'poisa', 'paisa', 'tka', 'taaka', 'টাকা', 'পয়সা', 'cash', 'fund', 'funds', 'fnd', 'bdt', 'usd', 'dollar', 'dollars'],
  balance: ['balance', 'blnc', 'balans', 'bal', 'ব্যালেন্স', 'wallet', 'wallt', 'ওয়ালেট', 'earning', 'earnings', 'income', 'আয়', 'ইনকাম', 'credit', 'credits'],
  deposit: ['deposit', 'deposits', 'depo', 'depost', 'diposit', 'dposit', 'dpst', 'topup', 'recharge', 'rechage', 'load', 'জমা', 'joma', 'jma', 'ডিপোজিট', 'রিচার্জ'],
  withdraw: ['withdraw', 'withdrawal', 'withdrawals', 'withdrw', 'withdrawl', 'widthdraw', 'widraw', 'withdrwal', 'withdrawn', 'payout', 'payouts', 'payot', 'cashout', 'uthano', 'uthabo', 'uthate', 'uthaite', 'utthan', 'তুলব', 'তুলবো', 'তুলতে', 'উত্তোলন', 'উইথড্র', 'উইথড্রয়াল', 'পেআউট'],
  payment: ['payment', 'payments', 'pay', 'paid', 'paying', 'paymnt', 'pymnt', 'পেমেন্ট', 'পেমেন্টের', 'transaction', 'transactions', 'txn', 'trx', 'txid', 'trxid', 'লেনদেন', 'lenden'],
  bkash: ['bkash', 'bikash', 'bkas', 'bkaash', 'বিকাশ', 'বিকাশে'],
  nagad: ['nagad', 'nogod', 'নগদ'],
  crypto: ['usdt', 'binance', 'payeer', 'trc20', 'erc20', 'bep20', 'crypto', 'bitcoin', 'btc', 'solana', 'polygon', 'ton', 'gram', 'trx', 'bnb'],
  rocket: ['rocket', 'upay', 'রকেট', 'bank', 'ব্যাংক'],
  admin: ['admin', 'admn', 'adm', 'admins', 'এডমিন', 'অ্যাডমিন', 'এ্যাডমিন', 'administrator'],
  bot: ['bot', 'bots', 'বট', 'বটটা'],
  permission: ['permission', 'permissions', 'perm', 'perms', 'right', 'rights', 'access', 'privilege', 'privileges', 'পারমিশন', 'পারমিশনে'],
  pending: ['pending', 'pnding', 'pendng', 'pendin', 'wait', 'waiting', 'waited', 'processing', 'inprogress', 'অপেক্ষা', 'opekkha', 'ঝুলে', 'jhule', 'ঝুলন্ত', 'queue', 'queued'],
  delay: ['delay', 'delayed', 'delaying', 'late', 'deri', 'দেরি', 'দেরী', 'derii', 'slow', 'slowly', 'dheere', 'ধীরে'],
  escrow: ['escrow', 'escro', 'escrowed', 'এস্ক্রো'],
  lock: ['lock', 'locked', 'locking', 'frozen', 'freeze', 'freezed', 'stuck', 'atke', 'atkey', 'atka', 'আটকে', 'আটকা', 'আটকানো', 'atkano', 'atkiye', 'held', 'hold', 'holding'],
  rule: ['rule', 'rules', 'policy', 'policies', 'guideline', 'guidelines', 'terms', 'tos', 'condition', 'conditions', 'compliance', 'নিয়ম', 'নিয়মকানুন', 'niyom', 'niom', 'niyomkanun', 'শর্ত', 'shorto', 'sorto', 'regulation', 'regulations'],
  allowed: ['allowed', 'allow', 'permitted', 'permit', 'acceptable', 'legal', 'valid', 'alowed', 'allowd'],
  prohibited: ['prohibited', 'prohibit', 'forbidden', 'illegal', 'nishidho', 'নিষিদ্ধ', 'harmful', 'unallowed', 'notallowed'],
  account: ['account', 'acount', 'acc', 'accnt', 'ac', 'profile', 'একাউন্ট', 'অ্যাকাউন্ট', 'অ্যাকাউন্টে', 'একাউন্টে'],
  status: ['status', 'stat', 'situation', 'অবস্থা', 'obostha', 'standing'],
  suspend: ['suspend', 'suspended', 'suspension', 'ban', 'banned', 'banning', 'block', 'blocked', 'blocking', 'restrict', 'restricted', 'limited', 'disabled', 'disable', 'সাসপেন্ড', 'ব্যান', 'ব্লক', 'ব্লকড'],
  verify: ['verify', 'verified', 'verification', 'verifying', 'kyc', 'ভেরিফাই', 'ভেরিফিকেশন', 'ভেরিফাইড'],
  check: ['check', 'checking', 'track', 'tracking', 'dekho', 'dekhao', 'dekhan', 'দেখো', 'দেখাও', 'দেখান', 'দেখতে', 'see', 'show', 'info', 'information', 'detail', 'details', 'report', 'jante', 'জানতে', 'জানান', 'জানাও', 'update', 'updates', 'jani'],
  progress: ['progress', 'ongoing', 'running', 'runnig', 'chalu', 'চালু', 'cholche', 'cholse', 'চলছে', 'চলতেছে', 'active', 'currently'],
  health: ['health', 'healthy', 'সুস্থ'],
  fix: ['fix', 'solve', 'solution', 'resolved', 'resolve', 'thik', 'ঠিক', 'সমাধান', 'somadhan', 'repair'],
  early: ['early', 'soon', 'tadatadi', 'তাড়াতাড়ি', 'quickly', 'shighro', 'শীঘ্র', 'fast', 'urgent', 'urgently', 'asap', 'jaldi'],
  refund: ['refund', 'refunded', 'refunds', 'ferot', 'ফেরত', 'chargeback'],
  hour: ['hour', 'hours', 'hr', 'hrs', 'ghonta', 'ঘন্টা', 'ঘণ্টা', 'ghontar'],
  day: ['day', 'days', 'din', 'দিন', 'diner', 'week', 'weeks', 'soptah', 'সপ্তাহ'],
};

const PHRASES = [
  ['ashe nai', 'missing'], ['ashe ni', 'missing'], ['ase nai', 'missing'], ['ase ni', 'missing'], ['pai nai', 'missing'], ['pai ni', 'missing'], ['pai na', 'missing'],
  ['pacchi na', 'missing'], ['pachi na', 'missing'], ['pacchina', 'missing'], ['পাই নাই', 'missing'], ['পাই নি', 'missing'], ['পাইনি', 'missing'], ['পাচ্ছি না', 'missing'], ['পাচ্ছিনা', 'missing'],
  ['আসে নাই', 'missing'], ['আসে নি', 'missing'], ['আসেনি', 'missing'], ['আসছে না', 'missing'], ['আসতেছে না', 'missing'], ['ashche na', 'missing'], ['aschena', 'missing'], ['ashtese na', 'missing'],
  ['not received', 'missing'], ['did not receive', 'missing'], ['have not received', 'missing'], ['not get', 'missing'], ['did not get', 'missing'], ['not credited', 'missing'], ['not added', 'missing'],
  ['not showing', 'missing'], ['can not see', 'missing'],
  ['hoy nai', 'notdone'], ['hoyni', 'notdone'], ['hocche na', 'notdone'], ['hoche na', 'notdone'], ['hoy na', 'notdone'], ['হয়নি', 'notdone'], ['হয় নাই', 'notdone'], ['হচ্ছে না', 'notdone'], ['হচ্ছেনা', 'notdone'],
  ['not done', 'notdone'], ['not completed', 'notdone'],
  ['not working', 'problem'], ['does not work', 'problem'], ['kaj kore na', 'problem'], ['kaj korche na', 'problem'], ['kaj korena', 'problem'], ['কাজ করে না', 'problem'], ['কাজ করছে না', 'problem'], ['কাজ করেনা', 'problem'],
  ['pay out', 'withdraw'], ['cash out', 'withdraw'], ['take out', 'withdraw'], ['money out', 'withdraw'],
  ['top up', 'deposit'], ['add fund', 'deposit'], ['add funds', 'deposit'], ['add money', 'deposit'], ['add balance', 'deposit'], ['fund add', 'deposit'], ['balance add', 'deposit'], ['taka add', 'deposit'], ['tk add', 'deposit'], ['taka joma', 'deposit'], ['tk joma', 'deposit'],
  ['what about', 'followup'], ['how about', 'followup'], ['and what', 'followup'], ['ar ota', 'followup'], ['ar oita', 'followup'], ['oita ki', 'followup'], ['ota ki', 'followup'], ['ki hobe', 'followup'], ['what now', 'followup'], ['তাহলে ওটা', 'followup'], ['ওটার কি', 'followup'],
  ['talk to human', 'human'], ['talk to admin', 'human'], ['live agent', 'human'], ['real person', 'human'], ['human agent', 'human'], ['customer care', 'human'], ['customer support', 'human'],
  ['manush er sathe', 'human'], ['admin er sathe', 'human'], ['admin ke', 'human'], ['admin dorkar', 'human'], ['এডমিনের সাথে', 'human'], ['অ্যাডমিনের সাথে', 'human'], ['এডমিন কে', 'human'],
  ['kemon acho', 'greet'], ['kemon achen', 'greet'], ['kmn acho', 'greet'], ['how are you', 'greet'], ['good morning', 'greet'], ['good evening', 'greet'], ['good afternoon', 'greet'], ['good night', 'greet'],
];

const BANGLISH_MARKERS = new Set(['ami', 'amar', 'amake', 'amader', 'apni', 'apnar', 'tumi', 'ache', 'achhe', 'nai', 'nei', 'keno', 'kno', 'kivabe', 'kemne', 'taka', 'tk', 'poisa', 'koto', 'kobe', 'kokhon', 'hoy', 'hobe', 'hoise', 'hoyeche', 'hocche', 'hoche', 'kore', 'korbo', 'korsi', 'korechi', 'dilam', 'dilo', 'dite', 'diyechi', 'paini', 'painai', 'asheni', 'ashe', 'bhai', 'vai', 'bhaiya', 'apu', 'ekhon', 'ekhono', 'abar', 'kintu', 'tahole', 'jonno', 'theke', 'ki', 'ei', 'oi', 'ota', 'eta', 'oita', 'eita', 'bondho', 'katse', 'katche', 'kete', 'bolen', 'bolun', 'den', 'dao', 'jante', 'chai', 'chacchi', 'lagbe', 'lage', 'parbo', 'parchi', 'pacchi', 'pachi', 'dekhao', 'dekho', 'uthano', 'uthabo', 'joma', 'niyom', 'somossa', 'kaj', 'na', 'ni', 'kom', 'kome', 'komche', 'bujhte', 'bujhlam', 'thik', 'khub', 'onek', 'ekta', 'kono', 'sob', 'shob', 'kothay', 'kmn', 'kemon', 'hoye', 'hoilo', 'gese', 'gelo', 'hoiche', 'dekhi', 'moto', 'jabe', 'jay', 'giyeche', 'gelam', 'korlam', 'kortesi', 'korteche', 'korche']);

const COMMON_WORDS = new Set(['find', 'give', 'like', 'have', 'what', 'with', 'from', 'they', 'will', 'would', 'there', 'about', 'please', 'could', 'should', 'which', 'where', 'while', 'been', 'were', 'your', 'mine', 'just', 'only', 'some', 'more', 'much', 'many', 'very', 'here', 'them', 'than', 'want', 'need', 'know', 'make', 'made', 'take', 'took', 'come', 'came', 'tell', 'told', 'said', 'look', 'sent', 'send', 'last', 'next', 'even', 'over', 'after', 'before', 'today', 'time', 'good', 'work', 'works', 'name', 'done', 'does', 'when', 'into', 'also', 'real', 'form', 'cost', 'fine', 'life', 'long', 'free', 'best', 'page', 'user', 'data', 'text', 'link', 'file', 'main', 'plan', 'game', 'week']);

function baseNormalize(raw) {
  let s = String(raw === null || raw === undefined ? '' : raw).normalize('NFKC').toLowerCase();
  s = s.replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
  s = s.replace(/[\u200b-\u200d\ufeff]/g, '');
  s = s.replace(/\bcan['’`]?t\b/g, 'can not').replace(/\bwon['’`]?t\b/g, 'will not').replace(/n['’`]t\b/g, ' not');
  s = s.replace(/৳/g, ' tk ').replace(/\$/g, ' usd ');
  s = s.replace(/[^\p{L}\p{N}\p{M}\s#@_-]/gu, ' ');
  s = s.replace(/(\p{L})\1{2,}/gu, '$1$1');
  return s.replace(/\s+/g, ' ').trim();
}

const PHRASE_LIST = PHRASES.map(([p, c]) => [baseNormalize(p), c]).sort((a, b) => b[0].length - a[0].length);
function applyPhrases(s) {
  let out = ` ${s} `;
  for (const [p, c] of PHRASE_LIST) {
    const needle = ` ${p} `;
    if (!out.includes(needle)) continue;
    out = out.split(needle).join(` ${c} `);
  }
  return out.trim().replace(/\s+/g, ' ');
}

const VARIANT_INDEX = new Map();
const FUZZY_POOL = [];
for (const [canon, variants] of Object.entries(VOCAB)) {
  for (const v of new Set([canon, ...variants])) {
    const n = baseNormalize(v);
    if (!n || n.includes(' ')) continue;
    if (!VARIANT_INDEX.has(n)) VARIANT_INDEX.set(n, canon);
  }
}
for (const v of VARIANT_INDEX.keys()) if (v.length >= 4 && !/^\d+$/.test(v)) FUZZY_POOL.push(v);

function levenshtein(a, b, max = 3) {
  if (a === b) return 0;
  const al = a.length, bl = b.length;
  if (Math.abs(al - bl) > max) return max + 1;
  const d = [];
  for (let i = 0; i <= al; i++) { d[i] = new Array(bl + 1); d[i][0] = i; }
  for (let j = 0; j <= bl; j++) d[0][j] = j;
  for (let i = 1; i <= al; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= bl; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2][j - 2] + 1);
      d[i][j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
  }
  return d[al][bl];
}
function trigrams(s) {
  const p = `  ${s} `;
  const set = new Set();
  for (let i = 0; i < p.length - 2; i++) set.add(p.slice(i, i + 3));
  return set;
}
function trigramSim(a, b) {
  const A = trigrams(a), B = trigrams(b);
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return (2 * inter) / (A.size + B.size || 1);
}
function tokenSetSim(aArr, bArr) {
  const A = new Set(aArr), B = new Set(bArr);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return (2 * inter) / (A.size + B.size);
}

const fuzzyCache = new Map();
function canonOf(tok) {
  if (VARIANT_INDEX.has(tok)) return VARIANT_INDEX.get(tok);
  if (fuzzyCache.has(tok)) return fuzzyCache.get(tok);
  let res = null;
  const len = tok.length;
  if (len >= 4 && len <= 24 && !COMMON_WORDS.has(tok) && !BANGLISH_MARKERS.has(tok) && /^[a-z]+$/.test(tok)) {
    const maxD = len <= 5 ? 1 : len <= 8 ? 2 : 3;
    let bestD = 99, bestSim = 0, best = null;
    for (const v of FUZZY_POOL) {
      if (Math.abs(v.length - len) > maxD) continue;
      if (v[0] !== tok[0] && len <= 5) continue;
      const d = levenshtein(tok, v, maxD);
      if (d > maxD) continue;
      if (d / Math.max(len, v.length) > 0.34) continue;
      const sim = trigramSim(tok, v);
      if (sim < 0.3) continue;
      if (d < bestD || (d === bestD && sim > bestSim)) { bestD = d; bestSim = sim; best = v; }
    }
    if (best) res = VARIANT_INDEX.get(best);
  }
  if (fuzzyCache.size > 5000) fuzzyCache.clear();
  fuzzyCache.set(tok, res);
  return res;
}

function tokenize(text) {
  const base = baseNormalize(text);
  const phrased = applyPhrases(base);
  const tokens = phrased.split(' ').filter(Boolean).slice(0, 80);
  const canon = [];
  for (const t of tokens) {
    if (t[0] === '#' || t[0] === '@') continue;
    const c = canonOf(t);
    if (c) canon.push(c);
  }
  return { baseTokens: base.split(' ').filter(Boolean), tokens, canon, recognized: canon.length };
}

function detectLanguage(raw, baseTokens, session) {
  const bn = (raw.match(/[\u0980-\u09FF]/g) || []).length;
  const letters = (raw.match(/\p{L}/gu) || []).length || 1;
  if (bn / letters > 0.25) return 'bn';
  let bl = 0;
  for (const t of baseTokens) if (BANGLISH_MARKERS.has(t)) bl++;
  if (bl >= 1 && bl / Math.max(1, baseTokens.length) >= 0.12) return 'bn';
  if (baseTokens.length <= 2 && session && session.lang) return session.lang;
  return 'en';
}

const ID_PAT = '([A-Za-z0-9_\\-]*\\d[A-Za-z0-9_\\-]*)';
const RX_CAMPAIGN = new RegExp('(?:campaign|camp|cmp|ad|ক্যাম্পেইন|ক্যাম্পেন)\\s*(?:id|no|number|নং)?\\s*[:#\\-]?\\s*#?\\s*' + ID_PAT, 'i');
const RX_ORDER = new RegExp('(?:order|ord|oder|অর্ডার)\\s*(?:id|no|number|নং)?\\s*[:#\\-]?\\s*#?\\s*' + ID_PAT, 'i');
const RX_BARE = /(?:^|\s)#([A-Za-z0-9_\-]{2,40})\b/;
const METHOD_MAP = [[/bkash|bikash|bkas|বিকাশ/i, 'bKash'], [/nagad|nogod|নগদ/i, 'Nagad'], [/usdt|trc20|erc20|bep20|solana|polygon|ton/i, 'USDT'], [/trx|tron/i, 'TRX'], [/gram/i, 'GRAM'], [/bnb|binance/i, 'BNB'], [/rocket|রকেট/i, 'Rocket']];

function extractEntities(raw) {
  const t = String(raw || '').replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
  const e = { campaignId: null, orderId: null, bareId: null, channel: null, amount: null, method: null, txId: null, timeRef: null };
  const ch = t.match(/@([A-Za-z][A-Za-z0-9_]{3,31})/);
  if (ch) e.channel = '@' + ch[1];
  const codeMatch = t.match(/\b((?:ORD|DEP|TRX|PAY|CHN|TKT)-[A-Z0-9]{4,10})\b/i);
  if (codeMatch) {
    const code = codeMatch[1].toUpperCase();
    e.bareId = code;
    if (code.startsWith('ORD-')) e.campaignId = code;
    if (code.startsWith('DEP-') || code.startsWith('TRX-')) e.txId = code;
  }
  let m = t.match(RX_ORDER); if (m) e.orderId = m[1];
  m = t.match(RX_CAMPAIGN); if (m && m[1] !== e.orderId) e.campaignId = m[1];
  m = t.match(RX_BARE); if (m && /\d/.test(m[1])) e.bareId = m[1];
  m = t.match(/(?:tk|taka|bdt|usd|usdt|৳|\$)\s*(\d[\d,]*(?:\.\d+)?)/i) || t.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:tk|taka|bdt|usd|usdt|৳|\$|টাকা)/i);
  if (m) e.amount = num(m[1].replace(/,/g, ''));
  for (const [rx, name] of METHOD_MAP) if (rx.test(t)) { e.method = name; break; }
  m = t.match(/\b(?:trx|txn|txid|tx|trxid)[\s:#\-]*([A-Za-z0-9]{6,})/i); if (m) e.txId = m[1];
  let tr = null;
  if (/\b(today|aj|ajke)\b|আজ/i.test(t)) tr = { label: 'today', hours: 24 };
  else if (/\b(yesterday|gotokal)\b|গতকাল/i.test(t)) tr = { label: 'yesterday', hours: 48 };
  m = t.match(/(\d+)\s*(?:hours?|hrs?|h\b|ghonta|ঘন্টা|ঘণ্টা)/i); if (m) tr = { label: `${m[1]} hours`, hours: Number(m[1]) };
  m = t.match(/(\d+)\s*(?:days?|din|দিন)/i); if (m) tr = { label: `${m[1]} days`, hours: Number(m[1]) * 24 };
  e.timeRef = tr;
  return e;
}
const hasEntity = (e) => !!(e.campaignId || e.orderId || e.bareId || e.channel || e.amount || e.method || e.txId);

const INTENTS = {
  AD_REJECTION: { sat: 5, tokens: { reject: 4, ad: 2, campaign: 2, approve: 1.5, review: 1.2, flag: 2, why: 0.8, rule: 0.5 }, combos: [[['reject', 'ad'], 1.5], [['reject', 'campaign'], 1.5], [['why', 'reject'], 1], [['not', 'approve'], 2.5], [['flag', 'ad'], 1.5]], roleBoost: { advertiser: 1, publisher: -2 } },
  POST_TERMINATED: { sat: 5, tokens: { terminate: 4, post: 2.5, order: 1.5, remove: 1.5, why: 0.8, early: 0.5, reject: 1 }, combos: [[['post', 'terminate'], 2], [['order', 'terminate'], 2], [['post', 'remove'], 1.5], [['post', 'reject'], 1.5], [['ad', 'terminate'], 1.5]], roleBoost: { publisher: 1, advertiser: 0.5 } },
  VIEW_DISPUTE: { sat: 5, tokens: { view: 4, less: 1.5, missing: 1, count: 1, why: 0.5, member: 0.8, order: 0.5, campaign: 0.5, notdone: 0.5 }, combos: [[['view', 'less'], 2.5], [['view', 'missing'], 2], [['view', 'not'], 0.8], [['view', 'count'], 1]] },
  PAYOUT_DELAY: { sat: 5, tokens: { withdraw: 4, pending: 2, delay: 2.2, when: 1.2, missing: 1.2, payment: 1, money: 0.8, notdone: 1, bkash: 0.5, nagad: 0.5, crypto: 0.5, rocket: 0.5, hour: 0.5, day: 0.8, early: 0.8 }, combos: [[['withdraw', 'pending'], 2], [['withdraw', 'delay'], 2], [['withdraw', 'missing'], 1.8], [['payment', 'missing'], 1.2], [['withdraw', 'when'], 1.2], [['withdraw', 'notdone'], 1.5], [['payment', 'pending'], 1.2]], roleBoost: { publisher: 1 } },
  DEPOSIT_MISSING: { sat: 5, tokens: { deposit: 4, missing: 1.8, money: 1, payment: 1.5, pending: 1, notdone: 1, bkash: 0.7, nagad: 0.7, crypto: 0.7, rocket: 0.7, refund: 1 }, combos: [[['deposit', 'missing'], 2.5], [['deposit', 'pending'], 1.5], [['deposit', 'notdone'], 1.5], [['payment', 'missing'], 1.5], [['money', 'missing'], 1.5], [['bkash', 'missing'], 1], [['nagad', 'missing'], 1]], roleBoost: { advertiser: 1 } },
  BOT_ADMIN_LOST: { sat: 5.5, tokens: { bot: 2.5, admin: 1.2, permission: 2.5, remove: 2, missing: 0.8, problem: 1, channel: 0.5, not: 0.3 }, combos: [[['bot', 'admin'], 3.5], [['bot', 'permission'], 2.5], [['bot', 'remove'], 3], [['bot', 'missing'], 1.5], [['admin', 'remove'], 1.5], [['bot', 'problem'], 1]], roleBoost: { publisher: 1, advertiser: -1.5 } },
  ESCROW_LOCKED: { sat: 5, tokens: { escrow: 5, lock: 2.5, money: 0.8, balance: 1, why: 0.5, pending: 0.8, refund: 1.2 }, combos: [[['balance', 'lock'], 2.5], [['money', 'lock'], 2.5], [['escrow', 'why'], 1], [['escrow', 'refund'], 1.5]] },
  CHANNEL_HEALTH: { sat: 5, tokens: { channel: 3, member: 2.5, health: 3.5, check: 1, count: 1.5, live: 1, status: 1, problem: 0.8 }, combos: [[['channel', 'check'], 2], [['channel', 'member'], 2], [['channel', 'status'], 2.5], [['channel', 'health'], 2], [['member', 'count'], 1.5], [['member', 'less'], 1.5]], roleBoost: { publisher: 1, advertiser: -2 } },
  RULES_COMPLIANCE: { sat: 5, tokens: { rule: 4.5, allowed: 2.5, prohibited: 3, how: 0.3 }, combos: [[['rule', 'ad'], 1], [['allowed', 'post'], 1.5], [['allowed', 'ad'], 1.5], [['prohibited', 'ad'], 1.5], [['prohibited', 'post'], 1.5], [['allowed', 'not'], 1]] },
  ACCOUNT_STATUS: { sat: 5, tokens: { account: 3, status: 2, suspend: 3.5, verify: 3, check: 0.6, why: 0.4, problem: 0.5 }, combos: [[['account', 'status'], 2.5], [['account', 'suspend'], 3], [['account', 'verify'], 2], [['why', 'suspend'], 2]] },
  WALLET_BALANCE: { sat: 4.5, tokens: { balance: 4, money: 1.2, check: 1, count: 0.8 }, combos: [[['balance', 'check'], 1.5], [['count', 'money'], 2], [['count', 'balance'], 1.5]] },
  ORDER_CAMPAIGN_STATUS: { sat: 5, tokens: { campaign: 2.5, order: 3, status: 2, progress: 2.5, check: 0.8, ad: 0.8, live: 1.5 }, combos: [[['order', 'status'], 2], [['campaign', 'status'], 2], [['order', 'progress'], 2], [['campaign', 'progress'], 2], [['order', 'check'], 1]] },
  HUMAN_REQUEST: { sat: 5, tokens: { human: 4, talk: 1.5, admin: 1.2, complain: 2.5 }, combos: [[['talk', 'human'], 2.5], [['talk', 'admin'], 3], [['human', 'admin'], 1], [['complain', 'admin'], 1.5]] },
  GREETING_HELP: { sat: 4.5, tokens: { greet: 4.5, help: 2.5, menu: 3.5 }, combos: [] },
  THANKS_CLOSING: { sat: 4.5, tokens: { thanks: 5 }, combos: [] },
  FOLLOW_UP_CLARIFICATION: { sat: 5, tokens: { followup: 4, that: 2, why: 1, again: 1 }, combos: [[['that', 'why'], 1.5], [['followup', 'that'], 1]] },
};
const INTENT_EXAMPLES = {
  AD_REJECTION: [['why', 'ad', 'reject'], ['campaign', 'reject', 'why'], ['ad', 'not', 'approve']],
  POST_TERMINATED: [['why', 'post', 'terminate'], ['order', 'terminate'], ['post', 'remove']],
  VIEW_DISPUTE: [['view', 'less'], ['view', 'missing'], ['why', 'view', 'less']],
  PAYOUT_DELAY: [['withdraw', 'pending'], ['withdraw', 'delay', 'when'], ['payment', 'missing', 'withdraw']],
  DEPOSIT_MISSING: [['deposit', 'missing'], ['money', 'missing', 'deposit'], ['payment', 'pending', 'deposit']],
  BOT_ADMIN_LOST: [['bot', 'admin', 'remove'], ['bot', 'permission'], ['bot', 'admin', 'missing']],
  ESCROW_LOCKED: [['escrow', 'lock'], ['balance', 'lock', 'why'], ['money', 'lock']],
  CHANNEL_HEALTH: [['channel', 'health'], ['channel', 'member', 'count'], ['channel', 'status', 'check']],
  RULES_COMPLIANCE: [['rule', 'ad'], ['allowed', 'post'], ['prohibited', 'ad']],
  ACCOUNT_STATUS: [['account', 'status'], ['account', 'suspend', 'why'], ['verify', 'account']],
  WALLET_BALANCE: [['balance', 'check'], ['count', 'money', 'balance']],
  ORDER_CAMPAIGN_STATUS: [['order', 'status'], ['campaign', 'progress'], ['order', 'progress', 'check']],
  HUMAN_REQUEST: [['talk', 'human'], ['talk', 'admin']],
  GREETING_HELP: [['greet'], ['help'], ['menu']],
  THANKS_CLOSING: [['thanks']],
  FOLLOW_UP_CLARIFICATION: [['followup', 'that'], ['that', 'why']],
};
const SOCIAL_INTENTS = new Set(['GREETING_HELP', 'THANKS_CLOSING']);
const NO_GATE_INTENTS = new Set(['GREETING_HELP', 'THANKS_CLOSING', 'RULES_COMPLIANCE', 'WALLET_BALANCE']);
const PROBLEM_INTENTS = new Set(['AD_REJECTION', 'POST_TERMINATED', 'VIEW_DISPUTE', 'PAYOUT_DELAY', 'DEPOSIT_MISSING', 'BOT_ADMIN_LOST', 'ESCROW_LOCKED']);

function scoreIntent(name, set, canonArr, role) {
  const def = INTENTS[name];
  let raw = 0;
  for (const [t, w] of Object.entries(def.tokens)) if (set.has(t)) raw += w;
  for (const [pair, w] of def.combos) if (pair.every((t) => set.has(t))) raw += w;
  if (raw > 0 && def.roleBoost && def.roleBoost[role]) raw += def.roleBoost[role];
  let best = 0;
  for (const ex of INTENT_EXAMPLES[name] || []) best = Math.max(best, tokenSetSim(canonArr, ex));
  if (best >= 0.5 && raw > 0) raw += 1.2 * best;
  raw = Math.max(0, raw);
  return { intent: name, raw, norm: Math.min(1, raw / def.sat) };
}

function frustrationScore(text, set, canonArr, ctxRepeat) {
  let f = 0;
  f += canonArr.filter((c) => c === 'angry').length * 2;
  if (set.has('again')) f += 1;
  if ((text.match(/!/g) || []).length >= 3) f += 1;
  const letters = (text.match(/[A-Za-z]/g) || []);
  if (letters.length >= 12 && letters.filter((c) => c === c.toUpperCase()).length / letters.length > 0.7) f += 1;
  if (ctxRepeat) f += 1;
  return f;
}

function analyze(rawText, session) {
  const text = sanitizeInput(rawText, 800);
  const entities = extractEntities(text);
  const tk = tokenize(text);
  const set = new Set(tk.canon);
  const role = session ? session.role : null;
  let ranked = Object.keys(INTENTS).map((n) => scoreIntent(n, set, tk.canon, role));
  const strongOther = ranked.some((r) => !SOCIAL_INTENTS.has(r.intent) && r.intent !== 'FOLLOW_UP_CLARIFICATION' && r.norm >= 0.5);
  if (strongOther) ranked.forEach((r) => { if (SOCIAL_INTENTS.has(r.intent)) r.norm *= 0.2; if (r.intent === 'FOLLOW_UP_CLARIFICATION') r.norm *= 0.3; });
  ranked.sort((a, b) => b.norm - a.norm);
  const top = ranked[0], second = ranked[1];
  let confidence = top.raw === 0 ? 0 : Math.round(top.norm * 100);
  if (second && second.norm > 0.5 && second.norm >= top.norm * 0.85 && second.norm > 0) confidence = Math.round(confidence * 0.85);
  let intent = top.intent;
  const ctx = session && session.ctx && Date.now() - session.ctx.ts < POLICY.CONTEXT_TTL_MS ? session.ctx : null;
  let inherited = false;
  const followTok = set.has('followup') || set.has('that') || set.has('again');
  if (ctx && ctx.intent && !SOCIAL_INTENTS.has(top.intent) && top.intent !== 'HUMAN_REQUEST') {
    const weak = confidence < POLICY.CONFIDENCE_THRESHOLD;
    if (top.intent === 'FOLLOW_UP_CLARIFICATION' || (weak && (hasEntity(entities) || followTok || (tk.tokens.length <= 4 && tk.recognized > 0)))) {
      intent = ctx.intent; confidence = Math.max(confidence, 78); inherited = true;
    }
  } else if (top.intent === 'FOLLOW_UP_CLARIFICATION' && !ctx) {
    confidence = Math.min(confidence, 40);
  }
  const repeat = !!(ctx && ctx.intent === intent && PROBLEM_INTENTS.has(intent) && set.has('again'));
  const lang = detectLanguage(text, tk.baseTokens, session);
  return {
    text, lang, tokens: tk.tokens, canon: tk.canon, recognizedCount: tk.recognized, entities, ranked: ranked.slice(0, 4),
    intent, confidence, inherited, topIntentRaw: top.intent,
    frustration: frustrationScore(text, set, tk.canon, repeat),
  };
}

function updateContext(session, a, facts) {
  if (!session) return;
  if (SOCIAL_INTENTS.has(a.intent) || a.intent === 'HUMAN_REQUEST' || a.intent === 'FOLLOW_UP_CLARIFICATION') return;
  const prev = session.ctx && Date.now() - session.ctx.ts < POLICY.CONTEXT_TTL_MS ? session.ctx.entities : {};
  const e = a.entities || {};
  const fe = (facts && facts.entities) || {};
  session.ctx = {
    intent: a.intent, ts: Date.now(),
    entities: {
      campaignId: fe.campaignId || e.campaignId || prev.campaignId || null,
      orderId: fe.orderId || e.orderId || prev.orderId || null,
      channel: fe.channel || e.channel || prev.channel || null,
      amount: e.amount || prev.amount || null,
      method: e.method || prev.method || null,
    },
  };
  session.ctx.campaignId = session.ctx.entities.campaignId;
  session.ctx.orderId = session.ctx.entities.orderId;
}

const RULE_BOOK = {
  advertiser: [
    '🚫 No adult / 18+ / escort / nudity content.',
    '🎰 No gambling, betting, casino, lottery or "ludo earning" promotions.',
    '⚠️ No scams, fake guarantees, "double your money", HYIP, Ponzi or misleading profit claims.',
    '🔗 Links must be safe HTTPS pages — no phishing, malware, APK/redirect traps or hidden shorteners.',
    '©️ No copyrighted / pirated material or misuse of brand names and logos.',
    '💊 No illegal goods, drugs, weapons, hacking / cracking services or counterfeit products.',
    '🖼 Custom Ad banners must be exactly 640×360 px, sharp and match the landing page.',
    '💰 Wallet balance must cover the selected package price when launching a campaign.',
    '🔒 Rejected campaigns are refunded back to your available wallet balance.',
  ],
  publisher: [
    '🤖 @sr_adpub_bot must stay an Admin in every connected channel/group with Post & Delete permissions.',
    '👥 Only real, organic audiences — fake / purchased / bot subscribers or view manipulation lead to termination.',
    `⏱ Never delete or edit an ad post before its required live time (default ${POLICY.MIN_POST_LIVE_HOURS}h or the campaign package duration).`,
    '🚫 Groups & private channels only support Day-only packages.',
    `💸 Payouts are normally processed within 2–${POLICY.PAYOUT_SLA_HOURS}h and always within ${POLICY.PAYOUT_ESCALATION_HOURS}h of the request.`,
    '🔒 Completed campaign rewards credit directly to your withdrawable BDT balance.',
    '🧾 Disconnecting a property triggers a 24h reconnect cooldown.',
  ],
};
const PROHIBITED_TOPICS = [
  [/adult|18\+|porn|nude|sex|escort|nsfw/i, 'Adult / 18+ content'],
  [/gambl|bet\b|betting|casino|lottery|satta|ludo|1xbet|jua/i, 'Gambling / betting'],
  [/scam|fraud|double (?:your )?money|hyip|ponzi|guarantee(?:d)? profit|get rich/i, 'Scams / misleading profit claims'],
  [/drug|weapon|hack|crack|counterfeit|illegal/i, 'Illegal goods or services'],
  [/pirat|copyright|torrent|leaked/i, 'Copyrighted / pirated material'],
  [/apk|phishing|malware|shortener|bit\.ly/i, 'Unsafe / disguised links'],
];

const REJECTION_CATEGORIES = [
  { id: 'adult', rx: /adult|18\+|nsfw|porn|sex|nude|escort/i,
    cause: X('The reviewer flagged adult / 18+ material, which is strictly prohibited on SR AdNet.', 'রিভিউয়ার আপনার বিজ্ঞাপনে প্রাপ্তবয়স্ক / ১৮+ কন্টেন্ট পেয়েছেন, যা SR AdNet-এ সম্পূর্ণ নিষিদ্ধ।'),
    steps: [X('Remove every adult word, image and link from the ad text and banner.', 'বিজ্ঞাপনের টেক্সট, ব্যানার ও লিংক থেকে সব ১৮+ শব্দ বা ছবি সরিয়ে ফেলুন।'), X('Create a new campaign with family-safe wording and a clean banner.', 'পরিচ্ছন্ন ভাষা ও ব্যানার দিয়ে নতুন ক্যাম্পেইন তৈরি করুন।'), X('Submit again — new campaigns are reviewed automatically.', 'পুনরায় সাবমিট করুন — নতুন ক্যাম্পেইন রিভিউ করা হবে।')] },
  { id: 'gambling', rx: /gambl|bet\b|betting|casino|lottery|satta|ludo|1xbet|jua/i,
    cause: X('Gambling / betting promotions are not allowed on the network.', 'জুয়া বা বেটিং সংক্রান্ত কোনো প্রচারণা নেটওয়ার্কে অনুমোদিত নয়।'),
    steps: [X('Remove betting, casino or lottery wording and links.', 'বেটিং, ক্যাসিনো বা লটারি সংক্রান্ত শব্দ ও লিংক সরিয়ে দিন।'), X('Promote a different, policy-compliant product or service.', 'নীতিমালাসম্মত অন্য কোনো পণ্য বা সার্ভিস প্রচার করুন।'), X('Re-submit the corrected campaign.', 'সংশোধন করে ক্যাম্পেইন আবার সাবমিট করুন।')] },
  { id: 'scam', rx: /scam|fraud|misleading|fake|guarantee|double.*money|invest|ponzi|hyip|profit|earn.*daily/i,
    cause: X('The ad contains misleading or unrealistic claims (guaranteed profit, doubling money, etc.).', 'বিজ্ঞাপনে বিভ্রান্তিকর বা অবাস্তব দাবি (যেমন নিশ্চিত লাভ, টাকা দ্বিগুণ ইত্যাদি) রয়েছে।'),
    steps: [X('Delete any guarantee or "earn daily / double money" claims.', '"নিশ্চিত লাভ", "দৈনিক আয়", "টাকা দ্বিগুণ" জাতীয় দাবি মুছে দিন।'), X('Describe only what your product honestly offers.', 'আপনার পণ্য বা সার্ভিস প্রকৃতপক্ষে যা দেয় শুধু তাই লিখুন।'), X('Re-submit the ad for review.', 'রিভিউয়ের জন্য বিজ্ঞাপনটি পুনরায় সাবমিট করুন।')] },
  { id: 'link', rx: /link|url|domain|shorten|bit\.ly|phishing|malware|redirect|apk|http/i,
    cause: X('The destination link was flagged as unsafe, redirected, shortened or unreachable.', 'গন্তব্য লিংকটি অনিরাপদ, রিডাইরেক্ট, শর্টনার বা অকার্যকর হিসেবে চিহ্নিত হয়েছে।'),
    steps: [X('Open the link yourself and confirm it loads over HTTPS without redirects.', 'লিংকটি নিজে খুলে দেখুন HTTPS-এ সরাসরি লোড হয় কি না।'), X('Use your real Telegram channel/group link or clean HTTPS page.', 'শর্টনার বা APK ছাড়া আসল চ্যানেল বা ল্যান্ডিং লিংক দিন।'), X('Update the campaign link and re-submit.', 'ক্যাম্পেইনের লিংক আপডেট করে পুনরায় সাবমিট করুন।')] },
  { id: 'copyright', rx: /copyright|trademark|pirat|brand|dmca|logo/i,
    cause: X('The creative uses copyrighted or branded material you do not own.', 'বিজ্ঞাপনে কপিরাইটযুক্ত বা অন্য ব্র্যান্ডের উপাদান ব্যবহার করা হয়েছে।'),
    steps: [X('Replace the image/text with original or licensed material.', 'নিজস্ব বা অনুমোদিত ছবি ও টেক্সট ব্যবহার করুন।'), X('Remove other brands\' logos and names.', 'অন্য ব্র্যান্ডের লোগো ও নাম সরিয়ে দিন।'), X('Submit again.', 'পুনরায় সাবমিট করুন।')] },
  { id: 'illegal', rx: /illegal|drug|weapon|hack|crack|illicit|counterfeit|prohibited/i,
    cause: X('The ad promotes illegal or restricted goods / services.', 'বিজ্ঞাপনে অবৈধ বা নিষিদ্ধ পণ্য/সার্ভিস প্রচার করা হয়েছে।'),
    steps: [X('Remove the restricted offer completely.', 'নিষিদ্ধ অফারটি সম্পূর্ণভাবে বাদ দিন।'), X('Only advertise legal products/services.', 'শুধুমাত্র বৈধ পণ্য বা সার্ভিসের বিজ্ঞাপন দিন।'), X('If you believe this is a mistake, talk to a live agent.', 'ভুলবশত হয়ে থাকলে লাইভ এজেন্টের সাথে কথা বলুন।')] },
  { id: 'quality', rx: /quality|blur|low.?res|banner|image|spelling|text.?heavy|unreadable|creative/i,
    cause: X('The creative quality was too low (blurry, unreadable or wrong banner dimensions).', 'ব্যানার বা টেক্সটের মান কম (ঝাপসা, অস্পষ্ট বা ভুল সাইজের ব্যানার)।'),
    steps: [X('Upload a sharp 640×360 banner with short readable text.', 'পরিষ্কার ৬৪০×৩৬০ ব্যানার ও সহজবোধ্য টেক্সট আপলোড করুন।'), X('Check spelling and make sure it matches the destination.', 'বানান যাচাই করুন এবং গন্তব্যের সাথে সামঞ্জস্য রাখুন।'), X('Re-submit.', 'পুনরায় সাবমিট করুন।')] },
  { id: 'budget', rx: /budget|minimum|balance|insufficient|fund/i,
    cause: X('The budget was below the minimum or your balance could not cover it.', 'বাজেট ন্যূনতম সীমার নিচে ছিল অথবা আপনার ব্যালেন্স পর্যাপ্ত ছিল না।'),
    steps: [X('Top up your wallet so the available balance covers the full package price.', 'ওয়ালেটে পর্যাপ্ত টাকা ডিপোজিট করুন।'), X('Select a package within your balance.', 'আপনার ব্যালেন্স অনুযায়ী প্যাকেজ বেছে নিন।'), X('Re-submit the campaign.', 'ক্যাম্পেইনটি পুনরায় সাবমিট করুন।')] },
  { id: 'targeting', rx: /target|category|audience|mismatch|language|geo/i,
    cause: X('The targeting or category does not match the ad content.', 'টার্গেটিং বা ক্যাটাগরি বিজ্ঞাপনের বিষয়বস্তুর সাথে মিলছে না।'),
    steps: [X('Pick the platform (Channel/Group) that matches your ad.', 'বিজ্ঞাপনের উপযোগী প্ল্যাটফর্ম (চ্যানেল/গ্রুপ) নির্বাচন করুন।'), X('Align language and audience with the ad text.', 'বিজ্ঞাপনের ভাষা ও অডিয়েন্সের মধ্যে সামঞ্জস্য রাখুন।'), X('Re-submit.', 'পুনরায় সাবমিট করুন।')] },
];
const REJECTION_GENERIC = {
  cause: X('The reviewer flagged a policy violation on this campaign (see the exact note above).', 'রিভিউয়ার এই ক্যাম্পেইনে নীতিমালা লঙ্ঘন পেয়েছেন (উপরে উল্লেখিত কারণ দেখুন)।'),
  steps: [X('Read the reviewer note carefully and fix exactly that item.', 'রিভিউয়ারের নোট ভালোভাবে পড়ে সেই বিষয়টি সংশোধন করুন।'), X('Check the Advertiser Rules & Compliance page.', 'Advertiser Rules & Compliance নিয়মাবলি দেখে নিন।'), X('Re-submit; if still unclear, talk to a live agent.', 'পুনরায় সাবমিট করুন; বুঝতে সমস্যা হলে লাইভ এজেন্টের সাথে কথা বলুন।')],
};
const classifyRejection = (text) => REJECTION_CATEGORIES.find((c) => c.rx.test(text)) || null;

const TERMINATION_CAUSES = {
  bot_admin_lost: {
    cause: X('Our bot (@sr_adpub_bot) lost admin rights in your channel/group, so the system could not verify or keep the ad post — the order was stopped automatically.', 'আপনার চ্যানেল বা গ্রুপে @sr_adpub_bot বটের অ্যাডমিন পারমিশন চলে গিয়েছিল, তাই সিস্টেম পোস্ট যাচাই করতে পারেনি এবং অর্ডারটি স্বয়ংক্রিয়ভাবে বন্ধ হয়েছে।'),
    steps: [X('Open the channel → Administrators → add @sr_adpub_bot as admin.', 'চ্যানেল → Administrators → @sr_adpub_bot বটটিকে অ্যাডমিন করুন।'), X('Enable Post and Delete messages permissions.', 'Post এবং Delete messages পারমিশন চালু করুন।'), X('Use "Channels & Group Health" to re-check, then wait for new orders.', '"Channels & Group Health" বাটনে চেপে রিয়েল-টাইম চেক করুন।')] },
  deleted_early: {
    cause: X('The ad post was deleted or edited before the required live time, so the order was terminated and earnings for it are not released.', 'নির্ধারিত সময়ের আগেই বিজ্ঞাপন পোস্টটি ডিলিট বা এডিট করা হয়েছে, তাই অর্ডার বাতিল হয়েছে এবং এর পেমেন্ট রিলিজ হয়নি।'),
    steps: [X('Never delete or edit an ad post before its live time ends.', 'অর্ডার সম্পূর্ণ না হওয়া পর্যন্ত কখনোই বিজ্ঞাপন পোস্ট ডিলিট বা এডিট করবেন না।'), X('Check the order\'s required live hours in the evidence above.', 'উপরের প্রমাণে অর্ডারের নির্ধারিত সময় দেখে নিন।'), X('If it was deleted by mistake, talk to a live agent with proof.', 'ভুলবশত ডিলিট হয়ে থাকলে প্রমাণসহ লাইভ এজেন্টের সাথে কথা বলুন।')] },
  traffic_fraud: {
    cause: X('Our system detected suspicious / non-organic traffic (fake members or inflated views) on this order.', 'সিস্টেম এই অর্ডারে সন্দেহজনক বা নন-অর্গানিক ট্রাফিক (ভুয়া মেম্বার বা ফেক ভিউ) শনাক্ত করেছে।'),
    steps: [X('Stop any bought members or view boosting immediately.', 'কেনা মেম্বার বা কৃত্রিম ভিউ বুস্ট অবিলম্বে বন্ধ করুন।'), X('Keep your audience organic — repeated cases risk account suspension.', 'চ্যানেলে অর্গানিক অডিয়েন্স রাখুন — বারবার ঘটলে অ্যাকাউন্ট সাসপেন্ড হতে পারে।'), X('If you believe this is wrong, request a live agent review.', 'ভুল মনে করলে লাইভ এজেন্টের মাধ্যমে রিভিউ অনুরোধ করুন।')] },
  content_violation: {
    cause: X('The order was stopped because the post or channel content broke the platform rules.', 'পোস্ট বা চ্যানেলের কন্টেন্ট প্ল্যাটফর্মের নীতিমালা ভঙ্গ করায় অর্ডারটি বন্ধ করা হয়েছে।'),
    steps: [X('Read Publisher Rules & Compliance.', 'Publisher Rules & Compliance নিয়মাবলি পড়ুন।'), X('Remove prohibited content from the channel.', 'চ্যানেল থেকে নিষিদ্ধ কন্টেন্ট সরিয়ে ফেলুন।'), X('Contact a live agent if you need a review.', 'রিভিউয়ের প্রয়োজন হলে লাইভ এজেন্টের সাথে যোগাযোগ করুন।')] },
  advertiser_cancel: {
    cause: X('The advertiser cancelled / paused the campaign, which ended this order.', 'অ্যাডভার্টাইজার ক্যাম্পেইনটি বাতিল বা স্থগিত করায় এই অর্ডারটি শেষ হয়েছে।'),
    steps: [X('Nothing is wrong with your channel — new orders will continue to arrive.', 'আপনার চ্যানেলে কোনো সমস্যা নেই — নতুন অর্ডার আসতে থাকবে।'), X('Check Withdrawal & Payout for any partial payment.', 'কোনো আংশিক পেমেন্ট থাকলে Withdrawal & Payout সেকশনে দেখুন।')] },
  budget_done: {
    cause: X('The campaign budget or target was fully delivered, so the order completed normally.', 'ক্যাম্পেইনের লক্ষ্য বা বাজেট সম্পূর্ণ হওয়ায় অর্ডারটি স্বাভাবিকভাবে শেষ হয়েছে।'),
    steps: [X('Your reward credits directly to your available balance after verification.', 'যাচাইয়ের পর আপনার আয় সরাসরি মূল ব্যালেন্সে যুক্ত হয়।')] },
  channel_unavailable: {
    cause: X('The channel/group became unavailable (deleted, private or the bot was removed).', 'চ্যানেল বা গ্রুপটি অনুপলব্ধ হয়েছে (ডিলিট, প্রাইভেট বা বট রিমুভ করা হয়েছে)।'),
    steps: [X('Make sure the channel exists and @sr_adpub_bot is an admin.', 'চ্যানেলটি সচল আছে এবং @sr_adpub_bot অ্যাডমিন হিসেবে আছে তা নিশ্চিত করুন।'), X('Re-add the bot with Post & Delete permissions.', 'Post ও Delete পারমিশনসহ বটটিকে পুনরায় যুক্ত করুন।')] },
};
function classifyTermination(reasonText, order, live, ch) {
  const t = String(reasonText || '');
  if ((live && live.reachable === false && ch) || /channel.*(delet|ban|private|unavailable|not found)/i.test(t)) return 'channel_unavailable';
  if (/bot.*(admin|permission|remov|kick)|admin.*lost|permission|not.?admin/i.test(t) || (live && live.reachable && !live.ok && live.botStatus !== 'unknown')) return 'bot_admin_lost';
  if (/fake|non.?organic|bot.?traffic|spike|manipul|inflat|fraud|suspicious/i.test(t)) return 'traffic_fraud';
  if (/delet|early|edit|removed.*post|manual/i.test(t) || (order.postDeletedAt && order.startedAt && order.postDeletedAt - order.startedAt < order.minLiveHours * 3600000)) return 'deleted_early';
  if (/violat|polic|content|rule|illegal|prohibit/i.test(t)) return 'content_violation';
  if (/advertiser|cancel|paused/i.test(t)) return 'advertiser_cancel';
  if (/budget|exhaust|target.*(reach|met)|complete/i.test(t)) return 'budget_done';
  return null;
}

function mkFacts(intent, extra = {}) {
  return Object.assign({ intent, found: false, headline: null, evidence: [], rootCause: null, steps: [], anomalies: [], warnings: [], notes: [], options: [], entities: {}, error: null, roleMismatch: false }, extra);
}
const anomaly = (code, en, bn) => ({ code, text: X(en, bn) });
function activeRole(session, profile) {
  if (session && session.role === 'advertiser' && profile.advertiser) return 'advertiser';
  if (session && session.role === 'publisher' && profile.publisher) return 'publisher';
  return profile.advertiser ? 'advertiser' : profile.publisher ? 'publisher' : null;
}
const statusIcon = (s) => (statusIn(s, 'completed') ? '✅' : statusIn(s, 'pending') ? '⏳' : statusIn(s, 'active') ? '🟢' : statusIn(s, 'rejected') || statusIn(s, 'terminated') || statusIn(s, 'failed') ? '❌' : statusIn(s, 'suspended') ? '⛔' : '•');
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
const idMatch = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const campMatch = (c, wantId) => idMatch(c.id, wantId) || idMatch(c.adCode, wantId);
const orderMatch = (o, wantId) => idMatch(o.id, wantId) || idMatch(o.adCode, wantId);

async function gatherFacts(a, session, profile) {
  try {
    switch (a.intent) {
      case 'AD_REJECTION': return await factsAdRejection(a, session, profile);
      case 'POST_TERMINATED': return await factsPostTerminated(a, session, profile);
      case 'VIEW_DISPUTE': return await factsViewDispute(a, session, profile);
      case 'PAYOUT_DELAY': return await factsPayout(a, session, profile);
      case 'DEPOSIT_MISSING': return await factsDeposit(a, session, profile);
      case 'BOT_ADMIN_LOST': return await factsChannels(a, session, profile, true);
      case 'CHANNEL_HEALTH': return await factsChannels(a, session, profile, false);
      case 'ESCROW_LOCKED': return await factsEscrow(a, session, profile);
      case 'RULES_COMPLIANCE': return factsRules(a, session, profile);
      case 'ACCOUNT_STATUS': return factsAccount(a, session, profile);
      case 'WALLET_BALANCE': return await factsWallet(a, session, profile);
      case 'ORDER_CAMPAIGN_STATUS': return await factsOrdersCampaigns(a, session, profile);
      case 'LEDGER': return await factsLedger(a, session, profile);
      default: return mkFacts(a.intent);
    }
  } catch (e) {
    log.error(`gatherFacts(${a.intent}) failed: ${errMsg(e)}`);
    return mkFacts(a.intent, { error: errMsg(e) });
  }
}

async function factsAdRejection(a, session, profile) {
  const f = mkFacts('AD_REJECTION');
  if (!profile.advertiser) {
    f.roleMismatch = true;
    f.notes.push(X('Ad rejections apply to Advertiser accounts, and your account is registered as a Publisher.', 'বিজ্ঞাপন বাতিলের বিষয়টি অ্যাডভার্টাইজার অ্যাকাউন্টের জন্য; আপনার অ্যাকাউন্টটি পাবলিশার হিসেবে নিবন্ধিত।'));
    return f;
  }
  const campaigns = await getCampaigns(profile);
  const wantId = a.entities.campaignId || a.entities.bareId || (a.inherited && session && session.ctx && session.ctx.campaignId) || a.forcedId || null;
  let target = null, missingReq = false;
  if (wantId) { target = campaigns.find((c) => campMatch(c, wantId)) || null; if (!target) missingReq = true; }
  const rejected = campaigns.filter((c) => statusIn(c.status, 'rejected'));
  if (!target && !missingReq) target = rejected[0] || null;
  f.options = rejected.filter((c) => (!target || c.id !== target.id) && c.id.length <= 45).slice(0, 5).map((c) => ({ text: `❌ ${clip(c.adCode, 14)} ${clip(c.title, 20)}`, cb: `a:rej:${c.id}`, style: 'danger' }));
  if (missingReq) {
    f.evidence.push(kv('Requested campaign', wantId), kv('Result', 'Not found under your account'));
    f.rootCause = X(`I could not find campaign ${wantId} under your advertiser account, so I cannot show details for it.`, `আপনার অ্যাডভার্টাইজার অ্যাকাউন্টে ${wantId} ক্যাম্পেইনটি খুঁজে পাওয়া যায়নি, তাই বিস্তারিত দেখানো যাচ্ছে না।`);
    f.steps = [X('Double-check the campaign ID (ORD-XXXXXX) in your dashboard.', 'আপনার ড্যাশবোর্ডে ক্যাম্পেইন আইডি (ORD-XXXXXX) পুনরায় যাচাই করুন।'), X('Or tap "Why Was My Ad Rejected?" to list your rejected campaigns.', 'অথবা "Why Was My Ad Rejected?" বাটনে ট্যাপ করে বাতিল হওয়া ক্যাম্পেইনের তালিকা দেখুন।')];
    return f;
  }
  if (!target) {
    f.found = true;
    f.evidence.push(kv('Campaigns on account', campaigns.length));
    const counts = {};
    campaigns.forEach((c) => { counts[c.status] = (counts[c.status] || 0) + 1; });
    if (campaigns.length) f.evidence.push(kv('By status', Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(' · ')));
    f.rootCause = X('Good news — none of your campaigns are currently in a rejected state.', 'সুখবর — বর্তমানে আপনার কোনো ক্যাম্পেইন রিজেক্টেড অবস্থায় নেই।');
    f.steps = [X('If you still believe an ad was rejected, send me its campaign ID (for example ORD-XXXXXX).', 'কোনো বিজ্ঞাপন বাতিল হয়েছে মনে হলে সেটির ক্যাম্পেইন আইডি (যেমন ORD-XXXXXX) পাঠান।')];
    return f;
  }
  const audit = await getAudit(target.id).catch(() => null);
  const reason = (audit && audit.reason) || target.rejectionReason || '';
  const flagged = (audit && audit.flagged) || (Array.isArray(target.flaggedKeywords) ? target.flaggedKeywords.join(', ') : String(target.flaggedKeywords || ''));
  const rule = audit ? audit.rule : '';
  const details = audit ? audit.details : '';
  f.found = true;
  f.entities = { campaignId: target.adCode };
  f.evidence.push(kv('Campaign', `${target.adCode} — ${clip(target.title, 60)}`), kv('Status', target.status), kv('Created', fmtDate(target.createdAt, target.raw.date)));
  if (target.rejectedAt || (audit && audit.reviewedAt)) f.evidence.push(kv('Reviewed / rejected at', fmtDate((audit && audit.reviewedAt) || target.rejectedAt)));
  if (reason) f.evidence.push(kv('Reviewer reason', clip(reason, 300)));
  if (flagged) f.evidence.push(kv('Flagged keywords', clip(flagged, 200)));
  if (rule) f.evidence.push(kv('Rule violated', clip(rule, 160)));
  if (details) f.evidence.push(kv('Details', clip(details, 300)));
  if (audit && audit.reviewer) f.evidence.push(kv('Reviewed by', audit.reviewer));
  if (target.budget) f.evidence.push(kv('Budget', target.isFreeReferralAd ? 'FREE' : fmtUsd(target.budget)));
  if (!statusIn(target.status, 'rejected')) {
    f.rootCause = X(`This campaign is not rejected — its current status is "${target.status}".`, `এই ক্যাম্পেইনটি বাতিল হয়নি — এটির বর্তমান স্ট্যাটাস "${target.status}"।`);
    f.steps = [X('Check the Active Campaigns view for live progress.', 'লাইভ অগ্রগতি দেখতে Active Campaigns অপশনটি দেখুন।')];
    return f;
  }
  if (!reason && !flagged && !rule && !details) {
    f.anomalies.push(anomaly('REJECTED_NO_REASON', 'Campaign is rejected but no audit reason is recorded in the database.', 'ক্যাম্পেইনটি বাতিল হয়েছে কিন্তু ডাটাবেসে কোনো রিজেকশন কারণ সংরক্ষিত নেই।'));
    f.rootCause = X('The campaign is marked rejected, but no reviewer note was saved. A human agent must read the audit trail.', 'ক্যাম্পেইনটি রিজেক্ট করা হয়েছে, কিন্তু কোনো রিভিউ নোট সেভ হয়নি। একজন এজেন্ট অডিট যাচাই করবেন।');
    return f;
  }
  const cat = classifyRejection(`${reason} ${flagged} ${rule} ${details}`) || REJECTION_GENERIC;
  f.rootCause = cat.cause; f.steps = cat.steps;
  return f;
}

async function findChannelForOrder(profile, order) {
  const chans = await getChannels(profile).catch(() => []);
  const byId = chans.find((c) => order.channelId && idMatch(c.id, order.channelId));
  if (byId) return byId;
  const un = String(order.channelUsername || '').replace(/^@/, '').toLowerCase();
  if (un) { const m = chans.find((c) => c.username.replace(/^@/, '').toLowerCase() === un || c.title.toLowerCase() === un); if (m) return m; }
  if (order.chatId !== undefined && order.chatId !== null) return normChannel('order', { chatId: order.chatId, username: order.channelUsername, name: order.channelUsername });
  return null;
}

async function factsPostTerminated(a, session, profile) {
  const f = mkFacts('POST_TERMINATED');
  const role = activeRole(session, profile);
  if (!role) return f;
  const side = role === 'advertiser' && !profile.publisher ? 'advertiser' : (session && session.role === 'advertiser' ? 'advertiser' : 'publisher');
  let orders;
  if (side === 'advertiser' && profile.advertiser) {
    const camps = await getCampaigns(profile);
    orders = await getOrders(profile, 'advertiser', camps.map((c) => c.id));
  } else {
    orders = await getOrders(profile, 'publisher');
  }
  const wantId = a.entities.orderId || a.entities.bareId || (a.inherited && session && session.ctx && session.ctx.orderId) || a.forcedId || null;
  let target = wantId ? orders.find((o) => orderMatch(o, wantId)) : null;
  const terminated = orders.filter((o) => statusIn(o.status, 'terminated') || statusIn(o.status, 'rejected'));
  if (wantId && !target) {
    f.evidence.push(kv('Requested order', wantId), kv('Result', 'Not found under your account'));
    f.rootCause = X(`I could not find order ${wantId} under your account.`, `আপনার অ্যাকাউন্টে ${wantId} অর্ডারটি খুঁজে পাওয়া যায়নি।`);
    f.steps = [X('Check the order ID (ORD-XXXXXX) or tap "Live Broadcast Orders" to list your orders.', 'অর্ডার আইডি (ORD-XXXXXX) যাচাই করুন অথবা "Live Broadcast Orders" থেকে তালিকা দেখুন।')];
    return f;
  }
  if (!target) target = terminated[0] || null;
  f.options = terminated.filter((o) => (!target || o.id !== target.id) && o.id.length <= 45).slice(0, 5).map((o) => ({ text: `⛔ ${clip(o.adCode, 16)}`, cb: `b:term:${o.id}`, style: 'danger' }));
  if (!target) {
    f.found = true;
    f.evidence.push(kv('Orders on account', orders.length));
    f.rootCause = X('None of your orders are terminated right now.', 'বর্তমানে আপনার কোনো অর্ডার বাতিল বা বন্ধ হয়নি।');
    f.steps = [X('Send the order ID (for example ORD-XXXXXX) if you think one was stopped.', 'কোনো অর্ডার বন্ধ হয়েছে মনে হলে অর্ডার আইডি (যেমন ORD-XXXXXX) পাঠান।')];
    return f;
  }
  f.found = true; f.entities = { orderId: target.adCode, campaignId: target.campaignId || undefined };
  const ch = await findChannelForOrder(profile, target);
  const ref = ch ? channelRef(ch) : null;
  const live = ref !== null && profile.publisher ? await liveChannelCheck(ref, true) : null;
  const ranMs = target.startedAt ? (target.terminatedAt || Date.now()) - target.startedAt : null;
  f.evidence.push(kv('Order', `${target.adCode}${target.title ? ' — ' + clip(target.title, 50) : ''}`), kv('Status', target.status));
  if (ch) f.evidence.push(kv('Property', ch.username || ch.title));
  f.evidence.push(kv('Post started', fmtDate(target.startedAt, target.date)));
  if (target.terminatedAt) f.evidence.push(kv('Terminated at', fmtDate(target.terminatedAt)));
  if (ranMs !== null) f.evidence.push(kv('Post stayed live', `${fmtDuration(ranMs)} (required ${target.minLiveHours}h)`));
  if (target.postDeletedAt) f.evidence.push(kv('Post deleted at', fmtDate(target.postDeletedAt)));
  f.evidence.push(kv('Termination reason (DB)', target.terminationReason ? clip(target.terminationReason, 300) : 'Not recorded'));
  if (target.targetViews || target.views) f.evidence.push(kv('Views', `${target.views}${target.targetViews ? ' / ' + target.targetViews : ''}`));
  if (live) {
    f.evidence.push(kv('Live bot status (Telegram)', stripHtml(botStatusLabel(live.botStatus))));
    if (live.missing.length && live.reachable) f.evidence.push(kv('Missing bot permissions', live.missing.map((p) => PERM_LABELS[p] || p).join(', ')));
    if (live.memberCount !== null) f.evidence.push(kv('Live subscribers', live.memberCount));
  }
  const causeId = classifyTermination(target.terminationReason, target, live, ch);
  if (causeId) { const c = TERMINATION_CAUSES[causeId]; f.rootCause = c.cause; f.steps = c.steps; }
  else {
    f.anomalies.push(anomaly('TERMINATED_UNKNOWN', 'Order terminated without a clear recorded reason.', 'অর্ডারটি কোনো সুনির্দিষ্ট কারণ ছাড়াই বন্ধ হয়েছে।'));
    f.rootCause = X('The order is terminated but the database has no clear reason. A human agent will check the audit trail.', 'অর্ডারটি বন্ধ হয়েছে কিন্তু ডাটাবেসে স্পষ্ট কারণ নেই। একজন এজেন্ট বিষয়টি যাচাই করবেন।');
  }
  return f;
}

async function factsViewDispute(a, session, profile) {
  const f = mkFacts('VIEW_DISPUTE');
  const role = activeRole(session, profile);
  if (!role) return f;
  let items;
  if (role === 'advertiser') {
    const camps = await getCampaigns(profile);
    items = camps.map((c) => ({ id: c.id, code: c.adCode, title: c.title, status: c.status, views: c.views, target: c.targetViews, startedAt: c.createdAt, kind: 'Campaign', packageType: c.packageType }));
  } else {
    const orders = await getOrders(profile, 'publisher');
    items = orders.map((o) => ({ id: o.id, code: o.adCode, title: o.title, status: o.status, views: o.views, target: o.targetViews, startedAt: o.startedAt, kind: 'Order', order: o }));
  }
  const wantId = a.entities.orderId || a.entities.campaignId || a.entities.bareId || (a.inherited && session && session.ctx && (session.ctx.orderId || session.ctx.campaignId)) || null;
  let t = wantId ? items.find((i) => idMatch(i.id, wantId) || idMatch(i.code, wantId)) : null;
  if (!t) t = items.find((i) => i.target > 0 && !statusIn(i.status, 'pending')) || items[0] || null;
  if (!t) { f.rootCause = X('I could not find any orders/campaigns with view data on your account.', 'আপনার অ্যাকাউন্টে ভিউ ডাটা রয়েছে এমন কোনো অর্ডার বা ক্যাম্পেইন পাওয়া যায়নি।'); return f; }
  if (t.kind === 'Campaign') {
    const bOrders = await getOrders(profile, 'advertiser', [t.id]);
    if (bOrders.length) {
      const sumDelivered = bOrders.reduce((s, o) => s + o.views, 0);
      if (sumDelivered > t.views) t.views = sumDelivered;
    }
  }
  f.found = true; f.entities = t.kind === 'Order' ? { orderId: t.code } : { campaignId: t.code };
  const ratio = pct(t.views, t.target);
  f.evidence.push(kv(t.kind, `${t.code}${t.title ? ' — ' + clip(t.title, 50) : ''}`), kv('Status', t.status), kv('Delivered views', t.views));
  if (t.target) f.evidence.push(kv('Promised / target views', `${t.target} (${ratio}% delivered)`));
  if (t.startedAt) f.evidence.push(kv('Running for', fmtDuration(Date.now() - t.startedAt)));
  if (t.order) {
    const ch = await findChannelForOrder(profile, t.order);
    const ref = ch ? channelRef(ch) : null;
    if (ref !== null) {
      const live = await liveChannelCheck(ref);
      if (live.memberCount !== null) {
        f.evidence.push(kv('Live subscribers', live.memberCount));
        if (t.views > 0 && live.memberCount > 0) f.evidence.push(kv('Reach vs subscribers', `${pct(t.views, live.memberCount)}%`));
        if (t.views > live.memberCount * 3 && t.views > 500) f.warnings.push(X('Views are far higher than the subscriber count; abnormal ratios can trigger a fraud review.', 'সাবস্ক্রাইবারের তুলনায় ভিউ অনেক বেশি; অস্বাভাবিক অনুপাত ফ্রড রিভিউ ট্রিগার করতে পারে।'));
      }
    }
  }
  const done = statusIn(t.status, 'completed');
  if (!t.target) {
    f.rootCause = X('This is a day-duration package without a fixed view target, so only delivered views are shown above.', 'এটি নির্দিষ্ট দিনের প্যাকেজ হওয়ায় কোনো ভিউ টার্গেট নেই, তাই কেবল বর্তমান ভিউ দেখানো হয়েছে।');
  } else if (ratio >= 90) {
    f.rootCause = X('Delivered views match the promised target — everything looks correct.', 'ডেলিভার হওয়া ভিউ নির্ধারিত টার্গেটের সাথে মিলেছে — সবকিছু ঠিক আছে।');
  } else if (done && ratio < 50) {
    f.anomalies.push(anomaly('VIEWS_SHORTFALL', `Order completed with only ${ratio}% of target views.`, `অর্ডার সম্পন্ন হয়েছে কিন্তু টার্গেটের মাত্র ${ratio}% ভিউ হয়েছে।`));
    f.rootCause = X(`The item is completed but only ${ratio}% of the target views were recorded — this needs a manual audit.`, `ক্যাম্পেইনটি সম্পন্ন হলেও টার্গেটের মাত্র ${ratio}% ভিউ রেকর্ড হয়েছে — এটি ম্যানুয়াল অডিট করা প্রয়োজন।`);
  } else if (!done) {
    f.rootCause = X('The item is still running, and Telegram view counters keep growing for up to 24–48 hours after posting. Final views are verified at the end.', 'অর্ডারটি এখনো চলমান রয়েছে এবং পোস্ট করার পর ২৪–৪৮ ঘণ্টা পর্যন্ত টেলিগ্রাম ভিউ বাড়তে থাকে। শেষে চূড়ান্ত ভিউ যাচাই করা হয়।');
    f.steps = [X('Wait until the minimum live time ends, then check again.', 'নির্ধারিত সময় শেষ হওয়া পর্যন্ত অপেক্ষা করে পুনরায় চেক করুন।'), X('Make sure the post stays live and un-edited.', 'পোস্টটি লাইভ ও অপরিবর্তিত রাখুন।')];
  } else {
    f.rootCause = X(`Final recorded views are ${ratio}% of target. Small gaps happen when Telegram counts are measured at the verification time.`, `চূড়ান্ত ভিউ টার্গেটের ${ratio}%। যাচাইয়ের সময়ে টেলিগ্রামের গণনার কারণে সামান্য পার্থক্য হতে পারে।`);
    f.steps = [X('If the gap seems wrong, talk to a live agent with a screenshot of the post views.', 'পার্থক্যটি ভুল মনে হলে পোস্টের ভিউ স্ক্রিনশটসহ লাইভ এজেন্টের সাথে কথা বলুন।')];
  }
  return f;
}

async function factsPayout(a, session, profile) {
  const f = mkFacts('PAYOUT_DELAY');
  if (!profile.publisher) {
    f.roleMismatch = true;
    f.notes.push(X('Withdrawals are only available for Publisher accounts.', 'উইথড্র সুবিধা শুধুমাত্র পাবলিশার অ্যাকাউন্টের জন্য।'));
    return f;
  }
  const all = await getWithdrawals(profile);
  let list = all;
  if (a.entities.bareId) { const m = all.filter((w) => idMatch(w.payoutCode, a.entities.bareId) || idMatch(w.id, a.entities.bareId)); if (m.length) list = m; }
  if (a.entities.amount) { const m = list.filter((w) => Math.abs(w.amount - a.entities.amount) < 0.01); if (m.length) list = m; }
  if (a.entities.method) { const m = list.filter((w) => w.method.toLowerCase().includes(a.entities.method.toLowerCase())); if (m.length) list = m; }
  if (!list.length) {
    f.rootCause = X('I could not find any withdrawal requests on your publisher account.', 'আপনার পাবলিশার অ্যাকাউন্টে কোনো উইথড্র রিকোয়েস্ট খুঁজে পাওয়া যায়নি।');
    f.steps = [X('Create a withdrawal request from the Publisher app, then check again here.', 'পাবলিশার অ্যাপ থেকে উইথড্র রিকোয়েস্ট দিয়ে এখানে পুনরায় চেক করুন।')];
    return f;
  }
  f.found = true;
  const pendings = list.filter((w) => statusIn(w.status, 'pending'));
  const focus = pendings[0] || list[0];
  list.slice(0, 3).forEach((w, i) => {
    const hrs = hoursSince(w.createdAt);
    f.evidence.push(`${statusIcon(w.status)} <code>${esc(w.payoutCode)}</code> · <b>${esc(fmtBdt(w.amount))}</b> (Net ${esc(fmtBdt(w.netPayout))}) via ${esc(w.method)} — <b>${esc(w.status)}</b>`);
    f.evidence.push(`   Requested: ${esc(fmtDate(w.createdAt, w.date))}${statusIn(w.status, 'pending') && hrs !== null ? ` · waiting ${esc(fmtDuration(hrs * 3600000))} (SLA ${POLICY.PAYOUT_SLA_HOURS}h / max ${POLICY.PAYOUT_ESCALATION_HOURS}h)` : ''}`);
    if (w.processedAt) f.evidence.push(`   Processed: ${esc(fmtDate(w.processedAt))}${w.account ? ' · To ' + esc(w.account) : ''}`);
    if (w.note && !statusIn(w.status, 'completed')) f.evidence.push(`   Note: ${esc(clip(w.note, 160))}`);
    if (i < 2 && list.length > i + 1) f.evidence.push('');
  });
  if (a.entities.timeRef) f.evidence.push(kv('You mentioned', a.entities.timeRef.label));
  const hrs = hoursSince(focus.createdAt);
  if (statusIn(focus.status, 'pending')) {
    if (hrs !== null && hrs > POLICY.PAYOUT_ESCALATION_HOURS) {
      f.anomalies.push(anomaly('PAYOUT_SLA_BREACH', `Withdrawal ${focus.payoutCode} pending ${Math.round(hrs)}h (> ${POLICY.PAYOUT_ESCALATION_HOURS}h policy).`, `উইথড্র ${focus.payoutCode} ${Math.round(hrs)} ঘণ্টা ধরে পেন্ডিং (সীমা ${POLICY.PAYOUT_ESCALATION_HOURS}h অতিক্রম করেছে)।`));
      f.rootCause = X(`Your payout has waited ${fmtDuration(hrs * 3600000)}, which is longer than our ${POLICY.PAYOUT_ESCALATION_HOURS}-hour limit. I am sending it to a human agent with these facts.`, `আপনার পেআউট ${fmtDuration(hrs * 3600000)} ধরে অপেক্ষমাণ, যা আমাদের ${POLICY.PAYOUT_ESCALATION_HOURS} ঘণ্টার সীমার চেয়ে বেশি। আমি তথ্যসহ এটি এজেন্টের কাছে পাঠাচ্ছি।`);
    } else if (hrs !== null && hrs > POLICY.PAYOUT_SLA_HOURS) {
      f.warnings.push(X(`Past the normal ${POLICY.PAYOUT_SLA_HOURS}h window but still inside the ${POLICY.PAYOUT_ESCALATION_HOURS}h limit.`, `সাধারণ ${POLICY.PAYOUT_SLA_HOURS} ঘণ্টার সময় পেরিয়েছে, তবে ${POLICY.PAYOUT_ESCALATION_HOURS} ঘণ্টার সর্বোচ্চ সীমার মধ্যে আছে।`));
      f.rootCause = X('Your request is in the payout queue and slightly past the usual time, but still within our maximum limit. It is being processed in order.', 'আপনার রিকোয়েস্টটি পেআউট কিউতে রয়েছে এবং সিরিয়াল অনুযায়ী প্রসেস করা হচ্ছে।');
      f.steps = [X('No action needed — keep your payout account details correct.', 'কোনো পদক্ষেপের প্রয়োজন নেই — আপনার পেআউট অ্যাকাউন্টের তথ্য সঠিক রাখুন।'), X(`If it is still pending after ${POLICY.PAYOUT_ESCALATION_HOURS}h from request, message me again and I will escalate.`, `রিকোয়েস্টের ${POLICY.PAYOUT_ESCALATION_HOURS} ঘণ্টা পরও পেন্ডিং থাকলে আবার মেসেজ দিন, আমি এজেন্টের কাছে পাঠাবো।`)];
    } else {
      f.rootCause = X(`Your request is inside the normal 2–${POLICY.PAYOUT_SLA_HOURS}h processing window and is waiting in the queue.`, `আপনার রিকোয়েস্টটি স্বাভাবিক ২–${POLICY.PAYOUT_SLA_HOURS} ঘণ্টার প্রসেসিং সময়ের মধ্যেই রয়েছে এবং সিরিয়াল অনুযায়ী পাঠানো হবে।`);
      f.steps = [X('Please wait — you will be notified in the Publisher app when it is paid.', 'অনুগ্রহ করে অপেক্ষা করুন — পেমেন্ট হলে পাবলিশার অ্যাপে নোটিফিকেশন পাবেন।'), X('Make sure the payout account number/address is correct.', 'আপনার দেওয়া অ্যাকাউন্ট নম্বর বা ওয়ালেট অ্যাড্রেস সঠিক কি না নিশ্চিত হয়ে নিন।')];
    }
  } else if (statusIn(focus.status, 'completed')) {
    f.anomalies.push(anomaly('PAID_BUT_NOT_RECEIVED', `Withdrawal ${focus.payoutCode} is marked paid in DB but user says it is missing.`, `উইথড্র ${focus.payoutCode} ডাটাবেসে পেইড হিসেবে চিহ্নিত, কিন্তু ইউজার টাকা পাননি বলছেন।`));
    f.rootCause = X(`Our records show ${focus.payoutCode} as paid${focus.processedAt ? ' on ' + fmtDate(focus.processedAt) : ''}${focus.account ? ' to ' + focus.account : ''}. Since you say it has not arrived, a human agent must verify the transaction.`, `আমাদের রেকর্ডে ${focus.payoutCode} পেইড দেখাচ্ছে${focus.account ? ' (' + focus.account + ')' : ''}। যেহেতু আপনি এখনো পাননি, একজন এজেন্ট ট্রানজ্যাকশনটি যাচাই করবেন।`);
    f.steps = [X('Check your wallet/bank history for the net payout amount.', 'আপনার ওয়ালেট বা মোবাইল ব্যাংকিং হিস্ট্রি ভালোভাবে চেক করুন।'), X('Keep the account number ready for the agent.', 'এজেন্টের জন্য আপনার অ্যাকাউন্ট নম্বরটি প্রস্তুত রাখুন।')];
  } else if (statusIn(focus.status, 'failed') || statusIn(focus.status, 'rejected')) {
    f.rootCause = X(`This withdrawal was ${focus.status}${focus.note ? ': ' + focus.note : ''}. The amount returns to your balance.`, `এই উইথড্রটি ${focus.status} হয়েছে${focus.note ? ': ' + focus.note : ''}। টাকা আপনার ব্যালেন্সে ফেরত দেওয়া হয়।`);
    f.steps = [X('Fix the reason shown, then submit a new request.', 'উল্লেখিত কারণ ঠিক করে নতুন উইথড্র রিকোয়েস্ট দিন।')];
  } else {
    f.rootCause = X(`Latest withdrawal status is "${focus.status}".`, `সর্বশেষ উইথড্র স্ট্যাটাস "${focus.status}"।`);
  }
  return f;
}

async function factsDeposit(a, session, profile) {
  const f = mkFacts('DEPOSIT_MISSING');
  if (!profile.advertiser) {
    f.roleMismatch = true;
    f.notes.push(X('Deposits belong to Advertiser accounts.', 'ডিপোজিট সুবিধা শুধুমাত্র অ্যাডভার্টাইজার অ্যাকাউন্টের জন্য।'));
    return f;
  }
  const all = await getDeposits(profile);
  let list = all;
  if (a.entities.txId) { const m = all.filter((d) => idMatch(d.txId, a.entities.txId) || idMatch(d.trxCode, a.entities.txId)); if (m.length) list = m; }
  if (a.entities.amount) {
    const m = list.filter((d) => Math.abs(d.amount - a.entities.amount) < 0.01 || (d.bdtAmount && Math.abs(d.bdtAmount - a.entities.amount) < 1));
    if (m.length) list = m;
  }
  if (a.entities.method) { const m = list.filter((d) => d.method.toLowerCase().includes(a.entities.method.toLowerCase())); if (m.length) list = m; }
  const w = normWallet(profile.advertiser.data, 'users');
  if (!list.length) {
    f.evidence.push(kv('Deposit records on your account', 0), kv('Current available balance', fmtUsd(w.balance)));
    f.rootCause = X('I cannot find any deposit request matching your message in our system.', 'আপনার মেসেজের সাথে মিলে এমন কোনো ডিপোজিট রিকোয়েস্ট সিস্টেমে খুঁজে পাওয়া যায়নি।');
    f.steps = [X('Submit the deposit from the Advertiser app with the correct TrxID / Hash.', 'অ্যাডভার্টাইজার অ্যাপ থেকে সঠিক TrxID বা Hash দিয়ে ডিপোজিট সাবমিট করুন।'), X('If you already paid, send the payment screenshot and TrxID to a live agent.', 'ইতোমধ্যে টাকা পাঠিয়ে থাকলে পেমেন্ট স্ক্রিনশট ও TrxID লাইভ এজেন্টকে দিন।')];
    if (a.entities.amount || a.entities.txId) f.anomalies.push(anomaly('PAID_NO_RECORD', 'User claims a payment but no deposit record exists.', 'ইউজার পেমেন্ট করার দাবি করেছেন কিন্তু কোনো ডিপোজিট রেকর্ড পাওয়া যায়নি।'));
    return f;
  }
  f.found = true;
  list.slice(0, 3).forEach((d, i) => {
    const bdtNote = d.bdtAmount ? ` (${fmtBdt(d.bdtAmount)})` : '';
    f.evidence.push(`${statusIcon(d.status)} <code>${esc(d.trxCode)}</code> · <b>${esc(fmtUsd(d.amount))}</b>${esc(bdtNote)} via ${esc(d.method)} — <b>${esc(d.status)}</b>`);
    f.evidence.push(`   Submitted: ${esc(fmtDate(d.createdAt, d.date))}${d.txId ? ' · Ref ' + esc(d.txId) : ''}`);
    if (d.completedAt) f.evidence.push(`   Credited: ${esc(fmtDate(d.completedAt))}`);
    if (d.note) f.evidence.push(`   Note: ${esc(clip(d.note, 160))}`);
    if (i < 2 && list.length > i + 1) f.evidence.push('');
  });
  f.evidence.push(kv('Current available balance', fmtUsd(w.balance)));
  const d = list[0];
  const hrs = hoursSince(d.createdAt);
  if (statusIn(d.status, 'pending')) {
    if (hrs !== null && hrs > POLICY.DEPOSIT_PENDING_ESCALATE_HOURS) {
      f.anomalies.push(anomaly('DEPOSIT_STUCK', `Deposit ${d.trxCode} pending ${Math.round(hrs)}h.`, `ডিপোজিট ${d.trxCode} ${Math.round(hrs)} ঘণ্টা ধরে পেন্ডিং।`));
      f.rootCause = X(`Your deposit has been pending for ${fmtDuration(hrs * 3600000)}, far longer than normal. A human agent needs to verify the payment.`, `আপনার ডিপোজিটটি ${fmtDuration(hrs * 3600000)} ধরে পেন্ডিং রয়েছে, যা স্বাভাবিক সময়ের চেয়ে অনেক বেশি। একজন এজেন্ট এটি যাচাই করবেন।`);
    } else {
      if (hrs !== null && hrs > POLICY.DEPOSIT_PENDING_WARN_HOURS) f.warnings.push(X('Pending longer than usual but not yet critical.', 'স্বাভাবিকের চেয়ে কিছুটা বেশি সময় পেন্ডিং রয়েছে।'));
      f.rootCause = X('Your deposit request is waiting for payment verification; funds are added to your USD balance as soon as it is approved.', 'আপনার ডিপোজিট রিকোয়েস্টটি ভেরিফিকেশনের অপেক্ষায় রয়েছে; অ্যাপ্রুভ হওয়া মাত্রই ব্যালেন্সে যুক্ত হবে।');
      f.steps = [X('Make sure the TrxID / Hash and amount you submitted are exactly correct.', 'সাবমিট করা TrxID/Hash এবং পরিমাণ সঠিকভাবে দেওয়া হয়েছে কি না দেখুন।'), X('Keep your payment screenshot ready in case an agent asks.', 'এজেন্ট চাইলে দেওয়ার জন্য পেমেন্ট স্ক্রিনশট সংরক্ষণ করুন।')];
    }
  } else if (statusIn(d.status, 'completed')) {
    f.anomalies.push(anomaly('DEPOSIT_DONE_USER_MISSING', `Deposit ${d.trxCode} is completed in DB but user reports missing balance.`, `ডিপোজিট ${d.trxCode} ডাটাবেসে কমপ্লিটেড, কিন্তু ইউজার ব্যালেন্স পাননি বলছেন।`));
    f.rootCause = X('Our system shows this deposit as completed and credited. Because you report it missing, a human agent will check the wallet ledger entry by entry.', 'আমাদের সিস্টেমে ডিপোজিটটি সম্পন্ন ও যুক্ত হয়েছে দেখাচ্ছে। যেহেতু আপনি পাননি বলছেন, একজন এজেন্ট ওয়ালেট লেজার যাচাই করবেন।');
    f.steps = [X('Compare the credited amount/time above with your Advertiser wallet history.', 'উপরের অ্যামাউন্ট ও সময় আপনার ওয়ালেট হিস্ট্রির সাথে মিলিয়ে দেখুন।')];
  } else if (statusIn(d.status, 'failed')) {
    f.rootCause = X(`This deposit was ${d.status}${d.note ? ': ' + d.note : ''}, so no funds were added.`, `এই ডিপোজিটটি ${d.status} হয়েছে${d.note ? ': ' + d.note : ''}, তাই ব্যালেন্সে টাকা যুক্ত হয়নি।`);
    f.steps = [X('If you really paid, send the screenshot and TrxID to a live agent.', 'সত্যিই পেমেন্ট করে থাকলে স্ক্রিনশট ও TrxID লাইভ এজেন্টকে দিন।'), X('Otherwise submit a new deposit with correct details.', 'অন্যথায় সঠিক তথ্য দিয়ে নতুন ডিপোজিট সাবমিট করুন।')];
    if (a.entities.amount || a.entities.txId) f.anomalies.push(anomaly('PAID_BUT_FAILED', 'User claims payment but deposit failed/rejected.', 'ইউজার পেমেন্টের দাবি করলেও ডিপোজিটটি ফেইল্ড/রিজেক্টেড।'));
  } else {
    f.rootCause = X(`Latest deposit status is "${d.status}".`, `সর্বশেষ ডিপোজিট স্ট্যাটাস "${d.status}"।`);
  }
  return f;
}

async function factsChannels(a, session, profile, botFocus) {
  const f = mkFacts(botFocus ? 'BOT_ADMIN_LOST' : 'CHANNEL_HEALTH');
  if (!profile.publisher) {
    f.roleMismatch = true;
    f.notes.push(X('Channel health is a Publisher feature, and your account is registered as an Advertiser.', 'চ্যানেল হেলথ শুধুমাত্র পাবলিশার অ্যাকাউন্টের ফিচার; আপনার অ্যাকাউন্টটি অ্যাডভার্টাইজার হিসেবে নিবন্ধিত।'));
    return f;
  }
  let chans = await getChannels(profile);
  if (a.entities.channel) {
    const m = chans.filter((c) => c.username.toLowerCase() === a.entities.channel.toLowerCase());
    chans = m.length ? m : [normChannel('typed', { username: a.entities.channel, name: a.entities.channel })];
  }
  if (!chans.length) {
    f.rootCause = X('No connected channels or groups were found on your publisher account.', 'আপনার পাবলিশার অ্যাকাউন্টে কোনো কানেক্টেড চ্যানেল বা গ্রুপ পাওয়া যায়নি।');
    f.steps = [X('Connect a channel from the Publisher app, then add @sr_adpub_bot as admin.', 'পাবলিশার অ্যাপ থেকে চ্যানেল যুক্ত করে @sr_adpub_bot বটটিকে অ্যাডমিন করুন।')];
    return f;
  }
  f.found = true;
  chans = chans.slice(0, 8);
  const results = await Promise.all(chans.map(async (c) => { const ref = channelRef(c); return { c, live: ref === null ? null : await liveChannelCheck(ref, true) }; }));
  let bad = 0;
  for (const { c, live } of results) {
    const name = (c.username && c.username.startsWith('@')) ? c.username : c.title;
    if (!live) { f.evidence.push(`⚠️ <b>${esc(name)}</b> — no @username / chatId saved, cannot run live check`); bad++; continue; }
    f.evidence.push(`${live.ok ? '✅' : '❌'} <b>${esc(live.username || name)}</b>${c.channelCode ? ` (<code>${esc(c.channelCode)}</code>)` : ''}${live.title ? ' — ' + esc(clip(live.title, 30)) : ''}`);
    f.evidence.push(`   Bot: ${esc(botStatusLabel(live.botStatus))} · Live members: <b>${live.memberCount !== null ? esc(live.memberCount) : 'N/A'}</b>${c.subscribers ? ' · DB: ' + esc(c.subscribers) : ''}`);
    if (live.missing.length && live.reachable) f.evidence.push(`   Missing permissions: ${esc(live.missing.map((p) => PERM_LABELS[p] || p).join(', '))}`);
    if (!live.reachable && live.error) f.evidence.push(`   Telegram says: ${esc(clip(live.error, 120))}`);
    if (!live.ok) bad++;
    if (live.memberCount !== null && c.subscribers > 0 && Math.abs(live.memberCount - c.subscribers) / c.subscribers > 0.15) f.warnings.push(X(`${name}: DB member count (${c.subscribers}) differs from live (${live.memberCount}).`, `${name}: ডাটাবেসের মেম্বার (${c.subscribers}) এবং লাইভ মেম্বার (${live.memberCount}) সংখ্যার মধ্যে পার্থক্য রয়েছে।`));
    if (live.ok && statusIn(c.status, 'suspended')) f.warnings.push(X(`${name}: bot permissions are fine, but the property is "${c.status}" in our database.`, `${name}: বট পারমিশন ঠিক আছে, কিন্তু ডাটাবেসে এটি "${c.status}" অবস্থায় রয়েছে।`));
  }
  f.entities = chans.length === 1 && chans[0].username ? { channel: chans[0].username } : {};
  if (bad) {
    f.rootCause = X(`${bad} of ${results.length} property(s) have a problem: @sr_adpub_bot is either not an admin or is missing required permissions. Without them, posts cannot be published, verified or kept live.`, `${results.length}টির মধ্যে ${bad}টি চ্যানেল/গ্রুপে সমস্যা রয়েছে: @sr_adpub_bot অ্যাডমিন নয় অথবা প্রয়োজনীয় পারমিশন নেই। এটি ছাড়া বিজ্ঞাপন পোস্ট বা যাচাই হবে না।`);
    f.steps = [X('Open the channel/group → Administrators → Add Admin → search @sr_adpub_bot.', 'চ্যানেল/গ্রুপ → Administrators → Add Admin → @sr_adpub_bot খুঁজুন।'), X('Turn ON: Post messages and Delete messages, then Save.', 'Post messages এবং Delete messages পারমিশন চালু করে Save করুন।'), X('Tap "Sync Bot, Avatar & Members" in the Publisher app or re-check here.', 'পাবলিশার অ্যাপে Sync করুন অথবা এখানে পুনরায় চেক করুন।')];
    if (!botFocus) f.warnings.push(X('Orders on unhealthy channels may be paused or terminated automatically.', 'সমস্যাযুক্ত চ্যানেলের অর্ডার স্বয়ংক্রিয়ভাবে বন্ধ হতে পারে।'));
  } else {
    f.rootCause = botFocus
      ? X('Good news: @sr_adpub_bot is an admin with every required permission in all your properties right now. If an order was stopped earlier, admin rights may have been removed temporarily — ask me about that order by its ID.', 'সুখবর: এই মুহূর্তে আপনার সব চ্যানেল ও গ্রুপে @sr_adpub_bot পূর্ণ পারমিশনসহ অ্যাডমিন আছে। পূর্বে কোনো অর্ডার বন্ধ হয়ে থাকলে অর্ডার আইডি দিয়ে জিজ্ঞাসা করুন।')
      : X('All connected channels and groups are healthy: @sr_adpub_bot is an admin with full permissions.', 'আপনার সব কানেক্টেড চ্যানেল ও গ্রুপ সুস্থ রয়েছে: @sr_adpub_bot পূর্ণ পারমিশনসহ অ্যাডমিন আছে।');
  }
  return f;
}

async function factsEscrow(a, session, profile) {
  const f = mkFacts('ESCROW_LOCKED');
  const role = activeRole(session, profile);
  if (!role) return f;
  f.found = true;
  if (role === 'advertiser') {
    const w = normWallet(profile.advertiser.data, 'users');
    const camps = await getCampaigns(profile);
    const active = camps.filter((c) => ['in_review', 'processing', 'active'].includes(c.status));
    const heldBudget = active.reduce((sum, c) => sum + (c.isFreeReferralAd ? 0 : c.budget), 0);
    f.evidence.push(kv('Available balance', fmtUsd(w.balance)), kv('Active / In-Review campaign budget', fmtUsd(w.escrow > 0 ? w.escrow : heldBudget)));
    active.slice(0, 5).forEach((c) => f.evidence.push(`${statusIcon(c.status)} ${esc(c.adCode)} (${esc(clip(c.title, 24))}) — ${esc(c.status)} · ${esc(c.isFreeReferralAd ? 'FREE' : fmtUsd(c.budget))}`));
    if (!active.length && w.escrow <= 0) {
      f.rootCause = X('You currently have no funds locked in active or pending campaigns — your full balance is available.', 'বর্তমানে আপনার কোনো চলমান বা পেন্ডিং ক্যাম্পেইনে টাকা আটকে নেই — পুরো ব্যালেন্স ব্যবহারযোগ্য।');
    } else {
      f.rootCause = X('Campaign budget is deducted when you submit a campaign for review. If an ad is rejected, the amount is automatically refunded to your available balance.', 'ক্যাম্পেইন সাবমিট করার সময় বাজেট কাটা হয়। কোনো বিজ্ঞাপন বাতিল (Rejected) হলে সেই টাকা স্বয়ংক্রিয়ভাবে আপনার মূল ব্যালেন্সে ফেরত আসে।');
      f.steps = [X('Let active campaigns complete or check My Ads for live progress.', 'চলমান ক্যাম্পেইন শেষ হওয়া পর্যন্ত অপেক্ষা করুন বা My Ads থেকে অগ্রগতি দেখুন।'), X('Need urgent help? Talk to a live agent.', 'জরুরি প্রয়োজনে লাইভ এজেন্টের সাথে কথা বলুন।')];
    }
  } else {
    const w = normWallet(profile.publisher.data, 'publishers');
    const orders = await getOrders(profile, 'publisher');
    const running = orders.filter((o) => statusIn(o.status, 'active') || statusIn(o.status, 'pending'));
    const pendingPayouts = (await getWithdrawals(profile)).filter((p) => statusIn(p.status, 'pending'));
    f.evidence.push(kv('Withdrawable balance', fmtBdt(w.balance)), kv('Pending clearance / payouts', fmtBdt(w.escrow)), kv('Lifetime earnings', fmtBdt(w.totalEarned)));
    running.slice(0, 4).forEach((o) => f.evidence.push(`${statusIcon(o.status)} Order ${esc(o.adCode)} — ${esc(o.status)} · est. ${esc(fmtBdt(o.payout))}`));
    pendingPayouts.slice(0, 3).forEach((p) => f.evidence.push(`⏳ Payout ${esc(p.payoutCode)} — ${esc(fmtBdt(p.amount))} (${esc(p.status)})`));
    if (w.escrow <= 0 && !running.length && !pendingPayouts.length) {
      f.rootCause = X('You currently have nothing locked in pending clearance — your full balance is withdrawable.', 'বর্তমানে আপনার কোনো টাকা পেন্ডিং নেই — পুরো ব্যালেন্সই উইথড্র করা যাবে।');
    } else {
      f.rootCause = X('Pending funds come from active payout requests or ongoing broadcast orders. Once a campaign completes, its reward credits to your withdrawable balance.', 'পেন্ডিং টাকা চলমান উইথড্র রিকোয়েস্ট বা রানিং অ্যাডের কারণে দেখায়। ক্যাম্পেইন শেষ হলেই আয় মূল ব্যালেন্সে যোগ হয়।');
      f.steps = [X('Keep running ad posts live until the campaign completes.', 'ক্যাম্পেইন শেষ না হওয়া পর্যন্ত পোস্টগুলো লাইভ রাখুন।')];
    }
  }
  return f;
}

function factsRules(a, session, profile) {
  const f = mkFacts('RULES_COMPLIANCE', { found: true });
  const role = activeRole(session, profile) || (session && session.role) || 'advertiser';
  const hit = PROHIBITED_TOPICS.find(([rx]) => rx.test(a.text || ''));
  if (hit) f.evidence.push(`🚨 Your message mentions <b>${esc(hit[1])}</b> — this is <b>not allowed</b> on SR AdNet.`);
  RULE_BOOK[role].forEach((r) => f.evidence.push(esc(r)));
  f.rootCause = X(role === 'advertiser' ? 'These are the Advertiser rules every campaign is audited against.' : 'These are the Publisher rules every channel and order is audited against.', role === 'advertiser' ? 'এই নীতিমালা অনুযায়ী প্রতিটি অ্যাডভার্টাইজার ক্যাম্পেইন যাচাই করা হয়।' : 'এই নীতিমালা অনুযায়ী প্রতিটি পাবলিশার চ্যানেল ও অর্ডার যাচাই করা হয়।');
  return f;
}

function factsAccount(a, session, profile) {
  const f = mkFacts('ACCOUNT_STATUS');
  if (profile.roles === 'none') return f;
  f.found = true;
  const add = (label, rec, section, roleName) => {
    const fl = R[section].fields;
    const status = normStatus(pick(rec.data, fl.status, 'active'));
    const verified = pick(rec.data, fl.verified);
    const reason = pick(rec.data, fl.statusReason, '');
    const w = normWallet(rec.data, section);
    const code = roleName === 'advertiser' ? (rec.advCode || rec.id) : (rec.pubCode || rec.id);
    f.evidence.push(`${statusIn(status, 'suspended') ? '⛔' : '✅'} <b>${esc(label)}</b> (<code>${esc(code)}</code>) — status: <b>${esc(status)}</b>`);
    f.evidence.push(`   Verified: ${esc(verified === undefined ? 'Yes (Telegram)' : String(verified))} · Balance: ${esc(fmtMoney(w.balance, roleName))}`);
    if (reason) f.evidence.push(`   Note: ${esc(clip(reason, 200))}`);
    if (statusIn(status, 'suspended')) {
      if (!reason) f.anomalies.push(anomaly('SUSPENDED_NO_REASON', `${label} is ${status} with no recorded reason.`, `${label} অ্যাকাউন্ট ${status} অবস্থায় আছে কিন্তু কারণ উল্লেখ নেই।`));
      f.rootCause = X(`Your ${label} account is ${status}${reason ? ' because: ' + reason : ''}. Restricted accounts cannot run campaigns or withdraw until reviewed.`, `আপনার ${label} অ্যাকাউন্টটি ${status} রয়েছে${reason ? ' (কারণ: ' + reason + ')' : ''}। রিভিউ না হওয়া পর্যন্ত ক্যাম্পেইন বা উইথড্র করা যাবে না।`);
      f.steps = [X('Talk to a live agent to request a review of your account.', 'অ্যাকাউন্ট রিভিউয়ের জন্য লাইভ এজেন্টের সাথে কথা বলুন।')];
    }
  };
  if (profile.advertiser) add('Advertiser', profile.advertiser, 'users', 'advertiser');
  if (profile.publisher) add('Publisher', profile.publisher, 'publishers', 'publisher');
  if (!f.rootCause) f.rootCause = X('Your account(s) are active and in good standing.', 'আপনার অ্যাকাউন্ট সচল ও ভালো অবস্থায় রয়েছে।');
  return f;
}

function factsWallet(a, session, profile) {
  const f = mkFacts('WALLET_BALANCE');
  const role = activeRole(session, profile);
  if (!role) return f;
  f.found = true;
  if (role === 'advertiser' || (!session || !session.role)) {
    if (profile.advertiser) {
      const w = normWallet(profile.advertiser.data, 'users');
      f.evidence.push(`<b>📢 Advertiser Wallet (${esc(profile.advertiser.advCode)})</b>`, `   💵 Available: <b>${esc(fmtUsd(w.balance))}</b>`);
    }
  }
  if (role === 'publisher' || (!session || !session.role)) {
    if (profile.publisher) {
      const w = normWallet(profile.publisher.data, 'publishers');
      f.evidence.push(`<b>📻 Publisher Wallet (${esc(profile.publisher.pubCode)})</b>`, `   💵 Withdrawable: <b>${esc(fmtBdt(w.balance))}</b>`, `   ⏳ Pending: <b>${esc(fmtBdt(w.escrow))}</b>`, `   📈 Lifetime Earned: <b>${esc(fmtBdt(w.totalEarned))}</b>`);
    }
  }
  f.rootCause = X('Advertiser wallet balances are stored in USD ($) and Publisher earnings in BDT (৳). You can switch currency display anytime inside the Mini Apps.', 'অ্যাডভার্টাইজার ওয়ালেট USD ($)-এ এবং পাবলিশার আয় BDT (৳)-তে হিসাব হয়। অ্যাপের ভেতর থেকে যেকোনো সময় কারেন্সি প্রদর্শন পরিবর্তন করা যায়।');
  return f;
}

async function factsOrdersCampaigns(a, session, profile) {
  const f = mkFacts('ORDER_CAMPAIGN_STATUS');
  const role = activeRole(session, profile);
  if (!role) return f;
  if (role === 'advertiser') {
    const camps = await getCampaigns(profile);
    f.found = true;
    const act = camps.filter((c) => statusIn(c.status, 'active') || statusIn(c.status, 'pending'));
    f.evidence.push(kv('Total campaigns', camps.length), kv('Active / In-Review', act.length));
    (act.length ? act : camps).slice(0, 6).forEach((c) => {
      const goalTxt = c.packageType === 'days'
        ? `${c.packageValue || 1}d`
        : `${c.views}/${c.targetViews} views (${pct(c.views, c.targetViews)}%)`;
      const costTxt = c.isFreeReferralAd ? 'FREE' : fmtUsd(c.budget);
      f.evidence.push(`${statusIcon(c.status)} <code>${esc(c.adCode)}</code> ${esc(clip(c.title, 26))} — ${esc(c.status)} · ${esc(goalTxt)} · ${esc(costTxt)}`);
    });
    f.rootCause = camps.length ? X('Live progress of your campaigns is shown above.', 'আপনার ক্যাম্পেইনের লাইভ অগ্রগতি উপরে দেখানো হলো।') : X('You have no campaigns yet.', 'আপনার এখনো কোনো ক্যাম্পেইন নেই।');
  } else {
    const orders = await getOrders(profile, 'publisher');
    f.found = true;
    const act = orders.filter((o) => statusIn(o.status, 'active') || statusIn(o.status, 'pending'));
    f.evidence.push(kv('Total broadcast orders', orders.length), kv('Running', act.length));
    (act.length ? act : orders).slice(0, 6).forEach((o) => {
      const left = o.startedAt ? Math.max(0, o.minLiveHours * 3600000 - (Date.now() - o.startedAt)) : null;
      const metric = o.targetViews > 0 ? `${o.views}/${o.targetViews} views` : `Day ${o.currentCycleDay}`;
      f.evidence.push(`${statusIcon(o.status)} <code>${esc(o.adCode)}</code> (${esc(clip(o.channelUsername || 'Channel', 20))}) — ${esc(o.status)} · ${esc(metric)}${left !== null && statusIn(o.status, 'active') ? ' · ' + esc(fmtDuration(left)) + ' left' : ''} · ${esc(fmtBdt(o.payout))}`);
    });
    f.rootCause = orders.length ? X('Live progress of your broadcast orders is shown above.', 'আপনার ব্রডকাস্ট অর্ডারের লাইভ অগ্রগতি উপরে দেখানো হলো।') : X('You have no broadcast orders yet.', 'আপনার এখনো কোনো ব্রডকাস্ট অর্ডার নেই।');
  }
  return f;
}

async function factsLedger(a, session, profile) {
  const f = mkFacts('LEDGER', { found: true });
  const role = activeRole(session, profile);
  if (role === 'advertiser' && profile.advertiser) {
    const txs = (await getTransactions(profile)).slice(0, 10);
    if (!txs.length) f.evidence.push('No deposit or payment records yet.');
    txs.forEach((d) => {
      const bdtPart = d.bdtAmount ? ` (${fmtBdt(d.bdtAmount)})` : '';
      f.evidence.push(`${statusIcon(d.status)} <code>${esc(d.trxCode)}</code> · ${esc(d.type)} · ${esc(fmtUsd(d.amount))}${esc(bdtPart)} · ${esc(d.method)} · ${esc(d.status)} · ${esc(fmtDate(d.createdAt, d.date))}`);
    });
  } else if (profile.publisher) {
    const wds = (await getWithdrawals(profile)).slice(0, 8);
    if (!wds.length) f.evidence.push('No withdrawal records yet.');
    wds.forEach((w) => f.evidence.push(`${statusIcon(w.status)} <code>${esc(w.payoutCode)}</code> · ${esc(fmtBdt(w.amount))} · ${esc(w.method)} · ${esc(w.status)} · ${esc(fmtDate(w.createdAt, w.date))}`));
  }
  f.rootCause = X('This is your latest ledger straight from our database.', 'এটি সরাসরি আমাদের ডাটাবেস থেকে পাওয়া আপনার সর্বশেষ লেনদেনের তালিকা।');
  return f;
}

const INTENT_META = {
  AD_REJECTION: { icon: '❌', title: X('Ad Rejection Review', 'বিজ্ঞাপন বাতিলের পর্যালোচনা') },
  POST_TERMINATED: { icon: '⛔', title: X('Post Termination Audit', 'পোস্ট বন্ধের অডিট') },
  VIEW_DISPUTE: { icon: '👁', title: X('Views Check', 'ভিউ যাচাই') },
  PAYOUT_DELAY: { icon: '💸', title: X('Withdrawal & Payout Status', 'উইথড্র ও পেআউট স্ট্যাটাস') },
  DEPOSIT_MISSING: { icon: '🧾', title: X('Deposit Check', 'ডিপোজিট যাচাই') },
  BOT_ADMIN_LOST: { icon: '🤖', title: X('Bot Admin & Permissions', 'বট অ্যাডমিন ও পারমিশন') },
  ESCROW_LOCKED: { icon: '🔒', title: X('Balance & Pending Funds', 'ব্যালেন্স ও পেন্ডিং তহবিল') },
  CHANNEL_HEALTH: { icon: '📻', title: X('Channels & Group Health', 'চ্যানেল ও গ্রুপ হেলথ') },
  RULES_COMPLIANCE: { icon: '📜', title: X('Rules & Compliance', 'নিয়ম ও কমপ্লায়েন্স') },
  ACCOUNT_STATUS: { icon: '🪪', title: X('Account Status', 'অ্যাকাউন্ট স্ট্যাটাস') },
  WALLET_BALANCE: { icon: '💰', title: X('Wallet & Balance', 'ওয়ালেট ও ব্যালেন্স') },
  ORDER_CAMPAIGN_STATUS: { icon: '📊', title: X('Live Progress', 'লাইভ অগ্রগতি') },
  LEDGER: { icon: '🧾', title: X('Deposit & Ledger History', 'ডিপোজিট ও লেজার') },
};
const OPENINGS = {
  problem: [
    X('I\'m really sorry about the trouble, {name}. I just checked your live records — here is exactly what I found.', '{name}, সমস্যার জন্য আমি আন্তরিকভাবে দুঃখিত। আমি এইমাত্র আপনার লাইভ রেকর্ড যাচাই করেছি — যা পেয়েছি নিচে দিলাম।'),
    X('Thanks for your patience, {name}. I looked straight into our live data and Telegram for you.', 'ধৈর্য ধরার জন্য ধন্যবাদ, {name}। আমি সরাসরি লাইভ ডাটা ও টেলিগ্রাম থেকে তথ্য যাচাই করেছি।'),
  ],
  info: [
    X('Sure {name}, here is what I found in your live records.', 'অবশ্যই {name}, আপনার লাইভ রেকর্ডে যা পাওয়া গেছে:'),
    X('Of course, {name} — here is the latest information.', 'অবশ্যই {name} — সর্বশেষ তথ্য নিচে দেওয়া হলো:'),
  ],
};
const LABELS = {
  evidence: X('Live Evidence Found', 'লাইভ প্রমাণ'),
  root: X('Root Cause (Plain Language)', 'মূল কারণ'),
  steps: X('Step-by-Step Solution', 'ধাপে ধাপে সমাধান'),
  notes: X('Good To Know', 'গুরুত্বপূর্ণ তথ্য'),
};
const tr2 = (lang, en, bn) => (lang === 'bn' ? bn || en : en);

function displayName(session, profile) {
  const rec = profile && (profile.advertiser || profile.publisher);
  const n = rec && (pick(rec.data, R.users.fields.name) || pick(rec.data, R.publishers.fields.name));
  return clip(String(n || (session && session.user && session.user.first_name) || 'there'), 30);
}
function packLines(lines, max = 3300) {
  let out = '';
  for (const l of lines) { if (out.length + l.length + 1 > max) { out += '\n…'; break; } out += (out ? '\n' : '') + l; }
  return out;
}

function composeAnswer(a, facts, session, profile) {
  const lang = a.lang || 'en';
  const meta = INTENT_META[facts.intent] || { icon: '🤖', title: X('SR-Brain', 'SR-Brain') };
  const kind = PROBLEM_INTENTS.has(facts.intent) ? 'problem' : 'info';
  const cards = [];
  let head = fill(pickLang(rand(OPENINGS[kind]), lang), { name: esc(displayName(session, profile)) });
  if (facts.error) head = tr2(lang, 'I could not reach the database just now, so I cannot show live facts. Please retry in a moment, or talk to a live agent.', 'এই মুহূর্তে ডাটাবেসে সংযোগ স্থাপন করা যাচ্ছে না। একটু পর আবার চেষ্টা করুন অথবা লাইভ এজেন্টের সাথে কথা বলুন।');
  else if (facts.roleMismatch) head = '';
  cards.push(card(`${meta.icon} ${pickLang(meta.title, lang)}`, head || esc(facts.notes.length ? pickLang(facts.notes[0], lang) : '')));
  if (facts.roleMismatch || facts.error) return cards;
  if (facts.evidence.length) cards.push(card(`🔎 ${pickLang(LABELS.evidence, lang)}`, packLines(facts.evidence)));
  if (facts.rootCause) cards.push(card(`🧠 ${pickLang(LABELS.root, lang)}`, esc(pickLang(facts.rootCause, lang))));
  if (facts.steps.length) cards.push(card(`🛠 ${pickLang(LABELS.steps, lang)}`, packLines(facts.steps.map((s, i) => `${i + 1}. ${esc(pickLang(s, lang))}`))));
  const extra = [...facts.warnings.map((w) => '⚠️ ' + esc(pickLang(w, lang))), ...facts.notes.slice(facts.roleMismatch ? 1 : 0).map((n) => 'ℹ️ ' + esc(pickLang(n, lang)))];
  if (extra.length) cards.push(card(`💡 ${pickLang(LABELS.notes, lang)}`, packLines(extra)));
  return cards;
}

function socialAnswer(a, session, profile) {
  const lang = a.lang || 'en';
  const name = esc(displayName(session, profile));
  if (a.intent === 'THANKS_CLOSING') {
    return [card('💙 SR-Brain', tr2(lang, `You're most welcome, ${name}! I'm here any time you need me.`, `আপনাকেও আন্তরিক ধন্যবাদ, ${name}! যেকোনো প্রয়োজনে আমি এখানে আছি।`))];
  }
  const can = session.role === 'publisher'
    ? ['• Why was my post terminated?', '• Is @sr_adpub_bot still admin in my channel?', '• Where is my withdrawal?', '• Views / pending balance / rules']
    : ['• Why was my ad rejected?', '• Where is my deposit?', '• Campaign status & balance', '• Rules & compliance'];
  return [card('🤖 SR-Brain', tr2(lang, `Hello ${name}! I'm SR-Brain, SR AdNet's in-house support assistant. I check your live account data and explain problems in plain language. Ask me in English or বাংলা, for example:\n${can.join('\n')}`, `হ্যালো ${name}! আমি SR-Brain, SR AdNet-এর ইন-হাউস সাপোর্ট অ্যাসিস্ট্যান্ট। আমি আপনার লাইভ ডাটা যাচাই করে সহজ ভাষায় সমস্যার সমাধান দিই। ইংরেজি বা বাংলায় প্রশ্ন করুন, যেমন:\n• আমার বিজ্ঞাপন কেন বাতিল হয়েছে?\n• ডিপোজিট/উইথড্র এখনো আসেনি কেন?\n• চ্যানেলে বট অ্যাডমিন আছে কি না চেক করো`))];
}

function clarifyCards(a) {
  const lang = a.lang || 'en';
  return [card('🤖 SR-Brain', tr2(lang, 'I want to get this exactly right. Which topic is closest to your problem? Tap one below or describe it in a few more words (you can include an ID like ORD-XXXXXX).', 'আমি আপনাকে সঠিক উত্তর দিতে চাই। নিচের কোন বিষয়টি আপনার সমস্যার সাথে মিলে? বাটনে ট্যাপ করুন অথবা আরেকটু বিস্তারিত লিখুন (চাইলে ORD-XXXXXX আইডি দিতে পারেন)।'))];
}
function clarifyKeyboard(session) {
  const rows = session.role === 'publisher'
    ? [[btn('⛔ Post terminated', 'q:POST_TERMINATED', 'danger'), btn('💸 Payout delay', 'q:PAYOUT_DELAY', 'success')], [btn('🤖 Bot admin / permissions', 'q:BOT_ADMIN_LOST', 'primary'), btn('👁 Views issue', 'q:VIEW_DISPUTE', 'primary')]]
    : [[btn('❌ Ad rejected', 'q:AD_REJECTION', 'danger'), btn('🧾 Deposit missing', 'q:DEPOSIT_MISSING', 'primary')], [btn('📊 Campaign status', 'q:ORDER_CAMPAIGN_STATUS', 'primary'), btn('💰 Wallet & Balance', 'q:WALLET_BALANCE', 'success')]];
  rows.push([btn('🎫 Talk to Live Agent', 't:human', 'success')], [btn('🔙 Back to Portal', 'n:home', 'primary')]);
  return rows;
}

function recordIntent(session, intent) {
  const now = Date.now();
  const arr = (session.intentLog[intent] || []).filter((t) => now - t < 20 * 60 * 1000);
  arr.push(now);
  session.intentLog[intent] = arr;
  return arr.length;
}
function confidenceGate(a, facts, session, hasCtx) {
  if (a.intent === 'HUMAN_REQUEST') return { escalate: true, code: 'USER_REQUEST', reason: 'User asked for a human agent' };
  if (facts && facts.error) return { escalate: false, dbError: true };
  if (a.intent === 'FOLLOW_UP_CLARIFICATION' && !hasCtx) return { escalate: false, clarify: true };
  const exempt = NO_GATE_INTENTS.has(a.intent);
  if (!exempt && a.confidence < POLICY.CONFIDENCE_THRESHOLD) {
    if (a.recognizedCount === 0 && session.clarifyStreak < 1) return { escalate: false, clarify: true };
    return { escalate: true, code: 'LOW_CONFIDENCE', reason: `Confidence ${a.confidence}% is below the ${POLICY.CONFIDENCE_THRESHOLD}% threshold` };
  }
  if (session.frustration >= 3 || a.frustration >= 3) return { escalate: true, code: 'FRUSTRATION', reason: 'Repeated frustration / complex dispute detected' };
  if (facts && facts.anomalies.length) return { escalate: true, code: 'ANOMALY', reason: facts.anomalies.map((x) => x.code).join(', ') };
  if (!exempt && PROBLEM_INTENTS.has(a.intent) && recordIntent(session, a.intent) >= 3) return { escalate: true, code: 'REPEATED_ISSUE', reason: 'Same problem raised 3+ times in 20 minutes' };
  return { escalate: false };
}
function escalationNotice(lang, code) {
  const why = {
    USER_REQUEST: X('You asked for a human agent.', 'আপনি সরাসরি একজন হিউম্যান এজেন্টের সাথে কথা বলতে চেয়েছেন।'),
    LOW_CONFIDENCE: X('I could not understand this confidently, and I would rather not guess.', 'আমি বিষয়টি পুরোপুরি নিশ্চিত হতে পারিনি, তাই অনুমান করে উত্তর দিতে চাই না।'),
    FRUSTRATION: X('I can see this has been frustrating, and I am sorry.', 'বিষয়টি আপনার জন্য বিরক্তিকর হয়ে উঠেছে বুঝতে পারছি, আমি দুঃখিত।'),
    ANOMALY: X('My live check found something that needs a human to verify.', 'আমার লাইভ যাচাইয়ে এমন একটি বিষয় ধরা পড়েছে যা একজন এজেন্টের যাচাই করা প্রয়োজন।'),
    REPEATED_ISSUE: X('This issue keeps coming back, so a human should take over.', 'একই সমস্যা বারবার দেখা দেওয়ায় এখন একজন এজেন্ট বিষয়টি দেখবেন।'),
  }[code] || X('A human agent should look at this.', 'একজন এজেন্ট বিষয়টি পর্যালোচনা করবেন।');
  return card('🎫 Escalating to a Live Human Agent', esc(pickLang(why, lang)) + '\n' + esc(tr2(lang, 'I am opening a ticket now and attaching everything I already checked, so you will not need to repeat yourself.', 'আমি এখনই একটি লাইভ টিকেট খুলছি এবং ইতোমধ্যে যা যাচাই করেছি সব তথ্য যুক্ত করে দিচ্ছি — আপনাকে নতুন করে বলতে হবে না।')));
}

async function buildPreAudit(session, profile, a, facts, trigger) {
  const u = session.user || {};
  const lines = [];
  lines.push(kv('Client', `${[u.first_name, u.last_name].filter(Boolean).join(' ')}${u.username ? ' (@' + u.username + ')' : ''}`), kv('Telegram ID', session.uid), kv('Roles', profile ? profile.roles : 'unknown'), kv('Active portal', session.role || 'none'));
  if (profile && profile.advertiser) lines.push(kv('Advertiser ID', profile.advertiser.advCode));
  if (profile && profile.publisher) lines.push(kv('Publisher ID', profile.publisher.pubCode));
  lines.push(kv('Language', session.lang === 'bn' ? 'বাংলা' : 'English'));
  const cards = [card('👤 Client Profile', lines.join('\n'))];
  const brain = [];
  if (a) brain.push(kv('Detected intent', a.intent), kv('Confidence', a.confidence + '%'), kv('Frustration score', a.frustration));
  brain.push(kv('Escalation trigger', trigger && trigger.reason ? trigger.reason : 'N/A'));
  if (a && a.entities) {
    const e = a.entities;
    const ent = [e.campaignId && 'campaign ' + e.campaignId, e.orderId && 'order ' + e.orderId, e.bareId && e.bareId, e.channel, e.amount && String(e.amount), e.method, e.txId && 'tx ' + e.txId].filter(Boolean);
    if (ent.length) brain.push(kv('Entities', ent.join(', ')));
  }
  cards.push(card('🧠 SR-Brain Analysis', brain.join('\n')));
  if (facts && (facts.evidence.length || facts.rootCause)) {
    const body = [...facts.evidence];
    if (facts.rootCause) body.push('', '<b>Diagnosis:</b> ' + esc(pickLang(facts.rootCause, 'en')));
    cards.push(card('🔎 Pre-Audited Facts', packLines(body, 3000)));
  }
  if (facts && facts.anomalies.length) cards.push(card('⚠️ Anomalies Detected', facts.anomalies.map((x) => `• <b>${esc(x.code)}</b>: ${esc(pickLang(x.text, 'en'))}`).join('\n')));
  try {
    const snap = [];
    if (profile && profile.advertiser) {
      const w = normWallet(profile.advertiser.data, 'users');
      snap.push(`<b>Advertiser wallet:</b> ${esc(fmtUsd(w.balance))} available`);
      const [camps, deps] = await Promise.all([getCampaigns(profile), getDeposits(profile)]);
      const counts = {}; camps.forEach((c) => { counts[c.status] = (counts[c.status] || 0) + 1; });
      snap.push(`Campaigns: ${camps.length}${camps.length ? ' (' + Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(', ') + ')' : ''}`);
      deps.slice(0, 3).forEach((d) => snap.push(`Deposit ${esc(d.trxCode)}: ${esc(fmtUsd(d.amount))} ${esc(d.method)} ${esc(d.status)} ${esc(fmtDate(d.createdAt, d.date))}`));
    }
    if (profile && profile.publisher) {
      const w = normWallet(profile.publisher.data, 'publishers');
      snap.push(`<b>Publisher wallet:</b> ${esc(fmtBdt(w.balance))} available · ${esc(fmtBdt(w.escrow))} pending`);
      const [orders, chans, wds] = await Promise.all([getOrders(profile, 'publisher'), getChannels(profile), getWithdrawals(profile)]);
      const counts = {}; orders.forEach((o) => { counts[o.status] = (counts[o.status] || 0) + 1; });
      snap.push(`Orders: ${orders.length}${orders.length ? ' (' + Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(', ') + ')' : ''}`);
      for (const c of chans.slice(0, 4)) {
        const ref = channelRef(c);
        if (ref === null) { snap.push(`Property ${esc(c.title)}: no @username/chatId`); continue; }
        const l = await liveChannelCheck(ref);
        snap.push(`Property ${esc(l.username || c.title)}: ${esc(stripHtml(botStatusLabel(l.botStatus)))}, members ${l.memberCount !== null ? l.memberCount : 'N/A'}${l.missing.length && l.reachable ? ', missing ' + esc(l.missing.map((p) => PERM_LABELS[p] || p).join('/')) : ''}`);
      }
      wds.slice(0, 3).forEach((wd) => snap.push(`Withdrawal ${esc(wd.payoutCode)}: ${esc(fmtBdt(wd.amount))} ${esc(wd.method)} ${esc(wd.status)} ${esc(fmtDate(wd.createdAt, wd.date))}`));
    }
    if (snap.length) cards.push(card('💼 Account Snapshot', packLines(snap, 3000)));
  } catch (e) { cards.push(card('💼 Account Snapshot', 'Could not be collected: ' + esc(clip(errMsg(e), 120)))); }
  if (session.history.length) cards.push(card('💬 Recent Client Messages', packLines(session.history.slice(-5).map((h) => '• ' + esc(clip(h, 220))), 1500)));
  return cards;
}

const sessions = new Map();
const buckets = new Map();
const adminReply = new Map();
const msgTicketMap = new Map();
const ticketCache = new Map();

function getSession(user) {
  let s = sessions.get(user.id);
  if (!s) {
    s = { uid: user.id, role: null, mode: 'menu', ctx: null, ticketId: null, ticketLoaded: false, lang: null, lastSeen: Date.now(), clarifyStreak: 0, frustration: 0, history: [], intentLog: {}, pendingMsg: null, lastAnalysis: null, lastFacts: null, lastAckAt: 0, warnedAt: 0, user };
    sessions.set(user.id, s);
  }
  s.lastSeen = Date.now();
  s.user = { id: user.id, first_name: user.first_name, last_name: user.last_name, username: user.username };
  return s;
}
function allow(uid, cost = 1) {
  const now = Date.now();
  const cap = isAdmin(uid) ? 20 : 8;
  let b = buckets.get(uid);
  if (!b) { b = { tokens: cap, ts: now }; buckets.set(uid, b); }
  b.tokens = Math.min(cap, b.tokens + (now - b.ts) / 1500);
  b.ts = now;
  if (b.tokens >= cost) { b.tokens -= cost; return true; }
  return false;
}
function rememberMsg(chatId, messageId, ticketId) {
  msgTicketMap.set(`${chatId}:${messageId}`, ticketId);
  if (msgTicketMap.size > 6000) { const it = msgTicketMap.keys(); for (let i = 0; i < 1000; i++) msgTicketMap.delete(it.next().value); }
}
function cleanupCaches() {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.lastSeen > POLICY.SESSION_TTL_MS) sessions.delete(k);
  for (const [k, b] of buckets) if (now - b.ts > 10 * 60 * 1000) buckets.delete(k);
  for (const [k, v] of profileCache) if (now - v.ts > 5 * 60 * 1000) profileCache.delete(k);
  for (const [k, v] of liveCache) if (now - v.ts > 5 * 60 * 1000) liveCache.delete(k);
  for (const [k, v] of ticketCache) if (now - v.ts > 5 * 60 * 1000) ticketCache.delete(k);
  for (const [k, v] of adminReply) if (now - v.ts > POLICY.ADMIN_REPLY_TTL_MS) adminReply.delete(k);
}

const btn = (text, cb, style = 'primary') => ({ text, callback_data: cb, style });
const isParseError = (e) => /can't parse entities|parse entities|unsupported start tag|can't find end tag/i.test(errMsg(e));
const isStyleError = (e) => /style|BUTTON_TYPE_INVALID|reply_markup/i.test(errMsg(e));

function stripMarkupStyles(markup) {
  if (!markup || !Array.isArray(markup.inline_keyboard)) return markup;
  return {
    ...markup,
    inline_keyboard: markup.inline_keyboard.map((row) =>
      row.map((item) => {
        const copy = Object.assign({}, item);
        delete copy.style;
        return copy;
      })
    ),
  };
}

async function tgSend(chatId, html, extra = {}) {
  const opts = Object.assign({ parse_mode: 'HTML', disable_web_page_preview: true }, extra);
  try { return await bot.sendMessage(chatId, html, opts); }
  catch (e) {
    if (opts.reply_markup && isStyleError(e)) {
      const oStyle = Object.assign({}, opts, { reply_markup: stripMarkupStyles(opts.reply_markup) });
      try { return await bot.sendMessage(chatId, html, oStyle); } catch (e2) { if (!isParseError(e2)) throw e2; }
    }
    if (isParseError(e)) {
      const o2 = Object.assign({}, opts);
      delete o2.parse_mode;
      try { return await bot.sendMessage(chatId, stripHtml(html), o2); }
      catch (e3) {
        if (o2.reply_markup && isStyleError(e3)) {
          return bot.sendMessage(chatId, stripHtml(html), Object.assign({}, o2, { reply_markup: stripMarkupStyles(o2.reply_markup) }));
        }
        throw e3;
      }
    }
    throw e;
  }
}
async function tgSendSafe(chatId, html, extra = {}) {
  try { return await tgSend(chatId, html, extra); } catch (e) { log.warn(`tgSend ${chatId}: ${errMsg(e)}`); return null; }
}
async function tgEdit(chatId, messageId, html, markup) {
  const opts = { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', disable_web_page_preview: true };
  if (markup) opts.reply_markup = markup;
  try { return await bot.editMessageText(html, opts); }
  catch (e) {
    if (/not modified/i.test(errMsg(e))) return null;
    if (markup && isStyleError(e)) {
      try { return await bot.editMessageText(html, Object.assign({}, opts, { reply_markup: stripMarkupStyles(markup) })); } catch (e2) { if (!isParseError(e2)) throw e2; }
    }
    if (isParseError(e)) {
      delete opts.parse_mode;
      try { return await bot.editMessageText(stripHtml(html), opts); }
      catch (e3) {
        if (markup && isStyleError(e3)) {
          return bot.editMessageText(stripHtml(html), Object.assign({}, opts, { reply_markup: stripMarkupStyles(markup) }));
        }
        throw e3;
      }
    }
    throw e;
  }
}
async function tgEditMarkup(markup, opts) {
  try { return await bot.editMessageReplyMarkup(markup, opts); }
  catch (e) {
    if (isStyleError(e)) return bot.editMessageReplyMarkup(stripMarkupStyles(markup), opts).catch(() => {});
    return null;
  }
}

function groupCards(cards, max = 3900) {
  const groups = [];
  let cur = '';
  for (const c of cards) {
    if (cur && cur.length + c.length + DIVIDER.length > max) { groups.push(cur); cur = ''; }
    cur += (cur ? DIVIDER : '') + c;
  }
  if (cur) groups.push(cur);
  return groups;
}

async function presentCards(chatId, cards, rows, cbMsg) {
  const groups = groupCards(cards, 3900);
  const markup = rows && rows.length ? { inline_keyboard: rows } : undefined;
  for (let i = 0; i < groups.length; i++) {
    const last = i === groups.length - 1;
    if (i === 0 && cbMsg && groups.length === 1) {
      try { await tgEdit(chatId, cbMsg.message_id, groups[0], markup); return; } catch (e) { log.debug('edit fallback: ' + errMsg(e)); }
    }
    await tgSend(chatId, groups[i], last && markup ? { reply_markup: markup } : {});
  }
}

const ticketBanner = (id) => card(`🎫 Active Ticket #${id} is locked & open`, 'Any text or media you send goes directly to your Support Agent.\nOnly an authorized admin can mark it resolved.');
const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? '@' + u.username : String(u.id));

async function getTicket(id, force = false) {
  const c = ticketCache.get(String(id));
  if (!force && c && Date.now() - c.ts < 20000) return c.data;
  const d = await fsGet(FS_COL.tickets, id);
  if (d) ticketCache.set(String(id), { ts: Date.now(), data: d });
  return d;
}
const setTicketCache = (t) => ticketCache.set(String(t.id), { ts: Date.now(), data: t });

async function nextTicketId() {
  try {
    const ref = FS.collection(FS_COL.meta).doc(FS_COL.ticketCounterDoc);
    return await retry(() => FS.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const n = (s.exists ? num(s.data().n, 1000) : 1000) + 1;
      tx.set(ref, { n, updatedAt: Date.now() }, { merge: true });
      return n;
    }), { retries: 2, timeout: 10000, label: 'ticket counter' });
  } catch (e) {
    log.warn('ticket counter fallback: ' + errMsg(e));
    return Number(String(Date.now()).slice(-9));
  }
}
async function ensureTicketState(session) {
  if (session.ticketLoaded) return session.ticketId;
  try {
    const d = await fsGet(FS_COL.activeTickets, session.uid);
    if (d && d.ticketId) {
      const t = await getTicket(d.ticketId, true);
      session.ticketId = t && (t.status === 'open' || t.status === 'claimed') ? t.ticketId || t.id : null;
      if (!session.ticketId) await fsDelete(FS_COL.activeTickets, session.uid).catch(() => {});
    } else session.ticketId = null;
    session.ticketLoaded = true;
  } catch (e) { log.warn('ensureTicketState: ' + errMsg(e)); }
  return session.ticketId;
}

function adminKeyboard(t) {
  const claim = t.claimedBy ? btn(`🔒 Claimed: ${clip(t.claimedByName || t.claimedBy, 14)}`, 't:noop', 'primary') : btn('🙋 Claim Ticket', `t:claim:${t.id}`, 'primary');
  return { inline_keyboard: [[claim], [btn('✍️ Direct Reply', `t:reply:${t.id}`, 'primary'), btn('✅ Mark Resolved', `t:resolve:${t.id}`, 'success')]] };
}
function adminTargets(t) {
  if (CONFIG.ADMIN_GROUP_ID !== null) return [CONFIG.ADMIN_GROUP_ID];
  if (t && t.claimedBy) return [t.claimedBy];
  return [...ADMIN_IDS];
}
async function deliverToAdmins(t, fn) {
  let ok = 0;
  for (const chat of adminTargets(t)) { try { await fn(chat); ok++; } catch (e) { log.warn(`admin deliver ${chat}: ${errMsg(e)}`); } }
  if (!ok) for (const id of ADMIN_IDS) { try { await fn(id); ok++; } catch (e) { log.warn(`admin DM ${id}: ${errMsg(e)}`); } }
  return ok;
}

function extractMedia(msg) {
  if (msg.text) return { type: 'text', text: msg.text, msg };
  const cap = msg.caption || '';
  if (msg.photo && msg.photo.length) return { type: 'photo', fileId: msg.photo[msg.photo.length - 1].file_id, caption: cap, msg };
  if (msg.document) return { type: 'document', fileId: msg.document.file_id, caption: cap, msg };
  if (msg.video) return { type: 'video', fileId: msg.video.file_id, caption: cap, msg };
  if (msg.animation) return { type: 'animation', fileId: msg.animation.file_id, caption: cap, msg };
  if (msg.audio) return { type: 'audio', fileId: msg.audio.file_id, caption: cap, msg };
  if (msg.voice) return { type: 'voice', fileId: msg.voice.file_id, caption: cap, msg };
  if (msg.video_note) return { type: 'video_note', fileId: msg.video_note.file_id, caption: '', msg };
  if (msg.sticker) return { type: 'sticker', fileId: msg.sticker.file_id, caption: '', msg };
  return { type: 'other', caption: cap, msg };
}
async function sendMediaTo(chatId, m, headerHtml, replyOpts = {}) {
  const base = Object.assign({ parse_mode: 'HTML' }, replyOpts);
  const withCap = async (fn) => { try { return [await fn(Object.assign({ caption: headerHtml }, base))]; } catch (e) { if (isParseError(e)) return [await fn(Object.assign({ caption: stripHtml(headerHtml) }, replyOpts))]; throw e; } };
  switch (m.type) {
    case 'photo': return withCap((o) => bot.sendPhoto(chatId, m.fileId, o));
    case 'document': return withCap((o) => bot.sendDocument(chatId, m.fileId, o));
    case 'video': return withCap((o) => bot.sendVideo(chatId, m.fileId, o));
    case 'animation': return withCap((o) => bot.sendAnimation(chatId, m.fileId, o));
    case 'audio': return withCap((o) => bot.sendAudio(chatId, m.fileId, o));
    case 'voice': return withCap((o) => bot.sendVoice(chatId, m.fileId, o));
    case 'video_note': { const h = await tgSend(chatId, headerHtml, replyOpts); return [h, await bot.sendVideoNote(chatId, m.fileId, replyOpts)]; }
    case 'sticker': { const h = await tgSend(chatId, headerHtml, replyOpts); return [h, await bot.sendSticker(chatId, m.fileId, replyOpts)]; }
    default: { const h = await tgSend(chatId, headerHtml, replyOpts); return [h, await bot.copyMessage(chatId, m.msg.chat.id, m.msg.message_id)]; }
  }
}
const logTicketMessage = (id, doc) => fbCall('ticket msg log', () => FS.collection(FS_COL.tickets).doc(String(id)).collection(FS_COL.ticketMessages).add(Object.assign({ ts: Date.now() }, doc))).catch((e) => log.warn('ticket msg log: ' + errMsg(e)));
const bumpMsgCount = (id) => fsUpdate(FS_COL.tickets, id, { msgCount: admin.firestore.FieldValue.increment(1), lastMessageAt: Date.now() }).catch(() => {});

async function openLiveTicket(session, profile, { a, facts, trigger }) {
  if (session.ticketId) return { existing: true, id: session.ticketId };
  const u = session.user;
  const id = await nextTicketId();
  const t = {
    id, userId: u.id, userName: fullName(u), username: u.username || null, role: session.role || null, roles: profile ? profile.roles : 'unknown',
    pubId: profile && profile.publisher ? profile.publisher.pubCode : null,
    advId: profile && profile.advertiser ? profile.advertiser.advCode : null,
    status: 'open', claimedBy: null, claimedByName: null,
    createdAt: Date.now(), createdAtIso: new Date().toISOString(), reason: trigger.reason, trigger: trigger.code, intent: a ? a.intent : null,
    confidence: a ? a.confidence : null, lang: session.lang || 'en', msgCount: 0, adminRoots: {},
  };
  await fsSet(FS_COL.tickets, id, t, false);
  await fsSet(FS_COL.activeTickets, u.id, { ticketId: id, createdAt: t.createdAt }, false);
  setTicketCache(t);
  session.ticketId = id; session.ticketLoaded = true; session.mode = 'menu';
  const audit = await buildPreAudit(session, profile, a, facts, trigger);
  const plain = stripHtml(audit.join(DIVIDER));
  fsUpdate(FS_COL.tickets, id, { preAuditText: clip(plain, 9000) }).catch(() => {});
  const headerHtml = card(`🎫 New Support Ticket #${id}`, [
    kv('Client', `${t.userName}${t.username ? ' (@' + t.username + ')' : ''}`), kv('Telegram ID', t.userId), kv('Roles', t.roles), kv('Trigger', `${t.trigger} — ${t.reason}`),
    '', '✍️ <i>Use <b>Direct Reply</b> or simply Telegram-reply to any message of this ticket.</i>',
  ].join('\n'));
  const groups = groupCards(audit);
  const ok = await deliverToAdmins(t, async (chat) => {
    const head = await tgSend(chat, headerHtml, { reply_markup: adminKeyboard(t) });
    rememberMsg(chat, head.message_id, id);
    t.adminRoots[chat] = head.message_id;
    for (const g of groups) { const m = await tgSend(chat, g, { reply_to_message_id: head.message_id, allow_sending_without_reply: true }); rememberMsg(chat, m.message_id, id); }
  });
  fsUpdate(FS_COL.tickets, id, { adminRoots: t.adminRoots }).catch(() => {});
  setTicketCache(t);
  if (!ok) log.error(`Ticket #${id}: could not notify any admin`);
  const lang = session.lang || 'en';
  await tgSendSafe(u.id, card(`🎫 Live Support Ticket #${id} Opened`, esc(tr2(lang,
    'A human agent from SR AdNet Support will reply right here.\n🔒 This ticket is locked and stays open until an agent resolves it.\n📎 Send any text, photos (payment screenshots / proofs), documents or videos now — everything goes straight to your agent.',
    'SR AdNet সাপোর্টের একজন এজেন্ট এখানেই উত্তর দেবেন।\n🔒 এই টিকেটটি লক করা — এজেন্ট সমাধান না করা পর্যন্ত খোলা থাকবে।\n📎 টেক্সট, ছবি (পেমেন্ট স্ক্রিনশট/প্রুফ), ডকুমেন্ট বা ভিডিও এখনই পাঠান — সবকিছু সরাসরি এজেন্টের কাছে যাবে।'))));
  if (session.pendingMsg) { const pm = session.pendingMsg; session.pendingMsg = null; await relayUserToAdmins(t, pm, session).catch((e) => log.warn('pending relay: ' + errMsg(e))); }
  return { id, ok };
}

async function relayUserToAdmins(ticketIn, msg, session) {
  const t = (await getTicket(ticketIn.id || ticketIn).catch(() => null)) || (typeof ticketIn === 'object' ? ticketIn : null);
  if (!t) throw new Error('ticket not found');
  const m = extractMedia(msg);
  const u = msg.from;
  const header = `🎫 <b>Ticket #${t.id}</b> · 👤 ${esc(fullName(u))}${u.username ? ' (@' + esc(u.username) + ')' : ''} · <code>${u.id}</code>`;
  const body = m.type === 'text' ? `${header}\n<blockquote>${esc(clip(m.text, 3300))}</blockquote>` : `${header}${m.caption ? '\n<blockquote>' + esc(clip(m.caption, 700)) + '</blockquote>' : ''}`;
  const ok = await deliverToAdmins(t, async (chat) => {
    const root = t.adminRoots && t.adminRoots[chat];
    const ro = root ? { reply_to_message_id: root, allow_sending_without_reply: true } : {};
    const sent = m.type === 'text' ? [await tgSend(chat, body, ro)] : await sendMediaTo(chat, m, body, ro);
    sent.filter(Boolean).forEach((s) => rememberMsg(chat, s.message_id, t.id));
  });
  logTicketMessage(t.id, { dir: 'in', type: m.type, text: m.type === 'text' ? clip(m.text, 3000) : clip(m.caption, 1000), fileId: m.fileId || null, from: u.id });
  bumpMsgCount(t.id);
  if (!ok) { await tgSendSafe(u.id, '⚠️ I could not deliver your message to the agents just now. Please send it again in a moment.'); return false; }
  if (Date.now() - session.lastAckAt > 90000) { session.lastAckAt = Date.now(); await tgSendSafe(u.id, `✅ <i>Delivered to your agent (Ticket #${esc(t.id)}).</i>`); }
  return true;
}

async function claimTicket(id, adm) {
  const ref = FS.collection(FS_COL.tickets).doc(String(id));
  const res = await retry(() => FS.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return { ok: false, reason: 'notfound' };
    const d = s.data();
    if (d.status === 'resolved') return { ok: false, reason: 'resolved' };
    if (d.claimedBy && d.claimedBy !== adm.id && !isOwner(adm.id)) return { ok: false, reason: 'claimed', by: d.claimedByName || d.claimedBy };
    if (d.claimedBy === adm.id) return { ok: true, already: true, ticket: d };
    const upd = { status: 'claimed', claimedBy: adm.id, claimedByName: fullName(adm), claimedAt: Date.now() };
    tx.update(ref, upd);
    return { ok: true, ticket: Object.assign({}, d, upd) };
  }), { retries: 1, timeout: 10000, label: 'claim' });
  if (res.ok) setTicketCache(res.ticket);
  return res;
}
async function resolveTicket(id, adm) {
  const t = await getTicket(id, true);
  if (!t) return { ok: false, reason: 'notfound' };
  if (t.status === 'resolved') return { ok: false, reason: 'resolved', ticket: t };
  if (t.claimedBy && t.claimedBy !== adm.id && !isOwner(adm.id)) return { ok: false, reason: 'claimed', by: t.claimedByName || t.claimedBy };
  const now = Date.now();
  const upd = { status: 'resolved', resolvedAt: now, resolvedBy: adm.id, resolvedByName: fullName(adm), resolutionMs: now - (t.createdAt || now) };
  await fsUpdate(FS_COL.tickets, id, upd);
  await fsDelete(FS_COL.activeTickets, t.userId).catch((e) => log.warn('active_tickets delete: ' + errMsg(e)));
  fsAdd(FS_COL.ticketEvents, { ticketId: id, userId: t.userId, type: 'resolved', by: adm.id, byName: fullName(adm), at: now, resolutionMs: upd.resolutionMs, msgCount: t.msgCount || 0 }).catch(() => {});
  const nt = Object.assign({}, t, upd);
  setTicketCache(nt);
  for (const [k, v] of adminReply) if (String(v.ticketId) === String(id)) adminReply.delete(k);
  const s = sessions.get(t.userId);
  if (s) { s.ticketId = null; s.ticketLoaded = true; s.mode = 'menu'; }
  const lang = t.lang || 'en';
  await tgSendSafe(t.userId, card(`✅ Ticket #${id} Resolved`, esc(tr2(lang, 'Your ticket has been resolved by SR AdNet Support. Thank you for your patience! You can use /start any time for your portal, or ask SR-Brain again.', 'SR AdNet সাপোর্ট আপনার টিকেট সমাধান করেছে। ধৈর্যের জন্য ধন্যবাদ! পোর্টালে যেতে /start দিন অথবা আবার SR-Brain-কে জিজ্ঞাসা করুন।'))), { reply_markup: { inline_keyboard: [[btn('🏠 Open Portal', 'n:home', 'success')]] } });
  return { ok: true, ticket: nt };
}

function ticketFromReply(msg) {
  const r = msg.reply_to_message;
  if (!r) return null;
  const mapped = msgTicketMap.get(`${msg.chat.id}:${r.message_id}`);
  if (mapped) return mapped;
  const m = String(r.text || r.caption || '').match(/Ticket #(\d{3,12})/);
  return m ? Number(m[1]) : null;
}

async function routeAdminToClient(ticketId, msg, adm) {
  const chat = msg.chat.id;
  const t = await getTicket(ticketId, true).catch(() => null);
  if (!t) return tgSendSafe(chat, `❌ Ticket #${esc(ticketId)} not found.`, { reply_to_message_id: msg.message_id });
  if (t.status === 'resolved') return tgSendSafe(chat, `🔒 Ticket #${esc(ticketId)} is already resolved.`, { reply_to_message_id: msg.message_id });
  if (t.claimedBy && t.claimedBy !== adm.id && !isOwner(adm.id)) return tgSendSafe(chat, `🔒 Ticket #${esc(ticketId)} is claimed by <b>${esc(t.claimedByName || t.claimedBy)}</b>. Only they (or the owner) can reply.`, { reply_to_message_id: msg.message_id });
  if (!t.claimedBy) { const c = await claimTicket(ticketId, adm).catch(() => ({ ok: false })); if (!c.ok && c.reason === 'claimed') return tgSendSafe(chat, `🔒 Just claimed by <b>${esc(c.by)}</b>.`, { reply_to_message_id: msg.message_id }); }
  const m = extractMedia(msg);
  const prefix = '🛡️ <b>SR AdNet Support:</b>';
  try {
    if (m.type === 'text') await tgSend(t.userId, `${prefix}\n${card(`Ticket #${ticketId}`, esc(clip(m.text, 3500)))}`);
    else await sendMediaTo(t.userId, m, `${prefix}${m.caption ? '\n' + esc(clip(m.caption, 850)) : ''}`);
    logTicketMessage(ticketId, { dir: 'out', type: m.type, text: m.type === 'text' ? clip(m.text, 3000) : clip(m.caption, 1000), fileId: m.fileId || null, from: adm.id });
    bumpMsgCount(ticketId);
    await tgSendSafe(chat, `✅ <i>Delivered to client · Ticket #${esc(ticketId)}</i>`, { reply_to_message_id: msg.message_id });
  } catch (e) {
    log.warn(`admin→client failed: ${errMsg(e)}`);
    await tgSendSafe(chat, `❌ Could not deliver to the client: ${esc(clip(errMsg(e), 160))}`, { reply_to_message_id: msg.message_id });
  }
}

async function adminListTickets(chat) {
  const out = [];
  for (const st of ['open', 'claimed']) {
    try {
      const snap = await fbCall('list tickets', () => FS.collection(FS_COL.tickets).where('status', '==', st).limit(25).get());
      snap.docs.forEach((d) => out.push(d.data()));
    } catch (e) { log.warn('list tickets: ' + errMsg(e)); }
  }
  out.sort((a, b) => a.createdAt - b.createdAt);
  if (!out.length) return tgSendSafe(chat, card('🎫 Open Tickets', 'No open tickets 🎉'));
  return tgSendSafe(chat, card(`🎫 Open Tickets (${out.length})`, packLines(out.map((t) => `#${esc(t.id)} · ${esc(t.userName)} · ${esc(t.status)}${t.claimedByName ? ' (' + esc(t.claimedByName) + ')' : ''} · ${esc(fmtDuration(Date.now() - t.createdAt))} ago`))));
}

async function handleAdminMessage(msg) {
  const uid = msg.from.id;
  if (!isAdmin(uid)) return;
  const chat = msg.chat.id;
  const text = msg.text ? sanitizeInput(msg.text, 4000) : '';
  const cmdM = text.match(/^\/([A-Za-z_]+)(?:@\w+)?(?:\s+(.*))?$/);
  if (cmdM) {
    const cmd = cmdM[1].toLowerCase(), arg = (cmdM[2] || '').trim();
    if (cmd === 'done') { adminReply.delete(uid); return tgSendSafe(chat, '✅ Direct Reply mode is OFF.'); }
    if (cmd === 'tickets' || cmd === 'open') return adminListTickets(chat);
    if (cmd === 'whoami') return tgSendSafe(chat, `🛡️ ${isOwner(uid) ? 'Owner' : 'Authorized admin'} · ID <code>${uid}</code> · chat <code>${chat}</code>`);
    if (cmd === 'claim' || cmd === 'resolve') {
      const id = Number((arg.match(/\d+/) || [])[0]);
      if (!id) return tgSendSafe(chat, `Usage: /${cmd} &lt;ticket id&gt;`);
      const r = cmd === 'claim' ? await claimTicket(id, msg.from) : await resolveTicket(id, msg.from);
      return tgSendSafe(chat, r.ok ? `✅ ${cmd === 'claim' ? 'Claimed' : 'Resolved'} ticket #${id}.` : `❌ ${r.reason === 'claimed' ? 'Claimed by ' + esc(r.by) : esc(r.reason)}`);
    }
    if (cmd === 'adminhelp') return tgSendSafe(chat, card('🛡️ Admin Commands', '/tickets — list open tickets\n/claim &lt;id&gt; · /resolve &lt;id&gt;\n/done — stop Direct Reply mode\n/whoami\n\nReply natively to any ticket message, or tap ✍️ Direct Reply.'));
    return;
  }
  let ticketId = ticketFromReply(msg);
  if (!ticketId) {
    const st = adminReply.get(uid);
    if (st && st.chatId === chat && Date.now() - st.ts < POLICY.ADMIN_REPLY_TTL_MS) { ticketId = st.ticketId; st.ts = Date.now(); }
  }
  if (!ticketId) return;
  await routeAdminToClient(ticketId, msg, msg.from);
}

async function handleTicketCallback(q, parts) {
  const action = parts[1], id = parts[2];
  const adm = q.from, chat = q.message.chat.id;
  if (action === 'noop') return bot.answerCallbackQuery(q.id).catch(() => {});
  if (!isAdmin(adm.id)) return bot.answerCallbackQuery(q.id, { text: '⛔ Not authorized', show_alert: true }).catch(() => {});
  if (action === 'claim') {
    const r = await claimTicket(id, adm);
    if (!r.ok) return bot.answerCallbackQuery(q.id, { text: r.reason === 'claimed' ? `🔒 Already claimed by ${r.by}` : r.reason === 'resolved' ? 'Ticket already resolved' : 'Ticket not found', show_alert: true }).catch(() => {});
    await bot.answerCallbackQuery(q.id, { text: '🙋 Ticket claimed — it is locked to you.' }).catch(() => {});
    await tgEditMarkup(adminKeyboard(r.ticket), { chat_id: chat, message_id: q.message.message_id });
    if (!r.already) await tgSendSafe(chat, `🙋 Ticket #${esc(id)} claimed by <b>${esc(fullName(adm))}</b>.`, { reply_to_message_id: q.message.message_id });
    return;
  }
  if (action === 'reply') {
    const t = await getTicket(id, true);
    if (!t) return bot.answerCallbackQuery(q.id, { text: 'Ticket not found', show_alert: true }).catch(() => {});
    if (t.status === 'resolved') return bot.answerCallbackQuery(q.id, { text: 'Ticket already resolved', show_alert: true }).catch(() => {});
    if (t.claimedBy && t.claimedBy !== adm.id && !isOwner(adm.id)) return bot.answerCallbackQuery(q.id, { text: `🔒 Claimed by ${t.claimedByName || t.claimedBy}`, show_alert: true }).catch(() => {});
    if (!t.claimedBy) { const c = await claimTicket(id, adm).catch(() => ({ ok: false })); if (c.ok) await tgEditMarkup(adminKeyboard(c.ticket), { chat_id: chat, message_id: q.message.message_id }); }
    adminReply.set(adm.id, { ticketId: Number(id), chatId: chat, ts: Date.now() });
    await bot.answerCallbackQuery(q.id, { text: '✍️ Direct Reply ON' }).catch(() => {});
    return tgSendSafe(chat, `✍️ <b>Direct Reply ON</b> for Ticket #${esc(id)} (${esc(fullName(adm))}).\nEvery message you send in <i>this chat</i> goes to the client until you send /done (auto-off after ${Math.round(POLICY.ADMIN_REPLY_TTL_MS / 60000)} min idle).`, { reply_to_message_id: q.message.message_id });
  }
  if (action === 'resolve') {
    const r = await resolveTicket(id, adm);
    if (!r.ok) return bot.answerCallbackQuery(q.id, { text: r.reason === 'claimed' ? `🔒 Claimed by ${r.by}` : r.reason === 'resolved' ? 'Already resolved' : 'Ticket not found', show_alert: true }).catch(() => {});
    await bot.answerCallbackQuery(q.id, { text: '✅ Ticket resolved' }).catch(() => {});
    await tgEditMarkup({ inline_keyboard: [[btn(`✅ Resolved by ${clip(fullName(adm), 18)}`, 't:noop', 'success')]] }, { chat_id: chat, message_id: q.message.message_id });
    return tgSendSafe(chat, `✅ Ticket #${esc(id)} resolved by <b>${esc(fullName(adm))}</b> — the client was notified and unlocked.`, { reply_to_message_id: q.message.message_id });
  }
}

function webBtn(text, url, style = 'primary') {
  if (!url) return null;
  if (/^https?:\/\/t\.me\//i.test(url)) return { text, url, style };
  return /^https:\/\//i.test(url) ? { text, web_app: { url }, style } : { text, url, style };
}
function registrationRows() {
  const rows = [];
  const a = webBtn('📢 Register as Advertiser', CONFIG.ADVERTISER_WEBAPP_URL, 'primary');
  const p = webBtn('📻 Register as Publisher', CONFIG.PUBLISHER_WEBAPP_URL, 'success');
  if (a) rows.push([a]);
  if (p) rows.push([p]);
  rows.push([btn('🔄 I have registered — Check again', 'n:home', 'primary')]);
  return rows;
}
const dbDownCard = () => card('⚠️ Temporarily Unavailable', 'Our database could not be reached just now. Please try again in a minute. If it is urgent and you already have a live ticket, keep writing here — your messages still reach the agent.');

function portalRows(role, profile) {
  const rows = role === 'advertiser'
    ? [
        [btn('💰 Wallet & Balance', 'a:wallet', 'success'), btn('📊 Active Campaigns', 'a:camps', 'primary')],
        [btn('❌ Why Was My Ad Rejected?', 'a:reject', 'danger')],
        [btn('🧾 Deposit & Ledger', 'a:ledger', 'primary'), btn('📜 Rules & Compliance', 'a:rules', 'primary')],
        [btn('🤖 Ask SR-Brain AI / Support', 'a:ai', 'success')],
      ]
    : [
        [btn('💰 Wallet & Balance', 'b:wallet', 'success'), btn('📻 Channels & Group Health', 'b:channels', 'success')],
        [btn('📡 Live Broadcast Orders', 'b:orders', 'primary'), btn('⛔ Why Was My Post Terminated?', 'b:term', 'danger')],
        [btn('💸 Withdrawal & Payout', 'b:payout', 'success'), btn('📜 Rules & Compliance', 'b:rules', 'primary')],
        [btn('🤖 Ask SR-Brain AI / Support', 'b:ai', 'success')],
      ];
  if (profile.roles === 'both') rows.push([btn(role === 'advertiser' ? '🔄 Switch to 📻 Publisher Portal' : '🔄 Switch to 📢 Advertiser Portal', role === 'advertiser' ? 'p:pub' : 'p:adv', 'primary')]);
  return rows;
}
async function showPortal(chatId, session, profile, cbMsg) {
  const role = session.role;
  const cards = [];
  if (session.ticketId) cards.push(ticketBanner(session.ticketId));
  if (role === 'advertiser') {
    const w = normWallet(profile.advertiser.data, 'users');
    cards.push(card('📢 Advertiser Portal', `Welcome back, <b>${esc(displayName(session, profile))}</b>!\n🆔 Advertiser ID: <code>${esc(profile.advertiser.advCode)}</code>\n💵 Available: <b>${esc(fmtUsd(w.balance))}</b>\n\nSupport &amp; diagnostics — choose an option below.`));
  } else {
    const w = normWallet(profile.publisher.data, 'publishers');
    cards.push(card('📻 Publisher Portal', `Welcome back, <b>${esc(displayName(session, profile))}</b>!\n🆔 Publisher ID: <code>${esc(profile.publisher.pubCode)}</code>\n💵 Withdrawable: <b>${esc(fmtBdt(w.balance))}</b> · ⏳ Pending: <b>${esc(fmtBdt(w.escrow))}</b>\n\nSupport &amp; diagnostics — choose an option below.`));
  }
  await presentCards(chatId, cards, portalRows(role, profile), cbMsg && !session.ticketId ? cbMsg : null);
}
async function handleStart(chatId, session, cbMsg) {
  let profile;
  try { profile = await loadProfile(session.uid, true); } catch (e) { log.error('start profile: ' + errMsg(e)); const cs = []; if (session.ticketId) cs.push(ticketBanner(session.ticketId)); cs.push(dbDownCard()); return presentCards(chatId, cs, null, null); }
  const cards = [];
  if (session.ticketId) cards.push(ticketBanner(session.ticketId));
  if (profile.roles === 'none') {
    session.role = null;
    cards.push(card('🚫 No SR AdNet Account Found', `👋 Hello <b>${esc(displayName(session, profile))}</b>, welcome to <b>SR AdNet Support</b>.\n\nWe couldn't find an Advertiser or Publisher account linked to your Telegram ID <code>${esc(session.uid)}</code>.\n\nRegister using the official apps below, then tap <b>Check again</b>.`));
    return presentCards(chatId, cards, registrationRows(), cbMsg);
  }
  if (profile.roles === 'both') {
    cards.push(card('🔀 Choose Your Portal', `👋 Hello <b>${esc(displayName(session, profile))}</b>!\nYou have <b>both</b> an Advertiser and a Publisher account.${session.role ? `\nCurrent portal: <b>${session.role === 'advertiser' ? '📢 Advertiser' : '📻 Publisher'}</b>` : ''}\nChoose the portal you want to work in:`));
    const rows = [[btn('📢 Advertiser Portal', 'p:adv', 'primary'), btn('📻 Publisher Portal', 'p:pub', 'success')]];
    return presentCards(chatId, cards, rows, cbMsg);
  }
  session.role = profile.roles;
  return showPortal(chatId, session, profile, session.ticketId ? null : cbMsg);
}
function viewRows(session, facts) {
  const rows = (facts.options || []).map((o) => [btn(o.text, o.cb, o.style || 'primary')]);
  if (!session.ticketId) rows.push([btn('🎫 Talk to Live Agent', 't:human', 'success')]);
  rows.push([btn('🔙 Back to Portal', 'n:home', 'primary')]);
  return rows;
}
async function runView(chatId, session, profile, intent, entities, cbMsg) {
  const a = { intent, entities: entities || {}, inherited: false, lang: session.lang || 'en', text: '', confidence: 100, frustration: 0 };
  const facts = await gatherFacts(a, session, profile);
  const cards = composeAnswer(a, facts, session, profile);
  if (facts.anomalies.length) cards.push(card('⚠️ Needs Human Verification', facts.anomalies.map((x) => '• ' + esc(pickLang(x.text, a.lang))).join('\n') + '\n' + esc('Tap “Talk to Live Agent” and I will attach these facts for the admin.')));
  session.lastAnalysis = a; session.lastFacts = facts;
  await presentCards(chatId, cards, viewRows(session, facts), cbMsg);
  updateContext(session, a, facts);
}
async function enterAi(chatId, session, cbMsg) {
  if (session.ticketId) return presentCards(chatId, [ticketBanner(session.ticketId)], [[btn('🔙 Back to Portal', 'n:home', 'primary')]], null);
  session.mode = 'ai';
  const ex = session.role === 'publisher' ? 'e.g. “why was my post terminated”, “bot admin nai kno?”, “withdraw ekhono ashe nai”' : 'e.g. “why was my ad rejected”, “bkash e 500 tk deposit korsi painai”, “amar balance koto?”';
  return presentCards(chatId, [card('🤖 SR-Brain AI Support', `I'm SR AdNet's in-house assistant. Ask in <b>English or বাংলা</b> — I check your live data and explain the real reason.\n<i>${esc(ex)}</i>\n\nStill stuck? I can hand you to a live human agent at any time.`)], [[btn('🎫 Talk to Live Agent', 't:human', 'success')], [btn('🔙 Back to Portal', 'n:home', 'danger')]], cbMsg);
}

function logAiAudit(session, a, facts, gate) {
  fsAdd(FS_COL.aiAuditLogs, { userId: session.uid, role: session.role || null, intent: a.intent, confidence: a.confidence, lang: a.lang, query: clip(a.text, 300), entities: a.entities || {}, found: facts ? !!facts.found : null, anomalies: facts ? facts.anomalies.map((x) => x.code) : [], escalated: !!(gate && gate.escalate), code: (gate && gate.code) || null, ts: Date.now() }).catch((e) => log.debug('ai audit log: ' + errMsg(e)));
}

async function runBrain(msg, session, profile) {
  const chatId = msg.chat.id;
  const text = sanitizeInput(msg.text, 800);
  session.history.push(text);
  if (session.history.length > 12) session.history.shift();
  bot.sendChatAction(chatId, 'typing').catch(() => {});
  const a = analyze(text, session);
  session.lang = a.lang;
  session.frustration = session.frustration * 0.6 + a.frustration;
  const hasCtx = !!(session.ctx && Date.now() - session.ctx.ts < POLICY.CONTEXT_TTL_MS);
  if (SOCIAL_INTENTS.has(a.intent)) {
    session.clarifyStreak = 0;
    return presentCards(chatId, socialAnswer(a, session, profile), [[btn('🔙 Back to Portal', 'n:home', 'primary')]], null);
  }
  const lowConf = !NO_GATE_INTENTS.has(a.intent) && a.intent !== 'HUMAN_REQUEST' && a.confidence < POLICY.CONFIDENCE_THRESHOLD;
  let facts = null;
  if (!lowConf && a.intent !== 'HUMAN_REQUEST' && a.intent !== 'FOLLOW_UP_CLARIFICATION') facts = await gatherFacts(a, session, profile);
  const gate = confidenceGate(a, facts, session, hasCtx);
  session.lastAnalysis = a; session.lastFacts = facts;
  if (gate.clarify) {
    session.clarifyStreak++;
    return presentCards(chatId, clarifyCards(a), clarifyKeyboard(session), null);
  }
  session.clarifyStreak = 0;
  if (gate.dbError) return presentCards(chatId, composeAnswer(a, facts, session, profile), [[btn('🎫 Talk to Live Agent', 't:human', 'success')], [btn('🔙 Back to Portal', 'n:home', 'primary')]], null);
  const cards = facts ? composeAnswer(a, facts, session, profile) : [];
  if (gate.escalate) {
    cards.push(escalationNotice(a.lang, gate.code));
    await presentCards(chatId, cards, null, null);
    logAiAudit(session, a, facts, gate);
    try { await openLiveTicket(session, profile, { a, facts, trigger: gate }); }
    catch (e) { log.error('openLiveTicket: ' + errMsg(e)); await tgSendSafe(chatId, card('⚠️ Ticket Error', 'I could not open the ticket automatically. Please tap the button to try again.'), { reply_markup: { inline_keyboard: [[btn('🎫 Talk to Live Agent', 't:human', 'success')]] } }); }
    return;
  }
  await presentCards(chatId, cards, viewRows(session, facts || mkFacts(a.intent)), null);
  if (facts) { session.frustration = Math.max(0, session.frustration - 0.5); updateContext(session, a, facts); }
  logAiAudit(session, a, facts, gate);
}

const LOCK_CMDS = new Set(['close', 'cancel', 'end', 'exit', 'stop', 'resolve', 'closeticket', 'endchat']);

async function offerTicketForMedia(msg, session) {
  session.pendingMsg = msg;
  return tgSendSafe(msg.chat.id, card('📎 File received', 'Photos, documents and videos can be shared in a <b>Live Agent ticket</b>. Tap below to open one — I will forward this file to the agent immediately.\nOr just describe your problem in text and SR-Brain will check it.'), { reply_markup: { inline_keyboard: [[btn('🎫 Open Live Ticket & Send File', 't:human', 'success')], [btn('🔙 Back to Portal', 'n:home', 'primary')]] } });
}

async function handleFreeText(msg, session) {
  const chatId = msg.chat.id;
  let profile;
  try { profile = await loadProfile(session.uid); } catch (e) { log.error('profile: ' + errMsg(e)); return tgSendSafe(chatId, dbDownCard()); }
  if (profile.roles === 'none') return handleStart(chatId, session, null);
  if (profile.roles === 'both' && !session.role) {
    return presentCards(chatId, [card('🎛 Choose a Portal', 'You have both accounts. Please choose which portal this question is about:')], [[btn('📢 Advertiser Portal', 'p:adv', 'primary'), btn('📻 Publisher Portal', 'p:pub', 'success')]], null);
  }
  if (profile.roles !== 'both') session.role = profile.roles;
  return runBrain(msg, session, profile);
}

async function onPrivateMessage(msg) {
  const uid = msg.from.id;
  const text = msg.text ? sanitizeInput(msg.text, 4000) : '';
  const cmdM = text.match(/^\/([A-Za-z_]+)(?:@\w+)?(?:\s+.*)?$/);
  const cmd = cmdM ? cmdM[1].toLowerCase() : null;
  if (isAdmin(uid)) {
    const st = adminReply.get(uid);
    const adminCmds = new Set(['done', 'tickets', 'open', 'whoami', 'claim', 'adminhelp']);
    if ((cmd && adminCmds.has(cmd)) || (!cmd && st && st.chatId === msg.chat.id) || (!cmd && msg.reply_to_message && ticketFromReply(msg))) return handleAdminMessage(msg);
    if (cmd === 'resolve' && /^\/resolve(?:@\w+)?\s+\d+/.test(text)) return handleAdminMessage(msg);
  }
  const session = getSession(msg.from);
  if (!allow(uid)) {
    if (Date.now() - session.warnedAt > 10000) { session.warnedAt = Date.now(); await tgSendSafe(msg.chat.id, '⏳ <i>Slow down a little — too many messages at once.</i>'); }
    return;
  }
  await ensureTicketState(session);
  const chatId = msg.chat.id;
  if (cmd === 'start' || cmd === 'menu') return handleStart(chatId, session, null);
  if (cmd === 'help') return presentCards(chatId, [card('ℹ️ SR AdNet Support Help', '/start — open your portal (also switches portal)\n/ticket — see your live ticket status\n\nAsk SR-Brain anything in English or বাংলা. For payment proofs or complex disputes, use <b>Talk to Live Agent</b>.' + (session.ticketId ? `\n\n🎫 Ticket #${esc(session.ticketId)} is open — just type here.` : ''))], [[btn('🏠 Open Portal', 'n:home', 'success')]], null);
  if (cmd === 'ticket') {
    if (!session.ticketId) return presentCards(chatId, [card('🎫 Live Ticket', 'You have no open live ticket.')], [[btn('🎫 Talk to Live Agent', 't:human', 'success')]], null);
    const t = await getTicket(session.ticketId).catch(() => null);
    return presentCards(chatId, [card(`🎫 Ticket #${session.ticketId}`, `${kv('Status', t ? (t.claimedByName ? `claimed by ${t.claimedByName}` : t.status) : 'open')}\n${kv('Opened', t ? fmtDate(t.createdAt) : 'N/A')}\n🔒 Locked until an admin resolves it. Type here to reach your agent.`)], null, null);
  }
  if (session.ticketId) {
    if (cmd && LOCK_CMDS.has(cmd)) return presentCards(chatId, [card(`🔒 Ticket #${session.ticketId} is locked`, 'Live tickets cannot be closed by users — only an authorized SR AdNet admin can mark it resolved. Anything you write here goes directly to your agent.')], null, null);
    return relayUserToAdmins({ id: session.ticketId }, msg, session);
  }
  if (cmd && LOCK_CMDS.has(cmd)) { session.mode = 'menu'; return handleStart(chatId, session, null); }
  if (cmd) return tgSendSafe(chatId, 'Unknown command. Use /start to open your portal or /help.');
  if (!msg.text) return offerTicketForMedia(msg, session);
  return handleFreeText(msg, session);
}

async function onMessage(msg) {
  if (!msg || !msg.from || msg.from.is_bot || !msg.chat) return;
  if (msg.chat.type === 'private') return onPrivateMessage(msg);
  if (CONFIG.ADMIN_GROUP_ID !== null && msg.chat.id === CONFIG.ADMIN_GROUP_ID) return handleAdminMessage(msg);
}

async function onCallback(q) {
  if (!q || !q.from || !q.message) { if (q) bot.answerCallbackQuery(q.id).catch(() => {}); return; }
  const data = String(q.data || '').slice(0, 64);
  const parts = data.split(':');
  const uid = q.from.id;
  if (!allow(uid)) return bot.answerCallbackQuery(q.id, { text: '⏳ Slow down a little' }).catch(() => {});
  if (parts[0] === 't' && parts[1] !== 'human') return handleTicketCallback(q, parts);
  if (q.message.chat.type !== 'private') return bot.answerCallbackQuery(q.id).catch(() => {});
  const chatId = q.message.chat.id;
  const session = getSession(q.from);
  await ensureTicketState(session);
  await bot.answerCallbackQuery(q.id).catch(() => {});
  let profile;
  try { profile = await loadProfile(uid); } catch (e) { log.error('cb profile: ' + errMsg(e)); return tgSendSafe(chatId, dbDownCard()); }

  if (parts[0] === 't' && parts[1] === 'human') {
    if (session.ticketId) return presentCards(chatId, [ticketBanner(session.ticketId)], null, null);
    if (profile.roles === 'none') return handleStart(chatId, session, null);
    const trigger = { code: 'USER_REQUEST', reason: session.pendingMsg ? 'User sent a file/proof and opened a live ticket' : 'User tapped Talk to Live Agent' };
    await presentCards(chatId, [card('🎫 Connecting you to a Live Agent', 'Opening your ticket and attaching everything SR-Brain already checked…')], null, null);
    try { await openLiveTicket(session, profile, { a: session.lastAnalysis, facts: session.lastFacts, trigger }); }
    catch (e) { log.error('openLiveTicket(cb): ' + errMsg(e)); await tgSendSafe(chatId, card('⚠️ Ticket Error', 'I could not open the ticket right now. Please try again in a moment.')); }
    return;
  }
  const [grp, act, arg] = parts;
  if (grp === 'n' && act === 'home') {
    profile = await loadProfile(uid, true).catch(() => profile);
    if (profile.roles === 'none') return handleStart(chatId, session, q.message);
    session.mode = 'menu';
    if (profile.roles === 'both' && !session.role) return handleStart(chatId, session, q.message);
    if (profile.roles !== 'both') session.role = profile.roles;
    return showPortal(chatId, session, profile, q.message);
  }
  if (profile.roles === 'none') return handleStart(chatId, session, null);
  const need = (role) => {
    if (role === 'advertiser' && !profile.advertiser) return false;
    if (role === 'publisher' && !profile.publisher) return false;
    return true;
  };
  if (grp === 'p') {
    const role = act === 'adv' ? 'advertiser' : 'publisher';
    if (!need(role)) return tgSendSafe(chatId, card('⛔ No Access', `You do not have a ${role} account yet.`), { reply_markup: { inline_keyboard: registrationRows() } });
    session.role = role; session.mode = 'menu';
    return showPortal(chatId, session, profile, q.message);
  }
  if (grp === 'a' || grp === 'b') {
    const role = grp === 'a' ? 'advertiser' : 'publisher';
    if (!need(role)) return tgSendSafe(chatId, card('⛔ No Access', `This section is only for ${role} accounts.`));
    session.role = role; session.mode = 'menu';
    const cm = q.message;
    const map = { wallet: 'WALLET_BALANCE', camps: 'ORDER_CAMPAIGN_STATUS', orders: 'ORDER_CAMPAIGN_STATUS', reject: 'AD_REJECTION', rej: 'AD_REJECTION', ledger: 'LEDGER', rules: 'RULES_COMPLIANCE', channels: 'CHANNEL_HEALTH', term: 'POST_TERMINATED', payout: 'PAYOUT_DELAY' };
    if (act === 'ai') return enterAi(chatId, session, cm);
    if (map[act]) {
      const ent = {};
      if (arg && safeKey(arg)) { if (act === 'rej') ent.campaignId = arg; if (act === 'term') ent.orderId = arg; }
      if (act === 'channels') { await bot.sendChatAction(chatId, 'typing').catch(() => {}); }
      return runView(chatId, session, profile, map[act], ent, cm);
    }
    return;
  }
  if (grp === 'q' && INTENTS[act] && !SOCIAL_INTENTS.has(act) && act !== 'HUMAN_REQUEST' && act !== 'FOLLOW_UP_CLARIFICATION') {
    if (profile.roles !== 'both') session.role = profile.roles;
    if (!session.role) session.role = profile.advertiser ? 'advertiser' : 'publisher';
    return runView(chatId, session, profile, act, {}, null);
  }
}

const health = { telegram: null, rtdb: null, firestore: null, checkedAt: 0 };
async function probeHealth() {
  const [tg, rt, fs] = await Promise.allSettled([
    withTimeout(bot.getMe(), 5000, 'getMe'),
    withTimeout(RT.ref('.info/connected').once('value'), 5000, 'rtdb'),
    withTimeout(FS.collection(FS_COL.meta).doc('health').get(), 5000, 'firestore'),
  ]);
  health.telegram = tg.status === 'fulfilled' ? 'ok' : 'error';
  health.rtdb = rt.status === 'fulfilled' ? 'ok' : 'error';
  health.firestore = fs.status === 'fulfilled' ? 'ok' : 'error';
  health.checkedAt = Date.now();
}

const safe = (fn, label) => async (...args) => {
  try { await fn(...args); } catch (e) {
    log.error(`${label} handler error: ${errMsg(e)}`);
    try {
      const m = args[0];
      const chatId = m && (m.chat ? m.chat.id : m.message && m.message.chat ? m.message.chat.id : null);
      if (chatId && (m.chat ? m.chat.type === 'private' : m.message.chat.type === 'private')) await tgSendSafe(chatId, '⚠️ Something went wrong on our side. Please try again in a moment.');
    } catch (_) {}
  }
};

function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }); next(); });
  app.get('/', (req, res) => res.type('text/plain').send(`${CONFIG.BRAND} Support Bot is running.`));
  app.get('/health', async (req, res) => {
    if (Date.now() - health.checkedAt > 30000) { try { await probeHealth(); } catch (e) { log.warn('probe: ' + errMsg(e)); } }
    const ok = health.telegram === 'ok' && health.rtdb === 'ok' && health.firestore === 'ok';
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ok' : 'degraded', service: 'sr-adnet-support-bot', version: VERSION, mode: CONFIG.USE_WEBHOOK ? 'webhook' : 'polling',
      uptimeSec: Math.round(process.uptime()), startedAt: new Date(BOOT_TIME).toISOString(), checks: { telegram: health.telegram, rtdb: health.rtdb, firestore: health.firestore },
      lastCheck: health.checkedAt ? new Date(health.checkedAt).toISOString() : null, activeSessions: sessions.size, memoryMb: Math.round(process.memoryUsage().rss / 1048576),
      adminRouting: { groupConfigured: CONFIG.ADMIN_GROUP_ID !== null, adminCount: ADMIN_IDS.size },
    });
  });
  if (CONFIG.USE_WEBHOOK) {
    const expected = Buffer.from(CONFIG.WEBHOOK_SECRET);
    app.post('/telegram/webhook', express.json({ limit: '2mb' }), (req, res) => {
      const got = Buffer.from(String(req.get('X-Telegram-Bot-Api-Secret-Token') || ''));
      if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return res.sendStatus(403);
      res.sendStatus(200);
      try { bot.processUpdate(req.body); } catch (e) { log.error('processUpdate: ' + errMsg(e)); }
    });
  }
  app.use((req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err, req, res, next) => { log.error('express: ' + errMsg(err)); if (res.headersSent) return next(err); res.status(500).json({ error: 'internal_error' }); });
  return app;
}

function registerHandlers() {
  bot.on('message', safe(onMessage, 'message'));
  bot.on('callback_query', safe(onCallback, 'callback'));
  bot.on('polling_error', (e) => log.warn('polling_error: ' + errMsg(e)));
  bot.on('webhook_error', (e) => log.warn('webhook_error: ' + errMsg(e)));
  bot.on('error', (e) => log.error('bot error: ' + errMsg(e)));
}

let httpServer = null;
async function main() {
  if (!CONFIG.BOT_TOKEN) { log.error('BOT_TOKEN is missing.'); process.exit(1); }
  if (!CONFIG.FIREBASE_DATABASE_URL) { log.error('FIREBASE_DATABASE_URL is missing.'); process.exit(1); }
  if (CONFIG.USE_WEBHOOK && !/^https:\/\//i.test(CONFIG.WEBHOOK_URL)) { log.error('USE_WEBHOOK=true requires an https WEBHOOK_URL.'); process.exit(1); }
  if (!ADMIN_IDS.size && CONFIG.ADMIN_GROUP_ID === null) log.warn('No BOT_OWNER_ID / AUTHORIZED_ADMIN_IDS / ADMIN_GROUP_ID configured!');
  try { initFirebase(); } catch (e) { log.error('Firebase init failed: ' + errMsg(e)); process.exit(1); }
  bot = new TelegramBot(CONFIG.BOT_TOKEN, { polling: false });
  const me = await retry(() => bot.getMe(), { retries: 3, timeout: 10000, label: 'getMe' });
  BOT_ID = me.id; BOT_USERNAME = me.username || '';
  log.info(`Telegram bot @${BOT_USERNAME} (id ${BOT_ID}) authenticated`);
  registerHandlers();
  const app = buildApp();
  await new Promise((resolve) => { httpServer = app.listen(CONFIG.PORT, () => { log.info(`HTTP server listening on :${CONFIG.PORT}`); resolve(); }); });
  if (CONFIG.USE_WEBHOOK) {
    await retry(() => bot.setWebHook(`${CONFIG.WEBHOOK_URL}/telegram/webhook`, { secret_token: CONFIG.WEBHOOK_SECRET, allowed_updates: JSON.stringify(['message', 'callback_query']) }), { retries: 3, timeout: 15000, label: 'setWebHook' });
    log.info('Webhook mode active');
  } else {
    await bot.deleteWebHook().catch((e) => log.warn('deleteWebHook: ' + errMsg(e)));
    await bot.startPolling({ restart: true });
    log.info('Polling mode active');
  }
  await bot.setMyCommands([
    { command: 'start', description: 'Open your SR AdNet portal' },
    { command: 'menu', description: 'Back to menu' },
    { command: 'ticket', description: 'Live ticket status' },
    { command: 'help', description: 'Help & commands' },
  ]).catch(() => {});
  probeHealth().catch(() => {});
  setInterval(cleanupCaches, 5 * 60 * 1000).unref();
  setInterval(() => probeHealth().catch(() => {}), 60 * 1000).unref();
  log.info(`${CONFIG.BRAND} Support Bot v${VERSION} ready`);
}

process.on('unhandledRejection', (reason) => log.error('unhandledRejection: ' + (reason instanceof Error ? reason.stack || reason.message : String(reason))));
process.on('uncaughtException', (err) => log.error('uncaughtException: ' + (err && err.stack ? err.stack : String(err))));
let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${sig} received — shutting down`);
  const force = setTimeout(() => process.exit(0), 8000); force.unref();
  try { if (bot && !CONFIG.USE_WEBHOOK) await bot.stopPolling(); } catch (_) {}
  try { if (httpServer) httpServer.close(); } catch (_) {}
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (require.main === module) {
  main().catch((e) => { log.error('Fatal startup error: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
}
module.exports = { analyze, tokenize, extractEntities, levenshtein, trigramSim, INTENTS, DB_SCHEMA_MAP, escapeHtml };
