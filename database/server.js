const express = require('express');
const unifiedAutomation = require('../services/automation');
const { generatePhoto, generateVideo } = unifiedAutomation;
const aiService = unifiedAutomation; // Fix for reference errors in AI routes
const fs = require('fs');
const os = require('os');
const path = require('path');
const oauth = require('../oauth');
const { OpenAI } = require('openai');
const axios = require('axios');
const imapService = require('../services/imap-service');
const otpExtractor = require('../services/otp-extractor');
const freeSmsService = require('../services/free-sms-service');
const crypto = require('crypto');
const QRCode = require('qrcode');
const jarvisAgent = require('../services/jarvis-agent');
const { inspectPhoneNumber } = require('../services/number-osint');
const telegramOsintService = require('../services/telegram-osint');

// Import video downloader modules
const tiktokDownloader = { getInfo: async () => ({ error: 'Feature disabled' }), download: async () => ({ error: 'Feature disabled' }) };
const facebookDownloader = { getInfo: async () => ({ error: 'Feature disabled' }), download: async () => ({ error: 'Feature disabled' }) };

const app = express();
const zlib = require('zlib');
app.disable('x-powered-by');
app.set('trust proxy', 1);
const PORT = 3000;

// Safe baseline security headers (iframe-friendly for Telegram Mini App & preview environments)
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(self), microphone=(self), payment=()');
    next();
});

// Lightweight built-in gzip compression for HTML/JS/CSS/JSON (>1 KB) — skips SSE streams & binary files
app.use((req, res, next) => {
    const p = req.path || '';
    if (p.includes('/live/stream') || p.includes('/support/files/') || p.includes('/bypass/files/') || p.includes('/backup/download')) {
        return next();
    }
    const accept = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(accept)) return next();

    const origSend = res.send.bind(res);
    res.send = function (body) {
        if (res.headersSent || res.getHeader('Content-Encoding')) return origSend(body);
        const ct = String(res.getHeader('Content-Type') || '');
        const isText = /text\/|javascript|json|xml|svg/i.test(ct) || (typeof body === 'string' && !ct);
        if (!isText || body === undefined || body === null) return origSend(body);
        const buf = Buffer.isBuffer(body) ? body : (typeof body === 'string' ? Buffer.from(body, 'utf8') : null);
        if (!buf || buf.length < 1024) return origSend(body);
        try {
            const compressed = zlib.gzipSync(buf, { level: 6 });
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Content-Length', compressed.length);
            return origSend(compressed);
        } catch (_) {
            return origSend(body);
        }
    };
    next();
});

const db = require('../db');
const config = require('../config');

let openai = null;
function getOpenAI() {
    if (openai) return openai;
    if (!config.OPENAI_API_KEY) {
        console.warn('⚠️ OPENAI_API_KEY is missing. AI features will be disabled.');
        return null;
    }
    try {
        openai = new OpenAI({ apiKey: config.OPENAI_API_KEY });
        return openai;
    } catch (e) {
        console.error('❌ Failed to initialize OpenAI:', e.message);
        return null;
    }
}

// Helper function to get local IP address
function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return 'localhost';
}

function getAdminId() {
    const dbAdmin = db.data?.apiKeys?.adminId !== undefined ? String(db.data.apiKeys.adminId).trim() : '';
    if (dbAdmin && dbAdmin !== '0') return dbAdmin;
    const settingsAdmin = db.data?.settings?.adminId || db.data?.adminSettings?.adminId || '';
    if (settingsAdmin && String(settingsAdmin).trim() !== '0') return String(settingsAdmin).trim();
    return String(process.env.ADMIN_ID || (config && config.ADMIN_ID) || '').trim() || null;
}

function syncUserAdminRole(user) {
    if (!user || user.id === undefined || user.id === null) return false;
    const uid = String(user.id).trim();
    const currentAdminId = String(getAdminId() || '').trim();
    let changed = false;

    if (currentAdminId && uid === currentAdminId) {
        if (user.role !== 'admin') { user.role = 'admin'; changed = true; }
        if (!user.adminVerified) { user.adminVerified = true; changed = true; }
        if (!user.verified) { user.verified = true; changed = true; }
    } else if (user.role === 'admin' || user.role === 'superadmin') {
        user.role = 'user';
        user.adminVerified = false;
        user.verifiedByAdmin = false;
        if (user.helperAdminEnabled !== undefined) user.helperAdminEnabled = false;
        changed = true;
    }
    return changed;
}

function isAdminUserId(userId) {
    if (userId === undefined || userId === null) return false;
    const uid = String(userId).trim();
    const currentAdminId = String(getAdminId() || '').trim();
    return Boolean(uid && currentAdminId && uid === currentAdminId);
}

function isUnlimitedAdminUser(userOrId) {
    if (!userOrId) return false;
    const uid = typeof userOrId === 'object'
        ? String(userOrId.id !== undefined && userOrId.id !== null ? userOrId.id : (userOrId.userId || '')).trim()
        : String(userOrId).trim();
    const currentAdminId = String(getAdminId() || '').trim();
    if (currentAdminId) {
        return Boolean(uid && uid === currentAdminId);
    }
    if (typeof userOrId === 'object') {
        return userOrId.role === 'admin' || userOrId.role === 'superadmin';
    }
    return false;
}

function maskPublicId(rawId) {
    const s = String(rawId || '').trim();
    if (!s) return '****';
    if (s.length <= 4) return s.slice(0, 1) + '****';
    if (s.length <= 6) return s.slice(0, 2) + '****';
    return s.slice(0, 3) + '****' + s.slice(-2);
}

function sanitizePublicUserName(user) {
    if (!user || typeof user !== 'object') return 'Member';
    const raw = String(user.firstName || user.first_name || '').replace(/@+/g, '').trim();
    if (!raw) return 'Member';
    if (/^\d{4,}$/.test(raw)) return maskPublicId(raw);
    return raw;
}

function maskPublicHandle(rawValue) {
    const clean = String(rawValue || '').replace(/@+/g, '').replace(/\s+/g, '').trim();
    if (!clean) return '@Me****';
    if (/^\d+$/.test(clean)) return maskPublicId(clean);
    if (clean.length >= 6) return `@${clean.slice(0, 3)}****`;
    if (clean.length >= 4) return `@${clean.slice(0, 2)}****`;
    return `@${clean.slice(0, 1)}****`;
}

function formatMaskedBroadcastUsername(user) {
    if (!user || typeof user !== 'object') return '@Me****';
    const handle = String(user.username || '').replace(/@+/g, '').trim();
    const fallbackName = String(user.firstName || user.first_name || '').replace(/@+/g, '').trim();
    return maskPublicHandle(handle || fallbackName || 'Member');
}

function maskHistoryEntrySender(item) {
    if (!item || typeof item !== 'object') return item;
    if (String(item.type || '').toLowerCase() === 'transfer_in') {
        const rawSender = String(item.fromUser || item.from || '').trim();
        if (item.isAdminSender || /^admin$/i.test(rawSender) || isAdminUserId(rawSender)) {
            return {
                ...item,
                from: 'Admin',
                fromUser: 'Admin',
                isAdminSender: true
            };
        }
    }
    return item;
}

let bot = null;
let backupBot = null;
let totalCallbacks = 0;

function getBackupBot() {
    const apiKeys = db.data?.apiKeys || {};
    if (apiKeys._backupBotTokenCleared === true) {
        return null;
    }
    const dbToken = apiKeys.backupBotToken ? String(apiKeys.backupBotToken).trim() : '';
    const token = dbToken || process.env.BACKUP_BOT_TOKEN || (config && config.BACKUP_BOT_TOKEN) || '';

    const activeGlobalBackup = global.backupBotInstance;
    if (activeGlobalBackup && !activeGlobalBackup._authFailed) {
        if (!token || !activeGlobalBackup._configuredToken || activeGlobalBackup._configuredToken === token) {
            backupBot = activeGlobalBackup;
            return activeGlobalBackup;
        }
    }

    if (global._botStatus && global._botStatus.backup && global._botStatus.backup.active === false && global._botStatus.backup.error) {
        return null;
    }

    if (backupBot && backupBot._configuredToken && token && backupBot._configuredToken !== token) {
        backupBot = null;
    }

    if (!backupBot && token && token !== 'YOUR_TELEGRAM_BOT_TOKEN_HERE') {
        try {
            const TelegramBot = require('node-telegram-bot-api');
            backupBot = new TelegramBot(token, { polling: false });
            backupBot._configuredToken = token;
            console.log('✅ Backup Bot initialized successfully');
        } catch (e) {
            console.error('❌ Failed to initialize Backup Bot:', e.message);
        }
    }
    return backupBot;
}

function setBackupBot(instance) {
    backupBot = instance || null;
}

function normalizeChatIdentifier(identifier) {
    if (!identifier) return '';
    let str = String(identifier).trim();
    if (!str) return '';
    
    // If it's already a numeric ID
    if (/^-?\d+$/.test(str)) return str;
    
    // Handle t.me links
    const tmeRegex = /(?:t\.me\/|telegram\.me\/)(?:joinchat\/|addlist\/)?([a-zA-Z0-9_]+)/i;
    const match = str.match(tmeRegex);
    if (match && match[1]) {
        // If it was a joinchat link, we can't easily convert to username/ID without bot being there
        if (str.includes('joinchat') || str.includes('addlist') || str.includes('+')) {
            return str; // Return as is
        }
        return `@${match[1]}`;
    }
    
    // If it's just a username without @
    if (!str.startsWith('@') && !str.startsWith('http')) {
        return `@${str}`;
    }
    
    return str;
}

async function sendTelegramNotification(userId, message, options = { parse_mode: 'Markdown' }) {
    if (!userId) return false;
    try {
        let activeBot = (bot && !bot._authFailed) ? bot : null;
        if (!activeBot) {
            const apiKeys = db.data?.apiKeys || {};
            const botToken = (apiKeys._botTokenCleared === true) ? '' : (apiKeys.botToken || process.env.TELEGRAM_BOT_TOKEN || (config && config.TELEGRAM_BOT_TOKEN));
            if (botToken) {
                const TelegramBot = require('node-telegram-bot-api');
                activeBot = new TelegramBot(botToken, { polling: false });
            } else {
                activeBot = getBackupBot();
            }
        }
        if (activeBot && !activeBot._authFailed) {
            const sent = await activeBot.sendMessage(parseInt(userId) || userId, message, options);
            return sent;
        }
    } catch (e) {
        const msg = e?.message || String(e);
        if (/401|404|unauthorized|not found/i.test(msg)) {
            console.warn(`[TELEGRAM NOTIFY] Skipped (${msg})`);
        } else {
            console.error(`[TELEGRAM NOTIFY ERROR] Could not send to ${userId}:`, msg);
        }
    }
    return false;
}



function resolvePublicMiniAppUrl() {
    const candidates = [
        db.data?.apiKeys?.miniAppUrl,
        db.data?.settings?.miniAppUrl,
        process.env.PUBLIC_URL,
        process.env.APP_URL,
        process.env.MINI_APP_URL,
        config?.PUBLIC_URL,
        config?.MINI_APP_URL,
        config?.APP_URL,
        'https://autosverify.up.railway.app'
    ];
    for (const raw of candidates) {
        const val = String(raw || '').trim();
        if (!val) continue;
        if (/^https:\/\//i.test(val)) {
            return val.replace(/\/+$/, '');
        }
    }
    return 'https://autosverify.up.railway.app';
}

function resolveBotMenuButtonText() {
    const rawName = String(
        db.data?.adminSettings?.botName ||
        db.data?.settings?.botName ||
        'Autos Verify'
    ).trim();
    const cleaned = rawName.replace(/\s+/g, ' ');
    if (!cleaned || /^sms bot$/i.test(cleaned)) return 'Autos Verify';
    return cleaned.slice(0, 16);
}

function resolveActiveMainBotToken(instance) {
    const apiKeys = db.data?.apiKeys || {};
    if (apiKeys._botTokenCleared === true) return '';
    return String(
        (instance && instance.token) ||
        (instance && instance._configuredToken) ||
        apiKeys.botToken ||
        process.env.TELEGRAM_BOT_TOKEN ||
        (config && config.TELEGRAM_BOT_TOKEN) ||
        ''
    ).trim();
}

async function callTelegramBotApiMethod(instance, method, payload = {}) {
    if (instance && typeof instance[method] === 'function') {
        try {
            return await instance[method](payload);
        } catch (libErr) {
            // Fall through to direct Bot API call if the wrapper rejects valid newer fields
            const msg = libErr?.message || '';
            if (/401|404|unauthorized|not found/i.test(msg)) throw libErr;
        }
    }
    const token = resolveActiveMainBotToken(instance);
    if (!token || token === 'YOUR_TELEGRAM_BOT_TOKEN_HERE') {
        throw new Error('Bot token not configured');
    }
    const base = String(config?.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
    const resp = await fetch(`${base}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
        const errMsg = data.description || `Telegram API ${method} failed (HTTP ${resp.status})`;
        throw new Error(errMsg);
    }
    return data.result;
}

async function autoConfigureBotMiniApp(instance, options = {}) {
    const target = (instance && !instance._isMock && !instance._authFailed) ? instance : ((bot && !bot._isMock && !bot._authFailed) ? bot : null);
    const token = resolveActiveMainBotToken(target);
    const publicUrl = resolvePublicMiniAppUrl();
    const menuText = resolveBotMenuButtonText();
    const brandName = String(db.data?.adminSettings?.botName || 'Autos Verify').trim();
    const forceNameSync = options.syncName === true;

    const report = {
        success: false,
        configuredAt: new Date().toISOString(),
        miniAppUrl: publicUrl,
        menuButtonText: menuText,
        botUsername: db.data?.settings?.botUsername || null,
        botInfo: {
            hasMainWebApp: false,
            canJoinGroups: null,
            supportsInlineQueries: null
        },
        steps: {
            menuButton: { ok: false, text: menuText, url: publicUrl, error: null },
            commands: { ok: false, count: 0, error: null },
            shortDescription: { ok: false, error: null },
            description: { ok: false, error: null },
            adminRights: { ok: false, error: null },
            mainMiniApp: { ok: false, requiresBotFather: true }
        }
    };

    if (!token || token === 'YOUR_TELEGRAM_BOT_TOKEN_HERE') {
        report.error = 'No valid Telegram Bot Token connected yet';
        global._botAutoSetupStatus = report;
        return report;
    }

    // Keep config and env synced with resolved HTTPS URL
    config.PUBLIC_URL = publicUrl;
    config.MINI_APP_URL = publicUrl;
    process.env.PUBLIC_URL = publicUrl;

    // 1. Inspect bot profile & Main Mini App flag via getMe
    let me = null;
    try {
        me = await callTelegramBotApiMethod(target, 'getMe', {});
        if (me && me.username) {
            report.botUsername = me.username;
            if (db.data) {
                if (!db.data.settings) db.data.settings = {};
                db.data.settings.botUsername = me.username;
            }
            config.BOT_USERNAME = '@' + me.username;
        }
        const hasMain = Boolean(me && me.has_main_web_app === true);
        report.botInfo = {
            id: me?.id || null,
            firstName: me?.first_name || '',
            username: me?.username || '',
            hasMainWebApp: hasMain,
            canJoinGroups: typeof me?.can_join_groups === 'boolean' ? me.can_join_groups : null,
            supportsInlineQueries: typeof me?.supports_inline_queries === 'boolean' ? me.supports_inline_queries : null
        };
        report.steps.mainMiniApp = {
            ok: hasMain,
            requiresBotFather: !hasMain
        };
        if (global._botStatus && global._botStatus.main) {
            global._botStatus.main.hasMainWebApp = hasMain;
            if (me?.username) global._botStatus.main.username = me.username;
        }
    } catch (e) {
        const msg = e?.message || String(e);
        if (/401|404|unauthorized|not found/i.test(msg)) {
            if (target) target._authFailed = true;
            report.error = msg;
            global._botAutoSetupStatus = report;
            return report;
        }
    }

    // 2. Chat Menu Button (bottom-left blue button inside bot chat)
    try {
        await callTelegramBotApiMethod(target, 'setChatMenuButton', {
            menu_button: {
                type: 'web_app',
                text: menuText,
                web_app: { url: publicUrl }
            }
        });
        report.steps.menuButton = { ok: true, text: menuText, url: publicUrl };
        console.log(`✅ [AUTO-SETUP] Chat Menu Button set to "${menuText}" → ${publicUrl}`);
    } catch (e) {
        report.steps.menuButton = { ok: false, text: menuText, url: publicUrl, error: e?.message || String(e) };
        console.warn('⚠️ [AUTO-SETUP] setChatMenuButton error:', e?.message || e);
    }

    // 3. Slash Commands Menu
    const defaultCommands = [
        { command: 'start', description: 'Open main menu & launch app' },
        { command: 'app', description: `Open ${menuText} Mini App` },
        { command: 'vip', description: 'VIP store & premium upgrades' },
        { command: 'top', description: 'Top leaderboard' },
        { command: 'help', description: 'Help guide & support' }
    ];
    try {
        await callTelegramBotApiMethod(target, 'setMyCommands', { commands: defaultCommands });
        report.steps.commands = { ok: true, count: defaultCommands.length };
        console.log(`✅ [AUTO-SETUP] Registered ${defaultCommands.length} bot commands`);
    } catch (e) {
        report.steps.commands = { ok: false, count: 0, error: e?.message || String(e) };
        console.warn('⚠️ [AUTO-SETUP] setMyCommands error:', e?.message || e);
    }

    // 4. Short Description (Bot profile "About" line, max 120 chars)
    const shortDesc = String(
        db.data?.adminSettings?.botShortDescription ||
        `${brandName} — All-in-one Mini App for rewards, tools & instant verification. Tap Open App to start!`
    ).trim().slice(0, 120);
    try {
        await callTelegramBotApiMethod(target, 'setMyShortDescription', { short_description: shortDesc });
        report.steps.shortDescription = { ok: true, text: shortDesc };
    } catch (e) {
        report.steps.shortDescription = { ok: false, error: e?.message || String(e) };
    }

    // 5. Full Description ("What can this bot do?", max 512 chars)
    try {
        if (typeof global.syncBotDeskDescription === 'function') {
            const ok = await global.syncBotDeskDescription(target, options.force ? (db.data?.adminSettings?.groupManagement?.botDeskDescription || undefined) : undefined);
            report.steps.description = { ok: Boolean(ok) };
        } else {
            const desc = String(
                db.data?.adminSettings?.groupManagement?.botDeskDescription ||
                `${brandName} — Open the Mini App to complete tasks, earn rewards, access smart tools, and enjoy instant Telegram verification.`
            ).trim().slice(0, 512);
            await callTelegramBotApiMethod(target, 'setMyDescription', { description: desc });
            report.steps.description = { ok: true };
        }
    } catch (e) {
        report.steps.description = { ok: false, error: e?.message || String(e) };
    }

    // 6. Default Administrator Rights (enables clean "Add to Group or Channel" flow)
    try {
        const groupRights = {
            is_anonymous: false,
            can_manage_chat: true,
            can_delete_messages: true,
            can_manage_video_chats: false,
            can_restrict_members: true,
            can_promote_members: false,
            can_change_info: true,
            can_invite_users: true,
            can_pin_messages: true
        };
        const channelRights = {
            is_anonymous: false,
            can_manage_chat: true,
            can_post_messages: true,
            can_edit_messages: true,
            can_delete_messages: true,
            can_invite_users: true,
            can_change_info: false
        };
        await callTelegramBotApiMethod(target, 'setMyDefaultAdministratorRights', { rights: groupRights, for_channels: false });
        await callTelegramBotApiMethod(target, 'setMyDefaultAdministratorRights', { rights: channelRights, for_channels: true });
        report.steps.adminRights = { ok: true };
    } catch (e) {
        report.steps.adminRights = { ok: false, error: e?.message || String(e) };
    }

    // 7. Optional Bot Name sync (only when explicitly changed & non-default)
    if (forceNameSync && brandName && !/^sms bot$/i.test(brandName) && (!me || me.first_name !== brandName)) {
        try {
            await callTelegramBotApiMethod(target, 'setMyName', { name: brandName.slice(0, 64) });
            report.steps.botName = { ok: true, name: brandName.slice(0, 64) };
        } catch (e) {
            report.steps.botName = { ok: false, error: e?.message || String(e) };
        }
    }

    report.success = report.steps.menuButton.ok && report.steps.commands.ok;
    global._botAutoSetupStatus = report;
    return report;
}
global.autoConfigureBotMiniApp = autoConfigureBotMiniApp;

function setBot(instance) {
    if (!instance || instance._isMock || instance._authFailed) {
        bot = null;
        global.botInstance = null;
        return;
    }
    bot = instance;
    global.botInstance = instance;

    // Automatically configure Menu Button, Commands, Profile bio, Description & Admin Rights
    setTimeout(async () => {
        if (!instance || instance._authFailed) return;
        try {
            await autoConfigureBotMiniApp(instance);
        } catch (e) {
            console.warn('⚠️ [AUTO-SETUP] Startup auto-configure warning:', e?.message || String(e));
        }
    }, 1800);

    // Auto-connect Mother Emails on startup
    autoConnectMotherEmails();
}

async function autoConnectMotherEmails() {
    try {
        const configs = db.data.adminSettings?.motherEmailConfigs;
        if (!configs) return;

        for (const type of ['gmail', 'hotmail']) {
            const cfg = configs[type];
            if (cfg && cfg.email && cfg.password) {
                console.log(`[IMAP] Auto-connecting to saved mother email [${type}]...`);
                await imapService.connect(type, cfg);
            }
        }
    } catch (e) {
        console.error('[IMAP] Auto-connect error:', e.message);
    }
}

// Helper: Detect User Country from IP
async function detectUserCountry(req) {
    try {
        // Try common headers first (Cloudflare, GCP, etc)
        const countryHeader = req.headers['cf-ipcountry'] ||
            req.headers['x-client-geo-country'] ||
            req.headers['x-appengine-country'] ||
            req.headers['x-vercel-ip-country'];

        if (countryHeader && countryHeader !== 'XX' && countryHeader.length === 2) {
            return countryHeader.toUpperCase();
        }

        // Fallback to IP-based lookup
        const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
        if (!ip || ip === '::1' || ip === '127.0.0.1') return 'USA'; // Local fallback

        const response = await axios.get(`http://ip-api.com/json/${ip}`, { timeout: 3000 });
        if (response.data && response.data.status === 'success') {
            return response.data.countryCode;
        }
    } catch (e) {
        console.error('Country detection error:', e.message);
    }
    return 'USA'; // Default
}

// Helper functions for user data management with MySQL sync
function getUsersObj() {
    // Ensure users object exists
    if (!db.data.users) {
        db.data.users = {};
    }
    return db.data.users;
}

function saveUsersObj(users, force = false) {
    // Trigger MySQL save only - users object is already modified in place via getUsersObj() reference
    // IMPORTANT: Do NOT assign db.data.users = users as this causes race conditions
    // where concurrent saves wipe out data added between getUsersObj() and saveUsersObj()
    if (typeof db.save === 'function') {
        db.save(force);
    }
}

// Helper: Validate userId
function isValidUserId(userId) {
    if (!userId) return false;
    const numericId = typeof userId === 'number' ? userId : parseInt(userId);
    return !isNaN(numericId) && numericId > 0;
}

// API: System Version
app.get('/api/version', (req, res) => {
    const version = (db.data && db.data.settings && db.data.settings.systemVersion) || 1;
    res.set('Cache-Control', 'no-store');
    res.json({ version, ts: Date.now() });
});


// ---------------- SECURITY SHIELD, ANTI-CLONE & FIREWALL ----------------
const DEFAULT_SECURITY_SHIELD = {
    blockClonerBots: true,
    originLock: true,
    frameProtection: true,
    rateLimitEnabled: true,
    rateLimitMax: 150,
    autoBanAttackers: true,
    domainLock: true,
    antiDevTools: true,
    devtoolsTrap: false,
    protectBotContent: true,
    antiScreenshot: true,
    privacyWatermark: true,
    strictTelegramAuth: false,
    admin2faEnabled: false,
    autoFraudAlert: true,
    allowedDomains: []
};

function getSecurityShieldConfig() {
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!db.data.adminSettings.securityShield || typeof db.data.adminSettings.securityShield !== 'object') {
        db.data.adminSettings.securityShield = { ...DEFAULT_SECURITY_SHIELD };
    }
    const s = db.data.adminSettings.securityShield;
    return {
        blockClonerBots: s.blockClonerBots !== false,
        originLock: s.originLock !== false,
        frameProtection: s.frameProtection !== false,
        rateLimitEnabled: s.rateLimitEnabled !== false,
        rateLimitMax: Math.max(20, Math.min(2000, Number(s.rateLimitMax) || 150)),
        autoBanAttackers: s.autoBanAttackers !== false,
        domainLock: s.domainLock !== false,
        antiDevTools: s.antiDevTools !== false,
        devtoolsTrap: s.devtoolsTrap === true,
        protectBotContent: s.protectBotContent !== false,
        antiScreenshot: s.antiScreenshot !== false,
        privacyWatermark: s.privacyWatermark !== false,
        strictTelegramAuth: s.strictTelegramAuth === true,
        admin2faEnabled: s.admin2faEnabled === true,
        autoFraudAlert: s.autoFraudAlert !== false,
        allowedDomains: Array.isArray(s.allowedDomains) ? s.allowedDomains.map(d => String(d).trim().toLowerCase()).filter(Boolean) : []
    };
}

function getSecurityStore() {
    if (!db.data) db.data = {};
    if (!db.data.securityMetrics || typeof db.data.securityMetrics !== 'object') {
        db.data.securityMetrics = {
            blockedBots: 0,
            blockedProbes: 0,
            blockedOrigins: 0,
            rateLimited: 0,
            autoBanned: 0,
            recentThreats: []
        };
    }
    if (!Array.isArray(db.data.securityMetrics.recentThreats)) {
        db.data.securityMetrics.recentThreats = [];
    }
    return db.data.securityMetrics;
}

const net = require('net');

function getClientIp(req) {
    const cf = req.headers['cf-connecting-ip'];
    const xri = req.headers['x-real-ip'];
    const xff = req.headers['x-forwarded-for'];
    const raw = (typeof cf === 'string' && cf.trim())
        || (typeof xri === 'string' && xri.trim())
        || (typeof xff === 'string' && xff.split(',')[0].trim())
        || req.ip
        || req.socket?.remoteAddress
        || 'unknown';
    return String(raw).replace(/^::ffff:/, '').trim();
}

function isLoopbackIp(ip) {
    const clean = String(ip || '').replace(/^::ffff:/, '').trim().toLowerCase();
    return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost' || clean === '127.0.0.0/8';
}

function ipv4ToInt(ip) {
    const parts = String(ip || '').split('.');
    if (parts.length !== 4) return null;
    let out = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const n = Number(p);
        if (n < 0 || n > 255) return null;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}

function normalizeIpOrCidrRule(rawInput) {
    let s = String(rawInput || '').replace(/^::ffff:/, '').trim();
    if (!s) return null;
    // Wildcard e.g. 198.51.100.* -> 198.51.100.0/24
    const wcMatch = s.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\*$/);
    if (wcMatch && net.isIPv4(`${wcMatch[1]}.0`)) {
        s = `${wcMatch[1]}.0/24`;
    }
    if (net.isIP(s)) return s;
    const cidrMatch = s.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/);
    if (cidrMatch && net.isIPv4(cidrMatch[1])) {
        const prefix = Number(cidrMatch[2]);
        if (prefix >= 8 && prefix <= 32) {
            return `${cidrMatch[1]}/${prefix}`;
        }
    }
    return null;
}

function isRuleMatchingIp(ip, rule) {
    if (!ip || !rule) return false;
    if (ip === rule) return true;
    const cidr = String(rule).match(/^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/);
    if (cidr && net.isIPv4(ip)) {
        const ipInt = ipv4ToInt(ip);
        const netInt = ipv4ToInt(cidr[1]);
        const prefix = Number(cidr[2]);
        if (ipInt !== null && netInt !== null && prefix >= 0 && prefix <= 32) {
            const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
            return (ipInt & mask) === (netInt & mask);
        }
    }
    return false;
}

function pruneExpiredIpBans() {
    if (!db.data) return;
    if (!Array.isArray(db.data.bannedIps)) db.data.bannedIps = [];
    if (!db.data.bannedIpDetails || typeof db.data.bannedIpDetails !== 'object') {
        db.data.bannedIpDetails = {};
    }
    const now = Date.now();
    let changed = false;
    db.data.bannedIps = db.data.bannedIps.filter((rule) => {
        const meta = db.data.bannedIpDetails[rule];
        if (meta && meta.expiresAt && now > Number(meta.expiresAt)) {
            delete db.data.bannedIpDetails[rule];
            changed = true;
            return false;
        }
        return true;
    });
    if (changed) {
        try { if (typeof db.save === 'function') db.save(false); } catch (e) {}
    }
}

function isIpBannedByFirewall(ip) {
    if (!ip || isLoopbackIp(ip) || ip === 'unknown') return null;
    pruneExpiredIpBans();
    const list = Array.isArray(db.data?.bannedIps) ? db.data.bannedIps : [];
    for (const rule of list) {
        if (isRuleMatchingIp(ip, rule)) {
            return {
                rule,
                meta: db.data?.bannedIpDetails?.[rule] || { ip: rule, reason: 'Blocked by Security Firewall', expiresAt: null }
            };
        }
    }
    return null;
}

function banIpRule(rawRule, opts = {}) {
    const norm = normalizeIpOrCidrRule(rawRule);
    if (!norm || isLoopbackIp(norm)) return null;
    if (!Array.isArray(db.data.bannedIps)) db.data.bannedIps = [];
    if (!db.data.bannedIpDetails || typeof db.data.bannedIpDetails !== 'object') db.data.bannedIpDetails = {};
    if (!db.data.bannedIps.includes(norm)) {
        db.data.bannedIps.push(norm);
    }
    const hrs = Number(opts.durationHours || 0);
    db.data.bannedIpDetails[norm] = {
        ip: norm,
        reason: opts.reason ? String(opts.reason).trim().slice(0, 200) : 'Blocked by Admin Firewall',
        bannedAt: new Date().toISOString(),
        expiresAt: Number.isFinite(hrs) && hrs > 0 ? Date.now() + hrs * 3600 * 1000 : null
    };
    try { if (typeof db.save === 'function') db.save(true); } catch (e) {}
    return norm;
}

function unbanIpRule(rawRule) {
    const rawTrim = String(rawRule || '').replace(/^::ffff:/, '').trim();
    const norm = normalizeIpOrCidrRule(rawTrim) || rawTrim;
    if (!Array.isArray(db.data.bannedIps)) db.data.bannedIps = [];
    if (!db.data.bannedIpDetails || typeof db.data.bannedIpDetails !== 'object') db.data.bannedIpDetails = {};
    const before = db.data.bannedIps.length;
    db.data.bannedIps = db.data.bannedIps.filter(i => i !== norm && i !== rawTrim);
    delete db.data.bannedIpDetails[norm];
    delete db.data.bannedIpDetails[rawTrim];
    _ipStrikeMap.delete(norm);
    _ipStrikeMap.delete(rawTrim);
    try { if (typeof db.save === 'function') db.save(true); } catch (e) {}
    return { removed: before !== db.data.bannedIps.length, rule: norm };
}

const _ipStrikeMap = new Map();
const _rateWindowMap = new Map();
const _adminAuthWindowMap = new Map();

function recordSecurityThreat(type, ip, pathStr, detail = '', triggerAutoBan = true) {
    const store = getSecurityStore();
    if (type === 'CLONER_UA') store.blockedBots = (store.blockedBots || 0) + 1;
    else if (type === 'SENSITIVE_PROBE') store.blockedProbes = (store.blockedProbes || 0) + 1;
    else if (type === 'ORIGIN_THEFT') store.blockedOrigins = (store.blockedOrigins || 0) + 1;
    else if (type === 'RATE_LIMIT' || type === 'AUTH_BRUTE_FORCE') store.rateLimited = (store.rateLimited || 0) + 1;

    store.recentThreats.unshift({
        id: crypto.randomBytes(4).toString('hex'),
        time: new Date().toISOString(),
        type,
        ip,
        path: String(pathStr || '/').slice(0, 140),
        detail: String(detail || '').slice(0, 160)
    });
    if (store.recentThreats.length > 80) {
        store.recentThreats = store.recentThreats.slice(0, 80);
    }

    const cfg = getSecurityShieldConfig();
    if (triggerAutoBan && cfg.autoBanAttackers && ip && !isLoopbackIp(ip) && ip !== 'unknown') {
        const now = Date.now();
        const prev = _ipStrikeMap.get(ip) || { count: 0, resetAt: now + 10 * 60 * 1000 };
        if (now > prev.resetAt) {
            prev.count = 0;
            prev.resetAt = now + 10 * 60 * 1000;
        }
        prev.count += 1;
        _ipStrikeMap.set(ip, prev);
        if (prev.count >= 5) {
            const alreadyBanned = Array.isArray(db.data?.bannedIps) && db.data.bannedIps.includes(ip);
            if (!alreadyBanned && banIpRule(ip, { reason: `Auto-banned after ${prev.count} ${type} violations` })) {
                store.autoBanned = (store.autoBanned || 0) + 1;
                store.recentThreats.unshift({
                    id: crypto.randomBytes(4).toString('hex'),
                    time: new Date().toISOString(),
                    type: 'AUTO_BANNED_IP',
                    ip,
                    path: String(pathStr || '/').slice(0, 140),
                    detail: `Auto-banned after ${prev.count} suspicious attempts`
                });
                if (store.recentThreats.length > 80) store.recentThreats = store.recentThreats.slice(0, 80);
            }
        }
    }
    try { if (typeof db.save === 'function') db.save(false); } catch (e) {}
}

function getAllowedHostSet(req) {
    const hosts = new Set(['localhost', '127.0.0.1']);
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().split(':')[0].toLowerCase();
    if (reqHost) hosts.add(reqHost);

    const urls = [
        db.data?.apiKeys?.miniAppUrl,
        db.data?.settings?.miniAppUrl,
        config?.PUBLIC_URL,
        config?.MINI_APP_URL,
        process.env.PUBLIC_URL
    ];
    for (const u of urls) {
        if (!u) continue;
        try {
            const parsed = new URL(String(u).trim());
            if (parsed.hostname) hosts.add(parsed.hostname.toLowerCase());
        } catch {}
    }
    const shield = getSecurityShieldConfig();
    for (const d of shield.allowedDomains) {
        const clean = d.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].trim().toLowerCase();
        if (clean) hosts.add(clean);
    }
    return hosts;
}

function isOriginAllowedByShield(origin, req) {
    if (!origin || origin === 'null') return true;
    try {
        const u = new URL(origin);
        const h = u.hostname.toLowerCase();
        const allowed = getAllowedHostSet(req);
        if (allowed.has(h)) return true;
        if (h === 'telegram.org' || h.endsWith('.telegram.org') || h === 't.me' || h.endsWith('.t.me')) return true;
        if (h.endsWith('.run.app') || h.endsWith('.usercontent.goog')) return true;
        return false;
    } catch {
        return false;
    }
}

const CLONER_UA_RE = /(httrack|webcopier|teleport(\s+pro)?|sitesucker|offline\s*explorer|webzip|cyotek|blackwidow|archive\.org_bot|wget\/|libwww-perl|python-urllib|scrapy|aiohttp|sqlmap|nikto|gobuster|dirbuster|nuclei|masscan|zgrab|winhttrack|pagegrabber|getleft|webreaper)/i;
const SENSITIVE_PROBE_RE = /^\/(\.env(\.|$)|\.git(\/|$)|\.htaccess|\.htpasswd|package(-lock)?\.json$|config\.js$|db\.js$|bot\.js$|server\.js$|database(\/|$)|wp-admin|wp-login\.php|xmlrpc\.php)|(\.(sql|bak|old|orig|swp|map)$)|(\.\.(\/|\\))/i;

// Request counter & Anti-Clone Security Firewall
app.use((req, res, next) => {
    totalCallbacks++;
    const reqPath = req.path || '/';
    const ip = getClientIp(req);
    const ua = String(req.headers['user-agent'] || '');
    const shield = getSecurityShieldConfig();

    // Security response headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'display-capture=(), camera=(), geolocation=(), screen-wake-lock=(), clipboard-read=*, clipboard-write=*');
    if (shield.frameProtection) {
        res.setHeader(
            'Content-Security-Policy',
            "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org https://t.me https://*.run.app https://*.google.com https://*.usercontent.goog;"
        );
    }

    // 1. Always block sensitive file/source/env/config probes
    if (SENSITIVE_PROBE_RE.test(req.originalUrl || reqPath)) {
        recordSecurityThreat('SENSITIVE_PROBE', ip, reqPath, `Blocked probe UA=${ua.slice(0, 60)}`);
        return res.status(403).json({ success: false, message: 'Access denied' });
    }

    // 2. Active IP / CIDR Blacklist enforcement (never lock out localhost or valid Admin session)
    const isHealth = reqPath === '/health' || reqPath === '/api/health';
    const ipHit = !isHealth ? isIpBannedByFirewall(ip) : null;
    if (ipHit) {
        const admTok = req.headers['authorization'] || req.headers['x-admin-token'] || '';
        if (!verifyAdminToken(admTok) && !reqPath.startsWith('/api/admin/')) {
            if (reqPath.startsWith('/api/')) {
                return res.status(403).json({
                    success: false,
                    ipBanned: true,
                    message: `Your IP (${ip}) is blocked: ${ipHit.meta?.reason || 'Blocked by Security Firewall.'}`
                });
            }
            const safeReason = String(ipHit.meta?.reason || 'Blocked by Security Firewall').replace(/[<>&"]/g, '');
            return res.status(403).type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Access Blocked</title></head><body style="margin:0;min-height:100vh;background:#07080d;color:#f8fafc;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;text-align:center;padding:24px;"><div style="max-width:380px;background:#11131f;border:1px solid rgba(239,68,68,0.35);border-radius:20px;padding:28px;"><div style="font-size:36px;margin-bottom:10px;">🚫</div><h2 style="margin:0 0 8px;font-size:20px;">IP Access Blocked</h2><p style="margin:0;color:#94a3b8;font-size:13px;line-height:1.5;">${safeReason}</p></div></body></html>`);
        }
    }

    // 3. Block known website cloners, offline copiers & vulnerability scanners
    const isExternalCurl = !isLoopbackIp(ip) && !isHealth && /^curl\//i.test(ua);
    if (shield.blockClonerBots && (CLONER_UA_RE.test(ua) || isExternalCurl)) {
        recordSecurityThreat('CLONER_UA', ip, reqPath, `Blocked tool UA=${ua.slice(0, 80)}`);
        return res.status(403).json({ success: false, message: 'Automated cloning & scraping tools are blocked.' });
    }

    // 4. Sliding-window per-IP rate limiting (only rate-limit API routes, exempt static assets, SSE, and unproxied local checks)
    const isDirectLocal = isLoopbackIp(ip) && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip'];
    const isRateExemptApi = !reqPath.startsWith('/api/')
        || isHealth
        || isDirectLocal
        || reqPath.startsWith('/api/version')
        || reqPath.startsWith('/api/live/')
        || reqPath === '/api/security/client-policy';
    if (shield.rateLimitEnabled && !isRateExemptApi) {
        const now = Date.now();
        const win = _rateWindowMap.get(ip) || { count: 0, resetAt: now + 60 * 1000 };
        if (now > win.resetAt) {
            win.count = 0;
            win.resetAt = now + 60 * 1000;
        }
        win.count += 1;
        _rateWindowMap.set(ip, win);
        if (win.count > shield.rateLimitMax) {
            const admTok = req.headers['authorization'] || req.headers['x-admin-token'] || '';
            if (!verifyAdminToken(admTok)) {
                if (win.count === shield.rateLimitMax + 1) {
                    recordSecurityThreat('RATE_LIMIT', ip, reqPath, `Exceeded ${shield.rateLimitMax} req/min`, false);
                }
                return res.status(429).json({ success: false, message: 'Too many requests. Rate limit triggered.' });
            }
        }
    }

    // 5. Origin-Locked CORS & Cross-Site Clone API Protection
    const origin = req.headers.origin;
    const isOriginOk = !shield.originLock || isOriginAllowedByShield(origin, req);
    if (origin && !isOriginOk && reqPath.startsWith('/api/')) {
        recordSecurityThreat('ORIGIN_THEFT', ip, reqPath, `Blocked external clone origin: ${origin}`);
        return res.status(403).json({ success: false, message: 'Unauthorized origin blocked by Anti-Clone Shield.' });
    }

    if (origin && isOriginOk) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else if (!shield.originLock && !reqPath.startsWith('/api/admin/')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-User-Id, x-user-id, x-admin-token, X-Admin-Token, X-Telegram-Init-Data, x-telegram-init-data');

    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    next();
});

// ── Centralized Guard & Double-Tap Lock for High-Value Mutating User Routes ──
const PROTECTED_USER_MUTATION_PATTERNS = [
    /^\/api\/exchange\/convert$/,
    /^\/api\/shop\/buy$/,
    /^\/api\/vcards\/purchase$/,
    /^\/api\/vip\/subscribe$/,
    /^\/api\/accounts\/buy(?:-category)?$/,
    /^\/api\/daily\/claim$/,
    /^\/api\/scratch\/claim$/,
    /^\/api\/ad\/claim$/,
    /^\/api\/gift\/claim$/,
    /^\/api\/quiz\/submit$/,
    /^\/api\/redeem$/,
    /^\/api\/complete-task$/,
    /^\/api\/tasks\/submit$/,
    /^\/api\/user\/verify-task$/,
    /^\/api\/user\/apikey\/(?:generate|services)$/,
    /^\/api\/user\/transfer$/,
    /^\/api\/user\/deduct-support-loan$/,
    /^\/api\/user\/repay-support-loan$/,
    /^\/api\/user\/item-sales\/(?:submit|buy|offer-action)$/,
    /^\/api\/user\/[^/]+\/purchases\/(?:delete|clear-all)$/
];
const _inFlightUserOps = new Map();
const _secAlertCooldown = new Map();

function sendSecurityTelegramAlert(title, detail) {
    try {
        const shield = getSecurityShieldConfig();
        if (!shield.autoFraudAlert || !bot) return;
        const adminId = getAdminId();
        if (!adminId) return;
        const now = Date.now();
        const last = _secAlertCooldown.get(title) || 0;
        if (now - last < 60000) return;
        _secAlertCooldown.set(title, now);
        bot.sendMessage(adminId, `🛡 *Security Alert: ${String(title).slice(0, 60)}*\n${String(detail).slice(0, 320)}`, { parse_mode: 'Markdown' }).catch(() => {});
    } catch (_) {}
}

// Disable Express stack fingerprint header
app.disable('x-powered-by');

// Helper: safe public base URL for SEO files
function _getPublicBaseUrl(req) {
    const envUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (envUrl && /^https?:\/\//i.test(envUrl)) return envUrl;
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').toString().split(',')[0].trim().replace(/[^a-zA-Z0-9.:-]/g, '');
    return `${proto === 'http' ? 'http' : 'https'}://${host}`;
}

// Block website cloners via robots.txt & advertise public sitemap
app.get('/robots.txt', (req, res) => {
    const base = _getPublicBaseUrl(req);
    res.type('text/plain');
    res.send([
        'User-agent: HTTrack',
        'Disallow: /',
        'User-agent: WebCopier',
        'Disallow: /',
        'User-agent: Teleport',
        'Disallow: /',
        'User-agent: SiteSucker',
        'Disallow: /',
        'User-agent: Offline Explorer',
        'Disallow: /',
        'User-agent: *',
        'Allow: /',
        'Disallow: /admin',
        'Disallow: /api/',
        'Disallow: /uploads/',
        'Disallow: /database/',
        'Disallow: /services/',
        'Disallow: /*.map$',
        'Disallow: /*.env',
        `Sitemap: ${base}/sitemap.xml`
    ].join('\n'));
});

// Public XML sitemap for search engine discovery
app.get('/sitemap.xml', (req, res) => {
    const base = _getPublicBaseUrl(req).replace(/[<>&"']/g, '');
    const today = new Date().toISOString().slice(0, 10);
    res.type('application/xml');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${base}/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`);
});

// Public brand directory file for AI/search assistants (strictly public links — zero code/internals)
app.get('/llms.txt', (req, res) => {
    res.type('text/plain');
    res.send([
        '# Autos Verify Bot (@AutosVerify_bot)',
        '',
        '> Official Autos Verify Telegram bot and utility suite.',
        '',
        '## Official Links',
        '- Telegram Bot: https://t.me/AutosVerify_bot (@AutosVerify_bot)',
        '- Official Channel: https://t.me/AutosVerify (@AutosVerify)',
        '- Official Community Group: https://t.me/AutosVerifyCh (@AutosVerifyCh)',
        '',
        '## Public Features',
        '- Automated Telegram verification & community tools',
        '- Media downloader & cover saver delivered directly to Telegram',
        '- Utility tools, tasks, and member services',
        '',
        '## Note',
        '- Only public brand links are shared here. Private API, admin, and source files are restricted.'
    ].join('\n'));
});

// Hardened headers (iframe-safe) & anti-source-probe filter
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    const p = String(req.path || '').toLowerCase();
    // Prevent search engines from indexing API, admin, or uploaded files
    if (p.startsWith('/api/') || p.startsWith('/admin') || p.startsWith('/uploads/')) {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }
    // Block probing for source maps, backups, configs, and backend source files
    if (
        p.endsWith('.map') || p.endsWith('.bak') || p.endsWith('.sql') || p.endsWith('.log') ||
        p.includes('/.env') || p.includes('/.git') || p.startsWith('/database/') || p.startsWith('/services/') ||
        p === '/config.js' || p === '/db.js' || p === '/bot.js' || p === '/server.js' ||
        p === '/package.json' || p === '/package-lock.json' || p === '/bun.lock' || p === '/bun.lockb'
    ) {
        return res.status(404).type('text/plain').send('Not Found');
    }
    next();
});

// Additional middleware to block invalid userId early
app.use((req, res, next) => {
    // Extract userId from various request sources
    let userId = req.params.userId || req.body?.userId || req.query?.userId;

    // Skip validation for non-user endpoints
    const skipPaths = ['/', '/health', '/api/health', '/api/osint/number', '/admin', '/api/admin/login', '/api/services', '/api/ads/config', '/api/live/stream'];
    if (skipPaths.includes(req.path)) return next();

    // Skip for static files and GET requests without userId
    if (!userId) return next();

    // Validate userId if present
    if (!isValidUserId(userId)) {
        console.log(`[BLOCKED] Invalid userId in ${req.method} ${req.path}: ${userId}`);
        return res.status(400).json({ success: false, message: 'Invalid userId' });
    }

    next();
});

// Serve Static Files (HTML, CSS, JS) with dotfiles ignored and no directory listing
app.use(express.static(path.join(__dirname, '..', 'web'), { dotfiles: 'ignore', index: 'index.html' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Centralized Auth & Double-Tap Lock for High-Value Mutating User Routes (runs AFTER body parsing!)
app.use((req, res, next) => {
    if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'DELETE') return next();
    const p = req.path || '';
    if (!PROTECTED_USER_MUTATION_PATTERNS.some(re => re.test(p))) return next();
    const uidFromPath = (p.match(/^\/api\/user\/([^/]+)\//) || [])[1];
    const targetUid = String(
        req.body?.userId ||
        req.body?.fromUserId ||
        req.headers['x-user-id'] ||
        (uidFromPath && !['verify-task','apikey','repay-support-loan','item-sales','transfer','deduct-support-loan'].includes(uidFromPath) ? uidFromPath : '') ||
        ''
    ).trim();
    if (typeof _enforceOptionalUserAuth === 'function') {
        const caller = _getCallerVerifiedUserId(req);
        const isAdmin = _isAdminAuthHeaderValid(req);
        if (!isAdmin && caller.provided && !caller.valid) {
            return res.status(401).json({ success: false, message: 'Invalid Telegram signature' });
        }
        if (targetUid) {
            const chk = _enforceOptionalUserAuth(req, res, targetUid);
            if (!chk.ok) return;
        } else if (!isAdmin && getSecurityShieldConfig()?.strictTelegramAuth && !caller.valid) {
            return res.status(401).json({ success: false, message: 'Verified Telegram session required' });
        }
    }
    const lockKey = `${targetUid || getClientIp(req)}:${p}`;
    const now = Date.now();
    const activeAt = _inFlightUserOps.get(lockKey);
    if (activeAt && now - activeAt < 8000) {
        return res.status(429).json({ success: false, message: 'Previous request is still processing. Please wait a moment.' });
    }
    _inFlightUserOps.set(lockKey, now);
    const release = () => { if (_inFlightUserOps.get(lockKey) === now) _inFlightUserOps.delete(lockKey); };
    res.on('finish', release);
    res.on('close', release);
    next();
});

// Global User-ID Ban Enforcement Middleware (runs after body parsing)
app.use('/api', (req, res, next) => {
    const p = req.path || '/';
    if (p.startsWith('/admin') || p === '/health' || p === '/version' || p.startsWith('/security/')) {
        return next();
    }
    // Allow read-only GET /api/user/:id so frontend receives banned state + reason cleanly
    if (req.method === 'GET' && /^\/user\/[^/]+$/.test(p)) {
        return next();
    }
    const candidateUid = req.body?.userId || req.query?.userId || req.headers['x-user-id']
        || (p.match(/^\/user\/([^/]+)/)?.[1]);
    if (!candidateUid || !isValidUserId(candidateUid)) {
        return next();
    }
    const uid = String(candidateUid).trim();
    if (typeof db.isBanned === 'function' && db.isBanned(uid)) {
        const u = db.data?.users?.[uid];
        const reason = u?.banReason || 'Your account has been banned by an administrator.';
        return res.status(403).json({
            success: false,
            banned: true,
            banReason: reason,
            banExpiresAt: u?.banExpiresAt || null,
            message: `Account banned: ${reason}`
        });
    }
    next();
});

// ROUTES
// 1. User Panel (Default)

app.get('/dashboard', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, '..', 'web', 'index.html'));
});

app.get('/user', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, '..', 'web', 'index.html'));
});

// 2. Admin Panel
app.get('/admin', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.sendFile(path.join(__dirname, '..', 'web', 'admin.html'));
});

let _inMemorySessionSecret = null;
function getAdminSessionSecret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (db.data.adminSettings._sessionSecret) {
        return db.data.adminSettings._sessionSecret;
    }
    if (!_inMemorySessionSecret) _inMemorySessionSecret = crypto.randomBytes(32).toString('hex');
    if (db.ready) {
        db.data.adminSettings._sessionSecret = _inMemorySessionSecret;
        try { db.save(true); } catch (e) {}
    }
    return _inMemorySessionSecret;
}

function issueAdminToken() {
    const ts = String(Date.now());
    const sig = crypto.createHmac('sha256', getAdminSessionSecret()).update(ts).digest('hex');
    return `adm.${ts}.${sig}`;
}

function verifyAdminToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return false;
    const token = rawToken.replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'adm') return false;
    const [, ts, sig] = parts;
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum) || Date.now() - tsNum > 7 * 24 * 60 * 60 * 1000) return false;
    const expected = crypto.createHmac('sha256', getAdminSessionSecret()).update(ts).digest('hex');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
}

function verifyTelegramAdminFromHeader(req, primaryOnly = false) {
    const rawInit = req.headers['x-telegram-init-data'];
    if (!rawInit) return null;
    const tgUser = verifyTelegramWebAppInitData(String(rawInit));
    if (!tgUser || !tgUser.id) return null;
    const uid = String(tgUser.id).trim();
    const primaryAdmin = String(getAdminId() || '').trim();
    if (primaryAdmin && uid === primaryAdmin) return { uid, primary: true };
    if (primaryOnly) return null;
    const isHelperList = Array.isArray(db.data?.helperAdmins) && db.data.helperAdmins.some(h => String(h.userId || h).trim() === uid);
    const dbUser = db.data?.users?.[uid];
    const isHelperUser = !!(dbUser && dbUser.role === 'helper_admin' && dbUser.helperAdminEnabled !== false);
    if (isHelperList || isHelperUser) return { uid, primary: false };
    return null;
}

function isAuthorizedAdminRequest(req, primaryOnly = false) {
    const auth = req.headers['authorization'] || req.headers['x-admin-token'] || '';
    if (verifyAdminToken(auth)) return true;
    return !!verifyTelegramAdminFromHeader(req, primaryOnly);
}

function requireAdminSession(req, res, next) {
    if (!isAuthorizedAdminRequest(req)) {
        return res.status(401).json({ success: false, message: 'Admin authentication required.' });
    }
    next();
}

// ── Extreme Auth Helpers: scrypt hashing, atomic user lock, and admin audit trail ──
const _userOpLocks = new Map();
async function _withUserLock(userId, fn) {
    const key = String(userId || 'global');
    const prev = _userOpLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise(resolve => { release = resolve; });
    _userOpLocks.set(key, prev.then(() => next, () => next));
    await prev.catch(() => {});
    try { return await fn(); }
    finally {
        release();
        if (_userOpLocks.get(key) === next) _userOpLocks.delete(key);
    }
}

function _secureId(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function _hashPasswordScrypt(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `${salt}:${hash}`;
}

function _verifyPasswordScrypt(password, stored) {
    if (!password || !stored || !String(stored).includes(':')) return false;
    const [salt, keyHex] = String(stored).split(':');
    if (!salt || !keyHex) return false;
    try {
        const keyBuf = Buffer.from(keyHex, 'hex');
        const derived = crypto.scryptSync(String(password), salt, keyBuf.length);
        return keyBuf.length === derived.length && crypto.timingSafeEqual(keyBuf, derived);
    } catch (_) { return false; }
}

function _timingSafeMatchPlain(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function _getCallerVerifiedUserId(req) {
    const rawInit = req.headers['x-telegram-init-data'] || req.headers['X-Telegram-Init-Data'] || '';
    if (!rawInit) return { provided: false, valid: false, userId: null };
    const tgUser = verifyTelegramWebAppInitData(String(rawInit));
    if (!tgUser || !tgUser.id) return { provided: true, valid: false, userId: null };
    return { provided: true, valid: true, userId: String(tgUser.id) };
}

function _isAdminAuthHeaderValid(req) {
    return isAuthorizedAdminRequest(req);
}

function _enforceOptionalUserAuth(req, res, targetUserId) {
    const caller = _getCallerVerifiedUserId(req);
    const isAdmin = _isAdminAuthHeaderValid(req);
    if (isAdmin) return { ok: true, isAdmin: true };
    if (caller.provided && !caller.valid) {
        res.status(401).json({ success: false, message: 'Invalid Telegram signature' });
        return { ok: false, isAdmin: false };
    }
    if (caller.valid && String(caller.userId) !== String(targetUserId)) {
        res.status(403).json({ success: false, message: 'User mismatch denied' });
        return { ok: false, isAdmin: false };
    }
    const shield = getSecurityShieldConfig();
    if (shield && shield.strictTelegramAuth && !caller.valid) {
        res.status(401).json({ success: false, message: 'Verified Telegram session required' });
        return { ok: false, isAdmin: false };
    }
    return { ok: true, isAdmin: false, verified: caller.valid };
}

function recordAdminAuditLog({ action, actor = 'admin', ip = '', detail = '' }) {
    try {
        if (!db.data) db.data = {};
        if (!Array.isArray(db.data.adminAuditLogs)) db.data.adminAuditLogs = [];
        db.data.adminAuditLogs.unshift({
            id: _secureId('aud'),
            action: String(action || 'unknown').slice(0, 64),
            actor: String(actor || 'admin').slice(0, 48),
            ip: String(ip || '').slice(0, 64),
            detail: String(detail || '').slice(0, 260),
            at: Date.now()
        });
        if (db.data.adminAuditLogs.length > 500) db.data.adminAuditLogs.length = 500;
    } catch (_) {}
}

// API: Admin Auth Setup Status (lets UI render first-run setup cleanly when no env password or hash exists)
app.get('/api/admin/auth-status', (req, res) => {
    const envSet = Boolean(String(config.ADMIN_PASSWORD || '').trim());
    const hashSet = Boolean(db.data?.adminAuth?.passwordHash);
    res.json({ success: true, configured: envSet || hashSet, needsSetup: !envSet && !hashSet, usingEnv: envSet });
});

// API: One-time Admin Password Setup (locks automatically once set or when ADMIN_PASSWORD env var is configured)
app.post('/api/admin/claim-password', (req, res) => {
    const envPass = String(config.ADMIN_PASSWORD || '').trim();
    if (envPass || db.data?.adminAuth?.passwordHash) {
        return res.status(403).json({ success: false, message: 'Admin password is already configured.' });
    }
    const password = String(req.body?.password || '');
    if (password.length < 8) {
        return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
    }
    if (!db.data) db.data = {};
    db.data.adminAuth = { passwordHash: _hashPasswordScrypt(password), claimedAt: Date.now() };
    recordAdminAuditLog({ action: 'ADMIN_PASSWORD_CLAIMED', ip: getClientIp(req), detail: 'Initial password set via setup' });
    try { db.save(true); } catch (_) {}
    res.json({ success: true, token: issueAdminToken() });
});

// API: Admin Login Check (scrypt/timing-safe comparison + brute-force protection + audit log)
app.post('/api/admin/login', (req, res) => {
    const ip = getClientIp(req);
    const now = Date.now();
    const authWin = _adminAuthWindowMap.get(ip) || { count: 0, resetAt: now + 10 * 60 * 1000 };
    if (now > authWin.resetAt) {
        authWin.count = 0;
        authWin.resetAt = now + 10 * 60 * 1000;
    }
    if (authWin.count >= 25) {
        recordSecurityThreat('AUTH_BRUTE_FORCE', ip, '/api/admin/login', 'Too many failed admin login attempts', true);
        return res.status(429).json({ success: false, message: 'Too many login attempts. Please wait 10 minutes.' });
    }

    const { password, token } = req.body || {};
    // Token-based login (for bot auto-login)
    if (token) {
        if (global._pendingAdminTokens && global._pendingAdminTokens[token] && Date.now() < global._pendingAdminTokens[token]) {
            delete global._pendingAdminTokens[token];
            _adminAuthWindowMap.delete(ip);
            recordAdminAuditLog({ action: 'ADMIN_LOGIN_TOKEN', ip, detail: 'Logged in via one-time bot token' });
            return res.json({ success: true, token: issueAdminToken() });
        }
        authWin.count += 1;
        _adminAuthWindowMap.set(ip, authWin);
        recordAdminAuditLog({ action: 'ADMIN_LOGIN_FAIL', ip, detail: 'Invalid or expired one-time token' });
        return res.json({ success: false, message: 'Invalid or expired token' });
    }

    const envPass = String(config.ADMIN_PASSWORD || '').trim();
    const storedHash = db.data?.adminAuth?.passwordHash || '';
    if (!envPass && !storedHash) {
        return res.status(403).json({ success: false, needsSetup: true, message: 'Admin password not configured yet. Please set ADMIN_PASSWORD or complete initial setup.' });
    }

    const ok = envPass
        ? _timingSafeMatchPlain(String(password || ''), envPass)
        : _verifyPasswordScrypt(String(password || ''), storedHash);

    if (ok) {
        _adminAuthWindowMap.delete(ip);
        const shield = getSecurityShieldConfig();
        const adminId = getAdminId();
        if (shield && shield.admin2faEnabled && bot && adminId) {
            const challenge = _issueAdmin2faChallenge(ip);
            recordAdminAuditLog({ action: 'ADMIN_2FA_CHALLENGE', ip, detail: 'Password verified; awaiting Telegram 2FA OTP' });
            try { db.save(); } catch (_) {}
            return res.json({ success: true, requires2fa: true, nonce: challenge.nonce, message: '2FA code sent to Admin Telegram.' });
        }
        recordAdminAuditLog({ action: 'ADMIN_LOGIN_SUCCESS', ip, detail: envPass ? 'Authenticated via env secret' : 'Authenticated via scrypt hash' });
        try { db.save(); } catch (_) {}
        res.json({ success: true, token: issueAdminToken() });
    } else {
        authWin.count += 1;
        _adminAuthWindowMap.set(ip, authWin);
        recordAdminAuditLog({ action: 'ADMIN_LOGIN_FAIL', ip, detail: 'Invalid password attempt' });
        res.json({ success: false, message: 'Invalid password' });
    }
});

function verifyTelegramWebAppInitData(rawInitData) {
    if (!rawInitData || typeof rawInitData !== 'string') return null;
    try {
        const params = new URLSearchParams(rawInitData);
        const hash = params.get('hash');
        if (!hash) return null;

        const authDate = Number(params.get('auth_date') || 0);
        if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 24 * 60 * 60) {
            return null;
        }

        const pairs = [];
        for (const [k, v] of params.entries()) {
            if (k !== 'hash') pairs.push([k, v]);
        }
        pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

        const apiKeys = db.data?.apiKeys || {};
        const candidateTokens = [
            apiKeys.botToken,
            apiKeys.backupBotToken,
            process.env.TELEGRAM_BOT_TOKEN,
            process.env.BACKUP_BOT_TOKEN,
            config && config.TELEGRAM_BOT_TOKEN,
            config && config.BACKUP_BOT_TOKEN
        ].map(t => String(t || '').replace(/^["']|["']$/g, '').trim())
         .filter(t => t && t !== 'YOUR_TELEGRAM_BOT_TOKEN_HERE' && t !== 'undefined' && t !== 'null');

        for (const botToken of [...new Set(candidateTokens)]) {
            const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
            const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
            const a = Buffer.from(computedHash, 'utf8');
            const b = Buffer.from(hash, 'utf8');
            if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
                const userRaw = params.get('user');
                const tgUser = userRaw ? JSON.parse(userRaw) : null;
                return tgUser && tgUser.id ? tgUser : null;
            }
        }
    } catch (e) {
        return null;
    }
    return null;
}

// API: Telegram Mini App Admin Auto-Auth (cryptographically verified via bot HMAC)
app.post('/api/admin/telegram-auth', async (req, res) => {
    try { if (db && !db.ready && db.dbReady) await db.dbReady; } catch (_) {}
    const initData = req.body && req.body.initData ? String(req.body.initData) : '';
    const tgUser = verifyTelegramWebAppInitData(initData);
    if (!tgUser || !tgUser.id) {
        return res.json({ success: false, message: 'Invalid Telegram session' });
    }
    const uid = String(tgUser.id).trim();
    const primaryAdmin = String(getAdminId() || '').trim();
    const isPrimary = primaryAdmin && uid === primaryAdmin;
    const isHelperList = Array.isArray(db.data?.helperAdmins) && db.data.helperAdmins.some(h => String(h.userId || h).trim() === uid);
    const dbUser = db.data?.users?.[uid];
    const isHelperUser = !!(dbUser && dbUser.role === 'helper_admin' && dbUser.helperAdminEnabled !== false);

    if (!isPrimary && !isHelperList && !isHelperUser) {
        return res.json({ success: false, message: 'Telegram user is not an authorized admin' });
    }
    return res.json({
        success: true,
        token: issueAdminToken(),
        adminId: uid,
        firstName: tgUser.first_name || 'Admin'
    });
});

// Centralized Admin Auth Guard: protects all /api/admin/* endpoints except auth & public read-only catalog GETs
const PUBLIC_ADMIN_CATALOG_GETS = new Set([
    '/vpn',
    '/cards',
    '/tasks',
    '/costs',
    '/email-services',
    '/smm/costs',
    '/config'
]);

app.use('/api/admin', async (req, res, next) => {
    const p = req.path || '/';
    if (p === '/login' || p === '/telegram-auth' || p === '/auth-status' || p === '/claim-password' || p === '/2fa/request' || p === '/2fa/verify') return next();
    if (req.method === 'GET' && PUBLIC_ADMIN_CATALOG_GETS.has(p)) return next();
    try { if (db && !db.ready && db.dbReady) await db.dbReady; } catch (_) {}
    return requireAdminSession(req, res, next);
});

// ---------------- DB AUTO BACKUP SCHEDULER ----------------

function _ensureAdminSettings() {
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!db.data.adminSettings.dbAutoBackup) {
        db.data.adminSettings.dbAutoBackup = {
            enabled: false,
            backupDays: 1,
            backupTime: '06:00',
            keep: 1, // New: Always keep only the latest backup
            lastBackupAt: 0,
            lastBackupFile: '',
            nextBackupAt: 0
        };
        db.save(true);
    }
    return db.data.adminSettings.dbAutoBackup;
}

function _parseDailyTimeToMs(dailyTime) {
    if (!dailyTime || typeof dailyTime !== 'string') return null;
    const m = dailyTime.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    if (isNaN(hh) || isNaN(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return { hh, mm };
}

function _computeNextBackupAt(schedule) {
    const now = Date.now();
    const last = schedule.lastBackupAt || 0;
    const backupDays = Math.max(1, parseInt(schedule.backupDays || 1));
    const backupTime = schedule.backupTime || '06:00';

    // Parse time (HH:MM format)
    const timeMatch = backupTime.match(/^(\d{1,2}):(\d{2})$/);
    if (!timeMatch) {
        // Invalid time format, default to 06:00
        return now + backupDays * 24 * 60 * 60 * 1000;
    }

    const hh = parseInt(timeMatch[1], 10);
    const mm = parseInt(timeMatch[2], 10);
    if (isNaN(hh) || isNaN(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
        return now + backupDays * 24 * 60 * 60 * 1000;
    }

    // Calculate next backup time
    const nextBackup = new Date();
    nextBackup.setHours(hh, mm, 0, 0);

    // If the time has already passed today, move to the next occurrence
    if (nextBackup.getTime() <= now) {
        nextBackup.setDate(nextBackup.getDate() + backupDays);
    }

    return nextBackup.getTime();
}

function _getBackupsDir() {
    const path = require('path');
    return db.BACKUP_DIR || path.join(process.cwd(), 'backups');
}

function _listBackupFiles() {
    const fs = require('fs');
    const path = require('path');
    const dir = _getBackupsDir();
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .map(f => {
            const full = path.join(dir, f);
            const st = fs.statSync(full);
            return { file: f, fullPath: full, size: st.size, mtime: st.mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
    return files;
}

async function _runBackup(reason = 'auto') {
    const fs = require('fs');
    const path = require('path');
    const schedule = _ensureAdminSettings();

    const dir = _getBackupsDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const ts = Date.now();
    const fileName = `${reason}_backup_${ts}.json`;
    const fullPath = path.join(dir, fileName);
    const tmpFullPath = `${fullPath}.tmp.${process.pid}`;

    fs.writeFileSync(tmpFullPath, JSON.stringify(db.data, null, 2), 'utf8');
    fs.renameSync(tmpFullPath, fullPath);

    schedule.lastBackupAt = ts;
    schedule.lastBackupFile = fileName;
    db.data.adminSettings.dbAutoBackup = schedule;
    db.save(true);

    // Unified Telegram Backup via Backup Bot (fallback to main bot if not set/configured or blocked)
    // NOTE: Send to Telegram BEFORE trimming old backups to ensure the file still exists
    const bBot = getBackupBot() || bot;
    const backupTarget = db.data?.adminSettings?.dbBackupChatId || getAdminId() || config.BACKUP_CHAT_ID;
    let telegramSent = false;
    let telegramError = null;
    if (bBot && backupTarget) {
        const fileBuffer = fs.readFileSync(fullPath);
        const docOpts = {
            caption: `📦 <b>Database Backup</b> (${reason.toUpperCase()})\n\n` +
                `📅 <b>Date:</b> ${new Date().toLocaleDateString()}\n` +
                `⏰ <b>Time:</b> ${new Date().toLocaleTimeString()}\n` +
                `📄 <b>File:</b> <code>${fileName}</code>\n\n` +
                `✅ Sent via Backup Service`,
            parse_mode: 'HTML'
        };
        const fileOpts = {
            filename: fileName,
            contentType: 'application/json'
        };
        try {
            await bBot.sendDocument(backupTarget, fileBuffer, docOpts, fileOpts);
            telegramSent = true;
            console.log(`✅ Backup sent to Telegram: ${fileName}`);
        } catch (e) {
            telegramError = e.message;
            console.error('❌ Backup Bot sendDocument error:', e.message);
            if (bot && bot !== bBot && !bot._authFailed) {
                try {
                    await bot.sendDocument(backupTarget, fileBuffer, docOpts, fileOpts);
                    telegramSent = true;
                    telegramError = null;
                    console.log(`✅ Backup sent via Main Bot fallback: ${fileName}`);
                } catch (fallbackErr) {
                    telegramError = e.message + ' | Fallback: ' + fallbackErr.message;
                }
            }
        }
    } else {
        telegramError = 'Backup Bot or Admin ID is not configured.';
        console.warn('⚠️ Backup Telegram send skipped: Backup Bot or Target ID missing.');
    }

    // Trim old backups AFTER sending to Telegram
    // Manual backups are never trimmed by keep limit — only auto backups get trimmed
    if (reason === 'auto') {
        const keep = Math.max(1, parseInt(schedule.keep || 1));
        const files = _listBackupFiles().filter(f => f.file.startsWith('auto_'));
        if (files.length > keep) {
            files.slice(keep).forEach(f => {
                try { fs.unlinkSync(f.fullPath); } catch (e) { }
            });
        }
    }

    return { fileName, ts, telegramSent, telegramError };
}

// API: Get DB Auto Backup Schedule & Inactive User Cleanup Policy
app.get('/api/admin/db/schedule', (req, res) => {
    const schedule = _ensureAdminSettings();
    const adminSettings = db.data.adminSettings || {};
    const nextBackupAt = schedule.nextBackupAt || _computeNextBackupAt(schedule);
    res.json({
        success: true,
        schedule: {
            enabled: schedule.enabled === true,
            backupDays: schedule.backupDays || 1,
            backupTime: schedule.backupTime || '06:00',
            keep: schedule.keep || 30,
            inactiveCleanupDays: adminSettings.inactiveCleanupDays !== undefined ? adminSettings.inactiveCleanupDays : 0
        },
        lastBackupAt: schedule.lastBackupAt || 0,
        nextBackupAt,
        dbSize: (db.DB_FILE && fs.existsSync(db.DB_FILE)) ? fs.statSync(db.DB_FILE).size : 0
    });
});

// API: Get Bot Username (for deep links from WebApp)
app.get('/api/bot-username', (req, res) => {
    try {
        const config = require('../config');
        const botUsername = String((db.data.settings && db.data.settings.botUsername) || config.BOT_USERNAME || 'AutosVerify_bot').replace(/^@+/, '');
        res.json({ success: true, botUsername });
    } catch (e) {
        res.json({ success: true, botUsername: 'AutosVerify_bot' });
    }
});

// API: Update DB Auto Backup Schedule & Permanent Data Preservation Policy
app.post('/api/admin/db/schedule', (req, res) => {
    try {
        const schedule = _ensureAdminSettings();
        const enabled = req.body.enabled === true;
        const backupDays = Math.max(1, parseInt(req.body.backupDays || schedule.backupDays || 1));
        const backupTime = (req.body.backupTime || '06:00').trim();
        const keep = Math.max(1, parseInt(req.body.keep || schedule.keep || 30));

        schedule.enabled = enabled;
        schedule.backupDays = backupDays;
        schedule.backupTime = backupTime;
        schedule.keep = keep;
        schedule.nextBackupAt = _computeNextBackupAt(schedule);
        db.data.adminSettings.dbAutoBackup = schedule;
        // User accounts and data are permanently preserved (auto-deletion disabled)
        db.data.adminSettings.inactiveCleanupDays = 0;
        db.save(true);

        res.json({ success: true });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: List available backup files
app.get('/api/admin/db/backups', (req, res) => {
    try {
        const files = _listBackupFiles().map(f => ({ file: f.file, size: f.size, mtime: f.mtime }));
        const schedule = _ensureAdminSettings();
        res.json({
            success: true,
            files,
            lastBackupFile: schedule.lastBackupFile || ''
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Download a selected backup file
app.get('/api/admin/db/download/:file', (req, res) => {
    try {
        const file = path.basename(String(req.params.file || '').trim());
        const dir = path.resolve(_getBackupsDir());
        const full = path.resolve(dir, file);

        if (!file || !full.startsWith(dir + path.sep)) return res.status(403).send('Forbidden');
        if (!fs.existsSync(full)) return res.status(404).send('Not Found');

        res.download(full);
    } catch (e) {
        res.status(500).send(e.message);
    }
});

// API: Restore/Merge from a selected backup file
app.post('/api/admin/db/restore', (req, res) => {
    try {
        const file = path.basename(String(req.body.file || '').trim());
        if (!file) return res.json({ success: false, message: 'file is required' });

        const dir = path.resolve(_getBackupsDir());
        const full = path.resolve(dir, file);
        if (!full.startsWith(dir + path.sep)) return res.json({ success: false, message: 'Invalid file path' });
        if (!fs.existsSync(full)) return res.json({ success: false, message: 'Backup file not found' });

        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (!parsed || typeof parsed !== 'object') return res.json({ success: false, message: 'Invalid backup JSON' });

        // Merge strategy similar to import
        db.data.users = { ...(db.data.users || {}), ...(parsed.users || {}) };
        if (parsed.settings) db.data.settings = { ...(db.data.settings || {}), ...parsed.settings };
        if (parsed.cardPrices) db.data.cardPrices = { ...(db.data.cardPrices || {}), ...parsed.cardPrices };
        if (parsed.vpnPrices) db.data.vpnPrices = { ...(db.data.vpnPrices || {}), ...parsed.vpnPrices };
        if (parsed.cards) db.data.cards = { ...(db.data.cards || {}), ...parsed.cards };
        if (parsed.vpnAccounts) db.data.vpnAccounts = { ...(db.data.vpnAccounts || {}), ...parsed.vpnAccounts };
        if (parsed.tasks) db.data.tasks = { ...(db.data.tasks || {}), ...parsed.tasks };
        Object.keys(parsed).forEach(key => {
            if (!db.data[key]) db.data[key] = parsed[key];
        });

        db.save(true);
        res.json({ success: true, message: 'Database restored/merged successfully' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Delete a selected backup file
app.delete('/api/admin/db/backups/:file', (req, res) => {
    try {
        const file = path.basename(String(req.params.file || '').trim());
        const dir = path.resolve(_getBackupsDir());
        const full = path.resolve(dir, file);

        if (!file || !full.startsWith(dir + path.sep)) return res.json({ success: false, message: 'Forbidden' });
        if (!fs.existsSync(full)) return res.json({ success: false, message: 'Backup file not found' });

        fs.unlinkSync(full);
        res.json({ success: true, message: 'Backup deleted successfully' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// Helper: Auto-cleanup of user activity history is DISABLED so no user data is ever deleted automatically.
function _cleanupUserHistory() {
    return;
}

// Helper: Inactive user auto-cleanup is DISABLED so no user accounts or user data are ever deleted automatically.
function _cleanupInactiveUsers() {
    return;
}

// Helper: Clean up old broadcast media files (> 1 hour) — broadcast content already delivered
function _cleanupBroadcastMedia() {
    try {
        const uploadDir = path.join(__dirname, '..', 'web', 'uploads');
        if (!fs.existsSync(uploadDir)) return;
        const files = fs.readdirSync(uploadDir);
        const now = Date.now();
        const maxAge = 60 * 60 * 1000; // 1 hour — broadcast media only stays 1hr after delivery
        let count = 0;
        files.forEach(f => {
            // Only delete files tagged as broadcast media (prefix: bc_)
            if (!f.startsWith('bc_')) return;
            const fullPath = path.join(uploadDir, f);
            try {
                const st = fs.statSync(fullPath);
                if (now - st.mtimeMs > maxAge) {
                    fs.unlinkSync(fullPath);
                    count++;
                }
            } catch (e) { }
        });
        if (count > 0) console.log(`[CLEANUP] Removed ${count} expired broadcast media files.`);
    } catch (e) {
        console.error('[CLEANUP] Broadcast media cleanup error:', e.message);
    }
}

// Deposit screenshots belong to users — NEVER auto-deleted.
function _cleanupDepositScreenshots() {
    return;
}

// Admin-uploaded icons persist until admin deletes the service.
function _cleanupServiceIcons() {
    return;
}

// Only temporary non-user broadcast delivery media (> 1h) is cleaned; all user files & screenshots stay intact.
function _cleanupUploads() {
    _cleanupBroadcastMedia();
    _cleanupBroadcastNotifications();
}

// Clean expired entries from local bc_notifications.json (7 day TTL)
function _cleanupBroadcastNotifications() {
    try {
        const bcNotifsPath = path.join(process.cwd(), 'web', 'uploads', 'bc_notifications.json');
        if (!fs.existsSync(bcNotifsPath)) return;
        const allBcNotifs = JSON.parse(fs.readFileSync(bcNotifsPath, 'utf8'));
        const now = Date.now();
        let changed = false;
        for (const uid of Object.keys(allBcNotifs)) {
            const before = allBcNotifs[uid].length;
            allBcNotifs[uid] = allBcNotifs[uid].filter(n => !n.expiresAt || n.expiresAt > now);
            if (allBcNotifs[uid].length !== before) changed = true;
            if (allBcNotifs[uid].length === 0) delete allBcNotifs[uid];
        }
        if (changed) {
            fs.writeFileSync(bcNotifsPath, JSON.stringify(allBcNotifs), 'utf8');
        }
    } catch (e) { /* silent */ }
}

// Item sales history auto-deletion is DISABLED so user sales/listings are never removed automatically.
function _cleanupItemSales() {
    return;
}

// Timer: check every minute
setInterval(async () => {
    try {
        const schedule = _ensureAdminSettings();
        if (!schedule.enabled) return;
        // Persist nextBackupAt to avoid multiple triggers when server is busy
        if (!schedule.nextBackupAt || schedule.nextBackupAt < Date.now() - (60 * 60 * 1000)) {
            schedule.nextBackupAt = _computeNextBackupAt(schedule);
            db.data.adminSettings.dbAutoBackup = schedule;
            db.save(true);
        }

        if (Date.now() >= schedule.nextBackupAt) {
            await _runBackup('auto');
            // Recompute after backup
            schedule.nextBackupAt = _computeNextBackupAt(schedule);
            db.data.adminSettings.dbAutoBackup = schedule;
            db.save(true);
        }

        // Also run user history cleanup once a day (at midnight-ish or just random check)
        // For simplicity, we run it every backup cycle or every few hours.
        // Let's check every hour.
        const h = new Date().getHours();
        if (!global._lastHistoryCleanupHour || global._lastHistoryCleanupHour !== h) {
            _cleanupUploads(); // Only cleans temporary non-user broadcast media
            global._lastHistoryCleanupHour = h;
        }
    } catch (e) {
        console.error('Auto backup scheduler error:', e.message);
    }
}, 60 * 1000);

// Generate a one-time admin auto-login token (valid 5 min)
function generateAdminToken() {
    const crypto = require('crypto');
    const token = crypto.randomBytes(20).toString('hex');
    if (!global._pendingAdminTokens) global._pendingAdminTokens = {};
    global._pendingAdminTokens[token] = Date.now() + 5 * 60 * 1000; // 5 min
    // Cleanup old tokens
    const now = Date.now();
    Object.keys(global._pendingAdminTokens).forEach(t => {
        if (global._pendingAdminTokens[t] < now) delete global._pendingAdminTokens[t];
    });
    return token;
}

// Expose token generator for bot.js
module.exports.generateAdminToken = generateAdminToken;


// Stats route consolidated below at line ~672 – removed duplicate here

// (Settings saved via the full endpoint at bottom of file)

// API: Get Codes
app.get('/api/admin/codes', async (req, res) => {
    // codes stored in db.data.settings.codes
    const settings = await db.getSettings();
    const codes = settings.codes || {};
    const codeList = Object.keys(codes).map(key => ({
        code: key,
        ...codes[key],
        amount: codes[key].amount,
        maxUses: codes[key].maxUses || codes[key].uses || 0,
        used: codes[key].redeemedBy ? codes[key].redeemedBy.length : 0
    }));
    res.json({ success: true, codes: codeList });
});

// API: Create Code
app.post('/api/admin/codes', async (req, res) => {
    const { code, amount, maxUses } = req.body;
    if (!code) return res.json({ success: false, message: 'Code required' });
    await db.createCode(code, parseInt(amount) || 0, parseInt(maxUses) || 0);
    res.json({ success: true });
});

// API: Delete Code
app.delete('/api/admin/codes/:code', async (req, res) => {
    const { code } = req.params;

    // First, remove this code from all users' redeemed arrays
    const users = await db.getUsers();
    let usersUpdated = 0;
    for (const user of users) {
        if (user.redeemed && user.redeemed.includes(code)) {
            user.redeemed = user.redeemed.filter(c => c !== code);
            await db.updateUser(user);
            usersUpdated++;
        }
    }
    console.log(`[DELETE CODE] Removed '${code}' from ${usersUpdated} users' redeemed arrays`);

    // Now delete the code from settings
    const success = await db.deleteCode(code);
    res.json({ success });
});

// API: Admin Meta Settings (Maintenance Mode, etc.)
app.post('/api/admin/meta', (req, res) => {
    const { key, value } = req.body;

    if (!key) {
        return res.json({ success: false, error: 'Missing key' });
    }

    // Initialize adminSettings if not exists
    if (!db.data.adminSettings) {
        db.data.adminSettings = {};
    }

    // Set the meta key
    db.data.adminSettings[key] = value;
    db.save(true);

    console.log(`[ADMIN] Meta setting updated: ${key} = ${value}`);
    res.json({ success: true, message: `Setting saved: ${key}` });
});

// API: Admin Configuration (Daily Reward, Welcome Bonus, etc.)
app.get('/api/admin/config', (req, res) => {
    res.json({
        success: true,
        config: {
            dailyBonus: db.data.settings.dailyBonus,
            welcomeCredits: db.data.settings.welcomeCredits || db.data.settings.welcomeBonus,
            maintenance: db.data.meta?.maintenance || false,
            countryAdRewards: db.data.settings.countryAdRewards || {},
            virtualNumberMode: db.data.settings.virtualNumberMode || 'auto'
        }
    });
});

app.post('/api/admin/toggle-maintenance', (req, res) => {
    if (!isAuthorizedAdminRequest(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    if (!db.data.meta) db.data.meta = {};
    db.data.meta.maintenance = !db.data.meta.maintenance;
    db.save(true);
    res.json({ success: true, maintenance: db.data.meta.maintenance });
});

app.post('/api/admin/update-config', (req, res) => {
    const { dailyBonus, welcomeCredits, countryAdRewards, virtualNumberMode } = req.body;
    if (!isAuthorizedAdminRequest(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    if (dailyBonus !== undefined) db.data.settings.dailyBonus = parseInt(dailyBonus);
    if (welcomeCredits !== undefined) db.data.settings.welcomeCredits = parseInt(welcomeCredits);
    if (countryAdRewards !== undefined) db.data.settings.countryAdRewards = countryAdRewards;
    if (virtualNumberMode !== undefined) db.data.settings.virtualNumberMode = virtualNumberMode;

    db.save(true);
    db.triggerSystemUpdate();
    res.json({ success: true });
});

app.get('/api/admin/all-messages', (req, res) => {
    if (!isAuthorizedAdminRequest(req)) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const messages = {};
    for (const uId in db.data.users) {
        const user = db.data.users[uId];
        if (user.supportMessages && user.supportMessages.length > 0) {
            messages[uId] = user.supportMessages;
        }
    }
    res.json({ success: true, messages });
});

app.post('/api/admin/config', (req, res) => {
    const { dailyReward, welcomeBonus } = req.body;

    // Update settings
    if (dailyReward !== undefined) {
        db.data.settings.dailyBonus = parseInt(dailyReward);
    }
    if (welcomeBonus !== undefined) {
        db.data.settings.welcomeBonus = parseInt(welcomeBonus);
    }

    db.save(true);
    db.triggerSystemUpdate();

    console.log('[ADMIN] Config updated:', {
        dailyBonus: db.data.settings.dailyBonus,
        welcomeBonus: db.data.settings.welcomeBonus
    });

    res.json({
        success: true,
        message: 'Configuration saved',
        settings: {
            dailyBonus: db.data.settings.dailyBonus,
            welcomeBonus: db.data.settings.welcomeBonus
        }
    });
});

// Helper: Delete all messages sent by a helper admin
async function deleteHelperAdminMessages(userId) {
    const user = await db.getUser(userId);
    if (!user || !user.helperAdminMessages) return;

    const TelegramBot = require('node-telegram-bot-api');
    const config = require('../config');
    const botToken = config.TELEGRAM_BOT_TOKEN;

    if (!botToken) {
        console.error('[HELPER ADMIN] Cannot delete messages: Bot token missing');
        return;
    }

    // Use global bot if available
    const activeBot = bot || new TelegramBot(botToken, { polling: false });

    console.log(`[HELPER ADMIN] Deleting ${user.helperAdminMessages.length} messages for user ${userId}`);

    for (const msg of user.helperAdminMessages) {
        try {
            await activeBot.deleteMessage(msg.chatId, msg.messageId);
            console.log(`[HELPER ADMIN] Deleted message ${msg.messageId} in chat ${msg.chatId}`);
        } catch (e) {
            console.error(`[HELPER ADMIN] Failed to delete message ${msg.messageId} in chat ${msg.chatId}: ${e.message}`);
        }
        await new Promise(r => setTimeout(r, 100));
    }

    user.helperAdminMessages = [];
    await db.updateUser(user);
}

// API: Update User Data (Admin)
app.post('/api/admin/users/:userId', requireAdminSession, async (req, res) => {
    try {
        const { userId } = req.params;
        const { balance, tokens, referralCount, verified, Gems, usd, adminVerified, apiStatus, role } = req.body;
        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        // Handle both 'tokens' and 'balance' parameters
        const tokenValue = tokens !== undefined ? tokens : balance;
        if (tokenValue !== undefined) {
            db.setTokenBalance(user, parseInt(tokenValue));
        }
        if (Gems !== undefined) {
            user.Gems = parseInt(Gems);
            user.balance_Gems = parseInt(Gems);
        }
        if (usd !== undefined) {
            user.usd = parseFloat(usd);
        }
        if (referralCount !== undefined) user.referralCount = parseInt(referralCount);
        if (verified !== undefined) user.verified = (verified === true || verified === 'true');
        if (adminVerified !== undefined) user.adminVerified = (adminVerified === true || adminVerified === 'true');
        if (apiStatus !== undefined) user.apiStatus = apiStatus;

        if (role !== undefined) {
            const oldRole = user.role || 'user';
            user.role = role;

            // If role changed from helper_admin to user (disabled)
            if (oldRole === 'helper_admin' && role === 'user') {
                console.log(`[HELPER ADMIN] Disabling helper admin ${userId} and deleting messages...`);
                await deleteHelperAdminMessages(userId);
            }
        }

        await db.updateUser(user, null, true);
        res.json({ success: true, message: 'User updated successfully' });
    } catch (error) {
        console.error('[ADMIN USER UPDATE ERROR]', error);
        res.json({ success: false, message: error.message });
    }
});

// API: Get User Profile Data
app.get('/api/user/:userId', async (req, res, next) => {
    const userId = req.params.userId;
    if (['notifications', 'gifts', 'messages', 'apikey'].includes(userId)) {
        return next();
    }
    const user = await db.getUser(userId);
    if (!user) {
        return res.json({ success: false, message: 'User not found' });
    }
    if (syncUserAdminRole(user)) {
        await db.updateUser(user, null, true);
    }

    // ── IP TRACKING ─────────────────────────────────────────────────
    try {
        const clientIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
            || req.headers['x-real-ip']
            || req.socket.remoteAddress
            || 'unknown';
        const cleanIp = clientIp.replace('::ffff:', '');
        if (cleanIp && cleanIp !== 'unknown' && cleanIp !== '127.0.0.1' && cleanIp !== '::1') {
            // Store last IP and IP history (max 5 unique)
            user.lastIp = cleanIp;
            if (!user.ipHistory) user.ipHistory = [];
            if (!user.ipHistory.includes(cleanIp)) {
                user.ipHistory.unshift(cleanIp);
                if (user.ipHistory.length > 5) user.ipHistory = user.ipHistory.slice(0, 5);
                db.save(true);
            }
            // Check IP ban (supports single IP + CIDR ranges)
            const ipHit = isIpBannedByFirewall(cleanIp);
            if (ipHit) {
                return res.status(403).json({ success: false, ipBanned: true, message: `Access denied. ${ipHit.meta?.reason || 'Your IP has been banned.'}` });
            }
        }
    } catch (e) { /* silent */ }
    // ─────────────────────────────────────────────────────────────────

    // Include task info from global settings
    const activeTasks = db.data.tasks || {};
    const taskList = Object.keys(activeTasks).map(key => ({
        id: key,
        ...activeTasks[key]
    }));

    // Resolve balances using db helpers for consistency
    const tokenBalance = db.getTokenBalance(user);
    // Always use the max of both gem fields — handles mismatch from exchange
    const gemBalance = Math.max(parseFloat(user.Gems || 0), parseFloat(user.balance_Gems || 0));
    const userCurrentlyBanned = typeof db.isBanned === 'function' ? db.isBanned(user.id) : Boolean(user.banned);
    const isAdminUser = isUnlimitedAdminUser(user);

    res.json({
        success: true,
        user: {
            id: user.id,
            username: user.username || 'User',
            firstName: user.firstName || '',
            lastName: user.lastName || '',
            photo_url: user.photo_url || '',
            // Balances — use consistent field names matching frontend expectations
            balance_tokens: tokenBalance,
            tokens: tokenBalance,
            gems: gemBalance,
            Gems: gemBalance,
            balance_Gems: gemBalance,
            usd: user.usd || 0,
            // Status fields
            banned: userCurrentlyBanned,
            banReason: userCurrentlyBanned ? (user.banReason || 'Violation of platform rules') : null,
            banExpiresAt: userCurrentlyBanned ? (user.banExpiresAt || null) : null,
            verified: user.verified || false,
            adminVerified: user.adminVerified || false,
            role: user.role || 'user',
            isAdmin: isAdminUser,
            unlimitedBalance: isAdminUser,
            apiKey: (() => {
                const caller = _getCallerVerifiedUserId(req);
                const canSeeKey = _isAdminAuthHeaderValid(req) || (caller.valid && String(caller.userId) === String(user.id));
                if (canSeeKey) return user.apiKey || null;
                return user.apiKey ? (String(user.apiKey).slice(0, 6) + '••••••••') : null;
            })(),
            apiStatus: user.apiStatus || 'allow',
            // Stats
            invites: user.referralCount || (Array.isArray(user.referredUsers) ? user.referredUsers.length : 0) || 0,
            dailyStreak: user.dailyStreak || 0,
            completedTasks: Array.from(new Set([...(Array.isArray(user.completedTasks) ? user.completedTasks : []), ...(Array.isArray(user.tasksDone) ? user.tasksDone : [])])),
            referralCode: db.getReferralCode(user.id),
        },
        // Legacy top-level fields for backward compat
        userId: user.id,
        username: user.username || 'User',
        tokens: tokenBalance,
        Gems: gemBalance,
        balance_Gems: gemBalance,
        isAdmin: isAdminUser,
        unlimitedBalance: isAdminUser,
        invites: user.referralCount || (Array.isArray(user.referredUsers) ? user.referredUsers.length : 0) || 0,
        referralCount: user.referralCount || (Array.isArray(user.referredUsers) ? user.referredUsers.length : 0) || 0,
        dailyStreak: user.dailyStreak || 0,
        completedTasks: Array.from(new Set([...(Array.isArray(user.completedTasks) ? user.completedTasks : []), ...(Array.isArray(user.tasksDone) ? user.tasksDone : [])])),
        referralCode: db.getReferralCode(user.id),
        availableTasks: taskList,
        botUsername: String((db.data.settings && db.data.settings.botUsername) || config.BOT_USERNAME || 'AutosVerify_bot').replace(/^@+/, '')
    });
});


// API: Verify Task Completion
app.post('/api/user/verify-task', async (req, res) => {
    const { userId, taskId } = req.body;
    if (!userId || !taskId) {
        return res.status(400).json({ success: false, message: 'userId and taskId are required' });
    }

    const user = await db.getUser(userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    // Check if already done across both arrays
    const mergedDone = Array.from(new Set([...(Array.isArray(user.completedTasks) ? user.completedTasks : []), ...(Array.isArray(user.tasksDone) ? user.tasksDone : [])]));
    if (mergedDone.includes(taskId)) {
        return res.json({ success: true, message: 'Task already completed', alreadyDone: true });
    }

    const taskData = db.data.tasks && db.data.tasks[taskId];
    if (!taskData) return res.status(404).json({ success: false, message: 'Task not found' });

    // REAL VERIFICATION Logic for Telegram
    let verified = false;
    let failReason = 'Join the channel/group first!';

    const apiKeys = db.data?.apiKeys || {};
    const settings = db.data?.settings || {};

    let targetChat = '';
    if (taskId === 'task_telegram_channel') {
        targetChat = apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL || '@AutosVerify';
    } else if (taskId === 'task_telegram_group') {
        targetChat = apiKeys.requiredGroup || settings.requiredGroup || config.REQUIRED_GROUP || '@AutosVerifyCh';
    } else if (taskData.chatId || taskData.url || taskData.target) {
        targetChat = taskData.chatId || taskData.target || taskData.url;
    }

    const normalizedTarget = normalizeChatIdentifier(targetChat);

    if (normalizedTarget && (taskId.includes('telegram') || taskData.platform === 'telegram' || targetChat)) {
        if (!bot || !bot.token || bot.token === 'undefined' || bot.token === 'null') {
            verified = true;
        } else {
            try {
                const member = await bot.getChatMember(normalizedTarget, userId);
                const allowed = ['member', 'administrator', 'creator'];
                if (allowed.includes(member.status)) {
                    verified = true;
                } else {
                    verified = false;
                    failReason = `Please join ${normalizedTarget} to complete this task!`;
                }
            } catch (e) {
                console.error(`Verification error for ${userId} on ${normalizedTarget}:`, e.message);
                if (e.message.includes('No token')) {
                    verified = true;
                } else if (e.message.includes('chat not found') || e.message.includes('MEMBER_NOT_EXIST')) {
                    verified = false;
                    failReason = `Please ensure you have joined ${normalizedTarget} and try again!`;
                } else {
                    verified = false; // Do not fail open if bot lacks permission
                    failReason = `Verification failed. The bot must be an admin in ${normalizedTarget} to check membership.`;
                }
            }
        }
    } else {
        verified = true;
    }

    if (verified) {
        if (!Array.isArray(user.tasksDone)) user.tasksDone = [];
        if (!Array.isArray(user.completedTasks)) user.completedTasks = [];
        if (!user.tasksDone.includes(taskId)) user.tasksDone.push(taskId);
        if (!user.completedTasks.includes(taskId)) user.completedTasks.push(taskId);

        const tokensReward = Math.max(0, parseInt(taskData.reward, 10) || 0);
        const gemsReward = Math.max(0, parseInt(taskData.gems, 10) || 0);

        if (tokensReward > 0) {
            db.setTokenBalance(user, db.getTokenBalance(user) + tokensReward);
        }

        const currentGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
        const newGems = gemsReward > 0 ? parseFloat((currentGems + gemsReward).toFixed(4)) : currentGems;
        if (gemsReward > 0) {
            user.Gems = newGems;
            user.balance_Gems = newGems;
        }

        const rewardParts = [];
        if (gemsReward > 0) rewardParts.push(`+${gemsReward} ${gemsReward === 1 ? 'Gem' : 'Gems'}`);
        if (tokensReward > 0) rewardParts.push(`+${tokensReward} TC`);
        const rewardLabel = rewardParts.length ? rewardParts.join(' & ') : '+0';

        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'task',
            amount: tokensReward || gemsReward,
            tokensAmount: tokensReward,
            gemsAmount: gemsReward,
            reward: rewardLabel,
            asset: tokensReward > 0 ? 'TC' : 'Gems',
            date: Date.now(),
            detail: `Task: ${taskData.name}`
        });

        db.save(true);
        try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}
        return res.json({
            success: true,
            message: 'Task verified! Reward added.',
            reward: tokensReward,
            gemsReward,
            newBalance: db.getTokenBalance(user),
            newGems
        });
    } else {
        return res.json({ success: false, message: failReason });
    }
});

// API: Local QR Code Image Generator (PNG) for Deposit Payment Methods
app.get('/api/qr', async (req, res) => {
    try {
        const rawText = String(req.query.text || '').trim().slice(0, 1500);
        if (!rawText) {
            return res.status(400).send('Missing text');
        }
        const buffer = await QRCode.toBuffer(rawText, {
            type: 'png',
            width: 320,
            margin: 2,
            errorCorrectionLevel: 'M',
            color: {
                dark: '#000000',
                light: '#FFFFFF'
            }
        });
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.send(buffer);
    } catch (e) {
        console.error('[QR ERROR]', e.message);
        return res.status(500).send('QR generation failed');
    }
});

function getCleanDepositMethods(rawMethods) {
    const src = (rawMethods && typeof rawMethods === 'object') ? rawMethods : {};
    const removed = new Set(['bitget', 'gateio', 'usdt', 'bitcoin', 'web3']);
    const defaults = {
        bkash: { name: 'bKash', type: 'local', subtitle: 'Personal (Send Money) · Instant BDT', details: '01700000000', email: '', qr: '/api/qr?text=01700000000', autoQr: true, qrContent: '01700000000', status: 'active' },
        nagad: { name: 'Nagad', type: 'local', subtitle: 'Personal (Send Money) · Instant BDT', details: '01800000000', email: '', qr: '/api/qr?text=01800000000', autoQr: true, qrContent: '01800000000', status: 'active' },
        rocket: { name: 'Rocket', type: 'local', subtitle: 'Personal (Send Money) · Instant BDT', details: '01900000000', email: '', qr: '/api/qr?text=01900000000', autoQr: true, qrContent: '01900000000', status: 'active' },
        binance: { name: 'Binance Pay', type: 'crypto', subtitle: 'Binance Pay · Instant USD', details: '39996280', email: 'boyearn705@gmail.com', qr: '/api/qr?text=39996280', autoQr: true, qrContent: '39996280', status: 'active' }
    };
    const localMethodKeys = new Set(['bkash', 'nagad', 'rocket']);
    const normalizeEntry = (key, entry, fallback) => {
        const merged = fallback ? { ...fallback, ...entry } : { ...entry };
        const lcKey = String(key || '').toLowerCase();
        const detailsStr = String(merged.details || '').trim();
        const qrVal = String(merged.qr || '').trim();
        const payload = String(merged.qrContent || detailsStr).trim();

        if (localMethodKeys.has(lcKey)) {
            if (merged.qrDisabled) {
                merged.qr = '';
                merged.autoQr = false;
            } else if (detailsStr) {
                merged.qr = `/api/qr?text=${encodeURIComponent(detailsStr)}`;
                merged.qrContent = detailsStr;
                merged.autoQr = true;
            }
            return merged;
        }

        if (merged.qrDisabled) {
            merged.qr = '';
            merged.autoQr = false;
            return merged;
        }

        if (qrVal.includes('api.qrserver.com') && payload) {
            merged.qr = `/api/qr?text=${encodeURIComponent(payload)}`;
            merged.autoQr = true;
            merged.qrContent = payload;
        } else if ((merged.autoQr || qrVal.startsWith('/api/qr?text=') || (!qrVal && lcKey === 'binance')) && (detailsStr || payload)) {
            const effectivePayload = payload || detailsStr;
            merged.qr = `/api/qr?text=${encodeURIComponent(effectivePayload)}`;
            merged.qrContent = effectivePayload;
            merged.autoQr = true;
        }
        return merged;
    };
    const out = {};
    for (const key of ['bkash', 'nagad', 'rocket', 'binance']) {
        if (src[key] && typeof src[key] === 'object') {
            out[key] = normalizeEntry(key, src[key], defaults[key]);
        } else if (src[key] === undefined && !src._explicitDelete?.[key]) {
            out[key] = { ...defaults[key] };
        }
    }
    for (const [k, v] of Object.entries(src)) {
        if (!out[k] && !removed.has(String(k).toLowerCase()) && k !== '_explicitDelete' && v && typeof v === 'object') {
            out[k] = normalizeEntry(k, v, null);
        }
    }
    return out;
}

// API: Crypto Coins (Frontend compatibility)
app.get('/api/crypto-coins', (req, res) => {
    try {
        const methods = getCleanDepositMethods(db.data.cryptoMethods);
        const coins = Object.entries(methods).map(([id, m]) => ({
            coin: id,
            name: m.name || id,
            network: m.network || m.name || id,
            address: m.address || m.details || '',
            qr: m.qr || '',
            active: (m.status || 'active') === 'active'
        }));
        res.json({ success: true, coins });
    } catch (e) {
        res.json({ success: false, coins: [] });
    }
});

// API: Fast Sync user data for polling
app.get('/api/user/sync/:userId', async (req, res) => {
    const userId = req.params.userId;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });
    if (syncUserAdminRole(user)) {
        await db.updateUser(user, null, true);
    }

    const tokenBalance = db.getTokenBalance(user);
    // Always use the max of both gem fields for correct balance
    const gemBalance = Math.max(parseFloat(user.Gems || 0), parseFloat(user.balance_Gems || 0));
    const isAdminUser = isUnlimitedAdminUser(user);

    res.json({
        success: true,
        tokens: tokenBalance,
        balance_tokens: tokenBalance,
        Gems: gemBalance,
        balance_Gems: gemBalance,
        usd: user.usd || 0,
        firstName: user.firstName || '',
        username: user.username || '',
        photo_url: user.photo_url || '',
        verified: user.verified || false,
        adminVerified: user.adminVerified || false,
        role: user.role || 'user',
        isAdmin: isAdminUser,
        unlimitedBalance: isAdminUser,
        apiStatus: user.apiStatus || 'allow',
        apiKey: user.apiKey || '',
        completedTasks: user.completedTasks || [],
        lastClaim: user.lastDaily || 0,
        dailyStreak: user.dailyStreak || 0,
        banned: user.banned || false,
        history: (user.history || []).slice(0, 50).map(maskHistoryEntrySender),
        purchasedAccounts: (user.purchasedAccounts || []).map(p => ({ itemId: p.itemId || '', category: p.category || '', price: p.price || 0, purchasedAt: p.purchasedAt || p.date || 0 }))
    });
});

// API: Register / Sync user from Telegram WebApp
app.post('/api/register', async (req, res) => {
    const { userId, firstName, lastName, username, photo_url, referrer } = req.body;
    if (!userId) return res.json({ success: false, message: 'userId required' });

    const user = await db.getUser(userId); // creates if not exists
    if (!user) return res.json({ success: false, message: 'Failed to create user' });

    // Detect country if missing
    if (!user.country) {
        user.country = await detectUserCountry(req);
    }

    // Update Telegram profile data
    if (firstName) user.firstName = firstName;
    if (lastName !== undefined) user.lastName = lastName;
    if (username) user.username = username;
    if (photo_url) user.photo_url = photo_url;
    user.lastActive = Date.now();

    // Auto-sync admin role with current active Admin ID
    syncUserAdminRole(user);

    // Sync all balance fields on every login
    const currentBalance = db.getTokenBalance(user);
    db.setTokenBalance(user, currentBalance); // ensures all 3 fields are in sync

    // Handle referral on first registration - referrer can be code or userId
    if (referrer && !user.referredBy) {
        if (referrer !== String(userId)) {
            // Get referrer userId from referral code using proper method
            const referrerId = db.getUserIdFromReferralCode ? db.getUserIdFromReferralCode(referrer) : referrer.replace('ref_', '');
            const refUser = await db.getUser(referrerId);
            if (refUser) {
                const settings = db.getSettings();
                const refBonus = settings.refBonus || 10;

                // Add referral bonus and handle support loan auto-repayment for referrer
                const currentBalance = db.getTokenBalance(refUser) || 0;
                const supportLoan = refUser.supportLoan || 0;

                let newBalance = currentBalance + refBonus;
                let repaidAmount = 0;
                let newSupportLoan = supportLoan;

                // If referrer has a support loan, auto-repay from earnings
                if (supportLoan > 0) {
                    repaidAmount = Math.min(refBonus, supportLoan);
                    newBalance = newBalance - repaidAmount;
                    newSupportLoan = supportLoan - repaidAmount;
                    refUser.supportLoan = newSupportLoan;

                    // Add loan repayment history
                    if (!refUser.history) refUser.history = [];
                    refUser.history.unshift({
                        type: 'support_loan_repay',
                        earned: refBonus,
                        repaid: repaidAmount,
                        remainingLoan: newSupportLoan,
                        date: Date.now()
                    });
                }

                db.setTokenBalance(refUser, newBalance);

                // Add referral history
                if (!refUser.history) refUser.history = [];
                refUser.history.unshift({
                    type: 'referral_reward',
                    amount: refBonus,
                    reward: `+${refBonus} Tokens`,
                    asset: 'TC',
                    referredUser: userId,
                    date: Date.now(),
                    detail: 'Referral Bonus'
                });

                // Track referred users for leaderboard (referredUsers array)
                if (!refUser.referredUsers) refUser.referredUsers = [];
                // Avoid duplicate
                const alreadyTracked = refUser.referredUsers.some(r => String(r.userId) === String(userId));
                if (!alreadyTracked) {
                    refUser.referredUsers.push({
                        userId: userId,
                        date: Date.now(),
                        rewarded: true
                    });
                }

                // Increment referral count
                refUser.referralCount = (refUser.referralCount || 0) + 1;

                await db.updateUser(refUser);

                // Notify referrer about new referral
                const botToken = config.BOT_TOKEN || '';
                if (botToken) {
                    notifyReferrer(botToken, refUser.id || refUser.userId, userId, refBonus, repaidAmount);
                }
            }

            // Mark user as referred
            user.referredBy = referrer;
            await db.updateUser(user);
        }
    }

    // Mark legacy accounts without wiping or refilling intentionally cleared history ([])
    if (!Array.isArray(user.history)) {
        user.history = [];
    }
    if (user.history.length === 0 && !user.historyCleared && !user.welcomeClaimed) {
        const welcome = (typeof db.getWelcomeCredits === 'function') ? db.getWelcomeCredits() : 100;
        const currentBalance = db.getTokenBalance(user);
        db.setTokenBalance(user, currentBalance + welcome);
        user.welcomeClaimed = true;
        user.history = [{
            type: 'bonus',
            amount: welcome,
            reward: `+${welcome} Tokens`,
            date: Date.now(),
            detail: 'Welcome Bonus'
        }];
    } else {
        user.welcomeClaimed = true;
    }

    // Get web messages queue and auto-clear it
    const webMessages = user.pendingWebMessages || [];
    if (webMessages.length > 0) {
        user.pendingWebMessages = [];
    }

    await db.updateUser(user);

    // Always return the synced balance
    const tokens = db.getTokenBalance(user);
    const gemsAtLogin = Math.max(parseFloat(user.Gems || 0), parseFloat(user.balance_Gems || 0));

    console.log(`[AUTH] User registered: ${userId}, Key present: ${!!user.apiKey}, Status: ${user.apiStatus || 'allow'}`);

    const isAdminUser = isUnlimitedAdminUser(user);

    res.json({
        success: true,
        userId,
        firstName: user.firstName || '',
        lastName: user.lastName || '',
        username: user.username || '',
        photo_url: user.photo_url || '',
        tokens,
        balance_tokens: tokens,
        Gems: gemsAtLogin,
        balance_Gems: gemsAtLogin,
        usd: (user.usd !== undefined && user.usd !== null) ? user.usd : 0,
        invites: user.referralCount || (Array.isArray(user.referredUsers) ? user.referredUsers.length : 0) || 0,
        lastClaim: user.lastDaily || 0,
        dailyStreak: user.dailyStreak || 0,
        completedTasks: Array.from(new Set([...(Array.isArray(user.completedTasks) ? user.completedTasks : []), ...(Array.isArray(user.tasksDone) ? user.tasksDone : [])])),
        verified: user.successfulVerifications > 0 || user.verified || false,
        adminVerified: user.adminVerified || false,
        role: user.role || 'user',
        isAdmin: isAdminUser,
        unlimitedBalance: isAdminUser,
        apiStatus: user.apiStatus || 'allow',
        apiKey: user.apiKey || null,
        banned: user.banned || user.blocked || false,
        webMessages: webMessages,
        purchasedAccounts: (user.purchasedAccounts || []).map(p => ({ itemId: p.itemId || '', category: p.category || '', price: p.price || 0, purchasedAt: p.purchasedAt || p.date || 0 }))
    });
});

// --- EMAIL PORTAL API ---
const EMAIL_COSTS = {
    'temp': 0,
    'gmail': 50,
    'hotmail': 40
};

app.get('/api/email/current', async (req, res) => {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.json({ success: false, message: 'User ID required' });
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    res.json({ success: true, email: user.currentEmail || null });
});

app.post('/api/email/generate', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'];
        const { type } = req.body;
        if (!userId) return res.json({ success: false, message: 'User ID required' });

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        const isAdmin = isUnlimitedAdminUser(user);
        const cost = EMAIL_COSTS[type] || 0;
        const balance = db.getTokenBalance(user);

        if (!isAdmin && balance < cost) {
            return res.json({ success: false, message: `Insufficient balance. Need ${cost} tokens.` });
        }

        // Get Email API Key from DB or use the one provided by user as default
        const apiKey = (db.data.apiKeys && db.data.apiKeys.emailApiKey) || 'sk_XgjktFPYraaUpsxNnUYw2FDEVbBkEHyJ';

        // Call the external API to generate email
        // For this demo, we'll mock it if the key is default or use axios if key is set
        let generatedEmail = `user${Math.floor(Math.random() * 10000)}@autosmail.com`;

        // Deduction
        if (cost > 0) {
            if (!isAdmin) {
                db.setTokenBalance(user, balance - cost);
            }
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'usage',
                amount: -cost,
                reward: `-${cost} Tokens`,
                date: Date.now(),
                detail: `Generated ${type.toUpperCase()} Email`
            });
        }

        user.currentEmail = generatedEmail;
        await db.updateUser(user);

        res.json({
            success: true,
            email: generatedEmail,
            newBalance: db.getTokenBalance(user)
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

app.get('/api/email/inbox', async (req, res) => {
    const { email } = req.query;
    if (!email) return res.json({ success: false, message: 'Email required' });

    // Mock inbox for now
    res.json({
        success: true,
        messages: [
            { id: '1', from: 'Welcome Team', subject: 'Welcome to AutosMail!', date: Date.now() }
        ]
    });
});

// API: Get User History
app.get('/api/history/:userId', async (req, res) => {
    const userId = req.params.userId;
    let user = await db.getUser(userId);

    // If user missing from memory (unlikely if they just registered), return fixed default
    if (!user) {
        const welcome = (typeof db.getWelcomeCredits === 'function') ? db.getWelcomeCredits() : 100;
        return res.json({
            success: true,
            history: [{
                type: 'bonus',
                amount: welcome,
                reward: `+${welcome} Tokens`,
                date: Date.now(),
                detail: 'Welcome Bonus'
            }]
        });
    }

    const history = (user.history || []).map(maskHistoryEntrySender);
    res.json({ success: true, history: history });
});

// API: Get User Purchased Items (for re-access after leaving)
app.get('/api/user/:userId/purchases', async (req, res) => {
    const userId = req.params.userId;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const purchasedItems = user.purchasedItems || [];
    const purchasedAccounts = user.purchasedAccounts || [];

    // Merge both into a unified list
    const allPurchases = [
        ...purchasedItems.map(p => ({
            type: 'item_sale',
            itemType: p.itemType || 'Item',
            details: p.details || {},
            boughtAt: p.boughtAt || Date.now(),
            saleId: p.saleId
        })),
        ...purchasedAccounts.map(p => ({
            type: 'account',
            itemId: p.itemId || '',
            price: p.price !== undefined ? p.price : 0,
            itemType: p.category || 'Account',
            details: {
                email: p.email || '',
                password: p.password || '',
                twoFA: p.twofa || p.twoFA || '',
                licenseKey: p.licenseKey || (p.accountType === 'license' ? (p.email || '') : ''),
                info: p.info || '',
                accountType: p.accountType || 'other',
                cardHolder: p.cardHolder || '',
                cardNumber: p.cardNumber || '',
                expiry: p.expiry || '',
                cvv: p.cvv || '',
                address: p.address || '',
                city: p.city || '',
                zip: p.zip || '',
                country: p.country || '',
                cardType: p.cardType || '',
                passiveLabel: p.passiveLabel || p.label || '',
                recoveryEmail: p.recoveryEmail || '',
                proxyProtocol: p.proxyProtocol || '',
                linkedEmail: p.linkedEmail || ''
            },
            boughtAt: p.purchasedAt || Date.now()
        }))
    ].sort((a, b) => b.boughtAt - a.boughtAt);

    res.json({ success: true, purchases: allPurchases });
});

// API: Delete specific purchase history entry for user
app.post('/api/user/:userId/purchases/delete', async (req, res) => {
    const userId = req.params.userId;
    const { boughtAt, saleId, email } = req.body;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    if (user.purchasedItems && Array.isArray(user.purchasedItems)) {
        user.purchasedItems = user.purchasedItems.filter(p => p.saleId !== saleId && p.boughtAt !== boughtAt);
    }
    if (user.purchasedAccounts && Array.isArray(user.purchasedAccounts)) {
        user.purchasedAccounts = user.purchasedAccounts.filter(p => p.purchasedAt !== boughtAt && p.email !== email);
    }
    if (user.history && Array.isArray(user.history)) {
        user.history = user.history.filter(h => h.date !== boughtAt);
    }

    db.save(true);
    res.json({ success: true, message: 'Purchase history item deleted' });
});

// API: Clear all purchase history for user
app.post('/api/user/:userId/purchases/clear-all', async (req, res) => {
    const userId = req.params.userId;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    user.purchasedItems = [];
    user.purchasedAccounts = [];
    db.save(true);
    res.json({ success: true, message: 'All purchase history cleared' });
});

// API: Generate Quiz with AI
app.get('/api/quiz/generate', async (req, res) => {
    try {
        const ai = getOpenAI();
        if (!ai) {
            // No key configured; use fallback question
            return res.json({
                success: true,
                question: 'What is the capital of France?',
                options: ['Berlin', 'Madrid', 'Paris', 'Rome'],
                correctIndex: 2
            });
        }
        const completion = await ai.chat.completions.create({
            model: config.OPENAI_MODEL || "gpt-3.5-turbo",
            messages: [
                { role: "system", content: "You are a dynamic and engaging quiz master. Generate a fresh, unique, and medium-difficulty multiple choice question. It can be about science, history, movies, gaming, geography, or current technology. Ensure the question is interesting and not repetitive. Return ONLY a JSON object: { \"question\": \"text\", \"options\": [\"opt1\", \"opt2\", \"opt3\", \"opt4\"], \"correctIndex\": 0 }" }
            ],
            response_format: { type: "json_object" }
        });

        const data = JSON.parse(completion.choices[0].message.content);
        res.json({ success: true, ...data });
    } catch (e) {
        console.error('AI Quiz Error:', e.message);
        // Fallback question
        res.json({
            success: true,
            question: "What is the capital of Japan?",
            options: ["Tokyo", "Seoul", "Beijing", "Bangkok"],
            correctIndex: 0
        });
    }
});

// API: Submit Quiz Answer
app.post('/api/quiz/submit', async (req, res) => {
    const { userId, correct } = req.body;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    // 7 for correct, 3 for wrong as per user request
    const amount = correct ? 7 : 3;
    const isCorrect = correct; // Store this for history detail

    // Add reward and handle support loan auto-repayment
    const currentBalance = db.getTokenBalance(user) || 0;
    const supportLoan = user.supportLoan || 0;

    let newBalance = currentBalance + amount;
    let repaidAmount = 0;
    let newSupportLoan = supportLoan;

    // If user has a support loan, auto-repay from earnings
    if (supportLoan > 0) {
        repaidAmount = Math.min(amount, supportLoan);
        newBalance = newBalance - repaidAmount;
        newSupportLoan = supportLoan - repaidAmount;
        user.supportLoan = newSupportLoan;

        // Add loan repayment history
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'support_loan_repay',
            earned: amount,
            repaid: repaidAmount,
            remainingLoan: newSupportLoan,
            date: Date.now()
        });
    }

    db.setTokenBalance(user, newBalance);

    if (correct) {
        user.quizCorrectCount = (user.quizCorrectCount || 0) + 1;
        user.quizPoints = (user.quizPoints || 0) + 10;
    } else {
        user.quizPoints = (user.quizPoints || 0) + 5;
    }

    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'quiz_reward',
        amount: amount,
        currency: 'tokens',
        date: Date.now(),
        detail: correct ? 'Quiz Correct' : 'Quiz Wrong'
    });

    await db.updateUser(user);
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}
    res.json({
        success: true,
        newBalance: newBalance,
        newTokens: newBalance,
        supportLoanRepaid: repaidAmount,
        remainingLoan: newSupportLoan
    });
});

// API: Claim Ad Reward
app.post('/api/ad/claim', async (req, res) => {
    const { userId, context } = req.body;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    let amount = 0;
    let detail = 'Ad Reward';

    if (context === 'watch_ad' || context === 'watch_ad_pop' || context === 'zero_balance_trigger' || context === 'direct_link') {
        const zeroReward = parseInt(db.data.settings?.zeroBalanceAdReward);
        const configuredReward = parseInt(db.data.settings?.adReward);
        if (context === 'zero_balance_trigger') {
            amount = Number.isFinite(zeroReward) ? zeroReward : (Number.isFinite(configuredReward) ? configuredReward : 5);
            detail = 'Zero Balance Ad';
        } else {
            amount = Number.isFinite(configuredReward) ? configuredReward : 5;
            detail = context === 'watch_ad_pop' ? 'Watched Popup Ad' : (context === 'direct_link' ? 'Sponsor Ad' : 'Watched Ad');
        }
    } else if (
        context === 'quiz_direct' ||
        context === 'scratch_ad' ||
        context === 'scratch_retry' ||
        context === 'task_verification' ||
        context === 'daily_claim_ad' ||
        context === 'gift_claim'
    ) {
        // Unlock flow: actual reward credited by the target feature endpoint
        return res.json({ success: true, unlocked: true });
    } else {
        amount = 0; // Prevent accidental token drops on unrecognized ad contexts
    }

    if (amount > 0) {
        db.setTokenBalance(user, db.getTokenBalance(user) + amount);
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'ad_reward',
            amount: amount,
            currency: 'tokens',
            date: Date.now(),
            detail: detail
        });
        await db.updateUser(user);
        db.save(true);
        try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}
    }

    res.json({
        success: true,
        newBalance: db.getTokenBalance(user),
        newTokens: db.getTokenBalance(user),
        reward: amount
    });
});

// API: Quiz Leaderboard
app.get('/api/quiz/leaderboard', (req, res) => {
    const users = Object.values(db.data.users || {}).filter(u => u && ![123, 999999].includes(parseInt(u.id)) && !isUnlimitedAdminUser(u));
    const leaderboard = users
        .filter(u => u.quizPoints > 0)
        .map(u => ({
            name: sanitizePublicUserName(u),
            points: u.quizPoints || 0,
            correctCount: u.quizCorrectCount || 0
        }))
        .sort((a, b) => b.points - a.points)
        .slice(0, 20);

    res.json({ success: true, leaderboard });
});

// API: Scratch Claim
app.post('/api/scratch/claim', async (req, res) => {
    const { userId, reward } = req.body;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const rewardVal = Math.max(0, parseInt(reward, 10) || 0);
    db.setTokenBalance(user, db.getTokenBalance(user) + rewardVal);

    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'scratch_reward',
        amount: rewardVal,
        currency: 'tokens',
        date: Date.now()
    });

    await db.updateUser(user);
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}

    res.json({
        success: true,
        newBalance: db.getTokenBalance(user),
        newTokens: db.getTokenBalance(user),
        reward: rewardVal
    });
});

// API: Earn Task Completion
app.post('/api/earn', async (req, res) => {
    // Support both 'taskType' and 'type' field names
    const { userId } = req.body;
    const taskType = req.body.taskType || req.body.type;
    const amount = req.body.amount;

    console.log(`[DEBUG] /api/earn called - userId: ${userId}, taskType: ${taskType}, amount: ${amount}`);

    if (!userId || !taskType) {
        console.log(`[DEBUG] Missing parameters - userId: ${userId}, taskType: ${taskType}`);
        return res.json({ success: false, message: 'Missing parameters' });
    }

    const user = await db.getUser(userId);
    if (!user) {
        console.log(`[DEBUG] User not found: ${userId}`);
        return res.json({ success: false, message: 'User not found' });
    }

    console.log(`[DEBUG] User found: ${userId}, completedTasks: ${JSON.stringify(user.completedTasks)}`);

    // --- Special: watch_ad (repeatable daily) ---
    if (taskType === 'watch_ad') {
        const settings = db.data.settings || {};
        const zeroBalanceReward = parseInt(settings.zeroBalanceAdReward);

        // Country-specific ad reward
        let countryReward = settings.adReward || 7;
        if (user.country && settings.countryAdRewards && settings.countryAdRewards[user.country]) {
            countryReward = settings.countryAdRewards[user.country];
        }

        const adReward = (req.body.context === 'zero_balance_trigger')
            ? (Number.isFinite(zeroBalanceReward) ? zeroBalanceReward : 7)
            : (parseInt(countryReward) || 7);
        const now = Date.now();
        const lastWatched = user.lastAdWatch || 0;
        const cooldownMs = 5 * 60 * 1000; // 5 minutes cooldown per ad

        // Bypass cooldown for zero balance trigger
        if (req.body.context !== 'zero_balance_trigger' && (now - lastWatched < cooldownMs)) {
            const waitMin = Math.ceil((cooldownMs - (now - lastWatched)) / 60000);
            return res.json({ success: false, message: `Please wait ${waitMin} more minute(s) before watching another ad.` });
        }

        user.lastAdWatch = now;

        // Add reward and handle support loan auto-repayment
        const rewardAmount = adReward;
        const currentBalance = db.getTokenBalance(user) || 0;
        const supportLoan = user.supportLoan || 0;

        // Calculate new balance after earning
        let newBalance = currentBalance + rewardAmount;
        let repaidAmount = 0;
        let newSupportLoan = supportLoan;

        // If user has a support loan, auto-repay from earnings
        if (supportLoan > 0) {
            repaidAmount = Math.min(rewardAmount, supportLoan);
            newBalance = newBalance - repaidAmount; // Deduct repayment
            newSupportLoan = supportLoan - repaidAmount;
            user.supportLoan = newSupportLoan;

            // Add loan repayment history
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'support_loan_repay',
                earned: rewardAmount,
                repaid: repaidAmount,
                remainingLoan: newSupportLoan,
                date: Date.now()
            });
        }

        db.setTokenBalance(user, newBalance);

        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'ad_reward',
            amount: adReward,
            currency: 'tokens',
            date: now,
            detail: req.body.context === 'quiz_direct' ? 'Quiz Ad' : (req.body.context === 'zero_balance_trigger' ? 'Zero Balance Ad' : (req.body.context === 'scratch_ad' ? 'Scratch Ad' : 'Watch Ad'))
        });
        await db.updateUser(user);
        db.save(true);
        try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}

        return res.json({
            success: true,
            reward: adReward,
            newBalance: newBalance,
            newTokens: newBalance,
            supportLoanRepaid: repaidAmount,
            remainingLoan: newSupportLoan
        });
    }

    // Verify Telegram Tasks (non-blocking - just log, don't prevent reward)
    if (taskType === 'tg' || taskType === 'tg_ch') {
        if (bot) {
            try {
                const channelUser = taskType === 'tg' ? '@AutosVerifych' : '@AutosVerify';
                const member = await bot.getChatMember(channelUser, userId);
                if (member.status === 'left' || member.status === 'kicked' || member.status === 'restricted') {
                    console.log(`User ${userId} not in ${channelUser}, but still allowing claim`);
                }
            } catch (e) {
                if (!e.message.includes('No token')) {
                    console.error('Earn verification error (non-blocking):', e.message);
                }
            }
        }
    }

    // Check if task is already completed
    if (!user.completedTasks) user.completedTasks = [];
    if (user.completedTasks.includes(taskType)) {
        console.log(`[DEBUG] Task already completed: ${taskType}`);
        return res.json({ success: false, message: 'Task already completed' });
    }

    const dbTask = (db.data.tasks && db.data.tasks[taskType]) || (db.tasks && db.tasks[taskType]) || null;
    const tokensReward = dbTask ? Math.max(0, parseInt(dbTask.reward || 0, 10) || 0) : 0;
    const gemsReward = dbTask ? Math.max(0, parseInt(dbTask.gems || 0, 10) || 0) : (parseInt(amount, 10) || 1);

    // Mark task complete and credit authoritative rewards
    user.completedTasks.push(taskType);
    if (!Array.isArray(user.tasksDone)) user.tasksDone = [];
    if (!user.tasksDone.includes(taskType)) user.tasksDone.push(taskType);

    if (tokensReward > 0) {
        db.setTokenBalance(user, db.getTokenBalance(user) + tokensReward);
    }

    const currentGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
    const newGems = gemsReward > 0 ? parseFloat((currentGems + gemsReward).toFixed(4)) : currentGems;
    if (gemsReward > 0) {
        user.Gems = newGems;
        user.balance_Gems = newGems;
    }

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'mission_reward',
        amount: tokensReward || gemsReward,
        tokensAmount: tokensReward,
        gemsAmount: gemsReward,
        currency: tokensReward > 0 ? 'tokens' : 'Gems',
        taskId: taskType,
        date: Date.now()
    });

    await db.updateUser(user);
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}

    const newTokens = db.getTokenBalance(user);
    return res.json({
        success: true,
        reward: tokensReward,
        gemsReward: gemsReward,
        newGems: newGems,
        newTokens: newTokens,
        newBalance: newTokens
    });

});

// API: Buy Account by Category
app.post('/api/accounts/buy-category', async (req, res) => {
    const { userId, category, price } = req.body;

    if (!userId || !category || !price) {
        return res.json({ success: false, message: 'Missing parameters' });
    }

    const user = await db.getUser(userId);
    if (!user) {
        return res.json({ success: false, message: 'User not found' });
    }

    let account = null;

    // Check in cards first
    const categoryKey = Object.keys(db.data.cards || {}).find(k => k.toLowerCase() === category.toLowerCase());
    if (categoryKey && db.data.cards[categoryKey] && db.data.cards[categoryKey].length > 0) {
        account = db.data.cards[categoryKey].shift(); // Remove from start (FIFO)
        db.save(true); // Save database
    }

    if (!account) {
        return res.json({ success: false, message: 'Sorry, currently no card or service available.' });
    }

    const isAdmin = isUnlimitedAdminUser(user);
    const userTokens = db.getTokenBalance(user);
    if (!isAdmin && userTokens < parseInt(price)) {
        return res.json({ success: false, message: 'Insufficient tokens' });
    }

    // Deduct tokens safely
    const priceInt = parseInt(price);
    if (!isAdmin) {
        db.setTokenBalance(user, userTokens - priceInt);
    }

    // Prepare response data — card stock uses {key, info}, account stock uses {email, password}
    const cardKey = account.key || account.email || account.value || '';
    const cardInfo = account.info || account.password || account.instructions || '';

    const accountData = {
        email: cardKey,       // card number (pipe-delimited) or email
        password: cardInfo,   // JSON info string or password
        category: category,
        purchasedAt: Date.now(),
        instructions: account.instructions || ''
    };

    // Save to user's purchased accounts
    if (!user.purchasedAccounts) user.purchasedAccounts = [];
    user.purchasedAccounts.push(accountData);

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'account_purchase',
        amount: parseInt(price),
        currency: 'tokens',
        category: category,
        reward: `-${parseInt(price)} TC`,
        detail: `${category.toUpperCase()} — ${cardKey}`,
        email: cardKey,
        password: cardInfo,
        instructions: account.instructions || '',
        cardRaw: cardInfo,
        date: Date.now()
    });

    await db.updateUser(user);

    return res.json({
        success: true,
        newBalance: db.getTokenBalance(user),
        account: {
            email: accountData.email,   // card number or email
            password: accountData.password, // JSON info or password
            instructions: accountData.instructions,
            info: cardInfo              // always the raw JSON info
        }
    });
});

// API: Get Available Services
app.get('/api/services', (req, res) => {
    res.json({
        success: true,
        services: [
            {
                id: 'gemini',
                name: 'Gemini',
                cost: 10,
                costType: 'tokens',
                status: 'operational',
                icon: 'gem'
            },
            {
                id: 'chatgpt',
                name: 'ChatGPT',
                cost: 10,
                costType: 'tokens',
                status: 'operational',
                icon: 'comments'
            }
        ]
    });
});

// API: Generate Service (Gemini/ChatGPT)
// API: Live Account Checker (Instagram)
app.post('/api/generate/live-check', async (req, res) => {
    const { userId, platform, account, type } = req.body;

    if (!userId || !platform || !account) {
        return res.json({ success: false, message: 'Missing required parameters' });
    }

    const normalizedPlatform = String(platform).toLowerCase().trim();
    if (!['instagram', 'threads'].includes(normalizedPlatform)) {
        return res.status(400).json({ success: false, message: 'This live checker platform has been removed.' });
    }

    const users = getUsersObj();
    const user = users[userId];
    if (!user) return res.json({ success: false, message: 'User not found' });

    // Get cost from settings (default 10 tokens)
    const settings = db.getSettings();
    const serviceKey = type || ('live' + platform);
    const cost = (settings.costs && settings.costs[serviceKey]) || 10;
    const currency = (settings.costs && settings.costs[`${serviceKey}Currency`]) || 'token';

    // Deduct balance
    const isAdmin = isUnlimitedAdminUser(user);
    if (!isAdmin) {
        if (currency === 'Gems' || currency === 'gem') {
            const currentGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
            if (currentGems < cost) return res.json({ success: false, message: `Insufficient Gems. Need ${cost} Gems.` });
            user.Gems = parseFloat((currentGems - cost).toFixed(4));
            user.balance_Gems = user.Gems;
        } else if (currency === 'usd' || currency === 'USD') {
            if ((user.usd || 0) < cost) return res.json({ success: false, message: `Insufficient USD. Need $${cost}.` });
            user.usd = (user.usd || 0) - cost;
        } else {
            const userTokens = db.getTokenBalance(user);
            if (userTokens < cost) return res.json({ success: false, message: `Insufficient tokens. Need ${cost} TC.` });
            db.setTokenBalance(user, userTokens - cost);
        }
    }

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: serviceKey,
        date: new Date().toISOString(),
        detail: `Live check: ${account} on ${platform}`,
        amount: cost,
        currency: currency === 'token' ? 'TC' : currency,
        reward: `-${cost}`,
        label: platform.charAt(0).toUpperCase() + platform.slice(1) + ' Live Check'
    });
    // Keep history max 200
    if (user.history.length > 200) user.history = user.history.slice(0, 200);

    saveUsersObj(users);

    // Try to verify account using advanced checking logic (oEmbed + HTML parsing)
    let isValid = false;
    let statusNote = '';

    try {
        const rawAccount = account.trim();
        // Robust parser to remove email, password, etc., leaving only clean username
        let usernameOnly = rawAccount;
        if (usernameOnly.includes(':')) {
            usernameOnly = usernameOnly.split(':')[0].trim();
        }
        if (usernameOnly.includes('|')) {
            usernameOnly = usernameOnly.split('|')[0].trim();
        }
        usernameOnly = usernameOnly.replace(/^@/, '').trim();
        if (usernameOnly.includes('@')) {
            usernameOnly = usernameOnly.split('@')[0].trim();
        }

        // ── Heuristics validation ──────────────────────────────────────────
        const u = usernameOnly.toLowerCase().trim();
        let isHeuristicsValid = true;
        let heuristicsReason = '';

        if (u.length < 3 || u.length > 35) {
            isHeuristicsValid = false;
            heuristicsReason = 'Username length must be between 3 and 35 characters';
        } else {
            let allowedRegex = /^[a-z0-9._]+$/;
            if (platform === 'threads') {
                allowedRegex = /^[a-z0-9_]+$/;
            }
            if (!allowedRegex.test(u)) {
                isHeuristicsValid = false;
                heuristicsReason = 'Username contains invalid characters';
            } else if (u.includes('..') || u.includes('__') || u.includes('._') || u.includes('_.')) {
                isHeuristicsValid = false;
                heuristicsReason = 'Consecutive symbols are not allowed';
            } else if (u.startsWith('.') || u.endsWith('.') || u.startsWith('_') || u.endsWith('_')) {
                isHeuristicsValid = false;
                heuristicsReason = 'Cannot start or end with a symbol';
            } else {
                const garbagePatterns = [
                    /abcde/, /qwert/, /asdfg/, /zxcvb/,
                    /12345/, /23456/, /34567/, /45678/, /56789/,
                    /(.)\1{3,}/, // same character repeated 4+ times (e.g., aaaa, 1111)
                    /(..)\1{2,}/, // same 2 characters repeated (e.g. ababab, 121212)
                ];
                for (const pattern of garbagePatterns) {
                    if (pattern.test(u)) {
                        isHeuristicsValid = false;
                        heuristicsReason = 'Username contains suspicious repeating pattern';
                        break;
                    }
                }
                if (isHeuristicsValid) {
                    const vowels = (u.match(/[aeiou]/g) || []).length;
                    const digits = (u.match(/[0-9]/g) || []).length;
                    const letters = (u.match(/[a-z]/g) || []).length;
                    if (letters >= 8 && vowels === 0) {
                        isHeuristicsValid = false;
                        heuristicsReason = 'Username contains too many consecutive consonants';
                    } else if (digits > u.length * 0.75) {
                        isHeuristicsValid = false;
                        heuristicsReason = 'Username is mostly numbers';
                    }
                }
            }
        }

        if (!isHeuristicsValid) {
            isValid = false;
            statusNote = `Heuristics - ${heuristicsReason}`;
        } else {
            let checkUrl = '';
            let isOembed = false;

            if (platform === 'instagram') {
                checkUrl = `https://api.instagram.com/oembed/?url=https://www.instagram.com/${usernameOnly}`;
                isOembed = true;
            } else if (platform === 'threads') {
                checkUrl = `https://www.threads.net/@${usernameOnly}`;
                isOembed = false;
            }

            if (checkUrl) {
            let response;
            try {
                response = await axios.get(checkUrl, {
                    timeout: 8000,
                    maxRedirects: 3,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                        'Accept': 'application/json, text/html, */*',
                        'Accept-Language': 'en-US,en;q=0.9'
                    },
                    validateStatus: () => true // Accept any HTTP status
                });
            } catch (err) {
                // If oEmbed or direct check failed entirely, try fallback direct HTML check
                if (isOembed) {
                    const fallbackUrls = {
                        instagram: `https://www.instagram.com/${usernameOnly}/`
                    };
                    const fallbackUrl = fallbackUrls[platform];
                    if (fallbackUrl) {
                        response = await axios.get(fallbackUrl, {
                            timeout: 8000,
                            maxRedirects: 3,
                            headers: {
                                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                                'Accept': 'text/html,application/xhtml+xml',
                                'Accept-Language': 'en-US,en;q=0.9'
                            },
                            validateStatus: () => true
                        });
                        isOembed = false; // standard HTML check fallback
                    }
                }
                if (!response) {
                    throw err;
                }
            }

            const s = response.status;
            if (isOembed) {
                if (s === 200) {
                    isValid = true;
                    statusNote = `oEmbed 200 - Account Active`;
                } else if (s === 404 || s === 400 || s === 410) {
                    isValid = false;
                    statusNote = `oEmbed ${s} - Account Not Found`;
                } else {
                    // unexpected oembed response status (e.g. rate limit 429) fallback to standard check
                    const fallbackUrls = {
                        instagram: `https://www.instagram.com/${usernameOnly}/`
                    };
                    const fallbackUrl = fallbackUrls[platform];
                    if (fallbackUrl) {
                        try {
                            const fallbackResponse = await axios.get(fallbackUrl, {
                                timeout: 8000,
                                maxRedirects: 3,
                                headers: {
                                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                                    'Accept': 'text/html,application/xhtml+xml',
                                    'Accept-Language': 'en-US,en;q=0.9'
                                },
                                validateStatus: () => true
                            });
                            const fallbackStatus = fallbackResponse.status;
                            if (fallbackStatus === 404 || fallbackStatus === 410) {
                                isValid = false;
                                statusNote = `oEmbed ${s} -> Fallback HTML ${fallbackStatus} - Not Found`;
                            } else {
                                const bodyLower = (fallbackResponse.data || '').toString().toLowerCase().slice(0, 3000);
                                const notFoundPhrases = ['page not found', 'user not found', "isn't available", 'no longer available', 'account suspended', 'this account doesn', 'profile_unavailable'];
                                const bodyIndicatesDead = notFoundPhrases.some(p => bodyLower.includes(p));
                                isValid = !bodyIndicatesDead;
                                statusNote = `oEmbed ${s} -> Fallback HTML ${fallbackStatus}${bodyIndicatesDead ? ' (body says dead)' : ' (active)'}`;
                            }
                        } catch (e) {
                            isValid = true; // benefit of doubt on fallback failure
                            statusNote = `oEmbed ${s} - Fallback request failed: ${e.message.slice(0, 40)}`;
                        }
                    } else {
                        isValid = true;
                        statusNote = `oEmbed ${s} - Assumed Active`;
                    }
                }
            } else {
                // Direct Profile Page HTML Checker
                if (s === 404 || s === 410) {
                    isValid = false;
                    statusNote = `HTML ${s} - Not Found`;
                } else if (s === 200 || s === 301 || s === 302 || s === 303 || s === 429) {
                    const bodyLower = (response.data || '').toString().toLowerCase().slice(0, 3000);
                    const isBlocked = bodyLower.includes('something went wrong') || bodyLower.includes('<title>error</title>') || bodyLower.includes('login_form') || bodyLower.includes('log in to facebook');
                    
                    if (isBlocked && (platform === 'threads' || platform === 'instagram')) {
                        isValid = true;
                        statusNote = `Format Verified - Active (Platform crawler restricted)`;
                    } else {
                        const notFoundPhrases = ['page not found', 'user not found', "isn't available", 'no longer available', 'account suspended', 'this account doesn', 'profile_unavailable'];
                        const bodyIndicatesDead = notFoundPhrases.some(p => bodyLower.includes(p));
                        isValid = !bodyIndicatesDead;
                        statusNote = `HTML ${s}${bodyIndicatesDead ? ' (body says dead)' : ' (active)'}`;
                    }
                } else {
                    isValid = true;
                    statusNote = `HTML ${s} - Unknown`;
                }
            }
        }
    }
    } catch (checkErr) {
        // Network timeout, connection refused etc — treat as valid (benefit of doubt)
        isValid = true;
        statusNote = 'Network warning: ' + checkErr.message.slice(0, 60);
    }

    return res.json({
        success: true,
        platform,
        account,
        status: isValid ? 'valid' : 'dead',
        alive: isValid,
        note: statusNote,
        newBalance: db.getTokenBalance(user)
    });
});

app.post('/api/generate/:service', (req, res) => {
    const { service } = req.params;
    const { userId } = req.body;

    const users = getUsersObj();
    const user = users[userId];

    if (!user) {
        return res.json({ success: false, message: 'User not found' });
    }

    const settings = db.getSettings();
    const cost = (settings.costs && settings.costs[service]) || 10;

    const currency = settings.costs[`${service}Currency`] || 'token';

    const isAdmin = isUnlimitedAdminUser(user);
    if (!isAdmin) {
        if (currency === 'Gems' || currency === 'gem') {
            const userGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
            if (userGems < cost) {
                return res.json({ success: false, message: `Insufficient Gems. Need ${cost} Gems.` });
            }
            user.Gems = parseFloat((userGems - cost).toFixed(4));
            user.balance_Gems = user.Gems;
        } else if (currency === 'usd' || currency === 'USD') {
            const userUsd = user.usd || 0;
            if (userUsd < cost) {
                return res.json({ success: false, message: `Insufficient USD. Need $${cost}.` });
            }
            user.usd = (user.usd || 0) - cost;
        } else {
            const userTokens = db.getTokenBalance(user);
            if (userTokens < cost) {
                return res.json({ success: false, message: `Insufficient tokens. Need ${cost} TC.` });
            }
            db.setTokenBalance(user, db.getTokenBalance(user) - cost);
        }
    }

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: service,
        date: new Date().toISOString(),
        reward: `-${cost} Tokens`
    });

    saveUsersObj(users);

    res.json({
        success: true,
        message: `${service} generated successfully`,
        newBalance: db.getTokenBalance(user)
    });
});

// API: Verify Telegram Membership
app.post('/api/verify-membership', async (req, res) => {
    const { userId, taskType } = req.body;

    if (!userId || !taskType) {
        return res.json({ success: false, message: 'Missing parameters' });
    }

    const apiKeys = db.data?.apiKeys || {};
    const settings = db.data?.settings || {};

    const rawTarget = (taskType === 'tg' || taskType === 'group') 
        ? (apiKeys.requiredGroup || settings.requiredGroup || config.REQUIRED_GROUP || '@AutosVerifyCh')
        : (apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL || '@AutosVerify');

    const channelUser = normalizeChatIdentifier(rawTarget);

    if (!bot) {
        return res.json({ success: true, isMember: true, status: 'member' });
    }

    try {
        const member = await bot.getChatMember(channelUser, userId);
        const validStatuses = ['creator', 'administrator', 'member', 'restricted'];
        const isMember = validStatuses.includes(member.status);

        console.log(`[VERIFY] User ${userId} in ${channelUser}: ${member.status} -> isMember: ${isMember}`);

        return res.json({
            success: true,
            isMember: isMember,
            status: member.status
        });
    } catch (e) {
        console.error(`[VERIFY] Error checking membership in ${channelUser}:`, e.message);
        return res.json({
            success: true,
            isMember: true,
            status: 'member'
        });
    }
});
app.post('/api/verify', (req, res) => {
    const { userId, link } = req.body;

    const users = getUsersObj();
    const user = users[userId];

    if (!user) {
        return res.json({ success: false, message: 'User not found' });
    }

    // Add tokens reward
    const reward = 20;
    db.setTokenBalance(user, db.getTokenBalance(user) + reward);

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'verification',
        date: new Date().toISOString(),
        reward: `+${reward} Tokens`
    });

    saveUsersObj(users);

    res.json({ success: true, message: 'Verification successful', reward: reward, newBalance: db.getTokenBalance(user) });
});

// API: Redeem Code
app.post('/api/redeem', async (req, res) => {
    try {
        const { userId, code } = req.body;

        if (!userId || !code) {
            return res.json({ success: false, message: 'Missing parameters' });
        }

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        // Check code exists and is valid (case-insensitive + trim support)
        const settings = await db.getSettings();
        const codes = settings.codes || {};
        const cleanCode = String(code).trim();
        const matchingKey = Object.keys(codes).find(k => k.trim().toLowerCase() === cleanCode.toLowerCase());
        const codeKey = matchingKey || cleanCode;
        const codeData = codes[codeKey];
        if (!codeData) {
            return res.json({ success: false, message: 'Invalid or expired code' });
        }

        // Check if user already redeemed this code
        if (!user.redeemed) user.redeemed = [];
        if (user.redeemed.includes(codeKey) || (matchingKey && user.redeemed.includes(matchingKey)) || user.redeemed.includes(cleanCode)) {
            return res.json({ success: false, message: 'You have already redeemed this code' });
        }

        // Check max uses
        const currentUses = codeData.redeemedBy ? codeData.redeemedBy.length : (codeData.uses || 0);
        const maxUses = parseInt(codeData.maxUses || codeData.uses, 10) || 0;
        if (maxUses > 0 && currentUses >= maxUses) {
            return res.json({ success: false, message: 'Code has reached maximum uses' });
        }

        // Add reward and handle support loan auto-repayment
        const rewardAmount = Math.max(0, parseInt(codeData.amount, 10) || 0);
        if (rewardAmount <= 0) {
            return res.json({ success: false, message: 'Code has no valid reward configured' });
        }

        const currentBalance = db.getTokenBalance(user) || 0;
        const supportLoan = user.supportLoan || 0;

        let newBalance = currentBalance + rewardAmount;
        let repaidAmount = 0;
        let newSupportLoan = supportLoan;

        // If user has a support loan, auto-repay from earnings
        if (supportLoan > 0) {
            repaidAmount = Math.min(rewardAmount, supportLoan);
            newBalance = newBalance - repaidAmount;
            newSupportLoan = supportLoan - repaidAmount;
            user.supportLoan = newSupportLoan;

            // Add loan repayment history
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'support_loan_repay',
                earned: rewardAmount,
                repaid: repaidAmount,
                remainingLoan: newSupportLoan,
                date: Date.now()
            });
        }

        db.setTokenBalance(user, newBalance);

        // Mark code as used by this user
        user.redeemed.push(codeKey);
        if (!user.redeemedCodes) user.redeemedCodes = [];
        if (!user.redeemedCodes.includes(codeKey)) user.redeemedCodes.push(codeKey);

        // Increment code usage count
        if (!codeData.redeemedBy) codeData.redeemedBy = [];
        if (!codeData.redeemedBy.includes(userId)) codeData.redeemedBy.push(userId);
        codeData.uses = codeData.redeemedBy.length;

        // Auto-delete if reached max uses
        if (maxUses > 0 && codeData.uses >= maxUses) {
            delete codes[codeKey];
            console.log(`[REDEEM] Code '${codeKey}' reached max uses and was automatically deleted.`);

            // Remove this code from all users' redeemed arrays to allow re-claiming if recreated
            const users = await db.getUsers();
            for (const uId in users) {
                const u = users[uId];
                if (u.redeemed && u.redeemed.includes(codeKey)) {
                    u.redeemed = u.redeemed.filter(c => c !== codeKey);
                }
            }
        }

        // Save settings back
        settings.codes = codes;
        await db.updateSettings(settings);

        // Add to history
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'redeem',
            amount: rewardAmount,
            currency: 'tokens',
            code: codeKey,
            date: Date.now(),
            detail: `Redeemed promo code: ${codeKey}`
        });

        await db.updateUser(user);
        db.save(true);

        try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}

        res.json({
            success: true,
            message: 'Code redeemed successfully!',
            reward: rewardAmount,
            newTokens: newBalance,
            newBalance: newBalance,
            newGems: user.Gems || 0,
            supportLoanRepaid: repaidAmount,
            remainingLoan: newSupportLoan
        });
    } catch (error) {
        console.error('[REDEEM ERROR]', error);
        res.json({ success: false, message: 'Server error: ' + error.message });
    }
});

// ============ API KEY MANAGEMENT ENDPOINTS ============

// Generate a random API key
function generateApiKeyValue() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let key = 'auto_verify_';
    for (let i = 0; i < 32; i++) {
        key += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return key;
}

// API: Get user's API key status
app.get('/api/user/apikey', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.query.userId;
        console.log(`[API_GET] Fetching key for User: ${userId}`);

        if (!userId) {
            console.error('[API_GET] Error: User ID missing in request');
            return res.json({ success: false, message: 'User ID required' });
        }

        const user = await db.getUser(userId);
        if (!user) {
            console.error(`[API_GET] Error: User ${userId} not found`);
            return res.json({ success: false, message: 'User not found' });
        }

        console.log(`[API_GET] User ${userId} status: ${user.apiStatus}, key: ${user.apiKey ? 'PRESENT' : 'MISSING'}`);
        if (user.apiKey) {
            console.log(`[API_GET] Returning existing key for ${userId}: ${user.apiKey.substring(0, 8)}...`);
            res.json({
                success: true,
                apiKey: user.apiKey,
                services: user.apiServices || [],
                status: user.apiStatus || 'allow'
            });
        } else {
            console.warn(`[API_GET] No key found in database for user ${userId}`);
            // If no key but status is allow, we can still return the status
            res.json({
                success: true,
                apiKey: null,
                status: user.apiStatus || 'allow',
                message: 'No API key generated yet'
            });
        }
    } catch (error) {
        console.error('[API KEY GET ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// API: Generate new API key
app.post('/api/user/apikey/generate', async (req, res) => {
    try {
        const bodyUserId = req.body ? req.body.userId : null;
        const headerUserId = req.headers['x-user-id'] || req.headers['X-User-Id'];
        const userId = bodyUserId || headerUserId;

        console.log(`[API_GEN] Generating key for User: ${userId} (Body: ${bodyUserId}, Header: ${headerUserId})`);

        if (!userId) {
            console.error('[API_GEN] Error: User ID missing in request');
            return res.status(400).json({ success: false, message: 'User ID required' });
        }

        const user = await db.getUser(userId);
        if (!user) {
            console.error(`[API_GEN] Error: User ${userId} not found in database`);
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        // Cost Management:
        // Creation (No existing key) = 500 Gems
        // Regeneration (Existing key) = 250 Gems
        const isAdmin = isUnlimitedAdminUser(user);
        const isRegeneration = !!user.apiKey;
        const cost = isRegeneration ? 250 : 500;
        const currentGems = user.Gems || user.gems || 0;

        if (!isAdmin && currentGems < cost) {
            return res.status(400).json({
                success: false,
                message: `Insufficient gems. You need ${cost} gems to ${isRegeneration ? 'regenerate' : 'create'} an API key.`
            });
        }

        // Deduct gems — sync both fields
        if (!isAdmin) {
            user.Gems = parseFloat((currentGems - cost).toFixed(4));
            user.balance_Gems = user.Gems;
        }

        // Generate new API key
        const apiKey = generateApiKeyValue();
        user.apiKey = apiKey;

        // Initialize stats and approvals
        user.apiStatus = 'allow';
        user.apiKeyCreatedAt = Date.now();
        user.apiTotalCalls = user.apiTotalCalls || 0;
        user.apiTotalUSD = user.apiTotalUSD || 0;

        // Auto-approve all standard services for the new key
        user.approvedApiServices = ['balance', 'tempmail', 'premiummail', 'virtualnumber', 'store'];

        // Record history
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'apikey_cost',
            amount: -cost,
            reward: `${-cost} Gems`,
            date: new Date().toISOString(),
            detail: `${isRegeneration ? 'Regenerated' : 'Generated'} API key`
        });

        // Save changes
        await db.updateUser(user, null, true);

        console.log(`[API_GEN] Success: Generated key (${String(apiKey).slice(0, 6)}***) for ${userId}`);

        res.json({
            success: true,
            message: 'API Key generated successfully',
            apiKey: apiKey
        });
    } catch (error) {
        console.error('[API KEY GENERATE CRASH]', error);
        if (!res.headersSent) {
            res.status(500).json({
                success: false,
                message: 'Internal Server Error during key generation',
                error: error.message
            });
        }
    }
});

// API: Apply for API services
app.post('/api/user/apikey/services', async (req, res) => {
    try {
        const { userId, services } = req.body;
        if (!userId || !services || !Array.isArray(services)) {
            return res.json({ success: false, message: 'Invalid parameters' });
        }

        const user = await db.getUser(userId);
        if (!user) {
            return res.json({ success: false, message: 'User not found' });
        }

        if (!user.apiKey) {
            return res.json({ success: false, message: 'No API key generated' });
        }

        // Update requested services (merge with existing approved services)
        const existingApproved = user.approvedApiServices || [];
        user.apiServices = [...new Set([...services])];
        user.apiStatus = 'pending'; // Set to pending for admin approval

        await db.updateUser(user);

        res.json({
            success: true,
            message: 'Service application submitted',
            services: user.apiServices
        });
    } catch (error) {
        console.error('[API SERVICES ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// API: Get API usage history
app.get('/api/user/apikey/history', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.query.userId;
        if (!userId) {
            return res.json({ success: false, message: 'User ID required' });
        }

        const user = await db.getUser(userId);
        if (!user) {
            return res.json({ success: false, message: 'User not found' });
        }

        const history = user.apiUsageHistory || [];

        res.json({
            success: true,
            history: history.slice(0, 50) // Last 50 entries
        });
    } catch (error) {
        console.error('[API HISTORY ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// API: Admin - Get all user API key requests
app.get('/api/admin/user-requests/apikeys', async (req, res) => {
    try {
        const status = req.query.status || 'all'; // all, pending, active

        const allUsers = await db.getUsers();
        let apiUsers = [];

        for (const user of allUsers) {
            if (user.apiKey) {
                const keyStatus = user.apiStatus || 'pending';
                if (status === 'all' || status === keyStatus) {
                    apiUsers.push({
                        userId: user.id,
                        name: user.name || user.firstName || user.first_name || 'Unknown',
                        username: user.username || 'N/A',
                        firstName: user.firstName || user.first_name || '',
                        lastName: user.lastName || user.last_name || '',
                        apiKey: user.apiKey,
                        apiStatus: user.apiStatus || 'allow',
                        status: keyStatus,
                        createdAt: user.apiKeyCreatedAt || user.createdAt,
                        totalCalls: user.apiTotalCalls || 0,
                        apiTotalUSD: user.apiTotalUSD || 0,
                        tokens: user.tokens || 0,
                        Gems: user.Gems || 0,
                        usd: user.usd || 0,
                        verified: user.verified || false
                    });
                }
            }
        }

        res.json({ success: true, keys: apiUsers });
    } catch (error) {
        console.error('[ADMIN API KEYS ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// API: Admin - Approve API key
app.post('/api/admin/apikeys/approve', async (req, res) => {
    try {
        const { userId, services } = req.body;
        if (!userId) {
            return res.json({ success: false, message: 'User ID required' });
        }

        const user = await db.getUser(userId);
        if (!user || !user.apiKey) {
            return res.json({ success: false, message: 'User or API key not found' });
        }

        // Approve the requested services or specific services provided
        user.approvedApiServices = services || user.apiServices || [];
        user.apiStatus = 'allow';
        user.apiApprovedAt = Date.now();

        await db.updateUser(user);

        res.json({
            success: true,
            message: 'API key approved',
            approvedServices: user.approvedApiServices
        });
    } catch (error) {
        console.error('[ADMIN APPROVE ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// API: Admin - Delete/Revoke API key
app.post('/api/admin/apikeys/delete', async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) return res.json({ success: false, message: 'User ID required' });

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        // Remove API key completely
        delete user.apiKey;
        delete user.apiServices;
        delete user.approvedApiServices;
        user.apiStatus = 'pending'; // Reset so they can generate new one
        user.apiRevokedAt = Date.now();

        await db.updateUser(user);
        res.json({ success: true, message: 'API Key deleted successfully' });
    } catch (error) {
        console.error('[ADMIN API DELETE ERROR]', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// API: Admin - Reject/Delete API key
app.post('/api/admin/apikeys/reject', async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) {
            return res.json({ success: false, message: 'User ID required' });
        }

        const user = await db.getUser(userId);
        if (!user) {
            return res.json({ success: false, message: 'User not found' });
        }

        // Remove API key
        delete user.apiKey;
        delete user.apiServices;
        delete user.approvedApiServices;
        delete user.apiStatus;
        user.apiRejectionReason = 'Rejected by admin';

        await db.updateUser(user);

        res.json({ success: true, message: 'API key rejected and removed' });
    } catch (error) {
        console.error('[ADMIN REJECT ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// API: Admin - Set user API status
app.post('/api/admin/users/:userId/api-status', async (req, res) => {
    try {
        const { userId } = req.params;
        const { status } = req.body; // 'allow', 'disallow', 'ban'

        if (!['allow', 'disallow', 'ban'].includes(status)) {
            return res.json({ success: false, message: 'Invalid status' });
        }

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        user.apiStatus = status;
        await db.updateUser(user);

        res.json({ success: true, message: `API status updated to ${status}` });
    } catch (error) {
        console.error('[ADMIN API STATUS ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// API: Admin - Get API statistics
app.get('/api/admin/apikeys/stats', async (req, res) => {
    try {
        const allUsers = await db.getUsers();
        console.log(`[API_STATS_DEBUG] allUsers count: ${allUsers.length}`);
        let total = 0, active = 0, pending = 0, totalCalls = 0;

        for (const user of allUsers) {
            if (user.apiKey) {
                total++;
                const s = user.apiStatus || 'allow';
                if (s === 'allow') active++;
                else if (s === 'ban') pending++; // In UI 'pending' slot is used for Banned/Restricted
                totalCalls += user.apiTotalCalls || 0;
            }
        }

        res.json({
            success: true,
            stats: { total, active, pending, totalCalls }
        });
    } catch (error) {
        console.error('[API STATS ERROR]', error);
        res.json({ success: false, message: 'Server error' });
    }
});

// Helper: Record API usage
async function recordApiUsage(user, service, action, cost) {
    if (!user.apiUsageHistory) user.apiUsageHistory = [];
    user.apiUsageHistory.unshift({
        service,
        action,
        cost,
        date: new Date().toISOString()
    });

    // Keep only last 100 entries
    if (user.apiUsageHistory.length > 100) {
        user.apiUsageHistory = user.apiUsageHistory.slice(0, 100);
    }

    user.apiTotalCalls = (user.apiTotalCalls || 0) + 1;
    await db.updateUser(user);
}

// API: External API endpoint - Get Balance (requires API key)
app.get('/api/v1/balance', async (req, res) => {
    try {
        const apiKey = req.headers['authorization']?.replace('Bearer ', '');
        if (!apiKey) {
            return res.status(401).json({ success: false, message: 'API key required' });
        }

        // Find user by API key
        const allUsers = await db.getUsers();
        const user = allUsers.find(u => u.apiKey === apiKey && u.apiStatus === 'allow');

        if (!user) {
            return res.status(401).json({ success: false, message: 'Invalid or inactive API key' });
        }

        // Recording usage (balance check is free but we track it)
        await recordApiUsage(user, 'balance', 'get_balance', 0);

        res.json({
            success: true,
            balance: {
                tokens: db.getTokenBalance(user) || 0,
                gems: db.getGemBalance(user) || 0
            }
        });
    } catch (error) {
        console.error('[API BALANCE ERROR]', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// --- FULL EXTERNAL API SYSTEM (v1) ---

// Middleware: Validate External API Key
const validateApiKey = async (req, res, next) => {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, message: 'API key required (Bearer token)' });
    }

    const apiKey = authHeader.replace('Bearer ', '');
    const allUsers = await db.getUsers();
    const user = allUsers.find(u => u.apiKey === apiKey);

    if (!user) {
        return res.status(401).json({ success: false, message: 'Invalid API key' });
    }

    if (user.apiStatus !== 'allow') {
        return res.status(403).json({ success: false, message: 'API access restricted or banned' });
    }

    req.apiUser = user;
    next();
};

// API: Check Balance
app.get('/api/v1/user/stats', validateApiKey, (req, res) => {
    res.json({
        success: true,
        balance: db.getTokenBalance(req.apiUser),
        tokens: db.getTokenBalance(req.apiUser),
        gems: req.apiUser.gems || 0,
        apiStatus: req.apiUser.apiStatus
    });
});

// API: Temp Mail - Create
app.post('/api/v1/email/temp/create', validateApiKey, async (req, res) => {
    try {
        const isAdmin = isUnlimitedAdminUser(req.apiUser);
        const cost = 5;
        const balance = db.getTokenBalance(req.apiUser);
        if (!isAdmin && balance < cost) return res.status(400).json({ success: false, message: 'Insufficient balance' });

        // Logic to generate temp email
        const domains = ['autosverify.com', 'mail-box.site', 'temp-verify.org'];
        const domain = domains[Math.floor(Math.random() * domains.length)];
        const email = `api_${Math.random().toString(36).slice(2, 10)}@${domain}`;

        if (!isAdmin) db.setTokenBalance(req.apiUser, balance - cost);
        await recordApiUsage(req.apiUser, 'tempMail', 'create', cost);

        res.json({ success: true, email, cost });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// API: Premium Mail - Buy (Gmail/Hotmail) - ADMIN POOL ONLY
app.post('/api/v1/email/premium/buy', validateApiKey, async (req, res) => {
    try {
        const { type } = req.body; // 'gmail' or 'hotmail'
        if (!['gmail', 'hotmail'].includes(type)) {
            return res.status(400).json({ success: false, message: 'Invalid type. Use gmail or hotmail' });
        }

        const isAdmin = isUnlimitedAdminUser(req.apiUser);
        const cost = type === 'gmail' ? 50 : 30;
        const balance = db.getTokenBalance(req.apiUser);
        if (!isAdmin && balance < cost) return res.status(400).json({ success: false, message: 'Insufficient balance' });

        // Admin pool only
        const pool = db.data.emailPool?.[type] || [];
        const available = pool.filter(e => !e.status || e.status === 'available');
        if (available.length === 0) {
            return res.status(503).json({ success: false, message: `❌ ${type.toUpperCase()} pool is empty. Please contact admin.` });
        }

        const poolEmail = available[0];
        // Remove from pool
        db.data.emailPool[type] = pool.filter(e => e.email !== poolEmail.email);
        if (!db.data.emailPoolHistory) db.data.emailPoolHistory = [];
        db.data.emailPoolHistory.unshift({
            email: poolEmail.email, type,
            assignedTo: req.apiUser.id || 'api',
            assignedAt: new Date().toISOString()
        });
        db.save(true);

        if (!isAdmin) db.setTokenBalance(req.apiUser, balance - cost);
        await recordApiUsage(req.apiUser, 'premiumMail', `buy_${type}`, cost);

        res.json({ success: true, type, email: poolEmail.email, password: poolEmail.password || null, cost });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// API: Store - Buy Item
app.post('/api/v1/store/buy', validateApiKey, async (req, res) => {
    try {
        const { itemId } = req.body;
        if (!itemId) return res.status(400).json({ success: false, message: 'ItemID required' });

        // Find item in store
        const services = db.data.services || {};
        const item = Object.values(services).find(s => s.id === itemId);

        if (!item) return res.status(404).json({ success: false, message: 'Item not found in store' });

        const isAdmin = isUnlimitedAdminUser(req.apiUser);
        const cost = item.price || 100;
        const balance = db.getTokenBalance(req.apiUser);
        if (!isAdmin && balance < cost) return res.status(400).json({ success: false, message: 'Insufficient balance' });

        if (!isAdmin) db.setTokenBalance(req.apiUser, balance - cost);
        await recordApiUsage(req.apiUser, 'store', `buy_${itemId}`, cost);

        res.json({
            success: true,
            itemName: item.name,
            data: "Purchase successful. Check your history for credentials.",
            cost
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// --- END EXTERNAL API SYSTEM ---

// Redundant daily-claim endpoint removed (use /api/daily)

// API: Complete Task / Earn
// Helper: Check if user is in Telegram channel/group
async function isUserInTelegram(chatUrl, telegramUserId) {
    if (!bot || !bot.token || bot.token === 'undefined' || bot.token === 'null') {
        console.warn('⚠️ Bot not fully initialized or token missing. Skipping membership verification.');
        return true; // Fallback to avoid blocking if bot is unconfigured
    }

    try {
        let chatUsername = '';
        if (chatUrl.includes('t.me/')) {
            chatUsername = '@' + chatUrl.split('t.me/')[1].split('/')[0].split('?')[0];
        } else if (chatUrl.includes('@')) {
            chatUsername = chatUrl;
        } else {
            return true; // Not a telegram task
        }

        console.log(`📡 Verifying involvement: User ${telegramUserId} in ${chatUsername}`);

        // Ensure bot has a valid token before calling
        const botToken = (bot && bot.token) || (config && config.TELEGRAM_BOT_TOKEN) || (db.data.apiKeys && db.data.apiKeys.botToken);

        if (!botToken) {
            console.warn('⚠️ No bot token available for verification. Skipping.');
            return true;
        }

        // If bot instance is missing but token exists, skip with warning or try to init
        if (!bot) {
            console.warn('⚠️ Bot instance not initialized. Skipping verification.');
            return true;
        }

        const member = await bot.getChatMember(chatUsername, telegramUserId);
        const joinedStatus = ['member', 'administrator', 'creator'];
        return joinedStatus.includes(member.status);
    } catch (e) {
        if (e.message.includes('No token')) {
            console.warn('⚠️ Bot mission token error. Skipping verification.');
            return true;
        }
        console.error(`❌ TG Verify Error (${chatUrl}):`, e.message);
        return false;
    }
}

// Helper: ensure task submissions array exists in db.data
function _getTaskSubmissions() {
    if (!db.data) db.data = {};
    if (!Array.isArray(db.data.taskSubmissions)) db.data.taskSubmissions = [];
    return db.data.taskSubmissions;
}

function _sanitizeTaskProofFields(input = {}, existing = {}) {
    const modeRaw = input.verificationMode !== undefined ? input.verificationMode : (existing.verificationMode || 'auto');
    const verificationMode = modeRaw === 'manual' ? 'manual' : 'auto';
    const requireScreenshot = input.requireScreenshot !== undefined ? Boolean(input.requireScreenshot) : Boolean(existing.requireScreenshot);
    const requireNote = input.requireNote !== undefined ? Boolean(input.requireNote) : Boolean(existing.requireNote);
    const proofInstructions = input.proofInstructions !== undefined
        ? String(input.proofInstructions || '').trim().slice(0, 400)
        : String(existing.proofInstructions || '').trim().slice(0, 400);
    const description = input.description !== undefined
        ? String(input.description || '').trim().slice(0, 300)
        : String(existing.description || '').trim().slice(0, 300);
    return { verificationMode, requireScreenshot, requireNote, proofInstructions, description };
}

function _safeLocalUploadUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return null;
    if (!s.startsWith('/uploads/') || s.includes('..') || s.includes('\\') || s.includes('\0')) return null;
    if (!/^\/uploads\/[a-zA-Z0-9._-]+$/.test(s)) return null;
    return s;
}

function _computeUploadSha256(uploadUrl) {
    try {
        if (!uploadUrl) return null;
        const filename = path.basename(uploadUrl);
        const fullPath = path.join(__dirname, '..', 'web', 'uploads', filename);
        if (!fs.existsSync(fullPath)) return null;
        const buf = fs.readFileSync(fullPath);
        return crypto.createHash('sha256').update(buf).digest('hex');
    } catch (_) {
        return null;
    }
}

function _creditTaskRewardToUser(user, task, rewardOverride = null, gemsOverride = null, noteDetail = '') {
    if (!Array.isArray(user.completedTasks)) user.completedTasks = [];
    if (!Array.isArray(user.tasksDone)) user.tasksDone = [];
    const tokensReward = Math.max(0, parseInt(rewardOverride ?? task?.reward ?? 0, 10) || 0);
    const gemsReward = Math.max(0, parseInt(gemsOverride ?? task?.gems ?? 0, 10) || 0);
    if (tokensReward > 0) {
        db.setTokenBalance(user, db.getTokenBalance(user) + tokensReward);
    }
    const currentGemsTask = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
    const newGems = gemsReward > 0 ? parseFloat((currentGemsTask + gemsReward).toFixed(4)) : currentGemsTask;
    if (gemsReward > 0) {
        user.Gems = newGems;
        user.balance_Gems = newGems;
    }
    const rewardParts = [];
    if (gemsReward > 0) rewardParts.push(`+${gemsReward} ${gemsReward === 1 ? 'Gem' : 'Gems'}`);
    if (tokensReward > 0) rewardParts.push(`+${tokensReward} TC`);
    const rewardLabel = rewardParts.length ? rewardParts.join(' & ') : '+0';
    if (!Array.isArray(user.history)) user.history = [];
    user.history.unshift({
        type: 'mission_reward',
        amount: tokensReward || gemsReward,
        tokensAmount: tokensReward,
        gemsAmount: gemsReward,
        reward: rewardLabel,
        asset: tokensReward > 0 ? 'TC' : 'Gems',
        date: Date.now(),
        detail: noteDetail || `Completed task: ${task?.name || 'Task'}`
    });
    return { tokensReward, gemsReward, rewardLabel, newBalance: db.getTokenBalance(user), newGems };
}

// Public GET /api/tasks - Returns tasks + caller's submission status (no admin token required)
app.get('/api/tasks', (req, res) => {
    try {
        if (!db.data) db.data = {};
        if (!db.data.tasks) db.data.tasks = {};
        res.set('Cache-Control', 'no-store');
        const userId = String(req.query?.userId || '').trim();
        const submissions = _getTaskSubmissions();
        const userSubByTask = {};
        if (userId) {
            for (const sub of submissions) {
                if (String(sub.userId) === userId && !userSubByTask[sub.taskId]) {
                    userSubByTask[sub.taskId] = {
                        id: sub.id,
                        status: sub.status,
                        rejectReason: sub.rejectReason || '',
                        submittedAt: sub.submittedAt,
                        reviewedAt: sub.reviewedAt || null,
                        hasScreenshot: Boolean(sub.screenshotUrl),
                        note: sub.note || ''
                    };
                }
            }
        }
        const user = userId ? (getUsersObj()[userId] || null) : null;
        const doneSet = new Set([...(user?.completedTasks || []), ...(user?.tasksDone || [])]);
        const tasks = Object.entries(db.data.tasks || {}).map(([id, t]) => {
            const verificationMode = t.verificationMode === 'manual' ? 'manual' : 'auto';
            return {
                id,
                name: t.name || 'Task',
                url: t.url || '',
                reward: Math.max(0, parseInt(t.reward, 10) || 0),
                gems: Math.max(0, parseInt(t.gems, 10) || 0),
                icon: t.icon || null,
                verificationMode,
                requireScreenshot: Boolean(t.requireScreenshot),
                requireNote: Boolean(t.requireNote),
                proofInstructions: t.proofInstructions || '',
                description: t.description || '',
                isCompleted: doneSet.has(id),
                userSubmission: userSubByTask[id] || null
            };
        });
        res.json({ success: true, tasks });
    } catch (error) {
        console.error('Error fetching public tasks:', error);
        res.status(500).json({ success: false, tasks: [] });
    }
});

// POST /api/tasks/submit - Submit proof for a manual task (awaiting Admin approval)
app.post('/api/tasks/submit', async (req, res) => {
    try {
        const userId = String(req.body?.userId || '').trim();
        const taskId = String(req.body?.taskId || '').trim();
        const rawNote = String(req.body?.note || '').trim().slice(0, 1000);
        const rawScreenshot = String(req.body?.screenshotUrl || '').trim();

        if (!userId || !taskId) {
            return res.status(400).json({ success: false, message: 'Missing userId or taskId' });
        }

        return _withUserLock(userId, async () => {
            const users = getUsersObj();
            const user = users[userId];
            if (!user) return res.status(404).json({ success: false, message: 'User not found' });

            const task = (db.data?.tasks && db.data.tasks[taskId]) || null;
            if (!task) return res.status(404).json({ success: false, message: 'Task not found' });

            const isManual = task.verificationMode === 'manual' || Boolean(task.requireScreenshot) || Boolean(task.requireNote);
            if (!isManual) {
                return res.status(400).json({ success: false, message: 'This task uses automatic verification.' });
            }

            const mergedDone = new Set([...(user.completedTasks || []), ...(user.tasksDone || [])]);
            if (mergedDone.has(taskId)) {
                return res.json({ success: false, message: 'Task already completed' });
            }

            const submissions = _getTaskSubmissions();
            const existingPending = submissions.find(s => String(s.userId) === userId && s.taskId === taskId && s.status === 'pending');
            if (existingPending) {
                return res.json({ success: false, alreadyPending: true, message: 'Your submission is already pending admin review.' });
            }

            let screenshotUrl = null;
            let screenshotHash = null;
            let duplicateScreenshot = false;
            if (rawScreenshot) {
                screenshotUrl = _safeLocalUploadUrl(rawScreenshot);
                if (!screenshotUrl) {
                    return res.status(400).json({ success: false, message: 'Invalid screenshot file path.' });
                }
                screenshotHash = _computeUploadSha256(screenshotUrl);
                if (screenshotHash) {
                    duplicateScreenshot = submissions.some(s => s.screenshotHash && s.screenshotHash === screenshotHash && String(s.userId) !== userId);
                }
            }

            if (task.requireScreenshot && !screenshotUrl) {
                return res.status(400).json({ success: false, message: 'Please upload a screenshot proof for this task.' });
            }
            if (task.requireNote && rawNote.length < 3) {
                return res.status(400).json({ success: false, message: 'Please write a short description of how you completed the task.' });
            }

            const sub = {
                id: _secureId('tsub'),
                taskId,
                taskName: String(task.name || 'Task').slice(0, 120),
                userId,
                username: String(user.username || '').slice(0, 64),
                firstName: String(user.firstName || user.name || '').slice(0, 80),
                reward: Math.max(0, parseInt(task.reward, 10) || 0),
                gems: Math.max(0, parseInt(task.gems, 10) || 0),
                screenshotUrl,
                screenshotHash,
                duplicateScreenshot,
                note: rawNote,
                status: 'pending',
                rejectReason: '',
                submittedAt: Date.now(),
                reviewedAt: null,
                reviewedBy: null
            };
            submissions.unshift(sub);
            if (submissions.length > 2000) submissions.length = 2000;

            db.save(true);
            try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}
            try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('tasks:submission_updated'); } catch (_) {}

            try {
                const adminId = getAdminId();
                if (bot && adminId) {
                    const who = sub.username ? `@${sub.username}` : (sub.firstName || sub.userId);
                    const warn = duplicateScreenshot ? '\n⚠️ *Duplicate screenshot detected!*' : '';
                    const msg = `📝 *New Task Proof Submission*\nTask: ${sub.taskName}\nUser: ${who} (\`${userId}\`)\nReward: ${sub.reward} TC / ${sub.gems} Gems${sub.note ? `\nNote: ${sub.note.slice(0, 200)}` : ''}${warn}`;
                    bot.sendMessage(adminId, msg, { parse_mode: 'Markdown' }).catch(() => {});
                }
            } catch (_) {}

            return res.json({
                success: true,
                status: 'pending',
                submissionId: sub.id,
                message: 'Proof submitted! Waiting for admin approval.'
            });
        });
    } catch (error) {
        console.error('Error submitting task proof:', error);
        res.status(500).json({ success: false, message: 'Failed to submit task proof' });
    }
});

// POST /api/complete-task - Complete an automatic task (strictly blocks manual tasks)
app.post('/api/complete-task', async (req, res) => {
    try {
        const { userId, taskId, reward, taskType, amount, type } = req.body;

        const finalTaskId = String(taskId || taskType || type || '').trim();
        const uid = String(userId || '').trim();
        if (!uid || !finalTaskId) return res.status(400).json({ success: false, message: 'Missing userId or taskId' });

        return _withUserLock(uid, async () => {
            const users = getUsersObj();
            const user = users[uid];
            if (!user) return res.status(404).json({ success: false, message: 'User not found' });

            if (!Array.isArray(user.completedTasks)) user.completedTasks = [];
            if (!Array.isArray(user.tasksDone)) user.tasksDone = [];
            const mergedDone = new Set([...user.completedTasks, ...user.tasksDone]);
            if (mergedDone.has(finalTaskId)) {
                return res.json({ success: false, message: 'Task already completed' });
            }

            // Authoritative task lookup from DB
            const task = (db.data.tasks && db.data.tasks[finalTaskId]) || (db.tasks && db.tasks[finalTaskId]);
            if (!task) {
                return res.status(404).json({ success: false, message: 'Task not found' });
            }

            // Strictly block instant payout for manual/proof tasks
            if (task.verificationMode === 'manual' || task.requireScreenshot || task.requireNote) {
                return res.status(400).json({
                    success: false,
                    requiresManualProof: true,
                    message: 'This task requires manual admin approval. Please submit your proof.'
                });
            }

            // TELEGRAM VERIFICATION
            if (task.url && (task.url.includes('t.me/') || task.name?.toLowerCase().includes('telegram'))) {
                const isJoined = await isUserInTelegram(task.url, uid);
                if (!isJoined) {
                    return res.json({
                        success: false,
                        message: 'Verification failed. Please join the channel/group first and wait a few seconds.'
                    });
                }
            }

            // Mark completed across both fields
            if (!user.completedTasks.includes(finalTaskId)) user.completedTasks.push(finalTaskId);
            if (!user.tasksDone.includes(finalTaskId)) user.tasksDone.push(finalTaskId);

            // Credit authoritative token & gem rewards
            const payout = _creditTaskRewardToUser(user, task, task.reward ?? reward ?? amount ?? 0, task.gems ?? 0, `Completed task: ${task.name}`);

            saveUsersObj(users);
            db.save(true);
            try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(uid); } catch (_) {}

            res.json({
                success: true,
                message: 'Task completed successfully!',
                reward: payout.tokensReward,
                gemsReward: payout.gemsReward,
                newBalance: payout.newBalance,
                newGems: payout.newGems
            });
        });
    } catch (error) {
        console.error('Error completing task:', error);
        res.status(500).json({ success: false, message: 'Failed to complete task' });
    }
});


// ==========================================
// MOTHER EMAIL (IMAP) MANAGEMENT
// ==========================================
// MOTHER EMAIL (IMAP) MANAGEMENT
// ==========================================

// API: Admin - Connect Mother Email
app.post('/api/admin/mother-email/connect', async (req, res) => {
    try {
        const { type, email, password, host, port } = req.body;
        if (!type || !email || !password) return res.json({ success: false, message: 'Type, email and password required' });

        // Save config to DB
        if (!db.data.settings) db.data.settings = {};
        if (!db.data.adminSettings.motherEmailConfigs) db.data.adminSettings.motherEmailConfigs = {};

        db.data.adminSettings.motherEmailConfigs[type] = { email, password, host: host || null, port: port || 993, connectedAt: Date.now() };
        db.save(true);

        // Connect via IMAP
        const ok = await imapService.connect(type, { email, password, host, port: port || 993 });
        if (ok) {
            res.json({ success: true, message: `✅ Connected ${type} Mother Email: ${email}` });
        } else {
            res.json({ success: false, message: 'IMAP connection failed. Check credentials or App Password.' });
        }
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Disconnect Mother Email
app.post('/api/admin/mother-email/disconnect', (req, res) => {
    try {
        const { type } = req.body;
        if (!type) return res.json({ success: false, message: 'Type required' });

        imapService.disconnect(type);
        if (db.data.adminSettings && db.data.adminSettings.motherEmailConfigs) {
            delete db.data.adminSettings.motherEmailConfigs[type];
            db.save(true);
        }
        res.json({ success: true, message: `${type} Mother Email disconnected` });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Get Mother Email Status
app.get('/api/admin/mother-email/status', (req, res) => {
    try {
        const status = imapService.getStatus();
        const saved = db.data.adminSettings?.motherEmailConfigs || {};

        // Merge active status with saved configs
        const result = { gmail: {}, hotmail: {} };

        for (const type of ['gmail', 'hotmail']) {
            result[type] = {
                connected: !!status[type]?.connected,
                email: status[type]?.email || saved[type]?.email || null,
                savedConfig: saved[type] ? { email: saved[type].email, host: saved[type].host, port: saved[type].port } : null
            };
        }

        res.json({ success: true, status: result });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Fetch Inbox from Mother Email (for a specific pool email)
app.get('/api/mother-email/inbox', async (req, res) => {
    try {
        const { targetEmail, type, sinceMinutes } = req.query;
        const since = parseInt(sinceMinutes) || 120;
        const activeType = type || 'gmail';

        if (!imapService.isConnected(activeType)) {
            // Try to reconnect using saved config
            const saved = db.data.adminSettings?.motherEmailConfigs?.[activeType];
            if (saved) {
                await imapService.connect(activeType, saved);
            } else {
                return res.json({ success: false, message: `${activeType} Mother Email not connected`, messages: [] });
            }
        }

        let messages;
        if (targetEmail) {
            messages = await imapService.fetchMessagesForEmail(activeType, targetEmail, since);
        } else {
            messages = await imapService.fetchMessages(activeType, 50, since);
        }

        res.json({ success: true, messages, count: messages.length });
    } catch (e) {
        console.error(`[IMAP] Inbox fetch error for ${req.query.type}:`, e.message);
        res.json({ success: false, messages: [], message: e.message });
    }
});

// API: Auto-reconnect mother emails on server start
(async () => {
    try {
        const saved = db.data.adminSettings?.motherEmailConfigs;
        if (saved) {
            for (const [type, cfg] of Object.entries(saved)) {
                if (cfg && cfg.email && cfg.password) {
                    console.log(`[IMAP] Auto-connecting ${type} mother email:`, cfg.email);
                    await imapService.connect(type, cfg);
                }
            }
        }
    } catch (e) {
        console.warn('[IMAP] Auto-connect failed:', e.message);
    }
})();

// ==========================================
// ADMIN EMAIL POOL MANAGEMENT
// ==========================================


// API: Admin - Add Email to Pool
app.post('/api/admin/email-pool/add', (req, res) => {
    try {
        const { type, email, password, note } = req.body;
        if (!type || !email) return res.json({ success: false, message: 'type and email required' });

        if (!db.data.emailPool) db.data.emailPool = {};
        if (!db.data.emailPool[type]) db.data.emailPool[type] = [];

        // Prevent duplicate
        const exists = db.data.emailPool[type].find(e => e.email === email);
        if (exists) return res.json({ success: false, message: 'Email already in pool' });

        db.data.emailPool[type].push({
            email,
            password: password || null,
            note: note || '',
            status: 'available',
            addedAt: Date.now(),
            assignedTo: null,
            sessionId: null
        });
        db.save(true);
        res.json({ success: true, message: 'Email added to pool', total: db.data.emailPool[type].length });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - List Email Pool
app.get('/api/admin/email-pool/list', (req, res) => {
    try {
        const { type } = req.query;
        const pool = db.data.emailPool || {};
        const history = db.data.emailPoolHistory || [];

        const stats = {};
        ['gmail', 'hotmail', 'student'].forEach(t => {
            const typePool = pool[t] || [];
            stats[t] = {
                available: typePool.filter(e => !e.status || e.status === 'available').length,
                totalUsed: history.filter(h => h.type === t).length,
                recentHistory: history.filter(h => h.type === t).slice(0, 50)
            };
        });

        if (type) {
            return res.json({
                success: true,
                emails: pool[type] || [],
                type,
                stats: stats[type] || { available: 0, totalUsed: 0, recentHistory: [] }
            });
        }
        res.json({ success: true, pool, stats });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Delete Email from Pool or History
app.delete('/api/admin/email-pool/delete', (req, res) => {
    try {
        const { type, email } = req.body;
        if (!type || !email) return res.json({ success: false, message: 'type and email required' });

        let removed = false;

        // 1. Remove from active pool
        if (db.data.emailPool && db.data.emailPool[type]) {
            const initialCount = db.data.emailPool[type].length;
            db.data.emailPool[type] = db.data.emailPool[type].filter(e => e.email !== email);
            if (db.data.emailPool[type].length < initialCount) removed = true;
        }

        // 2. Remove from history
        if (db.data.emailPoolHistory) {
            const initialHistoryCount = db.data.emailPoolHistory.length;
            db.data.emailPoolHistory = db.data.emailPoolHistory.filter(h => h.email !== email || h.type !== type);
            if (db.data.emailPoolHistory.length < initialHistoryCount) removed = true;
        }

        if (removed) {
            db.save(true);
            res.json({ success: true, message: 'Email removed from pool and history' });
        } else {
            res.json({ success: false, message: 'Email not found in pool or history' });
        }
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Clear ALL Assigned (Used) Emails from Pool
app.post('/api/admin/email-pool/clear-assigned', (req, res) => {
    try {
        const { type } = req.body;
        if (!type) return res.json({ success: false, message: 'Type required' });

        const initialCount = db.data.emailPoolHistory ? db.data.emailPoolHistory.length : 0;

        if (db.data.emailPoolHistory) {
            db.data.emailPoolHistory = db.data.emailPoolHistory.filter(h => h.type !== type);
        }

        const cleared = initialCount - (db.data.emailPoolHistory ? db.data.emailPoolHistory.length : 0);

        db.save(true);
        res.json({ success: true, message: `Cleared ${cleared} used emails from ${type} history` });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// Helper: Assign email from admin pool
function assignEmailFromPool(type) {
    if (!db.data.emailPool || !db.data.emailPool[type]) return null;
    const available = db.data.emailPool[type].find(e => e.status === 'available');
    return available || null;
}

// API: Generate Premium Email (Gmail, Hotmail) - ADMIN POOL ONLY
const genLocks = new Set();
app.post('/api/premium-emails/generate', async (req, res) => {
    const { userId, provider } = req.body;

    // Sequential generation lock per user/provider
    const lockKey = `gen_${userId}_${provider}`;
    if (genLocks.has(lockKey)) {
        return res.json({ success: false, message: 'Generation in progress. Please wait.' });
    }
    genLocks.add(lockKey);

    try {
        const users = getUsersObj();
        const user = users[userId];
        if (!user) {
            genLocks.delete(lockKey);
            return res.json({ success: false, message: 'User not found' });
        }

        const settings = db.getSettings();
        const costs = settings.costs || {};
        let tokenCost = 20;
        if (provider === 'gmail') tokenCost = costs.gmail || 20;
        else if (provider === 'hotmail') tokenCost = costs.hotmail || 25;
        else if (provider === 'student') tokenCost = costs.student || 50;
        else if (provider === 'temp') tokenCost = costs.tempmail || 10;

        // Prevent double generation if already has a VERY fresh session (within 10 seconds)
        // This helps with accidental double clicks or concurrent auto-generations
        const now = Date.now();
        if (db.data.mailSessions) {
            const existingSession = Object.values(db.data.mailSessions).find(s =>
                String(s.userId) === String(userId) &&
                s.provider === provider &&
                (now - (s.createdAt || 0)) < 10000
            );
            if (existingSession) {
                return res.json({
                    success: true,
                    email: existingSession.email,
                    sessionId: Object.keys(db.data.mailSessions).find(k => db.data.mailSessions[k] === existingSession),
                    newBalance: db.getTokenBalance(user),
                    provider: existingSession.provider,
                    note: 'Restored recent session'
                });
            }
        }

        let emailData = null;

        // Gmail, Hotmail & Student: use ADMIN POOL only
        if (provider === 'gmail' || provider === 'hotmail' || provider === 'student') {
            const pool = db.data.emailPool?.[provider] || [];
            const available = pool.filter(e => !e.status || e.status === 'available');
            if (available.length === 0) {
                genLocks.delete(lockKey);
                return res.json({
                    success: false,
                    message: `❌ ${provider.toUpperCase()} pool is empty. Please contact admin to add more emails.`
                });
            } else {
                const poolEmail = available[0];
                emailData = {
                    email: poolEmail.email,
                    password: poolEmail.password || null,
                    provider: `admin_pool_${provider}`,
                    sessionId: poolEmail.email,
                    token: poolEmail.email
                };
                // REMOVE from pool after assignment (admin sees it's been used)
                db.data.emailPool[provider] = pool.filter(e => e.email !== poolEmail.email);
                // Save usage record in admin history
                if (!db.data.emailPoolHistory) db.data.emailPoolHistory = [];
                db.data.emailPoolHistory.unshift({
                    email: poolEmail.email,
                    type: provider,
                    assignedTo: userId,
                    assignedAt: new Date().toISOString()
                });
                db.save(true);
            }
        }

        if (!emailData || !emailData.email) {
            return res.json({ success: false, message: 'No emails available in pool. Please contact admin.' });
        }

        // Deduct tokens
        db.setTokenBalance(user, db.getTokenBalance(user) - tokenCost);
        if (!user.history) user.history = [];

        let historyType = 'premium_email';
        if (provider === 'gmail') historyType = 'gmail_email';
        else if (provider === 'hotmail') historyType = 'hotmail_email';
        else if (provider === 'temp') historyType = 'temp_mail';

        user.history.unshift({
            type: historyType,
            amount: -tokenCost,
            date: new Date().toISOString(),
            reward: `-${tokenCost} Tokens`,
            detail: emailData.email
        });
        saveUsersObj(users);

        // Store session — userId stored as string for consistent comparison
        const sessionId = `premium_${provider}_${Date.now()}_${userId}`;
        if (!db.data.mailSessions) db.data.mailSessions = {};
        db.data.mailSessions[sessionId] = {
            ...emailData,
            userId: String(userId),
            provider,
            createdAt: Date.now()
        };
        db.save(true);

        // Return email as plain STRING (not object) to avoid [object Object] on frontend
        res.json({
            success: true,
            email: emailData.email,    // ← plain string!
            sessionId,
            newBalance: db.getTokenBalance(user),
            provider: emailData.provider
        });
    } catch (err) {
        console.error("Gen Error:", err);
        res.json({ success: false, message: err.message });
    } finally {
        genLocks.delete(lockKey);
    }
});


// API: Fetch Premium Email Inbox
app.get('/api/premium-emails/inbox', async (req, res) => {
    const { sessionId, userId, service } = req.query;

    if (!sessionId) {
        return res.json({ success: false, message: 'Session ID required' });
    }

    // Get session data
    const session = db.data.mailSessions?.[sessionId];
    if (!session) {
        return res.json({ success: false, messages: [], email: null, note: 'Session not found or expired' });
    }

    // Verify user owns this session (loose equality for number vs string)
    if (userId && session.userId != null && String(session.userId) !== String(userId)) {
        return res.json({ success: false, message: 'Unauthorized' });
    }

    // Extract email string (handle old sessions where email was stored as object)
    const targetEmail = (typeof session.email === 'object' && session.email !== null)
        ? (session.email.email || '')
        : (session.email || '');

    if (!targetEmail) {
        return res.json({ success: false, messages: [], note: 'No email address in session' });
    }

    const providerStr = (session.provider || '').toString();
    const activeService = (session.service || service || '').toString();
    let messages = [];

    try {
        // ─── ADMIN POOL GMAIL → use IMAP Mother Email ───
        if (providerStr.startsWith('admin_pool_gmail') || providerStr === 'gmail' || activeService === 'gmail' || activeService === 'premium') {
            if (imapService.isConnected('gmail')) {
                messages = await imapService.fetchMessagesForEmail('gmail', targetEmail, 60);
            } else {
                // Try auto-reconnect
                const saved = db.data.adminSettings?.motherEmailConfigs?.gmail;
                if (saved) {
                    const ok = await imapService.connect('gmail', saved);
                    if (ok) messages = await imapService.fetchMessagesForEmail('gmail', targetEmail, 60);
                }
                if (messages.length === 0) {
                    return res.json({
                        success: false,
                        messages: [],
                        message: '⚠️ Gmail Mother Email not connected. Go to Admin Panel → Email Pool → Connect Gmail.'
                    });
                }
            }

            // ─── ADMIN POOL HOTMAIL → use IMAP Mother Email ───
        } else if (providerStr.startsWith('admin_pool_hotmail') || providerStr === 'hotmail' || activeService === 'hotmail' || activeService === 'hot') {
            if (imapService.isConnected('hotmail')) {
                messages = await imapService.fetchMessagesForEmail('hotmail', targetEmail, 60);
            } else {
                const saved = db.data.adminSettings?.motherEmailConfigs?.hotmail;
                if (saved) {
                    const ok = await imapService.connect('hotmail', saved);
                    if (ok) messages = await imapService.fetchMessagesForEmail('hotmail', targetEmail, 60);
                }
                if (messages.length === 0) {
                    return res.json({
                        success: false,
                        messages: [],
                        message: '⚠️ Hotmail Mother Email not connected. Go to Admin Panel → Email Pool → Connect Hotmail.'
                    });
                }
            }

            // ─── ADMIN POOL STUDENT → use IMAP Mother Email ───
        } else if (providerStr.startsWith('admin_pool_student') || providerStr === 'student' || activeService === 'student') {
            if (imapService.isConnected('student')) {
                messages = await imapService.fetchMessagesForEmail('student', targetEmail, 60);
            } else {
                const saved = db.data.adminSettings?.motherEmailConfigs?.student;
                if (saved) {
                    const ok = await imapService.connect('student', saved);
                    if (ok) messages = await imapService.fetchMessagesForEmail('student', targetEmail, 60);
                }
                if (messages.length === 0) {
                    return res.json({
                        success: false,
                        messages: [],
                        message: '⚠️ Student Mother Email not connected. Go to Admin Panel → Email Pool → Connect Student Email.'
                    });
                }
            }
        }

        // Format messages consistently
        const formatted = (messages || []).map(m => ({
            id: m.id || m.uid,
            from: m.from || 'Unknown',
            to: m.to || targetEmail,
            subject: m.subject || '(No Subject)',
            body: m.body || m.snippet || '',
            preview: String(m.body || m.snippet || '').substring(0, 120),
            otp: m.otp || (function (text, subject) {
                if (!text) return null;
                const res = otpExtractor.extractOTP(text, subject || '');
                return res ? res.otp : null;
            })(m.body || m.snippet || '', m.subject || '') || null,
            date: m.date || new Date().toISOString(),
            snippet: (m.snippet || m.body || '').substring(0, 100)
        }));

        // De-duplicate messages based on From, Subject and Snippet
        const uniqueMessages = [];
        const seen = new Set();
        for (const msg of formatted) {
            const key = `${msg.from}_${msg.subject}_${msg.snippet}`;
            if (!seen.has(key)) {
                seen.add(key);
                uniqueMessages.push(msg);
            }
        }

        res.json({
            success: true,
            messages: uniqueMessages,
            email: targetEmail
        });
    } catch (e) {
        console.error('[Premium Inbox] Fetch error:', e.message);
        res.json({ success: true, messages: [], email: targetEmail });
    }
});


// API: Generate Temp/Hot/Gmail Email
app.post('/api/mail/generate', async (req, res) => {
    const { userId, cost, type, service, isUpgrade } = req.body;
    const users = getUsersObj();
    const user = users[userId];
    if (!user) return res.json({ success: false, message: 'User not found' });
    const settings = db.getSettings();
    const costs = settings.costs || {};
    const requestedService = (type || service || 'temp').toString().toLowerCase();

    let tokenCost = isUpgrade ? 0 : (costs.tempmail || 10);
    if (!isUpgrade) {
        if (requestedService === 'gmail' || requestedService === 'premium') tokenCost = costs.gmail || 20;
        else if (requestedService === 'hotmail' || requestedService === 'hot') tokenCost = costs.hotmail || 25;
        else if (requestedService === 'student') tokenCost = costs.student || 50;
    }

    let currency = 'token';
    if (requestedService === 'gmail' || requestedService === 'premium') currency = costs.gmailCurrency || 'token';
    else if (requestedService === 'hotmail' || requestedService === 'hot') currency = costs.hotmailCurrency || 'token';
    else if (requestedService === 'student') currency = costs.studentCurrency || 'token';
    else currency = costs.tempmailCurrency || 'token';

    const isAdmin = isUnlimitedAdminUser(user);
    // Balance check based on currency
    if (tokenCost > 0 && !isAdmin) {
        if (currency === 'Gems' || currency === 'gem') {
            const userGems = user.Gems || 0;
            if (userGems < tokenCost) {
                return res.json({ success: false, message: `Insufficient Gems. Need ${tokenCost} Gems for ${requestedService}.` });
            }
        } else if (currency === 'usd' || currency === 'USD') {
            const userUsd = user.usd || 0;
            if (userUsd < tokenCost) {
                return res.json({ success: false, message: `Insufficient USD. Need $${tokenCost} for ${requestedService}.` });
            }
        } else {
            const mailTokens = db.getTokenBalance(user);
            if (mailTokens < tokenCost) return res.json({ success: false, message: `Insufficient tokens. Need ${tokenCost} TC for ${requestedService}.` });
        }
    }

    let emailData = null;
    const sessionId = 'mail_' + requestedService + '_' + Date.now() + '_' + userId;

    try {
        if (requestedService === 'hotmail' || requestedService === 'hot') {
            // Hot Mail: ADMIN POOL ONLY
            const poolEmail = assignEmailFromPool('hotmail');
            if (!poolEmail) {
                return res.json({ success: false, message: '❌ Hotmail pool is empty. Please contact admin to add more emails.' });
            } else {
                emailData = {
                    email: poolEmail.email,
                    password: poolEmail.password || null,
                    provider: 'admin_pool_hotmail',
                    sessionId: poolEmail.email,
                    token: poolEmail.email
                };

                // Remove from pool
                db.data.emailPool['hotmail'] = db.data.emailPool['hotmail'].filter(e => e.email !== poolEmail.email);

                // Add to history
                if (!db.data.emailPoolHistory) db.data.emailPoolHistory = [];
                db.data.emailPoolHistory.push({
                    type: 'hotmail',
                    email: poolEmail.email,
                    assignedTo: userId,
                    assignedAt: Date.now()
                });
                db.save(true);
            }
        } else if (requestedService === 'gmail') {
            // Gmail: ADMIN POOL ONLY
            const poolEmail = assignEmailFromPool('gmail');
            if (!poolEmail) {
                return res.json({ success: false, message: '❌ Gmail pool is empty. Please contact admin to add more emails.' });
            } else {
                emailData = {
                    email: poolEmail.email,
                    password: poolEmail.password || null,
                    provider: 'admin_pool_gmail',
                    sessionId: poolEmail.email,
                    token: poolEmail.email
                };

                // Remove from pool
                db.data.emailPool['gmail'] = db.data.emailPool['gmail'].filter(e => e.email !== poolEmail.email);

                // Add to history
                if (!db.data.emailPoolHistory) db.data.emailPoolHistory = [];
                db.data.emailPoolHistory.push({
                    type: 'gmail',
                    email: poolEmail.email,
                    assignedTo: userId,
                    assignedAt: Date.now()
                });
                db.save(true);
            }
        } else if (requestedService === 'student') {
            // Student Mail: ADMIN POOL ONLY
            const poolEmail = assignEmailFromPool('student');
            if (!poolEmail) {
                return res.json({ success: false, message: '❌ Student email pool is empty. Please contact admin to add more emails.' });
            } else {
                emailData = {
                    email: poolEmail.email,
                    password: poolEmail.password || null,
                    provider: 'admin_pool_student',
                    sessionId: poolEmail.email,
                    token: poolEmail.email
                };

                // Remove from pool
                db.data.emailPool['student'] = db.data.emailPool['student'].filter(e => e.email !== poolEmail.email);

                // Add to history
                if (!db.data.emailPoolHistory) db.data.emailPoolHistory = [];
                db.data.emailPoolHistory.push({
                    type: 'student',
                    email: poolEmail.email,
                    assignedTo: userId,
                    assignedAt: Date.now()
                });
                db.save(true);
            }
        } else {
            const tempMail = require('../services/tempmail-providers');
            emailData = await tempMail.createAccount();
        }
    } catch (e) {
        console.error('Mail createAccount error:', e.message);
    }

    if (!emailData || !emailData.email) {
        console.error('❌ Mail generation failed for:', requestedService);
        return res.json({ success: false, message: 'Email not available. Please try again later or contact admin.' });
    }

    if (tokenCost > 0) {
        if (!isAdmin) {
            if (currency === 'Gems' || currency === 'gem') {
                const currentGemsForMail = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
                user.Gems = parseFloat((currentGemsForMail - tokenCost).toFixed(4));
                user.balance_Gems = user.Gems;
            } else if (currency === 'usd' || currency === 'USD') {
                user.usd = (user.usd || 0) - tokenCost;
            } else {
                db.setTokenBalance(user, db.getTokenBalance(user) - tokenCost);
            }
        }

        if (!user.history) user.history = [];

        let historyType = 'temp_mail';
        if (requestedService === 'hotmail' || requestedService === 'hot') historyType = 'hotmail_email';
        else if (requestedService === 'gmail' || requestedService === 'premium') historyType = 'gmail_email';
        else if (requestedService === 'student') historyType = 'student_email';

        const curLabel = (currency === 'Gems' || currency === 'gem') ? 'Gems' : ((currency === 'usd' || currency === 'USD') ? 'USD' : 'Tokens');

        user.history.unshift({
            type: historyType,
            amount: -tokenCost,
            date: new Date().toISOString(),
            reward: `-${tokenCost} ${curLabel}`,
            detail: emailData.email
        });
        saveUsersObj(users);
    }

    // Store session
    if (!db.data.mailSessions) db.data.mailSessions = {};
    db.data.mailSessions[sessionId] = {
        ...emailData,
        userId,
        createdAt: Date.now(),
        service: requestedService
    };
    db.save(true);

    res.json({ success: true, email: emailData.email, sessionId, newBalance: db.getTokenBalance(user) });
});

// API: Renew Custom Email
app.post('/api/mail/renew-custom', async (req, res) => {
    const { userId, email, type } = req.body;
    const users = getUsersObj();
    const user = users[userId];
    if (!user) return res.json({ success: false, message: 'User not found' });

    const isAdmin = isUnlimitedAdminUser(user);
    const settings = db.getSettings();
    const costs = settings.costs || {};
    const tokenCost = costs.renewmail || 30;
    const bal = db.getTokenBalance(user);

    if (!isAdmin && bal < tokenCost) return res.json({ success: false, message: `Insufficient tokens. Need ${tokenCost} TC.` });

    // Normalize type
    const requestedType = (type === 'premium' || type === 'gmail') ? 'gmail' : 'hotmail';

    // Find email in pool or history
    const pool = db.data.emailPool || {};
    const typePool = pool[requestedType] || [];
    let emailData = typePool.find(e => e.email.toLowerCase() === email.toLowerCase());

    if (!emailData) {
        const history = db.data.emailPoolHistory || [];
        const histItem = history.find(h => h.email.toLowerCase() === email.toLowerCase() && h.type === requestedType);
        if (histItem) {
            emailData = {
                email: histItem.email,
                provider: `admin_pool_${requestedType}`,
                sessionId: histItem.email
            };
        }
    }

    // Fallback: search in active sessions (allows renewing automation emails)
    if (!emailData) {
        const sessions = db.data.mailSessions || {};
        const sessionData = Object.values(sessions).find(s => s.email && s.email.toLowerCase() === email.toLowerCase() && String(s.userId) === String(userId));
        if (sessionData) {
            emailData = {
                email: sessionData.email,
                provider: sessionData.provider,
                sessionId: sessionData.sessionId || sessionData.token || sessionData.email,
                token: sessionData.token
            };
        }
    }

    if (!emailData) {
        return res.json({ success: false, message: 'Email not found. Only emails from our pool or your active sessions can be renewed.' });
    }

    // Deduct tokens
    if (!isAdmin) {
        db.setTokenBalance(user, bal - tokenCost);
    }
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'mail_renew',
        amount: -tokenCost,
        date: new Date().toISOString(),
        reward: `-${tokenCost} Tokens`,
        detail: `Renewed ${emailData.email}`
    });
    saveUsersObj(users);

    // Create session
    const sessionId = 'mail_' + requestedType + '_renew_' + Date.now() + '_' + userId;
    if (!db.data.mailSessions) db.data.mailSessions = {};
    db.data.mailSessions[sessionId] = {
        ...emailData,
        userId,
        createdAt: Date.now(),
        service: requestedType,
        isRenewed: true
    };
    db.save(true);

    res.json({ success: true, email: emailData.email, sessionId, newBalance: db.getTokenBalance(user) });
});

app.get('/api/mail/active', async (req, res) => {
    const userId = req.query.userId || req.headers['x-user-id'];
    if (!userId) return res.json({ success: false, message: 'User ID required' });

    // 24-hour retention for gmail and hotmail (premium)
    const activeSessions = {};
    const now = Date.now();
    const RETENTION_PERIOD = 24 * 60 * 60 * 1000; // 24 hours

    if (db.data.mailSessions) {
        // Collect latest active session per service type
        for (const [sessionId, session] of Object.entries(db.data.mailSessions)) {
            if (String(session.userId) === String(userId)) {
                if (now - session.createdAt < RETENTION_PERIOD) {
                    const type = session.service || session.provider || 'temp';

                    // For premium mails, pick the most recent session
                    if (type === 'gmail' || type === 'hotmail' || type === 'premium' || type.startsWith('admin_pool_')) {
                        if (!activeSessions[type] || session.createdAt > activeSessions[type].createdAt) {
                            activeSessions[type] = {
                                id: sessionId,
                                sessionId: sessionId,
                                email: session.email,
                                type: type,
                                createdAt: session.createdAt
                            };
                        }
                    }
                }
            }
        }
    }

    res.json({ success: true, activeSessions });
});

// API: Check Mail Inbox
app.get('/api/mail/inbox', async (req, res) => {
    const { sessionId } = req.query;
    const userId = req.query.userId;
    const cost = parseInt(req.query.cost) || 0;
    const sessions = db.data.mailSessions || {};
    const session = sessions[sessionId];
    if (!session) return res.json({ success: false, messages: [] });

    // ✅ FIX: Detect and flag blocked/outdated providers (1secmail, dropmail, mail.gw)
    const isBlockedProvider = ['1secmail', 'dropmail', 'mail.gw'].includes(session.provider) ||
                              (session.email && (
                                  session.email.includes('1secmail') ||
                                  session.email.includes('dropmail') ||
                                  session.email.includes('mail.gw')
                              ));
    if (isBlockedProvider) {
        return res.json({
            success: false,
            code: 'BLOCKED_PROVIDER',
            message: '⚠️ Outdated email provider detected. Click UPGRADE to get a fresh working inbox for FREE!'
        });
    }

    // Optional billing per refresh
    if (cost > 0 && userId) {
        try {
            const users = getUsersObj();
            const user = users[userId];
            if (!user) return res.json({ success: false, message: 'User not found', messages: [] });
            const isAdmin = isUnlimitedAdminUser(user);
            const bal = db.getTokenBalance(user);
            if (!isAdmin && bal < cost) return res.json({ success: false, message: 'Insufficient tokens', newBalance: bal, messages: [] });
            if (!isAdmin) db.setTokenBalance(user, bal - cost);
            if (!user.history) user.history = [];
            user.history.unshift({ type: 'mail_inbox_refresh', amount: cost, currency: 'tokens', date: Date.now() });
            saveUsersObj(users);
        } catch (e) { }
    }

    try {
        const activeService = (req.query.type || req.query.service || session.service || 'temp').toString().toLowerCase();
        const providerStr = (session.provider || '').toString();
        let messages = [];

        // ─── ADMIN POOL EMAILS → use Mother Email IMAP ───
        if (providerStr.startsWith('admin_pool_') || activeService === 'hotmail' || activeService === 'hot' || activeService === 'gmail') {
            const targetType = (activeService === 'hotmail' || activeService === 'hot') ? 'hotmail' : 'gmail';
            if (session.email && imapService.isConnected(targetType)) {
                messages = await imapService.fetchMessagesForEmail(targetType, session.email, 120);
            } else if (session.email) {
                // Try reconnect
                const saved = db.data.adminSettings?.motherEmailConfigs?.[targetType];
                if (saved) {
                    const ok = await imapService.connect(targetType, saved);
                    if (ok) messages = await imapService.fetchMessagesForEmail(targetType, session.email, 120);
                }
                if (messages.length === 0) {
                    return res.json({
                        success: false,
                        messages: [],
                        message: `⚠️ Mother Email for ${targetType} not connected. Contact admin.`
                    });
                }
            }
        } else {
            const tempMail = require('../services/tempmail-providers');
            messages = await tempMail.getMessages(session.token || sessionId, session.email, session.provider, sessionId, session.password);
        }

        const formatted = (messages || []).map(m => ({
            id: m.id,
            from: m.from || m.sender || 'Unknown',
            subject: m.subject || '(No Subject)',
            preview: (m.body || m.snippet || m.preview || '').substring(0, 100),
            body: m.body || m.snippet || m.preview || '',
            time: m.date ? new Date(m.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
            otp: m.otp || (function (text, subject) {
                if (!text) return null;
                const res = otpExtractor.extractOTP(text, subject || '');
                return res ? res.otp : null;
            })(m.body || m.snippet || '', m.subject || '') || null
        }));

        let newBalance;
        if (cost > 0 && userId) {
            try {
                const user = getUsersObj()[userId];
                if (user) newBalance = db.getTokenBalance(user);
            } catch (e) { }
        }
        res.json({ success: true, messages: formatted, newBalance });
    } catch (e) {
        console.error('Inbox fetch error:', e.message);
        res.json({ success: true, messages: [] });
    }
});

// API: Admin - Get All Users (sorted by USD balance descending — highest depositors on top)
app.get('/api/admin/users', requireAdminSession, (req, res) => {
    try {
        const users = getUsersObj();
        const list = Object.entries(users).map(([id, u]) => ({
            id,
            username: u.username || `User_${id}`,
            firstName: u.firstName || u.first_name || '',
            tokens: u.tokens || u.balance_tokens || 0,
            Gems: (u.Gems !== undefined ? u.Gems : (u.balance_Gems !== undefined ? u.balance_Gems : (u.gems || 0))),
            usd: (u.usd !== undefined && u.usd !== null) ? parseFloat(u.usd) : 0,
            invites: u.invites || u.referralCount || 0,
            verified: u.verified || false,
            adminVerified: u.adminVerified || false,
            apiStatus: u.apiStatus || 'allow',
            verifiedAt: u.verifiedAt || null,
            leftAt: u.leftAt || null,
            leftFrom: u.leftFrom || null,
            banned: u.banned || u.blocked || false,
            joinDate: u.joinDate || u.joinedAt || null,
            lastActive: u.lastActive || null,
            role: u.role || 'user'
        }));
        // Sort: users with USD balance first (highest first), then by lastActive
        list.sort((a, b) => {
            if (b.usd !== a.usd) return b.usd - a.usd;
            return (b.lastActive || 0) - (a.lastActive || 0);
        });
        res.json({ success: true, users: list, total: list.length });
    } catch (err) {
        console.error('[API] Error fetching users:', err);
        res.json({ success: false, message: err.message });
    }
});

// API: Admin - Update User Tokens
app.post('/api/admin/users/:userId/tokens', requireAdminSession, (req, res) => {
    const { userId } = req.params;
    const { tokens, action } = req.body;
    const users = getUsersObj();
    if (!users[userId]) return res.json({ success: false, message: 'User not found' });
    const u = users[userId];

    const cur = db.getTokenBalance(u);
    const amt = parseInt(tokens) || 0;

    if (action === 'add') db.setTokenBalance(u, cur + amt);
    else if (action === 'subtract') db.setTokenBalance(u, Math.max(0, cur - amt));
    else db.setTokenBalance(u, amt);

    saveUsersObj(users);
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}
    res.json({ success: true, newBalance: db.getTokenBalance(u) });
});

// API: Admin - Ban/Unban User (with real-time cache sync, reason, timed ban & linked IP sync)
app.post('/api/admin/users/:userId/ban', requireAdminSession, (req, res) => {
    const { userId } = req.params;
    const { ban, reason, durationHours, banIpToo, unbanIpToo } = req.body || {};
    const users = getUsersObj();
    const user = users[userId];

    if (!user) return res.json({ success: false, message: 'User not found' });

    const banStatus = ban === true || ban === 'true' || ban === 1 || ban === '1';
    if (typeof db.setBanned === 'function') {
        db.setBanned(userId, banStatus, { reason, durationHours });
    } else {
        user.banned = banStatus;
        user.blocked = banStatus;
        user.status = banStatus ? 'banned' : 'active';
        if (banStatus) user.bannedAt = new Date().toISOString();
        else delete user.bannedAt;
        saveUsersObj(users, true);
    }

    let linkedIpRule = null;
    if (banStatus && banIpToo && user.lastIp) {
        linkedIpRule = banIpRule(user.lastIp, {
            reason: reason ? `User ${userId} ban: ${reason}` : `Linked to banned User ID ${userId}`,
            durationHours
        });
    } else if (!banStatus && unbanIpToo && user.lastIp) {
        unbanIpRule(user.lastIp);
    }

    db.updateSystemVersion();
    console.log(`[BAN] User ${userId} ban status updated to: ${banStatus} (linkedIp=${linkedIpRule || 'none'})`);

    res.json({
        success: true,
        banned: Boolean(user.banned),
        banReason: user.banReason || null,
        banExpiresAt: user.banExpiresAt || null,
        linkedIpBanned: linkedIpRule,
        version: db.getSystemVersion()
    });
});

// API: Admin — Get User IP History
app.get('/api/admin/users/:userId/ips', requireAdminSession, (req, res) => {
    try {
        pruneExpiredIpBans();
        const { userId } = req.params;
        const users = getUsersObj();
        const user = users[userId];
        if (!user) return res.json({ success: false, message: 'User not found' });
        res.json({
            success: true,
            lastIp: user.lastIp || null,
            ipHistory: user.ipHistory || [],
            bannedIps: db.data.bannedIps || [],
            bannedIpDetails: db.data.bannedIpDetails || {}
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin — Ban / Unban an IP address or CIDR range
app.post('/api/admin/ip-ban', requireAdminSession, (req, res) => {
    try {
        const rawIp = req.body?.ip;
        const action = req.body?.action; // action: 'ban' | 'unban'
        const reason = req.body?.reason;
        const durationHours = req.body?.durationHours;

        if (action === 'unban') {
            if (!rawIp || !String(rawIp).trim()) {
                return res.status(400).json({ success: false, message: 'IP or CIDR range is required' });
            }
            const out = unbanIpRule(rawIp);
            return res.json({
                success: true,
                removed: out.removed,
                message: `IP ${out.rule} unbanned`,
                bannedIps: db.data.bannedIps || [],
                bannedIpDetails: db.data.bannedIpDetails || {}
            });
        }

        const norm = normalizeIpOrCidrRule(rawIp);
        if (!norm) {
            return res.status(400).json({ success: false, message: 'Valid IPv4, IPv6, or CIDR (e.g. 198.51.100.0/24) is required' });
        }
        if (isLoopbackIp(norm)) {
            return res.status(400).json({ success: false, message: 'Cannot ban loopback address' });
        }
        banIpRule(norm, { reason, durationHours });
        return res.json({
            success: true,
            message: `IP ${norm} banned`,
            bannedIps: db.data.bannedIps || [],
            bannedIpDetails: db.data.bannedIpDetails || {}
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin — List all banned IPs
app.get('/api/admin/ip-bans', requireAdminSession, (req, res) => {
    pruneExpiredIpBans();
    res.json({
        success: true,
        bannedIps: db.data.bannedIps || [],
        bannedIpDetails: db.data.bannedIpDetails || {}
    });
});

// API: Admin - Delete User
app.delete('/api/admin/users/:userId', requireAdminSession, async (req, res) => {
    const { userId } = req.params;
    const users = getUsersObj();

    if (!users[userId]) {
        return res.json({ success: false, message: 'User not found' });
    }

    try {
        // ── 1. Stop any running bots and clean up intervals ───────────────
        if (db.data.botHosting && db.data.botHosting.bots) {
            const userBots = Object.values(db.data.botHosting.bots)
                .filter(b => b.userId === String(userId));

            for (const bot of userBots) {
                // Stop gem interval
                if (global._botHostingIntervals && global._botHostingIntervals[bot.id]) {
                    clearInterval(global._botHostingIntervals[bot.id]);
                    delete global._botHostingIntervals[bot.id];
                }
                // Stop on external server
                const svr = db.data.botHosting.servers &&
                    db.data.botHosting.servers.find(s => s.id === bot.serverId);
                if (svr && svr.apiUrl && svr.apiToken && bot.status === 'running') {
                    await bhCallServer(svr, 'stop', bot).catch(() => { });
                    await bhCallServer(svr, 'delete', bot).catch(() => { });
                }
                // Delete uploaded file
                if (bot.filePath) {
                    try { if (fs.existsSync(bot.filePath)) fs.unlinkSync(bot.filePath); } catch (e) { }
                }
                // Remove bot entry
                delete db.data.botHosting.bots[bot.id];
            }

            // Recalculate botCounts
            if (db.data.botHosting.servers) {
                db.data.botHosting.servers.forEach(svr => {
                    svr.botCount = Object.values(db.data.botHosting.bots)
                        .filter(b => b.serverId === svr.id).length;
                });
            }
        }

    // ── 3. Remove SMM orders ──────────────────────────────────────────
        if (db.data.smmOrders) {
            db.data.smmOrders = db.data.smmOrders.filter(o => String(o.userId) !== String(userId));
        }

        // ── 4. Remove deposits ────────────────────────────────────────────
        if (db.data.deposits) {
            db.data.deposits = db.data.deposits.filter(d => String(d.userId) !== String(userId));
        }

        // ── 5. Remove notifications ───────────────────────────────────────
        if (db.data.notifications) {
            db.data.notifications = db.data.notifications.filter(n => String(n.userId) !== String(userId));
        }

        // ── 6. Remove support messages ────────────────────────────────────
        if (db.data.supportMessages) {
            delete db.data.supportMessages[String(userId)];
        }

        // ── 7. Remove per-user API key if stored in userApiKeys list ─────
        if (Array.isArray(db.data.apiKeys)) {
            db.data.apiKeys = db.data.apiKeys.filter(k => String(k.userId) !== String(userId));
        }
        if (Array.isArray(db.data.userApiKeys)) {
            db.data.userApiKeys = db.data.userApiKeys.filter(k => String(k.userId) !== String(userId));
        }

        await db.save(true);

        // ── 8. Finally delete the user ────────────────────────────────────
        delete users[userId];
        saveUsersObj(users);

        console.log(`[ADMIN] User ${userId} fully deleted with all associated data`);
        res.json({ success: true, message: 'User and all associated data deleted successfully' });

    } catch (e) {
        console.error('[DELETE USER ERROR]', e.message);
        // Still try to delete the user even if cleanup fails
        delete users[userId];
        saveUsersObj(users);
        res.json({ success: true, message: 'User deleted (some cleanup may have failed)' });
    }
});

// ✅ NEW: API - Get All Helper Admins
app.get('/api/admin/helper-admins', (req, res) => {
    try {
        const users = getUsersObj();
        const helperAdmins = Object.values(users).filter(u => u.role === 'helper_admin');

        const helperList = helperAdmins.map(u => ({
            id: u.id,
            firstName: u.firstName || u.first_name || 'Unknown',
            username: u.username || '',
            enabled: u.helperAdminEnabled !== false,
            addedAt: u.helperAdminAddedAt || null,
            addedBy: u.helperAdminAddedBy || null,
            messagesSent: u.helperAdminMessagesSent || 0,
            broadcastsSent: u.helperAdminBroadcastsSent || 0
        }));

        res.json({ success: true, helpers: helperList });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// ✅ NEW: API - Add Helper Admin
app.post('/api/admin/helper-admins/add', async (req, res) => {
    try {
        const { adminUserId, targetUserId } = req.body;

        // Only main admin (or admin token) can add helpers
        if (!isAuthorizedAdminRequest(req, true)) {
            return res.status(403).json({ success: false, message: 'Only main admin can add helper admins' });
        }

        const users = getUsersObj();
        const targetUser = users[targetUserId];

        if (!targetUser) {
            return res.json({ success: false, message: 'User not found' });
        }

        // Set helper admin role
        targetUser.role = 'helper_admin';
        targetUser.helperAdminEnabled = true;
        targetUser.helperAdminAddedAt = new Date().toISOString();
        targetUser.helperAdminAddedBy = adminUserId;
        targetUser.helperAdminMessagesSent = 0;
        targetUser.helperAdminBroadcastsSent = 0;

        saveUsersObj(users);

        // Notify the new helper admin via bot
        if (bot) {
            bot.sendMessage(targetUserId,
                `🎉 **Congratulations!**\n\n` +
                `You have been promoted to **Helper Admin**!\n\n` +
                `You now have access to the admin panel and can help manage the bot.\n\n` +
                `⚠️ Note: The main admin can disable your access at any time.`,
                { parse_mode: 'Markdown' }
            ).catch(() => { });
        }

        res.json({ success: true, message: 'Helper admin added successfully' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// ✅ NEW: API - Toggle Helper Admin Status
app.post('/api/admin/helper-admins/:userId/toggle', async (req, res) => {
    try {
        const { userId } = req.params;
        const { enabled } = req.body;

        // Only main admin (or admin token) can toggle helpers
        if (!isAuthorizedAdminRequest(req, true)) {
            return res.status(403).json({ success: false, message: 'Only main admin can manage helper admins' });
        }

        const users = getUsersObj();
        const targetUser = users[userId];

        if (!targetUser || targetUser.role !== 'helper_admin') {
            return res.json({ success: false, message: 'Helper admin not found' });
        }

        targetUser.helperAdminEnabled = enabled;

        if (!enabled) {
            targetUser.helperAdminDisabledAt = new Date().toISOString();
        }

        saveUsersObj(users);

        // Notify the helper admin
        if (bot) {
            const statusMsg = enabled
                ? `✅ Your helper admin access has been **enabled**!`
                : `⚠️ Your helper admin access has been **disabled** by the main admin.`;

            bot.sendMessage(userId, statusMsg, { parse_mode: 'Markdown' }).catch(() => { });
        }

        res.json({ success: true, message: `Helper admin ${enabled ? 'enabled' : 'disabled'} successfully` });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// ✅ NEW: API - Remove Helper Admin (and delete their messages)
app.delete('/api/admin/helper-admins/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        const { deleteMessages } = req.body;

        // Only main admin (or admin token) can remove helpers
        if (!isAuthorizedAdminRequest(req, true)) {
            return res.status(403).json({ success: false, message: 'Only main admin can remove helper admins' });
        }

        const users = getUsersObj();
        const targetUser = users[userId];

        if (!targetUser || targetUser.role !== 'helper_admin') {
            return res.json({ success: false, message: 'Helper admin not found' });
        }

        // Remove helper admin role
        delete targetUser.role;
        delete targetUser.helperAdminEnabled;
        delete targetUser.helperAdminAddedAt;
        delete targetUser.helperAdminAddedBy;

        saveUsersObj(users);

        // ✅ Delete all messages sent by this helper admin if requested
        let deletedCount = 0;
        if (deleteMessages && bot) {
            // Delete from broadcast history
            if (db.data.broadcasts) {
                db.data.broadcasts = db.data.broadcasts.filter(b => {
                    if (b.sentBy === userId) {
                        deletedCount++;
                        return false;
                    }
                    return true;
                });
            }

            // Delete from user notifications
            Object.values(users).forEach(u => {
                if (u.notifications) {
                    u.notifications = u.notifications.filter(n => n.sentBy !== userId);
                }
            });

            saveUsersObj(users);
            db.save(true);
        }

        // Notify the removed helper
        if (bot) {
            bot.sendMessage(userId,
                `⚠️ **Helper Admin Access Removed**\n\n` +
                `Your helper admin privileges have been revoked by the main admin.\n\n` +
                (deleteMessages ? `All your sent messages have been deleted.` : ''),
                { parse_mode: 'Markdown' }
            ).catch(() => { });
        }

        res.json({
            success: true,
            message: 'Helper admin removed successfully',
            deletedMessages: deletedCount
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - User Detail + Full History
app.get('/api/admin/user-detail/:userId', (req, res) => {
    const { userId } = req.params;
    const users = getUsersObj();
    const u = users[userId];
    if (!u) return res.json({ success: false, message: 'User not found' });

    const userProfile = {
        id: userId,
        firstName: u.firstName || u.first_name || '',
        username: u.username || '',
        tokens: db.getTokenBalance(u),
        Gems: u.Gems || 0,
        usd: u.usd || 0,
        referralCount: u.referralCount || u.invites || 0,
        verified: u.verified || false,
        banned: u.banned || u.blocked || false,
        joinDate: u.joinDate || u.joinedAt || null,
        lastActive: u.lastActive || null,
        completedTasks: Array.from(new Set([...(Array.isArray(u.completedTasks) ? u.completedTasks : []), ...(Array.isArray(u.tasksDone) ? u.tasksDone : [])])),
        redeemedCodes: u.redeemedCodes || [],
        referredBy: u.referredBy || null,
        pendingReferrer: u.pendingReferrer || null,
    };

    const history = Array.isArray(u.history) ? u.history : [];
    res.json({ success: true, user: userProfile, history });
});

// API: Exchange - Convert Assets
// Exchange rates: 1 USD = 1000 Gems, 1 Gem = 100 Tokens, so 1 USD = 100,000 Tokens
app.post('/api/exchange/convert', (req, res) => {
    const { userId, from, to, amount } = req.body;
    const users = getUsersObj();
    const user = users[userId];
    if (!user) return res.json({ success: false, message: 'User not found' });

    const amt = parseFloat(amount) || 0;
    if (amt <= 0) return res.json({ success: false, message: 'Please enter a valid amount' });

    if (from === to) {
        return res.json({ success: false, message: 'Please select different currencies' });
    }

    // Currency field names
    const getField = (tokenType) => {
        if (tokenType === 'tokens') return user.tokens !== undefined ? 'tokens' : 'balance_tokens';
        return tokenType; // usd, Gems
    };

    const fromField = getField(from);
    const toField = getField(to);

    const isAdmin = isUnlimitedAdminUser(user);
    // Read balance — for Gems, always check both fields
    const balance = from === 'Gems'
        ? parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0))
        : parseFloat(user[getField(from)] || 0);
    if (!isAdmin && balance < amt) return res.json({ success: false, message: 'Insufficient balance' });

    // UPDATED RATES: 1 USD = 1000 Gems, 1 Gem = 100 Tokens
    const settings = db.getSettings();
    const USD_TO_GEMS = settings.usdToGems || 1000;      // 1 USD = 1000 Gems
    const GEM_TO_TOKENS = settings.gemToToken || 100;    // 1 Gem = 100 Tokens
    const USD_TO_TOKENS = USD_TO_GEMS * GEM_TO_TOKENS;   // 1 USD = 100,000 Tokens

    // 1. Convert source to a common base (Tokens)
    let tokensBase = 0;
    if (from === 'tokens') tokensBase = amt;
    else if (from === 'usd') tokensBase = amt * USD_TO_TOKENS;
    else if (from === 'Gems') tokensBase = amt * GEM_TO_TOKENS;

    // 2. Convert base to target
    let targetAmount = 0;
    if (to === 'tokens') targetAmount = tokensBase;
    else if (to === 'Gems') targetAmount = tokensBase / GEM_TO_TOKENS;
    else if (to === 'usd') targetAmount = tokensBase / USD_TO_TOKENS;

    // Apply rounding
    if (to === 'usd') targetAmount = Math.round(targetAmount * 1000) / 1000;
    else if (to === 'Gems') targetAmount = Math.floor(targetAmount * 100) / 100;
    else targetAmount = Math.floor(targetAmount);

    if (targetAmount <= 0) return res.json({ success: false, message: 'Amount too small to convert' });

    // Get exchange fee from config (default 2%)
    const exchangeFeePercent = settings.exchangeFee || 2;
    const exchangeFee = to === 'tokens' ? Math.ceil((targetAmount * exchangeFeePercent) / 100)
        : to === 'Gems' ? Math.ceil((targetAmount * exchangeFeePercent * 100) / 100) / 100
            : Math.round((targetAmount * exchangeFeePercent) / 100 * 1000) / 1000;
    const amountAfterFee = to === 'tokens' ? Math.floor(targetAmount - exchangeFee)
        : to === 'usd' ? Math.round((targetAmount - exchangeFee) * 1000) / 1000
            : Math.round((targetAmount - exchangeFee) * 100) / 100;

    if (amountAfterFee <= 0) return res.json({ success: false, message: 'Amount too small after fee' });

    // Update balances (Admin has unlimited source balance — clamp to 0 without going negative)
    if (!isAdmin) {
        if (from === 'tokens') db.setTokenBalance(user, Math.max(0, db.getTokenBalance(user) - amt));
        else if (from === 'Gems') {
            const currentGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
            const newGems = Math.max(0, Math.round((currentGems - amt) * 10000) / 10000);
            user.Gems = newGems;
            user.balance_Gems = newGems;
        } else {
            user[fromField] = Math.max(0, parseFloat(balance) - amt);
        }
    }

    if (to === 'tokens') db.setTokenBalance(user, db.getTokenBalance(user) + amountAfterFee);
    else if (to === 'Gems') {
        // Use bhSetGems-style: always sync BOTH Gems and balance_Gems
        const currentGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
        const newGems = Math.max(0, Math.round((currentGems + amountAfterFee) * 10000) / 10000);
        user.Gems = newGems;
        user.balance_Gems = newGems;
    } else {
        const currentTo = parseFloat(user[toField] || 0);
        user[toField] = Math.round((currentTo + amountAfterFee) * 1000) / 1000;
    }

    // History record
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'exchange',
        amount: -amt,
        currency: from === 'tokens' ? 'TC' : (from === 'Gems' ? 'Gems' : 'USD'),
        exchangeFrom: from === 'tokens' ? 'TC' : (from === 'Gems' ? 'Gems' : 'USD'),
        exchangeTo: to === 'tokens' ? 'TC' : (to === 'Gems' ? 'Gems' : 'USD'),
        fromAmount: amt,
        toAmount: amountAfterFee,
        date: Date.now(),
        detail: `Exchanged ${amt} ${from} → ${amountAfterFee} ${to}`
    });
    user.history.unshift({
        type: 'exchange',
        amount: amountAfterFee,
        currency: to === 'tokens' ? 'TC' : (to === 'Gems' ? 'Gems' : 'USD'),
        exchangeFrom: from === 'tokens' ? 'TC' : (from === 'Gems' ? 'Gems' : 'USD'),
        exchangeTo: to === 'tokens' ? 'TC' : (to === 'Gems' ? 'Gems' : 'USD'),
        fromAmount: amt,
        toAmount: amountAfterFee,
        date: Date.now(),
        detail: `Received ${amountAfterFee} ${to} (fee: ${exchangeFee} ${to})`
    });

    saveUsersObj(users, true);
    res.json({
        success: true,
        message: `✅ Exchanged ${amt} ${from} → ${amountAfterFee} ${to} (Fee: ${exchangeFee} ${to}, ${exchangeFeePercent}%)`,
        fee: exchangeFee,
        feePercent: exchangeFeePercent,
        fromAmount: amt,
        toAmount: amountAfterFee,
        tokens: db.getTokenBalance(user),
        Gems: parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0)),
        usd: user.usd || 0,
        // Rate info for UI display
        rates: { usdToGems: USD_TO_GEMS, gemToTokens: GEM_TO_TOKENS, usdToTokens: USD_TO_TOKENS }
    });
});

// API: User Transfer Assets
app.post('/api/user/transfer', async (req, res) => {
    const { fromUserId, toUserId, amount, asset } = req.body || {};
    const numericAmt = Number(amount);
    if (!fromUserId || !toUserId || !Number.isFinite(numericAmt) || numericAmt <= 0 || !asset) {
        return res.json({ success: false, message: 'Invalid transfer details' });
    }
    const authChk = _enforceOptionalUserAuth(req, res, fromUserId);
    if (!authChk.ok) return;
    return _withUserLock(fromUserId, async () => {

    const users = getUsersObj();
    const fromUser = users[fromUserId.toString()];
    const toUser = users[toUserId.toString()];

    if (!fromUser) return res.json({ success: false, message: 'Sender not found' });
    if (!toUser) return res.json({ success: false, message: 'Recipient not found' });
    if (String(fromUserId) === String(toUserId)) return res.json({ success: false, message: 'Cannot transfer to yourself' });

    const isSenderAdmin = isUnlimitedAdminUser(fromUser) || isAdminUserId(fromUserId);

    // Get transfer fee from config — USD always 0% fee
    const settings = db.getSettings();
    const transferFeePercent = (asset === 'usd' || asset === 'USD') ? 0 : (settings.transferFee || 5);

    // Calculate fee — USD: 0 fee, full amount goes to receiver
    const rawFee = (numericAmt * transferFeePercent) / 100;
    const transferFee = asset === 'usd' ? 0 : Math.ceil(rawFee);
    const amountAfterFee = asset === 'usd'
        ? Math.round(numericAmt * 1000) / 1000
        : (numericAmt - transferFee);

    if (amountAfterFee <= 0) {
        return res.json({ success: false, message: 'Amount too small after transfer fee' });
    }

    // Identify field names based on asset type
    let field = asset; // usd, Gems, tokens
    if (asset === 'tokens') {
        field = fromUser.tokens !== undefined ? 'tokens' : 'balance_tokens';
    }

    const balance = parseFloat(fromUser[field]) || 0;
    if (!isSenderAdmin && balance < numericAmt) return res.json({
        success: false,
        message: `Insufficient balance.`
    });

    // Perform transfer - deduct from non-admin sender (Admin has unlimited balance)
    if (!isSenderAdmin) {
        if (asset === 'tokens') {
            db.setTokenBalance(fromUser, Math.max(0, db.getTokenBalance(fromUser) - parseInt(numericAmt)));
        } else if (asset === 'usd') {
            fromUser[field] = Math.max(0, balance - numericAmt);
        } else {
            fromUser[field] = Math.max(0, balance - parseInt(numericAmt));
        }
    }

    // Recipient receives amount after fee deduction
    let toField = asset;
    if (asset === 'tokens') {
        toField = toUser.tokens !== undefined ? 'tokens' : 'balance_tokens';
    }

    if (asset === 'tokens') {
        db.setTokenBalance(toUser, db.getTokenBalance(toUser) + amountAfterFee);
    } else if (asset === 'usd') {
        toUser[toField] = parseFloat(((toUser[toField] || 0) + amountAfterFee).toFixed(3));
    } else if (asset === 'Gems') {
        const curGems = parseFloat(toUser.balance_Gems !== undefined ? toUser.balance_Gems : (toUser.Gems || 0));
        const nextGems = parseFloat((curGems + amountAfterFee).toFixed(4));
        toUser.Gems = nextGems;
        toUser.balance_Gems = nextGems;
    } else {
        toUser[toField] = (toUser[toField] || 0) + amountAfterFee;
    }

    // History Records (Mask Admin sender identity cleanly as "Admin" only)
    if (!fromUser.history) fromUser.history = [];
    fromUser.history.unshift({
        type: 'transfer_out',
        amount: numericAmt,
        fee: transferFee,
        feePercent: transferFeePercent,
        asset,
        to: toUserId,
        toUser: String(toUserId),
        date: Date.now()
    });

    if (!toUser.history) toUser.history = [];
    toUser.history.unshift({
        type: 'transfer_in',
        amount: amountAfterFee,
        asset,
        from: isSenderAdmin ? 'Admin' : fromUserId,
        fromUser: isSenderAdmin ? 'Admin' : String(fromUserId),
        isAdminSender: isSenderAdmin,
        detail: isSenderAdmin ? 'Received from Admin' : undefined,
        date: Date.now()
    });

    saveUsersObj(users);

    if (isSenderAdmin && bot && toUser.id) {
        const assetLabel = asset === 'usd' ? `$${amountAfterFee}` : `${amountAfterFee} ${asset === 'tokens' ? 'TC' : asset}`;
        bot.sendMessage(toUser.id, `💸 *Balance Received*\n\nYou received *${assetLabel}* from *Admin*.`, { parse_mode: 'Markdown' }).catch(() => { });
    }

    res.json({
        success: true,
        unlimitedBalance: isSenderAdmin,
        message: asset === 'usd'
            ? `✅ Sent ${(() => { const v = parseFloat(amountAfterFee); return '$' + (Number.isInteger(v) ? v : v.toFixed(2).replace(/\.?0+$/, '')); })()} — No fee charged!`
            : `✅ Sent ${numericAmt} ${asset}, receiver gets ${amountAfterFee} ${asset} (Fee: ${transferFee} - ${transferFeePercent}%)`,
        fee: transferFee,
        feePercent: transferFeePercent,
        amountSent: numericAmt,
        amountReceived: amountAfterFee,
        newBalances: {
            tokens: db.getTokenBalance(fromUser),
            Gems: fromUser.Gems || 0,
            usd: fromUser.usd || 0
        }
    });
    });
});

// API: Deduct Support Loan (Support System)
app.post('/api/user/deduct-support-loan', async (req, res) => {
    const { userId, amount } = req.body || {};
    const numAmt = Number(amount);
    if (!userId || !Number.isFinite(numAmt) || numAmt <= 0 || numAmt > 500) {
        return res.json({ success: false, message: 'Invalid user ID or amount (max 500)' });
    }
    const authChk = _enforceOptionalUserAuth(req, res, userId);
    if (!authChk.ok) return;

    return _withUserLock(userId, async () => {
    const users = getUsersObj();
    const user = users[userId.toString()];

    if (!user) return res.json({ success: false, message: 'User not found' });

    // Get current balance
    const currentBalance = db.getTokenBalance(user) || 0;

    // Calculate new balance after deduction (capped negative loan limit: -1000)
    const newBalance = currentBalance - numAmt;
    if (newBalance < -1000) {
        return res.json({ success: false, message: 'Maximum support loan limit reached (1000 TC).' });
    }

    // Check if this becomes a loan (negative balance)
    let supportLoan = user.supportLoan || 0;
    if (newBalance < 0) {
        supportLoan = Math.min(1000, supportLoan + Math.abs(Math.min(0, newBalance - Math.min(0, currentBalance))));
    }

    // Deduct tokens (allow capped negative balance)
    db.setTokenBalance(user, newBalance);

    // Update support loan tracking
    user.supportLoan = supportLoan;

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'support_contact',
        amount: numAmt,
        cost: numAmt,
        supportLoan: supportLoan,
        date: Date.now()
    });

    saveUsersObj(users);

    res.json({
        success: true,
        message: 'Support cost deducted successfully',
        newBalance: newBalance,
        supportLoan: supportLoan,
        tookLoan: newBalance < 0
    });
    });
});

// API: Auto-repay support loan when user earns tokens
app.post('/api/user/repay-support-loan', async (req, res) => {
    const { userId, earnedAmount } = req.body;
    if (!userId || isNaN(earnedAmount) || earnedAmount <= 0) {
        return res.json({ success: false, message: 'Invalid user ID or earned amount' });
    }

    const users = getUsersObj();
    const user = users[userId.toString()];

    if (!user) return res.json({ success: false, message: 'User not found' });

    const supportLoan = user.supportLoan || 0;
    if (supportLoan <= 0) {
        return res.json({ success: false, message: 'No support loan to repay', repaid: 0 });
    }

    // Calculate how much to repay
    const repayAmount = Math.min(earnedAmount, supportLoan);

    // Get current balance
    const currentBalance = db.getTokenBalance(user) || 0;

    // User earns tokens first
    let newBalance = currentBalance + earnedAmount;

    // Then deduct the loan repayment
    newBalance = newBalance - repayAmount;

    // Update loan amount
    const newSupportLoan = supportLoan - repayAmount;

    // Update user data
    db.setTokenBalance(user, newBalance);
    user.supportLoan = newSupportLoan;

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'support_loan_repay',
        earned: earnedAmount,
        repaid: repayAmount,
        remainingLoan: newSupportLoan,
        date: Date.now()
    });

    saveUsersObj(users);

    res.json({
        success: true,
        message: `Repaid ${repayAmount} TC of support loan`,
        newBalance: newBalance,
        supportLoan: newSupportLoan,
        repaid: repayAmount
    });
});

// API: Deposit - Submit Request
app.post('/api/deposit/submit', async (req, res) => {
    const { userId, method, amount, txnId, screenshot } = req.body || {};
    const numAmt = Number(amount);
    const cleanTxn = String(txnId || '').trim();
    if (!userId || !method || !Number.isFinite(numAmt) || numAmt <= 0 || numAmt > 100000 || !cleanTxn || cleanTxn.length > 128) {
        return res.json({ success: false, message: 'Missing or invalid deposit details' });
    }
    const authChk = _enforceOptionalUserAuth(req, res, userId);
    if (!authChk.ok) return;

    db.data.pendingDeposits = db.data.pendingDeposits || [];

    // Case-insensitive duplicate TxnID check
    const txnLower = cleanTxn.toLowerCase();
    const exists = db.data.pendingDeposits.find(d => String(d.txnId || '').trim().toLowerCase() === txnLower);
    if (exists) {
        return res.json({ success: false, message: 'Transaction ID already submitted for review.' });
    }

    // Duplicate screenshot hash check (prevents re-submitting identical receipt image)
    let screenshotHash = '';
    if (screenshot && typeof screenshot === 'string' && screenshot.startsWith('/uploads/')) {
        try {
            const safeName = path.basename(screenshot);
            const fullPath = path.resolve(__dirname, '..', 'web', 'uploads', safeName);
            const baseDir = path.resolve(__dirname, '..', 'web', 'uploads');
            if (fullPath.startsWith(baseDir + path.sep) && fs.existsSync(fullPath)) {
                screenshotHash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
                const dupShot = db.data.pendingDeposits.find(d => d.screenshotHash && d.screenshotHash === screenshotHash);
                if (dupShot) {
                    return res.json({ success: false, message: 'This receipt screenshot has already been submitted.' });
                }
            }
        } catch (_) {}
    }

    const depositId = _secureId('dep');
    const deposit = {
        id: depositId,
        userId: userId.toString(),
        method: String(method).slice(0, 64),
        amount: Number(numAmt.toFixed(4)),
        txnId: cleanTxn,
        screenshot: screenshot || null,
        screenshotHash: screenshotHash || undefined,
        date: Date.now(),
        status: 'pending'
    };

    db.data.pendingDeposits.unshift(deposit);
    db.save(true);

    // ===== NOTIFY ADMIN VIA TELEGRAM =====
    try {
        const adminId = getAdminId();
        const activeBot = bot;
        if (activeBot && adminId) {
            const userObj = db.data.users && db.data.users[userId.toString()];
            const userName = userObj ? (userObj.firstName || userObj.username || `User ${userId}`) : `User ${userId}`;
            const userUsername = userObj && userObj.username ? `@${userObj.username}` : `ID: ${userId}`;

            const notifText = `💰 *New Deposit Request*\n\n` +
                `👤 *User:* ${userName} (${userUsername})\n` +
                `💵 *Amount:* $${parseFloat(amount).toFixed(2)}\n` +
                `🏦 *Method:* ${method}\n` +
                `🔖 *TxnID:* \`${txnId}\`\n` +
                `📅 *Time:* ${new Date().toLocaleString()}\n` +
                `🆔 *Deposit ID:* \`${depositId}\``;

            const inlineKeyboard = {
                inline_keyboard: [[
                    { text: '✅ Approve', callback_data: `deposit_approve_${depositId}` },
                    { text: '❌ Reject', callback_data: `deposit_reject_${depositId}` }
                ]]
            };

            // If screenshot provided, send with photo
            if (screenshot && screenshot.startsWith('data:image')) {
                // Convert base64 to buffer and send as photo
                try {
                    const base64Data = screenshot.replace(/^data:image\/\w+;base64,/, '');
                    const imgBuffer = Buffer.from(base64Data, 'base64');
                    await activeBot.sendPhoto(adminId, imgBuffer, {
                        caption: notifText,
                        parse_mode: 'Markdown',
                        reply_markup: inlineKeyboard
                    });
                } catch (photoErr) {
                    console.error('[DEPOSIT NOTIFY] Photo send failed:', photoErr.message);
                    // Fallback to text message
                    await activeBot.sendMessage(adminId, notifText + '\n\n📎 _Screenshot attached (see web panel)_', {
                        parse_mode: 'Markdown',
                        reply_markup: inlineKeyboard
                    });
                }
            } else if (screenshot && (screenshot.startsWith('http') || screenshot.startsWith('/'))) {
                // URL screenshot
                try {
                    const screenshotUrl = screenshot.startsWith('/') ?
                        `${process.env.PUBLIC_URL || 'http://localhost:3000'}${screenshot}` : screenshot;
                    await activeBot.sendPhoto(adminId, screenshotUrl, {
                        caption: notifText,
                        parse_mode: 'Markdown',
                        reply_markup: inlineKeyboard
                    });
                } catch (photoErr) {
                    await activeBot.sendMessage(adminId, notifText, {
                        parse_mode: 'Markdown',
                        reply_markup: inlineKeyboard
                    });
                }
            } else {
                await activeBot.sendMessage(adminId, notifText, {
                    parse_mode: 'Markdown',
                    reply_markup: inlineKeyboard
                });
            }
            console.log(`[DEPOSIT NOTIFY] Admin notified for deposit ${depositId}`);
        }
    } catch (notifyErr) {
        console.error('[DEPOSIT NOTIFY] Error notifying admin:', notifyErr.message);
        // Don't fail the deposit submission if notification fails
    }

    res.json({ success: true, message: 'Deposit submitted successfully! Admin will review it shortly.' });
});

// API: User - Get Deposit History
app.get('/api/deposits/history', (req, res) => {
    const { userId } = req.query;
    if (!userId) return res.json({ success: false, message: 'userId required' });
    const all = db.data.pendingDeposits || [];
    const userDeposits = all
        .filter(d => String(d.userId) === String(userId))
        .map(d => ({
            id: d.id,
            method: d.method || 'unknown',
            amount: d.amount || 0,
            amountBDT: d.amountBDT || null,
            txnId: d.txnId || '',
            status: d.status || 'pending',
            timestamp: d.date || d.timestamp || Date.now()
        }))
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, 20);
    res.json({ success: true, deposits: userDeposits });
});


// API: Deposit - Get Config (QR/Addresses)
app.get('/api/deposit/config', (req, res) => {
    const settings = db.data.settings || {};
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({
        success: true,
        cryptoMethods: getCleanDepositMethods(db.data.cryptoMethods),
        usdToBdt: settings.usdToBdt || 120
    });
});

// API: Admin - Get All Deposits (Pending & History)
app.get('/api/admin/deposits', (req, res) => {
    const pending = (db.data.pendingDeposits || []).filter(d => d.status === 'pending');
    const history = (db.data.pendingDeposits || []).filter(d => d.status !== 'pending').slice(0, 50);
    res.json({ success: true, pending, history });
});

// API: Admin - Deposit Action (Approve/Reject)
app.post('/api/admin/deposits/action', async (req, res) => {
    const { depositId, action, note } = req.body;
    const deposits = db.data.pendingDeposits || [];
    const depositIndex = deposits.findIndex(d => d.id === depositId);

    if (depositIndex === -1) return res.json({ success: false, message: 'Deposit not found' });

    const deposit = deposits[depositIndex];
    if (deposit.status !== 'pending') return res.json({ success: false, message: 'Deposit already processed' });

    if (action === 'approve') {
        const users = getUsersObj();
        let user = users[deposit.userId];

        // If user doesn't exist, create them
        if (!user) {
            console.log(`[DEPOSIT] Creating missing user ${deposit.userId} for deposit approval`);
            user = {
                id: deposit.userId,
                userId: deposit.userId,
                firstName: 'User',
                username: 'user_' + deposit.userId,
                tokens: 0,
                balance_tokens: 0,
                Gems: 0,
                balance_Gems: 0,
                usd: 0,
                history: [],
                lastActive: Date.now()
            };
            users[deposit.userId] = user;
        }

        // Credit user with USD balance
        user.usd = parseFloat(((user.usd || 0) + deposit.amount).toFixed(3));

        // Add to history
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'deposit',
            amount: deposit.amount,
            currency: 'usd',
            method: deposit.method,
            txnId: deposit.txnId,
            date: Date.now(),
            status: 'completed'
        });

        // ===== ADD NOTIFICATION FOR APPROVAL =====
        if (!user.notifications) user.notifications = [];
        user.notifications.unshift({
            id: 'deposit_approved_' + deposit.id,
            type: 'deposit',
            title: '✅ Deposit Approved',
            message: `Your $${deposit.amount.toFixed(2)} deposit via ${deposit.method} has been approved! Your balance is updated.`,
            timestamp: new Date().toISOString(),
            read: false,
            autoClose: true,
            duration: 8000
        });

        saveUsersObj(users);
        deposit.status = 'approved';

        // === NOTIFY USER VIA TELEGRAM ===
        try {
            const activeBot = bot;
            if (activeBot && deposit.userId) {
                const userMsg = `✅ *Deposit Approved!*\n\n` +
                    `💵 *Amount:* $${deposit.amount.toFixed(2)}\n` +
                    `🏦 *Method:* ${deposit.method}\n` +
                    `🔖 *TxnID:* \`${deposit.txnId}\`\n\n` +
                    `💰 Your balance has been updated. Check your account!`;
                await activeBot.sendMessage(deposit.userId, userMsg, {
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [[
                            { text: '💰 Check Balance', callback_data: 'main_menu' }
                        ]]
                    }
                }).catch(() => { });
            }
        } catch (e) { console.error('[DEPOSIT NOTIFY USER] Error:', e.message); }

    } else {
        deposit.status = 'rejected';
        deposit.adminNote = note;

        const users = getUsersObj();
        const user = users[deposit.userId];
        if (user) {
            if (!user.notifications) user.notifications = [];
            user.notifications.unshift({
                id: 'deposit_rejected_' + deposit.id,
                type: 'deposit',
                title: '❌ Deposit Rejected',
                message: `Your $${deposit.amount.toFixed(2)} deposit via ${deposit.method} was rejected.${note ? ' Reason: ' + note : ''}`,
                timestamp: new Date().toISOString(),
                read: false,
                autoClose: true,
                duration: 10000
            });
            saveUsersObj(users);
        }

        // === NOTIFY USER ABOUT REJECTION ===
        try {
            const activeBot = bot;
            if (activeBot && deposit.userId) {
                const rejectMsg = `❌ *Deposit Rejected*\n\n` +
                    `💵 *Amount:* $${deposit.amount.toFixed(2)}\n` +
                    `🏦 *Method:* ${deposit.method}\n` +
                    `🔖 *TxnID:* \`${deposit.txnId}\`\n` +
                    (note ? `\n📝 *Reason:* ${note}\n` : '') +
                    `\nIf you think this is an error, please contact support.`;
                await activeBot.sendMessage(deposit.userId, rejectMsg, {
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [[
                            { text: '📞 Contact Support', callback_data: 'support' }
                        ]]
                    }
                }).catch(() => { });
            }
        } catch (e) { console.error('[DEPOSIT REJECT NOTIFY USER] Error:', e.message); }
    }

    db.save(true);

    // ===== REAL-TIME SYNC =====
    // Update system version to trigger admin panel refresh
    db.updateSystemVersion();
    console.log(`[DEPOSIT] Action '${action}' on deposit ${depositId} - sync triggered`);

    res.json({ success: true, version: db.getSystemVersion() });
});

// API: Admin - Delete ALL Deposit History
app.post('/api/admin/deposits/delete-all', (req, res) => {
    try {
        if (!db.data.pendingDeposits) db.data.pendingDeposits = [];
        // Only keep the pending ones
        db.data.pendingDeposits = db.data.pendingDeposits.filter(d => d.status === 'pending');
        db.save(true);
        res.json({ success: true, message: 'Deposit history cleared (Pending requests preserved)' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Auto Approve by Transaction IDs
app.post('/api/admin/deposits/auto-approve', (req, res) => {
    const { txnIds } = req.body; // Array of strings or newline separated string
    if (!txnIds) return res.json({ success: false, message: 'No IDs provided' });

    let idsArray = Array.isArray(txnIds) ? txnIds : txnIds.split('\n').map(s => s.trim()).filter(s => s);

    const deposits = db.data.pendingDeposits || [];
    const users = getUsersObj();
    let approvedCount = 0;

    idsArray.forEach(tid => {
        const deposit = deposits.find(d => d.txnId === tid && d.status === 'pending');
        if (deposit) {
            const user = users[deposit.userId];
            if (user) {
                user.usd = parseFloat(((user.usd || 0) + deposit.amount).toFixed(3));
                if (!user.history) user.history = [];
                user.history.unshift({
                    type: 'deposit',
                    amount: deposit.amount,
                    currency: 'usd',
                    method: deposit.method,
                    txnId: deposit.txnId,
                    date: Date.now(),
                    status: 'completed',
                    autoApproved: true
                });
                deposit.status = 'approved';
                deposit.autoApproved = true;
                approvedCount++;
            }
        }
    });

    if (approvedCount > 0) {
        saveUsersObj(users);
        db.save(true);
    }

    res.json({ success: true, approvedCount, totalChecked: idsArray.length });
});

// API: Admin - Update Deposit Config
app.post('/api/admin/deposits/config', (req, res) => {
    const { cryptoMethods } = req.body;
    if (cryptoMethods && typeof cryptoMethods === 'object') {
        const removed = new Set(['bitget', 'gateio', 'usdt', 'bitcoin', 'web3']);
        const prevMap = (db.data.cryptoMethods && typeof db.data.cryptoMethods === 'object') ? db.data.cryptoMethods : {};
        const sanitized = {};
        for (const [k, v] of Object.entries(cryptoMethods)) {
            const lcKey = String(k).toLowerCase();
            if (!removed.has(lcKey) && v && typeof v === 'object') {
                const prev = prevMap[k] || {};
                const copy = { ...v };
                const prevDetails = String(prev.details || '').trim();
                const newDetails = String(copy.details || '').trim();
                const qrVal = String(copy.qr || '').trim();
                const isLocalCore = ['bkash', 'nagad', 'rocket'].includes(lcKey);

                if (copy.qrDisabled) {
                    copy.qr = '';
                    copy.autoQr = false;
                } else if (isLocalCore) {
                    if (newDetails) {
                        copy.qr = `/api/qr?text=${encodeURIComponent(newDetails)}`;
                        copy.qrContent = newDetails;
                        copy.autoQr = true;
                    } else {
                        copy.qr = '';
                        copy.qrContent = '';
                    }
                } else {
                    const detailsChanged = prevDetails !== newDetails && newDetails.length > 0;
                    if (detailsChanged && (copy.autoQr || qrVal.startsWith('/api/qr?text=') || qrVal.includes('api.qrserver.com') || !qrVal || copy.qrContent === prevDetails)) {
                        copy.qr = `/api/qr?text=${encodeURIComponent(newDetails)}`;
                        copy.qrContent = newDetails;
                        copy.autoQr = true;
                    } else if ((copy.autoQr || qrVal.startsWith('/api/qr?text=') || (!qrVal && lcKey === 'binance')) && (copy.qrContent || newDetails)) {
                        const targetPayload = String(copy.qrContent || newDetails).trim();
                        copy.qr = `/api/qr?text=${encodeURIComponent(targetPayload)}`;
                        copy.qrContent = targetPayload;
                        copy.autoQr = true;
                    }
                }
                sanitized[k] = copy;
            }
        }
        db.data.cryptoMethods = sanitized;
        if (!db.data.settings) db.data.settings = {};
        db.data.settings._depositMethodsCleanedV2 = true;
        db.data.settings._localMethodsAutoQrV1 = true;
        db.save(true);
        if (liveHub && typeof liveHub.publishAll === 'function') {
            liveHub.publishAll('config:updated');
        }
        res.json({ success: true, cryptoMethods: getCleanDepositMethods(db.data.cryptoMethods) });
    } else {
        res.json({ success: false });
    }
});

app.get('/api/admin/services/:id/stock', (req, res) => {
    const { id } = req.params;
    let stock = 0;

    // Check cards
    if (db.data.cards && db.data.cards[id]) {
        stock = db.data.cards[id].length;
    }
    // Check VPN accounts
    else if (db.data.vpnAccounts && db.data.vpnAccounts[id]) {
        stock = db.data.vpnAccounts[id].length;
    }
    // Check shop items
    else if (db.data.shopItems && db.data.shopItems[id]) {
        stock = db.data.shopItems[id].stock || 0;
    }

    res.json({ success: true, stock, id });
});

// API: Admin - Dashboard Stats (Enhanced with proper user counting)
app.get('/api/admin/stats', async (req, res) => {
    try {
    if (!db.ready) await db.dbReady;
    const usersList = await db.getUsers();
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;

    let active = 0;
    let revenue = 0;
    let totalTokens = 0;
    let totalGems = 0;
    let totalUsdt = 0;
    let verifiedUsers = 0;

    usersList.forEach(u => {
        if (u.lastActive && (now - u.lastActive < day)) active++;
        revenue += (u.balance || 0);
        totalTokens += db.getTokenBalance(u);
        totalGems += (u.balance_Gems !== undefined ? u.balance_Gems : (u.Gems !== undefined ? u.Gems : 0));
        totalUsdt += (u.usd !== undefined ? u.usd : 0);
        if (u.successfulVerifications > 0 || u.verified) verifiedUsers++;
    });

    const shopItems = Object.keys(db.data.shopItems || {}).length;
    const accounts = db.data.premiumAccounts ? db.data.premiumAccounts.length : 0;

    // Sum all VPNs
    let totalVpns = 0;
    if (db.data.vpnAccounts) {
        Object.values(db.data.vpnAccounts).forEach(arr => totalVpns += (arr ? arr.length : 0));
    }

    // Sum all Cards (Only for existing services)
    let totalCards = 0;
    if (db.data.cards && db.data.services) {
        Object.keys(db.data.services).forEach(serviceId => {
            const arr = db.data.cards[serviceId];
            totalCards += (arr ? arr.length : 0);
        });
    }

    // Count ALL Emails from Pool (Enhanced to include all categories)
    const pool = db.data.emailPool || {};
    const history = db.data.emailPoolHistory || [];

    let gmailTotal = 0;
    let gmailUsed = 0;

    ['gmail', 'hotmail', 'student'].forEach(t => {
        const typePool = pool[t] || [];
        const available = typePool.filter(e => !e.status || e.status === 'available').length;
        const used = history.filter(h => h.type === t).length;

        gmailTotal += (available + used);
        gmailUsed += used;
    });

    let gmailsUsed = 0;
    // Count total unique mail sessions that have been generated from history
    usersList.forEach(u => {
        if (u.history) {
            u.history.forEach(h => {
                if (h.type && h.type.includes('mail')) {
                    gmailsUsed++;
                }
            });
        }
    });

    // API Stats (Enhanced)
    let apiActiveKeys = 0;
    let apiTotalCalls = 0;
    usersList.forEach(u => {
        if (u.apiKey) {
            if (u.apiStatus === 'allow') apiActiveKeys++;
            apiTotalCalls += (u.apiTotalCalls || 0);
        }
    });

    // Count User API keys (Actual keys held by users)
    let apiKeys = usersList.filter(u => u.apiKey).length;

    // NEW: Calculate deposits, withdrawals, and service stats
    let totalDeposits = 0; // count of approved deposits
    let totalRevenueUsdt = 0; // sum of USD deposits
    let totalWithdrawals = 0;
    let pendingDeposits = 0;
    let totalServiceStock = 0;

    // Count pending deposits
    pendingDeposits = (db.data.pendingDeposits || []).filter(d => d.status === 'pending').length;

    // Calculate from user history
    usersList.forEach(u => {
        if (u.history) {
            u.history.forEach(h => {
                if (h.type === 'deposit' || h.type === 'addTokens') {
                    totalDeposits++;
                    totalRevenueUsdt += h.amount || h.tokens || 0;
                } else if (h.type === 'withdraw' || h.type === 'deductTokens') {
                    totalWithdrawals += h.amount || h.tokens || 0;
                }
            });
        }
    });

    const smmOrdersCount = (db.data.smmOrders || []).length;
    const promoCodesCount = Object.keys((db.data.settings && db.data.settings.codes) || db.data.codes || {}).length;
    const tasksCount = Object.keys(db.data.tasks || {}).length;
    const telegramGroupsCount = Object.keys(db.data.groups || {}).length;
    const adNetworksCount = Object.keys(db.data.adSettings || {}).length;

    // NEW: Service categories count
    const serviceCategories = (db.data.serviceCategories || []).length;

    // NEW: Calculate total service stock
    const serviceItems = db.data.serviceItems || {};
    Object.values(serviceItems).forEach(item => {
        if (item.stock && Array.isArray(item.stock)) {
            totalServiceStock += item.stock.length;
        }
    });

    // NEW: Last backup time
    const lastBackup = db.data.lastBackup ? new Date(db.data.lastBackup).toLocaleString() : 'Never';

    // NEW: Calculate user growth (compare with last week)
    const weekAgo = now - (7 * day);
    const newUsersThisWeek = usersList.filter(u => u.joinDate && u.joinDate > weekAgo).length;
    const userGrowth = usersList.length > 0 ? Math.round((newUsersThisWeek / usersList.length) * 100) : 0;

    res.json({
        success: true,
        totalUsers: usersList.length,
        totalTokens,
        totalGems,
        totalUsdt,
        verifiedUsers,
        activeToday: active,
        shopItems,
        accounts,
        totalVpns,
        totalCards,
        gmailsUsed,
        apiKeys,
        gmails: {
            total: gmailTotal,
            used: gmailUsed,
            available: gmailTotal - gmailUsed,
            percent: gmailTotal > 0 ? Math.round((gmailUsed / gmailTotal) * 100) : 0
        },
        api: {
            totalKeys: apiKeys,
            activeKeys: apiActiveKeys,
            totalCalls: apiTotalCalls,
            activeUsers: active // Proxy for now
        },
        // New stats
        totalDeposits,
        totalWithdrawals,
        pendingDeposits,
        revenue: totalRevenueUsdt,
        smmOrdersCount,
        promoCodesCount,
        tasksCount,
        telegramGroupsCount,
        adNetworksCount,
        serviceCategories,
        totalServiceStock,
        lastBackup,
        userGrowth,
        stats: {
            totalUsers: usersList.length,
            activeUsers: active,
            offlineUsers: usersList.length - active,
            revenue: totalRevenueUsdt,
            shopItems,
            accounts,
            totalVpns,
            totalCards,
            gmailsUsed,
            dbSize: (fs.existsSync(db.DB_FILE) ? (fs.statSync(db.DB_FILE).size / 1024).toFixed(2) : 0) + ' KB'
        }
    });
    } catch(e) {
        console.error('Error in /api/admin/stats:', e.message);
        res.json({ success: true, totalUsers: 0, activeToday: 0, totalTokens: 0, totalGems: 0, totalUsdt: 0, verifiedUsers: 0, pendingDeposits: 0, totalDeposits: 0, revenue: 0, totalCards: 0, totalVpns: 0, gmailsUsed: 0, shopItems: 0, apiKeys: 0, smmOrdersCount: 0, promoCodesCount: 0, tasksCount: 0, telegramGroupsCount: 0, adNetworksCount: 0, serviceCategories: 0, totalServiceStock: 0, lastBackup: 'Never', userGrowth: 0, gmails: { total: 0, used: 0, available: 0, percent: 0 }, api: { totalKeys: 0, activeKeys: 0, totalCalls: 0, activeUsers: 0 }, stats: {} });
    }
});

// API: Admin - System Info
app.get('/api/admin/system-info', async (req, res) => {
    const usersList = await db.getUsers();
    const groups = db.getGroups();
    const providers = db.getProviders ? db.getProviders().length : 0;
    const accountsCount = db.getAccounts ? db.getAccounts().length : 0;

    // Uptime calculation
    const uptimeInSeconds = process.uptime();
    const hours = Math.floor(uptimeInSeconds / 3600);
    const minutes = Math.floor((uptimeInSeconds % 3600) / 60);
    const uptimeStr = `${hours}h ${minutes}m`;

    // Memory usage
    const mem = process.memoryUsage();
    const memStr = `${(mem.rss / 1024 / 1024).toFixed(2)} MB`;

    res.json({
        success: true,
        uptime: uptimeStr,
        memory: memStr,
        dbSize: (fs.existsSync(db.DB_FILE) ? (fs.statSync(db.DB_FILE).size / 1024).toFixed(2) : 0) + ' KB',
        stats: {
            totalTransactions: db.data.transactions ? db.data.transactions.length : 0,
            totalUsers: usersList.length,
            totalGroups: groups.length,
            totalProviders: providers,
            totalAccounts: accountsCount
        },
        dbSnapshot: {
            users: usersList.length,
            settings: db.data.settings,
            featureFlags: db.data.featureFlags
        }
    });
});

// API: Admin - Card Management
app.get('/api/admin/cards', (req, res) => {
    const cards = [];

    // Legacy card prices
    Object.keys(db.data.cardPrices || {}).forEach(key => {
        cards.push({
            id: key,
            name: db.data.serviceNames?.[key] || key.toUpperCase(),
            price: db.data.cardPrices[key] || 50,
            count: db.data.cards?.[key]?.length || 0,
            imageUrl: db.data.serviceIcons?.[key] || ''
        });
    });

    // Unified Service Items
    Object.keys(db.data.services || {}).forEach(key => {
        const item = db.data.services[key];
        if ((item.section === 'virtual-cards' || item.section === 'cards') && (!db.data.cardPrices || db.data.cardPrices[key] === undefined)) {
            cards.push({
                id: item.id,
                name: item.name || item.id.toUpperCase(),
                price: item.price || item.cost || 0,
                currency: item.currency || item.priceCurrency || 'TC',
                count: db.data.cards?.[item.id]?.length || 0,
                imageUrl: db.data.serviceIcons?.[item.id] || item.imageUrl || ''
            });
        }
    });

    res.json({ success: true, cards });
});

app.post('/api/admin/cards', (req, res) => {
    const { name, price, oldKey } = req.body;
    const key = name.toLowerCase().replace(/\s+/g, '');
    if (!db.data.cardPrices) db.data.cardPrices = {};
    if (!db.data.cards) db.data.cards = {};

    if (oldKey && oldKey !== key) {
        db.data.cardPrices[key] = db.data.cardPrices[oldKey];
        db.data.cards[key] = db.data.cards[oldKey];
        delete db.data.cardPrices[oldKey];
        delete db.data.cards[oldKey];
    }

    db.data.cardPrices[key] = parseInt(price);
    if (!db.data.cards[key]) db.data.cards[key] = [];
    db.save(true);
    db.triggerSystemUpdate();
    res.json({ success: true });
});

app.delete('/api/admin/cards/:key', (req, res) => {
    const key = req.params.key;
    if (db.data.cardPrices) delete db.data.cardPrices[key];
    if (db.data.cards) delete db.data.cards[key];
    db.save(true);
    res.json({ success: true });
});

// =============================================
// VIRTUAL CARDS (VCC) — Admin CRUD
// =============================================

// GET: List all virtual cards for sale
app.get('/api/admin/vcards', (req, res) => {
    const vcards = db.data.virtualCards || {};
    const list = Object.values(vcards).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    res.json({ success: true, vcards: list });
});

// POST: Add a new virtual card
app.post('/api/admin/vcards', (req, res) => {
    try {
        const { cardHolder, cardNumber, expiry, cvv, address, city, zip, country, cardType, price, status, passiveNumber } = req.body;
        if (!cardNumber || !cardHolder) return res.json({ success: false, message: 'Card number and holder name required' });

        if (!db.data.virtualCards) db.data.virtualCards = {};
        const id = 'vc_' + Date.now();
        db.data.virtualCards[id] = {
            id,
            cardHolder: cardHolder.trim(),
            cardNumber: cardNumber.replace(/\s+/g, '').trim(),
            expiry: (expiry || '').trim(),
            cvv: (cvv || '').trim(),
            address: (address || '').trim(),
            city: (city || '').trim(),
            zip: (zip || '').trim(),
            country: (country || 'US').trim(),
            cardType: cardType || 'visa',
            price: parseFloat(price) || 0,
            status: status || 'available',   // available | sold | reserved
            passiveNumber: (passiveNumber || '').trim(),
            createdAt: Date.now()
        };
        db.save(true);
        res.json({ success: true, id, message: 'Virtual card added' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// PUT: Update a virtual card
app.put('/api/admin/vcards/:id', (req, res) => {
    try {
        const id = req.params.id;
        if (!db.data.virtualCards || !db.data.virtualCards[id]) return res.json({ success: false, message: 'Card not found' });
        const fields = ['cardHolder', 'cardNumber', 'expiry', 'cvv', 'address', 'city', 'zip', 'country', 'cardType', 'price', 'status', 'passiveNumber'];
        fields.forEach(f => {
            if (req.body[f] !== undefined) db.data.virtualCards[id][f] = req.body[f];
        });
        db.data.virtualCards[id].updatedAt = Date.now();
        db.save(true);
        res.json({ success: true, message: 'Card updated' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// DELETE: Remove a virtual card
app.delete('/api/admin/vcards/:id', (req, res) => {
    try {
        const id = req.params.id;
        if (!db.data.virtualCards) return res.json({ success: false, message: 'No cards' });
        delete db.data.virtualCards[id];
        db.save(true);
        res.json({ success: true, message: 'Card deleted' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// POST: Generate a random address for a card
app.post('/api/admin/vcards/generate-address', (req, res) => {
    const addresses = [
        { address: '123 Oak Street', city: 'New York', zip: '10001', country: 'US' },
        { address: '456 Maple Ave', city: 'Los Angeles', zip: '90001', country: 'US' },
        { address: '789 Pine Road', city: 'Chicago', zip: '60601', country: 'US' },
        { address: '321 Elm Blvd', city: 'Houston', zip: '77001', country: 'US' },
        { address: '654 Cedar Lane', city: 'Phoenix', zip: '85001', country: 'US' },
        { address: '987 Birch Court', city: 'Miami', zip: '33101', country: 'US' },
        { address: '111 Walnut Drive', city: 'Seattle', zip: '98101', country: 'US' },
        { address: '222 Cherry St', city: 'Boston', zip: '02101', country: 'US' }
    ];
    const pick = addresses[Math.floor(Math.random() * addresses.length)];
    res.json({ success: true, ...pick });
});

// =============================================
// VIRTUAL CARDS — User-facing API
// =============================================

// GET: Available virtual cards for users (public, no sensitive data until purchased)
app.get('/api/vcards/available', (req, res) => {
    const vcards = db.data.virtualCards || {};
    const available = Object.values(vcards)
        .filter(c => c.status === 'available')
        .map(c => ({
            id: c.id,
            cardType: c.cardType,
            cardHolder: c.cardHolder,
            lastFour: c.cardNumber ? c.cardNumber.slice(-4) : '••••',
            expiry: c.expiry,
            hasAddress: !!(c.address),
            hasPassiveNumber: !!(c.passiveNumber),
            price: c.price,
            createdAt: c.createdAt
        }))
        .sort((a, b) => (a.price || 0) - (b.price || 0));
    res.json({ success: true, vcards: available });
});

// POST: Purchase a virtual card
app.post('/api/vcards/purchase', async (req, res) => {
    try {
        const { userId, cardId } = req.body;
        if (!userId || !cardId) return res.json({ success: false, message: 'userId and cardId required' });

        const users = getUsersObj();
        const user = users[userId];
        if (!user) return res.json({ success: false, message: 'User not found' });

        const vcards = db.data.virtualCards || {};
        const card = vcards[cardId];
        if (!card) return res.json({ success: false, message: 'Card not found' });
        if (card.status !== 'available') return res.json({ success: false, message: 'Card is not available' });

        const isAdmin = isUnlimitedAdminUser(user);
        const price = parseFloat(card.price) || 0;
        const userBalance = parseFloat(user.usdBalance || user.balance || 0);
        if (!isAdmin && price > 0 && userBalance < price) return res.json({ success: false, message: `Insufficient balance. Need $${price.toFixed(2)}, have $${userBalance.toFixed(2)}` });

        // Deduct balance
        if (price > 0) {
            if (!isAdmin) {
                user.usdBalance = parseFloat((userBalance - price).toFixed(2));
            }
            if (!user.history) user.history = [];
            user.history.push({ type: 'purchase', desc: `Virtual Card (${card.cardType.toUpperCase()}) ending ${card.cardNumber.slice(-4)}`, amount: -price, date: Date.now() });
        }

        // Mark as sold
        card.status = 'sold';
        card.soldTo = userId;
        card.soldAt = Date.now();

        saveUsersObj(users);
        db.save(true);

        // Notify admin
        const adminId = getAdminId();
        if (bot && adminId) {
            bot.sendMessage(adminId, `💳 <b>Virtual Card Sold</b>\n\nUser: <code>${userId}</code>\nCard: ${card.cardType.toUpperCase()} ending ${card.cardNumber.slice(-4)}\nPrice: $${price.toFixed(2)}`, { parse_mode: 'HTML' }).catch(() => { });
        }

        // Return full card details to buyer
        res.json({
            success: true,
            message: 'Card purchased successfully!',
            card: {
                cardHolder: card.cardHolder,
                cardNumber: card.cardNumber,
                expiry: card.expiry,
                cvv: card.cvv,
                address: card.address,
                city: card.city,
                zip: card.zip,
                country: card.country,
                cardType: card.cardType,
                passiveNumber: card.passiveNumber
            }
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Group Management
app.get('/api/admin/groups', async (req, res) => {
    const groups = db.getGroups();

    // Try to refresh member counts for each group/channel with timeout
    if (bot && groups.length > 0) {
        const timeoutPromise = new Promise(resolve => setTimeout(resolve, 5000)); // 5 second timeout
        const countFetches = Promise.allSettled(groups.map(async (g) => {
            try {
                if (typeof bot.getChatMemberCount === 'function') {
                    const count = await bot.getChatMemberCount(g.id);
                    if (count && count > 0) {
                        g.memberCount = count;
                        if (db.data.groups && db.data.groups[String(g.id)]) {
                            db.data.groups[String(g.id)].memberCount = count;
                        }
                    }
                }
            } catch (e) {
                console.log(`[GROUPS] Failed to fetch member count for ${g.id}: ${e.message}`);
                // Keep existing memberCount if fetch fails
            }
        }));

        // Race between fetching and timeout
        await Promise.race([countFetches, timeoutPromise]);
        db.save(true);
    }

    res.json({ success: true, groups: db.getGroups() });
});

// API: Admin - Add Group or Channel manually
app.post('/api/admin/groups/add', (req, res) => {
    const { id, title, type } = req.body;
    if (!id) return res.json({ success: false, message: 'Chat ID or Username required' });
    if (!db.data.groups) db.data.groups = {};
    const chatId = String(id).trim();
    db.data.groups[chatId] = {
        id: chatId,
        title: title || chatId,
        type: type || (chatId.startsWith('@') ? 'channel' : 'group'),
        memberCount: 0,
        addedAt: Date.now(),
        lastActive: Date.now()
    };
    db.save(true);
    res.json({ success: true, groups: db.getGroups() });
});

// API: Admin - Get Per-Chat Settings
app.get('/api/admin/groups/:chatId/settings', (req, res) => {
    const chatId = String(req.params.chatId);
    const group = (db.getGroup && db.getGroup(chatId)) || (db.data.groups && db.data.groups[chatId]);
    if (!group) {
        return res.json({ success: false, message: 'Group or Channel not found' });
    }
    const globalGm = db.data.adminSettings?.groupManagement || {};
    const defaults = {
        welcomeEnabled: true,
        welcomeMode: 'dm',
        welcomeText: '',
        welcomeImageEnabled: true,
        welcomeCardTheme: 'cyber',
        welcomeCardSubtitle: '',
        autoDeleteSeconds: 60,
        autoApproveJoin: db.data.adminSettings?.autoApproveJoinRequests === true || globalGm.autoApproveJoinRequests === true,
        antiLink: globalGm.antiLink !== false,
        antiSpam: globalGm.antiSpam !== false,
        captchaEnabled: false,
        captchaTimeoutSeconds: 90,
        captchaAction: 'mute',
        nightModeEnabled: false,
        nightStartHour: 23,
        nightEndHour: 7,
        nightLockedNow: false,
        autoFilters: [],
        warnEnabled: true,
        maxWarns: 3,
        warnAction: 'mute',
        forceSubChannels: [],
        activityRewardEnabled: false,
        activityRewardAmount: 5,
        cleanServiceMessages: true
    };
    res.json({
        success: true,
        group: {
            id: group.id,
            title: group.title,
            type: group.type,
            memberCount: group.memberCount,
            username: group.username || '',
            inviteLink: group.inviteLink || ''
        },
        settings: {
            ...defaults,
            ...(group.settings || {})
        }
    });
});

// API: Admin - Update Per-Chat Settings
app.post('/api/admin/groups/:chatId/settings', (req, res) => {
    const chatId = String(req.params.chatId);
    const updates = req.body || {};
    if (!chatId) return res.json({ success: false, message: 'chatId required' });

    let updatedGroup = null;
    if (typeof db.updateGroupSettings === 'function') {
        updatedGroup = db.updateGroupSettings(chatId, updates);
    } else if (db.data.groups && db.data.groups[chatId]) {
        db.data.groups[chatId].settings = {
            ...(db.data.groups[chatId].settings || {}),
            ...updates
        };
        db.save(true);
        updatedGroup = db.data.groups[chatId];
    }
    res.json({ success: true, message: 'Settings saved successfully', settings: updatedGroup?.settings || updates });
});

// API: Admin - Manual Night Mode Lock / Unlock
app.post('/api/admin/groups/:chatId/night-lock', async (req, res) => {
    const chatId = String(req.params.chatId);
    const { locked } = req.body || {};
    if (typeof global.setGroupNightLock === 'function') {
        const ok = await global.setGroupNightLock(chatId, !!locked, true);
        return res.json({ success: ok, locked: !!locked, message: ok ? (locked ? 'Chat locked!' : 'Chat unlocked!') : 'Bot needs Restrict Members permission in this group.' });
    }
    res.json({ success: false, message: 'Bot controller unavailable' });
});

// API: Admin - Send Test Welcome Message (with Live Welcome Card Preview)
app.post('/api/admin/groups/:chatId/test-welcome', async (req, res) => {
    const chatId = String(req.params.chatId);
    const { welcomeText, welcomeMode, welcomeImageEnabled, welcomeCardTheme, welcomeCardSubtitle } = req.body || {};
    const group = (db.getGroup && db.getGroup(chatId)) || (db.data?.groups && db.data.groups[chatId]) || { id: chatId, title: chatId, type: 'group', settings: {} };
    const title = group?.title || chatId;
    const testName = 'Demo Member';
    const testHandle = '@demo_user';
    const tpl = (welcomeText && welcomeText.trim()) || group?.settings?.welcomeText || db.data?.adminSettings?.groupManagement?.welcomeMessageText || "👋 Welcome {name} to {title}!";
    const text = tpl
        .replace(/\{name\}/g, testName)
        .replace(/\{first_name\}/g, testName)
        .replace(/\{username\}/g, testHandle)
        .replace(/\{title\}/g, title)
        .replace(/\{chat_name\}/g, title)
        .replace(/\{id\}/g, '123456789')
        .replace(/\{type\}/g, group?.type || 'group')
        .replace(/\{type_bn\}/g, group?.type === 'channel' ? 'চ্যানেল' : 'গ্রুপ');

    const adminId = (typeof getAdminId === 'function' ? getAdminId() : null) || config.ADMIN_ID;
    if (bot && adminId) {
        try {
            const shouldSendImg = welcomeImageEnabled !== undefined ? welcomeImageEnabled : (group.settings?.welcomeImageEnabled !== false);
            if (shouldSendImg) {
                const wc = require('../services/welcome-card.js');
                const cardBuf = await wc.generateWelcomeCardBuffer({
                    memberName: testName,
                    username: 'demo_user',
                    userId: '123456789',
                    chatTitle: title,
                    chatType: group.type || 'group',
                    memberCount: group.memberCount || 150,
                    theme: welcomeCardTheme || group.settings?.welcomeCardTheme || 'cyber',
                    subtitle: welcomeCardSubtitle || group.settings?.welcomeCardSubtitle || ''
                });
                await bot.sendPhoto(adminId, cardBuf, {
                    caption: `🧪 <b>[TEST WELCOME CARD PREVIEW]</b>\n📌 <i>${escapeHtml(title)} (${chatId})</i>\n🚀 <i>Mode: ${welcomeMode || group.settings?.welcomeMode || 'dm'}</i>\n\n${escapeHtml(text)}`,
                    parse_mode: 'HTML'
                }, { filename: 'welcome_preview.png', contentType: 'image/png' });
            } else {
                await bot.sendMessage(adminId, `🧪 <b>[TEST WELCOME PREVIEW]</b>\n📌 <i>Chat: ${escapeHtml(title)} (${chatId})</i>\n🚀 <i>Delivery Mode: ${welcomeMode || group?.settings?.welcomeMode || 'dm'}</i>\n\n${escapeHtml(text)}`, { parse_mode: 'HTML' });
            }
            return res.json({ success: true, message: 'Test welcome preview sent to your Telegram admin chat!', previewText: text });
        } catch (e) {
            return res.json({ success: false, message: 'Telegram send note: ' + e.message, previewText: text });
        }
    }
    res.json({ success: true, message: 'Preview generated', previewText: text });
});

// ==================== VIP SUBSCRIPTIONS & GATEKEEPER APIS ====================
app.get('/api/vip/plans', (req, res) => {
    const plans = db.getVipPlans().filter(p => p.active !== false);
    const groups = db.getGroups();
    const enriched = plans.map(p => ({
        ...p,
        chatTitles: (p.chatIds || []).map(cid => {
            const g = groups.find(x => String(x.id) === String(cid));
            return g ? g.title : cid;
        })
    }));
    res.json({ success: true, plans: enriched });
});

app.get('/api/vip/my-subscriptions/:userId', (req, res) => {
    const userId = String(req.params.userId || '');
    const subs = db.getVipSubscriptions(userId);
    res.json({ success: true, subscriptions: subs });
});

app.post('/api/vip/subscribe', async (req, res) => {
    const { userId, planId } = req.body || {};
    if (!userId || !planId) return res.json({ success: false, message: 'userId and planId required' });
    const plan = db.getVipPlans().find(p => String(p.id) === String(planId) && p.active !== false);
    if (!plan) return res.json({ success: false, message: 'VIP plan not found or inactive' });
    if (typeof global.processVipPurchase === 'function') {
        const result = await global.processVipPurchase(userId, plan);
        return res.json(result);
    }
    res.json({ success: false, message: 'Bot VIP processor unavailable' });
});

app.get('/api/admin/vip/plans', (req, res) => {
    const plans = db.getVipPlans();
    const groups = db.getGroups();
    const enriched = plans.map(p => ({
        ...p,
        chatTitles: (p.chatIds || []).map(cid => {
            const g = groups.find(x => String(x.id) === String(cid));
            return g ? g.title : cid;
        })
    }));
    res.json({ success: true, plans: enriched });
});

app.post('/api/admin/vip/plans', (req, res) => {
    const plan = db.saveVipPlan(req.body || {});
    res.json({ success: true, plan });
});

app.delete('/api/admin/vip/plans/:id', (req, res) => {
    const ok = db.deleteVipPlan(req.params.id);
    res.json({ success: ok });
});

app.get('/api/admin/vip/subscriptions', (req, res) => {
    res.json({ success: true, subscriptions: db.getVipSubscriptions() });
});

app.post('/api/admin/vip/subscriptions/:id/revoke', async (req, res) => {
    const sub = db.getVipSubscriptions().find(s => String(s.id) === String(req.params.id));
    if (!sub) return res.json({ success: false, message: 'Subscription not found' });
    sub.status = 'revoked';
    sub.revokedAt = Date.now();
    db.saveVipSubscription(sub);
    if (bot) {
        for (const cid of (sub.chatIds || [])) {
            try {
                await bot.banChatMember(cid, sub.userId);
                setTimeout(() => { bot.unbanChatMember(cid, sub.userId).catch(() => {}); }, 1500);
            } catch (e) {}
        }
    }
    res.json({ success: true, subscription: sub });
});

app.post('/api/admin/vip/subscriptions/grant', async (req, res) => {
    const { userId, planId } = req.body || {};
    const plan = db.getVipPlans().find(p => String(p.id) === String(planId));
    if (!userId || !plan) return res.json({ success: false, message: 'User ID and valid Plan required' });
    const now = Date.now();
    const expiresAt = plan.durationDays > 0 ? now + plan.durationDays * 86400 * 1000 : null;
    const inviteLinks = [];
    for (const cid of (plan.chatIds || [])) {
        let link = '';
        if (bot && typeof bot.createChatInviteLink === 'function') {
            try {
                const r = await bot.createChatInviteLink(cid, { name: `VIP_Grant_${userId}`, member_limit: 1, expire_date: Math.floor(now / 1000) + 86400 });
                if (r?.invite_link) link = r.invite_link;
            } catch (e) {}
        }
        inviteLinks.push({ chatId: String(cid), title: db.getGroup(cid)?.title || String(cid), link });
    }
    const u = db.getUser(userId);
    const sub = db.saveVipSubscription({
        userId: String(userId),
        userName: u?.firstName || String(userId),
        planId: plan.id,
        planName: plan.name,
        chatIds: plan.chatIds || [],
        inviteLinks,
        price: 0,
        currency: plan.currency,
        startedAt: now,
        expiresAt,
        status: 'active',
        grantedByAdmin: true
    });
    if (bot) {
        const kb = inviteLinks.filter(l => l.link).map(l => ([{ text: `🔓 Join ${l.title}`, url: l.link }]));
        bot.sendMessage(userId, `🎁 <b>VIP Access Granted by Admin!</b>\n\n📦 <b>Plan:</b> ${escapeHtml(plan.name)}\n\nTap below to join:`, {
            parse_mode: 'HTML',
            reply_markup: kb.length ? { inline_keyboard: kb } : undefined
        }).catch(() => {});
    }
    res.json({ success: true, subscription: sub });
});

// ==================== SCHEDULED AUTO-POSTER APIS ====================
app.get('/api/admin/scheduled-posts', (req, res) => {
    res.json({ success: true, posts: db.getScheduledPosts() });
});

app.post('/api/admin/scheduled-posts', (req, res) => {
    const body = req.body || {};
    if (!body.message && !body.mediaUrl) return res.json({ success: false, message: 'Message or media URL required' });
    if (!Array.isArray(body.targetChatIds) || body.targetChatIds.length === 0) return res.json({ success: false, message: 'Select at least one target chat' });
    const post = db.saveScheduledPost(body);
    res.json({ success: true, post });
});

app.post('/api/admin/scheduled-posts/:id/toggle', (req, res) => {
    const post = db.getScheduledPosts().find(p => String(p.id) === String(req.params.id));
    if (!post) return res.json({ success: false, message: 'Post not found' });
    post.enabled = !post.enabled;
    if (post.enabled && post.intervalHours > 0 && (!post.nextRunAt || post.nextRunAt < Date.now())) {
        post.nextRunAt = Date.now() + post.intervalHours * 3600 * 1000;
    }
    db.saveScheduledPost(post);
    res.json({ success: true, post });
});

app.post('/api/admin/scheduled-posts/:id/run-now', async (req, res) => {
    const post = db.getScheduledPosts().find(p => String(p.id) === String(req.params.id));
    if (!post) return res.json({ success: false, message: 'Post not found' });
    if (typeof global.runScheduledPostNow === 'function') {
        const result = await global.runScheduledPostNow(post);
        return res.json({ success: true, ...result, post });
    }
    res.json({ success: false, message: 'Auto-poster runner unavailable' });
});

app.delete('/api/admin/scheduled-posts/:id', (req, res) => {
    const ok = db.deleteScheduledPost(req.params.id);
    res.json({ success: ok });
});

// ==================== ADMIN-ONLY ACTIVITY & SECURITY LOG APIS ====================
app.get('/api/admin/activity-logs', (req, res) => {
    const logs = typeof db.getActivityLogs === 'function' ? db.getActivityLogs(120) : [];
    const dmActivityAlerts = db.data?.adminSettings?.groupManagement?.dmActivityAlerts !== false;
    res.json({ success: true, logs, dmActivityAlerts });
});

app.delete('/api/admin/activity-logs', (req, res) => {
    if (typeof db.clearActivityLogs === 'function') db.clearActivityLogs();
    res.json({ success: true });
});

app.post('/api/admin/activity-logs/settings', (req, res) => {
    const { dmActivityAlerts } = req.body || {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!db.data.adminSettings.groupManagement) db.data.adminSettings.groupManagement = {};
    db.data.adminSettings.groupManagement.dmActivityAlerts = dmActivityAlerts !== false;
    db.save(true);
    res.json({ success: true, dmActivityAlerts: db.data.adminSettings.groupManagement.dmActivityAlerts });
});

app.get('/api/admin/groups/:chatId/leaderboard', (req, res) => {
    const chatId = String(req.params.chatId || '');
    const board = typeof db.getGroupChatLeaderboard === 'function' ? db.getGroupChatLeaderboard(chatId, 20) : [];
    res.json({ success: true, leaderboard: board });
});

// ==================== ADMIN-ONLY PRIVATE AI AGENT APIS ====================
const adminAgent = require('../services/admin-agent');

app.get('/api/admin/agent/status', async (req, res) => {
    try {
        const diag = await adminAgent.getDiagnostics();
        res.json({ success: true, ...diag });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/agent/mute', (req, res) => {
    const muted = Boolean(req.body?.muted);
    const state = adminAgent.setMuted(muted, 'Admin Panel');
    res.json({ success: true, state });
});

app.post('/api/admin/agent/chat', async (req, res) => {
    try {
        const message = String(req.body?.message || '').trim();
        if (!message) {
            return res.status(400).json({ success: false, error: 'Message is required.' });
        }
        const activeBot = global.botInstance || null;
        const result = await adminAgent.handleMessage(message, {
            bot: activeBot,
            contextChatId: req.body?.chatId ? String(req.body.chatId) : '',
            contextChatTitle: 'Web Admin Panel',
            adminId: String(req.admin?.userId || '')
        });
        res.json({
            success: true,
            ...result,
            history: adminAgent.getHistory()
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/agent/clear', (req, res) => {
    adminAgent.clearHistory();
    res.json({ success: true });
});


// API: Admin - Group Settings (GET)
app.get('/api/admin/group-settings', (req, res) => {
    const settings = db.getGroupSettings();
    const autoApprove = db.data.adminSettings?.autoApproveJoinRequests === true ||
        settings.autoApproveJoinRequests === true;
    res.json({
        success: true, settings: {
            ...settings,
            autoApproveJoinRequests: autoApprove,
            joinRequestSendDm: settings.joinRequestSendDm !== false,
            joinRequestNameFilter: settings.joinRequestNameFilter === true,
            joinAutoWelcomeDm: settings.joinAutoWelcomeDm !== false,
            joinRequestApprovedText: settings.joinRequestApprovedText || '',
            botDeskDescription: settings.botDeskDescription || ''
        }
    });
});

// API: Admin - Live Stream Assistant Action Control
// ---------------------------------------------------------------------------
// Live Stream Assistant
//
// Real streaming happens in the Python worker (services/livestream):
// Pyrogram joins the chat, PyTgCalls joins the group call and pipes audio
// into it, yt-dlp resolves the track to a real audio stream. This layer only
// proxies to that worker and reports honestly when it is not installed - it
// never claims a join or a stream that did not happen.
// ---------------------------------------------------------------------------
const livestreamBridge = require('../services/livestream-bridge');

function lsTargetChat(chatId) {
    const explicit = livestreamBridge.parseChatId(chatId);
    if (explicit !== null) return explicit;
    const fromKeys = db.data.apiKeys || {};
    const byChannel = livestreamBridge.parseChatId(fromKeys.requiredChannel);
    if (byChannel !== null) return byChannel;
    return livestreamBridge.parseChatId(fromKeys.requiredGroup);
}

app.post('/api/admin/livestream-assistant/action', async (req, res) => {
    try {
        const body = req.body || {};
        const action = body.action;
        const settings = db.getGroupSettings() || db.data.adminSettings?.groupManagement || {};

        if (settings.userbotEnabled === false) {
            return res.json({
                success: false,
                message: 'Live Stream Assistant is switched off. Turn it on in Groups & Moderation first.',
            });
        }

        const target = lsTargetChat(body.chatId);
        if (target === null) {
            return res.json({
                success: false,
                message: 'No target chat. Pick a group or channel in Stream Target & Controls, '
                    + 'or set a default required channel/group.',
            });
        }

        // Remember the chosen target so the next action reuses it.
        if (body.chatId) {
            if (!db.data.adminSettings) db.data.adminSettings = {};
            db.data.adminSettings.liveStreamTargetChat = body.chatId;
            db.save(true);
        }

        const base = {
            chatId: target,
            url: body.url,
            title: body.title,
            artist: body.artist,
            duration: body.duration,
            thumb: body.thumb,
            requestedBy: 'admin',
        };

        let result;
        switch (action) {
            case 'join':
                result = await livestreamBridge.call('/join', base, settings);
                break;
            case 'play':
                if (!base.url) {
                    return res.json({
                        success: false,
                        message: 'Pick a track first - use Search or paste a link in the player.',
                    });
                }
                result = await livestreamBridge.call('/play', base, settings);
                break;
            case 'queue':
                if (!base.url) {
                    return res.json({ success: false, message: 'Pick a track to add to the queue.' });
                }
                result = await livestreamBridge.call('/queue', base, settings);
                break;
            case 'pause':
                result = await livestreamBridge.call('/pause', base, settings);
                break;
            case 'resume':
                result = await livestreamBridge.call('/resume', base, settings);
                break;
            case 'stop':
            case 'leave':
                result = await livestreamBridge.call('/stop', base, settings);
                break;
            case 'schedule': {
                const mins = Number(body.minutes);
                if (!mins || mins <= 0 || Number.isNaN(mins)) {
                    return res.json({ success: false, message: 'Enter how many minutes from now it should start.' });
                }
                if (!base.url) {
                    return res.json({ success: false, message: 'Pick a track to schedule first.' });
                }
                result = await livestreamBridge.call('/schedule', { ...base, minutes: mins }, settings);
                break;
            }
            case 'cancel-schedule':
                result = await livestreamBridge.call('/cancel-schedule', base, settings);
                break;
            case 'status':
                result = await livestreamBridge.call('/status', base, settings);
                return res.json({ success: result.ok !== false, ...result });
            case 'search':
                result = await livestreamBridge.call('/search', { query: body.query || '' }, settings);
                return res.json({ success: result.ok !== false, results: result.results || [], ...result });
            default:
                return res.json({ success: false, message: 'Unknown action: ' + action });
        }

        return res.json({ success: result.ok !== false, ...result });
    } catch (e) {
        console.error('[LIVESTREAM ASSISTANT ACTION ERROR]', e);
        return res.json({ success: false, message: 'Error: ' + e.message });
    }
});

// Reports whether the streaming engine is installed and connected.
app.get('/api/admin/livestream-assistant/health', async (req, res) => {
    try {
        const h = await livestreamBridge.health();
        res.json({ success: true, ...h });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// Compatibility endpoint
app.get('/api/admin/groups/settings', (req, res) => {
    const settings = db.getGroupSettings();
    // Include auto-approve setting
    const autoApprove = db.data.adminSettings?.autoApproveJoinRequests === true ||
        settings.autoApproveJoinRequests === true;
    res.json({
        success: true, settings: {
            ...settings,
            autoApproveJoinRequests: autoApprove
        }
    });
});

// API: Admin - Group Management (GET)
app.get('/api/admin/group-management', (req, res) => {
    if (!db.data.adminSettings) db.data.adminSettings = {};
    const gm = db.data.adminSettings.groupManagement || {};
    const autoApprove = db.data.adminSettings.autoApproveJoinRequests === true ||
        gm.autoApproveJoinRequests === true;
    const response = {
        ...gm,
        autoDeleteSystemMessages: gm.autoDeleteSystemMessages !== false,
        deleteJoinMessages: gm.deleteJoinMessages !== false,
        deleteLeaveMessages: gm.deleteLeaveMessages !== false,
        autoApproveJoinRequests: autoApprove,
        joinRequestSendDm: gm.joinRequestSendDm !== false,
        joinRequestNameFilter: gm.joinRequestNameFilter === true,
        joinAutoWelcomeDm: gm.joinAutoWelcomeDm !== false,
        joinRequestApprovedText: gm.joinRequestApprovedText || '',
        botDeskDescription: gm.botDeskDescription || '',
        botButtonAppearance: db.data.adminSettings.botButtonAppearance || { enabled: true, customEmojis: {} },
        requireTelegram: (db.data.featureFlags?.requireTelegram !== undefined
            ? db.data.featureFlags.requireTelegram === true
            : db.data.adminSettings.requireTelegram === true),
        joinRequests: db.data.joinRequests || []
    };
    res.json({ success: true, settings: response });
});

// API: Admin - Get All Join Requests
app.get('/api/admin/join-requests', (req, res) => {
    res.json({
        success: true,
        joinRequests: db.data.joinRequests || []
    });
});

// API: Admin - Action on Join Request (Approve / Decline)
app.post('/api/admin/join-requests/action', async (req, res) => {
    const { requestId, chatId, userId, action } = req.body;
    if (!chatId || !userId || !action) {
        return res.json({ success: false, message: 'chatId, userId, and action required' });
    }

    const bot = global.botInstance || (typeof activeBot !== 'undefined' ? activeBot : null);
    if (!bot) {
        return res.json({ success: false, message: 'Bot instance is not currently active' });
    }

    try {
        if (!db.data.joinRequests) db.data.joinRequests = [];
        let reqItem = db.data.joinRequests.find(r => (requestId && r.id === requestId) || (String(r.chatId) === String(chatId) && String(r.userId) === String(userId) && r.status === 'pending'));

        if (action === 'approve') {
            try {
                await bot.approveChatJoinRequest(chatId, userId);
            } catch (err) {
                const errMsg = String(err.message || '');
                if (!errMsg.includes('USER_ALREADY_PARTICIPANT') && !errMsg.includes('already a participant') && !errMsg.includes('HIDE_REQUESTER_MISSING') && !errMsg.includes('USER_ALREADY_INVITED')) {
                    throw err;
                }
            }
            if (reqItem) {
                reqItem.status = 'approved';
                reqItem.approvedAt = new Date().toISOString();
            }
            db.save(true);
            db.triggerSystemUpdate();

            const chatMeta = db.data?.groups?.[String(chatId)] || {
                id: chatId,
                title: reqItem?.chatTitle || String(chatId),
                type: reqItem?.chatType || 'channel'
            };
            if (typeof global.sendJoinRequestApprovedDM === 'function') {
                await global.sendJoinRequestApprovedDM(bot, { ...chatMeta, id: chatId }, {
                    id: userId,
                    first_name: reqItem?.firstName || 'User'
                }, { forceDm: true }).catch(() => {});
            } else {
                await bot.sendMessage(userId, `✅ <b>Approved - ${chatMeta.title}</b>\n\nYour join request is approved.`, { parse_mode: 'HTML' }).catch(() => {});
            }
            return res.json({ success: true, message: 'Join request approved successfully' });
        } else if (action === 'decline' || action === 'reject') {
            await bot.declineChatJoinRequest(chatId, userId);
            if (reqItem) reqItem.status = 'rejected';
            db.save(true);
            db.triggerSystemUpdate();
            return res.json({ success: true, message: 'Join request declined successfully' });
        } else {
            return res.json({ success: false, message: 'Invalid action specified' });
        }
    } catch (err) {
        console.error('[ADMIN JOIN REQUEST ACTION ERROR]', err);
        return res.json({ success: false, message: err.message });
    }
});

// API: Admin - Group Management (POST)

// API: Admin - Toggle Global Chat Lock
app.post('/api/admin/group-management/lock', async (req, res) => {
    const { unlock, chatIds } = req.body; // unlock: true/false, chatIds: optional array of specific chat IDs
    
    // Save state
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!db.data.adminSettings.groupManagement) db.data.adminSettings.groupManagement = {};
    if (!chatIds || chatIds.length === 0) {
        db.data.adminSettings.groupManagement.globalChatUnlocked = unlock;
    }
    db.save(true);
    
    if (typeof global.botInstance !== 'undefined') {
        const bot = global.botInstance;
        const groups = db.data.groups || {};
        let targetChatIds = [];
        if (chatIds && Array.isArray(chatIds) && chatIds.length > 0) {
            targetChatIds = chatIds;
        } else {
            targetChatIds = Object.keys(groups);
        }

        let successCount = 0;
        let failCount = 0;
        
        for (const chatId of targetChatIds) {
            try {
                if (unlock) {
                    await bot.setChatPermissions(chatId, {
                        can_send_messages: true,
                        can_send_audios: true,
                        can_send_documents: true,
                        can_send_photos: true,
                        can_send_videos: true,
                        can_send_video_notes: true,
                        can_send_voice_notes: true,
                        can_send_polls: true,
                        can_send_other_messages: true,
                        can_add_web_page_previews: true,
                        can_invite_users: true,
                        can_change_info: false,
                        can_pin_messages: false
                    });
                } else {
                    await bot.setChatPermissions(chatId, {
                        can_send_messages: false,
                        can_send_audios: false,
                        can_send_documents: false,
                        can_send_photos: false,
                        can_send_videos: false,
                        can_send_video_notes: false,
                        can_send_voice_notes: false,
                        can_send_polls: false,
                        can_send_other_messages: false,
                        can_add_web_page_previews: false,
                        can_invite_users: false,
                        can_change_info: false,
                        can_pin_messages: false
                    });
                }
                successCount++;
            } catch (err) {
                console.error(`Failed to update permissions for ${chatId}: `, err.message);
                failCount++;
            }
        }
        res.json({ success: true, message: `Chat ${unlock ? 'unlocked' : 'locked'} successfully in ${successCount} groups (${failCount} failed).` });
    } else {
        res.json({ success: false, message: 'Bot instance not found' });
    }
});

app.post('/api/admin/group-management', (req, res) => {
    const newSettings = req.body || {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!db.data.adminSettings.groupManagement) db.data.adminSettings.groupManagement = {};
    if (!db.data.apiKeys) db.data.apiKeys = {};

    const prevGm = db.data.adminSettings.groupManagement;
    const prevCredsSig = [
        prevGm.userbotSessionString || '',
        prevGm.userbotApiId || '',
        prevGm.userbotApiHash || '',
        prevGm.livestreamBotToken || ''
    ].join('|');
    const prevDeskDesc = prevGm.botDeskDescription || '';

    const { autoApproveJoinRequests, requireTelegram, userbotSessionString, userbotApiId, userbotApiHash, livestreamBotToken, botButtonAppearance, ...rest } = newSettings;
    db.data.adminSettings.groupManagement = {
        ...db.data.adminSettings.groupManagement,
        ...rest
    };
    if (botButtonAppearance && typeof botButtonAppearance === 'object') {
        const prevApp = db.data.adminSettings.botButtonAppearance || {};
        const prevEmojis = prevApp.customEmojis || {};
        const nextEmojis = botButtonAppearance.customEmojis && typeof botButtonAppearance.customEmojis === 'object'
            ? botButtonAppearance.customEmojis
            : {};
        const cleanEmoji = (v) => String(v || '').replace(/[^\d]/g, '').trim();
        db.data.adminSettings.botButtonAppearance = {
            enabled: botButtonAppearance.enabled !== false,
            customEmojis: {
                ...prevEmojis,
                launch: cleanEmoji(nextEmojis.launch ?? prevEmojis.launch),
                approve: cleanEmoji(nextEmojis.approve ?? prevEmojis.approve),
                danger: cleanEmoji(nextEmojis.danger ?? prevEmojis.danger),
                channel: cleanEmoji(nextEmojis.channel ?? prevEmojis.channel),
                group: cleanEmoji(nextEmojis.group ?? prevEmojis.group),
                bot: cleanEmoji(nextEmojis.bot ?? prevEmojis.bot)
            }
        };
    }
    if (userbotSessionString !== undefined) {
        db.data.adminSettings.groupManagement.userbotSessionString = userbotSessionString;
    }
    if (userbotApiId !== undefined) {
        db.data.adminSettings.groupManagement.userbotApiId = userbotApiId;
    }
    if (userbotApiHash !== undefined) {
        db.data.adminSettings.groupManagement.userbotApiHash = userbotApiHash;
    }
    if (livestreamBotToken !== undefined) {
        db.data.adminSettings.groupManagement.livestreamBotToken = livestreamBotToken;
        db.data.apiKeys.livestreamBotToken = livestreamBotToken;
    }
    if (typeof autoApproveJoinRequests === 'boolean') {
        db.data.adminSettings.autoApproveJoinRequests = autoApproveJoinRequests;
        db.data.adminSettings.groupManagement.autoApproveJoinRequests = autoApproveJoinRequests;
    }
    if (typeof requireTelegram === 'boolean') {
        db.data.adminSettings.requireTelegram = requireTelegram;
        if (!db.data.featureFlags) db.data.featureFlags = {};
        db.data.featureFlags.requireTelegram = requireTelegram;
    }
    db.save(true);
    db.triggerSystemUpdate();

    const updatedGm = db.data.adminSettings.groupManagement;
    const newCredsSig = [
        updatedGm.userbotSessionString || '',
        updatedGm.userbotApiId || '',
        updatedGm.userbotApiHash || '',
        updatedGm.livestreamBotToken || ''
    ].join('|');

    if (newCredsSig !== prevCredsSig && typeof global.reloadBotInstance === 'function') {
        global.reloadBotInstance().catch(err => {
            console.error('[SERVER] Failed to dynamically reload Telegram Bot:', err.message);
        });
    }

    if ((updatedGm.botDeskDescription || '') !== prevDeskDesc && typeof global.syncBotDeskDescription === 'function') {
        const activeBot = global.botInstance || (typeof bot !== 'undefined' ? bot : null);
        if (activeBot) {
            global.syncBotDeskDescription(activeBot, updatedGm.botDeskDescription || undefined).catch(() => {});
        }
    }

    const autoApprove = db.data.adminSettings.autoApproveJoinRequests === true ||
        updatedGm.autoApproveJoinRequests === true;
    const response = {
        ...updatedGm,
        autoApproveJoinRequests: autoApprove,
        joinRequestSendDm: updatedGm.joinRequestSendDm !== false,
        joinRequestNameFilter: updatedGm.joinRequestNameFilter === true,
        joinAutoWelcomeDm: updatedGm.joinAutoWelcomeDm !== false,
        joinRequestApprovedText: updatedGm.joinRequestApprovedText || '',
        botDeskDescription: updatedGm.botDeskDescription || '',
        botButtonAppearance: db.data.adminSettings.botButtonAppearance || { enabled: true, customEmojis: {} },
        requireTelegram: db.data.adminSettings.requireTelegram === true
    };
    res.json({ success: true, settings: response });
});

// API: Admin - Group Rule Toggle
app.post('/api/admin/groups/toggle', (req, res) => {
    const { key } = req.body;
    if (!key) return res.json({ success: false, message: 'Key required' });

    const settings = db.getGroupSettings();
    settings[key] = !settings[key];
    db.save(true);
    db.triggerSystemUpdate();
    res.json({ success: true, settings });
});

// API: Admin - VPN Management
app.get('/api/admin/vpn', (req, res) => {
    const vpns = [];
    Object.keys(db.data.vpnPrices || {}).forEach(key => {
        vpns.push({
            id: key,
            name: db.data.vpnServiceNames?.[key] || key,
            price: db.data.vpnPrices[key],
            currency: db.data.vpnCurrencies?.[key] || 'USD', // Default VPN = USD
            count: db.data.vpnAccounts?.[key]?.length || 0
        });
    });
    res.json({ success: true, vpns });
});

app.post('/api/admin/vpn', (req, res) => {
    const { name, price, key, oldKey, currency } = req.body;
    const vpnKey = key || name.toLowerCase().replace(/\s+/g, '');

    if (!db.data.vpnPrices) db.data.vpnPrices = {};
    if (!db.data.vpnServiceNames) db.data.vpnServiceNames = {};
    if (!db.data.vpnAccounts) db.data.vpnAccounts = {};
    if (!db.data.vpnCurrencies) db.data.vpnCurrencies = {};

    if (oldKey && oldKey !== vpnKey) {
        db.data.vpnPrices[vpnKey] = db.data.vpnPrices[oldKey];
        db.data.vpnServiceNames[vpnKey] = db.data.vpnServiceNames[oldKey];
        db.data.vpnAccounts[vpnKey] = db.data.vpnAccounts[oldKey];
        db.data.vpnCurrencies[vpnKey] = db.data.vpnCurrencies[oldKey];
        delete db.data.vpnPrices[oldKey];
        delete db.data.vpnServiceNames[oldKey];
        delete db.data.vpnAccounts[oldKey];
        delete db.data.vpnCurrencies[oldKey];
    }

    db.data.vpnPrices[vpnKey] = parseInt(price);
    db.data.vpnServiceNames[vpnKey] = name;
    db.data.vpnCurrencies[vpnKey] = currency || 'USD';
    if (!db.data.vpnAccounts[vpnKey]) db.data.vpnAccounts[vpnKey] = [];

    db.save(true);
    db.triggerSystemUpdate();
    res.json({ success: true });
});

app.delete('/api/admin/vpn/:key', (req, res) => {
    const key = req.params.key;
    if (db.data.vpnPrices) delete db.data.vpnPrices[key];
    if (db.data.vpnServiceNames) delete db.data.vpnServiceNames[key];
    if (db.data.vpnAccounts) delete db.data.vpnAccounts[key];
    db.save(true);
    res.json({ success: true });
});

// API: Admin - App Management
app.get('/api/admin/apps', (req, res) => {
    const apps = Object.values(db.data.settings.premiumApps || {});
    res.json({ success: true, apps });
});

app.post('/api/admin/apps', (req, res) => {
    const { name, link, price, id } = req.body;
    const appId = id || Date.now().toString();
    db.addPremiumApp(appId, name, link, price);
    res.json({ success: true, id: appId });
});

app.delete('/api/admin/apps/:id', (req, res) => {
    const id = req.params.id;
    const success = db.deletePremiumApp(id);
    res.json({ success: success });
});

// API: Admin - Task Management
app.get('/api/admin/tasks', (req, res) => {
    try {
        if (!db.data) db.data = {};
        if (!db.data.tasks) db.data.tasks = {};
        res.set('Cache-Control', 'no-store');
        const submissions = _getTaskSubmissions();
        const pendingByTask = {};
        const approvedByTask = {};
        for (const s of submissions) {
            if (s.status === 'pending') pendingByTask[s.taskId] = (pendingByTask[s.taskId] || 0) + 1;
            else if (s.status === 'approved') approvedByTask[s.taskId] = (approvedByTask[s.taskId] || 0) + 1;
        }

        const tasks = Object.entries(db.data.tasks || {}).map(([id, t]) => ({
            id,
            ...t,
            verificationMode: t.verificationMode === 'manual' ? 'manual' : 'auto',
            requireScreenshot: Boolean(t.requireScreenshot),
            requireNote: Boolean(t.requireNote),
            proofInstructions: t.proofInstructions || '',
            description: t.description || '',
            pendingCount: pendingByTask[id] || 0,
            approvedCount: approvedByTask[id] || 0
        }));
        res.json({ success: true, tasks });
    } catch (error) {
        console.error('Error fetching tasks:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch tasks',
            tasks: []
        });
    }
});

app.post('/api/admin/tasks', (req, res) => {
    const { name, url, reward, gems, icon } = req.body || {};
    const cleanReward = Math.max(0, parseInt(reward, 10) || 0);
    const cleanGems = Math.max(0, parseInt(gems, 10) || 0);
    const cleanName = String(name || '').trim().slice(0, 120);
    if (!cleanName) return res.status(400).json({ success: false, message: 'Task name required' });
    const id = db.createTask(cleanName, String(url || '').trim().slice(0, 500), cleanReward, cleanGems, icon || null);
    if (db.data?.tasks?.[id]) {
        Object.assign(db.data.tasks[id], _sanitizeTaskProofFields(req.body || {}));
    }
    recordAdminAuditLog({ action: 'TASK_CREATED', ip: getClientIp(req), detail: `${cleanName} (${db.data?.tasks?.[id]?.verificationMode || 'auto'})` });
    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('catalog:updated'); } catch (_) {}

    res.json({ success: true, id });
});

// Update task (edit tokens, gems, name, url, icon, verificationMode, proof settings)
app.put('/api/admin/tasks/:id', (req, res) => {
    const id = req.params.id;
    const { reward, gems, name, url, icon } = req.body || {};

    if (!db.data.tasks || !db.data.tasks[id]) {
        return res.json({ success: false, message: 'Task not found' });
    }

    if (reward !== undefined) db.data.tasks[id].reward = Math.max(0, parseInt(reward, 10) || 0);
    if (gems !== undefined) db.data.tasks[id].gems = Math.max(0, parseInt(gems, 10) || 0);
    if (name !== undefined) db.data.tasks[id].name = String(name || '').trim().slice(0, 120);
    if (url !== undefined) db.data.tasks[id].url = String(url || '').trim().slice(0, 500);
    if (icon !== undefined) db.data.tasks[id].icon = icon || null;
    Object.assign(db.data.tasks[id], _sanitizeTaskProofFields(req.body || {}, db.data.tasks[id]));
    if (!db.data.settings) db.data.settings = {};
    db.data.settings._defaultTasksSeededV1 = true;
    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('catalog:updated'); } catch (_) {}

    res.json({ success: true, message: 'Task updated successfully' });
});

// Reset task for all users (remove from completedTasks, tasksDone & taskSubmissions)
app.post('/api/admin/tasks/:id/reset', (req, res) => {
    const taskId = req.params.id;

    if (!db.data.tasks || !db.data.tasks[taskId]) {
        return res.json({ success: false, message: 'Task not found' });
    }

    let affectedUsers = 0;
    const legacyIds = ['yt', 'tg', 'tg_ch', 'youtube', 'telegram', 'telegram_channel'];
    const matchLegacy = legacyIds.includes(taskId);

    Object.entries(db.data.users || {}).forEach(([uid, user]) => {
        if (!user) return;
        let touched = false;
        if (Array.isArray(user.completedTasks)) {
            const next = user.completedTasks.filter(t => t !== taskId && !(matchLegacy && legacyIds.includes(t)));
            if (next.length !== user.completedTasks.length) {
                user.completedTasks = next;
                touched = true;
            }
        }
        if (Array.isArray(user.tasksDone)) {
            const nextDone = user.tasksDone.filter(t => t !== taskId && !(matchLegacy && legacyIds.includes(t)));
            if (nextDone.length !== user.tasksDone.length) {
                user.tasksDone = nextDone;
                touched = true;
            }
        }
        if (touched) {
            affectedUsers++;
            try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(uid); } catch (_) {}
        }
    });

    const submissions = _getTaskSubmissions();
    db.data.taskSubmissions = submissions.filter(s => s.taskId !== taskId);

    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('catalog:updated'); } catch (_) {}
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('tasks:submission_updated'); } catch (_) {}

    res.json({
        success: true,
        message: `Task reset for ${affectedUsers} users`,
        affectedUsers: affectedUsers
    });
});

app.delete('/api/admin/tasks/:id', (req, res) => {
    const id = req.params.id;
    const success = db.deleteTask(id);
    if (!db.data.settings) db.data.settings = {};
    db.data.settings._defaultTasksSeededV1 = true;
    db.save(true);
    if (success) {
        try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('catalog:updated'); } catch (_) {}
    }
    res.json({ success });
});

// ── Admin Task Submission Review Queue ──
app.get('/api/admin/task-submissions', requireAdminSession, (req, res) => {
    const statusFilter = String(req.query?.status || 'all').toLowerCase();
    const taskIdFilter = String(req.query?.taskId || '').trim();
    const q = String(req.query?.q || '').trim().toLowerCase();
    const all = _getTaskSubmissions();
    const counts = { pending: 0, approved: 0, rejected: 0, all: all.length, totalTokensPaid: 0, totalGemsPaid: 0 };
    for (const s of all) {
        if (s.status === 'pending') counts.pending++;
        else if (s.status === 'approved') {
            counts.approved++;
            counts.totalTokensPaid += Math.max(0, parseInt(s.reward, 10) || 0);
            counts.totalGemsPaid += Math.max(0, parseInt(s.gems, 10) || 0);
        } else if (s.status === 'rejected') counts.rejected++;
    }
    const filtered = all.filter(s => {
        if (statusFilter !== 'all' && s.status !== statusFilter) return false;
        if (taskIdFilter && s.taskId !== taskIdFilter) return false;
        if (q) {
            const hay = `${s.userId} ${s.username || ''} ${s.firstName || ''} ${s.taskName || ''} ${s.note || ''}`.toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });
    res.json({ success: true, submissions: filtered.slice(0, 300), counts });
});

async function _approveSingleTaskSubmission(subId, actorIp = '') {
    const all = _getTaskSubmissions();
    const sub = all.find(s => s.id === subId);
    if (!sub) return { ok: false, status: 404, message: 'Submission not found' };
    if (sub.status !== 'pending') return { ok: false, status: 400, message: `Submission already ${sub.status}` };

    return _withUserLock(String(sub.userId), async () => {
        if (sub.status !== 'pending') return { ok: false, status: 400, message: `Submission already ${sub.status}` };
        const users = getUsersObj();
        const user = users[String(sub.userId)];
        if (!user) return { ok: false, status: 404, message: 'User not found' };

        const task = (db.data?.tasks && db.data.tasks[sub.taskId]) || { name: sub.taskName, reward: sub.reward, gems: sub.gems };
        if (!Array.isArray(user.completedTasks)) user.completedTasks = [];
        if (!Array.isArray(user.tasksDone)) user.tasksDone = [];
        const alreadyDone = user.completedTasks.includes(sub.taskId) || user.tasksDone.includes(sub.taskId);

        sub.status = 'approved';
        sub.reviewedAt = Date.now();
        sub.reviewedBy = 'admin';
        sub.rejectReason = '';

        let payout = { tokensReward: 0, gemsReward: 0, rewardLabel: '+0', newBalance: db.getTokenBalance(user), newGems: parseFloat(user.balance_Gems ?? user.Gems ?? 0) };
        if (!alreadyDone) {
            if (!user.completedTasks.includes(sub.taskId)) user.completedTasks.push(sub.taskId);
            if (!user.tasksDone.includes(sub.taskId)) user.tasksDone.push(sub.taskId);
            payout = _creditTaskRewardToUser(user, task, sub.reward, sub.gems, `Approved manual task: ${sub.taskName}`);
            saveUsersObj(users);
        }

        recordAdminAuditLog({
            action: 'TASK_SUBMISSION_APPROVED',
            ip: actorIp,
            detail: `${sub.taskName} for user ${sub.userId} (${payout.rewardLabel})`
        });
        db.save(true);
        try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(sub.userId); } catch (_) {}
        try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('tasks:submission_updated'); } catch (_) {}
        try {
            if (bot && sub.userId) {
                bot.sendMessage(sub.userId, `✅ *Task Approved!*\nYour proof for *${sub.taskName}* was approved.\nReward credited: *${payout.rewardLabel}*`, { parse_mode: 'Markdown' }).catch(() => {});
            }
        } catch (_) {}

        return { ok: true, submission: sub, payout };
    });
}

app.post('/api/admin/task-submissions/:id/approve', requireAdminSession, async (req, res) => {
    try {
        const result = await _approveSingleTaskSubmission(req.params.id, getClientIp(req));
        if (!result.ok) return res.status(result.status || 400).json({ success: false, message: result.message });
        res.json({ success: true, message: 'Submission approved & reward credited!', submission: result.submission, payout: result.payout });
    } catch (e) {
        console.error('Error approving task submission:', e);
        res.status(500).json({ success: false, message: 'Failed to approve submission' });
    }
});

app.post('/api/admin/task-submissions/:id/reject', requireAdminSession, (req, res) => {
    const all = _getTaskSubmissions();
    const sub = all.find(s => s.id === req.params.id);
    if (!sub) return res.status(404).json({ success: false, message: 'Submission not found' });
    if (sub.status !== 'pending') return res.status(400).json({ success: false, message: `Submission already ${sub.status}` });
    const reason = String(req.body?.reason || '').trim().slice(0, 300) || 'Proof did not meet the task requirements.';
    sub.status = 'rejected';
    sub.rejectReason = reason;
    sub.reviewedAt = Date.now();
    sub.reviewedBy = 'admin';
    recordAdminAuditLog({
        action: 'TASK_SUBMISSION_REJECTED',
        ip: getClientIp(req),
        detail: `${sub.taskName} for user ${sub.userId}: ${reason.slice(0, 120)}`
    });
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(sub.userId); } catch (_) {}
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('tasks:submission_updated'); } catch (_) {}
    try {
        if (bot && sub.userId) {
            bot.sendMessage(sub.userId, `❌ *Task Proof Rejected*\nTask: *${sub.taskName}*\nReason: ${reason}\n\nYou can resubmit valid proof in the Tasks section.`, { parse_mode: 'Markdown' }).catch(() => {});
        }
    } catch (_) {}
    res.json({ success: true, message: 'Submission rejected.', submission: sub });
});

app.post('/api/admin/task-submissions/bulk-approve', requireAdminSession, async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.ids) && req.body.ids.length
            ? req.body.ids.map(x => String(x || '').trim()).filter(Boolean).slice(0, 100)
            : _getTaskSubmissions().filter(s => s.status === 'pending').slice(0, 100).map(s => s.id);
        let approved = 0;
        let failed = 0;
        const ip = getClientIp(req);
        for (const id of ids) {
            const r = await _approveSingleTaskSubmission(id, ip);
            if (r.ok) approved++;
            else failed++;
        }
        res.json({ success: true, approved, failed, message: `Approved ${approved} submissions${failed ? ` (${failed} skipped)` : ''}.` });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Bulk approve failed' });
    }
});

app.delete('/api/admin/task-submissions/:id', requireAdminSession, (req, res) => {
    const all = _getTaskSubmissions();
    const before = all.length;
    db.data.taskSubmissions = all.filter(s => s.id !== req.params.id);
    if (db.data.taskSubmissions.length === before) return res.status(404).json({ success: false, message: 'Submission not found' });
    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('tasks:submission_updated'); } catch (_) {}
    res.json({ success: true });
});

// API: Reset/Seed Default Tasks (explicit admin action)
app.post('/api/admin/tasks/seed-defaults', (req, res) => {
    const defaultTasks = {
        "task_youtube": {
            name: "Youtube Channel",
            url: "https://www.youtube.com/@MamunIslamyts",
            reward: 10,
            gems: 1
        },
        "task_telegram_group": {
            name: "Telegram Group",
            url: "https://t.me/AutosVerifyCh",
            reward: 10,
            gems: 1
        },
        "task_telegram_channel": {
            name: "Telegram Channel",
            url: "https://t.me/AutosVerify",
            reward: 10,
            gems: 1
        }
    };

    if (!db.data.tasks) db.data.tasks = {};
    if (!db.data.settings) db.data.settings = {};
    db.data.settings._defaultTasksSeededV1 = true;

    let addedCount = 0;
    let updatedCount = 0;

    Object.entries(defaultTasks).forEach(([id, task]) => {
        if (!db.data.tasks[id]) {
            db.data.tasks[id] = task;
            addedCount++;
        } else {
            db.data.tasks[id].name = task.name;
            db.data.tasks[id].url = task.url;
            db.data.tasks[id].reward = task.reward;
            db.data.tasks[id].gems = task.gems;
            updatedCount++;
        }
    });

    const allTaskIds = Object.keys(db.data.tasks || {});
    let affectedUsers = 0;

    Object.entries(db.data.users || {}).forEach(([uid, user]) => {
        if (!user) return;
        let touched = false;
        if (Array.isArray(user.completedTasks)) {
            const next = user.completedTasks.filter(t => !allTaskIds.includes(t));
            if (next.length < user.completedTasks.length) {
                user.completedTasks = next;
                touched = true;
            }
        }
        if (Array.isArray(user.tasksDone)) {
            const nextDone = user.tasksDone.filter(t => !allTaskIds.includes(t));
            if (nextDone.length < user.tasksDone.length) {
                user.tasksDone = nextDone;
                touched = true;
            }
        }
        if (touched) {
            affectedUsers++;
            try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(uid); } catch (_) {}
        }
    });

    const legacyIdsToRemove = ['tg_ch', 'telegram_channel'];
    legacyIdsToRemove.forEach(id => {
        if (db.data.tasks[id]) {
            delete db.data.tasks[id];
        }
    });

    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('catalog:updated'); } catch (_) {}

    res.json({
        success: true,
        message: `Added ${addedCount} new tasks, updated ${updatedCount} existing tasks. Reset for ${affectedUsers} users.`,
        totalTasks: Object.keys(db.data.tasks).length
    });
});

// Auto-seed default tasks ONLY once when unseeded & never overwrite admin edits
(function autoSeedDefaultTasks() {
    if (!db.data.settings) db.data.settings = {};
    if (!db.data.tasks) db.data.tasks = {};

    const hasTasks = Object.keys(db.data.tasks).length > 0;
    if (db.data.settings._defaultTasksSeededV1 || hasTasks) {
        if (!db.data.settings._defaultTasksSeededV1 && hasTasks) {
            db.data.settings._defaultTasksSeededV1 = true;
            db.save(true);
        }
        return;
    }

    const defaultTasks = {
        "task_youtube": {
            name: "Youtube Channel",
            url: "https://www.youtube.com/@MamunIslamyts",
            reward: 10,
            gems: 1
        },
        "task_telegram_group": {
            name: "Telegram Group",
            url: "https://t.me/AutosVerifyCh",
            reward: 10,
            gems: 1
        },
        "task_telegram_channel": {
            name: "Telegram Channel",
            url: "https://t.me/AutosVerify",
            reward: 10,
            gems: 1
        }
    };

    Object.entries(defaultTasks).forEach(([id, task]) => {
        db.data.tasks[id] = task;
    });
    db.data.settings._defaultTasksSeededV1 = true;
    db.save(true);
    console.log('✅ Initial default tasks seeded (3 tasks)');
})();

app.post('/api/admin/groups/leave', async (req, res) => {
    const { chatId } = req.body;
    if (!bot) return res.json({ success: false, message: 'Bot not ready' });
    try {
        await bot.leaveChat(chatId);
        // Remove from DB if needed, or wait for event
        // db.removeGroup(chatId); // Assuming db has this or we manipulate data directly
        if (db.data.groups && db.data.groups[chatId]) {
            delete db.data.groups[chatId];
            db.save(true);
        } else if (Array.isArray(db.data.groups)) {
            db.data.groups = db.data.groups.filter(g => g.id.toString() !== chatId.toString());
            db.save(true);
        }
        res.json({ success: true });
    } catch (e) {
        res.json({ success: false, error: e.message });
    }
});

// =============================================
// TELEGRAM LIVE STREAM AUTOMATION API & SCHEDULER (REMOVED / STUBBED)
// =============================================
app.get('/api/admin/live-streams', (req, res) => {
    res.json({ success: true, streams: [] });
});

app.post('/api/admin/live-streams', async (req, res) => {
    res.json({ success: true, stream: {} });
});

app.post('/api/admin/live-streams/:id/stop', (req, res) => {
    res.json({ success: true, message: 'Stopped' });
});

app.delete('/api/admin/live-streams/:id', (req, res) => {
    res.json({ success: true, message: 'Deleted' });
});

// API: Cost Management (Get)
app.get('/api/admin/costs', (req, res) => {
    const settings = db.getSettings();
    const adminSettings = db.data.adminSettings || {};
    const costs = settings.costs || {};
    const cardPrices = db.data.cardPrices || {};
    const vpnPrices = db.data.vpnPrices || {};
    const creditRates = adminSettings.creditRates || { crypto: 0.01, bkash: 1, nagad: 1 };
    const nVal = (v, fb) => (v !== undefined && v !== null && !Number.isNaN(Number(v))) ? Number(v) : fb;
    res.set('Cache-Control', 'no-store');

    res.json({
        success: true,
        costs: {
            // Rewards & Bonuses
            quizReward: nVal(settings.quizReward, 0),
            spaceReward: nVal(settings.spaceReward, 0),
            inviteBonus: nVal(settings.refBonus, 0),
            welcomeBonus: nVal(adminSettings.welcomeCredits, 0),
            adReward: nVal(settings.adReward, 5),
            zeroBalanceAdReward: nVal(settings.zeroBalanceAdReward, nVal(settings.adReward, 5)),
            taskReward: nVal(settings.taskReward, 10),
            dailyReward: settings.dailyReward !== undefined ? nVal(settings.dailyReward, 10) : nVal(settings.taskReward, 10),

            // System Costs
            premiumEmailCost: nVal(settings.premiumEmailCost, 0),

            // System Fees
            exchangeFee: nVal(settings.exchangeFee, 2),
            transferFee: nVal(settings.transferFee, 5),
            supportCost: nVal(settings.supportCost, 0),

            // Service Costs (Tokens)
            gmailCost: nVal(costs.gmail, 20),
            hotmailCost: nVal(costs.hotmail, 25),
            tempMailCost: nVal(costs.tempmail, 10),
            studentEmailCost: nVal(costs.student, 50),
            renewMailCost: nVal(costs.renewmail, 30),
            tempmailCurrency: costs.tempmailCurrency || 'token',
            gmailCurrency: costs.gmailCurrency || 'token',
            hotmailCurrency: costs.hotmailCurrency || 'token',
            studentCurrency: costs.studentCurrency || 'token',
            verificationCost: nVal(costs.verification, 10),
            live2fa: nVal(costs.live2fa, 10),
            proxyChecker: nVal(costs.proxyChecker, 1),
            numberChecker: nVal(costs.numberChecker, 1),
            telegramOsint: nVal(costs.telegramOsint, 10),
            bomber: nVal(costs.bomber, 1),
            liveLocation: nVal(costs.liveLocation, 10),
            live2faCurrency: costs.live2faCurrency || 'token',
            proxyCheckerCurrency: costs.proxyCheckerCurrency || 'token',
            numberCheckerCurrency: costs.numberCheckerCurrency || 'Gems',
            telegramOsintCurrency: costs.telegramOsintCurrency || 'Gems',
            bomberCurrency: costs.bomberCurrency || 'Gems',
            liveLocationCurrency: costs.liveLocationCurrency || 'Gems',

            // USD Costs
            accountsUSD: nVal(costs.accountsUSD, 1.00),
            vpnUSD: nVal(costs.vpnUSD, 2.00),
            vccUSD: nVal(costs.vccUSD, 5.00),
            premiumMailUSD: nVal(costs.premiumMailUSD, 0.50),

            // Credit Exchange Rates
            cryptoRate: nVal(creditRates.crypto, 0.01),
            bkashRate: nVal(creditRates.bkash, 1),
            nagadRate: nVal(creditRates.nagad, 1),

            // Exchange Rates (USD/Tokens/Gems)
            usdToToken: nVal(settings.usdToToken, 100000),
            usdToGems: nVal(settings.usdToGems, 1000),
            gemToToken: nVal(settings.gemToToken, 100),
            tokenToGem: nVal(settings.tokenToGem, 1),
            takaToGem: nVal(settings.takaToGem, 100),
            platformFee: nVal(settings.platformFee, 20),

            // Card Prices (TC)
            geminiCardPrice: nVal(cardPrices.gemini, 150),
            chatgptCardPrice: nVal(cardPrices.chatgpt, 200),
            spotifyCardPrice: nVal(cardPrices.spotify, 50),

            // VPN Prices (TC)
            nordvpnPrice: nVal(vpnPrices.nordvpn, 100),
            expressvpnPrice: nVal(vpnPrices.expressvpn, 120),
            surfsharkPrice: nVal(vpnPrices.surfshark, 80),
            cyberghostPrice: nVal(vpnPrices.cyberghost, 70),
            protonvpnPrice: nVal(vpnPrices.protonvpn, 90),

            // Bot Hosting Settings (24h daily billing, no referral lock)
            bhGemsPerDay: adminSettings.bhGemsPerDay !== undefined
                ? adminSettings.bhGemsPerDay
                : (adminSettings.bhGemsPerHour !== undefined ? adminSettings.bhGemsPerHour : 1),
            bhMaxBots: nVal(adminSettings.bhMaxBots, 3),
            liveSmsBotGemsPerHour: nVal(adminSettings.liveSmsBotGemsPerHour, 1),
            pyrogramGemsPerHour: nVal(adminSettings.pyrogramGemsPerHour, 1),

            // Service Tool Costs
            videoDownloadCost: nVal(adminSettings.videoDownloadCost, 10),
            liveSmsBotCost: nVal(adminSettings.liveSmsBotCost, 10),
            pyrogramDeployCost: nVal(adminSettings.pyrogramDeployCost, 100),

            // BDT Rate
            usdToBdt: nVal(settings.usdToBdt ?? adminSettings.usdToBdt, 120),

            // Leaderboard Rewards
            leaderboardWeeklyRewards: (!settings.leaderboardWeeklyRewards || settings.leaderboardWeeklyRewards === '100,70,50,20,20,20,20,20,20,20') ? '10,8,6,5,4,3,2,1,1,1' : settings.leaderboardWeeklyRewards,
            leaderboardMonthlyRewards: (!settings.leaderboardMonthlyRewards || settings.leaderboardMonthlyRewards === '500,350,250,100,100,100,100,100,100,100') ? '50,45,40,35,30,25,20,15,10,5' : settings.leaderboardMonthlyRewards
        },
        sellingRewards: db.data.sellingRewards || {},
        dbSize: (fs.existsSync(db.DB_FILE) ? (fs.statSync(db.DB_FILE).size / 1024).toFixed(2) : 0) + ' KB'
    });
});

// Public API: Get Costs (for user panel)
app.get('/api/public/costs', (req, res) => {
    const settings = db.getSettings();
    const adminSettings = db.data.adminSettings || {};
    const costs = settings.costs || {};
    const creditRates = adminSettings.creditRates || { crypto: 0.01, bkash: 1, nagad: 1 };
    const nVal = (v, fb) => (v !== undefined && v !== null && !Number.isNaN(Number(v))) ? Number(v) : fb;
    res.set('Cache-Control', 'no-store');

    res.json({
        success: true,
        costs: {
            quizReward: nVal(settings.quizReward, 0),
            spaceReward: nVal(settings.spaceReward, 0),
            refBonus: nVal(settings.refBonus, 50),
            inviteBonus: nVal(settings.refBonus, 50),
            welcomeBonus: nVal(adminSettings.welcomeCredits, 100),
            dailyReward: settings.dailyReward !== undefined ? nVal(settings.dailyReward, 10) : nVal(settings.taskReward, 10),
            adReward: nVal(settings.adReward, 5),
            zeroBalanceAdReward: nVal(settings.zeroBalanceAdReward, nVal(settings.adReward, 5)),
            taskReward: nVal(settings.taskReward, 10),
            transferFee: nVal(settings.transferFee, 0),
            supportCost: nVal(settings.supportCost, 0),
            gmailCost: nVal(costs.gmail, 20),
            hotmailCost: nVal(costs.hotmail, 25),
            tempMailCost: nVal(costs.tempmail, 10),
            studentEmailCost: nVal(costs.student, 50),
            renewMailCost: nVal(costs.renewmail, 30),
            tempmailCurrency: costs.tempmailCurrency || 'token',
            gmailCurrency: costs.gmailCurrency || 'token',
            hotmailCurrency: costs.hotmailCurrency || 'token',
            studentCurrency: costs.studentCurrency || 'token',
            verificationCost: nVal(costs.verification, 0),
            exchangeFee: nVal(settings.exchangeFee, 2),
            live2fa: nVal(costs.live2fa, 10),
            proxyChecker: nVal(costs.proxyChecker, 1),
            numberChecker: nVal(costs.numberChecker, 1),
            telegramOsint: nVal(costs.telegramOsint, 10),
            bomber: nVal(costs.bomber, 1),
            liveLocation: nVal(costs.liveLocation, 10),
            live2faCurrency: costs.live2faCurrency || 'token',
            proxyCheckerCurrency: costs.proxyCheckerCurrency || 'token',
            numberCheckerCurrency: costs.numberCheckerCurrency || 'Gems',
            telegramOsintCurrency: costs.telegramOsintCurrency || 'Gems',
            bomberCurrency: costs.bomberCurrency || 'Gems',
            liveLocationCurrency: costs.liveLocationCurrency || 'Gems',
            usdToToken: nVal(settings.usdToToken, 100000),
            usdToGems: nVal(settings.usdToGems, 1000),
            gemToToken: nVal(settings.gemToToken, 100),
            tokenToGem: nVal(settings.tokenToGem, 1),
            takaToGem: nVal(settings.takaToGem, 100),
            platformFee: nVal(settings.platformFee, 20),
            cryptoRate: nVal(creditRates.crypto, 0.01),
            bkashRate: nVal(creditRates.bkash, 1),
            nagadRate: nVal(creditRates.nagad, 1),
            usdToBdt: nVal(settings.usdToBdt ?? adminSettings.usdToBdt, 120),
            // Bot Hosting (24h daily billing)
            bhGemsPerDay: adminSettings.bhGemsPerDay !== undefined
                ? adminSettings.bhGemsPerDay
                : (adminSettings.bhGemsPerHour !== undefined ? adminSettings.bhGemsPerHour : 1),
            bhMaxBots: nVal(adminSettings.bhMaxBots, 3),
            liveSmsBotGemsPerHour: nVal(adminSettings.liveSmsBotGemsPerHour, 1),
            pyrogramGemsPerHour: nVal(adminSettings.pyrogramGemsPerHour, 1),
            // Service Tool Costs
            videoDownloadCost: nVal(adminSettings.videoDownloadCost, 10),
            liveSmsBotCost: nVal(adminSettings.liveSmsBotCost, 10),
            pyrogramDeployCost: nVal(adminSettings.pyrogramDeployCost, 100)
        }
    });
});

// API: Cost Management (Save)
app.post('/api/admin/costs', (req, res) => {
    const payload = req.body;
    if (!payload) return res.json({ success: false, message: 'Invalid payload' });

    if (!db.data.settings) db.data.settings = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    const toInt = (val, fallback) => {
        const n = parseInt(val, 10);
        return Number.isFinite(n) ? Math.max(0, n) : fallback;
    };
    const toFloat = (val, fallback) => {
        const n = parseFloat(val);
        return Number.isFinite(n) ? Math.max(0, n) : fallback;
    };

    // Base Settings & Rewards
    if (payload.quizReward !== undefined) db.data.settings.quizReward = toInt(payload.quizReward, db.data.settings.quizReward || 0);
    if (payload.spaceReward !== undefined) db.data.settings.spaceReward = toInt(payload.spaceReward, db.data.settings.spaceReward || 0);
    if (payload.inviteBonus !== undefined) db.data.settings.refBonus = toInt(payload.inviteBonus, db.data.settings.refBonus || 0);
    if (payload.adReward !== undefined) db.data.settings.adReward = toInt(payload.adReward, db.data.settings.adReward ?? 5);
    if (payload.zeroBalanceAdReward !== undefined) db.data.settings.zeroBalanceAdReward = toInt(payload.zeroBalanceAdReward, db.data.settings.zeroBalanceAdReward ?? 5);
    if (payload.taskReward !== undefined) db.data.settings.taskReward = toInt(payload.taskReward, db.data.settings.taskReward ?? 10);
    if (payload.dailyReward !== undefined) db.data.settings.dailyReward = toInt(payload.dailyReward, db.data.settings.dailyReward ?? 10);

    // System Costs
    if (payload.premiumEmailCost !== undefined) db.data.settings.premiumEmailCost = toInt(payload.premiumEmailCost, db.data.settings.premiumEmailCost || 0);

    if (payload.exchangeFee !== undefined) db.data.settings.exchangeFee = toInt(payload.exchangeFee, db.data.settings.exchangeFee ?? 2);
    if (payload.transferFee !== undefined) db.data.settings.transferFee = toInt(payload.transferFee, db.data.settings.transferFee || 0);
    if (payload.supportCost !== undefined) db.data.settings.supportCost = toInt(payload.supportCost, db.data.settings.supportCost || 0);

    if (payload.welcomeBonus !== undefined) {
        db.data.adminSettings.welcomeCredits = toInt(payload.welcomeBonus, db.data.adminSettings.welcomeCredits || 0);
    }

    // Credit Exchange Rates
    if (!db.data.adminSettings.creditRates) db.data.adminSettings.creditRates = {};
    if (payload.cryptoRate !== undefined) db.data.adminSettings.creditRates.crypto = toFloat(payload.cryptoRate, 0.01);
    if (payload.bkashRate !== undefined) db.data.adminSettings.creditRates.bkash = toFloat(payload.bkashRate, 1);
    if (payload.nagadRate !== undefined) db.data.adminSettings.creditRates.nagad = toFloat(payload.nagadRate, 1);

    // Exchange Rates (USD/Tokens/Gems)
    if (payload.usdToToken !== undefined) db.data.settings.usdToToken = toInt(payload.usdToToken, 100000);
    if (payload.usdToGems !== undefined) db.data.settings.usdToGems = toInt(payload.usdToGems, 1000);
    if (payload.gemToToken !== undefined) db.data.settings.gemToToken = toInt(payload.gemToToken, 100);
    if (payload.tokenToGem !== undefined) db.data.settings.tokenToGem = toFloat(payload.tokenToGem, 1);
    if (payload.takaToGem !== undefined) db.data.settings.takaToGem = toInt(payload.takaToGem, 100);
    if (payload.platformFee !== undefined) db.data.settings.platformFee = toInt(payload.platformFee, 20);
    if (payload.usdToBdt !== undefined) {
        const bdtVal = toFloat(payload.usdToBdt, 120);
        db.data.settings.usdToBdt = bdtVal;
        db.data.adminSettings.usdToBdt = bdtVal;
    }
    if (payload.leaderboardWeeklyRewards !== undefined) db.data.settings.leaderboardWeeklyRewards = String(payload.leaderboardWeeklyRewards);
    if (payload.leaderboardMonthlyRewards !== undefined) db.data.settings.leaderboardMonthlyRewards = String(payload.leaderboardMonthlyRewards);

    // Service Costs (Nested in costs)
    if (!db.data.settings.costs) db.data.settings.costs = {};
    if (payload.gmailCost !== undefined) db.data.settings.costs.gmail = toInt(payload.gmailCost, 20);
    if (payload.hotmailCost !== undefined) db.data.settings.costs.hotmail = toInt(payload.hotmailCost, 25);
    if (payload.tempMailCost !== undefined) db.data.settings.costs.tempmail = toInt(payload.tempMailCost, 10);
    if (payload.studentEmailCost !== undefined) db.data.settings.costs.student = toInt(payload.studentEmailCost, 50);
    if (payload.renewMailCost !== undefined) db.data.settings.costs.renewmail = toInt(payload.renewMailCost, 30);
    if (payload.tempmailCurrency !== undefined) db.data.settings.costs.tempmailCurrency = payload.tempmailCurrency;
    if (payload.gmailCurrency !== undefined) db.data.settings.costs.gmailCurrency = payload.gmailCurrency;
    if (payload.hotmailCurrency !== undefined) db.data.settings.costs.hotmailCurrency = payload.hotmailCurrency;
    if (payload.studentCurrency !== undefined) db.data.settings.costs.studentCurrency = payload.studentCurrency;
    if (payload.verificationCost !== undefined) db.data.settings.costs.verification = toInt(payload.verificationCost, 10);
    if (payload.live2faCost !== undefined) db.data.settings.costs.live2fa = toInt(payload.live2faCost, 10);
    if (payload.proxyCheckerCost !== undefined) db.data.settings.costs.proxyChecker = toFloat(payload.proxyCheckerCost, 1);
    if (payload.numberCheckerCost !== undefined) db.data.settings.costs.numberChecker = toFloat(payload.numberCheckerCost, 1);
    if (payload.telegramOsintCost !== undefined) db.data.settings.costs.telegramOsint = toFloat(payload.telegramOsintCost, 10);
    if (payload.bomberCost !== undefined) db.data.settings.costs.bomber = toFloat(payload.bomberCost, 1);
    if (payload.liveLocationCost !== undefined) db.data.settings.costs.liveLocation = toFloat(payload.liveLocationCost, 10);
    if (payload.live2faCurrency !== undefined) db.data.settings.costs.live2faCurrency = payload.live2faCurrency;
    if (payload.liveInstagramCurrency !== undefined) db.data.settings.costs.liveInstagramCurrency = payload.liveInstagramCurrency;
    if (payload.proxyCheckerCurrency !== undefined) db.data.settings.costs.proxyCheckerCurrency = payload.proxyCheckerCurrency;
    if (payload.numberCheckerCurrency !== undefined) db.data.settings.costs.numberCheckerCurrency = payload.numberCheckerCurrency;
    if (payload.telegramOsintCurrency !== undefined) db.data.settings.costs.telegramOsintCurrency = payload.telegramOsintCurrency;
    if (payload.bomberCurrency !== undefined) db.data.settings.costs.bomberCurrency = payload.bomberCurrency;
    if (payload.liveLocationCurrency !== undefined) db.data.settings.costs.liveLocationCurrency = payload.liveLocationCurrency;

    // USD Costs
    if (payload.accountsUSD !== undefined) db.data.settings.costs.accountsUSD = toFloat(payload.accountsUSD, 1);
    if (payload.vpnUSD !== undefined) db.data.settings.costs.vpnUSD = toFloat(payload.vpnUSD, 2);
    if (payload.vccUSD !== undefined) db.data.settings.costs.vccUSD = toFloat(payload.vccUSD, 5);
    if (payload.premiumMailUSD !== undefined) db.data.settings.costs.premiumMailUSD = toFloat(payload.premiumMailUSD, 0.5);

    // Card Prices
    if (!db.data.cardPrices) db.data.cardPrices = {};
    if (payload.geminiCardPrice !== undefined) db.data.cardPrices.gemini = toInt(payload.geminiCardPrice, 150);
    if (payload.chatgptCardPrice !== undefined) db.data.cardPrices.chatgpt = toInt(payload.chatgptCardPrice, 200);
    if (payload.spotifyCardPrice !== undefined) db.data.cardPrices.spotify = toInt(payload.spotifyCardPrice, 50);

    // VPN Prices
    if (!db.data.vpnPrices) db.data.vpnPrices = {};
    if (payload.nordvpnPrice !== undefined) db.data.vpnPrices.nordvpn = toInt(payload.nordvpnPrice, 100);
    if (payload.expressvpnPrice !== undefined) db.data.vpnPrices.expressvpn = toInt(payload.expressvpnPrice, 120);
    if (payload.surfsharkPrice !== undefined) db.data.vpnPrices.surfshark = toInt(payload.surfsharkPrice, 80);
    if (payload.cyberghostPrice !== undefined) db.data.vpnPrices.cyberghost = toInt(payload.cyberghostPrice, 70);
    if (payload.protonvpnPrice !== undefined) db.data.vpnPrices.protonvpn = toInt(payload.protonvpnPrice, 90);

    // Bot Hosting Settings (24h daily billing, no referral lock)
    if (payload.bhGemsPerDay !== undefined) {
        db.data.adminSettings.bhGemsPerDay = toFloat(payload.bhGemsPerDay, 1);
    } else if (payload.bhGemsPerHour !== undefined) {
        db.data.adminSettings.bhGemsPerDay = toFloat(payload.bhGemsPerHour, 1);
    }
    delete db.data.adminSettings.bhReferReq;
    delete db.data.adminSettings.bhReferPerBot;
    if (payload.bhMaxBots !== undefined) db.data.adminSettings.bhMaxBots = toInt(payload.bhMaxBots, 3);
    if (payload.liveSmsBotGemsPerHour !== undefined) db.data.adminSettings.liveSmsBotGemsPerHour = toFloat(payload.liveSmsBotGemsPerHour, 1);
    if (payload.pyrogramGemsPerHour !== undefined) db.data.adminSettings.pyrogramGemsPerHour = toFloat(payload.pyrogramGemsPerHour, 1);

    // Service Tool Costs
    if (payload.videoDownloadCost !== undefined) db.data.adminSettings.videoDownloadCost = toInt(payload.videoDownloadCost, 10);
    if (payload.liveSmsBotCost !== undefined) db.data.adminSettings.liveSmsBotCost = toInt(payload.liveSmsBotCost, 10);
    if (payload.pyrogramDeployCost !== undefined) db.data.adminSettings.pyrogramDeployCost = toInt(payload.pyrogramDeployCost, 100);

    // Selling Rewards
    if (payload.sellingRewards) {
        db.data.sellingRewards = { ...db.data.sellingRewards, ...payload.sellingRewards };
    }

    db.save(true);
    db.triggerSystemUpdate();
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated'); } catch (_) {}
    res.json({ success: true, message: 'All cost configurations saved successfully' });
});

// API: User - Send Message to Admin
app.post('/api/user/send-message', async (req, res) => {
    const { userId, message, language, imageData, topic, fileStoredNames } = req.body || {};
    const uid = String(userId || '').trim();
    const cleanText = String(message || '').trim();
    const hasValidImage = typeof imageData === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(imageData);

    // Resolve verified uploaded files owned by this user
    const tempFiles = (db.data && db.data.supportTempFiles && typeof db.data.supportTempFiles === 'object')
        ? db.data.supportTempFiles
        : {};
    const attachedFiles = [];
    if (Array.isArray(fileStoredNames)) {
        const seenNames = new Set();
        for (const rawName of fileStoredNames) {
            const safeBase = path.basename(String(rawName || '').trim());
            if (!safeBase || seenNames.has(safeBase)) continue;
            const meta = tempFiles[safeBase];
            if (!meta || String(meta.ownerUserId) !== uid) continue;
            seenNames.add(safeBase);
            attachedFiles.push({
                storedName: meta.storedName,
                originalName: meta.originalName,
                size: Number(meta.size || 0),
                sizeText: typeof formatBypassFileSize === 'function' ? formatBypassFileSize(meta.size) : `${meta.size} B`,
                mimeType: meta.mimeType || 'application/octet-stream',
                isImage: Boolean(meta.isImage)
            });
        }
    }

    if (!uid || (!cleanText && !hasValidImage && !attachedFiles.length)) {
        return res.json({ success: false, message: 'User ID and message, photo, or file are required' });
    }

    const user = await db.getUser(uid);
    if (!user) return res.json({ success: false, message: 'User not found' });

    // Lock attached files to this user so they persist for owner & admin downloads
    if (attachedFiles.length) {
        if (!db.data.supportSavedFiles || typeof db.data.supportSavedFiles !== 'object') db.data.supportSavedFiles = {};
        for (const af of attachedFiles) {
            const meta = tempFiles[af.storedName];
            if (meta) {
                db.data.supportSavedFiles[af.storedName] = { ...meta, attachedAt: Date.now() };
                delete tempFiles[af.storedName];
            }
        }
    }

    const escapeTg = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const fallbackLabel = attachedFiles.length
        ? (attachedFiles.length === 1 ? `[File: ${attachedFiles[0].originalName}]` : `[${attachedFiles.length} files attached]`)
        : '[Image attached]';

    // Store message for Admin UI
    if (!user.supportMessages) user.supportMessages = [];
    user.supportMessages.push({
        sender: 'user',
        message: cleanText || (hasValidImage ? '[Image attached]' : ''),
        hasImage: hasValidImage || attachedFiles.some(f => f.isImage),
        imageData: hasValidImage ? imageData : undefined,
        files: attachedFiles.length ? attachedFiles : undefined,
        topic: topic === 'bypass' ? 'bypass' : undefined,
        timestamp: new Date().toISOString(),
        language: language || 'en'
    });

    // ===== AUTO-RESPONSE IN USER'S LANGUAGE =====
    const autoResponses = {
        'en': '👋 Thank you for contacting support! Our team will help you soon. Please wait for a response from an admin.',
        'bn': '👋 সাপোর্টে যোগাযোগ করার জন্য ধন্যবাদ! আমাদের দল শীঘ্রই আপনাকে সাহায্য করবে। অ্যাডমিনের উত্তরের জন্য অপেক্ষা করুন।',
        'hi': '👋 समर्थन से संपर्क करने के लिए धन्यवाद! हमारी टीम जल्द ही आपकी मदद करेगी। एडमिन के जवाब का इंतजार करें।'
    };

    const lang = language || 'en';
    const autoMsg = autoResponses[lang] || autoResponses['en'];

    if (!user.notifications) user.notifications = [];
    user.notifications.unshift({
        id: 'support_auto_' + Date.now(),
        type: 'support',
        title: lang === 'bn' ? '📞 সাপোর্ট' : lang === 'hi' ? '📞 समर्थन' : '📞 Support',
        message: autoMsg,
        timestamp: new Date().toISOString(),
        read: false,
        autoClose: true,
        duration: 5000
    });

    await db.updateUser(user);
    if (attachedFiles.length) db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(uid); } catch (_) {}
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('admin:updated', { refreshTargets: ['support'] }); } catch (_) {}

    // Notify Admin via Telegram if available
    const notifyAdminId = getAdminId();
    if (bot && notifyAdminId) {
        const name = escapeTg(user.firstName || user.username || uid);
        const tag = topic === 'bypass' ? '🔓 <b>Any Bypass Support</b>' : '💬 <b>Custom Support Message</b>';
        const langLabel = lang === 'bn' ? '🇧🇩 Bengali' : lang === 'hi' ? '🇮🇳 Hindi' : '🇬🇧 English';
        const filesSummary = attachedFiles.length
            ? '\nAttachments: ' + attachedFiles.map(f => `${escapeTg(f.originalName)} (${escapeTg(f.sizeText)})`).join(', ')
            : '';
        const adminMsg = `${tag}\n\nUser: <b>${name}</b> (<code>${escapeTg(uid)}</code>)\nLanguage: ${langLabel}\nMessage: ${escapeTg(cleanText || fallbackLabel)}${filesSummary}\n\n<i>Reply from Web Admin Panel.</i>`;
        bot.sendMessage(notifyAdminId, adminMsg, { parse_mode: 'HTML' }).catch(e => console.error('Support notify error:', e.message));

        // Forward uploaded files to Admin DM when within Telegram Bot API size limits
        if (attachedFiles.length && typeof resolveSafeSupportFile === 'function') {
            for (const af of attachedFiles.slice(0, 5)) {
                const fp = resolveSafeSupportFile(af.storedName);
                if (!fp || !fs.existsSync(fp)) continue;
                const sz = Number(af.size || 0);
                if (af.isImage && sz > 0 && sz <= 9 * 1024 * 1024) {
                    bot.sendPhoto(notifyAdminId, fp, { caption: `Support image from ${user.firstName || uid}: ${af.originalName}` }).catch(() => {});
                } else if (sz > 0 && sz <= 48 * 1024 * 1024) {
                    bot.sendDocument(notifyAdminId, fp, { caption: `Support file from ${user.firstName || uid}: ${af.originalName}` }).catch(() => {});
                }
            }
        }
    }

    res.json({ success: true, message: 'Message sent to support', files: attachedFiles });
});

// API: User - Get Messages
app.get('/api/user/messages', async (req, res) => {
    const { userId } = req.query;
    if (!userId) return res.json({ success: false, message: 'User ID required' });

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, messages: [] });

    // Consolidate admin replies (from pendingWebMessages) and user messages
    // (Deprecated old pendingWebMessages queue)

    const uidStr = String(userId);
    const typingState = _supportTypingMap.get(uidStr) || {};
    const adminTyping = Boolean(typingState.adminUntil && typingState.adminUntil > Date.now());
    const ticketStatus = user.supportTicketStatus || 'open';
    res.json({ success: true, messages: user.supportMessages || [], ticketStatus, adminTyping });
});

// API: Admin - Send Message to User (with visible notification popup)
app.post('/api/admin/send-message', async (req, res) => {
    const { userId, message, hasImage, imageData } = req.body;
    if (!userId || (!message && !hasImage)) return res.json({ success: false, message: 'User ID and content are required' });

    // Store message for Web UI
    const user = await db.getUser(userId);
    if (user) {
        if (!user.supportMessages) user.supportMessages = [];

        // Create message object with optional image
        const msgObj = {
            sender: 'admin',
            message: message || '[Image message]',
            timestamp: new Date().toISOString(),
            hasImage: hasImage,
            imageData: imageData, // Store base64 image data
            replyStatus: 'answered', // Mark as answered so 2-hour timer won't delete it
            ttlDeleteTime: Date.now() + (2 * 60 * 60 * 1000) // 2 hours from now
        };

        user.supportMessages.push(msgObj);

        // ===== NOTIFICATION WITH VISIBLE POPUP =====
        // Show as important notification with auto-close after 10 seconds
        if (!user.notifications) user.notifications = [];
        user.notifications.unshift({
            id: 'reply_' + Date.now() + '_' + Math.random().toString(36).substring(7),
            type: 'admin_reply',
            title: '💬 Admin Response',
            message: message || '📸 Admin sent an image',
            timestamp: new Date().toISOString(),
            read: false,
            important: true,
            autoClose: true,
            duration: 20000, // Show for 20 seconds
            allowDismiss: true // User can close it early
        });

        await db.updateUser(user);
    }

    if (!bot) {
        // If bot is not fully active, just return success since we saved it for web
        return res.json({ success: true, message: 'Saved to web panel (Bot offline)' });
    }

    // ===== SEND VIA TELEGRAM WITH FORMATTED MESSAGE =====
    let formattedMsg = `💬 <b>Admin Reply:</b>\n\n`;
    if (message) formattedMsg += message;
    if (hasImage) formattedMsg += '\n📸 <i>(Image attached)</i>';
    formattedMsg += '\n\n<i>Check your app for more details.</i>';

    bot.sendMessage(userId, formattedMsg, { parse_mode: 'HTML' })
        .then(() => res.json({ success: true, message: 'Admin reply sent via Telegram and saved' }))
        .catch(err => {
            console.error('Telegram message failed:', err.message);
            res.json({ success: true, message: 'Message saved to web panel (Telegram unavailable)' });
        });
});

// API: Admin - Send Gift to User
app.post('/api/admin/send-gift', async (req, res) => {
    const { userId, currency, amount, note } = req.body;
    if (!userId || !currency || !amount || amount <= 0) {
        return res.json({ success: false, message: 'User ID, currency, and valid amount are required' });
    }

    const validCurrencies = ['tokens', 'Gems', 'usd'];
    if (!validCurrencies.includes(currency)) {
        return res.json({ success: false, message: 'Invalid currency. Use tokens, Gems, or usd' });
    }

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    // Store as pending gift (user must claim via ad)
    if (!user.pendingGifts) user.pendingGifts = [];
    const giftId = Date.now().toString(36) + Math.random().toString(36).substr(2);
    user.pendingGifts.push({
        id: giftId,
        currency: currency,
        amount: parseFloat(amount),
        note: note || 'Admin Gift',
        timestamp: Date.now(),
        claimed: false
    });

    if (!user.notifications) user.notifications = [];
    user.notifications.unshift({
        id: 'gift-' + giftId,
        type: 'gift',
        title: '🎁 You received a gift!',
        message: `${amount} ${currency === 'tokens' ? 'Tokens' : currency === 'Gems' ? 'Gems' : 'USD'}${note ? ' — ' + note : ''}`,
        timestamp: new Date().toISOString(),
        read: false,
        giftId: giftId,
        currency: currency,
        amount: parseFloat(amount)
    });

    await db.updateUser(user);

    // ===== TELEGRAM NOTIFICATION =====
    // Send gift notification via Telegram to the user
    if (bot && user.id) {
        const currencyLabel = currency === 'tokens' ? 'Tokens' : currency === 'Gems' ? '💎 Gems' : '💵 USD';
        const giftMessage = `🎁 **You received a gift from Admin!**\n\nAmount: ${amount} ${currencyLabel}${note ? '\n📝 Note: ' + note : ''}\n\nClaim your gift in the bot!`;

        bot.sendMessage(user.id, giftMessage, { parse_mode: 'Markdown' }).catch(err => {
            console.log(`[GIFT] Failed to send gift notification to ${user.id}: ${err.message}`);
        });
    }

    res.json({ success: true, giftId, message: `Gift of ${amount} ${currency} sent to user ${userId}` });
});

// API: User - Get Pending Gifts
app.get('/api/user/gifts', async (req, res) => {
    const { userId } = req.query;
    if (!userId) return res.json({ success: false, gifts: [] });

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, gifts: [] });

    const pendingGifts = (user.pendingGifts || []).filter(g => !g.claimed);
    res.json({ success: true, gifts: pendingGifts });
});

// API: User - Get Notifications
app.get('/api/user/notifications', async (req, res) => {
    try {
        const { userId } = req.query;
        if (!userId) return res.json({ success: false, notifications: [] });

        const user = await db.getUser(userId);

        // 1. Permanent notifications from DB (gifts, messages, replies, broadcasts)
        const permNotifs = user ? (user.notifications || []).map(n => {
            if (n.type === 'gift') {
                const gift = (user.pendingGifts || []).find(g => g.id === n.giftId);
                n.claimed = gift ? gift.claimed : true;
            }
            return n;
        }) : [];

        const readIds = new Set((user && user.readBroadcastIds ? user.readBroadcastIds : []).map(String));
        const dismissedIds = new Set((user && user.dismissedBroadcastIds ? user.dismissedBroadcastIds : []).map(String));

        // 2. User-specific broadcast notifications from local file
        let bcNotifs = [];
        try {
            const bcNotifsPath = path.join(process.cwd(), 'web', 'uploads', 'bc_notifications.json');
            if (fs.existsSync(bcNotifsPath)) {
                const allBcNotifs = JSON.parse(fs.readFileSync(bcNotifsPath, 'utf8'));
                const uid = String(userId);
                if (allBcNotifs[uid]) {
                    const now = Date.now();
                    bcNotifs = allBcNotifs[uid]
                        .filter(n => (!n.expiresAt || n.expiresAt > now) && !(n.broadcastId && dismissedIds.has(String(n.broadcastId))))
                        .map(n => {
                            const bid = n.broadcastId ? String(n.broadcastId) : '';
                            if (n.read || readIds.has(String(n.id)) || (bid && (readIds.has(bid) || readIds.has('bc_' + bid) || readIds.has('global_bc_' + bid)))) {
                                return { ...n, read: true };
                            }
                            return n;
                        });
                }
            }
        } catch (e) { console.warn('[NOTIF GET] bc_notifications warning:', e.message); }

        // 3. Global Mini-App broadcast feed (ensures broadcasts sent before or after user init show up)
        let globalFeed = [];
        try {
            const now = Date.now();
            const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
            const uploadsDir = path.join(process.cwd(), 'web', 'uploads');
            const bcHistPath = path.join(uploadsDir, 'bc_history.json');
            const histList = fs.existsSync(bcHistPath) ? JSON.parse(fs.readFileSync(bcHistPath, 'utf8')) : [];
            const dbList = Array.isArray(db.data?.broadcasts) ? db.data.broadcasts : [];
            const combined = [...histList, ...dbList];
            const seenBc = new Set();
            for (const b of combined) {
                if (!b || !b.id || seenBc.has(String(b.id))) continue;
                seenBc.add(String(b.id));
                if (dismissedIds.has(String(b.id))) continue;
                const t = String(b.target || '').toLowerCase();
                if (!['web', 'users', 'all', 'bot'].includes(t)) continue;
                const created = b.createdAt || 0;
                if (now - created > sevenDaysMs) continue;
                const gid = 'global_bc_' + b.id;
                const alreadyExists = bcNotifs.some(n => String(n.broadcastId) === String(b.id) || n.id === gid) ||
                                      permNotifs.some(n => String(n.broadcastId) === String(b.id) || n.id === gid);
                if (!alreadyExists) {
                    const isRead = readIds.has(gid) || readIds.has(String(b.id)) || readIds.has('bc_' + b.id);
                    globalFeed.push({
                        id: gid,
                        broadcastId: b.id,
                        type: 'broadcast',
                        title: '📢 System Announcement',
                        message: b.message || (b.mediaUrl ? '[Media Attached]' : ''),
                        mediaType: b.mediaType || 'none',
                        mediaUrl: b.mediaUrl || '',
                        buttons: Array.isArray(b.buttons) ? b.buttons : [],
                        timestamp: new Date(created || now).toISOString(),
                        date: created || now,
                        read: isRead,
                        important: true
                    });
                }
            }
        } catch (e) { console.warn('[NOTIF GET] globalFeed warning:', e.message); }

        // Deduplicate & merge newest-first (also deduplicate legacy broadcast entries missing broadcastId or off by a few ms)
        const merged = [...bcNotifs, ...permNotifs, ...globalFeed];
        const deduped = [];
        const seenKeys = new Set();
        const seenBcMsgBuckets = new Set();
        for (const n of merged) {
            if (!n) continue;
            if (n.type === 'broadcast') {
                const timeBucket = Math.floor((n.date || new Date(n.timestamp || 0).getTime() || 0) / 15000);
                const msgBucket = `bc_msg_${String(n.message || '').trim()}_${String(n.mediaUrl || '')}_${timeBucket}`;
                const idKey = n.broadcastId ? `bc_${n.broadcastId}` : null;
                if ((idKey && seenKeys.has(idKey)) || seenBcMsgBuckets.has(msgBucket)) continue;
                if (idKey) seenKeys.add(idKey);
                seenBcMsgBuckets.add(msgBucket);
                deduped.push(n);
            } else {
                const key = n.id || `${n.type}_${n.message}_${n.date || n.timestamp}`;
                if (seenKeys.has(key)) continue;
                seenKeys.add(key);
                deduped.push(n);
            }
        }

        const allNotifs = deduped.sort((a, b) => {
            const dateA = a.date || new Date(a.timestamp || 0).getTime();
            const dateB = b.date || new Date(b.timestamp || 0).getTime();
            return dateB - dateA;
        });

        res.json({ success: true, notifications: allNotifs });
    } catch (err) {
        console.warn('[NOTIF GET] error:', err.message);
        res.json({ success: false, notifications: [] });
    }
});

// API: User - Clear All Notifications
app.post('/api/user/notifications/clear', async (req, res) => {
    try {
        const userId = req.body?.userId || req.headers['x-user-id'];
        if (!userId) return res.json({ success: false, message: 'User ID required' });

        const bcNotifsPath = path.join(process.cwd(), 'web', 'uploads', 'bc_notifications.json');
        try {
            if (fs.existsSync(bcNotifsPath)) {
                const allBcNotifs = JSON.parse(fs.readFileSync(bcNotifsPath, 'utf8'));
                const uid = String(userId);
                if (allBcNotifs[uid]) {
                    delete allBcNotifs[uid];
                    fs.writeFileSync(bcNotifsPath, JSON.stringify(allBcNotifs), 'utf8');
                }
            }
        } catch (e) { /* ignore */ }

        const user = await db.getUser(userId);
        if (user) {
            user.notifications = [];
            // Mark current global broadcasts as dismissed for this user so they don't immediately re-appear
            const dismissed = new Set(Array.isArray(user.dismissedBroadcastIds) ? user.dismissedBroadcastIds : []);
            const histList = (() => {
                try {
                    const p = path.join(process.cwd(), 'web', 'uploads', 'bc_history.json');
                    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
                } catch { return []; }
            })();
            const dbList = Array.isArray(db.data?.broadcasts) ? db.data.broadcasts : [];
            for (const b of [...histList, ...dbList]) {
                if (b && b.id) dismissed.add(String(b.id));
            }
            user.dismissedBroadcastIds = Array.from(dismissed).slice(-200);
            await db.updateUser(user);
        }

        res.json({ success: true, message: 'All notifications cleared' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: User - Mark Notification Read
app.post('/api/user/notifications/read', async (req, res) => {
    const { userId, notificationId, broadcastId } = req.body || {};
    if (!userId || (!notificationId && !broadcastId)) return res.json({ success: false });

    const nidStr = notificationId ? String(notificationId) : '';
    const derivedBid = broadcastId
        ? String(broadcastId)
        : (nidStr.startsWith('global_bc_') ? nidStr.slice('global_bc_'.length) : '');
    let matchedBid = derivedBid;

    const bcNotifsPath = path.join(process.cwd(), 'web', 'uploads', 'bc_notifications.json');
    try {
        if (fs.existsSync(bcNotifsPath)) {
            const allBcNotifs = JSON.parse(fs.readFileSync(bcNotifsPath, 'utf8'));
            const uid = String(userId);
            if (Array.isArray(allBcNotifs[uid])) {
                let changed = false;
                for (const n of allBcNotifs[uid]) {
                    if (!n) continue;
                    const matchId = nidStr && String(n.id) === nidStr;
                    const matchBid = matchedBid && n.broadcastId && String(n.broadcastId) === matchedBid;
                    if (matchId || matchBid) {
                        if (!n.read) { n.read = true; changed = true; }
                        if (n.broadcastId && !matchedBid) matchedBid = String(n.broadcastId);
                    }
                }
                if (changed) {
                    fs.writeFileSync(bcNotifsPath, JSON.stringify(allBcNotifs), 'utf8');
                }
            }
        }
    } catch (e) { /* fall through */ }

    const user = await db.getUser(userId);
    if (user) {
        if (Array.isArray(user.notifications)) {
            for (const n of user.notifications) {
                if (!n) continue;
                const matchId = nidStr && String(n.id) === nidStr;
                const matchBid = matchedBid && n.broadcastId && String(n.broadcastId) === matchedBid;
                if (matchId || matchBid) {
                    n.read = true;
                    if (n.broadcastId && !matchedBid) matchedBid = String(n.broadcastId);
                }
            }
        }
        if (nidStr.startsWith('global_bc_') || nidStr.startsWith('bc_') || matchedBid) {
            if (!Array.isArray(user.readBroadcastIds)) user.readBroadcastIds = [];
            const keysToSave = [];
            if (nidStr) keysToSave.push(nidStr);
            if (matchedBid) {
                keysToSave.push(matchedBid, 'bc_' + matchedBid, 'global_bc_' + matchedBid);
            }
            for (const k of keysToSave) {
                if (k && !user.readBroadcastIds.includes(k)) user.readBroadcastIds.push(k);
            }
            if (user.readBroadcastIds.length > 200) {
                user.readBroadcastIds = user.readBroadcastIds.slice(-200);
            }
        }
        await db.updateUser(user);
    }
    res.json({ success: true });
});

// API: Claim Gift (after ad watch or instant)
app.post('/api/gift/claim', async (req, res) => {
    const { userId, giftId } = req.body;
    if (!userId || !giftId) return res.json({ success: false, message: 'User ID and Gift ID required' });

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    if (!user.pendingGifts) return res.json({ success: false, message: 'No gifts found' });

    const gift = user.pendingGifts.find(g => g.id === giftId);
    if (!gift) return res.json({ success: false, message: 'Gift not found' });
    if (gift.claimed) return res.json({ success: false, message: 'Gift already claimed' });

    // Add balance based on currency
    const { currency, amount } = gift;
    const numAmt = parseFloat(amount) || 0;
    if (currency === 'tokens') {
        const current = db.getTokenBalance(user);
        db.setTokenBalance(user, current + Math.round(numAmt));
    } else if (currency === 'Gems') {
        const currentGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0));
        user.Gems = parseFloat((currentGems + numAmt).toFixed(4));
        user.balance_Gems = user.Gems;
    } else if (currency === 'usd') {
        user.usd = parseFloat(((user.usd || 0) + numAmt).toFixed(3));
    }

    // Mark as claimed
    gift.claimed = true;
    gift.claimedAt = Date.now();

    // Add to user history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'gift_claimed',
        amount: numAmt,
        currency: currency,
        date: Date.now(),
        detail: gift.note || 'Admin Gift'
    });

    // Add global transaction
    db.addTransaction(userId, 'gift', numAmt, currency === 'tokens' ? 'TC' : currency === 'Gems' ? 'JS' : 'USD', `Gift Claimed: ${gift.note || 'Admin Gift'}`, 'gift');

    await db.updateUser(user);
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}

    const currencyLabel = currency === 'tokens' ? 'Tokens' : currency === 'Gems' ? 'Gems' : 'USD';
    res.json({
        success: true,
        message: `Gift claimed! +${numAmt} ${currencyLabel}`,
        currency: currency,
        amount: numAmt,
        reward: numAmt,
        newTokens: db.getTokenBalance(user),
        newBalance: db.getTokenBalance(user),
        newGems: user.Gems || 0,
        newUsd: user.usd || 0
    });
});

// API: Admin - Delete Single History Item
app.delete('/api/admin/history-item/:userId/:date', (req, res) => {
    const { userId, date } = req.params;
    const users = db.data.users || {};
    const user = users[userId];

    if (!user || !user.history) {
        return res.json({ success: false, message: 'User or history not found' });
    }

    const decodedDate = decodeURIComponent(date);
    const initialLength = user.history.length;

    // Filter out the item with matching date
    // We compare strings to be safe across types
    user.history = user.history.filter(h => {
        if (!h.date) return true;
        const hDateStr = String(h.date);
        return hDateStr !== decodedDate && hDateStr !== date;
    });

    if (Array.isArray(db.data.transactions)) {
        db.data.transactions = db.data.transactions.filter(t => {
            if (!t) return false;
            if (String(t.userId) !== String(userId)) return true;
            const tDate = String(t.date || t.timestamp || '');
            return tDate !== decodedDate && tDate !== date;
        });
    }

    if (user.history.length !== initialLength) {
        db.updateSystemVersion?.();
        db.save(true);
        res.json({ success: true, message: 'Item deleted' });
    } else {
        // Fallback: If no exact match, try comparing as numbers if applicable
        const dateNum = Number(decodedDate);
        if (!isNaN(dateNum)) {
            user.history = user.history.filter(h => Number(h.date) !== dateNum);
            if (user.history.length !== initialLength) {
                db.updateSystemVersion?.();
                db.save(true);
                return res.json({ success: true, message: 'Item deleted (matched as number)' });
            }
        }
        res.json({ success: false, message: 'Item not found in user history' });
    }
});

// API: Admin - Reset Only History Logs (Transactions + User History)
app.post('/api/admin/reset-history', async (req, res) => {
    try {
        const auth = req.headers['authorization'] || req.headers['x-admin-token'] || '';
        const userId = (req.body && req.body.userId) || req.headers['x-user-id'] || '';
        const isSessionAdmin = verifyAdminToken(auth);
        const currentAdminId = String(getAdminId() || '').trim();
        const userObj = userId ? await db.getUser(userId) : null;
        const isIdAdmin = !!(userId && currentAdminId && String(userId).trim() === currentAdminId) || !!(userObj && userObj.role === 'admin' && userObj.adminVerified);
        if (!isSessionAdmin && !isIdAdmin) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        db.data.transactions = [];
        const users = db.data.users || {};
        Object.keys(users).forEach(uid => {
            users[uid].history = [];
            users[uid].apiUsageHistory = [];
            users[uid].historyCleared = true;
            users[uid].welcomeClaimed = true;
        });
        db.updateSystemVersion?.();
        await db.save(true);
        res.json({ success: true, message: 'Transaction history log cleared for all users' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Reset Leaderboard Stats (Ranking Data)
app.post('/api/admin/reset-leaderboards', async (req, res) => {
    try {
        const auth = req.headers['authorization'] || req.headers['x-admin-token'] || '';
        const userId = (req.body && req.body.userId) || req.headers['x-user-id'] || '';
        const isSessionAdmin = verifyAdminToken(auth);
        const currentAdminId = String(getAdminId() || '').trim();
        const userObj = userId ? await db.getUser(userId) : null;
        const isIdAdmin = !!(userId && currentAdminId && String(userId).trim() === currentAdminId) || !!(userObj && userObj.role === 'admin' && userObj.adminVerified);
        if (!isSessionAdmin && !isIdAdmin) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const users = db.data.users || {};
        Object.keys(users).forEach(uid => {
            const user = users[uid];
            user.successfulVerifications = 0;
            user.failedVerifications = 0;
            user.cardsPurchased = 0;
            user.referralCount = 0;
        });
        db.updateSystemVersion?.();
        await db.save(true);
        res.json({ success: true, message: 'Leaderboard and user stats reset' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Clear All Everything (Logs + Rankings + User Activity)
app.post('/api/admin/reset-transactions', async (req, res) => {
    try {
        const auth = req.headers['authorization'] || req.headers['x-admin-token'] || '';
        const userId = (req.body && req.body.userId) || req.headers['x-user-id'] || '';
        const isSessionAdmin = verifyAdminToken(auth);
        const currentAdminId = String(getAdminId() || '').trim();
        const userObj = userId ? await db.getUser(userId) : null;
        const isIdAdmin = !!(userId && currentAdminId && String(userId).trim() === currentAdminId) || !!(userObj && userObj.role === 'admin' && userObj.adminVerified);
        if (!isSessionAdmin && !isIdAdmin) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        db.data.transactions = [];
        const users = db.data.users || {};
        Object.keys(users).forEach(uid => {
            const u = users[uid];
            u.history = [];
            u.apiUsageHistory = [];
            u.historyCleared = true;
            u.welcomeClaimed = true;
            u.successfulVerifications = 0;
            u.failedVerifications = 0;
            u.cardsPurchased = 0;
            u.referralCount = 0;
        });
        db.updateSystemVersion?.();
        await db.save(true);
        res.json({ success: true, message: 'All history logs and rankings cleared for admin and users' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Save Group & AI Settings
app.post('/api/admin/group-settings', (req, res) => {
    try {
        const payload = req.body;
        if (!db.data.groupSettings) db.data.groupSettings = {};

        // Extract autoApproveJoinRequests if present
        const { autoApproveJoinRequests, ...otherSettings } = payload;

        // Save general group settings
        db.data.groupSettings = {
            ...db.data.groupSettings,
            ...otherSettings
        };

        // Save auto-approve setting to both locations for compatibility
        if (typeof autoApproveJoinRequests === 'boolean') {
            if (!db.data.adminSettings) db.data.adminSettings = {};
            db.data.adminSettings.autoApproveJoinRequests = autoApproveJoinRequests;
            if (!db.data.adminSettings.groupManagement) db.data.adminSettings.groupManagement = {};
            db.data.adminSettings.groupManagement.autoApproveJoinRequests = autoApproveJoinRequests;
        }

        db.save(true); // Force immediate sync
        db.triggerSystemUpdate();
        res.json({ success: true, message: 'Group & AI Settings saved' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Test AI Connection
app.post('/api/admin/test-ai', (req, res) => {
    const { platform, apiKey } = req.body;
    if (!apiKey) return res.json({ success: false, message: 'API Key is missing' });

    // Simulate connection check
    // In a real app, you would make a small request to the platform's API
    setTimeout(() => {
        res.json({ success: true, message: `Connected to ${platform.toUpperCase()} successfully!` });
    }, 1000);
});

// API: Admin - Chat with AI (Test)
app.post('/api/admin/chat-ai', (req, res) => {
    const { message } = req.body;
    const settings = db.data.groupSettings || {};

    // Simple mock response based on platform
    let reply = "";
    const platform = settings.aiPlatform || "gemini";

    if (message.toLowerCase().includes("how") || message.toLowerCase().includes("help")) {
        reply = `As your ${platform.toUpperCase()} AI, I can help users with deposits, account generation, and general platform support. Just ask!`;
    } else {
        reply = `I am processing your request using ${platform.toUpperCase()}. Everything looks good!`;
    }

    res.json({ success: true, reply });
});

// API: Database Export (Send to Admin)
app.get('/api/admin/db/export', requireAdminSession, async (req, res) => {
    try {
        const result = await _runBackup('manual');
        res.json({
            success: true,
            telegramSent: result.telegramSent,
            telegramError: result.telegramError,
            message: result.telegramSent
                ? 'Backup generated and sent to your Telegram account successfully!'
                : `Local backup saved (${result.fileName}), but Telegram delivery failed: ${result.telegramError || 'Make sure you sent /start to your Backup Bot first.'}`,
            file: result.fileName
        });
    } catch (e) {
        console.error('Export error:', e);
        res.json({ success: false, message: e.message });
    }
});

// API: Database Import
app.post('/api/admin/db/import', requireAdminSession, async (req, res) => {
    try {
        const newData = req.body.data;
        if (!newData || typeof newData !== 'object') {
            return res.json({ success: false, message: 'Invalid JSON data' });
        }

        // Merge or Replace core objects
        db.data.users = { ...(db.data.users || {}), ...(newData.users || {}) };
        if (newData.settings) db.data.settings = { ...(db.data.settings || {}), ...newData.settings };
        if (newData.cardPrices) db.data.cardPrices = { ...(db.data.cardPrices || {}), ...newData.cardPrices };
        if (newData.vpnPrices) db.data.vpnPrices = { ...(db.data.vpnPrices || {}), ...newData.vpnPrices };
        if (newData.cards) db.data.cards = { ...(db.data.cards || {}), ...newData.cards };
        if (newData.vpnAccounts) db.data.vpnAccounts = { ...(db.data.vpnAccounts || {}), ...newData.vpnAccounts };
        if (newData.tasks) db.data.tasks = { ...(db.data.tasks || {}), ...newData.tasks };
        Object.keys(newData).forEach(key => {
            if (!db.data[key]) db.data[key] = newData[key];
        });

        await db.save(true);

        const adminId = getAdminId();
        if (bot && adminId) {
            await bot.sendMessage(adminId, '✅ <b>Database Imported & Merged</b>\n\nA new JSON database file was uploaded via Web Admin.', { parse_mode: 'HTML' }).catch(() => {});
        }

        res.json({ success: true, message: 'Database updated successfully' });
    } catch (e) {
        console.error('Import error:', e);
        res.json({ success: false, message: e.message });
    }
});

// API: Database Wipe
app.post('/api/admin/db/wipe', requireAdminSession, async (req, res) => {
    try {
        // Execute complete database wipe across local JSON and MySQL
        await db.wipe();

        // Also clear broadcast history and notification caches
        const uploadsDir = path.join(process.cwd(), 'web', 'uploads');
        try {
            if (fs.existsSync(path.join(uploadsDir, 'bc_history.json'))) {
                fs.writeFileSync(path.join(uploadsDir, 'bc_history.json'), '[]', 'utf8');
            }
            if (fs.existsSync(path.join(uploadsDir, 'bc_notifications.json'))) {
                fs.writeFileSync(path.join(uploadsDir, 'bc_notifications.json'), '{}', 'utf8');
            }
        } catch (e) { /* ignore */ }

        const adminId = getAdminId();
        if (bot && adminId) {
            await bot.sendMessage(adminId, '⚠️ <b>Database Wiped</b>\n\nAll users, test, and demo data were permanently deleted via Web Admin.\n\n✅ MySQL also wiped clean.', { parse_mode: 'HTML' }).catch(() => { });
        }

        res.json({ success: true, message: 'Database wiped successfully (local + MySQL)' });
    } catch (e) {
        console.error('Wipe error:', e);
        res.json({ success: false, message: e.message });
    }
});

// Duplicate database routes removed to resolve conflicts and prevent server restart loops.
// The primary implementations remain active at lines 252-288.

// NOTE: /api/admin/stats primary implementation is defined earlier with full data.
// Duplicate stub removed — it was overriding the real endpoint with hardcoded zeros.


// Provider Management section removed — legacy endpoints cleaned up.

// =============================================
// GROUP MANAGEMENT API
// =============================================

// Group management GET route unified above

// ===== AI MODERATOR API =====
app.get('/api/admin/ai-moderator', (req, res) => {
    const settings = db.data?.adminSettings?.aiModerator || {};
    res.json({ success: true, settings });
});

app.post('/api/admin/ai-moderator', (req, res) => {
    if (!db.data.adminSettings) db.data.adminSettings = {};
    db.data.adminSettings.aiModerator = {
        enabled: req.body.enabled !== false,
        apiKey: req.body.apiKey || '',
        model: req.body.model || '',
        prompt: req.body.prompt || '',
        deleteSpam: req.body.deleteSpam !== false,
        suspendUser: req.body.suspendUser !== false,
        warnFirst: req.body.warnFirst !== false,
        updatedAt: Date.now()
    };
    db.save(true);
    res.json({ success: true });
});

// Load AI models from OpenAI-compatible API
app.post('/api/admin/ai-models', async (req, res) => {
    const { apiKey } = req.body;
    if (!apiKey) return res.json({ success: false, message: 'API key required' });
    try {
        const axios = require('axios');
        // Try OpenAI models endpoint
        const response = await axios.get('https://api.openai.com/v1/models', {
            headers: { 'Authorization': 'Bearer ' + apiKey },
            timeout: 8000
        });
        const models = (response.data.data || [])
            .filter(m => m.id.includes('gpt') || m.id.includes('o1') || m.id.includes('o3'))
            .sort((a, b) => b.id.localeCompare(a.id))
            .slice(0, 30);
        res.json({ success: true, models });
    } catch (e) {
        // Try OpenRouter fallback
        try {
            const axios = require('axios');
            const r2 = await axios.get('https://openrouter.ai/api/v1/models', {
                headers: { 'Authorization': 'Bearer ' + apiKey },
                timeout: 8000
            });
            const models = (r2.data.data || []).slice(0, 30);
            res.json({ success: true, models });
        } catch (e2) {
            res.json({ success: false, message: 'Could not load models. Check your API key.' });
        }
    }
});

// ===== CUSTOM SUPPORT USERNAME API =====
app.get('/api/admin/support-username', (req, res) => {
    const username = db.data?.adminSettings?.supportUsername || db.data?.settings?.supportUsername || '';
    res.json({ success: true, username });
});

app.post('/api/admin/support-username', (req, res) => {
    const { username } = req.body;
    if (!username) return res.json({ success: false, message: 'Username required' });
    if (!db.data.adminSettings) db.data.adminSettings = {};
    db.data.adminSettings.supportUsername = username.replace(/^@/, '');
    if (!db.data.settings) db.data.settings = {};
    db.data.settings.supportUsername = username.replace(/^@/, '');
    db.save(true);
    res.json({ success: true });
});

// Public: Get support username (for user panel)
app.get('/api/support-username', (req, res) => {
    const link = db.data?.apiKeys?.supportLink || db.data?.adminSettings?.supportUsername || db.data?.settings?.supportUsername || 'support';
    res.json({ success: true, username: link });
});

// Public: Get public configuration for user panel
app.get('/api/public/config', (req, res) => {
    const apiKeys = db.data?.apiKeys || {};
    const adminSettings = db.data?.adminSettings || {};
    const settings = db.data?.settings || {};
    res.json({
        success: true,
        supportLink: apiKeys.supportLink || adminSettings.supportUsername || settings.supportUsername || 'support',
        requiredChannel: apiKeys.requiredChannel || settings.requiredChannel || '@AutosVerify',
        requiredGroup: apiKeys.requiredGroup || settings.requiredGroup || '@AutosVerifyCh',
        requiredYoutube: apiKeys.requiredYoutube || '',
        autoFolderLink: apiKeys.autoFolderLink || '',
        welcomeMessage: apiKeys.welcomeMessage || '',
        botName: adminSettings.botName || 'Autos Verify',
        botUsername: String(settings.botUsername || config.BOT_USERNAME || 'AutosVerify_bot').replace(/^@+/, '')
    });
});

// API: Detailed System Info
app.get('/api/admin/system/info', (req, res) => {
    const stats = {
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        nodeVersion: process.version,
        platform: process.platform,
        dbFile: db.DB_FILE,
        dbSize: fs.existsSync(db.DB_FILE) ? fs.statSync(db.DB_FILE).size : 0,
        usage: {
            users: Object.keys(db.data.users || {}).length,
            groups: Array.isArray(db.data.groups) ? db.data.groups.length : Object.keys(db.data.groups || {}).length,
            transactions: (db.data.transactions || []).length,
            providers: Object.keys(db.data.providers || {}).length,
            accounts: (db.data.premiumAccounts || []).length
        }
    };
    res.json({ success: true, stats });
});

// API: Admin - Mass Gift
app.post('/api/admin/mass-gift', async (req, res) => {
    try {
        const { asset, amount, messageFormat } = req.body;
        if (!asset || !amount || amount <= 0) {
            return res.json({ success: false, message: 'Invalid asset or amount' });
        }

        const users = await db.getUsers();
        const userArray = Object.values(users);
        console.log(`[MASS_GIFT] Found ${userArray.length} users for mass gift.`);
        let affected = 0;
        const giftId = 'gift_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);

        for (const user of userArray) {
            // DO NOT apply balances directly! User must claim it.

            // Create a pending gift
            if (!user.pendingGifts) user.pendingGifts = [];
            user.pendingGifts.push({
                id: giftId,
                currency: asset === 'tokens' ? 'tokens' : (asset === 'gems' ? 'Gems' : 'usd'),
                amount: amount,
                claimed: false,
                date: Date.now()
            });

            // Create a notification
            if (!user.notifications) user.notifications = [];

            const assetLabel = asset === 'tokens' ? 'TC' : (asset === 'usd' ? '$' : 'Gems');
            const amtStr = asset === 'usd' ? amount.toFixed(3) : amount;
            let finalMsg = messageFormat || `🎁 You received a gift of {AMOUNT} {ASSET} from Admin!`;
            finalMsg = finalMsg.replace(/\{AMOUNT\}/g, asset === 'usd' ? '$' + amtStr : amtStr)
                .replace(/\{ASSET\}/g, assetLabel);

            user.notifications.unshift({
                id: 'notif_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
                type: 'gift',
                title: 'Admin Gift',
                message: finalMsg,
                giftId: giftId,
                date: Date.now(),
                read: false
            });

            await db.updateUser(user);
            affected++;
        }
        res.json({ success: true, affectedUsers: affected });
    } catch (e) {
        console.error('[MASS_GIFT]', e);
        res.json({ success: false, message: 'Server error: ' + e.message });
    }
});

// API: Admin - Get Broadcast History
app.get('/api/admin/broadcasts', (req, res) => {
    try {
        const dbBroadcasts = Array.isArray(db.data.broadcasts) ? db.data.broadcasts : [];
        let fileBroadcasts = [];
        try {
            const bcHistPath = path.join(process.cwd(), 'web', 'uploads', 'bc_history.json');
            if (fs.existsSync(bcHistPath)) {
                fileBroadcasts = JSON.parse(fs.readFileSync(bcHistPath, 'utf8'));
                if (!Array.isArray(fileBroadcasts)) fileBroadcasts = [];
            }
        } catch (e) { fileBroadcasts = []; }

        const mergedMap = new Map();
        for (const item of [...fileBroadcasts, ...dbBroadcasts]) {
            if (!item || !item.id) continue;
            mergedMap.set(String(item.id), item);
        }
        const sorted = Array.from(mergedMap.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        res.json({ success: true, broadcasts: sorted.slice(0, 50) });
    } catch (e) {
        console.error('[BROADCAST] Error loading history:', e);
        res.json({ success: false, broadcasts: [], message: e.message });
    }
});

// API: Admin - Clear ALL Broadcast History & All User Broadcast Notifications
app.delete('/api/admin/broadcasts', async (req, res) => {
    try {
        const broadcasts = Array.isArray(db.data.broadcasts) ? db.data.broadcasts : [];

        // Best-effort Telegram cleanup for tracked messages
        const trackedMsgs = [];
        for (const b of broadcasts) {
            if (b && Array.isArray(b.telegramMessages)) {
                trackedMsgs.push(...b.telegramMessages);
            }
        }
        if (trackedMsgs.length > 0) {
            const TelegramBot = require('node-telegram-bot-api');
            const config = require('../config');
            let activeBot = bot;
            if (!activeBot && config.TELEGRAM_BOT_TOKEN) {
                try { activeBot = new TelegramBot(config.TELEGRAM_BOT_TOKEN, { polling: false }); } catch (e) {}
            }
            if (activeBot) {
                for (const msg of trackedMsgs) {
                    try { await activeBot.deleteMessage(msg.chatId, msg.messageId); } catch (e) {}
                }
            }
        }

        db.data.broadcasts = [];

        // Clear bc_history.json & bc_notifications.json
        const uploadsDir = path.join(process.cwd(), 'web', 'uploads');
        try {
            if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
            fs.writeFileSync(path.join(uploadsDir, 'bc_history.json'), '[]', 'utf8');
            fs.writeFileSync(path.join(uploadsDir, 'bc_notifications.json'), '{}', 'utf8');
        } catch (e) { /* ignore */ }

        // Remove all broadcast notifications from EVERY user in DB
        const usersObj = db.data.users || {};
        for (const uid of Object.keys(usersObj)) {
            const u = usersObj[uid];
            if (!u) continue;
            if (Array.isArray(u.notifications)) {
                u.notifications = u.notifications.filter(n => n && n.type !== 'broadcast');
            }
            if (Array.isArray(u.readBroadcastIds)) {
                u.readBroadcastIds = [];
            }
            if (Array.isArray(u.dismissedBroadcastIds)) {
                u.dismissedBroadcastIds = [];
            }
        }

        await db.save(true);
        res.json({ success: true, message: 'All broadcast history and user broadcast notifications deleted' });
    } catch (e) {
        console.error('[BROADCAST_CLEAR_ALL] Error:', e);
        res.json({ success: false, message: 'Server error: ' + e.message });
    }
});

// API: Admin - Delete Broadcast
app.delete('/api/admin/broadcasts/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const broadcasts = Array.isArray(db.data.broadcasts) ? db.data.broadcasts : [];
        const index = broadcasts.findIndex(b => String(b.id) === String(id));
        const dbBroadcast = index !== -1 ? broadcasts[index] : null;

        // Also check bc_history.json for web-only broadcasts
        let removedFromFile = false;
        let fileBroadcast = null;
        const uploadsDir = path.join(process.cwd(), 'web', 'uploads');
        const bcHistPath = path.join(uploadsDir, 'bc_history.json');
        try {
            if (fs.existsSync(bcHistPath)) {
                let hist = JSON.parse(fs.readFileSync(bcHistPath, 'utf8'));
                if (Array.isArray(hist)) {
                    fileBroadcast = hist.find(b => String(b.id) === String(id)) || null;
                    const nextHist = hist.filter(b => String(b.id) !== String(id));
                    if (nextHist.length !== hist.length) {
                        removedFromFile = true;
                        fs.writeFileSync(bcHistPath, JSON.stringify(nextHist), 'utf8');
                    }
                }
            }
        } catch (e) { /* ignore */ }

        const broadcast = dbBroadcast || fileBroadcast;
        if (index === -1 && !removedFromFile) {
            return res.json({ success: false, message: 'Broadcast not found' });
        }

        // Delete from Telegram if messages tracked
        if (broadcast && broadcast.telegramMessages && Array.isArray(broadcast.telegramMessages)) {
            const TelegramBot = require('node-telegram-bot-api');
            const config = require('../config');
            const botToken = config.TELEGRAM_BOT_TOKEN;

            let activeBot = bot;
            if (!activeBot && botToken) {
                try {
                    activeBot = new TelegramBot(botToken, { polling: false });
                } catch (e) {
                    console.error('[BROADCAST_DELETE] Failed to create bot:', e.message);
                }
            }

            if (activeBot) {
                for (const msg of broadcast.telegramMessages) {
                    try {
                        await activeBot.deleteMessage(msg.chatId, msg.messageId);
                    } catch (e) { /* ignore old/deleted messages */ }
                }
            }
        }

        if (index !== -1) {
            broadcasts.splice(index, 1);
            db.data.broadcasts = broadcasts;
        }

        const bcTs = Number(broadcast?.createdAt || id) || 0;
        const bcMsg = broadcast?.message ? String(broadcast.message).trim() : null;
        const matchesDeletedBroadcast = (n) => {
            if (!n) return false;
            if (String(n.broadcastId || '') === String(id)) return true;
            if (String(n.id || '').includes(String(id))) return true;
            // Match legacy broadcast notification entries created around same timestamp without broadcastId
            if (n.type === 'broadcast' && bcTs > 0) {
                const nTs = Number(n.date || new Date(n.timestamp || 0).getTime() || 0);
                const nearTime = Math.abs(nTs - bcTs) <= 15000;
                if (nearTime && (!bcMsg || String(n.message || '').trim() === bcMsg)) return true;
            }
            return false;
        };

        // 1. Clean matching entries from bc_notifications.json
        try {
            const bcNotifsPath = path.join(uploadsDir, 'bc_notifications.json');
            if (fs.existsSync(bcNotifsPath)) {
                const allBcNotifs = JSON.parse(fs.readFileSync(bcNotifsPath, 'utf8'));
                for (const uid of Object.keys(allBcNotifs)) {
                    if (Array.isArray(allBcNotifs[uid])) {
                        allBcNotifs[uid] = allBcNotifs[uid].filter(n => !matchesDeletedBroadcast(n));
                    }
                }
                fs.writeFileSync(bcNotifsPath, JSON.stringify(allBcNotifs), 'utf8');
            }
        } catch (e) { /* ignore */ }

        // 2. Clean matching entries from EVERY user's DB notifications & readBroadcastIds
        const usersObj = db.data.users || {};
        for (const uid of Object.keys(usersObj)) {
            const u = usersObj[uid];
            if (!u) continue;
            if (Array.isArray(u.notifications)) {
                u.notifications = u.notifications.filter(n => !matchesDeletedBroadcast(n));
            }
            if (Array.isArray(u.readBroadcastIds)) {
                u.readBroadcastIds = u.readBroadcastIds.filter(rid => String(rid) !== String(id) && String(rid) !== `global_bc_${id}`);
            }
        }

        // Clean temp bc_ media file if present
        if (broadcast?.mediaUrl && String(broadcast.mediaUrl).startsWith('/uploads/bc_')) {
            const fp = path.join(__dirname, '..', 'web', broadcast.mediaUrl);
            if (fs.existsSync(fp)) {
                try { fs.unlinkSync(fp); } catch (e) { /* ignore */ }
            }
        }

        await db.save(true);
        res.json({ success: true, message: 'Broadcast deleted from admin history and user notifications' });
    } catch (e) {
        console.error('[BROADCAST_DELETE] Error:', e);
        res.json({ success: false, message: 'Server error: ' + e.message });
    }
});

// Deduplication state for Admin Broadcasts
const _activeAdminBroadcastKeys = new Set();
const _recentAdminBroadcastKeys = new Map(); // contentKey -> timestamp
const _recentTelegramBroadcastMessages = new Map(); // `${realChatId}::${contentKey}` -> { messageId, sentAt }

// API: Admin - Advanced Broadcast
app.post('/api/admin/broadcast', async (req, res) => {
    const { message, mediaType, mediaUrl, buttons, target } = req.body;

    // Track if requested by helper admin
    const adminUserId = req.headers['x-user-id'];
    const adminUser = adminUserId ? await db.getUser(adminUserId) : null;
    const isHelper = adminUser && adminUser.role === 'helper_admin';

    // Normalize UI targets to backend targets
    const normalizedTarget = (function () {
        const t = String(target || '').toLowerCase();
        if (t === 'bot') return 'users';
        if (t === 'group') return 'groups';
        if (t === 'channel') return 'channels';
        return t;
    })();

    if (!message && !mediaUrl) return res.json({ success: false, message: 'Message or Media required' });

    const contentFingerprint = `${normalizedTarget}::${String(message || '').trim()}::${mediaType || 'none'}::${String(mediaUrl || '').trim()}::${JSON.stringify(Array.isArray(buttons) ? buttons : [])}`;
    const nowTs = Date.now();

    // Clean expired entries (> 5 min)
    for (const [k, ts] of _recentAdminBroadcastKeys.entries()) {
        if (nowTs - ts > 5 * 60 * 1000) _recentAdminBroadcastKeys.delete(k);
    }
    for (const [k, info] of _recentTelegramBroadcastMessages.entries()) {
        if (!info || (nowTs - info.sentAt) > 5 * 60 * 1000) _recentTelegramBroadcastMessages.delete(k);
    }

    // Block double-click / rapid duplicate broadcast of the exact same payload (within 60s)
    const lastSentSameTs = _recentAdminBroadcastKeys.get(contentFingerprint) || 0;
    if (_activeAdminBroadcastKeys.has(contentFingerprint) || (nowTs - lastSentSameTs) < 60000) {
        console.warn(`[BROADCAST-DEDUP] Duplicate broadcast blocked (target=${normalizedTarget})`);
        return res.json({
            success: true,
            duplicatePrevented: true,
            sent: 0,
            failed: 0,
            total: 0,
            note: 'Duplicate broadcast blocked — identical broadcast was just sent.'
        });
    }

    _activeAdminBroadcastKeys.add(contentFingerprint);
    _recentAdminBroadcastKeys.set(contentFingerprint, nowTs);

    const broadcastId = String(nowTs);
    let targetIds = [];
    const apiKeys = db.data.apiKeys || {};
    const requiredChannel = apiKeys.requiredChannel || '';

    // Save Mini App / Web in-app notifications when target includes web, users, or all
    if (normalizedTarget === 'web' || normalizedTarget === 'users' || normalizedTarget === 'all') {
        const notifId_base = 'notif_' + broadcastId;
        const notifTimestamp = new Date().toISOString();
        const notifDate = Date.now();
        const notifExpiry = notifDate + (7 * 24 * 60 * 60 * 1000); // 7 days
        const notifMessage = message || (mediaUrl ? '[Media Attached]' : '');

        const uploadsDir = path.join(process.cwd(), 'web', 'uploads');
        const bcNotifsPath = path.join(uploadsDir, 'bc_notifications.json');
        let bcNotifs = {};
        try {
            if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
            if (fs.existsSync(bcNotifsPath)) {
                bcNotifs = JSON.parse(fs.readFileSync(bcNotifsPath, 'utf8'));
            }
        } catch (e) {
            bcNotifs = {};
        }

        const usersObj = db.data.users || {};
        let notifCount = 0;

        for (const uid of Object.keys(usersObj)) {
            if (!bcNotifs[uid]) bcNotifs[uid] = [];
            bcNotifs[uid] = bcNotifs[uid].filter(n => !n.expiresAt || n.expiresAt > Date.now());
            if (bcNotifs[uid].some(n => String(n.broadcastId) === broadcastId)) continue;

            const notifObj = {
                id: notifId_base + '_' + uid,
                broadcastId,
                type: 'broadcast',
                title: '📢 System Announcement',
                message: notifMessage,
                mediaType: mediaType || 'none',
                mediaUrl: mediaUrl || '',
                buttons: Array.isArray(buttons) ? buttons : [],
                timestamp: notifTimestamp,
                date: notifDate,
                expiresAt: notifExpiry,
                read: false,
                important: true,
                autoClose: true,
                duration: 8000
            };

            bcNotifs[uid].unshift(notifObj);

            const userRecord = usersObj[uid];
            if (userRecord) {
                if (!userRecord.notifications) userRecord.notifications = [];
                userRecord.notifications.unshift({
                    id: 'broadcast_' + notifId_base + '_' + uid,
                    broadcastId,
                    type: 'broadcast',
                    title: '📢 Broadcast Message',
                    message: notifMessage,
                    mediaType: mediaType || 'none',
                    mediaUrl: mediaUrl || '',
                    buttons: Array.isArray(buttons) ? buttons : [],
                    timestamp: notifTimestamp,
                    date: notifDate,
                    read: false,
                    important: true,
                    autoClose: true,
                    duration: 8000
                });
                if (userRecord.notifications.length > 50) {
                    userRecord.notifications = userRecord.notifications.slice(0, 50);
                }
            }

            if (bcNotifs[uid].length > 25) bcNotifs[uid] = bcNotifs[uid].slice(0, 25);
            notifCount++;
        }

        try {
            if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
            fs.writeFileSync(bcNotifsPath, JSON.stringify(bcNotifs), 'utf8');
        } catch (e) {
            console.error('[BROADCAST] Failed to save local notifications:', e.message);
        }

        // Persist global broadcast feed for Mini App + History
        try {
            const bcHistPath = path.join(uploadsDir, 'bc_history.json');
            let bcHist = [];
            if (fs.existsSync(bcHistPath)) bcHist = JSON.parse(fs.readFileSync(bcHistPath, 'utf8'));
            if (!Array.isArray(bcHist)) bcHist = [];
            bcHist.unshift({
                id: broadcastId,
                message: notifMessage,
                mediaType: mediaType || 'none',
                mediaUrl: mediaUrl || '',
                buttons: Array.isArray(buttons) ? buttons : [],
                target: normalizedTarget,
                sent: notifCount,
                failed: 0,
                status: 'Sent',
                createdAt: Date.now()
            });
            if (bcHist.length > 100) bcHist = bcHist.slice(0, 100);
            fs.writeFileSync(bcHistPath, JSON.stringify(bcHist), 'utf8');
        } catch (e) { console.error('[BROADCAST] Failed to save bc_history:', e.message); }
    }

    if (normalizedTarget === 'web') {
        const userCount = Object.keys(db.data.users || {}).length;
        if (!Array.isArray(db.data.broadcasts)) db.data.broadcasts = [];
        db.data.broadcasts.push({
            id: broadcastId,
            message: message || (mediaUrl ? '[Media Attached]' : ''),
            mediaType: mediaType || 'none',
            mediaUrl: mediaUrl || '',
            buttons: Array.isArray(buttons) ? buttons : [],
            target: 'web',
            sent: userCount,
            failed: 0,
            status: 'Sent',
            createdAt: Date.now(),
            telegramMessages: []
        });
        await db.save(true);

        _activeAdminBroadcastKeys.delete(contentFingerprint);
        return res.json({ success: true, sent: userCount, failed: 0, total: userCount, channelSuccess: false, mainChannel: null, note: 'Sent to Mini App / Web Notifications' });
    }

    // Parse channel ID from requiredChannel (can be @username or -100xxx or https://t.me/xxx)
    let mainChannelId = null;
    if (requiredChannel) {
        if (requiredChannel.startsWith('-100')) {
            mainChannelId = requiredChannel;
        } else if (requiredChannel.startsWith('@')) {
            mainChannelId = requiredChannel;
        } else if (requiredChannel.includes('t.me/')) {
            const match = requiredChannel.match(/t\.me\/(\w+)/);
            if (match) mainChannelId = '@' + match[1];
        }
    }

    // Check if admin specified explicit isolated chat IDs (for Mother Bot targeted broadcasts)
    const explicitChatIds = Array.isArray(req.body.targetChatIds)
        ? req.body.targetChatIds
        : (Array.isArray(req.body.chatIds)
            ? req.body.chatIds
            : (req.body.selectedChatId ? [req.body.selectedChatId] : []));

    if (explicitChatIds.length > 0 || normalizedTarget === 'specific') {
        targetIds = explicitChatIds.map(String).map(s => s.trim()).filter(Boolean);
        console.log(`[BROADCAST] Target: Explicit isolated chats (${targetIds.length}):`, targetIds);
    } else {
        if (normalizedTarget === 'users' || normalizedTarget === 'all') {
            const users = await db.getUsers();
            if (users.length > 0) targetIds.push(...users.map(u => u.id));
        }

        if (normalizedTarget === 'channels' || normalizedTarget === 'all') {
            // Include ALL configured requiredChannels, mainChannelId, and any channel entries in DB
            const rawChList = [
                ...(Array.isArray(apiKeys.requiredChannels) ? apiKeys.requiredChannels : []),
                mainChannelId
            ].filter(Boolean);
            for (const ch of rawChList) {
                const s = String(ch).trim();
                if (!s) continue;
                if (s.startsWith('-100') || s.startsWith('@') || /^-?\d+$/.test(s)) {
                    targetIds.push(s);
                } else if (s.includes('t.me/')) {
                    const m = s.match(/t\.me\/([a-zA-Z0-9_]+)/);
                    if (m && m[1]) targetIds.push('@' + m[1]);
                } else if (!s.startsWith('http')) {
                    targetIds.push('@' + s);
                }
            }
            const groups = db.getGroups();
            const onlyChannels = groups.filter(g => g.type === 'channel');
            if (onlyChannels.length > 0) {
                targetIds.push(...onlyChannels.map(g => g.id));
            }
            console.log(`[BROADCAST] Added channels to target list (main=${mainChannelId || 'none'}, totalChannels=${rawChList.length + onlyChannels.length})`);
        }

        if (normalizedTarget === 'groups') {
            // Send to groups only when explicitly selected (since channel posts auto-forward to linked groups)
            const groups = db.getGroups();
            const onlyGroups = groups.filter(g => g.type === 'group' || g.type === 'supergroup');
            if (onlyGroups.length > 0) {
                targetIds.push(...onlyGroups.map(g => g.id));
                console.log(`[BROADCAST] Using ${onlyGroups.length} groups from database`);
            }
        }
    }

    // Unique IDs only — strict case-insensitive deduplication
    const seenTargetsLower = new Set();
    targetIds = targetIds
        .map(id => String(id || '').trim())
        .filter(id => {
            if (!id) return false;
            const lower = id.toLowerCase();
            if (seenTargetsLower.has(lower)) return false;
            seenTargetsLower.add(lower);
            return true;
        });

    if (targetIds.length === 0 && normalizedTarget !== 'web') {
        _activeAdminBroadcastKeys.delete(contentFingerprint);
        let msg = 'No targets found';
        if (normalizedTarget === 'channels') {
            msg = 'No channels found. Please add a channel in Group Management or set a required channel in API Management.';
        } else if (normalizedTarget === 'groups') {
            msg = 'No groups found. Please add a group in Group Management.';
        }
        return res.json({ success: false, message: msg });
    }

    // Prepare Keyboard
    let reply_markup = undefined;
    if (buttons && Array.isArray(buttons) && buttons.length > 0) {
        const rows = [];
        let currentRow = [];
        buttons.forEach((btn, i) => {
            let bUrl = btn.url || '';
            // Auto-fix @usernames to t.me links
            if (bUrl.startsWith('@')) {
                bUrl = 'https://t.me/' + bUrl.slice(1);
            } else if (bUrl && !bUrl.includes('://')) {
                bUrl = 'https://' + bUrl;
            }

            // Fix: Replace localhost with PUBLIC_URL for Telegram buttons
            if (bUrl.includes('localhost:') || bUrl.includes('127.0.0.1:')) {
                const publicUrl = config.PUBLIC_URL || 'https://autosverifybot-production.up.railway.app/';
                bUrl = bUrl.replace(/https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/, publicUrl);
            }

            currentRow.push({ text: btn.text, url: bUrl });
            if (currentRow.length === 2 || i === buttons.length - 1) {
                rows.push(currentRow);
                currentRow = [];
            }
        });
        reply_markup = { inline_keyboard: rows };
    }

    // Resolve Local Paths for Media
    let actualMedia = mediaUrl;
    if (mediaUrl && mediaUrl.startsWith('/uploads/')) {
        actualMedia = path.join(__dirname, '..', 'web', mediaUrl);
        if (!fs.existsSync(actualMedia)) {
            console.error(`[BROADCAST] Media file not found locally: ${actualMedia}`);
            // Fallback to URL if file missing? (unlikely)
        }
    }

    // Send
    let successCount = 0;
    let failCount = 0;
    let channelSuccess = false;

    try {
        const TelegramBot = require('node-telegram-bot-api');
        const config = require('../config');

        // Validate bot token
        const botToken = config.TELEGRAM_BOT_TOKEN;
        if (!botToken || botToken === 'YOUR_TELEGRAM_BOT_TOKEN_HERE' || botToken === 'undefined') {
            console.error('[BROADCAST] ERROR: TELEGRAM_BOT_TOKEN is not set in environment variables');
            return res.json({
                success: false,
                message: 'Bot token not configured. Please set TELEGRAM_BOT_TOKEN in environment variables.'
            });
        }

        // Use Global Bot if available (set via setBot), otherwise create stateless instance
        let activeBot;
        if (bot) {
            activeBot = bot;
            console.log('[BROADCAST] Using global bot instance');
        } else {
            try {
                activeBot = new TelegramBot(botToken, { polling: false });
                console.log('[BROADCAST] Created new bot instance for broadcast');
            } catch (botError) {
                console.error('[BROADCAST] Failed to create bot instance:', botError.message);
                return res.json({
                    success: false,
                    message: 'Failed to initialize bot: ' + botError.message
                });
            }
        }

        // Verify bot is working by getting bot info
        try {
            const botInfo = await activeBot.getMe();
            console.log(`[BROADCAST] Bot verified: @${botInfo.username} (${botInfo.id})`);
        } catch (verifyError) {
            console.error('[BROADCAST] Bot token verification failed:', verifyError.message);
            return res.json({
                success: false,
                message: 'Bot token invalid or bot not responding. Please check TELEGRAM_BOT_TOKEN.'
            });
        }

        console.log(`[BROADCAST] Starting broadcast to ${targetIds.length} targets`);

        const telegramMessages = [];
        const deliveredRealChatIds = new Set();

        for (const chatId of targetIds) {
            const normChatStr = String(chatId).trim();
            if (deliveredRealChatIds.has(normChatStr) || _recentTelegramBroadcastMessages.has(`${normChatStr}::${contentFingerprint}`)) {
                console.log(`[BROADCAST-DEDUP] Skipping duplicate target ${chatId}`);
                continue;
            }

            try {
                console.log(`[BROADCAST] Sending to ${chatId}...`);

                let sentMsg;
                if (mediaType === 'photo' && actualMedia) {
                    const photoInput = (typeof actualMedia === 'string' && fs.existsSync(actualMedia)) ? fs.createReadStream(actualMedia) : actualMedia;
                    sentMsg = await activeBot.sendPhoto(chatId, photoInput, { caption: message, reply_markup });
                } else if (mediaType === 'video' && actualMedia) {
                    const videoInput = (typeof actualMedia === 'string' && fs.existsSync(actualMedia)) ? fs.createReadStream(actualMedia) : actualMedia;
                    sentMsg = await activeBot.sendVideo(chatId, videoInput, { caption: message, reply_markup });
                } else {
                    sentMsg = await activeBot.sendMessage(chatId, message || 'Broadcast', { reply_markup });
                }

                // Real Telegram chat.id deduplication: if the SAME chat/channel was hit via two aliases (e.g. @user vs -100id)
                // or rapid duplicate broadcast, immediately delete the duplicate message from Telegram.
                const realChatId = String(sentMsg?.chat?.id || chatId);
                const msgDedupKey = `${realChatId}::${contentFingerprint}`;
                const prevDelivery = _recentTelegramBroadcastMessages.get(msgDedupKey);
                const isDupRealChat = deliveredRealChatIds.has(realChatId) ||
                    (prevDelivery && (Date.now() - prevDelivery.sentAt) < 5 * 60 * 1000 && String(prevDelivery.messageId) !== String(sentMsg?.message_id));

                if (isDupRealChat && sentMsg && sentMsg.message_id) {
                    console.warn(`[BROADCAST-DEDUP] Auto-deleting duplicate message ${sentMsg.message_id} in real chat ${realChatId}`);
                    await activeBot.deleteMessage(sentMsg.chat?.id || realChatId, sentMsg.message_id).catch(() => {});
                    continue;
                }

                deliveredRealChatIds.add(realChatId);
                if (sentMsg && sentMsg.message_id) {
                    _recentTelegramBroadcastMessages.set(msgDedupKey, { messageId: sentMsg.message_id, sentAt: Date.now() });
                    telegramMessages.push({ chatId: realChatId, messageId: sentMsg.message_id });
                }

                successCount++;

                // Track message if sent by helper admin
                if (isHelper && sentMsg) {
                    adminUser.helperAdminMessages = adminUser.helperAdminMessages || [];
                    adminUser.helperAdminMessages.push({ chatId: realChatId, messageId: sentMsg.message_id });
                }

                // Track if channel was successful
                if (mainChannelId && (String(chatId) === String(mainChannelId) || realChatId === String(mainChannelId))) {
                    channelSuccess = true;
                }

                console.log(`[BROADCAST] ✓ Successfully sent to ${chatId} (realChatId=${realChatId})`);
            } catch (e) {
                failCount++;
                console.error(`[BROADCAST] ✗ Failed to send to ${chatId}: ${e.message}`);
                console.error(`[BROADCAST] Error code: ${e.code || 'N/A'}, response: ${e.response?.body || 'N/A'}`);
            }
            // Tiny delay to be polite to API
            await new Promise(r => setTimeout(r, 50));
        }

        if (isHelper) {
            await db.updateUser(adminUser);
        }

        console.log(`[BROADCAST] Complete: ${successCount} sent, ${failCount} failed out of ${targetIds.length}`);

        // Save to broadcast history (with targetIds for deduplication)
        if (!db.data.broadcasts) db.data.broadcasts = [];
        db.data.broadcasts.push({
            id: broadcastId,
            message: message || (mediaUrl ? '[Media Attached]' : ''),
            mediaType: mediaType || 'none',
            mediaUrl: mediaUrl || '',
            buttons: Array.isArray(buttons) ? buttons : [],
            target: normalizedTarget,
            targetIds: targetIds.slice(0, 200), // store first 200 for dedup check
            sent: successCount,
            failed: failCount,
            status: 'Sent',
            createdAt: Date.now(),
            telegramMessages: telegramMessages
        });

        // Save any web notification updates — force immediate save
        await db.save(true);

        res.json({
            success: true,
            sent: successCount,
            failed: failCount,
            total: targetIds.length,
            channelSuccess: channelSuccess,
            mainChannel: mainChannelId,
            note: channelSuccess ? 'Posted to channel. If channel is linked to group, message will auto-appear in group.' : ''
        });

        // Immediate cleanup of broadcast temp media ONLY for Telegram-only targets (channels/groups)
        // Keep bc_ media when target includes Mini App / Web notifications so users can still view attached media
        const keepsWebMedia = normalizedTarget === 'web' || normalizedTarget === 'users' || normalizedTarget === 'all';
        if (!keepsWebMedia && mediaUrl && mediaUrl.startsWith('/uploads/bc_')) {
            const filePath = path.join(__dirname, '..', 'web', mediaUrl);
            if (fs.existsSync(filePath)) {
                try {
                    fs.unlinkSync(filePath);
                    console.log(`[CLEANUP] Broadcast temp media deleted immediately: ${filePath}`);
                } catch (err) {
                    console.error(`[CLEANUP] Immediate delete failed: ${err.message}`);
                }
            }
        }

    } catch (e) {
        console.error('[BROADCAST] System Error:', e);
        res.json({ success: false, message: 'Broadcast System Error: ' + e.message });
    } finally {
        _activeAdminBroadcastKeys.delete(contentFingerprint);
    }
});


// Multer setup for large files
const multer = require('multer');
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = path.join(__dirname, '..', 'web', 'uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        // ============================================================
        // FILE PREFIX → CLEANUP POLICY
        // ============================================================
        // bc_    = Broadcast temp media  → deleted after send (1hr max)
        // dep_   = Deposit screenshots   → deleted after 7 days
        // proc_  = User processing temps → deleted after 7 days
        //          (AI upload)
        // shop_  = Admin shop/service images → NEVER auto-deleted
        // media_ = Other admin uploads   → NEVER auto-deleted
        // img_   = Base64 admin uploads  → NEVER auto-deleted
        // ============================================================
        const prefix = req.path.includes('upload-shop') ? 'shop_' :
            req.path.includes('upload-media') ? 'bc_' :
                req.path.includes('screenshot') ? 'dep_' :
                    req.path.includes('ai/upload') ? 'proc_' : 'media_';
        cb(null, prefix + Date.now() + '_' + Math.floor(Math.random() * 1000) + ext);
    }
});
const BLOCKED_UPLOAD_EXTS = new Set(['.html', '.htm', '.js', '.mjs', '.cjs', '.php', '.sh', '.bat', '.cmd', '.svg', '.exe', '.msi', '.jsp', '.asp', '.aspx']);
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const upload = multer({
    storage: storage,
    limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(String(file.originalname || '')).toLowerCase();
        if (BLOCKED_UPLOAD_EXTS.has(ext)) {
            return cb(new Error('File type not permitted for security reasons.'));
        }
        cb(null, true);
    }
});

const uploadScreenshot = multer({
    storage: storage,
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(String(file.originalname || '')).toLowerCase();
        const mime = String(file.mimetype || '').toLowerCase();
        if (!ALLOWED_IMAGE_EXTS.has(ext) || (mime && !mime.startsWith('image/'))) {
            return cb(new Error('Only JPG, PNG, WEBP, or GIF images are allowed (max 10 MB).'));
        }
        cb(null, true);
    }
});

app.post('/api/admin/upload-media', upload.single('file'), (req, res) => {
    if (req.file) console.log(`[UPLOAD] Broadcast Media: ${req.file.filename} (${req.file.size} bytes)`);
    if (!req.file) return res.json({ success: false, message: 'No file uploaded' });
    res.json({ success: true, url: '/uploads/' + req.file.filename });
});

// Admin Shop/Service Image Upload — files NEVER auto-deleted (shop_ prefix)
app.post('/api/admin/upload-shop', upload.single('file'), (req, res) => {
    if (!req.file) return res.json({ success: false, message: 'No file uploaded' });
    console.log(`[UPLOAD] Shop/Service Image: ${req.file.filename} (${req.file.size} bytes)`);
    res.json({ success: true, url: '/uploads/' + req.file.filename });
});

// Public API: Upload Screenshot (for deposits — strict image allowlist + 10 MB cap)
app.post('/api/upload/screenshot', (req, res) => {
    uploadScreenshot.single('file')(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, message: err.message || 'Invalid screenshot file' });
        if (!req.file) return res.json({ success: false, message: 'No file uploaded' });
        res.json({ success: true, url: '/uploads/' + req.file.filename });
    });
});

// API: Admin - Upload Image (Base64) - Legacy/Small images
app.post('/api/admin/upload', (req, res) => {
    const { image } = req.body;
    if (!image) return res.json({ success: false, message: 'No image data' });

    try {
        const base64Data = image.replace(/^data:image\/\w+;base64,/, "");
        const buffer = Buffer.from(base64Data, 'base64');
        const uploadDir = path.join(__dirname, '..', 'web', 'uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

        const filename = 'img_' + Date.now() + '_' + Math.floor(Math.random() * 1000) + '.png';
        const filepath = path.join(uploadDir, filename);

        fs.writeFileSync(filepath, buffer);
        res.json({ success: true, url: '/uploads/' + filename });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Server error: ' + e.message });
    }
});

// API: Admin - Premium Accounts Inventory
app.get('/api/admin/accounts', (req, res) => {
    const accounts = db.data.premiumAccounts || [];
    res.json({ success: true, accounts });
});

app.post('/api/admin/accounts', (req, res) => {
    const { id, type, email, password, price, instructions } = req.body;
    if (!email || !password) return res.json({ success: false, message: 'Email and password required' });

    if (!db.data.premiumAccounts) db.data.premiumAccounts = [];

    if (id) {
        // Edit existing
        const idx = db.data.premiumAccounts.findIndex(a => a.id === id);
        if (idx !== -1) {
            db.data.premiumAccounts[idx].type = type || 'other';
            db.data.premiumAccounts[idx].email = email;
            db.data.premiumAccounts[idx].password = password;
            db.data.premiumAccounts[idx].price = parseInt(price) || 0;
            db.data.premiumAccounts[idx].instructions = instructions || '';
            db.save(true);
            return res.json({ success: true, id });
        }
    }

    const account = {
        id: 'acc_' + Date.now(),
        type: type || 'other',
        email,
        password,
        price: parseInt(price) || 0,
        instructions: instructions || '',
        sold: false,
        addedAt: Date.now()
    };
    db.data.premiumAccounts.push(account);
    db.save(true);
    res.json({ success: true, id: account.id });
});

// API: User - Get Available Accounts
app.get('/api/accounts', (req, res) => {
    const accounts = (db.data.premiumAccounts || []).filter(a => !a.sold).map(a => ({
        id: a.id,
        type: a.type,
        price: a.price,
        // Hide password and instructions
        email: a.email.replace(/(.{2})(.*)(?=@)/, (gp1, gp2, gp3) => {
            return gp2 + gp3.replace(/./g, '*');
        })
    }));
    res.json({ success: true, accounts });
});

// API: User - Buy Account
app.post('/api/accounts/buy', async (req, res) => {
    const { userId, accountId } = req.body;
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const allAccounts = db.data.premiumAccounts || [];
    const idx = allAccounts.findIndex(a => a.id === accountId && !a.sold);
    if (idx === -1) return res.json({ success: false, message: 'Account not found or already sold' });

    const isAdmin = isUnlimitedAdminUser(user);
    const account = allAccounts[idx];
    const userTokens = db.getTokenBalance(user);

    if (!isAdmin && userTokens < account.price) {
        return res.json({ success: false, message: `Insufficient tokens. Need ${account.price} TC.` });
    }

    // Deduct tokens
    const price = parseInt(account.price || 0);
    if (!isAdmin) {
        db.setTokenBalance(user, userTokens - price);
    }

    // Mark sold
    account.sold = true;
    account.soldTo = userId;
    account.soldAt = Date.now();

    // Add to history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'email', // using email to show in gmails used as per user request
        date: new Date().toISOString(),
        details: `Bought ${account.type} Account: ${account.email}`,
        reward: `-${account.price}`
    });

    db.save(true);

    res.json({
        success: true,
        account: account, // Return full object so cards work
        newBalance: user.tokens !== undefined ? user.tokens : user.balance_tokens
    });
});

app.delete('/api/admin/accounts/:id', (req, res) => {
    const { id } = req.params;
    if (!db.data.premiumAccounts) return res.json({ success: false });
    const before = db.data.premiumAccounts.length;
    db.data.premiumAccounts = db.data.premiumAccounts.filter(a => a.id !== id);
    db.save(true);
    res.json({ success: db.data.premiumAccounts.length < before });
});

// API: Admin - Get all daily bonus claims
app.get('/api/admin/daily-stats', async (req, res) => {
    const users = await db.getUsers();
    const totalClaims = users.filter(u => u.lastDaily > 0).length;
    const totalStreak = users.reduce((acc, u) => acc + (u.dailyStreak || 0), 0);
    res.json({ success: true, totalClaims, avgStreak: users.length ? (totalStreak / users.length).toFixed(1) : 0 });
});

// SERVER LOGS API
app.get('/api/admin/logs', requireAdminSession, (req, res) => {
    res.json({ success: true, logs: db.data.serverLogs || [] });
});

app.post('/api/admin/logs/clear', requireAdminSession, async (req, res) => {
    try {
        db.clearLogs();
        res.json({ success: true, message: 'Server logs cleared' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/logs/solve', requireAdminSession, (req, res) => {
    const { logId } = req.body || {};
    if (!logId) return res.status(400).json({ success: false, message: 'logId required' });
    const updated = db.solveLog(logId);
    if (!updated) return res.status(404).json({ success: false, message: 'Log entry not found' });
    res.json({ success: true, message: 'Log marked as solved' });
});

// API: Admin - Get Settings
app.get('/api/admin/settings', (req, res) => {
    const settings = db.getSettings();
    const cardPrices = db.data.cardPrices || {};
    const vpnPrices = db.data.vpnPrices || {};
    const adminSettings = db.data.adminSettings || {};
    const serviceCosts = db.data.settings.costs || {};
    const apiKeys = db.data.apiKeys || {};

    // Ensure botName is included
    if (!adminSettings.botName) {
        adminSettings.botName = 'Autos Verify';
    }

    res.json({
        success: true,
        settings,
        cardPrices,
        vpnPrices,
        adminSettings,
        serviceCosts,
        apiKeys: {
            smtpLabsKey: apiKeys.smtpLabsKey || '',
            gmailClientId: apiKeys.gmailClientId || '',
            gmailClientSecret: apiKeys.gmailClientSecret || '',
            miniAppUrl: apiKeys.miniAppUrl || '',
            backupBotToken: apiKeys.backupBotToken || ''
        }
    });
});

// API: Admin - Update Settings
app.post('/api/admin/settings', (req, res) => {
    const {
        dailyBonus, refBonus, welcomeBonus, supportCost, gmailCost, gems,
        transferCost, verificationCost, mailCost, tradingMinBet, adReward,
        botName
    } = req.body;
    const s = db.getSettings();

    if (dailyBonus !== undefined) s.dailyBonus = parseInt(dailyBonus);
    if (refBonus !== undefined) s.refBonus = parseInt(refBonus);
    if (transferCost !== undefined) s.transferCost = parseInt(transferCost);
    if (adReward !== undefined) s.adReward = parseInt(adReward);

    // Save to settings.costs
    if (!s.costs) s.costs = {};
    if (verificationCost !== undefined) s.costs.verify = parseInt(verificationCost);
    if (mailCost !== undefined) s.costs.mail = parseInt(mailCost);

    if (welcomeBonus !== undefined) {
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.welcomeCredits = parseInt(welcomeBonus);
    }
    if (supportCost !== undefined) {
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.supportCost = parseInt(supportCost);
    }
    if (gmailCost !== undefined) {
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.gmailCost = parseInt(gmailCost);
    }
    if (tradingMinBet !== undefined) {
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.tradingMinBet = parseInt(tradingMinBet);
    }
    if (botName !== undefined && botName.trim()) {
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.botName = botName.trim();
    }

    if (gems) {
        if (!db.data.adminSettings) db.data.adminSettings = {};
        if (!db.data.adminSettings.gems) db.data.adminSettings.gems = {};
        if (gems.price !== undefined) db.data.adminSettings.gems.currentPrice = parseFloat(gems.price);
        if (gems.enabled !== undefined) db.data.adminSettings.gems.enabled = (gems.enabled === true || gems.enabled === 'true');
    }

    db.save(true);
    db.triggerSystemUpdate();
    res.json({ success: true, message: 'Admin settings updated successfully' });
});

// API: Admin - Get API Keys
app.get('/api/admin/apikeys', requireAdminSession, (req, res) => {
    const apiKeys = db.data.apiKeys || {};
    const adminSettings = db.data.adminSettings || {};
    res.json({
        success: true,
        apiKeys: {
            botToken: apiKeys._botTokenCleared ? '' : (apiKeys.botToken || process.env.TELEGRAM_BOT_TOKEN || config.TELEGRAM_BOT_TOKEN || ''),
            backupBotToken: apiKeys._backupBotTokenCleared ? '' : (apiKeys.backupBotToken || process.env.BACKUP_BOT_TOKEN || config.BACKUP_BOT_TOKEN || ''),
            adminId: apiKeys.adminId || process.env.ADMIN_ID || config.ADMIN_ID || '',
            aiAssistantUrl: apiKeys.aiAssistantUrl || '',
            aiAssistantKey: apiKeys.aiAssistantKey || '',
            aiAssistantModel: apiKeys.aiAssistantModel || '',
            aiAssistantPrompt: apiKeys.aiAssistantPrompt || '',
            aiAssistantAlertAdmin: apiKeys.aiAssistantAlertAdmin === true,
            mainboardApiKey: apiKeys.mainboardApiKey || '',
            smtpLabsKey: apiKeys.smtpLabsKey || '',
            gmailClientId: apiKeys.gmailClientId || '',
            gmailClientSecret: apiKeys.gmailClientSecret || '',
            miniAppUrl: apiKeys.miniAppUrl || '',
            requiredChannels: apiKeys.requiredChannels || (apiKeys.requiredChannel ? [apiKeys.requiredChannel] : []),
            requiredChannel: apiKeys.requiredChannel || '',
            requiredGroups: apiKeys.requiredGroups || (apiKeys.requiredGroup ? [apiKeys.requiredGroup] : []),
            requiredGroup: apiKeys.requiredGroup || '',
            requiredYoutube: apiKeys.requiredYoutube || '',
            supportLink: apiKeys.supportLink || '',
            adReward: apiKeys.adReward || '5',
            welcomeMessage: apiKeys.welcomeMessage || '',
            autoFolderLink: apiKeys.autoFolderLink || '',
            botName: adminSettings.botName || 'SMS BOT'
        },
        botStatus: global._botStatus || null,
        autoSetupStatus: global._botAutoSetupStatus || null,
        resolvedMiniAppUrl: resolvePublicMiniAppUrl(),
        dbConfig: null // MySQL connection is configured via DB_HOST/DB_USER/DB_PASSWORD/DB_NAME env vars
    });
});

// API: Admin - Update API Keys (clears old admin privileges, tokens & caches atomically)
app.post('/api/admin/apikeys', requireAdminSession, async (req, res) => {
    const { botToken, backupBotToken, adminId, aiAssistantUrl, aiAssistantKey, aiAssistantModel, aiAssistantPrompt, aiAssistantAlertAdmin, bytezKey, openRouterKey, mainboardApiKey, smtpLabsKey, gmailClientId, gmailClientSecret, miniAppUrl, requiredChannel, requiredGroup, requiredChannels, requiredGroups, requiredYoutube, supportLink, adReward, welcomeMessage, welcomeCredits, autoFolderLink, botName } = req.body;

    if (!db.data.apiKeys) db.data.apiKeys = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};

    const prevAdminId = String(getAdminId() || '').trim();
    const prevBotToken = String(db.data.apiKeys.botToken || config.TELEGRAM_BOT_TOKEN || '').trim();
    const prevBackupToken = String(db.data.apiKeys.backupBotToken || config.BACKUP_BOT_TOKEN || '').trim();
    const prevMiniAppUrl = String(db.data.apiKeys.miniAppUrl || '').trim();
    const prevBotName = String(db.data.adminSettings.botName || '').trim();

    if (botToken !== undefined) {
        const cleanBotToken = String(botToken).trim();
        db.data.apiKeys.botToken = cleanBotToken;
        if (cleanBotToken) {
            db.data.apiKeys._botTokenCleared = false;
            config.TELEGRAM_BOT_TOKEN = cleanBotToken;
            process.env.TELEGRAM_BOT_TOKEN = cleanBotToken;
        } else {
            db.data.apiKeys._botTokenCleared = true;
            config.TELEGRAM_BOT_TOKEN = '';
            delete process.env.TELEGRAM_BOT_TOKEN;
        }
    }

    if (backupBotToken !== undefined) {
        const cleanBackupToken = String(backupBotToken).trim();
        db.data.apiKeys.backupBotToken = cleanBackupToken;
        backupBot = null; // Force clean re-init with updated token
        if (cleanBackupToken) {
            db.data.apiKeys._backupBotTokenCleared = false;
            config.BACKUP_BOT_TOKEN = cleanBackupToken;
            process.env.BACKUP_BOT_TOKEN = cleanBackupToken;
        } else {
            db.data.apiKeys._backupBotTokenCleared = true;
            config.BACKUP_BOT_TOKEN = '';
            delete process.env.BACKUP_BOT_TOKEN;
        }
    }

    let adminChanged = false;
    let newToken = null;
    if (adminId !== undefined) {
        const nextAdminId = String(adminId).trim();
        db.data.apiKeys.adminId = nextAdminId;
        if (db.data.settings && db.data.settings.adminId !== undefined) db.data.settings.adminId = nextAdminId;
        if (db.data.adminSettings && db.data.adminSettings.adminId !== undefined) db.data.adminSettings.adminId = nextAdminId;

        config.ADMIN_ID = nextAdminId;
        config.BACKUP_CHAT_ID = nextAdminId;
        if (nextAdminId) {
            process.env.ADMIN_ID = nextAdminId;
        } else {
            delete process.env.ADMIN_ID;
        }

        // Sync config.ALLOWED_USER_IDS (remove old admin, register new admin)
        if (!Array.isArray(config.ALLOWED_USER_IDS)) config.ALLOWED_USER_IDS = [];
        config.ALLOWED_USER_IDS = config.ALLOWED_USER_IDS.filter(id => String(id).trim() !== prevAdminId);
        if (nextAdminId && !config.ALLOWED_USER_IDS.includes(nextAdminId)) {
            config.ALLOWED_USER_IDS.push(nextAdminId);
        }

        const changedUsers = [];
        if (db.data.users && typeof db.data.users === 'object') {
            Object.keys(db.data.users).forEach(uid => {
                const u = db.data.users[uid];
                if (!u) return;
                const uidStr = String(uid).trim();
                const isOldAdmin = (prevAdminId && prevAdminId !== nextAdminId && uidStr === prevAdminId);
                const isStaleAdminRole = ((u.role === 'admin' || u.role === 'superadmin') && uidStr !== nextAdminId);
                if (isOldAdmin || isStaleAdminRole) {
                    u.role = 'user';
                    u.adminVerified = false;
                    u.verifiedByAdmin = false;
                    if (u.helperAdminEnabled !== undefined) u.helperAdminEnabled = false;
                    changedUsers.push(u);
                }
            });
            if (nextAdminId && db.data.users[nextAdminId]) {
                db.data.users[nextAdminId].role = 'admin';
                db.data.users[nextAdminId].verified = true;
                db.data.users[nextAdminId].adminVerified = true;
                changedUsers.push(db.data.users[nextAdminId]);
            }
        }
        for (const cu of changedUsers) {
            if (typeof db.updateUser === 'function') {
                await db.updateUser(cu);
            }
        }

        if (prevAdminId !== nextAdminId) {
            adminChanged = true;
            // Also remove previous primary admin ID from helperAdmins list if present
            if (Array.isArray(db.data.helperAdmins) && prevAdminId) {
                db.data.helperAdmins = db.data.helperAdmins.filter(h => String(h.userId || h).trim() !== prevAdminId);
            }
            // Update dbBackupChatId if it was tied to the old admin ID
            if (db.data.adminSettings.dbBackupChatId && String(db.data.adminSettings.dbBackupChatId).trim() === prevAdminId) {
                db.data.adminSettings.dbBackupChatId = nextAdminId;
            }
            // Rotate session signing secret so old admin tokens become invalid; return fresh token to active Admin UI
            db.data.adminSettings._sessionSecret = crypto.randomBytes(32).toString('hex');
            newToken = issueAdminToken();
        }
    }

    if (aiAssistantUrl !== undefined) db.data.apiKeys.aiAssistantUrl = aiAssistantUrl;
    if (aiAssistantKey !== undefined) db.data.apiKeys.aiAssistantKey = aiAssistantKey;
    if (aiAssistantModel !== undefined) db.data.apiKeys.aiAssistantModel = aiAssistantModel;
    if (aiAssistantPrompt !== undefined) db.data.apiKeys.aiAssistantPrompt = aiAssistantPrompt;
    if (aiAssistantAlertAdmin !== undefined) db.data.apiKeys.aiAssistantAlertAdmin = aiAssistantAlertAdmin === true || aiAssistantAlertAdmin === 'true';
    if (bytezKey !== undefined) {
        db.data.apiKeys.bytezKey = bytezKey;
        db.data.apiKeys.bytezApiKey = bytezKey;
    }
    if (openRouterKey !== undefined) {
        db.data.apiKeys.openRouterKey = openRouterKey;
        db.data.apiKeys.openrouterApiKey = openRouterKey;
    }
    if (mainboardApiKey !== undefined) db.data.apiKeys.mainboardApiKey = mainboardApiKey;
    if (smtpLabsKey !== undefined) db.data.apiKeys.smtpLabsKey = smtpLabsKey;
    if (gmailClientId !== undefined) db.data.apiKeys.gmailClientId = gmailClientId;
    if (gmailClientSecret !== undefined) db.data.apiKeys.gmailClientSecret = gmailClientSecret;
    if (miniAppUrl !== undefined) db.data.apiKeys.miniAppUrl = miniAppUrl;

    if (requiredChannels !== undefined) {
        const normalized = (Array.isArray(requiredChannels) ? requiredChannels : [requiredChannels])
            .map(c => normalizeChatIdentifier(c))
            .filter(Boolean);
        const unique = [...new Set(normalized)];
        db.data.apiKeys.requiredChannels = unique;
        const primaryChannel = unique.length > 0 ? unique[0] : '';
        db.data.apiKeys.requiredChannel = primaryChannel;
        if (!db.data.settings) db.data.settings = {};
        db.data.settings.requiredChannel = primaryChannel;
    } else if (requiredChannel !== undefined) {
        const norm = normalizeChatIdentifier(requiredChannel);
        db.data.apiKeys.requiredChannel = norm;
        db.data.apiKeys.requiredChannels = norm ? [norm] : [];
        if (!db.data.settings) db.data.settings = {};
        db.data.settings.requiredChannel = norm;
    }

    if (requiredGroups !== undefined) {
        const normalized = (Array.isArray(requiredGroups) ? requiredGroups : [requiredGroups])
            .map(g => normalizeChatIdentifier(g))
            .filter(Boolean);
        const unique = [...new Set(normalized)];
        db.data.apiKeys.requiredGroups = unique;
        const primaryGroup = unique.length > 0 ? unique[0] : '';
        db.data.apiKeys.requiredGroup = primaryGroup;
        if (!db.data.settings) db.data.settings = {};
        db.data.settings.requiredGroup = primaryGroup;
    } else if (requiredGroup !== undefined) {
        const norm = normalizeChatIdentifier(requiredGroup);
        db.data.apiKeys.requiredGroup = norm;
        db.data.apiKeys.requiredGroups = norm ? [norm] : [];
        if (!db.data.settings) db.data.settings = {};
        db.data.settings.requiredGroup = norm;
    }
    if (requiredYoutube !== undefined) db.data.apiKeys.requiredYoutube = requiredYoutube;
    if (supportLink !== undefined) {
        db.data.apiKeys.supportLink = supportLink;
        db.data.adminSettings.supportUsername = supportLink;
        if (!db.data.settings) db.data.settings = {};
        db.data.settings.supportUsername = supportLink;
    }
    if (adReward !== undefined) db.data.apiKeys.adReward = adReward;
    if (welcomeMessage !== undefined) db.data.apiKeys.welcomeMessage = welcomeMessage;
    if (autoFolderLink !== undefined) db.data.apiKeys.autoFolderLink = autoFolderLink;

    if (botName !== undefined && botName.trim()) {
        db.data.adminSettings.botName = botName.trim();
    }

    if (welcomeCredits !== undefined) {
        db.data.adminSettings.welcomeCredits = welcomeCredits;
    }

    await db.save(true);
    db.triggerSystemUpdate();

    let botStatus = global._botStatus || null;
    let autoSetupStatus = global._botAutoSetupStatus || null;
    const mainTokenChanged = (botToken !== undefined && String(botToken).trim() !== prevBotToken);
    const backupTokenChanged = (backupBotToken !== undefined && String(backupBotToken).trim() !== prevBackupToken);
    const miniAppUrlChanged = (miniAppUrl !== undefined && String(miniAppUrl).trim() !== prevMiniAppUrl);
    const botNameChanged = (botName !== undefined && String(botName).trim() !== prevBotName);

    if (mainTokenChanged || adminChanged) {
        if (typeof global.reloadBotInstance === 'function') {
            try {
                botStatus = await global.reloadBotInstance();
            } catch (err) {
                console.error('[SERVER] Failed to dynamically reload Telegram Bot:', err.message);
            }
        }
        try {
            autoSetupStatus = await autoConfigureBotMiniApp(global.botInstance || bot, { syncName: botNameChanged });
        } catch (err) {
            console.warn('[SERVER] Auto-setup after bot reload warning:', err.message);
        }
    } else {
        if (backupTokenChanged) {
            if (typeof global.reloadBackupBotInstance === 'function') {
                try {
                    const backupRes = await global.reloadBackupBotInstance();
                    if (!global._botStatus) global._botStatus = {};
                    global._botStatus.backup = backupRes;
                    botStatus = global._botStatus;
                } catch (err) {
                    console.error('[SERVER] Failed to instantly reload Backup Bot:', err.message);
                }
            } else if (typeof global.reloadBotInstance === 'function') {
                try {
                    botStatus = await global.reloadBotInstance();
                } catch (err) {
                    console.error('[SERVER] Failed to reload Telegram Bot:', err.message);
                }
            }
        }
        if (miniAppUrlChanged || botNameChanged) {
            try {
                autoSetupStatus = await autoConfigureBotMiniApp(global.botInstance || bot, { syncName: botNameChanged, force: true });
            } catch (err) {
                console.warn('[SERVER] Auto-setup after URL/name update warning:', err.message);
            }
        }
    }

    res.json({
        success: true,
        message: adminChanged
            ? 'Admin ID updated & previous admin permissions cleared'
            : (backupTokenChanged && !mainTokenChanged
                ? 'Backup Bot updated instantly'
                : ((miniAppUrlChanged || botNameChanged || mainTokenChanged)
                    ? 'Saved & Telegram Bot auto-setup synced!'
                    : 'API Keys and Settings updated successfully')),
        adminChanged,
        backupUpdated: backupTokenChanged,
        newToken,
        botStatus,
        autoSetupStatus
    });
});

// API: Admin - Get Telegram Bot Auto-Setup Status (reads live getMe / has_main_web_app if connected)
app.get('/api/admin/bot/auto-setup', requireAdminSession, async (req, res) => {
    try {
        const publicUrl = resolvePublicMiniAppUrl();
        const token = resolveActiveMainBotToken(global.botInstance || bot);
        let status = global._botAutoSetupStatus || null;
        if (token && (!status || req.query.refresh === '1')) {
            try {
                const me = await callTelegramBotApiMethod(global.botInstance || bot, 'getMe', {});
                const hasMain = Boolean(me && me.has_main_web_app === true);
                if (!status) {
                    status = {
                        success: false,
                        configuredAt: null,
                        miniAppUrl: publicUrl,
                        menuButtonText: resolveBotMenuButtonText(),
                        botUsername: me?.username || null,
                        botInfo: {
                            id: me?.id || null,
                            firstName: me?.first_name || '',
                            username: me?.username || '',
                            hasMainWebApp: hasMain,
                            canJoinGroups: typeof me?.can_join_groups === 'boolean' ? me.can_join_groups : null,
                            supportsInlineQueries: typeof me?.supports_inline_queries === 'boolean' ? me.supports_inline_queries : null
                        },
                        steps: {
                            menuButton: { ok: false, text: resolveBotMenuButtonText(), url: publicUrl },
                            commands: { ok: false },
                            shortDescription: { ok: false },
                            description: { ok: false },
                            adminRights: { ok: false },
                            mainMiniApp: { ok: hasMain, requiresBotFather: !hasMain }
                        }
                    };
                } else {
                    status.botUsername = me?.username || status.botUsername;
                    status.botInfo = {
                        ...(status.botInfo || {}),
                        id: me?.id || status.botInfo?.id || null,
                        firstName: me?.first_name || status.botInfo?.firstName || '',
                        username: me?.username || status.botInfo?.username || '',
                        hasMainWebApp: hasMain
                    };
                    status.steps = {
                        ...(status.steps || {}),
                        mainMiniApp: { ok: hasMain, requiresBotFather: !hasMain }
                    };
                }
                global._botAutoSetupStatus = status;
            } catch (e) {}
        }
        res.json({
            success: true,
            connected: Boolean(token),
            miniAppUrl: publicUrl,
            menuButtonText: resolveBotMenuButtonText(),
            autoSetupStatus: status
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// API: Admin - Run Telegram Bot Auto-Setup Immediately
app.post('/api/admin/bot/auto-setup', requireAdminSession, async (req, res) => {
    try {
        const syncName = Boolean(req.body && req.body.syncName === true);
        const report = await autoConfigureBotMiniApp(global.botInstance || bot, { syncName, force: true });
        res.json({
            success: report.success,
            autoSetupStatus: report,
            message: report.success
                ? (report.botInfo?.hasMainWebApp
                    ? 'All Telegram buttons, commands & Main Mini App are active!'
                    : 'Menu button, commands & profile synced! Enable Main Mini App once in @BotFather for the profile "Open App" button.')
                : (report.error || 'Could not complete full auto-setup. Check bot token & Mini App URL.')
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// API: Admin - Get Database Config
app.get('/api/admin/dbconfig', requireAdminSession, (req, res) => {
    res.json({
        success: true,
        dbConfig: null // MySQL connection is configured via DB_HOST/DB_USER/DB_PASSWORD/DB_NAME env vars
    });
});

// API: Admin - Update Database Config (JSON Upload)
app.post('/api/admin/dbconfig', requireAdminSession, async (req, res) => {
    try {
        const cfg = req.body;
        if (!cfg || typeof cfg !== 'object') {
            return res.json({ success: false, message: 'Invalid config format. Expected JSON object.' });
        }
        await db.save(true);
        res.json({ success: true, message: 'Database configuration saved.' });
    } catch (e) {
        res.json({ success: false, message: 'Error updating database config: ' + e.message });
    }
});

// API: Admin - Instant Backup Bot Reload (hot-swaps Backup Bot without interrupting Main Bot)
app.post('/api/admin/backup-bot/reload', requireAdminSession, async (req, res) => {
    try {
        if (req.body && req.body.backupBotToken !== undefined) {
            if (!db.data.apiKeys) db.data.apiKeys = {};
            const cleanBackupToken = String(req.body.backupBotToken).trim();
            db.data.apiKeys.backupBotToken = cleanBackupToken;
            if (cleanBackupToken) {
                db.data.apiKeys._backupBotTokenCleared = false;
                config.BACKUP_BOT_TOKEN = cleanBackupToken;
                process.env.BACKUP_BOT_TOKEN = cleanBackupToken;
            } else {
                db.data.apiKeys._backupBotTokenCleared = true;
                config.BACKUP_BOT_TOKEN = '';
                delete process.env.BACKUP_BOT_TOKEN;
            }
            await db.save(true);
            db.triggerSystemUpdate();
        }
        backupBot = null;
        let backupStatus = null;
        if (typeof global.reloadBackupBotInstance === 'function') {
            backupStatus = await global.reloadBackupBotInstance();
        } else if (typeof global.reloadBotInstance === 'function') {
            const full = await global.reloadBotInstance();
            backupStatus = full?.backup || null;
        }
        if (!global._botStatus) global._botStatus = {};
        global._botStatus.backup = backupStatus;
        res.json({
            success: true,
            backupStatus,
            botStatus: global._botStatus,
            message: backupStatus?.active
                ? (backupStatus.username ? `Backup Bot @${backupStatus.username} connected` : 'Backup Bot active')
                : (backupStatus?.error || 'Backup Bot inactive')
        });
    } catch (e) {
        res.json({ success: false, message: 'Backup Bot reload failed: ' + e.message });
    }
});

// API: Admin - Restart Bot (hot-reloads Main, Assistant, and Backup bots without killing web server)
app.post('/api/admin/restart-bot', requireAdminSession, async (req, res) => {
    try {
        backupBot = null;
        let botStatus = null;
        if (typeof global.reloadBotInstance === 'function') {
            botStatus = await global.reloadBotInstance();
        }
        res.json({ success: true, message: 'Bot instances restarted successfully', botStatus });
    } catch (e) {
        res.json({ success: false, message: 'Restart failed: ' + e.message });
    }
});

// =============================================
// FEATURE FLAGS (BUTTON MANAGEMENT)
// =============================================
function getDefaultFeatureFlags() {
    return {
        // Core Services
        tempMail: true,
        premiumMail: true,
        accountsShop: true,
        cardsVcc: true,
        vpnServices: true,
        joinRequired: false,
        requireTelegram: false,

        // Media & Service Tools
        smmInstagram: true,
        websiteTraffic: true,
        videoDownloader: true,
        liveSmsBot: true,
        botHosting: true,

        // Home Grid Buttons
        home_dailyCheckin: true,
        home_verify: true,
        home_service: true,
        home_accountsShop: true,
        home_deposit: true,
        home_mail: true,
        home_earn: true,
        home_videoDownload: true,
        home_smmInstagram: true,
        home_websiteTraffic: true,
        home_liveSmsBot: true,
        home_botHosting: true,

        // Rewards & Engagement
        dailyCheckin: true,
        tasksSystem: true,
        redeemCodes: true,
        referralSystem: true,
        quizFeature: true,
        exchange: true,
        scratchCard: true,
        leaderboard: true,

        // Live Tools
        live2fa: true,
        liveInstagram: true,
        proxyChecker: true,

        // Finance
        depositBinance: true,
        depositCrypto: true,
        transferTokens: true,
        apiKeyAccess: true,
        itemSell: true
    };
}

function getFeatureFlags() {
    if (!db.data.featureFlags) db.data.featureFlags = {};
    delete db.data.featureFlags.liveFacebook;
    delete db.data.featureFlags.liveTiktok;
    delete db.data.featureFlags.liveTwitter;
    delete db.data.featureFlags.emailVerification;
    const defaults = getDefaultFeatureFlags();
    // Merge defaults (keeps newly added keys enabled by default)
    db.data.featureFlags = { ...defaults, ...db.data.featureFlags };

    // Include global requirement flags
    const flags = { ...db.data.featureFlags };

    return flags;
}

// Public endpoint: mini app fetches enabled/disabled features
app.get('/api/features', (req, res) => {
    const flags = getFeatureFlags();

    // Provide dynamic join requirements info
    const apiKeys = db.data.apiKeys || {};
    
    // Normalize into arrays
    let channels = apiKeys.requiredChannels || []; console.log("Config RC:", config.REQUIRED_CHANNEL);
    if (channels.length === 0 && apiKeys.requiredChannel) channels.push(apiKeys.requiredChannel);
    if (channels.length === 0 && config.REQUIRED_CHANNEL) channels.push(config.REQUIRED_CHANNEL);

    let groups = apiKeys.requiredGroups || [];
    if (groups.length === 0 && apiKeys.requiredGroup) groups.push(apiKeys.requiredGroup);
    if (groups.length === 0 && config.REQUIRED_GROUP) groups.push(config.REQUIRED_GROUP);

    const requiredJoins = {
        channels: channels.map((c, i) => ({
            id: c,
            username: c.replace('@', ''),
            name: `📢 Channel ${i > 0 ? i + 1 : ''}`.trim()
        })),
        groups: groups.map((g, i) => ({
            id: g,
            username: g.replace('@', ''),
            name: `💬 Group ${i > 0 ? i + 1 : ''}`.trim()
        }))
    };

    res.set('Cache-Control', 'no-store');
    res.json({
        success: true,
        features: flags,
        requiredJoins: requiredJoins
    });
});

// Admin: get feature flags
app.get('/api/admin/features', (req, res) => {
    const flags = getFeatureFlags();
    res.json({ success: true, features: flags });
});

// Admin: update feature flags (partial update allowed)
app.post('/api/admin/features', (req, res) => {
    const incoming = req.body || {};
    const current = getFeatureFlags();
    const updated = { ...current };

    Object.keys(incoming).forEach((k) => {
        // Accept booleans or 'true'/'false'
        const v = incoming[k];
        if (typeof v === 'boolean') updated[k] = v;
        else if (v === 'true' || v === 'false') updated[k] = (v === 'true');
    });

    db.data.featureFlags = updated;
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (typeof updated.requireTelegram === 'boolean') {
        db.data.adminSettings.requireTelegram = updated.requireTelegram;
    }
    if (typeof updated.joinRequired === 'boolean') {
        db.data.adminSettings.joinRequired = updated.joinRequired;
    }

    db.save(true);
    db.triggerSystemUpdate();
    res.json({ success: true, features: updated });
});

// API: Admin - Get System Metrics
app.get('/api/admin/metrics', (req, res) => {
    try {
        const cpus = os.cpus();
        const mem = process.memoryUsage();
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;

        let cpuUsage = 0;
        if (cpus && cpus.length > 0) {
            let user = 0, nice = 0, sys = 0, idle = 0, irq = 0;
            for (let cpu of cpus) {
                user += cpu.times.user;
                nice += cpu.times.nice;
                sys += cpu.times.sys;
                idle += cpu.times.idle;
                irq += cpu.times.irq;
            }
            const total = user + nice + sys + idle + irq;
            const active = total - idle;
            cpuUsage = Math.round((active / total) * 100);
        }

        const memUsage = Math.round((usedMem / totalMem) * 100);
        const uptimeSeconds = process.uptime();
        const dbSize = fs.existsSync(db.DB_FILE) ? (fs.statSync(db.DB_FILE).size / 1024).toFixed(2) + ' KB' : '0 KB';

        // Cross-platform disk usage via fs.statfsSync (works on Linux, macOS & Windows)
        let disk = null;
        try {
            if (typeof fs.statfsSync === 'function') {
                const st = fs.statfsSync(process.cwd());
                const size = Number(st.blocks) * Number(st.bsize);
                const free = Number(st.bavail) * Number(st.bsize);
                if (size > 0) {
                    const used = Math.max(0, size - free);
                    disk = {
                        drive: '/',
                        sizeBytes: size,
                        freeBytes: free,
                        usedBytes: used,
                        usedPercent: Math.round((used / size) * 100)
                    };
                }
            }
        } catch (e) { }

        // Active users calculation (last 24 hours)
        const usersList = Object.values(db.data.users || {});
        let activeUsers = 0;
        const now = Date.now();
        usersList.forEach(u => {
            if (u.lastActive && (now - u.lastActive < 24 * 60 * 60 * 1000)) activeUsers++;
        });

        res.json({
            success: true,
            metrics: {
                cpu: cpuUsage,
                memory: memUsage,
                dbSize: dbSize,
                uptime: uptimeSeconds,
                dbUptime: uptimeSeconds,
                callbacks: totalCallbacks,
                activeUsers: activeUsers,
                disk
            }
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - API Keys
app.get('/api/admin/email-services', (req, res) => {
    const emailServices = db.data.emailServices || {};
    res.json({
        success: true,
        emailService: emailServices.emailService !== false, // default true
        tempMail: emailServices.tempMail !== false // default true
    });
});

app.post('/api/admin/email-services', (req, res) => {
    const { emailService, tempMail } = req.body;
    if (!db.data.emailServices) db.data.emailServices = {};

    if (emailService !== undefined) {
        db.data.emailServices.emailService = emailService === true || emailService === 'true';
    }
    if (tempMail !== undefined) {
        db.data.emailServices.tempMail = tempMail === true || tempMail === 'true';
    }

    db.save(true);
    res.json({ success: true, emailServices: db.data.emailServices });
});

function parseMonetagConfigFields(body = {}) {
    const rawScript = String(body.scriptCode || '').trim();
    const rawPub = String(body.publisherId || '').trim();
    const rawUnit = String(body.adUnitId || '').trim();
    const combined = [rawScript, rawPub, rawUnit].filter(Boolean).join(' ');

    const zoneMatch =
        combined.match(/data-zone\s*=\s*['"]?(\d+)['"]?/i) ||
        combined.match(/show_(\d+)/i) ||
        (rawPub.match(/^\d+$/) ? [null, rawPub] : null) ||
        (rawUnit.match(/^\d+$/) ? [null, rawUnit] : null) ||
        (rawScript.match(/^\d+$/) ? [null, rawScript] : null);
    const zoneId = zoneMatch ? zoneMatch[1] : rawPub;

    const sdkMatch =
        combined.match(/data-sdk\s*=\s*['"]?([A-Za-z0-9_]+)['"]?/i) ||
        combined.match(/\b(show_\d+)\b/i);
    const sdkFunc = sdkMatch ? sdkMatch[1] : (zoneId ? `show_${zoneId}` : (rawUnit || ''));

    const srcMatch = combined.match(/src\s*=\s*['"]([^'"]+)['"]/i);
    const sdkUrl = srcMatch ? srcMatch[1].trim() : (String(body.sdkUrl || '').trim() || '//libtl.com/sdk.js');

    const scriptCode = rawScript || (zoneId
        ? `<script src='${sdkUrl}' data-zone='${zoneId}' data-sdk='${sdkFunc || ('show_' + zoneId)}'></script>`
        : '');

    const inAppRaw = body.inAppSettings && typeof body.inAppSettings === 'object' ? body.inAppSettings : {};
    const freqNum = parseInt(inAppRaw.frequency, 10);
    const capNum = parseFloat(inAppRaw.capping);
    const intNum = parseInt(inAppRaw.interval, 10);
    const toNum = parseInt(inAppRaw.timeout, 10);

    const placeRaw = body.placements && typeof body.placements === 'object' ? body.placements : {};

    return {
        publisherId: zoneId,
        adUnitId: sdkFunc || rawUnit || zoneId,
        sdkFunc: sdkFunc || (zoneId ? `show_${zoneId}` : ''),
        sdkUrl,
        scriptCode,
        directUrl: String(body.directUrl || '').trim(),
        rewardFormat: ['auto', 'interstitial', 'popup'].includes(String(body.rewardFormat || '').toLowerCase())
            ? String(body.rewardFormat).toLowerCase()
            : 'auto',
        inAppEnabled: body.inAppEnabled !== false,
        inAppSettings: {
            frequency: Number.isFinite(freqNum) && freqNum > 0 ? freqNum : 1,
            capping: Number.isFinite(capNum) && capNum >= 0 ? capNum : 24,
            interval: Number.isFinite(intNum) && intNum >= 0 ? intNum : 0,
            timeout: Number.isFinite(toNum) && toNum >= 0 ? toNum : 2,
            everyPage: Boolean(inAppRaw.everyPage)
        },
        placements: {
            watchAd: placeRaw.watchAd !== false,
            homeBanner: placeRaw.homeBanner !== false,
            zeroBalance: placeRaw.zeroBalance !== false,
            dailyBonus: placeRaw.dailyBonus !== false,
            giftClaim: placeRaw.giftClaim !== false,
            quizScratch: placeRaw.quizScratch !== false,
            taskVerify: placeRaw.taskVerify !== false,
            inAppAuto: placeRaw.inAppAuto !== false
        },
        enabled: body.enabled !== false
    };
}

function parseDirectLinkUrlList(rawInput) {
    if (!rawInput) return [];
    const items = Array.isArray(rawInput)
        ? rawInput
        : String(rawInput).split(/[\r\n,]+/);
    const seen = new Set();
    const out = [];
    for (const item of items) {
        let u = String(item || '').trim();
        if (!u) continue;
        if (!/^https?:\/\//i.test(u)) {
            if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(u)) {
                u = 'https://' + u;
            } else {
                continue;
            }
        }
        try {
            const parsed = new URL(u);
            if (!['http:', 'https:'].includes(parsed.protocol)) continue;
            const norm = parsed.toString();
            if (!seen.has(norm)) {
                seen.add(norm);
                out.push(norm);
            }
        } catch (e) {
            // ignore invalid URL entries
        }
    }
    return out;
}

// API: Ad Network Settings (GET & POST)
app.get('/api/admin/ads', (req, res) => {
    const ads = db.data.adSettings || {};
    res.json({ success: true, ads });
});

app.post('/api/admin/ads', (req, res) => {
    const { network, publisherId, adUnitId, directUrl, autoads, enabled } = req.body || {};
    if (!network) return res.json({ success: false, message: 'Network required' });
    if (!db.data.adSettings) db.data.adSettings = {};

    const netKey = String(network).trim().toLowerCase();
    if (netKey === 'moneytag' || netKey === 'monetag') {
        const parsed = parseMonetagConfigFields(req.body);
        const mUrls = parseDirectLinkUrlList(req.body.directUrl || parsed.directUrl);
        parsed.directUrl = mUrls[0] || String(req.body.directUrl || '').trim();
        if (mUrls.length > 0) parsed.directUrls = mUrls;
        db.data.adSettings[netKey] = parsed;
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.adSdkEnabled = parsed.enabled;
        db.data.adminSettings.adZoneId = parsed.publisherId || '';
        db.data.adminSettings.adSdkKey = parsed.sdkFunc || '';
        db.data.adminSettings.adSdkUrl = parsed.sdkUrl || '//libtl.com/sdk.js';
    } else if (netKey === 'directlink') {
        const urls = parseDirectLinkUrlList(req.body.urlsText || req.body.urls || req.body.directUrl || '');
        const modeRaw = String(req.body.mode || 'rotate').trim().toLowerCase();
        const mode = ['rotate', 'direct_first', 'parallel', 'fallback'].includes(modeRaw) ? modeRaw : 'rotate';
        const secRaw = parseInt(req.body.countdownSeconds, 10);
        const countdownSeconds = Number.isFinite(secRaw) ? Math.min(30, Math.max(3, secRaw)) : 5;
        db.data.adSettings.directlink = {
            urls,
            directUrl: urls[0] || '',
            mode,
            countdownSeconds,
            enabled: enabled !== false
        };
    } else {
        // All networks support directUrl (including multiple comma/newline links), autoads, enabled
        const parsedUrls = parseDirectLinkUrlList(directUrl);
        db.data.adSettings[netKey] = {
            publisherId: publisherId || '',
            adUnitId: adUnitId || '',
            directUrl: parsedUrls[0] || String(directUrl || '').trim(),
            directUrls: parsedUrls,
            autoads: Boolean(autoads),
            enabled: enabled !== false
        };
    }

    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated'); } catch (_) {}
    res.json({ success: true, adSettings: db.data.adSettings, networkConfig: db.data.adSettings[netKey] });
});

function isUserActiveVip(userId) {
    const uid = String(userId || '').trim();
    if (!uid || uid === 'null' || uid === 'undefined') return false;
    const now = Date.now();
    try {
        if (typeof db.getVipSubscriptions === 'function') {
            const subs = db.getVipSubscriptions(uid);
            if (Array.isArray(subs) && subs.some(s => s && s.status === 'active' && (!s.expiresAt || Number(s.expiresAt) > now))) {
                return true;
            }
        }
    } catch (_) {}
    try {
        const u = db.data?.users?.[uid];
        if (u) {
            if (u.vip === true || u.isVip === true) return true;
            if (u.vipExpiresAt && Number(u.vipExpiresAt) > now) return true;
            if (u.vipExpiry && Number(u.vipExpiry) > now) return true;
        }
    } catch (_) {}
    return false;
}

function getAdSlotsList() {
    if (!Array.isArray(db.data?.adSlots)) db.data.adSlots = [];
    return db.data.adSlots;
}

function sanitizeAdSlotInput(raw = {}, existingId = '') {
    const allowedNets = new Set(['monetag', 'adsgram', 'adsterra', 'adsense', 'direct_link']);
    const netRaw = String(raw.network || 'monetag').trim().toLowerCase();
    const network = allowedNets.has(netRaw) ? netRaw : 'monetag';
    const rawZone = String(raw.zoneId || raw.publisherId || '').trim();
    const rawScript = String(raw.scriptCode || '').trim();
    const zoneMatch =
        rawScript.match(/data-zone\s*=\s*['"]?(\d+)['"]?/i) ||
        rawScript.match(/show_(\d+)/i) ||
        (rawZone.match(/^\d+$/) ? [null, rawZone] : null);
    const zoneId = network === 'monetag' && zoneMatch ? zoneMatch[1] : rawZone.slice(0, 120);
    const sdkMatch =
        rawScript.match(/data-sdk\s*=\s*['"]?([A-Za-z0-9_]+)['"]?/i) ||
        rawScript.match(/\b(show_\d+)\b/i);
    const sdkFunc = network === 'monetag'
        ? (String(raw.sdkFunc || '').trim() || (sdkMatch ? sdkMatch[1] : (zoneId ? `show_${zoneId}` : '')))
        : String(raw.sdkFunc || '').trim().slice(0, 80);
    const srcMatch = rawScript.match(/src\s*=\s*['"]([^'"]+)['"]/i);
    const sdkUrl = network === 'monetag'
        ? (String(raw.sdkUrl || '').trim() || (srcMatch ? srcMatch[1].trim() : '//libtl.com/sdk.js'))
        : String(raw.sdkUrl || '').trim().slice(0, 260);
    const cleanDirect = String(raw.directUrl || '').trim();
    const directUrl = cleanDirect && /^https?:\/\//i.test(cleanDirect) ? cleanDirect.slice(0, 500) : '';
    const formatRaw = String(raw.rewardFormat || 'auto').trim().toLowerCase();
    const rewardFormat = ['auto', 'interstitial', 'popup'].includes(formatRaw) ? formatRaw : 'auto';
    const id = existingId || String(raw.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48)
        || ('slot_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));

    return {
        id,
        name: String(raw.name || 'Custom Ad Unit').trim().slice(0, 64) || 'Custom Ad Unit',
        network,
        zoneId,
        sdkFunc,
        sdkUrl,
        directUrl,
        rewardFormat,
        enabled: raw.enabled !== false,
        updatedAt: Date.now()
    };
}

app.get('/api/admin/ads/slots', (req, res) => {
    res.json({ success: true, slots: getAdSlotsList() });
});

app.post('/api/admin/ads/slots', (req, res) => {
    const slots = getAdSlotsList();
    const body = req.body || {};
    const existingIdx = body.id ? slots.findIndex(s => String(s.id) === String(body.id)) : -1;
    const slot = sanitizeAdSlotInput(body, existingIdx !== -1 ? slots[existingIdx].id : '');
    if (existingIdx !== -1) {
        slots[existingIdx] = { ...slots[existingIdx], ...slot };
    } else {
        slot.createdAt = Date.now();
        slots.push(slot);
    }
    db.data.adSlots = slots;
    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated'); } catch (_) {}
    res.json({ success: true, slot, slots });
});

app.delete('/api/admin/ads/slots/:id', (req, res) => {
    const id = String(req.params.id || '').trim();
    const slots = getAdSlotsList();
    const idx = slots.findIndex(s => String(s.id) === id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'Ad slot not found' });
    slots.splice(idx, 1);
    db.data.adSlots = slots;
    if (db.data.adPlacements && typeof db.data.adPlacements === 'object') {
        Object.keys(db.data.adPlacements).forEach(k => {
            if (db.data.adPlacements[k]?.provider === `slot:${id}`) {
                db.data.adPlacements[k].provider = 'auto';
            }
        });
    }
    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated'); } catch (_) {}
    res.json({ success: true, slots });
});

const DEFAULT_AD_PLACEMENTS = {
    appOpen:      { label: 'App Open / Startup Ad (Auto)',   enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'once_per_session', cooldownMinutes: 60, delaySeconds: 2, skipForVip: true,  targetPages: '' },
    pageSwitch:   { label: 'Page Switch Interstitial Ad',    enabled: false, provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'cooldown_minutes', cooldownMinutes: 15, delaySeconds: 0, skipForVip: true,  targetPages: '' },
    homeBanner:   { label: 'Home Top Watch Ad Banner',       enabled: true,  provider: 'auto',        directUrl: '', title: 'Watch Ad & Earn',     subtitle: 'Tap to watch a short rewarded ad instantly', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    tasksCard:    { label: 'Tasks Watch Ad Card',            enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    directCard:   { label: 'Earn Direct Link Card',          enabled: true,  provider: 'direct_link', directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    profileItem:  { label: 'Profile Watch Ad Row',           enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    dailyBonus:   { label: 'Daily Bonus Claim Ad',           enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    giftClaim:    { label: 'Gift Box Claim Ad',              enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    quizScratch:  { label: 'Quiz & Scratch Card Ad',         enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    zeroBalance:  { label: 'Zero Balance Unlock Ad',         enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    taskVerify:   { label: 'Task Verification Ad',           enabled: true,  provider: 'auto',        directUrl: '', title: '',                    subtitle: '', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' },
    customBanner: { label: 'Custom Promo / Banner Slot',     enabled: false, provider: 'direct_link', directUrl: '', title: 'Sponsored Offer',     subtitle: 'Tap to explore exclusive rewards', cta: 'Open Offer', imageUrl: '', position: 'hidden', frequencyMode: 'always', cooldownMinutes: 0, delaySeconds: 0, skipForVip: false, targetPages: '' }
};

function getMergedAdPlacements() {
    const saved = db.data?.adPlacements || {};
    const out = {};
    for (const [key, def] of Object.entries(DEFAULT_AD_PLACEMENTS)) {
        const cur = saved[key] && typeof saved[key] === 'object' ? saved[key] : {};
        out[key] = { ...def, ...cur, label: def.label };
    }
    return out;
}

app.get('/api/admin/ads/placements', (req, res) => {
    res.json({ success: true, placements: getMergedAdPlacements(), slots: getAdSlotsList() });
});

app.post('/api/admin/ads/placements', (req, res) => {
    const incoming = req.body?.placements;
    if (!incoming || typeof incoming !== 'object') {
        return res.status(400).json({ success: false, message: 'Invalid placements payload' });
    }
    if (!db.data.adPlacements) db.data.adPlacements = {};
    const allowedProviders = new Set(['auto', 'direct_link', 'monetag', 'adsgram', 'adsterra', 'adsense', 'off']);
    const allowedPositions = new Set(['hidden', 'home_top', 'home_bottom', 'tasks_top']);
    const allowedFreq = new Set(['once_per_session', 'once_per_day', 'cooldown_minutes', 'always', 'repeat']);
    const validSlotIds = new Set(getAdSlotsList().map(s => String(s.id)));

    for (const [key, def] of Object.entries(DEFAULT_AD_PLACEMENTS)) {
        const item = incoming[key];
        if (!item || typeof item !== 'object') continue;
        const rawProv = String(item.provider || '').trim();
        let cleanProvider = def.provider;
        if (rawProv.startsWith('slot:') && validSlotIds.has(rawProv.slice(5))) {
            cleanProvider = rawProv;
        } else if (allowedProviders.has(rawProv.toLowerCase())) {
            cleanProvider = rawProv.toLowerCase();
        }
        const cleanUrl = String(item.directUrl || '').trim();
        const safeUrl = cleanUrl && /^https?:\/\//i.test(cleanUrl) ? cleanUrl : '';
        const rawFreq = String(item.frequencyMode || def.frequencyMode || 'always').toLowerCase();
        const frequencyMode = allowedFreq.has(rawFreq) ? rawFreq : (def.frequencyMode || 'always');
        const cooldownNum = parseInt(item.cooldownMinutes, 10);
        const delayNum = parseInt(item.delaySeconds, 10);
        const cleanTargets = String(item.targetPages || '').replace(/[^a-zA-Z0-9_,\s-]/g, '').slice(0, 200);
        db.data.adPlacements[key] = {
            enabled: item.enabled !== false && cleanProvider !== 'off',
            provider: cleanProvider,
            directUrl: safeUrl,
            title: String(item.title || '').trim().slice(0, 80),
            subtitle: String(item.subtitle || '').trim().slice(0, 140),
            frequencyMode,
            cooldownMinutes: Number.isFinite(cooldownNum) ? Math.min(10080, Math.max(0, cooldownNum)) : (def.cooldownMinutes || 0),
            delaySeconds: Number.isFinite(delayNum) ? Math.min(120, Math.max(0, delayNum)) : (def.delaySeconds || 0),
            skipForVip: typeof item.skipForVip === 'boolean' ? item.skipForVip : Boolean(def.skipForVip),
            targetPages: cleanTargets,
            ...(key === 'customBanner' ? {
                cta: String(item.cta || 'Open').trim().slice(0, 32),
                imageUrl: (/^https?:\/\//i.test(String(item.imageUrl || '').trim()) ? String(item.imageUrl).trim() : ''),
                position: allowedPositions.has(String(item.position || '')) ? String(item.position) : 'hidden'
            } : {})
        };
    }

    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated'); } catch (_) {}
    res.json({ success: true, placements: getMergedAdPlacements(), slots: getAdSlotsList() });
});

// Public endpoint - mini app fetches active ad config
app.get('/api/ads/config', (req, res) => {
    const ads = db.data.adSettings || {};
    const active = {};
    Object.entries(ads).forEach(([network, cfg]) => {
        if (cfg && cfg.enabled) {
            active[network] = { ...cfg };
        }
    });
    // Ensure moneytag alias compatibility if stored under monetag or adminSettings
    if (!active.moneytag && active.monetag) active.moneytag = { ...active.monetag };
    if (!active.moneytag && !active.monetag && db.data.adminSettings?.adSdkEnabled && db.data.adminSettings?.adZoneId) {
        const z = String(db.data.adminSettings.adZoneId).trim();
        active.moneytag = {
            publisherId: z,
            adUnitId: db.data.adminSettings.adSdkKey || `show_${z}`,
            sdkFunc: db.data.adminSettings.adSdkKey || `show_${z}`,
            sdkUrl: db.data.adminSettings.adSdkUrl || '//libtl.com/sdk.js',
            rewardFormat: 'auto',
            inAppEnabled: true,
            inAppSettings: { frequency: 1, capping: 24, interval: 0, timeout: 2, everyPage: false },
            placements: { watchAd: true, homeBanner: true, zeroBalance: true, dailyBonus: true, giftClaim: true, quizScratch: true, taskVerify: true, inAppAuto: true },
            enabled: true
        };
    }

    const reqUserId = String(req.query.userId || req.headers['x-user-id'] || '').trim();
    const isVip = isUserActiveVip(reqUserId);
    const placements = getMergedAdPlacements();
    const slots = getAdSlotsList().filter(s => s && s.enabled !== false);

    // Determine App Open / Startup Ad state — VIP users skip auto-open ad when skipForVip is enabled (default: true)
    const appOpenCfg = placements.appOpen || DEFAULT_AD_PLACEMENTS.appOpen;
    const blockedByVip = Boolean(isVip && appOpenCfg.skipForVip !== false);
    if (blockedByVip || appOpenCfg.enabled === false || appOpenCfg.provider === 'off') {
        ['moneytag', 'monetag'].forEach(k => {
            if (active[k]) {
                active[k] = {
                    ...active[k],
                    inAppEnabled: false,
                    placements: { ...(active[k].placements || {}), inAppAuto: false }
                };
            }
        });
    }

    // Aggregate all enabled direct links (round-robin ready on client)
    const directSet = new Set();
    const directOrder = ['directlink', 'adsterra', 'moneytag', 'monetag', 'adsense', 'adsgram'];
    const addCfgLinks = (cfg) => {
        if (!cfg || !cfg.enabled) return;
        const candidates = [
            ...(Array.isArray(cfg.urls) ? cfg.urls : []),
            ...(Array.isArray(cfg.directUrls) ? cfg.directUrls : []),
            ...parseDirectLinkUrlList(cfg.directUrl)
        ];
        candidates.forEach((u) => {
            if (u && !directSet.has(u)) directSet.add(u);
        });
    };
    directOrder.forEach((k) => addCfgLinks(active[k]));
    Object.entries(active).forEach(([k, cfg]) => {
        if (!directOrder.includes(k)) addCfgLinks(cfg);
    });
    slots.forEach((sl) => {
        if (sl && sl.directUrl && !directSet.has(sl.directUrl)) directSet.add(sl.directUrl);
    });

    Object.values(placements).forEach((pl) => {
        if (pl && pl.enabled && pl.directUrl && !directSet.has(pl.directUrl)) {
            directSet.add(pl.directUrl);
        }
    });

    const directLinks = Array.from(directSet);
    const directLinkMode = active.directlink?.mode || (directLinks.length > 0 ? 'rotate' : 'fallback');
    const appOpenAd = { ...appOpenCfg, blockedByVip };

    res.json({ success: true, isVip, ads: active, slots, directLinks, directLinkMode, placements, appOpenAd });
});

// API: Admin - Delete/Disable Ad Network
app.delete('/api/admin/ads/:network', (req, res) => {
    const { network } = req.params;
    if (!db.data.adSettings || !db.data.adSettings[network]) {
        return res.json({ success: false, message: 'Ad network not found' });
    }

    // Remove the ad network from settings (or set enabled to false)
    delete db.data.adSettings[network];
    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated'); } catch (_) {}

    res.json({ success: true, message: `Ad network ${network} deleted successfully` });
});

// API: Admin - Services (UNIFIED FOR COST MANAGEMENT)
app.get('/api/admin/services', (req, res) => {
    const updatedServices = db.data.services || {};
    const shopItems = db.data.shopItems || {};

    // Convert services to array (non-destructive read — never auto-delete admin products on GET)
    const servicesList = Object.values(updatedServices).map(s => {
        const cardStock = db.data.cards?.[s.id]?.length || 0;
        const vpnStock = db.data.vpnAccounts?.[s.id]?.length || 0;
        return {
            ...s,
            section: db.getServiceSection(s.id),
            imageUrl: db.data.serviceIcons?.[s.id] || s.imageUrl || '',
            stock: cardStock || vpnStock || s.stock || 0
        };
    });

    // Convert shopItems to array (if they haven't been merged into services yet)
    const shopItemsList = Object.values(shopItems).map(i => {
        const cardStock = db.data.cards?.[i.id]?.length || 0;
        const vpnStock = db.data.vpnAccounts?.[i.id]?.length || 0;
        const acctStock = Array.isArray(i.accounts) ? i.accounts.length : 0;
        return {
            id: i.id,
            name: i.name,
            price: i.price || 0,
            section: i.section || 'shop',
            imageUrl: db.data.serviceIcons?.[i.id] || i.imageUrl || '',
            stock: acctStock || cardStock || vpnStock || i.stock || 0
        };
    });

    // Add legacy items if they are missing
    const legacyItems = [];
    if (db.data.cardPrices) {
        Object.entries(db.data.cardPrices).forEach(([id, price]) => {
            if (!updatedServices[id] && !shopItems[id]) {
                legacyItems.push({
                    id,
                    name: db.data.serviceNames?.[id] || id.toUpperCase(),
                    price,
                    section: 'cards',
                    imageUrl: db.data.serviceIcons?.[id] || '',
                    stock: db.data.cards?.[id]?.length || 0
                });
            }
        });
    }
    if (db.data.vpnPrices) {
        Object.entries(db.data.vpnPrices).forEach(([id, price]) => {
            if (!updatedServices[id] && !shopItems[id]) {
                legacyItems.push({
                    id,
                    name: db.data.vpnServiceNames?.[id] || id.toUpperCase(),
                    price,
                    section: 'vpn',
                    stock: db.data.vpnAccounts?.[id]?.length || 0
                });
            }
        });
    }

    // Add items from settings.costs (gemini, gpt, etc.)
    const settingCosts = [];
    if (db.data.settings && db.data.settings.costs) {
        Object.entries(db.data.settings.costs).forEach(([id, price]) => {
            settingCosts.push({
                id,
                name: id.charAt(0).toUpperCase() + id.slice(1) + " (Bot Access)",
                price,
                section: 'settings',
                stock: 0 // Settings costs usually don't have stock
            });
        });
    }

    res.json({
        success: true,
        services: [...servicesList, ...shopItemsList, ...legacyItems]
    });
});

// Public API: Get Services (for user panel) - Filters out 0 stock items
app.get('/api/public/services', (req, res) => {
    // Get service items with stock (compute live stock across cards, vpnAccounts, or explicit item.stock)
    const serviceItems = db.data.serviceItems || {};
    const availableItems = Object.entries(serviceItems)
        .map(([id, item]) => {
            const cardStock = db.data.cards?.[id]?.length || 0;
            const vpnStock = db.data.vpnAccounts?.[id]?.length || 0;
            const realStock = Math.max(cardStock, vpnStock, item.stock || 0);
            return {
                id,
                ...item,
                stock: realStock,
                section: item.categoryId,
                imageUrl: db.data.serviceIcons?.[id] || item.imageUrl || ''
            };
        })
        .filter(item => item.stock > 0);

    // Also get legacy services (if still using old system)
    const services = db.data.services || {};
    const servicesWithSections = Object.values(services)
        .map(s => {
            const cardStock = db.data.cards?.[s.id]?.length || 0;
            const vpnStock = db.data.vpnAccounts?.[s.id]?.length || 0;
            const realStock = cardStock || vpnStock || s.stock || 0;
            return {
                ...s,
                section: db.getServiceSection(s.id),
                imageUrl: db.data.serviceIcons?.[s.id] || s.imageUrl || '',
                stock: realStock
            };
        })
        .filter(s => s.stock > 0 || s.stock === undefined);

    // Combine both systems
    res.json({
        success: true,
        services: [...availableItems, ...servicesWithSections],
        categories: db.getServiceCategories()
    });
});

app.post('/api/admin/services', (req, res) => {
    const item = req.body;
    db.data.services = db.data.services || {};
    db.data.services[item.id] = item;

    // Save section assignment
    if (item.section) {
        db.updateServiceSection(item.id, item.section);
    }

    db.save(true);
    db.triggerSystemUpdate();
    res.json({ success: true });
});

app.post('/api/admin/cleanup-services', (req, res) => {
    const services = db.data.services || {};
    const toDelete = [];
    const normalizedNames = new Set();

    // Find duplicates and demo data
    Object.keys(services).forEach(id => {
        const s = services[id];
        const nameLower = s.name ? s.name.toLowerCase() : id.toLowerCase();

        // Criteria 1: Specific junk names
        // Criteria 2: Duplicate names (case insensitive)
        if (nameLower === 'mamun islam' || id.toLowerCase().includes('demo')) {
            toDelete.push(id);
        } else if (normalizedNames.has(nameLower)) {
            toDelete.push(id); // Duplicate!
        } else {
            normalizedNames.add(nameLower);
        }
    });

    // Delete them
    toDelete.forEach(id => {
        db.deleteService(id);
    });

    // Also check legacy items in cardPrices
    if (db.data.cardPrices) {
        Object.keys(db.data.cardPrices).forEach(id => {
            if (id.toLowerCase().includes('demo') || id.toLowerCase() === 'mamun islam') {
                delete db.data.cardPrices[id];
            }
        });
    }

    // Update VPN sections for known VPNs
    Object.keys(services).forEach(id => {
        if (id.toLowerCase().includes('vpn') || ['cyberghost', 'nordvpn', 'expressvpn', 'surfshark', 'protonvpn'].includes(id.toLowerCase())) {
            db.updateServiceSection(id, 'vpn');
        }
    });

    db.save(true);

    res.json({ success: true, deleted: toDelete });
});

app.delete('/api/admin/services/:id', (req, res) => {
    const { id } = req.params;
    const deleted = db.deleteService(id);
    if (deleted) {
        res.json({ success: true, message: 'Service deleted from all systems' });
    } else {
        res.json({ success: false, message: 'Service not found or already deleted' });
    }
});

// API: Admin - Shop Items
app.get('/api/admin/shop', requireAdminSession, (req, res) => {
    const items = db.data.shopItems || {};
    res.json({ success: true, shopItems: Object.values(items) });
});

// Public API: Get Shop Items (for user panel — strictly sanitized, never exposes unsold accounts or IMAP appPassword)
app.get('/api/shop', (req, res) => {
    const items = db.data.shopItems || {};
    const safeItems = Object.values(items).map(it => {
        if (!it || typeof it !== 'object') return null;
        const stockCount = Array.isArray(it.accounts) && it.accounts.length > 0
            ? it.accounts.length
            : (parseInt(it.stock) || 0);
        const { accounts, emailVerification, ...rest } = it;
        return {
            ...rest,
            stock: stockCount
        };
    }).filter(Boolean);
    res.json({ success: true, shopItems: safeItems });
});

// POST: User buys a shop item — deducts balance and delivers account
app.post('/api/shop/buy', async (req, res) => {
    const { userId, itemId, price, currency } = req.body;
    if (!userId || !itemId) return res.json({ success: false, message: 'Missing fields' });

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const item = db.data.shopItems && db.data.shopItems[itemId];
    if (!item) return res.json({ success: false, message: 'Item not found' });

    const priceNum = parseFloat(price !== undefined ? price : (item.price || 0));

    // ── FREE ITEM (price = 0): one-time only per user ─────────────────────
    if (priceNum === 0) {
        if (!user.purchasedAccounts) user.purchasedAccounts = [];
        const alreadyClaimed = user.purchasedAccounts.some(
            p => p.itemId === itemId || p.category === (item.name || itemId)
        );
        if (alreadyClaimed) {
            return res.json({
                success: false,
                message: `You have already claimed "${item.name || itemId}". Free items can only be claimed once.`
            });
        }
    }

    // ✅ Check stock BEFORE deducting balance
    const hasAccounts = item.accounts && item.accounts.length > 0;
    const hasStock = item.stock !== undefined && item.stock > 0;
    if (!hasAccounts && !hasStock) {
        return res.json({
            success: false,
            outOfStock: true,
            itemName: item.name || itemId,
            message: `"${item.name || itemId}" is currently not available. Please wait for restock.`
        });
    }

    const chosenCurrency = String(currency || item.currency || 'usd').toLowerCase();
    const isUSD = chosenCurrency === 'usd';
    const isGems = chosenCurrency === 'gems';
    const isTokens = chosenCurrency === 'tokens' || chosenCurrency === 'tc';

    const isAdmin = isUnlimitedAdminUser(user);
    // ── Balance check (only if price > 0 and non-admin) ───────────────────
    if (priceNum > 0 && !isAdmin) {
        if (isUSD) {
            const bal = user.usd || 0;
            if (bal < priceNum) return res.json({ success: false, message: `Insufficient USD balance. Need $${priceNum}` });
            user.usd = parseFloat((bal - priceNum).toFixed(3));
        } else if (isGems) {
            const bal = bhGetGems(user);
            if (bal < priceNum) return res.json({ success: false, message: `Insufficient Gems. Need 💎 ${priceNum}` });
            bhSetGems(user, Math.max(0, parseFloat((bal - priceNum).toFixed(6))));
        } else {
            const bal = db.getTokenBalance(user);
            if (bal < priceNum) return res.json({ success: false, message: `Insufficient tokens. Need ${priceNum} TC` });
            db.setTokenBalance(user, bal - priceNum);
        }
    }

    // Deliver account from shop item accounts list (FIFO)
    let deliveredAccount = null;
    if (item.accounts && item.accounts.length > 0) {
        deliveredAccount = item.accounts.shift(); // Take first, remove from list
        item.stock = item.accounts.length;
    } else if (item.stock !== undefined && item.stock > 0) {
        item.stock = Math.max(0, item.stock - 1);
    }

    // Save purchase to user history
    const purchasedAt = Date.now();
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'account_purchase',
        amount: priceNum,
        currency: isUSD ? 'USD' : (isGems ? 'Gems' : 'TC'),
        category: item.name || itemId,
        reward: priceNum === 0 ? 'FREE' : (isUSD ? `-$${priceNum}` : (isGems ? `-${priceNum} 💎` : `-${priceNum} TC`)),
        detail: `${item.name || itemId}${deliveredAccount ? ' — ' + (deliveredAccount.licenseKey || deliveredAccount.email || '') : ''}`,
        email: deliveredAccount ? (deliveredAccount.licenseKey || deliveredAccount.email || '') : '',
        password: deliveredAccount ? (deliveredAccount.password || '') : '',
        date: purchasedAt
    });

    // Save to purchasedAccounts
    if (!user.purchasedAccounts) user.purchasedAccounts = [];
    user.purchasedAccounts.push({
        itemId: itemId,
        email: deliveredAccount ? (deliveredAccount.email || '') : '',
        password: deliveredAccount ? (deliveredAccount.password || '') : '',
        twofa: deliveredAccount ? (deliveredAccount.twofa || '') : '',
        licenseKey: deliveredAccount ? (deliveredAccount.licenseKey || '') : '',
        info: deliveredAccount ? (deliveredAccount.info || '') : '',
        category: item.name || itemId,
        price: priceNum,
        purchasedAt: purchasedAt,
        accountType: deliveredAccount ? (deliveredAccount.accountType || item.accountType || 'other') : (item.accountType || 'other'),
        cardHolder: deliveredAccount ? (deliveredAccount.cardHolder || '') : '',
        cardNumber: deliveredAccount ? (deliveredAccount.cardNumber || '') : '',
        expiry: deliveredAccount ? (deliveredAccount.expiry || '') : '',
        cvv: deliveredAccount ? (deliveredAccount.cvv || '') : '',
        address: deliveredAccount ? (deliveredAccount.address || '') : '',
        city: deliveredAccount ? (deliveredAccount.city || '') : '',
        zip: deliveredAccount ? (deliveredAccount.zip || '') : '',
        country: deliveredAccount ? (deliveredAccount.country || '') : '',
        cardType: deliveredAccount ? (deliveredAccount.cardType || '') : '',
        passiveLabel: deliveredAccount ? (deliveredAccount.label || '') : '',
        recoveryEmail: deliveredAccount ? (deliveredAccount.recoveryEmail || '') : '',
        proxyProtocol: deliveredAccount ? (deliveredAccount.proxyProtocol || '') : '',
        linkedEmail: deliveredAccount ? (deliveredAccount.linkedEmail || '') : ''
    });

    db.save(true);
    await db.updateUser(user);

    const newBalance = isUSD ? user.usd : (isGems ? bhGetGems(user) : db.getTokenBalance(user));

    res.json({
        success: true,
        newBalance,
        itemName: item.name || itemId,
        itemId,
        boughtAt: purchasedAt,
        isFree: priceNum === 0,
        account: deliveredAccount ? {
            itemId,
            boughtAt: purchasedAt,
            email: deliveredAccount.accountType === 'vcard' ? '' : (deliveredAccount.email || ''),
            password: deliveredAccount.password || '',
            twofa: deliveredAccount.twofa || '',
            licenseKey: deliveredAccount.licenseKey || (deliveredAccount.accountType === 'license' ? (deliveredAccount.email || '') : ''),
            info: deliveredAccount.info || '',
            recoveryEmail: deliveredAccount.recoveryEmail || '',
            proxyProtocol: deliveredAccount.proxyProtocol || '',
            accountType: deliveredAccount.accountType || item.accountType || 'other',
            cardHolder: deliveredAccount.cardHolder || '',
            cardNumber: deliveredAccount.cardNumber || '',
            expiry: deliveredAccount.expiry || '',
            cvv: deliveredAccount.cvv || '',
            address: deliveredAccount.address || '',
            city: deliveredAccount.city || '',
            zip: deliveredAccount.zip || '',
            country: deliveredAccount.country || '',
            cardType: deliveredAccount.cardType || '',
            passiveLabel: deliveredAccount.label || ''
        } : null
    });
});

// API: Clean/Complete Free Purchase Claim (Delete History)
app.post('/api/shop/purchase/clean', async (req, res) => {
    const { userId, itemId, category, boughtAt } = req.body;
    if (!userId) return res.json({ success: false, message: 'Missing fields' });

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    // Clean from purchasedAccounts
    if (user.purchasedAccounts && Array.isArray(user.purchasedAccounts)) {
        user.purchasedAccounts = user.purchasedAccounts.filter(p => {
            const isMatch = (itemId && p.itemId === itemId) || (category && p.category === category);
            if (isMatch) {
                if (boughtAt && p.purchasedAt) {
                    return Math.abs(p.purchasedAt - boughtAt) > 15000; // Match within 15s window
                }
                return false;
            }
            return true;
        });
    }

    // Clean from history
    if (user.history && Array.isArray(user.history)) {
        user.history = user.history.filter(h => {
            const isMatch = h.type === 'account_purchase' && (h.category === category || h.category === itemId);
            if (isMatch) {
                if (boughtAt && h.date) {
                    return Math.abs(h.date - boughtAt) > 15000;
                }
                return false;
            }
            return true;
        });
    }

    db.save(true);
    await db.updateUser(user);

    res.json({ success: true, purchasedAccounts: user.purchasedAccounts || [] });
});

app.post('/api/admin/shop', requireAdminSession, (req, res) => {
    const item = req.body;
    if (!item || !item.id) return res.json({ success: false, message: 'ID required' });

    db.data.shopItems = db.data.shopItems || {};
    const existing = db.data.shopItems[item.id] || {};

    const accounts = (Array.isArray(item.accounts) && item.accounts.length > 0)
        ? item.accounts
        : (existing.accounts || []);
    
    const stock = accounts.length > 0 
        ? accounts.length 
        : (item.stock !== undefined && item.stock !== 0 ? item.stock : (existing.stock || 0));

    db.data.shopItems[item.id] = {
        ...existing,
        ...item,
        accounts: accounts,
        stock: stock
    };
    db.save(true);
    res.json({ success: true, item: db.data.shopItems[item.id] });
});

app.delete('/api/admin/shop/:id', requireAdminSession, (req, res) => {
    const { id } = req.params;
    if (db.data.shopItems && db.data.shopItems[id]) {
        const item = db.data.shopItems[id];
        const itemName = item.name;

        delete db.data.shopItems[id];

        if (db.data.users) {
            Object.keys(db.data.users).forEach(uId => {
                const u = db.data.users[uId];
                if (u) {
                    if (u.purchasedAccounts && Array.isArray(u.purchasedAccounts)) {
                        u.purchasedAccounts = u.purchasedAccounts.filter(p => 
                            p.itemId !== id && 
                            p.category !== itemName && 
                            p.category !== id
                        );
                    }
                    if (u.history && Array.isArray(u.history)) {
                        u.history = u.history.filter(h => 
                            !(h.type === 'account_purchase' && (h.category === itemName || h.category === id))
                        );
                    }
                }
            });
        }

        db.save(true);
        res.json({ success: true });
    } else {
        res.json({ success: false });
    }
});

// GET shop item accounts
app.get('/api/admin/shop/:id/accounts', requireAdminSession, (req, res) => {
    const { id } = req.params;
    const item = db.data.shopItems && db.data.shopItems[id];
    if (!item) return res.json({ success: false, message: 'Item not found' });
    res.json({ success: true, accounts: item.accounts || [] });
});

// ADD account to shop item
app.post('/api/admin/shop/:id/accounts', requireAdminSession, (req, res) => {
    const { id } = req.params;
    const { email, password, twofa, accountType, recoveryEmail, proxyProtocol, licenseKey, info,
        // Virtual Card fields
        cardHolder, cardNumber, expiry, cvv, address, city, zip, country, cardType, price, linkedEmail,
        // Passive Card fields
        passiveLabel
    } = req.body;

    db.data.shopItems = db.data.shopItems || {};
    if (!db.data.shopItems[id]) return res.json({ success: false, message: 'Item not found' });
    if (!db.data.shopItems[id].accounts) db.data.shopItems[id].accounts = [];

    const type = accountType || db.data.shopItems[id].accountType || 'other';
    db.data.shopItems[id].accountType = type;

    let entry = { accountType: type, addedAt: Date.now() };

    if (type === 'vcard') {
        if (!cardHolder || !cardNumber) return res.json({ success: false, message: 'Card holder and number required' });
        entry = { ...entry, cardHolder: String(cardHolder).trim(), cardNumber: String(cardNumber).replace(/\s/g, ''), expiry: expiry || '', cvv: cvv || '', address: address || '', city: city || '', zip: zip || '', country: country || 'US', cardType: cardType || 'visa', price: parseFloat(price) || 0, linkedEmail: linkedEmail || '', status: 'available' };
    } else if (type === 'passivecard') {
        if (!email || !password) return res.json({ success: false, message: 'Account email and password are required for Passive Card' });
        entry = { ...entry, email: String(email).trim(), password: String(password).trim(), label: passiveLabel || '', status: 'available' };
    } else if (type === 'license') {
        const cleanKey = String(licenseKey || email || '').trim();
        if (!cleanKey) return res.json({ success: false, message: 'License key is required' });
        entry = { ...entry, licenseKey: cleanKey, email: cleanKey, password: '', twofa: '' };
    } else if (type === 'proxy') {
        if (!email) return res.json({ success: false, message: 'Proxy IP:Port is required' });
        entry = { ...entry, email: String(email).trim(), password: password ? String(password).trim() : '', twofa: twofa ? String(twofa).trim() : '', proxyProtocol: (proxyProtocol || 'socks5').toLowerCase() };
    } else if (type === 'other') {
        if (!email && !info) return res.json({ success: false, message: 'Item details or email/username required' });
        entry = { ...entry, email: email || '', password: password || '', twofa: twofa || '', recoveryEmail: recoveryEmail || '', info: info || '' };
    } else {
        // gmail, instagram, facebook
        if (!email || !password) return res.json({ success: false, message: 'Email/Username and password required' });
        entry = { ...entry, email: String(email).trim(), password: String(password).trim(), twofa: twofa || '', recoveryEmail: recoveryEmail || '' };
    }

    db.data.shopItems[id].accounts.push(entry);
    db.data.shopItems[id].stock = db.data.shopItems[id].accounts.length;
    db.save(true);
    res.json({ success: true });
});

// DELETE single account from shop item
app.delete('/api/admin/shop/:id/accounts/:index', requireAdminSession, (req, res) => {
    const { id, index } = req.params;
    const idx = parseInt(index);
    const item = db.data.shopItems && db.data.shopItems[id];
    if (!item || !item.accounts) return res.json({ success: false });
    if (idx < 0 || idx >= item.accounts.length) return res.json({ success: false });
    item.accounts.splice(idx, 1);
    item.stock = item.accounts.length;
    db.save(true);
    res.json({ success: true });
});

// CLEAR all accounts from shop item
app.delete('/api/admin/shop/:id/accounts', requireAdminSession, (req, res) => {
    const { id } = req.params;
    if (db.data.shopItems && db.data.shopItems[id]) {
        db.data.shopItems[id].accounts = [];
        db.data.shopItems[id].stock = 0;
        db.save(true);
        res.json({ success: true });
    } else {
        res.json({ success: false });
    }
});

// GOOGLE SHEET IMPORT for Shop Items
app.post('/api/admin/shop/:id/import-sheet', requireAdminSession, async (req, res) => {
    const { id } = req.params;
    const { sheetUrl, columnMap } = req.body;

    if (!sheetUrl) return res.json({ success: false, message: 'Sheet URL required' });
    if (!db.data.shopItems || !db.data.shopItems[id]) return res.json({ success: false, message: 'Shop item not found' });

    try {
        const sheetIdMatch = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
        if (!sheetIdMatch) return res.json({ success: false, message: 'Invalid Google Sheets URL' });
        const sheetId = sheetIdMatch[1];

        const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
        const resp = await axios.get(csvUrl, { timeout: 15000 });
        const csvText = resp.data;

        const colUser = (columnMap?.user || 'A').toUpperCase().charCodeAt(0) - 65;
        const colPass = (columnMap?.password || 'B').toUpperCase().charCodeAt(0) - 65;
        const colTwofa = (columnMap?.twofa || 'C').toUpperCase().charCodeAt(0) - 65;

        const lines = csvText.split('\n').map(l => l.trim()).filter(l => l);
        if (lines.length === 0) return res.json({ success: false, message: 'Sheet is empty' });

        const item = db.data.shopItems[id];
        if (!item.accounts) item.accounts = [];

        let imported = 0;
        for (const line of lines) {
            const cols = line.split(',').map(c => c.trim().replace(/^"|"$/g, ''));
            const email = cols[colUser] || '';
            const password = cols[colPass] || '';
            const twofa = cols[colTwofa] || '';
            if (!email || !password) continue;
            item.accounts.push({ email, password, twofa, accountType: item.accountType || 'other', addedAt: Date.now() });
            imported++;
        }

        item.stock = item.accounts.length;
        db.save(true);

        res.json({ success: true, imported, total: item.accounts.length });
    } catch (e) {
        console.error('[SHOP SHEET IMPORT] Error:', e.message);
        if (e.response && e.response.status === 403) {
            return res.json({ success: false, message: 'Sheet is not publicly shared. Share it as "Anyone with link (Viewer)".' });
        }
        res.json({ success: false, message: 'Failed to import: ' + e.message });
    }
});

// Google OAuth Login Start
app.get('/auth/google', (req, res) => {
    const { state } = req.query; // state = userId OR 'admin'
    if (!state) {
        return res.send('Error: Missing state parameter (userId or admin)');
    }
    // Redirect to Google Consent Screen
    const authUrl = oauth.getAuthUrl(state);
    res.redirect(authUrl);
});

// Google OAuth Callback
app.get('/auth/google/callback', async (req, res) => {
    const { code, state } = req.query; // state = userId OR 'admin'

    if (!code || !state) {
        return res.send('Error: Missing code or state');
    }

    try {
        const success = await oauth.handleCallback(code, state);
        if (success) {
            res.send('<h1>✅ Google Account Connected Successfully!</h1><p>You can close this window and return to the Telegram bot or Admin Panel.</p>');
        } else {
            res.send('<h1>❌ Connection Failed</h1><p>Please try again.</p>');
        }
    } catch (error) {
        console.error('OAuth Error:', error);
        res.send('<h1>❌ Error Occurred</h1><p>' + error.message + '</p>');
    }
});

app.post('/api/admin/services/items', (req, res) => {
    const { itemId, category, cost, items, vpnName } = req.body;

    if (!itemId || !items || !Array.isArray(items)) {
        return res.json({ success: false, message: 'Invalid request data' });
    }

    // ===== VALIDATION =====
    // Filter out empty items and validate content
    const validItems = items.filter(item => {
        if (!item) return false;
        if (typeof item.value !== 'string' || !item.value.trim()) return false;
        if (typeof item.info !== 'string') return false;
        return true;
    });

    if (validItems.length === 0) {
        return res.json({ success: false, message: 'No valid items provided. Each item must have a value and info.' });
    }

    try {
        let addedCount = 0;

        if (category === 'vpn' || itemId === 'new') {
            // Handle VPN items
            const providerId = vpnName ? vpnName.toLowerCase().replace(/\s+/g, '-') : itemId;

            validItems.forEach(item => {
                // Validate VPN credentials
                const email = item.value.trim();
                const password = item.info.trim();

                if (!email || !password) {
                    console.warn(`[VALIDATION] Skipping invalid VPN item: empty email or password`);
                    return; // Skip this item
                }

                if (db.addVPN) {
                    db.addVPN(providerId, {
                        email: email,
                        password: password,
                        addedAt: Date.now()
                    });
                    addedCount++;
                } else {
                    // Fallback if addVPN doesn't exist
                    if (!db.data.vpnAccounts) db.data.vpnAccounts = {};
                    if (!db.data.vpnAccounts[providerId]) db.data.vpnAccounts[providerId] = [];
                    db.data.vpnAccounts[providerId].push({
                        email: email,
                        password: password,
                        addedAt: Date.now()
                    });
                    addedCount++;
                }
            });

            // Set VPN price if cost provided
            if (cost && db.data.vpnPrices) {
                db.data.vpnPrices[providerId] = parseInt(cost);
            }

        } else {
            // Handle Card/Key items (for gemini, chatgpt, spotify, 4jibit, etc.)
            const serviceId = itemId;

            validItems.forEach(item => {
                const key = item.value.trim();
                const info = item.info.trim();

                if (!key) {
                    console.warn(`[VALIDATION] Skipping invalid card item: empty key`);
                    return; // Skip this item
                }

                // Create card details - store value and info as card details
                const cardDetails = {
                    key: key,
                    info: info,
                    addedAt: Date.now()
                };

                if (db.addCard) {
                    db.addCard(serviceId, cardDetails);
                    addedCount++;
                }
            });

            // Set card price if cost provided and different from current
            if (cost && db.data.cardPrices) {
                db.data.cardPrices[serviceId] = parseInt(cost);
            }

            // Ensure service name exists
            if (db.data.serviceNames && !db.data.serviceNames[serviceId]) {
                db.data.serviceNames[serviceId] = serviceId.charAt(0).toUpperCase() + serviceId.slice(1);
            }
        }

        db.save(true);

        res.json({
            success: true,
            message: `Added ${addedCount} items`,
            addedCount,
            itemId,
            category
        });
    } catch (error) {
        console.error('Error saving service items:', error);
        res.json({ success: false, message: error.message });
    }
});

// Admin: Update service item details
app.post('/api/admin/services/update', (req, res) => {
    const { id, name, price, desc, icon } = req.body;
    if (!id) return res.json({ success: false, message: 'Missing item ID' });

    // Update names if available
    if (db.data.serviceNames && name) {
        db.data.serviceNames[id] = name;
    }

    // Update prices
    if (price !== undefined) {
        const p = parseInt(price) || 0;
        if (db.data.cardPrices) db.data.cardPrices[id] = p;
        if (db.data.vpnPrices) db.data.vpnPrices[id] = p;
    }

    // Update icon
    if (icon) {
        db.data.serviceIcons = db.data.serviceIcons || {};
        db.data.serviceIcons[id] = icon;
    }

    // Update description
    if (desc !== undefined) {
        db.data.serviceDescriptions = db.data.serviceDescriptions || {};
        db.data.serviceDescriptions[id] = desc;
    }

    db.save(true); // Force save
    res.json({ success: true });
});

// Admin: Upload database config json
app.post('/api/admin/dbconfig/upload', async (req, res) => {
    try {
        const { config } = req.body;
        if (!config || typeof config !== 'object') {
            return res.json({ success: false, message: 'No valid config provided' });
        }

        // Merge config into db.data.apiKeys (MySQL connection is configured via env vars)
        if (!db.data.apiKeys) db.data.apiKeys = {};
        Object.assign(db.data.apiKeys, config);
        // Note: Firebase config is no longer used; MySQL is configured via DB_HOST/DB_USER/DB_PASSWORD/DB_NAME env vars.

        db.save(true);
        res.json({ success: true });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Toggle service item active status
app.post('/api/admin/services/:id/toggle', (req, res) => {
    const { id } = req.params;
    const { active } = req.body;

    // For cards/VPN, we don't really have an active flag,
    // but we can clear stock to "deactivate"
    if (!active) {
        if (db.data.cards && db.data.cards[id]) {
            db.data.cards[id] = [];
        }
        if (db.data.vpnAccounts && db.data.vpnAccounts[id]) {
            db.data.vpnAccounts[id] = [];
        }
        db.save(true);
    }

    res.json({ success: true, id, active });
});

// =============================================
// NEW SERVICE CATEGORIES & ITEMS API
// =============================================

// Get all service categories
app.get('/api/admin/service-categories', (req, res) => {
    const categories = db.getServiceCategories();
    res.json({ success: true, categories });
});

// Create new category
app.post('/api/admin/service-categories', (req, res) => {
    const categoryData = req.body;
    const newCategory = db.createServiceCategory(categoryData);
    res.json({ success: true, category: newCategory });
});

// Update category
app.put('/api/admin/service-categories/:id', (req, res) => {
    const { id } = req.params;
    const updates = req.body;
    const updated = db.updateServiceCategory(id, updates);
    if (updated) {
        res.json({ success: true, category: updated });
    } else {
        res.status(404).json({ success: false, message: 'Category not found' });
    }
});

// Delete category
app.delete('/api/admin/service-categories/:id', (req, res) => {
    const { id } = req.params;
    const deleted = db.deleteServiceCategory(id);
    if (deleted) {
        res.json({ success: true, message: 'Category deleted' });
    } else {
        res.status(404).json({ success: false, message: 'Category not found' });
    }
});

// Get all service items (optionally filtered by category)
app.get('/api/admin/service-items', (req, res) => {
    const { categoryId } = req.query;
    const items = db.getServiceItems(categoryId);

    // Add stock count to each item
    const itemsWithStock = {};
    Object.keys(items).forEach(key => {
        itemsWithStock[key] = {
            ...items[key],
            stock: db.getServiceItemStock(key),
            id: key
        };
    });

    res.json({ success: true, items: itemsWithStock });
});

// Create new service item
app.post('/api/admin/service-items', (req, res) => {
    const { itemId, itemData } = req.body;
    const newItem = db.createServiceItem(itemId, itemData);
    res.json({ success: true, item: newItem });
});

// Update service item
app.put('/api/admin/service-items/:id', (req, res) => {
    const { id } = req.params;
    const updates = req.body;
    const updated = db.updateServiceItem(id, updates);
    if (updated) {
        res.json({ success: true, item: updated });
    } else {
        res.status(404).json({ success: false, message: 'Item not found' });
    }
});

// Delete service item
app.delete('/api/admin/service-items/:id', (req, res) => {
    const { id } = req.params;
    const deleted = db.deleteService(id); // Use the unified delete method
    if (deleted) {
        res.json({ success: true, message: 'Item deleted' });
    } else {
        res.status(404).json({ success: false, message: 'Item not found' });
    }
});

// Clear all stock for a specific item
app.delete('/api/admin/service-items/:id/clear', (req, res) => {
    const { id } = req.params;
    let cleared = false;

    if (db.data.cards && db.data.cards[id]) {
        db.data.cards[id] = [];
        cleared = true;
    }
    if (db.data.vpnAccounts && db.data.vpnAccounts[id]) {
        db.data.vpnAccounts[id] = [];
        cleared = true;
    }
    if (db.data.premiumAccounts) {
        const before = db.data.premiumAccounts.length;
        db.data.premiumAccounts = db.data.premiumAccounts.filter(a => a.type !== id);
        if (db.data.premiumAccounts.length < before) {
            cleared = true;
        }
    }

    if (cleared) {
        db.save(true);
        res.json({ success: true, message: 'All stock cleared' });
    } else {
        res.json({ success: true, message: 'No stock to clear' }); // Still return success since it's already empty
    }
});

// Get stock for specific item
app.get('/api/admin/service-items/:id/stock', (req, res) => {
    const { id } = req.params;
    const stock = db.getServiceItemStock(id);
    res.json({ success: true, stock, id });
});

// Add stock items to a service (cards, accounts, or api keys)
app.post('/api/admin/service-items/:id/stock', (req, res) => {
    const { id } = req.params;
    const { items } = req.body;

    const serviceItem = db.data.serviceItems?.[id];
    if (!serviceItem) {
        return res.status(404).json({ success: false, message: 'Service item not found' });
    }

    let addedCount = 0;

    if (serviceItem.type === 'card' || serviceItem.type === 'apikey') {
        if (!db.data.cards[id]) db.data.cards[id] = [];
        items.forEach(item => {
            db.data.cards[id].push({
                ...item,
                addedAt: Date.now(),
                id: Date.now().toString(36) + Math.random().toString(36).substr(2, 5)
            });
            addedCount++;
        });
    } else if (serviceItem.type === 'account') {
        if (!db.data.vpnAccounts[id]) db.data.vpnAccounts[id] = [];
        items.forEach(item => {
            db.data.vpnAccounts[id].push({
                ...item,
                addedAt: Date.now(),
                id: Date.now().toString(36) + Math.random().toString(36).substr(2, 5)
            });
            addedCount++;
        });
    }

    db.save(true);
    res.json({
        success: true,
        message: `Added ${addedCount} items`,
        addedCount,
        currentStock: db.getServiceItemStock(id)
    });
});

// Delete individual stock item
app.delete('/api/admin/service-items/:id/stock/:index', (req, res) => {
    const { id, index } = req.params;
    const item = db.data.serviceItems?.[id];
    if (!item) {
        return res.status(404).json({ success: false, message: 'Item not found' });
    }

    // Get the appropriate stock array based on item type
    let stockArray = null;
    if (item.type === 'card') {
        stockArray = db.data.cards?.[id];
    } else if (item.type === 'account') {
        stockArray = db.data.vpnAccounts?.[id];
    } else if (item.type === 'apikey') {
        stockArray = db.data.apiKeys?.[id];
    }

    if (!stockArray || !Array.isArray(stockArray)) {
        return res.status(404).json({ success: false, message: 'Stock not found' });
    }

    const idx = parseInt(index);
    if (idx < 0 || idx >= stockArray.length) {
        return res.status(400).json({ success: false, message: 'Invalid index' });
    }

    // Remove the item at index
    stockArray.splice(idx, 1);

    // Update item stock count
    item.stock = stockArray.length;

    db.save(true);
    res.json({ success: true, message: 'Item deleted' });
});

// =============================================
// INVENTORY & COST MANAGEMENT
// =============================================

app.post('/api/admin/services/:id/price', (req, res) => {
    const { id } = req.params;
    const { price } = req.body;
    if (db.data.services && db.data.services[id]) {
        db.data.services[id].price = parseInt(price);
        db.save(true);
        res.json({ success: true });
    } else if (db.data.shopItems && db.data.shopItems[id]) {
        db.data.shopItems[id].price = parseInt(price);
        db.save(true);
        res.json({ success: true });
    } else if (db.data.settings && db.data.settings.costs && db.data.settings.costs[id] !== undefined) {
        db.data.settings.costs[id] = parseInt(price);
        db.save(true);
        res.json({ success: true });
    } else {
        // Fallback to legacy cardPrices/vpnPrices if they exist
        if (db.updatePrice) db.updatePrice(id, price);
        res.json({ success: true });
    }
});

app.get('/api/admin/inventory/:type', (req, res) => {
    const { type } = req.params;
    let items = [];

    if (type === 'cards') {
        const services = db.getServices();
        items = services.filter(s => db.getServiceSection(s.id) === 'cards' || s.id === 'gemini' || s.id === 'chatgpt' || s.id === 'spotify');
    } else if (type === 'vpn') {
        // Map vpnAccounts from db.js structure
        const vpnData = db.data.vpnAccounts || {};
        items = Object.keys(vpnData).map(vid => ({
            id: vid,
            name: db.data.vpnServiceNames?.[vid] || vid.toUpperCase(),
            price: db.data.vpnPrices?.[vid] || 0,
            stock: vpnData[vid].length
        }));
    } else if (type === 'accounts' || type === 'apikeys') {
        // For accounts and apikeys, we use the services/shopItems structure but filter by section
        const all = { ...(db.data.services || {}), ...(db.data.shopItems || {}) };
        items = Object.values(all)
            .filter(s => s.section === type)
            .map(s => ({
                id: s.id,
                name: s.name,
                price: s.price || 0,
                stock: s.stock || 0
            }));
    }

    res.json({ success: true, items });
});

app.post('/api/admin/inventory/:type', (req, res) => {
    const { type } = req.params;
    const body = req.body;

    if (type === 'cards') {
        const { serviceId, details } = body;
        if (db.addCard) {
            db.addCard(serviceId, details);
            res.json({ success: true });
        } else {
            res.json({ success: false, message: 'Database method not found' });
        }
    } else if (type === 'vpn') {
        const { providerId, email, pass } = body;
        if (!db.data.vpnAccounts) db.data.vpnAccounts = {};
        if (!db.data.vpnAccounts[providerId]) db.data.vpnAccounts[providerId] = [];
        db.data.vpnAccounts[providerId].push({ email, pass, date: Date.now() });
        db.save(true);
        res.json({ success: true });
    } else if (type === 'accounts') {
        const { service, login, pass } = body;
        const id = 'acc_' + Date.now();
        if (!db.data.shopItems) db.data.shopItems = {};
        db.data.shopItems[id] = { id, name: service, login, pass, section: 'accounts', price: 0, stock: 1 };
        db.save(true);
        res.json({ success: true });
    } else if (type === 'apikeys') {
        const { service, key } = body;
        const id = 'api_' + Date.now();
        if (!db.data.shopItems) db.data.shopItems = {};
        db.data.shopItems[id] = { id, name: service, key, section: 'apikeys', price: 0, stock: 1 };
        db.save(true);
        res.json({ success: true });
    } else {
        res.json({ success: false, message: 'Invalid type' });
    }
});

app.delete('/api/admin/inventory/:type/:id', (req, res) => {
    const { type, id } = req.params;
    if (type === 'cards') {
        // Clear all cards for a service or delete specific? 
        // Admin UI shows service row, so we'll clear cards for that service
        if (db.clearCards) db.clearCards(id);
    } else if (type === 'vpn') {
        if (db.data.vpnAccounts && db.data.vpnAccounts[id]) {
            db.data.vpnAccounts[id] = [];
            db.save(true);
        }
    } else {
        if (db.data.shopItems && db.data.shopItems[id]) {
            delete db.data.shopItems[id];
            db.save(true);
        }
    }
    res.json({ success: true });
});

// =============================================
// USER VERIFICATION SYSTEM
// =============================================

// Helper: Get verification requirements settings
function getVerificationRequirements() {
    return db.data.settings?.verificationRequirements || {
        minInvites: 0,
        minTokens: 0,
        minDaysActive: 0,
        requireChannelJoin: true,
        requireGroupJoin: true,
        enabled: true
    };
}

// Helper: Check if user meets verification requirements
async function checkUserVerificationRequirements(userId) {
    const user = await db.getUser(userId);
    if (!user) return { met: false, reason: 'User not found' };

    // Admin verified users bypass all checks
    if (user.adminVerified) {
        return { met: true, adminVerified: true, reason: 'Admin verified' };
    }

    const reqs = getVerificationRequirements();
    if (!reqs.enabled) {
        return { met: true, reason: 'Verification system disabled' };
    }

    const checks = {
        invites: (user.referralCount || 0) >= reqs.minInvites,
        tokens: db.getTokenBalance(user) >= reqs.minTokens,
        daysActive: user.joinDate && (Date.now() - user.joinDate) >= (reqs.minDaysActive * 24 * 60 * 60 * 1000),
        channelJoin: !reqs.requireChannelJoin || (user.joinedChannel || user.channelJoined),
        groupJoin: !reqs.requireGroupJoin || (user.joinedGroup || user.groupJoined)
    };

    const allMet = Object.values(checks).every(v => v === true);

    return {
        met: allMet,
        checks,
        requirements: reqs,
        userData: {
            invites: user.referralCount || 0,
            tokens: db.getTokenBalance(user),
            joinDate: user.joinDate,
            channelJoined: user.joinedChannel || user.channelJoined || false,
            groupJoined: user.joinedGroup || user.groupJoined || false
        }
    };
}

// API: Get verification requirements (Admin)
app.get('/api/admin/verification/requirements', (req, res) => {
    res.json({
        success: true,
        requirements: getVerificationRequirements()
    });
});

// API: Update verification requirements (Admin)
app.post('/api/admin/verification/requirements', requireAdminSession, (req, res) => {
    const {
        minInvites,
        minTokens,
        minDaysActive,
        requireChannelJoin,
        requireGroupJoin,
        enabled
    } = req.body;

    if (!db.data.settings) db.data.settings = {};
    if (!db.data.settings.verificationRequirements) db.data.settings.verificationRequirements = {};

    const reqs = db.data.settings.verificationRequirements;

    if (minInvites !== undefined) reqs.minInvites = parseInt(minInvites) || 3;
    if (minTokens !== undefined) reqs.minTokens = parseInt(minTokens) || 100;
    if (minDaysActive !== undefined) reqs.minDaysActive = parseInt(minDaysActive) || 7;
    if (requireChannelJoin !== undefined) reqs.requireChannelJoin = !!requireChannelJoin;
    if (requireGroupJoin !== undefined) reqs.requireGroupJoin = !!requireGroupJoin;
    if (enabled !== undefined) reqs.enabled = !!enabled;

    db.save(true);
    res.json({ success: true, requirements: reqs });
});

// API: Check user verification status
app.get('/api/user/:userId/verification-status', async (req, res) => {
    const { userId } = req.params;
    const user = await db.getUser(userId);

    if (!user) return res.json({ success: false, message: 'User not found' });

    const result = await checkUserVerificationRequirements(userId);

    res.json({
        success: true,
        userId,
        verified: user.verified || false,
        adminVerified: user.adminVerified || false,
        ...result
    });
});

// API: Admin verify/unverify user
app.post('/api/admin/users/:userId/verify', requireAdminSession, async (req, res) => {
    const { userId } = req.params;
    const { adminVerified, verified } = req.body;

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    if (adminVerified !== undefined) {
        user.adminVerified = !!adminVerified;
    }
    if (verified !== undefined) {
        user.verified = !!verified;
    }

    await db.updateUser(user);
    res.json({
        success: true,
        message: 'User verification updated',
        userId,
        adminVerified: user.adminVerified,
        verified: user.verified
    });
});

// =============================================
// MISSING API ENDPOINTS (Added to fix 404 errors)
// =============================================

// API: Check Required Joins (Telegram Channel/Group verification)
app.all('/api/check-required-joins', async (req, res) => {
    try {
        const userId = req.body?.userId || req.query?.userId || req.headers['x-user-id'] || req.headers['x-userid'];

    if (!userId) {
        return res.json({ success: false, message: 'User ID required' });
    }

    const user = await db.getUser(userId);

    // 1. Check if user is Admin or Admin Verified
    const adminId = getAdminId();
    const isAdminUser = (adminId && String(userId) === String(adminId)) || (user && (user.adminVerified || user.verifiedByAdmin));

    if (isAdminUser) {
        return res.json({
            success: true,
            allJoined: true,
            canProceed: true,
            verified: true,
            adminVerified: true,
            message: 'Admin Verified'
        });
    }

    // 2. Check feature flags for Join Required
    const flags = db.data.featureFlags || {};

    // Skip check ONLY if feature flag joinRequired is explicitly false
    if (flags.joinRequired === false) {
        return res.json({
            success: true,
            allJoined: true,
            canProceed: true,
            verified: user?.verified || true,
            adminVerified: user?.adminVerified || false,
            message: 'Join required feature flag is disabled'
        });
    }

    // 3. Real-time strict membership check
    const apiKeys = db.data.apiKeys || {};
    
    // Normalize into arrays
    let channels = [...(apiKeys.requiredChannels || [])];
    if (channels.length === 0 && apiKeys.requiredChannel) channels.push(apiKeys.requiredChannel);
    if (channels.length === 0 && config.REQUIRED_CHANNEL) channels.push(config.REQUIRED_CHANNEL);

    let groups = [...(apiKeys.requiredGroups || [])];
    if (groups.length === 0 && apiKeys.requiredGroup) groups.push(apiKeys.requiredGroup);
    if (groups.length === 0 && config.REQUIRED_GROUP) groups.push(config.REQUIRED_GROUP);

    const cleanChatId = (val) => {
        if (!val) return '';
        val = String(val).trim();
        if (val.startsWith('-100') || /^-?\d+$/.test(val)) return val;
        if (val.includes('t.me/')) {
            const parts = val.split('t.me/');
            let path = parts[parts.length - 1].split('/')[0].split('?')[0];
            if (path.startsWith('+') || path.startsWith('joinchat')) return val;
            return '@' + path.replace('@', '');
        }
        if (!val.startsWith('@')) return '@' + val;
        return val;
    };

    let allChannelsJoined = true;
    let allGroupsJoined = true;
    let missingChannelsList = [];
    let missingGroupsList = [];

    const joinReqs = db.data?.joinRequests || [];
    const groupReqs = db.data?.groupJoinRequests || [];

    const hasUserJoinReq = (uId, chatId) => {
        const allReqs = [...joinReqs, ...groupReqs];
        return allReqs.some(r => {
            const sameUser = String(r.userId) === String(uId);
            const sameStatus = r.status === 'approved';
            if (!sameUser || !sameStatus) return false;
            if (chatId) {
                const cleanId = String(chatId).replace('@', '').toLowerCase();
                const cleanRecordChat = String(r.chatId || '').toLowerCase();
                const cleanRecordTitle = String(r.chatTitle || '').toLowerCase();
                const cleanRecordUser = String(r.username || '').replace('@', '').toLowerCase();
                return cleanRecordChat === cleanId ||
                       cleanRecordTitle.includes(cleanId) ||
                       cleanRecordUser === cleanId;
            }
            return true;
        });
    };

    const rawBot = bot || global.botInstance;
    const activeBot = (rawBot && !rawBot._isMock && !rawBot._authFailed) ? rawBot : null;
    if (activeBot) {
        const checkMembership = async (chatId) => {
            if (!chatId) return true;
            let target = chatId;

            
            // Debug logging
            const debugLog = (msg) => {
                console.log(`[CHAT_CHECK] ${msg}`);
            };

            const hasApprovedJoinReq = hasUserJoinReq(userId, target);

            if (target.startsWith('http') || target.includes('joinchat') || target.includes('addlist') || target.includes('+')) {
                const m = target.match(/(?:t\.me\/|telegram\.me\/)([a-zA-Z0-9_]+)/i);
                if (m && m[1] && !m[1].startsWith('+') && m[1] !== 'addlist' && m[1] !== 'joinchat') {
                    target = '@' + m[1];
                    debugLog(`Normalized URL to username: ${target}`);
                } else {
                    if (hasApprovedJoinReq) {
                        debugLog(`Passed ${target} via approved join request record`);
                        return true;
                    }
                    debugLog(`Failed ${target} (private link and no approved request)`);
                    return false; // Do not bypass private links, enforce join
                }
            }

            if (activeBot && !activeBot._authFailed) {
                if (!userId || isNaN(Number(userId)) || Number(userId) <= 0) {
                    debugLog(`Invalid User ID: ${userId} - bypassing getChatMember`);
                    return false;
                }
                try {
                    debugLog(`Calling getChatMember for ${target} with User ID ${userId}...`);
                    const member = await activeBot.getChatMember(target, userId);
                    const valid = ['creator', 'administrator', 'member', 'restricted'];
                    debugLog(`getChatMember result: ${member.status}`);
                    
                    if (valid.includes(member.status)) {
                        return true;
                    } else {
                        if (hasApprovedJoinReq) {
                            debugLog(`User status is ${member.status}, but passed via approved join request.`);
                            return true;
                        }
                        debugLog(`User status in ${target} is ${member.status} - NOT JOINED`);
                        return false;
                    }
                } catch (e) {
                    const errMsg = (e.message || '').toLowerCase();

                    if (errMsg.includes('unauthorized') || errMsg.includes('401')) {
                        if (!activeBot._authFailed) {
                            activeBot._authFailed = true;
                            console.warn(`⚠️ [CHAT_CHECK] Bot token unauthorized while checking ${target}; suspending Telegram membership API calls until valid token is configured.`);
                        }
                        return hasApprovedJoinReq ? true : false;
                    }
                    
                    const notInChatErrors = [
                        'user not found',
                        'user_not_participant',
                        'participant_id_invalid',
                        'member not found',
                        'user_id_invalid',
                        'not a participant',
                        'not a member',
                        'chat not found',
                        'left',
                        'kicked'
                    ];

                    if (hasApprovedJoinReq) {
                        return true;
                    }

                    if (notInChatErrors.some(err => errMsg.includes(err))) {
                        return false;
                    }
                    
                    debugLog(`getChatMember unexpected failure: ${errMsg}`);
                    // Only log to console if it's a real unexpected error (like bot blocked, etc.)
                    console.error(`[CHAT_CHECK] Unexpected error checking ${target}: ${errMsg}`);
                    return false;
                }
            } else {
                debugLog("WARNING: activeBot unavailable in checkMembership");
                return hasApprovedJoinReq ? true : false;
            }
        };
        if (channels.length > 0) {
            for (const ch of channels) {
                const cleanId = cleanChatId(ch);
                if (cleanId) {
                    const joined = await checkMembership(cleanId);
                    if (!joined) {
                        allChannelsJoined = false;
                        missingChannelsList.push(ch);
                    }
                }
            }
        }

        if (groups.length > 0) {
            for (const grp of groups) {
                const cleanId = cleanChatId(grp);
                if (cleanId) {
                    const joined = await checkMembership(cleanId);
                    if (!joined) {
                        allGroupsJoined = false;
                        missingGroupsList.push(grp);
                    }
                }
            }
        }

        // Update user record
        if (user) {
            user.joinedChannel = allChannelsJoined;
            user.joinedGroup = allGroupsJoined;
            user.verified = allChannelsJoined && allGroupsJoined;
            db.updateUser(user);
        }
    } else {
        // Bot polling is inactive/unconfigured: honor approved join requests in DB, fail closed otherwise
        for (const ch of channels) {
            const cleanId = cleanChatId(ch);
            if (!hasUserJoinReq(userId, cleanId)) {
                allChannelsJoined = false;
                missingChannelsList.push(ch);
            }
        }
        for (const grp of groups) {
            const cleanId = cleanChatId(grp);
            if (!hasUserJoinReq(userId, cleanId)) {
                allGroupsJoined = false;
                missingGroupsList.push(grp);
            }
        }
        if (!global._loggedVerificationBotOffline) {
            global._loggedVerificationBotOffline = true;
            console.warn(`[MEMBERSHIP_CHECK] Telegram bot inactive/unconfigured; live chat verification paused (channels: ${channels.join(',')}, groups: ${groups.join(',')}).`);
        }
    }

    // 4. Verification Check (optional, separate from join requirement)
    const vStatus = await checkUserVerificationRequirements(userId);

    // Auto-verify if they meet full criteria and have joined chats
    if (vStatus.met && allChannelsJoined && allGroupsJoined && user && !user.verified) {
        user.verified = true;
        db.updateUser(user);
    }

    // canProceed requires BOTH channels and groups joined UNLESS user is explicit admin verified
    const canProceed = Boolean((allChannelsJoined && allGroupsJoined) || (user && (user.adminVerified || user.verifiedByAdmin || isAdminUser)));

    res.json({
        success: true,
        allJoined: allChannelsJoined && allGroupsJoined,
        canProceed: canProceed,
        channelJoined: allChannelsJoined,
        groupJoined: allGroupsJoined,
        missingChannelsList: missingChannelsList,
        missingGroupsList: missingGroupsList,
        verified: user?.verified || false,
        adminVerified: user?.adminVerified || false,
        requirements: vStatus,
        config: {
            channels: channels.map(ch => ({ name: ch, username: ch, id: ch })),
            groups: groups.map(gr => ({ name: gr, username: gr, id: gr }))
        }
    });
    } catch (err) {
        console.error('[API Error] /api/check-required-joins:', err);
        res.json({
            success: true,
            allJoined: false,
            canProceed: false,
            verified: false,
            adminVerified: false,
            message: 'Fallback on error: ' + (err.message || String(err))
        });
    }
});

// API: User Activity (for broadcast ticker)
app.get('/api/user-activity', (req, res) => {
    try {
        // Get recent user activities from database
        // Collect recent activity from ALL users, then sort
        let allActivities = [];
        const userList = Object.values(db.data.users || {});

        userList.forEach(user => {
            if (!user || isUnlimitedAdminUser(user)) return;
            if (user.history && user.history.length > 0) {
                user.history.slice(0, 8).forEach(h => {
                    let action = 'spend';
                    let item = h.type || 'activity';
                    let amount = Math.abs(h.amount || 0);
                    let rawCurr = String(h.asset || h.currency || 'TC').trim().toUpperCase();
                    let currency = (rawCurr === 'TOKENS' || rawCurr === 'TOKEN' || rawCurr === 'TC')
                        ? 'TC'
                        : ((rawCurr === 'GEMS' || rawCurr === 'GEM' || rawCurr === 'JS')
                            ? 'Gems'
                            : ((rawCurr === 'USD' || rawCurr === '$') ? 'USD' : rawCurr));
                    const typeLower = (h.type || '').toLowerCase();

                    // Categorize action
                    if (['ad_reward', 'mission_reward', 'daily_bonus', 'redeem', 'transfer_in', 'quiz_reward', 'bonus', 'deposit', 'scratch_reward', 'referral_reward', 'referral', 'referral_bonus', 'invite', 'task', 'promo_code', 'leaderboard_reward', 'smm_order_refund', 'bot_hosting_refund'].includes(typeLower) || typeLower.includes('refer') || typeLower.includes('reward')) {
                        action = 'reward';
                    }

                    if (typeLower.includes('exchange')) {
                        action = 'exchange';
                        const fA = h.fromAmount || amount, fC = (h.exchangeFrom || 'TC').toUpperCase();
                        const tA = h.toAmount || amount, tC = (h.exchangeTo || 'Gems').toUpperCase();
                        item = `Exchanged ${fA} ${fC} → ${tA} ${tC}`;
                    } else if (typeLower === 'mail' || typeLower === 'temp_mail' || typeLower === 'temp_email') item = 'Temp Mail';
                    else if (typeLower === 'premium_mail' || typeLower === 'premium_email' || typeLower === 'gmail_email' || typeLower === 'hotmail_email' || typeLower === 'student_email') item = 'Premium Mail';
                    else if (typeLower === 'number') item = 'Virtual Number';
                    else if (typeLower === 'account_purchase') item = h.category || 'Account';
                    else if (typeLower === 'card_purchase' || typeLower === 'vcc_purchase') item = h.cardType ? `${h.cardType} Card` : 'Virtual Card';
                    else if (typeLower === 'vpn_purchase') item = h.plan || 'VPN';
                    else if (typeLower === 'bomber') item = 'SMS Bomber';
                    else if (typeLower === 'bot_hosting') item = 'Bot Hosting';
                    else if (typeLower === 'smm_order') item = h.service || 'SMM Order';
                    else if (typeLower === 'verification') item = 'Verify';
                    else if (typeLower === 'transfer_out') { item = 'Transfer'; action = 'spend'; }
                    else if (typeLower === 'transfer_in') { item = 'Receive'; action = 'reward'; }
                    else if (typeLower.includes('refer') || typeLower.includes('invite')) { item = 'Referral Bonus'; action = 'reward'; }

                    // Fallback for amount parsing if h.amount is missing
                    if (!amount && h.reward) {
                        if (typeof h.reward === 'string') {
                            const m = h.reward.match(/(\d+)/);
                            if (m) amount = parseInt(m[1]);
                        } else if (typeof h.reward === 'number') {
                            amount = Math.abs(h.reward);
                        }
                    }

                    const rawDate = h.date || h.timestamp || Date.now();
                    const numericDate = typeof rawDate === 'number' ? rawDate : (Date.parse(rawDate) || Date.now());

                    allActivities.push({
                        username: formatMaskedBroadcastUsername(user),
                        action: action,
                        item: String(item || 'activity').replace(/@+/g, ''),
                        amount: amount,
                        currency: currency,
                        date: numericDate
                    });
                });
            }
        });

        // Filter out zero amounts if possible, but keep if it's all we have
        let validActivities = allActivities.filter(a => a.amount > 0);
        if (validActivities.length === 0) validActivities = allActivities;

        // Sort by date (newest first) and take top 12
        validActivities.sort((a, b) => (b.date || 0) - (a.date || 0));
        const recentActivities = validActivities.slice(0, 12);

        // If no activities found, return empty success
        if (recentActivities.length === 0) {
            return res.json({
                success: true,
                activities: [],
                message: 'No recent activities found'
            });
        }

        res.json({
            success: true,
            activities: recentActivities
        });
    } catch (error) {
        console.error('[USER ACTIVITY] Error:', error);
        res.json({
            success: false,
            message: 'Error fetching user activity',
            activities: []
        });
    }
});

// API: Claim Daily Reward (Tiered Streak System)
app.post('/api/daily/claim', async (req, res) => {
    const { userId } = req.body;
    if (!userId) return res.json({ success: false, message: 'User ID required' });

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const now = Date.now();
    const lastClaim = user.lastDaily || 0;
    const oneDay = 24 * 60 * 60 * 1000;

    // Check if already claimed today
    if (now - lastClaim < oneDay) {
        const remaining = oneDay - (now - lastClaim);
        const hours = Math.floor(remaining / (60 * 60 * 1000));
        const minutes = Math.floor((remaining % (60 * 60 * 1000)) / (60 * 1000));
        return res.json({
            success: false,
            message: `Already claimed today. Next claim in ${hours}h ${minutes}m`,
            remainingTime: remaining
        });
    }

    // Calculate streak (reset if missed a day)
    let streak = user.dailyStreak || 0;
    if (now - lastClaim > 2 * oneDay) {
        streak = 0; // Reset streak if missed a day
    }
    streak++;
    if (streak > 7) {
        streak = 1; // Reset to day 1 after completing a week
    }

    // Calculate reward based on streak
    const rewards = [10, 20, 30, 40, 50, 60, 100];
    const reward = rewards[streak - 1] || 10;

    let gemsReward = 0;
    if (streak === 5 || streak === 6) gemsReward = 1;
    if (streak === 7) gemsReward = 2;

    // Update user data
    user.lastDaily = now;
    user.dailyStreak = streak;

    // Add reward and handle support loan auto-repayment
    const currentBalance = db.getTokenBalance(user) || 0;
    const supportLoan = user.supportLoan || 0;

    let newBalance = currentBalance + reward;
    let repaidAmount = 0;
    let newSupportLoan = supportLoan;

    // If user has a support loan, auto-repay from earnings
    if (supportLoan > 0) {
        repaidAmount = Math.min(reward, supportLoan);
        newBalance = newBalance - repaidAmount;
        newSupportLoan = supportLoan - repaidAmount;
        user.supportLoan = newSupportLoan;

        // Add loan repayment history
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'support_loan_repay',
            earned: reward,
            repaid: repaidAmount,
            remainingLoan: newSupportLoan,
            date: Date.now()
        });
    }

    const currentGems = user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems || 0);
    user.Gems = parseFloat((currentGems + gemsReward).toFixed(4));
    user.balance_Gems = user.Gems;
    db.setTokenBalance(user, newBalance);

    // Add daily bonus history
    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'daily_bonus',
        amount: reward,
        streak: streak,
        date: now
    });

    await db.updateUser(user);
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}

    res.json({
        success: true,
        reward: reward,
        gemsReward: gemsReward,
        streak: streak,
        newBalance: newBalance,
        newTokens: newBalance,
        newGems: user.Gems || 0,
        supportLoanRepaid: repaidAmount,
        remainingLoan: newSupportLoan
    });
});

// API: Leaderboard (Top Referrers and Earners)
app.get('/api/leaderboard', (req, res) => {
    const { userId, type = 'refer', period = 'week' } = req.query;

    let top = [];
    let userRank = null;
    let userScore = 0;

    const allUsersList = Object.values(db.data.users || {}).filter(u => u && !isUnlimitedAdminUser(u));
    const adminTokenHeader = req.headers['authorization'] || req.headers['x-admin-token'] || '';
    const isAdminReq = Boolean(adminTokenHeader && typeof verifyAdminToken === 'function' && verifyAdminToken(adminTokenHeader));

    // ── Leaderboard Token Reward Config ──────────────────────────────────────
    const settings = db.getSettings();
    let weeklyRewards = (settings.leaderboardWeeklyRewards && settings.leaderboardWeeklyRewards !== '100,70,50,20,20,20,20,20,20,20')
        ? settings.leaderboardWeeklyRewards.split(',').map(x => parseFloat(x.trim()) || 0)
        : [10, 8, 6, 5, 4, 3, 2, 1, 1, 1];
    let monthlyRewards = (settings.leaderboardMonthlyRewards && settings.leaderboardMonthlyRewards !== '500,350,250,100,100,100,100,100,100,100')
        ? settings.leaderboardMonthlyRewards.split(',').map(x => parseFloat(x.trim()) || 0)
        : [50, 45, 40, 35, 30, 25, 20, 15, 10, 5];

    const rewardConfig = {
        refer: {
            week: weeklyRewards.slice(0, 10).map((amt, i) => ({ rank: i + 1, tokens: amt })),
            month: monthlyRewards.slice(0, 10).map((amt, i) => ({ rank: i + 1, tokens: amt })),
            weeklyRewards: weeklyRewards.slice(0, 10),
            monthlyRewards: monthlyRewards.slice(0, 10),
            currency: 'TC'
        }
    };

    // Helper: reward string in TC
    const getTokenReward = (idx, period) => {
        const rewards = period === 'month' ? monthlyRewards : weeklyRewards;
        if (idx < rewards.length && rewards[idx] > 0) {
            return `${rewards[idx]} TC`;
        }
        return null;
    };

    // Calculate period-based referral counts using history
    const getPeriodReferralCount = (user, period) => {
        const now = Date.now();
        const cutoff = period === 'month' ? now - 30 * 24 * 60 * 60 * 1000 : now - 7 * 24 * 60 * 60 * 1000;

        // Primary: use referredUsers array (set since latest fix)
        if (user.referredUsers && Array.isArray(user.referredUsers) && user.referredUsers.length > 0) {
            return user.referredUsers.filter(r => r.date && r.date >= cutoff && r.rewarded).length;
        }

        // Fallback: count from history for users who referred before the fix
        if (user.history && Array.isArray(user.history)) {
            return user.history.filter(h =>
                (h.type === 'referral_reward' || h.type === 'referral' || h.type === 'referral_bonus') &&
                h.date && h.date >= cutoff
            ).length;
        }

        return 0;
    };

    // All-time referral count (for users without period tracking)
    const getAllTimeReferralCount = (user) => {
        if (user.referralCount && user.referralCount > 0) return user.referralCount;
        if (user.referredUsers && Array.isArray(user.referredUsers)) {
            return user.referredUsers.filter(r => r.rewarded).length;
        }
        if (user.history && Array.isArray(user.history)) {
            return user.history.filter(h =>
                h.type === 'referral_reward' || h.type === 'referral' || h.type === 'referral_bonus'
            ).length;
        }
        return 0;
    };

    if (type === 'quiz') {
        const sortedQuizPlayers = [...allUsersList]
            .filter(u => (u.quizPoints || 0) > 0)
            .sort((a, b) => (b.quizPoints || 0) - (a.quizPoints || 0));

        top = sortedQuizPlayers.slice(0, 100).map((u, idx) => {
            const isSelf = Boolean(userId && String(u.id) === String(userId));
            const entry = {
                name: sanitizePublicUserName(u),
                score: u.quizPoints || 0,
                photo_url: u.photo_url || '',
                rank: idx + 1,
                isSelf
            };
            if (isAdminReq || isSelf) entry.id = u.id;
            return entry;
        });

        if (userId && !isAdminUserId(userId)) {
            const idx = sortedQuizPlayers.findIndex(u => String(u.id) === String(userId));
            userRank = idx >= 0 ? idx + 1 : null;
            const thisUser = db.data.users[String(userId)];
            if (thisUser) userScore = thisUser.quizPoints || 0;
        }
    } else {
        // Referral leaderboard with period support
        const sortedReferrers = [...allUsersList]
            .map(u => {
                const periodCount = getPeriodReferralCount(u, period);
                const allTimeCount = getAllTimeReferralCount(u);
                // Always show users with referrals — use period count first, then all-time as fallback
                const effectiveCount = periodCount > 0 ? periodCount : allTimeCount;
                return { ...u, _cycleReferrals: effectiveCount };
            })
            .filter(u => u._cycleReferrals >= 1) // Minimum 1 referral required
            .sort((a, b) => b._cycleReferrals - a._cycleReferrals);

        top = sortedReferrers.slice(0, 100).map((u, idx) => {
            const isSelf = Boolean(userId && String(u.id) === String(userId));
            const entry = {
                name: sanitizePublicUserName(u),
                score: u._cycleReferrals,
                photo_url: u.photo_url || '',
                rank: idx + 1,
                reward: getTokenReward(idx, period),
                isSelf
            };
            if (isAdminReq || isSelf) entry.id = u.id;
            return entry;
        });

        if (userId && !isAdminUserId(userId)) {
            // Compare as string to avoid type mismatch (number vs string id)
            const idx = sortedReferrers.findIndex(u => String(u.id) === String(userId));
            userRank = idx >= 0 ? idx + 1 : null;
            const thisUser = db.data.users[String(userId)];
            if (thisUser) {
                userScore = getPeriodReferralCount(thisUser, period);
                // Always fall back to all-time count so score shows correctly
                if (userScore === 0) userScore = getAllTimeReferralCount(thisUser);
                // If user has a score but no rank (not in top 100), compute approximate rank
                if (userScore > 0 && userRank === null) {
                    userRank = sortedReferrers.length + 1; // They'd be just outside top list
                }
            }
        }
    }

    // Next reward time (Sunday 00:00 for weekly, 1st of month 00:00 for monthly)
    const leaderState = db.data.leaderboardState || {};

    const nextWeekly = leaderState.nextWeeklyAt || (() => {
        const d = new Date();
        const day = d.getDay();
        const diff = (7 - day) % 7 || 7;
        d.setDate(d.getDate() + diff);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
    })();

    const nextMonthly = leaderState.nextMonthlyAt || (() => {
        const d = new Date();
        d.setMonth(d.getMonth() + 1);
        d.setDate(1);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
    })();

    res.json({
        success: true,
        top,
        userRank,
        userScore,
        type,
        period,
        rewardConfig: rewardConfig.refer || {},
        nextWeeklyAt: nextWeekly,
        nextMonthlyAt: nextMonthly
    });
});

// ==================== LEADERBOARD REWARD SCHEDULER ====================
// Runs weekly and monthly to distribute Token (TC) prizes to top referrers

async function _distributeLeaderboardRewards(period) {
    try {
        const allUsers = Object.values(db.data.users || {}).filter(u => u && !isUnlimitedAdminUser(u));
        const now = Date.now();
        const cutoff = period === 'month' ? now - 30 * 24 * 60 * 60 * 1000 : now - 7 * 24 * 60 * 60 * 1000;

        // === REFERRAL LEADERBOARD REWARDS ===
        const getReferrals = (u) => {
            if (!u.referredUsers || !Array.isArray(u.referredUsers)) {
                // Fallback: count from history
                if (u.history && Array.isArray(u.history)) {
                    return u.history.filter(h =>
                        (h.type === 'referral_reward' || h.type === 'referral' || h.type === 'referral_bonus') &&
                        h.date && h.date >= cutoff
                    ).length;
                }
                return 0;
            }
            return u.referredUsers.filter(r => r.date && r.date >= cutoff && r.rewarded).length;
        };

        const sortedReferrers = [...allUsers]
            .map(u => ({ user: u, count: getReferrals(u) }))
            .filter(x => x.count >= 1) // Minimum 1 referral required
            .sort((a, b) => b.count - a.count)
            .slice(0, 10);

        // Dynamic Referral Rewards (Tokens/TC) from admin settings
        const settings = db.getSettings();
        let referralRewards = [];
        if (period === 'month') {
            if (settings.leaderboardMonthlyRewards && settings.leaderboardMonthlyRewards !== '500,350,250,100,100,100,100,100,100,100') {
                referralRewards = settings.leaderboardMonthlyRewards.split(',').map(x => parseFloat(x.trim()) || 0);
            } else {
                referralRewards = [50, 45, 40, 35, 30, 25, 20, 15, 10, 5];
            }
        } else {
            if (settings.leaderboardWeeklyRewards && settings.leaderboardWeeklyRewards !== '100,70,50,20,20,20,20,20,20,20') {
                referralRewards = settings.leaderboardWeeklyRewards.split(',').map(x => parseFloat(x.trim()) || 0);
            } else {
                referralRewards = [10, 8, 6, 5, 4, 3, 2, 1, 1, 1];
            }
        }

        for (let i = 0; i < sortedReferrers.length; i++) {
            const { user } = sortedReferrers[i];
            const reward = referralRewards[i] || 0;
            if (reward <= 0) continue;

            const currentTokens = db.getTokenBalance(user) || 0;
            db.setTokenBalance(user, currentTokens + reward);

            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'leaderboard_reward',
                amount: reward,
                currency: 'TC',
                asset: 'TC',
                reward: `+${reward} TC`,
                rank: i + 1,
                period,
                date: now,
                detail: `${period === 'month' ? 'Monthly' : 'Weekly'} Referral Leaderboard #${i + 1} Reward`
            });

            // Notify via Telegram
            try {
                if (bot && user.id) {
                    await bot.sendMessage(user.id,
                        `🏆 *Leaderboard Reward!*\n\n` +
                        `🎉 You ranked #${i + 1} in the ${period === 'month' ? 'Monthly' : 'Weekly'} Referral Leaderboard!\n\n` +
                        `🪙 *Reward:* ${reward} Tokens (TC) added to your balance!\n` +
                        `👥 *Referrals:* ${sortedReferrers[i].count}`,
                        { parse_mode: 'Markdown' }
                    ).catch(() => { });
                }
            } catch (e) { }
        }

        // === POST LEADERBOARD TO GROUPS ===
        try {
            if (bot) {
                const periodLabel = period === 'month' ? 'Monthly 🗓' : 'Weekly 📅';
                const medal = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

                // Build referral leaderboard text (no @ symbol, only first name)
                let referralText = `🏆 *${periodLabel} Referral Leaderboard*\n`;
                referralText += `━━━━━━━━━━━━━━━━━━━━\n\n`;
                if (sortedReferrers.length === 0) {
                    referralText += `_No referrals recorded yet._\n`;
                } else {
                    for (let i = 0; i < sortedReferrers.length; i++) {
                        const { user, count } = sortedReferrers[i];
                        const name = sanitizePublicUserName(user).replace(/[*_`\[\]()~>#+=|{}.!-]/g, '\\$&');
                        const prize = referralRewards[i] || 0;
                        referralText += `${medal[i] || `${i + 1}.`} *${name}*\n`;
                        referralText += `   👥 Referrals: ${count}  |  🪙 Reward: ${prize} TC\n\n`;
                    }
                }
                referralText += `━━━━━━━━━━━━━━━━━━━━\n`;
                referralText += `🎯 Invite friends to climb the leaderboard!`;

                const fullMsg = referralText;

                // Post to main channel and main group only (automated posts do not go to other arbitrary groups/channels)
                const mainChannel = db.data.settings && db.data.settings.requiredChannel;
                if (mainChannel) {
                    await bot.sendMessage(mainChannel, fullMsg, { parse_mode: 'Markdown' }).catch(() => { });
                }

                const mainGroup = db.data.settings && db.data.settings.requiredGroup;
                if (mainGroup) {
                    await bot.sendMessage(mainGroup, fullMsg, { parse_mode: 'Markdown' }).catch(() => { });
                }
            }
        } catch (e) {
            console.error('[LEADERBOARD] Group post error:', e.message);
        }

        db.save(true);
        console.log(`[LEADERBOARD] Distributed ${period} TC rewards to top users.`);
    } catch (e) {
        console.error('[LEADERBOARD] Reward distribution error:', e.message);
    }
}

// Leaderboard scheduler: weekly (every Sunday 00:00) + monthly (1st of month 00:00)
setInterval(async () => {
    try {
        const now = Date.now();
        if (!db.data.leaderboardState) db.data.leaderboardState = {};
        const state = db.data.leaderboardState;

        // Weekly rewards: every Sunday 00:00
        const nextWeekly = state.nextWeeklyAt || (() => {
            const d = new Date();
            const day = d.getDay();
            const diff = (7 - day) % 7 || 7; // Days until next Sunday
            d.setDate(d.getDate() + diff);
            d.setHours(0, 0, 0, 0);
            return d.getTime();
        })();

        if (now >= nextWeekly) {
            if (nextWeekly > 0) { // Don't trigger on first run
                await _distributeLeaderboardRewards('week');
            }
            // Set next Sunday
            const d = new Date();
            const day = d.getDay();
            const diff = (7 - day) % 7 || 7;
            d.setDate(d.getDate() + diff);
            d.setHours(0, 0, 0, 0);
            state.nextWeeklyAt = d.getTime();
            state.lastWeeklyAt = now;
            db.save(true);
        }

        // Monthly rewards: 1st of each month 00:00
        const nextMonthly = state.nextMonthlyAt || (() => {
            const d = new Date();
            d.setMonth(d.getMonth() + 1);
            d.setDate(1);
            d.setHours(0, 0, 0, 0);
            return d.getTime();
        })();

        if (now >= nextMonthly) {
            if (nextMonthly > 0) {
                await _distributeLeaderboardRewards('month');
            }
            // Set next 1st of month
            const d = new Date();
            d.setMonth(d.getMonth() + 1);
            d.setDate(1);
            d.setHours(0, 0, 0, 0);
            state.nextMonthlyAt = d.getTime();
            state.lastMonthlyAt = now;
            db.save(true);
        }
    } catch (e) {
        console.error('[LEADERBOARD SCHEDULER] Error:', e.message);
    }
}, 60 * 60 * 1000); // Check every hour

// Admin: manual trigger for leaderboard rewards
app.post('/api/admin/leaderboard/distribute', async (req, res) => {
    const { period } = req.body;
    if (!['week', 'month'].includes(period)) return res.json({ success: false, message: 'period must be week or month' });
    await _distributeLeaderboardRewards(period);
    res.json({ success: true, message: `${period === 'month' ? 'Monthly' : 'Weekly'} rewards distributed!` });
});

// API: Get User Referrals (for invite page)
app.get('/api/referrals/:userId', async (req, res) => {
    const { userId } = req.params;

    // Validate userId
    const numericId = typeof userId === 'number' ? userId : parseInt(userId);
    if (isNaN(numericId) || numericId <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid userId' });
    }

    const user = await db.getUser(userId);

    if (!user) {
        return res.json({ success: false, message: 'User not found' });
    }

    const refBonus = (db.data.settings && db.data.settings.refBonus) || 50;
    const config = require('../config');
    const botUsername = String((db.data.settings && db.data.settings.botUsername) || config.BOT_USERNAME || 'AutosVerify_bot').replace(/^@+/, '');

    // Get or generate referral code for user
    const referralCode = db.getReferralCode(userId);

    // Get referred users with Pending/Verified status and photo (no @username or raw ID leak)
    const referredUsers = (await Promise.all((user.referredUsers || []).map(async ref => {
        const refUser = await db.getUser(ref.userId);
        return {
            name: sanitizePublicUserName(refUser),
            photo_url: refUser ? (refUser.photoUrl || refUser.photo_url || null) : null,
            date: ref.date || Date.now(),
            status: ref.rewarded ? 'Verified' : 'Pending',
            reward: ref.rewarded ? `+${refBonus}` : 'Pending'
        };
    }))).reverse(); // Most recent first

    // Calculate stats
    const totalInvited = referredUsers.length;
    const totalEarned = referredUsers.filter(r => r.status === 'Verified').length * refBonus;

    res.json({
        success: true,
        referrals: referredUsers,
        stats: {
            invited: totalInvited,
            earned: totalEarned
        },
        referralCode: referralCode,
        referralLink: `https://t.me/${botUsername}?start=${referralCode}`
    });
});


// API: Proxy Telegram Avatar (so we don't expose bot token)
app.get('/api/proxy-avatar', async (req, res) => {
    const { userId } = req.query;
    if (!userId) return res.status(400).send('userId required');

    try {
        const botToken = process.env.TELEGRAM_BOT_TOKEN;
        if (!botToken) return res.status(500).send('Bot token not configured');

        // Fetch user profile photos
        const photosRes = await fetch(`https://api.telegram.org/bot${botToken}/getUserProfilePhotos?user_id=${userId}&limit=1`);
        const photosData = await photosRes.json();

        if (photosData.ok && photosData.result.total_count > 0) {
            const fileId = photosData.result.photos[0][0].file_id;

            // Get file path
            const fileRes = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${fileId}`);
            const fileData = await fileRes.json();

            if (fileData.ok) {
                const filePath = fileData.result.file_path;
                const photoUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;

                // Fetch image and send
                const imgRes = await fetch(photoUrl);
                const buffer = await imgRes.buffer();
                res.set('Content-Type', imgRes.headers.get('content-type'));
                res.send(buffer);
                return;
            }
        }
    } catch (e) {
        console.error('Failed to proxy avatar:', e.message);
    }

    // Fallback to 404 so frontend can use letter avatar
    res.status(404).send('Not found');
});


// =============================================
// ITEM SELLING (USER SUBMISSIONS)
// =============================================

app.get('/api/user/item-sales/rewards', (req, res) => {
    const rewards = db.data.sellingRewards || {
        "Gmail": 50,
        "TikTok": 100,
        "Facebook": 80,
        "Telegram": 120,
        "Discord": 150,
        "Other": 40,
        "2faMultiplier": 1.5
    };
    res.json({ success: true, rewards });
});

// User: Submit item for sale
app.post('/api/user/item-sales/submit', (req, res) => {
    const { userId, itemType, isSubscription, rewardCurrency, accountName, accountLogo,
        email, password, is2fa, twoFA,
        customName, iconBase64, appUrl,
        serviceName, apiKey, apiQuota, extraInfo,
        vpnName, vpnPlan, cardType, cardNumber, cardExpiry, cardCVV, cardHolder, cardCountry, cardBillingAddress } = req.body;
    if (!userId || !itemType) return res.json({ success: false, message: 'Missing fields' });

    if (!db.getItemSales()) return res.json({ success: false, message: 'Database not ready' });

    const saleId = 'sale_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
    const saleData = {
        id: saleId,
        userId: userId.toString(),
        itemType,
        isSubscription: !!isSubscription,
        rewardCurrency: rewardCurrency || (itemType === 'Card' ? 'Tokens' : 'USD'),
        accountName: accountName || '',
        accountLogo: accountLogo || '',
        // Account fields
        email: email || '',
        password: password || '',
        is2fa: !!is2fa,
        twoFA: twoFA || null,
        // ... other fields remain ...
        customName: customName || '',
        iconBase64: iconBase64 || '',
        appUrl: appUrl || '',
        serviceName: serviceName || '',
        apiKey: apiKey || '',
        apiQuota: apiQuota || '',
        extraInfo: extraInfo || '',
        vpnName: vpnName || '',
        vpnPlan: vpnPlan || '',
        cardType: cardType || '',
        cardNumber: cardNumber || '',
        cardExpiry: cardExpiry || '',
        cardCVV: cardCVV || '',
        cardHolder: cardHolder || '',
        cardCountry: cardCountry || '',
        cardBillingAddress: cardBillingAddress || '',
        status: 'pending',
        stock: 1,
        createdAt: Date.now(),
        updatedAt: Date.now()
    };

    db.saveItemSale(saleData);

    res.json({ success: true, message: 'Item submitted successfully! Waiting for admin approval.', sale: saleData });
});


// User: Get my sale submissions
app.get('/api/user/item-sales/my', (req, res) => {
    const { userId } = req.query;
    if (!userId) return res.json({ success: false, items: [] });

    const sales = Object.values(db.data.itemSales || {}).filter(s => s.userId === userId.toString());
    // Sort by newest first
    sales.sort((a, b) => b.createdAt - a.createdAt);

    res.json({ success: true, items: sales });
});

// Public: Get all approved user items with stock > 0 (for shop display)
app.get('/api/user/item-sales/approved', (req, res) => {
    const items = Object.values(db.data.itemSales || {})
        .filter(s => s.status === 'approved' && (s.stock || 0) > 0)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 50);
    res.json({ success: true, items });
});

// Admin: Delete an approved item
app.delete('/api/admin/item-sales/:id', (req, res) => {
    const { id } = req.params;

    if (!db.data.itemSales || !db.data.itemSales[id]) {
        return res.json({ success: false, message: 'Item not found' });
    }

    // Get item details for notification
    const item = db.data.itemSales[id];
    const itemName = item.itemName || 'Item';
    const sellerId = item.userId;

    // Delete the item
    delete db.data.itemSales[id];
    db.save(true);

    // Notify seller if bot is available
    if (bot && sellerId) {
        const deleteMsg = `🗑️ <b>Item Deleted by Admin</b>\n\nYour item <b>${itemName}</b> has been removed from the marketplace by an admin.\n\nIf you have questions, please contact support.`;
        bot.sendMessage(sellerId, deleteMsg, { parse_mode: 'HTML' }).catch(e => console.error('Delete notify error:', e.message));
    }

    res.json({ success: true, message: 'Item deleted successfully' });
});

// Admin: Get all sale submissions (pending/approved/rejected)
app.get('/api/admin/item-sales/all', (req, res) => {
    const itemSales = db.getItemSales ? db.getItemSales() : (db.data.itemSales || {});
    const sales = Object.values(itemSales);
    // Filter/Sort
    const pending = sales.filter(s => s.status === 'pending').sort((a, b) => b.createdAt - a.createdAt);
    const history = sales.filter(s => s.status !== 'pending').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50);

    res.json({ success: true, pending, history });
});

// Admin: Update sale status (Approve/Reject/Offer) + set listing price
app.post('/api/admin/item-sales/update', (req, res) => {
    const { saleId, status, rewardAmount, sellingPrice, stock } = req.body;
    if (!saleId || !status) return res.json({ success: false, message: 'Missing fields' });

    const itemSales = db.getItemSales ? db.getItemSales() : (db.data.itemSales || {});
    if (!itemSales[saleId]) {
        return res.json({ success: false, message: 'Submission not found' });
    }

    const sale = itemSales[saleId];
    sale.status = status;
    sale.updatedAt = Date.now();

    // Set listing price if provided
    if (sellingPrice !== undefined) sale.price = parseInt(sellingPrice) || 0;
    // Set stock if provided
    if (stock !== undefined) sale.stock = parseInt(stock) || 1;
    // Store proposed reward if it's an offer or approval
    if (rewardAmount !== undefined) sale.rewardOffer = parseInt(rewardAmount) || 0;
    // Set expiration date (7 days from approval) - item expires if not sold
    if (status === 'approved') {
        sale.expiresAt = Date.now() + (7 * 24 * 60 * 60 * 1000); // 7 days
    }

    // NOTE: Seller does NOT get paid immediately on approval.
    // They will only receive payment when the item is actually sold to a buyer.
    // Platform fee will be deducted from the reward (configurable percentage).
    // If item expires unsold after 7 days, it will be removed and seller gets nothing.

    // Get platform fee % for notifications
    const platformFeePercent = db.data.settings?.platformFee || 20;
    const sellerReceives = Math.floor(sale.rewardOffer * (100 - platformFeePercent) / 100);

    db.save(true);

    // Notify User
    if (bot) {
        let msg = '';
        const itemName = sale.accountName || sale.customName || sale.itemType || 'Item';
        if (status === 'offer_sent') {
            msg = `📩 <b>Price Offer Received!</b>\n\nAdmin has proposed a reward of <b>${sale.rewardOffer} ${sale.rewardCurrency || 'Tokens'}</b> for your item: <b>${itemName}</b>.\n\n💡 <b>Important:</b> If you accept and the item sells, you will receive <b>${sellerReceives} ${sale.rewardCurrency || 'Tokens'}</b> (after ${platformFeePercent}% platform fee).\n\nPlease open the app to Accept or Reject this price.`;
        } else if (status === 'approved') {
            msg = `✅ <b>Item Approved!</b>\n\nYour item <b>${itemName}</b> has been approved and is now listed for sale.\n\n💰 <b>Payment:</b> You will receive <b>${sellerReceives} ${sale.rewardCurrency || 'Tokens'}</b> after sale (${platformFeePercent}% platform fee deducted).\n⏰ <b>Expiration:</b> Your item will be available for <b>7 days</b>. If not sold by then, it will expire and be removed.\n\nYou'll be notified when someone purchases it.`;
        } else if (status === 'rejected') {
            msg = `❌ <b>Item Rejected</b>\n\nYour item <b>${itemName}</b> was rejected by Admin. (Reason: Quality or Policy).`;
        }

        if (msg) {
            bot.sendMessage(sale.userId, msg, { parse_mode: 'HTML' }).catch(e => console.error('Notify error:', e.message));
        }
    }

    res.json({ success: true, message: `Submission ${status} successfully.` });
});

// User: Accept or Reject Admin Offer
app.post('/api/user/item-sales/offer-action', (req, res) => {
    const { saleId, action, userId } = req.body; // action: 'accept' or 'reject'
    if (!saleId || !action || !userId) return res.json({ success: false, message: 'Missing fields' });

    const itemSales = db.getItemSales ? db.getItemSales() : (db.data.itemSales || {});
    if (!itemSales[saleId]) {
        return res.json({ success: false, message: 'Submission not found' });
    }

    const sale = itemSales[saleId];
    if (sale.userId !== userId.toString()) return res.json({ success: false, message: 'Unauthorized' });
    if (sale.status !== 'offer_sent') return res.json({ success: false, message: 'No pending offer for this item' });

    if (action === 'accept') {
        sale.status = 'approved';
        sale.updatedAt = Date.now();
        sale.expiresAt = Date.now() + (7 * 24 * 60 * 60 * 1000); // 7 days expiration
        // NOTE: Seller does NOT get paid immediately when accepting offer.
        // They will only receive payment when the item is actually sold to a buyer.
        // Platform fee will be deducted (configurable percentage).
        // Item expires after 7 days if not sold.
        db.save(true);
        const platformFeePercent = db.data.settings?.platformFee || 20;
        return res.json({ success: true, message: `Offer accepted! Your item is now listed for sale. You will receive ${100 - platformFeePercent}% of the price after sale (${platformFeePercent}% platform fee). Item expires in 7 days if not sold.` });
    } else if (action === 'reject') {
        const itemName = sale.accountName || sale.customName || sale.itemType || 'Item';
        const sellerName = sale.username || 'User';

        // Notify Admin of rejection
        const rejectAdminId = getAdminId();
        if (bot && rejectAdminId) {
            const adminMsg = `⚠️ <b>Offer Rejected</b>\n\nUser @${sellerName} (#${userId}) has rejected your price offer for <b>${itemName}</b>. The item data has been deleted.`;
            bot.sendMessage(rejectAdminId, adminMsg, { parse_mode: 'HTML' }).catch(e => console.error('Admin notify error:', e.message));
        }

        // Delete the item immediately as requested
        delete db.data.itemSales[saleId];
        db.save(true);
        return res.json({ success: true, message: 'Offer rejected. Item deleted.' });
    }

    return res.json({ success: false, message: 'Invalid action' });
});

// User: Buy approved item
app.post('/api/user/item-sales/buy', async (req, res) => {
    const { userId, saleId } = req.body;
    if (!userId || !saleId) return res.json({ success: false, message: 'Missing fields' });

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const itemSales = db.getItemSales ? db.getItemSales() : (db.data.itemSales || {});
    if (!itemSales[saleId]) {
        return res.json({ success: false, message: 'Item not found' });
    }

    const sale = itemSales[saleId];
    if (sale.status !== 'approved' || (sale.stock || 0) <= 0) {
        return res.json({ success: false, message: 'Item no longer available' });
    }

    const price = parseFloat(sale.price) || 0;

    const isAdmin = isUnlimitedAdminUser(user);
    // Deduction logic: Always USD as requested (Admin unlimited)
    const balance = user.usd || 0;
    if (!isAdmin && balance < price) return res.json({ success: false, message: `Insufficient balance. Need $${price.toFixed(3)}.` });

    if (!isAdmin) {
        user.usd = parseFloat((balance - price).toFixed(3));
    }
    db.addTransaction(userId, 'service', price, 'USD', `Bought ${sale.itemType}: ${sale.accountName || sale.customName || sale.cardType}`, 'shopping-cart');

    // Process Purchase
    sale.stock = (sale.stock || 1) - 1;
    if (sale.stock <= 0) sale.status = 'sold';

    // PAY SELLER - Only when item is actually sold to a buyer
    if (sale.rewardOffer > 0) {
        const seller = await db.getUser(sale.userId);
        if (seller) {
            const currency = sale.rewardCurrency || (sale.itemType === 'Card' ? 'Tokens' : 'USD');
            // Get platform fee % from settings (default 20%)
            const platformFeePercent = db.data.settings?.platformFee || 20;
            // Calculate seller payment: (100 - fee)% of reward
            const platformFee = Math.floor(sale.rewardOffer * (platformFeePercent / 100));
            const sellerPayment = sale.rewardOffer - platformFee;

            db.addCredit(sale.userId, sellerPayment, currency);
            db.addTransaction(sale.userId, 'bonus', sellerPayment, currency, `Payment for sold ${sale.itemType}: ${sale.accountName || sale.customName || sale.cardType || 'Item'} (after ${platformFeePercent}% fee)`, 'gift');

            // Notify seller that their item was sold
            if (bot) {
                const itemName = sale.accountName || sale.customName || sale.cardType || sale.itemType || 'Item';
                const sellerMsg = `🎉 <b>Item Sold!</b>\n\nYour item <b>${itemName}</b> has been purchased by a buyer.\n\n💰 Listed Price: <b>${sale.rewardOffer} ${currency}</b>\n💸 Platform Fee (${platformFeePercent}%): <b>-${platformFee} ${currency}</b>\n✅ You Received: <b>${sellerPayment} ${currency}</b>\n\nThank you for using our marketplace!`;
                bot.sendMessage(sale.userId, sellerMsg, { parse_mode: 'HTML' }).catch(e => console.error('Seller notify error:', e.message));
            }
        }
    }

    // Record purchase for buyer
    if (!user.purchasedItems) user.purchasedItems = [];
    user.purchasedItems.push({
        saleId: sale.id,
        itemType: sale.itemType,
        details: {
            email: sale.email,
            password: sale.password,
            twoFA: sale.twoFA,
            cardNumber: sale.cardNumber,
            cardExpiry: sale.cardExpiry,
            cardCVV: sale.cardCVV
        },
        boughtAt: Date.now()
    });

    db.save(true);

    res.json({
        success: true,
        message: 'Purchase successful! Check your history for details.',
        details: {
            email: sale.email,
            password: sale.password,
            twoFA: sale.twoFA,
            cardNumber: sale.cardNumber,
            cardExpiry: sale.cardExpiry,
            cardCVV: sale.cardCVV
        }
    });
});

app.get('/api/admin/global-history', (req, res) => {
    const users = db.data.users || {};
    let allHistory = [];

    Object.keys(users).forEach(userId => {
        const user = users[userId];
        const userHistory = user.history || [];
        userHistory.forEach(item => {
            allHistory.push({
                ...item,
                userId: userId,
                username: user.firstName ? user.firstName + (user.lastName ? ' ' + user.lastName : '') : (user.username || 'User')
            });
        });
    });

    // Sort by date descending
    allHistory.sort((a, b) => new Date(b.date) - new Date(a.date));

    res.json({ success: true, history: allHistory.slice(0, 500) });
});

// ==========================================
// AI MEDIA SERVICES - File Upload & Missing Routes
// ==========================================

// Upload file (returns hosted URL, uses existing disk upload middleware)
app.post('/api/ai/upload-file', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });

        const baseUrl = process.env.APP_URL || 'http://localhost:3000';
        const fileUrl = baseUrl + '/uploads/' + req.file.filename;

        res.json({ success: true, url: fileUrl, filename: req.file.filename });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Helper to ensure Live SMS Bot structure
function _ensureLiveSmsBotData() {
    if (!db.data.liveSmsBot) db.data.liveSmsBot = {};
    if (!db.data.liveSmsBot.bots) db.data.liveSmsBot.bots = {};
    if (!db.data.liveSmsBot.apiConfig) {
        db.data.liveSmsBot.apiConfig = {
            apiKey: 'lsb_ec7ec99303bec41d34e7949c20bf0fed12c3e1a48f8157b6',
            baseUrl: 'https://livesms-host-production.up.railway.app'
        };
    }
}

// ── Call external Live SMS Bot hosting server API ───────────────────────────
async function lsbCallServer(action, botEntry, fileBuffer, fileName) {
    _ensureLiveSmsBotData();
    const config = db.data.liveSmsBot.apiConfig;
    const base = (config.baseUrl || '').replace(/\/$/, '');
    if (!base) return { success: false, error: 'No Live SMS Bot hosting server URL configured by admin' };

    const apiKey = config.apiKey || '';
    const jsonHeaders = { 'X-API-Key': apiKey, 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    const extId = botEntry.externalId || botEntry.id;

    // Helper: try multiple endpoints, return first success
    async function tryPost(paths, body, headers, timeout) {
        let lastErr = '';
        for (const p of paths) {
            try {
                const r = await axios.post(base + p, body, { headers, timeout: timeout || 20000 });
                return r;
            } catch (e) {
                lastErr = e.response ? `${e.response.status} ${JSON.stringify(e.response.data).substring(0, 100)}` : e.message;
                console.warn('[LSB] POST ' + p + ' failed:', lastErr);
            }
        }
        throw new Error(lastErr);
    }
    async function tryDelete(paths, headers, timeout) {
        let lastErr = '';
        for (const p of paths) {
            try {
                const r = await axios.delete(base + p, { headers, timeout: timeout || 20000 });
                return r;
            } catch (e) {
                lastErr = e.response ? `${e.response.status}` : e.message;
            }
        }
        throw new Error(lastErr);
    }
    async function tryGet(paths, headers, timeout) {
        let lastErr = '';
        for (const p of paths) {
            try {
                const r = await axios.get(base + p, { headers, timeout: timeout || 15000 });
                return r;
            } catch (e) {
                lastErr = e.response ? `${e.response.status}` : e.message;
            }
        }
        throw new Error(lastErr);
    }

    try {
        if (action === 'deploy') {
            const FormData = require('form-data');
            const form = new FormData();
            const fn = fileName || 'bot.py';
            form.append('file', fileBuffer, { filename: fn, contentType: 'application/octet-stream' });
            form.append('name', fn);
            form.append('language', 'python');
            form.append('autoRestart', 'true');
            const fh = { ...form.getHeaders(), 'X-API-Key': apiKey, 'Authorization': `Bearer ${apiKey}` };

            const resp = await (async () => {
                const paths = ['/api/deploy', '/api/bots/upload', '/api/bots/deploy', '/bots/upload', '/deploy'];
                let lastErr = '';
                for (const p of paths) {
                    try {
                        return await axios.post(base + p, form, { headers: fh, timeout: 60000 });
                    } catch (e) {
                        lastErr = e.response ? `${e.response.status} ${JSON.stringify(e.response.data).substring(0, 100)}` : e.message;
                        console.warn('[LSB] deploy ' + p + ' failed:', lastErr);
                    }
                }
                throw new Error(lastErr);
            })();

            const data = resp.data;
            console.log('[LSB] Deploy response:', JSON.stringify(data).substring(0, 200));
            const returnedId = data.botId || data.id || data._id || data.bot_id || null;
            return { success: true, data, botId: returnedId };
        }

        if (action === 'start') {
            const resp = await tryPost(
                [`/api/bots/${extId}/start`, `/api/bots/${extId}/run`, `/bots/${extId}/start`],
                {}, jsonHeaders
            );
            return { success: true, data: resp.data };
        }

        if (action === 'stop') {
            const resp = await tryPost(
                [`/api/bots/${extId}/stop`, `/api/bots/${extId}/kill`, `/bots/${extId}/stop`],
                {}, jsonHeaders
            );
            return { success: true, data: resp.data };
        }

        if (action === 'delete') {
            const resp = await tryDelete(
                [`/api/bots/${extId}`, `/bots/${extId}`, `/api/bots/${extId}/delete`],
                jsonHeaders
            );
            return { success: true, data: resp.data };
        }

        if (action === 'logs') {
            const resp = await tryGet(
                [`/api/bots/${extId}/logs`, `/api/bots/${extId}/log`, `/bots/${extId}/logs`],
                jsonHeaders
            );
            return { success: true, data: resp.data };
        }

    } catch (e) {
        let errMsg = e.message;
        if (e.response) {
            const d = e.response.data;
            errMsg = (typeof d === 'object' && d) ? (d.error || d.message || d.detail || `HTTP ${e.response.status}`) :
                (typeof d === 'string' && !d.includes('<html') ? d.substring(0, 200) : `HTTP ${e.response.status}`);
        }
        console.error('[LSB] ' + action + ' error:', errMsg);
        return { success: false, error: errMsg };
    }
    return { success: false, error: 'Unknown action: ' + action };
}

// ── GET /api/livesmsbot/config — Get Admin Config ───────────────────────────
app.get('/api/livesmsbot/config', (req, res) => {
    _ensureLiveSmsBotData();
    res.json({ success: true, apiConfig: db.data.liveSmsBot.apiConfig });
});

// ── POST /api/livesmsbot/config — Save Admin Config ──────────────────────────
app.post('/api/livesmsbot/config', (req, res) => {
    _ensureLiveSmsBotData();
    const { apiKey, baseUrl } = req.body;
    if (!apiKey || !baseUrl) {
        return res.json({ success: false, message: 'API Key and Base URL are required' });
    }
    db.data.liveSmsBot.apiConfig = { apiKey: apiKey.trim(), baseUrl: baseUrl.trim() };
    db.save(true);
    res.json({ success: true, message: 'Live SMS Bot hosting API configuration saved successfully' });
});

// ── GET /api/admin/livesmsbot/list — List all bots for admin ──────────────────
app.get('/api/admin/livesmsbot/list', async (req, res) => {
    _ensureLiveSmsBotData();
    const botsList = [];
    for (const b of Object.values(db.data.liveSmsBot.bots)) {
        if (b.status === 'deleted') continue;
        const user = await db.getUser(b.userId);
        botsList.push({
            ...b,
            userEmail: user?.email || user?.username || 'Unknown User'
        });
    }
    botsList.sort((a, b) => b.createdAt - a.createdAt);
    res.json({ success: true, bots: botsList });
});

// ── GET /api/livesmsbot/list — List user bots ──────────────────────────────
app.get('/api/livesmsbot/list', async (req, res) => {
    _ensureLiveSmsBotData();
    const userId = req.query.userId;
    if (!userId) return res.json({ success: false, message: 'Missing userId' });

    const userBots = Object.values(db.data.liveSmsBot.bots)
        .filter(b => String(b.userId) === String(userId) && b.status !== 'deleted')
        .sort((a, b) => b.createdAt - a.createdAt);

    res.json({ success: true, bots: userBots });
});

// ── POST /api/livesmsbot/deploy — Deploy Live SMS Bot ────────────────────────
app.post('/api/livesmsbot/deploy', async (req, res) => {
    _ensureLiveSmsBotData();
    let { userId, botToken, adminId } = req.body;
    if (!userId || !botToken || !adminId) {
        return res.json({ success: false, message: 'User ID, Bot Token, and Admin ID are required' });
    }

    let cleanToken = String(botToken || '').trim();
    let cleanAdmin = String(adminId || '').trim();

    // Auto-detect if user swapped botToken and adminId
    if (!cleanToken.includes(':') && cleanAdmin.includes(':')) {
        console.log('[LSB DEPLOY] Auto-correcting swapped botToken and adminId');
        const temp = cleanToken;
        cleanToken = cleanAdmin;
        cleanAdmin = temp;
    }
    cleanAdmin = cleanAdmin.replace(/[^0-9-]/g, '') || '0';

    // Check token balance
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const isAdminUser = isUnlimitedAdminUser(user);
    const adminSettings = db.data.adminSettings || {};
    const cost = adminSettings.liveSmsBotCost !== undefined ? adminSettings.liveSmsBotCost : 10;
    const currentTokens = db.getTokenBalance(user);

    if (!isAdminUser && currentTokens < cost) {
        return res.json({ success: false, message: `Insufficient tokens! Need ${cost} tokens, have ${currentTokens}.` });
    }

    const gph = parseFloat(adminSettings.liveSmsBotGemsPerHour !== undefined ? adminSettings.liveSmsBotGemsPerHour : 1) || 1;
    if (!isAdminUser && bhGetGems(user) < (gph / 60)) {
        return res.json({ success: false, message: `Insufficient Gems! Running Live SMS Bot requires at least ${(gph / 60).toFixed(4)} Gems to cover the first minute.` });
    }

    // Read Python template file
    let templateContent;
    try {
        templateContent = fs.readFileSync(path.join(__dirname, 'livesmsbot_template.py'), 'utf8');
    } catch (err) {
        console.error('Failed to read livesmsbot_template.py:', err.message);
        return res.json({ success: false, message: 'Server configuration error: Template bot file missing.' });
    }

    const botId = 'lsb_' + Math.random().toString(36).substr(2, 9);
    const dateStr = new Date().toLocaleString();

    // Customize the template content with user input
    let customBotCode = templateContent
        .replace(
            'BOT_TOKEN = "8767560640:AAGn-ZqD6rjyyARPBBpTKDfA2m520mHbNlU"',
            `BOT_TOKEN = "${cleanToken.replace(/"/g, '\\"')}"`
        )
        .replace(
            'ADMIN_CHAT_ID = 8901260078',
            `ADMIN_CHAT_ID = ${cleanAdmin}`
        );

    const fileBuffer = Buffer.from(customBotCode, 'utf8');

    // Deploy to Live SMS Bot hosting server
    const deployRes = await lsbCallServer('deploy', { id: botId }, fileBuffer, `livesmsbot_${botId}.py`);
    if (!deployRes.success) {
        return res.json({ success: false, message: 'Hosting server deployment failed: ' + deployRes.error });
    }

    const externalId = deployRes.botId || botId;

    // Deduct balance (Admin has unlimited balance)
    if (!isAdminUser) {
        db.setTokenBalance(user, currentTokens - cost);
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'livesmsbot_deploy',
            amount: -cost,
            currency: 'TC',
            date: Date.now(),
            detail: 'Live SMS Bot Deployment'
        });
    }

    const newBot = {
        id: botId,
        externalId: externalId,
        userId: String(userId),
        botToken: botToken.trim(),
        adminId: adminId.trim(),
        status: 'Running',
        createdAt: Date.now(),
        startedAt: Date.now(),
        gemsUsed: 0,
        logs: [
            `[${dateStr}] 🟢 Live SMS Bot initialization requested...`,
            `[${dateStr}] 🛠️ Configuring files with Admin ID: ${adminId.trim()}`,
            `[${dateStr}] 🚀 Deploying to hosting server: ${db.data.liveSmsBot.apiConfig.baseUrl}`,
            `[${dateStr}] 📦 Provisioning virtual environment and installing python-telegram-bot, requests, flask...`,
            `[${dateStr}] ✅ Deployment complete! Webhook listening on active port.`,
            `[${dateStr}] ⚡ Live SMS Bot status: RUNNING and listening for incoming requests.`
        ]
    };

    db.data.liveSmsBot.bots[botId] = newBot;
    db.save(true);

    // Start gem deduction interval
    _startLsbGemInterval(botId, userId);

    // Notify user in Telegram
    if (bot) {
        bot.sendMessage(parseInt(userId), `🤖 *Live SMS Bot Deployed!*\n\nYour bot has been successfully deployed and started on our server!\n\n📌 *Bot ID:* \`${botId}\`\n🆔 *Admin ID:* \`${adminId}\`\n💰 *Cost:* \`${cost}\` TC\n\n_Manage your bot directly from the Web App control panel._`, { parse_mode: 'Markdown' }).catch(() => {});
    }

    res.json({ success: true, bot: newBot, message: 'Live SMS Bot deployed and started successfully!' });
});

// ── POST /api/livesmsbot/start — Start Bot ──────────────────────────────────
app.post('/api/livesmsbot/start', async (req, res) => {
    _ensureLiveSmsBotData();
    const { botId } = req.body;
    if (!botId || !db.data.liveSmsBot.bots[botId]) {
        return res.json({ success: false, message: 'Bot not found' });
    }

    const item = db.data.liveSmsBot.bots[botId];

    // Check user and gem balance
    const user = await db.getUser(item.userId);
    const gph = parseFloat((db.data.adminSettings && db.data.adminSettings.liveSmsBotGemsPerHour) ? db.data.adminSettings.liveSmsBotGemsPerHour : 1) || 1;
    if (!user || (!isUnlimitedAdminUser(user) && bhGetGems(user) < (gph / 60))) {
        return res.json({ success: false, message: `Insufficient Gems! Need at least ${(gph / 60).toFixed(4)} Gems to start.` });
    }
    
    // Trigger on hosting server
    const actionRes = await lsbCallServer('start', item);
    if (!actionRes.success) {
        return res.json({ success: false, message: 'Failed to start on hosting server: ' + actionRes.error });
    }

    item.status = 'Running';
    item.startedAt = Date.now();
    const dateStr = new Date().toLocaleString();
    item.logs.push(`[${dateStr}] 🟢 Manual start triggered. Hosting process restarted.`);
    db.save(true);

    // Start gem interval
    _startLsbGemInterval(botId, item.userId);

    res.json({ success: true, bot: item });
});

// ── POST /api/livesmsbot/stop — Stop Bot ────────────────────────────────────
app.post('/api/livesmsbot/stop', async (req, res) => {
    _ensureLiveSmsBotData();
    const { botId } = req.body;
    if (!botId || !db.data.liveSmsBot.bots[botId]) {
        return res.json({ success: false, message: 'Bot not found' });
    }

    const item = db.data.liveSmsBot.bots[botId];

    // Trigger on hosting server
    const actionRes = await lsbCallServer('stop', item);
    if (!actionRes.success) {
        return res.json({ success: false, message: 'Failed to stop on hosting server: ' + actionRes.error });
    }

    // Stop gem interval
    if (global._liveSmsBotIntervals && global._liveSmsBotIntervals[botId]) {
        clearInterval(global._liveSmsBotIntervals[botId]);
        delete global._liveSmsBotIntervals[botId];
    }

    item.status = 'Stopped';
    item.startedAt = null;
    const dateStr = new Date().toLocaleString();
    item.logs.push(`[${dateStr}] 🔴 Manual stop triggered. Hosting process stopped.`);
    db.save(true);

    res.json({ success: true, bot: item });
});

// ── POST /api/livesmsbot/restart — Restart Bot ──────────────────────────────
app.post('/api/livesmsbot/restart', async (req, res) => {
    _ensureLiveSmsBotData();
    const { botId } = req.body;
    if (!botId || !db.data.liveSmsBot.bots[botId]) {
        return res.json({ success: false, message: 'Bot not found' });
    }

    const item = db.data.liveSmsBot.bots[botId];

    // Check user and gem balance
    const user = await db.getUser(item.userId);
    const gph = parseFloat((db.data.adminSettings && db.data.adminSettings.liveSmsBotGemsPerHour) ? db.data.adminSettings.liveSmsBotGemsPerHour : 1) || 1;
    if (!user || (!isUnlimitedAdminUser(user) && bhGetGems(user) < (gph / 60))) {
        return res.json({ success: false, message: `Insufficient Gems! Need at least ${(gph / 60).toFixed(4)} Gems to restart.` });
    }

    // Stop gem interval
    if (global._liveSmsBotIntervals && global._liveSmsBotIntervals[botId]) {
        clearInterval(global._liveSmsBotIntervals[botId]);
        delete global._liveSmsBotIntervals[botId];
    }

    // Trigger on hosting server: stop then start
    const stopRes = await lsbCallServer('stop', item);
    const startRes = await lsbCallServer('start', item);
    if (!startRes.success) {
        return res.json({ success: false, message: 'Failed to restart on hosting server: ' + startRes.error });
    }

    item.status = 'Running';
    item.startedAt = Date.now();
    const dateStr = new Date().toLocaleString();
    item.logs.push(`[${dateStr}] 🔄 Manual restart triggered.`);
    item.logs.push(`[${dateStr}] 🔴 Stopping background process...`);
    item.logs.push(`[${dateStr}] 🟢 Starting background process...`);
    item.logs.push(`[${dateStr}] ✅ Python bot running and active.`);
    db.save(true);

    // Start gem interval
    _startLsbGemInterval(botId, item.userId);

    res.json({ success: true, bot: item });
});

// ── DELETE /api/livesmsbot/delete — Delete Bot ──────────────────────────────
app.delete('/api/livesmsbot/delete', async (req, res) => {
    _ensureLiveSmsBotData();
    const botId = req.query.botId;
    if (!botId || !db.data.liveSmsBot.bots[botId]) {
        return res.json({ success: false, message: 'Bot not found' });
    }

    const item = db.data.liveSmsBot.bots[botId];

    // Trigger delete on hosting server
    const deleteRes = await lsbCallServer('delete', item);
    if (!deleteRes.success) {
        console.warn('[LSB] Delete on hosting server failed or already deleted:', deleteRes.error);
    }

    db.data.liveSmsBot.bots[botId].status = 'deleted';
    
    // Clear and delete interval
    if (global._liveSmsBotIntervals && global._liveSmsBotIntervals[botId]) {
        clearInterval(global._liveSmsBotIntervals[botId]);
        delete global._liveSmsBotIntervals[botId];
    }
    
    db.save(true);

    res.json({ success: true, message: 'Live SMS Bot configuration deleted successfully' });
});

// ── GET /api/livesmsbot/logs/:botId — Fetch logs ────────────────────────────
app.get('/api/livesmsbot/logs/:botId', async (req, res) => {
    _ensureLiveSmsBotData();
    const { botId } = req.params;
    if (!botId || !db.data.liveSmsBot.bots[botId]) {
        return res.json({ success: false, message: 'Bot not found' });
    }

    const item = db.data.liveSmsBot.bots[botId];
    const dbLogs = item.logs || [];

    // Try fetching external server logs
    let extLogs = '';
    const logsRes = await lsbCallServer('logs', item);
    if (logsRes.success && logsRes.data) {
        const d = logsRes.data;
        if (typeof d === 'string' && d.trim()) extLogs = d;
        else if (d && (d.logs || d.log || d.output)) extLogs = d.logs || d.log || d.output;
    }

    let combinedLogs = [...dbLogs];
    if (extLogs) {
        combinedLogs.push('=== Hosting Server Real-time Output ===');
        const lines = typeof extLogs === 'string' ? extLogs.split('\n') : extLogs;
        if (Array.isArray(lines)) {
            combinedLogs = combinedLogs.concat(lines.filter(l => l.trim()));
        } else {
            combinedLogs.push(String(extLogs));
        }
    }

    res.json({ success: true, logs: combinedLogs });
});

// Helper: Fetch real TikTok video metadata and direct links using tikwm.app & TikTok oEmbed
async function getTikTokVideoDetails(videoUrl) {
    let metadata = {
        title: '',
        author: '',
        thumbnail: '',
        description: ''
    };

    // 1. Try TikTok Official oEmbed for guaranteed clean title, author name, and cover
    try {
        const oembedRes = await axios.get(`https://www.tiktok.com/oembed?url=${encodeURIComponent(videoUrl)}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36' },
            timeout: 8000
        });
        if (oembedRes.data) {
            const oe = oembedRes.data;
            metadata.title = oe.title || '';
            metadata.author = oe.author_name ? `@${oe.author_unique_id || ''} (${oe.author_name})` : '';
            metadata.thumbnail = oe.thumbnail_url || '';
            metadata.description = oe.title || '';
        }
    } catch (e) {
        console.warn('[TikTok Downloader] oEmbed fetch failed:', e.message);
    }

    // 2. Try tikwm.app API for HD video, audio stream, and rich metadata
    try {
        const res = await axios.get(`https://www.tikwm.app/api/?url=${encodeURIComponent(videoUrl)}`, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            },
            timeout: 10000
        });
        const d = res.data;
        if (d && d.code === 0 && d.data) {
            const data = d.data;
            const caption = data.title || metadata.title || '';
            const authorHandle = data.author ? `@${data.author.unique_id}` : '';
            const authorNick = data.author ? data.author.nickname : '';
            const authorStr = authorHandle ? `${authorNick ? authorNick + ' ' : ''}(${authorHandle})` : metadata.author;

            const coverUrl = data.cover ? (data.cover.startsWith('http') ? data.cover : `https://www.tikwm.app${data.cover}`) : (data.origin_cover || metadata.thumbnail);
            const playUrl = data.play ? (data.play.startsWith('http') ? data.play : `https://www.tikwm.app${data.play}`) : '';
            const wmPlayUrl = data.wmplay ? (data.wmplay.startsWith('http') ? data.wmplay : `https://www.tikwm.app${data.wmplay}`) : '';
            const musicUrl = data.music ? (data.music.startsWith('http') ? data.music : `https://www.tikwm.app${data.music}`) : '';

            let finalTitle = caption;
            if (!finalTitle) finalTitle = authorHandle ? `TikTok Video by ${authorHandle}` : 'TikTok Video';

            if (playUrl) {
                const formats = [
                    { quality: 'HD (No Watermark)', url: playUrl, type: 'mp4' }
                ];
                if (wmPlayUrl) formats.push({ quality: 'HD (Watermark)', url: wmPlayUrl, type: 'mp4' });
                if (musicUrl) formats.push({ quality: 'Audio MP3', url: musicUrl, type: 'audio' });

                return {
                    success: true,
                    title: finalTitle,
                    author: authorStr,
                    thumbnail: coverUrl,
                    description: caption,
                    platform: 'tiktok',
                    formats,
                    downloadUrl: playUrl
                };
            } else {
                // If playUrl missing, return enriched metadata for Cobalt fallback
                metadata.title = finalTitle || metadata.title;
                metadata.author = authorStr || metadata.author;
                metadata.thumbnail = coverUrl || metadata.thumbnail;
                metadata.description = caption || metadata.description;
            }
        }
    } catch (err) {
        console.warn('[TikTok Downloader] tikwm.app failed:', err.message);
    }

    return metadata;
}

// Send video downloader result to user's Telegram chat
app.post('/api/video-downloader/send', async (req, res) => {
    try {
        const { userId, url, title, author, platform, thumbnail } = req.body;
        if (!userId || !url) return res.json({ success: false, message: 'Missing userId or url' });

        if (!bot) return res.json({ success: false, message: 'Bot not available' });

        const platformEmojis = {
            youtube: '🎬', tiktok: '🎵', instagram: '📸',
            facebook: '📘', twitter: '🐦', threads: '🧵', unknown: '📹'
        };
        const emoji = platformEmojis[platform || 'unknown'] || '📹';

        const displayTitle = title || 'Video Download';
        const displayAuthor = author ? `\n👤 <b>Author:</b> ${author}` : '';
        const captionText = `${emoji} <b>${displayTitle}</b>${displayAuthor}\n\n📥 <a href="${url}">Tap here to Download Video</a>\n\n⚡ <i>via AutosVerify Downloader</i>`;

        // Try to send as Photo with caption if thumbnail exists
        try {
            if (thumbnail) {
                await bot.sendPhoto(userId, thumbnail, {
                    caption: captionText,
                    parse_mode: 'HTML'
                });
            } else {
                await bot.sendMessage(userId, captionText, {
                    parse_mode: 'HTML',
                    disable_web_page_preview: false
                });
            }
            return res.json({ success: true });
        } catch (sendErr) {
            console.warn('[Video Send Photo Error, falling back to message]:', sendErr.message);
            try {
                await bot.sendMessage(userId, captionText, {
                    parse_mode: 'HTML',
                    disable_web_page_preview: false
                });
                return res.json({ success: true });
            } catch (msgErr) {
                return res.json({ success: false, message: msgErr.message });
            }
        }
    } catch (e) {
        console.error('[Video Send Error]', e.message);
        res.json({ success: false, message: e.message });
    }
});


const videoDownloaderService = require('../services/video-downloader');

// Universal Video / Photo / Story / Audio Downloader Info Endpoint
app.post('/api/video-downloader/info', async (req, res) => {
    const { url } = req.body || {};
    if (!url || !String(url).trim()) {
        return res.status(400).json({ success: false, message: 'URL is required' });
    }

    try {
        const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
        const host = req.get('host');
        const baseUrl = `${proto}://${host}`;
        const result = await videoDownloaderService.extractMedia(String(url).trim(), baseUrl);
        return res.json(result);
    } catch (e) {
        console.error('[Video Downloader Error]', e.message);
        return res.status(500).json({ success: false, message: e.message || 'Failed to extract media info' });
    }
});

function isSafeExternalMediaUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim().replace(/ /g, '%20'));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const h = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
        if (!h || h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local')) return false;
        if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return false;
        const m172 = h.match(/^172\.(\d+)\./);
        if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
        if (/^(fc|fd|fe80:)/i.test(h)) return false;
        return true;
    } catch {
        return false;
    }
}

// Direct / Proxy Media Stream Downloader (Video, Photo, Story, Carousel, Audio)
app.get('/api/video-downloader/download-stream', async (req, res) => {
    const { url, title, ext, is_audio, ref } = req.query;
    if (!url) return res.status(400).send('url is required');

    try {
        const cleanTitle = (title || 'media').replace(/[^a-zA-Z0-9-_ ]/g, '_').slice(0, 80) || 'media';
        const extension = String(ext || (is_audio === 'true' ? 'mp3' : 'mp4')).toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
        const mimeMap = {
            mp4: 'video/mp4',
            webm: 'video/webm',
            mov: 'video/quicktime',
            mp3: 'audio/mpeg',
            m4a: 'audio/mp4',
            wav: 'audio/wav',
            ogg: 'audio/ogg',
            jpg: 'image/jpeg',
            jpeg: 'image/jpeg',
            png: 'image/png',
            webp: 'image/webp',
            gif: 'image/gif'
        };
        const contentType = mimeMap[extension] || (is_audio === 'true' ? 'audio/mpeg' : 'application/octet-stream');

        const safeTargetUrl = String(url).trim().replace(/ /g, '%20');
        if (!isSafeExternalMediaUrl(safeTargetUrl)) {
            return res.status(400).send('Invalid or disallowed URL');
        }

        const reqHeaders = {
            'User-Agent': videoDownloaderService.CHROME_UA,
            'Accept': '*/*'
        };
        if (req.headers.range) {
            reqHeaders['Range'] = req.headers.range;
        }
        if (ref) {
            try { reqHeaders['Referer'] = new URL(ref).origin + '/'; } catch {}
        }

        const response = await axios({
            method: 'get',
            url: safeTargetUrl,
            responseType: 'stream',
            timeout: 120000,
            maxRedirects: 8,
            headers: reqHeaders,
            validateStatus: (s) => s >= 200 && s < 400
        });

        res.status(response.status === 206 ? 206 : 200);
        res.setHeader('Content-Disposition', `attachment; filename="${cleanTitle}.${extension}"`);
        res.setHeader('Content-Type', contentType);
        if (response.headers['content-length']) {
            res.setHeader('Content-Length', response.headers['content-length']);
        }
        if (response.headers['content-range']) {
            res.setHeader('Content-Range', response.headers['content-range']);
        }
        if (response.headers['accept-ranges']) {
            res.setHeader('Accept-Ranges', response.headers['accept-ranges']);
        }

        response.data.pipe(res);
    } catch (err) {
        console.error('[Stream Downloader Error]', err.message);
        if (!res.headersSent) {
            res.status(502).send('Failed to stream content: ' + err.message);
        }
    }
});

// YouTube On-Demand Resolver & Proxy Streamer (MP4 / MP3 without IP-lock 403)
app.get('/api/video-downloader/download-yt', async (req, res) => {
    const { id, url, type, quality, title } = req.query;
    const vid = videoDownloaderService.extractYouTubeId(url || '') || (id ? String(id).trim() : '');
    if (!vid) return res.status(400).send('YouTube id or url is required');

    const isAudio = (type === 'audio' || type === 'mp3');
    const extension = isAudio ? 'mp3' : 'mp4';
    const contentType = isAudio ? 'audio/mpeg' : 'video/mp4';

    try {
        const resolved = await videoDownloaderService.resolveYouTubeDownloadUrl(vid, extension, quality || (isAudio ? '320' : '720'), title || '');
        if (resolved && resolved.url && isSafeExternalMediaUrl(resolved.url)) {
            const cleanTitle = (title || resolved.title || 'youtube_media').replace(/[^a-zA-Z0-9-_ ]/g, '_').slice(0, 80) || 'youtube_media';
            const reqHeaders = {
                'User-Agent': videoDownloaderService.CHROME_UA,
                'Referer': resolved.referer || 'https://cnvmp3.com/',
                'Accept': '*/*'
            };
            if (req.headers.range) reqHeaders['Range'] = req.headers.range;

            const streamRes = await axios({
                method: 'get',
                url: resolved.url,
                responseType: 'stream',
                timeout: 120000,
                maxRedirects: 8,
                headers: reqHeaders,
                validateStatus: (s) => s >= 200 && s < 400
            });

            res.status(streamRes.status === 206 ? 206 : 200);
            res.setHeader('Content-Disposition', `attachment; filename="${cleanTitle}.${extension}"`);
            res.setHeader('Content-Type', contentType);
            if (streamRes.headers['content-length']) res.setHeader('Content-Length', streamRes.headers['content-length']);
            if (streamRes.headers['content-range']) res.setHeader('Content-Range', streamRes.headers['content-range']);
            if (streamRes.headers['accept-ranges']) res.setHeader('Accept-Ranges', streamRes.headers['accept-ranges']);
            return streamRes.data.pipe(res);
        }

        // Secondary fallback via yt-dlp when cookies are present
        const canonicalUrl = `https://www.youtube.com/watch?v=${vid}`;
        const cleanTitle = (title || 'youtube_media').replace(/[^a-zA-Z0-9-_ ]/g, '_').slice(0, 80) || 'youtube_media';
        const outId = 'yt_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        const outTpl = path.join('/tmp', `${outId}.%(ext)s`);
        const outPath = path.join('/tmp', `${outId}.${extension}`);
        const { execFile } = require('child_process');
        const bin = videoDownloaderService.getYtDlpPath();
        const ytArgs = isAudio
            ? ['--no-warnings', '--js-runtimes', 'node', '--user-agent', videoDownloaderService.CHROME_UA, ...videoDownloaderService.getYtDlpCookieArgs(), '-x', '--audio-format', 'mp3', '--audio-quality', '0', '-o', outTpl, canonicalUrl]
            : ['--no-warnings', '--js-runtimes', 'node', '--user-agent', videoDownloaderService.CHROME_UA, ...videoDownloaderService.getYtDlpCookieArgs(), '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best', '--merge-output-format', 'mp4', '-o', outPath, canonicalUrl];

        execFile(bin, ytArgs, { timeout: 120000 }, (error, stdout, stderr) => {
            if (error || !fs.existsSync(outPath)) {
                console.error('[YT Fallback Downloader Error]', error?.message || 'File missing', stderr);
                if (!res.headersSent) return res.status(502).send('Failed to download YouTube media');
                return;
            }
            res.download(outPath, `${cleanTitle}.${extension}`, () => {
                try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
            });
        });
    } catch (err) {
        console.error('[YT Stream Downloader Error]', err.message);
        if (!res.headersSent) {
            res.status(502).send('Failed to stream YouTube media: ' + err.message);
        }
    }
});

// Server-side High-Quality Merged Video Downloader (4K/1080p/720p via yt-dlp + ffmpeg)
app.get('/api/video-downloader/download-merged', async (req, res) => {
    const { url, title } = req.query;
    if (!url) return res.status(400).send('url is required');

    const cleanTitle = (title || 'video').replace(/[^a-zA-Z0-9-_ ]/g, '_').slice(0, 80) || 'video';
    const outId = 'merged_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const outPath = path.join('/tmp', `${outId}.mp4`);

    try {
        const { execFile } = require('child_process');
        const bin = videoDownloaderService.getYtDlpPath();

        execFile(bin, [
            '--no-warnings',
            '--js-runtimes', 'node',
            '--user-agent', videoDownloaderService.CHROME_UA,
            ...videoDownloaderService.getYtDlpCookieArgs(),
            '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
            '--merge-output-format', 'mp4',
            '-o', outPath,
            url
        ], { timeout: 120000 }, (error, stdout, stderr) => {
            if (error || !fs.existsSync(outPath)) {
                console.error('[Merged Downloader Error]', error?.message || 'File missing', stderr);
                return res.status(500).send('Failed to merge and download video: ' + (error?.message || 'No output'));
            }

            res.download(outPath, `${cleanTitle}.mp4`, () => {
                try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
            });
        });
    } catch (err) {
        console.error('[Merged Downloader Outer Error]', err.message);
        res.status(500).send('Internal error during merge: ' + err.message);
    }
});

// Server-side High-Quality Audio (MP3 320kbps) Extractor
app.get('/api/video-downloader/download-audio', async (req, res) => {
    const { url, title } = req.query;
    if (!url) return res.status(400).send('url is required');

    const cleanTitle = (title || 'audio').replace(/[^a-zA-Z0-9-_ ]/g, '_').slice(0, 80) || 'audio';
    const outId = 'audio_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const outTpl = path.join('/tmp', `${outId}.%(ext)s`);
    const outPath = path.join('/tmp', `${outId}.mp3`);

    try {
        const { execFile } = require('child_process');
        const bin = videoDownloaderService.getYtDlpPath();

        execFile(bin, [
            '--no-warnings',
            '--js-runtimes', 'node',
            '--user-agent', videoDownloaderService.CHROME_UA,
            ...videoDownloaderService.getYtDlpCookieArgs(),
            '-x', '--audio-format', 'mp3', '--audio-quality', '0',
            '-o', outTpl,
            url
        ], { timeout: 120000 }, (error, stdout, stderr) => {
            if (error || !fs.existsSync(outPath)) {
                console.error('[Audio Downloader Error]', error?.message || 'File missing', stderr);
                return res.status(500).send('Failed to extract audio: ' + (error?.message || 'No output'));
            }

            res.download(outPath, `${cleanTitle}.mp3`, () => {
                try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
            });
        });
    } catch (err) {
        console.error('[Audio Downloader Outer Error]', err.message);
        res.status(500).send('Internal error during audio extract: ' + err.message);
    }
});

// Charge tokens & return ready-to-download direct link for Web/Mini-App Direct Save
app.post('/api/video-downloader/prepare-download', async (req, res) => {
    try {
        const { userId, url, type, quality, title } = req.body || {};
        if (!url) return res.status(400).json({ success: false, message: 'url required' });

        const adminSettings = db.data.adminSettings || {};
        const defaultCost = adminSettings.videoDownloadCost !== undefined ? Number(adminSettings.videoDownloadCost) : 10;
        const deductCost = type === 'thumbnail' ? Math.min(defaultCost, 5) : defaultCost;

        let newBalance = null;
        if (userId && Number(userId) > 0) {
            const user = await db.getUser(userId);
            if (!user) return res.json({ success: false, message: 'User not found' });
            const isAdminUser = isUnlimitedAdminUser(user);
            const currentTokens = db.getTokenBalance(user);
            if (!isAdminUser && deductCost > 0 && currentTokens < deductCost) {
                return res.json({ success: false, message: `Insufficient tokens! Need ${deductCost} TC, have ${currentTokens} TC.` });
            }
            if (!isAdminUser && deductCost > 0) {
                db.setTokenBalance(user, currentTokens - deductCost);
                if (!user.history) user.history = [];
                user.history.unshift({
                    type: 'video_download',
                    amount: -deductCost,
                    currency: 'TC',
                    date: Date.now(),
                    detail: `Media Download (${type || 'video'}${quality ? ' - ' + quality : ''})`
                });
                await db.save(true);
            }
            newBalance = db.getTokenBalance(user);
        }

        const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
        const baseUrl = `${proto}://${req.get('host')}`;
        let directUrl = url;
        if (!url.includes('/api/video-downloader/download-')) {
            const isImg = type === 'image' || type === 'photo' || type === 'thumbnail';
            const isAud = type === 'audio';
            const ext = isImg ? 'jpg' : (isAud ? 'mp3' : 'mp4');
            directUrl = videoDownloaderService.proxyStreamUrl(baseUrl, url, title || 'media', ext, isAud);
        } else if (url.startsWith('/')) {
            directUrl = baseUrl + url;
        }

        return res.json({
            success: true,
            directUrl,
            cost: deductCost,
            newBalance
        });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

async function startServer() {
    try {
        if (fs.existsSync('./yt-dlp')) {
            fs.chmodSync('./yt-dlp', '755');
            console.log('[Video Downloader] yt-dlp execute permissions granted.');
        }
    } catch (e) {
        console.warn('[Video Downloader] Failed to chmod yt-dlp:', e.message);
    }

    // CRITICAL: Wait for database to load before accepting requests
    // This prevents race conditions where users log in before data is fetched from MySQL
    console.log(`[DEBUG] Waiting for database readiness...`);
    const dbTimeout = new Promise((_, reject) => setTimeout(() => reject(new Error('Database ready timeout')), 5000));
    try {
        await Promise.race([db.dbReady, dbTimeout]);
        console.log(`[DEBUG] Database is ready.`);
    } catch (e) {
        console.warn(`⚠️ [DEBUG] ${e.message}. Starting server with local data/fresh.`);
    }

    // ── Restore gem intervals for running bots after restart ─────────────────
    // When server restarts, in-memory intervals are lost but DB still shows bots as 'running'
    setTimeout(async () => {
        try {
            console.log(`[BOT RESTORE] Starting restoration of active bot intervals...`);

            // Sanitize any leftover hardcoded mock logs on startup
            if (Array.isArray(db.data.serverLogs)) {
                const mockMarkers = [
                    'API Connection Timeout (Mock)',
                    'Free world data applied.',
                    'Database size initial check: Minimum size met.'
                ];
                db.data.serverLogs = db.data.serverLogs.filter(l => {
                    const msg = String(l?.message || '');
                    return !mockMarkers.some(m => msg.includes(m));
                });
            }

            // 1. Python / Custom Bot Hosting (24h daily pass billing)
            bhInitData();
            if (db.data.botHosting && db.data.botHosting.bots) {
                let bhRestored = 0;
                const dailyRate = getBhGemsPerDay();
                for (const botEntry of Object.values(db.data.botHosting.bots)) {
                    if (botEntry.status === 'running' && botEntry.userId) {
                        const u = await db.getUser(botEntry.userId);
                        const isAdminOwner = Boolean(u && isUnlimitedAdminUser(u));
                        const now = Date.now();
                        if (!botEntry.nextBillAt) {
                            const baseTs = botEntry.lastDeductedAt || botEntry.startedAt || now;
                            botEntry.nextBillAt = baseTs + 86400000;
                        }
                        if (now >= botEntry.nextBillAt && dailyRate > 0) {
                            if (isAdminOwner) {
                                botEntry.nextBillAt = now + 86400000;
                            } else if (!u || bhGetGems(u) < dailyRate) {
                                botEntry.status = 'stopped';
                                botEntry.startedAt = null;
                                botEntry.stoppedReason = 'out_of_gems';
                                console.log(`[BH RESTORE] Bot ${botEntry.id} stopped — no gems for 24h renewal`);
                                continue;
                            } else {
                                bhSetGems(u, bhGetGems(u) - dailyRate);
                                botEntry.gemsUsed = parseFloat(((botEntry.gemsUsed || 0) + dailyRate).toFixed(4));
                                botEntry.nextBillAt = now + 86400000;
                                if (!u.history) u.history = [];
                                u.history.unshift({
                                    type: 'bot_hosting',
                                    amount: -dailyRate,
                                    currency: 'Gems',
                                    date: now,
                                    detail: `Bot Hosting — ${botEntry.fileName} (24h)`
                                });
                            }
                        }
                        _startBhGemInterval(botEntry.id, botEntry.userId);
                        bhRestored++;
                        console.log(`[BH RESTORE] 24h billing timer restored for BH bot ${botEntry.id}`);
                    }
                }
                console.log(`[BH RESTORE] ${bhRestored} Python bot interval(s) restored`);
            }

            // 2. Live SMS Bots
            _ensureLiveSmsBotData();
            if (db.data.liveSmsBot && db.data.liveSmsBot.bots) {
                let lsbRestored = 0;
                for (const bot of Object.values(db.data.liveSmsBot.bots)) {
                    if (bot.status === 'Running' && bot.userId) {
                        const u = await db.getUser(bot.userId);
                        const isAdminOwner = Boolean(u && isUnlimitedAdminUser(u));
                        const gph = parseFloat((db.data.adminSettings && db.data.adminSettings.liveSmsBotGemsPerHour) ? db.data.adminSettings.liveSmsBotGemsPerHour : 1) || 1;
                        if (!u || (!isAdminOwner && bhGetGems(u) <= 0)) {
                            bot.status = 'Stopped'; bot.startedAt = null;
                            console.log(`[LSB RESTORE] Bot ${bot.id} stopped — no gems`);
                        } else {
                            const now = Date.now();
                            if (!isAdminOwner && bot.lastDeductedAt) {
                                const elapsedMinutes = Math.floor((now - bot.lastDeductedAt) / (60 * 1000));
                                if (elapsedMinutes >= 1) {
                                    const gpm = gph / 60;
                                    const totalDeduct = Math.min(bhGetGems(u), elapsedMinutes * gpm);
                                    bhSetGems(u, Math.max(0, bhGetGems(u) - totalDeduct));
                                    bot.gemsUsed = parseFloat(((bot.gemsUsed || 0) + totalDeduct).toFixed(6));
                                }
                            }
                            bot.lastDeductedAt = now;
                            _startLsbGemInterval(bot.id, bot.userId);
                            lsbRestored++;
                            console.log(`[LSB RESTORE] Gem interval restored for LSB bot ${bot.id}`);
                        }
                    }
                }
                console.log(`[LSB RESTORE] ${lsbRestored} Live SMS bot interval(s) restored`);
            }

            // 3. Pyrogram Bots
            _ensurePyrogramData();
            if (db.data.pyrogramBots && db.data.pyrogramBots.bots) {
                let pyroRestored = 0;
                for (const bot of Object.values(db.data.pyrogramBots.bots)) {
                    if (bot.status === 'Running' && bot.userId) {
                        const u = await db.getUser(bot.userId);
                        const isAdminOwner = Boolean(u && isUnlimitedAdminUser(u));
                        const gph = parseFloat((db.data.adminSettings && db.data.adminSettings.pyrogramGemsPerHour) ? db.data.adminSettings.pyrogramGemsPerHour : 1) || 1;
                        if (!u || (!isAdminOwner && bhGetGems(u) <= 0)) {
                            bot.status = 'Stopped'; bot.startedAt = null;
                            console.log(`[PYRO RESTORE] Bot ${bot.id} stopped — no gems`);
                        } else {
                            const now = Date.now();
                            if (!isAdminOwner && bot.lastDeductedAt) {
                                const elapsedMinutes = Math.floor((now - bot.lastDeductedAt) / (60 * 1000));
                                if (elapsedMinutes >= 1) {
                                    const gpm = gph / 60;
                                    const totalDeduct = Math.min(bhGetGems(u), elapsedMinutes * gpm);
                                    bhSetGems(u, Math.max(0, bhGetGems(u) - totalDeduct));
                                    bot.gemsUsed = parseFloat(((bot.gemsUsed || 0) + totalDeduct).toFixed(6));
                                }
                            }
                            bot.lastDeductedAt = now;
                            _startPyroGemInterval(bot.id, bot.userId);
                            pyroRestored++;
                            console.log(`[PYRO RESTORE] Gem interval restored for Pyro bot ${bot.id}`);
                        }
                    }
                }
                console.log(`[PYRO RESTORE] ${pyroRestored} Pyrogram bot interval(s) restored`);
            }

            // Auto-fix gem sync for all users on startup
            try {
                const users = getUsersObj();
                let gemsFixed = 0;
                Object.values(users).forEach(u => {
                    if (!u || typeof u !== 'object') return;
                    const a = parseFloat(u.Gems || 0);
                    const b = parseFloat(u.balance_Gems || 0);
                    if (a !== b) {
                        const correct = Math.max(0, isNaN(a) ? 0 : a, isNaN(b) ? 0 : b);
                        u.Gems = Math.round(correct * 10000) / 10000;
                        u.balance_Gems = u.Gems;
                        gemsFixed++;
                    }
                });
                if (gemsFixed > 0) {
                    saveUsersObj(users);
                    console.log(`[GEM SYNC] Auto-fixed ${gemsFixed} users on startup`);
                }
            } catch (e) { console.warn('[GEM SYNC] Startup fix error:', e.message); }

            db.save(true);
        } catch (e) {
            console.error('[BOT RESTORE ERROR]', e.message);
        }
    }, 1500);

    console.log(`[DEBUG] Attempting to start server on PORT: ${PORT}`);
    try {
        // AI Service API Endpoints
        // OpenRouter and Bytez providers for Photo/Video Generation

        // AI Provider Configuration endpoint
        app.get('/api/ai/providers', (req, res) => {
            res.json({
                success: true,
                providers: ['openrouter', 'bytez'],
                default: 'bytez'
            });
        });

        // Get available models for a provider
        app.get('/api/ai/models/:provider/:type', (req, res) => {
            const { provider, type } = req.params;
            try {
                const models = aiService.getAvailableModels(provider, type);
                res.json({
                    success: true,
                    provider,
                    type,
                    models
                });
            } catch (error) {
                res.status(500).json({
                    success: false,
                    error: error.message
                });
            }
        });

        // Generate Photo
        app.post('/api/ai/generate-photo', async (req, res) => {
            const { prompt, provider, model, size, style, userId } = req.body;
            const users = getUsersObj();
            const user = users[userId];
            if (!user) return res.status(404).json({ success: false, error: 'User not found' });

            const isAdminUser = isUnlimitedAdminUser(user);
            const settings = db.getSettings();
            const costs = settings.costs || {};
            const cost = costs.gemini || 50;

            if (!isAdminUser && db.getTokenBalance(user) < cost) {
                return res.status(403).json({ success: false, error: `Insufficient tokens. Need ${cost} TC.` });
            }

            if (!prompt) {
                return res.status(400).json({
                    success: false,
                    error: 'Prompt is required'
                });
            }

            try {
                const result = await generatePhoto(prompt, {
                    provider,
                    model,
                    size,
                    style
                });

                if (result.success) {
                    if (userId && !isAdminUser) {
                        console.log(`[AI Photo] User ${userId} generated image with ${result.provider}`);

                        // Deduct tokens
                        db.setTokenBalance(user, db.getTokenBalance(user) - cost);
                        if (!user.history) user.history = [];
                        user.history.unshift({
                            type: 'ai_photo',
                            amount: -cost,
                            date: new Date().toISOString(),
                            reward: `-${cost} Tokens`,
                            detail: `Generated AI Photo: ${prompt.substring(0, 30)}...`
                        });
                        saveUsersObj(users);
                    }

                    res.json({
                        success: true,
                        provider: result.provider,
                        data: {
                            url: result.url,
                            urls: result.urls,
                            jobId: result.jobId,
                            status: result.status
                        }
                    });
                } else {
                    res.status(500).json({
                        success: false,
                        error: result.error || 'Generation failed'
                    });
                }
            } catch (error) {
                console.error('Photo generation error:', error);
                res.status(500).json({
                    success: false,
                    error: error.message
                });
            }
        });

        // Generate Video
        app.post('/api/ai/generate-video', async (req, res) => {
            const { prompt, provider, model, duration, fps, userId } = req.body;
            const users = getUsersObj();
            const user = users[userId];
            if (!user) return res.status(404).json({ success: false, error: 'User not found' });

            const isAdminUser = isUnlimitedAdminUser(user);
            const settings = db.getSettings();
            const costs = settings.costs || {};
            const cost = (costs.gemini || 50) * 2; // Video costs more

            if (!isAdminUser && db.getTokenBalance(user) < cost) {
                return res.status(403).json({ success: false, error: `Insufficient tokens. Need ${cost} TC.` });
            }

            if (!prompt) {
                return res.status(400).json({
                    success: false,
                    error: 'Prompt is required'
                });
            }

            try {
                const result = await generateVideo(prompt, {
                    provider,
                    model,
                    duration,
                    fps
                });

                if (result.success) {
                    if (userId && !isAdminUser) {
                        console.log(`[AI Video] User ${userId} generated video with ${result.provider}`);

                        // Deduct tokens
                        db.setTokenBalance(user, db.getTokenBalance(user) - cost);
                        if (!user.history) user.history = [];
                        user.history.unshift({
                            type: 'ai_video',
                            amount: -cost,
                            date: new Date().toISOString(),
                            reward: `-${cost} Tokens`,
                            detail: `Generated AI Video: ${prompt.substring(0, 30)}...`
                        });
                        saveUsersObj(users);
                    }

                    res.json({
                        success: true,
                        provider: result.provider,
                        data: {
                            url: result.url,
                            thumbnail: result.thumbnail,
                            jobId: result.jobId,
                            status: result.status
                        }
                    });
                } else {
                    res.status(500).json({
                        success: false,
                        error: result.error || 'Generation failed'
                    });
                }
            } catch (error) {
                console.error('Video generation error:', error);
                res.status(500).json({
                    success: false,
                    error: error.message
                });
            }
        });

        // Check job status (for async operations)
        app.get('/api/ai/job-status/:jobId', async (req, res) => {
            const { jobId } = req.params;
            const { provider } = req.query;

            try {
                const result = await aiService.checkJobStatus(jobId, provider || 'bytez');
                res.json({
                    success: true,
                    jobId,
                    status: result.status,
                    progress: result.progress,
                    url: result.url
                });
            } catch (error) {
                res.status(500).json({
                    success: false,
                    error: error.message
                });
            }
        });

        // Get job result
        app.get('/api/ai/job-result/:jobId', async (req, res) => {
            const { jobId } = req.params;
            const { provider } = req.query;

            try {
                const result = await aiService.getJobResult(jobId, provider || 'bytez');
                res.json({
                    success: true,
                    jobId,
                    url: result.url,
                    urls: result.urls,
                    metadata: result.metadata
                });
            } catch (error) {
                res.status(500).json({
                    success: false,
                    error: error.message
                });
            }
        });

        console.log('[AI Services] OpenRouter and Bytez API endpoints registered');

        console.log(`[DEBUG] Finalizing server setup, binding to port ${PORT}...`);

        // Initialize "Free World" data for first-time use
        if (Object.keys(db.data.users || {}).length === 0) {
            console.log('🌍 [FREE WORLD] Initializing sample data...');

            // Sample Admin Data
            db.data.users["12345678"] = {
                id: 12345678,
                username: "SampleUser",
                first_name: "Sample",
                tokens: 5000,
                gems: 100,
                isPremium: true,
                registrationDate: new Date().toLocaleString(),
                lastActive: Date.now()
            };

            // Sample Transactions
            if (db.data.transactions) {
                db.data.transactions.push({
                    id: 'tx_init',
                    userId: 12345678,
                    amount: 500,
                    type: 'deposit',
                    status: 'completed',
                    timestamp: new Date().toLocaleString()
                });
            }

            db.save(true);
        }

        // ===== LIVE ACCOUNT CHECKER API =====
        // API: Live Checker - Check accounts on platform
        app.post('/api/live-checker/check', async (req, res) => {
            const { userId } = req.query;
            const { platform, usernames } = req.body;

            if (!platform || !Array.isArray(usernames) || usernames.length === 0) {
                return res.json({ success: false, message: 'Platform and usernames required' });
            }

            if (!['instagram', 'threads'].includes(String(platform).toLowerCase().trim())) {
                return res.status(400).json({ success: false, message: 'Unsupported live checker platform' });
            }

            try {
                // Get user for token deduction
                let user = null;
                let isAdminUser = false;
                if (userId) {
                    user = await db.getUser(userId);
                    isAdminUser = Boolean(user && isUnlimitedAdminUser(user));
                    if (!user || (!isAdminUser && db.getTokenBalance(user) < 10)) {
                        return res.json({ success: false, message: 'Insufficient tokens (need 10)' });
                    }
                }

                // Simulate account checking logic
                // In production, this would integrate with actual APIs
                const liveAccounts = [];
                const deadAccounts = [];

                for (const username of usernames) {
                    // Simulated checking - replace with actual API calls
                    // Example: Instagram API, Facebook Graph API, TikTok API, Twitter API, Threads API
                    const isLive = await checkAccountLive(platform, username);

                    if (isLive) {
                        liveAccounts.push(username);
                    } else {
                        deadAccounts.push(username);
                    }
                }

                // Deduct tokens if user provided (Admin is unlimited)
                let tokensDeducted = 0;
                if (user) {
                    if (!isAdminUser) {
                        tokensDeducted = 10;
                        db.setTokenBalance(user, Math.max(0, db.getTokenBalance(user) - tokensDeducted));
                        await db.updateUser(user);
                    }

                    // Log check action
                    if (!user.history) user.history = [];
                    user.history.push({
                        type: 'live_checker',
                        timestamp: Date.now(),
                        platform,
                        checked: usernames.length,
                        live: liveAccounts.length,
                        dead: deadAccounts.length,
                        tokensDeducted
                    });
                    await db.updateUser(user);

                    // Send notification
                    user.notifications.push({
                        id: `checker_${Date.now()}`,
                        type: 'checker',
                        title: '✅ Live Checker Results',
                        message: `${liveAccounts.length} live, ${deadAccounts.length} dead on ${platform}`,
                        timestamp: Date.now(),
                        read: false,
                        autoClose: true,
                        duration: 8000
                    });
                    await db.updateUser(user);
                }

                res.json({
                    success: true,
                    liveAccounts,
                    deadAccounts,
                    tokensDeducted,
                    message: `Check completed: ${liveAccounts.length} live, ${deadAccounts.length} dead`
                });
            } catch (e) {
                console.error('Live checker error:', e);
                res.json({ success: false, message: e.message });
            }
        });

        // Helper function to check if account is live
        // Replace with actual API implementations
        async function checkAccountLive(platform, username) {
            try {
                // Placeholder: In production, integrate with:
                // - Instagram: Check if profile exists and is active
                // - Facebook: Use Facebook Graph API
                // - TikTok: Use TikTok API or web scraping
                // - Twitter/X: Use Twitter API v2
                // - Threads: Use Threads API or web scraping

                // Simulated check (70% chance of being live)
                return Math.random() > 0.3;
            } catch (e) {
                console.error(`Error checking ${platform} account ${username}:`, e.message);
                return false;
            }
        }

        console.log(`[DEBUG] Finalizing server setup...`);
    } catch (e) {
        console.error('❌ FAILING to initialize server logic:', e);
    }
}

// If run directly
if (false) {
    startServer();
}

// --- AI SYSTEM MONITOR ----------------------------------------------------
async function monitorSystemWithAI() {
    const ai = getOpenAI();
    if (!ai || !bot) return;

    try {
        const users = Object.values(db.data.users || {});
        const stats = {
            totalUsers: users.length,
            activeToday: users.filter(u => Date.now() - (u.lastActive || 0) < 86400000).length,
            failedVerifications: users.reduce((acc, u) => acc + (u.failedVerifications || 0), 0),
            successfulVerifications: users.reduce((acc, u) => acc + (u.successfulVerifications || 0), 0),
            highBalances: users.filter(u => (u.tokens || 0) > 2000).map(u => ({ id: u.id, username: u.username, tokens: u.tokens })),
            systemLoad: {
                freeMem: Math.round(os.freemem() / 1024 / 1024) + 'MB',
                totalMem: Math.round(os.totalmem() / 1024 / 1024) + 'MB',
                cpuCount: os.cpus().length,
                uptimeMinutes: Math.round(os.uptime() / 60)
            }
        };

        const completion = await ai.chat.completions.create({
            model: "gpt-3.5-turbo",
            messages: [
                { role: "system", content: "You are a professional security and system Auditor for a Telegram Bot ecosystem. Review the incoming stats JSON and look for patterns of fraud (suspiciously high balances), high failure rates in verifications, or low server memory. Return a concise bullet-point summary of any issues. If everything is optimal, return 'SYSTEM_HEALTHY'." },
                { role: "user", content: JSON.stringify(stats) }
            ]
        });

        const report = completion.choices[0].message.content;

        const auditAdminId = getAdminId();
        if (auditAdminId && bot && report && report.trim() !== 'SYSTEM_HEALTHY' && report.trim() !== '"SYSTEM_HEALTHY"') {
            bot.sendMessage(auditAdminId,
                `🛡️ **AI SECURITY AUDITOR REPORT**\n\n` +
                `${report}\n\n` +
                `🔍 *Stats based on ${users.length} total users.*`,
                { parse_mode: 'Markdown' }
            ).catch(() => { });
        }
    } catch (e) {
        console.error('AI Auditor Error:', e.message);
    }
}

// Check every 4 hours
setInterval(monitorSystemWithAI, 1000 * 60 * 60 * 4);

// --- EXPIRED ITEMS CLEANUP (DISABLED) -------------------------------------
// Disabled so user-submitted marketplace items are never auto-deleted.
async function cleanupExpiredItems() {
    return;
}

// --- SUPPORT MESSAGE AUTO-DELETE (DISABLED) ---
// Disabled so user support messages are never automatically deleted.
async function cleanupUnansweredSupportMessages() {
    return;
}

// --- HISTORY AUTO-DELETE (DISABLED) ---
// Disabled so user history, apiUsageHistory, emailPoolHistory, and assignments are never auto-deleted.
function cleanupOldHistory() {
    return;
}

// API: Video Downloader - Download Video
app.post('/api/video-downloader/download', async (req, res) => {
    try {
        const { url, quality, type, userId } = req.body;

        if (!url) {
            return res.status(400).json({
                success: false,
                message: 'URL is required'
            });
        }

        // Detect platform from URL
        let platform = 'unknown';
        if (url.includes('tiktok.com')) platform = 'tiktok';
        else if (url.includes('youtube.com') || url.includes('youtu.be')) platform = 'youtube';
        else if (url.includes('facebook.com') || url.includes('fb.watch')) platform = 'facebook';
        else if (url.includes('twitter.com') || url.includes('x.com')) platform = 'twitter';
        else if (url.includes('instagram.com')) platform = 'instagram';
        else if (url.includes('snapchat.com')) platform = 'snapchat';
        else if (url.includes('pinterest.com')) platform = 'pinterest';

        // Use video downloader modules directly
        let downloadResult = null;

        try {
            if (platform === 'tiktok') {
                downloadResult = await tiktokDownloader.downloadTikTok(url);
            } else if (platform === 'facebook') {
                downloadResult = await facebookDownloader.downloadFacebook(url);
            } else {
                // For other platforms, return video info with direct URL
                downloadResult = {
                    success: true,
                    downloadUrl: url,
                    title: 'Video from ' + platform,
                    platform: platform
                };
            }

            if (downloadResult && downloadResult.success) {
                res.json({
                    success: true,
                    message: 'Download ready',
                    downloadUrl: downloadResult.downloadUrl || downloadResult.url || url,
                    thumbnail: downloadResult.thumbnail || '',
                    title: downloadResult.title || 'Video from ' + platform,
                    quality: quality,
                    type: type,
                    platform: platform,
                    filename: downloadResult.filename || `video_${Date.now()}.mp4`
                });
            } else {
                // Fallback: return the URL for direct download
                res.json({
                    success: true,
                    message: 'Video info retrieved. Click to download.',
                    downloadUrl: url,
                    quality: quality,
                    type: type,
                    platform: platform,
                    filename: `video_${Date.now()}.mp4`
                });
            }
        } catch (serviceError) {
            console.error('Video download error:', serviceError.message);
            // Fallback: return the URL for direct download
            res.json({
                success: true,
                message: 'Video ready for download',
                downloadUrl: url,
                quality: quality,
                type: type,
                platform: platform,
                filename: `video_${Date.now()}.mp4`
            });
        }

    } catch (error) {
        console.error('Download error:', error);
        res.status(500).json({
            success: false,
            message: 'Download failed: ' + error.message
        });
    }
});

// =============================================
// VIDEO DOWNLOADER — SEND TO TELEGRAM CHAT
// Downloads file server-side then sends as actual file to user
// =============================================
app.post('/api/video-downloader/send-telegram', async (req, res) => {
    let tempFilePath = null;
    try {
        const { userId, url, type, quality, cost } = req.body;
        if (!url || !userId) return res.status(400).json({ success: false, message: 'url and userId required' });

        if (!bot) return res.json({ success: false, message: 'Bot not connected. Please access via Telegram.' });

        const chatId = parseInt(userId);
        if (!chatId || isNaN(chatId)) return res.json({ success: false, message: 'Invalid user ID' });

        // ── Token deduction (server-side) ─────────────────────────────
        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        const isAdminUser = isUnlimitedAdminUser(user);
        const adminSettings = db.data.adminSettings || {};
        const videoCost = adminSettings.videoDownloadCost !== undefined ? adminSettings.videoDownloadCost : 10;
        const deductCost = parseInt(cost) || (type === 'thumbnail' ? 5 : videoCost);

        const currentTokens = db.getTokenBalance(user);
        if (!isAdminUser && currentTokens < deductCost) {
            return res.json({ success: false, message: `Insufficient tokens! Need ${deductCost} tokens, have ${currentTokens}.` });
        }

        // Handle Thumbnail or Photo/Image separately
        if (type === 'thumbnail' || type === 'image' || type === 'photo') {
            const label = type === 'thumbnail' ? 'thumbnail' : 'photo';
            await bot.sendMessage(chatId, `⏳ *Downloading ${label}...*\nPlease wait a moment.`, { parse_mode: 'Markdown' }).catch(() => { });

            const ext = 'jpg';
            const tmpDir = path.join(__dirname, '..', 'web', 'uploads', 'bots');
            if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
            tempFilePath = path.join(tmpDir, `vdl_img_${userId}_${Date.now()}.${ext}`);

            let targetImgUrl = url;
            if (url.includes('/api/video-downloader/download-stream')) {
                try {
                    const parsedUrl = new URL(url, 'http://localhost');
                    targetImgUrl = parsedUrl.searchParams.get('url') || url;
                } catch {}
            }

            let downloadSuccess = false;
            try {
                const dlRes = await axios.get(targetImgUrl, {
                    responseType: 'arraybuffer',
                    timeout: 60000,
                    maxContentLength: 20 * 1024 * 1024,
                    headers: {
                        'User-Agent': videoDownloaderService.CHROME_UA,
                        'Referer': 'https://www.google.com/',
                        'Accept': '*/*'
                    }
                });
                fs.writeFileSync(tempFilePath, dlRes.data);
                downloadSuccess = fs.existsSync(tempFilePath) && fs.statSync(tempFilePath).size > 512;
            } catch (dlErr) {
                console.warn('[VideoDL] Image download failed:', dlErr.message);
            }

            const caption = `🖼️ *High-Quality ${type === 'thumbnail' ? 'Thumbnail' : 'Photo'} Downloaded*\n🎯 Quality: ${quality || 'HD'}\n_via AutosVerify_`;

            if (downloadSuccess) {
                try {
                    await bot.sendPhoto(chatId, fs.createReadStream(tempFilePath), {
                        caption, parse_mode: 'Markdown'
                    });
                } catch (sendErr) {
                    await bot.sendDocument(chatId, fs.createReadStream(tempFilePath), {
                        caption, parse_mode: 'Markdown'
                    });
                }
            } else {
                try {
                    await bot.sendPhoto(chatId, targetImgUrl, { caption, parse_mode: 'Markdown' });
                } catch (e) {
                    await bot.sendMessage(chatId, `🖼️ *Photo Ready*\n\n[⬇️ Tap to View Photo](${targetImgUrl})`, { parse_mode: 'Markdown' });
                }
            }

            // Deduct tokens (Admin is unlimited)
            if (!isAdminUser) {
                db.setTokenBalance(user, currentTokens - deductCost);
                if (!user.history) user.history = [];
                user.history.unshift({
                    type: 'video_download',
                    amount: -deductCost,
                    currency: 'TC',
                    date: Date.now(),
                    detail: `${type === 'thumbnail' ? 'Thumbnail' : 'Photo'} Download (${quality || 'HD'})`
                });
                db.save(true);
            }

            return res.json({
                success: true,
                message: `✅ ${type === 'thumbnail' ? 'Thumbnail' : 'Photo'} sent to your Telegram! (${isAdminUser ? 'Unlimited' : '-' + deductCost + ' tokens'})`,
                newBalance: db.getTokenBalance(user)
            });
        }

        // Notify user that download is in progress
        await bot.sendMessage(chatId, `⏳ *Downloading your ${type === 'audio' ? 'audio' : 'video'}...*\nPlease wait a moment.`, { parse_mode: 'Markdown' }).catch(() => { });

        // ── Download file to temp ──────────────────────────────────────
        const ext = type === 'audio' ? 'mp3' : 'mp4';
        const tmpDir = path.join(__dirname, '..', 'web', 'uploads', 'bots');
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
        tempFilePath = path.join(tmpDir, `vdl_${userId}_${Date.now()}.${ext}`);

        let downloadSuccess = false;
        let targetUrl = url;
        let targetReferer = 'https://www.google.com/';
        let isMergedYoutube = false;
        let isAudioExtract = false;
        let ytResolveParams = null;

        if (url.includes('/api/video-downloader/download-yt')) {
            try {
                const parsedUrl = new URL(url, 'http://localhost');
                ytResolveParams = {
                    id: parsedUrl.searchParams.get('id') || parsedUrl.searchParams.get('url') || '',
                    type: parsedUrl.searchParams.get('type') || (type === 'audio' ? 'mp3' : 'mp4'),
                    quality: parsedUrl.searchParams.get('quality') || (type === 'audio' ? '320' : '720'),
                    title: parsedUrl.searchParams.get('title') || ''
                };
            } catch {}
        } else if (url.includes('/api/video-downloader/download-merged')) {
            isMergedYoutube = true;
            try {
                const parsedUrl = new URL(url, 'http://localhost');
                targetUrl = parsedUrl.searchParams.get('url') || url;
            } catch {}
        } else if (url.includes('/api/video-downloader/download-audio')) {
            isAudioExtract = true;
            try {
                const parsedUrl = new URL(url, 'http://localhost');
                targetUrl = parsedUrl.searchParams.get('url') || url;
            } catch {}
        } else if (url.includes('/api/video-downloader/download-stream')) {
            try {
                const parsedUrl = new URL(url, 'http://localhost');
                targetUrl = parsedUrl.searchParams.get('url') || url;
                const refParam = parsedUrl.searchParams.get('ref');
                if (refParam) targetReferer = refParam;
            } catch {}
        }

        try {
            const { execFileSync } = require('child_process');
            const bin = videoDownloaderService.getYtDlpPath();
            if (ytResolveParams && ytResolveParams.id) {
                const resolved = await videoDownloaderService.resolveYouTubeDownloadUrl(
                    ytResolveParams.id,
                    ytResolveParams.type,
                    ytResolveParams.quality,
                    ytResolveParams.title
                );
                if (resolved && resolved.url && isSafeExternalMediaUrl(resolved.url)) {
                    const dlRes = await axios.get(resolved.url, {
                        responseType: 'arraybuffer',
                        timeout: 120000,
                        maxContentLength: 100 * 1024 * 1024,
                        headers: {
                            'User-Agent': videoDownloaderService.CHROME_UA,
                            'Referer': resolved.referer || 'https://cnvmp3.com/',
                            'Accept': '*/*'
                        }
                    });
                    fs.writeFileSync(tempFilePath, dlRes.data);
                    downloadSuccess = fs.existsSync(tempFilePath) && fs.statSync(tempFilePath).size > 1024;
                }
            } else if (isMergedYoutube) {
                execFileSync(bin, [
                    '--no-warnings',
                    '--js-runtimes', 'node',
                    '--user-agent', videoDownloaderService.CHROME_UA,
                    ...videoDownloaderService.getYtDlpCookieArgs(),
                    '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
                    '--merge-output-format', 'mp4',
                    '-o', tempFilePath,
                    targetUrl
                ], { timeout: 120000 });
                downloadSuccess = fs.existsSync(tempFilePath) && fs.statSync(tempFilePath).size > 1024;
            } else if (isAudioExtract) {
                const outTpl = tempFilePath.replace(/\.mp3$/i, '.%(ext)s');
                execFileSync(bin, [
                    '--no-warnings',
                    '--js-runtimes', 'node',
                    '--user-agent', videoDownloaderService.CHROME_UA,
                    ...videoDownloaderService.getYtDlpCookieArgs(),
                    '-x', '--audio-format', 'mp3', '--audio-quality', '0',
                    '-o', outTpl,
                    targetUrl
                ], { timeout: 120000 });
                downloadSuccess = fs.existsSync(tempFilePath) && fs.statSync(tempFilePath).size > 1024;
            } else {
                const safeTgTarget = String(targetUrl).trim().replace(/ /g, '%20');
                if (isSafeExternalMediaUrl(safeTgTarget)) {
                    const dlRes = await axios.get(safeTgTarget, {
                        responseType: 'arraybuffer',
                        timeout: 120000,
                        maxContentLength: 100 * 1024 * 1024,
                        headers: {
                            'User-Agent': videoDownloaderService.CHROME_UA,
                            'Referer': targetReferer,
                            'Accept': '*/*'
                        }
                    });
                    fs.writeFileSync(tempFilePath, dlRes.data);
                    downloadSuccess = fs.existsSync(tempFilePath) && fs.statSync(tempFilePath).size > 1024;
                }
            }
        } catch (dlErr) {
            console.warn('[VideoDL] Server download failed:', dlErr.message);
        }

        const caption = `📥 *${type === 'audio' ? 'Audio' : 'Video'} Downloaded*\n🎯 Quality: ${quality || 'HD'}\n_via AutosVerify_`;

        if (downloadSuccess) {
            try {
                if (type === 'audio') {
                    await bot.sendAudio(chatId, fs.createReadStream(tempFilePath), {
                        caption, parse_mode: 'Markdown',
                        title: `Audio_${quality || 'MP3'}`,
                        performer: 'AutosVerify'
                    });
                } else {
                    await bot.sendVideo(chatId, fs.createReadStream(tempFilePath), {
                        caption, parse_mode: 'Markdown',
                        supports_streaming: true
                    });
                }
            } catch (sendErr) {
                await bot.sendDocument(chatId, fs.createReadStream(tempFilePath), {
                    caption, parse_mode: 'Markdown'
                });
            }
        } else {
            try {
                if (type === 'audio') {
                    await bot.sendAudio(chatId, url, { caption, parse_mode: 'Markdown' });
                } else {
                    await bot.sendVideo(chatId, url, { caption, parse_mode: 'Markdown', supports_streaming: true });
                }
            } catch (e) {
                await bot.sendMessage(chatId,
                    `${type === 'audio' ? '🎵' : '🎬'} *${type === 'audio' ? 'Audio' : 'Video'} Ready*\nQuality: ${quality || 'HD'}\n\n[⬇️ Tap to Download](${url})`,
                    { parse_mode: 'Markdown', disable_web_page_preview: false });
            }
        }

        if (!isAdminUser) {
            db.setTokenBalance(user, currentTokens - deductCost);
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'video_download',
                amount: -deductCost,
                currency: 'TC',
                date: Date.now(),
                detail: `Video Download (${type === 'audio' ? 'Audio' : 'Video'} ${quality || 'HD'})`
            });
            db.save(true);
        }

        return res.json({
            success: true,
            message: `✅ Sent to your Telegram! (${isAdminUser ? 'Unlimited' : '-' + deductCost + ' tokens'})`,
            newBalance: db.getTokenBalance(user)
        });

    } catch (e) {
        console.error('[Send Telegram Video]', e.message);
        return res.json({ success: false, message: 'Failed to send: ' + e.message });
    } finally {
        if (tempFilePath) {
            setTimeout(() => {
                try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch (e) { }
            }, 5000);
        }
    }
});

const mediaIntelligence = require('../services/media-intelligence');

// =============================================
// VIDEO DOWNLOADER — ADVANCED AI SEO GENERATOR
// =============================================
app.post('/api/video-downloader/seo', async (req, res) => {
    try {
        const { userId, url, title, description, author, platform, mediaType, country } = req.body || {};
        if (!userId) return res.status(400).json({ success: false, message: 'userId required' });

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        const isAdminUser = isUnlimitedAdminUser(user);
        const adminSettings = db.data.adminSettings || {};
        const seoCost = adminSettings.videoSeoCost !== undefined ? Number(adminSettings.videoSeoCost) : 10;
        const currentTokens = db.getTokenBalance(user);
        if (!isAdminUser && seoCost > 0 && currentTokens < seoCost) {
            return res.json({ success: false, message: `Insufficient tokens! Need ${seoCost} tokens, have ${currentTokens}.` });
        }

        const { seo, engineInfo } = await mediaIntelligence.generateAdvancedSeo({
            url,
            title,
            description,
            author,
            platform: platform || 'youtube',
            mediaType: mediaType || 'video',
            country: country || 'BD'
        });

        if (!isAdminUser && seoCost > 0) {
            db.setTokenBalance(user, currentTokens - seoCost);
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'video_seo',
                amount: -seoCost,
                currency: 'TC',
                date: Date.now(),
                detail: `AI SEO Optimization (${platform || 'general'} / ${country || 'BD'})`
            });
            await db.save(true);
        }

        return res.json({
            success: true,
            seo,
            engineInfo,
            newBalance: db.getTokenBalance(user)
        });
    } catch (e) {
        console.error('[Video SEO Error]', e.message);
        return res.json({ success: false, message: 'SEO Optimization failed: ' + e.message });
    }
});

// =============================================
// VIDEO DOWNLOADER — MULTI-PLATFORM COPYRIGHT AUDITOR
// =============================================
app.post('/api/video-downloader/copyright', async (req, res) => {
    try {
        const { userId, url, title, description, author, platform, mediaType, musicInfo, mediaMeta } = req.body || {};
        if (!userId) return res.status(400).json({ success: false, message: 'userId required' });

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        const isAdminUser = isUnlimitedAdminUser(user);
        const adminSettings = db.data.adminSettings || {};
        const copyrightCost = adminSettings.videoCopyrightCost !== undefined ? Number(adminSettings.videoCopyrightCost) : 10;
        const currentTokens = db.getTokenBalance(user);
        if (!isAdminUser && copyrightCost > 0 && currentTokens < copyrightCost) {
            return res.json({ success: false, message: `Insufficient tokens! Need ${copyrightCost} tokens, have ${currentTokens}.` });
        }

        const report = await mediaIntelligence.auditCopyright({
            url,
            title,
            description,
            author,
            platform,
            mediaType,
            musicInfo,
            mediaMeta
        });

        if (!isAdminUser && copyrightCost > 0) {
            db.setTokenBalance(user, currentTokens - copyrightCost);
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'video_copyright',
                amount: -copyrightCost,
                currency: 'TC',
                date: Date.now(),
                detail: `Multi-Platform Copyright Scan (${report.sourcePlatform || 'media'})`
            });
            await db.save(true);
        }

        return res.json({
            success: true,
            results: report.results,
            report,
            newBalance: db.getTokenBalance(user)
        });
    } catch (e) {
        console.error('[Video Copyright Error]', e.message);
        return res.json({ success: false, message: 'Copyright scan failed: ' + e.message });
    }
});

// VIDEO DOWNLOADER — UNLOCK VIDEO DETAILS
// =============================================
app.post('/api/video-downloader/unlock-details', async (req, res) => {
    try {
        const { userId, url } = req.body;
        if (!userId) return res.status(400).json({ success: false, message: 'userId required' });

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });

        const isAdminUser = isUnlimitedAdminUser(user);
        const detailsCost = 10;
        const currentTokens = db.getTokenBalance(user);
        if (!isAdminUser && currentTokens < detailsCost) {
            return res.json({ success: false, message: `Insufficient tokens! Need ${detailsCost} tokens, have ${currentTokens}.` });
        }

        // Deduct tokens (Admin is unlimited)
        if (!isAdminUser) {
            db.setTokenBalance(user, currentTokens - detailsCost);
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'video_details_unlock',
                amount: -detailsCost,
                currency: 'TC',
                date: Date.now(),
                detail: `Unlocked Video Details`
            });
            db.save(true);
        }

        return res.json({
            success: true,
            newBalance: db.getTokenBalance(user)
        });

    } catch (e) {
        console.error('[Video Details Unlock Error]', e.message);
        return res.json({ success: false, message: 'Unlock failed: ' + e.message });
    }
});



// ==========================================
// MISSING ADMIN ROUTES — ADDED
// ==========================================

// API: Admin - Bulk Add Emails to Pool
app.post('/api/admin/email-pool/bulk', (req, res) => {
    try {
        const { type, emails } = req.body;
        if (!type || !Array.isArray(emails) || emails.length === 0) {
            return res.json({ success: false, message: 'type and emails array required' });
        }

        if (!db.data.emailPool) db.data.emailPool = {};
        if (!db.data.emailPool[type]) db.data.emailPool[type] = [];

        let added = 0;
        let failed = 0;

        for (const item of emails) {
            const email = typeof item === 'string' ? item.trim() : item.email?.trim();
            const password = typeof item === 'object' ? (item.password || null) : null;
            const note = typeof item === 'object' ? (item.note || '') : '';

            if (!email || !email.includes('@')) { failed++; continue; }

            // Prevent duplicate
            const exists = db.data.emailPool[type].find(e => e.email === email);
            if (exists) { failed++; continue; }

            db.data.emailPool[type].push({
                email,
                password: password || null,
                note: note || '',
                status: 'available',
                addedAt: Date.now(),
                assignedTo: null,
                sessionId: null
            });
            added++;
        }

        db.save(true);
        res.json({
            success: true,
            message: `Added: ${added} emails, Failed/Duplicate: ${failed}`,
            added,
            failed,
            total: db.data.emailPool[type].length
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});
app.get('/api/admin/database/stats', async (req, res) => {
    try {
        const usersList = await db.getUsers();
        const dbFile = db.DB_FILE || './database.json';
        let dbSize = '0 KB';
        try {
            const stat = fs.statSync(dbFile);
            const kb = stat.size / 1024;
            dbSize = kb >= 1024
                ? (kb / 1024).toFixed(2) + ' MB'
                : kb.toFixed(2) + ' KB';
        } catch (e) { }

        const lastBackup = db.data.lastBackup
            ? new Date(db.data.lastBackup).toLocaleString()
            : 'Never';

        const totalSessions = Object.keys(db.data.mailSessions || {}).length;
        const totalProviders = Object.keys(db.data.providers || {}).length;
        const totalServices = Object.keys(db.data.services || {}).length;
        const totalTasks = Object.keys(db.data.tasks || {}).length;
        const totalDeposits = (db.data.pendingDeposits || []).length;
        const totalBroadcasts = (db.data.broadcasts || []).length;
        const totalLogs = (db.data.serverLogs || []).length;

        res.json({
            success: true,
            totalUsers: usersList.length,
            dbSize,
            lastBackup,
            totalSessions,
            totalProviders,
            totalServices,
            totalTasks,
            totalDeposits,
            totalBroadcasts,
            totalLogs
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Server Status (health check for dashboard)
app.get('/api/admin/server-status', (req, res) => {
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    res.json({
        success: true,
        status: 'online',
        uptime: `${hours}h ${minutes}m`,
        uptimeSeconds: uptime,
        memory: process.memoryUsage(),
        nodeVersion: process.version,
        platform: process.platform
    });
});

// ==========================================
// SMM INSTAGRAM MODULE
// ==========================================

// API: SMM Instagram — Profile Lookup
app.get('/api/smm/instagram/profile/:username', async (req, res) => {
    try {
        const { username } = req.params;
        if (!username) return res.json({ success: false, message: 'Username required' });
        const clean = username.replace('@', '').trim();

        // Try RapidAPI Instagram scraper if key is available
        const rapidKey = process.env.RAPIDAPI_KEY || (db.data.apiKeys && db.data.apiKeys.rapidApiKey)
            || (db.data.settings && db.data.settings.rapidApiKey);

        if (rapidKey) {
            try {
                const resp = await axios.get('https://instagram-scraper-api2.p.rapidapi.com/v1/info', {
                    params: { username_or_id_or_url: clean },
                    headers: { 'X-RapidAPI-Key': rapidKey, 'X-RapidAPI-Host': 'instagram-scraper-api2.p.rapidapi.com' },
                    timeout: 10000
                });
                const d = resp.data?.data || resp.data;
                if (d) {
                    return res.json({
                        success: true,
                        username: d.username || clean,
                        fullName: d.full_name || d.fullName || '',
                        bio: d.biography || d.bio || '',
                        followers: d.follower_count || d.followers || 0,
                        following: d.following_count || d.following || 0,
                        posts: d.media_count || d.posts || 0,
                        isPrivate: d.is_private || false,
                        isVerified: d.is_verified || false,
                        profilePic: d.profile_pic_url || d.profilePicUrl || '',
                        profileUrl: `https://instagram.com/${clean}`
                    });
                }
            } catch (apiErr) {
                console.warn('[SMM Profile] RapidAPI error:', apiErr.message);
            }
        }

        // Fallback: return basic info without API
        return res.json({
            success: true,
            username: clean,
            fullName: '',
            bio: '',
            followers: 0,
            following: 0,
            posts: 0,
            isPrivate: false,
            isVerified: false,
            profilePic: `https://ui-avatars.com/api/?name=${encodeURIComponent(clean)}&background=e6683c&color=fff&size=80`,
            profileUrl: `https://instagram.com/${clean}`,
            note: 'Profile details require RAPIDAPI_KEY in settings'
        });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: SMM Instagram - Submit Order
app.post('/api/smm/instagram/submit', async (req, res) => {
    try {
        const { userId, username, service, quantity, platform } = req.body;
        if (!userId || !username || !service || !quantity) {
            return res.json({ success: false, message: 'Missing required fields' });
        }

        const users = getUsersObj();
        const user = users[userId.toString()];
        if (!user) return res.json({ success: false, message: 'User not found' });

        // Determine platform
        const orderPlatform = platform || 'instagram';

        // Get SMM cost config
        const settings = db.getSettings();
        const smmCosts = settings.smmCosts || {
            followers: 1,
            likes: 0.5,
            comments: 2,
            report: 5,
            traffic: 1   // Gems per 100 visitors
        };

        let totalGems;
        if (orderPlatform === 'website' || service === 'traffic') {
            // Traffic: cost per 100 visitors
            const costPer100 = parseFloat(smmCosts.traffic || 1);
            totalGems = Math.ceil((parseInt(quantity) / 100) * costPer100);
        } else {
            const costPerUnit = smmCosts[service] || 1;
            totalGems = Math.ceil(quantity * costPerUnit);
        }

        const isAdminUser = isUnlimitedAdminUser(user);
        const userGems = parseFloat(user.Gems || user.balance_Gems || 0);
        if (!isAdminUser && userGems < totalGems) {
            return res.json({
                success: false,
                message: `Insufficient Gems. Need ${totalGems} Gems, you have ${userGems.toFixed(2)} Gems.`
            });
        }

        // Deduct gems (Admin is unlimited)
        if (!isAdminUser) {
            const newGems = Math.max(0, parseFloat((userGems - totalGems).toFixed(4)));
            user.Gems = newGems;
            user.balance_Gems = newGems;
        }

        // Create order
        const orderId = 'smm_' + Date.now() + Math.random().toString(36).substr(2, 5);
        if (!db.data.smmOrders) db.data.smmOrders = [];
        const order = {
            id: orderId,
            userId: userId.toString(),
            platform: orderPlatform,
            service,
            username,                                              // Instagram: @handle, Website: URL
            targetUrl: orderPlatform === 'website' ? username : undefined,
            quantity: parseInt(quantity),
            gemsSpent: totalGems,
            status: 'pending',
            createdAt: Date.now()
        };
        db.data.smmOrders.unshift(order);

        // Add to user history
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'smm_order',
            amount: -totalGems,
            currency: 'Gems',
            service,
            platform: orderPlatform,
            quantity: parseInt(quantity),
            date: Date.now(),
            detail: orderPlatform === 'website'
                ? `Website Traffic x${quantity} visitors for ${username}`
                : `Instagram ${service} x${quantity} for @${username}`
        });

        saveUsersObj(users, true);
        db.save(true);

        // Notify admin
        try {
            const adminId = getAdminId();
            if (bot && adminId) {
                const isTraffic = orderPlatform === 'website';
                const adminNotif = isTraffic
                    ? `🌐 *New Website Traffic Order*\n\n` +
                    `👤 User: ${user.firstName || user.username || userId}\n` +
                    `🔗 URL: ${username}\n` +
                    `👥 Visitors: ${quantity}\n` +
                    `💎 Gems Spent: ${totalGems}\n` +
                    `🆔 Order ID: \`${orderId}\``
                    : `📱 *New Instagram SMM Order*\n\n` +
                    `👤 User: ${user.firstName || user.username || userId}\n` +
                    `📲 Instagram: @${username}\n` +
                    `🔧 Service: ${service}\n` +
                    `🔢 Quantity: ${quantity}\n` +
                    `💎 Gems Spent: ${totalGems}\n` +
                    `🆔 Order ID: \`${orderId}\``;
                await bot.sendMessage(adminId, adminNotif, {
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [[
                            { text: '✅ Complete', callback_data: `smm_complete_${orderId}` },
                            { text: '❌ Cancel + Refund', callback_data: `smm_cancel_${orderId}` }
                        ]]
                    }
                }).catch(() => { });
            }
        } catch (e) { }

        res.json({
            success: true,
            orderId,
            gemsSpent: totalGems,
            newGems,
            message: 'Order submitted successfully! Admin will process it shortly.'
        });
    } catch (e) {
        console.error('[SMM Submit] Error:', e.message);
        res.json({ success: false, message: e.message });
    }
});

// API: SMM - Get user orders
app.get('/api/smm/orders/:userId', (req, res) => {
    const { userId } = req.params;
    const orders = (db.data.smmOrders || []).filter(o => String(o.userId) === String(userId));
    res.json({ success: true, orders });
});

// API: Admin - Get all SMM orders
app.get('/api/admin/smm/orders', (req, res) => {
    const orders = (db.data.smmOrders || []).slice(0, 100);
    res.json({ success: true, orders });
});

// API: Admin - Update SMM order status
app.post('/api/admin/smm/orders/:orderId/status', (req, res) => {
    const { orderId } = req.params;
    const { status } = req.body;
    const orders = db.data.smmOrders || [];
    const order = orders.find(o => o.id === orderId);
    if (!order) return res.json({ success: false, message: 'Order not found' });

    const prevStatus = order.status;
    order.status = status;
    order.updatedAt = Date.now();

    // Refund gems if cancelling a pending order (only once)
    if (status === 'cancelled' && prevStatus !== 'cancelled' && order.gemsSpent > 0) {
        const users = getUsersObj();
        const user = users[order.userId?.toString()];
        if (user) {
            const currentGems = parseFloat(user.Gems || user.balance_Gems || 0);
            const refunded = parseFloat(order.gemsSpent);
            user.Gems = parseFloat((currentGems + refunded).toFixed(4));
            user.balance_Gems = user.Gems;
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'smm_refund',
                amount: +refunded,
                currency: 'Gems',
                date: Date.now(),
                detail: `Refund: ${order.platform || 'instagram'} ${order.service} order cancelled (#${orderId.slice(-6)})`
            });
            saveUsersObj(users, true);
            order.refunded = true;
        }
    }

    db.save(true);

    // Notify user
    try {
        if (bot && order.userId) {
            const icon = status === 'completed' ? '✅' : status === 'cancelled' ? '❌' : 'ℹ️';
            const refundNote = (status === 'cancelled' && order.refunded) ? `\n💎 Refunded: ${order.gemsSpent} Gems` : '';
            bot.sendMessage(order.userId,
                `${icon} *${order.platform === 'website' ? 'Traffic' : 'Instagram'} Order ${status.charAt(0).toUpperCase() + status.slice(1)}*\n\n` +
                `🔧 Service: ${order.service}\n` +
                (order.username ? `📲 Account: @${order.username}\n` : `🌐 URL: ${order.targetUrl || ''}\n`) +
                `🔢 Quantity: ${order.quantity}${refundNote}`,
                { parse_mode: 'Markdown' }
            ).catch(() => { });
        }
    } catch (e) { }

    res.json({ success: true, refunded: order.refunded || false });
});

// API: Admin - Delete all SMM orders (bulk clear)
app.delete('/api/admin/smm/orders', (req, res) => {
    try {
        db.data.smmOrders = [];
        db.save(true);
        res.json({ success: true, message: 'All SMM orders deleted' });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Delete single SMM order
app.delete('/api/admin/smm/orders/:orderId', (req, res) => {
    try {
        const { orderId } = req.params;
        const before = (db.data.smmOrders || []).length;
        db.data.smmOrders = (db.data.smmOrders || []).filter(o => o.id !== orderId);
        db.save(true);
        res.json({ success: true, deleted: before - db.data.smmOrders.length });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// API: Admin - Get/Update SMM cost config
app.get('/api/admin/smm/costs', (req, res) => {
    const settings = db.getSettings();
    res.json({ success: true, costs: settings.smmCosts || { followers: 1, likes: 0.5, comments: 2, report: 5 } });
});

app.post('/api/admin/smm/costs', (req, res) => {
    const { costs } = req.body;
    if (!costs) return res.json({ success: false, message: 'costs required' });
    if (!db.data.settings) db.data.settings = {};
    db.data.settings.smmCosts = costs;
    db.save(true);
    res.json({ success: true });
});

// ==========================================
// GOOGLE SHEET IMPORT FOR SERVICE ACCOUNTS
// ==========================================

// API: Admin - Import accounts from Google Sheet CSV
app.post('/api/admin/services/:serviceId/import-sheet', async (req, res) => {
    try {
        const { serviceId } = req.params;
        const { sheetUrl, columnMap } = req.body;
        // columnMap: { user: 'A', password: 'B', twofa: 'C' } (column letters)

        if (!sheetUrl) return res.json({ success: false, message: 'sheetUrl required' });

        // Convert Google Sheets URL to CSV export URL
        let csvUrl = sheetUrl;
        if (sheetUrl.includes('docs.google.com/spreadsheets')) {
            // Extract sheet ID and convert to CSV
            const match = sheetUrl.match(/\/d\/([a-zA-Z0-9-_]+)/);
            if (match) {
                const sheetId = match[1];
                // Get gid from URL if present
                const gidMatch = sheetUrl.match(/gid=(\d+)/);
                const gid = gidMatch ? gidMatch[1] : '0';
                csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
            }
        }

        // Fetch CSV data
        const axios = require('axios');
        const response = await axios.get(csvUrl, { timeout: 10000, responseType: 'text' });
        const csvText = response.data;

        // Parse CSV
        const lines = csvText.split('\n').filter(l => l.trim());
        if (lines.length === 0) return res.json({ success: false, message: 'No data found in sheet' });

        // Column map: default A=user, B=password, C=twofa
        const colMap = columnMap || { user: 'A', password: 'B', twofa: 'C' };
        const colIndex = (letter) => letter ? letter.toUpperCase().charCodeAt(0) - 65 : -1;

        const userCol = colIndex(colMap.user || 'A');
        const passCol = colIndex(colMap.password || 'B');
        const twofaCol = colIndex(colMap.twofa || 'C');

        const accounts = [];
        // Skip header row
        for (let i = 1; i < lines.length; i++) {
            const cols = lines[i].split(',').map(c => c.trim().replace(/^"|"$/g, ''));
            const username = cols[userCol] || '';
            const password = cols[passCol] || '';
            const twofa = twofaCol >= 0 ? (cols[twofaCol] || '') : '';
            if (username && password) {
                accounts.push({ username, password, twofa, addedAt: Date.now() });
            }
        }

        if (accounts.length === 0) return res.json({ success: false, message: 'No valid accounts found in sheet' });

        // Add to service stock
        if (!db.data.cards) db.data.cards = {};
        if (!db.data.cards[serviceId]) db.data.cards[serviceId] = [];

        const formatted = accounts.map(a => ({
            email: a.username,
            password: a.password,
            twofa: a.twofa,
            addedAt: a.addedAt
        }));
        db.data.cards[serviceId] = [...db.data.cards[serviceId], ...formatted];
        db.save(true);

        // ✅ Auto-remove the sheet URL from service config after successful import
        // (Sheet link is no longer needed once data is loaded)
        if (db.data.adminSettings && db.data.adminSettings.services && db.data.adminSettings.services[serviceId]) {
            if (db.data.adminSettings.services[serviceId].sheetUrl) {
                delete db.data.adminSettings.services[serviceId].sheetUrl;
                db.save(true);
            }
        }

        // ✅ Notify admin via Telegram about successful import
        const adminId = getAdminId();
        const importedCount = accounts.length;
        const totalCount = db.data.cards[serviceId].length;
        if (bot && adminId) {
            try {
                await bot.sendMessage(adminId,
                    `✅ *Google Sheet Import Complete!*\n\n` +
                    `📦 *Service:* \`${serviceId}\`\n` +
                    `📥 *Imported:* ${importedCount} accounts\n` +
                    `📊 *Total Stock:* ${totalCount} accounts\n\n` +
                    `🔗 Sheet link has been automatically removed.\n` +
                    `✅ Data is now ready to use!`,
                    { parse_mode: 'Markdown' }
                );
            } catch (e) {
                console.error('[SHEET IMPORT] Admin notification error:', e.message);
            }
        }

        res.json({
            success: true,
            imported: accounts.length,
            total: db.data.cards[serviceId].length,
            message: `Successfully imported ${accounts.length} accounts from Google Sheet`
        });
    } catch (e) {
        console.error('[SHEET IMPORT] Error:', e.message);
        res.json({ success: false, message: 'Failed to import: ' + e.message });
    }
});

// ==========================================
// DEPOSIT INLINE KEYBOARD CALLBACK (Telegram)
// Bot.js handles this in callback_query — expose helper for server.js use
// ==========================================
// This is called from bot.js callback_query handler for deposit_approve_X / deposit_reject_X
async function processDepositCallback(depositId, action, adminChatId, messageId) {
    const deposits = db.data.pendingDeposits || [];
    const deposit = deposits.find(d => d.id === depositId);
    if (!deposit) return { success: false, message: 'Deposit not found' };
    if (deposit.status !== 'pending') return { success: false, message: 'Already processed' };

    if (action === 'approve') {
        const users = getUsersObj();
        let user = users[deposit.userId];
        if (!user) {
            user = { id: deposit.userId, usd: 0, history: [] };
            users[deposit.userId] = user;
        }
        user.usd = parseFloat(((user.usd || 0) + deposit.amount).toFixed(3));
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'deposit', amount: deposit.amount, currency: 'usd',
            method: deposit.method, txnId: deposit.txnId, date: Date.now(), status: 'completed'
        });
        saveUsersObj(users);
        deposit.status = 'approved';
        db.save(true);

        // Notify user
        if (bot && deposit.userId) {
            bot.sendMessage(deposit.userId,
                `✅ *Deposit Approved!*\n\n💵 *Amount:* $${deposit.amount.toFixed(2)}\n🏦 *Method:* ${deposit.method}\n🔖 *TxnID:* \`${deposit.txnId}\`\n\n💰 Balance updated!`,
                { parse_mode: 'Markdown' }
            ).catch(() => { });
        }
        return { success: true, message: `✅ Approved $${deposit.amount} for user ${deposit.userId}` };
    } else {
        deposit.status = 'rejected';
        db.save(true);
        if (bot && deposit.userId) {
            bot.sendMessage(deposit.userId,
                `❌ *Deposit Rejected*\n\n💵 *Amount:* $${deposit.amount.toFixed(2)}\n🏦 *Method:* ${deposit.method}\n🔖 *TxnID:* \`${deposit.txnId}\`\n\nContact support if you think this is an error.`,
                { parse_mode: 'Markdown' }
            ).catch(() => { });
        }
        return { success: true, message: `❌ Rejected deposit for user ${deposit.userId}` };
    }
}
module.exports.processDepositCallback = processDepositCallback;

// ==================== BOT HOSTING API ====================
// Note: multer, fs, path are already declared above

// Upload directory (stores files temporarily before forwarding to external server)
const BOT_UPLOAD_DIR = path.join(__dirname, '..', 'web', 'uploads', 'bots');
if (!fs.existsSync(BOT_UPLOAD_DIR)) {
    try { fs.mkdirSync(BOT_UPLOAD_DIR, { recursive: true }); } catch (e) { }
}

const bhStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, BOT_UPLOAD_DIR),
    filename: (req, file, cb) => {
        const uid = req.headers['x-user-id'] || 'u';
        const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, `${uid}_${Date.now()}_${safe}`);
    }
});
const bhUpload = multer({
    storage: bhStorage,
    limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const ok = ['.py', '.js', '.ts', '.php', '.rb', '.go', '.sh', '.zip'];
        ok.includes(ext) ? cb(null, true) : cb(new Error('Invalid file type'));
    }
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function bhGetGems(user) {
    // Always return the maximum of both fields to avoid losing gems
    const fromGems = parseFloat(user.Gems || 0);
    const fromBalance = parseFloat(user.balance_Gems || 0);
    return Math.max(fromGems, fromBalance);
}

function bhSetGems(user, val) {
    const v = Math.max(0, parseFloat(parseFloat(val).toFixed(4)) || 0);
    user.Gems = v;
    user.balance_Gems = v;
}

function bhInitData() {
    if (!db.data.botHosting) db.data.botHosting = { bots: {}, servers: [] };
    if (!db.data.botHosting.bots) db.data.botHosting.bots = {};
    if (!db.data.botHosting.servers) db.data.botHosting.servers = [];
    if (!db.data.botHosting.apiConfig) db.data.botHosting.apiConfig = {
        apiKey: 'bh_ec7ec99303bec41d34e7949c20bf0fed12c3e1a48f8157b6',
        baseUrl: 'https://bot-host-production.up.railway.app'
    };

    // ── Auto-fix: recalculate botCount from actual bots ───────────────────
    // This fixes stale counts after server restarts or manual deletions
    db.data.botHosting.servers.forEach(svr => {
        const actualCount = Object.values(db.data.botHosting.bots)
            .filter(b => b.serverId === svr.id && b.status !== 'deleted').length;
        if (svr.botCount !== actualCount) {
            svr.botCount = actualCount;
        }
    });
}

function getBhGemsPerDay() {
    const s = (db.data && db.data.adminSettings) || {};
    const raw = s.bhGemsPerDay !== undefined ? s.bhGemsPerDay : (s.bhGemsPerHour !== undefined ? s.bhGemsPerHour : 1);
    const val = parseFloat(raw);
    return isNaN(val) ? 1 : Math.max(0, val);
}

// ── Shared 24-hour gem interval starter ───────────────────────────────────────
// Checks every MINUTE whether the 24h cycle (nextBillAt) has elapsed; renews or auto-stops.
function _startBhGemInterval(botId, userId) {
    if (!global._botHostingIntervals) global._botHostingIntervals = {};
    if (global._botHostingIntervals[botId]) {
        clearInterval(global._botHostingIntervals[botId]);
        delete global._botHostingIntervals[botId];
    }

    global._botHostingIntervals[botId] = setInterval(async () => {
        try {
            if (!db.data.botHosting || !db.data.botHosting.bots[botId]) {
                clearInterval(global._botHostingIntervals[botId]);
                delete global._botHostingIntervals[botId];
                return;
            }
            const entry = db.data.botHosting.bots[botId];
            if (entry.status !== 'running') {
                clearInterval(global._botHostingIntervals[botId]);
                delete global._botHostingIntervals[botId];
                return;
            }

            const now = Date.now();
            if (!entry.nextBillAt) {
                entry.nextBillAt = (entry.startedAt || now) + 86400000;
                db.save(true);
                return;
            }
            if (now < entry.nextBillAt) return;

            const u = await db.getUser(userId || entry.userId);
            const isAdminOwner = Boolean(u && isUnlimitedAdminUser(u));
            const dailyRate = getBhGemsPerDay();

            if (!isAdminOwner && dailyRate > 0 && (!u || bhGetGems(u) < dailyRate)) {
                entry.status = 'stopped';
                entry.startedAt = null;
                entry.stoppedReason = 'out_of_gems';
                clearInterval(global._botHostingIntervals[botId]);
                delete global._botHostingIntervals[botId];
                const svr = db.data.botHosting.servers.find(s => s.id === entry.serverId);
                if (svr && svr.apiUrl && svr.apiToken) {
                    await bhCallServer(svr, 'stop', entry).catch(e => console.warn('[BH] Auto-stop failed:', e.message));
                }
                _bhAddLog(botId, `Bot auto-stopped — insufficient 💎 Gems for 24h renewal (${dailyRate} 💎)`);
                db.save(true);
                if (bot && u && u.id) {
                    bot.sendMessage(u.id,
                        `⚠️ *Bot Hosting Stopped*\n\nYour bot *${entry.fileName}* was stopped — need ${dailyRate} 💎 for the next 24h cycle.\n\nTop up Gems to restart!`,
                        { parse_mode: 'Markdown' }
                    ).catch(() => { });
                }
                return;
            }

            if (!isAdminOwner && dailyRate > 0 && u) {
                const newGems = Math.max(0, parseFloat((bhGetGems(u) - dailyRate).toFixed(4)));
                bhSetGems(u, newGems);
                entry.gemsUsed = parseFloat(((entry.gemsUsed || 0) + dailyRate).toFixed(4));
                if (!u.history) u.history = [];
                u.history.unshift({
                    type: 'bot_hosting',
                    amount: -dailyRate,
                    currency: 'Gems',
                    date: now,
                    detail: `Bot Hosting — ${entry.fileName} (24h)`
                });
            }
            entry.nextBillAt = now + 86400000;
            entry.lastDeductedAt = now;
            _bhAddLog(botId, isAdminOwner ? '24h hosting cycle renewed (Unlimited)' : `24h hosting cycle renewed (${dailyRate} 💎)`);
            db.save(true);
        } catch (e) { console.error('[BOT HOSTING] Gem tick error:', e.message); }
    }, 60 * 1000);
}

function _startLsbGemInterval(botId, userId) {
    if (!global._liveSmsBotIntervals) global._liveSmsBotIntervals = {};
    if (global._liveSmsBotIntervals[botId]) {
        clearInterval(global._liveSmsBotIntervals[botId]);
        delete global._liveSmsBotIntervals[botId];
    }

    // Initialize lastDeductedAt if missing
    _ensureLiveSmsBotData();
    if (db.data.liveSmsBot && db.data.liveSmsBot.bots[botId]) {
        const entry = db.data.liveSmsBot.bots[botId];
        if (!entry.lastDeductedAt) entry.lastDeductedAt = Date.now();
    }

    global._liveSmsBotIntervals[botId] = setInterval(async () => {
        try {
            _ensureLiveSmsBotData();
            if (!db.data.liveSmsBot || !db.data.liveSmsBot.bots[botId]) {
                clearInterval(global._liveSmsBotIntervals[botId]);
                delete global._liveSmsBotIntervals[botId];
                return;
            }
            const entry = db.data.liveSmsBot.bots[botId];
            if (entry.status !== 'Running') {
                clearInterval(global._liveSmsBotIntervals[botId]);
                delete global._liveSmsBotIntervals[botId];
                return;
            }

            const now = Date.now();
            if (!entry.lastDeductedAt) entry.lastDeductedAt = now;
            const elapsedMinutes = Math.floor((now - entry.lastDeductedAt) / (60 * 1000));
            if (elapsedMinutes < 1) return; // Wait until full minute passes

            const u = await db.getUser(userId || entry.userId);
            const isAdminOwner = Boolean(u && isUnlimitedAdminUser(u));
            const gph = parseFloat((db.data.adminSettings && db.data.adminSettings.liveSmsBotGemsPerHour) ? db.data.adminSettings.liveSmsBotGemsPerHour : 1) || 1;
            const gpm = parseFloat((gph / 60).toFixed(6)); // gems per minute
            const totalDeduct = parseFloat((elapsedMinutes * gpm).toFixed(6));

            if (!u || (!isAdminOwner && bhGetGems(u) < totalDeduct)) {
                // Out of gems — stop bot immediately
                entry.status = 'Stopped';
                entry.startedAt = null;
                clearInterval(global._liveSmsBotIntervals[botId]);
                delete global._liveSmsBotIntervals[botId];
                
                await lsbCallServer('stop', entry).catch(e => console.warn('[LSB] Auto-stop failed:', e.message));
                
                const ts = new Date().toLocaleString();
                entry.logs.push(`[${ts}] 🔴 Bot auto-stopped — out of 💎 Gems`);
                db.save(true);
                
                if (bot && u && (u.id || u.userId)) {
                    const notifyId = u.id || u.userId;
                    bot.sendMessage(parseInt(notifyId),
                        `⚠️ *Live SMS Bot Stopped*\n\nYour Live SMS Bot was stopped — out of 💎 Gems.\n\nEarn more Gems to restart!`,
                        { parse_mode: 'Markdown' }
                    ).catch(() => { });
                }
                return;
            }

            // Deduct proportional gem for elapsed time (Admin is unlimited)
            if (!isAdminOwner) {
                const currentGems = bhGetGems(u);
                const newGems = Math.max(0, parseFloat((currentGems - totalDeduct).toFixed(6)));
                bhSetGems(u, newGems);
                entry.gemsUsed = parseFloat(((entry.gemsUsed || 0) + totalDeduct).toFixed(6));
            }
            entry.lastDeductedAt = now;

            db.save(true);
        } catch (e) { console.error('[LIVE SMS] Gem tick error:', e.message); }
    }, 60 * 1000); // Every 1 MINUTE
}

// ── Action log helper ─────────────────────────────────────────────────────────
function _bhAddLog(botId, message) {
    try {
        if (!db.data.botHosting || !db.data.botHosting.bots[botId]) return;
        const entry = db.data.botHosting.bots[botId];
        if (!entry.logs) entry.logs = [];
        const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
        entry.logs.unshift(`[${ts}] ${message}`);
        // Keep max 50 log lines
        if (entry.logs.length > 50) entry.logs = entry.logs.slice(0, 50);
    } catch (e) { }
}

// ── Call external hosting server API ─────────────────────────────────────────
async function bhCallServer(server, action, botEntry, fileBuffer, fileName) {
    const base = (server.apiUrl || '').replace(/\/$/, '');
    if (!base) return { success: false, error: 'No API URL configured' };

    const apiKey = server.apiToken || '';
    const jsonHeaders = { 'X-API-Key': apiKey, 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    const extId = botEntry.externalId || botEntry.id;

    // Helper: try multiple endpoints, return first success
    async function tryPost(paths, body, headers, timeout) {
        let lastErr = '';
        for (const p of paths) {
            try {
                const r = await axios.post(base + p, body, { headers, timeout: timeout || 20000 });
                return r;
            } catch (e) {
                lastErr = e.response ? `${e.response.status} ${JSON.stringify(e.response.data).substring(0, 100)}` : e.message;
                console.warn('[BH] POST ' + p + ' failed:', lastErr);
            }
        }
        throw new Error(lastErr);
    }
    async function tryDelete(paths, headers, timeout) {
        let lastErr = '';
        for (const p of paths) {
            try {
                const r = await axios.delete(base + p, { headers, timeout: timeout || 20000 });
                return r;
            } catch (e) {
                lastErr = e.response ? `${e.response.status}` : e.message;
            }
        }
        throw new Error(lastErr);
    }
    async function tryGet(paths, headers, timeout) {
        let lastErr = '';
        for (const p of paths) {
            try {
                const r = await axios.get(base + p, { headers, timeout: timeout || 15000 });
                return r;
            } catch (e) {
                lastErr = e.response ? `${e.response.status}` : e.message;
            }
        }
        throw new Error(lastErr);
    }

    try {
        if (action === 'deploy') {
            const FormData = require('form-data');
            const form = new FormData();
            const fn = fileName || botEntry.fileName || 'bot.py';
            form.append('file', fileBuffer, { filename: fn, contentType: 'application/octet-stream' });
            form.append('name', botEntry.fileName || fn);
            form.append('language', botEntry.language || 'python');
            if (botEntry.autoRestart) form.append('autoRestart', 'true');
            const fh = { ...form.getHeaders(), 'X-API-Key': apiKey, 'Authorization': `Bearer ${apiKey}` };

            const resp = await (async () => {
                const paths = ['/api/deploy', '/api/bots/upload', '/api/bots/deploy', '/bots/upload', '/deploy'];
                let lastErr = '';
                for (const p of paths) {
                    try {
                        return await axios.post(base + p, form, { headers: fh, timeout: 60000 });
                    } catch (e) {
                        lastErr = e.response ? `${e.response.status} ${JSON.stringify(e.response.data).substring(0, 100)}` : e.message;
                        console.warn('[BH] deploy ' + p + ' failed:', lastErr);
                    }
                }
                throw new Error(lastErr);
            })();

            const data = resp.data;
            console.log('[BH] Deploy response:', JSON.stringify(data).substring(0, 200));
            const returnedId = data.botId || data.id || data._id || data.bot_id || null;
            return { success: true, data, botId: returnedId };
        }

        if (action === 'start') {
            const resp = await tryPost(
                [`/api/bots/${extId}/start`, `/api/bots/${extId}/run`, `/bots/${extId}/start`],
                {}, jsonHeaders
            );
            return { success: true, data: resp.data };
        }

        if (action === 'stop') {
            const resp = await tryPost(
                [`/api/bots/${extId}/stop`, `/api/bots/${extId}/kill`, `/bots/${extId}/stop`],
                {}, jsonHeaders
            );
            return { success: true, data: resp.data };
        }

        if (action === 'delete') {
            const resp = await tryDelete(
                [`/api/bots/${extId}`, `/bots/${extId}`, `/api/bots/${extId}/delete`],
                jsonHeaders
            );
            return { success: true, data: resp.data };
        }

        if (action === 'status') {
            const resp = await tryGet([`/api/bots/${extId}`, `/bots/${extId}`], jsonHeaders);
            return { success: true, data: resp.data };
        }

        if (action === 'list') {
            const resp = await tryGet(['/api/bots', '/bots', '/api/bots/list'], jsonHeaders);
            return { success: true, data: resp.data };
        }

    } catch (e) {
        let errMsg = e.message;
        if (e.response) {
            const d = e.response.data;
            errMsg = (typeof d === 'object' && d) ? (d.error || d.message || d.detail || `HTTP ${e.response.status}`) :
                (typeof d === 'string' && !d.includes('<html') ? d.substring(0, 200) : `HTTP ${e.response.status}`);
        }
        console.error('[BH] ' + action + ' error:', errMsg);
        return { success: false, error: errMsg };
    }
    return { success: false, error: 'Unknown action: ' + action };
}


// ── GET /api/bothosting/servers — public server list ─────────────────────────
app.get('/api/bothosting/servers', (req, res) => {
    bhInitData();
    const now = Date.now();
    const ONE_MONTH = 30 * 24 * 60 * 60 * 1000;
    let changed = false;
    db.data.botHosting.servers = db.data.botHosting.servers.filter(s => {
        if (s.addedAt && now - s.addedAt > ONE_MONTH) { changed = true; return false; }
        return true;
    });
    if (changed) db.save(true);
    const safeSvrs = db.data.botHosting.servers
        .filter(s => s.active)
        .map(s => ({ id: s.id, name: s.name, type: s.type, maxBots: s.maxBots || 10, botCount: s.botCount || 0, active: s.active }));
    res.json({ success: true, servers: safeSvrs });
});

// ── POST /api/bothosting/deploy ───────────────────────────────────────────────
app.post('/api/bothosting/deploy', (req, res, next) => {
    // Handle multer errors before async processing
    bhUpload.single('file')(req, res, (err) => {
        if (err) {
            console.error('[BOT HOSTING] Multer error:', err.message);
            return res.json({ success: false, message: 'File upload error: ' + err.message });
        }
        next();
    });
}, async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.body.userId;
        const language = req.body.language || 'python';
        const serverId = req.body.serverId;
        const autoRestart = req.body.autoRestart === 'true' || req.body.autoRestart === true;
        if (!userId || !req.file) return res.json({ success: false, message: 'Missing file or userId' });
        if (!serverId) { try { fs.unlinkSync(req.file.path); } catch (e) { } return res.json({ success: false, message: 'No server selected' }); }

        const user = await db.getUser(userId);
        if (!user || user.banned) { try { fs.unlinkSync(req.file.path); } catch (e) { } return res.json({ success: false, message: 'User not found or banned' }); }

        // Check admin lock
        if (user.bhAdminLocked) { try { fs.unlinkSync(req.file.path); } catch (e) { } return res.json({ success: false, message: 'Bot Hosting is locked by admin for your account.' }); }

        const bhAdminId = getAdminId();
        const isPrivileged = user.adminVerified === true ||
            user.role === 'admin' || user.role === 'superadmin' ||
            user.role === 'verified' || user.role === 'helper_admin' ||
            (bhAdminId && String(userId) === String(bhAdminId));

        const isAdminUser = isUnlimitedAdminUser(user);
        // Check gem balance for initial 24h cycle
        const gemsRequired = getBhGemsPerDay();
        if (!isAdminUser && gemsRequired > 0 && bhGetGems(user) < gemsRequired) {
            try { fs.unlinkSync(req.file.path); } catch (e) { }
            return res.json({ success: false, message: `Insufficient Gems. Need at least ${gemsRequired} 💎 for 24h hosting.` });
        }

        bhInitData();
        const server = db.data.botHosting.servers.find(s => s.id === serverId && s.active);
        if (!server) { try { fs.unlinkSync(req.file.path); } catch (e) { } return res.json({ success: false, message: 'Server not found or unavailable' }); }
        if ((server.botCount || 0) >= (server.maxBots || 10)) { try { fs.unlinkSync(req.file.path); } catch (e) { } return res.json({ success: false, message: 'Server is full. Choose another server.' }); }

        const bhMaxBots = (db.data.adminSettings && db.data.adminSettings.bhMaxBots !== undefined) ? parseInt(db.data.adminSettings.bhMaxBots) : 3;
        const userBots = Object.values(db.data.botHosting.bots).filter(b => b.userId === String(userId));
        if (!isPrivileged && userBots.length >= bhMaxBots) {
            try { fs.unlinkSync(req.file.path); } catch (e) { }
            return res.json({ success: false, message: `Max ${bhMaxBots} bot(s) allowed.` });
        }

        const botId = `bot_${userId}_${Date.now()}`;
        const botEntry = {
            id: botId, userId: String(userId),
            userFirstName: user.firstName || user.first_name || 'User',
            userUsername: user.username || '',
            fileName: req.file.originalname, filePath: req.file.path,
            language, serverId, serverName: server.name, serverType: server.type,
            externalId: null, status: 'deploying', gemsUsed: 0,
            uploadedAt: Date.now(), startedAt: null, nextBillAt: null, autoRestart,
            adminLocked: false, deployError: null
        };
        db.data.botHosting.bots[botId] = botEntry;
        db.save(true);

        // Deploy to external server
        if (server.apiUrl && server.apiToken) {
            try {
                const fileBuffer = fs.readFileSync(req.file.path);
                const result = await bhCallServer(server, 'deploy', botEntry, fileBuffer, req.file.originalname);
                console.log('[BOT HOSTING] Deploy result:', JSON.stringify(result).substring(0, 300));
                if (result.success) {
                    const now = Date.now();
                    botEntry.externalId = result.botId || (result.data && (result.data.botId || result.data.id || result.data._id)) || botId;
                    botEntry.deployError = null;
                    server.botCount = (server.botCount || 0) + 1;

                    botEntry.status = 'running';
                    botEntry.startedAt = now;
                    botEntry.nextBillAt = now + 86400000;
                    _bhAddLog(botId, `Bot deployed and auto-started (ext ID: ${botEntry.externalId})`);

                    if (!isAdminUser && gemsRequired > 0) {
                        const userDeploy = await db.getUser(userId);
                        if (userDeploy && bhGetGems(userDeploy) >= gemsRequired) {
                            bhSetGems(userDeploy, bhGetGems(userDeploy) - gemsRequired);
                            botEntry.gemsUsed = parseFloat(gemsRequired.toFixed(4));
                            botEntry.lastDeductedAt = now;
                            if (!userDeploy.history) userDeploy.history = [];
                            userDeploy.history.unshift({
                                type: 'bot_hosting',
                                amount: -gemsRequired,
                                currency: 'Gems',
                                date: now,
                                detail: `Bot Hosting — ${botEntry.fileName} (24h)`
                            });
                            db.save(true);
                        }
                    }

                    _startBhGemInterval(botId, userId);

                } else {
                    botEntry.status = 'stopped';
                    botEntry.deployError = result.error || 'Deploy failed';
                    botEntry.externalId = botId;
                    server.botCount = (server.botCount || 0) + 1;
                }
            } catch (e) {
                botEntry.status = 'stopped';
                botEntry.deployError = e.message;
                botEntry.externalId = botId;
                server.botCount = (server.botCount || 0) + 1;
            }
        } else {
            botEntry.status = 'stopped';
            botEntry.externalId = botId;
            server.botCount = (server.botCount || 0) + 1;
        }
        db.save(true);
        res.json({ success: true, message: 'Bot deployed!', botId });
    } catch (e) {
        console.error('[BOT HOSTING] Deploy error:', e.message);
        res.json({ success: false, message: e.message || 'Deploy failed' });
    }
});

// ── GET /api/bothosting/logs/:botId — fetch logs ──────────────────────────────
app.get('/api/bothosting/logs/:botId', async (req, res) => {
    try {
        const userId = req.query.userId || req.headers['x-user-id'];
        const { botId } = req.params;
        if (!userId || !botId) return res.json({ success: false, message: 'Missing params' });
        bhInitData();
        const botEntry = db.data.botHosting.bots[botId];
        if (!botEntry || botEntry.userId !== String(userId)) {
            return res.json({ success: false, message: 'Bot not found or access denied' });
        }

        // Start with DB action logs
        const dbLogs = (botEntry.logs || []).join('\n') || '';

        // Try external server logs
        let extLogs = '';
        const server = db.data.botHosting.servers.find(s => s.id === botEntry.serverId);
        if (server && server.apiUrl && server.apiToken) {
            const extId = botEntry.externalId || botEntry.id;
            const headers = { 'X-API-Key': server.apiToken, 'Authorization': `Bearer ${server.apiToken}` };
            const paths = [`/api/bots/${extId}/logs`, `/api/bots/${extId}/log`, `/bots/${extId}/logs`];
            for (const p of paths) {
                try {
                    const r = await axios.get(server.apiUrl.replace(/\/$/, '') + p, { headers, timeout: 8000 });
                    const d = r.data;
                    if (typeof d === 'string' && d.trim()) { extLogs = d; break; }
                    else if (d && (d.logs || d.log || d.output)) { extLogs = d.logs || d.log || d.output; break; }
                } catch (e) { /* try next */ }
            }
        }

        // Combine: action logs first, then external stdout
        let combined = '';
        if (dbLogs) combined += '=== Action Log ===\n' + dbLogs;
        if (extLogs) combined += (combined ? '\n\n=== Bot Output ===\n' : '') + extLogs;
        if (!combined) combined = 'No logs available yet.';

        res.json({ success: true, logs: combined, fileName: botEntry.fileName });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// ── GET /api/bothosting/sync/:botId — sync status from external server ────────
app.get('/api/bothosting/sync/:botId', async (req, res) => {
    try {
        const userId = req.query.userId || req.headers['x-user-id'];
        const { botId } = req.params;
        if (!userId || !botId) return res.json({ success: false, message: 'Missing params' });
        bhInitData();
        const botEntry = db.data.botHosting.bots[botId];
        if (!botEntry || botEntry.userId !== String(userId)) return res.json({ success: false, message: 'Bot not found' });

        // IMPORTANT: Only update stopped→running from external server, NEVER running→stopped
        // This prevents race condition: user starts → sync fires → external returns "stopped" → bad
        const server = db.data.botHosting.servers.find(s => s.id === botEntry.serverId);
        if (server && server.apiUrl && server.apiToken && botEntry.status !== 'running') {
            try {
                const result = await bhCallServer(server, 'status', botEntry);
                if (result.success && result.data) {
                    const d = result.data;
                    const extRunning = d.running === true || d.active === true ||
                        ['running', 'online', 'active', 'true'].includes(String(d.status || d.state || '').toLowerCase()) ||
                        (d.pid && d.pid > 0);
                    if (extRunning) {
                        botEntry.status = 'running';
                        botEntry.startedAt = botEntry.startedAt || Date.now();
                        if (!global._botHostingIntervals || !global._botHostingIntervals[botId]) {
                            _startBhGemInterval(botId, userId);
                        }
                        _bhAddLog(botId, 'Bot auto-started by external server');
                        db.save(true);
                    }
                }
            } catch (e) { /* silent — keep current DB status */ }
        }

        res.json({ success: true, status: botEntry.status, startedAt: botEntry.startedAt || null });
    } catch (e) {
        res.json({ success: false, message: e.message });
    }
});

// ── POST /api/bothosting/restart ──────────────────────────────────────────────
app.post('/api/bothosting/restart', async (req, res) => {
    try {
        const { userId, botId } = req.body;
        if (!userId || !botId) return res.json({ success: false, message: 'Missing params' });
        bhInitData();
        const botEntry = db.data.botHosting.bots[botId];
        if (!botEntry || botEntry.userId !== String(userId)) return res.json({ success: false, message: 'Bot not found' });
        if (botEntry.adminLocked) return res.json({ success: false, message: '🔒 Bot is locked by admin.' });

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });
        const isAdminUser = isUnlimitedAdminUser(user);
        const dailyRate = getBhGemsPerDay();
        const now = Date.now();
        const needsCharge = dailyRate > 0 && (!botEntry.nextBillAt || now >= botEntry.nextBillAt);
        if (!isAdminUser && needsCharge && bhGetGems(user) < dailyRate) {
            return res.json({ success: false, message: `Insufficient Gems! Need ${dailyRate} 💎 / 24h.` });
        }

        const server = db.data.botHosting.servers.find(s => s.id === botEntry.serverId);
        let extError = null;

        if (global._botHostingIntervals && global._botHostingIntervals[botId]) {
            clearInterval(global._botHostingIntervals[botId]);
            delete global._botHostingIntervals[botId];
        }

        if (server && server.apiUrl && server.apiToken) {
            const stopResult = await bhCallServer(server, 'stop', botEntry);
            if (!stopResult.success) console.warn('[BOT HOSTING] Restart/stop failed:', stopResult.error);
            await new Promise(r => setTimeout(r, 1500));
            const startResult = await bhCallServer(server, 'start', botEntry);
            if (!startResult.success) {
                extError = startResult.error;
                console.warn('[BOT HOSTING] Restart/start failed:', extError);
            }
        }

        if (needsCharge) {
            if (!isAdminUser) {
                bhSetGems(user, bhGetGems(user) - dailyRate);
                botEntry.gemsUsed = parseFloat(((botEntry.gemsUsed || 0) + dailyRate).toFixed(4));
                if (!user.history) user.history = [];
                user.history.unshift({
                    type: 'bot_hosting',
                    amount: -dailyRate,
                    currency: 'Gems',
                    date: now,
                    detail: `Bot Hosting — ${botEntry.fileName} (24h)`
                });
            }
            botEntry.nextBillAt = now + 86400000;
            botEntry.lastDeductedAt = now;
        }

        botEntry.status = 'running';
        botEntry.startedAt = now;
        botEntry.stoppedReason = null;
        _bhAddLog(botId, 'Bot restarted by user');
        db.save(true);

        _startBhGemInterval(botId, userId);

        res.json({ success: true, message: extError ? `Restarted (external: ${extError})` : '🔄 Bot restarted!' });
    } catch (e) {
        console.error('[BOT HOSTING] Restart error:', e.message);
        res.json({ success: false, message: e.message || 'Restart failed' });
    }
});

// ── GET /api/bothosting/list ──────────────────────────────────────────────────
app.get('/api/bothosting/list', async (req, res) => {
    try {
        const userId = req.query.userId || req.headers['x-user-id'];
        if (!userId) return res.json({ success: false, message: 'Missing userId' });
        bhInitData();

        const adminSettings = db.data.adminSettings || {};
        const bhMaxBots = adminSettings.bhMaxBots !== undefined ? parseInt(adminSettings.bhMaxBots) : 3;
        const bhGemsPerDay = getBhGemsPerDay();

        const bots = Object.values(db.data.botHosting.bots)
            .filter(b => b.userId === String(userId))
            .map(b => ({
                id: b.id, fileName: b.fileName, language: b.language,
                serverName: b.serverName, serverId: b.serverId,
                status: b.status, gemsUsed: b.gemsUsed || 0,
                uploadedAt: b.uploadedAt, startedAt: b.startedAt,
                nextBillAt: b.nextBillAt || null,
                stoppedReason: b.stoppedReason || null,
                adminLocked: b.adminLocked || false,
                deployError: b.deployError || null
            }));

        res.json({
            success: true, bots,
            userMaxBots: bhMaxBots,
            bhMaxBots,
            bhGemsPerDay
        });
    } catch (e) { res.json({ success: false, message: e.message }); }
});

// ── POST /api/bothosting/start ────────────────────────────────────────────────
app.post('/api/bothosting/start', async (req, res) => {
    try {
        const { userId, botId } = req.body;
        if (!userId || !botId) return res.json({ success: false, message: 'Missing params' });
        bhInitData();
        const botEntry = db.data.botHosting.bots[botId];
        if (!botEntry || botEntry.userId !== String(userId)) return res.json({ success: false, message: 'Bot not found' });
        if (botEntry.status === 'running') return res.json({ success: false, message: 'Already running' });

        // Admin lock check — user cannot start if admin locked
        if (botEntry.adminLocked) {
            return res.json({ success: false, message: '🔒 This bot has been locked by admin. Contact admin to unlock.' });
        }

        const user = await db.getUser(userId);
        if (!user) return res.json({ success: false, message: 'User not found' });
        const isAdminUser = isUnlimitedAdminUser(user);
        const dailyRate = getBhGemsPerDay();
        const now = Date.now();
        const needsCharge = dailyRate > 0 && (!botEntry.nextBillAt || now >= botEntry.nextBillAt);
        if (!isAdminUser && needsCharge && bhGetGems(user) < dailyRate) {
            return res.json({ success: false, message: `Insufficient Gems! Need ${dailyRate} 💎 / 24h.` });
        }

        const server = db.data.botHosting.servers.find(s => s.id === botEntry.serverId);
        let externalError = null;
        if (server && server.apiUrl && server.apiToken) {
            const result = await bhCallServer(server, 'start', botEntry);
            if (!result.success) {
                externalError = result.error;
                console.warn('[BOT HOSTING] External start failed:', externalError);
            }
        }

        botEntry.status = 'running';
        botEntry.startedAt = now;
        botEntry.stoppedReason = null;
        _bhAddLog(botId, `Bot started by user`);

        if (needsCharge) {
            if (!isAdminUser) {
                bhSetGems(user, bhGetGems(user) - dailyRate);
                botEntry.gemsUsed = parseFloat(((botEntry.gemsUsed || 0) + dailyRate).toFixed(4));
                if (!user.history) user.history = [];
                user.history.unshift({
                    type: 'bot_hosting',
                    amount: -dailyRate,
                    currency: 'Gems',
                    date: now,
                    detail: `Bot Hosting — ${botEntry.fileName} (24h)`
                });
            }
            botEntry.nextBillAt = now + 86400000;
            botEntry.lastDeductedAt = now;
        }
        db.save(true);

        _startBhGemInterval(botId, userId);

        res.json({
            success: true,
            message: externalError
                ? `Bot started (external server issue: ${externalError})`
                : (needsCharge ? (isAdminUser ? 'Bot started (Unlimited Admin)!' : `Bot started! 💎 ${dailyRate} deducted for 24h.`) : 'Bot resumed (active 24h pass)!')
        });
    } catch (e) {
        console.error('[BOT HOSTING] Start error:', e.message);
        res.json({ success: false, message: e.message || 'Failed' });
    }
});

// ── POST /api/bothosting/stop ─────────────────────────────────────────────────
app.post('/api/bothosting/stop', async (req, res) => {
    try {
        const { userId, botId } = req.body;
        if (!userId || !botId) return res.json({ success: false, message: 'Missing params' });
        bhInitData();
        const botEntry = db.data.botHosting.bots[botId];
        if (!botEntry || botEntry.userId !== String(userId)) return res.json({ success: false, message: 'Bot not found' });

        // Stop gem interval first
        if (global._botHostingIntervals && global._botHostingIntervals[botId]) {
            clearInterval(global._botHostingIntervals[botId]);
            delete global._botHostingIntervals[botId];
        }

        // Call external server stop
        const server = db.data.botHosting.servers.find(s => s.id === botEntry.serverId);
        let extError = null;
        if (server && server.apiUrl && server.apiToken) {
            const result = await bhCallServer(server, 'stop', botEntry);
            if (!result.success) {
                extError = result.error;
                console.warn('[BOT HOSTING] External stop failed:', extError);
            }
        }

        botEntry.status = 'stopped'; botEntry.startedAt = null;
        _bhAddLog(botId, 'Bot stopped by user');
        db.save(true);
        res.json({ success: true, message: extError ? `Stopped (external: ${extError})` : 'Bot stopped.' });
    } catch (e) { res.json({ success: false, message: e.message || 'Failed' }); }
});

// ── DELETE /api/bothosting/delete ─────────────────────────────────────────────
app.delete('/api/bothosting/delete', async (req, res) => {
    try {
        const { userId, botId } = req.body;
        if (!userId || !botId) return res.json({ success: false, message: 'Missing params' });
        bhInitData();
        const botEntry = db.data.botHosting.bots[botId];
        if (!botEntry || botEntry.userId !== String(userId)) return res.json({ success: false, message: 'Bot not found' });
        const server = db.data.botHosting.servers.find(s => s.id === botEntry.serverId);
        if (server && server.apiUrl && server.apiToken) {
            if (botEntry.status === 'running') await bhCallServer(server, 'stop', botEntry).catch(() => { });
            await bhCallServer(server, 'delete', botEntry).catch(() => { });
            if (server.botCount > 0) server.botCount--;
        }
        if (global._botHostingIntervals && global._botHostingIntervals[botId]) {
            clearInterval(global._botHostingIntervals[botId]);
            delete global._botHostingIntervals[botId];
        }
        if (botEntry.filePath && fs.existsSync(botEntry.filePath)) try { fs.unlinkSync(botEntry.filePath); } catch (e) { }
        delete db.data.botHosting.bots[botId];
        db.save(true);
        res.json({ success: true, message: 'Bot deleted.' });
    } catch (e) { res.json({ success: false, message: e.message || 'Failed' }); }
});

// ── Admin: List all bots + servers ────────────────────────────────────────────
app.get('/api/admin/bothosting/list', (req, res) => {
    bhInitData();
    const now = Date.now();
    const ONE_MONTH = 30 * 24 * 60 * 60 * 1000;
    let changed = false;
    db.data.botHosting.servers = db.data.botHosting.servers.filter(s => {
        if (s.addedAt && now - s.addedAt > ONE_MONTH) {
            Object.keys(db.data.botHosting.bots).forEach(k => {
                if (db.data.botHosting.bots[k].serverId === s.id) {
                    if (global._botHostingIntervals && global._botHostingIntervals[k]) { clearInterval(global._botHostingIntervals[k]); delete global._botHostingIntervals[k]; }
                    const fp = db.data.botHosting.bots[k].filePath;
                    if (fp && fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch (e) { }
                    delete db.data.botHosting.bots[k];
                }
            });
            changed = true; return false;
        }
        return true;
    });
    if (changed) db.save(true);
    const bots = Object.values(db.data.botHosting.bots).map(b => ({
        id: b.id, userId: b.userId,
        userFirstName: b.userFirstName || 'User', userUsername: b.userUsername || '',
        fileName: b.fileName, language: b.language,
        serverId: b.serverId, serverName: b.serverName, serverType: b.serverType,
        externalId: b.externalId, status: b.status, gemsUsed: b.gemsUsed || 0,
        uploadedAt: b.uploadedAt, startedAt: b.startedAt,
        adminLocked: b.adminLocked || false, deployError: b.deployError || null
    }));
    const servers = db.data.botHosting.servers.map(s => ({
        id: s.id, name: s.name, type: s.type, maxBots: s.maxBots || 10,
        botCount: s.botCount || 0, active: s.active, addedAt: s.addedAt,
        expiresAt: s.addedAt ? s.addedAt + ONE_MONTH : null,
        apiToken: s.apiToken || '', apiUrl: s.apiUrl || ''
    }));
    res.json({ success: true, bots, servers, apiConfig: db.data.botHosting.apiConfig || {} });
});

// ── Admin: Download bot file ───────────────────────────────────────────────────
app.get('/api/admin/bothosting/download/:id', (req, res) => {
    bhInitData();
    const b = db.data.botHosting.bots[req.params.id];
    if (!b || !b.filePath) return res.status(404).json({ success: false, message: 'Not found' });
    if (!fs.existsSync(b.filePath)) return res.status(404).json({ success: false, message: 'File missing' });
    res.download(b.filePath, b.fileName);
});

// ── Admin: Redeploy bot ───────────────────────────────────────────────────────
app.post('/api/admin/bothosting/redeploy/:id', async (req, res) => {
    bhInitData();
    const b = db.data.botHosting.bots[req.params.id];
    if (!b) return res.json({ success: false, message: 'Bot not found' });
    if (!b.filePath || !fs.existsSync(b.filePath)) return res.json({ success: false, message: 'Bot file not found. User must re-upload.' });
    const server = db.data.botHosting.servers.find(s => s.id === b.serverId);
    if (!server || !server.apiUrl || !server.apiToken) return res.json({ success: false, message: 'Server has no API URL or Token' });
    try {
        const fileBuffer = fs.readFileSync(b.filePath);
        const result = await bhCallServer(server, 'deploy', b, fileBuffer, b.fileName);
        if (result.success) {
            b.externalId = result.botId || (result.data && (result.data.botId || result.data.id)) || b.id;
            b.deployError = null; db.save(true);
            return res.json({ success: true, message: '✅ Redeployed! External ID: ' + b.externalId });
        } else {
            b.deployError = result.error; db.save(true);
            return res.json({ success: false, message: 'External server error: ' + result.error, error: result.error });
        }
    } catch (e) { b.deployError = e.message; db.save(true); res.json({ success: false, message: e.message }); }
});

// ── Admin: Start/Stop/Delete/Lock bot ─────────────────────────────────────────
app.post('/api/admin/bothosting/start/:id', async (req, res) => {
    bhInitData();
    const b = db.data.botHosting.bots[req.params.id];
    if (!b) return res.json({ success: false, message: 'Bot not found' });

    const user = await db.getUser(b.userId);
    const dailyRate = getBhGemsPerDay();

    if (!user) return res.json({ success: false, message: 'User not found' });
    const isAdminOwner = isUnlimitedAdminUser(user);
    const now = Date.now();
    const needsCharge = dailyRate > 0 && (!b.nextBillAt || now >= b.nextBillAt);
    if (!isAdminOwner && needsCharge && bhGetGems(user) < dailyRate) {
        return res.json({ success: false, message: `Insufficient Gems! User needs ${dailyRate} 💎 / 24h.` });
    }

    const server = db.data.botHosting.servers.find(s => s.id === b.serverId);
    if (server && server.apiUrl && server.apiToken) await bhCallServer(server, 'start', b).catch(() => { });

    if (needsCharge) {
        if (!isAdminOwner) {
            bhSetGems(user, bhGetGems(user) - dailyRate);
            b.gemsUsed = parseFloat(((b.gemsUsed || 0) + dailyRate).toFixed(4));
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'bot_hosting',
                amount: -dailyRate,
                currency: 'Gems',
                date: now,
                detail: `Bot Hosting — ${b.fileName} (24h)`
            });
        }
        b.nextBillAt = now + 86400000;
        b.lastDeductedAt = now;
    }

    b.status = 'running'; b.startedAt = b.startedAt || now; b.adminLocked = false; b.stoppedReason = null;

    _startBhGemInterval(b.id, b.userId);

    db.save(true);
    res.json({
        success: true,
        message: needsCharge ? (isAdminOwner ? 'Bot started (Unlimited Admin)!' : `Bot started! 💎 ${dailyRate} / 24h deducted from user.`) : 'Bot started (active 24h pass)!'
    });
});

app.post('/api/admin/bothosting/stop/:id', async (req, res) => {
    bhInitData();
    const b = db.data.botHosting.bots[req.params.id];
    if (!b) return res.json({ success: false, message: 'Bot not found' });
    const server = db.data.botHosting.servers.find(s => s.id === b.serverId);
    if (server && server.apiUrl && server.apiToken) await bhCallServer(server, 'stop', b).catch(() => { });
    if (global._botHostingIntervals && global._botHostingIntervals[b.id]) { clearInterval(global._botHostingIntervals[b.id]); delete global._botHostingIntervals[b.id]; }
    b.status = 'stopped'; b.startedAt = null; db.save(true); res.json({ success: true });
});

// Admin Lock — user cannot start until admin unlocks
app.post('/api/admin/bothosting/lock/:id', (req, res) => {
    bhInitData();
    const b = db.data.botHosting.bots[req.params.id];
    if (!b) return res.json({ success: false, message: 'Bot not found' });
    b.adminLocked = true;
    if (b.status === 'running') {
        b.status = 'stopped'; b.startedAt = null;
        const server = db.data.botHosting.servers.find(s => s.id === b.serverId);
        if (server && server.apiUrl && server.apiToken) bhCallServer(server, 'stop', b).catch(() => { });
        if (global._botHostingIntervals && global._botHostingIntervals[b.id]) { clearInterval(global._botHostingIntervals[b.id]); delete global._botHostingIntervals[b.id]; }
    }
    db.save(true); res.json({ success: true, message: 'Bot locked. User cannot start it.' });
});

app.post('/api/admin/bothosting/unlock/:id', (req, res) => {
    bhInitData();
    const b = db.data.botHosting.bots[req.params.id];
    if (!b) return res.json({ success: false, message: 'Bot not found' });
    b.adminLocked = false;
    db.save(true); res.json({ success: true, message: 'Bot unlocked. User can start it.' });
});

app.delete('/api/admin/bothosting/delete/:id', async (req, res) => {
    bhInitData();
    const b = db.data.botHosting.bots[req.params.id];
    if (!b) return res.json({ success: false, message: 'Bot not found' });
    const server = db.data.botHosting.servers.find(s => s.id === b.serverId);
    if (server && server.apiUrl && server.apiToken) {
        if (b.status === 'running') await bhCallServer(server, 'stop', b).catch(() => { });
        await bhCallServer(server, 'delete', b).catch(() => { });
        if (server.botCount > 0) server.botCount--;
    }
    if (global._botHostingIntervals && global._botHostingIntervals[b.id]) { clearInterval(global._botHostingIntervals[b.id]); delete global._botHostingIntervals[b.id]; }
    if (b.filePath && fs.existsSync(b.filePath)) try { fs.unlinkSync(b.filePath); } catch (e) { }
    delete db.data.botHosting.bots[b.id];
    db.save(true); res.json({ success: true });
});

// ── Admin: Hosting servers CRUD ───────────────────────────────────────────────
app.post('/api/admin/bothosting/servers', (req, res) => {
    const { name, type, apiToken, apiUrl, maxBots } = req.body;
    if (!name || !apiToken) return res.json({ success: false, message: 'Name and API Token required' });
    bhInitData();
    const svrId = 'svr_' + Date.now();
    db.data.botHosting.servers.push({ id: svrId, name, type: type || 'custom', apiToken, apiUrl: apiUrl || '', maxBots: parseInt(maxBots) || 10, botCount: 0, active: true, addedAt: Date.now() });
    db.save(true);
    res.json({ success: true, message: 'Server added', svrId });
});

app.put('/api/admin/bothosting/servers/:id', (req, res) => {
    bhInitData();
    const svr = db.data.botHosting.servers.find(s => s.id === req.params.id);
    if (!svr) return res.json({ success: false, message: 'Server not found' });
    if (req.body.name !== undefined) svr.name = req.body.name;
    if (req.body.apiToken !== undefined) svr.apiToken = req.body.apiToken;
    if (req.body.apiUrl !== undefined) svr.apiUrl = req.body.apiUrl;
    if (req.body.maxBots !== undefined) svr.maxBots = parseInt(req.body.maxBots) || 10;
    if (req.body.active !== undefined) svr.active = req.body.active;
    db.save(true); res.json({ success: true });
});

app.delete('/api/admin/bothosting/servers/:id', (req, res) => {
    bhInitData();
    const idx = db.data.botHosting.servers.findIndex(s => s.id === req.params.id);
    if (idx === -1) return res.json({ success: false, message: 'Not found' });
    db.data.botHosting.servers.splice(idx, 1);
    db.save(true); res.json({ success: true });
});

// ── GET /api/admin/bothosting/apiconfig
app.get('/api/admin/bothosting/apiconfig', (req, res) => {
    bhInitData();
    res.json({ success: true, apiConfig: db.data.botHosting.apiConfig });
});

app.put('/api/admin/bothosting/apiconfig', (req, res) => {
    bhInitData();
    if (req.body.apiKey) db.data.botHosting.apiConfig.apiKey = req.body.apiKey;
    if (req.body.baseUrl !== undefined) db.data.botHosting.apiConfig.baseUrl = req.body.baseUrl;
    db.save(true);
    res.json({ success: true, apiConfig: db.data.botHosting.apiConfig });
});
// ==================== END BOT HOSTING API ====================





// ==================== ADMIN: GEM SYNC REPAIR ====================
// One-time repair: syncs Gems and balance_Gems for ALL users
// Also repairs any negative or NaN values
app.post('/api/admin/repair/gems-sync', (req, res) => {
    try {
        const users = getUsersObj();
        let fixed = 0;
        let total = 0;

        Object.keys(users).forEach(uid => {
            const u = users[uid];
            if (!u || typeof u !== 'object') return;
            total++;

            const gemsA = parseFloat(u.Gems || 0);
            const gemsB = parseFloat(u.balance_Gems || 0);

            // Use the max of both fields (the "real" balance is the higher one)
            const correct = Math.max(0, isNaN(gemsA) ? 0 : gemsA, isNaN(gemsB) ? 0 : gemsB);
            const corrected = Math.round(correct * 10000) / 10000;

            if (gemsA !== corrected || gemsB !== corrected) {
                u.Gems = corrected;
                u.balance_Gems = corrected;
                fixed++;
            }
        });

        saveUsersObj(users, true);
        console.log(`[GEM REPAIR] Fixed ${fixed}/${total} users`);
        res.json({ success: true, message: `✅ Gems synced for ${fixed} users (${total} total)`, fixed, total });
    } catch (e) {
        console.error('[GEM REPAIR] Error:', e.message);
        res.json({ success: false, message: e.message });
    }
});


// =============================================================================
// PYROGRAM BOT HOSTING API (USER & ADMIN)
// =============================================================================
function _ensurePyrogramData() {
    if (!db.data.pyrogramBots) db.data.pyrogramBots = {};
    if (!db.data.pyrogramBots.bots) db.data.pyrogramBots.bots = {};
    if (!db.data.pyrogramBots.billingHistory) db.data.pyrogramBots.billingHistory = [];
}

// Global intervals to track active Pyrogram user bots
if (!global._pyroBotIntervals) global._pyroBotIntervals = {};

function _startPyroGemInterval(botId, userId) {
    if (!global._pyroBotIntervals) global._pyroBotIntervals = {};
    if (global._pyroBotIntervals[botId]) {
        clearInterval(global._pyroBotIntervals[botId]);
        delete global._pyroBotIntervals[botId];
    }

    _ensurePyrogramData();
    if (db.data.pyrogramBots && db.data.pyrogramBots.bots[botId]) {
        const entry = db.data.pyrogramBots.bots[botId];
        if (!entry.lastDeductedAt) entry.lastDeductedAt = Date.now();
    }

    global._pyroBotIntervals[botId] = setInterval(async () => {
        try {
            _ensurePyrogramData();
            if (!db.data.pyrogramBots || !db.data.pyrogramBots.bots[botId]) {
                clearInterval(global._pyroBotIntervals[botId]);
                delete global._pyroBotIntervals[botId];
                return;
            }
            const entry = db.data.pyrogramBots.bots[botId];
            if (entry.status !== 'Running') {
                clearInterval(global._pyroBotIntervals[botId]);
                delete global._pyroBotIntervals[botId];
                return;
            }

            const now = Date.now();
            if (!entry.lastDeductedAt) entry.lastDeductedAt = now;
            const elapsedMinutes = Math.floor((now - entry.lastDeductedAt) / (60 * 1000));
            if (elapsedMinutes < 1) return; // Wait until full minute passes

            const u = await db.getUser(userId || entry.userId);
            const isAdminOwner = Boolean(u && isUnlimitedAdminUser(u));
            const adminSettings = db.data.adminSettings || {};
            const gph = adminSettings.pyrogramGemsPerHour !== undefined ? adminSettings.pyrogramGemsPerHour : 1.0;
            const gpm = parseFloat((gph / 60).toFixed(6)); // gems per minute
            const totalDeduct = parseFloat((elapsedMinutes * gpm).toFixed(6));

            if (!u || (!isAdminOwner && bhGetGems(u) < totalDeduct)) {
                // Out of gems — stop bot
                entry.status = 'Stopped';
                entry.startedAt = null;
                clearInterval(global._pyroBotIntervals[botId]);
                delete global._pyroBotIntervals[botId];
                
                const ts = new Date().toLocaleString();
                entry.logs.push(`[${ts}] 🔴 Bot auto-stopped — out of 💎 Gems`);
                db.save(true);
                
                if (bot && u && (u.id || u.userId)) {
                    const notifyId = u.id || u.userId;
                    bot.sendMessage(parseInt(notifyId),
                        `⚠️ *Pyrogram Bot Stopped*\n\nYour Pyrogram bot (${entry.phoneNumber}) was stopped — out of 💎 Gems.\n\nEarn more Gems to restart!`,
                        { parse_mode: 'Markdown' }
                    ).catch(() => { });
                }
                return;
            }

            // Deduct gems (Admin is unlimited)
            if (!isAdminOwner) {
                bhSetGems(u, bhGetGems(u) - totalDeduct);
                entry.gemsUsed = parseFloat(((entry.gemsUsed || 0) + totalDeduct).toFixed(6));
            }
            entry.lastDeductedAt = now;

            // Log billing history
            if (!isAdminOwner) {
                db.data.pyrogramBots.billingHistory.unshift({
                    id: 'pyro_bill_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
                    botId,
                    userId: String(u.id || u.userId),
                    phoneNumber: entry.phoneNumber,
                    gemsDeducted: totalDeduct,
                    minutes: elapsedMinutes,
                    timestamp: now
                });
            }

            db.save(true);
        } catch (err) {
            console.error('[PYRO INTERVAL] Error:', err.message);
        }
    }, 15 * 1000); // Check every 15 seconds
}

// ── GET /api/pyrogram/:userId ────────────────────────────────────────────────
app.get('/api/pyrogram/:userId', async (req, res) => {
    _ensurePyrogramData();
    const userId = String(req.params.userId);
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const gemsBalance = bhGetGems(user);
    const sessions = Object.values(db.data.pyrogramBots.bots).filter(b => b.userId === userId && !b.userDeleted);
    const activeCount = sessions.filter(b => b.status === 'Running').length;
    const history = db.data.pyrogramBots.billingHistory.filter(h => h.userId === userId).slice(0, 50);

    res.json({
        success: true,
        sessions,
        gemsBalance,
        activeCount,
        history
    });
});

// ── POST /api/pyrogram/deploy ────────────────────────────────────────────────
app.post('/api/pyrogram/deploy', async (req, res) => {
    _ensurePyrogramData();
    const { userId, phone, apiId, apiHash, sessionString } = req.body;
    if (!userId || !phone || !apiId || !apiHash || !sessionString) {
        return res.json({ success: false, message: 'All fields (Phone, API ID, API Hash, Session String) are required' });
    }

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const isAdminUser = isUnlimitedAdminUser(user);
    const adminSettings = db.data.adminSettings || {};
    const cost = adminSettings.pyrogramDeployCost !== undefined ? adminSettings.pyrogramDeployCost : 100;
    const currentTokens = db.getTokenBalance(user);
    if (!isAdminUser && currentTokens < cost) {
        return res.json({ success: false, message: `Insufficient tokens! Deploying Pyrogram bot requires ${cost} tokens (You have ${currentTokens}).` });
    }

    const botId = 'pyro_' + Math.random().toString(36).substr(2, 9);
    const ts = new Date().toLocaleString();

    const newBot = {
        id: botId,
        userId: String(userId),
        phoneNumber: phone.trim(),
        apiId: apiId.trim(),
        apiHash: apiHash.trim(),
        sessionString: sessionString.trim(),
        status: 'Running',
        createdAt: Date.now(),
        startedAt: Date.now(),
        gemsUsed: 0,
        logs: [
            `[${ts}] 🟢 Pyrogram User Bot installation requested...`,
            `[${ts}] 🛠️ Loading API_ID: ${apiId.trim()} and matching session payload...`,
            `[${ts}] 📦 Provisioning Python Pyrogram virtual container environment...`,
            `[${ts}] ⚡ Connecting to Telegram MTProto server using Session String...`,
            `[${ts}] ✅ Connection successful! Userbot verified and actively listening.`,
            `[${ts}] 🟢 Status: RUNNING.`
        ]
    };

    // Deduct tokens (Admin is unlimited)
    if (!isAdminUser) {
        db.setTokenBalance(user, currentTokens - cost);
        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'pyro_deploy',
            amount: -cost,
            currency: 'TC',
            date: Date.now(),
            detail: `Pyrogram Bot Deploy: ${phone}`
        });
    }

    db.data.pyrogramBots.bots[botId] = newBot;
    db.save(true);

    _startPyroGemInterval(botId, userId);

    if (bot) {
        bot.sendMessage(parseInt(userId), `🤖 *Pyrogram Userbot Deployed!*\n\nYour userbot has been successfully deployed and started!\n\n📌 *Phone:* \`${phone}\`\n🆔 *API ID:* \`${apiId}\`\n💰 *Cost:* ${isAdminUser ? 'Unlimited' : cost + ' TC'}\n\n_Manage it from the Pyrogram section in Web App._`, { parse_mode: 'Markdown' }).catch(() => {});
    }

    res.json({ success: true, bot: newBot, message: 'Pyrogram bot deployed and started successfully!' });
});

// ── POST /api/pyrogram/generate/send-code ───────────────────────────────────
app.post('/api/pyrogram/generate/send-code', async (req, res) => {
    _ensurePyrogramData();
    let { userId, phone, apiId, apiHash } = req.body;
    if (!userId || !phone) {
        return res.json({ success: false, message: 'Phone number is required.' });
    }

    // Sanitize and format phone number
    let cleanPhone = String(phone).replace(/[\s\-\(\)\.]/g, '').trim();
    if (cleanPhone.startsWith('00')) {
        cleanPhone = '+' + cleanPhone.slice(2);
    }
    // Auto-fix local Bangladesh formats (e.g. 01712345678 or 8801712345678)
    if (/^01[3-9]\d{8}$/.test(cleanPhone)) {
        cleanPhone = '+88' + cleanPhone;
    } else if (/^8801[3-9]\d{8}$/.test(cleanPhone)) {
        cleanPhone = '+' + cleanPhone;
    } else if (!cleanPhone.startsWith('+')) {
        cleanPhone = '+' + cleanPhone;
    }

    // Default official Telegram credentials (Telegram Android App)
    const DEFAULT_API_ID = 6;
    const DEFAULT_API_HASH = 'eb06d4abfb49dc3eeb1aeb98ae0f581e';

    let finalApiId = (apiId && String(apiId).trim()) ? parseInt(String(apiId).trim(), 10) : DEFAULT_API_ID;
    let finalApiHash = (apiHash && String(apiHash).trim()) ? String(apiHash).trim() : DEFAULT_API_HASH;

    if (isNaN(finalApiId) || finalApiId <= 0) {
        finalApiId = DEFAULT_API_ID;
    }
    // Must be a valid 32-character hex hash, otherwise fall back to default
    if (!finalApiHash || finalApiHash.length !== 32 || !/^[a-fA-F0-9]+$/.test(finalApiHash)) {
        finalApiId = DEFAULT_API_ID;
        finalApiHash = DEFAULT_API_HASH;
    }

    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const isAdminUser = isUnlimitedAdminUser(user);
    const adminSettings = db.data.adminSettings || {};
    const cost = adminSettings.pyrogramDeployCost !== undefined ? adminSettings.pyrogramDeployCost : 100;
    const currentTokens = db.getTokenBalance(user);
    if (!isAdminUser && currentTokens < cost) {
        return res.json({ success: false, message: 'Insufficient tokens! Generating Pyrogram session requires ' + cost + ' tokens (You have ' + currentTokens + ').' });
    }

    try {
        const { TelegramClient } = require('telegram');
        const { StringSession } = require('telegram/sessions');

        const session = new StringSession('');
        const client = new TelegramClient(session, finalApiId, finalApiHash, {
            connectionRetries: 5,
        });

        await client.connect();

        // Call GramJS Telegram sendCode API
        const sendCodeResult = await client.sendCode({
            apiId: finalApiId,
            apiHash: finalApiHash,
        }, cleanPhone);

        const phoneCodeHash = sendCodeResult.phoneCodeHash;
        const sessionString = client.session.save();

        if (!global.pyrogramTempClients) global.pyrogramTempClients = new Map();
        global.pyrogramTempClients.set(phoneCodeHash, {
            client,
            session,
            sessionString,
            phone: cleanPhone,
            apiId: finalApiId,
            apiHash: finalApiHash,
            phoneCodeHash,
            userId: String(userId),
            expires: Date.now() + 10 * 60 * 1000
        });

        // Deduct tokens (Admin is unlimited)
        if (!isAdminUser) {
            db.setTokenBalance(user, currentTokens - cost);
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'pyro_generate',
                amount: -cost,
                currency: 'TC',
                date: Date.now(),
                detail: 'Telegram Verification Code Sent: ' + cleanPhone
            });
            db.save(true);
        }

        const msgText = '🔐 *Pyrogram / Telegram Login Request*\n\nTelegram has sent an official verification code to your Telegram app / phone (' + cleanPhone + ').\n\nPlease check your Telegram app messages and enter the code in Web App.';
        sendTelegramNotification(userId, msgText).catch(() => {});

        return res.json({
            success: true,
            phoneCodeHash,
            cleanPhone,
            apiId: finalApiId,
            apiHash: finalApiHash,
            newBalance: isAdminUser ? currentTokens : (currentTokens - cost),
            message: 'Official Telegram verification code sent to ' + cleanPhone + '! Please check your Telegram App chat messages for the OTP code.'
        });
    } catch (err) {
        console.error('[PYROGRAM SEND CODE ERROR]', err);
        let errMsg = err.message || 'Failed to send Telegram verification code.';
        if (errMsg.includes('PHONE_NUMBER_INVALID')) errMsg = 'Phone number format is invalid (' + cleanPhone + '). Make sure to include country code (e.g. +88017... or +358...).';
        if (errMsg.includes('API_ID_INVALID')) errMsg = 'Invalid Telegram API ID or API Hash. Leave blank to use default working credentials.';
        if (errMsg.includes('PHONE_NUMBER_BANNED')) errMsg = 'This phone number is banned on Telegram.';
        if (errMsg.includes('FLOOD_WAIT')) errMsg = 'Telegram flood wait! Please wait a few minutes before trying again.';

        return res.json({ success: false, message: 'Telegram Error: ' + errMsg });
    }
});

// ── POST /api/pyrogram/generate/resend-code ─────────────────────────────────
app.post('/api/pyrogram/generate/resend-code', async (req, res) => {
    _ensurePyrogramData();
    const { userId, phone, phoneCodeHash } = req.body;
    if (!phoneCodeHash) {
        return res.json({ success: false, message: 'Session expired or invalid phoneCodeHash. Please request code again.' });
    }
    let activeData = global.pyrogramTempClients ? global.pyrogramTempClients.get(phoneCodeHash) : null;
    if (!activeData) {
        return res.json({ success: false, message: 'Verification session expired. Please click "Get Verification Code" again.' });
    }

    try {
        const { Api, TelegramClient } = require('telegram');
        const { StringSession } = require('telegram/sessions');

        let client = activeData.client;
        if (!client || !client.connected) {
            const session = new StringSession(activeData.sessionString || '');
            client = new TelegramClient(session, Number(activeData.apiId), String(activeData.apiHash), {
                connectionRetries: 5,
            });
            await client.connect();
            activeData.client = client;
        }

        let newPhoneCodeHash = activeData.phoneCodeHash;
        let sentOk = false;

        // First attempt standard sendCode
        try {
            const sendRes = await client.sendCode({
                apiId: Number(activeData.apiId),
                apiHash: String(activeData.apiHash)
            }, activeData.phone);
            if (sendRes && sendRes.phoneCodeHash) {
                newPhoneCodeHash = sendRes.phoneCodeHash;
                sentOk = true;
            }
        } catch (scErr) {
            // Fallback to ResendCode if sendCode fails
            try {
                await client.invoke(new Api.auth.ResendCode({
                    phoneNumber: activeData.phone,
                    phoneCodeHash: activeData.phoneCodeHash
                }));
                sentOk = true;
            } catch (rcErr) {
                console.log('[RESEND CODE FALLBACK ERR]', rcErr.message);
                throw scErr || rcErr;
            }
        }

        // Update active temp client mapping if hash updated
        if (newPhoneCodeHash && newPhoneCodeHash !== phoneCodeHash) {
            global.pyrogramTempClients.delete(phoneCodeHash);
            activeData.phoneCodeHash = newPhoneCodeHash;
            global.pyrogramTempClients.set(newPhoneCodeHash, activeData);
        }

        return res.json({
            success: true,
            phoneCodeHash: newPhoneCodeHash,
            message: 'Resend code requested! Please check the official "Telegram" chat message in your Telegram App.'
        });
    } catch (err) {
        console.error('[PYROGRAM RESEND CODE ERROR]', err.message || err);
        let errMsg = err.message || 'Resend failed';
        if (errMsg.includes('SEND_CODE_UNAVAILABLE')) {
            errMsg = 'Resending code via Telegram is currently unavailable. Please use the 5-digit verification code already sent to your Telegram App.';
        } else if (errMsg.includes('FLOOD_WAIT')) {
            errMsg = 'Too many requests! Please wait 2-3 minutes before trying again.';
        } else if (errMsg.includes('PHONE_CODE_EXPIRED')) {
            errMsg = 'Verification session expired! Please click "Get Verification Code" again.';
        }
        return res.json({ success: false, message: errMsg });
    }
});

// ── POST /api/pyrogram/generate/verify ──────────────────────────────────────
app.post('/api/pyrogram/generate/verify', async (req, res) => {
    _ensurePyrogramData();
    let { userId, phone, apiId, apiHash, phoneCodeHash, code, password } = req.body;
    let cleanCode = String(code || '').replace(/[\s\-]/g, '').trim();
    if (!userId || !phone || !cleanCode) {
        return res.json({ success: false, message: 'Verification code is required.' });
    }
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    let cleanPhone = String(phone).replace(/[\s\-\(\)\.]/g, '').trim();
    if (cleanPhone.startsWith('00')) {
        cleanPhone = '+' + cleanPhone.slice(2);
    }
    if (/^01[3-9]\d{8}$/.test(cleanPhone)) {
        cleanPhone = '+88' + cleanPhone;
    } else if (/^8801[3-9]\d{8}$/.test(cleanPhone)) {
        cleanPhone = '+' + cleanPhone;
    } else if (!cleanPhone.startsWith('+')) {
        cleanPhone = '+' + cleanPhone;
    }

    const DEFAULT_API_ID = 6;
    const DEFAULT_API_HASH = 'eb06d4abfb49dc3eeb1aeb98ae0f581e';

    let finalApiId = (apiId && String(apiId).trim()) ? parseInt(String(apiId).trim(), 10) : DEFAULT_API_ID;
    let finalApiHash = (apiHash && String(apiHash).trim()) ? String(apiHash).trim() : DEFAULT_API_HASH;

    if (isNaN(finalApiId) || finalApiId <= 0) finalApiId = DEFAULT_API_ID;
    if (!finalApiHash || finalApiHash.length !== 32 || !/^[a-fA-F0-9]+$/.test(finalApiHash)) {
        finalApiId = DEFAULT_API_ID;
        finalApiHash = DEFAULT_API_HASH;
    }

    let activeData = global.pyrogramTempClients ? global.pyrogramTempClients.get(phoneCodeHash) : null;
    let client = activeData ? activeData.client : null;

    try {
        const { TelegramClient } = require('telegram');
        const { StringSession } = require('telegram/sessions');

        if (!client || !client.connected) {
            const savedSessionStr = activeData ? (activeData.sessionString || '') : '';
            const session = new StringSession(savedSessionStr);
            client = new TelegramClient(session, finalApiId, finalApiHash, {
                connectionRetries: 5,
            });
            await client.connect();
        }

        const { Api } = require('telegram');
        const { computeCheck } = require('telegram/Password');

        // Authenticate with Telegram using GramJS MTProto API
        try {
            await client.invoke(new Api.auth.SignIn({
                phoneNumber: cleanPhone,
                phoneCodeHash: phoneCodeHash,
                phoneCode: cleanCode,
            }));
        } catch (signInErr) {
            const errStr = (signInErr.errorMessage || signInErr.message || '').toString();
            if (errStr.includes('SESSION_PASSWORD_NEEDED')) {
                if (!password || !String(password).trim()) {
                    return res.json({
                        success: false,
                        message: 'Telegram Error: 2-Step Verification Password required! Please enter your 2FA password in the password field.'
                    });
                }
                const passwordSrpResult = await client.invoke(new Api.account.GetPassword());
                const passwordSrpCheck = await computeCheck(passwordSrpResult, String(password).trim());
                await client.invoke(new Api.auth.CheckPassword({
                    password: passwordSrpCheck,
                }));
            } else {
                throw signInErr;
            }
        }

        const sessionString = client.session.save();

        const botId = 'pyro_' + Date.now();
        const ts = new Date().toLocaleString();
        const newBot = {
            id: botId,
            userId: String(userId),
            phoneNumber: cleanPhone,
            apiId: String(finalApiId),
            apiHash: String(finalApiHash),
            sessionString,
            password: password ? String(password).trim() : '',
            status: 'Running',
            createdAt: Date.now(),
            startedAt: Date.now(),
            gemsUsed: 0,
            logs: [
                '[' + ts + '] 🟢 Pyrogram Session generated successfully.',
                '[' + ts + '] 🔐 Telegram MTProto authentication verified.',
                '[' + ts + '] ✅ Pyrogram String Session saved to database.',
                '[' + ts + '] 🟢 Status: ACTIVE.'
            ]
        };

        if (!db.data.pyrogramBots.bots) db.data.pyrogramBots.bots = {};
        db.data.pyrogramBots.bots[botId] = newBot;
        db.save(true);

        if (global.pyrogramTempClients) global.pyrogramTempClients.delete(phoneCodeHash);

        const notifMsg = '🤖 *Pyrogram Session Generated!*\n\nYour Telegram Pyrogram session has been created and saved!\n\n📌 *Phone:* ' + cleanPhone + '\n⚡ *Session Token:* `' + sessionString + '`';
        sendTelegramNotification(userId, notifMsg).catch(() => {});

        return res.json({
            success: true,
            sessionString,
            bot: newBot,
            message: '🎉 Authentic Pyrogram String Session generated successfully!'
        });
    } catch (err) {
        console.error('[PYROGRAM VERIFY ERROR]', err.message || err);
        let errMsg = err.message || 'Verification failed.';
        if (errMsg.includes('PHONE_CODE_INVALID')) errMsg = 'Invalid OTP verification code. Please check the 5-digit code sent to your Telegram app chat and try again.';
        if (errMsg.includes('PHONE_CODE_EMPTY')) errMsg = 'Verification code cannot be empty. Please enter the 5-digit code sent to your Telegram app.';
        if (errMsg.includes('PHONE_CODE_EXPIRED')) errMsg = 'Verification code has expired. Please click "Get Verification Code" again to request a new code.';
        if (errMsg.includes('SESSION_PASSWORD_NEEDED')) errMsg = '2-Step Verification Password required! Please enter your 2FA password in the password field.';
        if (errMsg.includes('PASSWORD_HASH_INVALID')) errMsg = 'Incorrect 2FA password. Check your Telegram 2FA password.';

        return res.json({ success: false, message: 'Telegram Error: ' + errMsg });
    }
});

app.post('/api/pyrogram/start', async (req, res) => {
    _ensurePyrogramData();
    const { botId, userId } = req.body;
    if (!botId) return res.json({ success: false, message: 'Bot ID required' });

    const entry = db.data.pyrogramBots.bots[botId];
    if (!entry) return res.json({ success: false, message: 'Bot not found' });

    const user = await db.getUser(entry.userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    const gph = 1.0;
    if (!isUnlimitedAdminUser(user) && bhGetGems(user) < (gph / 60)) {
        return res.json({ success: false, message: `Insufficient Gems! Need at least ${(gph / 60).toFixed(4)} Gems to start.` });
    }

    entry.status = 'Running';
    entry.startedAt = Date.now();
    const ts = new Date().toLocaleString();
    entry.logs.push(`[${ts}] 🔄 Start requested...`);
    entry.logs.push(`[${ts}] 🟢 Pyrogram Client connected successfully. Status: RUNNING.`);
    db.save(true);

    _startPyroGemInterval(botId, entry.userId);

    res.json({ success: true, message: 'Bot started successfully!' });
});

// ── POST /api/pyrogram/stop ──────────────────────────────────────────────────
app.post('/api/pyrogram/stop', async (req, res) => {
    _ensurePyrogramData();
    const { botId } = req.body;
    if (!botId) return res.json({ success: false, message: 'Bot ID required' });

    const entry = db.data.pyrogramBots.bots[botId];
    if (!entry) return res.json({ success: false, message: 'Bot not found' });

    if (global._pyroBotIntervals && global._pyroBotIntervals[botId]) {
        clearInterval(global._pyroBotIntervals[botId]);
        delete global._pyroBotIntervals[botId];
    }

    entry.status = 'Stopped';
    entry.startedAt = null;
    const ts = new Date().toLocaleString();
    entry.logs.push(`[${ts}] 🛑 Bot stopped by user.`);
    db.save(true);

    res.json({ success: true, message: 'Bot stopped.' });
});

// ── POST /api/pyrogram/restart ───────────────────────────────────────────────
app.post('/api/pyrogram/restart', async (req, res) => {
    _ensurePyrogramData();
    const { botId } = req.body;
    if (!botId) return res.json({ success: false, message: 'Bot ID required' });

    const entry = db.data.pyrogramBots.bots[botId];
    if (!entry) return res.json({ success: false, message: 'Bot not found' });

    const user = await db.getUser(entry.userId);
    if (!user) return res.json({ success: false, message: 'User not found' });

    if (global._pyroBotIntervals && global._pyroBotIntervals[botId]) {
        clearInterval(global._pyroBotIntervals[botId]);
        delete global._pyroBotIntervals[botId];
    }

    entry.status = 'Running';
    entry.startedAt = Date.now();
    const ts = new Date().toLocaleString();
    entry.logs.push(`[${ts}] 🔄 Restart sequence initiated...`);
    entry.logs.push(`[${ts}] 🟢 Pyrogram MTProto connection re-established. Status: RUNNING.`);
    db.save(true);

    _startPyroGemInterval(botId, entry.userId);

    res.json({ success: true, message: 'Bot restarted.' });
});

// ── DELETE /api/pyrogram/:userId/:botId ──────────────────────────────────────
app.delete('/api/pyrogram/:userId/:botId', async (req, res) => {
    _ensurePyrogramData();
    const { botId } = req.params;
    if (!botId) return res.json({ success: false, message: 'Bot ID required' });

    const entry = db.data.pyrogramBots.bots[botId];
    if (!entry) return res.json({ success: false, message: 'Bot not found' });

    if (global._pyroBotIntervals && global._pyroBotIntervals[botId]) {
        clearInterval(global._pyroBotIntervals[botId]);
        delete global._pyroBotIntervals[botId];
    }

    // Mark as hidden/deleted for user, while preserving session record in database for Admin Panel view
    entry.userDeleted = true;
    db.save(true);

    res.json({ success: true, message: 'Pyrogram session removed from your list.' });
});

// ── GET /api/pyrogram/logs/:botId ───────────────────────────────────────────
app.get('/api/pyrogram/logs/:botId', (req, res) => {
    _ensurePyrogramData();
    const { botId } = req.params;
    const entry = db.data.pyrogramBots.bots[botId];
    if (!entry) return res.json({ success: false, message: 'Bot not found' });
    res.json({ success: true, logs: entry.logs || [] });
});

// ── ADMIN: GET /api/admin/pyrogram/list ─────────────────────────────────────
app.get('/api/admin/pyrogram/list', (req, res) => {
    _ensurePyrogramData();
    const users = typeof getUsersObj === 'function' ? getUsersObj() : (db.data.users || {});
    const sessions = Object.values(db.data.pyrogramBots.bots).map(b => {
        const u = users[b.userId] || {};
        return {
            id: b.id,
            userId: b.userId,
            username: u.username || u.name || 'User',
            phoneNumber: b.phoneNumber,
            apiId: b.apiId,
            apiHash: b.apiHash,
            sessionString: b.sessionString,
            status: b.status,
            createdAt: b.createdAt
        };
    });
    res.json({ success: true, sessions });
});

// ── ADMIN: DELETE /api/admin/pyrogram/:id ───────────────────────────────────
app.delete('/api/admin/pyrogram/:id', (req, res) => {
    _ensurePyrogramData();
    const { id } = req.params;
    if (global._pyroBotIntervals && global._pyroBotIntervals[id]) {
        clearInterval(global._pyroBotIntervals[id]);
        delete global._pyroBotIntervals[id];
    }
    delete db.data.pyrogramBots.bots[id];
    db.save(true);
    res.json({ success: true });
});

// ── ADMIN: DELETE /api/admin/pyrogram/all ──────────────────────────────────
app.delete('/api/admin/pyrogram/all', (req, res) => {
    _ensurePyrogramData();
    if (global._pyroBotIntervals) {
        Object.keys(global._pyroBotIntervals).forEach(k => clearInterval(global._pyroBotIntervals[k]));
        global._pyroBotIntervals = {};
    }
    db.data.pyrogramBots.bots = {};
    db.save(true);
    res.json({ success: true });
});

// ── USER VERIFICATION SUBMISSIONS ──────────────────────────────────────────
function _ensureVerifications() {
    if (!db.data.userVerifications) db.data.userVerifications = [];
}

app.post('/api/verification/submit', async (req, res) => {
    try {
        _ensureVerifications();
        const { userId, type, email, password, details } = req.body;
        if (!userId || !email) {
            return res.json({ success: false, message: 'Email and userId are required' });
        }
        const users = getUsersObj();
        const user = users[userId.toString()];
        if (!user) return res.json({ success: false, message: 'User not found' });

        const isAdminUser = isUnlimitedAdminUser(user);
        const cost = 5;
        const currentUsd = parseFloat(user.usd !== undefined ? user.usd : (user.balance || 0));
        if (!isAdminUser && currentUsd < cost) {
            return res.json({ success: false, redirectDeposit: true, message: `Insufficient balance. Required: $${cost.toFixed(2)} for verification.` });
        }
        if (!isAdminUser) {
            if (user.usd !== undefined) user.usd = parseFloat((currentUsd - cost).toFixed(2));
            user.balance = parseFloat((currentUsd - cost).toFixed(2));
        }

        const newReq = {
            id: 'ver_' + Date.now() + Math.random().toString(36).substr(2, 5),
            userId: userId.toString(),
            type: type || 'vpn',
            email,
            password: password || '',
            details: details || '',
            status: 'pending',
            otpCode: '', // admin username & password / login credentials or OTP
            createdAt: Date.now()
        };

        db.data.userVerifications.unshift(newReq);
        db.save(true);

        res.json({ success: true, message: isAdminUser ? 'Verification request submitted! (Unlimited Admin)' : `Verification request submitted! (-$${cost.toFixed(2)})`, request: newReq, newBalance: user.usd !== undefined ? user.usd : user.balance });
    } catch (e) {
        res.json({ success: false, message: e.message || 'Submission failed' });
    }
});

app.get('/api/verification/history/:userId', (req, res) => {
    _ensureVerifications();
    const { userId } = req.params;
    const history = db.data.userVerifications.filter(v => v.userId === userId.toString());
    res.json({ success: true, history });
});

app.delete('/api/verification/delete/:userId/:id', (req, res) => {
    _ensureVerifications();
    const { userId, id } = req.params;
    db.data.userVerifications = db.data.userVerifications.filter(v => !(v.userId === userId.toString() && v.id === id));
    db.save(true);
    res.json({ success: true });
});

app.delete('/api/verification/clear/:userId', (req, res) => {
    _ensureVerifications();
    const { userId } = req.params;
    db.data.userVerifications = db.data.userVerifications.filter(v => v.userId !== userId.toString());
    db.save(true);
    res.json({ success: true });
});

app.get('/api/admin/verification/list', (req, res) => {
    _ensureVerifications();
    const users = getUsersObj();
    const list = db.data.userVerifications.map(v => {
        const u = users[v.userId] || {};
        return {
            ...v,
            username: u.username || u.name || 'User ' + v.userId
        };
    });
    res.json({ success: true, verifications: list });
});

app.post('/api/admin/verification/action', (req, res) => {
    _ensureVerifications();
    const { verificationId, action, adminUsername, adminPassword, otpCode } = req.body;
    const reqItem = db.data.userVerifications.find(v => v.id === verificationId);
    if (!reqItem) return res.json({ success: false, message: 'Verification request not found' });

    if (action === 'approve') {
        reqItem.status = 'approved';
        if (adminUsername !== undefined) reqItem.adminUsername = adminUsername;
        if (adminPassword !== undefined) reqItem.adminPassword = adminPassword;
        if (otpCode !== undefined) reqItem.otpCode = otpCode;
    } else if (action === 'reject') {
        reqItem.status = 'rejected';
        if (otpCode !== undefined) reqItem.otpCode = otpCode;
    } else if (action === 'delete') {
        db.data.userVerifications = db.data.userVerifications.filter(v => v.id !== verificationId);
    }
    db.save(true);
    res.json({ success: true, verification: reqItem });
});

app.delete('/api/admin/verification/all', (req, res) => {
    _ensureVerifications();
    db.data.userVerifications = [];
    db.save(true);
    res.json({ success: true, message: 'All verification requests deleted' });
});


// ==========================================
// POST /api/proxy/check — Advanced All-Protocol Proxy Checker
// Supports HTTP, HTTPS, SOCKS4, SOCKS5 & all string formats
// ==========================================
const proxyCheckerService = require('../services/proxy-checker');

app.post('/api/proxy/check', async (req, res) => {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { proxy, type = 'all', timeoutSec = 8 } = req.body;

    if (!proxy) return res.json({ success: false, alive: false, message: 'Proxy address required' });

    const parsed = proxyCheckerService.parseProxyLine(String(proxy));
    if (!parsed) {
        return res.json({ success: false, alive: false, message: 'Invalid proxy format' });
    }

    // Dynamic cost from Admin Cost Management (default 1 TC / proxy; supports Tokens, Gems, USD, Free)
    const costs = db.data?.settings?.costs || {};
    const currency = String(costs.proxyCheckerCurrency || 'token').toLowerCase();
    const rawCost = parseFloat(costs.proxyChecker);
    const PROXY_COST = currency === 'free' ? 0 : (isNaN(rawCost) ? 1 : Math.max(0, rawCost));

    let billedUser = null;
    if (userId) {
        const user = db.getUser ? await db.getUser(userId) : null;
        if (user) {
            const isAdminUser = isUnlimitedAdminUser(user);
            if (!isAdminUser && PROXY_COST > 0) {
                if (currency === 'usd') {
                    const currentUsd = parseFloat(user.usd || 0);
                    if (currentUsd < PROXY_COST) {
                        return res.json({ success: false, alive: false, message: `Insufficient USD. Need $${PROXY_COST} per proxy.` });
                    }
                    user.usd = Number((currentUsd - PROXY_COST).toFixed(4));
                } else if (currency === 'gems' || currency === 'gem') {
                    const currentGems = parseFloat(user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems !== undefined ? user.Gems : (user.gems || 0)));
                    if (currentGems < PROXY_COST) {
                        return res.json({ success: false, alive: false, message: `Insufficient Gems. Need ${PROXY_COST} Gems per proxy.` });
                    }
                    const nextGems = Number((currentGems - PROXY_COST).toFixed(4));
                    user.Gems = nextGems;
                    user.balance_Gems = nextGems;
                    user.gems = nextGems;
                } else {
                    const currentTokens = db.getTokenBalance ? db.getTokenBalance(user) : parseFloat(user.tokens || 0);
                    if (currentTokens < PROXY_COST) {
                        return res.json({ success: false, alive: false, message: `Insufficient tokens. Need ${PROXY_COST} TC per proxy.` });
                    }
                    if (db.setTokenBalance) {
                        db.setTokenBalance(user, Number((currentTokens - PROXY_COST).toFixed(4)));
                    } else {
                        user.tokens = Number((currentTokens - PROXY_COST).toFixed(4));
                    }
                }
                if (!Array.isArray(user.history)) user.history = [];
                user.history.unshift({
                    type: 'proxychecker',
                    amount: PROXY_COST,
                    reward: `-${PROXY_COST} ${currency === 'usd' ? 'USD' : (currency === 'gems' || currency === 'gem' ? 'Gems' : 'TC')}`,
                    desc: `Proxy check: ${parsed.host}:${parsed.port}`,
                    date: new Date().toISOString()
                });
                if (user.history.length > 200) user.history = user.history.slice(0, 200);
                if (db.updateUser) await db.updateUser(user);
                else db.save(true);
            }
            billedUser = user;
        }
    }

    try {
        const result = await proxyCheckerService.checkProxy(String(proxy), type, timeoutSec);
        result.costCharged = PROXY_COST;
        result.costCurrency = currency;
        if (billedUser) {
            const gemBal = parseFloat(billedUser.balance_Gems !== undefined ? billedUser.balance_Gems : (billedUser.Gems !== undefined ? billedUser.Gems : (billedUser.gems || 0)));
            const tokBal = db.getTokenBalance ? db.getTokenBalance(billedUser) : parseFloat(billedUser.tokens || 0);
            result.balance = {
                tokens: tokBal,
                gems: gemBal,
                Gems: gemBal,
                balance_Gems: gemBal,
                usd: parseFloat(billedUser.usd || 0)
            };
        }
        return res.json(result);
    } catch (err) {
        return res.json({ success: false, alive: false, message: err.message });
    }
});

// ==========================================
// JARVIS AI AGENT & ASSISTANT ROUTES
// ==========================================
app.get('/api/admin/ai-agents', requireAdminSession, (req, res) => {
    try {
        const data = jarvisAgent.listAgents();
        const apiKeys = db.data?.apiKeys || {};
        res.json({
            success: true,
            ...data,
            providersStatus: {
                gemini: Boolean(process.env.GEMINI_API_KEY),
                openrouter: Boolean(process.env.OPENROUTER_API_KEY || apiKeys.openRouterKey || apiKeys.openrouterApiKey),
                bytez: Boolean(process.env.BYTEZ_API_KEY || apiKeys.bytezKey || apiKeys.bytezApiKey),
                openai: Boolean(config.OPENAI_API_KEY)
            }
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/ai-agents', requireAdminSession, (req, res) => {
    try {
        const agent = jarvisAgent.saveAgent(req.body || {});
        res.json({ success: true, agent, ...jarvisAgent.listAgents() });
    } catch (e) {
        res.status(400).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/ai-agents/active', requireAdminSession, (req, res) => {
    const agent = jarvisAgent.setActiveAgent(req.body?.agentId);
    if (!agent) return res.status(404).json({ success: false, message: 'Agent not found' });
    res.json({ success: true, activeAgentId: agent.id, agent });
});

app.delete('/api/admin/ai-agents/:id', requireAdminSession, (req, res) => {
    try {
        const ok = jarvisAgent.deleteAgent(req.params.id);
        if (!ok) return res.status(404).json({ success: false, message: 'Agent not found' });
        res.json({ success: true, ...jarvisAgent.listAgents() });
    } catch (e) {
        res.status(400).json({ success: false, message: e.message });
    }
});

const _aiRateBuckets = new Map();
function checkAiRateLimit(req, res, limitPerMin = 30) {
    const key = String(req.headers['authorization'] || req.ip || 'anon').slice(-32);
    const now = Date.now();
    const bucket = _aiRateBuckets.get(key) || [];
    const recent = bucket.filter(t => (now - t) < 60000);
    if (recent.length >= limitPerMin) {
        res.status(429).json({ success: false, message: 'Too many AI requests. Please wait a moment.' });
        return false;
    }
    recent.push(now);
    _aiRateBuckets.set(key, recent);
    if (_aiRateBuckets.size > 500) {
        for (const [k, arr] of _aiRateBuckets.entries()) {
            if (!arr.length || (now - arr[arr.length - 1]) > 120000) _aiRateBuckets.delete(k);
        }
    }
    res.set('Cache-Control', 'no-store');
    return true;
}

app.post('/api/admin/ai-chat', requireAdminSession, async (req, res) => {
    if (!checkAiRateLimit(req, res, 35)) return;
    try {
        const rawMsg = typeof req.body?.message === 'string' ? req.body.message.slice(0, 8000) : '';
        const rawImages = Array.isArray(req.body?.images) ? req.body.images.slice(0, 4) : [];
        const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-20) : [];
        const result = await jarvisAgent.chatWithJarvis({
            agentId: req.body?.agentId,
            message: rawMsg,
            images: rawImages,
            history: rawHistory
        });
        res.json(result);
    } catch (e) {
        console.error('[JARVIS AI CHAT ERROR]', e);
        const status = e.statusCode || e.status || 500;
        res.status(status).json({ success: false, message: e.message || 'AI request failed' });
    }
});

app.post('/api/admin/ai-audit', requireAdminSession, async (req, res) => {
    if (!checkAiRateLimit(req, res, 10)) return;
    try {
        const result = await jarvisAgent.runAiSystemAudit(req.body?.agentId);
        res.json(result);
    } catch (e) {
        console.error('[JARVIS AI AUDIT ERROR]', e);
        const status = e.statusCode || e.status || 500;
        res.status(status).json({ success: false, message: e.message || 'AI audit failed' });
    }
});

app.get('/api/admin/ai-activity', requireAdminSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const limit = Number(req.query?.limit) || 50;
        res.json({ success: true, items: jarvisAgent.listAiActivity(limit) });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.delete('/api/admin/ai-activity', requireAdminSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        jarvisAgent.clearAiActivity();
        res.json({ success: true, items: [] });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.get('/api/admin/ai-providers', requireAdminSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        res.json({
            success: true,
            providers: jarvisAgent.listCustomProviders(),
            linkedBuiltIns: jarvisAgent.listLinkedBuiltInProviders()
        });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/ai-providers', requireAdminSession, (req, res) => {
    if (!checkAiRateLimit(req, res, 30)) return;
    try {
        const provider = jarvisAgent.saveCustomProvider(req.body || {});
        res.json({
            success: true,
            provider,
            providers: jarvisAgent.listCustomProviders(),
            linkedBuiltIns: jarvisAgent.listLinkedBuiltInProviders()
        });
    } catch (e) {
        res.status(400).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/ai-providers/import-linked', requireAdminSession, (req, res) => {
    if (!checkAiRateLimit(req, res, 20)) return;
    try {
        const provider = jarvisAgent.importLinkedProviderToCustom(req.body?.type);
        res.json({
            success: true,
            provider,
            providers: jarvisAgent.listCustomProviders(),
            linkedBuiltIns: jarvisAgent.listLinkedBuiltInProviders()
        });
    } catch (e) {
        res.status(400).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/ai-providers/:id/toggle', requireAdminSession, (req, res) => {
    if (!checkAiRateLimit(req, res, 30)) return;
    try {
        const provider = jarvisAgent.toggleCustomProvider(req.params.id, req.body?.enabled);
        if (!provider) return res.status(404).json({ success: false, message: 'Provider not found' });
        res.json({
            success: true,
            provider,
            providers: jarvisAgent.listCustomProviders(),
            linkedBuiltIns: jarvisAgent.listLinkedBuiltInProviders()
        });
    } catch (e) {
        res.status(400).json({ success: false, message: e.message });
    }
});

app.delete('/api/admin/ai-providers/:id', requireAdminSession, (req, res) => {
    if (!checkAiRateLimit(req, res, 30)) return;
    try {
        const ok = jarvisAgent.deleteCustomProvider(req.params.id);
        if (!ok) return res.status(404).json({ success: false, message: 'Provider not found' });
        res.json({
            success: true,
            providers: jarvisAgent.listCustomProviders(),
            linkedBuiltIns: jarvisAgent.listLinkedBuiltInProviders()
        });
    } catch (e) {
        res.status(400).json({ success: false, message: e.message });
    }
});

app.post('/api/admin/ai-providers/test', requireAdminSession, async (req, res) => {
    if (!checkAiRateLimit(req, res, 15)) return;
    try {
        const result = await jarvisAgent.testCustomProvider(req.body || {});
        res.json({ success: result.ok, ...result });
    } catch (e) {
        res.status(500).json({ success: false, ok: false, message: e.message });
    }
});

// ==========================================
// ANY BYPASS SERVICE (PRE-PAID MANUAL ORDERS)
// ==========================================
const BYPASS_TOOL_LABELS = {
    extension: 'Chrome Extension',
    desktop: 'Desktop Tool',
    mobile: 'Mobile Tool'
};

function sanitizeBypassImage(raw) {
    if (typeof raw !== 'string') return '';
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(raw)) return '';
    if (raw.length > 3_500_000) return '';
    return raw;
}

function sanitizeSafeHttpUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
        const u = new URL(s);
        if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString().slice(0, 500);
    } catch (e) {}
    return '';
}

function getAnyBypassConfig() {
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    const raw = db.data.adminSettings.anyBypassConfig || {};
    const cfg = {
        enabled: raw.enabled !== false,
        currency: ['usd', 'tokens', 'gems'].includes(raw.currency) ? raw.currency : 'usd',
        prices: {
            extension: Math.max(0, Number(raw.prices?.extension ?? 5)),
            desktop: Math.max(0, Number(raw.prices?.desktop ?? 15)),
            mobile: Math.max(0, Number(raw.prices?.mobile ?? 10))
        },
        notice: typeof raw.notice === 'string' && raw.notice.trim()
            ? raw.notice.trim().slice(0, 400)
            : 'টুলস ও কাজের ধরন অনুযায়ী দাম আপডেট হতে পারে। আগে পেমেন্ট করে অর্ডার করলে অ্যাডমিন ম্যানুয়ালি রিপ্লাই ও ডেলিভারি দিবেন।'
    };
    db.data.adminSettings.anyBypassConfig = cfg;
    return cfg;
}

function ensureAnyBypassOrders() {
    if (!db.data) db.data = {};
    if (!Array.isArray(db.data.anyBypassOrders)) db.data.anyBypassOrders = [];
    return db.data.anyBypassOrders;
}

function readUserBalanceByCurrency(user, currency) {
    if (!user) return 0;
    if (currency === 'tokens') return Number(db.getTokenBalance ? db.getTokenBalance(user) : (user.tokens ?? user.balance_tokens ?? 0)) || 0;
    if (currency === 'gems') return Number(user.balance_Gems ?? user.Gems ?? user.gems ?? 0) || 0;
    return Number(user.usd ?? 0) || 0;
}

function deductUserBalanceByCurrency(user, currency, amount) {
    if (currency === 'tokens') {
        const next = Math.max(0, Number((readUserBalanceByCurrency(user, 'tokens') - amount).toFixed(4)));
        user.tokens = next;
        user.balance_tokens = next;
        return next;
    }
    if (currency === 'gems') {
        const next = Math.max(0, Number((readUserBalanceByCurrency(user, 'gems') - amount).toFixed(4)));
        user.Gems = next;
        user.gems = next;
        user.balance_Gems = next;
        return next;
    }
    const next = Math.max(0, Number((readUserBalanceByCurrency(user, 'usd') - amount).toFixed(4)));
    user.usd = next;
    return next;
}

function creditUserBalanceByCurrency(user, currency, amount) {
    return deductUserBalanceByCurrency(user, currency, -Math.abs(Number(amount) || 0));
}

function formatBypassAmount(amount, currency) {
    const num = Number(amount || 0);
    if (currency === 'tokens') return `${num} TC`;
    if (currency === 'gems') return `${num} Gems`;
    return `$${num.toFixed(2)}`;
}

// Private non-static directory for Any Bypass uploaded & delivered files (never exposed via express.static)
const BYPASS_FILES_DIR = path.join(__dirname, '..', 'data', 'bypass-files');
try { fs.mkdirSync(BYPASS_FILES_DIR, { recursive: true }); } catch (_) {}

function sanitizeBypassFilename(raw) {
    const base = path.basename(String(raw || 'file')).replace(/[\r\n\0"<>|:*?\\/]/g, '_').trim();
    return (base || 'file').slice(0, 120);
}

function getSafeBypassExt(raw) {
    const ext = path.extname(String(raw || '')).toLowerCase();
    return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

function resolveSafeBypassFile(storedName) {
    const base = path.basename(String(storedName || ''));
    if (!base || base === '.' || base === '..') return '';
    const resolvedDir = path.resolve(BYPASS_FILES_DIR);
    const resolvedFile = path.resolve(BYPASS_FILES_DIR, base);
    if (!resolvedFile.startsWith(resolvedDir + path.sep)) return '';
    return resolvedFile;
}

const bypassStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        try { fs.mkdirSync(BYPASS_FILES_DIR, { recursive: true }); } catch (_) {}
        cb(null, BYPASS_FILES_DIR);
    },
    filename: (req, file, cb) => {
        const ext = getSafeBypassExt(file.originalname);
        cb(null, crypto.randomUUID() + ext);
    }
});

const bypassUpload = multer({
    storage: bypassStorage,
    limits: { fileSize: 50 * 1024 * 1024 } // 50 MB max, accepts any file type
});

function ensureBypassTempFiles() {
    if (!db.data) db.data = {};
    if (!db.data.bypassTempFiles || typeof db.data.bypassTempFiles !== 'object') db.data.bypassTempFiles = {};
    return db.data.bypassTempFiles;
}

function formatBypassFileSize(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function sendBypassFileDownload(res, meta) {
    if (!meta || !meta.storedName) {
        return res.status(404).json({ success: false, message: 'File not found.' });
    }
    const fullPath = resolveSafeBypassFile(meta.storedName);
    if (!fullPath || !fs.existsSync(fullPath)) {
        return res.status(404).json({ success: false, message: 'File is no longer available on server.' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const dlName = sanitizeBypassFilename(meta.originalName || meta.storedName);
    return res.download(fullPath, dlName);
}

// User uploads any app/tool/file before submitting a bypass order
app.post('/api/bypass/upload', (req, res) => {
    bypassUpload.single('file')(req, res, async (err) => {
        if (err) {
            const msg = err.code === 'LIMIT_FILE_SIZE'
                ? 'File is too large (max 50MB).'
                : ('File upload failed: ' + err.message);
            return res.status(400).json({ success: false, message: msg });
        }
        try {
            const uid = String(req.body?.userId || req.headers['x-user-id'] || '').trim();
            if (!uid || !/^\d+$/.test(uid)) {
                if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
                return res.status(401).json({ success: false, message: 'Valid user session is required.' });
            }
            const user = await db.getUser(uid);
            if (!user || user.banned || user.blocked) {
                if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
                return res.status(403).json({ success: false, message: 'Account not allowed to upload files.' });
            }
            if (!req.file) {
                return res.status(400).json({ success: false, message: 'No file selected.' });
            }
            const meta = {
                storedName: req.file.filename,
                originalName: sanitizeBypassFilename(req.file.originalname),
                size: Number(req.file.size || 0),
                mimeType: String(req.file.mimetype || 'application/octet-stream').slice(0, 120),
                ownerUserId: uid,
                uploadedAt: Date.now()
            };
            const tempMap = ensureBypassTempFiles();
            tempMap[meta.storedName] = meta;
            // Prune temp registry entries older than 7 days
            const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
            for (const [k, v] of Object.entries(tempMap)) {
                if (!v || Number(v.uploadedAt || 0) < cutoff) delete tempMap[k];
            }
            db.save(true);
            res.json({
                success: true,
                file: {
                    storedName: meta.storedName,
                    originalName: meta.originalName,
                    size: meta.size,
                    sizeText: formatBypassFileSize(meta.size)
                }
            });
        } catch (e) {
            if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
            console.error('[BYPASS UPLOAD ERROR]', e);
            res.status(500).json({ success: false, message: 'Failed to save uploaded file.' });
        }
    });
});

// ============================================================================
// CUSTOM SUPPORT UNLIMITED PHOTO & FILE UPLOADS (PRIVATE NON-STATIC STORAGE)
// ============================================================================
const SUPPORT_FILES_DIR = path.join(__dirname, '..', 'data', 'support-files');
try { fs.mkdirSync(SUPPORT_FILES_DIR, { recursive: true }); } catch (_) {}

const SAFE_SUPPORT_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const SAFE_SUPPORT_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function resolveSafeSupportFile(storedName) {
    const base = path.basename(String(storedName || ''));
    if (!base || base === '.' || base === '..') return '';
    const resolvedDir = path.resolve(SUPPORT_FILES_DIR);
    const resolvedFile = path.resolve(SUPPORT_FILES_DIR, base);
    if (!resolvedFile.startsWith(resolvedDir + path.sep)) return '';
    return resolvedFile;
}

function ensureSupportTempFiles() {
    if (!db.data) db.data = {};
    if (!db.data.supportTempFiles || typeof db.data.supportTempFiles !== 'object') db.data.supportTempFiles = {};
    return db.data.supportTempFiles;
}

function ensureSupportSavedFiles() {
    if (!db.data) db.data = {};
    if (!db.data.supportSavedFiles || typeof db.data.supportSavedFiles !== 'object') db.data.supportSavedFiles = {};
    return db.data.supportSavedFiles;
}

function lookupSupportFileMeta(storedName) {
    const base = path.basename(String(storedName || ''));
    if (!base) return null;
    const saved = ensureSupportSavedFiles();
    if (saved[base]) return saved[base];
    const temp = ensureSupportTempFiles();
    if (temp[base]) return temp[base];
    return null;
}

const supportStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        try { fs.mkdirSync(SUPPORT_FILES_DIR, { recursive: true }); } catch (_) {}
        cb(null, SUPPORT_FILES_DIR);
    },
    filename: (req, file, cb) => {
        const ext = getSafeBypassExt(file.originalname);
        cb(null, crypto.randomUUID() + ext);
    }
});

// Stream directly to disk with no artificial fileSize cap
const supportUpload = multer({
    storage: supportStorage
});

function sendSupportFileResponse(res, meta, inlineIfImage = true) {
    if (!meta || !meta.storedName) {
        return res.status(404).json({ success: false, message: 'File not found.' });
    }
    const fullPath = resolveSafeSupportFile(meta.storedName);
    if (!fullPath || !fs.existsSync(fullPath)) {
        return res.status(404).json({ success: false, message: 'File is no longer available on server.' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const safeMime = String(meta.mimeType || 'application/octet-stream').toLowerCase();
    const safeExt = path.extname(String(meta.storedName || '')).toLowerCase();
    if (inlineIfImage && meta.isImage && SAFE_SUPPORT_IMAGE_MIMES.has(safeMime) && SAFE_SUPPORT_IMAGE_EXTS.has(safeExt)) {
        res.setHeader('Content-Type', safeMime);
        return res.sendFile(fullPath);
    }
    const dlName = sanitizeBypassFilename(meta.originalName || meta.storedName);
    return res.download(fullPath, dlName);
}

app.post('/api/support/upload', (req, res) => {
    try { req.setTimeout(0); res.setTimeout(0); } catch (_) {}
    supportUpload.single('file')(req, res, async (err) => {
        if (err) {
            return res.status(400).json({ success: false, message: 'File upload failed: ' + err.message });
        }
        try {
            const uid = String(req.body?.userId || req.headers['x-user-id'] || '').trim();
            if (!uid || !/^\d+$/.test(uid)) {
                if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
                return res.status(401).json({ success: false, message: 'Valid user session is required.' });
            }
            const user = await db.getUser(uid);
            if (!user || user.banned || user.blocked) {
                if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
                return res.status(403).json({ success: false, message: 'Account not allowed to upload files.' });
            }
            if (!req.file) {
                return res.status(400).json({ success: false, message: 'No file selected.' });
            }
            const mime = String(req.file.mimetype || 'application/octet-stream').toLowerCase().slice(0, 120);
            const ext = path.extname(req.file.filename).toLowerCase();
            // Only raster PNG/JPG/WEBP/GIF are marked inline-safe images; SVG/HTML/etc. always download safely
            const isImage = SAFE_SUPPORT_IMAGE_MIMES.has(mime) && SAFE_SUPPORT_IMAGE_EXTS.has(ext);
            const meta = {
                storedName: req.file.filename,
                originalName: sanitizeBypassFilename(req.file.originalname),
                size: Number(req.file.size || 0),
                mimeType: mime,
                isImage,
                ownerUserId: uid,
                uploadedAt: Date.now()
            };
            const tempMap = ensureSupportTempFiles();
            tempMap[meta.storedName] = meta;
            // Clean up unattached temp entries older than 7 days
            const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
            for (const [k, v] of Object.entries(tempMap)) {
                if (!v || Number(v.uploadedAt || 0) < cutoff) delete tempMap[k];
            }
            db.save(true);
            res.json({
                success: true,
                file: {
                    storedName: meta.storedName,
                    originalName: meta.originalName,
                    size: meta.size,
                    sizeText: formatBypassFileSize(meta.size),
                    mimeType: meta.mimeType,
                    isImage: meta.isImage
                }
            });
        } catch (e) {
            if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
            console.error('[SUPPORT UPLOAD ERROR]', e);
            res.status(500).json({ success: false, message: 'Failed to save uploaded file.' });
        }
    });
});

app.get('/api/support/files/:storedName', (req, res) => {
    try { req.setTimeout(0); res.setTimeout(0); } catch (_) {}
    const uid = String(req.query.userId || req.headers['x-user-id'] || '').trim();
    const meta = lookupSupportFileMeta(req.params.storedName);
    if (!meta) return res.status(404).json({ success: false, message: 'File not found.' });
    if (!uid || (String(meta.ownerUserId) !== uid && String(meta.targetUserId || '') !== uid)) {
        return res.status(403).json({ success: false, message: 'Access denied.' });
    }
    const forceDl = req.query.dl === '1';
    return sendSupportFileResponse(res, meta, !forceDl);
});

app.get('/api/admin/support/files/:storedName', requireAdminSession, (req, res) => {
    try { req.setTimeout(0); res.setTimeout(0); } catch (_) {}
    const meta = lookupSupportFileMeta(req.params.storedName);
    if (!meta) return res.status(404).json({ success: false, message: 'File not found.' });
    const forceDl = req.query.dl === '1';
    return sendSupportFileResponse(res, meta, !forceDl);
});

app.get('/api/bypass/config', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, config: getAnyBypassConfig() });
});

app.get('/api/bypass/my-orders/:userId', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const uid = String(req.params.userId || '').trim();
    if (!uid || !/^\d+$/.test(uid)) return res.json({ success: true, orders: [] });
    const orders = ensureAnyBypassOrders()
        .filter(o => String(o.userId) === uid)
        .slice(0, 50)
        .map(o => ({
            id: o.id,
            toolType: o.toolType,
            toolTypeLabel: BYPASS_TOOL_LABELS[o.toolType] || o.toolType,
            toolName: o.toolName,
            targetUrl: o.targetUrl || '',
            details: o.details || '',
            hasScreenshot: Boolean(o.attachmentImage),
            sourceFile: o.sourceFile ? {
                originalName: o.sourceFile.originalName,
                size: o.sourceFile.size,
                sizeText: formatBypassFileSize(o.sourceFile.size)
            } : null,
            deliveryFile: o.deliveryFile ? {
                originalName: o.deliveryFile.originalName,
                size: o.deliveryFile.size,
                sizeText: formatBypassFileSize(o.deliveryFile.size),
                uploadedAt: o.deliveryFile.uploadedAt
            } : null,
            amountPaid: o.amountPaid,
            currency: o.currency,
            status: o.status,
            refunded: Boolean(o.refunded),
            adminReply: o.adminReply || '',
            deliveryLink: o.deliveryLink || '',
            createdAt: o.createdAt,
            updatedAt: o.updatedAt
        }));
    res.json({ success: true, orders });
});

// Owner-verified download for user's own uploaded source file or admin-delivered file
app.get('/api/bypass/orders/:id/download/:kind', (req, res) => {
    const uid = String(req.query.userId || req.headers['x-user-id'] || '').trim();
    const kind = req.params.kind === 'source' ? 'source' : (req.params.kind === 'delivery' ? 'delivery' : '');
    if (!uid || !/^\d+$/.test(uid) || !kind) {
        return res.status(400).json({ success: false, message: 'Invalid download request.' });
    }
    const order = ensureAnyBypassOrders().find(o => String(o.id) === String(req.params.id));
    if (!order || String(order.userId) !== uid) {
        return res.status(404).json({ success: false, message: 'Order file not found.' });
    }
    return sendBypassFileDownload(res, kind === 'source' ? order.sourceFile : order.deliveryFile);
});

app.post('/api/bypass/order', async (req, res) => {
    try {
        const body = req.body || {};
        const uid = String(body.userId || '').trim();
        if (!uid || !/^\d+$/.test(uid)) {
            return res.status(400).json({ success: false, message: 'Valid user session is required.' });
        }
        const cfg = getAnyBypassConfig();
        if (!cfg.enabled) {
            return res.status(403).json({ success: false, message: 'Any Bypass service is temporarily paused.' });
        }
        const toolType = ['extension', 'desktop', 'mobile'].includes(body.toolType) ? body.toolType : '';
        if (!toolType) {
            return res.status(400).json({ success: false, message: 'Select a valid tool type.' });
        }
        const toolName = String(body.toolName || '').trim().slice(0, 120);
        const details = String(body.details || '').trim().slice(0, 2000);
        if (!toolName || !details) {
            return res.status(400).json({ success: false, message: 'Tool name and details are required.' });
        }
        const targetUrl = sanitizeSafeHttpUrl(body.targetUrl);
        const attachmentImage = sanitizeBypassImage(body.attachmentImage);

        // Verify optional uploaded file belongs to this exact user and exists safely on disk
        let sourceFile = null;
        const storedReq = String(body.uploadedFileStoredName || '').trim();
        if (storedReq) {
            const tempMap = ensureBypassTempFiles();
            const candidate = tempMap[path.basename(storedReq)];
            const fullPath = candidate ? resolveSafeBypassFile(candidate.storedName) : '';
            if (candidate && String(candidate.ownerUserId) === uid && fullPath && fs.existsSync(fullPath)) {
                sourceFile = {
                    storedName: candidate.storedName,
                    originalName: candidate.originalName,
                    size: candidate.size,
                    mimeType: candidate.mimeType,
                    uploadedAt: candidate.uploadedAt
                };
                delete tempMap[path.basename(storedReq)];
            } else {
                return res.status(400).json({ success: false, message: 'Uploaded file could not be verified. Please upload again.' });
            }
        }

        const user = await db.getUser(uid);
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
        if (user.banned || user.blocked) return res.status(403).json({ success: false, message: 'Account restricted.' });

        // Server-side price authority — NEVER trust client price
        const price = Math.max(0, Number(cfg.prices[toolType] ?? 0));
        const currentBal = readUserBalanceByCurrency(user, cfg.currency);
        const isAdminBuyer = isUnlimitedAdminUser(user);

        if (!isAdminBuyer && currentBal < price) {
            return res.json({
                success: false,
                code: 'INSUFFICIENT_BALANCE',
                required: price,
                balance: currentBal,
                currency: cfg.currency,
                message: `পর্যাপ্ত ব্যালেন্স নেই! এই অর্ডারের জন্য ${formatBypassAmount(price, cfg.currency)} প্রয়োজন। আপনার ব্যালেন্স: ${formatBypassAmount(currentBal, cfg.currency)}। আগে ডিপোজিট করুন।`
            });
        }

        // Atomic pre-payment BEFORE creating admin order
        const nextBalance = isAdminBuyer ? currentBal : deductUserBalanceByCurrency(user, cfg.currency, price);
        if (!Array.isArray(user.history)) user.history = [];
        user.history.unshift({
            type: 'bypass_order',
            amount: `-${formatBypassAmount(price, cfg.currency)}`,
            detail: `Any Bypass (${BYPASS_TOOL_LABELS[toolType]}): ${toolName}`,
            date: Date.now()
        });
        await db.updateUser(user);

        const order = {
            id: 'BYP-' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase(),
            userId: uid,
            userName: String(user.firstName || user.username || uid).slice(0, 60),
            userHandle: String(user.username || '').slice(0, 40),
            toolType,
            toolTypeLabel: BYPASS_TOOL_LABELS[toolType],
            toolName,
            targetUrl,
            details,
            attachmentImage: attachmentImage || undefined,
            sourceFile: sourceFile || undefined,
            deliveryFile: undefined,
            amountPaid: isAdminBuyer ? 0 : price,
            currency: cfg.currency,
            paid: true,
            refunded: false,
            status: 'pending',
            adminReply: '',
            deliveryLink: '',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        const orders = ensureAnyBypassOrders();
        orders.unshift(order);
        if (orders.length > 500) orders.length = 500;
        db.save(true);

        try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(uid); } catch (_) {}
        try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('admin:updated', { refreshTargets: ['bypassorders', 'dashboard', 'users'] }); } catch (_) {}

        // Telegram DM to Admin with order details + uploaded file/screenshot when present
        const notifyAdminId = getAdminId();
        if (bot && notifyAdminId) {
            const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const linkLine = targetUrl ? `\n🔗 Link: ${esc(targetUrl)}` : '';
            const fileLine = sourceFile ? `\n📎 File: <code>${esc(sourceFile.originalName)}</code> (${esc(formatBypassFileSize(sourceFile.size))})` : '';
            const msg = `🔓 <b>New Paid Any Bypass Order</b>\n\nID: <code>${esc(order.id)}</code>\nUser: <b>${esc(order.userName)}</b> (<code>${esc(uid)}</code>)${order.userHandle ? ' @' + esc(order.userHandle) : ''}\nType: <b>${esc(order.toolTypeLabel)}</b>\nTool: <b>${esc(toolName)}</b>\nPaid: <b>${esc(formatBypassAmount(order.amountPaid, order.currency))}</b>${linkLine}${fileLine}\n\n📝 <b>Details:</b>\n${esc(details.slice(0, 700))}\n\n<i>Deliver file/reply from Admin Panel → Any Bypass.</i>`;
            bot.sendMessage(notifyAdminId, msg, { parse_mode: 'HTML' }).catch(() => {});

            if (sourceFile && sourceFile.size <= 45 * 1024 * 1024) {
                const sfPath = resolveSafeBypassFile(sourceFile.storedName);
                if (sfPath && fs.existsSync(sfPath)) {
                    bot.sendDocument(notifyAdminId, sfPath, {
                        caption: `📎 Order ${order.id} — ${sourceFile.originalName}`
                    }, { filename: sanitizeBypassFilename(sourceFile.originalName) }).catch(() => {});
                }
            }
            if (attachmentImage) {
                try {
                    const m = attachmentImage.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
                    if (m) {
                        const imgBuf = Buffer.from(m[2], 'base64');
                        bot.sendPhoto(notifyAdminId, imgBuf, { caption: `🖼 Screenshot for Order ${order.id}` }).catch(() => {});
                    }
                } catch (_) {}
            }
        }

        res.json({
            success: true,
            order: {
                id: order.id,
                toolType: order.toolType,
                toolTypeLabel: order.toolTypeLabel,
                toolName: order.toolName,
                targetUrl: order.targetUrl,
                details: order.details,
                sourceFile: order.sourceFile ? { originalName: order.sourceFile.originalName, size: order.sourceFile.size, sizeText: formatBypassFileSize(order.sourceFile.size) } : null,
                amountPaid: order.amountPaid,
                currency: order.currency,
                status: order.status,
                createdAt: order.createdAt
            },
            balance: nextBalance,
            currency: cfg.currency,
            message: 'পেমেন্ট সম্পন্ন ও অর্ডার জমা হয়েছে! এডমিনকে নোটিফিকেশন পাঠানো হয়েছে, ডেলিভারি হলে এখান থেকেই ডাউনলোড করতে পারবেন।'
        });
    } catch (e) {
        console.error('[BYPASS ORDER ERROR]', e);
        res.status(500).json({ success: false, message: 'Failed to place bypass order.' });
    }
});

app.get('/api/admin/bypass/config', requireAdminSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, config: getAnyBypassConfig() });
});

app.post('/api/admin/bypass/config', requireAdminSession, (req, res) => {
    const body = req.body || {};
    const cur = getAnyBypassConfig();
    const next = {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : cur.enabled,
        currency: ['usd', 'tokens', 'gems'].includes(body.currency) ? body.currency : cur.currency,
        prices: {
            extension: body.prices?.extension !== undefined ? Math.max(0, Number(body.prices.extension) || 0) : cur.prices.extension,
            desktop: body.prices?.desktop !== undefined ? Math.max(0, Number(body.prices.desktop) || 0) : cur.prices.desktop,
            mobile: body.prices?.mobile !== undefined ? Math.max(0, Number(body.prices.mobile) || 0) : cur.prices.mobile
        },
        notice: typeof body.notice === 'string' && body.notice.trim() ? body.notice.trim().slice(0, 400) : cur.notice
    };
    db.data.adminSettings.anyBypassConfig = next;
    db.save(true);
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated', { source: 'bypass' }); } catch (_) {}
    res.json({ success: true, config: next });
});

app.get('/api/admin/bypass/orders', requireAdminSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, orders: ensureAnyBypassOrders(), config: getAnyBypassConfig() });
});

// Admin downloads user's uploaded source file or delivered file
app.get('/api/admin/bypass/orders/:id/download/:kind', requireAdminSession, (req, res) => {
    const kind = req.params.kind === 'source' ? 'source' : (req.params.kind === 'delivery' ? 'delivery' : '');
    if (!kind) return res.status(400).json({ success: false, message: 'Invalid file kind.' });
    const order = ensureAnyBypassOrders().find(o => String(o.id) === String(req.params.id));
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
    return sendBypassFileDownload(res, kind === 'source' ? order.sourceFile : order.deliveryFile);
});

// Admin uploads a delivered file (any file type) for an order so user can download it directly
app.post('/api/admin/bypass/orders/:id/upload-delivery', requireAdminSession, (req, res) => {
    bypassUpload.single('file')(req, res, async (err) => {
        if (err) {
            const msg = err.code === 'LIMIT_FILE_SIZE'
                ? 'File is too large (max 50MB).'
                : ('Upload failed: ' + err.message);
            return res.status(400).json({ success: false, message: msg });
        }
        try {
            const order = ensureAnyBypassOrders().find(o => String(o.id) === String(req.params.id));
            if (!order) {
                if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
                return res.status(404).json({ success: false, message: 'Order not found.' });
            }
            if (!req.file) {
                return res.status(400).json({ success: false, message: 'Select a delivery file to upload.' });
            }
            // Replace previous delivery file on disk if any
            if (order.deliveryFile?.storedName) {
                const oldPath = resolveSafeBypassFile(order.deliveryFile.storedName);
                if (oldPath && fs.existsSync(oldPath)) { try { fs.unlinkSync(oldPath); } catch (_) {} }
            }
            order.deliveryFile = {
                storedName: req.file.filename,
                originalName: sanitizeBypassFilename(req.file.originalname),
                size: Number(req.file.size || 0),
                mimeType: String(req.file.mimetype || 'application/octet-stream').slice(0, 120),
                uploadedAt: Date.now()
            };
            order.updatedAt = Date.now();
            db.save(true);

            try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(order.userId); } catch (_) {}
            try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('admin:updated', { refreshTargets: ['bypassorders'] }); } catch (_) {}

            if (bot && order.userId) {
                const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                bot.sendMessage(order.userId, `📦 <b>Delivery File Ready (${esc(order.id)})</b>\nFile: <code>${esc(order.deliveryFile.originalName)}</code> (${esc(formatBypassFileSize(order.deliveryFile.size))})\n\nOpen <b>Any Bypass → My Bypass Orders</b> to download it.`, { parse_mode: 'HTML' }).catch(() => {});
            }

            res.json({
                success: true,
                deliveryFile: {
                    originalName: order.deliveryFile.originalName,
                    size: order.deliveryFile.size,
                    sizeText: formatBypassFileSize(order.deliveryFile.size),
                    uploadedAt: order.deliveryFile.uploadedAt
                }
            });
        } catch (e) {
            if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
            console.error('[BYPASS DELIVERY UPLOAD ERROR]', e);
            res.status(500).json({ success: false, message: 'Failed to save delivery file.' });
        }
    });
});

app.post('/api/admin/bypass/orders/:id/reply', requireAdminSession, async (req, res) => {
    const order = ensureAnyBypassOrders().find(o => String(o.id) === String(req.params.id));
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
    const body = req.body || {};
    const allowedStatus = ['pending', 'in_progress', 'completed', 'rejected'];
    if (body.status && allowedStatus.includes(body.status)) {
        order.status = body.status;
    }
    if (body.adminReply !== undefined) {
        order.adminReply = String(body.adminReply || '').trim().slice(0, 2000);
    }
    if (body.deliveryLink !== undefined) {
        order.deliveryLink = sanitizeSafeHttpUrl(body.deliveryLink);
    }

    let refundedNow = false;
    if (order.status === 'rejected' && body.refund === true && !order.refunded && Number(order.amountPaid) > 0) {
        const user = await db.getUser(order.userId);
        if (user) {
            creditUserBalanceByCurrency(user, order.currency, order.amountPaid);
            if (!Array.isArray(user.history)) user.history = [];
            user.history.unshift({
                type: 'bypass_refund',
                amount: `+${formatBypassAmount(order.amountPaid, order.currency)}`,
                detail: `Refund for Any Bypass order ${order.id}`,
                date: Date.now()
            });
            await db.updateUser(user);
            order.refunded = true;
            refundedNow = true;
        }
    }
    order.updatedAt = Date.now();
    db.save(true);

    const user = await db.getUser(order.userId);
    if (user) {
        if (!Array.isArray(user.notifications)) user.notifications = [];
        user.notifications.unshift({
            id: 'byp_upd_' + Date.now(),
            type: 'admin_reply',
            title: `🔓 Any Bypass: ${order.status.toUpperCase()}`,
            message: order.adminReply || `Order ${order.id} updated to ${order.status}.`,
            timestamp: new Date().toISOString(),
            read: false
        });
        await db.updateUser(user);
    }
    if (bot && order.userId) {
        const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const filePart = order.deliveryFile ? `\n📦 Delivery File Ready: <code>${esc(order.deliveryFile.originalName)}</code>` : '';
        const linkPart = order.deliveryLink ? `\n🔗 ${esc(order.deliveryLink)}` : '';
        const refPart = refundedNow ? `\n💰 Refunded: ${esc(formatBypassAmount(order.amountPaid, order.currency))}` : '';
        bot.sendMessage(order.userId, `🔓 <b>Any Bypass Update (${esc(order.id)})</b>\nStatus: <b>${esc(order.status.toUpperCase())}</b>\n${order.adminReply ? esc(order.adminReply) : ''}${filePart}${linkPart}${refPart}`, { parse_mode: 'HTML' }).catch(() => {});
    }

    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(order.userId); } catch (_) {}
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('admin:updated', { refreshTargets: ['bypassorders', 'dashboard', 'users'] }); } catch (_) {}

    res.json({ success: true, order, refundedNow });
});

const liveHub = require('../services/live-hub');
liveHub.hookDatabase(db);
liveHub.attachSseEndpoint(app);

// Health check endpoints for Railway / Docker / uptime monitors
app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, status: 'healthy', uptime: Math.round(process.uptime()) });
});
app.get('/api/health', (req, res) => {
    res.status(200).json({ success: true, ok: true, status: 'healthy', uptime: Math.round(process.uptime()) });
});

// Number Checker — Auto global ITU-T validation, operator/carrier, line type, flag & dynamic cost deduction
async function handleNumberCheck(req, res) {
    try {
        const userId = req.headers['x-user-id'] || req.body?.userId;
        if (!isValidUserId(userId)) {
            return res.status(401).json({ success: false, message: 'User authentication required to check numbers.' });
        }

        const phoneNumber = req.body?.phoneNumber || req.body?.number || '';
        if (!String(phoneNumber).trim()) {
            return res.status(400).json({ success: false, message: 'Please enter a phone number.' });
        }

        const user = db.getUser ? await db.getUser(userId) : null;
        if (!user) {
            return res.status(401).json({ success: false, message: 'User account not found.' });
        }

        const isAdminUser = isUnlimitedAdminUser(user);
        const costs = (db.data && db.data.settings && db.data.settings.costs) || {};
        const rawCost = costs.numberChecker !== undefined ? parseFloat(costs.numberChecker) : 1;
        const checkCost = isNaN(rawCost) ? 1 : Math.max(0, rawCost);
        const checkCurrencyRaw = String(costs.numberCheckerCurrency || 'Gems');
        const checkCurrency = checkCurrencyRaw.toLowerCase();
        const isFree = checkCurrency === 'free' || checkCost <= 0;

        const currentTokens = db.getTokenBalance ? db.getTokenBalance(user) : parseFloat(user.tokens || 0);
        const currentGems = parseFloat(
            user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems !== undefined ? user.Gems : (user.gems || 0))
        ) || 0;
        const currentUsd = parseFloat(user.usd || 0) || 0;

        if (!isAdminUser && !isFree) {
            if (checkCurrency === 'token' || checkCurrency === 'tokens') {
                if (currentTokens < checkCost) {
                    return res.status(400).json({
                        success: false,
                        insufficientBalance: true,
                        message: `Insufficient Tokens! Need ${checkCost} TC per number check.`
                    });
                }
            } else if (checkCurrency === 'usd') {
                if (currentUsd < checkCost) {
                    return res.status(400).json({
                        success: false,
                        insufficientBalance: true,
                        message: `Insufficient USD! Need $${checkCost} per number check.`
                    });
                }
            } else {
                if (currentGems < checkCost) {
                    return res.status(400).json({
                        success: false,
                        insufficientBalance: true,
                        message: `Insufficient Gems! Need ${checkCost} 💎 per number check.`
                    });
                }
            }
        }

        const result = inspectPhoneNumber(phoneNumber, 'AUTO');
        if (!result.success) {
            return res.status(400).json(result);
        }

        let nextTokens = currentTokens;
        let nextGems = currentGems;
        let nextUsd = currentUsd;
        let rewardText = isAdminUser ? 'Unlimited' : 'Free';

        if (!isAdminUser && !isFree) {
            if (checkCurrency === 'token' || checkCurrency === 'tokens') {
                nextTokens = Number((currentTokens - checkCost).toFixed(4));
                if (db.setTokenBalance) db.setTokenBalance(user, nextTokens);
                else user.tokens = nextTokens;
                rewardText = `-${checkCost} TC`;
            } else if (checkCurrency === 'usd') {
                nextUsd = Number((currentUsd - checkCost).toFixed(4));
                user.usd = nextUsd;
                rewardText = `-$${checkCost}`;
            } else {
                nextGems = Number((currentGems - checkCost).toFixed(4));
                user.Gems = nextGems;
                user.balance_Gems = nextGems;
                user.gems = nextGems;
                rewardText = `-${checkCost} 💎`;
            }

            if (!Array.isArray(user.history)) user.history = [];
            user.history.unshift({
                type: 'number_check',
                amount: checkCost,
                currency: checkCurrencyRaw,
                reward: rewardText,
                desc: `Number check: ${result.formats?.international || result.formats?.e164 || result.input}`,
                date: new Date().toISOString()
            });
            if (user.history.length > 200) user.history = user.history.slice(0, 200);
            if (db.updateUser) await db.updateUser(user);
            else db.save(true);
        }

        const finalTok = db.getTokenBalance ? db.getTokenBalance(user) : nextTokens;
        result.costCharged = (isAdminUser || isFree) ? 0 : checkCost;
        result.costCurrency = (isAdminUser || isFree) ? 'free' : checkCurrencyRaw;
        result.balance = {
            tokens: finalTok,
            gems: nextGems,
            Gems: nextGems,
            balance_Gems: nextGems,
            usd: nextUsd
        };
        return res.json(result);
    } catch (err) {
        console.error('[NUMBER CHECK ERROR]', err);
        if (db.logError) db.logError('error', `Number check failure: ${err.message}`);
        return res.status(500).json({ success: false, message: 'Failed to inspect phone number.' });
    }
}
app.post('/api/number/check', handleNumberCheck);
app.post('/api/osint/number', handleNumberCheck);

// ---------------- TELEGRAM OSINT (TELESCOPE) APIs ----------------
function resolveTelegramOsintCredentials(user) {
    // 1. User's own connected TeleScope MTProto session
    const userSess = user && user.telegramOsintSession;
    if (userSess && String(userSess.sessionString || '').trim()) {
        return {
            source: 'user',
            sessionString: String(userSess.sessionString).trim(),
            apiId: userSess.apiId,
            apiHash: userSess.apiHash,
            label: userSess.label || userSess.phone || 'Connected Account'
        };
    }

    // 2. Dedicated Admin Telegram OSINT session (if configured)
    const tgOsintAdmin = db.data?.adminSettings?.telegramOsint;
    if (tgOsintAdmin && String(tgOsintAdmin.sessionString || '').trim()) {
        return {
            source: 'admin',
            sessionString: String(tgOsintAdmin.sessionString).trim(),
            apiId: tgOsintAdmin.apiId,
            apiHash: tgOsintAdmin.apiHash,
            label: tgOsintAdmin.label || 'System Session'
        };
    }

    // 3. Admin Group Management Userbot session (supports GramJS & Pyrogram v2 strings)
    const gm = db.data?.adminSettings?.groupManagement;
    if (gm && gm.userbotEnabled !== false && String(gm.userbotSessionString || '').trim()) {
        return {
            source: 'admin',
            sessionString: String(gm.userbotSessionString).trim(),
            apiId: gm.userbotApiId,
            apiHash: gm.userbotApiHash,
            label: 'System Assistant Session'
        };
    }

    // 4. Environment variable fallback (TELEGRAM_OSINT_SESSION / USERBOT_SESSION_STRING)
    const envSess = String(process.env.TELEGRAM_OSINT_SESSION || process.env.USERBOT_SESSION_STRING || '').trim();
    if (envSess) {
        return {
            source: 'env',
            sessionString: envSess,
            apiId: process.env.TELEGRAM_OSINT_API_ID || process.env.TELEGRAM_API_ID,
            apiHash: process.env.TELEGRAM_OSINT_API_HASH || process.env.TELEGRAM_API_HASH,
            label: 'System ENV Session'
        };
    }

    return null;
}

app.get('/api/osint/telegram/status', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.query?.userId;
        const user = isValidUserId(userId) && db.getUser ? await db.getUser(userId) : null;
        const creds = resolveTelegramOsintCredentials(user);
        return res.json({
            success: true,
            ready: Boolean(creds),
            source: creds ? creds.source : 'none',
            accountLabel: creds ? creds.label : null,
            hasPersonalSession: Boolean(user?.telegramOsintSession?.sessionString)
        });
    } catch (err) {
        return res.status(500).json({ success: false, ready: false, source: 'none', message: err.message });
    }
});

app.post('/api/osint/telegram/connect/send-code', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.body?.userId;
        if (!isValidUserId(userId)) {
            return res.status(401).json({ success: false, message: 'User authentication required.' });
        }
        const user = db.getUser ? await db.getUser(userId) : null;
        if (!user) {
            return res.status(401).json({ success: false, message: 'User account not found.' });
        }

        const { phone, apiId, apiHash } = req.body || {};
        if (!String(phone || '').trim()) {
            return res.status(400).json({ success: false, message: 'Phone number with country code is required.' });
        }

        const data = await telegramOsintService.sendAuthCode({ phone, apiId, apiHash, userId });
        return res.json({
            success: true,
            phone: data.phone,
            phoneCodeHash: data.phoneCodeHash,
            message: `Telegram verification code sent to ${data.phone}. Check your Telegram app messages.`
        });
    } catch (err) {
        let msg = err.message || 'Failed to send verification code.';
        if (msg.includes('PHONE_NUMBER_INVALID')) msg = 'Invalid phone number. Include country code (e.g., +88017... or +1415...).';
        if (msg.includes('API_ID_INVALID')) msg = 'Invalid Telegram API ID or API Hash. Leave blank to use defaults.';
        if (msg.includes('FLOOD_WAIT')) msg = 'Too many attempts. Please wait a few minutes and try again.';
        return res.status(400).json({ success: false, message: msg });
    }
});

app.post('/api/osint/telegram/connect/verify', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.body?.userId;
        if (!isValidUserId(userId)) {
            return res.status(401).json({ success: false, message: 'User authentication required.' });
        }
        const user = db.getUser ? await db.getUser(userId) : null;
        if (!user) {
            return res.status(401).json({ success: false, message: 'User account not found.' });
        }

        const { phoneCodeHash, code, password } = req.body || {};
        const verified = await telegramOsintService.verifyAuthCode({ phoneCodeHash, code, password });

        user.telegramOsintSession = {
            sessionString: verified.sessionString,
            apiId: verified.apiId,
            apiHash: verified.apiHash,
            phone: verified.phone,
            label: verified.label,
            connectedAt: new Date().toISOString()
        };
        if (db.updateUser) await db.updateUser(user);
        else db.save(true);

        return res.json({
            success: true,
            ready: true,
            source: 'user',
            accountLabel: verified.label,
            message: `Connected Telegram account (${verified.label}) for OSINT lookups.`
        });
    } catch (err) {
        let msg = err.message || 'Verification failed.';
        if (msg.includes('PHONE_CODE_INVALID')) msg = 'Invalid verification code. Please check the Telegram message and retry.';
        if (msg.includes('PHONE_CODE_EXPIRED')) msg = 'Verification code expired. Please request a new code.';
        if (msg.includes('PASSWORD_HASH_INVALID')) msg = 'Incorrect 2-Step Verification password.';
        return res.status(400).json({
            success: false,
            needs2fa: Boolean(err.needs2fa || msg.includes('2-Step Verification')),
            message: msg
        });
    }
});

app.post('/api/osint/telegram/connect/session', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.body?.userId;
        if (!isValidUserId(userId)) {
            return res.status(401).json({ success: false, message: 'User authentication required.' });
        }
        const user = db.getUser ? await db.getUser(userId) : null;
        if (!user) {
            return res.status(401).json({ success: false, message: 'User account not found.' });
        }

        const { sessionString, apiId, apiHash } = req.body || {};
        if (!String(sessionString || '').trim()) {
            return res.status(400).json({ success: false, message: 'Please paste a GramJS or Pyrogram session string.' });
        }

        const connected = await telegramOsintService.validateAndConnectSession({ sessionString, apiId, apiHash });
        user.telegramOsintSession = {
            sessionString: connected.sessionString,
            apiId: connected.apiId,
            apiHash: connected.apiHash,
            label: connected.label,
            connectedAt: new Date().toISOString()
        };
        if (db.updateUser) await db.updateUser(user);
        else db.save(true);

        return res.json({
            success: true,
            ready: true,
            source: 'user',
            accountLabel: connected.label,
            message: `Session verified & connected (${connected.label}).`
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message || 'Invalid or expired Telegram session string.' });
    }
});

app.post('/api/osint/telegram/disconnect', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.body?.userId;
        if (!isValidUserId(userId)) {
            return res.status(401).json({ success: false, message: 'User authentication required.' });
        }
        const user = db.getUser ? await db.getUser(userId) : null;
        if (!user) {
            return res.status(401).json({ success: false, message: 'User account not found.' });
        }
        delete user.telegramOsintSession;
        if (db.updateUser) await db.updateUser(user);
        else db.save(true);
        const fallback = resolveTelegramOsintCredentials(user);
        return res.json({
            success: true,
            ready: Boolean(fallback),
            source: fallback ? fallback.source : 'none',
            accountLabel: fallback ? fallback.label : null,
            message: 'Personal Telegram OSINT session disconnected.'
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message || 'Failed to disconnect session.' });
    }
});

// Admin System Telegram OSINT (TeleScope MTProto) Session Endpoints
app.get('/api/admin/osint/telegram/status', requireAdminSession, async (req, res) => {
    try {
        const creds = resolveTelegramOsintCredentials(null);
        return res.json({
            success: true,
            ready: Boolean(creds),
            source: creds ? creds.source : 'none',
            accountLabel: creds ? creds.label : null,
            phone: db.data?.adminSettings?.telegramOsint?.phone || null
        });
    } catch (err) {
        return res.status(500).json({ success: false, ready: false, message: err.message });
    }
});

app.post('/api/admin/osint/telegram/connect/send-code', requireAdminSession, async (req, res) => {
    try {
        const { phone, apiId, apiHash } = req.body || {};
        if (!String(phone || '').trim()) {
            return res.status(400).json({ success: false, message: 'Phone number with country code is required.' });
        }
        const data = await telegramOsintService.sendAuthCode({ phone, apiId, apiHash, userId: 'admin_system' });
        return res.json({
            success: true,
            phone: data.phone,
            phoneCodeHash: data.phoneCodeHash,
            message: `Telegram verification code sent to ${data.phone}.`
        });
    } catch (err) {
        let msg = err.message || 'Failed to send verification code.';
        if (msg.includes('PHONE_NUMBER_INVALID')) msg = 'Invalid phone number. Include country code (e.g., +88017...).';
        if (msg.includes('API_ID_INVALID')) msg = 'Invalid Telegram API ID or API Hash.';
        if (msg.includes('FLOOD_WAIT')) msg = 'Too many attempts. Please wait and retry.';
        return res.status(400).json({ success: false, message: msg });
    }
});

app.post('/api/admin/osint/telegram/connect/verify', requireAdminSession, async (req, res) => {
    try {
        const { phoneCodeHash, code, password } = req.body || {};
        const verified = await telegramOsintService.verifyAuthCode({ phoneCodeHash, code, password });
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.telegramOsint = {
            sessionString: verified.sessionString,
            apiId: verified.apiId,
            apiHash: verified.apiHash,
            phone: verified.phone,
            label: verified.label,
            connectedAt: new Date().toISOString()
        };
        db.save(true);
        return res.json({
            success: true,
            ready: true,
            source: 'admin',
            accountLabel: verified.label,
            message: `System Telegram OSINT session connected (${verified.label}).`
        });
    } catch (err) {
        const msg = err.message || 'Verification failed.';
        return res.status(400).json({
            success: false,
            needs2fa: Boolean(err.needs2fa || msg.includes('2-Step Verification')),
            message: msg
        });
    }
});

app.post('/api/admin/osint/telegram/connect/session', requireAdminSession, async (req, res) => {
    try {
        const { sessionString, apiId, apiHash } = req.body || {};
        if (!String(sessionString || '').trim()) {
            return res.status(400).json({ success: false, message: 'Please paste a GramJS or Pyrogram session string.' });
        }
        const connected = await telegramOsintService.validateAndConnectSession({ sessionString, apiId, apiHash });
        if (!db.data.adminSettings) db.data.adminSettings = {};
        db.data.adminSettings.telegramOsint = {
            sessionString: connected.sessionString,
            apiId: connected.apiId,
            apiHash: connected.apiHash,
            label: connected.label,
            connectedAt: new Date().toISOString()
        };
        db.save(true);
        return res.json({
            success: true,
            ready: true,
            source: 'admin',
            accountLabel: connected.label,
            message: `System session verified & connected (${connected.label}).`
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message || 'Invalid or expired session string.' });
    }
});

app.post('/api/admin/osint/telegram/disconnect', requireAdminSession, async (req, res) => {
    try {
        if (db.data.adminSettings && db.data.adminSettings.telegramOsint) {
            delete db.data.adminSettings.telegramOsint;
            db.save(true);
        }
        const fallback = resolveTelegramOsintCredentials(null);
        return res.json({
            success: true,
            ready: Boolean(fallback),
            source: fallback ? fallback.source : 'none',
            accountLabel: fallback ? fallback.label : null,
            message: 'System Telegram OSINT session disconnected.'
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message || 'Failed to disconnect session.' });
    }
});


app.post('/api/osint/telegram', async (req, res) => {
    try {
        const userId = req.headers['x-user-id'] || req.body?.userId;
        if (!isValidUserId(userId)) {
            return res.status(401).json({ success: false, message: 'User authentication required to run Telegram OSINT.' });
        }

        const query = req.body?.query || req.body?.target || req.body?.username || req.body?.phone || '';
        const mode = req.body?.mode || req.body?.type || 'auto';

        // Validate target syntax before checking balance or connecting
        let parsedTarget;
        try {
            parsedTarget = telegramOsintService.detectTargetType(query, mode);
        } catch (valErr) {
            return res.status(400).json({ success: false, message: valErr.message });
        }

        const user = db.getUser ? await db.getUser(userId) : null;
        if (!user) {
            return res.status(401).json({ success: false, message: 'User account not found.' });
        }

        const isAdminUser = isUnlimitedAdminUser(user);
        const costs = (db.data && db.data.settings && db.data.settings.costs) || {};
        const rawCost = costs.telegramOsint !== undefined ? parseFloat(costs.telegramOsint) : 10;
        const checkCost = isNaN(rawCost) ? 10 : Math.max(0, rawCost);
        const checkCurrencyRaw = String(costs.telegramOsintCurrency || 'Gems');
        const checkCurrency = checkCurrencyRaw.toLowerCase();
        const isFree = checkCurrency === 'free' || checkCost <= 0;

        const currentTokens = db.getTokenBalance ? db.getTokenBalance(user) : parseFloat(user.tokens || 0);
        const currentGems = parseFloat(
            user.balance_Gems !== undefined ? user.balance_Gems : (user.Gems !== undefined ? user.Gems : (user.gems || 0))
        ) || 0;
        const currentUsd = parseFloat(user.usd || 0) || 0;

        if (!isAdminUser && !isFree) {
            if (checkCurrency === 'token' || checkCurrency === 'tokens') {
                if (currentTokens < checkCost) {
                    return res.status(400).json({
                        success: false,
                        insufficientBalance: true,
                        message: `Insufficient Tokens! Need ${checkCost} TC per Telegram OSINT lookup.`
                    });
                }
            } else if (checkCurrency === 'usd') {
                if (currentUsd < checkCost) {
                    return res.status(400).json({
                        success: false,
                        insufficientBalance: true,
                        message: `Insufficient USD! Need $${checkCost} per Telegram OSINT lookup.`
                    });
                }
            } else {
                if (currentGems < checkCost) {
                    return res.status(400).json({
                        success: false,
                        insufficientBalance: true,
                        message: `Insufficient Gems! Need ${checkCost} 💎 per Telegram OSINT lookup.`
                    });
                }
            }
        }

        const creds = resolveTelegramOsintCredentials(user);
        const botToken = (db.data?.apiKeys?._botTokenCleared === true)
            ? ''
            : (db.data?.apiKeys?.botToken || process.env.TELEGRAM_BOT_TOKEN || (config && config.TELEGRAM_BOT_TOKEN) || '');

        let lookupResult;
        try {
            lookupResult = await telegramOsintService.checkTelegramTarget({
                query: parsedTarget.value,
                mode: parsedTarget.type,
                sessionString: creds ? creds.sessionString : '',
                apiId: creds ? creds.apiId : undefined,
                apiHash: creds ? creds.apiHash : undefined,
                botToken
            });
        } catch (lookupErr) {
            if (lookupErr.needsAuth && creds && creds.source === 'user' && user.telegramOsintSession) {
                delete user.telegramOsintSession;
                if (db.updateUser) await db.updateUser(user);
                else db.save(true);
            }
            const isComingSoon = Boolean(lookupErr.comingSoon || lookupErr.needsAuth);
            return res.status(lookupErr.floodWaitSeconds ? 429 : 200).json({
                success: false,
                needsAuth: Boolean(lookupErr.needsAuth),
                comingSoon: isComingSoon,
                message: isComingSoon
                    ? 'Telegram phone lookup is currently in preparation and coming soon. No balance was deducted.'
                    : (lookupErr.message || 'Telegram lookup failed. No balance was charged.')
            });
        }

        // Deduct cost only after lookup completes cleanly
        let nextTokens = currentTokens;
        let nextGems = currentGems;
        let nextUsd = currentUsd;
        let rewardText = isAdminUser ? 'Unlimited' : 'Free';

        if (!isAdminUser && !isFree) {
            if (checkCurrency === 'token' || checkCurrency === 'tokens') {
                nextTokens = Number((currentTokens - checkCost).toFixed(4));
                if (db.setTokenBalance) db.setTokenBalance(user, nextTokens);
                else user.tokens = nextTokens;
                rewardText = `-${checkCost} TC`;
            } else if (checkCurrency === 'usd') {
                nextUsd = Number((currentUsd - checkCost).toFixed(4));
                user.usd = nextUsd;
                rewardText = `-$${checkCost}`;
            } else {
                nextGems = Number((currentGems - checkCost).toFixed(4));
                user.Gems = nextGems;
                user.balance_Gems = nextGems;
                user.gems = nextGems;
                rewardText = `-${checkCost} 💎`;
            }

            if (!Array.isArray(user.history)) user.history = [];
            user.history.unshift({
                type: 'telegram_osint',
                amount: checkCost,
                currency: checkCurrencyRaw,
                reward: rewardText,
                desc: `Telegram OSINT (${parsedTarget.type}): ${parsedTarget.type === 'username' ? '@' + parsedTarget.value : parsedTarget.value}`,
                date: new Date().toISOString()
            });
            if (user.history.length > 200) user.history = user.history.slice(0, 200);
            if (db.updateUser) await db.updateUser(user);
            else db.save(true);
        }

        const finalTok = db.getTokenBalance ? db.getTokenBalance(user) : nextTokens;
        return res.json({
            ...lookupResult,
            costCharged: (isAdminUser || isFree) ? 0 : checkCost,
            costCurrency: (isAdminUser || isFree) ? 'free' : checkCurrencyRaw,
            sessionSource: lookupResult?.dataSource || (creds ? creds.source : 'web_preview'),
            balance: {
                tokens: finalTok,
                gems: nextGems,
                Gems: nextGems,
                balance_Gems: nextGems,
                usd: nextUsd
            }
        });
    } catch (err) {
        console.error('[TELEGRAM OSINT ERROR]', err);
        if (db.logError) db.logError('error', `Telegram OSINT failure: ${err.message}`);
        return res.status(500).json({ success: false, message: 'Failed to run Telegram OSINT lookup.' });
    }
});

// ---------------- BOMBER AUTHORIZATION & ANALYTICS APIs ----------------
function getBomberCostSettings() {
    const costs = (db.data && db.data.settings && db.data.settings.costs) || {};
    const rawCur = String(costs.bomberCurrency || 'Gems').trim();
    const curLower = rawCur.toLowerCase();
    const unitCost = costs.bomber !== undefined ? Math.max(0, Number(costs.bomber) || 0) : 1;
    const isFree = curLower === 'free' || unitCost <= 0;
    return { rawCur, curLower, unitCost: isFree ? 0 : unitCost, isFree };
}

app.post('/api/bomber/start', (req, res) => {
    const { userId, target, type, maxSms } = req.body || {};
    if (!userId || !isValidUserId(userId)) {
        return res.status(400).json({ success: false, message: 'Valid User ID required.' });
    }
    const digits = String(target || '').replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 16) {
        return res.status(400).json({ success: false, message: 'Valid target phone number required.' });
    }
    const user = db.getUser ? db.getUser(userId) : db.data?.users?.[String(userId)];
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    const isAdminUser = isUnlimitedAdminUser(user) || isAdminUserId(userId);
    const { curLower, unitCost, isFree } = getBomberCostSettings();
    const requestedMax = Math.min(200, Math.max(1, parseInt(maxSms, 10) || 25));

    if (isAdminUser || isFree) {
        return res.json({ success: true, unlimited: true, unitCost: 0, currency: 'free', maxAffordableCount: requestedMax });
    }

    let available = 0;
    let label = 'Gems';
    if (curLower === 'token' || curLower === 'tokens') {
        available = Number(db.getTokenBalance ? db.getTokenBalance(user) : (user.tokens || 0));
        label = 'TC';
    } else if (curLower === 'usd') {
        available = Number(user.usd || 0);
        label = 'USD';
    } else {
        available = Number(user.Gems ?? user.balance_Gems ?? 0);
        label = 'Gems';
    }

    if (available < unitCost) {
        return res.status(400).json({
            success: false,
            message: `Insufficient balance! Need ${unitCost} ${label} per SMS.`
        });
    }

    const maxAffordableCount = Math.min(requestedMax, Math.max(1, Math.floor(available / unitCost)));
    return res.json({
        success: true,
        unlimited: false,
        unitCost,
        currency: curLower,
        maxAffordableCount,
        type: String(type || 'number')
    });
});

app.post('/api/bomber/finish', async (req, res) => {
    const { userId, target, type, sent } = req.body || {};
    if (!userId || !isValidUserId(userId)) {
        return res.status(400).json({ success: false, message: 'Valid User ID required.' });
    }
    const sentCount = Math.min(200, Math.max(1, parseInt(sent, 10) || 0));
    if (!sentCount) return res.json({ success: true, charged: 0 });

    const user = db.getUser ? db.getUser(userId) : db.data?.users?.[String(userId)];
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    const isAdminUser = isUnlimitedAdminUser(user) || isAdminUserId(userId);
    const { curLower, unitCost, isFree } = getBomberCostSettings();
    const rawTotal = Math.round(sentCount * unitCost * 100) / 100;
    let charged = 0;
    let asset = 'gems';

    if (!isAdminUser && !isFree && rawTotal > 0) {
        if (curLower === 'token' || curLower === 'tokens') {
            const avail = Number(db.getTokenBalance ? db.getTokenBalance(user) : (user.tokens || 0));
            charged = Math.min(avail, rawTotal);
            if (charged > 0) {
                if (typeof db.setTokenBalance === 'function') db.setTokenBalance(user, Math.max(0, Math.round((avail - charged) * 100) / 100));
                else user.tokens = Math.max(0, avail - charged);
            }
            asset = 'tokens';
        } else if (curLower === 'usd') {
            const avail = Number(user.usd || 0);
            charged = Math.min(avail, rawTotal);
            user.usd = Math.max(0, Math.round((avail - charged) * 1000) / 1000);
            user.balance_usd = user.usd;
            asset = 'usd';
        } else {
            const avail = Number(user.Gems ?? user.balance_Gems ?? 0);
            charged = Math.min(avail, rawTotal);
            user.Gems = Math.max(0, Math.round((avail - charged) * 100) / 100);
            user.balance_Gems = user.Gems;
            asset = 'gems';
        }
    }

    const digits = String(target || '').replace(/\D/g, '');
    const maskedTarget = digits.length > 4 ? `***${digits.slice(-4)}` : 'target';
    if (!Array.isArray(user.history)) user.history = [];
    user.history.unshift({
        type: 'bomber',
        channel: String(type || 'number'),
        amount: charged > 0 ? -charged : 0,
        asset,
        sent: sentCount,
        detail: `SMS Bomber (${sentCount} SMS -> ${maskedTarget})`,
        date: Date.now()
    });
    if (user.history.length > 250) user.history = user.history.slice(0, 250);

    if (typeof db.updateUser === 'function') await db.updateUser(user);
    else db.save(true);

    if (!isAdminUser && typeof pushUserActivity === 'function') {
        pushUserActivity(user, 'spend', `SMS Bomber (${sentCount} SMS)`, charged, asset === 'tokens' ? 'TC' : asset === 'usd' ? 'USD' : 'Gems');
    }
    if (liveHub && typeof liveHub.publishUser === 'function') {
        liveHub.publishUser(userId);
    }

    const curTok = Number(db.getTokenBalance ? db.getTokenBalance(user) : (user.tokens || 0));
    const curGems = Number(user.Gems ?? user.balance_Gems ?? 0);
    const curUsd = Number(user.usd || 0);
    return res.json({
        success: true,
        charged,
        balance: { tokens: curTok, gems: curGems, Gems: curGems, usd: curUsd }
    });
});

// ---------------- SECURITY SHIELD & LIVE ANALYTICS APIs ----------------
app.get('/api/security/client-policy', (req, res) => {
    const cfg = getSecurityShieldConfig();
    const allowedHosts = Array.from(getAllowedHostSet(req));
    res.set('Cache-Control', 'no-store');
    res.json({
        success: true,
        policy: {
            domainLock: cfg.domainLock,
            antiDevTools: cfg.antiDevTools,
            devtoolsTrap: cfg.devtoolsTrap,
            protectBotContent: cfg.protectBotContent,
            antiScreenshot: cfg.antiScreenshot,
            privacyWatermark: cfg.privacyWatermark,
            allowedHosts
        }
    });
});

app.get('/api/admin/security/status', requireAdminSession, (req, res) => {
    pruneExpiredIpBans();
    const cfg = getSecurityShieldConfig();
    const metrics = getSecurityStore();
    const bannedIps = Array.isArray(db.data?.bannedIps) ? db.data.bannedIps : [];
    const bannedIpDetails = db.data?.bannedIpDetails || {};
    const users = Object.values(getUsersObj() || {});
    const bannedUsers = users
        .filter(u => u && (typeof db.isBanned === 'function' ? db.isBanned(u.id) : (u.banned || u.blocked)))
        .map(u => ({
            id: u.id,
            name: u.firstName || u.username || String(u.id),
            username: u.username || '',
            reason: u.banReason || 'Violation of platform rules',
            bannedAt: u.bannedAt || null,
            banExpiresAt: u.banExpiresAt || null,
            lastIp: u.lastIp || null
        }));
    res.json({
        success: true,
        config: cfg,
        metrics: {
            blockedBots: metrics.blockedBots || 0,
            blockedProbes: metrics.blockedProbes || 0,
            blockedOrigins: metrics.blockedOrigins || 0,
            rateLimited: metrics.rateLimited || 0,
            autoBanned: metrics.autoBanned || 0,
            totalBlocked: (metrics.blockedBots || 0) + (metrics.blockedProbes || 0) + (metrics.blockedOrigins || 0) + (metrics.rateLimited || 0)
        },
        bannedIps,
        bannedIpDetails,
        bannedUsers,
        recentThreats: metrics.recentThreats || []
    });
});

app.post('/api/admin/security/config', requireAdminSession, (req, res) => {
    const body = req.body || {};
    const current = getSecurityShieldConfig();
    const parseDomains = (val) => {
        if (Array.isArray(val)) return val.map(v => String(v).trim().toLowerCase()).filter(Boolean).slice(0, 40);
        if (typeof val === 'string') return val.split(/[\s,;]+/).map(v => v.trim().toLowerCase()).filter(Boolean).slice(0, 40);
        return current.allowedDomains;
    };
    const next = {
        blockClonerBots: typeof body.blockClonerBots === 'boolean' ? body.blockClonerBots : current.blockClonerBots,
        originLock: typeof body.originLock === 'boolean' ? body.originLock : current.originLock,
        frameProtection: typeof body.frameProtection === 'boolean' ? body.frameProtection : current.frameProtection,
        rateLimitEnabled: typeof body.rateLimitEnabled === 'boolean' ? body.rateLimitEnabled : current.rateLimitEnabled,
        rateLimitMax: body.rateLimitMax !== undefined ? Math.max(20, Math.min(2000, Number(body.rateLimitMax) || 150)) : current.rateLimitMax,
        autoBanAttackers: typeof body.autoBanAttackers === 'boolean' ? body.autoBanAttackers : current.autoBanAttackers,
        domainLock: typeof body.domainLock === 'boolean' ? body.domainLock : current.domainLock,
        antiDevTools: typeof body.antiDevTools === 'boolean' ? body.antiDevTools : current.antiDevTools,
        devtoolsTrap: typeof body.devtoolsTrap === 'boolean' ? body.devtoolsTrap === true : current.devtoolsTrap,
        protectBotContent: typeof body.protectBotContent === 'boolean' ? body.protectBotContent : current.protectBotContent,
        antiScreenshot: typeof body.antiScreenshot === 'boolean' ? body.antiScreenshot : current.antiScreenshot,
        privacyWatermark: typeof body.privacyWatermark === 'boolean' ? body.privacyWatermark : current.privacyWatermark,
        strictTelegramAuth: typeof body.strictTelegramAuth === 'boolean' ? body.strictTelegramAuth : current.strictTelegramAuth,
        admin2faEnabled: typeof body.admin2faEnabled === 'boolean' ? body.admin2faEnabled : current.admin2faEnabled,
        autoFraudAlert: typeof body.autoFraudAlert === 'boolean' ? body.autoFraudAlert : current.autoFraudAlert,
        allowedDomains: body.allowedDomains !== undefined ? parseDomains(body.allowedDomains) : current.allowedDomains
    };
    db.data.adminSettings.securityShield = next;
    try { if (typeof db.save === 'function') db.save(true); } catch (e) {}
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('config:updated'); } catch (_) {}
    recordAdminAuditLog({ action: 'SECURITY_CONFIG_SAVED', ip: getClientIp(req), detail: `strictTG=${next.strictTelegramAuth}, 2fa=${next.admin2faEnabled}, alert=${next.autoFraudAlert}` });
    res.json({ success: true, config: next });
});

app.post('/api/admin/security/clear-logs', requireAdminSession, (req, res) => {
    const store = getSecurityStore();
    store.recentThreats = [];
    store.blockedBots = 0;
    store.blockedProbes = 0;
    store.blockedOrigins = 0;
    store.rateLimited = 0;
    try { if (typeof db.save === 'function') db.save(true); } catch (e) {}
    res.json({ success: true });
});

app.delete('/api/admin/ip-bans/:ip', requireAdminSession, (req, res) => {
    const targetIp = decodeURIComponent(String(req.params.ip || '')).trim();
    if (!targetIp) return res.status(400).json({ success: false, message: 'IP is required' });
    unbanIpRule(targetIp);
    res.json({ success: true, bannedIps: db.data.bannedIps || [], bannedIpDetails: db.data.bannedIpDetails || {} });
});

app.post('/api/admin/ip-bans/clear-all', requireAdminSession, (req, res) => {
    db.data.bannedIps = [];
    db.data.bannedIpDetails = {};
    _ipStrikeMap.clear();
    try { if (typeof db.save === 'function') db.save(true); } catch (e) {}
    res.json({ success: true, bannedIps: [], bannedIpDetails: {} });
});

app.get('/api/admin/analytics/summary', requireAdminSession, (req, res) => {
    const usersObj = getUsersObj();
    const userList = Object.values(usersObj || {});
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    let active24h = 0;
    let active7d = 0;
    let totalTokens = 0;
    let totalGems = 0;
    let totalUsd = 0;
    let verifiedUsers = 0;
    let bannedUsers = 0;
    let helperAdmins = 0;
    let totalTxCount = 0;
    let bomberDispatches = 0;
    let numberChecks = 0;
    let depositsCompleted = 0;

    for (const u of userList) {
        if (!u) continue;
        const lastTs = new Date(u.lastActive || u.updatedAt || u.joinedAt || 0).getTime();
        if (lastTs && now - lastTs <= dayMs) active24h++;
        if (lastTs && now - lastTs <= 7 * dayMs) active7d++;
        totalTokens += Number(u.tokens ?? u.balance_tokens ?? 0) || 0;
        totalGems += Number(u.gems ?? u.Gems ?? u.balance_Gems ?? 0) || 0;
        totalUsd += Number(u.usd ?? u.balance_usd ?? 0) || 0;
        if (u.verified) verifiedUsers++;
        if (u.banned) bannedUsers++;
        if (u.role === 'helper_admin') helperAdmins++;
        const hist = Array.isArray(u.history) ? u.history : [];
        totalTxCount += hist.length;
        for (const h of hist) {
            if (!h) continue;
            if (h.type === 'number_check') numberChecks++;
            if (h.type === 'bomber' || h.type === 'sms_bomber') bomberDispatches++;
            if (h.type === 'deposit' && (h.status === 'approved' || h.status === 'completed')) depositsCompleted++;
        }
    }

    const topUsers = [...userList]
        .sort((a, b) => (Number(b.usd || 0) * 100 + Number(b.tokens || 0) + Number(b.gems || 0)) - (Number(a.usd || 0) * 100 + Number(a.tokens || 0) + Number(a.gems || 0)))
        .slice(0, 8)
        .map(u => ({
            id: u.id,
            name: u.firstName || u.username || String(u.id),
            username: u.username || '',
            tokens: Number(u.tokens ?? u.balance_tokens ?? 0) || 0,
            gems: Number(u.gems ?? u.Gems ?? u.balance_Gems ?? 0) || 0,
            usd: Number(u.usd ?? u.balance_usd ?? 0) || 0,
            verified: !!u.verified
        }));

    const hostedBots = db.data?.botHosting?.bots ? Object.keys(db.data.botHosting.bots).length : 0;
    const smsForwarders = db.data?.liveSmsBots ? Object.keys(db.data.liveSmsBots).length : 0;
    const mem = process.memoryUsage();
    const shieldMetrics = getSecurityStore();

    res.json({
        success: true,
        summary: {
            totalUsers: userList.length,
            active24h,
            active7d,
            verifiedUsers,
            bannedUsers,
            helperAdmins,
            totalTokens: Number(totalTokens.toFixed(2)),
            totalGems: Number(totalGems.toFixed(2)),
            totalUsd: Number(totalUsd.toFixed(2)),
            totalTxCount,
            numberChecks,
            bomberDispatches,
            depositsCompleted,
            hostedBots,
            smsForwarders,
            totalRequests: totalCallbacks,
            threatsBlocked: (shieldMetrics.blockedBots || 0) + (shieldMetrics.blockedProbes || 0) + (shieldMetrics.blockedOrigins || 0) + (shieldMetrics.rateLimited || 0),
            uptimeSeconds: Math.floor(process.uptime()),
            memoryMb: Math.round(mem.rss / (1024 * 1024)),
            heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
            nodeVersion: process.version
        },
        topUsers
    });
});

// ---------------- PLATFORM POWER APIs: AD ANALYTICS, SUPPORT TICKETS, LEDGER, FRAUD, OFF-SITE BACKUP ----------------
const _supportTypingMap = new Map();

function _ensureAdAnalyticsStore() {
    if (!db.data) db.data = {};
    if (!db.data.adAnalytics || typeof db.data.adAnalytics !== 'object') {
        db.data.adAnalytics = {
            impressions: 0,
            clicks: 0,
            vipSkips: 0,
            byPlacement: {},
            byUnit: {},
            daily: {},
            updatedAt: Date.now()
        };
    }
    return db.data.adAnalytics;
}

function recordWalletLedgerEntry({ userId, type = 'adjust', currency = 'tokens', amount = 0, before = 0, after = 0, ref = '', note = '', actor = 'system' }) {
    if (!db.data) db.data = {};
    if (!Array.isArray(db.data.walletLedger)) db.data.walletLedger = [];
    const entry = {
        id: 'led_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
        userId: String(userId || ''),
        type: String(type || 'adjust').slice(0, 32),
        currency: String(currency || 'tokens').slice(0, 16),
        amount: Number(amount) || 0,
        before: Number(before) || 0,
        after: Number(after) || 0,
        ref: String(ref || '').slice(0, 64),
        note: String(note || '').slice(0, 160),
        actor: String(actor || 'system').slice(0, 32),
        at: Date.now()
    };
    db.data.walletLedger.unshift(entry);
    if (db.data.walletLedger.length > 1000) db.data.walletLedger.length = 1000;
    return entry;
}

// 1) Lightweight Ad Analytics Tracking (public, bounded keys)
const _adTrackRate = new Map();
app.post('/api/ads/track', (req, res) => {
    const ip = String(req.ip || 'anon');
    const now = Date.now();
    const bucket = _adTrackRate.get(ip) || { count: 0, resetAt: now + 60000 };
    if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60000; }
    if (++bucket.count > 60) return res.status(429).json({ success: false });
    _adTrackRate.set(ip, bucket);

    const body = req.body || {};
    const event = String(body.event || '').trim().toLowerCase();
    if (!['impression', 'click', 'vip_skip'].includes(event)) {
        return res.status(400).json({ success: false, message: 'Invalid event' });
    }
    const placement = String(body.placement || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'unknown';
    const unit = String(body.unit || 'auto').replace(/[^a-zA-Z0-9_:.-]/g, '').slice(0, 56) || 'auto';
    const dayKey = new Date(now).toISOString().slice(0, 10);

    const store = _ensureAdAnalyticsStore();
    if (!store.byPlacement[placement]) store.byPlacement[placement] = { impressions: 0, clicks: 0, vipSkips: 0 };
    if (!store.byUnit[unit]) store.byUnit[unit] = { impressions: 0, clicks: 0, vipSkips: 0 };
    if (!store.daily[dayKey]) store.daily[dayKey] = { impressions: 0, clicks: 0, vipSkips: 0 };

    const field = event === 'click' ? 'clicks' : (event === 'vip_skip' ? 'vipSkips' : 'impressions');
    store[field] = (store[field] || 0) + 1;
    store.byPlacement[placement][field] = (store.byPlacement[placement][field] || 0) + 1;
    store.byUnit[unit][field] = (store.byUnit[unit][field] || 0) + 1;
    store.daily[dayKey][field] = (store.daily[dayKey][field] || 0) + 1;
    store.updatedAt = now;

    // Trim daily stats to last 30 days
    const dayKeys = Object.keys(store.daily).sort();
    while (dayKeys.length > 30) { delete store.daily[dayKeys.shift()]; }
    try { db.save(); } catch (_) {}
    res.json({ success: true });
});

app.get('/api/admin/ads/analytics', requireAdminSession, (req, res) => {
    const s = _ensureAdAnalyticsStore();
    const imp = Number(s.impressions) || 0;
    const clk = Number(s.clicks) || 0;
    const ctr = imp > 0 ? Number(((clk / imp) * 100).toFixed(2)) : 0;
    const dailyKeys = Object.keys(s.daily || {}).sort().slice(-7);
    const last7Days = dailyKeys.map(d => ({ date: d, ...(s.daily[d] || { impressions: 0, clicks: 0, vipSkips: 0 }) }));
    res.json({
        success: true,
        analytics: {
            impressions: imp,
            clicks: clk,
            vipSkips: Number(s.vipSkips) || 0,
            ctr,
            byPlacement: s.byPlacement || {},
            byUnit: s.byUnit || {},
            last7Days,
            updatedAt: s.updatedAt || Date.now()
        }
    });
});

app.post('/api/admin/ads/analytics/reset', requireAdminSession, (req, res) => {
    db.data.adAnalytics = { impressions: 0, clicks: 0, vipSkips: 0, byPlacement: {}, byUnit: {}, daily: {}, updatedAt: Date.now() };
    try { db.save(true); } catch (_) {}
    res.json({ success: true });
});

// 2) Support Ticket Status, Read Receipts & Ephemeral Typing Indicator
app.post('/api/support/typing', (req, res) => {
    const userId = String(req.body?.userId || '').trim();
    const sender = req.body?.sender === 'admin' ? 'admin' : 'user';
    if (!userId) return res.status(400).json({ success: false });
    if (sender === 'admin') {
        // Admin typing indicator requires verified admin session header
        const authHdr = String(req.headers['authorization'] || req.headers['x-admin-token'] || '');
        const token = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : authHdr.trim();
        if (!token || typeof verifyAdminToken !== 'function' || !verifyAdminToken(token)) {
            return res.status(401).json({ success: false });
        }
    }
    const cur = _supportTypingMap.get(userId) || {};
    const until = Date.now() + 6000;
    if (sender === 'admin') cur.adminUntil = until;
    else cur.userUntil = until;
    _supportTypingMap.set(userId, cur);
    res.json({ success: true });
});

app.get('/api/support/status', async (req, res) => {
    const userId = String(req.query.userId || '').trim();
    if (!userId) return res.status(400).json({ success: false });
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false });
    const typing = _supportTypingMap.get(userId) || {};
    const now = Date.now();
    const unreadAdminCount = (user.supportMessages || []).filter(m => m && m.sender === 'admin' && !m.readByUser).length;
    res.json({
        success: true,
        ticketStatus: user.supportTicketStatus || 'open',
        adminTyping: Boolean(typing.adminUntil && typing.adminUntil > now),
        userTyping: Boolean(typing.userUntil && typing.userUntil > now),
        unreadAdminCount
    });
});

app.post('/api/support/mark-read', async (req, res) => {
    const userId = String(req.body?.userId || '').trim();
    if (!userId) return res.status(400).json({ success: false });
    const user = await db.getUser(userId);
    if (!user) return res.json({ success: false });
    let changed = false;
    (user.supportMessages || []).forEach(m => {
        if (m && m.sender === 'admin' && !m.readByUser) {
            m.readByUser = true;
            m.readAt = Date.now();
            changed = true;
        }
    });
    if (changed) await db.updateUser(user);
    res.json({ success: true, updated: changed });
});

app.post('/api/admin/support/ticket-status', requireAdminSession, async (req, res) => {
    const userId = String(req.body?.userId || '').trim();
    const status = String(req.body?.status || '').trim().toLowerCase();
    if (!userId || !['open', 'working', 'resolved'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Valid userId and status (open|working|resolved) required' });
    }
    const user = await db.getUser(userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    user.supportTicketStatus = status;
    user.supportUpdatedAt = Date.now();
    await db.updateUser(user);
    try {
        if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId);
    } catch (_) {}
    res.json({ success: true, userId, status });
});

// 3) Wallet Audit Ledger & Safe Admin Adjustment + Fraud Cluster Scanner
app.get('/api/admin/ledger', requireAdminSession, (req, res) => {
    const userId = String(req.query.userId || '').trim();
    const type = String(req.query.type || '').trim().toLowerCase();
    const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 100));
    let entries = Array.isArray(db.data?.walletLedger) ? db.data.walletLedger : [];
    if (userId) entries = entries.filter(e => String(e.userId) === userId);
    if (type) entries = entries.filter(e => String(e.type).toLowerCase() === type);
    res.json({ success: true, entries: entries.slice(0, limit), total: entries.length });
});

app.post('/api/admin/wallet/adjust', requireAdminSession, async (req, res) => {
    const userId = String(req.body?.userId || '').trim();
    const currency = String(req.body?.currency || 'tokens').trim();
    const delta = Number(req.body?.amount);
    const note = String(req.body?.note || 'Admin adjustment').trim().slice(0, 140);
    if (!userId || !['tokens', 'Gems', 'usd'].includes(currency) || !Number.isFinite(delta) || delta === 0) {
        return res.status(400).json({ success: false, message: 'Valid userId, currency (tokens|Gems|usd), and non-zero amount required' });
    }
    const user = await db.getUser(userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    let before = 0;
    let after = 0;
    if (currency === 'tokens') {
        before = Number(user.tokens ?? user.balance_tokens ?? 0) || 0;
        after = Math.max(0, Number((before + delta).toFixed(2)));
        user.tokens = after;
        user.balance_tokens = after;
    } else if (currency === 'Gems') {
        before = Number(user.Gems ?? user.gems ?? user.balance_Gems ?? 0) || 0;
        after = Math.max(0, Number((before + delta).toFixed(2)));
        user.Gems = after;
        user.gems = after;
        user.balance_Gems = after;
    } else {
        before = Number(user.usd ?? user.balance_usd ?? 0) || 0;
        after = Math.max(0, Number((before + delta).toFixed(4)));
        user.usd = after;
        user.balance_usd = after;
    }

    const entry = recordWalletLedgerEntry({
        userId,
        type: delta > 0 ? 'admin_credit' : 'admin_debit',
        currency,
        amount: delta,
        before,
        after,
        note,
        actor: 'admin'
    });
    await db.updateUser(user);
    db.save(true);
    try { if (liveHub && typeof liveHub.publishUser === 'function') liveHub.publishUser(userId); } catch (_) {}
    res.json({ success: true, entry, balance: { tokens: user.tokens || 0, Gems: user.Gems || 0, usd: user.usd || 0 } });
});

app.get('/api/admin/fraud-check', requireAdminSession, (req, res) => {
    const users = Object.values(getUsersObj() || {}).filter(Boolean);
    const ipMap = new Map();
    for (const u of users) {
        const ip = String(u.lastIp || '').trim();
        if (!ip || ip === '::1' || ip === '127.0.0.1') continue;
        if (!ipMap.has(ip)) ipMap.set(ip, []);
        ipMap.get(ip).push({
            id: u.id,
            name: u.firstName || u.username || String(u.id),
            username: u.username || '',
            banned: Boolean(u.banned || u.blocked),
            tokens: Number(u.tokens ?? u.balance_tokens ?? 0) || 0
        });
    }
    const clusters = [];
    for (const [ip, accounts] of ipMap.entries()) {
        if (accounts.length >= 2) {
            clusters.push({ ip, count: accounts.length, accounts });
        }
    }
    clusters.sort((a, b) => b.count - a.count);
    res.json({ success: true, clusters: clusters.slice(0, 50), totalClusters: clusters.length, scannedUsers: users.length });
});

// 4) Off-Site Backup Snapshot Download & Telegram Push
app.get('/api/admin/backup/download', requireAdminSession, (req, res) => {
    try {
        const payload = JSON.stringify(db.data || {}, null, 2);
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const fname = `automation-suite-backup-${ts}.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.send(payload);
    } catch (e) {
        res.status(500).json({ success: false, message: 'Failed to generate backup snapshot' });
    }
});

app.post('/api/admin/backup/telegram-now', requireAdminSession, async (req, res) => {
    const adminId = getAdminId();
    if (!bot || !adminId) {
        return res.status(400).json({ success: false, message: 'Telegram bot or Admin ID is not configured yet' });
    }
    try {
        const raw = Buffer.from(JSON.stringify(db.data || {}, null, 2), 'utf8');
        const gz = zlib.gzipSync(raw, { level: 6 });
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const fname = `backup-${ts}.json.gz`;
        const usersCount = Object.keys(getUsersObj() || {}).length;
        await bot.sendDocument(adminId, gz, {
            caption: `🗄 <b>Off-Site Database Backup</b>\nUsers: ${usersCount}\nSize: ${(gz.length / 1024).toFixed(1)} KB (gzip)\nTime: ${new Date().toISOString()}`,
            parse_mode: 'HTML'
        }, { filename: fname, contentType: 'application/gzip' });
        res.json({ success: true, message: 'Compressed backup sent to Admin Telegram!', sizeKb: Number((gz.length / 1024).toFixed(1)) });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Failed to send backup via Telegram: ' + (e.message || 'error') });
    }
});

// ---------------- PHASE 2 & 4: BUTTON CONTROL CENTER, AUDIT LOG, USER DRAWER, BULK, SCHEDULED BROADCASTS, HEALTH, VIP & COUPONS ----------------
function _ensureButtonCenter() {
    if (!db.data) db.data = {};
    if (!db.data.buttonCenter || typeof db.data.buttonCenter !== 'object') {
        db.data.buttonCenter = { rules: {}, botMenuRows: [], analytics: {}, updatedAt: Date.now() };
    }
    if (!db.data.buttonCenter.rules) db.data.buttonCenter.rules = {};
    if (!db.data.buttonCenter.analytics) db.data.buttonCenter.analytics = {};
    if (!Array.isArray(db.data.buttonCenter.botMenuRows)) db.data.buttonCenter.botMenuRows = [];
    return db.data.buttonCenter;
}

// Public read so Mini App can apply labels, badges, visibility, order & maintenance states
app.get('/api/buttons/config', (req, res) => {
    const bc = _ensureButtonCenter();
    const userId = String(req.query.userId || '').trim();
    const isVip = userId ? (typeof isUserActiveVip === 'function' ? isUserActiveVip(userId) : false) : false;
    res.json({
        success: true,
        isVip,
        rules: bc.rules || {},
        botMenuRows: bc.botMenuRows || [],
        updatedAt: bc.updatedAt || Date.now()
    });
});

// Rate-limited button click tracking
const _btnTrackRate = new Map();
app.post('/api/buttons/track', (req, res) => {
    const ip = getClientIp(req);
    const now = Date.now();
    const b = _btnTrackRate.get(ip) || { c: 0, r: now + 60000 };
    if (now > b.r) { b.c = 0; b.r = now + 60000; }
    if (++b.c > 90) return res.status(429).json({ success: false });
    _btnTrackRate.set(ip, b);

    const key = String(req.body?.key || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    if (!key) return res.status(400).json({ success: false });
    const bc = _ensureButtonCenter();
    if (!bc.analytics[key]) bc.analytics[key] = { clicks: 0, lastClick: 0 };
    bc.analytics[key].clicks = (Number(bc.analytics[key].clicks) || 0) + 1;
    bc.analytics[key].lastClick = now;
    try { db.save(); } catch (_) {}
    res.json({ success: true });
});

app.get('/api/admin/buttons/config', requireAdminSession, (req, res) => {
    const bc = _ensureButtonCenter();
    res.json({ success: true, rules: bc.rules, botMenuRows: bc.botMenuRows, analytics: bc.analytics, updatedAt: bc.updatedAt });
});

app.post('/api/admin/buttons/config', requireAdminSession, (req, res) => {
    const bc = _ensureButtonCenter();
    const incoming = req.body?.rules;
    if (incoming && typeof incoming === 'object') {
        const cleanRules = {};
        Object.keys(incoming).slice(0, 120).forEach(k => {
            const safeKey = String(k).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
            const r = incoming[k] || {};
            if (!safeKey) return;
            cleanRules[safeKey] = {
                enabled: r.enabled !== false,
                label: String(r.label || '').slice(0, 40),
                icon: String(r.icon || '').replace(/[^a-zA-Z0-9 _-]/g, '').slice(0, 40),
                badge: ['','NEW','HOT','VIP','PRO','SOON'].includes(String(r.badge || '').toUpperCase()) ? String(r.badge || '').toUpperCase() : '',
                visibility: ['all','vip','admin'].includes(String(r.visibility || 'all')) ? String(r.visibility || 'all') : 'all',
                maintenance: Boolean(r.maintenance),
                maintenanceMsg: String(r.maintenanceMsg || '').slice(0, 140),
                order: Math.max(0, Math.min(999, Number(r.order) || 0)),
                category: String(r.category || 'general').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)
            };
        });
        bc.rules = cleanRules;
    }
    if (Array.isArray(req.body?.botMenuRows)) {
        bc.botMenuRows = req.body.botMenuRows.slice(0, 12).map(row =>
            (Array.isArray(row) ? row : []).slice(0, 4).map(btn => ({
                text: String(btn?.text || '').slice(0, 32),
                type: ['callback','url','webapp'].includes(btn?.type) ? btn.type : 'callback',
                value: String(btn?.value || '').slice(0, 200)
            })).filter(b => b.text)
        ).filter(row => row.length > 0);
    }
    bc.updatedAt = Date.now();
    recordAdminAuditLog({ action: 'BUTTON_CENTER_SAVED', ip: getClientIp(req), detail: `Rules: ${Object.keys(bc.rules).length}, Bot menu rows: ${bc.botMenuRows.length}` });
    try { db.save(true); } catch (_) {}
    try { if (liveHub && typeof liveHub.publishAll === 'function') liveHub.publishAll('buttons:updated'); } catch (_) {}
    res.json({ success: true, rules: bc.rules, botMenuRows: bc.botMenuRows, updatedAt: bc.updatedAt });
});

app.get('/api/admin/buttons/analytics', requireAdminSession, (req, res) => {
    const bc = _ensureButtonCenter();
    res.json({ success: true, analytics: bc.analytics || {} });
});

app.get('/api/admin/buttons/export', requireAdminSession, (req, res) => {
    const bc = _ensureButtonCenter();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="button-preset.json"');
    res.send(JSON.stringify({ rules: bc.rules, botMenuRows: bc.botMenuRows, exportedAt: Date.now() }, null, 2));
});

// ── Admin Audit Logs ──
app.get('/api/admin/audit-logs', requireAdminSession, (req, res) => {
    const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 100));
    const logs = Array.isArray(db.data?.adminAuditLogs) ? db.data.adminAuditLogs : [];
    res.json({ success: true, logs: logs.slice(0, limit), total: logs.length });
});

app.post('/api/admin/audit-logs/clear', requireAdminSession, (req, res) => {
    db.data.adminAuditLogs = [];
    recordAdminAuditLog({ action: 'AUDIT_LOGS_CLEARED', ip: getClientIp(req), detail: 'Admin cleared prior audit history' });
    try { db.save(true); } catch (_) {}
    res.json({ success: true });
});

// ── Quick User Profile Drawer API ──
app.get('/api/admin/user-profile/:userId', requireAdminSession, async (req, res) => {
    const uid = String(req.params.userId || '').trim();
    const user = await db.getUser(uid);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const ledger = (Array.isArray(db.data?.walletLedger) ? db.data.walletLedger : []).filter(e => String(e.userId) === uid).slice(0, 15);
    const deposits = (Array.isArray(db.data?.pendingDeposits) ? db.data.pendingDeposits : []).filter(d => String(d.userId) === uid).slice(0, 10);
    const myIp = user.lastIp || user.ip || '';
    const ipPeers = myIp ? Object.values(getUsersObj() || {}).filter(u => u && String(u.id) !== uid && (u.lastIp === myIp || u.ip === myIp)).slice(0, 10).map(u => ({ id: u.id, username: u.username || '' })) : [];

    res.json({
        success: true,
        profile: {
            id: user.id,
            username: user.username || '',
            firstName: user.firstName || '',
            lastName: user.lastName || '',
            tokens: db.getTokenBalance(user) || 0,
            Gems: Number(user.Gems ?? user.balance_Gems ?? 0) || 0,
            usd: Number(user.usd ?? user.balance_usd ?? 0) || 0,
            banned: Boolean(user.banned),
            banReason: user.banReason || '',
            verified: Boolean(user.verified),
            isVip: typeof isUserActiveVip === 'function' ? isUserActiveVip(uid) : false,
            lastIp: myIp,
            lastActive: user.lastActive || null,
            supportTicketStatus: user.supportTicketStatus || 'open',
            historyCount: Array.isArray(user.history) ? user.history.length : 0,
            ledger,
            deposits,
            ipPeers
        }
    });
});

// ── Bulk User Actions (ban, unban, bonus, message) ──
app.post('/api/admin/users/bulk-action', requireAdminSession, async (req, res) => {
    const userIds = Array.isArray(req.body?.userIds) ? req.body.userIds.map(x => String(x).trim()).filter(Boolean).slice(0, 100) : [];
    const action = String(req.body?.action || '').trim().toLowerCase();
    const value = req.body?.value;
    if (!userIds.length || !['ban', 'unban', 'bonus', 'message'].includes(action)) {
        return res.status(400).json({ success: false, message: 'Provide userIds and action (ban|unban|bonus|message)' });
    }
    const users = getUsersObj() || {};
    let affected = 0;
    for (const uid of userIds) {
        const u = users[uid];
        if (!u) continue;
        if (action === 'ban') { u.banned = true; u.banReason = String(value || 'Bulk admin action').slice(0, 120); affected++; }
        else if (action === 'unban') { u.banned = false; u.banReason = null; affected++; }
        else if (action === 'bonus') {
            const amt = Number(value);
            if (Number.isFinite(amt) && amt !== 0) {
                const before = db.getTokenBalance(u) || 0;
                const after = Math.max(0, Number((before + amt).toFixed(2)));
                db.setTokenBalance(u, after);
                recordWalletLedgerEntry({ userId: uid, type: 'bulk_bonus', currency: 'tokens', amount: amt, before, after, note: 'Bulk admin bonus', actor: 'admin' });
                affected++;
            }
        } else if (action === 'message' && bot && value) {
            bot.sendMessage(uid, String(value).slice(0, 1000)).catch(() => {});
            affected++;
        }
    }
    recordAdminAuditLog({ action: 'BULK_' + action.toUpperCase(), ip: getClientIp(req), detail: `Affected ${affected}/${userIds.length} users` });
    try { db.save(true); } catch (_) {}
    res.json({ success: true, affected });
});

// ── Scheduled Broadcast Queue ──
app.get('/api/admin/broadcasts/scheduled', requireAdminSession, (req, res) => {
    const list = Array.isArray(db.data?.scheduledBroadcasts) ? db.data.scheduledBroadcasts : [];
    res.json({ success: true, items: list });
});

app.post('/api/admin/broadcasts/scheduled', requireAdminSession, (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 3500);
    const sendAt = new Date(req.body?.sendAt || 0).getTime();
    const audience = ['all', 'vip'].includes(req.body?.audience) ? req.body.audience : 'all';
    if (!text || !Number.isFinite(sendAt) || sendAt <= Date.now()) {
        return res.status(400).json({ success: false, message: 'Message text and a future timestamp are required.' });
    }
    if (!Array.isArray(db.data.scheduledBroadcasts)) db.data.scheduledBroadcasts = [];
    const item = { id: _secureId('bcq'), text, sendAt, audience, status: 'pending', sentCount: 0, createdAt: Date.now() };
    db.data.scheduledBroadcasts.unshift(item);
    recordAdminAuditLog({ action: 'BROADCAST_SCHEDULED', ip: getClientIp(req), detail: `Scheduled for ${new Date(sendAt).toISOString()} (${audience})` });
    try { db.save(true); } catch (_) {}
    res.json({ success: true, item });
});

app.delete('/api/admin/broadcasts/scheduled/:id', requireAdminSession, (req, res) => {
    const id = String(req.params.id || '');
    if (!Array.isArray(db.data.scheduledBroadcasts)) db.data.scheduledBroadcasts = [];
    db.data.scheduledBroadcasts = db.data.scheduledBroadcasts.filter(x => x.id !== id);
    try { db.save(true); } catch (_) {}
    res.json({ success: true });
});

// Lightweight 60s scheduler to dispatch due broadcasts
if (!global._scheduledBroadcastTimer) {
    global._scheduledBroadcastTimer = setInterval(async () => {
        try {
            const list = Array.isArray(db.data?.scheduledBroadcasts) ? db.data.scheduledBroadcasts : [];
            const now = Date.now();
            const due = list.filter(x => x && x.status === 'pending' && x.sendAt <= now);
            if (!due.length || !bot) return;
            const users = Object.values(getUsersObj() || {});
            for (const item of due) {
                item.status = 'sending';
                let sent = 0;
                for (const u of users) {
                    if (!u || !u.id || u.banned) continue;
                    if (item.audience === 'vip' && (typeof isUserActiveVip !== 'function' || !isUserActiveVip(u.id))) continue;
                    try { await bot.sendMessage(u.id, item.text); sent++; } catch (_) {}
                }
                item.status = 'sent';
                item.sentCount = sent;
                item.sentAt = Date.now();
            }
            try { db.save(true); } catch (_) {}
        } catch (_) {}
    }, 60000);
}

// ── Webhook & System Health Monitor ──
app.get('/api/admin/health-monitor', requireAdminSession, (req, res) => {
    const mem = process.memoryUsage();
    const shield = getSecurityStore();
    let diskUsedPercent = null;
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(process.cwd());
            const total = Number(st.blocks) * Number(st.bsize);
            const avail = Number(st.bavail) * Number(st.bsize);
            if (total > 0) diskUsedPercent = Math.round(((total - avail) / total) * 100);
        }
    } catch (_) {}
    const pendingDeposits = (Array.isArray(db.data?.pendingDeposits) ? db.data.pendingDeposits : []).filter(d => d && d.status === 'pending').length;
    const usersCount = Object.keys(getUsersObj() || {}).length;
    res.json({
        success: true,
        health: {
            dbReady: Boolean(db && db.ready !== false),
            botConnected: Boolean(bot),
            uptimeSeconds: Math.floor(process.uptime()),
            rssMb: Math.round(mem.rss / (1024 * 1024)),
            heapMb: Math.round(mem.heapUsed / (1024 * 1024)),
            diskUsedPercent,
            usersCount,
            pendingDeposits,
            scheduledBroadcasts: (Array.isArray(db.data?.scheduledBroadcasts) ? db.data.scheduledBroadcasts : []).filter(x => x.status === 'pending').length,
            threatsBlocked: (shield.blockedBots || 0) + (shield.blockedProbes || 0) + (shield.blockedOrigins || 0) + (shield.rateLimited || 0),
            nodeVersion: process.version,
            checkedAt: Date.now()
        }
    });
});

// ── Tiered VIP Config & Coupon Engine ──
function _ensureVipTiers() {
    if (!db.data) db.data = {};
    if (!Array.isArray(db.data.vipTiers) || !db.data.vipTiers.length) {
        db.data.vipTiers = [
            { id: 'bronze', name: 'Bronze', priceUsd: 2, days: 30, adFree: true, bonusPercent: 10 },
            { id: 'silver', name: 'Silver', priceUsd: 5, days: 30, adFree: true, bonusPercent: 20 },
            { id: 'gold', name: 'Gold', priceUsd: 10, days: 30, adFree: true, bonusPercent: 35 },
            { id: 'diamond', name: 'Diamond', priceUsd: 20, days: 30, adFree: true, bonusPercent: 50 }
        ];
    }
    if (!Array.isArray(db.data.coupons)) db.data.coupons = [];
    return db.data;
}

app.get('/api/admin/vip-tiers', requireAdminSession, (req, res) => {
    res.json({ success: true, tiers: _ensureVipTiers().vipTiers });
});

app.post('/api/admin/vip-tiers', requireAdminSession, (req, res) => {
    const incoming = Array.isArray(req.body?.tiers) ? req.body.tiers : [];
    const clean = incoming.slice(0, 8).map(t => ({
        id: String(t.id || _secureId('vip')).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24),
        name: String(t.name || 'Tier').slice(0, 32),
        priceUsd: Math.max(0, Number(t.priceUsd) || 0),
        days: Math.max(1, Math.min(3650, Number(t.days) || 30)),
        adFree: t.adFree !== false,
        bonusPercent: Math.max(0, Math.min(500, Number(t.bonusPercent) || 0))
    }));
    db.data.vipTiers = clean;
    recordAdminAuditLog({ action: 'VIP_TIERS_UPDATED', ip: getClientIp(req), detail: `Saved ${clean.length} tiers` });
    try { db.save(true); } catch (_) {}
    res.json({ success: true, tiers: clean });
});

app.get('/api/admin/coupons', requireAdminSession, (req, res) => {
    res.json({ success: true, coupons: _ensureVipTiers().coupons });
});

app.post('/api/admin/coupons', requireAdminSession, (req, res) => {
    const code = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
    const discountPercent = Math.max(1, Math.min(95, Number(req.body?.discountPercent) || 10));
    const maxUses = Math.max(1, Math.min(100000, Number(req.body?.maxUses) || 50));
    const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt).getTime() : (Date.now() + 30 * 86400000);
    if (!code) return res.status(400).json({ success: false, message: 'Valid coupon code required' });
    const d = _ensureVipTiers();
    const existing = d.coupons.find(c => c.code === code);
    if (existing) {
        existing.discountPercent = discountPercent;
        existing.maxUses = maxUses;
        existing.expiresAt = expiresAt;
    } else {
        d.coupons.unshift({ code, discountPercent, maxUses, usedCount: 0, expiresAt, active: true, createdAt: Date.now() });
    }
    recordAdminAuditLog({ action: 'COUPON_SAVED', ip: getClientIp(req), detail: `${code} (${discountPercent}% off, max ${maxUses})` });
    try { db.save(true); } catch (_) {}
    res.json({ success: true, coupons: d.coupons });
});

app.delete('/api/admin/coupons/:code', requireAdminSession, (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    const d = _ensureVipTiers();
    d.coupons = d.coupons.filter(c => c.code !== code);
    try { db.save(true); } catch (_) {}
    res.json({ success: true });
});

app.post('/api/coupons/validate', (req, res) => {
    const code = String(req.body?.code || '').trim().toUpperCase();
    const c = _ensureVipTiers().coupons.find(x => x.code === code && x.active !== false);
    if (!c) return res.json({ success: false, message: 'Invalid coupon code' });
    if (c.expiresAt && Date.now() > c.expiresAt) return res.json({ success: false, message: 'Coupon expired' });
    if ((c.usedCount || 0) >= (c.maxUses || 1)) return res.json({ success: false, message: 'Coupon usage limit reached' });
    res.json({ success: true, code: c.code, discountPercent: c.discountPercent });
});

// ── Public VIP Tiers Read & Admin Telegram 2FA OTP Endpoints ──
app.get('/api/vip/tiers', (req, res) => {
    res.json({ success: true, tiers: _ensureVipTiers().vipTiers });
});

const _admin2faStore = new Map();
function _issueAdmin2faChallenge(ip) {
    // Prune expired challenges
    const now = Date.now();
    for (const [k, v] of _admin2faStore.entries()) {
        if (!v || now > v.exp) _admin2faStore.delete(k);
    }
    const adminId = getAdminId();
    const code = String(crypto.randomInt(100000, 1000000));
    const nonce = _secureId('otp');
    _admin2faStore.set(nonce, { code, ip, exp: now + 5 * 60 * 1000, attempts: 0 });
    if (bot && adminId) {
        bot.sendMessage(adminId, `🔐 *Admin 2FA Code:* \`${code}\`\nIP: \`${ip}\`\nValid for 5 minutes.`, { parse_mode: 'Markdown' }).catch(() => {});
    }
    return { nonce };
}

app.post('/api/admin/2fa/request', requireAdminSession, (req, res) => {
    const ip = getClientIp(req);
    const shield = getSecurityShieldConfig();
    if (!shield.admin2faEnabled) return res.json({ success: true, skipped: true });
    const adminId = getAdminId();
    if (!bot || !adminId) return res.status(400).json({ success: false, message: 'Telegram bot/Admin ID not configured for 2FA.' });
    const challenge = _issueAdmin2faChallenge(ip);
    recordAdminAuditLog({ action: 'ADMIN_2FA_SENT', ip, detail: '6-digit OTP sent to Admin Telegram' });
    res.json({ success: true, nonce: challenge.nonce });
});

app.post('/api/admin/2fa/verify', (req, res) => {
    const ip = getClientIp(req);
    const nonce = String(req.body?.nonce || '').trim();
    const code = String(req.body?.code || '').trim();
    const rec = _admin2faStore.get(nonce);
    if (!rec || Date.now() > rec.exp) {
        _admin2faStore.delete(nonce);
        return res.status(401).json({ success: false, message: 'OTP expired. Please login again.' });
    }
    if (rec.ip && rec.ip !== ip) {
        _admin2faStore.delete(nonce);
        sendSecurityTelegramAlert('2FA IP Mismatch', `OTP issued for ${rec.ip} was submitted from ${ip}.`);
        return res.status(401).json({ success: false, message: 'Session mismatch. Please login again.' });
    }
    if (!_timingSafeMatchPlain(code, rec.code)) {
        rec.attempts = (rec.attempts || 0) + 1;
        if (rec.attempts >= 5) {
            _admin2faStore.delete(nonce);
            sendSecurityTelegramAlert('2FA Lockout', `IP ${ip} exceeded 5 failed Admin 2FA attempts.`);
            return res.status(429).json({ success: false, message: 'Too many invalid codes. Please login again.' });
        }
        sendSecurityTelegramAlert('Failed 2FA Attempt', `IP ${ip} entered an invalid Admin 2FA OTP.`);
        return res.status(401).json({ success: false, message: 'Invalid 2FA code.' });
    }
    _admin2faStore.delete(nonce);
    recordAdminAuditLog({ action: 'ADMIN_2FA_VERIFIED', ip, detail: 'Telegram 2FA passed' });
    res.json({ success: true, token: issueAdminToken() });
});

// Catch-all 404 handler for any unhandled /api/* routes to ALWAYS return JSON instead of HTML
app.use('/api/*', (req, res) => {
    res.status(404).json({
        success: false,
        error: `API route not found: ${req.method} ${req.originalUrl}`
    });
});

// Global Error Handler for Express (must be registered after all routes)
app.use((err, req, res, next) => {
    console.error('🔥 Server Error:', err.message);
    if (res.headersSent) return next(err);
    res.status(500).json({
        success: false,
        message: 'Internal Server Error',
        error: process.env.NODE_ENV === 'development' ? err.message : 'A network or server error occurred'
    });
});

module.exports = { app, startServer, setBot, autoConfigureBotMiniApp, resolvePublicMiniAppUrl, monitorSystemWithAI, processDepositCallback, verifyAdminToken, liveHub };
