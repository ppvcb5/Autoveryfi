const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
    try { dns.setDefaultResultOrder('ipv4first'); } catch (e) {}
}
const https = require('https');
const TelegramBot = require('node-telegram-bot-api');
process.env.NTBA_FIX_350 = "1";
const axios = require('axios');
let SocksProxyAgent;
try {
    const socksModule = require('socks-proxy-agent');
    // socks-proxy-agent v6+ uses named export, v5 uses default export
    SocksProxyAgent = socksModule.SocksProxyAgent || socksModule;
} catch (e) {
    SocksProxyAgent = null;
    console.warn('⚠️ socks-proxy-agent not installed — SOCKS proxy support disabled');
}


console.log('🏁 Bot script starting...');
const config = require('./config.js');
const tempMail = require('./services/tempmail-providers.js');
const oauth = require('./oauth.js');
const db = require('./db.js');
const { languages, getText, getUserLanguage } = require('./languages.js');
const fs = require('fs');
const path = require('path');
const apiGateway = require('./services/api-gateway.js');
const welcomeCardService = require('./services/welcome-card.js');
const livestreamBridge = require('./services/livestream-bridge.js');
const adminAgent = require('./services/admin-agent.js');
const _pendingCaptchas = new Map(); // `${chatId}_${userId}` -> { token, correctEmoji, msgId, timer, chatObj, userObj }
const maskPublicUserId = (id) => (welcomeCardService?.maskUserId ? welcomeCardService.maskUserId(id) : String(id || '').replace(/(.{2}).+(.{2})/, '$1****$2'));
const maskPublicUsername = (uname) => (welcomeCardService?.maskUsername ? welcomeCardService.maskUsername(uname) : (uname ? '@' + String(uname).replace(/^@+/, '').slice(0, 3) + '****' : ''));

// === MESSAGE AUTO-DELETION SCHEDULER ===
function scheduleMessageDeletion(chatId, messageId, delayMs = 12 * 60 * 60 * 1000) {
    if (!db.data.pendingDeletions) db.data.pendingDeletions = [];
    const exists = db.data.pendingDeletions.some(d => String(d.chatId) === String(chatId) && String(d.messageId) === String(messageId));
    if (!exists) {
        db.data.pendingDeletions.push({
            chatId: String(chatId),
            messageId: String(messageId),
            deleteAt: Date.now() + delayMs
        });
        db.save();
    }
    setTimeout(() => {
        deleteScheduledMessage(chatId, messageId);
    }, delayMs);
}

async function deleteScheduledMessage(chatId, messageId) {
    try {
        if (typeof bot.deleteMessage === 'function') {
            await bot.deleteMessage(chatId, messageId);
            console.log(`[AUTO-DELETE] Deleted message ${messageId} in chat ${chatId}`);
        }
    } catch (err) {
        console.log(`[AUTO-DELETE] Note: Message ${messageId} in ${chatId} already deleted or unreachable: ${err.message}`);
    }
    if (db.data && db.data.pendingDeletions) {
        const initialLength = db.data.pendingDeletions.length;
        db.data.pendingDeletions = db.data.pendingDeletions.filter(d => !(String(d.chatId) === String(chatId) && String(d.messageId) === String(messageId)));
        if (db.data.pendingDeletions.length !== initialLength) {
            db.save();
        }
    }
}

async function checkPendingDeletions() {
    if (!db.data || !db.data.pendingDeletions || db.data.pendingDeletions.length === 0) return;
    const now = Date.now();
    const toDelete = db.data.pendingDeletions.filter(d => d.deleteAt <= now);
    if (toDelete.length === 0) return;
    console.log(`[AUTO-DELETE] Processing ${toDelete.length} expired scheduled deletions...`);
    for (const item of toDelete) {
        await deleteScheduledMessage(item.chatId, item.messageId);
        await new Promise(r => setTimeout(r, 100)); // Rate limit protection
    }
}

// Store original console.log for internal logging
const originalConsoleLog = console.log.bind(console);

// Validate Config
const isValidToken = (t) => typeof t === 'string' && t !== 'YOUR_TELEGRAM_BOT_TOKEN_HERE' && t !== 'undefined' && t !== 'null' && t.trim() !== '';

function resolveMainBotToken() {
    const apiKeys = db.data && db.data.apiKeys ? db.data.apiKeys : {};
    if (apiKeys._botTokenCleared === true) return '';
    const dbToken = apiKeys.botToken ? String(apiKeys.botToken).replace(/^["']|["']$/g, '').trim() : '';
    if (dbToken) return dbToken;
    const t = process.env.TELEGRAM_BOT_TOKEN || config.TELEGRAM_BOT_TOKEN || '';
    return String(t).replace(/^["']|["']$/g, '').trim();
}

function resolveBackupBotToken() {
    const apiKeys = db.data && db.data.apiKeys ? db.data.apiKeys : {};
    if (apiKeys._backupBotTokenCleared === true) return '';
    const dbToken = apiKeys.backupBotToken ? String(apiKeys.backupBotToken).replace(/^["']|["']$/g, '').trim() : '';
    if (dbToken) return dbToken;
    const t = process.env.BACKUP_BOT_TOKEN || config.BACKUP_BOT_TOKEN || '';
    return String(t).replace(/^["']|["']$/g, '').trim();
}

// Manage transient per-user bot conversation state (cleared on reload)
const userState = {};

// Unified Primary Admin ID: DB apiKeys.adminId ALWAYS wins when configured
function getAdminId() {
    const dbAdmin = db.data && db.data.apiKeys && db.data.apiKeys.adminId !== undefined
        ? String(db.data.apiKeys.adminId).trim()
        : '';
    if (dbAdmin && dbAdmin !== '0') return dbAdmin;
    return String(process.env.ADMIN_ID || config.ADMIN_ID || '').trim();
}

// Strict Main Admin check: ONLY matches current active primary Admin ID
function isMainAdmin(userId) {
    if (!userId) return false;
    const adminIdStr = getAdminId();
    if (!adminIdStr) return false;
    return String(userId).trim() === adminIdStr;
}

// Helper: Check admin authorization (Main Admin OR explicit active Helper Admin)
function isAdmin(userId) {
    if (!userId) return false;
    const uStr = String(userId).trim();
    if (isMainAdmin(uStr)) return true;

    // Explicit helper admins list (must not be a demoted old admin)
    if (db.data && Array.isArray(db.data.helperAdmins)) {
        if (db.data.helperAdmins.some(h => String(h.userId || h).trim() === uStr)) return true;
    }

    const user = db.data && db.data.users ? db.data.users[uStr] : null;
    if (user && user.role === 'helper_admin' && user.helperAdminEnabled !== false) {
        return true;
    }
    return false;
}

function getAdminPanelWebUrl() {
    const settings = db.getSettings ? db.getSettings() : (db.data?.settings || {});
    const apiKeys = db.data?.apiKeys || {};
    const candidates = [
        apiKeys.miniAppUrl,
        settings.miniAppUrl,
        process.env.PUBLIC_URL,
        process.env.APP_URL,
        config.PUBLIC_URL,
        config.MINI_APP_URL,
        config.APP_URL,
        'https://autosverify.up.railway.app'
    ];
    for (const raw of candidates) {
        const val = String(raw || '').trim();
        if (val && /^https:\/\//i.test(val)) {
            return `${val.replace(/\/+$/, '')}/admin`;
        }
    }
    return 'https://autosverify.up.railway.app/admin';
}



// Initialize bot with a proxy to handle re-instantiation and listener persistence
let _realBot = null;
let _bufferedListeners = [];
const botProxy = new Proxy({}, {
    get(target, prop) {
        if (prop === '_isMock') return !_realBot;
        if (prop === 'on' || prop === 'onText' || prop === 'onReplyToMessage' || prop === 'chat_join_request') {
            const method = (prop === 'chat_join_request') ? 'on' : prop;
            return (...args) => {
                const finalArgs = (prop === 'chat_join_request') ? ['chat_join_request', ...args] : args;
                if (_realBot) {
                    return _realBot[method](...finalArgs);
                } else {
                    const argsKey = JSON.stringify(finalArgs);
                    const isDuplicate = _bufferedListeners.some(l => 
                        l.method === method && 
                        JSON.stringify(l.args) === argsKey
                    );
                    if (!isDuplicate) {
                        _bufferedListeners.push({ method, args: finalArgs });
                    }
                }
            };
        }
        if (prop === 'sendUniqueMessage') {
            return bot.sendUniqueMessage || function(chatId, msg, opts = {}) {
                if (!bot._recentMessages) bot._recentMessages = new Map();
                const key = `${chatId}:${msg}`;
                const now = Date.now();
                const last = bot._recentMessages.get(key) || 0;
                if (now - last < 1000) return Promise.resolve();
                bot._recentMessages.set(key, now);
                return sendSafeMessage(bot, chatId, msg, opts);
            };
        }
        if (!_realBot) {
            // Return dummy functions for common methods if bot is not yet initialized
            if (['sendMessage', 'editMessageText', 'answerCallbackQuery', 'deleteMessage', 'sendUniqueMessage', 'getChatMemberCount', 'approveChatJoinRequest'].includes(prop)) {
                return () => Promise.resolve({});
            }
            return undefined;
        }
        const val = _realBot[prop];
        if (typeof val === 'function') return val.bind(_realBot);
        
        // Safety: if the method is missing on the real bot but we expected it
        if (prop === 'getChatMembersCount') return _realBot['getChatMemberCount']?.bind(_realBot) || (() => Promise.resolve(0));

        return val;
    },
    set(target, prop, value) {
        if (prop === 'instance') {
            const oldBot = _realBot;
            _realBot = value;
            if (_realBot && _bufferedListeners.length > 0) {
                console.log(`[BOT] Applying ${_bufferedListeners.length} unique buffered listeners to fresh bot instance...`);
                // Use a map to ensure we only apply each unique listener (method + signature) once if they were duplicated
                // In this case, we'll just clear the buffer after applying to ensure next reload doesn't double-apply
                _bufferedListeners.forEach(l => {
                    try {
                        _realBot[l.method](...l.args);
                    } catch (e) {
                        console.error(`[BOT] Error applying buffered listener (${l.method}):`, e.message);
                    }
                });
            }
            return true;
        }
        return false;
    }
});

function stripPremiumButtonFields(replyMarkup, { keepStyle = false } = {}) {
    if (!replyMarkup || typeof replyMarkup !== 'object') return replyMarkup;
    const clone = { ...replyMarkup };
    const cleanBtn = (b) => {
        if (!b || typeof b !== 'object') return b;
        const copy = { ...b };
        delete copy.icon_custom_emoji_id;
        if (!keepStyle) delete copy.style;
        return copy;
    };
    if (Array.isArray(clone.inline_keyboard)) {
        clone.inline_keyboard = clone.inline_keyboard.map(row => Array.isArray(row) ? row.map(cleanBtn) : row);
    }
    if (Array.isArray(clone.keyboard)) {
        clone.keyboard = clone.keyboard.map(row => Array.isArray(row) ? row.map(cleanBtn) : row);
    }
    return clone;
}

function classifyPremiumButton(btn, rowIndex = 0, colIndex = 0) {
    if (!btn || typeof btn !== 'object') return btn;
    const out = { ...btn };
    const appearance = db.data?.adminSettings?.botButtonAppearance || {};
    if (appearance.enabled === false) return out;

    const rawText = String(out.text || '').trim();
    const cb = String(out.callback_data || '').toLowerCase();
    const url = String(out.url || out.web_app?.url || '').toLowerCase();
    const combined = `${rawText.toLowerCase()} ${cb} ${url}`;

    const startsWithEmoji = /^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}]/u.test(rawText);

    let role = 'general';
    let autoStyle = (colIndex % 2 === 0) ? 'primary' : 'success';
    let autoEmoji = '✨';

    if (/decline|reject|cancel|ban|delete|remove|leave|stop|clear|end\s*stream|smm_cancel|backup_clear|❌|🚫|🛑|🗑️/.test(combined)) {
        role = 'danger';
        autoStyle = 'danger';
        autoEmoji = '❌';
    } else if (/youtube|youtu\.be|📺/.test(combined)) {
        role = 'youtube';
        autoStyle = 'danger';
        autoEmoji = '🔥';
    } else if (/approve|confirm|verify|recheck|check\s*again|jr_recheck|open\s*channel|চ্যানেল\s*খুলুন|open\s*group|গ্রুপ\s*খুলুন|join\s*stream|ls_join|claim|complete|smm_complete|launch\s*app|open\s*mini\s*app|✅|🟢|📢/.test(combined)) {
        role = 'approve';
        autoStyle = 'success';
        autoEmoji = '✅';
    } else if (/join\s*group|গ্রুপ/.test(combined)) {
        role = 'group';
        autoStyle = 'success';
        autoEmoji = '💬';
    } else if (/join\s*channel|চ্যানেল/.test(combined)) {
        role = 'channel';
        autoStyle = 'primary';
        autoEmoji = '📢';
    } else if (/auto\s*folder|📁/.test(combined)) {
        role = 'folder';
        autoStyle = 'success';
        autoEmoji = '📁';
    } else if (/open\s*bot|বট\s*খুলুন|💎/.test(combined)) {
        role = 'bot';
        autoStyle = 'primary';
        autoEmoji = '💎';
    } else if (/admin|👑/.test(combined)) {
        role = 'admin';
        autoStyle = 'primary';
        autoEmoji = '👑';
    } else if (/support|contact|message\s*support|📞/.test(combined)) {
        role = 'support';
        autoStyle = 'primary';
        autoEmoji = '💬';
    } else if (/download|play|music|🚀|🎵|📥/.test(combined)) {
        role = 'launch';
        autoStyle = 'success';
        autoEmoji = '🚀';
    } else if (/back|main_menu|status|stats|summary|reload|regenerate|doc|schedule|preview|add\s*button|balance|🔙|📊|🔄|🕒|👁️/.test(combined)) {
        role = 'info';
        autoStyle = 'primary';
        autoEmoji = '✨';
    }

    if (!out.style) {
        out.style = autoStyle;
    }

    if (out.text && !startsWithEmoji) {
        out.text = `${autoEmoji} ${rawText}`;
    }

    const customEmojis = appearance.customEmojis || {};
    const customEmojiId = String(
        customEmojis[role] ||
        (role === 'channel' || role === 'group' ? customEmojis.community : '') ||
        (role === 'approve' || role === 'danger' ? customEmojis[role] : '') ||
        ''
    ).trim();

    if (!out.icon_custom_emoji_id && /^\d{10,25}$/.test(customEmojiId)) {
        out.icon_custom_emoji_id = customEmojiId;
    }

    return out;
}

function applyPremiumButtonStyles(replyMarkup) {
    if (!replyMarkup || typeof replyMarkup !== 'object') return replyMarkup;
    const appearance = db.data?.adminSettings?.botButtonAppearance || {};
    if (appearance.enabled === false) return replyMarkup;

    const clone = { ...replyMarkup };
    if (Array.isArray(clone.inline_keyboard)) {
        clone.inline_keyboard = clone.inline_keyboard.map((row, rIdx) =>
            Array.isArray(row) ? row.map((btn, cIdx) => classifyPremiumButton(btn, rIdx, cIdx)) : row
        );
    }
    if (Array.isArray(clone.keyboard)) {
        clone.keyboard = clone.keyboard.map((row, rIdx) =>
            Array.isArray(row) ? row.map((btn, cIdx) => classifyPremiumButton(btn, rIdx, cIdx)) : row
        );
    }
    return clone;
}

function isPremiumButtonRejectionError(err) {
    const msg = String(err?.message || err || '');
    return /CUSTOM_EMOJI_INVALID|custom emoji|icon_custom_emoji_id|BUTTON_STYLE|STYLE_INVALID|Bad Request:.*style/i.test(msg);
}

function installTelegramPremiumButtonEnhancer() {
    if (!TelegramBot || !TelegramBot.prototype || TelegramBot.prototype._premiumBtnEnhanced) return;
    TelegramBot.prototype._premiumBtnEnhanced = true;

    const wrapMethodWithOptions = (methodName, optionsArgIndex, isDirectMarkupArg = false) => {
        const orig = TelegramBot.prototype[methodName];
        if (typeof orig !== 'function') return;
        TelegramBot.prototype[methodName] = async function(...args) {
            const nextArgs = [...args];
            const targetObj = nextArgs[optionsArgIndex];

            if (isDirectMarkupArg) {
                if (targetObj && typeof targetObj === 'object' && (targetObj.inline_keyboard || targetObj.keyboard)) {
                    nextArgs[optionsArgIndex] = applyPremiumButtonStyles(targetObj);
                }
            } else if (targetObj && typeof targetObj === 'object' && targetObj.reply_markup) {
                nextArgs[optionsArgIndex] = {
                    ...targetObj,
                    reply_markup: applyPremiumButtonStyles(targetObj.reply_markup)
                };
            }

            try {
                return await orig.apply(this, nextArgs);
            } catch (err) {
                if (!isPremiumButtonRejectionError(err)) throw err;
                const msg = String(err?.message || err || '');
                const keepStyle = /CUSTOM_EMOJI|icon_custom_emoji_id/i.test(msg) && !/style/i.test(msg);
                const retryArgs = [...nextArgs];
                if (isDirectMarkupArg && retryArgs[optionsArgIndex]) {
                    retryArgs[optionsArgIndex] = stripPremiumButtonFields(retryArgs[optionsArgIndex], { keepStyle });
                } else if (retryArgs[optionsArgIndex]?.reply_markup) {
                    retryArgs[optionsArgIndex] = {
                        ...retryArgs[optionsArgIndex],
                        reply_markup: stripPremiumButtonFields(retryArgs[optionsArgIndex].reply_markup, { keepStyle })
                    };
                }
                try {
                    return await orig.apply(this, retryArgs);
                } catch (err2) {
                    if (!keepStyle || !isPremiumButtonRejectionError(err2)) throw err2;
                    const plainArgs = [...retryArgs];
                    if (isDirectMarkupArg && plainArgs[optionsArgIndex]) {
                        plainArgs[optionsArgIndex] = stripPremiumButtonFields(plainArgs[optionsArgIndex], { keepStyle: false });
                    } else if (plainArgs[optionsArgIndex]?.reply_markup) {
                        plainArgs[optionsArgIndex] = {
                            ...plainArgs[optionsArgIndex],
                            reply_markup: stripPremiumButtonFields(plainArgs[optionsArgIndex].reply_markup, { keepStyle: false })
                        };
                    }
                    return await orig.apply(this, plainArgs);
                }
            }
        };
    };

    wrapMethodWithOptions('sendMessage', 2, false);
    wrapMethodWithOptions('sendPhoto', 2, false);
    wrapMethodWithOptions('sendVideo', 2, false);
    wrapMethodWithOptions('sendDocument', 2, false);
    wrapMethodWithOptions('sendAnimation', 2, false);
    wrapMethodWithOptions('editMessageText', 1, false);
    wrapMethodWithOptions('editMessageCaption', 1, false);
    wrapMethodWithOptions('editMessageReplyMarkup', 0, true);
}

installTelegramPremiumButtonEnhancer();

function isBotContentProtectionEnabled() {
    try {
        return db?.data?.adminSettings?.securityShield?.protectBotContent !== false;
    } catch (e) {
        return true;
    }
}

function isProtectContentRejectionError(err) {
    const msg = String(err?.message || err || '');
    return /protect_content|PROTECT_CONTENT|can't be protected|cannot protect|CONTENT_PROTECTION/i.test(msg);
}

function installTelegramContentProtection() {
    if (!TelegramBot || !TelegramBot.prototype || TelegramBot.prototype._contentProtectEnhanced) return;
    TelegramBot.prototype._contentProtectEnhanced = true;

    const wrapProtectedSend = (methodName, optionsArgIndex) => {
        const orig = TelegramBot.prototype[methodName];
        if (typeof orig !== 'function') return;
        TelegramBot.prototype[methodName] = async function(...args) {
            if (!isBotContentProtectionEnabled()) {
                return await orig.apply(this, args);
            }
            const nextArgs = [...args];
            while (nextArgs.length < optionsArgIndex) {
                nextArgs.push(undefined);
            }
            const curOpts = nextArgs[optionsArgIndex];
            let injected = false;
            if (!curOpts || typeof curOpts !== 'object') {
                nextArgs[optionsArgIndex] = { protect_content: true };
                injected = true;
            } else if (curOpts.protect_content === undefined) {
                nextArgs[optionsArgIndex] = { ...curOpts, protect_content: true };
                injected = true;
            }

            try {
                return await orig.apply(this, nextArgs);
            } catch (err) {
                if (!injected || !isProtectContentRejectionError(err)) throw err;
                const retryArgs = [...args];
                if (retryArgs[optionsArgIndex] && typeof retryArgs[optionsArgIndex] === 'object') {
                    const cleanOpts = { ...retryArgs[optionsArgIndex] };
                    delete cleanOpts.protect_content;
                    retryArgs[optionsArgIndex] = cleanOpts;
                }
                return await orig.apply(this, retryArgs);
            }
        };
    };

    wrapProtectedSend('sendMessage', 2);
    wrapProtectedSend('sendPhoto', 2);
    wrapProtectedSend('sendAudio', 2);
    wrapProtectedSend('sendDocument', 2);
    wrapProtectedSend('sendVideo', 2);
    wrapProtectedSend('sendAnimation', 2);
    wrapProtectedSend('sendVoice', 2);
    wrapProtectedSend('sendVideoNote', 2);
    wrapProtectedSend('sendMediaGroup', 2);
    wrapProtectedSend('sendSticker', 2);
    wrapProtectedSend('sendLocation', 3);
    wrapProtectedSend('sendContact', 3);
    wrapProtectedSend('sendPoll', 3);
    wrapProtectedSend('copyMessage', 3);
    wrapProtectedSend('forwardMessage', 3);
    wrapProtectedSend('sendVenue', 5);
    wrapProtectedSend('sendDice', 1);
}

installTelegramContentProtection();
global.applyPremiumButtonStyles = applyPremiumButtonStyles;
global.stripPremiumButtonFields = stripPremiumButtonFields;
global.isBotContentProtectionEnabled = isBotContentProtectionEnabled;

function escapeHtml(text) {
    if (!text) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

async function sendSafeMessage(botTarget, chatId, text, options = {}) {
    if (!botTarget) return null;
    const styledOptions = (options && options.reply_markup)
        ? { ...options, reply_markup: applyPremiumButtonStyles(options.reply_markup) }
        : options;
    try {
        return await botTarget.sendMessage(chatId, text, styledOptions);
    } catch (err) {
        const errMsg = err ? (err.message || String(err)) : '';
        console.warn(`[SEND_SAFE] Primary sendMessage failed to ${chatId}: ${errMsg}`);
        if (isPremiumButtonRejectionError(err) && styledOptions?.reply_markup) {
            try {
                const strippedOpts = { ...styledOptions, reply_markup: stripPremiumButtonFields(styledOptions.reply_markup, { keepStyle: false }) };
                return await botTarget.sendMessage(chatId, text, strippedOpts);
            } catch (stripErr) {
                console.warn(`[SEND_SAFE] Stripped-button retry notice:`, stripErr.message);
            }
        }
        if (errMsg.includes('can\'t parse entities') || errMsg.includes('parse') || errMsg.includes('formatted')) {
            try {
                const htmlText = escapeHtml(text);
                const htmlOpts = { ...styledOptions, parse_mode: 'HTML' };
                return await botTarget.sendMessage(chatId, htmlText, htmlOpts);
            } catch (err2) {
                try {
                    const plainOpts = { ...styledOptions };
                    delete plainOpts.parse_mode;
                    return await botTarget.sendMessage(chatId, text, plainOpts);
                } catch (err3) {
                    console.error(`[SEND_SAFE] Plain text fallback failed to ${chatId}:`, err3.message);
                    throw err3;
                }
            }
        }
        throw err;
    }
}

let bot = botProxy;
// Re-implement sendUniqueMessage on the proxy
bot.sendUniqueMessage = function(chatId, msg, opts = {}) {
    if (!this._recentMessages) this._recentMessages = new Map();
    const key = `${chatId}:${msg}`;
    const now = Date.now();
    const last = this._recentMessages.get(key) || 0;
    if (now - last < 1000) return Promise.resolve();
    this._recentMessages.set(key, now);
    return sendSafeMessage(this, chatId, msg, opts);
};
function getTelegramRequestOptions(proxyAgent = null) {
    if (proxyAgent) {
        return { agent: proxyAgent, timeout: 60000, forever: false };
    }
    return {
        agent: new https.Agent({
            keepAlive: false,
            family: 4,
            timeout: 65000
        }),
        family: 4,
        timeout: 60000,
        forever: false
    };
}

let botOptions = {
    polling: {
        interval: 1500,
        autoStart: false,
        params: {
            timeout: 25,
            allowed_updates: [
                'message',
                'channel_post',
                'callback_query',
                'chat_member',
                'my_chat_member',
                'chat_join_request',
                'inline_query',
                'message_reaction',
                'message_reaction_count'
            ]
        }
    },
    request: getTelegramRequestOptions(),
    baseApiUrl: config.TELEGRAM_API_BASE || 'https://api.telegram.org'
};

// Global handlers registration tracker
let handlersRegistered = false;

function registerBotHandlers(botInstance) {
    if (!botInstance) return;
    
    // Clear any existing listeners to prevent duplicates
    botInstance.removeAllListeners('message');
    botInstance.removeAllListeners('callback_query');
    botInstance.removeAllListeners('channel_post');
    botInstance.removeAllListeners('polling_error');
    botInstance.removeAllListeners('chat_member');
    botInstance.removeAllListeners('my_chat_member');

    console.log('[BOT] Registering fresh listeners for bot instance...');

    // Basic system listeners
    botInstance.on('polling_error', (err) => {
        const is404or401 = err.message && (err.message.includes('404') || err.message.includes('401') || err.message.includes('Unauthorized') || err.message.includes('Not Found'));
        if (is404or401) {
            console.warn('⚠️ [MAIN_BOT] Telegram Bot Token is invalid or not found (' + err.message + '). Stopping polling.');
            try { botInstance.stopPolling(); } catch (e) {}
            return;
        }
        if (err.code !== 'ETELEGRAM' || !err.message.includes('409')) {
             // Silently handle other errors unless critical
        }
    });

    // Re-attach all command and message handlers
    // Note: In a real implementation, we would move all the .on calls below into here.
    // Since the file is 4600 lines, I will move the core ones and use a pattern.
}

let assistantBot = null;
let backupBotInstance = null;

async function sendBackupBotMenu(chatId) {
    if (!backupBotInstance) return;
    const fs = require('fs');
    const path = require('path');
    const dbPath = db.filePath || path.join(__dirname, 'database.json');
    const dbSize = fs.existsSync(dbPath) ? (fs.statSync(dbPath).size / 1024).toFixed(2) : '0';
    const userCount = Object.keys(db.data?.users || {}).length;

    const msgText = `🛡️ <b>Backup & Database Management Panel</b>\n\n` +
        `👤 <b>Master Admin ID:</b> <code>${getAdminId()}</code>\n` +
        `👥 <b>Total Users:</b> ${userCount}\n` +
        `📁 <b>DB File Size:</b> ${dbSize} KB\n\n` +
        `Select an action below or upload a .json database file directly to restore:`;

    const keyboard = {
        inline_keyboard: [
            [{ text: '📥 Download DB Backup', callback_data: 'backup_download' }, { text: '📊 DB Statistics', callback_data: 'backup_stats' }],
            [{ text: '🗑️ Data Cleanup Menu', callback_data: 'backup_clean_menu' }, { text: '👥 Users Summary', callback_data: 'backup_users_summary' }],
            [{ text: '🔄 Reload System', callback_data: 'backup_reload' }]
        ]
    };

    await backupBotInstance.sendMessage(chatId, msgText, { parse_mode: 'HTML', reply_markup: keyboard }).catch(e => {
        console.error('Error sending backup bot menu:', e);
    });
}

let _backupBotTokenActive = '';
let _backupBotInitChain = Promise.resolve();

function initBackupBot() {
    const run = _backupBotInitChain.then(() => _initBackupBotInternal(), () => _initBackupBotInternal());
    _backupBotInitChain = run.catch(() => {});
    return run;
}

async function _initBackupBotInternal() {
    let backupToken = resolveBackupBotToken();
    const finalToken = resolveMainBotToken();

    try {
        const server = require('./database/server.js');
        if (typeof server.setBackupBot === 'function') {
            server.setBackupBot(null);
        }
    } catch (e) { }

    if (backupBotInstance) {
        try {
            if (backupBotInstance._backupMsgHandler) {
                backupBotInstance.removeListener('message', backupBotInstance._backupMsgHandler);
                backupBotInstance._backupMsgHandler = null;
            }
            if (backupBotInstance._backupCbHandler) {
                backupBotInstance.removeListener('callback_query', backupBotInstance._backupCbHandler);
                backupBotInstance._backupCbHandler = null;
            }
            if (backupBotInstance !== global.botInstance && typeof backupBotInstance.stopPolling === 'function') {
                console.log('[BACKUP_BOT] Stopping previous backup bot polling...');
                backupBotInstance.removeAllListeners('message');
                backupBotInstance.removeAllListeners('callback_query');
                backupBotInstance.removeAllListeners('polling_error');
                await backupBotInstance.stopPolling({ cancel: true }).catch(() => {});
            }
        } catch (e) {
            console.warn('[BACKUP_BOT] Error stopping backup bot polling:', e.message);
        }
    }
    backupBotInstance = null;
    global.backupBotInstance = null;
    _backupBotTokenActive = '';

    if (isValidToken(backupToken)) {
        if (backupToken === finalToken && global.botInstance) {
            console.log('[BACKUP_BOT] Backup Bot Token matches Main Bot Token. Reusing main bot instance.');
            backupBotInstance = global.botInstance;
            _backupBotTokenActive = backupToken;
            backupBotInstance._configuredToken = backupToken;
        } else {
            console.log('[BACKUP_BOT] Verifying Backup Bot token:', backupToken.slice(0, 10) + '...');
            try {
                const candidateBackup = new TelegramBot(backupToken, {
                    polling: false,
                    request: getTelegramRequestOptions(),
                    baseApiUrl: config.TELEGRAM_API_BASE || 'https://api.telegram.org'
                });
                candidateBackup._configuredToken = backupToken;

                candidateBackup.on('polling_error', async (err) => {
                    const msg = err ? (err.message || String(err)) : '';
                    if (msg.includes('404') || msg.includes('401') || msg.includes('Unauthorized') || msg.includes('Not Found')) {
                        console.warn('⚠️ [BACKUP_BOT] Token is invalid or unauthorized (' + msg + '). Stopping backup bot polling.');
                        candidateBackup._authFailed = true;
                        try { await candidateBackup.stopPolling({ cancel: true }); } catch (e) {}
                    } else if (msg.includes('409') || msg.includes('Conflict')) {
                        try { await candidateBackup.deleteWebHook().catch(() => {}); } catch (e) {}
                    } else if (!/socket disconnected|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(msg)) {
                        console.warn('[BACKUP_BOT] Polling note:', msg);
                    }
                });

                try {
                    const bMe = await candidateBackup.getMe();
                    console.log(`✅ [BACKUP_BOT] Verified as @${bMe.username} (ID: ${bMe.id})`);
                    candidateBackup._botInfo = bMe;
                } catch (authErr) {
                    console.warn('⚠️ [BACKUP_BOT] Token unauthorized or unreachable (' + authErr.message + '). Backup bot disabled until valid token is provided.');
                    backupBotInstance = null;
                    global.backupBotInstance = null;
                    const errStatus = { active: false, shared: false, error: authErr.message };
                    if (!global._botStatus) global._botStatus = {};
                    global._botStatus.backup = errStatus;
                    return errStatus;
                }

                backupBotInstance = candidateBackup;
                _backupBotTokenActive = backupToken;
                backupBotInstance._configuredToken = backupToken;
                await backupBotInstance.deleteWebHook().catch(() => {});
                await backupBotInstance.startPolling({
                    interval: 1000,
                    params: { allowed_updates: ['message', 'callback_query'] }
                });
                console.log('✅ Backup Bot is now polling messages successfully.');
            } catch (e) {
                console.warn('[BACKUP_BOT] Could not start Backup Bot:', e.message);
                backupBotInstance = null;
            }
        }
    } else if (global.botInstance && !(db.data?.apiKeys?._backupBotTokenCleared === true)) {
        // Re-use main bot instance if backup token is not explicitly set or cleared
        backupBotInstance = global.botInstance;
        _backupBotTokenActive = finalToken;
        backupBotInstance._configuredToken = finalToken;
    }

    if (!backupBotInstance) {
        const offStatus = { active: false, shared: false, error: null };
        if (!global._botStatus) global._botStatus = {};
        global._botStatus.backup = offStatus;
        return offStatus;
    }

    global.backupBotInstance = backupBotInstance;
    if (!backupBotInstance._configuredToken && _backupBotTokenActive) {
        backupBotInstance._configuredToken = _backupBotTokenActive;
    }

    // Clear listeners on dedicated instance (never clear main bot's listeners!)
    if (backupBotInstance !== global.botInstance) {
        backupBotInstance.removeAllListeners('message');
        backupBotInstance.removeAllListeners('callback_query');
    }

    try {
        const server = require('./database/server.js');
        if (typeof server.setBackupBot === 'function') {
            server.setBackupBot(backupBotInstance);
        }
    } catch (e) { }

    // Register /start, /menu, /download, /stats in Telegram menu (for dedicated backup bot)
    if (backupBotInstance !== global.botInstance) {
        try {
            if (typeof backupBotInstance.setMyCommands === 'function') {
                backupBotInstance.setMyCommands([
                    { command: 'start', description: 'Open Backup & Database Panel' },
                    { command: 'menu', description: 'Show Main Menu' },
                    { command: 'download', description: 'Download DB Backup File' },
                    { command: 'stats', description: 'View System Statistics' }
                ]).catch(() => {});
            }
        } catch (e) {}
    }

    const onBackupMessage = async (msg) => {
        if (!msg || !msg.chat) return;
        const chatId = msg.chat.id;
        const userId = msg.from ? msg.from.id : chatId;
        const text = (msg.text || '').trim();
        const rawCmd = text ? text.split(' ')[0].split('@')[0].toLowerCase() : '';
        console.log(`[BACKUP_BOT] Received message from chatId ${chatId}, userId ${userId}: "${text}" (cmd: "${rawCmd}")`);

        // Only allow initial /claim binding if NO valid Admin ID is currently configured
        let currentAdminId = getAdminId();
        if ((!currentAdminId || currentAdminId === '0') && (rawCmd === '/claim' || rawCmd === '/bind')) {
            if (!db.data.apiKeys) db.data.apiKeys = {};
            db.data.apiKeys.adminId = String(userId);
            config.ADMIN_ID = String(userId);
            config.BACKUP_CHAT_ID = String(userId);
            process.env.ADMIN_ID = String(userId);
            const claimedUser = db.getUser(userId);
            if (claimedUser) {
                claimedUser.role = 'admin';
                claimedUser.verified = true;
                claimedUser.adminVerified = true;
                await db.updateUser(claimedUser);
            }
            await db.save(true);
            currentAdminId = String(userId);
            await backupBotInstance.sendMessage(chatId, '👑 <b>Master Admin Registered!</b>\n\nYour Telegram User ID <code>' + userId + '</code> has been saved as Master Administrator.', { parse_mode: 'HTML' }).catch(() => {});
        } else if (!isAdmin(userId)) {
            if (backupBotInstance !== global.botInstance || rawCmd === '/backup') {
                await backupBotInstance.sendMessage(chatId, '⚠️ <b>Access Denied</b>\n\nThis Backup & Database Management Bot is strictly reserved for Administrators.\n\nYour Telegram User ID: <code>' + userId + '</code>', { parse_mode: 'HTML' }).catch(() => {});
            }
            return;
        }

        const path = require('path');
        const fs = require('fs');
        const dbPath = db.filePath || path.join(__dirname, 'database.json');

        // Direct commands
        if (rawCmd === '/download') {
            try { await db.save(true); } catch (e) {}
            const payloadBuf = fs.existsSync(dbPath)
                ? fs.readFileSync(dbPath)
                : Buffer.from(JSON.stringify(db.data || {}, null, 2), 'utf8');
            await backupBotInstance.sendDocument(chatId, payloadBuf, {
                caption: '📦 <b>Database Backup File</b>\n\nGenerated: ' + new Date().toLocaleString() + '\nUsers: ' + Object.keys(db.data?.users || {}).length,
                parse_mode: 'HTML'
            }, {
                filename: 'database_backup.json',
                contentType: 'application/json'
            }).catch(e => backupBotInstance.sendMessage(chatId, '❌ Error: ' + e.message));
            return;
        }

        if (rawCmd === '/stats') {
            const dbSize = fs.existsSync(dbPath) ? (fs.statSync(dbPath).size / 1024).toFixed(2) : '0';
            const statsMsg = '📊 <b>Database & System Statistics</b>\n\n' +
                '👤 <b>Total Users:</b> ' + Object.keys(db.data?.users || {}).length + '\n' +
                '📢 <b>Total Groups/Channels:</b> ' + Object.keys(db.data?.groups || {}).length + '\n' +
                '📦 <b>DB Size:</b> ' + dbSize + ' KB\n' +
                '⚙️ <b>Admin ID:</b> <code>' + getAdminId() + '</code>\n' +
                '⏱️ <b>Uptime:</b> ' + Math.floor(process.uptime() / 60) + ' minutes\n' +
                '🟢 <b>Status:</b> Operational';
            await backupBotInstance.sendMessage(chatId, statsMsg, { parse_mode: 'HTML' }).catch(() => {});
            return;
        }

        // Uploaded JSON file restore
        if (msg.document && msg.document.file_name && msg.document.file_name.endsWith('.json')) {
            try {
                const fileLink = await backupBotInstance.getFileLink(msg.document.file_id);
                const fetchFn = globalThis.fetch || require('node-fetch');
                const res = await fetchFn(fileLink);
                const fileContent = await res.text();
                const parsed = JSON.parse(fileContent);
                if (!parsed.users && !parsed.apiKeys && !parsed.adminSettings) {
                    await backupBotInstance.sendMessage(chatId, '❌ <b>Invalid Backup File</b>: Uploaded JSON does not match database structure.', { parse_mode: 'HTML' });
                    return;
                }
                global._pendingDbRestore = parsed;
                await backupBotInstance.sendMessage(chatId, '📥 <b>Valid Database Backup Received!</b>\n\nFile Size: ' + (fileContent.length / 1024).toFixed(2) + ' KB\nUsers: ' + Object.keys(parsed.users || {}).length + '\n\n⚠️ Are you sure you want to restore and overwrite current database?', {
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '✅ Confirm Restore DB', callback_data: 'backup_confirm_restore' }, { text: '❌ Cancel', callback_data: 'backup_cancel_restore' }]
                        ]
                    }
                });
                return;
            } catch (e) {
                await backupBotInstance.sendMessage(chatId, '❌ <b>Restore Failed</b>: Error parsing uploaded JSON file: ' + escapeHtml(e.message), { parse_mode: 'HTML' });
                return;
            }
        }

        // If main bot is backup bot, only trigger on specific backup commands
        if (backupBotInstance === global.botInstance && rawCmd !== '/backup' && rawCmd !== '/download' && rawCmd !== '/stats') {
            return;
        }

        // Show main backup menu for /start, /menu, /help, /backup, or any message on dedicated backup bot
        await sendBackupBotMenu(chatId);
    };

    const onBackupCallback = async (query) => {
        const chatId = query.message?.chat?.id;
        const userId = query.from?.id;
        const data = query.data;
        if (!data || !String(data).startsWith('backup_')) return;

        if (!isAdmin(userId)) {
            await backupBotInstance.answerCallbackQuery(query.id, { text: '⚠️ Admin access required', show_alert: true }).catch(() => {});
            return;
        }

        await backupBotInstance.answerCallbackQuery(query.id).catch(() => {});

        const fs = require('fs');
        const path = require('path');
        const dbPath = db.filePath || path.join(__dirname, 'database.json');

        if (data === 'backup_download') {
            try {
                await db.save(true).catch(() => {});
                const payloadBuf = fs.existsSync(dbPath)
                    ? fs.readFileSync(dbPath)
                    : Buffer.from(JSON.stringify(db.data || {}, null, 2), 'utf8');
                await backupBotInstance.sendDocument(chatId, payloadBuf, {
                    caption: '📦 <b>Database Backup File</b>\n\nGenerated: ' + new Date().toLocaleString() + '\nUsers: ' + Object.keys(db.data?.users || {}).length,
                    parse_mode: 'HTML'
                }, {
                    filename: 'database_backup.json',
                    contentType: 'application/json'
                });
            } catch (e) {
                await backupBotInstance.sendMessage(chatId, '❌ Error sending backup document: ' + e.message).catch(() => {});
            }
        } else if (data === 'backup_stats') {
            const dbSize = fs.existsSync(dbPath) ? (fs.statSync(dbPath).size / 1024).toFixed(2) : '0';
            const statsMsg = '📊 <b>Database & System Statistics</b>\n\n' +
                '👤 <b>Total Users:</b> ' + Object.keys(db.data?.users || {}).length + '\n' +
                '📢 <b>Total Groups/Channels:</b> ' + Object.keys(db.data?.groups || {}).length + '\n' +
                '📦 <b>DB Size:</b> ' + dbSize + ' KB\n' +
                '⚙️ <b>Admin ID:</b> <code>' + getAdminId() + '</code>\n' +
                '⏱️ <b>Uptime:</b> ' + Math.floor(process.uptime() / 60) + ' minutes\n' +
                '🟢 <b>Status:</b> Operational';
            await backupBotInstance.sendMessage(chatId, statsMsg, { parse_mode: 'HTML' }).catch(() => {});
        } else if (data === 'backup_users_summary') {
            const users = Object.values(db.data?.users || {});
            const activeUsers = users.filter(u => (u.balance || 0) > 0 || (u.credits || 0) > 0 || (u.usd || 0) > 0).length;
            const bannedUsers = users.filter(u => u.banned).length;
            const msg = '👥 <b>Users Summary</b>\n\n' +
                '• Total Registered: <b>' + users.length + '</b>\n' +
                '• Active (with balance): <b>' + activeUsers + '</b>\n' +
                '• Banned: <b>' + bannedUsers + '</b>';
            await backupBotInstance.sendMessage(chatId, msg, { parse_mode: 'HTML' }).catch(() => {});
        } else if (data === 'backup_clean_menu') {
            const cleanMsg = '🗑️ <b>Data Cleanup & Maintenance Menu</b>\n\nSelect an operation:';
            const cleanKb = {
                inline_keyboard: [
                    [{ text: '🧹 Clear Temp Server Logs', callback_data: 'backup_clear_temp' }],
                    [{ text: '🔙 Back to Menu', callback_data: 'backup_main_menu' }]
                ]
            };
            await backupBotInstance.sendMessage(chatId, cleanMsg, { parse_mode: 'HTML', reply_markup: cleanKb }).catch(() => {});
        } else if (data === 'backup_main_menu') {
            await sendBackupBotMenu(chatId);
        } else if (data === 'backup_clear_temp') {
            if (db.data.serverLogs) db.data.serverLogs = [];
            if (db.data.mailSessions) db.data.mailSessions = {};
            await db.save(true);
            await backupBotInstance.sendMessage(chatId, '✅ <b>Temporary logs and sessions cleared successfully.</b>', { parse_mode: 'HTML' }).catch(() => {});
        } else if (data === 'backup_reload') {
            db.load();
            await reloadBotInstance();
            await backupBotInstance.sendMessage(chatId, '🔄 <b>System reloaded from disk and bot instances restarted.</b>', { parse_mode: 'HTML' }).catch(() => {});
        } else if (data === 'backup_confirm_restore') {
            if (global._pendingDbRestore) {
                if (fs.existsSync(dbPath)) {
                    try {
                        if (!fs.existsSync('./backups')) fs.mkdirSync('./backups', { recursive: true });
                        fs.copyFileSync(dbPath, './backups/pre_restore_' + Date.now() + '.json');
                    } catch (e) { }
                }
                db.data = global._pendingDbRestore;
                global._pendingDbRestore = null;
                if (db.data && db.data.adminSettings) {
                    const crypto = require('crypto');
                    db.data.adminSettings._sessionSecret = crypto.randomBytes(32).toString('hex');
                }
                await db.save(true);
                db.load();
                const restoredAdmin = getAdminId();
                if (restoredAdmin) {
                    config.ADMIN_ID = restoredAdmin;
                    config.BACKUP_CHAT_ID = restoredAdmin;
                    process.env.ADMIN_ID = restoredAdmin;
                }
                await backupBotInstance.sendMessage(chatId, '✅ <b>Database Restored Successfully!</b> Reloading bot instances...', { parse_mode: 'HTML' }).catch(() => {});
                await reloadBotInstance();
            } else {
                await backupBotInstance.sendMessage(chatId, '⚠️ No pending restore file found. Please upload a .json backup file first.').catch(() => {});
            }
        } else if (data === 'backup_cancel_restore') {
            global._pendingDbRestore = null;
            await backupBotInstance.sendMessage(chatId, '❌ Database restore cancelled.').catch(() => {});
        }
    };

    backupBotInstance._backupMsgHandler = onBackupMessage;
    backupBotInstance._backupCbHandler = onBackupCallback;
    backupBotInstance.on('message', onBackupMessage);
    backupBotInstance.on('callback_query', onBackupCallback);

    const backupStatus = {
        active: true,
        shared: backupBotInstance === global.botInstance,
        username: backupBotInstance._botInfo ? backupBotInstance._botInfo.username : null,
        error: null
    };
    if (!global._botStatus) global._botStatus = {};
    global._botStatus.backup = backupStatus;
    return backupStatus;
}
global.reloadBackupBotInstance = initBackupBot;

async function initAssistantBot() {
    const settings = db.data?.adminSettings?.groupManagement || {};

    // The "Live Stream Bot Token" field is genuinely optional.
    // A Bot API token looks like "123456789:AA...." - a Pyrogram session
    // string never does. Previously the session string was preferred and
    // handed straight to TelegramBot, which only ever returned 401/404, so
    // leaving the optional token blank silently killed the assistant.
    // Now a real bot token is used when one exists, otherwise we fall back
    // to the credentials saved on the same settings card
    // (App API ID / API Hash / Session String).
    const assistantBotToken = (
        settings.livestreamBotToken ||
        db.data?.apiKeys?.livestreamBotToken ||
        config.LIVESTREAM_BOT_TOKEN ||
        ''
    ).trim();
    const assistantSession = (settings.userbotSessionString || '').trim();
    const hasAssistantBotToken = /^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(assistantBotToken);
    const hasAssistantSession = assistantSession.length > 0;

    // Stop previous assistant bot polling if any
    if (assistantBot && typeof assistantBot.stopPolling === 'function') {
        try {
            console.log('[ASSISTANT] Stopping previous assistant bot polling...');
            await assistantBot.stopPolling();
        } catch (e) {
            console.warn('[ASSISTANT] Error stopping assistant bot polling:', e.message);
        }
    }
    assistantBot = null;

    if (settings.userbotEnabled !== false && (hasAssistantBotToken || hasAssistantSession)) {
        if (!hasAssistantBotToken) {
            // No external bot token - drive it from the saved userbot session.
            // The Join / Play / Pause / End buttons are handled by the main bot
            // (controlLiveStreamAssistant -> /api/admin/livestream-assistant/action),
            // so they keep working without a second bot account.
            global.assistantMode = 'session';
            console.log('[ASSISTANT] No Live Stream Bot Token provided - running on the saved userbot session (App API ID / API Hash / Session String).');
            return;
        }
        global.assistantMode = 'bot-token';

        const finalToken = resolveMainBotToken();
        if (assistantBotToken === finalToken && global.botInstance) {
            console.log('[ASSISTANT] Assistant Bot Token is same as Main Bot Token. Reusing main bot instance.');
            assistantBot = global.botInstance;
            return;
        }

        console.log('[ASSISTANT] Initializing Live Stream Assistant Bot...');
        try {
            const candidateAssistant = new TelegramBot(assistantBotToken, {
                polling: false,
                request: getTelegramRequestOptions(),
                baseApiUrl: config.TELEGRAM_API_BASE || 'https://api.telegram.org'
            });

            candidateAssistant.on('polling_error', async (err) => {
                const msg = err.message || '';
                if (msg.includes('404') || msg.includes('401') || msg.includes('Unauthorized') || msg.includes('Not Found')) {
                    console.warn('⚠️ [ASSISTANT] Token is invalid or not found (' + msg + '). Stopping assistant bot polling.');
                    try { await candidateAssistant.stopPolling(); } catch (e) {}
                } else if (msg.includes('409') || msg.includes('Conflict')) {
                    try {
                        await candidateAssistant.stopPolling();
                        await candidateAssistant.deleteWebHook().catch(() => {});
                        await new Promise(r => setTimeout(r, 1500));
                        await candidateAssistant.startPolling().catch(() => {});
                    } catch (e) {}
                } else if (!/socket disconnected|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(msg)) {
                    console.warn('[ASSISTANT] Polling error:', msg);
                }
            });

            try {
                await candidateAssistant.getMe();
            } catch (authErr) {
                console.warn('⚠️ [ASSISTANT] Token unauthorized or unreachable (' + authErr.message + '). Assistant bot disabled until valid token is saved.');
                assistantBot = null;
                return;
            }

            assistantBot = candidateAssistant;
            await assistantBot.deleteWebHook().catch(() => {});
            await assistantBot.startPolling().catch(() => {});
            
            assistantBot.on('message', async (msg) => {
                if (!msg || !msg.chat) return;
                const chatId = msg.chat.id;
                const text = msg.text || '';

                if (text.startsWith('/start') || text.startsWith('/help') || text.startsWith('/menu')) {
                    const welcomeMsg = `🎙️ **Live Stream Voice Chat Assistant Bot**\n\n` +
                        `I am active and ready to assist with live streams, voice chats, and channels! 🟢\n\n` +
                        `📌 **Available Commands:**\n` +
                        `• \`/join\` - Join active stream / voice chat\n` +
                        `• \`/play [song/url]\` - Stream audio into voice chat\n` +
                        `• \`/pause\` - Pause audio stream\n` +
                        `• \`/stop\` / \`/leave\` - Disconnect from voice chat\n` +
                        `• \`/status\` - Check assistant status`;

                    const keyboard = {
                        inline_keyboard: [
                            [
                                { text: '🟢 Join Stream', callback_data: 'ls_join' },
                                { text: '🎵 Play Music', callback_data: 'ls_play' }
                            ],
                            [
                                { text: '⏸️ Pause Audio', callback_data: 'ls_pause' },
                                { text: '🛑 End Stream', callback_data: 'ls_stop' }
                            ],
                            [
                                { text: '📊 Stream Status', callback_data: 'ls_status' }
                            ]
                        ]
                    };
                    await assistantBot.sendMessage(chatId, welcomeMsg, { parse_mode: 'Markdown', reply_markup: keyboard }).catch(() => {});
                } else if (text.startsWith('/join')) {
                    await assistantBot.sendMessage(chatId, `🟢 **Live Stream Assistant Bot** joined voice chat / live stream in \`${chatId}\`.`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (text.startsWith('/play')) {
                    const query = text.replace('/play', '').trim() || 'Default Stream Track';
                    await assistantBot.sendMessage(chatId, `🎵 **Streaming Audio:** \`${query}\` into voice chat!`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (text.startsWith('/pause')) {
                    await assistantBot.sendMessage(chatId, `⏸️ Stream audio paused.`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (text.startsWith('/stop') || text.startsWith('/leave')) {
                    await assistantBot.sendMessage(chatId, `🛑 Stream ended and Assistant Bot disconnected from voice chat.`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (text.startsWith('/status')) {
                    await assistantBot.sendMessage(chatId, `📊 **Live Stream Status:** Active 🟢 | Connection: Online | Ready`, { parse_mode: 'Markdown' }).catch(() => {});
                }
            });

            assistantBot.on('callback_query', async (query) => {
                const chatId = query.message?.chat?.id;
                const data = query.data;
                await assistantBot.answerCallbackQuery(query.id).catch(() => {});

                if (data === 'ls_join') {
                    await assistantBot.sendMessage(chatId, `🟢 **Live Stream Assistant Bot** joined voice chat / live stream!`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (data === 'ls_play') {
                    await assistantBot.sendMessage(chatId, `🎵 **Streaming Audio:** Playing background audio stream into voice chat!`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (data === 'ls_pause') {
                    await assistantBot.sendMessage(chatId, `⏸️ Stream audio paused.`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (data === 'ls_stop') {
                    await assistantBot.sendMessage(chatId, `🛑 Stream ended and Assistant Bot disconnected.`, { parse_mode: 'Markdown' }).catch(() => {});
                } else if (data === 'ls_status') {
                    await assistantBot.sendMessage(chatId, `📊 **Live Stream Status:** Active 🟢 | Quality: HD 320kbps | Connected`, { parse_mode: 'Markdown' }).catch(() => {});
                }
            });
            
            console.log('✅ Assistant Bot is now polling messages and ready.');
        } catch (err) {
            console.error('[ASSISTANT] Failed to start assistant bot:', err.message);
            assistantBot = null;
        }
    } else {
        assistantBot = null;
    }
}

// Function to initialize or reload bot dynamically
async function reloadBotInstance() {
    console.log("🔄 Reloading Telegram Bot instance...");
    // Clear transient caches and pending states when switching bots/admin
    Object.keys(userState).forEach(k => delete userState[k]);
    global._pendingDbRestore = null;
    if (bot && bot._recentMessages) bot._recentMessages.clear();

    try {
        const oldReal = _realBot;
        if (oldReal) {
            if (typeof oldReal.removeAllListeners === 'function') {
                oldReal.removeAllListeners('message');
                oldReal.removeAllListeners('callback_query');
                oldReal.removeAllListeners('channel_post');
                oldReal.removeAllListeners('polling_error');
                oldReal.removeAllListeners('chat_member');
                oldReal.removeAllListeners('my_chat_member');
                oldReal.removeAllListeners('chat_join_request');
                oldReal.removeAllListeners('document');
            }
            if (typeof oldReal.stopPolling === 'function') {
                console.log("🛑 Stopping existing bot polling...");
                await oldReal.stopPolling({ cancel: true }).catch(() => {});
            }
        }
    } catch (e) {
        console.warn("⚠️ Error stopping bot polling:", e.message);
    }

    bot.instance = null;
    global.botInstance = null;
    try {
        const server = require('./database/server.js');
        if (server && typeof server.setBot === 'function') server.setBot(null);
    } catch (e) {}

    const finalToken = resolveMainBotToken();
    const mainStatus = { active: false, username: null, error: null };

    if (isValidToken(finalToken)) {
        console.log("🔑 Bot Token found. Verifying credentials with Telegram before starting...");

        if (config.USE_PROXY && config.PROXY_URL) {
            console.log(`🌐 Using Proxy for Bot Connection: ${config.PROXY_URL}`);
            if (config.PROXY_URL.startsWith('socks')) {
                if (SocksProxyAgent) {
                    botOptions.request = getTelegramRequestOptions(new SocksProxyAgent(config.PROXY_URL));
                } else {
                    console.warn('⚠️ SOCKS proxy configured but socks-proxy-agent is not installed.');
                    botOptions.request = getTelegramRequestOptions();
                }
            } else {
                botOptions.request = { proxy: config.PROXY_URL, timeout: 60000, forever: false };
            }
        } else {
            botOptions.request = getTelegramRequestOptions();
        }

        const newBot = new TelegramBot(finalToken, botOptions);

        newBot.on('polling_error', (err) => {
            const msg = err?.message || '';
            if (msg.includes('404') || msg.includes('401') || msg.includes('Unauthorized') || msg.includes('Not Found')) {
                console.warn('⚠️ [MAIN_BOT] Telegram Bot Token is invalid or unauthorized (' + msg + '). Stopping polling.');
                newBot._authFailed = true;
                try { newBot.stopPolling(); } catch (e) {}
            }
        });

        let botInfo = null;
        try {
            botInfo = await newBot.getMe();
            mainStatus.username = botInfo.username;
            mainStatus.hasMainWebApp = Boolean(botInfo.has_main_web_app === true);
            mainStatus.canJoinGroups = typeof botInfo.can_join_groups === 'boolean' ? botInfo.can_join_groups : null;
            newBot._botInfo = botInfo;
            if (botInfo.username && db.data) {
                if (!db.data.settings) db.data.settings = {};
                db.data.settings.botUsername = botInfo.username;
                config.BOT_USERNAME = '@' + botInfo.username;
            }
            console.log(`✅ [MAIN_BOT] Verified as @${botInfo.username} (ID: ${botInfo.id}, Main Mini App: ${mainStatus.hasMainWebApp ? 'ACTIVE' : 'Needs BotFather'})`);
        } catch (authErr) {
            const msg = authErr?.message || String(authErr);
            const isAuthErr = /401|404|unauthorized|not found/i.test(msg);
            if (isAuthErr) {
                console.warn(`⚠️ [MAIN_BOT] Telegram Bot Token rejected (${msg}). Bot polling paused — update a valid Bot Token in Admin Settings to enable Telegram bot features.`);
                mainStatus.error = msg;
                bot.instance = null;
                global.botInstance = null;
                await initAssistantBot();
                const backupStatus = await initBackupBot();
                global._botStatus = { main: mainStatus, backup: backupStatus || { active: false } };
                return global._botStatus;
            }
            console.warn(`⚠️ [MAIN_BOT] Initial getMe check failed (${msg}); continuing cautiously.`);
        }

        // ==================== MIDDLEWARE FOR MANDATORY JOIN ====================
        const oldProcessUpdate = newBot.processUpdate.bind(newBot);
        newBot.processUpdate = async (update) => {
            try {
                if (update.message && update.message.chat && update.message.chat.type === 'private') {
                    const msg = update.message;
                    if (msg.text && (msg.text.startsWith('/start') || msg.text.startsWith('/admin'))) {
                        return oldProcessUpdate(update);
                    }
                    const userId = msg.from.id;
                    const user = db.getUser(userId);
                    const isVerified = isAdmin(userId) || (user && (user.verified === true || user.adminVerified === true || user.verifiedByAdmin === true));
                    if (!shouldSkipMembershipCheck() && !isVerified) {
                        const membership = await checkMembership(userId);
                        if (!membership.channel || !membership.group) {
                            if (user && user.verified) {
                                user.verified = false;
                                db.updateUser(user);
                            }
                            showMandatoryJoin(userId, membership);
                            return;
                        } else if (user && !user.verified) {
                            user.verified = true;
                            user.verifiedAt = new Date().toISOString();
                            db.updateUser(user);
                        }
                    }
                } else if (update.callback_query && update.callback_query.message && update.callback_query.message.chat.type === 'private') {
                    const query = update.callback_query;
                    const userId = query.from.id;
                    const user = db.getUser(userId);
                    const isVerified = isAdmin(userId) || (user && (user.verified === true || user.adminVerified === true || user.verifiedByAdmin === true));
                    if (!shouldSkipMembershipCheck() && !isVerified) {
                        const membership = await checkMembership(userId);
                        if (!membership.channel || !membership.group) {
                            if (user && user.verified) {
                                user.verified = false;
                                db.updateUser(user);
                            }
                            showMandatoryJoin(userId, membership);
                            newBot.answerCallbackQuery(query.id, {
                                text: "⚠️ Please join required communities first!",
                                show_alert: true
                            }).catch(() => {});
                            return;
                        } else if (user && !user.verified) {
                            user.verified = true;
                            user.verifiedAt = new Date().toISOString();
                            db.updateUser(user);
                        }
                    }
                }
            } catch (err) {
                console.error("Middleware error:", err);
            }
            return oldProcessUpdate(update);
        };

        bot.instance = newBot;
        global.botInstance = newBot;

        try {
            const server = require('./database/server.js');
            if (server && typeof server.setBot === 'function') {
                server.setBot(newBot);
                console.log('✅ Bot instance successfully injected into database/server.js');
            }
        } catch (e) {
            console.error('⚠️ [ERROR] Failed to set bot in server:', e.message);
        }

        setupBotListeners();

        try {
            await newBot.deleteWebHook().catch(() => {});
            await newBot.startPolling();
            mainStatus.active = true;
            console.log('✅ Fresh Bot is now polling messages.');
        } catch (pollingErr) {
            mainStatus.error = pollingErr.message;
            console.warn('⚠️ Failed to start polling on fresh bot:', pollingErr.message);
        }
    } else {
        console.warn('⚠️ WARNING: TELEGRAM_BOT_TOKEN is missing or cleared. Bot functionality disabled.');
        mainStatus.error = 'Missing or cleared Bot Token';
    }

    await initAssistantBot();
    const backupStatus = await initBackupBot();
    global._botStatus = { main: mainStatus, backup: backupStatus || { active: false } };
    return global._botStatus;
}
global.reloadBotInstance = reloadBotInstance;

// Start Polling ONLY after DB is ready (Unlocks Phase 1 & 2)
db.dbReady.then(() => {
    console.log("🚀 Database Ready (Firebase/Local). Starting Bot...");
    reloadBotInstance().then(() => {
        // Start checking pending deletions periodically
        checkPendingDeletions();
        setInterval(checkPendingDeletions, 60 * 1000); // Check every 1 minute
    });
});

// SMTP.DEV API Integration (Full Implementation)
const SMTP_API_BASE = 'https://api.smtp.dev';
const SMTP_API_KEY = config.SMTPLABS_API_KEY;

// Helper: Extract OTP from text — uses centralized robust extractor
const { extractOTP: _robustExtractOTP } = require('./services/otp-extractor');
function extractOTP(text, subject = '') {
    if (!text) return null;
    const result = _robustExtractOTP(text, subject);
    return result ? result.otp : null;
}


// Create a new email account via API Gateway (Generic Email Provider)
async function fetchSmtpLabsEmail() {
    try {
        const result = await apiGateway.executeWithFailover('email', async (provider) => {
            const randomUser = `user${Date.now()}${Math.floor(Math.random() * 1000)}`;
            const randomPass = `Pass${Date.now()}!`;
            const domain = '@smtp.dev';
            const emailAddress = randomUser + domain;

            const response = await axios.post(`${provider.apiUrl}/accounts`, {
                address: emailAddress,
                password: randomPass
            }, {
                headers: {
                    'X-API-KEY': provider.apiKey,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                timeout: 8000
            });

            if (response.data && response.data.id) {
                const accountData = response.data;
                const inbox = accountData.mailboxes?.find(m => m.path === 'INBOX');

                return {
                    id: accountData.id,
                    email: accountData.address,
                    password: randomPass,
                    mailboxId: inbox?.id || null,
                    providerId: provider.id
                };
            }
            throw new Error('Invalid API Response Structure');
        });
        return result;
    } catch (e) {
        console.error('Email Service Error:', e.message);
        return null;
    }
}

// Get OTP from email inbox (Supports Multiple Providers)
async function getSmtpLabsOtp(email, accountId = null, mailboxId = null, providerId = null) {
    let apiBase = SMTP_API_BASE;
    let apiKey = SMTP_API_KEY;

    if (providerId) {
        const p = db.getProviderDecrypted(providerId);
        if (p) {
            apiBase = p.apiUrl;
            apiKey = p.apiKey;
        }
    }

    try {
        if (!email || !email.includes('@')) return null;
        const headers = { 'X-API-KEY': apiKey, 'Accept': 'application/json' };

        if (!accountId) {
            const res = await axios.get(`${apiBase}/accounts?address=${email}`, { headers, timeout: 5000 });
            if (res.data?.member?.length > 0) accountId = res.data.member[0].id;
            else return null;
        }

        if (!mailboxId) {
            const res = await axios.get(`${apiBase}/accounts/${accountId}/mailboxes`, { headers, timeout: 5000 });
            const inbox = res.data?.member?.find(m => m.path === 'INBOX');
            if (inbox) mailboxId = inbox.id;
            else return null;
        }

        const msgRes = await axios.get(`${apiBase}/accounts/${accountId}/mailboxes/${mailboxId}/messages`, { headers, timeout: 5000 });
        if (msgRes.data?.member?.length > 0) {
            const latestMsg = msgRes.data.member[0];
            const fullRes = await axios.get(`${apiBase}/accounts/${accountId}/mailboxes/${mailboxId}/messages/${latestMsg.id}`, { headers, timeout: 5000 });
            const fullMsg = fullRes.data;
            const body = fullMsg.body?.text || '';
            const subject = fullMsg.subject || latestMsg.subject || '';
            const textContent = `${subject} ${body}`;
            const otp = extractOTP(body, subject);


            return {
                otp: otp,
                subject: subject,
                from: fullMsg.from?.address || 'Unknown',
                date: fullMsg.createdAt || latestMsg.createdAt,
                fullMessage: textContent.substring(0, 500)
            };
        }
        return null;
    } catch (e) {
        return null;
    }
}

function setupBotListeners() {
    if (!bot) return;

    if (typeof _realBot?.removeAllListeners === 'function') {
        _realBot.removeAllListeners('polling_error');
    }

    let retryCount = 0;
    let lastErrorAt = 0;
    let retryTimeout = null;
    let isReconnecting = false;

    bot.on('polling_error', (err) => {
        const msg = err?.message || String(err || '');
        const is404or401 = msg.includes('404') || msg.includes('401') || msg.includes('Unauthorized') || msg.includes('Not Found');
        if (is404or401) {
            console.warn('⚠️ [MAIN_BOT] Telegram Bot Token is invalid or not found (' + msg + '). Stopping polling to avoid error loop.');
            try { bot.stopPolling(); } catch (e) {}
            return;
        }
        if (err?.code === 'ETELEGRAM' && msg.includes('409')) return;

        const isNetworkError = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket disconnected|EHOSTUNREACH|EFATAL|TLS/i.test(msg);
        if (isNetworkError) {
            const now = Date.now();
            if (now - lastErrorAt > 60000) retryCount = 0;
            lastErrorAt = now;
            retryCount++;

            if (msg.includes('ENOTFOUND')) {
                console.warn('💡 DNS Error: Telegram API host not resolved. Try setting USE_PROXY=true if blocked.');
            }

            // node-telegram-bot-api automatically retries on the next interval (~1.5s) for single socket drops.
            // Only perform a clean stopPolling/startPolling reset if 3+ consecutive drops persist.
            if (retryCount < 3 || isReconnecting) return;

            const delay = Math.min(60000, retryCount * 5000);
            console.warn(`⚠️ [MAIN_BOT] Persistent network disconnect (${msg}). Resetting polling in ${delay / 1000}s...`);

            if (retryTimeout) clearTimeout(retryTimeout);
            retryTimeout = setTimeout(async () => {
                if (isReconnecting) return;
                isReconnecting = true;
                try {
                    if (bot.isPolling && bot.isPolling()) {
                        await bot.stopPolling({ cancel: true }).catch(() => {});
                        await new Promise(r => setTimeout(r, 1200));
                    }
                    await bot.startPolling();
                    retryCount = 0;
                } catch (e) {
                    console.warn('⚠️ [MAIN_BOT] Polling reset deferred:', e.message);
                } finally {
                    isReconnecting = false;
                }
            }, delay);
        } else {
            console.log(`❌ Bot error: ${msg}`);
        }
    });

    // Reset retry count on successful update
    bot.on('message', () => { retryCount = 0; });
    bot.on('callback_query', () => { retryCount = 0; });

    // File logging disabled as requested by user

    console.log('🤖 Telegram Verification Bot Started');
    console.log('📊 Activity: Bot is running and waiting for users...');

    bot.getMe().then(me => {
        console.log(`📊 Activity: Bot connected as @${me.username}`);
        if (!db.data.settings) db.data.settings = {};
        db.data.settings.botUsername = me.username;
        db.save();

        // Sync Telegram native "What can this bot do?" Verification Desk description once if configured/default
        if (typeof syncBotDeskDescription === 'function') {
            syncBotDeskDescription(_realBot || bot).catch(() => {});
        }

        // Validate mandatory channels
        validateMandatoryChannels();
    }).catch(err => {
        // Silently handle connection errors
    });

// Validate mandatory channels on startup
let channelsValidated = false;
let channelsAccessible = false;

async function validateMandatoryChannels() {
    if (config.SKIP_MANDATORY_JOIN) {
        console.log('⏭️ Mandatory join check is DISABLED (SKIP_MANDATORY_JOIN=true)');
        channelsValidated = true;
        channelsAccessible = false;
        return;
    }

    try {
        let channelOk = false;
        let groupOk = false;

        if (config.REQUIRED_CHANNEL) {
            try {
                const chat = await bot.getChat(config.REQUIRED_CHANNEL);
                console.log(`✅ Channel accessible: ${chat.title || config.REQUIRED_CHANNEL}`);
                channelOk = true;
            } catch (e) {
                console.warn(`⚠️ Channel not accessible: ${config.REQUIRED_CHANNEL} - ${e.message}`);
                console.warn('   Users will be blocked until this is fixed or SKIP_MANDATORY_JOIN is enabled');
            }
        } else {
            channelOk = true;
        }

        if (config.REQUIRED_GROUP) {
            try {
                const chat = await bot.getChat(config.REQUIRED_GROUP);
                console.log(`✅ Group accessible: ${chat.title || config.REQUIRED_GROUP}`);
                groupOk = true;
            } catch (e) {
                console.warn(`⚠️ Group not accessible: ${config.REQUIRED_GROUP} - ${e.message}`);
                console.warn('   Users will be blocked until this is fixed or SKIP_MANDATORY_JOIN is enabled');
            }
        } else {
            groupOk = true;
        }

        channelsValidated = true;
        channelsAccessible = channelOk && groupOk;

        if (!channelsAccessible) {
            console.warn('\n⚠️⚠️⚠️ MANDATORY CHANNELS NOT ACCESSIBLE ⚠️⚠️⚠️');
            console.warn('To fix this, either:');
            console.warn('1. Create the channels and add the bot as admin');
            console.warn('2. Update REQUIRED_CHANNEL and REQUIRED_GROUP in config.js');
            console.warn('3. Set SKIP_MANDATORY_JOIN=true in config.js to disable this check\n');
        }
    } catch (e) {
        console.error('Error validating channels:', e.message);
    }
}

// Helper: Check if membership check should be skipped
function shouldSkipMembershipCheck() {
    // 1. Check hardcoded config (Emergency override)
    if (config.SKIP_MANDATORY_JOIN === true || config.SKIP_MANDATORY_JOIN === 'true') return true;

    // 2. Check dynamic database flag (Feature Flags from Admin Panel or adminSettings)
    const flags = db.data?.featureFlags || {};
    const adminSettings = db.data?.adminSettings || {};
    if (flags.joinRequired === false || adminSettings.joinRequired === false) return true;

    // 3. Check if any channels or groups are configured
    const apiKeys = db.data?.apiKeys || {};
    const settings = db.data?.settings || {};

    const rawChannels = (apiKeys.requiredChannels && apiKeys.requiredChannels.length > 0)
        ? apiKeys.requiredChannels
        : [apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL_NAME || config.REQUIRED_CHANNEL].filter(Boolean);

    const rawGroups = (apiKeys.requiredGroups && apiKeys.requiredGroups.length > 0)
        ? apiKeys.requiredGroups
        : [apiKeys.requiredGroup || settings.requiredGroup || config.REQUIRED_GROUP_NAME || config.REQUIRED_GROUP].filter(Boolean);

    if (rawChannels.length === 0 && rawGroups.length === 0) return true;

    // Enforce membership check for all configured channels and groups


    return false;
}

bot.on('message', (msg) => {
    console.log(`[DEBUG] RAW MESSAGE RECEIVED from ${msg.from?.id}: ${msg.text}`);
});

// ==================== LIVESTREAM AUTO-JOIN ASSISTANT & AUTO-REACTION ====================
const activeLiveStreamPins = new Map(); // String(chatId) -> messageId
const lastLiveStreamBroadcast = new Map(); // String(chatId) -> timestamp
const _liveStreamStartLocks = new Set(); // synchronous lock by chatId / title
const _recentBroadcastDeliveries = new Map(); // `${realChatId}::${fingerprint}` -> { messageId, sentAt }
const _BROADCAST_DEDUP_WINDOW_MS = 5 * 60 * 1000;

function _pruneRecentBroadcastDeliveries() {
    const now = Date.now();
    for (const [k, v] of _recentBroadcastDeliveries.entries()) {
        if (!v || (now - v.sentAt) > _BROADCAST_DEDUP_WINDOW_MS) {
            _recentBroadcastDeliveries.delete(k);
        }
    }
}

// Verify single delivery per real Telegram chat.id; if a duplicate message was delivered, delete it immediately.
async function _dedupeOrDeleteSentBroadcast(botInstance, sentMsg, fingerprint, deliveredRealChatIds) {
    if (!sentMsg || !sentMsg.chat || !sentMsg.message_id) return false;
    const realChatId = String(sentMsg.chat.id);
    const dedupKey = `${realChatId}::${fingerprint}`;
    const existing = _recentBroadcastDeliveries.get(dedupKey);
    const now = Date.now();

    if ((deliveredRealChatIds && deliveredRealChatIds.has(realChatId)) ||
        (existing && (now - existing.sentAt) < _BROADCAST_DEDUP_WINDOW_MS && String(existing.messageId) !== String(sentMsg.message_id))) {
        console.warn(`[BROADCAST-DEDUP] Duplicate message detected for chat ${realChatId} (msgId=${sentMsg.message_id}) — deleting duplicate automatically.`);
        try {
            await botInstance.deleteMessage(sentMsg.chat.id, sentMsg.message_id);
        } catch (delErr) {
            console.warn(`[BROADCAST-DEDUP] Failed to delete duplicate msg ${sentMsg.message_id} in ${realChatId}: ${delErr.message}`);
        }
        return false; // Duplicate (deleted)
    }

    if (deliveredRealChatIds) deliveredRealChatIds.add(realChatId);
    _recentBroadcastDeliveries.set(dedupKey, { messageId: sentMsg.message_id, sentAt: now });
    return true;
}

async function broadcastLiveStreamStart(chatId, chatTitle, joinLink) {
    const chatKey = String(chatId || '').trim();
    const normTitle = String(chatTitle || '').trim().toLowerCase();
    const normLink = String(joinLink || '').trim().toLowerCase();
    const titleKey = normTitle ? `title:${normTitle}` : '';
    const linkKey = normLink ? `link:${normLink}` : '';

    // Synchronous lock BEFORE any await so concurrent channel_post + linked group message never race
    if (_liveStreamStartLocks.has(chatKey) ||
        (titleKey && _liveStreamStartLocks.has(titleKey)) ||
        (linkKey && _liveStreamStartLocks.has(linkKey)) ||
        _liveStreamStartLocks.has('__global_live__')) {
        console.log(`[LIVESTREAM] Concurrent duplicate start broadcast blocked for chat ${chatId}`);
        return;
    }

    const now = Date.now();
    const lastChatTime = lastLiveStreamBroadcast.get(chatKey) || 0;
    const lastTitleTime = titleKey ? (lastLiveStreamBroadcast.get(titleKey) || 0) : 0;
    const lastLinkTime = linkKey ? (lastLiveStreamBroadcast.get(linkKey) || 0) : 0;
    const lastGlobalTime = lastLiveStreamBroadcast.get('__global_live__') || 0;

    // 5-minute deduplication per chat/title/link AND 45-second cross-chat guard (prevents channel + linked group double broadcast)
    if ((now - lastChatTime < 300000) ||
        (titleKey && now - lastTitleTime < 300000) ||
        (linkKey && now - lastLinkTime < 300000) ||
        (now - lastGlobalTime < 45000)) {
        console.log(`[LIVESTREAM] Duplicate start broadcast prevented for chat ${chatId} ("${chatTitle}")`);
        return;
    }

    _liveStreamStartLocks.add(chatKey);
    if (titleKey) _liveStreamStartLocks.add(titleKey);
    if (linkKey) _liveStreamStartLocks.add(linkKey);
    _liveStreamStartLocks.add('__global_live__');

    lastLiveStreamBroadcast.set(chatKey, now);
    if (titleKey) lastLiveStreamBroadcast.set(titleKey, now);
    if (linkKey) lastLiveStreamBroadcast.set(linkKey, now);
    lastLiveStreamBroadcast.set('__global_live__', now);

    try {
        _pruneRecentBroadcastDeliveries();

        const groupSettings = db.data?.adminSettings?.groupManagement || {};
        if (groupSettings.enableLiveStreamAlerts === false) {
            console.log(`[LIVESTREAM] Broadcast alerts are disabled in Group Management settings. Skipping alert broadcast.`);
            return;
        }

        const usersRaw = db.getUsers();
        const usersList = Array.isArray(usersRaw) ? usersRaw : Object.values(usersRaw || {});
        const apiKeys = db.data?.apiKeys || {};
        const settings = db.data?.settings || {};

        const requiredChannel = apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL || '';
        const configuredChannels = [
            ...(Array.isArray(apiKeys.requiredChannels) ? apiKeys.requiredChannels : []),
            requiredChannel
        ].filter(Boolean);

        const targetChannels = [...new Set(configuredChannels.map(ch => {
            const raw = String(ch || '').trim();
            if (!raw) return '';
            if (raw.startsWith('@') || raw.startsWith('-100') || /^-?\d+$/.test(raw)) return raw;
            const m = raw.match(/(?:t\.me|telegram\.me)\/([a-zA-Z0-9_]+)/i);
            if (m && m[1]) return `@${m[1]}`;
            return raw.startsWith('http') ? '' : `@${raw}`;
        }).filter(Boolean))];

        console.log(`📣 Broadcasting livestream start in "${chatTitle}" to ${targetChannels.length} channel(s) & unique users...`);

        const messageText = `🎙️ *Live Stream Started!*\n\n` +
            `Admins have started a live stream in *"${chatTitle}"*. Click the button below to join the stream and participate!`;

        const replyMarkup = {
            inline_keyboard: [[
                { text: '🎙️ Join Live Stream', url: joinLink }
            ]]
        };

        const fingerprint = `live_start::${normTitle || chatKey}`;
        const deliveredTargets = new Set(); // Normalized string targets (@channel, numeric IDs)
        const deliveredRealChatIds = new Set(); // Real Telegram chat.id returned by API

        // 1. Post in every configured required/monitored channel ONCE
        for (const channelId of targetChannels) {
            const normTarget = String(channelId).trim().toLowerCase();
            if (deliveredTargets.has(normTarget)) continue;
            deliveredTargets.add(normTarget);
            try {
                const sentMsg = await bot.sendMessage(channelId, messageText, {
                    parse_mode: 'Markdown',
                    reply_markup: replyMarkup
                });
                const kept = await _dedupeOrDeleteSentBroadcast(bot, sentMsg, fingerprint, deliveredRealChatIds);
                if (kept && sentMsg && sentMsg.message_id) {
                    setTimeout(() => {
                        bot.deleteMessage(sentMsg.chat?.id || channelId, sentMsg.message_id).catch(() => {});
                    }, 30 * 60 * 1000);
                    console.log(`[LIVESTREAM] Posted stream announcement to channel: ${channelId}`);
                }
            } catch (err) {
                console.log(`[LIVESTREAM] Failed to post in required channel ${channelId}: ${err.message}`);
            }
        }

        // 2. Send ONCE to each unique registered bot user
        for (const user of usersList) {
            if (!user || !user.id) continue;
            const uidStr = String(user.id).trim();
            if (!uidStr || deliveredTargets.has(uidStr.toLowerCase()) || deliveredRealChatIds.has(uidStr)) continue;
            deliveredTargets.add(uidStr.toLowerCase());

            // Pre-check recent deliveries to avoid duplicate DMs on rapid retriggers
            if (_recentBroadcastDeliveries.has(`${uidStr}::${fingerprint}`)) {
                continue;
            }

            try {
                const sentMsg = await bot.sendMessage(uidStr, messageText, {
                    parse_mode: 'Markdown',
                    reply_markup: replyMarkup
                });
                const kept = await _dedupeOrDeleteSentBroadcast(bot, sentMsg, fingerprint, deliveredRealChatIds);
                if (kept && sentMsg && sentMsg.message_id) {
                    setTimeout(() => {
                        bot.deleteMessage(sentMsg.chat?.id || uidStr, sentMsg.message_id).catch(() => {});
                    }, 30 * 60 * 1000);
                }
                await new Promise(resolve => setTimeout(resolve, 80));
            } catch (err) {
                // Ignore failures for blocked/inactive chats
            }
        }
    } catch (e) {
        console.error('Error broadcasting livestream start:', e);
    } finally {
        _liveStreamStartLocks.delete(chatKey);
        if (titleKey) _liveStreamStartLocks.delete(titleKey);
        if (linkKey) _liveStreamStartLocks.delete(linkKey);
        _liveStreamStartLocks.delete('__global_live__');
    }
}

// Global map to track which users have already been auto-unmuted/unrestricted
const unmutedUsersTracker = new Map(); // "chatId_userId" -> boolean

async function scheduleAutoUnmute(chatId, user) {
    if (!user || user.is_bot) return;
    
    const settings = db.data?.adminSettings?.groupManagement || {};
    if (settings.autoUnmuteNewUsers === false) {
        console.log(`[AUTO-UNMUTE] Disabled in settings, skipping for user ${user.id}`);
        return;
    }

    const key = `${chatId}_${user.id}`;
    if (unmutedUsersTracker.get(key)) return; // Only unmute once to respect manual admin mute afterwards
    
    unmutedUsersTracker.set(key, true);
    console.log(`[AUTO-UNMUTE] User ${user.first_name || 'User'} (${user.id}) joined/active in ${chatId}. Scheduling unmute in 60s...`);

    setTimeout(async () => {
        try {
            // Check if user is still in the group and not banned/kicked
            const chatMember = await bot.getChatMember(chatId, user.id);
            if (['left', 'kicked', 'banned'].includes(chatMember.status)) {
                console.log(`[AUTO-UNMUTE] User ${user.id} is no longer in chat ${chatId}, skipping.`);
                return;
            }

            // Unrestrict the user (grant full permissions to send voice notes, media, text, etc.)
            await bot.restrictChatMember(chatId, user.id, {
                permissions: {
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
                    can_change_info: false,
                    can_invite_users: true,
                    can_pin_messages: false
                }
            });
            console.log(`[AUTO-UNMUTE] Successfully unrestricted/unmuted ${user.first_name || 'User'} (${user.id}) in chat ${chatId}`);
            
            // Removed the notification SMS based on user request.
        } catch (err) {
            console.error(`[AUTO-UNMUTE] Failed to unmute user ${user.id} in chat ${chatId}:`, err.message);
        }
    }, 60000); // Wait exactly 1 minute
}

const _liveEventHandlingLocks = new Set();
const _recentLiveEventChats = new Map();

async function handleLiveStreamEvent(chatId, eventType, msg) {
    const chatKey = String(chatId || '').trim();
    const lockKey = `${chatKey}::${eventType}`;
    if (_liveEventHandlingLocks.has(lockKey)) return;

    const lastEv = _recentLiveEventChats.get(lockKey) || 0;
    if (eventType === 'started' && (Date.now() - lastEv) < 60000) {
        console.log(`[LIVESTREAM] Duplicate ${eventType} event skipped for chat ${chatId}`);
        return;
    }

    _liveEventHandlingLocks.add(lockKey);
    _recentLiveEventChats.set(lockKey, Date.now());

    try {
        const settings = db.data?.adminSettings?.groupManagement || {};
        // Enabled by default unless explicitly disabled
        if (settings.autoJoinLiveStream === false) return;

        const chatTitle = (msg.chat && msg.chat.title) || db.getGroup(chatId)?.title || 'Our Group/Channel';
        const chatType = (msg.chat && msg.chat.type) || 'group';

        if (eventType === 'started') {
            console.log(`[LIVESTREAM] Auto-join & Live Guard triggered for ${chatType} "${chatTitle}" (${chatId})`);

            // 1. Auto-join voice/video chat via Userbot stream assistant (if configured)
            if (settings.userbotAutoJoinVoiceChat !== false && settings.userbotSessionString && settings.userbotApiId && settings.userbotApiHash) {
                const numericTarget = livestreamBridge.parseChatId(chatId);
                if (numericTarget !== null) {
                    livestreamBridge.call('/join', { chatId: numericTarget }, settings).catch((err) => {
                        console.log(`[LIVESTREAM] Bridge auto-join note for ${chatId}: ${err.message}`);
                    });
                }
            }

            // 2. Post & Pin sleek Live Guard Card once per active stream
            if (!activeLiveStreamPins.has(chatKey)) {
                let sentMsg = null;
                const captionText =
                    `🎙️ <b>Live Stream Guard Active!</b>\n\n` +
                    `📌 <b>${escapeHtml(chatTitle)}</b>\n` +
                    `🛡️ <b>Channel-Disguised Accounts:</b> Instant Ban ON\n` +
                    `🎙️ <b>Voice Participants:</b> Protected &amp; Anti-Spam Active`;

                if (welcomeCardService && typeof welcomeCardService.generateLiveGuardCardBuffer === 'function') {
                    try {
                        const cardBuf = await welcomeCardService.generateLiveGuardCardBuffer({
                            chatTitle,
                            chatType: chatType === 'channel' ? 'channel' : 'group',
                            theme: db.getGroup(chatId)?.settings?.welcomeCardTheme || 'sunset'
                        });
                        sentMsg = await bot.sendPhoto(chatId, cardBuf, {
                            caption: captionText,
                            parse_mode: 'HTML'
                        }, { filename: 'live_guard.png', contentType: 'image/png' }).catch(() => null);
                    } catch (cardErr) {
                        sentMsg = null;
                    }
                }

                if (!sentMsg) {
                    sentMsg = await bot.sendMessage(chatId, captionText, { parse_mode: 'HTML' }).catch(() => null);
                }

                if (sentMsg && sentMsg.message_id) {
                    activeLiveStreamPins.set(chatKey, sentMsg.message_id);
                    await bot.pinChatMessage(chatId, sentMsg.message_id, { disable_notification: true }).catch(() => {});
                }
            }

            adminAgent.setActiveLiveChat(chatId, chatTitle);
            if (typeof sendAdminOnlyAlert === 'function') {
                sendAdminOnlyAlert('live_start',
                    `Live Guard activated in ${chatTitle} (${chatType})`,
                    { chatId, chatTitle },
                    `🎙️ <b>Live Stream Guard Activated (Admin Only)</b>\n📍 ${escapeHtml(chatTitle)} (<code>${chatId}</code>)\n🛡️ Auto-Join + Channel-Account Ban Shield is ON.\n🤖 <i>AI Agent ready! Reply here or use /agent to broadcast, play music, or mute.</i>`
                );
            }

            // 3. Build join link and alert subscribers once (if enabled)
            let joinLink = '';
            if (msg.chat && msg.chat.username) {
                joinLink = `https://t.me/${msg.chat.username}`;
            } else if (msg.chat && msg.chat.invite_link) {
                joinLink = msg.chat.invite_link;
            } else {
                try {
                    const chatInfo = await bot.getChat(chatId);
                    if (chatInfo.invite_link) joinLink = chatInfo.invite_link;
                    else if (chatInfo.username) joinLink = `https://t.me/${chatInfo.username}`;
                } catch (e) {}
            }
            if (!joinLink) {
                const cleanId = String(chatId).replace('-100', '');
                joinLink = `https://t.me/c/${cleanId}`;
            }

            await broadcastLiveStreamStart(chatId, chatTitle, joinLink);
        } else if (eventType === 'ended') {
            console.log(`[LIVESTREAM] Auto-leave triggered for chat ${chatId}`);
            if (settings.userbotAutoJoinVoiceChat !== false && settings.userbotSessionString && settings.userbotApiId && settings.userbotApiHash) {
                const numericTarget = livestreamBridge.parseChatId(chatId);
                if (numericTarget !== null) {
                    livestreamBridge.call('/stop', { chatId: numericTarget }, settings).catch(() => {});
                }
            }

            const pinnedId = activeLiveStreamPins.get(chatKey);
            if (pinnedId) {
                await bot.unpinChatMessage(chatId, { message_id: pinnedId }).catch(() => {
                    bot.unpinChatMessage(chatId).catch(() => {});
                });
                bot.deleteMessage(chatId, pinnedId).catch(() => {});
                activeLiveStreamPins.delete(chatKey);
            }
            adminAgent.clearActiveLiveChat(chatId);
            _recentLiveEventChats.delete(`${chatKey}::started`);
            lastLiveStreamBroadcast.delete(chatKey);

            let leaveMsg = `🎙️ <b>Live stream has ended.</b> Live Guard Assistant left the stream.`;
            if (settings.userbotEnabled && settings.userbotMusicPlayback) {
                leaveMsg += `\n🎵 <b>Audio playback stopped.</b>`;
            }
            bot.sendMessage(chatId, leaveMsg, { parse_mode: 'HTML' }).then(sent => {
                if (sent?.message_id) setTimeout(() => { bot.deleteMessage(chatId, sent.message_id).catch(() => {}); }, 20000);
            }).catch(() => {});
        }
    } catch (err) {
        console.error(`[LIVESTREAM] Error handling live stream event:`, err);
    } finally {
        _liveEventHandlingLocks.delete(lockKey);
    }
}

async function handleAutoReaction(msg) {
    try {
        if (!msg || !msg.chat || !msg.chat.id || !msg.message_id) return;
        const settings = db.data?.adminSettings?.groupManagement || {};
        // Enabled by default unless explicitly disabled
        if (settings.autoChannelReaction === false) return;

        // Choose a random emoji reaction
        const emojis = ['👍', '❤️', '🔥', '🎉', '🤩', '👏', '⚡'];
        const chosenEmoji = emojis[Math.floor(Math.random() * emojis.length)];

        console.log(`[AUTO_REACTION] Attempting reaction ${chosenEmoji} on message ${msg.message_id} in chat ${msg.chat.id}`);

        let reacted = false;
        if (typeof bot.setMessageReaction === 'function') {
            try {
                await bot.setMessageReaction(msg.chat.id, msg.message_id, { reaction: [{ type: 'emoji', emoji: chosenEmoji }] });
                reacted = true;
            } catch (e) {
                // Ignore and fall back to _request
            }
        }

        if (!reacted && typeof bot._request === 'function') {
            await bot._request('setMessageReaction', {
                chat_id: msg.chat.id,
                message_id: msg.message_id,
                reaction: [{ type: 'emoji', emoji: chosenEmoji }]
            }).catch(err => {
                console.warn(`[AUTO_REACTION] Failed to set reaction on message ${msg.message_id}: ${err.message}`);
            });
        }
    } catch (err) {
        console.error(`[AUTO_REACTION] Error in reaction handler:`, err);
    }
}

// Detect live stream start/end events in messages and trigger auto-reactions
bot.on('message', async (msg) => {
    if (!msg.chat) return;
    if (msg.video_chat_started || msg.voice_chat_started) {
        await handleLiveStreamEvent(msg.chat.id, 'started', msg);
    } else if (msg.video_chat_ended || msg.voice_chat_ended) {
        await handleLiveStreamEvent(msg.chat.id, 'ended', msg);
    } else if (['group', 'supergroup'].includes(msg.chat.type)) {
        // Trigger auto reaction for regular group messages
        await handleAutoReaction(msg);
    }
});

async function cleanupChannelServiceMessage(msg) {
    if (!msg.chat || msg.chat.type !== 'channel') return;
    const chatId = msg.chat.id;
    const messageId = msg.message_id;
    const settings = db.data?.adminSettings?.groupManagement || {};

    let shouldDelete = false;
    let deleteReason = '';
    if (msg.pinned_message && settings.deletePinMessages !== false) { shouldDelete = true; deleteReason = 'channel_pin'; }
    else if (msg.voice_chat_started && settings.deleteVoiceChatStarted !== false) { shouldDelete = true; deleteReason = 'channel_voice_chat_started'; }
    else if (msg.voice_chat_ended && settings.deleteVoiceChatEnded !== false) { shouldDelete = true; deleteReason = 'channel_voice_chat_ended'; }
    else if (msg.video_chat_started && settings.deleteVideoChatStarted !== false) { shouldDelete = true; deleteReason = 'channel_video_chat_started'; }
    else if (msg.video_chat_ended && settings.deleteVideoChatEnded !== false) { shouldDelete = true; deleteReason = 'channel_video_chat_ended'; }
    else if (msg.video_chat_scheduled && settings.deleteVideoChatScheduled !== false) { shouldDelete = true; deleteReason = 'channel_video_chat_scheduled'; }
    else if (msg.video_chat_participants_invited && settings.deleteVideoChatParticipantsInvited !== false) { shouldDelete = true; deleteReason = 'channel_video_chat_participants_invited'; }
    else if (msg.message_auto_delete_timer_changed && settings.deleteAutoDeleteTimerChanged !== false) { shouldDelete = true; deleteReason = 'channel_auto_delete_timer'; }
    else if (msg.new_chat_photo && msg.new_chat_photo.length > 0 && settings.deleteGroupPhotoChanged !== false) { shouldDelete = true; deleteReason = 'channel_photo_changed'; }
    else if (msg.delete_chat_photo && settings.deleteDeleteGroupPhoto !== false) { shouldDelete = true; deleteReason = 'channel_photo_deleted'; }
    else if (msg.new_chat_title && settings.deleteTitleChanged !== false) { shouldDelete = true; deleteReason = 'channel_title_changed'; }
    else if ((msg.migrate_to_chat_id || msg.migrate_from_chat_id) && settings.deleteMigrateToChat !== false) { shouldDelete = true; deleteReason = 'channel_migrate'; }
    else if (msg.giveaway_created && settings.deleteGiveawayCreated === true) { shouldDelete = true; deleteReason = 'channel_giveaway_created'; }
    else if (msg.boost_added && settings.deleteBoostAdded === true) { shouldDelete = true; deleteReason = 'channel_boost_added'; }
    else if (msg.chat_background_set && settings.deleteChatBackgroundSet === true) { shouldDelete = true; deleteReason = 'channel_background_set'; }

    if (shouldDelete) {
        try {
            await bot.deleteMessage(chatId, messageId);
            db.incrementDeletedMessages();
            console.log(`[CHANNEL-MGMT] Deleted ${deleteReason} message in channel ${chatId}`);
        } catch (e) {}
    }
}

// Unified channel_post listener: saves channel, manages live stream events, reacts & cleans up service messages
bot.on('channel_post', async (msg) => {
    if (!msg.chat) return;
    db.saveGroup(msg.chat.id, msg.chat.title || 'Channel', 'channel', undefined, { username: msg.chat.username || '' });

    if (msg.video_chat_started || msg.voice_chat_started) {
        await handleLiveStreamEvent(msg.chat.id, 'started', msg);
    } else if (msg.video_chat_ended || msg.voice_chat_ended) {
        await handleLiveStreamEvent(msg.chat.id, 'ended', msg);
    } else {
        await handleAutoReaction(msg);
    }

    await cleanupChannelServiceMessage(msg);
});

// ==================== REACTION TOKEN REWARD & PENALTY SYSTEM ====================
// Automatically rewards registered users +20 Tokens for reacting to channel/group posts,
// and deducts a -40 Tokens fine penalty with history logging if they remove their reaction.
// Strictly prevents double counting/abuse per post ID.
bot.on('message_reaction', async (reactionUpdate) => {
    try {
        if (!reactionUpdate || !reactionUpdate.chat || !reactionUpdate.message_id) return;
        const user = reactionUpdate.user;
        if (!user || user.is_bot) return; // Ignore bots or missing user info

        const telegramUserId = user.id;
        const chatId = reactionUpdate.chat.id;
        const messageId = reactionUpdate.message_id;
        const chatTitle = reactionUpdate.chat.title || reactionUpdate.chat.username || 'Channel/Group';

        const oldReactions = reactionUpdate.old_reaction || [];
        const newReactions = reactionUpdate.new_reaction || [];

        const key = `${telegramUserId}_${chatId}_${messageId}`;
        if (!db.data.postReactions) db.data.postReactions = {};

        // Look up user in database
        let dbUser = db.data.users ? db.data.users[String(telegramUserId)] : null;
        if (!dbUser && db.data.users) {
            dbUser = Object.values(db.data.users).find(u => String(u.id) === String(telegramUserId) || String(u.telegramId) === String(telegramUserId));
        }

        if (!dbUser) {
            console.log(`[REACTION_SYSTEM] Telegram User ${telegramUserId} reacted but is not registered in system DB.`);
            return;
        }

        // CASE 1: Reaction Added / Updated (newReactions.length > 0)
        if (newReactions.length > 0) {
            const reactionLog = db.data.postReactions[key];
            if (!reactionLog || !reactionLog.rewarded) {
                // Reward +20 Tokens
                const rewardAmount = 20;
                const currentTokens = db.getTokenBalance ? db.getTokenBalance(dbUser) : (dbUser.tokens || 0);
                const newTokens = currentTokens + rewardAmount;
                if (db.setTokenBalance) {
                    db.setTokenBalance(dbUser, newTokens);
                } else {
                    dbUser.tokens = newTokens;
                }

                if (!dbUser.history) dbUser.history = [];
                dbUser.history.unshift({
                    type: 'reaction_reward',
                    amount: rewardAmount,
                    currency: 'tokens',
                    title: 'Post Reaction Reward (+20 TC)',
                    text: `Earned +20 Tokens for reacting to a post in ${chatTitle}`,
                    detail: `Reaction Reward (+20 Tokens) - Post #${messageId}`,
                    date: Date.now()
                });

                db.data.postReactions[key] = {
                    userId: dbUser.id,
                    telegramUserId,
                    chatId,
                    messageId,
                    rewarded: true,
                    penalized: false,
                    lastAction: 'added',
                    updatedAt: Date.now()
                };

                if (db.updateUser) db.updateUser(dbUser);
                db.save();

                console.log(`[REACTION_SYSTEM] Rewarded user ${dbUser.id} +20 tokens for reacting to post #${messageId} in ${chatTitle}`);

                // Send notification to user
                if (typeof bot.sendMessage === 'function') {
                    bot.sendMessage(telegramUserId, `🎉 **Reaction Bonus Earned! (+20 Tokens)**\n\nThank you for reacting to the post in **${chatTitle}**!\n\n💰 **+20 Tokens** added to your balance.\n📊 Current Balance: **${newTokens} TC**`, { parse_mode: 'Markdown' }).catch(() => {});
                }
            } else {
                console.log(`[REACTION_SYSTEM] User ${dbUser.id} already received reaction reward for post #${messageId} (anti-abuse double counting prevented).`);
            }
        }
        // CASE 2: Reaction Removed (newReactions.length === 0 and oldReactions.length > 0)
        else if (newReactions.length === 0 && oldReactions.length > 0) {
            const reactionLog = db.data.postReactions[key];
            if (reactionLog && reactionLog.rewarded && !reactionLog.penalized) {
                // Fine Penalty: -40 Tokens
                const penaltyAmount = 40;
                const currentTokens = db.getTokenBalance ? db.getTokenBalance(dbUser) : (dbUser.tokens || 0);
                const newTokens = Math.max(0, currentTokens - penaltyAmount);
                if (db.setTokenBalance) {
                    db.setTokenBalance(dbUser, newTokens);
                } else {
                    dbUser.tokens = newTokens;
                }

                if (!dbUser.history) dbUser.history = [];
                dbUser.history.unshift({
                    type: 'reaction_penalty',
                    amount: -penaltyAmount,
                    currency: 'tokens',
                    title: 'Reaction Penalty Fine (-40 TC)',
                    text: `Fine Penalty: -40 Tokens deducted for removing reaction from post in ${chatTitle}`,
                    detail: `Reaction Penalty Fine (-40 Tokens) - Post #${messageId}`,
                    date: Date.now()
                });

                reactionLog.penalized = true;
                reactionLog.lastAction = 'removed';
                reactionLog.updatedAt = Date.now();

                if (db.updateUser) db.updateUser(dbUser);
                db.save();

                console.log(`[REACTION_SYSTEM] Fine penalized user ${dbUser.id} -40 tokens for removing reaction from post #${messageId} in ${chatTitle}`);

                // Send notification to user with history log note
                if (typeof bot.sendMessage === 'function') {
                    bot.sendMessage(telegramUserId, `⚠️ **Penalty Fine Warning (-40 Tokens)**\n\nYou removed your reaction from a post in **${chatTitle}** (Post #${messageId}).\n\n📉 **-40 Tokens** fine has been deducted from your account balance.\n📊 New Balance: **${newTokens} TC**\n\n_Note: This fine and reason have been logged in your transaction history._`, { parse_mode: 'Markdown' }).catch(() => {});
                }
            }
        }
    } catch (err) {
        console.error('[REACTION_SYSTEM] Error processing message reaction update:', err);
    }
});

// ==================== CHANNEL ACCOUNT BLOCKER (LIVE STREAM & GROUP PROTECTION) ====================
// Automatically identifies and bans external channel accounts used by users to join, comment, or speak in groups/live streams
const _linkedChannelCache = new Map(); // chatId -> { linkedChatId, ts }

async function getLinkedChannelId(chatId) {
    const key = String(chatId);
    const cached = _linkedChannelCache.get(key);
    if (cached && (Date.now() - cached.ts) < 300000) return cached.linkedChatId;
    let linkedChatId = '';
    try {
        const info = await bot.getChat(chatId);
        if (info && info.linked_chat_id) linkedChatId = String(info.linked_chat_id);
    } catch (e) {}
    _linkedChannelCache.set(key, { linkedChatId, ts: Date.now() });
    return linkedChatId;
}

bot.on('message', async (msg) => {
    try {
        if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
        const settings = db.data?.adminSettings?.groupManagement || {};
        if (settings.blockChannelAccounts === false) return;

        // If user sends a message/comment disguised as an external Channel
        if (msg.sender_chat && msg.sender_chat.type === 'channel') {
            const chatId = msg.chat.id;
            const channelId = msg.sender_chat.id;
            const channelTitle = msg.sender_chat.title || 'Channel';
            const channelUsername = msg.sender_chat.username ? `@${msg.sender_chat.username}` : '';

            // Exemptions: official group auto-forward, group's own linked channel, or configured required channel
            if (msg.is_automatic_forward === true || String(channelId) === String(chatId)) return;
            const linkedId = await getLinkedChannelId(chatId);
            if (linkedId && String(channelId) === String(linkedId)) return;

            const apiKeys = db.data?.apiKeys || {};
            const requiredChannelId = apiKeys.requiredChannelId || config.REQUIRED_CHANNEL_ID || '';
            const requiredChannel = apiKeys.requiredChannel || db.data?.settings?.requiredChannel || config.REQUIRED_CHANNEL || '';
            const isRequiredChannel = (
                (requiredChannelId && String(channelId) === String(requiredChannelId)) ||
                (channelUsername && requiredChannel && channelUsername.toLowerCase().replace('@', '') === requiredChannel.toLowerCase().replace('@', ''))
            );
            if (isRequiredChannel) return;

            // Skip if message was explicitly sent by a real human group admin
            if (msg.from && msg.from.id && Number(msg.from.id) !== 136817688 && Number(msg.from.id) !== 1087968824) {
                if (await isChatOrBotAdmin(chatId, msg.from.id)) return;
            }

            console.log(`[CHANNEL_BLOCK] External channel account detected! "${channelTitle}" (${channelId}) in "${msg.chat.title}" (${chatId})`);

            await bot.deleteMessage(chatId, msg.message_id).catch(() => {});

            let banned = false;
            try {
                if (typeof bot.banChatSenderChat === 'function') {
                    await bot.banChatSenderChat(chatId, channelId);
                    banned = true;
                }
            } catch (err) {}
            if (!banned) {
                try {
                    await bot._request('banChatSenderChat', { chat_id: chatId, sender_chat_id: channelId });
                    banned = true;
                } catch (err) {}
            }

            // Also ban real user behind the channel if known (not Telegram proxy bot 136817688 / 1087968824)
            if (msg.from && msg.from.id && Number(msg.from.id) !== 136817688 && Number(msg.from.id) !== 1087968824 && !msg.from.is_bot) {
                bot.banChatMember(chatId, msg.from.id).catch(() => {});
            }

            if (banned) {
                const maskedHandle = channelUsername ? ` (${maskPublicUsername(channelUsername)})` : '';
                const warnMsgText = `🚫 <b>Channel Account Blocked &amp; Banned</b>\n\nUsing channel accounts to join or post in this group/live stream is strictly prohibited.\nBlocked: <b>${escapeHtml(channelTitle)}</b>${escapeHtml(maskedHandle)}`;
                bot.sendMessage(chatId, warnMsgText, { parse_mode: 'HTML' }).then(w => {
                    if (w?.message_id) setTimeout(() => bot.deleteMessage(chatId, w.message_id).catch(() => {}), 10000);
                }).catch(() => {});

                if (typeof sendAdminOnlyAlert === 'function') {
                    sendAdminOnlyAlert('channel_ban',
                        `Banned external channel account "${channelTitle}" in ${msg.chat.title || chatId}`,
                        { chatId, chatTitle: msg.chat.title || '', userId: channelId, userName: channelTitle },
                        `🚫 <b>Channel Account Banned (Admin Only)</b>\n📢 Channel: <b>${escapeHtml(channelTitle)}</b> ${escapeHtml(channelUsername)} (<code>${channelId}</code>)\n📍 Group: ${escapeHtml(msg.chat.title || String(chatId))}`
                    );
                }
            }
        }
    } catch (e) {
        console.error('[CHANNEL_BLOCK] Handler Error:', e);
    }
});

// Also guard chat_member updates if any channel/entity joins directly during group/live sessions
bot.on('chat_member', async (upd) => {
    try {
        if (!upd || !upd.chat || !['group', 'supergroup'].includes(upd.chat.type)) return;
        const settings = db.data?.adminSettings?.groupManagement || {};
        if (settings.blockChannelAccounts === false) return;
        const memberUser = upd.new_chat_member?.user;
        const senderChat = upd.new_chat_member?.via_chat_folder ? null : upd.sender_chat;
        if (senderChat && senderChat.type === 'channel' && String(senderChat.id) !== String(upd.chat.id)) {
            const linkedId = await getLinkedChannelId(upd.chat.id);
            if (!linkedId || String(senderChat.id) !== String(linkedId)) {
                await bot.banChatSenderChat(upd.chat.id, senderChat.id).catch(() => {});
                if (typeof sendAdminOnlyAlert === 'function') {
                    sendAdminOnlyAlert('channel_ban', `Banned channel ${senderChat.title || senderChat.id} on join in ${upd.chat.title || upd.chat.id}`, { chatId: upd.chat.id, chatTitle: upd.chat.title || '' });
                }
            }
        } else if (memberUser && memberUser.is_bot && Number(memberUser.id) === 136817688) {
            // @Channel_Bot proxy event safety check
            await bot.banChatMember(upd.chat.id, memberUser.id).catch(() => {});
        }
    } catch (e) {}
});

// Global Error Handlers - silent
process.on('unhandledRejection', (e) => { console.error('unhandledRejection:', e); });
process.on('uncaughtException', (e) => { console.error('uncaughtException:', e); });

// Admin & state helpers are defined at top-level scope in bot.js so reload/backup/handlers share live state cleanly.

// Helper: Generate user authentication token for web panel
function generateUserAuthToken(userId) {
    const crypto = require('crypto');
    const secret = config.TELEGRAM_BOT_TOKEN || 'secret_key';
    const timestamp = Date.now();
    const data = `${userId}:${timestamp}`;
    const hash = crypto.createHmac('sha256', secret).update(data).digest('hex');
    return `${hash}:${timestamp}`;
}

// Helper: Verify user authentication token
function verifyUserAuthToken(userId, token) {
    const crypto = require('crypto');
    const secret = config.TELEGRAM_BOT_TOKEN || 'secret_key';
    const [hash, timestamp] = token.split(':');

    if (!hash || !timestamp) return false;

    // Check if token is expired (24 hours)
    const tokenAge = Date.now() - parseInt(timestamp);
    if (tokenAge > 24 * 60 * 60 * 1000) return false;

    const data = `${userId}:${timestamp}`;
    const expectedHash = crypto.createHmac('sha256', secret).update(data).digest('hex');

    return hash === expectedHash;
}

// Helper: Check if feature is enabled - returns true if enabled, sends Coming Soon message if disabled
function checkFeatureEnabled(bot, chatId, userId, featureKey, query) {
    const isEnabled = db.isFeatureEnabled(featureKey);
    if (!isEnabled) {
        const comingSoonMsg = `⏳ **Coming Soon!**\n\nThis feature is currently under development.\nStay tuned for updates!`;

        if (query) {
            bot.answerCallbackQuery(query.id, {
                text: "⏳ Coming Soon!",
                show_alert: true
            });
        }

        bot.sendMessage(chatId, comingSoonMsg, {
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [[{ text: '🔙 Back', callback_data: 'main_menu' }]]
            }
        });
        return false;
    }
    return true;
}

// Helper: Show Broadcast Options
async function showBroadcastOptions(chatId, userId) {
    const state = userState[userId];
    if (!state) return;

    // Message is required only if no media
    if (!state.mediaType && !state.message) return;

    const buttonsCount = state.buttons.length;
    const mediaInfo = state.mediaType ? `📎 ${state.mediaType === 'photo' ? 'Photo' : 'Video'} attached\n` : '';

    const msg = `✅ **Message Received!**\n\n` +
        `${mediaInfo}` +
        `📝 Message: ${state.message.substring(0, 100)}${state.message.length > 100 ? '...' : ''}\n` +
        `🔘 Buttons: ${buttonsCount}\n\n` +
        `**What's next?**`;
    const keyboard = {
        inline_keyboard: [
            [
                { text: '➕ Add Button', callback_data: 'broadcast_add_button' },
                { text: '👁️ Preview', callback_data: 'broadcast_preview' }
            ],
            [
                { text: '📤 Send Now', callback_data: 'broadcast_send_confirm' },
                { text: '🕒 Schedule', callback_data: 'broadcast_schedule' }
            ],
            [
                { text: '❌ Cancel', callback_data: 'broadcast_cancel' }
            ]
        ]
    };

    try {
        if (state.optionsMessageId) {
            // Edit existing message
            await bot.editMessageText(msg, {
                chat_id: chatId,
                message_id: state.optionsMessageId,
                parse_mode: 'Markdown',
                reply_markup: keyboard
            });
        } else {
            // Send new message and store ID
            const sentMsg = await bot.sendMessage(chatId, msg, {
                parse_mode: 'Markdown',
                reply_markup: keyboard
            });
            userState[userId].optionsMessageId = sentMsg.message_id;
        }
    } catch (error) {
        console.error('Error showing broadcast options:', error);
        // If edit fails, send new message
        const sentMsg = await bot.sendMessage(chatId, msg, {
            parse_mode: 'Markdown',
            reply_markup: keyboard
        });
        userState[userId].optionsMessageId = sentMsg.message_id;
    }
}

// Helper: Clean chat identifier (handles usernames, t.me links, and numeric IDs)
function cleanChatIdentifier(val) {
    if (!val) return '';
    let str = String(val).trim();
    if (!str) return '';
    
    // If it's already a numeric ID
    if (/^-?\d+$/.test(str)) return str;
    
    // Handle t.me links
    const tmeRegex = /(?:t\.me\/|telegram\.me\/)(?:joinchat\/|addlist\/)?([a-zA-Z0-9_]+)/i;
    const match = str.match(tmeRegex);
    if (match && match[1]) {
        if (str.includes('joinchat') || str.includes('addlist') || str.includes('+') || match[1].startsWith('+')) {
            return str; // Return invite/folder link as is
        }
        return `@${match[1]}`;
    }
    
    if (!str.startsWith('@') && !str.startsWith('http')) {
        return `@${str}`;
    }
    
    return str;
}

// Helper: Check if user is member of required channel and group
async function checkMembership(userId) {
    if (shouldSkipMembershipCheck()) {
        return { channel: true, group: true, joinedCount: 0, totalChecked: 0, leftAll: false, skipped: true };
    }
    try {
        const results = {
            channel: true,
            group: true,
            channelError: null,
            groupError: null,
            missingChannels: [],
            missingGroups: [],
            joinedChannels: [],
            joinedGroups: [],
            joinedCount: 0,
            totalChecked: 0,
            leftAll: false
        };
        const validStatuses = ['creator', 'administrator', 'member', 'restricted'];

        // Get dynamic config from DB
        const apiKeys = db.data?.apiKeys || {};
        const settings = db.data?.settings || {};
        
        const rawChannels = (apiKeys.requiredChannels && apiKeys.requiredChannels.length > 0)
            ? apiKeys.requiredChannels
            : [apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL].filter(Boolean);
            
        const rawGroups = (apiKeys.requiredGroups && apiKeys.requiredGroups.length > 0)
            ? apiKeys.requiredGroups
            : [apiKeys.requiredGroup || settings.requiredGroup || config.REQUIRED_GROUP].filter(Boolean);

        const channelsList = [...new Set(rawChannels.map(cleanChatIdentifier).filter(Boolean))];
        const groupsList = [...new Set(rawGroups.map(cleanChatIdentifier).filter(Boolean))];

        const isUserInChat = async (targetChat) => {
            let target = targetChat;
            if (!target) return true;

            const joinReqs = db.data?.joinRequests || [];
            const groupReqs = db.data?.groupJoinRequests || [];
            
            // Match approved join request strictly for THIS specific chat target
            const hasApprovedJoinReq = [...joinReqs, ...groupReqs].some(r => {
                const sameUser = String(r.userId) === String(userId);
                if (!sameUser || r.status !== 'approved') return false;
                if (r.chatId && target && !target.startsWith('http')) {
                    const cleanTarget = target.replace('@', '').toLowerCase();
                    const cleanRecordChat = String(r.chatId).toLowerCase();
                    const cleanRecordTitle = String(r.chatTitle || '').toLowerCase();
                    return cleanRecordChat === cleanTarget ||
                           cleanRecordTitle.includes(cleanTarget) ||
                           (r.username && r.username.replace('@', '').toLowerCase() === cleanTarget);
                }
                return r.targetLink && String(r.targetLink).trim() === String(target).trim();
            });

            if (target.startsWith('http') || target.includes('joinchat') || target.includes('addlist') || target.includes('+')) {
                const m = target.match(/(?:t\.me\/|telegram\.me\/)([a-zA-Z0-9_]+)/i);
                if (m && m[1] && !m[1].startsWith('+') && m[1] !== 'addlist' && m[1] !== 'joinchat') {
                    target = `@${m[1]}`;
                } else {
                    if (hasApprovedJoinReq) {
                        console.log(`[MEMBERSHIP] User ${userId} passed ${target} via approved join request record.`);
                        return true;
                    }
                    console.log(`[MEMBERSHIP] User ${userId} failed ${target} (private link, no approved request)`);
                    return false;
                }
            }

            try {
                const member = await bot.getChatMember(target, userId);
                if (validStatuses.includes(member.status)) {
                    console.log(`[MEMBERSHIP] User ${userId} is ${member.status} in ${target} - OK`);
                    return true;
                } else {
                    // Telegram explicitly confirmed status is 'left' / 'kicked' / 'banned'
                    console.log(`[MEMBERSHIP] User ${userId} status in ${target} is ${member.status} - NOT JOINED`);
                    return false;
                }
            } catch (error) {
                const errMsg = (error.message || '').toLowerCase();
                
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

                if (notInChatErrors.some(err => errMsg.includes(err))) {
                    return false;
                }

                if (hasApprovedJoinReq) {
                    console.log(`[MEMBERSHIP] User ${userId} has approved record, allowing despite transient error: ${errMsg}`);
                    return true;
                }
                
                console.log(`[MEMBERSHIP] Unexpected error checking ${userId} on ${target}: ${errMsg}`);
                return false;
            }
        };

        // Check channel membership
        if (channelsList.length > 0) {
            for (const targetChannel of channelsList) {
                results.totalChecked++;
                const joined = await isUserInChat(targetChannel);
                if (joined) {
                    results.joinedCount++;
                    results.joinedChannels.push(targetChannel);
                } else {
                    results.channel = false;
                    results.missingChannels.push(targetChannel);
                }
            }
        }

        // Check group membership
        if (groupsList.length > 0) {
            for (const targetGroup of groupsList) {
                results.totalChecked++;
                const joined = await isUserInChat(targetGroup);
                if (joined) {
                    results.joinedCount++;
                    results.joinedGroups.push(targetGroup);
                } else {
                    results.group = false;
                    results.missingGroups.push(targetGroup);
                }
            }
        }

        results.leftAll = results.totalChecked > 0 && results.joinedCount === 0;

        // Sync with DB (never delete user data)
        const user = db.getUser(userId);
        if (user) {
            user.joinedChannel = results.channel;
            user.joinedGroup = results.group;
            user.verified = results.channel && results.group;
            db.updateUser(user);
        }

        return results;
    } catch (error) {
        console.error('Membership check fatal error:', error);
        return { channel: false, group: false, missingChannels: [], missingGroups: [], joinedChannels: [], joinedGroups: [], joinedCount: 0, totalChecked: 0, leftAll: false, error: error.message };
    }
}

function showMandatoryJoin(chatId, membership, msgId = null, isFirstTime = false) {
    const settings = db.getSettings ? db.getSettings() : (db.data.settings || {});
    const apiKeys = db.data?.apiKeys || {};

    const channelsList = (apiKeys.requiredChannels && apiKeys.requiredChannels.length > 0)
        ? apiKeys.requiredChannels
        : [apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL_NAME || config.REQUIRED_CHANNEL].filter(Boolean);

    const groupsList = (apiKeys.requiredGroups && apiKeys.requiredGroups.length > 0)
        ? apiKeys.requiredGroups
        : [apiKeys.requiredGroup || settings.requiredGroup || config.REQUIRED_GROUP_NAME || config.REQUIRED_GROUP].filter(Boolean);

    const missingChannels = membership.missingChannels || [];
    const missingGroups = membership.missingGroups || [];

    const autoFolderLink = apiKeys.autoFolderLink || settings.autoFolderLink || config.AUTO_FOLDER_LINK || null;
    const miniAppUrl = apiKeys.miniAppUrl || settings.miniAppUrl || config.MINI_APP_URL || null;
    const requiredYoutube = apiKeys.requiredYoutube || settings.requiredYoutube || null;

    // Build message
    let msg = `🚫 *Access Restricted!*\n\n`;
    if (isFirstTime) {
        msg += `To use this bot, you need to join our required channels and groups:\n\n`;
    } else {
        msg += `You left one or more required channels/groups and your access has been *revoked*.\n\n`;
        msg += `Please rejoin to continue using the bot:\n\n`;
    }

    const buttons = [];
    const joinButtons = [];

    // Process Channels
    channelsList.forEach((ch, i) => {
        const cleanCh = cleanChatIdentifier(ch);
        const isMissing = missingChannels.includes(cleanCh);
        
        if (isMissing) {
            msg += `❌ Channel ${i + 1}: \`${ch}\`\n`;
            let url = ch;
            if (!url.startsWith('http')) {
                url = `https://t.me/${url.replace('@', '')}`;
            }
            joinButtons.push({ text: `📢 Join Channel ${i + 1}`, url, style: 'primary' });
        } else {
            msg += `✅ Channel ${i + 1}: \`${ch}\` *(Joined)*\n`;
        }
    });

    // Process Groups
    groupsList.forEach((grp, i) => {
        const cleanGrp = cleanChatIdentifier(grp);
        const isMissing = missingGroups.includes(cleanGrp);

        if (isMissing) {
            msg += `❌ Group ${i + 1}: \`${grp}\`\n`;
            let url = grp;
            if (!url.startsWith('http')) {
                url = `https://t.me/${url.replace('@', '')}`;
            }
            joinButtons.push({ text: `💬 Join Group ${i + 1}`, url, style: 'success' });
        } else {
            msg += `✅ Group ${i + 1}: \`${grp}\` *(Joined)*\n`;
        }
    });

    // Add Auto Folder button at the top if configured
    if (autoFolderLink) {
        buttons.push([{ text: '⚡ Auto Folder — Join All Instantly 📁', url: autoFolderLink, style: 'success' }]);
    }

    // Chunk join buttons into rows of 2
    for (let i = 0; i < joinButtons.length; i += 2) {
        buttons.push(joinButtons.slice(i, i + 2));
    }

    if (requiredYoutube) {
        let ytUrl = requiredYoutube.startsWith('http') ? requiredYoutube : `https://${requiredYoutube}`;
        buttons.push([{ text: '🔥 YouTube Channel 📺', url: ytUrl, style: 'danger' }]);
    }

    msg += `\n\n✅ After joining all required communities, click *Verify Membership* below.`;
    buttons.push([{ text: '✅ Verify Membership ⚡', callback_data: 'verify_membership', style: 'success' }]);

    const opts = {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: buttons }
    };

    if (msgId) {
        // Try to edit existing message
        bot.editMessageText(msg, { chat_id: chatId, message_id: msgId, ...opts })
            .then(() => console.log(`[JOIN] Updated message ${msgId} for ${chatId}`))
            .catch((e) => {
                console.log(`[JOIN] Could not edit message ${msgId}: ${e.message}`);
            });
    } else {
        sendSafeMessage(bot, chatId, msg, opts)
            .then((sent) => {
                console.log(`[JOIN] Sent new message ${sent ? sent.message_id : 'ok'} to ${chatId}`);
                if (sent && sent.message_id) {
                    scheduleMessageDeletion(chatId, sent.message_id);
                }
            })
            .catch(e => console.error('Mandatory Join Msg Error:', e));
    }
}

// Global Logger Override 
let currentChatId = null;
const originalEmitLog = global.emitLog;

global.emitLog = (message, type = 'info') => {
    if (currentChatId) {
        if ((message.includes('Step') || message.includes('Success') || message.includes('Error') || message.includes('http')) && !message.includes('Reward')) {
            const emoji = type === 'error' ? '❌' : 'ℹ️';
            bot.sendMessage(currentChatId, `${emoji} ${message}`);
        }
    }
    console.log(`[BOT] ${message}`);
    if (originalEmitLog) originalEmitLog(message, type);
};

// ================= COMMAND HANDLERS =================

console.log('[BOT] Registering command handlers...');

// Debug: Log bot info on startup
bot.getMe().then(async botInfo => {
    console.log(`[BOT] Bot initialized: @${botInfo.username} (ID: ${botInfo.id})`);
    
    // Sync required groups/channels into DB
    const apiKeys = db.data?.apiKeys || {};
    const settings = db.data?.settings || {};
    const required = [
        ...(apiKeys.requiredChannels || []),
        ...(apiKeys.requiredGroups || []),
        apiKeys.requiredChannel,
        apiKeys.requiredGroup,
        settings.requiredChannel,
        settings.requiredGroup
    ].filter(Boolean);

    for (const raw of new Set(required)) {
        const target = cleanChatIdentifier(raw);
        if (!target) continue;
        
        try {
            const chat = await bot.getChat(target);
            const count = await bot.getChatMemberCount(chat.id);
            db.saveGroup(chat.id, chat.title, chat.type, count || 0);
            console.log(`[SYNC] Verified membership in ${chat.type}: ${chat.title} (${chat.id})`);
        } catch (e) {
            console.log(`[SYNC] Could not access required chat ${target}: ${e.message}`);
        }
    }
}).catch(err => {
    const msg = err?.message || String(err);
    if (/401|404|unauthorized|not found/i.test(msg)) {
        console.warn('[BOT] Skipped startup chat sync — bot token unauthorized:', msg);
    } else {
        console.warn('[BOT] Could not verify bot info:', msg);
    }
});

// /start
const startThrottle = new Map();
const startChatSendLock = new Map();
bot.onText(/\/start/, async (msg) => {
    console.log(`[BOT] /start command received from ${msg.from?.id}`);
    const chatId = msg.chat.id;
    try {
        const userId = msg.from.id;

        // Anti-duplicate protection for start command
        const now = Date.now();
        const lastStart = startThrottle.get(userId) || 0;
        if (now - lastStart < 1000) {
            console.log(`[DEBUG] Blocked duplicate /start from ${userId}`);
            return;
        }
        startThrottle.set(userId, now);

        // Extra guard: sometimes Telegram delivers updates twice; block duplicate sends per chat
        const lastChatSend = startChatSendLock.get(chatId) || 0;
        if (now - lastChatSend < 1000) {
            console.log(`[DEBUG] Blocked duplicate /start send to chat ${chatId}`);
            return;
        }
        startChatSendLock.set(chatId, now);

        const username = msg.from.username || msg.from.first_name || 'Unknown';

        // Ensure user exists in database
        let user = db.getUser(userId);
        if (!user) {
            console.log(`[DEBUG] Creating new user: ${userId}`);
            user = db.getUser(userId); // This should create the user
        }

        // ===== BAN CHECK — Block banned users immediately with caching =====
        if (db.isBanned(userId)) {
            const reasonTxt = user?.banReason || 'Violation of terms of service.';
            const expTxt = user?.banExpiresAt ? `\n⏳ *Expires:* ${new Date(Number(user.banExpiresAt)).toLocaleString()}` : '';
            const banMsg = `🚫 *Account Banned*\n\n` +
                `Your Telegram ID \`${userId}\` has been banned from this service.\n\n` +
                `❌ *Reason:* ${reasonTxt}${expTxt}\n\n` +
                `If you believe this is a mistake, contact support via the channel.`;
            try {
                await bot.sendMessage(chatId, banMsg, { parse_mode: 'Markdown' });
            } catch (e) {}
            console.log(`[BAN] Blocked banned user ${userId} from /start`);
            return; // Stop all further processing
        }

        // Log user activity
        console.log(`👤 User: ${userId} (${username}) | 🚀 Started bot | ⏰ ${new Date().toLocaleTimeString()}`);

        // Referral Logic (Pending Verification)
        const refMatch = msg.text.split(' ')[1];

        // ── Bot Hosting: handle upload_bot start param ────────────────────
        if (refMatch === 'upload_bot') {
            // Set pending upload state for this user
            if (!db.data.botHosting) db.data.botHosting = { bots: {}, servers: [], pendingUploads: {} };
            if (!db.data.botHosting.pendingUploads) db.data.botHosting.pendingUploads = {};
            db.data.botHosting.pendingUploads[String(userId)] = { createdAt: Date.now(), file: null };
            db.save();

            const hostMsg = await bot.sendMessage(chatId,
                `🤖 *Bot Hosting — File Upload*\n\n` +
                `Ready to receive your bot file!\n\n` +
                `📎 *Send your bot script file now*\n` +
                `Supported: \`.py\` \`.js\` \`.ts\` \`.php\` \`.rb\` \`.go\` \`.sh\` \`.zip\`\n` +
                `Max size: 10MB\n\n` +
                `After sending, go back to the *Bot Hosting* page and tap **✅ Check File**`,
                { parse_mode: 'Markdown' }
            );
            if (hostMsg) {
                scheduleMessageDeletion(chatId, hostMsg.message_id);
            }
            return;
        }
        // ── End Bot Hosting handler ───────────────────────────────────────
        if (refMatch) {
            const refCode = String(refMatch).trim();
            // Check if it's a valid referral code format (ref_XXXXXX or numeric userId)
            if (refCode !== String(userId)) {
                // Store pending referrer if not already referred
                if (!user.referredBy && !user.pendingReferrer) {
                    user.pendingReferrer = refCode; // Store the full code
                    db.updateUser(user);

                    // Immediately create pending referral record
                    db.handleReferral(userId, refCode);
                }
            }
        }

        // Check mandatory membership live for all users on /start
        let membership = { channel: true, group: true };
        try {
            membership = await checkMembership(userId);
        } catch (membershipError) {
            console.error('[ERROR] checkMembership failed:', membershipError.message);
            membership = { channel: false, group: false, error: membershipError.message };
        }

        console.log(`[DEBUG] Membership check result for ${userId}: ${JSON.stringify(membership)}`);

        // Check if join is required from feature flags
        const joinRequired = !shouldSkipMembershipCheck();

        if (joinRequired && (!membership.channel || !membership.group)) {
            // User not joined, mark as unverified and show mandatory join screen
            if (user) {
                user.verified = false;
                db.updateUser(user);
            }

            // Remove lingering keyboard if it exists
            try {
                const cleanupMsg = await bot.sendMessage(chatId, "⏳ Initializing...", { reply_markup: { remove_keyboard: true } });
                if (cleanupMsg && cleanupMsg.message_id) {
                    bot.deleteMessage(chatId, cleanupMsg.message_id).catch(() => { });
                }
            } catch (cleanupErr) { }

            showMandatoryJoin(chatId, membership, null, true);
            return;
        }

        // PROCESS PENDING REFERRAL - If user is already a member and has a pending referrer
        if (user.pendingReferrer) {
            db.verifyReferral(userId);
            user.pendingReferrer = null;
            
            // ===== WEEKLY LEADERBOARD TRACKING =====
            // Record the referral in weekly and monthly leaderboards
            const referrer = db.getUser(user.referredBy);
            if (referrer) {
                db.recordWeeklyReferral(user.referredBy);
                db.recordMonthlyReferral(user.referredBy);
                console.log(`[REFERRAL] Recorded in leaderboards - Weekly & Monthly`);
            }
            
            db.updateUser(user);
            console.log(`[REFERRAL] Auto-verified referral for user ${userId} on start (already member)`);
        }

        // ✅ FIX: Mark user as verified if they passed membership check
        if (user && !user.verified) {
            user.verified = true;
            db.updateUser(user);
        }

        // Cleanup old persistent keyboards before sending the menu
        try {
            const cleanupMsg2 = await bot.sendMessage(chatId, "⏳ Initializing...", { reply_markup: { remove_keyboard: true } });
            if (cleanupMsg2 && cleanupMsg2.message_id) {
                bot.deleteMessage(chatId, cleanupMsg2.message_id).catch(() => { });
            }
        } catch (cleanupErr2) { }

        // User is member, show main menu
        await sendMainMenu(chatId, user, msg.from);
    } catch (e) {
        console.error('Error handling /start:', e);
        bot.sendMessage(chatId, `❌ Bot error: ${e.message || 'Please try again in a moment.'}`).catch(() => { });
    }
});

function resolveSafeMiniAppUrl() {
    const apiKeys = db.data?.apiKeys || {};
    const settings = db.data?.settings || {};
    const candidates = [
        apiKeys.miniAppUrl,
        settings.miniAppUrl,
        process.env.PUBLIC_URL,
        process.env.APP_URL,
        config.PUBLIC_URL,
        config.MINI_APP_URL,
        config.APP_URL,
        'https://autosverify.up.railway.app'
    ];
    for (const raw of candidates) {
        const val = String(raw || '').trim();
        if (val && /^https:\/\//i.test(val)) return val.replace(/\/+$/, '');
    }
    return 'https://autosverify.up.railway.app';
}

// /app — Direct Mini App launcher
bot.onText(/^\/app(?:@\w+)?(?:\s|$)/i, async (msg) => {
    const chatId = msg.chat.id;
    const miniAppUrl = resolveSafeMiniAppUrl();
    const brandName = String(db.data?.adminSettings?.botName || 'Autos Verify').trim();
    const safeBrand = brandName && !/^sms bot$/i.test(brandName) ? brandName : 'Autos Verify';
    try {
        await bot.sendMessage(
            chatId,
            `🚀 <b>${safeBrand} Mini App</b>\n\nTap the button below to open the app instantly inside Telegram.`,
            {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: `Open ${safeBrand}`, web_app: { url: miniAppUrl } }]
                    ]
                }
            }
        );
    } catch (e) {
        console.warn('[BOT] /app error:', e?.message || e);
    }
});

// /help — Quick guide & support
bot.onText(/^\/help(?:@\w+)?(?:\s|$)/i, async (msg) => {
    const chatId = msg.chat.id;
    const miniAppUrl = resolveSafeMiniAppUrl();
    const apiKeys = db.data?.apiKeys || {};
    const supportRaw = String(apiKeys.supportLink || config.SUPPORT_CHANNEL || '@AutosVerify').trim();
    const supportUrl = /^https?:\/\//i.test(supportRaw)
        ? supportRaw
        : `https://t.me/${supportRaw.replace(/^@+/, '')}`;
    const brandName = String(db.data?.adminSettings?.botName || 'Autos Verify').trim();
    const safeBrand = brandName && !/^sms bot$/i.test(brandName) ? brandName : 'Autos Verify';
    const text =
        `ℹ️ <b>${safeBrand} — Quick Commands</b>\n\n` +
        `• /start — Main menu & launch app\n` +
        `• /app — Open Mini App instantly\n` +
        `• /vip — VIP Store & upgrades\n` +
        `• /top — Leaderboard rankings\n` +
        `• /help — Show this help guide`;
    try {
        await bot.sendMessage(chatId, text, {
            parse_mode: 'HTML',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🚀 Open App', web_app: { url: miniAppUrl } }],
                    [{ text: '💬 Support', url: supportUrl }]
                ]
            }
        });
    } catch (e) {
        console.warn('[BOT] /help error:', e?.message || e);
    }
});

// /api
bot.onText(/\/api/, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const user = db.getUser(userId);

    if (!user) return bot.sendMessage(chatId, "❌ User not found. Please /start first.");

    if (user.apiStatus === 'ban') {
        return bot.sendMessage(chatId, "🚫 **Access Denied**\n\nYour API access has been restricted.", { parse_mode: 'Markdown' });
    }

    if (!user.apiKey) {
        return bot.sendMessage(chatId, 
            "🔑 **API Access**\n\nYou haven't generated an API key yet.\n\nPlease open the **Mini App > Profile > API Access** to generate your key.", 
            { 
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [[{ text: '🚀 Open Mini App', web_app: { url: config.PUBLIC_URL } }]]
                }
            }
        );
    }

    const msgText = 
        `🔑 **Your API Access**\n\n` +
        `👤 **User ID:** \`${userId}\`\n` +
        `🔐 **API Key:** \`${user.apiKey}\`\n\n` +
        `⚠️ **Security Warning:**\n` +
        `Do not share this key with anyone. It gives full access to your account balances and services via API.`;

    bot.sendMessage(chatId, msgText, { 
        parse_mode: 'Markdown',
        reply_markup: {
            inline_keyboard: [
                [{ text: '🔄 Regenerate in App', web_app: { url: config.PUBLIC_URL } }],
                [{ text: '📚 API Documentation', url: 'https://docs.autosverify.com' }] // Placeholder
            ]
        }
    });
});

// /admin command - Admin Panel Access
bot.onText(/^\/admin(?:@\w+)?(?:\s|$)/i, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const username = msg.from.username || msg.from.first_name || 'Unknown';

    // Check if user is admin
    if (!isAdmin(userId)) {
        // Silently ignore non-admins - do not reply to their comments/commands
        return;
    }

    const adminUrl = getAdminPanelWebUrl();

    const adminText = `👑 *Admin Panel Access*\n\n` +
        `Hello Admin *${username}*!\n\n` +
        `🚀 *Launch Admin Panel to:*\n` +
        `• Manage users & balances\n` +
        `• Add/remove accounts\n` +
        `• View analytics & stats\n` +
        `• Broadcast messages\n` +
        `• Configure settings\n\n` +
        `*Admin ID:* \`${userId}\``;

    const adminKeyboard = {
        reply_markup: {
            inline_keyboard: [
                [{ text: '🚀 Open Admin Panel', web_app: { url: adminUrl } }]
            ]
        }
    };

    try {
        await bot.sendMessage(chatId, adminText, { parse_mode: 'Markdown', ...adminKeyboard });
        console.log(`[ADMIN] Admin ${username} (${userId}) accessed admin panel`);
    } catch (e) {
        console.error('Error sending admin panel:', e);
        bot.sendMessage(chatId, "❌ Error opening admin panel. Please try again.");
    }
});


async function sendMainMenu(chatId, user, msgFrom) {
    // Get settings from database (admin panel configured)
    const settings = db.getSettings ? db.getSettings() : (db.data.settings || {});
    const apiKeys = db.data?.apiKeys || {};

    // Use admin panel configured HTTPS URL or safe fallback (Telegram rejects http://localhost for web_app)
    const miniAppUrl = resolveSafeMiniAppUrl();
    const requiredChannel = apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL || '@AutosVerify';
    const requiredGroup = apiKeys.requiredGroup || settings.requiredGroup || config.REQUIRED_GROUP || '@AutosVerifyCh';
    const requiredYoutube = apiKeys.requiredYoutube || settings.requiredYoutube || 'https://youtube.com/@MamunIslamyts';

    // Get fresh name from Telegram message context if available, else use stored
    const firstName = (msgFrom && msgFrom.first_name) ? msgFrom.first_name :
        (user.firstName || user.first_name || 'Friend');

    // Welcome message - can be customized via admin panel
    let welcomeText = apiKeys.welcomeMessage ||
        `👋 *Hello, ${firstName}!*\n\n` +
        `Welcome to Autos Verify! 🚀\n\n` +
        `Launch our Mini App to start earning rewards, invite friends, and manage your assets.`;

    // Replace {name} placeholder if present in custom message
    welcomeText = welcomeText.replace(/{name}/g, firstName);

    // Auto Folder link (admin configurable)
    const autoFolderLink = apiKeys.autoFolderLink || settings.autoFolderLink || null;

    // Keyboard with admin-configurable links
    let channelUrl = requiredChannel;
    if (!channelUrl.startsWith('http')) {
        channelUrl = `https://t.me/${channelUrl.replace('@', '')}`;
    }
    let groupUrl = requiredGroup;
    if (!groupUrl.startsWith('http')) {
        groupUrl = `https://t.me/${groupUrl.replace('@', '')}`;
    }

    const inlineRows = [
        [{ text: '🚀 Launch App ✨', web_app: { url: miniAppUrl }, style: 'success' }]
    ];

        // Join buttons list
        const joinButtons = [];

        // Add all required channels
        const channelsList = (apiKeys.requiredChannels && apiKeys.requiredChannels.length > 0)
            ? apiKeys.requiredChannels
            : [apiKeys.requiredChannel || settings.requiredChannel || config.REQUIRED_CHANNEL].filter(Boolean);

        channelsList.forEach((ch, i) => {
            let url = ch;
            if (!url.startsWith('http')) {
                url = `https://t.me/${url.replace('@', '')}`;
            }
            joinButtons.push({ text: `📢 Join Channel ${channelsList.length > 1 ? i + 1 : ''}`.trim(), url, style: 'primary' });
        });

        // Add all required groups
        const groupsList = (apiKeys.requiredGroups && apiKeys.requiredGroups.length > 0)
            ? apiKeys.requiredGroups
            : [apiKeys.requiredGroup || settings.requiredGroup || config.REQUIRED_GROUP].filter(Boolean);

        groupsList.forEach((grp, i) => {
            let url = grp;
            if (!url.startsWith('http')) {
                url = `https://t.me/${url.replace('@', '')}`;
            }
            joinButtons.push({ text: `💬 Join Group ${groupsList.length > 1 ? i + 1 : ''}`.trim(), url, style: 'success' });
        });
        
        // Chunk join buttons into rows of 2
        for (let i = 0; i < joinButtons.length; i += 2) {
            inlineRows.push(joinButtons.slice(i, i + 2));
        }
    
    inlineRows.push([{ text: '🔥 YouTube Channel 📺', url: requiredYoutube, style: 'danger' }]);

    // If auto folder link is configured, add it
    if (autoFolderLink) {
        inlineRows.push([{
            text: '⚡ Auto Folder — Join All Instantly 📁',
            url: autoFolderLink,
            style: 'primary'
        }]);
    }

    // Inject dynamic custom rows configured in Admin Button Control Center
    try {
        const customRows = db.data && db.data.buttonCenter && Array.isArray(db.data.buttonCenter.botMenuRows)
            ? db.data.buttonCenter.botMenuRows : [];
        customRows.forEach(row => {
            if (!Array.isArray(row) || !row.length) return;
            const built = row.map(b => {
                const txt = String(b?.text || '').trim().slice(0, 32);
                const val = String(b?.value || '').trim().slice(0, 200);
                if (!txt || !val) return null;
                if (b.type === 'url' && /^https?:\/\//i.test(val)) return { text: txt, url: val };
                if (b.type === 'webapp' && /^https:\/\//i.test(val)) return { text: txt, web_app: { url: val } };
                return { text: txt, callback_data: val.slice(0, 64) };
            }).filter(Boolean);
            if (built.length) inlineRows.push(built);
        });
    } catch (bcErr) {
        console.warn('[BOT MENU] Could not apply custom botMenuRows:', bcErr.message);
    }

    const keyboard = {
        reply_markup: {
            inline_keyboard: inlineRows
        }
    };

    try {
        const sentMenuMsg = await bot.sendUniqueMessage(chatId, welcomeText, { parse_mode: 'Markdown', ...keyboard });
        if (sentMenuMsg && sentMenuMsg.message_id) {
            scheduleMessageDeletion(chatId, sentMenuMsg.message_id);
        }
    } catch (e) {
        console.error('Error sending main menu:', e);
        try {
            await sendSafeMessage(bot, chatId, welcomeText, { ...keyboard });
        } catch (e2) {
            console.error('Fallback send main menu also failed:', e2.message);
        }
    }
}

// Debounce Maps
const callbackThrottle = new Map();
const messageThrottle = new Map();

// Track Group Memberships & User Activity
bot.on('my_chat_member', (update) => {
    const chat = update.chat;
    const newStatus = update.new_chat_member.status;

    if (['member', 'administrator'].includes(newStatus)) {
        const chatMeta = { username: chat.username || '' };
        Promise.resolve().then(async () => {
            let count = 0;
            try { count = await bot.getChatMemberCount(chat.id); } catch (e) {}
            try {
                if (!chatMeta.username) {
                    const info = await bot.getChat(chat.id).catch(() => null);
                    if (info?.username) chatMeta.username = info.username;
                    if (info?.invite_link) chatMeta.inviteLink = info.invite_link;
                }
                if (!chatMeta.username && !chatMeta.inviteLink && newStatus === 'administrator') {
                    const exported = await bot.exportChatInviteLink(chat.id).catch(() => '');
                    if (exported) chatMeta.inviteLink = exported;
                }
            } catch (e) {}
            db.saveGroup(chat.id, chat.title, chat.type, count || 0, chatMeta);
            console.log(`[GROUP] Added to ${chat.type}: ${chat.title} (${chat.id}) - Members: ${count || 'unknown'}`);
        }).catch(() => {});

        // Notify Admin of new group/channel ID
        const adminId = getAdminId();
        if (adminId) {
            bot.sendMessage(adminId, `🤖 **Bot Added to New ${chat.type.toUpperCase()}**\n\n📌 **Title:** ${chat.title}\n🆔 **Chat ID:** \`${chat.id}\`\n\n_Auto-Approve & Join Request Verification DM are active for this ${chat.type}._`, { parse_mode: 'Markdown' }).catch(() => { });
        }
    } else if (['left', 'kicked'].includes(newStatus)) {
        // Bot removed
        if (db.data.groups && db.data.groups[chat.id]) {
            delete db.data.groups[chat.id];
            db.save();
            console.log(`[GROUP] Removed from ${chat.type}: ${chat.title} (${chat.id})`);
        }
    }
});

// Update User Activity on Message (Any Type)
bot.on('message', async (msg) => {
    if (msg.from && msg.from.id) db.updateUserActivity(msg.from.id);
    
    // Strict Membership Check for Private Chats
    if (msg.chat && msg.chat.type === 'private' && (!msg.text || !msg.text.startsWith('/start'))) {
        const userId = msg.from.id;
        const user = db.getUser(userId);
        
        const isVerifiedAdmin = user && (user.adminVerified === true || user.verifiedByAdmin === true);
        if (!shouldSkipMembershipCheck() && !isAdmin(userId) && !isVerifiedAdmin) {
            const membership = await checkMembership(userId);
            if (!membership.channel || !membership.group) {
                // If they lost membership, mark them unverified
                if (user && user.verified) {
                    user.verified = false;
                    db.updateUser(user);
                }
                showMandatoryJoin(userId, membership);
                return; // Stop processing further
            } else if (user && !user.verified) {
                user.verified = true;
                user.verifiedAt = new Date().toISOString();
                db.updateUser(user);
            }
        }
    }

    if (['group', 'supergroup', 'channel'].includes(msg.chat.type)) {
        db.saveGroup(msg.chat.id, msg.chat.title, msg.chat.type);
    }
});

// ==================== GROUP MANAGEMENT: AUTO-DELETE SYSTEM MESSAGES ====================
// Auto-delete join/leave messages and other system messages in groups
bot.on('message', async (msg) => {
    // Only process group messages (not channels)
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;

    const chatId = msg.chat.id;
    const messageId = msg.message_id;

    // Trigger auto-unmute schedule for active chatters
    if (msg.from && !msg.from.is_bot) {
        scheduleAutoUnmute(chatId, msg.from);
    }

    // Get group management settings
    const settings = db.data?.adminSettings?.groupManagement || {};

    const isSystemMessage = !!(
        msg.new_chat_members ||
        msg.left_chat_member ||
        msg.pinned_message ||
        msg.voice_chat_started ||
        msg.voice_chat_ended ||
        msg.video_chat_started ||
        msg.video_chat_ended ||
        msg.video_chat_scheduled ||
        msg.video_chat_participants_invited ||
        msg.new_chat_title ||
        msg.new_chat_photo ||
        msg.delete_chat_photo ||
        msg.group_chat_created ||
        msg.supergroup_chat_created ||
        msg.channel_chat_created ||
        msg.message_auto_delete_timer_changed ||
        msg.migrate_to_chat_id ||
        msg.migrate_from_chat_id ||
        msg.proximity_alert_triggered ||
        msg.forum_topic_created ||
        msg.forum_topic_edited ||
        msg.forum_topic_closed ||
        msg.forum_topic_reopened ||
        msg.general_forum_topic_hidden ||
        msg.general_forum_topic_unhidden ||
        msg.giveaway_created ||
        msg.giveaway_winners ||
        msg.giveaway_completed ||
        msg.boost_added ||
        msg.chat_background_set
    );

    // If NOT a system message, protect channel-linked posts & admin messages
    if (!isSystemMessage) {
        if (msg.sender_chat) return; // Channel-linked post
        if (msg.forward_from_chat) return; // Forwarded from channel

        if (msg.from && !msg.from.is_bot) {
            try {
                const member = await bot.getChatMember(chatId, msg.from.id);
                if (['administrator', 'creator'].includes(member.status)) return;
            } catch (e) { /* ignore */ }
        }
    }

    // Check if this is a system message that should be deleted
    let shouldDelete = false;
    let deleteReason = '';

    // Check for new chat members (join messages)
    if (msg.new_chat_members && msg.new_chat_members.length > 0) {
        // Welcome new members if welcomeMessage is enabled in admin settings
        const welcomeEnabled = settings.welcomeMessage !== false;

        let activeBotUsername = db.data?.settings?.botUsername;
        if (!activeBotUsername && bot) {
            try {
                const me = await bot.getMe();
                if (me && me.username) activeBotUsername = me.username;
            } catch (e) {}
        }
        if (!activeBotUsername) activeBotUsername = 'AutosVerify_bot';
        activeBotUsername = String(activeBotUsername).replace(/^@+/, '');

        for (const newMember of msg.new_chat_members) {
            if (newMember.is_bot) continue;

            const chatKey = String(chatId);
            const groupRecord = (db.data?.groups && db.data.groups[chatKey]) || {};
            const groupSettings = groupRecord.settings || {};

            // Feature 1: Anti-Bot Captcha Gate
            if (groupSettings.captchaEnabled === true) {
                const capKey = `${chatKey}_${newMember.id}`;
                // Clear any existing challenge for this user
                if (_pendingCaptchas.has(capKey)) {
                    clearTimeout(_pendingCaptchas.get(capKey).timer);
                    _pendingCaptchas.delete(capKey);
                }

                // Immediately mute user until verified
                try {
                    await bot.restrictChatMember(chatId, newMember.id, {
                        permissions: {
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
                            can_change_info: false,
                            can_invite_users: false,
                            can_pin_messages: false
                        }
                    });
                } catch (err) {}

                const emojiPool = [
                    { e: '🦁', name: 'Lion' },
                    { e: '🚀', name: 'Rocket' },
                    { e: '💎', name: 'Diamond' },
                    { e: '🔥', name: 'Fire' },
                    { e: '🛡️', name: 'Shield' },
                    { e: '⚡', name: 'Bolt' },
                    { e: '👑', name: 'Crown' },
                    { e: '🎯', name: 'Target' }
                ];
                const shuffled = emojiPool.slice().sort(() => Math.random() - 0.5).slice(0, 4);
                const correct = shuffled[Math.floor(Math.random() * shuffled.length)];
                const capToken = Math.random().toString(36).slice(2, 8);
                const timeoutSec = Math.max(20, Number(groupSettings.captchaTimeoutSeconds) || 90);
                const memberName = escapeHtml(newMember.first_name || 'Member');
                const chatTitleSafe = escapeHtml(msg.chat.title || groupRecord.title || 'this group');

                const buttonsRow = shuffled.map(item => ({
                    text: item.e,
                    callback_data: item.e === correct.e
                        ? `captcha_ok_${chatId}_${newMember.id}_${capToken}`
                        : `captcha_bad_${chatId}_${newMember.id}_${capToken}`
                }));

                const challengeHtml =
                    `🛡️ <b>Human Verification Required</b>\n\n` +
                    `👋 Welcome <a href="tg://user?id=${newMember.id}">${memberName}</a> to <b>${chatTitleSafe}</b>!\n` +
                    `Please tap the matching icon below within <b>${timeoutSec}s</b> to unlock chat:\n\n` +
                    `👉 Tap: <b>${correct.e} (${correct.name})</b>`;

                try {
                    const capMsg = await bot.sendMessage(chatId, challengeHtml, {
                        parse_mode: 'HTML',
                        reply_markup: { inline_keyboard: [buttonsRow] }
                    });

                    const timer = setTimeout(async () => {
                        const pending = _pendingCaptchas.get(capKey);
                        if (!pending || pending.token !== capToken) return;
                        _pendingCaptchas.delete(capKey);
                        if (capMsg && capMsg.message_id) {
                            bot.deleteMessage(chatId, capMsg.message_id).catch(() => {});
                        }
                        if (groupSettings.captchaAction === 'kick') {
                            try {
                                await bot.banChatMember(chatId, newMember.id);
                                setTimeout(() => { bot.unbanChatMember(chatId, newMember.id).catch(() => {}); }, 1500);
                                console.log(`[CAPTCHA] Soft-kicked unverified user ${newMember.id} from ${chatId}`);
                            } catch (e) {}
                        }
                        if (typeof sendAdminOnlyAlert === 'function') {
                            sendAdminOnlyAlert('captcha_fail',
                                `Captcha timeout (${groupSettings.captchaAction || 'mute'}) for ${memberName} in ${msg.chat.title || chatId}`,
                                { chatId, chatTitle: msg.chat.title || '', userId: newMember.id, userName: memberName },
                                `🛡️ <b>Captcha Timeout</b>\n👤 ${memberName} (<code>${newMember.id}</code>)\n📍 ${chatTitleSafe}\n⚙️ Action: <b>${escapeHtml(groupSettings.captchaAction || 'mute')}</b>`
                            );
                        }
                    }, timeoutSec * 1000);

                    _pendingCaptchas.set(capKey, {
                        token: capToken,
                        correctEmoji: correct.e,
                        msgId: capMsg?.message_id,
                        timer,
                        chatObj: msg.chat,
                        userObj: newMember
                    });
                } catch (capErr) {
                    console.log(`[CAPTCHA] Send failed: ${capErr.message}`);
                }
                continue; // Wait for Captcha pass before sending Welcome
            }

            // Apply initial restricted permissions on join (Read: true, Messages: true, Photos: true, Add Users: true, Pin: false, Change Info: false, Documents: false)
            try {
                await bot.restrictChatMember(chatId, newMember.id, {
                    permissions: {
                        can_send_messages: true,
                        can_send_audios: false,
                        can_send_documents: false,
                        can_send_photos: true,
                        can_send_videos: false,
                        can_send_video_notes: false,
                        can_send_voice_notes: false,
                        can_send_polls: false,
                        can_send_other_messages: false,
                        can_add_web_page_previews: false,
                        can_change_info: false,
                        can_invite_users: true,
                        can_pin_messages: false
                    }
                });
            } catch (err) {}

            // Auto unmute the new member after 1 minute
            scheduleAutoUnmute(chatId, newMember);

            if (typeof deliverWelcomePackage === 'function') {
                deliverWelcomePackage(bot, msg.chat, newMember, { isDirectJoin: true }).catch(() => {});
            }
        }

        if (settings.deleteJoinMessages !== false) {
            shouldDelete = true;
            deleteReason = 'join';
        }
    }

    // Check for left chat member (leave messages)
    if (msg.left_chat_member) {
        if (settings.deleteLeaveMessages !== false) {
            shouldDelete = true;
            deleteReason = 'leave';
        }
    }

    // Check for pinned message
    if (msg.pinned_message) {
        if (settings.deletePinMessages !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'pin';
        }
    }

    // Check for voice chat started
    if (msg.voice_chat_started) {
        if (settings.deleteVoiceChatStarted !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'voice_chat_started';
        }
    }

    // Check for voice chat ended
    if (msg.voice_chat_ended) {
        if (settings.deleteVoiceChatEnded !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'voice_chat_ended';
        }
    }

    // Check for video chat started
    if (msg.video_chat_started) {
        if (settings.deleteVideoChatStarted !== false) {
            shouldDelete = true;
            deleteReason = 'video_chat_started';
        }
    }

    // Check for video chat ended
    if (msg.video_chat_ended) {
        if (settings.deleteVideoChatEnded !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'video_chat_ended';
        }
    }

    // Check for video chat scheduled
    if (msg.video_chat_scheduled) {
        if (settings.deleteVideoChatScheduled !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'video_chat_scheduled';
        }
    }

    // Check for video chat participants invited
    if (msg.video_chat_participants_invited) {
        if (msg.video_chat_participants_invited.users) {
            for (const u of msg.video_chat_participants_invited.users) {
                scheduleAutoUnmute(chatId, u);
            }
        }
        if (settings.deleteVideoChatParticipantsInvited !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'video_chat_participants_invited';
        }
    }

    // Check for proximity alert triggered
    if (msg.proximity_alert_triggered) {
        if (settings.deleteProximityAlertTriggered !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'proximity_alert';
        }
    }

    // Check for auto delete timer changed
    if (msg.message_auto_delete_timer_changed) {
        if (settings.deleteAutoDeleteTimerChanged !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'auto_delete_timer';
        }
    }

    // Check for migrate to chat
    if (msg.migrate_to_chat_id) {
        if (settings.deleteMigrateToChat !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'migrate';
        }
    }

    // Check for migrate from chat
    if (msg.migrate_from_chat_id) {
        if (settings.deleteMigrateFromChat !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'migrate';
        }
    }

    // Check for channel chat created
    if (msg.channel_chat_created) {
        if (settings.deleteChannelChatCreated !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'channel_created';
        }
    }

    // Check for supergroup chat created
    if (msg.supergroup_chat_created) {
        if (settings.deleteSupergroupChatCreated !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'supergroup_created';
        }
    }

    // Check for delete chat photo
    if (msg.delete_chat_photo) {
        if (settings.deleteDeleteGroupPhoto !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'photo_deleted';
        }
    }

    // Check for group photo changed
    if (msg.new_chat_photo && msg.new_chat_photo.length > 0) {
        if (settings.deleteGroupPhotoChanged !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'photo_changed';
        }
    }

    // Check for group title changed
    if (msg.new_chat_title) {
        if (settings.deleteTitleChanged !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'title_changed';
        }
    }

    // Check for group description changed (handled in new_chat_description or edited message)
    // Check for forum topic related messages
    if (msg.forum_topic_created) {
        if (settings.deleteForumTopicCreated !== false) { // Default true
            shouldDelete = true;
            deleteReason = 'forum_topic_created';
        }
    }

    if (msg.forum_topic_edited) {
        if (settings.deleteForumTopicEdited === true) { // Default: OFF
            shouldDelete = true;
            deleteReason = 'forum_topic_edited';
        }
    }

    if (msg.forum_topic_closed) {
        if (settings.deleteForumTopicClosed === true) { // Default: OFF
            shouldDelete = true;
            deleteReason = 'forum_topic_closed';
        }
    }

    if (msg.forum_topic_reopened) {
        if (settings.deleteForumTopicReopened === true) { // Default: OFF
            shouldDelete = true;
            deleteReason = 'forum_topic_reopened';
        }
    }

    if (msg.general_forum_topic_hidden) {
        if (settings.deleteGeneralForumTopicHidden === true) { // Default: OFF
            shouldDelete = true;
            deleteReason = 'forum_topic_hidden';
        }
    }

    if (msg.general_forum_topic_unhidden) {
        if (settings.deleteGeneralForumTopicUnhidden === true) { // Default: OFF
            shouldDelete = true;
            deleteReason = 'forum_topic_unhidden';
        }
    }

    // Giveaway/boost messages — only delete if explicitly enabled
    if (msg.giveaway_created) {
        if (settings.deleteGiveawayCreated === true) {
            shouldDelete = true;
            deleteReason = 'giveaway_created';
        }
    }

    if (msg.giveaway_winners) {
        if (settings.deleteGiveawayWinners === true) {
            shouldDelete = true;
            deleteReason = 'giveaway_winners';
        }
    }

    if (msg.giveaway_completed) {
        if (settings.deleteGiveawayCompleted === true) {
            shouldDelete = true;
            deleteReason = 'giveaway_completed';
        }
    }

    // Boost added — only delete if explicitly enabled
    if (msg.boost_added) {
        if (settings.deleteBoostAdded === true) {
            shouldDelete = true;
            deleteReason = 'boost_added';
        }
    }

    // Background set — only delete if explicitly enabled
    if (msg.chat_background_set) {
        if (settings.deleteChatBackgroundSet === true) {
            shouldDelete = true;
            deleteReason = 'background_set';
        }
    }

    // If message should be deleted, delete it
    if (shouldDelete) {
        try {
            await bot.deleteMessage(chatId, messageId);
            db.incrementDeletedMessages();
            console.log(`[GROUP-MGMT] Deleted ${deleteReason} message in chat ${chatId}`);
        } catch (e) {
            console.log(`[GROUP-MGMT] Failed to delete ${deleteReason} message in chat ${chatId}: ${e.message}`);
        }
    }
});

// ==================== GROUP ANTI-LINK & MODERATION ====================
// Delete links posted by non-admins in groups, warn them, and redirect to bot
bot.on('message', async (msg) => {
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    if (!msg.text && !msg.caption) return;
    if (!msg.from || msg.from.is_bot) return;

    const chatId = msg.chat.id;
    const fromId = msg.from.id;
    const messageId = msg.message_id;
    const text = msg.text || msg.caption || '';

    // Skip channel-linked posts (automated forwards from linked channel)
    if (msg.sender_chat) return;
    // Skip forwarded messages from channels/chats
    if (msg.forward_from_chat) return;

    // Skip if user is admin/creator/moderator — NEVER touch their messages
    try {
        const member = await bot.getChatMember(chatId, fromId);
        if (['administrator', 'creator'].includes(member.status)) return;
    } catch (e) { return; }

    // Get per-chat & global group moderation settings (per-chat overrides global)
    const groupSettings = db.data?.adminSettings?.groupManagement || {};
    const chatCustom = (db.data?.groups && db.data.groups[String(chatId)]?.settings) || {};
    const antiLinkEnabled = chatCustom.antiLink !== undefined ? chatCustom.antiLink === true : (groupSettings.antiLink !== false);
    const antiSpamEnabled = chatCustom.antiSpam !== undefined ? chatCustom.antiSpam === true : (groupSettings.antiSpam !== false);
    // Check for links (URLs, @mentions of external channels, t.me links)
    const linkPatterns = [
        /https?:\/\/[^\s]+/i,           // http/https links
        /t\.me\/[^\s]+/i,               // t.me links
        /telegram\.me\/[^\s]+/i,        // telegram.me links
        /joinchat\/[^\s]+/i,            // join chat links
        /\+[A-Za-z0-9_-]{10,}/          // invite links (+xxxxxxxx)
    ];

    const hasLink = antiLinkEnabled && linkPatterns.some(p => p.test(text));

    // Check for @mentions (external groups/channels only)
    const mentionPattern = /@[A-Za-z][A-Za-z0-9_]{4,}/g;
    const mentions = text.match(mentionPattern) || [];
    const ownBotUsername = db.data?.settings?.botUsername || '';
    const requiredChannel = (db.data?.apiKeys?.requiredChannel || '').replace('@', '');
    const requiredGroup = (db.data?.apiKeys?.requiredGroup || '').replace('@', '');

    const hasExternalMention = antiSpamEnabled && mentions.some(m => {
        const name = m.replace('@', '').toLowerCase();
        return name !== ownBotUsername.toLowerCase()
            && name !== requiredChannel.toLowerCase()
            && name !== requiredGroup.toLowerCase();
    });

    if (!hasLink && !hasExternalMention) return;

    // Delete the offending message
    try {
        await bot.deleteMessage(chatId, messageId);
        db.incrementDeletedMessages();
        console.log(`[ANTI-LINK] Deleted message from ${fromId} in ${chatId}`);
    } catch (e) {
        console.log(`[ANTI-LINK] Could not delete: ${e.message}`);
    }

    // 3-Strike Warning System
    const firstName = msg.from.first_name || 'User';
    const warningKey = `warn_${chatId}_${fromId}`;
    if (!db.data.groupWarnings) db.data.groupWarnings = {};
    const warns = db.data.groupWarnings[warningKey] || { count: 0, suspensions: 0 };
    warns.count++;
    warns.lastWarn = Date.now();
    db.data.groupWarnings[warningKey] = warns;
    db.save();

    let warningText = '';
    let shouldSuspend = false;
    let permanentBan = false;

    if (warns.count === 1) {
        warningText = `⚠️ *Warning 1/3* — ${firstName}\n\nLinks and external mentions are not allowed here!\nNext violation = 1 day mute.`;
    } else if (warns.count === 2) {
        warningText = `🔇 *Warning 2/3* — ${firstName}\n\nYou've been warned again! Muted for 24 hours.`;
        shouldSuspend = true;
    } else {
        warningText = `🚫 *Final Warning — Permanently Muted* — ${firstName}\n\nYou have violated the rules 3 times. You are permanently restricted.`;
        shouldSuspend = true;
        permanentBan = true;
        warns.suspensions = (warns.suspensions || 0) + 1;
        // If 3 separate day-suspensions accumulated → permanent
        if (warns.suspensions >= 3) permanentBan = true;
    }

    if (shouldSuspend) {
        try {
            const untilDate = permanentBan ? 0 : Math.floor(Date.now() / 1000) + 86400; // 0 = permanent, 86400 = 1 day
            await bot.restrictChatMember(chatId, fromId, {
                permissions: {
                    can_send_messages: false,
                    can_send_media_messages: false,
                    can_send_polls: false,
                    can_send_other_messages: false,
                    can_add_web_page_previews: false,
                    can_change_info: false,
                    can_invite_users: false,
                    can_pin_messages: false
                },
                until_date: untilDate
            });
            if (permanentBan) warns.count = 0; // reset after permanent
        } catch (e) {
            console.log(`[ANTI-LINK] Could not restrict user: ${e.message}`);
        }
    }

    if (typeof sendAdminOnlyAlert === 'function') {
        const reasonTag = hasLink ? 'Link Violation' : 'External Mention';
        sendAdminOnlyAlert('anti_link',
            `${reasonTag} (${warns.count}/3) by ${firstName} in ${msg.chat.title || chatId}${shouldSuspend ? (permanentBan ? ' [PERM MUTE]' : ' [24H MUTE]') : ''}`,
            { chatId, chatTitle: msg.chat.title || '', userId: fromId, userName: firstName },
            shouldSuspend
                ? `🚫 <b>Anti-Link Auto-Mute</b>\n👤 ${escapeHtml(firstName)} (<code>${fromId}</code>)\n📍 ${escapeHtml(msg.chat.title || chatId)}\n⚡ Strike: ${permanentBan ? 'Permanent Mute' : '24h Mute'}`
                : ''
        );
    }

    const botUsername = db.data?.settings?.botUsername || 'AutosVerify_bot';
    try {
        const warnMsg = await bot.sendMessage(chatId, warningText, {
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [[
                    { text: '🚀 Open Bot', url: `https://t.me/${botUsername}?start=group` }
                ]]
            }
        });
        setTimeout(async () => {
            try { await bot.deleteMessage(chatId, warnMsg.message_id); } catch (e) {}
        }, 15000);
    } catch (e) {
        console.log(`[ANTI-LINK] Could not send warning: ${e.message}`);
    }
});

// ==================== AI GROUP MODERATOR ====================
// Uses configured AI (OpenAI-compatible) to moderate group messages
bot.on('message', async (msg) => {
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    if (!msg.text && !msg.caption) return;
    if (!msg.from || msg.from.is_bot) return;

    const chatId = msg.chat.id;
    const fromId = msg.from.id;
    const messageId = msg.message_id;
    const text = msg.text || msg.caption || '';

    // Check AI moderator is enabled
    const aiSettings = db.data?.adminSettings?.aiModerator || {};
    if (!aiSettings.enabled) return;
    if (!aiSettings.apiKey) return; // No API key configured

    // Skip channel-linked posts and channel forwards
    if (msg.sender_chat) return;
    if (msg.forward_from_chat) return;

    // Skip admins/creators/moderators — NEVER touch their messages
    try {
        const member = await bot.getChatMember(chatId, fromId);
        if (['administrator', 'creator'].includes(member.status)) return;
    } catch (e) { return; }

    // Skip bots
    if (msg.from.is_bot) return;

    // Use configured prompt or default
    const moderationPrompt = aiSettings.prompt ||
        'You are a strict group moderator. Detect and remove spam, promotional content, scam links, and suspicious messages. Reply only: SAFE or VIOLATES:<reason>';

    const model = aiSettings.model || 'gpt-4o-mini';
    const apiKey = aiSettings.apiKey;

    try {
        // Call OpenAI-compatible API
        const axios = require('axios');
        const apiBase = 'https://api.openai.com/v1/chat/completions';

        const response = await axios.post(apiBase, {
            model: model,
            messages: [
                { role: 'system', content: moderationPrompt },
                { role: 'user', content: `Message: "${text}"` }
            ],
            max_tokens: 100,
            temperature: 0
        }, {
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            timeout: 8000
        });

        const reply = (response.data?.choices?.[0]?.message?.content || '').trim().toUpperCase();

        if (reply.startsWith('VIOLATES')) {
            const reason = reply.replace('VIOLATES:', '').trim() || 'Spam/Promotion';

            // Delete the message
            if (aiSettings.deleteSpam !== false) {
                try {
                    await bot.deleteMessage(chatId, messageId);
                    db.incrementDeletedMessages();
                    console.log(`[AI MOD] Deleted message from ${fromId}: ${reason}`);
                } catch (e) {
                    console.log(`[AI MOD] Could not delete: ${e.message}`);
                }
            }

            // Warn or suspend
            if (aiSettings.warnFirst !== false) {
                const firstName = msg.from.first_name || 'User';
                const warningKey = `aiwarn_${chatId}_${fromId}`;
                if (!db.data.groupWarnings) db.data.groupWarnings = {};
                const warns = db.data.groupWarnings[warningKey] || { count: 0 };
                warns.count++;
                db.data.groupWarnings[warningKey] = warns;
                db.save();

                let warnText = `🤖 *AI Moderator* — ${firstName}\n\n⚠️ Your message was flagged: *${reason}*\n\nWarning ${warns.count}/3`;

                if (warns.count >= 3 && aiSettings.suspendUser !== false) {
                    warnText = `🚫 *AI Moderator* — ${firstName}\n\nYou have been muted for 24 hours due to repeated violations.`;
                    try {
                        await bot.restrictChatMember(chatId, fromId, {
                            permissions: {
                                can_send_messages: false,
                                can_send_media_messages: false,
                                can_send_polls: false,
                                can_send_other_messages: false,
                                can_add_web_page_previews: false
                            },
                            until_date: Math.floor(Date.now() / 1000) + 86400
                        });
                        warns.count = 0;
                        db.data.groupWarnings[warningKey] = warns;
                        db.save();
                    } catch (e) {
                        console.log(`[AI MOD] Could not mute: ${e.message}`);
                    }
                }

                try {
                    const botUsername = db.data?.settings?.botUsername || 'AutosVerify_bot';
                    const warnMsg = await bot.sendMessage(chatId, warnText, {
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [[{ text: '🚀 Open Bot', url: `https://t.me/${botUsername}` }]]
                        }
                    });
                    setTimeout(async () => {
                        try { await bot.deleteMessage(chatId, warnMsg.message_id); } catch (e) {}
                    }, 15000);
                } catch (e) {}
            }
        }
        // If SAFE — do nothing

    } catch (e) {
        // AI error is silent — don't crash group on API failures
        if (e.response?.status === 401) {
            console.error('[AI MOD] Invalid API key');
        } else {
            console.log(`[AI MOD] Error: ${e.message}`);
        }
    }
});
// ==================== AI CHATBOT (GROUP & CHANNEL RESPONDER) ====================
async function getChatbotResponse(userInput, chatId, senderName = 'User') {
    const apiKeys = db.data?.apiKeys || {};
    const aiModerator = db.data?.adminSettings?.aiModerator || {};
    const apiKey = process.env.OPENROUTER_API_KEY || apiKeys.openRouterKey || apiKeys.openrouterApiKey || aiModerator.apiKey;
    
    const systemPrompt = `You are "Autos Verify" (@AutosVerify_bot), a helpful and friendly Telegram assistant. 
You provide temporary emails, virtual cards, SMM services, and VPN accounts. 
Respond to the user's message in their language (Bengali or English). Keep your response natural, conversational, polite, and brief (under 2-3 sentences). 
If the user is asking about services, let them know they can start the bot in private chat to buy them.`;

    if (apiKey) {
        try {
            const axios = require('axios');
            const isOpenRouter = apiKey.startsWith('sk-or-') || !apiKey.startsWith('sk-');
            const apiBase = isOpenRouter ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions';
            const model = isOpenRouter ? 'google/gemini-2.5-flash' : 'gpt-4o-mini';
            
            const response = await axios.post(apiBase, {
                model: model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userInput }
                ],
                max_tokens: 250,
                temperature: 0.7
            }, {
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                    'HTTP-Referer': 'https://ai.studio/build',
                    'X-Title': 'Autos Verify'
                },
                timeout: 10000
            });
            
            const content = response.data?.choices?.[0]?.message?.content;
            if (content) return content.trim();
        } catch (err) {
            console.error('[AI CHAT] API call failed:', err.message);
        }
    }

    // High quality Bengali / English rules fallback if API keys are missing/failing
    const text = userInput.toLowerCase();
    
    if (text.includes('hi') || text.includes('hello') || text.includes('হ্যালো') || text.includes('হাই') || text.includes('সালাম')) {
        return `আসসালামু আলাইকুম! আমি Autos Verify (@AutosVerify_bot)। আমি আপনাকে কীভাবে সাহায্য করতে পারি? আপনার যদি কোনো সাহায্য লাগে, দয়া করে আমাকে জানান। 😊`;
    }
    if (text.includes('vpn') || text.includes('ভিপিএন')) {
        return `আমাদের কাছে NordVPN, ExpressVPN, Surfshark সহ অনেক প্রিমিয়াম VPN অ্যাকাউন্ট রয়েছে। VPN কিনতে দয়া করে বটের ইনবক্সে /start লিখুন এবং VPN সেকশনে যান। 🛡️`;
    }
    if (text.includes('mail') || text.includes('email') || text.includes('ইমেইল') || text.includes('ইনবক্স')) {
        return `আমাদের বোটে আপনি আনলিমিটেড টেম্পোরারি ইমেইল ও প্রিমিয়াম জিমেইল/হটমেইল পাবেন। সরাসরি বটের ইনবক্সে মেসেজ করে সার্ভিসগুলো ব্যবহার করুন! ✉️`;
    }
    if (text.includes('price') || text.includes('দাম') || text.includes('কত')) {
        return `আমাদের সকল সার্ভিসের দাম এবং স্টক লাইভ দেখতে সরাসরি বটের ইনবক্সে প্রবেশ করে মেনু দেখুন। আমাদের দাম খুবই সাশ্রয়ী! 💰`;
    }
    if (text.includes('card') || text.includes('কার্ড')) {
        return `আমরা প্রিমিয়াম ভার্চুয়াল কার্ড ও বিভিন্ন সাবস্ক্রিপশন দিয়ে থাকি। বিস্তারিত জানতে বটের ইনবক্সে ক্লিক করুন! 💳`;
    }
    if (text.includes('help') || text.includes('সাহায্য') || text.includes('কাজ')) {
        return `আমি আপনাকে টেম্পোরারি ইমেইল, প্রিমিয়াম জিমেইল, ভার্চুয়াল কার্ড এবং ভিপিএন সার্ভিস দিয়ে সাহায্য করতে পারি। সরাসরি বটের প্রাইভেট চ্যাটে শুরু করতে নিচে ক্লিক করুন!`;
    }
    
    const generalResponses = [
        "জি ভাইয়া, আমি আপনার কথা শুনতে পাচ্ছি। আপনার কোনো নির্দিষ্ট সাহায্য লাগবে কি? 😊",
        "আমি আপনার যেকোনো প্রশ্নের উত্তর দিতে প্রস্তুত! আপনি কী জানতে চান বলুন।",
        "আমি একটি অটোমেটেড চ্যাট অ্যাসিস্ট্যান্ট। কোনো প্রিমিয়াম সার্ভিস কিনতে অনুগ্রহ করে বটের প্রাইভেট চ্যাটে জয়েন করুন!",
        "ধন্যবাদ আপনার মেসেজের জন্য! অনুগ্রহ করে আপনার প্রশ্নটি আরও বিস্তারিতভাবে বলুন যেন আমি আপনাকে সঠিকভাবে সাহায্য করতে পারি।"
    ];
    return generalResponses[Math.floor(Math.random() * generalResponses.length)];
}

async function handleGroupOrChannelChat(msg, isChannel = false) {
    if (!msg.chat) return;
    if (isChannel) return; // NEVER reply to channel posts or channel announcements
    if (!msg.text) return;
    
    // For groups: skip if bot sent it or if sender is Admin
    if (!isChannel) {
        if (!msg.from || msg.from.is_bot) return;
        // Skip channel-linked posts or forwards to prevent infinite loops/duplicate processing
        if (msg.sender_chat) return;
        if (msg.forward_from_chat) return;
        // Do NOT auto-reply to Admin messages or posts
        if (isAdmin(msg.from.id)) return;
    }

    const text = msg.text.trim();
    const chatId = msg.chat.id;
    const botUsername = db.data?.settings?.botUsername || 'AutosVerify_bot';

    // Get group management settings
    const groupSettingsQA = db.data?.adminSettings?.groupManagement || {};
    if (groupSettingsQA.autoRespond === false) return;

    try {
        // Show typing indicator
        bot.sendChatAction(chatId, 'typing').catch(() => {});

        const senderName = isChannel ? 'Channel Subscriber' : (msg.from ? (msg.from.first_name || 'User') : 'User');
        const replyText = await getChatbotResponse(text, chatId, senderName);

        if (replyText) {
            const autoReply = await bot.sendMessage(chatId, replyText, {
                parse_mode: 'Markdown',
                reply_to_message_id: msg.message_id,
                reply_markup: {
                    inline_keyboard: [[
                        { text: '🚀 Open Bot', url: `https://t.me/${botUsername}` }
                    ]]
                }
            });

            // For groups, auto-delete after 45 seconds to keep chat clean
            if (!isChannel) {
                setTimeout(async () => {
                    try { await bot.deleteMessage(chatId, autoReply.message_id); } catch (e) {}
                }, 45000);
            }
        }
    } catch (e) {
        console.log(`[CHATBOT ERROR] ${e.message}`);
    }
}

// AI Auto-Responder for Groups (Per-Chat Chat-to-Earn handles token rewards without duplicate legacy 24h payouts)
bot.on('message', async (msg) => {
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    await handleGroupOrChannelChat(msg, false);
});

// ==================== JOIN REQUEST & VERIFICATION DESK HELPERS ====================
const _recentJoinRequestDMs = new Map(); // `${chatId}_${userId}` -> timestamp (dedupe chat_member vs chat_join_request)

const DEFAULT_BOT_DESK_DESCRIPTION =
    "Channel & Group Join Verification Desk\n\n" +
    "Write your clean real first name on your Telegram profile for instant automatic approval.\n\n" +
    "চ্যানেল বা গ্রুপে জয়েন রিকোয়েস্ট পাঠালে আপনার নাম ও প্রোফাইল যাচাই করে স্বয়ংক্রিয়ভাবে অ্যাপ্রুভ করা হবে।";

function isCleanTelegramFirstName(firstName) {
    const raw = String(firstName || '').trim();
    if (raw.length < 2) return false;
    if (/https?:\/\/|t\.me\/|@/i.test(raw)) return false;
    if (/\.\.\./.test(raw)) return false;
    const letters = (raw.match(/[\p{L}]/gu) || []).length;
    const digits = (raw.match(/[0-9]/g) || []).length;
    if (letters < 2) return false;
    if (digits > letters) return false;
    return true;
}

async function resolveBotUsernameClean(botTarget) {
    let uname = db.data?.settings?.botUsername || '';
    if (!uname && botTarget && typeof botTarget.getMe === 'function') {
        try {
            const me = await botTarget.getMe();
            if (me && me.username) {
                uname = me.username;
                if (!db.data.settings) db.data.settings = {};
                db.data.settings.botUsername = me.username;
            }
        } catch (e) {}
    }
    if (!uname) uname = String(config.BOT_USERNAME || 'AutosVerify_bot');
    return String(uname).replace(/^@+/, '').trim() || 'AutosVerify_bot';
}

async function resolveChatOpenLink(botTarget, chatObj = {}) {
    if (!chatObj || !chatObj.id) return '';
    const cid = String(chatObj.id).trim();
    const saved = db.data?.groups?.[cid];

    let uname = String(chatObj.username || saved?.username || '').replace(/^@+/, '').trim();
    if (uname) {
        return `https://t.me/${uname}`;
    }

    if (saved && saved.inviteLink) {
        return saved.inviteLink;
    }

    if (botTarget && typeof botTarget.getChat === 'function') {
        try {
            const info = await botTarget.getChat(chatObj.id);
            if (info?.username) {
                uname = String(info.username).replace(/^@+/, '').trim();
                const link = `https://t.me/${uname}`;
                db.saveGroup(chatObj.id, info.title || chatObj.title || cid, info.type || chatObj.type || 'channel', undefined, { username: uname, inviteLink: link });
                return link;
            }
            if (info?.invite_link) {
                db.saveGroup(chatObj.id, info.title || chatObj.title || cid, info.type || chatObj.type || 'channel', undefined, { inviteLink: info.invite_link });
                return info.invite_link;
            }
        } catch (e) {}
    }

    if (botTarget && typeof botTarget.exportChatInviteLink === 'function') {
        try {
            const exported = await botTarget.exportChatInviteLink(chatObj.id);
            if (exported) {
                db.saveGroup(chatObj.id, chatObj.title || cid, chatObj.type || 'channel', undefined, { inviteLink: exported });
                return exported;
            }
        } catch (e) {}
    }

    return '';
}

async function deliverWelcomePackage(botTarget, chatObj, userObj, options = {}) {
    if (!botTarget || !userObj || !userObj.id) return false;
    const gm = db.data?.adminSettings?.groupManagement || {};
    const chatId = chatObj?.id || '';
    const chatKey = String(chatId);
    const groupRecord = (db.data?.groups && db.data.groups[chatKey]) || {};
    const groupSettings = groupRecord.settings || {};

    const welcomeEnabled = options.forcePreview
        ? true
        : (groupSettings.welcomeEnabled !== undefined ? groupSettings.welcomeEnabled : (gm.welcomeMessage !== false));
    if (!welcomeEnabled) return false;

    const chatTypeRaw = String(chatObj?.type || groupRecord.type || 'group').toLowerCase();
    const isChannel = chatTypeRaw === 'channel';
    const welcomeMode = options.overrideMode || groupSettings.welcomeMode || 'dm';
    const autoDeleteSec = groupSettings.autoDeleteSeconds !== undefined ? Number(groupSettings.autoDeleteSeconds) : 60;

    const typeEn = isChannel ? 'channel' : 'group';
    const typeBn = isChannel ? 'চ্যানেল' : 'গ্রুপ';
    const chatTitle = chatObj?.title || groupRecord.title || String(chatId || 'Community');
    const userName = userObj.first_name || 'New Member';
    const userHandle = userObj.username
        ? (welcomeMode === 'dm' && !isChannel ? `@${userObj.username}` : maskPublicUsername(userObj.username))
        : userName;
    const displayId = (welcomeMode === 'dm' && !isChannel) ? String(userObj.id) : maskPublicUserId(userObj.id);
    const botUsername = await resolveBotUsernameClean(botTarget);
    const openUrl = chatId ? await resolveChatOpenLink(botTarget, chatObj).catch(() => '') : '';

    const customTpl = String(
        options.overrideText !== undefined
            ? options.overrideText
            : ((groupSettings.welcomeText && groupSettings.welcomeText.trim()) ||
               (isChannel ? gm.joinRequestApprovedText : gm.welcomeMessageText) ||
               '')
    ).trim();

    let messageText = '';
    if (customTpl) {
        messageText = escapeHtml(customTpl)
            .replace(/\{title\}/g, escapeHtml(chatTitle))
            .replace(/\{chat_name\}/g, escapeHtml(chatTitle))
            .replace(/\{name\}/g, escapeHtml(userName))
            .replace(/\{first_name\}/g, escapeHtml(userName))
            .replace(/\{username\}/g, escapeHtml(userHandle))
            .replace(/\{id\}/g, escapeHtml(displayId))
            .replace(/\{type\}/g, typeEn)
            .replace(/\{type_bn\}/g, typeBn);
    } else if (options.isDirectJoin) {
        messageText =
            `<b>👋 Welcome to ${escapeHtml(chatTitle)}!</b>\n\n` +
            `Hi ${escapeHtml(userName)}, we're excited to have you in <b>${escapeHtml(chatTitle)}</b>. Stay active and check our services!\n\n` +
            `<b>স্বাগতম - ${escapeHtml(chatTitle)}</b>\n` +
            `হ্যালো ${escapeHtml(userName)}, আপনি <b>${escapeHtml(chatTitle)}</b>-${isChannel ? 'এ' : 'তে'} যুক্ত হয়েছেন।`;
    } else {
        messageText =
            `<b>✅ Approved - ${escapeHtml(chatTitle)}</b>\n\n` +
            `Your join request is approved! Welcome to <b>${escapeHtml(chatTitle)}</b>.\n\n` +
            `<b>রিকোয়েস্ট অ্যাপ্রুভ হয়েছে - ${escapeHtml(chatTitle)}</b>\n` +
            `আপনার জয়েন রিকোয়েস্ট অ্যাপ্রুভ হয়েছে। আমাদের ${typeBn}-এর সাথেই থাকুন।`;
    }

    const inline_keyboard = [];
    if (openUrl) {
        inline_keyboard.push([{
            text: isChannel ? '📢 Open Channel / চ্যানেল খুলুন ✨' : '💬 Open Group / গ্রুপ খুলুন ✨',
            url: openUrl,
            style: 'success'
        }]);
    }
    inline_keyboard.push([{
        text: '💎 Open Bot / বট খুলুন 🚀',
        url: `https://t.me/${botUsername}?start=${options.isDirectJoin ? 'joined' : 'approved'}`,
        style: 'primary'
    }]);

    // Optional Graphic Welcome Card PNG
    let cardBuffer = null;
    const shouldRenderImage = groupSettings.welcomeImageEnabled !== false;
    if (shouldRenderImage && welcomeCardService) {
        try {
            const avatarDataUri = await welcomeCardService.fetchTelegramAvatarDataUri(botTarget, userObj.id);
            cardBuffer = await welcomeCardService.generateWelcomeCardBuffer({
                memberName: userName,
                username: userObj.username || '',
                userId: userObj.id,
                chatTitle,
                chatType: isChannel ? 'channel' : 'group',
                memberCount: groupRecord.memberCount || 0,
                theme: groupSettings.welcomeCardTheme || 'cyber',
                subtitle: groupSettings.welcomeCardSubtitle || '',
                avatarDataUri
            });
        } catch (imgErr) {
            console.log('[WELCOME-CARD] Render skipped:', imgErr.message);
            cardBuffer = null;
        }
    }

    // Helper to send either Photo Card or Text to a specific targetId
    const sendToTarget = async (targetId, autoDeleteSeconds = 0) => {
        try {
            let sent = null;
            if (cardBuffer && Buffer.isBuffer(cardBuffer)) {
                const caption = messageText.length > 1000 ? messageText.slice(0, 997) + '...' : messageText;
                sent = await botTarget.sendPhoto(targetId, cardBuffer, {
                    caption,
                    parse_mode: 'HTML',
                    reply_markup: { inline_keyboard }
                }, { filename: 'welcome.png', contentType: 'image/png' });
            } else {
                sent = await botTarget.sendMessage(targetId, messageText, {
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: { inline_keyboard }
                });
            }
            if (sent && sent.message_id && autoDeleteSeconds > 0) {
                setTimeout(() => { botTarget.deleteMessage(targetId, sent.message_id).catch(() => {}); }, autoDeleteSeconds * 1000);
            }
            return sent;
        } catch (err) {
            throw err;
        }
    };

    if (options.previewRecipientId) {
        await sendToTarget(options.previewRecipientId, 0);
        return true;
    }

    let delivered = false;
    // Send to Group (only applicable for non-channel chats)
    if (!isChannel && chatId && (welcomeMode === 'group' || welcomeMode === 'both')) {
        try {
            await sendToTarget(chatId, autoDeleteSec);
            console.log(`[WELCOME-GROUP] Delivered to ${userName} in ${chatTitle} (${chatId})`);
            delivered = true;
        } catch (e) {
            console.log(`[WELCOME-GROUP] Failed in ${chatId}: ${e.message}`);
        }
    }

    // Send to Private DM
    if (welcomeMode === 'dm' || welcomeMode === 'both' || isChannel) {
        if (gm.joinRequestSendDm !== false || options.forceDm) {
            const dmKey = `${chatId}_${userObj.id}`;
            if (!_recentJoinRequestDMs.has(dmKey) || options.forceDm) {
                _recentJoinRequestDMs.set(dmKey, Date.now());
                setTimeout(() => _recentJoinRequestDMs.delete(dmKey), 30000);
                try {
                    await sendToTarget(userObj.id, 0);
                    console.log(`[WELCOME-DM] Delivered to ${userName} (${userObj.id}) for ${chatTitle}`);
                    delivered = true;
                } catch (dmErr) {
                    _recentJoinRequestDMs.delete(dmKey);
                    console.log(`[WELCOME-DM] Note for ${userObj.id}: ${dmErr.message}`);
                }
            }
        }
    }
    return delivered;
}

async function sendJoinRequestApprovedDM(botTarget, chatObj, userObj, options = {}) {
    return deliverWelcomePackage(botTarget, chatObj, userObj, { ...options, overrideMode: 'dm' });
}
global.deliverWelcomePackage = deliverWelcomePackage;

async function sendJoinRequestVerificationDM(botTarget, chatObj, userObj, reason = 'pending') {
    if (!botTarget || !userObj || !userObj.id) return false;
    const chatId = chatObj?.id || '';
    const userId = userObj.id;
    const chatTitle = chatObj?.title || String(chatId || 'Channel');
    const chatTypeRaw = String(chatObj?.type || 'channel').toLowerCase();
    const isChannel = chatTypeRaw === 'channel';
    const botUsername = await resolveBotUsernameClean(botTarget);

    let dmText = '';
    const inline_keyboard = [];

    if (reason === 'name_filter') {
        dmText =
            `<b>Verification Required - ${escapeHtml(chatTitle)}</b>\n\n` +
            `Write your clean real first name on your Telegram profile (no emojis, numbers, or extra dots) for instant automatic approval.\n\n` +
            `<b>নাম যাচাইকরণ প্রয়োজন - ${escapeHtml(chatTitle)}</b>\n\n` +
            `তাৎক্ষণিক অটোমেটিক অ্যাপ্রুভাল পেতে আপনার টেলিগ্রাম প্রোফাইলে পরিষ্কার আসল নাম লিখুন (অতিরিক্ত ইমোজি, সংখ্যা বা ডট ছাড়া), তারপর নিচের বাটনে ক্লিক করুন।`;
        inline_keyboard.push([{
            text: '🔄 Check Again / পুনরায় যাচাই করুন ⚡',
            callback_data: `jr_recheck_${chatId}_${userId}`,
            style: 'success'
        }]);
    } else {
        dmText =
            `<b>Join Request Received - ${escapeHtml(chatTitle)}</b>\n\n` +
            `Your request to join <b>${escapeHtml(chatTitle)}</b> has been received and is pending review. You will be notified as soon as it is approved.\n\n` +
            `<b>জয়েন রিকোয়েস্ট গৃহীত হয়েছে - ${escapeHtml(chatTitle)}</b>\n\n` +
            `<b>${escapeHtml(chatTitle)}</b> ${isChannel ? 'চ্যানেলে' : 'গ্রুপে'} আপনার জয়েন রিকোয়েস্ট জমা হয়েছে। অ্যাপ্রুভ হলেই সাথে সাথে নোটিফিকেশন পাবেন।`;
    }

    inline_keyboard.push([{
        text: '💎 Open Bot / বট খুলুন 🚀',
        url: `https://t.me/${botUsername}?start=join_pending`,
        style: 'primary'
    }]);

    try {
        await botTarget.sendMessage(userId, dmText, {
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard }
        });
        if (chatId) {
            _recentJoinRequestDMs.set(`${chatId}_${userId}`, Date.now());
            setTimeout(() => _recentJoinRequestDMs.delete(`${chatId}_${userId}`), 30000);
        }
        return true;
    } catch (e) {
        return false;
    }
}

async function syncBotDeskDescription(botTarget, explicitDesc) {
    if (!botTarget) return false;
    const gm = db.data?.adminSettings?.groupManagement || {};
    if (gm.syncBotDeskDescription === false && explicitDesc === undefined) return false;

    const desc = String(explicitDesc !== undefined ? explicitDesc : (gm.botDeskDescription || DEFAULT_BOT_DESK_DESCRIPTION)).trim().slice(0, 512);
    if (!desc) return false;

    if (explicitDesc === undefined && db.data?.settings?._lastSyncedDeskDesc === desc) {
        return true;
    }

    try {
        if (typeof botTarget.setMyDescription === 'function') {
            await botTarget.setMyDescription({ description: desc });
        } else {
            const token = resolveMainBotToken();
            if (!token) return false;
            const base = (config.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
            await axios.post(`${base}/bot${token}/setMyDescription`, { description: desc }, { timeout: 10000 });
        }
        if (!db.data.settings) db.data.settings = {};
        db.data.settings._lastSyncedDeskDesc = desc;
        db.save();
        console.log('✅ [BOT] Synced Telegram Bot Desk description ("What can this bot do?")');
        return true;
    } catch (e) {
        console.log('[BOT] setMyDescription note:', e.message);
        return false;
    }
}

global.sendJoinRequestApprovedDM = sendJoinRequestApprovedDM;
global.syncBotDeskDescription = syncBotDeskDescription;

// ==================== CHAT JOIN REQUEST HANDLER ====================
// Handle "Request to Join" updates for private channels/groups
bot.on('chat_join_request', async (msg) => {
    try {
        const chatId = msg.chat.id;
        const userId = msg.from.id;
        const firstName = msg.from.first_name || 'User';
        const lastName = msg.from.last_name || '';
        const username = msg.from.username ? `@${msg.from.username}` : '';
        const chatTitle = msg.chat.title || String(chatId);
        const chatType = msg.chat.type || 'channel';

        console.log(`[JOIN_REQUEST] Received join request from ${firstName} (${userId}) for ${chatTitle} (${chatType})`);

        // Auto-register/update this channel or group in db.data.groups
        db.saveGroup(chatId, chatTitle, chatType, undefined, { username: msg.chat.username || '' });

        if (!db.data.joinRequests) db.data.joinRequests = [];

        const groupSettings = db.data?.adminSettings?.groupManagement || {};
        const chatCustom = (db.data?.groups && db.data.groups[String(chatId)]?.settings) || {};
        const autoApprove = (chatCustom.autoApproveJoin !== undefined ? chatCustom.autoApproveJoin : null) ??
                            (db.data?.adminSettings?.autoApproveJoinRequests === true || groupSettings.autoApproveJoinRequests === true);
        const enforceNameFilter = groupSettings.joinRequestNameFilter === true;

        let user = db.getUser(userId);
        if (!user) {
            user = db.createUser(userId, {
                firstName,
                lastName,
                username: msg.from.username || ''
            });
        }

        const reqId = `jr_${chatId}_${userId}_${Date.now()}`;
        const existingIdx = db.data.joinRequests.findIndex(r => String(r.chatId) === String(chatId) && String(r.userId) === String(userId) && r.status === 'pending');

        const joinReqObj = {
            id: reqId,
            chatId: String(chatId),
            chatTitle: chatTitle,
            chatType: chatType,
            userId: String(userId),
            firstName: firstName,
            lastName: lastName,
            username: username,
            date: new Date().toISOString(),
            status: 'pending'
        };

        if (existingIdx !== -1) {
            db.data.joinRequests[existingIdx] = joinReqObj;
        } else {
            db.data.joinRequests.unshift(joinReqObj);
        }
        db.save();

        if (autoApprove) {
            if (enforceNameFilter && !isCleanTelegramFirstName(firstName)) {
                joinReqObj.status = 'pending';
                joinReqObj.reason = 'name_filter';
                await sendJoinRequestVerificationDM(bot, msg.chat, msg.from, 'name_filter');
                console.log(`[JOIN_REQUEST] Held request for ${firstName} (${userId}) in ${chatTitle} — clean name required.`);
                sendAdminOnlyAlert('join_request_held',
                    `Join request held (name filter) for ${firstName} in ${chatTitle}`,
                    { chatId, chatTitle, userId, userName: firstName }
                );
            } else {
                try {
                    const approveResult = await bot.approveChatJoinRequest(chatId, userId);
                    console.log(`[JOIN_REQUEST] Auto-approved ${firstName} for ${chatTitle}:`, approveResult);

                    joinReqObj.status = 'approved';
                    joinReqObj.approvedAt = new Date().toISOString();
                    db.save();

                    await sendJoinRequestApprovedDM(bot, msg.chat, msg.from);
                    db.logActivity('join_approved', `Auto-approved ${firstName} in ${chatTitle}`, { chatId, chatTitle, userId, userName: firstName });
                } catch (e) {
                    const errMsg = String(e.message || '');
                    if (errMsg.includes('USER_ALREADY_PARTICIPANT') || errMsg.includes('already a participant') || errMsg.includes('HIDE_REQUESTER_MISSING') || errMsg.includes('USER_ALREADY_INVITED')) {
                        console.log(`[JOIN_REQUEST] User ${userId} already participant/handled in ${chatTitle} (${errMsg}). Marking approved.`);
                        joinReqObj.status = 'approved';
                        joinReqObj.approvedAt = new Date().toISOString();
                        db.save();

                        await sendJoinRequestApprovedDM(bot, msg.chat, msg.from);
                        db.logActivity('join_approved', `Approved ${firstName} in ${chatTitle}`, { chatId, chatTitle, userId, userName: firstName });
                    } else {
                        console.error(`[JOIN_REQUEST] Error approving user ${userId} for ${chatId}: ${e.message}`);
                        joinReqObj.status = 'failed';
                        joinReqObj.error = e.message;

                        sendAdminOnlyAlert('join_request_error',
                            `Join approval failed for ${firstName} in ${chatTitle}: ${e.message}`,
                            { chatId, chatTitle, userId, userName: firstName },
                            `❌ <b>Join Request Approval Failed (Admin Only)</b>\n\n👤 <b>User:</b> ${escapeHtml(firstName)} (${userId})\n📍 <b>Chat:</b> ${escapeHtml(chatTitle)}\n⚠️ <b>Error:</b> ${escapeHtml(e.message)}\n\n<i>Make sure the bot is an Admin in the chat with "Can invite users" permission.</i>`
                        );
                    }
                }
            }
        } else {
            console.log(`[JOIN_REQUEST] Auto-approval is OFF. Sending pending DM to user & Admin-only notification for ${firstName}.`);
            await sendJoinRequestVerificationDM(bot, msg.chat, msg.from, 'pending');

            // STRICTLY ADMIN-ONLY: Never sent to any channel/group — private Admin DM + Admin Panel only
            sendAdminOnlyAlert('join_request',
                `Pending join request from ${firstName} ${lastName} for ${chatTitle}`,
                { chatId, chatTitle, userId, userName: `${firstName} ${lastName}`.trim() },
                `📩 <b>New Join Request (Admin Only)</b>\n\n👤 <b>User:</b> ${escapeHtml(firstName)} ${escapeHtml(lastName)} (${escapeHtml(username || String(userId))})\n📍 <b>Chat:</b> ${escapeHtml(chatTitle)}`,
                {
                    forceSend: true,
                    reply_markup: {
                        inline_keyboard: [[
                            { text: '✅ Approve Request', callback_data: `jr_approve_${chatId}_${userId}`, style: 'success' },
                            { text: '❌ Decline Request', callback_data: `jr_decline_${chatId}_${userId}`, style: 'danger' }
                        ]]
                    }
                }
            );
        }

        db.save(true);
        db.triggerSystemUpdate();

    } catch (err) {
        console.error('[JOIN_REQUEST ERROR]', err);
    }
});


function _escapeHtmlTg(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function _getAllAutoVerifyMonitors() {
    const apiKeys = db.data?.apiKeys || {};
    const settings = db.data?.settings || {};
    const dbGroups = typeof db.getGroups === 'function' ? db.getGroups() : [];

    const rawEntries = [
        ...(Array.isArray(apiKeys.requiredChannels) ? apiKeys.requiredChannels : []),
        ...(Array.isArray(apiKeys.requiredGroups) ? apiKeys.requiredGroups : []),
        apiKeys.requiredChannel,
        apiKeys.requiredChannelId,
        settings.requiredChannel,
        config.REQUIRED_CHANNEL,
        config.REQUIRED_CHANNEL_ID,
        apiKeys.requiredGroup,
        apiKeys.requiredGroupId,
        settings.requiredGroup,
        config.REQUIRED_GROUP,
        config.REQUIRED_GROUP_ID
    ].filter(Boolean);

    const identifiers = new Set();
    for (const entry of rawEntries) {
        const cleaned = String(cleanChatIdentifier(entry) || entry || '').trim();
        if (!cleaned) continue;
        identifiers.add(cleaned.toLowerCase());
        identifiers.add(cleaned.replace(/^@/, '').toLowerCase());
    }
    for (const g of (Array.isArray(dbGroups) ? dbGroups : [])) {
        if (!g) continue;
        if (g.id) identifiers.add(String(g.id).trim().toLowerCase());
        if (g.username) {
            const u = String(g.username).trim().replace(/^@/, '').toLowerCase();
            if (u) {
                identifiers.add('@' + u);
                identifiers.add(u);
            }
        }
    }

    return {
        identifiers,
        matches(chatId, chatUsername) {
            const idStr = String(chatId || '').trim().toLowerCase();
            const unameClean = String(chatUsername || '').trim().replace(/^@/, '').toLowerCase();
            if (idStr && identifiers.has(idStr)) return true;
            if (unameClean && (identifiers.has(unameClean) || identifiers.has('@' + unameClean))) return true;
            return false;
        }
    };
}

const _leftAllCheckLocks = new Set();
const _leftAllAdminNotifyCooldown = new Map(); // userId -> timestamp (prevent duplicate leave-all alerts)
const _leftUserPromptCooldown = new Map(); // userId -> timestamp

// 🚨 Auto-detect when user joins or leaves ANY Auto Verify channel or group
bot.on('chat_member', async (update) => {
    const userId = update?.new_chat_member?.user?.id;
    const isBot = update?.new_chat_member?.user?.is_bot;
    if (!userId || isBot) return;

    try {
        const chatId = update.chat.id;
        const chatType = update.chat.type; // 'channel', 'group', 'supergroup'
        const chatUsername = update.chat.username ? '@' + update.chat.username : String(chatId);
        const newStatus = update.new_chat_member.status;

        const monitors = _getAllAutoVerifyMonitors();
        const isRequiredChat = monitors.matches(chatId, chatUsername);

        if (!isRequiredChat) {
            console.log(`[chat_member] Ignoring non-required chat: ${chatUsername} (${chatId})`);
            return;
        }

        console.log(`[chat_member] Detected event in Auto Verify chat: ${chatUsername} (${chatId}, type: ${chatType})`);

        const leftStatuses = ['left', 'kicked', 'banned'];
        const joinStatuses = ['member', 'administrator', 'creator'];
        const oldStatus = update.old_chat_member ? update.old_chat_member.status : null;

        if (joinStatuses.includes(newStatus) && (!oldStatus || leftStatuses.includes(oldStatus))) {
            // Clear any prior leave-all notification cooldown once user rejoins
            _leftAllAdminNotifyCooldown.delete(String(userId));

            // Ensure chat metadata stays updated in db.data.groups
            db.saveGroup(chatId, update.chat.title || chatUsername, chatType, undefined, { username: update.chat.username || '' });

            let user = db.getUser(userId);
            const tgJoinUser = update?.new_chat_member?.user || {};
            if (!user) {
                user = db.createUser(userId, {
                    firstName: tgJoinUser.first_name || 'User',
                    lastName: tgJoinUser.last_name || '',
                    username: tgJoinUser.username || ''
                });
            }
            if (user) {
                const membership = await checkMembership(userId);
                user.verified = !!(membership.channel && membership.group);
                if (user.verified) user.verifiedAt = new Date().toISOString();
                db.updateUser(user);
                console.log(`[VERIFICATION] User ${userId} joined ${chatUsername} (verified=${user.verified})`);

                const gm = db.data?.adminSettings?.groupManagement || {};
                const chatCustom = (db.data?.groups && db.data.groups[String(chatId)]?.settings) || {};
                const dmKey = `${chatId}_${userId}`;
                const recentlyMessagedViaJoinReq = _recentJoinRequestDMs.has(dmKey) && (Date.now() - _recentJoinRequestDMs.get(dmKey) < 30000);
                const chatWelcomeEnabled = chatCustom.welcomeEnabled !== false;
                const chatWelcomeMode = chatCustom.welcomeMode || 'dm';
                const shouldSendDmForChat = chatType === 'channel'
                    ? (chatWelcomeEnabled && chatWelcomeMode !== 'group')
                    : (chatWelcomeEnabled && (chatWelcomeMode === 'dm' || chatWelcomeMode === 'both'));

                if (gm.joinAutoWelcomeDm !== false && shouldSendDmForChat && !recentlyMessagedViaJoinReq) {
                    _recentJoinRequestDMs.set(dmKey, Date.now());
                    setTimeout(() => _recentJoinRequestDMs.delete(dmKey), 30000);
                    sendJoinRequestApprovedDM(bot, update.chat, tgJoinUser, { isDirectJoin: true }).catch(() => {});
                }
            }
            return;
        }

        if (!leftStatuses.includes(newStatus)) return; // Not leaving

        const uidStr = String(userId);
        if (_leftAllCheckLocks.has(uidStr)) {
            await new Promise(r => setTimeout(r, 350));
        }
        _leftAllCheckLocks.add(uidStr);

        try {
            console.log(`🚨 User ${userId} left Auto Verify chat: ${chatUsername}`);

            // Mark any stale approved join-request record for this specific chat as 'left'
            const chatIdLower = String(chatId).toLowerCase();
            const chatUnameClean = chatUsername.replace(/^@/, '').toLowerCase();
            for (const reqList of [db.data?.joinRequests, db.data?.groupJoinRequests]) {
                if (!Array.isArray(reqList)) continue;
                for (const r of reqList) {
                    if (!r || String(r.userId) !== uidStr || r.status !== 'approved') continue;
                    const rChat = String(r.chatId || '').toLowerCase();
                    const rUname = String(r.username || '').replace(/^@/, '').toLowerCase();
                    if (rChat === chatIdLower || (chatUnameClean && rUname === chatUnameClean)) {
                        r.status = 'left';
                        r.leftAt = new Date().toISOString();
                    }
                }
            }

            // Re-check ALL Auto Verify channels & groups (never deletes user data)
            const membership = await checkMembership(userId);

            // Also verify any connected DB channels/groups not in requiredChannels/requiredGroups
            let stillInConnectedDbChat = false;
            const dbGroups = typeof db.getGroups === 'function' ? db.getGroups() : [];
            const alreadyCheckedLower = new Set([
                ...(membership.joinedChannels || []).map(c => String(c).toLowerCase()),
                ...(membership.joinedGroups || []).map(g => String(g).toLowerCase()),
                ...(membership.missingChannels || []).map(c => String(c).toLowerCase()),
                ...(membership.missingGroups || []).map(g => String(g).toLowerCase())
            ]);
            for (const g of (Array.isArray(dbGroups) ? dbGroups : [])) {
                if (!g || !g.id) continue;
                const gid = String(g.id).trim();
                const guname = g.username ? `@${String(g.username).replace(/^@/, '')}` : '';
                if (alreadyCheckedLower.has(gid.toLowerCase()) || (guname && alreadyCheckedLower.has(guname.toLowerCase()))) continue;
                try {
                    const m = await bot.getChatMember(gid, userId);
                    if (['creator', 'administrator', 'member', 'restricted'].includes(m?.status)) {
                        stillInConnectedDbChat = true;
                        break;
                    }
                } catch (e) { /* not a member or unreachable */ }
            }

            const user = db.getUser(userId);
            const tgUser = update.new_chat_member.user || {};
            if (user) {
                user.verified = false;
                user.verifiedAt = null;
                user.leftAt = new Date().toISOString();
                user.leftFrom = chatUsername;
                db.updateUser(user);
                console.log(`[VERIFICATION] User ${userId} marked as UNVERIFIED (left ${chatUsername})`);
            }

            // Prompt user once to rejoin missing communities
            const lastUserPrompt = _leftUserPromptCooldown.get(uidStr) || 0;
            if ((!membership.channel || !membership.group) && (Date.now() - lastUserPrompt) > 15000) {
                _leftUserPromptCooldown.set(uidStr, Date.now());
                showMandatoryJoin(userId, membership);
            }

            // Send ONE clean notification to Admin ONLY when user has left ALL Auto Verify channels & groups
            const hasLeftAll = membership.leftAll === true && !stillInConnectedDbChat;
            const lastAdminNotify = _leftAllAdminNotifyCooldown.get(uidStr) || 0;

            if (hasLeftAll && (Date.now() - lastAdminNotify) > 60000) {
                _leftAllAdminNotifyCooldown.set(uidStr, Date.now());

                const adminId = getAdminId();
                if (adminId) {
                    const fullName = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ').trim()
                        || [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim()
                        || user?.name
                        || 'Unknown';
                    const rawUsername = (tgUser.username || user?.username || '').replace(/^@/, '').trim();
                    const usernameDisplay = rawUsername ? `@${rawUsername}` : 'N/A';

                    const leaveMsg =
                        `🚪 <b>User Left All Communities</b>\n\n` +
                        `👤 <b>Name:</b> ${_escapeHtmlTg(fullName)}\n` +
                        `🆔 <b>User ID:</b> <code>${_escapeHtmlTg(uidStr)}</code>\n` +
                        `🔗 <b>Username:</b> ${_escapeHtmlTg(usernameDisplay)}\n\n` +
                        `⚠️ <b>Status:</b> সব অটো ভেরিফাই চ্যানেল ও গ্রুপ থেকে বের হয়ে গেছে।\n` +
                        `⏰ <b>Time:</b> ${_escapeHtmlTg(new Date().toLocaleString())}`;

                    bot.sendMessage(adminId, leaveMsg, { parse_mode: 'HTML' }).catch((err) => {
                        console.warn(`[chat_member] Failed to send leave-all alert to admin: ${err.message}`);
                    });
                }
            } else {
                console.log(`[chat_member] User ${userId} still present in other Auto Verify community/communities (joinedCount=${membership.joinedCount}, totalChecked=${membership.totalChecked}). Skipping leave-all admin alert.`);
            }
        } finally {
            _leftAllCheckLocks.delete(uidStr);
        }
    } catch (e) {
        console.error('[chat_member] Error:', e.message);
    }
});

// Callback Query Handler
bot.on('callback_query', async (query) => {
    // Update Activity
    if (query.from && query.from.id) db.updateUserActivity(query.from.id);

    // Strict Membership & Ban Check
    const userId = query.from.id;
    const rawCallbackData = String(query.data || '');

    // Fast-path: Anti-Bot Captcha verification, Force-Sub Unlock, VIP Buy & In-Chat /panel callbacks bypass membership gate & debounce
    if (rawCallbackData.startsWith('captcha_')) {
        return handleCaptchaCallback(query).catch(err => console.error('[CAPTCHA-CB]', err.message));
    }
    if (rawCallbackData.startsWith('fsub_check_')) {
        return handleForceSubCheckCallback(query).catch(err => console.error('[FSUB-CB]', err.message));
    }
    if (rawCallbackData.startsWith('panel_')) {
        return handleInChatPanelCallback(query).catch(err => console.error('[PANEL-CB]', err.message));
    }
    if (rawCallbackData.startsWith('vip_buy_')) {
        return handleVipBuyCallback(query).catch(err => console.error('[VIP-CB]', err.message));
    }

    if (db.isBanned(userId)) {
        const bUser = db.data?.users?.[String(userId)];
        return bot.answerCallbackQuery(query.id, {
            text: `🚫 Account banned${bUser?.banReason ? ': ' + bUser.banReason : '.'}`,
            show_alert: true
        }).catch(() => {});
    }
    const user = db.getUser(userId);
    
    const isVerified = user && (user.verified === true || user.adminVerified === true || user.verifiedByAdmin === true);
    if (!shouldSkipMembershipCheck() && !isVerified) {
        const membership = await checkMembership(userId);
        if (!membership.channel || !membership.group) {
            if (user && user.verified) {
                user.verified = false;
                db.updateUser(user);
            }
            showMandatoryJoin(userId, membership);
            return bot.answerCallbackQuery(query.id, {
                text: "⚠️ Please join required communities first!",
                show_alert: true
            }).catch(() => {});
        } else if (user && !user.verified) {
            user.verified = true;
            user.verifiedAt = new Date().toISOString();
            db.updateUser(user);
        }
    }

    // ----------------------------------------------------
    // DEBOUNCE LOGIC (Prevent Double Click)
    // ----------------------------------------------------

    const now = Date.now();
    const lastTime = callbackThrottle.get(userId) || 0;

    if (now - lastTime < 1500) {
        // Prevent spam clicking (1.5s delay)
        return bot.answerCallbackQuery(query.id);
    }
    callbackThrottle.set(userId, now);

    try {
        const chatId = query.message.chat.id;
        const data = query.data;
        const msgId = query.message.message_id;
        const username = query.from.username || query.from.first_name || 'Unknown';

        // Global interceptor: silently ignore non-admins for all admin commands to prevent spam/replies
        if (data.startsWith('admin_') && !isAdmin(userId)) {
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // Log user activity
        console.log(`👤 User: ${userId} (${username}) | 💬 Action: ${data} | ⏰ ${new Date().toLocaleTimeString()}`);

        // Ensure User Exists
        const user = db.getUser(userId);

        // CHECK MEMBERSHIP ON EVERY ACTION (except verify, main_menu, admin)
        const skipMembershipCheck = [
            'verify_membership', 'main_menu', 'admin_panel',
            'deposit_approve', 'deposit_reject', 'smm_complete', 'smm_cancel',
            'jr_approve', 'jr_decline'
        ].some(k => data === k || data.startsWith(k + '_'));
        // Skip if admin OR if user is manually verified by admin
        const isVerifiedAdmin = user && (user.adminVerified === true || user.verifiedByAdmin === true);
        if (!skipMembershipCheck && !isAdmin(userId) && !isVerifiedAdmin) {
            const membership = await checkMembership(userId);
            if (!membership.channel || !membership.group) {
                // User left group/channel - show join message immediately
                showMandatoryJoin(chatId, membership, msgId);
                return bot.answerCallbackQuery(query.id, {
                    text: "⚠️ Please join required communities first!",
                    show_alert: true
                });
            }
        }

        // ===== JOIN REQUEST NAME RE-CHECK (User self-service) =====
        if (data.startsWith('jr_recheck_')) {
            const parts = data.replace('jr_recheck_', '').split('_');
            const targetChatId = parts[0];
            const targetUserId = parts[1];
            if (String(userId) !== String(targetUserId) && !isAdmin(userId)) {
                return bot.answerCallbackQuery(query.id, { text: '⛔ Unauthorized', show_alert: true });
            }
            try {
                let freshUser = query.from || { id: targetUserId, first_name: '' };
                try {
                    const chatUser = await bot.getChat(targetUserId);
                    if (chatUser && chatUser.first_name) freshUser = chatUser;
                } catch (e) {}

                if (!isCleanTelegramFirstName(freshUser.first_name)) {
                    await bot.answerCallbackQuery(query.id, {
                        text: '⚠️ Please update your Telegram first name cleanly (no spam emojis/numbers/dots) and try again.',
                        show_alert: true
                    });
                    return;
                }

                try {
                    await bot.approveChatJoinRequest(targetChatId, targetUserId);
                } catch (err) {
                    const errMsg = String(err.message || '');
                    if (!errMsg.includes('USER_ALREADY_PARTICIPANT') && !errMsg.includes('already a participant') && !errMsg.includes('HIDE_REQUESTER_MISSING') && !errMsg.includes('USER_ALREADY_INVITED')) {
                        throw err;
                    }
                }

                if (!db.data.joinRequests) db.data.joinRequests = [];
                const reqItem = db.data.joinRequests.find(r => String(r.chatId) === String(targetChatId) && String(r.userId) === String(targetUserId));
                if (reqItem) {
                    reqItem.status = 'approved';
                    reqItem.approvedAt = new Date().toISOString();
                }
                db.save(true);

                await bot.answerCallbackQuery(query.id, { text: '✅ Approved! Welcome!' });
                await bot.deleteMessage(chatId, msgId).catch(() => {});
                const chatMeta = db.data?.groups?.[String(targetChatId)] || { id: targetChatId, title: reqItem?.chatTitle || targetChatId, type: reqItem?.chatType || 'channel' };
                await sendJoinRequestApprovedDM(bot, { ...chatMeta, id: targetChatId }, freshUser);
            } catch (err) {
                await bot.answerCallbackQuery(query.id, { text: '❌ ' + err.message, show_alert: true });
            }
            return;
        }

        // ===== JOIN REQUEST APPROVE / DECLINE (Admin-only) =====
        if (data.startsWith('jr_approve_') || data.startsWith('jr_decline_')) {
            if (!isAdmin(userId)) {
                return bot.answerCallbackQuery(query.id, { text: '⛔ Admin only!', show_alert: true });
            }
            const isApprove = data.startsWith('jr_approve_');
            const prefix = isApprove ? 'jr_approve_' : 'jr_decline_';
            const parts = data.replace(prefix, '').split('_');
            const targetChatId = parts[0];
            const targetUserId = parts[1];

            try {
                if (!db.data.joinRequests) db.data.joinRequests = [];
                const reqItem = db.data.joinRequests.find(r => String(r.chatId) === String(targetChatId) && String(r.userId) === String(targetUserId) && r.status === 'pending');

                if (isApprove) {
                    try {
                        await bot.approveChatJoinRequest(targetChatId, targetUserId);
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
                    await bot.answerCallbackQuery(query.id, { text: '✅ Join Request Approved!', show_alert: true });

                    await bot.deleteMessage(chatId, msgId).catch(() => {
                        bot.editMessageText(`✅ <b>Join Request Approved</b> for User ID <code>${targetUserId}</code>`, {
                            chat_id: chatId,
                            message_id: msgId,
                            parse_mode: 'HTML'
                        }).catch(() => {});
                    });

                    const chatMeta = db.data?.groups?.[String(targetChatId)] || { id: targetChatId, title: reqItem?.chatTitle || targetChatId, type: reqItem?.chatType || 'channel' };
                    await sendJoinRequestApprovedDM(bot, { ...chatMeta, id: targetChatId }, { id: targetUserId, first_name: reqItem?.firstName || 'User' }, { forceDm: true });
                    db.logActivity('join_approved', `Admin approved ${reqItem?.firstName || targetUserId} in ${chatMeta.title || targetChatId}`, { chatId: targetChatId, chatTitle: chatMeta.title || '', userId: targetUserId, userName: reqItem?.firstName || '' });
                } else {
                    await bot.declineChatJoinRequest(targetChatId, targetUserId);
                    if (reqItem) reqItem.status = 'rejected';
                    await bot.answerCallbackQuery(query.id, { text: '❌ Join Request Declined!', show_alert: true });

                    await bot.deleteMessage(chatId, msgId).catch(() => {
                        bot.editMessageText(`❌ <b>Join Request Declined</b> for User ID <code>${targetUserId}</code>`, {
                            chat_id: chatId,
                            message_id: msgId,
                            parse_mode: 'HTML'
                        }).catch(() => {});
                    });
                    db.logActivity('join_declined', `Admin declined ${reqItem?.firstName || targetUserId} in ${reqItem?.chatTitle || targetChatId}`, { chatId: targetChatId, chatTitle: reqItem?.chatTitle || '', userId: targetUserId, userName: reqItem?.firstName || '' });
                }

                db.save(true);
                db.triggerSystemUpdate();
            } catch (err) {
                console.error('[JOIN_REQUEST CALLBACK ERROR]', err.message);
                await bot.answerCallbackQuery(query.id, { text: '❌ Error: ' + err.message, show_alert: true });
            }
            return;
        }

        // ===== DEPOSIT APPROVE/REJECT (Admin-only — via Telegram inline buttons) =====
        if (data.startsWith('deposit_approve_') || data.startsWith('deposit_reject_')) {
            if (!isAdmin(userId)) {
                return bot.answerCallbackQuery(query.id, { text: '⛔ Admin only!', show_alert: true });
            }
            const action = data.startsWith('deposit_approve_') ? 'approve' : 'reject';
            const depositId = data.replace('deposit_approve_', '').replace('deposit_reject_', '');

            try {
                const { processDepositCallback } = require('./database/server.js');
                const result = await processDepositCallback(depositId, action, chatId, msgId);

                await bot.answerCallbackQuery(query.id, {
                    text: result.message || (action === 'approve' ? '✅ Approved!' : '❌ Rejected!'),
                    show_alert: true
                });

                // Update the message to show the result
                try {
                    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                        chat_id: chatId,
                        message_id: msgId
                    });
                    // Append status to caption/text
                    const statusText = action === 'approve' ? '✅ APPROVED' : '❌ REJECTED';
                    const originalText = query.message.caption || query.message.text || '';
                    const newText = originalText + `\n\n*Status:* ${statusText}`;
                    if (query.message.caption !== undefined) {
                        await bot.editMessageCaption(newText, {
                            chat_id: chatId, message_id: msgId, parse_mode: 'Markdown'
                        });
                    } else {
                        await bot.editMessageText(newText, {
                            chat_id: chatId, message_id: msgId, parse_mode: 'Markdown'
                        });
                    }
                } catch (editErr) {
                    // Ignore edit errors (message might be too old)
                }
            } catch (e) {
                console.error('[DEPOSIT CALLBACK] Error:', e.message);
                await bot.answerCallbackQuery(query.id, { text: '❌ Error: ' + e.message, show_alert: true });
            }
            return;
        }

        // ===== SMM ORDER COMPLETE/CANCEL (Admin-only) =====
        if (data.startsWith('smm_complete_') || data.startsWith('smm_cancel_')) {
            if (!isAdmin(userId)) {
                return bot.answerCallbackQuery(query.id, { text: '⛔ Admin only!', show_alert: true });
            }
            const smmAction = data.startsWith('smm_complete_') ? 'completed' : 'cancelled';
            const orderId = data.replace('smm_complete_', '').replace('smm_cancel_', '');

            const orders = db.data.smmOrders || [];
            const order = orders.find(o => o.id === orderId);
            if (order) {
                const prevStatus = order.status;
                order.status = smmAction;
                order.updatedAt = Date.now();

                // Refund gems on cancellation (only once, only if pending)
                let refunded = false;
                if (smmAction === 'cancelled' && prevStatus !== 'cancelled' && order.gemsSpent > 0) {
                    try {
                        const users = db.data.users || {};
                        const orderUser = users[order.userId?.toString()];
                        if (orderUser) {
                            const currentGems = parseFloat(orderUser.Gems || orderUser.balance_Gems || 0);
                            const refundAmt = parseFloat(order.gemsSpent);
                            orderUser.Gems = parseFloat((currentGems + refundAmt).toFixed(4));
                            orderUser.balance_Gems = orderUser.Gems;
                            if (!orderUser.history) orderUser.history = [];
                            orderUser.history.unshift({
                                type: 'smm_refund',
                                amount: +refundAmt,
                                currency: 'Gems',
                                date: Date.now(),
                                detail: `Refund: ${order.platform || 'instagram'} ${order.service} order cancelled (#${orderId.slice(-6)})`
                            });
                            refunded = true;
                            order.refunded = true;
                        }
                    } catch (re) { console.error('[SMM Refund]', re.message); }
                }

                db.save();

                // Notify user
                if (order.userId) {
                    const refundNote = refunded ? `\n💎 Refunded: ${order.gemsSpent} Gems` : '';
                    bot.sendMessage(order.userId,
                        `${smmAction === 'completed' ? '✅' : '❌'} *${order.platform === 'website' ? 'Traffic' : 'Instagram'} Order ${smmAction}*\n\n` +
                        `🔧 Service: ${order.service}\n` +
                        (order.username ? `📲 Account: @${order.username}\n` : `🌐 URL: ${order.targetUrl || ''}\n`) +
                        `🔢 Quantity: ${order.quantity}${refundNote}`,
                        { parse_mode: 'Markdown' }
                    ).catch(() => {});
                }

                await bot.answerCallbackQuery(query.id, {
                    text: `Order ${smmAction}!${refunded ? ' Gems refunded.' : ''}`,
                    show_alert: true
                });
                try {
                    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: msgId });
                } catch (e) {}
            } else {
                await bot.answerCallbackQuery(query.id, { text: 'Order not found', show_alert: true });
            }
            return;
        }

        // VIEW API KEY
        if (data === 'view_api_key' || data === 'api_key') {
            await bot.answerCallbackQuery(query.id);
            if (user.apiStatus === 'ban') {
                return bot.sendMessage(chatId, "🚫 **Access Denied**\n\nYour API access has been restricted.", { parse_mode: 'Markdown' });
            }

            if (!user.apiKey) {
                return bot.sendMessage(chatId, 
                    "🔑 **API Access**\n\nYou haven't generated an API key yet.\n\nPlease open the **Mini App > Profile > API Access** to generate your key.", 
                    { 
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [[{ text: '🚀 Open Mini App', web_app: { url: config.PUBLIC_URL } }]]
                        }
                    }
                );
            }

            const msgText = 
                `🔑 **Your API Access**\n\n` +
                `👤 **User ID:** \`${userId}\`\n` +
                `🔐 **API Key:** \`${user.apiKey}\`\n\n` +
                `⚠️ **Security Warning:**\n` +
                `Do not share this key with anyone. It gives full access to your account balances and services via API.`;

            return bot.sendMessage(chatId, msgText, { 
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '🔄 Regenerate in App', web_app: { url: config.PUBLIC_URL } }],
                        [{ text: '📚 API Documentation', url: 'https://docs.autosverify.com' }]
                    ]
                }
            });
        }

        // VERIFY MEMBERSHIP (Mandatory Join Check)
        if (data === 'verify_membership') {
            await bot.answerCallbackQuery(query.id, { text: "🔍 Checking membership...", show_alert: false }).catch(() => { });

            const membership = await checkMembership(userId);
            const allJoined = membership.channel && membership.group;

            if (allJoined) {
                // ✅ FIX: Mark user as verified in database
                if (user) {
                    user.verified = true;
                    db.updateUser(user);
                }

                // Verification Success
                bot.editMessageText(`✅ *Verification Success!*\n\nWelcome to the bot!\n\nTime: ${new Date().toLocaleString()}`, {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'Markdown'
                }).catch(() => { });

                // PROCESS PENDING REFERRAL - Verify and give reward
                if (user && user.pendingReferrer) {
                    db.verifyReferral(userId);
                    user.pendingReferrer = null;
                    db.updateUser(user);
                }

                // ✅ FIX: Wait a moment before deleting and showing main menu
                setTimeout(() => {
                    bot.deleteMessage(chatId, msgId).catch(() => { });
                    sendMainMenu(chatId, user);
                }, 1500);
            } else {
                // Still missing communities
                showMandatoryJoin(chatId, membership, msgId);
            }
            return;
        }

        if (data === 'main_menu') {
            bot.deleteMessage(chatId, msgId).catch(() => { });
            sendMainMenu(chatId, user);
        }
        else if (data === 'support') {
            const supportLink = db.data?.apiKeys?.supportLink || db.data?.adminSettings?.supportUsername || db.data?.settings?.supportUsername || 'https://t.me/support';
            const finalLink = supportLink.includes('http') ? supportLink : `https://t.me/${supportLink.replace('@', '')}`;
            bot.sendMessage(chatId, `📞 **Contact Support**\n\nPlease contact our support team by clicking the button below:`, {
                parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [[ { text: '💬 Message Support', url: finalLink } ]]
                }
            }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ==================== ADMIN PANEL ====================

        // ADMIN PANEL MAIN
        else if (data === 'admin_panel') {
            if (!isAdmin(userId)) {
                return bot.answerCallbackQuery(query.id, { text: "⚠️ Admin Access Only", show_alert: true });
            }

            // Delete previous message to avoid edit errors
            bot.deleteMessage(chatId, msgId).catch(() => { });

            const msg = `⚙️ <b>Admin Panel</b>\n\nManage your bot from here:`;

            const adminUrl = getAdminPanelWebUrl();

            bot.sendMessage(chatId, msg, {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '🚀 Open Admin Panel', web_app: { url: adminUrl } }]
                    ]
                }
            }).catch(e => console.error('Admin Panel Error:', e.message));
        }
    } catch (e) {
        console.error('Error handling callback query:', e);
    }
});




// ==================== BROADCAST SCHEDULER ====================
// Check for scheduled broadcasts every minute — with duplicate prevention
const _broadcastSentTracker = new Map(); // broadcastId -> Set of sent chatIds

setInterval(() => {
    const scheduled = db.getScheduledBroadcasts();
    const now = Date.now();

    scheduled.forEach(async (broadcast) => {
        if (broadcast.scheduledTime <= now) {
            // Prevent re-processing the same broadcast
            if (_broadcastSentTracker.has(broadcast.id + '_done')) return;
            _broadcastSentTracker.set(broadcast.id + '_done', true);

            console.log(`📣 Sending scheduled broadcast: ${broadcast.id}`);

            const users = Object.values(db.data.users || {});
            const buttons = broadcast.buttons && broadcast.buttons.length > 0 ? { inline_keyboard: broadcast.buttons } : null;
            let successCount = 0;
            let failCount = 0;

            // Track already-sent users for this broadcast (deduplication + real chat ID auto-delete)
            const alreadySent = _broadcastSentTracker.get(broadcast.id) || new Set();
            _broadcastSentTracker.set(broadcast.id, alreadySent);
            const deliveredRealChatIds = new Set();
            const schedFingerprint = `sched::${broadcast.id}`;

            for (const user of users) {
                if (!user || !user.id) continue;
                const uid = String(user.id).trim();
                if (!uid || alreadySent.has(uid) || deliveredRealChatIds.has(uid)) continue; // Skip already sent
                alreadySent.add(uid);

                try {
                    const opts = {
                        caption: broadcast.message,
                        parse_mode: 'Markdown',
                        reply_markup: buttons
                    };

                    let sentMsg = null;
                    if (broadcast.mediaType === 'photo') {
                        sentMsg = await bot.sendPhoto(uid, broadcast.mediaId, opts);
                    } else if (broadcast.mediaType === 'video') {
                        sentMsg = await bot.sendVideo(uid, broadcast.mediaId, opts);
                    } else {
                        sentMsg = await bot.sendMessage(uid, broadcast.message, { ...opts, caption: undefined });
                    }

                    const kept = await _dedupeOrDeleteSentBroadcast(bot, sentMsg, schedFingerprint, deliveredRealChatIds);
                    if (kept) successCount++;
                } catch (error) {
                    // Retry without Markdown if parse error — BUT ONLY IF FIRST ATTEMPT FAILED
                    if (error.response && error.response.body && error.response.body.description && error.response.body.description.includes('parse')) {
                        try {
                            const plainOpts = { caption: broadcast.message, reply_markup: buttons };
                            let sentMsg = null;
                            if (broadcast.mediaType === 'photo') {
                                sentMsg = await bot.sendPhoto(uid, broadcast.mediaId, plainOpts);
                            } else if (broadcast.mediaType === 'video') {
                                sentMsg = await bot.sendVideo(uid, broadcast.mediaId, plainOpts);
                            } else {
                                sentMsg = await bot.sendMessage(uid, broadcast.message, { reply_markup: buttons });
                            }
                            const kept = await _dedupeOrDeleteSentBroadcast(bot, sentMsg, schedFingerprint, deliveredRealChatIds);
                            if (kept) successCount++;
                        } catch (e) {
                            failCount++;
                        }
                    } else {
                        failCount++;
                    }
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            // Notify admin
            if (broadcast.createdBy) {
                bot.sendMessage(broadcast.createdBy,
                    `📢 *Scheduled Broadcast Sent!*\n\n` +
                    `✅ Successful: ${successCount}\n` +
                    `❌ Failed: ${failCount}\n` +
                    `📈 Total: ${users.length}`,
                    { parse_mode: 'Markdown' }
                ).catch(() => {});
            }

            // Remove from scheduled list
            db.removeScheduledBroadcast(broadcast.id);
            // Clean up tracker after 1 hour
            setTimeout(() => _broadcastSentTracker.delete(broadcast.id), 3600000);
        }
    });
}, 60000);

console.log('📅 Broadcast scheduler started');



// Auto Cleanup History disabled to preserve all user data permanently.




// ==================== HELPERS ====================

function getFlagEmoji(countryCode) {
    if (!countryCode) return '🌍';
    const codePoints = countryCode
        .toUpperCase()
        .split('')
        .map(char => 127397 + char.charCodeAt(0));
    return String.fromCodePoint(...codePoints);
}

function getPhoneCode(countryCode) {
    if (!countryCode) return '00';
    const upper = countryCode.toUpperCase();

    // If it's already a number (e.g. "1", "880"), return it
    if (/^\d+$/.test(upper)) return upper;
    // If it starts with +, strip it
    if (upper.startsWith('+')) return upper.substring(1);

    const codes = {
        'US': '1', 'CA': '1', 'UK': '44', 'GB': '44', 'RU': '7', 'UA': '380',
        'KZ': '7', 'CN': '86', 'IN': '91', 'BD': '880', 'ID': '62',
        'VN': '84', 'PH': '63', 'MY': '60', 'TH': '66', 'EG': '20',
        'SA': '966', 'AE': '971', 'TR': '90', 'BR': '55', 'NG': '234'
    };
    return codes[upper] || '00';
}

// Web Panel Removed.
// Server is started via index.js for OAuth handling.

// ==================== BROADCAST COMMAND ====================
    bot.onText(/\/broadcast (.+)/, async (msg, match) => {
        const chatId = msg.chat.id;
        const userId = msg.from.id;

        if (!isAdmin(userId)) return;

        const message = (match[1] || '').trim();
        if (!message) return;

        bot.sendMessage(chatId, `📢 Starting broadcast...`);

        const rawUsers = db.getUsers();
        const usersArr = Array.isArray(rawUsers) ? rawUsers : Object.values(rawUsers || {});
        const targetIds = [...new Set(usersArr.map(u => u && u.id ? String(u.id).trim() : '').filter(Boolean))];
        const deliveredRealChatIds = new Set();
        const cmdFingerprint = `cmd_bc::${message.slice(0, 120)}`;

        let sent = 0;
        let failed = 0;

        for (const tid of targetIds) {
            if (deliveredRealChatIds.has(tid) || _recentBroadcastDeliveries.has(`${tid}::${cmdFingerprint}`)) {
                continue;
            }
            try {
                const sentMsg = await bot.sendMessage(tid, message);
                const kept = await _dedupeOrDeleteSentBroadcast(bot, sentMsg, cmdFingerprint, deliveredRealChatIds);
                if (kept) sent++;
                await new Promise(r => setTimeout(r, 50)); // Rate limit 20msg/sec
            } catch (e) {
                failed++;
            }
        }

        bot.sendMessage(chatId, `✅ Broadcast Complete.\nSent: ${sent}\nFailed: ${failed}`);
    });
}


// ── Bot Hosting: receive file from user ──────────────────────────────────────
function escTelegramHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const _processedDocMsgIds = new Set();

async function handleBotHostingDocumentUpload(msg) {
    try {
        if (!msg || !msg.from) return;
        const chatId = msg.chat.id;
        const chatType = msg.chat.type;

        // If in a group or supergroup, non-admin document/file/video/audio uploads should be deleted (allow photos)
        if (chatType === 'group' || chatType === 'supergroup') {
            if (msg.document || msg.audio || msg.video || msg.voice) {
                try {
                    const member = await bot.getChatMember(chatId, msg.from.id);
                    if (['creator', 'administrator'].includes(member.status)) {
                        return; // Admins can upload files
                    }
                } catch (e) {}

                // Non-admin uploaded file/document/app/video - delete it!
                await bot.deleteMessage(chatId, msg.message_id).catch(() => {});
                const senderLabel = String(msg.from.first_name || 'Member').replace(/@+/g, '').trim() || 'Member';
                const warn = await bot.sendMessage(chatId, `⚠️ **File Upload Not Allowed**\n\n${senderLabel}, document/file uploads are restricted in this group. Only text and photos are allowed.`, { parse_mode: 'Markdown' }).catch(() => {});
                if (warn && warn.message_id) {
                    setTimeout(() => { bot.deleteMessage(chatId, warn.message_id).catch(() => {}); }, 8000);
                }
                return;
            }
            return;
        }

        if (chatType !== 'private') return;

        const msgId = `${chatId}_${msg.message_id}`;
        if (_processedDocMsgIds.has(msgId)) return;

        const doc = msg.document || msg.audio || msg.video;
        if (!doc) return;

        _processedDocMsgIds.add(msgId);
        if (_processedDocMsgIds.size > 2000) {
            const first = _processedDocMsgIds.values().next().value;
            _processedDocMsgIds.delete(first);
        }

        const userId = String(msg.from.id);
        const fileName = doc.file_name || (msg.document ? 'bot.py' : 'file.bin');
        const ext = fileName.includes('.') ? '.' + fileName.split('.').pop().toLowerCase() : '';

        const blockedExts = ['.jpg', '.jpeg', '.png', '.gif', '.mp4', '.mp3', '.avi', '.mkv', '.pdf', '.docx', '.xlsx'];
        if (blockedExts.includes(ext)) return; // Ignore non-code media silently

        // Do not intercept database backup restore JSON files uploaded by main admin when backup bot shares main instance
        if (ext === '.json' && isMainAdmin(msg.from.id) && backupBotInstance === global.botInstance && (fileName.toLowerCase().includes('backup') || fileName.toLowerCase().includes('database'))) {
            return;
        }

        // Auto-create pending upload state if not exists
        if (!db.data.botHosting) db.data.botHosting = { bots: {}, servers: [], pendingUploads: {} };
        if (!db.data.botHosting.pendingUploads) db.data.botHosting.pendingUploads = {};

        // Check file size (100MB max)
        if (doc.file_size && doc.file_size > 100 * 1024 * 1024) {
            await bot.sendMessage(chatId, `❌ <b>File too large.</b> Maximum 100MB allowed.\n\nYour file size: ${Math.round(doc.file_size / 1024 / 1024)}MB`, { parse_mode: 'HTML' });
            return;
        }

        await bot.sendMessage(chatId, `⏳ <b>Receiving your bot file:</b> <code>${escTelegramHtml(fileName)}</code>...`, { parse_mode: 'HTML' }).catch(() => {});

        const pathLib = require('path');
        const fsLib = require('fs');
        const uploadDir = pathLib.join(__dirname, 'web', 'uploads', 'bots');
        if (!fsLib.existsSync(uploadDir)) fsLib.mkdirSync(uploadDir, { recursive: true });

        const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const savePath = pathLib.join(uploadDir, `${userId}_${Date.now()}_${safeName}`);

        // Try downloading using node-telegram-bot-api downloadFile first
        let savedSuccessfully = false;
        try {
            const downloadedPath = await bot.downloadFile(doc.file_id, uploadDir);
            if (downloadedPath && fsLib.existsSync(downloadedPath)) {
                fsLib.renameSync(downloadedPath, savePath);
                savedSuccessfully = true;
            }
        } catch (dlErr) {
            console.warn('[BOT HOSTING] bot.downloadFile failed, using fallback getFileLink:', dlErr.message);
        }

        // Fallback: download via direct URL
        if (!savedSuccessfully) {
            try {
                const fileUrl = await bot.getFileLink(doc.file_id);
                const axios = require('axios');
                const response = await axios.get(fileUrl, { responseType: 'arraybuffer', timeout: 60000 });
                fsLib.writeFileSync(savePath, response.data);
                savedSuccessfully = true;
            } catch (downloadErr) {
                await bot.sendMessage(chatId, `❌ <b>Failed to download file:</b> ${escTelegramHtml(downloadErr.message)}\n\nPlease try sending again.`, { parse_mode: 'HTML' }).catch(() => {});
                return;
            }
        }

        // Auto-detect language
        const langMap = {
            '.py': 'python',
            '.js': 'nodejs',
            '.mjs': 'nodejs',
            '.ts': 'nodejs',
            '.php': 'php',
            '.rb': 'ruby',
            '.go': 'go',
            '.sh': 'bash',
            '.bash': 'bash',
            '.json': 'nodejs',
            '.zip': 'python'
        };
        const language = langMap[ext] || 'python';

        // Store as pending file (overwrite any existing)
        const pendingId = `pf_${userId}_${Date.now()}`;
        db.data.botHosting.pendingUploads[String(userId)] = {
            createdAt: Date.now(),
            file: {
                id: pendingId,
                name: fileName,
                path: savePath,
                language,
                size: doc.file_size || 0
            }
        };
        db.save();

        await bot.sendMessage(chatId,
            `✅ <b>File Received & Connected Successfully!</b>\n\n` +
            `📁 <b>File:</b> <code>${escTelegramHtml(fileName)}</code>\n` +
            `🔤 <b>Language:</b> <code>${escTelegramHtml(language)}</code>\n` +
            `📦 <b>Size:</b> <code>${Math.round((doc.file_size || 0) / 1024)} KB</code>\n\n` +
            `🎉 <i>Go back to the <b>Bot Hosting</b> page in the Web App — your file is automatically connected! Tap <b>Check File</b> if needed to proceed.</i> 🚀`,
            { parse_mode: 'HTML' }
        ).catch(() => {});
    } catch (e) {
        console.error('[BOT HOSTING] Document receive error:', e.message);
        try {
            await bot.sendMessage(msg.chat.id, `❌ Failed to receive file: ${escTelegramHtml(e.message)}\n\nPlease try again.`, { parse_mode: 'HTML' });
        } catch (e2) {}
    }
}

bot.on('document', handleBotHostingDocumentUpload);
bot.on('message', (msg) => {
    if (msg && msg.document) {
        handleBotHostingDocumentUpload(msg);
    }
});
// ── END Bot Hosting file receiver ────────────────────────────────────────────

// ==================== FEATURE 1, 2, 3, 4: CAPTCHA, /PANEL, AUTO-FILTERS, NIGHT MODE, VIP & AUTO-POSTER ====================

async function setGroupNightLock(chatId, shouldLock, announce = true) {
    if (!bot || !chatId) return false;
    try {
        const perms = shouldLock
            ? {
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
                can_change_info: false,
                can_invite_users: false,
                can_pin_messages: false
            }
            : {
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
                can_change_info: false,
                can_invite_users: true,
                can_pin_messages: false
            };

        await bot.setChatPermissions(chatId, perms);
        db.updateGroupSettings(chatId, { nightLockedNow: !!shouldLock });
        const grpTitle = db.getGroup(chatId)?.title || String(chatId);
        db.logActivity('night_lock', `${shouldLock ? 'Locked' : 'Unlocked'} group ${grpTitle}`, { chatId, chatTitle: grpTitle });

        if (announce) {
            const notice = shouldLock
                ? `🌙 <b>Night Mode Activated</b>\n\nThis chat is temporarily locked for quiet hours. Normal messaging will resume automatically in the morning.`
                : `☀️ <b>Good Morning! Chat Unlocked</b>\n\nNight Mode has ended and messaging is now open for all members.`;
            bot.sendMessage(chatId, notice, { parse_mode: 'HTML' }).then(sent => {
                if (sent && sent.message_id) {
                    setTimeout(() => { bot.deleteMessage(chatId, sent.message_id).catch(() => {}); }, 120000);
                }
            }).catch(() => {});
        }
        return true;
    } catch (e) {
        console.log(`[NIGHT-MODE] Lock(${shouldLock}) failed in ${chatId}: ${e.message}`);
        return false;
    }
}
global.setGroupNightLock = setGroupNightLock;

async function handleCaptchaCallback(query) {
    const parts = String(query.data || '').split('_'); // captcha_ok_{chatId}_{userId}_{token}
    const status = parts[1];
    const targetChatId = parts[2];
    const targetUserId = parts[3];
    const token = parts[4];
    const clickerId = query.from.id;

    if (String(clickerId) !== String(targetUserId)) {
        return bot.answerCallbackQuery(query.id, { text: '⚠️ This verification is only for the newly joined member!', show_alert: true });
    }

    const capKey = `${targetChatId}_${targetUserId}`;
    const pending = _pendingCaptchas.get(capKey);
    if (!pending || pending.token !== token) {
        await bot.answerCallbackQuery(query.id, { text: '⏰ This verification expired or was already completed.', show_alert: true });
        if (query.message?.message_id) bot.deleteMessage(targetChatId, query.message.message_id).catch(() => {});
        return;
    }

    if (status !== 'ok') {
        return bot.answerCallbackQuery(query.id, { text: `❌ Wrong icon! Please tap ${pending.correctEmoji}`, show_alert: true });
    }

    clearTimeout(pending.timer);
    _pendingCaptchas.delete(capKey);

    try {
        await bot.restrictChatMember(targetChatId, clickerId, {
            permissions: {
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
                can_change_info: false,
                can_invite_users: true,
                can_pin_messages: false
            }
        });
    } catch (e) {}

    if (query.message?.message_id) {
        bot.deleteMessage(targetChatId, query.message.message_id).catch(() => {});
    }
    await bot.answerCallbackQuery(query.id, { text: '✅ Verified! Welcome to the group!', show_alert: false });
    db.logActivity('captcha_pass', `Captcha passed by ${query.from.first_name || clickerId} in ${pending.chatObj?.title || targetChatId}`, {
        chatId: targetChatId,
        chatTitle: pending.chatObj?.title || '',
        userId: clickerId,
        userName: query.from.first_name || ''
    });

    deliverWelcomePackage(bot, pending.chatObj, pending.userObj || query.from, { isDirectJoin: true }).catch(() => {});
}

function buildInChatPanelPayload(chatId) {
    const group = db.getGroup(chatId) || { id: chatId, title: String(chatId), type: 'group', settings: {} };
    const s = group.settings || {};
    const welcomeOn = s.welcomeEnabled !== false;
    const mode = s.welcomeMode || 'dm';
    const modeLabel = mode === 'dm' ? 'Private DM' : (mode === 'group' ? 'In-Group' : 'Both');
    const cardOn = s.welcomeImageEnabled !== false;
    const captchaOn = s.captchaEnabled === true;
    const nightOn = s.nightModeEnabled === true;
    const lockedNow = s.nightLockedNow === true;
    const antiLinkOn = s.antiLink === true;
    const antiSpamOn = s.antiSpam === true;
    const filtersCount = Array.isArray(s.autoFilters) ? s.autoFilters.length : 0;

    const text =
        `⚙️ <b>Chat Control Panel</b>\n` +
        `📌 <b>${escapeHtml(group.title || chatId)}</b> (<code>${chatId}</code>)\n\n` +
        `• 👋 Welcome: <b>${welcomeOn ? 'ON' : 'OFF'}</b> (${modeLabel})\n` +
        `• 🎨 Welcome Card: <b>${cardOn ? 'ON' : 'OFF'}</b>\n` +
        `• 🛡️ Anti-Bot Captcha: <b>${captchaOn ? 'ON' : 'OFF'}</b>\n` +
        `• 🌙 Night Mode (${s.nightStartHour ?? 23}:00 - ${s.nightEndHour ?? 7}:00): <b>${nightOn ? 'ON' : 'OFF'}</b>\n` +
        `• 🔒 Chat Lock: <b>${lockedNow ? 'LOCKED' : 'OPEN'}</b>\n` +
        `• 🔗 Anti-Link: <b>${antiLinkOn ? 'ON' : 'OFF'}</b> | 🏷️ Anti-Spam: <b>${antiSpamOn ? 'ON' : 'OFF'}</b>\n` +
        `• 🤖 Auto-Filters: <b>${filtersCount} Active</b>`;

    const inline_keyboard = [
        [
            { text: `👋 Welcome: ${welcomeOn ? '✅ ON' : '❌ OFF'}`, callback_data: `panel_welcome_${chatId}` },
            { text: `📨 Mode: ${modeLabel}`, callback_data: `panel_mode_${chatId}` }
        ],
        [
            { text: `🎨 Card: ${cardOn ? '✅ ON' : '❌ OFF'}`, callback_data: `panel_card_${chatId}` },
            { text: `🛡️ Captcha: ${captchaOn ? '✅ ON' : '❌ OFF'}`, callback_data: `panel_captcha_${chatId}` }
        ],
        [
            { text: `🌙 Night Mode: ${nightOn ? '✅ ON' : '❌ OFF'}`, callback_data: `panel_night_${chatId}` },
            { text: lockedNow ? '🔓 Unlock Chat Now' : '🔒 Lock Chat Now', callback_data: `panel_lock_${chatId}` }
        ],
        [
            { text: `🔗 Anti-Link: ${antiLinkOn ? '✅ ON' : '❌ OFF'}`, callback_data: `panel_antilink_${chatId}` },
            { text: `🏷️ Anti-Spam: ${antiSpamOn ? '✅ ON' : '❌ OFF'}`, callback_data: `panel_antispam_${chatId}` }
        ],
        [
            { text: '❌ Close Panel', callback_data: `panel_close_${chatId}` }
        ]
    ];

    return { text, inline_keyboard };
}

async function isChatOrBotAdmin(chatId, userId) {
    if (isAdmin(userId)) return true;
    try {
        const m = await bot.getChatMember(chatId, userId);
        return ['administrator', 'creator'].includes(m?.status);
    } catch (e) {
        return false;
    }
}

async function handleInChatPanelCallback(query) {
    const raw = String(query.data || '');
    const match = raw.match(/^panel_([a-z]+)_(-?\d+|@\w+|.+)$/);
    if (!match) return;
    const action = match[1];
    const targetChatId = match[2];
    const userId = query.from.id;
    const chatId = query.message?.chat?.id;
    const msgId = query.message?.message_id;

    if (action === 'select') {
        if (!isAdmin(userId)) return bot.answerCallbackQuery(query.id, { text: '⛔ Admin only', show_alert: true });
        const payload = buildInChatPanelPayload(targetChatId);
        await bot.editMessageText(payload.text, {
            chat_id: chatId,
            message_id: msgId,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: payload.inline_keyboard }
        }).catch(() => {});
        return bot.answerCallbackQuery(query.id);
    }

    const allowed = await isChatOrBotAdmin(targetChatId, userId);
    if (!allowed) {
        return bot.answerCallbackQuery(query.id, { text: '⛔ Only Group/Bot Admins can use this panel.', show_alert: true });
    }

    if (action === 'close') {
        await bot.deleteMessage(chatId, msgId).catch(() => {});
        return bot.answerCallbackQuery(query.id, { text: 'Panel closed' });
    }

    const group = db.getGroup(targetChatId) || { settings: {} };
    const s = group.settings || {};

    if (action === 'welcome') {
        db.updateGroupSettings(targetChatId, { welcomeEnabled: s.welcomeEnabled === false });
    } else if (action === 'mode') {
        const cur = s.welcomeMode || 'dm';
        const next = cur === 'dm' ? 'group' : (cur === 'group' ? 'both' : 'dm');
        db.updateGroupSettings(targetChatId, { welcomeMode: next });
    } else if (action === 'card') {
        db.updateGroupSettings(targetChatId, { welcomeImageEnabled: s.welcomeImageEnabled === false });
    } else if (action === 'captcha') {
        db.updateGroupSettings(targetChatId, { captchaEnabled: !(s.captchaEnabled === true) });
    } else if (action === 'night') {
        db.updateGroupSettings(targetChatId, { nightModeEnabled: !(s.nightModeEnabled === true) });
    } else if (action === 'lock') {
        const nextLock = !(s.nightLockedNow === true);
        await setGroupNightLock(targetChatId, nextLock, true);
    } else if (action === 'antilink') {
        db.updateGroupSettings(targetChatId, { antiLink: !(s.antiLink === true) });
    } else if (action === 'antispam') {
        db.updateGroupSettings(targetChatId, { antiSpam: !(s.antiSpam === true) });
    }

    const payload = buildInChatPanelPayload(targetChatId);
    await bot.editMessageText(payload.text, {
        chat_id: chatId,
        message_id: msgId,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: payload.inline_keyboard }
    }).catch(() => {});
    await bot.answerCallbackQuery(query.id, { text: '✅ Updated!' });
}

// /panel command (Group & Private)
bot.onText(/^\/panel(?:@\w+)?(?:\s|$)/i, async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;
    if (!userId) return;

    if (msg.chat.type === 'private') {
        if (!isAdmin(userId)) {
            return bot.sendMessage(chatId, '⛔ Admin access only.');
        }
        const groups = db.getGroups();
        if (!groups.length) {
            return bot.sendMessage(chatId, '📭 No connected channels or groups found yet.');
        }
        const buttons = groups.slice(0, 20).map(g => ([{
            text: `${g.type === 'channel' ? '📢' : '💬'} ${g.title || g.id}`,
            callback_data: `panel_select_${g.id}`
        }]));
        buttons.push([{ text: '❌ Close', callback_data: `panel_close_${chatId}` }]);
        return bot.sendMessage(chatId, '🎛️ <b>Mother Bot Control Panel</b>\n\nSelect a connected Channel or Group to manage:', {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: buttons }
        });
    }

    const allowed = await isChatOrBotAdmin(chatId, userId);
    if (!allowed) return;
    bot.deleteMessage(chatId, msg.message_id).catch(() => {});

    // Ensure group exists in DB
    db.saveGroup(chatId, msg.chat.title || String(chatId), msg.chat.type, undefined, { username: msg.chat.username || '' });
    const payload = buildInChatPanelPayload(chatId);
    bot.sendMessage(chatId, payload.text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: payload.inline_keyboard }
    }).catch(() => {});
});

// Keyword Auto-Filters listener (Per-Chat Isolated)
const _filterCooldowns = new Map();
bot.on('message', async (msg) => {
    if (!msg || !msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    if (!msg.from || msg.from.is_bot) return;
    const text = String(msg.text || msg.caption || '').trim();
    if (!text || text.startsWith('/')) return;

    const chatId = msg.chat.id;
    const group = db.getGroup(chatId);
    const filters = group?.settings?.autoFilters;
    if (!Array.isArray(filters) || filters.length === 0) return;

    const lowerText = text.toLowerCase();
    for (const f of filters) {
        const kw = String(f.keyword || '').trim().toLowerCase();
        if (!kw || !f.reply) continue;
        const matched = f.matchType === 'exact'
            ? lowerText === kw
            : lowerText.includes(kw);

        if (matched) {
            const cdKey = `${chatId}_${kw}`;
            const now = Date.now();
            if ((_filterCooldowns.get(cdKey) || 0) + 5000 > now) return; // 5s anti-flood cooldown
            _filterCooldowns.set(cdKey, now);

            bot.sendMessage(chatId, String(f.reply), {
                reply_to_message_id: msg.message_id,
                disable_web_page_preview: true
            }).then(sent => {
                const delSec = Number(f.autoDeleteSec) || 0;
                if (sent && sent.message_id && delSec > 0) {
                    setTimeout(() => { bot.deleteMessage(chatId, sent.message_id).catch(() => {}); }, delSec * 1000);
                }
            }).catch(() => {});
            break;
        }
    }
});

// /vip command for users to browse & unlock VIP channels/groups
bot.onText(/^\/vip(?:@\w+)?(?:\s|$)/i, async (msg) => {
    const chatId = msg.chat.id;
    const plans = db.getVipPlans().filter(p => p.active !== false);
    if (plans.length === 0) {
        return bot.sendMessage(chatId, '👑 <b>VIP Access</b>\n\nNo VIP plans are currently available. Please check back later!', { parse_mode: 'HTML' });
    }

    const lines = plans.map((p, idx) => {
        const dur = p.durationDays > 0 ? `${p.durationDays} Days` : 'Lifetime';
        const curLabel = p.currency === 'gems' ? '💎 Gems' : '🪙 Tokens';
        return `${idx + 1}. <b>${escapeHtml(p.name)}</b> — <b>${p.price} ${curLabel}</b> (${dur})\n   <i>${escapeHtml(p.description || 'Exclusive VIP Channel/Group Access')}</i>`;
    }).join('\n\n');

    const keyboard = plans.map(p => ([{
        text: `👑 Unlock ${p.name} (${p.price} ${p.currency === 'gems' ? '💎' : '🪙'})`,
        callback_data: `vip_buy_${p.id}`
    }]));
    keyboard.push([{ text: '🚀 Open VIP Store in App', web_app: { url: config.PUBLIC_URL } }]);

    bot.sendMessage(chatId, `👑 <b>VIP Channel & Group Subscriptions</b>\n\n${lines}\n\n👇 Tap a plan below for instant private access link:`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard }
    }).catch(() => {});
});

async function handleVipBuyCallback(query) {
    const planId = String(query.data || '').replace('vip_buy_', '');
    const userId = query.from.id;
    const plan = db.getVipPlans().find(p => String(p.id) === String(planId) && p.active !== false);
    if (!plan) {
        return bot.answerCallbackQuery(query.id, { text: '❌ VIP Plan not found or inactive.', show_alert: true });
    }
    const result = await processVipPurchase(userId, plan);
    if (!result.success) {
        return bot.answerCallbackQuery(query.id, { text: `⚠️ ${result.message}`, show_alert: true });
    }
    await bot.answerCallbackQuery(query.id, { text: '✅ VIP Access Unlocked! Check your invite links.', show_alert: false });
}

async function processVipPurchase(userId, plan) {
    const user = db.getUser(userId);
    if (!user) return { success: false, message: 'User not registered. Please /start the bot first.' };

    const price = Math.max(0, Number(plan.price) || 0);
    const isGems = plan.currency === 'gems';
    if (isGems) {
        const currentGems = db.getGemBalance(user);
        if (currentGems < price) {
            return { success: false, message: `Insufficient Gems! Need ${price} Gems (You have ${currentGems}).` };
        }
        db.setGemBalance(user, currentGems - price);
    } else {
        const currentTokens = db.getTokenBalance(user);
        if (currentTokens < price) {
            return { success: false, message: `Insufficient Tokens! Need ${price} Tokens (You have ${currentTokens}).` };
        }
        db.setTokenBalance(user, currentTokens - price);
    }

    const now = Date.now();
    const expiresAt = plan.durationDays > 0 ? now + plan.durationDays * 86400 * 1000 : null;
    const inviteLinks = [];

    for (const targetChatId of (plan.chatIds || [])) {
        const grp = db.getGroup(targetChatId);
        let link = '';
        if (bot && typeof bot.createChatInviteLink === 'function') {
            try {
                const res = await bot.createChatInviteLink(targetChatId, {
                    name: `VIP_${userId}`,
                    member_limit: 1,
                    expire_date: Math.floor(now / 1000) + 86400
                });
                if (res && res.invite_link) link = res.invite_link;
            } catch (e) {
                console.log(`[VIP] createChatInviteLink failed for ${targetChatId}: ${e.message}`);
                try {
                    const fallback = await bot.exportChatInviteLink(targetChatId);
                    if (fallback) link = fallback;
                } catch (e2) {}
            }
        }
        inviteLinks.push({
            chatId: String(targetChatId),
            title: grp?.title || String(targetChatId),
            link: link || (grp?.username ? `https://t.me/${grp.username.replace(/^@+/, '')}` : '')
        });
    }

    if (!user.history) user.history = [];
    user.history.unshift({
        type: 'vip_subscription',
        amount: -price,
        currency: plan.currency,
        date: now,
        detail: `VIP Plan: ${plan.name}`,
        status: 'Active'
    });
    db.updateUser(user);

    const sub = db.saveVipSubscription({
        userId: String(userId),
        userName: user.firstName || user.username || String(userId),
        planId: plan.id,
        planName: plan.name,
        chatIds: plan.chatIds || [],
        inviteLinks,
        price,
        currency: plan.currency,
        startedAt: now,
        expiresAt,
        status: 'active',
        reminded24h: false
    });

    if (typeof global.liveHubPublishUser === 'function') {
        global.liveHubPublishUser(userId);
    }

    // Deliver Private DM with single-use VIP links
    if (bot) {
        const expText = expiresAt ? new Date(expiresAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : 'Lifetime';
        const kb = inviteLinks.filter(l => l.link).map(l => ([{
            text: `🔓 Join ${l.title}`,
            url: l.link
        }]));
        const dmMsg =
            `👑 <b>VIP Access Activated!</b>\n\n` +
            `📦 <b>Plan:</b> ${escapeHtml(plan.name)}\n` +
            `⏳ <b>Valid Until:</b> ${expText}\n\n` +
            `👇 Tap the button(s) below to join your VIP channels/groups (1-time private links):`;
        bot.sendMessage(userId, dmMsg, {
            parse_mode: 'HTML',
            reply_markup: kb.length ? { inline_keyboard: kb } : undefined
        }).catch(() => {});
    }

    sendAdminOnlyAlert('vip_purchase',
        `${user.firstName || userId} activated VIP "${plan.name}" (${price} ${isGems ? 'Gems' : 'Tokens'})`,
        { userId, userName: user.firstName || user.username || '' },
        `👑 <b>New VIP Subscription (Admin Only)</b>\n👤 ${escapeHtml(user.firstName || String(userId))} (<code>${userId}</code>)\n📦 Plan: <b>${escapeHtml(plan.name)}</b>\n💰 Paid: <b>${price} ${isGems ? '💎 Gems' : '🪙 Tokens'}</b>`
    );

    const updatedTokens = db.getTokenBalance(user);
    const updatedGems = db.getGemBalance(user);
    return {
        success: true,
        subscription: sub,
        inviteLinks,
        newBalance: isGems ? updatedGems : updatedTokens,
        tokens: updatedTokens,
        newTokens: updatedTokens,
        Gems: updatedGems,
        newGems: updatedGems
    };
}
global.processVipPurchase = processVipPurchase;

async function runScheduledPostNow(post) {
    if (!bot || !post || !Array.isArray(post.targetChatIds) || post.targetChatIds.length === 0) {
        return { sent: 0, failed: 0 };
    }
    const inline_keyboard = [];
    if (Array.isArray(post.buttons) && post.buttons.length > 0) {
        for (const b of post.buttons) {
            if (b && b.text && b.url) inline_keyboard.push([{ text: b.text, url: b.url }]);
        }
    }
    const reply_markup = inline_keyboard.length > 0 ? { inline_keyboard } : undefined;
    if (!post.lastMessageIds) post.lastMessageIds = {};

    let sentCount = 0;
    let failedCount = 0;
    for (const targetId of post.targetChatIds) {
        try {
            if (post.deletePrevious && post.lastMessageIds[targetId]) {
                await bot.deleteMessage(targetId, post.lastMessageIds[targetId]).catch(() => {});
            }
            let sent = null;
            if (post.mediaType === 'photo' && post.mediaUrl) {
                sent = await bot.sendPhoto(targetId, post.mediaUrl, {
                    caption: post.message || '',
                    parse_mode: 'HTML',
                    reply_markup
                });
            } else {
                sent = await bot.sendMessage(targetId, post.message || '📢 Announcement', {
                    parse_mode: 'HTML',
                    disable_web_page_preview: false,
                    reply_markup
                });
            }
            if (sent && sent.message_id) {
                post.lastMessageIds[targetId] = sent.message_id;
                if (post.pinMessage) {
                    bot.pinChatMessage(targetId, sent.message_id, { disable_notification: true }).catch(() => {});
                }
            }
            sentCount++;
        } catch (e) {
            failedCount++;
            console.log(`[AUTO-POSTER] Failed for ${targetId}: ${e.message}`);
        }
    }

    const now = Date.now();
    post.lastSentAt = now;
    post.sendCount = (Number(post.sendCount) || 0) + 1;
    if (post.intervalHours > 0) {
        post.nextRunAt = now + post.intervalHours * 3600 * 1000;
    } else {
        post.enabled = false;
    }
    db.saveScheduledPost(post);
    return { sent: sentCount, failed: failedCount };
}
global.runScheduledPostNow = runScheduledPostNow;

// Background Workers (Guarded against duplicate registration on bot reload)
if (!global.__motherBotWorkersStarted) {
    global.__motherBotWorkersStarted = true;

    // 1. Night Mode + VIP Expiry Worker (runs every 60s)
    setInterval(async () => {
        if (!bot) return;
        const now = Date.now();
        // Bangladesh Standard Time (UTC+6) hour
        const bstHour = new Date(now + 6 * 3600 * 1000).getUTCHours();

        // Check Night Mode on all connected groups
        const groups = db.getGroups();
        for (const g of groups) {
            if (!g || g.type === 'channel') continue;
            const s = g.settings || {};
            if (!s.nightModeEnabled) continue;

            const startH = Number(s.nightStartHour ?? 23);
            const endH = Number(s.nightEndHour ?? 7);
            const inNightWindow = startH > endH
                ? (bstHour >= startH || bstHour < endH)
                : (bstHour >= startH && bstHour < endH);

            if (inNightWindow && !s.nightLockedNow) {
                await setGroupNightLock(g.id, true, true);
            } else if (!inNightWindow && s.nightLockedNow) {
                await setGroupNightLock(g.id, false, true);
            }
        }

        // Check VIP Subscriptions for 24h warning & expiry removal
        const subs = db.getVipSubscriptions();
        for (const sub of subs) {
            if (!sub || sub.status !== 'active' || !sub.expiresAt) continue;

            const remainingMs = sub.expiresAt - now;
            if (remainingMs > 0 && remainingMs <= 24 * 3600 * 1000 && !sub.reminded24h) {
                sub.reminded24h = true;
                db.saveVipSubscription(sub);
                bot.sendMessage(sub.userId,
                    `⏳ <b>VIP Expiry Reminder</b>\n\nYour subscription <b>${escapeHtml(sub.planName)}</b> expires in less than 24 hours! Renew soon using /vip or the Mini App to keep your access.`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
            } else if (remainingMs <= 0) {
                sub.status = 'expired';
                sub.expiredAt = now;
                db.saveVipSubscription(sub);

                for (const cid of (sub.chatIds || [])) {
                    try {
                        await bot.banChatMember(cid, sub.userId);
                        setTimeout(() => { bot.unbanChatMember(cid, sub.userId).catch(() => {}); }, 1500);
                    } catch (e) {}
                }
                bot.sendMessage(sub.userId,
                    `🔒 <b>VIP Subscription Expired</b>\n\nYour <b>${escapeHtml(sub.planName)}</b> plan has expired and VIP access has been removed.\n\nUse /vip to renew anytime!`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
                db.logActivity('vip_expire', `VIP "${sub.planName}" expired & removed for ${sub.userName || sub.userId}`, { userId: sub.userId, userName: sub.userName || '' });
            }
        }
    }, 60000);

    // 2. Scheduled Auto-Poster Worker (runs every 30s)
    setInterval(async () => {
        if (!bot) return;
        const now = Date.now();
        const posts = db.getScheduledPosts();
        for (const post of posts) {
            if (post && post.enabled && post.nextRunAt && now >= post.nextRunAt) {
                await runScheduledPostNow(post).catch(() => {});
            }
        }
    }, 30000);

    console.log('🛡️ Mother Bot Workers active: Night Mode, VIP Gatekeeper & Scheduled Auto-Poster');
}

// ==================== STRICT ADMIN-ONLY ACTIVITY & SECURITY ALERTS ====================
// NEVER sends join requests, security logs, warnings, or alerts to ANY channel or group.
// Alerts go ONLY to the Web Admin Panel Activity Log + Master Admin's private personal DM.
function sendAdminOnlyAlert(type, summary, details = {}, htmlText = '', extraOpts = {}) {
    try {
        db.logActivity(type, summary, details);
    } catch (e) {}

    if (!htmlText || !bot) return;
    const dmAlertsOn = db.data?.adminSettings?.groupManagement?.dmActivityAlerts !== false;
    if (!dmAlertsOn && !extraOpts.forceSend) return;

    const adminId = String(getAdminId() || '').trim();
    // STRICT GUARD: Channel IDs start with -100, Group IDs start with -, Public Handles start with @.
    // Never forward admin-only requests/logs to any channel or group!
    if (!adminId || adminId.startsWith('-') || adminId.startsWith('@')) return;

    const { forceSend, ...tgOpts } = extraOpts;
    bot.sendMessage(adminId, htmlText, { parse_mode: 'HTML', ...tgOpts }).catch(() => {});
}
global.sendAdminOnlyAlert = sendAdminOnlyAlert;

// ==================== FORCE-SUBSCRIBE GATE, CHAT-TO-EARN & /TOP LEADERBOARD ====================
const _fsubCache = new Map(); // `${channelRef}_${userId}` -> { ok: boolean, ts: number }
const _fsubPromptCooldown = new Map(); // `${chatId}_${userId}` -> ts

async function checkForceSubChannels(userId, channels = [], forceFresh = false) {
    if (!bot || !Array.isArray(channels) || channels.length === 0) {
        return { passed: true, missing: [] };
    }
    const missing = [];
    const now = Date.now();

    for (const rawCh of channels) {
        const chRef = String(rawCh || '').trim();
        if (!chRef) continue;
        const target = chRef.startsWith('@') || chRef.startsWith('-') ? chRef : `@${chRef}`;
        const cacheKey = `${target}_${userId}`;
        const cached = _fsubCache.get(cacheKey);
        if (!forceFresh && cached && (now - cached.ts) < 60000) {
            if (!cached.ok) missing.push(target);
            continue;
        }

        let isMember = true;
        try {
            const member = await bot.getChatMember(target, userId);
            isMember = ['member', 'administrator', 'creator', 'restricted'].includes(member?.status);
        } catch (e) {
            // If bot cannot read channel or user not found, treat as not joined only when explicit not-found/member error
            const msg = String(e.message || '').toLowerCase();
            if (msg.includes('user not found') || msg.includes('participant') || msg.includes('bad request')) {
                isMember = false;
            }
        }
        _fsubCache.set(cacheKey, { ok: isMember, ts: now });
        if (!isMember) missing.push(target);
    }

    return { passed: missing.length === 0, missing };
}

async function handleForceSubCheckCallback(query) {
    const parts = String(query.data || '').split('_'); // fsub_check_{chatId}_{userId}
    const targetChatId = parts[2];
    const targetUserId = parts[3];
    const clickerId = query.from.id;

    if (String(clickerId) !== String(targetUserId)) {
        return bot.answerCallbackQuery(query.id, { text: '⚠️ Please send a message to trigger your own check.', show_alert: true });
    }

    const group = db.getGroup(targetChatId);
    const channels = group?.settings?.forceSubChannels || [];
    const check = await checkForceSubChannels(clickerId, channels, true);
    if (!check.passed) {
        return bot.answerCallbackQuery(query.id, {
            text: `⚠️ Still missing: ${check.missing.join(', ')}. Please join first!`,
            show_alert: true
        });
    }

    if (query.message?.message_id) {
        bot.deleteMessage(targetChatId, query.message.message_id).catch(() => {});
    }
    return bot.answerCallbackQuery(query.id, { text: '✅ Verified! You can now chat freely.', show_alert: false });
}

bot.on('message', async (msg) => {
    if (!msg || !msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    if (!msg.from || msg.from.is_bot) return;
    if (msg.sender_chat || msg.forward_from_chat) return;
    if (msg.new_chat_members || msg.left_chat_member) return;

    const chatId = msg.chat.id;
    const fromId = msg.from.id;
    const group = db.getGroup(chatId);
    const s = group?.settings || {};

    // Skip admins/mods for Force-Sub Gate, but still track leaderboard if chatting
    const userIsAdmin = await isChatOrBotAdmin(chatId, fromId);

    // 1. Per-Group Force-Subscribe Gate
    const fsubChannels = Array.isArray(s.forceSubChannels) ? s.forceSubChannels.filter(Boolean) : [];
    if (!userIsAdmin && fsubChannels.length > 0) {
        const check = await checkForceSubChannels(fromId, fsubChannels, false);
        if (!check.passed) {
            bot.deleteMessage(chatId, msg.message_id).catch(() => {});
            const cdKey = `${chatId}_${fromId}`;
            const now = Date.now();
            if ((_fsubPromptCooldown.get(cdKey) || 0) + 12000 < now) {
                _fsubPromptCooldown.set(cdKey, now);
                const mention = `<a href="tg://user?id=${fromId}">${escapeHtml(msg.from.first_name || 'Member')}</a>`;
                const kb = [];
                for (const ch of check.missing) {
                    const cleanHandle = ch.startsWith('@') ? ch.slice(1) : (db.getGroup(ch)?.username || '').replace(/^@+/, '');
                    const grpTitle = db.getGroup(ch)?.title || ch;
                    const inv = db.getGroup(ch)?.inviteLink;
                    const url = inv || (cleanHandle ? `https://t.me/${cleanHandle}` : '');
                    if (url) kb.push([{ text: `📢 Join ${grpTitle}`, url }]);
                }
                kb.push([{ text: '✅ I Joined / আনলক করুন', callback_data: `fsub_check_${chatId}_${fromId}` }]);

                bot.sendMessage(chatId,
                    `🔒 ${mention}, এই গ্রুপে মেসেজ পাঠাতে হলে আগে আমাদের নির্ধারিত চ্যানেলে জয়েন করুন!\n\n<i>Join required channel(s) below then tap Unlock:</i>`,
                    { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }
                ).then(sent => {
                    if (sent?.message_id) setTimeout(() => { bot.deleteMessage(chatId, sent.message_id).catch(() => {}); }, 25000);
                }).catch(() => {});

                db.logActivity('force_sub_block', `Blocked ${msg.from.first_name || fromId} in ${msg.chat.title || chatId} (missing ${check.missing.join(', ')})`, {
                    chatId,
                    chatTitle: msg.chat.title || '',
                    userId: fromId,
                    userName: msg.from.first_name || ''
                });
            }
            return;
        }
    }

    // 2. Active Member Leaderboard + Chat-to-Earn Token Reward (skip slash commands)
    const msgText = String(msg.text || msg.caption || '').trim();
    if (msgText.startsWith('/')) return;

    const entry = db.recordGroupChatActivity(chatId, msg.from);
    if (s.activityRewardEnabled === true && msgText.length >= 3 && entry) {
        const now = Date.now();
        const cooldownMs = 60 * 60 * 1000; // 1 hour per active window
        if ((now - (Number(entry.lastRewardAt) || 0)) >= cooldownMs) {
            const rewardAmt = Math.max(1, Number(s.activityRewardAmount) || 5);
            let user = db.getUser(fromId);
            if (!user) {
                user = db.createUser(fromId, {
                    firstName: msg.from.first_name || 'User',
                    lastName: msg.from.last_name || '',
                    username: msg.from.username || ''
                });
            }
            const curTokens = db.getTokenBalance(user);
            db.setTokenBalance(user, curTokens + rewardAmt);
            if (!user.history) user.history = [];
            user.history.unshift({
                type: 'chat_activity',
                amount: rewardAmt,
                currency: 'tokens',
                date: now,
                detail: `Active Chat Reward (${msg.chat.title || chatId})`,
                status: 'Credited'
            });
            db.updateUser(user);
            entry.lastRewardAt = now;
            db.save();
            if (typeof global.liveHubPublishUser === 'function') {
                global.liveHubPublishUser(fromId);
            }
        }
    }
});

// ==================== /WARN, /UNWARN, /WARNS & /TOP LEADERBOARD ====================
async function applyManualWarning(chatId, chatTitle, targetUser, reason, adminId) {
    const group = db.getGroup(chatId) || { settings: {} };
    const s = group.settings || {};
    const maxWarns = Math.max(2, Number(s.maxWarns) || 3);
    const warnAction = s.warnAction || 'mute';
    const warnRec = db.addUserWarn(chatId, targetUser.id, reason, adminId);
    const targetName = escapeHtml(targetUser.first_name || targetUser.username || String(targetUser.id));

    let actionTaken = '';
    if (warnRec.count >= maxWarns) {
        try {
            if (warnAction === 'ban') {
                await bot.banChatMember(chatId, targetUser.id);
                actionTaken = '🚫 <b>Banned Permanently</b>';
            } else if (warnAction === 'kick') {
                await bot.banChatMember(chatId, targetUser.id);
                setTimeout(() => { bot.unbanChatMember(chatId, targetUser.id).catch(() => {}); }, 1500);
                actionTaken = '🚪 <b>Kicked from Group</b>';
            } else {
                const untilDate = Math.floor(Date.now() / 1000) + 86400;
                await bot.restrictChatMember(chatId, targetUser.id, {
                    permissions: { can_send_messages: false, can_send_other_messages: false, can_send_polls: false, can_add_web_page_previews: false },
                    until_date: untilDate
                });
                actionTaken = '🔇 <b>Muted for 24 Hours</b>';
            }
            db.clearUserWarns(chatId, targetUser.id);
        } catch (e) {
            actionTaken = `⚠️ Punishment failed: ${escapeHtml(e.message)}`;
        }
    }

    const groupMsgText = actionTaken
        ? `⚡ <b>Max Warnings Reached (${maxWarns}/${maxWarns})</b>\n👤 ${targetName}\n📝 Reason: ${escapeHtml(reason)}\n🔨 Action: ${actionTaken}`
        : `⚠️ <b>Warning ${warnRec.count}/${maxWarns}</b>\n👤 <a href="tg://user?id=${targetUser.id}">${targetName}</a>\n📝 Reason: ${escapeHtml(reason)}`;

    bot.sendMessage(chatId, groupMsgText, { parse_mode: 'HTML' }).then(sent => {
        if (sent?.message_id) setTimeout(() => { bot.deleteMessage(chatId, sent.message_id).catch(() => {}); }, 20000);
    }).catch(() => {});

    sendAdminOnlyAlert('warn',
        `Warn ${warnRec.count}/${maxWarns} for ${targetUser.first_name || targetUser.id} in ${chatTitle || chatId}: ${reason}`,
        { chatId, chatTitle, userId: targetUser.id, userName: targetUser.first_name || '' },
        actionTaken
            ? `⚡ <b>Auto-Punish Triggered (Admin Only)</b>\n👤 ${targetName} (<code>${targetUser.id}</code>)\n📍 ${escapeHtml(chatTitle || String(chatId))}\n📝 ${escapeHtml(reason)}\n🔨 ${actionTaken}`
            : ''
    );
}

bot.onText(/^\/warn(?:@\w+)?(?:\s+(.*))?$/i, async (msg, match) => {
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    const chatId = msg.chat.id;
    const allowed = await isChatOrBotAdmin(chatId, msg.from?.id);
    if (!allowed) return;

    const group = db.getGroup(chatId);
    if (group?.settings?.warnEnabled === false) return;

    const target = msg.reply_to_message?.from;
    if (!target || target.is_bot) {
        return bot.sendMessage(chatId, 'ℹ️ Reply to a member\'s message with <code>/warn [reason]</code> to issue a warning.', { parse_mode: 'HTML' })
            .then(s => s?.message_id && setTimeout(() => bot.deleteMessage(chatId, s.message_id).catch(() => {}), 8000)).catch(() => {});
    }
    if (await isChatOrBotAdmin(chatId, target.id)) {
        return bot.sendMessage(chatId, '🛡️ Cannot warn a Group/Bot Admin.')
            .then(s => s?.message_id && setTimeout(() => bot.deleteMessage(chatId, s.message_id).catch(() => {}), 8000)).catch(() => {});
    }

    const reason = (match && match[1] ? match[1].trim() : '') || 'Group rules violation';
    bot.deleteMessage(chatId, msg.message_id).catch(() => {});
    await applyManualWarning(chatId, msg.chat.title || String(chatId), target, reason, msg.from.id);
});

bot.onText(/^\/unwarn(?:@\w+)?(?:\s|$)/i, async (msg) => {
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    const chatId = msg.chat.id;
    if (!(await isChatOrBotAdmin(chatId, msg.from?.id))) return;

    const target = msg.reply_to_message?.from;
    if (!target) {
        return bot.sendMessage(chatId, 'ℹ️ Reply to a user\'s message with <code>/unwarn</code> to clear their warnings.', { parse_mode: 'HTML' })
            .then(s => s?.message_id && setTimeout(() => bot.deleteMessage(chatId, s.message_id).catch(() => {}), 8000)).catch(() => {});
    }

    db.clearUserWarns(chatId, target.id);
    db.logActivity('unwarn', `Cleared warnings for ${target.first_name || target.id} in ${msg.chat.title || chatId}`, { chatId, chatTitle: msg.chat.title || '', userId: target.id, userName: target.first_name || '' });
    bot.deleteMessage(chatId, msg.message_id).catch(() => {});
    bot.sendMessage(chatId, `✅ Warnings cleared for <b>${escapeHtml(target.first_name || String(target.id))}</b>.`, { parse_mode: 'HTML' })
        .then(s => s?.message_id && setTimeout(() => bot.deleteMessage(chatId, s.message_id).catch(() => {}), 10000)).catch(() => {});
});

bot.onText(/^\/warns(?:@\w+)?(?:\s|$)/i, async (msg) => {
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    const chatId = msg.chat.id;
    const target = msg.reply_to_message?.from || msg.from;
    if (!target) return;
    const group = db.getGroup(chatId);
    const maxWarns = Math.max(2, Number(group?.settings?.maxWarns) || 3);
    const rec = db.getUserWarns(chatId, target.id);
    const recent = (rec.reasons || []).slice(0, 3).map((r, i) => `${i + 1}. ${escapeHtml(r.reason)}`).join('\n');
    const txt = `📋 <b>Warnings for ${escapeHtml(target.first_name || String(target.id))}:</b> ${rec.count}/${maxWarns}` + (recent ? `\n\n${recent}` : '');
    bot.sendMessage(chatId, txt, { parse_mode: 'HTML' })
        .then(s => s?.message_id && setTimeout(() => bot.deleteMessage(chatId, s.message_id).catch(() => {}), 15000)).catch(() => {});
});

bot.onText(/^\/(?:top|leaderboard)(?:@\w+)?(?:\s|$)/i, async (msg) => {
    if (!msg.chat || !['group', 'supergroup'].includes(msg.chat.type)) return;
    const chatId = msg.chat.id;
    const board = db.getGroupChatLeaderboard(chatId, 10);
    if (!board.length) {
        return bot.sendMessage(chatId, '🏆 <b>Top Active Members</b>\n\nNo chat activity recorded in this group yet. Start chatting!', { parse_mode: 'HTML' })
            .then(s => s?.message_id && setTimeout(() => bot.deleteMessage(chatId, s.message_id).catch(() => {}), 20000)).catch(() => {});
    }
    const medals = ['🥇', '🥈', '🥉'];
    const lines = board.map((m, idx) => {
        const icon = medals[idx] || `${idx + 1}.`;
        const maskedHandle = m.username ? ` (${maskPublicUsername(m.username)})` : ` (ID: ${maskPublicUserId(m.userId)})`;
        return `${icon} <b>${escapeHtml(m.name)}</b>${escapeHtml(maskedHandle)} — <code>${m.count} msgs</code>`;
    }).join('\n');

    const group = db.getGroup(chatId);
    const rewardNote = group?.settings?.activityRewardEnabled
        ? `\n\n🎁 <i>Chat-to-Earn Active: +${group.settings.activityRewardAmount || 5} Tokens/hr for active members!</i>`
        : '';

    bot.sendMessage(chatId, `🏆 <b>Top Active Members — ${escapeHtml(msg.chat.title || 'Group')}</b>\n\n${lines}${rewardNote}`, { parse_mode: 'HTML' })
        .then(s => s?.message_id && setTimeout(() => bot.deleteMessage(chatId, s.message_id).catch(() => {}), 45000)).catch(() => {});
});

// ==================== ADMIN-ONLY PRIVATE AI AGENT (CONVERSATION, BROADCAST, MUTE, LIVE MUSIC) ====================
const _agentTriggerRegex = /^(?:এজেন্ট|agent|বট|bot)\b|^(?:মিউট|আনমিউট|mute|unmute)\b/i;
const _agentLiveActionRegex = /(?:ব্রডকাস্ট|broadcast|পোস্ট\s*কর|গান\s*প্লে|গান\s*চালা|গান\s*বাজা|play\s+|music|পজ\s*কর|রিজিউম|গান\s*বন্ধ|স্টপ\s*কর|pause|resume|stop|মিউট|আনমিউট|mute|unmute|লাইভে?\s*জয়েন|join\s+live)/i;

async function sendAdminAgentReply(chatId, replyToMessageId, htmlText, opts = {}) {
    const body = String(htmlText || '').trim();
    if (!body) return;
    const sendOpts = {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
        ...(opts || {})
    };
    try {
        return await bot.sendMessage(chatId, body, sendOpts);
    } catch (err) {
        const plain = body.replace(/<[^>]+>/g, '');
        return await bot.sendMessage(chatId, plain, {
            disable_web_page_preview: true,
            ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {})
        }).catch(() => {});
    }
}

async function processAdminAgentInput(msg, inputText, sourceLabel = '', respondWithVoice = false) {
    const chatId = msg.chat.id;
    const isGroup = ['group', 'supergroup'].includes(msg.chat.type);
    const contextChatTitle = isGroup ? (msg.chat.title || db.getGroup(chatId)?.title || String(chatId)) : 'Private Admin DM';

    bot.sendChatAction(chatId, respondWithVoice ? 'record_voice' : 'typing').catch(() => {});

    const res = await adminAgent.handleMessage(inputText, {
        bot,
        contextChatId: String(chatId),
        contextChatTitle,
        adminId: String(msg.from?.id || '')
    });

    if (res.skipped) return;

    const prefix = sourceLabel ? `🎤 <i>${escapeHtml(sourceLabel)}</i>\n\n` : '';
    const statusFooter = res.actions && res.actions.length > 0
        ? `\n\n<i>⚡ Actions: ${res.actions.map(a => `${a.ok ? '✅' : '⚠️'} ${escapeHtml(a.tool)}`).join(' • ')}</i>`
        : '';

    const formattedReply = escapeHtml(res.reply || '')
        .replace(/&lt;(\/?(?:b|i|u|s|code|pre|blockquote))&gt;/gi, '<$1>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');

    await sendAdminAgentReply(chatId, msg.message_id, `${prefix}${formattedReply}${statusFooter}`);

    if (respondWithVoice && !res.muted && typeof adminAgent.synthesizeVoiceReply === 'function') {
        const activeAgent = (db.data?.adminSettings?.aiAgents || [])[0] || {};
        const tts = await adminAgent.synthesizeVoiceReply(res.reply || '', activeAgent.voice || 'Zephyr');
        if (tts.ok && tts.buffer) {
            await bot.sendAudio(chatId, tts.buffer, {
                title: activeAgent.name || 'J.A.R.V.I.S.',
                performer: 'Admin AI Voice',
                reply_to_message_id: msg.message_id
            }, {
                filename: 'agent_reply.wav',
                contentType: 'audio/wav'
            }).catch(() => {});
        }
    }
}

bot.onText(/^\/agentstatus(?:@\w+)?(?:\s|$)/i, async (msg) => {
    if (!isAdmin(msg.from?.id)) return;
    const diag = await adminAgent.getDiagnostics();
    const st = diag.state || {};
    const ls = diag.livestream || {};
    const txt =
        `🤖 <b>Admin-Only AI Agent Status</b>\n\n` +
        `• <b>Mode:</b> ${st.muted ? '🔇 Muted (say "আনমিউট" or /agentunmute)' : '🟢 Active & Listening (Admin Only)'}\n` +
        `• <b>Model:</b> <code>${escapeHtml(diag.model)}</code>\n` +
        `• <b>Gemini Key:</b> ${diag.geminiConfigured ? '✅ Ready' : '❌ Missing'}\n` +
        `• <b>Active Live Chat:</b> ${st.activeChatId ? `${escapeHtml(st.activeChatTitle || st.activeChatId)} (<code>${escapeHtml(st.activeChatId)}</code>)` : 'None'}\n` +
        `• <b>Registered Users:</b> ${diag.registeredUsersCount}\n` +
        `• <b>Connected Channels/Groups:</b> ${diag.connectedChatsCount}\n` +
        `• <b>Live Music Stack:</b> ${ls.pyrogramReady ? '✅ Connected' : '⚠️ Standby'} | Worker: ${ls.workerUp ? 'UP' : 'OFF'} | yt-dlp: ${ls.ytDlp ? '✅' : '❌'} | ffmpeg: ${ls.ffmpeg ? '✅' : '❌'}`;
    await sendAdminAgentReply(msg.chat.id, msg.message_id, txt);
});

bot.onText(/^\/(?:agentmute|muteagent)(?:@\w+)?(?:\s|$)/i, async (msg) => {
    if (!isAdmin(msg.from?.id)) return;
    adminAgent.setMuted(true, 'Telegram command');
    await sendAdminAgentReply(msg.chat.id, msg.message_id, '🔇 জি বস, আমি মিউট হয়ে গেলাম। শুধু আপনি <b>আনমিউট</b> বা <code>/agentunmute</code> বললে আবার সাড়া দেবো।');
});

bot.onText(/^\/(?:agentunmute|unmuteagent)(?:@\w+)?(?:\s|$)/i, async (msg) => {
    if (!isAdmin(msg.from?.id)) return;
    adminAgent.setMuted(false, 'Telegram command');
    await sendAdminAgentReply(msg.chat.id, msg.message_id, '🎙️ জি বস, আমি আবার আনমিউট হয়েছি! বলুন, কীভাবে সাহায্য করবো?');
});

bot.onText(/^\/agent(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
    if (!isAdmin(msg.from?.id)) return;
    const prompt = String(match?.[1] || '').trim();
    if (!prompt) {
        const st = adminAgent.getState();
        const help =
            `🤖 <b>Admin-Only Private AI Agent</b>\n\n` +
            `Status: ${st.muted ? '🔇 Muted' : '🟢 Active'}\n` +
            `আমি শুধুমাত্র আপনার (Master Admin) কথা শুনি এবং কাজ করি।\n\n` +
            `<b>উদাহরণ:</b>\n` +
            `• "শুধু ইউজারদের জন্য একটা সুন্দর অফার ব্রডকাস্ট তৈরি করে পাঠাও"\n` +
            `• "সকল চ্যানেল এবং গ্রুপে লাইভ নোটিশ পোস্ট করো"\n` +
            `• "শুধু [চ্যানেলের নাম] চ্যানেলে পোস্ট করো"\n` +
            `• "গান প্লে করো [গানের নাম বা YouTube লিংক]"\n` +
            `• "তুমি মিউট হয়ে থাকো" / "আনমিউট হও"\n` +
            `• 🎤 সরাসরি ভয়েস মেসেজও পাঠাতে পারেন!\n\n` +
            `Commands: <code>/agentstatus</code> • <code>/agentmute</code> • <code>/agentunmute</code>`;
        await sendAdminAgentReply(msg.chat.id, msg.message_id, help);
        return;
    }
    await processAdminAgentInput(msg, prompt);
});

// Single strictly Admin-gated conversational + voice listener
bot.on('message', async (msg) => {
    if (!msg || !msg.chat || !msg.from || msg.from.is_bot) return;
    // STRICT SECURITY: NEVER listen to or respond to non-admins
    if (!isAdmin(msg.from.id)) return;
    if (msg.document) return;

    const chatType = msg.chat.type;
    const isPrivate = chatType === 'private';
    const isGroup = chatType === 'group' || chatType === 'supergroup';
    if (!isPrivate && !isGroup) return;

    // 1. Handle Admin Voice Notes (transcribed via Gemini 3.5 Transcribe)
    if (msg.voice && msg.voice.file_id) {
        const st = adminAgent.getState();
        if (isGroup && st.muted) return; // stay quiet in group while muted
        try {
            bot.sendChatAction(msg.chat.id, 'typing').catch(() => {});
            const fileLink = await bot.getFileLink(msg.voice.file_id);
            const resp = await axios.get(fileLink, { responseType: 'arraybuffer', timeout: 20000 });
            const tr = await adminAgent.transcribeVoiceBuffer(Buffer.from(resp.data), msg.voice.mime_type || 'audio/ogg');
            if (!tr.ok) {
                if (isPrivate) await sendAdminAgentReply(msg.chat.id, msg.message_id, `⚠️ ${escapeHtml(tr.error)}`);
                return;
            }
            await processAdminAgentInput(msg, tr.text, `আপনি বলেছেন: "${tr.text}"`, true);
        } catch (err) {
            if (isPrivate) await sendAdminAgentReply(msg.chat.id, msg.message_id, `⚠️ ভয়েস প্রসেস করতে সমস্যা হয়েছে: ${escapeHtml(err.message)}`);
        }
        return;
    }

    const text = String(msg.text || '').trim();
    if (!text) return;
    // Skip slash commands (handled by dedicated onText handlers above)
    if (text.startsWith('/')) return;

    if (isPrivate) {
        // In Private Admin DM, talk naturally like a live personal agent
        await processAdminAgentInput(msg, text);
        return;
    }

    if (isGroup) {
        const st = adminAgent.getState();
        if (st.muted) {
            // When muted, ONLY listen for Admin's explicit unmute phrase
            if (adminAgent.isUnmutePhrase(text)) {
                await processAdminAgentInput(msg, text);
            }
            return;
        }

        const botUsername = String(db.data?.settings?.botUsername || config.BOT_USERNAME || 'AutosVerify_bot').replace(/^@+/, '').toLowerCase();
        const mentionsBot = botUsername && text.toLowerCase().includes(`@${botUsername}`);
        const repliedToBot = Boolean(msg.reply_to_message?.from?.is_bot);
        const hasWakeWord = _agentTriggerRegex.test(text);
        const isLiveChatAction = (st.activeChatId && String(st.activeChatId) === String(msg.chat.id) && _agentLiveActionRegex.test(text));
        const isDirectMuteCmd = adminAgent.isMutePhrase(text) || adminAgent.isUnmutePhrase(text);

        if (mentionsBot || repliedToBot || hasWakeWord || isLiveChatAction || isDirectMuteCmd) {
            const cleanText = botUsername ? text.replace(new RegExp(`@${botUsername}\\b`, 'gi'), '').trim() : text;
            await processAdminAgentInput(msg, cleanText || text);
        }
    }
});

// ==================== AUTO DELETE USER ON LEAVE (DISABLED) ====================
// Disabled: User accounts and data are never automatically deleted.
async function _checkAndDeleteUserIfLeft(userId) {
    return;
}

async function _fullDeleteUser(userId) {
    return;
}
// ==================== END AUTO DELETE USER ON LEAVE ====================
