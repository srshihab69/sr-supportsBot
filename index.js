'use strict';
try { require('dotenv').config(); } catch (_) {}

const express = require('express');
const admin = require('firebase-admin');

const CFG = {
  PORT: Number(process.env.PORT) || 3000,
  BOT_TOKEN: (process.env.SUPPORT_BOT_TOKEN || process.env.BOT_TOKEN || '').trim(),
  ADMIN_CHAT_ID: (process.env.ADMIN_CHAT_ID || '').trim(),
  ADV_BOT_URL: process.env.ADVERTISER_BOT_URL || 'https://t.me/sr_adv_bot',
  PUB_BOT_URL: process.env.PUBLISHER_BOT_URL || 'https://t.me/sr_adpub_bot',
  POLL_TIMEOUT_SEC: 25,
  POLL_DELAY_MS: 300,
  SESSION_TIMEOUT_MS: 10 * 60 * 1000,
  RATE_LIMIT_MS: 800,
  BANNER_WELCOME: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?q=80&w=1000&auto=format&fit=crop',
  BANNER_DENIED: 'https://images.unsplash.com/photo-1590283603385-17ffb3a7f29f?q=80&w=1000&auto=format&fit=crop',
  BANNER_TICKETS: 'https://images.unsplash.com/photo-1553877522-43269d4ea984?q=80&w=1000&auto=format&fit=crop',
  BANNER_AGENT: 'https://images.unsplash.com/photo-1534536281715-e28d76689b4d?q=80&w=1000&auto=format&fit=crop',
};

const userRateLimits = new Map();
const userSessions = new Map();

function initFirebase() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('FIREBASE_SERVICE_ACCOUNT is missing');
  if (!process.env.RTDB_URL) throw new Error('RTDB_URL is missing');
  let sa;
  try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
  catch (e) { throw new Error('FIREBASE_SERVICE_ACCOUNT invalid JSON: ' + e.message); }
  if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: process.env.RTDB_URL });
}
initFirebase();

const fs = admin.firestore();
const rtdb = admin.database();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const r2 = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);

function isRateLimited(tgId) {
  const now = Date.now();
  const last = userRateLimits.get(tgId) || 0;
  if (now - last < CFG.RATE_LIMIT_MS) return true;
  userRateLimits.set(tgId, now);
  return false;
}

function setSession(tgId, state) {
  userSessions.set(tgId, { ...state, updatedAt: Date.now() });
}

function getSession(tgId) {
  const sess = userSessions.get(tgId);
  if (!sess) return null;
  if (Date.now() - sess.updatedAt > CFG.SESSION_TIMEOUT_MS) {
    userSessions.delete(tgId);
    return null;
  }
  return sess;
}

function clearSession(tgId) {
  userSessions.delete(tgId);
}

let tgChain = Promise.resolve();
function tgCall(method, params) {
  const run = async () => {
    if (!CFG.BOT_TOKEN) throw new Error('Bot token missing');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 35000);
    try {
      const res = await fetch(`https://api.telegram.org/bot${CFG.BOT_TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params || {}),
        signal: ctl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) {
        const err = new Error(data.description || `HTTP ${res.status}`);
        err.code = data.error_code || res.status;
        err.parameters = data.parameters;
        throw err;
      }
      return data.result;
    } finally {
      clearTimeout(timer);
    }
  };
  const p = tgChain.then(run);
  tgChain = p.catch(() => {});
  return p;
}

async function tgSendQuoted(chatId, replyToMsgId, text, inlineKeyboard) {
  return tgCall('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_parameters: { message_id: replyToMsgId },
    ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
  });
}

async function tgSendPhotoQuoted(chatId, replyToMsgId, photoUrl, caption, inlineKeyboard) {
  try {
    return await tgCall('sendPhoto', {
      chat_id: chatId,
      photo: photoUrl,
      caption,
      parse_mode: 'HTML',
      reply_parameters: { message_id: replyToMsgId },
      ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
    });
  } catch (e) {
    return tgSendQuoted(chatId, replyToMsgId, caption, inlineKeyboard);
  }
}

async function tgEdit(chatId, messageId, text, inlineKeyboard) {
  try {
    return await tgCall('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
    });
  } catch (e) {
    if (/message is not modified/i.test(e.message)) return null;
    throw e;
  }
}

async function tgAnswerCallback(callbackQueryId, text = '', showAlert = false) {
  try {
    await tgCall('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text, show_alert: showAlert } : {}),
    });
  } catch (_) {}
}

async function resolveUserRole(tgId) {
  const rawId = String(tgId);
  const advKey = `TG_${rawId}`;
  const pubKey = `PUB_${rawId}`;

  const [advRtdbSnap, pubRtdbSnap, pubProfileSnap] = await Promise.all([
    rtdb.ref(`users/${advKey}`).once('value').catch(() => null),
    rtdb.ref(`publishers_list/${pubKey}`).once('value').catch(() => null),
    rtdb.ref(`publishers/${pubKey}`).once('value').catch(() => null),
  ]);

  let advUser = advRtdbSnap && advRtdbSnap.exists() ? advRtdbSnap.val() : null;
  let pubUser = pubRtdbSnap && pubRtdbSnap.exists() ? pubRtdbSnap.val() : null;
  const pubProfile = pubProfileSnap && pubProfileSnap.exists() ? pubProfileSnap.val() : null;

  if (!advUser) {
    const advFsDoc = await fs.collection('advertisers').doc(advKey).get().catch(() => null);
    if (advFsDoc && advFsDoc.exists) advUser = advFsDoc.data();
  }

  const isAdv = Boolean(advUser);
  const isPub = Boolean(pubUser || pubProfile);

  return {
    isAuthorized: isAdv || isPub,
    isAdv,
    isPub,
    advUser,
    pubUser: pubUser || pubProfile,
    advKey,
    pubKey,
    rawId,
  };
}

async function generateTicketCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 6; i++) {
    let s = '';
    for (let k = 0; k < 6; k++) s += chars[Math.floor(Math.random() * chars.length)];
    const code = `TKT-${s}`;
    const snap = await fs.collection('tickets').where('ticketCode', '==', code).limit(1).get();
    if (snap.empty) return code;
  }
  return `TKT-${Date.now().toString().slice(-6)}`;
}

function buildDeniedCard(tgUser) {
  const caption =
    `<b>🚫 Access Restricted</b>\n\n` +
    `Hello, <b>${esc(tgUser.first_name || 'User')}</b>.\n` +
    `You are not recognized as a registered <b>Advertiser</b> or <b>Publisher</b> on <b>SR AdNet</b>.\n\n` +
    `To access our Dedicated Central Support &amp; Assistance Desk, please join our platforms using the official links below:`;

  const keyboard = [
    [{ text: '📢 Launch Advertiser App', url: CFG.ADV_BOT_URL }],
    [{ text: '📻 Launch Publisher App', url: CFG.PUB_BOT_URL }],
    [{ text: '🔄 Re-Check Authorization', callback_data: 'cmd_recheck' }],
  ];

  return { caption, keyboard };
}

async function buildDashboard(userAuth, tgUser) {
  let advBal = '0.00';
  let pubBal = '0.00';

  if (userAuth.isAdv) {
    const w = await rtdb.ref(`users/${userAuth.advKey}/wallet`).once('value').catch(() => null);
    const val = w && w.exists() ? w.val() : {};
    advBal = r2(val.balance || (userAuth.advUser && userAuth.advUser.balance) || 0);
  }

  if (userAuth.isPub) {
    const w = await rtdb.ref(`publishers/${userAuth.pubKey}/wallet`).once('value').catch(() => null);
    const val = w && w.exists() ? w.val() : {};
    pubBal = r2(val.balance || 0);
  }

  const roles = [];
  if (userAuth.isAdv) roles.push('📢 Advertiser');
  if (userAuth.isPub) roles.push('📻 Publisher');

  const caption =
    `<b>🛡️ SR AdNet Official Support Desk</b>\n\n` +
    `User: <b>${esc(tgUser.first_name || 'Client')}</b> [<code>${esc(userAuth.rawId)}</code>]\n` +
    `Role: <b>${roles.join(' &amp; ')}</b>\n` +
    (userAuth.isAdv ? `Advertiser Wallet: <b>$${advBal} USD</b>\n` : '') +
    (userAuth.isPub ? `Publisher Wallet: <b>৳${pubBal} BDT</b>\n` : '') +
    `\n<i>Select a service from the options below:</i>`;

  const keyboard = [];

  if (userAuth.isAdv) {
    keyboard.push([{ text: '📢 Advertiser Services', callback_data: 'menu_adv' }]);
  }
  if (userAuth.isPub) {
    keyboard.push([{ text: '📻 Publisher Services', callback_data: 'menu_pub' }]);
  }

  keyboard.push([
    { text: '🎫 Support Tickets', callback_data: 'menu_tickets' },
    { text: '👨‍💻 Live Human Agent', callback_data: 'menu_agent' },
  ]);

  keyboard.push([
    { text: '❓ Instant Diagnostics & FAQ', callback_data: 'menu_faq' },
  ]);

  return { caption, keyboard };
}

async function renderAdvertiserMenu(userAuth) {
  const text =
    `<b>📢 Advertiser Portal &amp; Self-Service</b>\n\n` +
    `Account ID: <code>${esc(userAuth.advKey)}</code>\n` +
    `Query your campaigns, review rejection causes, or verify payment balances.`;

  const keyboard = [
    [{ text: '📊 Active Campaigns Status', callback_data: 'adv_active_campaigns' }],
    [{ text: '⚠️ Why Was My Ad Rejected?', callback_data: 'adv_why_rejected' }],
    [{ text: '💳 Deposit & Ledger History', callback_data: 'adv_deposit_status' }],
    [{ text: '🔙 Back to Main Menu', callback_data: 'menu_main' }],
  ];

  return { text, keyboard };
}

async function renderPublisherMenu(userAuth) {
  const text =
    `<b>📻 Publisher Portal &amp; Self-Service</b>\n\n` +
    `Publisher ID: <code>${esc(userAuth.pubKey)}</code>\n` +
    `Verify your connected properties, live broadcast earnings, or withdrawal status.`;

  const keyboard = [
    [{ text: '📻 Channel & Bot Health', callback_data: 'pub_channels_health' }],
    [{ text: '📈 Live Broadcast Orders', callback_data: 'pub_live_orders' }],
    [{ text: '⚠️ Why Was My Post Terminated?', callback_data: 'pub_why_rejected' }],
    [{ text: '🏧 Withdrawal / Payout Status', callback_data: 'pub_payout_status' }],
    [{ text: '🔙 Back to Main Menu', callback_data: 'menu_main' }],
  ];

  return { text, keyboard };
}

async function handleCallback(cbq) {
  const tgUser = cbq.from;
  const tgId = tgUser.id;
  const msg = cbq.message;
  const data = cbq.data || '';

  if (isRateLimited(tgId)) {
    await tgAnswerCallback(cbq.id, 'Too many requests. Please slow down.', true);
    return;
  }

  const auth = await resolveUserRole(tgId);
  if (!auth.isAuthorized) {
    const denied = buildDeniedCard(tgUser);
    await tgAnswerCallback(cbq.id, 'Access Denied: Unregistered Account', true);
    await tgEdit(msg.chat.id, msg.message_id, denied.caption, denied.keyboard);
    return;
  }

  if (data === 'cmd_recheck' || data === 'menu_main') {
    clearSession(tgId);
    const dash = await buildDashboard(auth, tgUser);
    await tgAnswerCallback(cbq.id, 'Returning to Main Menu...');
    await tgEdit(msg.chat.id, msg.message_id, dash.caption, dash.keyboard);
    return;
  }

  if (data === 'menu_adv') {
    if (!auth.isAdv) {
      await tgAnswerCallback(cbq.id, 'You do not have an Advertiser account.', true);
      return;
    }
    const view = await renderAdvertiserMenu(auth);
    await tgAnswerCallback(cbq.id);
    await tgEdit(msg.chat.id, msg.message_id, view.text, view.keyboard);
    return;
  }

  if (data === 'menu_pub') {
    if (!auth.isPub) {
      await tgAnswerCallback(cbq.id, 'You do not have a Publisher account.', true);
      return;
    }
    const view = await renderPublisherMenu(auth);
    await tgAnswerCallback(cbq.id);
    await tgEdit(msg.chat.id, msg.message_id, view.text, view.keyboard);
    return;
  }

  if (data === 'adv_active_campaigns') {
    await tgAnswerCallback(cbq.id, 'Fetching live campaigns...');
    const snap = await fs.collection('ads')
      .where('userId', '==', auth.advKey)
      .limit(6)
      .get()
      .catch(() => null);

    let text = `<b>📊 Your Campaign Status</b>\n\n`;
    if (!snap || snap.empty) {
      text += `No campaign records found under your account.`;
    } else {
      snap.forEach((d) => {
        const a = d.data();
        text += `• <b>${esc(a.title || a.adCode)}</b>\n`;
        text += `  Status: <code>${esc(a.status || 'UNKNOWN')}</code>\n`;
        text += `  Delivered: <code>${Number(a.deliveredCount || 0).toLocaleString()} views</code>\n`;
        if (a.failReason) text += `  <i>Reason: ${esc(a.failReason)}</i>\n`;
        text += `\n`;
      });
    }

    const keyboard = [[{ text: '🔙 Back to Advertiser Menu', callback_data: 'menu_adv' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'adv_why_rejected') {
    await tgAnswerCallback(cbq.id, 'Checking rejection audits...');
    const snap = await fs.collection('ads')
      .where('userId', '==', auth.advKey)
      .where('status', 'in', ['FAILED', 'REJECTED'])
      .limit(3)
      .get()
      .catch(() => null);

    let text = `<b>⚠️ Campaign Rejection Audits</b>\n\n`;
    if (!snap || snap.empty) {
      text += `✅ You have no rejected or failed campaigns. All campaigns are in good standing!`;
    } else {
      snap.forEach((d) => {
        const a = d.data();
        text += `• <b>${esc(a.title || a.adCode)}</b>\n`;
        text += `  Reason: <code>${esc(a.failReason || 'Policy non-compliance or publisher deletion.')}</code>\n\n`;
      });
    }

    const keyboard = [[{ text: '🔙 Back to Advertiser Menu', callback_data: 'menu_adv' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'adv_deposit_status') {
    await tgAnswerCallback(cbq.id, 'Loading ledger...');
    const snap = await fs.collection('transactions')
      .where('userId', '==', auth.advKey)
      .limit(5)
      .get()
      .catch(() => null);

    let text = `<b>💳 Recent Payment / Deposit History</b>\n\n`;
    if (!snap || snap.empty) {
      text += `No transactions logged for this account.`;
    } else {
      snap.forEach((d) => {
        const t = d.data();
        text += `• <b>${esc(t.type || 'Deposit')}</b>: $${r2(t.amount || 0)} USD\n`;
        text += `  Status: <code>${esc(t.status || 'Pending')}</code> | ID: <code>${esc(t.trxCode || d.id)}</code>\n\n`;
      });
    }

    const keyboard = [[{ text: '🔙 Back to Advertiser Menu', callback_data: 'menu_adv' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'pub_channels_health') {
    await tgAnswerCallback(cbq.id, 'Inspecting properties...');
    const snap = await fs.collection('channels')
      .where('publisherId', '==', auth.pubKey)
      .limit(6)
      .get()
      .catch(() => null);

    let text = `<b>📻 Channel &amp; Bot Health Report</b>\n\n`;
    if (!snap || snap.empty) {
      text += `No channels or groups connected yet.`;
    } else {
      snap.forEach((d) => {
        const c = d.data();
        const hasAdmin = c.botHasAdmin !== false;
        text += `• <b>${esc(c.name)}</b> (${esc(c.username || 'N/A')})\n`;
        text += `  Bot Rights: ${hasAdmin ? '✅ <code>ACTIVE ADMIN</code>' : '🚨 <code>LOST ADMIN / RECONNECT</code>'}\n`;
        text += `  Subscribers: <code>${Number(c.membersCount || 0).toLocaleString()}</code>\n\n`;
      });
    }

    const keyboard = [[{ text: '🔙 Back to Publisher Menu', callback_data: 'menu_pub' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'pub_live_orders') {
    await tgAnswerCallback(cbq.id, 'Reading orders...');
    const snap = await fs.collection('broadcast_orders')
      .where('publisherId', '==', auth.pubKey)
      .limit(6)
      .get()
      .catch(() => null);

    let text = `<b>📈 Live Broadcast Orders</b>\n\n`;
    if (!snap || snap.empty) {
      text += `No broadcast orders logged yet.`;
    } else {
      snap.forEach((d) => {
        const b = d.data();
        text += `• <b>${esc(b.title || b.adCode)}</b>\n`;
        text += `  Channel: <code>${esc(b.channelName || 'N/A')}</code>\n`;
        text += `  Status: <code>${esc(b.status || 'Broadcasting')}</code>\n`;
        text += `  Views: <code>${Number(b.deliveredViews || 0).toLocaleString()}</code> | Reward: <code>৳${r2(b.estReward || 0)}</code>\n\n`;
      });
    }

    const keyboard = [[{ text: '🔙 Back to Publisher Menu', callback_data: 'menu_pub' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'pub_why_rejected') {
    await tgAnswerCallback(cbq.id, 'Reading termination logs...');
    const snap = await fs.collection('broadcast_orders')
      .where('publisherId', '==', auth.pubKey)
      .where('status', 'in', ['Failed', 'Rejected'])
      .limit(3)
      .get()
      .catch(() => null);

    let text = `<b>⚠️ Broadcast Termination Audits</b>\n\n`;
    if (!snap || snap.empty) {
      text += `✅ You have no terminated or failed broadcasts. Excellent compliance!`;
    } else {
      snap.forEach((d) => {
        const b = d.data();
        text += `• <b>${esc(b.title || b.adCode)}</b> on <i>${esc(b.channelName || 'Channel')}</i>\n`;
        text += `  Reason: <code>${esc(b.failReason || 'Bot admin rights removed or post deleted early.')}</code>\n\n`;
      });
    }

    const keyboard = [[{ text: '🔙 Back to Publisher Menu', callback_data: 'menu_pub' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'pub_payout_status') {
    await tgAnswerCallback(cbq.id, 'Reading payouts...');
    const snap = await fs.collection('payouts')
      .where('publisherId', '==', auth.pubKey)
      .limit(5)
      .get()
      .catch(() => null);

    let text = `<b>🏧 Payout / Withdrawal Status</b>\n\n`;
    if (!snap || snap.empty) {
      text += `No withdrawal records found.`;
    } else {
      snap.forEach((d) => {
        const p = d.data();
        text += `• <b>${esc(p.payoutCode || d.id)}</b>: ৳${r2(p.amount || 0)} BDT\n`;
        text += `  Gateway: <code>${esc(p.gateway)}</code> | Status: <code>${esc(p.status || 'Pending')}</code>\n\n`;
      });
    }

    const keyboard = [[{ text: '🔙 Back to Publisher Menu', callback_data: 'menu_pub' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'menu_tickets') {
    await tgAnswerCallback(cbq.id);
    const userId = auth.isPub ? auth.pubKey : auth.advKey;
    const snap = await fs.collection('tickets')
      .where('userId', '==', userId)
      .limit(4)
      .get()
      .catch(() => null);

    let text = `<b>🎫 Support Ticket Center</b>\n\n`;
    const keyboard = [
      [{ text: '➕ Create New Support Ticket', callback_data: 'ticket_create_new' }],
    ];

    if (!snap || snap.empty) {
      text += `You have no active or historical support tickets.`;
    } else {
      text += `<b>Your Recent Tickets:</b>\n`;
      snap.forEach((d) => {
        const t = d.data();
        text += `• <code>${esc(t.ticketCode || d.id)}</code> | <b>${esc(t.subject || 'Ticket')}</b>\n`;
        text += `  Status: <code>${esc(t.status || 'Open')}</code>\n`;
        keyboard.push([{ text: `💬 View / Reply: ${t.ticketCode || d.id}`, callback_data: `ticket_view_${d.id}` }]);
      });
    }

    keyboard.push([{ text: '🔙 Back to Main Menu', callback_data: 'menu_main' }]);
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'ticket_create_new') {
    await tgAnswerCallback(cbq.id);
    const text =
      `<b>➕ Create a Support Ticket</b>\n\n` +
      `Please select a relevant category for your inquiry:`;

    const keyboard = [
      [{ text: '💳 Payment / Deposit / Payout', callback_data: 'ticket_cat_Payments' }],
      [{ text: '📢 Campaign Delivery / Views Dispute', callback_data: 'ticket_cat_Campaigns' }],
      [{ text: '📻 Channel Verification & Bot Admin', callback_data: 'ticket_cat_Channels' }],
      [{ text: '⚙️ General Technical Assistance', callback_data: 'ticket_cat_Technical' }],
      [{ text: '🔙 Cancel', callback_data: 'menu_tickets' }],
    ];

    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data.startsWith('ticket_cat_')) {
    const category = data.replace('ticket_cat_', '');
    setSession(tgId, { step: 'AWAITING_TICKET_TEXT', category, originMsgId: msg.message_id });
    await tgAnswerCallback(cbq.id);
    const text =
      `<b>✍️ Describe Your Inquiry</b>\n\n` +
      `Category: <b>${esc(category)}</b>\n\n` +
      `<i>Please type and send your inquiry message directly in this chat. Our team will quote and process your message immediately.</i>`;

    const keyboard = [[{ text: '🔙 Cancel', callback_data: 'menu_tickets' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data.startsWith('ticket_view_')) {
    const ticketId = data.replace('ticket_view_', '');
    await tgAnswerCallback(cbq.id, 'Loading ticket thread...');
    const docSnap = await fs.collection('tickets').doc(ticketId).get().catch(() => null);
    if (!docSnap || !docSnap.exists) {
      await tgAnswerCallback(cbq.id, 'Ticket not found.', true);
      return;
    }

    const t = docSnap.data();
    let text =
      `<b>🎫 Ticket: ${esc(t.ticketCode || docSnap.id)}</b>\n` +
      `Subject: <b>${esc(t.subject || t.category)}</b>\n` +
      `Status: <code>${esc(t.status || 'Open')}</code>\n\n` +
      `<b>Message Thread:</b>\n`;

    const msgs = t.messages || [];
    msgs.slice(-5).forEach((m) => {
      const isAgent = m.sender !== 'user';
      text += `${isAgent ? '🛡️ <b>Support Agent</b>' : '👤 <b>You</b>'}: ${esc(m.text)}\n<i>${esc(m.time || '')}</i>\n\n`;
    });

    const keyboard = [];
    if (!['CLOSED', 'RESOLVED'].includes(String(t.status).toUpperCase())) {
      keyboard.push([{ text: '💬 Send Reply to Ticket', callback_data: `ticket_reply_${docSnap.id}` }]);
    }
    keyboard.push([{ text: '🔙 Back to Tickets', callback_data: 'menu_tickets' }]);
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data.startsWith('ticket_reply_')) {
    const ticketId = data.replace('ticket_reply_', '');
    setSession(tgId, { step: 'AWAITING_REPLY_TEXT', ticketId, originMsgId: msg.message_id });
    await tgAnswerCallback(cbq.id);
    const text =
      `<b>💬 Reply to Ticket</b>\n\n` +
      `Please send your reply text in this chat. It will be appended to the official support thread.`;
    const keyboard = [[{ text: '🔙 Cancel', callback_data: `ticket_view_${ticketId}` }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'menu_agent') {
    await tgAnswerCallback(cbq.id);
    setSession(tgId, { step: 'LIVE_AGENT_CHAT', originMsgId: msg.message_id });
    const text =
      `<b>👨‍💻 Live Human Agent Desk</b>\n\n` +
      `You are now connected to the Live Human Dispatcher.\n\n` +
      `Send your message below. It will be routed directly to our verified administrators for real-time review.`;

    const keyboard = [[{ text: '🔙 End Live Session & Return', callback_data: 'menu_main' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data === 'menu_faq') {
    await tgAnswerCallback(cbq.id);
    const text =
      `<b>❓ Instant Diagnostics &amp; FAQ</b>\n\n` +
      `<b>1. Why was my channel marked Lost Admin?</b>\n` +
      `Telegram requires the bot to hold <i>Post Messages</i> &amp; <i>Delete Messages</i> rights 24/7. Re-add bot permissions and click Reconnect.\n\n` +
      `<b>2. How fast are payouts cleared?</b>\n` +
      `Withdrawals are audited and transferred within 2 to 24 hours.\n\n` +
      `<b>3. What packages do Private Channels &amp; Groups support?</b>\n` +
      `They exclusively support <i>Days Only</i> packages.`;

    const keyboard = [[{ text: '🔙 Back to Main Menu', callback_data: 'menu_main' }]];
    await tgEdit(msg.chat.id, msg.message_id, text, keyboard);
    return;
  }

  if (data.startsWith('admin_reply_to_')) {
    const targetUserId = data.replace('admin_reply_to_', '');
    setSession(tgId, { step: 'ADMIN_TYPING_REPLY', targetUserId });
    await tgAnswerCallback(cbq.id, 'Send your reply message to deliver to the client.');
    await tgSendQuoted(msg.chat.id, msg.message_id, `<b>✍️ Replying to Client:</b> <code>${esc(targetUserId)}</code>\nType your message below:`);
    return;
  }

  await tgAnswerCallback(cbq.id);
}

async function handleMessage(msg) {
  const tgUser = msg.from;
  const tgId = tgUser.id;
  const text = (msg.text || '').trim();

  if (isRateLimited(tgId)) return;

  const auth = await resolveUserRole(tgId);
  if (!auth.isAuthorized) {
    const denied = buildDeniedCard(tgUser);
    await tgSendPhotoQuoted(msg.chat.id, msg.message_id, CFG.BANNER_DENIED, denied.caption, denied.keyboard);
    return;
  }

  const session = getSession(tgId);

  if (session && session.step === 'AWAITING_TICKET_TEXT') {
    clearSession(tgId);
    const code = await generateTicketCode();
    const userId = auth.isPub ? auth.pubKey : auth.advKey;
    const now = Date.now();
    const ticketDoc = {
      userId,
      userName: [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ') || 'Client',
      ticketCode: code,
      category: session.category || 'Support',
      subject: text.slice(0, 80),
      message: text,
      status: 'Open',
      date: dateStr(now),
      timestamp: now,
      messages: [{ sender: 'user', text, time: new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), timestamp: now }],
    };

    const docRef = await fs.collection('tickets').add(ticketDoc);
    const confirmText =
      `<b>✅ Support Ticket Created: <code>${esc(code)}</code></b>\n\n` +
      `Category: <b>${esc(session.category)}</b>\n` +
      `Your inquiry has been logged in the system. An administrator will reply shortly.`;

    const keyboard = [
      [{ text: `💬 View Ticket Thread`, callback_data: `ticket_view_${docRef.id}` }],
      [{ text: '🔙 Return to Main Menu', callback_data: 'menu_main' }],
    ];

    await tgSendPhotoQuoted(msg.chat.id, msg.message_id, CFG.BANNER_TICKETS, confirmText, keyboard);

    if (CFG.ADMIN_CHAT_ID) {
      await tgCall('sendMessage', {
        chat_id: CFG.ADMIN_CHAT_ID,
        text: `<b>🎫 New Support Ticket: ${esc(code)}</b>\nFrom: <b>${esc(ticketDoc.userName)}</b> [<code>${esc(tgId)}</code>]\nCategory: <code>${esc(session.category)}</code>\n\n${esc(text)}`,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '💬 Direct Reply', callback_data: `admin_reply_to_${tgId}` }]],
        },
      }).catch(() => {});
    }
    return;
  }

  if (session && session.step === 'AWAITING_REPLY_TEXT' && session.ticketId) {
    const ticketId = session.ticketId;
    clearSession(tgId);
    const docRef = fs.collection('tickets').doc(ticketId);
    const docSnap = await docRef.get().catch(() => null);
    if (!docSnap || !docSnap.exists) {
      await tgSendQuoted(msg.chat.id, msg.message_id, `<b>❌ Ticket not found or has been removed.</b>`, [[{ text: '🔙 Back', callback_data: 'menu_tickets' }]]);
      return;
    }
    const t = docSnap.data();
    const msgs = t.messages || [];
    const now = Date.now();
    msgs.push({ sender: 'user', text, time: new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), timestamp: now });
    await docRef.update({ messages: msgs, status: 'Open', lastActivity: now });

    const replyConfirmed =
      `<b>✅ Reply Appended to <code>${esc(t.ticketCode || ticketId)}</code></b>\n\n` +
      `Your message has been updated in the support ticket.`;

    const keyboard = [
      [{ text: `💬 View Ticket`, callback_data: `ticket_view_${ticketId}` }],
      [{ text: '🔙 Return to Main Menu', callback_data: 'menu_main' }],
    ];
    await tgSendQuoted(msg.chat.id, msg.message_id, replyConfirmed, keyboard);

    if (CFG.ADMIN_CHAT_ID) {
      await tgCall('sendMessage', {
        chat_id: CFG.ADMIN_CHAT_ID,
        text: `<b>💬 Reply on Ticket: ${esc(t.ticketCode || ticketId)}</b>\nFrom: <b>${esc(tgUser.first_name)}</b> [<code>${esc(tgId)}</code>]\n\n${esc(text)}`,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '💬 Direct Reply', callback_data: `admin_reply_to_${tgId}` }]],
        },
      }).catch(() => {});
    }
    return;
  }

  if (session && session.step === 'LIVE_AGENT_CHAT') {
    if (CFG.ADMIN_CHAT_ID) {
      await tgCall('sendMessage', {
        chat_id: CFG.ADMIN_CHAT_ID,
        text: `<b>👨‍💻 Live Client Inquiry:</b>\nFrom: <b>${esc(tgUser.first_name)}</b> [<code>${esc(tgId)}</code>]\n\n${esc(text)}`,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '💬 Direct Reply to Client', callback_data: `admin_reply_to_${tgId}` }]],
        },
      }).catch(() => {});
    }

    const agentAck =
      `<b>📨 Message Dispatched to Live Agent</b>\n\n` +
      `Your inquiry has been relayed to our administrative support desk. You will receive responses directly quoted here.`;

    const keyboard = [[{ text: '🔙 End Live Session & Return', callback_data: 'menu_main' }]];
    await tgSendQuoted(msg.chat.id, msg.message_id, agentAck, keyboard);
    return;
  }

  if (session && session.step === 'ADMIN_TYPING_REPLY' && session.targetUserId) {
    const targetUserId = session.targetUserId;
    clearSession(tgId);
    await tgCall('sendMessage', {
      chat_id: targetUserId,
      text: `<b>🛡️ Official Support Administrator Response:</b>\n\n${esc(text)}`,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: '👨‍💻 Reply to Support Agent', callback_data: 'menu_agent' }],
          [{ text: '🔙 Main Menu', callback_data: 'menu_main' }],
        ],
      },
    }).catch(() => {});

    await tgSendQuoted(msg.chat.id, msg.message_id, `<b>✅ Message successfully delivered to client <code>${esc(targetUserId)}</code>.</b>`);
    return;
  }

  clearSession(tgId);
  const dash = await buildDashboard(auth, tgUser);
  await tgSendPhotoQuoted(msg.chat.id, msg.message_id, CFG.BANNER_WELCOME, dash.caption, dash.keyboard);
}

let lastUpdateId = 0;
let isPollingActive = false;

async function pollUpdates() {
  if (isPollingActive) return;
  isPollingActive = true;
  while (true) {
    try {
      if (!CFG.BOT_TOKEN) {
        await sleep(3000);
        continue;
      }
      const updates = await tgCall('getUpdates', {
        offset: lastUpdateId + 1,
        timeout: CFG.POLL_TIMEOUT_SEC,
        allowed_updates: ['message', 'callback_query'],
      });
      if (Array.isArray(updates) && updates.length > 0) {
        for (const u of updates) {
          lastUpdateId = u.update_id;
          if (u.callback_query) {
            handleCallback(u.callback_query).catch((e) => log('ERROR', 'Callback handler error:', e));
          } else if (u.message && u.message.chat && u.message.chat.type === 'private') {
            handleMessage(u.message).catch((e) => log('ERROR', 'Message handler error:', e));
          }
        }
      }
    } catch (e) {
      if (!/aborted/i.test(e.message)) {
        await sleep(2000);
      }
    }
    await sleep(CFG.POLL_DELAY_MS);
  }
}

const app = express();
app.use(express.json());
app.disable('x-powered-by');

app.get(['/', '/health'], (req, res) => {
  res.status(200).json({
    ok: true,
    service: 'SR_ADNET_SUPPORT_BOT',
    uptimeSeconds: Math.round(process.uptime()),
    tokenLoaded: Boolean(CFG.BOT_TOKEN),
    adminChatConfigured: Boolean(CFG.ADMIN_CHAT_ID),
  });
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  const u = req.body;
  if (!u) return;
  try {
    if (u.callback_query) {
      await handleCallback(u.callback_query);
    } else if (u.message && u.message.chat && u.message.chat.type === 'private') {
      await handleMessage(u.message);
    }
  } catch (e) {
    log('ERROR', 'Webhook error:', e);
  }
});

const server = app.listen(CFG.PORT, '0.0.0.0', () => {
  log('INFO', `Support Bot Server online on port ${CFG.PORT}`);
  pollUpdates().catch((e) => log('ERROR', 'Polling loop failed:', e));
});

async function shutdown(sig) {
  log('INFO', `${sig} received, stopping`);
  server.close(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log('ERROR', 'unhandledRejection:', e));
process.on('uncaughtException', (e) => log('ERROR', 'uncaughtException:', e));
