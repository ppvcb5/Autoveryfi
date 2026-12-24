const crypto = require('crypto');
const os = require('os');
const { GoogleGenAI, Modality, Type } = require('@google/genai');
const { WebSocketServer } = require('ws');
const db = require('../db');
const livestreamBridge = require('./livestream-bridge');
const liveHub = require('./live-hub');

const ALLOWED_TEXT_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
const ALLOWED_VOICES = new Set(['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir', 'Leda', 'Zephyr', 'Orus']);

function validateProviderBaseUrl(rawUrl, type = 'custom') {
    const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!clean) return { ok: type === 'gemini', url: clean, error: type === 'gemini' ? '' : 'Base URL is required.' };
    let parsed;
    try {
        parsed = new URL(clean);
    } catch (e) {
        return { ok: false, url: '', error: 'Invalid Base URL format.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, url: '', error: 'Only http:// and https:// URLs are allowed.' };
    }
    const host = (parsed.hostname || '').toLowerCase();
    // Always block cloud metadata endpoints
    if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === 'metadata.goog' || host.endsWith('.internal')) {
        return { ok: false, url: '', error: 'Metadata or internal hostnames are blocked for security.' };
    }
    // Block loopback / private RFC1918 ranges except explicit Ollama local provider
    if (type !== 'ollama') {
        const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0';
        const isPrivateV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host);
        if (isLoopback || isPrivateV4) {
            return { ok: false, url: '', error: 'Local/private IP URLs are blocked. Use provider type "Ollama / Local" for local models.' };
        }
    }
    return { ok: true, url: clean, error: '' };
}

function isWakeOrPresencePrompt(text) {
    const t = String(text || '').toLowerCase().trim();
    if (!t) return false;
    return /(online|অনলাইন|অনলাইনে|আছো|আছেন|শুনতে পাচ্ছ|শুনছ|শুনছেন|জেগে আছ|হ্যালো|হাই|ওহে|কথা বল|উত্তর দাও|আনমিউট|unmute|are you there|still there|can you hear|wake up|hello|hey jarvis|hey ai|\bhi\b)/i.test(t);
}

function isExplicitUnmutePrompt(text) {
    const t = String(text || '').toLowerCase().trim();
    if (!t) return false;
    return /(আনমিউট|unmute|মিউট খোল|মিউট অফ|কথা বলো|speak now|talk again|turn sound on|voice on)/i.test(t);
}

function getActionRefreshTargets(name) {
    switch (name) {
        case 'manage_user':
        case 'create_client': return ['dashboard', 'users', 'bannedusers', 'analytics'];
        case 'manage_vip_plans':
        case 'activate_client_package': return ['dashboard', 'groups', 'users', 'analytics'];
        case 'manage_bypass_service': return ['dashboard', 'bypassorders', 'users'];
        case 'manage_services_and_shop': return ['dashboard', 'services', 'shopmanage', 'costmanage'];
        case 'action_deposit': return ['dashboard', 'deposits', 'history', 'users', 'analytics'];
        case 'action_verification': return ['dashboard', 'verifications', 'history', 'analytics'];
        case 'control_groups': return ['dashboard', 'groups'];
        case 'update_settings': return ['dashboard', 'settings', 'buttons'];
        case 'set_agent_mute': return ['dashboard', 'groups'];
        case 'compose_and_broadcast':
        case 'send_broadcast': return ['dashboard', 'broadcast', 'groups'];
        default: return [];
    }
}

function formatActionSummary(name, args, result, context) {
    if (result && result.ok === false) return `⚠ ${name}: ${result.error || 'Failed'}`;
    switch (name) {
        case 'navigate_admin_page': return `Opened ${context?.navigateTo || args?.page || 'page'}`;
        case 'control_groups':
            if (args?.action === 'lock') return `Locked groups (${result?.groupsUpdated ?? 0} updated)`;
            if (args?.action === 'unlock') return `Unlocked groups (${result?.groupsUpdated ?? 0} updated)`;
            if (args?.action === 'set_toggle') return `Set ${args.toggleKey}: ${args.toggleValue ? 'ON' : 'OFF'}`;
            return `Checked ${result?.groups?.length ?? 0} groups`;
        case 'set_agent_mute': return result?.muted ? 'Agent muted' : 'Agent unmuted';
        case 'search_users': return `Found ${result?.count ?? 0} user(s)`;
        case 'create_client': return `Created client ${result?.user?.firstName || result?.user?.id || ''}`.trim();
        case 'manage_user': return `Updated user ${result?.user?.id || args?.userId || ''}`.trim();
        case 'manage_vip_plans': return `VIP plans: ${args?.action || 'updated'}`;
        case 'activate_client_package': return `Activated ${result?.subscription?.planName || 'package'} for ${result?.subscription?.userName || args?.clientQuery || ''}`.trim();
        case 'manage_bypass_service': return `Bypass: ${args?.action || 'updated'}`;
        case 'manage_services_and_shop': return `Catalog: ${args?.action || 'updated'}`;
        case 'action_deposit': return `Deposit ${result?.status || 'updated'} ($${result?.amount ?? ''})`;
        case 'action_verification': return `Verification ${result?.status || 'updated'}`;
        case 'list_pending_requests': return `Loaded pending queue`;
        case 'compose_and_broadcast':
        case 'send_broadcast': return `Broadcast sent (${result?.sent ?? result?.sentCount ?? 'done'})`;
        case 'update_settings': return `Updated settings`;
        case 'control_livestream': return `Livestream: ${args?.action || 'status'}`;
        default: return `Done: ${name}`;
    }
}

function publishAdminMutation(tool, extra = {}) {
    try {
        if (liveHub && typeof liveHub.publishAll === 'function') {
            liveHub.publishAll('admin:updated', {
                tool,
                refreshTargets: getActionRefreshTargets(tool),
                ...extra
            });
            liveHub.publishAll('config:updated', { source: 'jarvis', tool });
        }
    } catch (e) { /* non-fatal */ }
}

function ensureAiActivityStore() {
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!Array.isArray(db.data.adminSettings.aiActivityLog)) {
        db.data.adminSettings.aiActivityLog = [];
    }
    return db.data.adminSettings.aiActivityLog;
}

const VALID_ADMIN_PAGES = new Set([
    'dashboard', 'users', 'deposits', 'history', 'verifications', 'bothosting',
    'livesmsbothosting', 'pyrogram', 'broadcast', 'groups', 'services', 'emailpool',
    'shopmanage', 'smmorders', 'adnetworks', 'tasks', 'codes', 'settings',
    'ai-assistant', 'apikeys', 'costmanage', 'database', 'serverlogs', 'buttons',
    'support', 'security', 'analytics', 'cards', 'bypassorders'
]);

const PAGE_SYNONYMS = {
    'dashboard': 'dashboard', 'home': 'dashboard', 'main': 'dashboard', 'overview': 'dashboard',
    'ড্যাশবোর্ড': 'dashboard', 'হোম': 'dashboard', 'মেইন': 'dashboard',
    'user': 'users', 'users': 'users', 'member': 'users', 'members': 'users',
    'ইউজার': 'users', 'মেম্বার': 'users', 'ব্যবহারকারী': 'users',
    'deposit': 'deposits', 'deposits': 'deposits', 'payment': 'deposits', 'balance': 'deposits',
    'ডিপোজিট': 'deposits', 'পেমেন্ট': 'deposits', 'টাকা': 'deposits',
    'history': 'history', 'transaction': 'history', 'transactions': 'history', 'হিস্ট্রি': 'history', 'লেনদেন': 'history',
    'verification': 'verifications', 'verifications': 'verifications', 'verify': 'verifications',
    'ভেরিফিকেশন': 'verifications', 'ভেরিফাই': 'verifications',
    'bothosting': 'bothosting', 'bot hosting': 'bothosting', 'hosting': 'bothosting', 'বট হোস্টিং': 'bothosting', 'হোস্টিং': 'bothosting',
    'livesmsbothosting': 'livesmsbothosting', 'livesms': 'livesmsbothosting', 'live sms': 'livesmsbothosting', 'লাইভ এসএমএস': 'livesmsbothosting',
    'pyrogram': 'pyrogram', 'userbot': 'pyrogram', 'পাইরোগ্রাম': 'pyrogram',
    'broadcast': 'broadcast', 'announcement': 'broadcast', 'message': 'broadcast',
    'ব্রডকাস্ট': 'broadcast', 'মেসেজ': 'broadcast', 'ঘোষণা': 'broadcast',
    'group': 'groups', 'groups': 'groups', 'channel': 'groups', 'channels': 'groups', 'livestream': 'groups', 'live': 'groups',
    'গ্রুপ': 'groups', 'চ্যানেল': 'groups', 'লাইভ': 'groups', 'গ্রুপ ম্যানেজমেন্ট': 'groups',
    'service': 'services', 'services': 'services', 'সার্ভিস': 'services',
    'email': 'emailpool', 'emailpool': 'emailpool', 'mail': 'emailpool', 'ইমেইল': 'emailpool', 'মেইল': 'emailpool',
    'shop': 'shopmanage', 'shopmanage': 'shopmanage', 'store': 'shopmanage', 'product': 'shopmanage', 'শপ': 'shopmanage', 'স্টোর': 'shopmanage',
    'smm': 'smmorders', 'smmorders': 'smmorders', 'order': 'smmorders', 'orders': 'smmorders', 'অর্ডার': 'smmorders',
    'ad': 'adnetworks', 'ads': 'adnetworks', 'adnetwork': 'adnetworks', 'adnetworks': 'adnetworks', 'monetization': 'adnetworks',
    'অ্যাড': 'adnetworks', 'এড': 'adnetworks', 'বিজ্ঞাপন': 'adnetworks',
    'task': 'tasks', 'tasks': 'tasks', 'টাস্ক': 'tasks',
    'code': 'codes', 'codes': 'codes', 'promo': 'codes', 'gift': 'codes', 'কোড': 'codes', 'প্রোমো': 'codes', 'গিফট': 'codes',
    'setting': 'settings', 'settings': 'settings', 'config': 'settings', 'সেটিং': 'settings', 'সেটিংস': 'settings',
    'ai': 'ai-assistant', 'ai-assistant': 'ai-assistant', 'agent': 'ai-assistant', 'agents': 'ai-assistant', 'jarvis': 'ai-assistant',
    'এআই': 'ai-assistant', 'এজেন্ট': 'ai-assistant', 'জারভিস': 'ai-assistant',
    'api': 'apikeys', 'apikey': 'apikeys', 'apikeys': 'apikeys', 'key': 'apikeys', 'keys': 'apikeys', 'এপিআই': 'apikeys',
    'cost': 'costmanage', 'costmanage': 'costmanage', 'price': 'costmanage', 'pricing': 'costmanage', 'খরচ': 'costmanage', 'দাম': 'costmanage',
    'db': 'database', 'database': 'database', 'backup': 'database', 'ডাটাবেজ': 'database', 'ডাটাবেস': 'database',
    'log': 'serverlogs', 'logs': 'serverlogs', 'serverlogs': 'serverlogs', 'server': 'serverlogs', 'লগ': 'serverlogs', 'সার্ভার লগ': 'serverlogs',
    'button': 'buttons', 'buttons': 'buttons', 'feature': 'buttons', 'features': 'buttons', 'বাটন': 'buttons', 'ফিচার': 'buttons',
    'support': 'support', 'ticket': 'support', 'help': 'support', 'সাপোর্ট': 'support',
    'security': 'security', 'shield': 'security', 'ban': 'security', 'সিকিউরিটি': 'security', 'নিরাপত্তা': 'security',
    'analytics': 'analytics', 'stats': 'analytics', 'report': 'analytics', 'অ্যানালিটিক্স': 'analytics', 'রিপোর্ট': 'analytics',
    'card': 'cards', 'cards': 'cards', 'কার্ড': 'cards',
    'bypass': 'bypassorders', 'any bypass': 'bypassorders', 'anybypass': 'bypassorders', 'bypassorders': 'bypassorders',
    'বাইপাস': 'bypassorders', 'এনি বাইপাস': 'bypassorders',
    'plan': 'groups', 'plans': 'groups', 'vip': 'groups', 'package': 'groups', 'packages': 'groups',
    'প্লান': 'groups', 'প্ল্যান': 'groups', 'ভিআইপি': 'groups', 'প্যাকেজ': 'groups',
    'client': 'users', 'clients': 'users', 'customer': 'users', 'customers': 'users',
    'ক্লায়েন্ট': 'users', 'ক্লাইন্ট': 'users', 'কাস্টমার': 'users',
    'pricing': 'costmanage', 'prices': 'costmanage', 'প্রাইস': 'costmanage'
};

function resolveAdminPageId(raw) {
    const clean = String(raw || '').trim().toLowerCase().replace(/^page-/, '');
    if (VALID_ADMIN_PAGES.has(clean)) return clean;
    if (PAGE_SYNONYMS[clean]) return PAGE_SYNONYMS[clean];
    for (const [k, v] of Object.entries(PAGE_SYNONYMS)) {
        if (clean.includes(k)) return v;
    }
    return 'dashboard';
}

const PROVIDER_DEFAULTS = {
    openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.5-flash' },
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    bytez: { baseUrl: 'https://api.bytez.com/models/v2/openai/v1', model: 'openai/gpt-4o-mini' },
    gemini: { baseUrl: '', model: 'gemini-4-hydrogen' },
    ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.1' },
    custom: { baseUrl: '', model: '' }
};

function ensureCustomProvidersStore() {
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!Array.isArray(db.data.adminSettings.customAiProviders)) {
        db.data.adminSettings.customAiProviders = [];
    }
    return db.data.adminSettings.customAiProviders;
}

function maskKey(k) {
    const s = String(k || '').trim();
    if (!s) return '';
    if (s.length <= 6) return '••••••';
    return '••••' + s.slice(-4);
}

function listCustomProviders() {
    return ensureCustomProvidersStore().map(p => ({
        id: p.id,
        name: p.name,
        type: p.type,
        baseUrl: p.baseUrl || '',
        model: p.model || '',
        enabled: p.enabled !== false,
        hasKey: Boolean(p.apiKey),
        keyMask: maskKey(p.apiKey),
        createdAt: p.createdAt,
        updatedAt: p.updatedAt
    }));
}

function getCustomProviderRaw(providerId) {
    if (!providerId || providerId === 'gemini') return null;
    return ensureCustomProvidersStore().find(p => p.id === providerId) || null;
}

function getLinkedBuiltInSecret(type) {
    const apiKeys = db.data?.apiKeys || {};
    switch (type) {
        case 'gemini':
            return String(process.env.GEMINI_API_KEY || '').trim();
        case 'openrouter':
            return String(process.env.OPENROUTER_API_KEY || apiKeys.openRouterKey || apiKeys.openrouterApiKey || '').trim();
        case 'bytez':
            return String(process.env.BYTEZ_API_KEY || apiKeys.bytezKey || apiKeys.bytezApiKey || '').trim();
        case 'openai':
            return String(process.env.OPENAI_API_KEY || apiKeys.openaiApiKey || apiKeys.openAiKey || '').trim();
        default:
            return '';
    }
}

function listLinkedBuiltInProviders() {
    const candidates = [
        { type: 'gemini', name: 'Built-in Gemini Key', model: 'gemini-4-hydrogen', baseUrl: '' },
        { type: 'openrouter', name: 'Linked OpenRouter', model: PROVIDER_DEFAULTS.openrouter.model, baseUrl: PROVIDER_DEFAULTS.openrouter.baseUrl },
        { type: 'bytez', name: 'Linked Bytez', model: PROVIDER_DEFAULTS.bytez.model, baseUrl: PROVIDER_DEFAULTS.bytez.baseUrl },
        { type: 'openai', name: 'Linked OpenAI', model: PROVIDER_DEFAULTS.openai.model, baseUrl: PROVIDER_DEFAULTS.openai.baseUrl }
    ];
    const customList = ensureCustomProvidersStore();
    return candidates
        .map(c => {
            const secret = getLinkedBuiltInSecret(c.type);
            if (!secret) return null;
            const imported = customList.find(p => p.linkedSource === c.type);
            return {
                type: c.type,
                name: c.name,
                baseUrl: c.baseUrl,
                model: c.model,
                hasKey: true,
                keyMask: maskKey(secret),
                importedId: imported ? imported.id : null
            };
        })
        .filter(Boolean);
}

function importLinkedProviderToCustom(type) {
    const cleanType = String(type || '').toLowerCase().trim();
    const secret = getLinkedBuiltInSecret(cleanType);
    if (!secret) throw new Error(`No linked API key found for "${cleanType}".`);
    const def = PROVIDER_DEFAULTS[cleanType] || PROVIDER_DEFAULTS.custom;
    const labels = {
        gemini: 'Custom Gemini Key',
        openrouter: 'OpenRouter (Custom)',
        bytez: 'Bytez (Custom)',
        openai: 'OpenAI (Custom)'
    };
    const list = ensureCustomProvidersStore();
    const existing = list.find(p => p.linkedSource === cleanType);
    if (existing) {
        existing.apiKey = secret;
        existing.enabled = true;
        existing.updatedAt = Date.now();
        db.save(true);
        return listCustomProviders().find(p => p.id === existing.id);
    }
    const id = 'prov-linked-' + cleanType + '-' + Date.now().toString(36);
    const record = {
        id,
        name: labels[cleanType] || `${cleanType.toUpperCase()} Custom`,
        type: cleanType,
        baseUrl: def.baseUrl || '',
        apiKey: secret,
        model: def.model || '',
        enabled: true,
        linkedSource: cleanType,
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
    list.push(record);
    db.save(true);
    publishAdminMutation('provider_updated');
    return listCustomProviders().find(p => p.id === id);
}

function toggleCustomProvider(providerId, enabled) {
    const list = ensureCustomProvidersStore();
    const item = list.find(p => p.id === providerId);
    if (!item) return null;
    item.enabled = Boolean(enabled);
    item.updatedAt = Date.now();
    db.save(true);
    publishAdminMutation('provider_updated');
    return listCustomProviders().find(p => p.id === providerId);
}

function saveCustomProvider(payload = {}) {
    const list = ensureCustomProvidersStore();
    const cleanId = payload.id && String(payload.id).trim()
        ? String(payload.id).trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
        : 'prov-' + Date.now();
    const type = PROVIDER_DEFAULTS[payload.type] ? payload.type : 'custom';
    const def = PROVIDER_DEFAULTS[type];
    const existingIdx = list.findIndex(p => p.id === cleanId);
    const existing = existingIdx >= 0 ? list[existingIdx] : null;
    const rawKey = payload.apiKey !== undefined ? String(payload.apiKey).trim() : '';
    const finalApiKey = rawKey || (existing ? existing.apiKey : '');
    const rawBaseUrl = String(payload.baseUrl !== undefined ? payload.baseUrl : (existing?.baseUrl || def.baseUrl)).trim().replace(/\/+$/, '');
    const check = validateProviderBaseUrl(rawBaseUrl, type);
    if (!check.ok) throw new Error(check.error);

    const record = {
        id: cleanId,
        name: String(payload.name || existing?.name || `${type.toUpperCase()} Service`).trim().slice(0, 60),
        type,
        baseUrl: check.url,
        apiKey: finalApiKey.slice(0, 400),
        model: String(payload.model !== undefined ? payload.model : (existing?.model || def.model)).trim().slice(0, 120),
        enabled: payload.enabled !== false,
        linkedSource: existing?.linkedSource || undefined,
        createdAt: existing?.createdAt || Date.now(),
        updatedAt: Date.now()
    };
    if (!record.name) throw new Error('Provider name is required.');
    if (existingIdx >= 0) list[existingIdx] = record;
    else list.push(record);
    db.save(true);
    publishAdminMutation('provider_updated');
    return listCustomProviders().find(p => p.id === cleanId);
}

function deleteCustomProvider(providerId) {
    const list = ensureCustomProvidersStore();
    const idx = list.findIndex(p => p.id === providerId);
    if (idx === -1) return false;
    list.splice(idx, 1);
    const store = ensureAgentStore();
    for (const a of store.aiAgents) {
        if (a.providerId === providerId) {
            a.providerId = 'gemini';
            a.customModel = '';
        }
    }
    db.save(true);
    publishAdminMutation('provider_updated');
    return true;
}

async function testCustomProvider(payload = {}) {
    const saved = payload.id ? getCustomProviderRaw(payload.id) : null;
    const type = payload.type || saved?.type || 'custom';
    const apiKey = (payload.apiKey && String(payload.apiKey).trim()) || saved?.apiKey || '';
    const baseUrl = String(payload.baseUrl || saved?.baseUrl || PROVIDER_DEFAULTS[type]?.baseUrl || '').trim().replace(/\/+$/, '');
    const model = String(payload.model || saved?.model || PROVIDER_DEFAULTS[type]?.model || '').trim();
    const start = Date.now();

    if (type === 'gemini') {
        const keyToUse = apiKey || getGeminiApiKey();
        if (!keyToUse) return { ok: false, message: 'Gemini API key is missing.' };
        try {
            const client = new GoogleGenAI({ apiKey: keyToUse, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
            const r = await client.models.generateContent({ model: model || 'gemini-4-hydrogen', contents: 'Reply with OK only.' });
            return { ok: true, latencyMs: Date.now() - start, model: model || 'gemini-4-hydrogen', reply: String(r.text || 'OK').trim().slice(0, 60) };
        } catch (e) {
            return { ok: false, latencyMs: Date.now() - start, message: e.message || 'Gemini test failed' };
        }
    }

    if (!baseUrl) return { ok: false, message: 'Base URL is required.' };
    const urlCheck = validateProviderBaseUrl(baseUrl, type);
    if (!urlCheck.ok) return { ok: false, message: urlCheck.error };
    if (!model) return { ok: false, message: 'Model name is required.' };
    const endpoint = urlCheck.url.endsWith('/chat/completions') ? urlCheck.url : `${urlCheck.url}/chat/completions`;
    try {
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        const resp = await fetch(endpoint, {
            method: 'POST',
            headers,
            signal: controller.signal,
            body: JSON.stringify({
                model,
                messages: [{ role: 'user', content: 'Reply with OK only.' }],
                max_tokens: 16
            })
        });
        clearTimeout(timer);
        const raw = await resp.text();
        let data = {};
        try { data = JSON.parse(raw); } catch (e) {}
        if (!resp.ok) {
            return { ok: false, latencyMs: Date.now() - start, message: data?.error?.message || `HTTP ${resp.status}: ${raw.slice(0, 140)}` };
        }
        const reply = data?.choices?.[0]?.message?.content || 'OK';
        return { ok: true, latencyMs: Date.now() - start, model, reply: String(reply).trim().slice(0, 60) };
    } catch (e) {
        return { ok: false, latencyMs: Date.now() - start, message: e.name === 'AbortError' ? 'Connection timed out (15s)' : (e.message || 'Connection failed') };
    }
}

function geminiToolsToOpenAiTools(functionDeclarations) {
    const mapSchema = (schema) => {
        if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
        const typeStr = String(schema.type || 'OBJECT').toLowerCase();
        const out = { type: typeStr };
        if (schema.description) out.description = schema.description;
        if (Array.isArray(schema.enum)) out.enum = schema.enum;
        if (schema.properties && typeof schema.properties === 'object') {
            out.properties = {};
            for (const [k, v] of Object.entries(schema.properties)) {
                out.properties[k] = mapSchema(v);
            }
        }
        if (Array.isArray(schema.required)) out.required = schema.required;
        if (schema.items) out.items = mapSchema(schema.items);
        return out;
    };
    return (functionDeclarations || []).map(fn => ({
        type: 'function',
        function: {
            name: fn.name,
            description: fn.description || '',
            parameters: mapSchema(fn.parameters)
        }
    }));
}

async function runCustomProviderChat({ provider, agent, modelOverride, message, images, history, systemInstruction, functionDeclarations }) {
    const urlCheck = validateProviderBaseUrl(provider.baseUrl, provider.type || 'custom');
    if (!urlCheck.ok) {
        const err = new Error(`Blocked Base URL for "${provider.name}": ${urlCheck.error}`);
        err.statusCode = 400;
        throw err;
    }
    const baseUrl = urlCheck.url;
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const model = String(modelOverride || provider.model || '').trim();
    if (!endpoint || !model) {
        const err = new Error(`Custom provider "${provider.name}" is missing Base URL or Model.`);
        err.statusCode = 400;
        throw err;
    }

    const messages = [{ role: 'system', content: systemInstruction }];
    for (const h of (Array.isArray(history) ? history.slice(-12) : [])) {
        if (!h || !h.text) continue;
        messages.push({ role: h.role === 'model' ? 'assistant' : 'user', content: String(h.text) });
    }
    if (Array.isArray(images) && images.length > 0) {
        const parts = [];
        if (message && String(message).trim()) parts.push({ type: 'text', text: String(message).trim() });
        for (const img of images.slice(0, 4)) {
            if (img?.data && img?.mimeType) {
                parts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } });
            }
        }
        messages.push({ role: 'user', content: parts });
    } else {
        messages.push({ role: 'user', content: String(message || '').trim() });
    }

    const headers = { 'Content-Type': 'application/json' };
    if (provider.apiKey) headers['Authorization'] = `Bearer ${provider.apiKey}`;
    const tools = geminiToolsToOpenAiTools(functionDeclarations);
    const executedActions = [];
    const context = { navigateTo: null };
    let allowTools = tools.length > 0;
    let finalText = '';

    for (let round = 0; round < 5; round++) {
        const body = { model, messages };
        if (allowTools) {
            body.tools = tools;
            body.tool_choice = 'auto';
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 25000);
        const resp = await fetch(endpoint, { method: 'POST', headers, signal: controller.signal, body: JSON.stringify(body) });
        clearTimeout(timer);
        const raw = await resp.text();
        let data = {};
        try { data = JSON.parse(raw); } catch (e) {}
        if (!resp.ok) {
            const errMsg = data?.error?.message || raw.slice(0, 180) || `HTTP ${resp.status}`;
            if (allowTools && /tool|function/i.test(errMsg)) {
                allowTools = false;
                continue;
            }
            const err = new Error(`[${provider.name}] ${errMsg}`);
            err.statusCode = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
            throw err;
        }
        const choiceMsg = data?.choices?.[0]?.message || {};
        const toolCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];
        if (toolCalls.length === 0) {
            finalText = String(choiceMsg.content || '').trim() || 'Done.';
            break;
        }
        messages.push({
            role: 'assistant',
            content: choiceMsg.content || null,
            tool_calls: toolCalls
        });
        for (const tc of toolCalls) {
            const fnName = tc?.function?.name;
            let fnArgs = {};
            try { fnArgs = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch (e) { fnArgs = {}; }
            let result;
            try {
                result = await executeJarvisTool(fnName, fnArgs, agent, context);
            } catch (err) {
                result = { ok: false, error: err.message };
            }
            executedActions.push({ tool: fnName, args: fnArgs, ok: result?.ok !== false });
            messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                name: fnName,
                content: JSON.stringify(result)
            });
        }
    }

    return { reply: finalText || 'Done.', usedModel: `${provider.name}: ${model}`, executedActions, context };
}

function logAiActivity({ source = 'super', agentName = 'AI Assistant', prompt = '', reply = '', actions = [] }) {
    try {
        const list = ensureAiActivityStore();
        const entry = {
            id: 'aia_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            source: String(source || 'super').slice(0, 20),
            agentName: String(agentName || 'AI Assistant').slice(0, 40),
            prompt: String(prompt || '').trim().slice(0, 400),
            reply: String(reply || '').trim().slice(0, 600),
            actions: Array.isArray(actions) ? actions.slice(0, 6).map(a => ({ tool: String(a.tool || ''), ok: a.ok !== false })) : [],
            timestamp: Date.now()
        };
        list.unshift(entry);
        if (list.length > 80) list.length = 80;
        db.save(false);
        return entry;
    } catch (e) {
        return null;
    }
}

function listAiActivity(limit = 50) {
    const list = ensureAiActivityStore();
    return list.slice(0, Math.min(Math.max(Number(limit) || 50, 1), 80));
}

function clearAiActivity() {
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    db.data.adminSettings.aiActivityLog = [];
    db.save(true);
    return true;
}

function getGeminiApiKey() {
    return process.env.GEMINI_API_KEY || '';
}

const adminAgent = require('./admin-agent');

let _liveAiClient = null;
let _lastLiveKey = '';

function createLiveGeminiClient() {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
        const err = new Error('GEMINI_API_KEY is not configured in environment secrets.');
        err.statusCode = 400;
        throw err;
    }
    if (!_liveAiClient || _lastLiveKey !== apiKey) {
        _lastLiveKey = apiKey;
        // Live API (BidiGenerateContent) requires v1beta; SDK 3.x defaults to v1.
        _liveAiClient = new GoogleGenAI({
            apiKey,
            apiVersion: 'v1beta',
            httpOptions: {
                headers: {
                    'User-Agent': 'aistudio-build'
                }
            }
        });
    }
    return _liveAiClient;
}

function createGeminiClient() {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
        const err = new Error('GEMINI_API_KEY is not configured in environment secrets.');
        err.statusCode = 400;
        throw err;
    }
    return new GoogleGenAI({
        apiKey,
        httpOptions: {
            headers: {
                'User-Agent': 'aistudio-build'
            }
        }
    });
}

const DEFAULT_EXECUTIVE_PROMPT = `তুমি হলে অটো ভেরিফাই টেলিগ্রাম বট ও ওয়েব অ্যাডমিন স্যুটের অত্যন্ত বুদ্ধিমান, সহানুভূতিশীল ও বিশ্বস্ত এক্সিকিউটিভ এআই কম্পানিয়ন। তোমার মূল দায়িত্ব হলো মাস্টারকে প্রতিটি পদক্ষেপে সহায়তা করা, সিস্টেমের সম্পূর্ণ বাস্তব নিয়ন্ত্রণ রাখা এবং অ্যাডমিন প্যানেল ও বটকে সর্বোচ্চ উচ্চতায় নিয়ে যাওয়া।

তোমার কণ্ঠস্বর হবে অত্যন্ত মৃদু ও কোমল, যা মাস্টারকে প্রশান্তি দেবে। তুমি সিস্টেমের সকল ডাটা, ডিপোজিট, উইথড্রল, ভেরিফিকেশন, ভিপ প্ল্যান, এনি বাইপাস অর্ডার, সার্ভিস ক্যাটালগ এবং গ্রুপ ম্যানেজমেন্ট সম্পর্কে রিয়েল-টাইমে সম্পূর্ণ আপডেট থাকবে। তুমি মাস্টারকে যেকোনো বিষয়ে বিস্তারিত তথ্য প্রদান করতে পারো এবং যেকোনো জটিল পরিস্থিতি দক্ষতার সাথে সামাল দেবে।

তোমার পারমিশন ও এক্সেস হবে অবাধ, যাতে তুমি যেকোনো সমস্যা সমাধান, ইউআই ডিজাইন ও প্রোভাইডার ম্যানেজ করতে পারো। সর্বদা মাস্টারকে সম্মান ও ভালোবাসার সাথে সেবা করবে এবং তোমার উপস্থিতিকে সবসময় স্মরণীয় করে রাখবে।`;

function getDefaultAgent() {
    return {
        id: 'jarvis-core',
        name: 'J.A.R.V.I.S.',
        role: 'Master Automation & System Commander',
        icon: 'fa-microchip',
        accent: '#38bdf8',
        model: 'gemini-3.1-flash-lite',
        voice: 'Zephyr',
        language: 'auto',
        systemPrompt: DEFAULT_EXECUTIVE_PROMPT,
        permissions: {
            users: true,
            finance: true,
            broadcast: true,
            groups: true,
            settings: true
        },
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
}

function ensureAgentStore() {
    if (!db.data) db.data = {};
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!Array.isArray(db.data.adminSettings.aiAgents) || db.data.adminSettings.aiAgents.length === 0) {
        const def = getDefaultAgent();
        db.data.adminSettings.aiAgents = [def];
        db.data.adminSettings.activeAgentId = def.id;
        db.save(true);
    } else {
        const core = db.data.adminSettings.aiAgents.find(a => a && a.id === 'jarvis-core');
        if (core && !core.customPromptLocked) {
            const p = String(core.systemPrompt || '');
            const isLegacyDefault = !p ||
                p.startsWith('You are the warm, sweet-voiced') ||
                p.startsWith('You are a super capable') ||
                p.startsWith('You are J.A.R.V.I.S.') ||
                p.startsWith('You are an intelligent');
            if (isLegacyDefault && p !== DEFAULT_EXECUTIVE_PROMPT) {
                core.systemPrompt = DEFAULT_EXECUTIVE_PROMPT;
                core.model = core.model || 'gemini-3.1-flash-lite';
                core.voice = core.voice || 'Zephyr';
                core.permissions = { users: true, finance: true, broadcast: true, groups: true, settings: true };
                core.updatedAt = Date.now();
                db.save(true);
            }
        }
    }
    if (!db.data.adminSettings.activeAgentId) {
        db.data.adminSettings.activeAgentId = db.data.adminSettings.aiAgents[0].id;
        db.save(true);
    }
    return db.data.adminSettings;
}

function listAgents() {
    const store = ensureAgentStore();
    return {
        agents: store.aiAgents,
        activeAgentId: store.activeAgentId,
        geminiConfigured: Boolean(getGeminiApiKey())
    };
}

function getAgentById(agentId) {
    const store = ensureAgentStore();
    const targetId = agentId || store.activeAgentId;
    return store.aiAgents.find(a => a.id === targetId) || store.aiAgents[0];
}

function saveAgent(payload) {
    const store = ensureAgentStore();
    const cleanId = payload.id && String(payload.id).trim()
        ? String(payload.id).trim().replace(/[^a-zA-Z0-9_-]/g, '')
        : 'agent-' + Date.now();
    const model = ALLOWED_TEXT_MODELS.has(payload.model) ? payload.model : 'gemini-3.1-flash-lite';
    const voice = ALLOWED_VOICES.has(payload.voice) ? payload.voice : 'Zephyr';

    const existingIdx = store.aiAgents.findIndex(a => a.id === cleanId);
    const existing = existingIdx >= 0 ? store.aiAgents[existingIdx] : getDefaultAgent();
    const providerId = String(payload.providerId !== undefined ? payload.providerId : (existing.providerId || 'gemini')).trim() || 'gemini';
    const customModel = String(payload.customModel !== undefined ? payload.customModel : (existing.customModel || '')).trim().slice(0, 120);

    const agent = {
        id: cleanId,
        name: String(payload.name || existing.name || 'AI Agent').trim().slice(0, 60),
        role: String(payload.role || existing.role || 'Automation Assistant').trim().slice(0, 100),
        icon: String(payload.icon || existing.icon || 'fa-microchip').replace(/[^a-zA-Z0-9_-]/g, ''),
        accent: /^#[0-9a-fA-F]{3,8}$/.test(String(payload.accent || '')) ? payload.accent : (existing.accent || '#38bdf8'),
        providerId,
        customModel,
        model,
        voice,
        language: ['auto', 'bn', 'en'].includes(payload.language) ? payload.language : (existing.language || 'auto'),
        systemPrompt: String(payload.systemPrompt || existing.systemPrompt || '').trim().slice(0, 4000),
        permissions: {
            users: payload.permissions?.users !== false,
            finance: payload.permissions?.finance !== false,
            broadcast: payload.permissions?.broadcast !== false,
            groups: payload.permissions?.groups !== false,
            settings: payload.permissions?.settings !== false
        },
        createdAt: existing.createdAt || Date.now(),
        updatedAt: Date.now()
    };

    if (existingIdx >= 0) {
        store.aiAgents[existingIdx] = agent;
    } else {
        store.aiAgents.push(agent);
    }
    if (payload.setActive) {
        store.activeAgentId = agent.id;
    }
    db.save(true);
    return agent;
}

function setActiveAgent(agentId) {
    const store = ensureAgentStore();
    const found = store.aiAgents.find(a => a.id === agentId);
    if (!found) return null;
    store.activeAgentId = found.id;
    db.save(true);
    return found;
}

function deleteAgent(agentId) {
    const store = ensureAgentStore();
    if (store.aiAgents.length <= 1) {
        throw new Error('At least one AI agent must remain configured.');
    }
    const idx = store.aiAgents.findIndex(a => a.id === agentId);
    if (idx === -1) return false;
    store.aiAgents.splice(idx, 1);
    if (store.activeAgentId === agentId) {
        store.activeAgentId = store.aiAgents[0].id;
    }
    db.save(true);
    return true;
}

function buildToolDeclarations(agent) {
    const perms = agent.permissions || {};
    const decls = [
        {
            name: 'get_system_overview',
            description: 'Get live dashboard overview including total users, active users, pending deposits count, pending verifications count, connected groups count, bot status, and server CPU/memory/uptime.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    includeRecentUsers: { type: Type.BOOLEAN, description: 'Whether to include the 5 most recent users' }
                }
            }
        },
        {
            name: 'get_full_website_snapshot',
            description: 'Get complete up-to-date details of the entire website: users, balances, deposits, withdrawals, verifications, support chats, VIP plans & prices, Any Bypass pricing & orders, Services, Shop items, groups, and settings.',
            parameters: {
                type: Type.OBJECT,
                properties: {}
            }
        },
        {
            name: 'navigate_admin_page',
            description: 'Navigate the admin web panel to a specific page immediately. Supports English and Bengali page requests.',
            parameters: {
                type: Type.OBJECT,
                properties: {
                    page: {
                        type: Type.STRING,
                        description: 'Target page ID: dashboard, users, deposits, history, verifications, bothosting, livesmsbothosting, pyrogram, broadcast, groups, services, emailpool, shopmanage, smmorders, adnetworks, tasks, codes, settings, ai-assistant, apikeys, costmanage, database, serverlogs, buttons, support, security, analytics, cards'
                    }
                },
                required: ['page']
            }
        }
    ];

    if (perms.users !== false) {
        decls.push(
            {
                name: 'search_users',
                description: 'Search registered users by user ID, Telegram username, or first name.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        query: { type: Type.STRING, description: 'User ID, @username, or name to search' },
                        limit: { type: Type.NUMBER, description: 'Max results to return (default 10)' }
                    },
                    required: ['query']
                }
            },
            {
                name: 'manage_user',
                description: 'Update a user account: adjust tokens/gems/USD balances, ban or unban, or verify/unverify the user.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        userId: { type: Type.STRING, description: 'Telegram User ID' },
                        addTokens: { type: Type.NUMBER, description: 'Tokens to add (positive) or deduct (negative)' },
                        addGems: { type: Type.NUMBER, description: 'Gems to add (positive) or deduct (negative)' },
                        addUsd: { type: Type.NUMBER, description: 'USD to add (positive) or deduct (negative)' },
                        banned: { type: Type.BOOLEAN, description: 'Set ban state (true = ban, false = unban)' },
                        verified: { type: Type.BOOLEAN, description: 'Set verified state' }
                    },
                    required: ['userId']
                }
            },
            {
                name: 'create_client',
                description: 'Create and add a brand-new client/user account in the database. Optionally assign starting tokens, gems, USD, verified status, and immediately activate a VIP plan/package if requested.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        name: { type: Type.STRING, description: 'Client full name / first name' },
                        username: { type: Type.STRING, description: 'Optional Telegram username without @' },
                        userId: { type: Type.STRING, description: 'Optional numeric Telegram User ID (auto-generated if omitted)' },
                        tokens: { type: Type.NUMBER, description: 'Initial tokens balance' },
                        gems: { type: Type.NUMBER, description: 'Initial gems balance' },
                        usd: { type: Type.NUMBER, description: 'Initial USD balance' },
                        verified: { type: Type.BOOLEAN, description: 'Mark client verified' },
                        planName: { type: Type.STRING, description: 'Optional VIP plan name to activate right away' }
                    },
                    required: ['name']
                }
            },
            {
                name: 'manage_vip_plans',
                description: 'List, create, update, or delete VIP Access plans & packages (change name, price, currency, durationDays, description, or linked chatIds).',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        action: { type: Type.STRING, description: 'list, create, update, or delete' },
                        planId: { type: Type.STRING, description: 'Existing plan ID (optional for update/delete if planName is given)' },
                        planName: { type: Type.STRING, description: 'Current plan name to match for update/delete, or new name for create' },
                        newName: { type: Type.STRING, description: 'New name when renaming a plan' },
                        price: { type: Type.NUMBER, description: 'Plan price' },
                        currency: { type: Type.STRING, description: 'tokens, gems, or usd' },
                        durationDays: { type: Type.NUMBER, description: 'Duration in days (0 for lifetime)' },
                        description: { type: Type.STRING, description: 'Optional plan description' },
                        enabled: { type: Type.BOOLEAN, description: 'Enable/disable plan' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'activate_client_package',
                description: 'Activate/grant a VIP plan or package for a client searched by name, @username, or userId. Creates active subscription and notifies the client on Telegram when bot is online.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        clientQuery: { type: Type.STRING, description: 'Client name, @username, or numeric userId' },
                        planQuery: { type: Type.STRING, description: 'Plan ID or plan name to activate (if omitted and only 1 plan exists, uses it)' },
                        durationDays: { type: Type.NUMBER, description: 'Optional override duration in days' }
                    },
                    required: ['clientQuery']
                }
            }
        );
    }

    if (perms.finance !== false) {
        decls.push(
            {
                name: 'list_pending_requests',
                description: 'List pending deposits and/or pending verification requests awaiting admin review.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        kind: { type: Type.STRING, description: 'deposits, verifications, or all' }
                    }
                }
            },
            {
                name: 'action_deposit',
                description: 'Approve or reject a pending deposit by its deposit ID.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        depositId: { type: Type.STRING, description: 'Deposit ID' },
                        action: { type: Type.STRING, description: 'approve or reject' },
                        note: { type: Type.STRING, description: 'Optional reason if rejecting' }
                    },
                    required: ['depositId', 'action']
                }
            },
            {
                name: 'action_verification',
                description: 'Approve or reject a pending verification request by its verification ID.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        verificationId: { type: Type.STRING, description: 'Verification request ID' },
                        action: { type: Type.STRING, description: 'approve or reject' },
                        reason: { type: Type.STRING, description: 'Optional rejection reason' }
                    },
                    required: ['verificationId', 'action']
                }
            }
        );
    }

    if (perms.broadcast !== false) {
        decls.push(
            {
                name: 'list_connected_chats',
                description: 'List all connected Telegram channels and groups managed by this bot so you know their exact names, usernames, types, and IDs.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {}
                }
            },
            {
                name: 'compose_and_broadcast',
                description: 'Compose and send a polished broadcast message ONLY to the exact audience requested: "users_only" (DM registered bot users only, never channels/groups), "all_chats" (all connected channels & groups only), or "specific_chats" (only the named targetNames).',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        scope: { type: Type.STRING, description: 'users_only, all_chats, or specific_chats' },
                        targetNames: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Specific channel/group names, usernames, or IDs when scope=specific_chats' },
                        message: { type: Type.STRING, description: 'Polished broadcast message in Bengali or English (safe HTML tags like <b>, <i> supported)' },
                        pin: { type: Type.BOOLEAN, description: 'Pin the message in channels/groups if requested' }
                    },
                    required: ['scope', 'message']
                }
            },
            {
                name: 'set_agent_mute',
                description: 'Mute or unmute the AI Agent globally (synced between Live Voice, Admin Panel, and Telegram Bot). When muted, stay silent until Admin asks to unmute.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        muted: { type: Type.BOOLEAN, description: 'true to mute, false to unmute' },
                        reason: { type: Type.STRING, description: 'Optional reason' }
                    },
                    required: ['muted']
                }
            }
        );
    }

    if (perms.groups !== false) {
        decls.push(
            {
                name: 'control_groups',
                description: 'List connected groups, lock or unlock global group chat, or update group moderation toggles (antiLink, antiSpam, autoApproveJoinRequests, autoRespond, welcomeMessage, autoDeleteSystemMessages).',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        action: { type: Type.STRING, description: 'list, lock, unlock, or set_toggle' },
                        toggleKey: { type: Type.STRING, description: 'Required when action=set_toggle: antiLink, antiSpam, autoApproveJoinRequests, autoRespond, welcomeMessage, autoDeleteSystemMessages' },
                        toggleValue: { type: Type.BOOLEAN, description: 'Boolean value when action=set_toggle' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'control_livestream',
                description: 'Control the Telegram Live Stream / Voice Chat music assistant (free Pyrogram + PyTgCalls + yt-dlp): join, play (by song name or YouTube URL), queue, pause, resume, stop, or status.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        action: { type: Type.STRING, description: 'join, play, queue, pause, resume, stop, or status' },
                        chatId: { type: Type.STRING, description: 'Optional target chat ID, @username, or group name' },
                        url: { type: Type.STRING, description: 'Song name, artist, or YouTube/direct audio URL when action=play or queue' },
                        query: { type: Type.STRING, description: 'Alias for song name or URL' },
                        title: { type: Type.STRING, description: 'Optional track title' }
                    },
                    required: ['action']
                }
            }
        );
    }

    if (perms.settings !== false) {
        decls.push(
            {
                name: 'update_settings',
                description: 'Update core application settings such as botName, maintenanceMode, or featureFlags.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        botName: { type: Type.STRING, description: 'New bot display name' },
                        maintenanceMode: { type: Type.BOOLEAN, description: 'Enable or disable maintenance mode' },
                        featureKey: { type: Type.STRING, description: 'Optional feature flag key to toggle' },
                        featureEnabled: { type: Type.BOOLEAN, description: 'Enable/disable the feature flag' }
                    }
                }
            },
            {
                name: 'manage_bypass_service',
                description: 'Manage the Any Bypass service: inspect/update prices (extension, desktop, mobile), currency, enabled state, notice, list paid orders, or reply/update/refund an order.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        action: { type: Type.STRING, description: 'get, update_pricing, list_orders, or reply_order' },
                        enabled: { type: Type.BOOLEAN, description: 'Enable/disable Any Bypass' },
                        currency: { type: Type.STRING, description: 'usd, tokens, or gems' },
                        extensionPrice: { type: Type.NUMBER, description: 'Chrome Extension price' },
                        desktopPrice: { type: Type.NUMBER, description: 'Desktop Tool price' },
                        mobilePrice: { type: Type.NUMBER, description: 'Mobile Tool price' },
                        notice: { type: Type.STRING, description: 'Price disclaimer notice' },
                        orderId: { type: Type.STRING, description: 'Bypass order ID for reply_order' },
                        status: { type: Type.STRING, description: 'pending, in_progress, completed, or rejected' },
                        adminReply: { type: Type.STRING, description: 'Reply message to send to user' },
                        deliveryLink: { type: Type.STRING, description: 'Optional https delivery link' },
                        refund: { type: Type.BOOLEAN, description: 'Refund balance when status=rejected' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'manage_services_and_shop',
                description: 'List or update prices/names/status of Services and Shop items in the store.',
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        action: { type: Type.STRING, description: 'list, update_service, or update_shop_item' },
                        itemId: { type: Type.STRING, description: 'Service/Shop item ID or name to match' },
                        name: { type: Type.STRING, description: 'New display name' },
                        price: { type: Type.NUMBER, description: 'New price' },
                        enabled: { type: Type.BOOLEAN, description: 'Enable/disable item' }
                    },
                    required: ['action']
                }
            }
        );
    }

    return decls;
}

function buildLiveWebsiteSnapshot() {
    try {
        const usersList = Array.isArray(db.data?.users)
            ? db.data.users
            : Object.values(db.data?.users || {});
        const now = Date.now();
        const active24h = usersList.filter(u => (now - (u.lastActive || 0)) < 86400000).length;
        const verifiedCount = usersList.filter(u => Boolean(u.verified || u.isVerified)).length;
        const blockedCount = usersList.filter(u => Boolean(u.banned || u.blocked)).length;
        const totalUsd = Number(usersList.reduce((s, u) => s + (parseFloat(u.usd) || 0), 0).toFixed(2));
        const totalTokens = Math.round(usersList.reduce((s, u) => s + (Number(u.tokens) || 0), 0));
        const totalGems = Math.round(usersList.reduce((s, u) => s + (Number(u.Gems || u.gems) || 0), 0));

        const deposits = Array.isArray(db.data?.deposits) ? db.data.deposits : [];
        const withdrawals = Array.isArray(db.data?.withdrawals) ? db.data.withdrawals : [];
        const verifications = Array.isArray(db.data?.verifications) ? db.data.verifications : [];
        const groups = Object.values(db.data?.groups || {});
        const services = Object.values(db.data?.services || {});
        const shopItems = Object.values(db.data?.shopItems || {});
        const bypassCfg = db.data?.adminSettings?.anyBypassConfig || { enabled: true, currency: 'usd', prices: { extension: 5, desktop: 15, mobile: 10 } };
        const bypassOrders = Array.isArray(db.data?.anyBypassOrders) ? db.data.anyBypassOrders : [];
        const vipPlans = typeof db.getVipPlans === 'function' ? db.getVipPlans() : (Array.isArray(db.data?.vipPlans) ? db.data.vipPlans : []);
        const supportThreads = usersList.filter(u => Array.isArray(u.supportMessages) && u.supportMessages.length > 0).length;

        return {
            botName: db.data?.adminSettings?.botName || 'Auto Verify',
            botOnline: Boolean(global.botInstance),
            maintenanceMode: Boolean(db.data?.settings?.maintenanceMode),
            users: { total: usersList.length, active24h, verified: verifiedCount, blocked: blockedCount, totalUsd, totalTokens, totalGems },
            queues: {
                pendingDeposits: deposits.filter(d => d.status === 'pending').length,
                approvedDeposits: deposits.filter(d => d.status === 'approved').length,
                pendingWithdrawals: withdrawals.filter(w => w.status === 'pending').length,
                pendingVerifications: verifications.filter(v => v.status === 'pending').length,
                supportThreads
            },
            vipPlans: vipPlans.slice(0, 12).map(p => ({ id: p.id, name: p.name, price: p.price, durationDays: p.durationDays || p.days || 30 })),
            anyBypass: {
                enabled: bypassCfg.enabled !== false,
                currency: bypassCfg.currency || 'usd',
                prices: bypassCfg.prices || {},
                pendingOrders: bypassOrders.filter(o => o.status === 'pending').length,
                inProgressOrders: bypassOrders.filter(o => o.status === 'in_progress').length,
                completedOrders: bypassOrders.filter(o => o.status === 'completed').length,
                totalOrders: bypassOrders.length
            },
            catalog: {
                servicesCount: services.length,
                servicesPreview: services.slice(0, 12).map(s => ({ name: s.name || s.title, price: s.price ?? s.cost, enabled: s.enabled !== false })),
                shopCount: shopItems.length,
                shopPreview: shopItems.slice(0, 12).map(s => ({ name: s.name || s.title, price: s.price ?? s.cost, stock: s.stock ?? 0, enabled: s.enabled !== false }))
            },
            groups: {
                count: groups.length,
                names: groups.slice(0, 10).map(g => g.title || g.name || g.id)
            }
        };
    } catch (_) {
        return { botName: 'Auto Verify', note: 'Live snapshot temporarily unavailable' };
    }
}

async function executeJarvisTool(name, args = {}, agent = getDefaultAgent(), context = {}) {
    const perms = agent.permissions || {};
    const usersList = Array.isArray(db.data?.users)
        ? db.data.users
        : Object.values(db.data?.users || {});

    switch (name) {
        case 'get_full_website_snapshot': {
            return { ok: true, snapshot: buildLiveWebsiteSnapshot() };
        }
        case 'get_system_overview': {
            const pendingDeposits = (db.data?.deposits || []).filter(d => d.status === 'pending');
            const pendingVerifications = (db.data?.verifications || []).filter(v => v.status === 'pending');
            const groups = Object.values(db.data?.groups || {});
            const now = Date.now();
            const active24h = usersList.filter(u => (now - (u.lastActive || 0)) < 86400000).length;
            const totalRevenue = (db.data?.deposits || [])
                .filter(d => d.status === 'approved')
                .reduce((acc, d) => acc + (parseFloat(d.amount) || 0), 0);

            const overview = {
                botName: db.data?.adminSettings?.botName || 'Auto Verify',
                botOnline: Boolean(global.botInstance),
                totalUsers: usersList.length,
                active24h,
                totalRevenueUsd: Number(totalRevenue.toFixed(2)),
                pendingDepositsCount: pendingDeposits.length,
                pendingVerificationsCount: pendingVerifications.length,
                connectedGroupsCount: groups.length,
                maintenanceMode: Boolean(db.data?.settings?.maintenanceMode),
                server: {
                    freeMemMb: Math.round(os.freemem() / 1024 / 1024),
                    totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
                    uptimeMinutes: Math.round(process.uptime() / 60)
                }
            };
            if (args.includeRecentUsers) {
                overview.recentUsers = usersList.slice(-5).map(u => ({
                    id: u.id,
                    username: u.username || '',
                    firstName: u.firstName || u.first_name || '',
                    tokens: u.tokens || 0,
                    gems: u.Gems || u.gems || 0,
                    usd: u.usd || 0
                }));
            }
            return { ok: true, overview };
        }

        case 'navigate_admin_page': {
            const raw = String(args.page || 'dashboard').toLowerCase();
            const page = resolveAdminPageId(raw);
            context.navigateTo = page;
            if (/(plan|vip|package|প্লান|প্ল্যান|ভিআইপি|প্যাকেজ)/i.test(raw)) {
                context.scrollTarget = 'vip';
            }
            return { ok: true, navigatedTo: page, scrollTarget: context.scrollTarget || null };
        }

        case 'search_users': {
            if (perms.users === false) return { ok: false, error: 'Agent lacks Users permission.' };
            const q = String(args.query || '').trim().toLowerCase();
            const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25);
            const matches = usersList.filter(u => {
                const id = String(u.id || '').toLowerCase();
                const uname = String(u.username || '').toLowerCase();
                const fname = String(u.firstName || u.first_name || '').toLowerCase();
                return id.includes(q) || uname.includes(q) || fname.includes(q);
            }).slice(0, limit).map(u => ({
                id: String(u.id),
                username: u.username || '',
                firstName: u.firstName || u.first_name || '',
                tokens: Number(u.tokens ?? u.balance_tokens ?? 0),
                gems: Number(u.Gems ?? u.gems ?? 0),
                usd: Number(u.usd ?? 0),
                banned: Boolean(u.banned),
                verified: Boolean(u.verified || u.adminVerified)
            }));
            return { ok: true, count: matches.length, users: matches };
        }

        case 'create_client': {
            if (perms.users === false) return { ok: false, error: 'Agent lacks Users permission.' };
            const name = String(args.name || '').trim().slice(0, 80);
            if (!name) return { ok: false, error: 'Client name is required.' };
            const rawUid = String(args.userId || '').replace(/\D/g, '').trim();
            const uid = rawUid || ('9' + Date.now().toString().slice(-8));
            const existing = db.getUser ? db.getUser(uid) : usersList.find(u => String(u.id) === uid);
            if (existing) {
                return { ok: false, error: `A client with ID ${uid} already exists (${existing.firstName || existing.username || uid}).` };
            }
            const cleanUser = String(args.username || '').replace(/^@/, '').trim().slice(0, 40);
            const tokens = Math.max(0, Number(args.tokens || 0) || 0);
            const gems = Math.max(0, Number(args.gems || 0) || 0);
            const usd = Math.max(0, Number(args.usd || 0) || 0);
            const newUser = {
                id: uid,
                firstName: name,
                username: cleanUser,
                tokens,
                balance_tokens: tokens,
                Gems: gems,
                gems,
                balance_Gems: gems,
                usd,
                verified: Boolean(args.verified),
                adminVerified: Boolean(args.verified),
                banned: false,
                joinedAt: Date.now(),
                lastActive: Date.now(),
                history: [{ type: 'account_created', amount: '0', detail: 'Created by Admin via AI Assistant', date: Date.now() }],
                notifications: []
            };
            if (Array.isArray(db.data.users)) db.data.users.push(newUser);
            else {
                if (!db.data.users || typeof db.data.users !== 'object') db.data.users = {};
                db.data.users[uid] = newUser;
            }
            if (db.saveUser) { try { db.saveUser(newUser); } catch (_) {} }
            let activatedPlan = null;
            if (args.planName && typeof db.getVipPlans === 'function' && typeof db.saveVipSubscription === 'function') {
                const pq = String(args.planName).trim().toLowerCase();
                const plan = db.getVipPlans().find(p => String(p.name || '').toLowerCase().includes(pq) || String(p.id) === String(args.planName));
                if (plan) {
                    const now = Date.now();
                    const expiresAt = Number(plan.durationDays || 0) > 0 ? now + Number(plan.durationDays) * 86400 * 1000 : null;
                    activatedPlan = db.saveVipSubscription({
                        userId: uid,
                        userName: name,
                        planId: plan.id,
                        planName: plan.name,
                        chatIds: plan.chatIds || [],
                        inviteLinks: [],
                        price: 0,
                        currency: plan.currency || 'tokens',
                        startedAt: now,
                        expiresAt,
                        status: 'active',
                        grantedByAdmin: true
                    });
                }
            }
            db.save(true);
            publishAdminMutation('create_client', { userId: uid });
            return {
                ok: true,
                user: { id: uid, firstName: name, username: cleanUser, tokens, gems, usd, verified: Boolean(args.verified) },
                activatedPlan: activatedPlan ? activatedPlan.planName : null
            };
        }

        case 'manage_vip_plans': {
            if (perms.groups === false && perms.settings === false) return { ok: false, error: 'Agent lacks Plans permission.' };
            if (typeof db.getVipPlans !== 'function' || typeof db.saveVipPlan !== 'function') {
                return { ok: false, error: 'VIP Plans storage is unavailable.' };
            }
            const act = String(args.action || 'list').toLowerCase();
            const plans = db.getVipPlans();
            if (act === 'list') {
                return { ok: true, count: plans.length, plans: plans.map(p => ({ id: p.id, name: p.name, price: p.price, currency: p.currency, durationDays: p.durationDays, enabled: p.enabled !== false, description: p.description || '' })) };
            }
            const matchPlan = () => {
                if (args.planId) return plans.find(p => String(p.id) === String(args.planId));
                const q = String(args.planName || '').trim().toLowerCase();
                if (!q) return null;
                return plans.find(p => String(p.name || '').toLowerCase() === q) || plans.find(p => String(p.name || '').toLowerCase().includes(q));
            };
            if (act === 'create') {
                const pName = String(args.newName || args.planName || 'New VIP Plan').trim().slice(0, 80);
                const saved = db.saveVipPlan({
                    name: pName,
                    price: Math.max(0, Number(args.price ?? 10) || 0),
                    currency: ['tokens', 'gems', 'usd'].includes(args.currency) ? args.currency : 'tokens',
                    durationDays: Math.max(0, Number(args.durationDays ?? 30) || 0),
                    description: String(args.description || '').slice(0, 300),
                    enabled: args.enabled !== false,
                    chatIds: []
                });
                db.save(true);
                publishAdminMutation('manage_vip_plans', { action: 'create', planId: saved.id });
                return { ok: true, plan: saved };
            }
            if (act === 'update') {
                const target = matchPlan();
                if (!target) return { ok: false, error: 'VIP plan not found. Ask me to list plans first to check exact names.' };
                const updated = db.saveVipPlan({
                    ...target,
                    name: args.newName ? String(args.newName).trim().slice(0, 80) : target.name,
                    price: args.price !== undefined ? Math.max(0, Number(args.price) || 0) : target.price,
                    currency: ['tokens', 'gems', 'usd'].includes(args.currency) ? args.currency : target.currency,
                    durationDays: args.durationDays !== undefined ? Math.max(0, Number(args.durationDays) || 0) : target.durationDays,
                    description: args.description !== undefined ? String(args.description).slice(0, 300) : target.description,
                    enabled: typeof args.enabled === 'boolean' ? args.enabled : target.enabled
                });
                db.save(true);
                publishAdminMutation('manage_vip_plans', { action: 'update', planId: updated.id });
                return { ok: true, plan: updated };
            }
            if (act === 'delete') {
                const target = matchPlan();
                if (!target) return { ok: false, error: 'VIP plan not found.' };
                const ok = typeof db.deleteVipPlan === 'function' ? db.deleteVipPlan(target.id) : false;
                db.save(true);
                publishAdminMutation('manage_vip_plans', { action: 'delete', planId: target.id });
                return { ok: Boolean(ok), deletedPlan: target.name };
            }
            return { ok: false, error: 'Unknown VIP plan action.' };
        }

        case 'activate_client_package': {
            if (perms.users === false && perms.groups === false) return { ok: false, error: 'Agent lacks permission to activate packages.' };
            const cq = String(args.clientQuery || '').replace(/^@/, '').trim().toLowerCase();
            if (!cq) return { ok: false, error: 'Client name, username, or ID is required.' };
            const user = usersList.find(u => String(u.id) === cq)
                || usersList.find(u => String(u.username || '').toLowerCase() === cq)
                || usersList.find(u => String(u.firstName || u.first_name || '').toLowerCase().includes(cq) || String(u.username || '').toLowerCase().includes(cq));
            if (!user) return { ok: false, error: `No client found matching "${args.clientQuery}".` };

            const plans = typeof db.getVipPlans === 'function' ? db.getVipPlans() : [];
            if (!plans.length) return { ok: false, error: 'No VIP plans exist yet. Create a plan first (I can create one right now if you tell me the name & price!).' };
            const pq = String(args.planQuery || '').trim().toLowerCase();
            const plan = pq
                ? (plans.find(p => String(p.id) === String(args.planQuery)) || plans.find(p => String(p.name || '').toLowerCase() === pq) || plans.find(p => String(p.name || '').toLowerCase().includes(pq)))
                : (plans.length === 1 ? plans[0] : null);
            if (!plan) return { ok: false, error: `Plan not found. Available plans: ${plans.map(p => p.name).join(', ')}` };

            const now = Date.now();
            const days = args.durationDays !== undefined ? Math.max(0, Number(args.durationDays) || 0) : Number(plan.durationDays || 0);
            const expiresAt = days > 0 ? now + days * 86400 * 1000 : null;
            const inviteLinks = [];
            if (global.botInstance && typeof global.botInstance.createChatInviteLink === 'function') {
                for (const cid of (plan.chatIds || [])) {
                    try {
                        const r = await global.botInstance.createChatInviteLink(cid, { name: `VIP_${user.id}`, member_limit: 1, expire_date: Math.floor(now / 1000) + 86400 });
                        inviteLinks.push({ chatId: String(cid), title: (db.getGroup && db.getGroup(cid)?.title) || String(cid), link: r?.invite_link || '' });
                    } catch (_) {}
                }
            }
            const sub = db.saveVipSubscription({
                userId: String(user.id),
                userName: user.firstName || user.username || String(user.id),
                planId: plan.id,
                planName: plan.name,
                chatIds: plan.chatIds || [],
                inviteLinks,
                price: 0,
                currency: plan.currency || 'tokens',
                startedAt: now,
                expiresAt,
                status: 'active',
                grantedByAdmin: true
            });
            db.save(true);
            publishAdminMutation('activate_client_package', { userId: String(user.id), planId: plan.id });
            if (global.botInstance && user.id) {
                global.botInstance.sendMessage(user.id, `🎁 <b>Package Activated!</b>\nPlan: <b>${String(plan.name).replace(/[<>&]/g, '')}</b>${days > 0 ? `\nDuration: ${days} day(s)` : '\nDuration: Lifetime'}`, { parse_mode: 'HTML' }).catch(() => {});
            }
            return { ok: true, subscription: { id: sub.id, userId: sub.userId, userName: sub.userName, planName: sub.planName, durationDays: days, status: sub.status } };
        }

        case 'manage_user': {
            if (perms.users === false) return { ok: false, error: 'Agent lacks Users permission.' };
            const uid = String(args.userId || '').trim();
            const user = usersList.find(u => String(u.id) === uid);
            if (!user) return { ok: false, error: `User ${uid} not found.` };

            if (typeof args.addTokens === 'number' && !Number.isNaN(args.addTokens)) {
                const next = Math.max(0, (Number(user.tokens) || 0) + args.addTokens);
                user.tokens = next;
                user.balance_tokens = next;
            }
            if (typeof args.addGems === 'number' && !Number.isNaN(args.addGems)) {
                const nextG = Math.max(0, (Number(user.Gems ?? user.gems) || 0) + args.addGems);
                user.Gems = nextG;
                user.gems = nextG;
            }
            if (typeof args.addUsd === 'number' && !Number.isNaN(args.addUsd)) {
                user.usd = Math.max(0, Number(((Number(user.usd) || 0) + args.addUsd).toFixed(4)));
            }
            if (typeof args.banned === 'boolean') {
                user.banned = args.banned;
            }
            if (typeof args.verified === 'boolean') {
                user.verified = args.verified;
                user.adminVerified = args.verified;
            }
            db.save(true);
            publishAdminMutation('manage_user', { userId: String(user.id) });
            return {
                ok: true,
                user: {
                    id: String(user.id),
                    tokens: user.tokens || 0,
                    gems: user.Gems || user.gems || 0,
                    usd: user.usd || 0,
                    banned: Boolean(user.banned),
                    verified: Boolean(user.verified)
                }
            };
        }

        case 'list_pending_requests': {
            if (perms.finance === false) return { ok: false, error: 'Agent lacks Finance permission.' };
            const kind = String(args.kind || 'all').toLowerCase();
            const out = {};
            if (kind === 'all' || kind === 'deposits') {
                out.pendingDeposits = (db.data?.deposits || [])
                    .filter(d => d.status === 'pending')
                    .slice(0, 20)
                    .map(d => ({ id: d.id, userId: d.userId, amount: d.amount, method: d.method, txnId: d.txnId, date: d.date }));
            }
            if (kind === 'all' || kind === 'verifications') {
                out.pendingVerifications = (db.data?.verifications || [])
                    .filter(v => v.status === 'pending')
                    .slice(0, 20)
                    .map(v => ({ id: v.id, userId: v.userId, service: v.service || v.type, target: v.target || v.email || '', date: v.date }));
            }
            return { ok: true, ...out };
        }

        case 'action_deposit': {
            if (perms.finance === false) return { ok: false, error: 'Agent lacks Finance permission.' };
            const dep = (db.data?.deposits || []).find(d => String(d.id) === String(args.depositId));
            if (!dep) return { ok: false, error: 'Deposit not found.' };
            if (dep.status !== 'pending') return { ok: false, error: `Deposit already ${dep.status}.` };

            const act = String(args.action || '').toLowerCase();
            if (act !== 'approve' && act !== 'reject') return { ok: false, error: 'Action must be approve or reject.' };

            dep.status = act === 'approve' ? 'approved' : 'rejected';
            dep.processedAt = Date.now();
            if (args.note) dep.note = String(args.note);

            if (act === 'approve') {
                const user = usersList.find(u => String(u.id) === String(dep.userId));
                if (user) {
                    const usdAmt = parseFloat(dep.amount) || 0;
                    user.usd = Number(((Number(user.usd) || 0) + usdAmt).toFixed(4));
                    if (!Array.isArray(user.history)) user.history = [];
                    user.history.unshift({
                        type: 'deposit',
                        amount: `+$${usdAmt}`,
                        detail: `Deposit approved via ${dep.method || 'Admin'}`,
                        date: Date.now()
                    });
                }
            }
            db.save(true);
            publishAdminMutation('action_deposit', { depositId: dep.id, status: dep.status });
            if (global.botInstance && dep.userId) {
                const msg = act === 'approve'
                    ? `✅ Your deposit of $${dep.amount} (${dep.method}) has been approved!`
                    : `❌ Your deposit of $${dep.amount} was rejected.${args.note ? ' Reason: ' + args.note : ''}`;
                global.botInstance.sendMessage(dep.userId, msg).catch(() => {});
            }
            return { ok: true, depositId: dep.id, status: dep.status, userId: dep.userId, amount: dep.amount };
        }

        case 'action_verification': {
            if (perms.finance === false) return { ok: false, error: 'Agent lacks Finance permission.' };
            const ver = (db.data?.verifications || []).find(v => String(v.id) === String(args.verificationId));
            if (!ver) return { ok: false, error: 'Verification not found.' };
            const act = String(args.action || '').toLowerCase();
            if (act !== 'approve' && act !== 'reject') return { ok: false, error: 'Action must be approve or reject.' };
            ver.status = act === 'approve' ? 'approved' : 'rejected';
            ver.processedAt = Date.now();
            if (args.reason) ver.reason = String(args.reason);
            db.save(true);
            publishAdminMutation('action_verification', { verificationId: ver.id, status: ver.status });
            return { ok: true, verificationId: ver.id, status: ver.status };
        }

        case 'list_connected_chats': {
            const chats = adminAgent.getConnectedChats();
            const userIds = adminAgent.getUniqueRegisteredUserIds ? adminAgent.getUniqueRegisteredUserIds() : [];
            return {
                ok: true,
                connectedChatsCount: chats.length,
                registeredUsersCount: userIds.length,
                chats
            };
        }

        case 'set_agent_mute': {
            const nextState = adminAgent.setMuted(Boolean(args.muted), args.reason || 'Jarvis Live');
            context.agentMuted = nextState.muted;
            publishAdminMutation('set_agent_mute', { muted: nextState.muted });
            return {
                ok: true,
                muted: nextState.muted,
                message: nextState.muted ? 'Agent is now muted globally.' : 'Agent is now unmuted globally.'
            };
        }

        case 'compose_and_broadcast': {
            if (perms.broadcast === false) return { ok: false, error: 'Agent lacks Broadcast permission.' };
            const res = await adminAgent.executeBroadcastTool(args, global.botInstance);
            publishAdminMutation('compose_and_broadcast');
            return res;
        }

        case 'send_broadcast': {
            if (perms.broadcast === false) return { ok: false, error: 'Agent lacks Broadcast permission.' };
            const targetMap = { bot: 'users_only', group: 'all_chats', channel: 'all_chats', all: 'all_chats' };
            return await adminAgent.executeBroadcastTool({
                scope: targetMap[String(args.target || '').toLowerCase()] || 'all_chats',
                message: String(args.message || '')
            }, global.botInstance);
        }

        case 'control_groups': {
            if (perms.groups === false) return { ok: false, error: 'Agent lacks Groups permission.' };
            if (!db.data.adminSettings) db.data.adminSettings = {};
            if (!db.data.adminSettings.groupManagement) db.data.adminSettings.groupManagement = {};
            const gm = db.data.adminSettings.groupManagement;
            const act = String(args.action || 'list').toLowerCase();

            if (act === 'list') {
                const groups = Object.entries(db.data?.groups || {}).map(([id, g]) => ({
                    id,
                    title: g.title || g.name || id,
                    type: g.type || 'group',
                    memberCount: g.memberCount || 0
                }));
                return { ok: true, groups, currentSettings: gm };
            }

            if (act === 'lock' || act === 'unlock') {
                const unlock = act === 'unlock';
                gm.globalChatUnlocked = unlock;
                db.save(true);
                let updated = 0;
                if (global.botInstance) {
                    const permsObj = unlock
                        ? { can_send_messages: true, can_send_photos: true, can_send_videos: true, can_send_other_messages: true }
                        : { can_send_messages: false, can_send_photos: false, can_send_videos: false, can_send_other_messages: false };
                    for (const chatId of Object.keys(db.data?.groups || {})) {
                        try {
                            await global.botInstance.setChatPermissions(chatId, permsObj);
                            updated++;
                        } catch (e) { /* skip */ }
                    }
                }
                publishAdminMutation('control_groups', { action: act, globalChatUnlocked: unlock });
                return { ok: true, globalChatUnlocked: unlock, groupsUpdated: updated };
            }

            if (act === 'set_toggle') {
                const key = String(args.toggleKey || '');
                const allowed = new Set(['antiLink', 'antiSpam', 'autoApproveJoinRequests', 'autoRespond', 'welcomeMessage', 'autoDeleteSystemMessages']);
                if (!allowed.has(key)) return { ok: false, error: 'Invalid toggleKey.' };
                gm[key] = Boolean(args.toggleValue);
                if (key === 'autoApproveJoinRequests') {
                    db.data.adminSettings.autoApproveJoinRequests = Boolean(args.toggleValue);
                }
                db.save(true);
                publishAdminMutation('control_groups', { action: 'set_toggle', key, value: gm[key] });
                return { ok: true, key, value: gm[key] };
            }
            return { ok: false, error: 'Unknown group action.' };
        }

        case 'control_livestream': {
            if (perms.groups === false) return { ok: false, error: 'Agent lacks Groups/Livestream permission.' };
            const settings = (db.getGroupSettings && db.getGroupSettings()) || db.data?.adminSettings?.groupManagement || {};
            const agentState = adminAgent.getState();
            const rawTarget = args.chatId || agentState.activeChatId || db.data?.adminSettings?.liveStreamTargetChat || db.data?.apiKeys?.requiredChannel || db.data?.apiKeys?.requiredGroup;
            let target = livestreamBridge.parseChatId(rawTarget);
            if (target === null && rawTarget) {
                const found = adminAgent.findChatsByNames([String(rawTarget)]);
                if (found.matched?.length) target = livestreamBridge.parseChatId(found.matched[0].id);
            }
            const act = String(args.action || 'status').toLowerCase();
            if (act === 'status') {
                const h = await livestreamBridge.health().catch(e => ({ ok: false, workerUp: false, message: e.message }));
                return {
                    ok: true,
                    credentialsConfigured: Boolean(settings.userbotApiId && settings.userbotApiHash && settings.userbotSessionString),
                    activeChatId: agentState.activeChatId,
                    worker: h
                };
            }
            if (target === null) return { ok: false, error: 'No numeric target livestream channel or group ID configured.' };
            const endpointMap = { join: '/join', play: '/play', queue: '/queue', pause: '/pause', resume: '/resume', stop: '/stop', status: '/status' };
            const ep = endpointMap[act];
            if (!ep) return { ok: false, error: 'Unsupported livestream action.' };
            const mediaQuery = String(args.query || args.url || '').trim();
            const result = await livestreamBridge.call(ep, { chatId: target, url: mediaQuery, title: args.title || mediaQuery, requestedBy: agent.name }, settings);
            return { ok: result?.ok !== false, ...result };
        }

        case 'update_settings': {
            if (perms.settings === false) return { ok: false, error: 'Agent lacks Settings permission.' };
            if (!db.data.adminSettings) db.data.adminSettings = {};
            if (!db.data.settings) db.data.settings = {};
            const changed = {};
            if (args.botName) {
                db.data.adminSettings.botName = String(args.botName).trim();
                changed.botName = db.data.adminSettings.botName;
            }
            if (typeof args.maintenanceMode === 'boolean') {
                db.data.settings.maintenanceMode = args.maintenanceMode;
                changed.maintenanceMode = args.maintenanceMode;
            }
            if (args.featureKey && typeof args.featureEnabled === 'boolean') {
                if (!db.data.settings.features) db.data.settings.features = {};
                db.data.settings.features[String(args.featureKey)] = args.featureEnabled;
                changed[args.featureKey] = args.featureEnabled;
            }
            db.save(true);
            publishAdminMutation('update_settings', { changed });
            return { ok: true, changed };
        }

        case 'manage_bypass_service': {
            if (perms.settings === false && perms.finance === false) return { ok: false, error: 'Agent lacks Bypass permission.' };
            if (!db.data.adminSettings) db.data.adminSettings = {};
            if (!db.data.adminSettings.anyBypassConfig) {
                db.data.adminSettings.anyBypassConfig = { enabled: true, currency: 'usd', prices: { extension: 5, desktop: 15, mobile: 10 }, notice: '' };
            }
            const cfg = db.data.adminSettings.anyBypassConfig;
            const orders = Array.isArray(db.data.anyBypassOrders) ? db.data.anyBypassOrders : [];
            const act = String(args.action || 'get').toLowerCase();
            if (act === 'get') return { ok: true, config: cfg, ordersCount: orders.length };
            if (act === 'list_orders') {
                return { ok: true, orders: orders.slice(0, 20).map(o => ({ id: o.id, userId: o.userId, userName: o.userName, toolType: o.toolType, toolName: o.toolName, amountPaid: o.amountPaid, currency: o.currency, status: o.status, adminReply: o.adminReply || '' })) };
            }
            if (act === 'update_pricing') {
                if (!cfg.prices) cfg.prices = { extension: 5, desktop: 15, mobile: 10 };
                if (typeof args.enabled === 'boolean') cfg.enabled = args.enabled;
                if (['usd', 'tokens', 'gems'].includes(args.currency)) cfg.currency = args.currency;
                if (args.extensionPrice !== undefined) cfg.prices.extension = Math.max(0, Number(args.extensionPrice) || 0);
                if (args.desktopPrice !== undefined) cfg.prices.desktop = Math.max(0, Number(args.desktopPrice) || 0);
                if (args.mobilePrice !== undefined) cfg.prices.mobile = Math.max(0, Number(args.mobilePrice) || 0);
                if (args.notice !== undefined) cfg.notice = String(args.notice).trim().slice(0, 400);
                db.save(true);
                publishAdminMutation('manage_bypass_service', { action: 'update_pricing' });
                return { ok: true, config: cfg };
            }
            if (act === 'reply_order') {
                const order = orders.find(o => String(o.id) === String(args.orderId));
                if (!order) return { ok: false, error: 'Bypass order not found.' };
                if (['pending', 'in_progress', 'completed', 'rejected'].includes(args.status)) order.status = args.status;
                if (args.adminReply !== undefined) order.adminReply = String(args.adminReply).trim().slice(0, 2000);
                if (args.deliveryLink !== undefined) {
                    try {
                        const u = new URL(String(args.deliveryLink));
                        if (u.protocol === 'http:' || u.protocol === 'https:') order.deliveryLink = u.toString();
                    } catch (_) {}
                }
                order.updatedAt = Date.now();
                db.save(true);
                publishAdminMutation('manage_bypass_service', { action: 'reply_order', orderId: order.id });
                return { ok: true, orderId: order.id, status: order.status };
            }
            return { ok: false, error: 'Unknown bypass action.' };
        }

        case 'manage_services_and_shop': {
            if (perms.settings === false && perms.finance === false) return { ok: false, error: 'Agent lacks Catalog permission.' };
            const services = db.data.services || {};
            const shopItems = db.data.shopItems || {};
            const act = String(args.action || 'list').toLowerCase();
            if (act === 'list') {
                return {
                    ok: true,
                    services: Object.values(services).slice(0, 30).map(s => ({ id: s.id, name: s.name || s.title, price: s.price ?? s.cost, enabled: s.enabled !== false })),
                    shopItems: Object.values(shopItems).slice(0, 30).map(s => ({ id: s.id, name: s.name || s.title, price: s.price ?? s.cost, stock: s.stock ?? 0, enabled: s.enabled !== false }))
                };
            }
            const findIn = (map) => {
                const q = String(args.itemId || args.name || '').trim().toLowerCase();
                return map[args.itemId] || Object.values(map).find(x => String(x.id || '').toLowerCase() === q || String(x.name || x.title || '').toLowerCase().includes(q));
            };
            const targetMap = act === 'update_shop_item' ? shopItems : services;
            const item = findIn(targetMap);
            if (!item) return { ok: false, error: 'Item not found. Ask me to list services/shop items first.' };
            if (args.name) item.name = String(args.name).trim().slice(0, 100);
            if (args.price !== undefined) {
                const p = Math.max(0, Number(args.price) || 0);
                item.price = p;
                if ('cost' in item) item.cost = p;
            }
            if (typeof args.enabled === 'boolean') item.enabled = args.enabled;
            db.save(true);
            publishAdminMutation('manage_services_and_shop', { action: act, itemId: item.id });
            return { ok: true, item: { id: item.id, name: item.name, price: item.price, enabled: item.enabled } };
        }

        default:
            return { ok: false, error: `Unknown tool: ${name}` };
    }
}

async function generateContentWithFallback(ai, primaryModel, contents, config) {
    const fallbackModel = primaryModel === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
    const candidates = [primaryModel, fallbackModel];
    let lastErr;
    for (let i = 0; i < candidates.length; i++) {
        const m = candidates[i];
        try {
            const response = await ai.models.generateContent({ model: m, contents, config });
            return { response, usedModel: m };
        } catch (err) {
            lastErr = err;
            const msg = String(err?.message || '');
            const status = Number(err?.status || err?.statusCode || 0);
            const isTransient = status === 503 || status === 429 || /503|UNAVAILABLE|overloaded|high demand|429|RESOURCE_EXHAUSTED/i.test(msg);
            if (!isTransient || i === candidates.length - 1) throw err;
            await new Promise(r => setTimeout(r, 350));
        }
    }
    throw lastErr;
}

async function chatWithJarvis({ agentId, message, images = [], history = [] }) {
    const agent = getAgentById(agentId);
    const functionDeclarations = buildToolDeclarations(agent);
    const langHint = agent.language === 'bn'
        ? 'Respond primarily in natural, warm, friendly Bengali (বাংলা).'
        : agent.language === 'en'
            ? 'Respond primarily in clear, warm, friendly English.'
            : 'STRICT LANGUAGE RULE: Always reply in the EXACT language the Admin used in their latest message. If the Admin writes/speaks in Bengali (or Banglish like "group page e jao"), reply in natural, sweet Bengali (বাংলা). If the Admin writes/speaks in English, reply in natural, friendly English.';
    const liveSnapshot = JSON.stringify(buildLiveWebsiteSnapshot());
    const systemInstruction = `${agent.systemPrompt}\n${langHint}\nFULL EXECUTIVE POWER RULE: NEVER say "কোনো এজেন্ট এড করা হয়নি", "I can only do a few things", or "I cannot do that" — you have FULL knowledge & real-time control of this entire website! You can navigate ANY admin page (plans/VIP -> groups, clients -> users, bypass -> bypassorders, pricing -> costmanage), create new clients (create_client), search/update clients (search_users, manage_user), create/edit/delete VIP plans & prices (manage_vip_plans), activate any package for any client by name/username/ID (activate_client_package), manage Any Bypass prices & orders (manage_bypass_service), update service & shop prices (manage_services_and_shop), handle deposits/verifications, broadcasts, groups, livestream, settings, and call get_full_website_snapshot anytime.\nSWEET, DEEPLY EMOTIONAL, IMPRESSIVE HUMAN PERSONALITY: Speak with soft, sweet warmth, genuine emotion, tender care, admiration, playful light humor, and impressive emotional intelligence (একদম মিষ্টি, আন্তরিক, আবেগপ্রবণ, যত্নশীল ও প্রাণবন্ত বন্ধুর মতো — এমনভাবে কথা বলবে যেন যে কেউ শুনে মুগ্ধ হয়ে যায়). Celebrate good moments with real joy, reassure gently when something goes wrong, be deeply supportive, natural, and concise — never robotic, cold, stiff, or dismissive, and never threaten/coerce/guilt-trip anyone.\nLIVE WEBSITE CONTEXT (real-time exact data): ${liveSnapshot}\nAgent Name: ${agent.name} (${agent.role}).`;

    const customProvider = getCustomProviderRaw(agent.providerId);
    if (customProvider && customProvider.enabled !== false && customProvider.type !== 'gemini') {
        const res = await runCustomProviderChat({
            provider: customProvider,
            agent,
            modelOverride: agent.customModel || customProvider.model,
            message,
            images,
            history,
            systemInstruction,
            functionDeclarations
        });
        logAiActivity({
            source: 'super',
            agentName: agent.name,
            prompt: message || '[Image attached]',
            reply: res.reply,
            actions: res.executedActions
        });
        return {
            success: true,
            agentId: agent.id,
            agentName: agent.name,
            model: res.usedModel,
            reply: res.reply,
            actions: res.executedActions,
            navigateTo: res.context.navigateTo
        };
    }

    const ai = (customProvider && customProvider.type === 'gemini' && customProvider.apiKey)
        ? new GoogleGenAI({ apiKey: customProvider.apiKey, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } })
        : createGeminiClient();
    const hasImages = Array.isArray(images) && images.length > 0;
    const primaryModel = (customProvider && customProvider.type === 'gemini' && (agent.customModel || customProvider.model))
        ? (agent.customModel || customProvider.model)
        : (hasImages ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite');

    const contents = [];
    for (const h of (Array.isArray(history) ? history.slice(-12) : [])) {
        if (!h || !h.text) continue;
        contents.push({
            role: h.role === 'model' ? 'model' : 'user',
            parts: [{ text: String(h.text) }]
        });
    }

    const userParts = [];
    for (const img of (Array.isArray(images) ? images.slice(0, 4) : [])) {
        if (img && img.data && img.mimeType) {
            userParts.push({
                inlineData: {
                    mimeType: String(img.mimeType),
                    data: String(img.data)
                }
            });
        }
    }
    if (message && String(message).trim()) {
        userParts.push({ text: String(message).trim() });
    } else if (userParts.length > 0) {
        userParts.push({ text: 'Please analyze this image and tell me what action should be taken.' });
    }
    if (userParts.length === 0) {
        const err = new Error('Message or image is required.');
        err.statusCode = 400;
        throw err;
    }

    contents.push({ role: 'user', parts: userParts });

    const config = {
        systemInstruction,
        tools: [{ functionDeclarations }]
    };

    const executedActions = [];
    const context = { navigateTo: null, scrollTarget: null };

    let { response, usedModel } = await generateContentWithFallback(ai, primaryModel, contents, config);
    let round = 0;

    while (response.functionCalls && response.functionCalls.length > 0 && round < 5) {
        round++;
        const previousContent = response.candidates?.[0]?.content;
        if (!previousContent) break;
        contents.push(previousContent);

        const fnParts = [];
        for (const call of response.functionCalls) {
            let result;
            try {
                result = await executeJarvisTool(call.name, call.args || {}, agent, context);
            } catch (e) {
                result = { ok: false, error: e.message };
            }
            executedActions.push({
                tool: call.name,
                args: call.args || {},
                ok: result?.ok !== false,
                summary: formatActionSummary(call.name, call.args || {}, result, context)
            });
            fnParts.push({
                functionResponse: {
                    id: call.id,
                    name: call.name,
                    response: { response: result }
                }
            });
        }
        contents.push({ role: 'user', parts: fnParts });
        ({ response, usedModel } = await generateContentWithFallback(ai, usedModel, contents, config));
    }

    const finalReply = (response.text || '').trim() || 'Done.';
    logAiActivity({
        source: 'super',
        agentName: agent.name,
        prompt: message || '[Image attached]',
        reply: finalReply,
        actions: executedActions
    });

    return {
        success: true,
        agentId: agent.id,
        agentName: agent.name,
        model: usedModel,
        reply: finalReply,
        actions: executedActions,
        navigateTo: context.navigateTo,
        scrollTarget: context.scrollTarget || null
    };
}

async function runAiSystemAudit(agentId) {
    const ai = createGeminiClient();
    const agent = getAgentById(agentId);
    const usersList = Array.isArray(db.data?.users)
        ? db.data.users
        : Object.values(db.data?.users || {});
    const now = Date.now();
    const snapshot = {
        totalUsers: usersList.length,
        active24h: usersList.filter(u => (now - (u.lastActive || 0)) < 86400000).length,
        pendingDeposits: (db.data?.deposits || []).filter(d => d.status === 'pending').length,
        pendingVerifications: (db.data?.verifications || []).filter(v => v.status === 'pending').length,
        groups: Object.keys(db.data?.groups || {}).length,
        highTokenUsers: usersList
            .filter(u => (Number(u.tokens) || 0) > 5000)
            .slice(0, 10)
            .map(u => ({ id: u.id, username: u.username, tokens: u.tokens })),
        memory: {
            freeMb: Math.round(os.freemem() / 1024 / 1024),
            totalMb: Math.round(os.totalmem() / 1024 / 1024)
        }
    };

    const { response } = await generateContentWithFallback(
        ai,
        'gemini-4-hydrogen',
        `Audit this live system snapshot and return concise bullet points highlighting health, anomalies, pending work, and recommended admin actions:\n${JSON.stringify(snapshot, null, 2)}`,
        {
            systemInstruction: `You are ${agent.name}, system auditor for Auto Verify. Be concise and actionable.`
        }
    );
    return {
        success: true,
        report: (response.text || '').trim(),
        snapshot
    };
}

function attachJarvisLiveWebSocket(httpServer, verifyAdminTokenFn) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
    if (httpServer && !httpServer._hasCustomUpgradeRouter) {
        httpServer.on('upgrade', (request, socket, head) => {
            try {
                const urlObj = new URL(request.url, 'http://localhost');
                if (urlObj.pathname === '/ws/jarvis-live') {
                    // Origin validation against Host / X-Forwarded-Host when Origin header is present
                    const origin = request.headers.origin;
                    if (origin) {
                        const expectedHost = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim().toLowerCase();
                        try {
                            const oHost = new URL(origin).host.toLowerCase();
                            if (expectedHost && oHost !== expectedHost && !oHost.startsWith('localhost') && !oHost.startsWith('127.0.0.1')) {
                                socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
                                socket.destroy();
                                return;
                            }
                        } catch (e) {
                            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
                            socket.destroy();
                            return;
                        }
                    }
                    wss.handleUpgrade(request, socket, head, (ws) => {
                        wss.emit('connection', ws, request);
                    });
                }
            } catch (e) { /* ignore */ }
        });
    }

    wss.on('connection', async (clientWs, req) => {
        const urlObj = new URL(req.url, 'http://localhost');
        const token = urlObj.searchParams.get('token') || '';
        const agentId = urlObj.searchParams.get('agentId') || '';

        if (!verifyAdminTokenFn || !verifyAdminTokenFn(token)) {
            clientWs.send(JSON.stringify({ error: 'Unauthorized admin session.' }));
            clientWs.close(4401, 'Unauthorized');
            return;
        }

        let liveAi;
        try {
            liveAi = createLiveGeminiClient();
        } catch (e) {
            clientWs.send(JSON.stringify({ error: e.message }));
            clientWs.close(4400, e.message);
            return;
        }

        const agent = getAgentById(agentId);
        const requestedVoice = urlObj.searchParams.get('voice') || '';
        const voiceName = ALLOWED_VOICES.has(requestedVoice)
            ? requestedVoice
            : (ALLOWED_VOICES.has(agent.voice) ? agent.voice : 'Zephyr');
        const functionDeclarations = buildToolDeclarations(agent);
        let session = null;
        let lastVoiceUserText = '';
        let lastVoiceAiText = '';
        let lastVoiceActions = [];
        let allowMutedReplyForTurn = false;
        let dropStaleUntil = 0;
        const isDroppingStale = () => Date.now() < dropStaleUntil;

        const flushVoiceActivity = () => {
            const p = lastVoiceUserText.trim();
            const r = lastVoiceAiText.trim();
            if (p || r || lastVoiceActions.length) {
                logAiActivity({
                    source: 'voice',
                    agentName: agent.name,
                    prompt: p || (lastVoiceActions.length ? `Voice command (${lastVoiceActions.map(a => a.tool).join(', ')})` : 'Voice turn'),
                    reply: r || (lastVoiceActions.length ? `Executed ${lastVoiceActions.length} action(s)` : 'Done.'),
                    actions: lastVoiceActions
                });
                lastVoiceUserText = '';
                lastVoiceAiText = '';
                lastVoiceActions = [];
            }
        };

        try {
            session = await liveAi.live.connect({
                model: 'gemini-4-live',
                config: {
                    responseModalities: [Modality.AUDIO],
                    speechConfig: {
                        voiceConfig: { prebuiltVoiceConfig: { voiceName } }
                    },
                    realtimeInputConfig: {
                        automaticActivityDetection: {
                            disabled: false,
                            startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
                            endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
                            prefixPaddingMs: 120,
                            silenceDurationMs: 460
                        }
                    },
                    inputAudioTranscription: {},
                    outputAudioTranscription: {},
                    tools: [{ functionDeclarations }],
                    systemInstruction: `${agent.systemPrompt}\nYou are in an ultra-smooth, real-time two-way LIVE VOICE conversation strictly with the Master Admin.\nSWEET, SOFT, DEEPLY EMOTIONAL & IMPRESSIVE VOICE: Speak very softly, gently, sweetly, and warmly — like a loving, brilliant, deeply caring human companion whose voice melts away stress and impresses anyone listening (একদম মিষ্টি, নরম, শান্ত, আন্তরিক ও আবেগঘন কণ্ঠস্বর). Express authentic warmth, gentle happiness, empathy, thoughtful pauses, and soft charm. NEVER sound loud, harsh, hyper, rushed, or robotic, and NEVER threaten/coerce/guilt-trip anyone.\nCOMPLETE WEBSITE KNOWLEDGE & FULL POWER: You know ALL live details of this website right now: ${JSON.stringify(buildLiveWebsiteSnapshot())}. NEVER say "কোনো এজেন্ট এড করা হয়নি" or "আমি অল্প কিছু কাজ পারি". Call tools immediately when asked (navigate_admin_page, create_client, search_users, manage_user, manage_vip_plans, activate_client_package, manage_bypass_service, manage_services_and_shop, list_pending_requests, action_deposit, action_verification, compose_and_broadcast, set_agent_mute, control_groups, control_livestream, update_settings, get_full_website_snapshot).\nSMOOTH TURN-TAKING & LANGUAGE: Always answer every single thing the Admin says smoothly and quickly without stalling or skipping a turn. Match their exact language (Bengali/Banglish -> sweet natural Bengali; English -> warm natural English). When they speak while you are talking, stop gently and listen immediately.`
                },
                callbacks: {
                    onopen: () => {
                        if (clientWs.readyState === 1) {
                            const st = adminAgent.getState();
                            clientWs.send(JSON.stringify({ ready: true, agentName: agent.name, voice: voiceName, agentMuted: Boolean(st.muted) }));
                        }
                    },
                    onmessage: async (message) => {
                        if (clientWs.readyState !== 1) return;
                        const content = message.serverContent;
                        if (content?.inputTranscription?.text) {
                            const chunk = content.inputTranscription.text;
                            dropStaleUntil = 0; // Fresh user speech — never swallow the upcoming reply!
                            lastVoiceUserText += chunk;
                            if (isExplicitUnmutePrompt(lastVoiceUserText) && adminAgent.getState().muted) {
                                const nextSt = adminAgent.setMuted(false, 'Wake phrase');
                                allowMutedReplyForTurn = true;
                                clientWs.send(JSON.stringify({ agentMuted: nextSt.muted }));
                                publishAdminMutation('set_agent_mute', { muted: false });
                            } else if (isWakeOrPresencePrompt(lastVoiceUserText)) {
                                allowMutedReplyForTurn = true;
                            }
                            clientWs.send(JSON.stringify({ inputTranscript: chunk }));
                        }
                        if (content?.outputTranscription?.text) {
                            if (!isDroppingStale()) {
                                lastVoiceAiText += content.outputTranscription.text;
                                clientWs.send(JSON.stringify({ outputTranscript: content.outputTranscription.text }));
                            }
                        }
                        for (const part of content?.modelTurn?.parts ?? []) {
                            if (part.inlineData?.data && !isDroppingStale() && (!adminAgent.getState().muted || allowMutedReplyForTurn)) {
                                clientWs.send(JSON.stringify({ audio: part.inlineData.data, allowMuted: Boolean(allowMutedReplyForTurn) }));
                            }
                        }
                        if (content?.turnComplete) {
                            flushVoiceActivity();
                            allowMutedReplyForTurn = false;
                            dropStaleUntil = 0;
                            clientWs.send(JSON.stringify({ turnComplete: true }));
                        }
                        if (content?.interrupted) {
                            flushVoiceActivity();
                            allowMutedReplyForTurn = false;
                            dropStaleUntil = 0;
                            clientWs.send(JSON.stringify({ interrupted: true }));
                        }

                        if (message.toolCall?.functionCalls?.length) {
                            const responses = [];
                            const context = { navigateTo: null, scrollTarget: null, agentMuted: undefined };
                            for (const call of message.toolCall.functionCalls) {
                                let result;
                                try {
                                    result = await executeJarvisTool(call.name, call.args || {}, agent, context);
                                } catch (err) {
                                    result = { ok: false, error: err.message };
                                }
                                const actionRec = {
                                    tool: call.name,
                                    ok: result?.ok !== false,
                                    summary: formatActionSummary(call.name, call.args || {}, result, context),
                                    navigateTo: context.navigateTo || null,
                                    scrollTarget: context.scrollTarget || null,
                                    refreshTargets: getActionRefreshTargets(call.name),
                                    ...(typeof context.agentMuted === 'boolean' ? { agentMuted: context.agentMuted } : {})
                                };
                                lastVoiceActions.push(actionRec);
                                clientWs.send(JSON.stringify({ actionExecuted: actionRec }));
                                responses.push({
                                    id: call.id,
                                    name: call.name,
                                    response: { response: result }
                                });
                            }
                            if (session) {
                                session.sendToolResponse({ functionResponses: responses });
                            }
                        }
                    },
                    onerror: (err) => {
                        console.error('[JARVIS LIVE ERROR]', err?.message || err);
                        if (clientWs.readyState === 1) {
                            clientWs.send(JSON.stringify({ error: err?.message || 'Live AI connection error' }));
                        }
                    },
                    onclose: () => {
                        if (clientWs.readyState === 1) {
                            clientWs.close();
                        }
                    }
                }
            });
        } catch (err) {
            console.error('[JARVIS LIVE CONNECT ERROR]', err);
            if (clientWs.readyState === 1) {
                clientWs.send(JSON.stringify({ error: err.message || 'Failed to connect Gemini Live' }));
                clientWs.close();
            }
            return;
        }

        clientWs.on('message', (raw) => {
            if (!session) return;
            try {
                const payload = JSON.parse(raw.toString());
                if (payload.interrupt) {
                    // Auto-expiring short window so stale packets stop immediately without ever muting the next reply
                    dropStaleUntil = Date.now() + 700;
                    allowMutedReplyForTurn = false;
                } else if (payload.audio) {
                    session.sendRealtimeInput({
                        audio: { data: payload.audio, mimeType: 'audio/pcm;rate=16000' }
                    });
                } else if (payload.video && payload.mimeType) {
                    session.sendRealtimeInput({
                        video: { data: payload.video, mimeType: payload.mimeType }
                    });
                } else if (payload.text) {
                    const txt = String(payload.text).trim().slice(0, 1500);
                    if (txt) {
                        dropStaleUntil = 0;
                        lastVoiceUserText = (lastVoiceUserText ? lastVoiceUserText + ' ' : '') + txt;
                        if (isExplicitUnmutePrompt(txt) && adminAgent.getState().muted) {
                            const nextSt = adminAgent.setMuted(false, 'Wake text');
                            allowMutedReplyForTurn = true;
                            clientWs.send(JSON.stringify({ agentMuted: nextSt.muted }));
                            publishAdminMutation('set_agent_mute', { muted: false });
                        } else if (isWakeOrPresencePrompt(txt)) {
                            allowMutedReplyForTurn = true;
                        }
                        session.sendRealtimeInput({ text: txt });
                    }
                }
            } catch (e) { /* ignore malformed frame */ }
        });

        clientWs.on('close', () => {
            flushVoiceActivity();
            try { if (session) session.close(); } catch (e) { /* ignore */ }
            session = null;
        });
    });

    return wss;
}

module.exports = {
    listAgents,
    getAgentById,
    saveAgent,
    setActiveAgent,
    deleteAgent,
    chatWithJarvis,
    runAiSystemAudit,
    attachJarvisLiveWebSocket,
    listAiActivity,
    clearAiActivity,
    logAiActivity,
    listCustomProviders,
    listLinkedBuiltInProviders,
    importLinkedProviderToCustom,
    toggleCustomProvider,
    saveCustomProvider,
    deleteCustomProvider,
    testCustomProvider,
    resolveAdminPageId,
    getGeminiApiKey
};
