# SR AdNet Cloud Worker: Render.com Free Deployment

## 1. Prepare Firebase
1. Firebase Console → Project settings → **Service accounts** → **Generate new private key**.
2. Minify the JSON to one line and keep it for `FIREBASE_SERVICE_ACCOUNT`:
   `node -e "console.log(JSON.stringify(require('./key.json')))"`
3. Realtime Database rules: add an index so the online monitor can query efficiently:
   ```json
   "publishers_list": { ".indexOn": ["lastActive"] }
   ```
   (The worker still works without it, but downloads the whole node every 2 minutes.)
4. Firestore needs **no composite indexes**: every query uses equality filters only.

## 2. Telegram setup
1. **Publisher bot** (posts ads): token goes in RTDB `platform_settings/botToken`. Add it as admin to every channel/group with **Post Messages** and **Delete Messages**.
2. **Support bot**: create a *second* bot in @BotFather. Token goes in RTDB `platform_settings/supportBotToken` (or `SUPPORT_BOT_TOKEN`).
3. **Admin group**: create a private group, add the support bot, send a message, and read the chat id (`-100…`) into `SUPPORT_ADMIN_GROUP_ID`. Admins answer users by *replying* to ticket messages in this group.
   - `/tickets` lists open tickets, `/close` (as a reply, or `/close TKT-XXXXXX`) closes one, `/end` ends a live chat.
4. **Integrity probe** (recommended for Groups and private channels): create a private channel, add the publisher bot as admin, set its id as `LOG_CHAT_ID`.
5. **MTProto** (optional, real views on private channels): get `TG_API_ID`/`TG_API_HASH` at https://my.telegram.org, then run locally `npm install && TG_API_ID=… TG_API_HASH=… npm run session`. The account must be a **member** of each private channel.

## 3. Banner hosting (optional)
Create a **public** GitHub repo. Create a fine-grained token with *Contents: Read and write* on that repo. Set `GITHUB_TOKEN`, `GITHUB_REPO=owner/repo`. Base64 banners are validated by magic bytes (JPEG/PNG/WEBP), hosted at `raw.githubusercontent.com`, and cached on the ad as `bannerHostedUrl`. Without GitHub config, banners upload to Telegram directly.

## 4. Deploy to Render
1. Push `package.json`, `server.js`, `generate-session.js` to a GitHub repo. Never commit `.env`.
2. Render → **New → Web Service** → pick the repo.
3. Settings: **Runtime** Node · **Build Command** `npm install` · **Start Command** `npm start` · **Instance Type** Free · **Health Check Path** `/health`.
4. **Environment** → add the variables from `.env.example` (at minimum `FIREBASE_SERVICE_ACCOUNT`, `RTDB_URL`, `SUPPORT_ADMIN_GROUP_ID`). Render sets `RENDER_EXTERNAL_URL` automatically, so the support bot switches to **webhook** mode on its own.
5. Deploy. Logs should show: `HTTP server listening`, `Publisher bot token loaded`, `Support bot @… running in webhook mode`, `Workers scheduled`.
6. Open `https://<service>.onrender.com/check-api` (add `?key=…` if `CHECK_API_KEY` is set). `"ok": true` with an empty `problems` list means everything is wired correctly.

## 5. UptimeRobot keep-alive
Render free services sleep after about 15 minutes without traffic. The workers only run while awake.
1. UptimeRobot → **Add New Monitor** → type **HTTP(s)**.
2. URL: `https://<service>.onrender.com/health` · Interval: **5 minutes**.
3. Optional second monitor on `/check-api?key=…` with keyword `"ok":true` to be alerted on real problems (it returns HTTP 503 when a critical problem exists).

## 6. Security notes
- Run exactly **one** instance. Transactions, `ad_reward_locks` and `credited_broadcasts` protect payouts during Render's brief deploy overlap, but scale-out is not needed.
- Rotate any token that was ever pasted in chat or committed.
- `ad_reward_locks/<adId>` schema: `{ bcId, publisherId, owner, state: 'locking'|'claimed', lockedAt, expiresAt, claimedAt }`. Lock it down in RTDB rules so only the Admin SDK writes it.
- New Firestore collections used by support: `support_tickets`, `support_messages`, `support_sessions`, `support_map`.
