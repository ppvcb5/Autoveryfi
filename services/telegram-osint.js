'use strict';

const crypto = require('crypto');
const { Api, TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');

const DEFAULT_API_ID = 6;
const DEFAULT_API_HASH = 'eb06d4abfb49dc3eeb1aeb98ae0f581e';

// Standard Telegram production DC IPv4 addresses for converting Pyrogram sessions to GramJS
const TELEGRAM_DC_HOSTS = {
    1: { ip: '149.154.175.53', port: 443 },
    2: { ip: '149.154.167.51', port: 443 },
    3: { ip: '149.154.175.100', port: 443 },
    4: { ip: '149.154.167.91', port: 443 },
    5: { ip: '91.108.56.130', port: 443 }
};

// Pooled GramJS clients keyed by hash(sessionString)
const clientPool = new Map();
const sessionLocks = new Map();
const pendingLogins = new Map();

function hashKey(str) {
    return crypto.createHash('sha256').update(String(str || '')).digest('hex').slice(0, 24);
}

function encodeGramJsStringSession(dcId, ipAddress, port, authKeyBuf) {
    const dcBuffer = Buffer.from([dcId]);
    const addressBuffer = Buffer.from(ipAddress, 'utf8');
    const addressLengthBuffer = Buffer.alloc(2);
    addressLengthBuffer.writeInt16BE(addressBuffer.length, 0);
    const portBuffer = Buffer.alloc(2);
    portBuffer.writeInt16BE(port, 0);
    const combined = Buffer.concat([
        dcBuffer,
        addressLengthBuffer,
        addressBuffer,
        portBuffer,
        authKeyBuf
    ]);
    return '1' + combined.toString('base64');
}

/**
 * Accepts GramJS/Telethon StringSession ('1...') OR Pyrogram v2 session string ('B...').
 * Returns { sessionString, extractedApiId }.
 */
function normalizeSessionString(rawSession) {
    const s = String(rawSession || '').trim();
    if (!s) throw new Error('Telegram session string is empty.');

    // Try GramJS / Telethon v1 StringSession directly
    if (s.startsWith('1')) {
        try {
            new StringSession(s);
            return { sessionString: s, extractedApiId: null };
        } catch (err) {
            throw new Error('Invalid Telegram StringSession format.');
        }
    }

    // Try Pyrogram v2 session string (271 bytes base64url: >BI?256sQ?)
    try {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice(0, (4 - (s.length % 4)) % 4);
        const buf = Buffer.from(b64, 'base64');
        if (buf.length === 271) {
            const dcId = buf.readUInt8(0);
            const apiId = buf.readUInt32BE(1);
            const authKey = buf.subarray(6, 262);
            const dcInfo = TELEGRAM_DC_HOSTS[dcId];
            if (!dcInfo) throw new Error(`Unsupported Telegram DC ID: ${dcId}`);
            const gramJsSession = encodeGramJsStringSession(dcId, dcInfo.ip, dcInfo.port, authKey);
            return { sessionString: gramJsSession, extractedApiId: apiId > 0 ? apiId : null };
        }
        // Pyrogram v1 legacy fallback (267 bytes: >B?256sQ?)
        if (buf.length === 267) {
            const dcId = buf.readUInt8(0);
            const authKey = buf.subarray(2, 258);
            const dcInfo = TELEGRAM_DC_HOSTS[dcId];
            if (!dcInfo) throw new Error(`Unsupported Telegram DC ID: ${dcId}`);
            const gramJsSession = encodeGramJsStringSession(dcId, dcInfo.ip, dcInfo.port, authKey);
            return { sessionString: gramJsSession, extractedApiId: null };
        }
    } catch (e) {
        if (e.message.startsWith('Unsupported Telegram DC')) throw e;
    }

    throw new Error('Unrecognized session string format. Provide a valid GramJS or Pyrogram StringSession.');
}

function resolveApiCredentials(apiId, apiHash, extractedApiId) {
    let finalApiId = parseInt(String(apiId || extractedApiId || '').trim(), 10);
    let finalApiHash = String(apiHash || '').trim();

    if (isNaN(finalApiId) || finalApiId <= 0) {
        finalApiId = DEFAULT_API_ID;
    }
    if (!finalApiHash || !/^[a-fA-F0-9]{32}$/.test(finalApiHash)) {
        // Keep DEFAULT_API_HASH unless user provided valid 32-hex hash
        if (finalApiId === DEFAULT_API_ID || !finalApiHash) {
            finalApiId = DEFAULT_API_ID;
            finalApiHash = DEFAULT_API_HASH;
        }
    }
    return { apiId: finalApiId, apiHash: finalApiHash };
}

function validatePhoneNumber(rawPhone) {
    let phone = String(rawPhone || '').trim();
    phone = phone.replace(/[^\d+]/g, '');
    if (phone.startsWith('00')) {
        phone = '+' + phone.slice(2);
    }
    if (!phone.startsWith('+')) {
        phone = '+' + phone;
    }
    if (!/^\+\d{10,15}$/.test(phone)) {
        throw new Error(`Invalid phone number format: ${phone}. Include country code (e.g., +14155552671 or +8801712345678).`);
    }
    return phone;
}

function validateUsername(rawUsername) {
    let username = String(rawUsername || '').trim();
    username = username.replace(/^https?:\/\/(t\.me|telegram\.me|telegram\.dog)\//i, '');
    username = username.replace(/^(t\.me|telegram\.me|telegram\.dog)\//i, '');
    username = username.split(/[/?#]/)[0].trim().replace(/^@+/, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9_]{3,30}[A-Za-z0-9]$|^[A-Za-z0-9_]{5,32}$/.test(username)) {
        throw new Error(`Invalid Telegram username format: ${username || '(empty)'}`);
    }
    return username;
}

function detectTargetType(rawQuery, requestedMode = 'auto') {
    const q = String(rawQuery || '').trim();
    if (!q) {
        throw new Error('Please enter a Telegram @username, t.me link, or phone number.');
    }

    const mode = String(requestedMode || 'auto').toLowerCase();
    if (mode === 'phone') {
        return { type: 'phone', value: validatePhoneNumber(q) };
    }
    if (mode === 'username') {
        return { type: 'username', value: validateUsername(q) };
    }

    // Auto-detect
    if (q.startsWith('@') || /(?:t\.me|telegram\.me|telegram\.dog)\//i.test(q)) {
        return { type: 'username', value: validateUsername(q) };
    }
    if (/^\+?\s*\d[\d\s().-]{8,20}$/.test(q)) {
        return { type: 'phone', value: validatePhoneNumber(q) };
    }
    return { type: 'username', value: validateUsername(q) };
}

function formatUtcTimestamp(epochSeconds) {
    const d = new Date(Number(epochSeconds) * 1000);
    if (isNaN(d.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

function getEnhancedUserStatus(status) {
    const result = {
        display_text: 'Status unavailable',
        exact_time: null,
        status_type: 'unavailable',
        privacy_restricted: false
    };

    if (!status) return result;
    const cls = status.className || (status.constructor && status.constructor.name) || '';

    if (cls === 'UserStatusOnline') {
        return {
            display_text: 'Currently online',
            exact_time: null,
            status_type: 'online',
            privacy_restricted: false
        };
    }
    if (cls === 'UserStatusOffline') {
        const exactTime = status.wasOnline ? formatUtcTimestamp(status.wasOnline) : null;
        return {
            display_text: exactTime ? `Last seen: ${exactTime}` : 'Offline',
            exact_time: exactTime,
            status_type: 'offline',
            privacy_restricted: false
        };
    }
    if (cls === 'UserStatusRecently') {
        return {
            display_text: 'Last seen recently',
            exact_time: null,
            status_type: 'recently',
            privacy_restricted: true
        };
    }
    if (cls === 'UserStatusLastWeek') {
        return {
            display_text: 'Last seen within a week',
            exact_time: null,
            status_type: 'last_week',
            privacy_restricted: true
        };
    }
    if (cls === 'UserStatusLastMonth') {
        return {
            display_text: 'Last seen within a month',
            exact_time: null,
            status_type: 'last_month',
            privacy_restricted: true
        };
    }
    return result;
}

async function withSessionLock(key, fn) {
    const prev = sessionLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
        release = resolve;
    });
    sessionLocks.set(key, next);
    try {
        await prev;
        return await fn();
    } finally {
        release();
        if (sessionLocks.get(key) === next) {
            sessionLocks.delete(key);
        }
    }
}

async function getConnectedClient({ sessionString, apiId, apiHash }) {
    const normalized = normalizeSessionString(sessionString);
    const creds = resolveApiCredentials(apiId, apiHash, normalized.extractedApiId);
    const key = hashKey(`${creds.apiId}:${creds.apiHash}:${normalized.sessionString}`);

    let entry = clientPool.get(key);
    if (entry && entry.client) {
        try {
            if (!entry.client.connected) {
                await entry.client.connect();
            }
            entry.lastUsed = Date.now();
            return { client: entry.client, poolKey: key };
        } catch (err) {
            try { await entry.client.disconnect(); } catch (_) {}
            clientPool.delete(key);
        }
    }

    const session = new StringSession(normalized.sessionString);
    const client = new TelegramClient(session, creds.apiId, creds.apiHash, {
        connectionRetries: 3,
        useWSS: false
    });
    client.setLogLevel('none');
    await client.connect();

    const authorized = await client.isUserAuthorized();
    if (!authorized) {
        try { await client.disconnect(); } catch (_) {}
        const authErr = new Error('Telegram session is not authorized or has expired.');
        authErr.needsAuth = true;
        throw authErr;
    }

    clientPool.set(key, { client, lastUsed: Date.now() });
    return { client, poolKey: key };
}

async function dropClient(poolKey) {
    const entry = clientPool.get(poolKey);
    if (entry) {
        try { await entry.client.disconnect(); } catch (_) {}
        clientPool.delete(poolKey);
    }
}

// Periodically clean up idle pooled clients after 10 minutes
setInterval(() => {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, entry] of clientPool.entries()) {
        if (entry.lastUsed < cutoff) {
            try { entry.client.disconnect(); } catch (_) {}
            clientPool.delete(k);
        }
    }
}, 5 * 60 * 1000).unref();

async function downloadUserProfilePhotos(client, userEntity, maxPhotos = 10) {
    const photosOut = [];
    try {
        const res = await client.invoke(new Api.photos.GetUserPhotos({
            userId: userEntity,
            offset: 0,
            maxId: 0,
            limit: maxPhotos
        }));
        const photoList = Array.isArray(res?.photos) ? res.photos.slice(0, maxPhotos) : [];
        for (const photo of photoList) {
            try {
                const buf = await client.downloadMedia(photo, {});
                if (Buffer.isBuffer(buf) && buf.length > 0) {
                    photosOut.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
                }
            } catch (_) {}
        }
    } catch (_) {}

    if (photosOut.length === 0 && userEntity && userEntity.photo) {
        try {
            const buf = await client.downloadProfilePhoto(userEntity, { isBig: true });
            if (Buffer.isBuffer(buf) && buf.length > 0) {
                photosOut.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
            }
        } catch (_) {}
    }
    return photosOut;
}

async function buildTelegramUserResult(client, user, searchedPhone = '') {
    let bio = '';
    let commonChatsCount = 0;
    let blocked = false;
    let phoneCallsAvailable = false;
    let phoneCallsPrivate = false;
    let voiceMessagesForbidden = false;

    try {
        const fullRes = await client.invoke(new Api.users.GetFullUser({ id: user }));
        const fullInfo = fullRes && fullRes.fullUser;
        if (fullInfo) {
            bio = fullInfo.about || '';
            commonChatsCount = Number(fullInfo.commonChatsCount || 0);
            blocked = Boolean(fullInfo.blocked);
            phoneCallsAvailable = Boolean(fullInfo.phoneCallsAvailable);
            phoneCallsPrivate = Boolean(fullInfo.phoneCallsPrivate);
            voiceMessagesForbidden = Boolean(fullInfo.voiceMessagesForbidden);
        }
    } catch (_) {}

    const statusInfo = getEnhancedUserStatus(user.status);
    const profilePhotos = await downloadUserProfilePhotos(client, user, 1);

    const rawPhone = user.phone ? (user.phone.startsWith('+') ? user.phone : `+${user.phone}`) : '';
    const finalPhone = rawPhone || searchedPhone || '';

    return {
        kind: 'user',
        id: user.id ? user.id.toString() : '',
        username: user.username || null,
        first_name: user.firstName || '',
        last_name: user.lastName || '',
        phone: finalPhone,
        premium: Boolean(user.premium),
        verified: Boolean(user.verified),
        fake: Boolean(user.fake),
        scam: Boolean(user.scam),
        bot: Boolean(user.bot),
        deleted: Boolean(user.deleted),
        restricted: Boolean(user.restricted),
        support: Boolean(user.support),
        last_seen: statusInfo.display_text,
        last_seen_exact: statusInfo.exact_time,
        status_type: statusInfo.status_type,
        privacy_restricted: statusInfo.privacy_restricted,
        bio,
        common_chats_count: commonChatsCount,
        blocked,
        phone_calls_available: phoneCallsAvailable,
        phone_calls_private: phoneCallsPrivate,
        voice_messages_forbidden: voiceMessagesForbidden,
        profile_photos: profilePhotos,
        photo_count: profilePhotos.length
    };
}

async function buildChannelOrChatResult(client, entity) {
    let bio = '';
    let participantsCount = Number(entity.participantsCount || 0);
    try {
        if (entity.className === 'Channel') {
            const fullRes = await client.invoke(new Api.channels.GetFullChannel({ channel: entity }));
            const fullChat = fullRes && fullRes.fullChat;
            if (fullChat) {
                bio = fullChat.about || '';
                if (fullChat.participantsCount !== undefined && fullChat.participantsCount !== null) {
                    participantsCount = Number(fullChat.participantsCount);
                }
            }
        } else if (entity.className === 'Chat') {
            const fullRes = await client.invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
            const fullChat = fullRes && fullRes.fullChat;
            if (fullChat) {
                bio = fullChat.about || '';
            }
        }
    } catch (_) {}

    const photos = [];
    if (entity.photo) {
        try {
            const buf = await client.downloadProfilePhoto(entity, { isBig: true });
            if (Buffer.isBuffer(buf) && buf.length > 0) {
                photos.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
            }
        } catch (_) {}
    }

    const isBroadcast = Boolean(entity.broadcast);
    const isMegagroup = Boolean(entity.megagroup);

    return {
        kind: isBroadcast ? 'channel' : (isMegagroup ? 'supergroup' : 'group'),
        id: entity.id ? entity.id.toString() : '',
        username: entity.username || null,
        first_name: entity.title || '',
        last_name: '',
        title: entity.title || '',
        phone: '',
        premium: false,
        verified: Boolean(entity.verified),
        fake: Boolean(entity.fake),
        scam: Boolean(entity.scam),
        bot: false,
        deleted: false,
        restricted: Boolean(entity.restricted),
        participants_count: participantsCount,
        last_seen: isBroadcast ? 'Public Channel' : 'Public Group',
        last_seen_exact: null,
        status_type: 'channel',
        privacy_restricted: false,
        bio,
        common_chats_count: null,
        blocked: null,
        profile_photos: photos,
        photo_count: photos.length
    };
}

function classifyMtprotoError(err) {
    const msg = String(err?.errorMessage || err?.message || err || 'Telegram request failed');
    const upper = msg.toUpperCase();
    if (
        upper.includes('AUTH_KEY_UNREGISTERED') ||
        upper.includes('SESSION_REVOKED') ||
        upper.includes('SESSION_EXPIRED') ||
        upper.includes('USER_DEACTIVATED') ||
        upper.includes('AUTH_KEY_DUPLICATED') ||
        err?.needsAuth
    ) {
        return {
            needsAuth: true,
            retryable: false,
            message: 'Telegram MTProto session expired or was revoked. Please reconnect a Telegram session to continue.'
        };
    }
    const floodMatch = upper.match(/FLOOD_WAIT[_\s]*(\d+)/);
    if (floodMatch || upper.includes('FLOOD')) {
        const secs = floodMatch ? Number(floodMatch[1]) : 60;
        return {
            needsAuth: false,
            retryable: true,
            floodWaitSeconds: secs,
            message: `Telegram rate limit reached. Please try again in ${secs} seconds.`
        };
    }
    return {
        needsAuth: false,
        retryable: false,
        message: msg
    };
}

async function checkPhoneNumber(client, rawPhone) {
    const phone = validatePhoneNumber(rawPhone);

    try {
        const contact = new Api.InputPhoneContact({
            clientId: BigInt(Date.now()),
            phone,
            firstName: 'temp',
            lastName: 'contact'
        });

        const importRes = await client.invoke(new Api.contacts.ImportContacts({
            contacts: [contact]
        }));

        if (importRes && Array.isArray(importRes.users) && importRes.users.length > 0) {
            const user = importRes.users[0];
            if (user && user.className === 'User' && !user.deleted) {
                const profile = await buildTelegramUserResult(client, user, phone);
                try {
                    await client.invoke(new Api.contacts.DeleteContacts({ id: [user] }));
                } catch (_) {}
                return profile;
            }
        }

        // Clean up any leftover temp contact entry
        try {
            if (importRes && Array.isArray(importRes.users) && importRes.users.length > 0) {
                await client.invoke(new Api.contacts.DeleteContacts({ id: importRes.users }));
            }
        } catch (_) {}
    } catch (err) {
        const info = classifyMtprotoError(err);
        if (info.needsAuth || info.floodWaitSeconds) throw err;
    }

    // Fallback direct entity lookup
    try {
        const entity = await client.getEntity(phone);
        if (entity && entity.className === 'User' && !entity.deleted) {
            return await buildTelegramUserResult(client, entity, phone);
        }
    } catch (err) {
        const info = classifyMtprotoError(err);
        if (info.needsAuth || info.floodWaitSeconds) throw err;
    }

    return null;
}

async function checkUsername(client, rawUsername) {
    const username = validateUsername(rawUsername);
    const variants = [username, `@${username}`];

    for (const variant of variants) {
        try {
            const entity = await client.getEntity(variant);
            if (!entity) continue;

            if (entity.className === 'User' && !entity.deleted) {
                return await buildTelegramUserResult(client, entity, '');
            }
            if (entity.className === 'Channel' || entity.className === 'Chat') {
                return await buildChannelOrChatResult(client, entity);
            }
        } catch (err) {
            const info = classifyMtprotoError(err);
            if (info.needsAuth || info.floodWaitSeconds) throw err;
            const upper = String(err?.errorMessage || err?.message || '').toUpperCase();
            if (upper.includes('USERNAME_NOT_OCCUPIED') || upper.includes('USERNAME_INVALID') || upper.includes('NO USER HAS')) {
                continue;
            }
        }
    }

    return null;
}

function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0*39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .trim();
}

async function downloadRemoteImageAsDataUri(url) {
    if (!url || !/^https?:\/\//i.test(url)) return '';
    try {
        const res = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) return url;
        const ctype = res.headers.get('content-type') || 'image/jpeg';
        if (!ctype.startsWith('image/')) return url;
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        if (!buf.length) return url;
        return `data:${ctype.split(';')[0]};base64,${buf.toString('base64')}`;
    } catch (_) {
        return url;
    }
}

async function checkViaBotApi(username, botToken) {
    const cleanUsername = String(username || '').replace(/^@+/, '').trim();
    const token = String(botToken || '').trim();
    if (!cleanUsername || !token || token === 'YOUR_TELEGRAM_BOT_TOKEN_HERE') return null;

    try {
        const chatRes = await fetch(`https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent('@' + cleanUsername)}`, {
            signal: AbortSignal.timeout(6000)
        });
        const chatJson = await chatRes.json();
        if (!chatJson || !chatJson.ok || !chatJson.result) return null;

        const chat = chatJson.result;
        const kind = chat.type === 'private' ? 'user' : (chat.type || 'channel');
        let participantsCount = 0;

        if (kind !== 'user') {
            try {
                const cntRes = await fetch(`https://api.telegram.org/bot${token}/getChatMemberCount?chat_id=${encodeURIComponent('@' + cleanUsername)}`, {
                    signal: AbortSignal.timeout(4000)
                });
                const cntJson = await cntRes.json();
                if (cntJson && cntJson.ok && typeof cntJson.result === 'number') {
                    participantsCount = cntJson.result;
                }
            } catch (_) {}
        }

        const photos = [];
        const fileId = chat.photo?.big_file_id || chat.photo?.small_file_id;
        if (fileId) {
            try {
                const fileRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`, {
                    signal: AbortSignal.timeout(4000)
                });
                const fileJson = await fileRes.json();
                const filePath = fileJson?.result?.file_path;
                if (filePath) {
                    const dataUri = await downloadRemoteImageAsDataUri(`https://api.telegram.org/file/bot${token}/${filePath}`);
                    if (dataUri) photos.push(dataUri);
                }
            } catch (_) {}
        }

        const isChannelOrGroup = kind === 'channel' || kind === 'supergroup' || kind === 'group';
        return {
            kind,
            id: chat.id ? String(chat.id) : null,
            username: chat.username || cleanUsername,
            first_name: chat.first_name || chat.title || cleanUsername,
            last_name: chat.last_name || '',
            title: chat.title || '',
            phone: null,
            premium: false,
            verified: false,
            fake: false,
            scam: false,
            bot: false,
            deleted: false,
            restricted: false,
            support: false,
            last_seen: isChannelOrGroup
                ? (participantsCount ? `${participantsCount.toLocaleString()} ${kind === 'channel' ? 'subscribers' : 'members'}` : (kind === 'channel' ? 'Public Channel' : 'Public Group'))
                : 'Hidden (Bot API)',
            last_seen_exact: null,
            status_type: isChannelOrGroup ? 'channel' : 'unavailable',
            privacy_restricted: !isChannelOrGroup,
            bio: chat.bio || chat.description || '',
            participants_count: participantsCount || null,
            common_chats_count: null,
            blocked: null,
            phone_calls_available: false,
            phone_calls_private: false,
            voice_messages_forbidden: false,
            profile_photos: photos,
            photo_count: photos.length,
            data_source: 'bot_api'
        };
    } catch (_) {
        return null;
    }
}

const webPreviewCache = new Map();

function parseCompactCount(raw) {
    if (!raw) return 0;
    const s = String(raw).trim();
    const compact = s.match(/^([\d.,]+)\s*([KMB])$/i);
    if (compact) {
        const num = parseFloat(compact[1].replace(/,/g, ''));
        if (isNaN(num)) return 0;
        const unit = compact[2].toUpperCase();
        if (unit === 'K') return Math.round(num * 1000);
        if (unit === 'M') return Math.round(num * 1000000);
        if (unit === 'B') return Math.round(num * 1000000000);
    }
    const digitsOnly = s.replace(/[^\d]/g, '');
    return digitsOnly ? parseInt(digitsOnly, 10) : 0;
}

async function fetchRealTelegramPublicData(username) {
    const cleanUsername = String(username || '').replace(/^@+/, '').trim();
    if (!cleanUsername) return null;

    const cacheKey = cleanUsername.toLowerCase();
    const cached = webPreviewCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
    }

    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9'
    };

    try {
        const res = await fetch(`https://t.me/${encodeURIComponent(cleanUsername)}`, {
            headers,
            signal: AbortSignal.timeout(8000)
        });

        if (res.ok) {
            const html = await res.text();
            // t.me only renders .tgme_page_title for existing public profiles/bots/channels/groups
            const titleMatch = html.match(/<div[^>]*class="[^"]*tgme_page_title[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
            if (titleMatch) {
                const rawTitleHtml = titleMatch[1] || '';
                const isVerified = /verified-icon|tgme_page_verified_icon/i.test(rawTitleHtml) || html.includes('tgme_page_verified_icon');
                let name = decodeHtmlEntities(rawTitleHtml.replace(/<[^>]+>/g, ''))
                    .replace(/[✔✓]/g, '')
                    .replace(/\s+/g, ' ')
                    .trim();
                if (!name) name = cleanUsername;

                let bio = '';
                const descMatch = html.match(/<div[^>]*class="[^"]*tgme_page_description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
                if (descMatch) {
                    const candidate = decodeHtmlEntities(descMatch[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
                    if (candidate && !/^If you have Telegram,\s*you can contact/i.test(candidate)) {
                        bio = candidate;
                    }
                }

                let extraText = '';
                const extraMatch = html.match(/<div[^>]*class="[^"]*tgme_page_extra[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
                if (extraMatch) {
                    extraText = decodeHtmlEntities(extraMatch[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
                }

                let participantsCount = 0;
                const subMatch = extraText.match(/([\d\s\u00a0.,]+[KMB]?)\s*(?:subscribers?|members?)/i);
                if (subMatch) {
                    participantsCount = parseCompactCount(subMatch[1]);
                }

                const isBot = /monthly users/i.test(extraText) ||
                    (cleanUsername.toLowerCase().endsWith('bot') && /^@?[a-zA-Z0-9_]+$/i.test(extraText));
                const isChannel = /subscribers?/i.test(extraText) || html.includes('Preview channel');
                const isGroup = !isChannel && (/members?/i.test(extraText) || /group/i.test(extraText));
                const kind = isChannel ? 'channel' : (isGroup ? 'supergroup' : 'user');
                const isChannelOrGroup = kind === 'channel' || kind === 'supergroup';

                let photoUrl = '';
                const imgMatch = html.match(/<img[^>]*class="[^"]*tgme_page_photo_image[^"]*"[^>]*src=["']([^"']*)["']/i) ||
                                 html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']*)["']/i);
                if (imgMatch && imgMatch[1] && !imgMatch[1].includes('telegram.org/img/t_logo')) {
                    photoUrl = await downloadRemoteImageAsDataUri(imgMatch[1].trim());
                }

                const profile = {
                    kind,
                    id: null,
                    username: cleanUsername,
                    first_name: name,
                    last_name: '',
                    title: isChannelOrGroup ? name : '',
                    phone: null,
                    premium: false,
                    verified: isVerified,
                    fake: false,
                    scam: false,
                    bot: isBot,
                    deleted: false,
                    restricted: false,
                    support: false,
                    last_seen: isChannel
                        ? (participantsCount ? `${participantsCount.toLocaleString()} subscribers` : 'Public Channel')
                        : (isGroup
                            ? (participantsCount ? `${participantsCount.toLocaleString()} members` : 'Public Group')
                            : (isBot ? 'Telegram Bot' : 'Hidden (Public Web Preview)')),
                    last_seen_exact: null,
                    status_type: isChannelOrGroup ? 'channel' : 'unavailable',
                    privacy_restricted: !isChannelOrGroup,
                    bio,
                    participants_count: isChannelOrGroup ? participantsCount : null,
                    common_chats_count: null,
                    blocked: null,
                    phone_calls_available: false,
                    phone_calls_private: false,
                    voice_messages_forbidden: false,
                    profile_photos: photoUrl ? [photoUrl] : [],
                    photo_count: photoUrl ? 1 : 0,
                    data_source: 'web_preview'
                };
                webPreviewCache.set(cacheKey, { data: profile, expiresAt: Date.now() + 60 * 1000 });
                return profile;
            }
        }

        // Secondary fallback for public channels when t.me/<username> is soft-throttled
        const sRes = await fetch(`https://t.me/s/${encodeURIComponent(cleanUsername)}`, {
            headers,
            signal: AbortSignal.timeout(8000)
        });
        if (!sRes.ok) return null;
        const sHtml = await sRes.text();
        const chanTitleMatch = sHtml.match(/<div[^>]*class="[^"]*tgme_channel_info_header_title[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
        if (!chanTitleMatch) return null;

        const name = decodeHtmlEntities(chanTitleMatch[1].replace(/<[^>]+>/g, '')).replace(/[✔✓]/g, '').replace(/\s+/g, ' ').trim() || cleanUsername;
        const isVerified = /tgme_channel_info_header_labels[\s\S]{0,200}verified-icon/i.test(sHtml);

        let bio = '';
        const chanDescMatch = sHtml.match(/<div[^>]*class="[^"]*tgme_channel_info_description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
        if (chanDescMatch) {
            bio = decodeHtmlEntities(chanDescMatch[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
        }

        let participantsCount = 0;
        const subCntMatch = sHtml.match(/<span[^>]*class="[^"]*counter_value[^"]*"[^>]*>([\s\S]*?)<\/span>\s*<span[^>]*class="[^"]*counter_type[^"]*"[^>]*>\s*(?:subscribers?|members?)\s*<\/span>/i);
        if (subCntMatch) {
            participantsCount = parseCompactCount(subCntMatch[1].replace(/<[^>]+>/g, ''));
        }

        let photoUrl = '';
        const sImgMatch = sHtml.match(/<i[^>]*class="[^"]*tgme_page_photo_image[^"]*"[^>]*>\s*<img[^>]*src=["']([^"']*)["']/i) ||
                          sHtml.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']*)["']/i);
        if (sImgMatch && sImgMatch[1] && !sImgMatch[1].includes('telegram.org/img/t_logo')) {
            photoUrl = await downloadRemoteImageAsDataUri(sImgMatch[1].trim());
        }

        const profile = {
            kind: 'channel',
            id: null,
            username: cleanUsername,
            first_name: name,
            last_name: '',
            title: name,
            phone: null,
            premium: false,
            verified: isVerified,
            fake: false,
            scam: false,
            bot: false,
            deleted: false,
            restricted: false,
            support: false,
            last_seen: participantsCount ? `${participantsCount.toLocaleString()} subscribers` : 'Public Channel',
            last_seen_exact: null,
            status_type: 'channel',
            privacy_restricted: false,
            bio,
            participants_count: participantsCount || null,
            common_chats_count: null,
            blocked: null,
            phone_calls_available: false,
            phone_calls_private: false,
            voice_messages_forbidden: false,
            profile_photos: photoUrl ? [photoUrl] : [],
            photo_count: photoUrl ? 1 : 0,
            data_source: 'web_preview'
        };
        webPreviewCache.set(cacheKey, { data: profile, expiresAt: Date.now() + 60 * 1000 });
        return profile;
    } catch (_) {
        return null;
    }
}

async function checkTelegramTarget({ query, mode = 'auto', sessionString, apiId, apiHash, botToken }) {
    const target = detectTargetType(query, mode);
    let mtprotoError = null;
    let mtprotoAttempted = false;

    // 1. Primary Engine: Real Telegram MTProto Session (full ID, phone, last seen, bio, photos)
    if (String(sessionString || '').trim()) {
        mtprotoAttempted = true;
        try {
            const normalized = normalizeSessionString(sessionString);
            const creds = resolveApiCredentials(apiId, apiHash, normalized.extractedApiId);
            const lockKey = hashKey(`${creds.apiId}:${normalized.sessionString}`);

            const result = await withSessionLock(lockKey, async () => {
                let poolKey = null;
                try {
                    const conn = await getConnectedClient({
                        sessionString: normalized.sessionString,
                        apiId: creds.apiId,
                        apiHash: creds.apiHash
                    });
                    poolKey = conn.poolKey;

                    return target.type === 'phone'
                        ? await checkPhoneNumber(conn.client, target.value)
                        : await checkUsername(conn.client, target.value);
                } catch (err) {
                    const classified = classifyMtprotoError(err);
                    if (classified.needsAuth && poolKey) {
                        await dropClient(poolKey);
                    }
                    const wrapped = new Error(classified.message);
                    wrapped.needsAuth = classified.needsAuth;
                    wrapped.floodWaitSeconds = classified.floodWaitSeconds;
                    throw wrapped;
                }
            });

            return {
                success: true,
                found: Boolean(result),
                searchType: target.type,
                searchQuery: target.value,
                dataSource: 'mtproto',
                user: result || null
            };
        } catch (err) {
            mtprotoError = err;
            if (err.floodWaitSeconds) {
                throw err;
            }
        }
    }

    // 2. Phone number lookups: in preparation / Coming Soon
    if (target.type === 'phone') {
        const authErr = new Error(
            'Telegram phone number lookup is currently in preparation and coming soon. No balance was charged.'
        );
        authErr.needsAuth = true;
        authErr.comingSoon = true;
        throw authErr;
    }

    // 3. Username fallback without active MTProto: Bot API getChat (real numeric ID) + Public t.me profile
    const [botResult, webResult] = await Promise.all([
        checkViaBotApi(target.value, botToken),
        fetchRealTelegramPublicData(target.value)
    ]);

    if (botResult || webResult) {
        const merged = {
            ...(webResult || {}),
            ...(botResult || {}),
            id: (botResult && botResult.id) || null,
            first_name: (botResult && botResult.first_name) || (webResult && webResult.first_name) || target.value,
            bio: (botResult && botResult.bio) || (webResult && webResult.bio) || '',
            verified: Boolean((webResult && webResult.verified) || (botResult && botResult.verified)),
            bot: Boolean((webResult && webResult.bot) || (botResult && botResult.bot)),
            participants_count: (botResult && botResult.participants_count) || (webResult && webResult.participants_count) || null,
            profile_photos: (webResult && webResult.profile_photos && webResult.profile_photos.length)
                ? webResult.profile_photos
                : ((botResult && botResult.profile_photos) || []),
            data_source: botResult ? 'bot_api' : 'web_preview'
        };
        merged.photo_count = merged.profile_photos.length;

        return {
            success: true,
            found: true,
            searchType: target.type,
            searchQuery: target.value,
            dataSource: merged.data_source,
            user: merged
        };
    }

    // Username did not match any public preview or Bot API record and no valid MTProto session was connected
    const err = new Error(
        'This private profile lookup is currently in preparation (no balance was charged).'
    );
    err.needsAuth = true;
    err.comingSoon = true;
    throw err;
}

async function sendAuthCode({ phone, apiId, apiHash, userId }) {
    const cleanPhone = validatePhoneNumber(phone);
    const creds = resolveApiCredentials(apiId, apiHash, null);

    const session = new StringSession('');
    const client = new TelegramClient(session, creds.apiId, creds.apiHash, {
        connectionRetries: 3,
        useWSS: false
    });
    client.setLogLevel('none');
    await client.connect();

    const sendRes = await client.sendCode({
        apiId: creds.apiId,
        apiHash: creds.apiHash
    }, cleanPhone);

    const phoneCodeHash = sendRes.phoneCodeHash;
    pendingLogins.set(phoneCodeHash, {
        client,
        phone: cleanPhone,
        apiId: creds.apiId,
        apiHash: creds.apiHash,
        userId: String(userId || ''),
        expiresAt: Date.now() + 10 * 60 * 1000
    });

    // Expire stale pending clients
    setTimeout(() => {
        const entry = pendingLogins.get(phoneCodeHash);
        if (entry && entry.expiresAt <= Date.now()) {
            try { entry.client.disconnect(); } catch (_) {}
            pendingLogins.delete(phoneCodeHash);
        }
    }, 10 * 60 * 1000 + 5000).unref();

    return {
        phone: cleanPhone,
        phoneCodeHash,
        apiId: creds.apiId,
        apiHash: creds.apiHash
    };
}

async function verifyAuthCode({ phoneCodeHash, code, password }) {
    const entry = pendingLogins.get(phoneCodeHash);
    if (!entry) {
        throw new Error('Verification session expired. Please request a new code.');
    }

    const cleanCode = String(code || '').replace(/[\s-]/g, '').trim();
    if (!cleanCode) {
        throw new Error('Please enter the verification code.');
    }

    const { client, phone, apiId, apiHash } = entry;
    if (!client.connected) {
        await client.connect();
    }

    try {
        await client.invoke(new Api.auth.SignIn({
            phoneNumber: phone,
            phoneCodeHash,
            phoneCode: cleanCode
        }));
    } catch (err) {
        const msg = String(err?.errorMessage || err?.message || '');
        if (msg.includes('SESSION_PASSWORD_NEEDED')) {
            if (!password || !String(password).trim()) {
                const pwdErr = new Error('2-Step Verification Password required.');
                pwdErr.needs2fa = true;
                throw pwdErr;
            }
            const pwdInfo = await client.invoke(new Api.account.GetPassword());
            const srpCheck = await computeCheck(pwdInfo, String(password).trim());
            await client.invoke(new Api.auth.CheckPassword({ password: srpCheck }));
        } else {
            throw err;
        }
    }

    const sessionString = client.session.save();
    let label = phone;
    try {
        const me = await client.getMe();
        if (me) {
            label = me.username ? `@${me.username}` : (me.firstName || phone);
        }
    } catch (_) {}

    pendingLogins.delete(phoneCodeHash);
    const key = hashKey(`${apiId}:${apiHash}:${sessionString}`);
    clientPool.set(key, { client, lastUsed: Date.now() });

    return {
        sessionString,
        apiId,
        apiHash,
        phone,
        label
    };
}

async function validateAndConnectSession({ sessionString, apiId, apiHash }) {
    const normalized = normalizeSessionString(sessionString);
    const creds = resolveApiCredentials(apiId, apiHash, normalized.extractedApiId);
    const conn = await getConnectedClient({
        sessionString: normalized.sessionString,
        apiId: creds.apiId,
        apiHash: creds.apiHash
    });
    const me = await conn.client.getMe();
    const label = me
        ? (me.username ? `@${me.username}` : (`${me.firstName || ''} ${me.lastName || ''}`.trim() || (me.phone ? `+${me.phone}` : 'Connected Account')))
        : 'Connected Account';
    return {
        sessionString: normalized.sessionString,
        apiId: creds.apiId,
        apiHash: creds.apiHash,
        label
    };
}

module.exports = {
    DEFAULT_API_ID,
    DEFAULT_API_HASH,
    validatePhoneNumber,
    validateUsername,
    detectTargetType,
    getEnhancedUserStatus,
    normalizeSessionString,
    checkTelegramTarget,
    sendAuthCode,
    verifyAuthCode,
    validateAndConnectSession
};
