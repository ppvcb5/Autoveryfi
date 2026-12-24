/**
 * Admin-Only Private Conversational AI Agent
 *
 * Strictly obeys the Master Admin ONLY (verified upstream via isAdmin / requireAdminSession).
 * Powered server-side by @google/genai Interactions API (`gemini-helium`) with
 * function calling tools for:
 *  - Natural Bengali & English conversation
 *  - Self Mute / Unmute mode
 *  - Smart Targeted Broadcasting:
 *      * users_only     -> registered bot users ONLY (never groups/channels)
 *      * all_chats      -> all connected channels & groups ONLY
 *      * specific_chats -> fuzzy-matched named channels/groups ONLY
 *  - Free Live Stream Music & Voice-Chat Control via services/livestream-bridge.js
 *    (Pyrogram + PyTgCalls + yt-dlp)
 *  - Voice-note transcription via `gemini-3.5-transcribe` (`apiVersion: "v1beta"`)
 */

const { GoogleGenAI } = require('@google/genai');
const db = require('../db');
const livestreamBridge = require('./livestream-bridge');

const AGENT_MODEL = 'gemini-helium';
const TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
const TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const MAX_HISTORY_ITEMS = 24;
const MAX_TOOL_ROUNDS = 5;

let _aiClient = null;
let _audioAiClient = null;
let _lastKeyUsed = '';

// Bounded in-memory conversation transcript shared by Admin DM & Admin Panel
const _conversationHistory = [];

function getGeminiClient() {
    const key = String(process.env.GEMINI_API_KEY || '').trim();
    if (!key) return null;
    if (!_aiClient || _lastKeyUsed !== key) {
        _lastKeyUsed = key;
        _aiClient = new GoogleGenAI({
            apiKey: key,
            httpOptions: {
                headers: { 'User-Agent': 'aistudio-build' }
            }
        });
        _audioAiClient = new GoogleGenAI({
            apiKey: key,
            apiVersion: 'v1beta',
            httpOptions: {
                headers: { 'User-Agent': 'aistudio-build' }
            }
        });
    }
    return _aiClient;
}

function getAudioGeminiClient() {
    getGeminiClient();
    return _audioAiClient;
}

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function ensureAgentState() {
    if (!db.data.adminSettings) db.data.adminSettings = {};
    if (!db.data.adminSettings.agentState) {
        db.data.adminSettings.agentState = {
            muted: false,
            activeChatId: null,
            activeChatTitle: '',
            updatedAt: Date.now()
        };
    }
    return db.data.adminSettings.agentState;
}

function getState() {
    return { ...ensureAgentState() };
}

function setMuted(muted, reason = '') {
    const st = ensureAgentState();
    st.muted = Boolean(muted);
    st.updatedAt = Date.now();
    db.save();
    if (typeof db.logActivity === 'function') {
        db.logActivity(
            'agent_mute',
            st.muted
                ? `AI Agent muted by Admin${reason ? ` (${reason})` : ''}`
                : `AI Agent unmuted by Admin${reason ? ` (${reason})` : ''}`,
            {}
        );
    }
    return getState();
}

function setActiveLiveChat(chatId, chatTitle = '') {
    const st = ensureAgentState();
    st.activeChatId = chatId ? String(chatId) : null;
    st.activeChatTitle = String(chatTitle || '');
    st.updatedAt = Date.now();
    db.save();
}

function clearActiveLiveChat(chatId) {
    const st = ensureAgentState();
    if (!chatId || String(st.activeChatId) === String(chatId)) {
        st.activeChatId = null;
        st.activeChatTitle = '';
        st.updatedAt = Date.now();
        db.save();
    }
}

function getHistory() {
    return _conversationHistory.slice(-MAX_HISTORY_ITEMS);
}

function clearHistory() {
    _conversationHistory.length = 0;
    return true;
}

function pushHistory(role, text, actions = []) {
    if (!text) return;
    _conversationHistory.push({
        role,
        text: String(text).slice(0, 2000),
        actions: Array.isArray(actions) ? actions.slice(0, 8) : [],
        timestamp: Date.now()
    });
    if (_conversationHistory.length > MAX_HISTORY_ITEMS) {
        _conversationHistory.splice(0, _conversationHistory.length - MAX_HISTORY_ITEMS);
    }
}

// Explicit unmute phrases allowed while agent is muted (Admin ONLY)
const UNMUTE_REGEX = /(?:^|\s)(?:\/unmuteagent|\/agentunmute|\/unmute|unmute|আনমিউট|মিউট\s*খোলো|মিউট\s*খুলে\s*দাও|আবার\s*কথা\s*বলো|কথা\s*বলো|অন\s*হও|চালু\s*হও|wake\s*up|speak\s*now)(?:$|\s|[.!,?।])/i;

// Explicit mute phrases (used as fast check in groups if needed)
const MUTE_REGEX = /(?:^|\s)(?:\/muteagent|\/agentmute|\/mute|মিউট\s*হয়ে\s*থাকো|মিউট\s*হয়ে\s*থাকো|মিউট\s*হও|চুপ\s*থাকো|নীরব\s*থাকো|কথা\s*বলো\s*না|mute\s*yourself|be\s*quiet|stay\s*muted)(?:$|\s|[.!,?।])/i;

function isUnmutePhrase(text) {
    return UNMUTE_REGEX.test(String(text || '').trim());
}

function isMutePhrase(text) {
    return MUTE_REGEX.test(String(text || '').trim());
}

function normalizeMatchText(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/^@+/, '')
        .replace(/[^a-z0-9\u0980-\u09ff]+/g, ' ')
        .trim();
}

function getConnectedChats() {
    const groups = typeof db.getGroups === 'function' ? db.getGroups() : Object.values(db.data?.groups || {});
    return groups
        .filter(g => g && g.id)
        .map(g => ({
            id: String(g.id),
            title: String(g.title || g.id),
            username: g.username ? String(g.username).replace(/^@+/, '') : '',
            type: String(g.type || 'group'),
            memberCount: Number(g.memberCount || 0)
        }));
}

function findChatsByNames(names = []) {
    const all = getConnectedChats();
    const matched = [];
    const matchedIds = new Set();
    const unmatched = [];

    for (const rawName of names) {
        const needleRaw = String(rawName || '').trim();
        if (!needleRaw) continue;
        const needle = normalizeMatchText(needleRaw);
        const hits = all.filter(c => {
            if (c.id === needleRaw || (needleRaw.startsWith('@') && c.username.toLowerCase() === needleRaw.slice(1).toLowerCase())) {
                return true;
            }
            const titleNorm = normalizeMatchText(c.title);
            const userNorm = normalizeMatchText(c.username);
            if (!needle) return false;
            return titleNorm.includes(needle) || needle.includes(titleNorm) || (userNorm && (userNorm.includes(needle) || needle.includes(userNorm)));
        });

        if (hits.length > 0) {
            for (const h of hits) {
                if (!matchedIds.has(h.id)) {
                    matchedIds.add(h.id);
                    matched.push(h);
                }
            }
        } else {
            unmatched.push(needleRaw);
        }
    }

    return { matched, unmatched };
}

function getUniqueRegisteredUserIds() {
    const users = typeof db.getUsers === 'function' ? db.getUsers() : Object.values(db.data?.users || {});
    const ids = new Set();
    for (const u of users) {
        if (!u) continue;
        const raw = u.id || u.telegramId || u.userId;
        if (!raw) continue;
        const idStr = String(raw).trim();
        // Users strictly have positive numeric Telegram IDs (never groups/channels)
        if (/^\d+$/.test(idStr) && idStr.length >= 5) {
            ids.add(idStr);
        }
    }
    return Array.from(ids);
}

// Convert simple markdown-like formatting returned by AI into safe Telegram HTML
function sanitizeBroadcastHtml(rawMessage) {
    let text = String(rawMessage || '').trim();
    // Allow intentional safe tags; escape everything else first
    text = text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    // Restore basic Telegram-supported formatting tags
    text = text
        .replace(/&lt;(\/?(?:b|i|u|s|code|pre|blockquote))&gt;/gi, '<$1>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    return text;
}

const AGENT_TOOLS = [
    {
        type: 'function',
        name: 'set_agent_mute',
        description: 'Mute or unmute yourself (the Admin AI Agent). When muted, you stay silent except to listen for the Admin telling you to unmute.',
        parameters: {
            type: 'object',
            properties: {
                muted: {
                    type: 'boolean',
                    description: 'true to mute yourself and stay silent, false to unmute and resume responding.'
                },
                reason: {
                    type: 'string',
                    description: 'Short optional reason for muting/unmuting.'
                }
            },
            required: ['muted']
        }
    },
    {
        type: 'function',
        name: 'list_connected_chats',
        description: 'List all connected Telegram channels and groups managed by this bot so you know their exact names, usernames, types, and IDs.',
        parameters: {
            type: 'object',
            properties: {}
        }
    },
    {
        type: 'function',
        name: 'compose_and_broadcast',
        description: 'Compose and send a beautifully formatted Telegram HTML broadcast message to the exact target scope requested by the Admin. Use "users_only" when Admin asks to send ONLY to bot users, "all_chats" when Admin asks to post in ALL connected channels and groups, or "specific_chats" when Admin names specific channels/groups.',
        parameters: {
            type: 'object',
            properties: {
                scope: {
                    type: 'string',
                    enum: ['users_only', 'all_chats', 'specific_chats'],
                    description: 'Target audience: users_only (strictly DM registered users), all_chats (all connected channels & groups), or specific_chats (only matched targetNames).'
                },
                targetNames: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'List of channel/group names, usernames, or IDs when scope is "specific_chats".'
                },
                message: {
                    type: 'string',
                    description: 'The polished, engaging broadcast message in the Admin\'s language (Bengali or English). Safe HTML tags like <b>, <i>, <code> are supported.'
                },
                pin: {
                    type: 'boolean',
                    description: 'Optional: pin the posted message in groups/channels if Admin asked to pin it.'
                }
            },
            required: ['scope', 'message']
        }
    },
    {
        type: 'function',
        name: 'control_livestream',
        description: 'Control the Telegram Live Stream / Voice Chat music assistant (powered by free Pyrogram + PyTgCalls + yt-dlp). Supports joining a live chat, playing music by song name or URL, queueing, pausing, resuming, stopping, or checking worker status.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['join', 'play', 'queue', 'pause', 'resume', 'stop', 'status'],
                    description: 'The livestream action to perform.'
                },
                query: {
                    type: 'string',
                    description: 'Song name, artist, or YouTube/direct audio URL (used for play or queue).'
                },
                targetChat: {
                    type: 'string',
                    description: 'Optional group/channel name, username, or ID. Defaults to the current group or active live stream chat.'
                }
            },
            required: ['action']
        }
    }
];

async function executeToolCall(call, ctx = {}) {
    const bot = ctx.bot || global.botInstance || null;
    const args = (call && call.arguments && typeof call.arguments === 'object') ? call.arguments : {};
    const name = call?.name;

    if (name === 'set_agent_mute') {
        const nextMuted = Boolean(args.muted);
        const state = setMuted(nextMuted, args.reason || '');
        return {
            ok: true,
            muted: state.muted,
            message: state.muted ? 'Agent is now muted.' : 'Agent is now unmuted and active.'
        };
    }

    if (name === 'list_connected_chats') {
        const chats = getConnectedChats();
        const userCount = getUniqueRegisteredUserIds().length;
        return {
            ok: true,
            connectedChatsCount: chats.length,
            registeredUsersCount: userCount,
            chats
        };
    }

    if (name === 'compose_and_broadcast') {
        return await executeBroadcastTool(args, bot);
    }

    if (name === 'control_livestream') {
        const action = String(args.action || 'status').toLowerCase();
        const gmSettings = db.data?.adminSettings?.groupManagement || {};
        const agentState = ensureAgentState();

        // Check worker health first for honest diagnostics
        if (action === 'status') {
            const h = await livestreamBridge.health();
            return {
                ok: true,
                activeChatId: agentState.activeChatId,
                activeChatTitle: agentState.activeChatTitle,
                credentialsConfigured: Boolean(gmSettings.userbotApiId && gmSettings.userbotApiHash && gmSettings.userbotSessionString),
                worker: h
            };
        }

        // Resolve target chat ID
        let targetChatId = null;
        let targetChatTitle = '';
        if (args.targetChat) {
            const found = findChatsByNames([args.targetChat]);
            if (found.matched.length > 0) {
                targetChatId = found.matched[0].id;
                targetChatTitle = found.matched[0].title;
            } else {
                const parsed = livestreamBridge.parseChatId(args.targetChat);
                if (parsed !== null) {
                    targetChatId = String(parsed);
                    targetChatTitle = targetChatId;
                }
            }
        } else if (ctx.contextChatId && String(ctx.contextChatId).startsWith('-')) {
            targetChatId = String(ctx.contextChatId);
            targetChatTitle = ctx.contextChatTitle || targetChatId;
        } else if (agentState.activeChatId) {
            targetChatId = String(agentState.activeChatId);
            targetChatTitle = agentState.activeChatTitle || targetChatId;
        } else {
            const fallbackGroups = getConnectedChats().filter(c => c.id.startsWith('-'));
            if (fallbackGroups.length > 0) {
                targetChatId = fallbackGroups[0].id;
                targetChatTitle = fallbackGroups[0].title;
            }
        }

        const numericChatId = livestreamBridge.parseChatId(targetChatId);
        if (numericChatId === null) {
            return {
                ok: false,
                error: 'No numeric Telegram group/channel ID found for livestream control. Please specify a group/channel or start a live stream first.'
            };
        }

        const credsOk = Boolean(gmSettings.userbotApiId && gmSettings.userbotApiHash && gmSettings.userbotSessionString);
        if (!credsOk) {
            return {
                ok: false,
                error: 'Live Stream Userbot credentials (App API ID, API Hash, Session String) are not configured yet in Groups & Moderation settings.',
                targetChat: targetChatTitle || targetChatId
            };
        }

        let endpoint = '/status';
        let payload = { chatId: numericChatId };

        if (action === 'join') {
            endpoint = '/join';
        } else if (action === 'play') {
            const q = String(args.query || '').trim();
            if (!q) return { ok: false, error: 'Song name or YouTube/audio URL is required to play music.' };
            endpoint = '/play';
            payload = {
                chatId: numericChatId,
                url: q,
                title: q,
                requestedBy: 'Admin AI Agent'
            };
        } else if (action === 'queue') {
            const q = String(args.query || '').trim();
            if (!q) return { ok: false, error: 'Song name or URL is required to queue.' };
            endpoint = '/queue';
            payload = {
                chatId: numericChatId,
                url: q,
                title: q,
                requestedBy: 'Admin AI Agent'
            };
        } else if (action === 'pause') {
            endpoint = '/pause';
        } else if (action === 'resume') {
            endpoint = '/resume';
        } else if (action === 'stop') {
            endpoint = '/stop';
        } else {
            return { ok: false, error: `Unknown livestream action: ${action}` };
        }

        const result = await livestreamBridge.call(endpoint, payload, gmSettings);
        if (typeof db.logActivity === 'function') {
            db.logActivity(
                'agent_livestream',
                `AI Agent livestream [${action}] ${args.query ? `"${args.query}" ` : ''}in ${targetChatTitle || targetChatId}: ${result?.ok ? 'OK' : (result?.message || 'failed')}`,
                { chatId: targetChatId, chatTitle: targetChatTitle }
            );
        }
        return {
            ...result,
            targetChat: targetChatTitle || targetChatId,
            action
        };
    }

    return { ok: false, error: `Unknown tool: ${name}` };
}

function buildSystemInstruction(ctx = {}) {
    const st = ensureAgentState();
    const chats = getConnectedChats();
    const userCount = getUniqueRegisteredUserIds().length;
    const gmSettings = db.data?.adminSettings?.groupManagement || {};
    const credsReady = Boolean(gmSettings.userbotApiId && gmSettings.userbotApiHash && gmSettings.userbotSessionString);

    const chatListText = chats.length > 0
        ? chats.map(c => `- "${c.title}" (${c.type}, id: ${c.id}${c.username ? `, @${c.username}` : ''})`).join('\n')
        : '(none connected yet)';

    const recentContext = _conversationHistory.slice(-10)
        .map(h => `${h.role === 'admin' ? 'Admin' : 'Agent'}: ${h.text}`)
        .join('\n');

    return [
        'You are the PRIVATE, ADMIN-ONLY AI Agent and Live Assistant for this Telegram Mother Bot ("Autos Verify").',
        'STRICT AUTHORITY RULE: You obey ONLY the Master Admin. You never listen to or act for ordinary users.',
        'LANGUAGE & TONE: Reply naturally like a smart, friendly, capable live human assistant in the same language the Admin uses (usually Bengali). Keep replies concise, crisp, and action-oriented.',
        '',
        'CURRENT LIVE STATUS:',
        `- Agent Muted: ${st.muted ? 'YES' : 'NO'}`,
        `- Active Live Stream Chat: ${st.activeChatId ? `${st.activeChatTitle || st.activeChatId} (${st.activeChatId})` : 'None currently detected'}`,
        `- Registered Bot Users (for users_only broadcasts): ${userCount}`,
        `- Current Chat Context: ${ctx.contextChatTitle ? `${ctx.contextChatTitle} (${ctx.contextChatId || 'DM'})` : 'Private Admin DM / Admin Panel'}`,
        `- Livestream Music Userbot Credentials Configured: ${credsReady ? 'YES' : 'NO'}`,
        '',
        'CONNECTED CHANNELS & GROUPS:',
        chatListText,
        '',
        'CAPABILITIES & TOOL RULES:',
        '1. BROADCASTING (`compose_and_broadcast`):',
        '   - If Admin says "শুধু ইউজারকে পাঠাও" / "only users" -> use scope: "users_only".',
        '   - If Admin says "সকল চ্যানেল এবং গ্রুপে পোস্ট করো" / "all channels and groups" -> use scope: "all_chats".',
        '   - If Admin names specific channels/groups -> use scope: "specific_chats" with targetNames matching their names.',
        '   - ALWAYS compose a polished, attractive, well-structured message from the Admin\'s brief instructions before sending it.',
        '   - After broadcasting, clearly report exact sentCount, failedCount, targets, and any unmatched names.',
        '2. MUTE / UNMUTE (`set_agent_mute`):',
        '   - If Admin tells you to stay muted / চুপ থাকো / মিউট হয়ে থাকো -> call `set_agent_mute({ muted: true })` and politely confirm you are now muted.',
        '   - If Admin tells you to unmute / কথা বলো -> call `set_agent_mute({ muted: false })`.',
        '3. LIVE STREAM MUSIC & VOICE CHAT (`control_livestream`):',
        '   - If Admin says "গান প্লে করো [song name / link]" -> call `control_livestream({ action: "play", query: "..." })`.',
        '   - Supports join, play, queue, pause, resume, stop, status.',
        '   - HONESTY RULE: Never pretend a song played or joined if the tool returns ok: false. Clearly explain what is missing (e.g., Userbot session credentials or Python worker packages like pyrogram/pytgcalls/yt-dlp) and how to enable it.',
        '4. Never invent tool outputs or claim an action happened without actually calling the tool.',
        recentContext ? `\nRECENT CONVERSATION CONTEXT:\n${recentContext}` : ''
    ].join('\n');
}

/**
 * Transcribe a Telegram voice note or uploaded audio buffer via Gemini (`gemini-3.5-transcribe`).
 */
async function transcribeVoiceBuffer(audioBuffer, mimeType = 'audio/ogg') {
    const audioAi = getAudioGeminiClient();
    if (!audioAi) {
        return { ok: false, error: 'GEMINI_API_KEY কনফিগার করা নেই।' };
    }
    try {
        const interaction = await audioAi.interactions.create({
            model: TRANSCRIBE_MODEL,
            input: [
                {
                    type: 'audio',
                    data: Buffer.from(audioBuffer).toString('base64'),
                    mime_type: mimeType || 'audio/ogg'
                },
                {
                    type: 'text',
                    text: 'Transcribe this Bengali or English voice command accurately. Return only the spoken text.'
                }
            ],
            store: false
        });
        const text = String(interaction?.output_text || '').trim();
        if (!text) return { ok: false, error: 'ভয়েস মেসেজে কোনো কথা শনাক্ত হয়নি।' };
        return { ok: true, text };
    } catch (err) {
        console.error('[ADMIN AGENT] Voice transcription error:', err.message);
        return { ok: false, error: `ভয়েস ট্রান্সক্রাইব ব্যর্থ হয়েছে: ${err.message}` };
    }
}

/**
 * Handle an instruction or message strictly from the Master Admin.
 * Returns { skipped, muted, reply, actions, state }
 */
async function handleMessage(rawText, ctx = {}) {
    const text = String(rawText || '').trim();
    if (!text) {
        return { skipped: true, reason: 'empty', state: getState() };
    }

    const st = ensureAgentState();

    // 1. If muted, ONLY respond to an explicit Admin unmute command
    if (st.muted) {
        if (isUnmutePhrase(text)) {
            const nextState = setMuted(false, 'Admin unmute command');
            const reply = 'জি বস, আমি আবার আনমিউট হয়েছি! এখন আপনার যেকোনো নির্দেশ শুনতে ও কাজ করতে প্রস্তুত। 🎙️';
            pushHistory('admin', text);
            pushHistory('agent', reply, [{ tool: 'set_agent_mute', ok: true, muted: false }]);
            return { skipped: false, muted: false, reply, actions: [{ tool: 'set_agent_mute', ok: true, muted: false }], state: nextState };
        }
        return { skipped: true, muted: true, reason: 'agent_muted', state: getState() };
    }

    // 2. Fast deterministic mute check if Admin sends exact /muteagent command
    if (/^\/(?:muteagent|agentmute)$/i.test(text)) {
        const nextState = setMuted(true, 'Admin command');
        const reply = 'জি বস, আমি মিউট হয়ে গেলাম। এখন থেকে চুপ থাকবো—শুধু আপনি "আনমিউট" বা "কথা বলো" বললে আবার সাড়া দেবো। 🔇';
        pushHistory('admin', text);
        pushHistory('agent', reply, [{ tool: 'set_agent_mute', ok: true, muted: true }]);
        return { skipped: false, muted: true, reply, actions: [{ tool: 'set_agent_mute', ok: true, muted: true }], state: nextState };
    }

    // 3. Call Gemini Interactions API (`gemini-helium`) with tool-calling loop
    const ai = getGeminiClient();
    if (!ai) {
        const errReply = '⚠️ AI Agent চালু করতে সার্ভারে <code>GEMINI_API_KEY</code> সেট করা নেই। অনুগ্রহ করে এনভায়রনমেন্ট ভেরিয়েবল চেক করুন।';
        return { skipped: false, error: 'missing_api_key', reply: errReply, actions: [], state: getState() };
    }

    const systemInstruction = buildSystemInstruction(ctx);
    const executedActions = [];

    try {
        let interaction = await ai.interactions.create({
            model: AGENT_MODEL,
            system_instruction: systemInstruction,
            input: text,
            tools: AGENT_TOOLS
        });

        let round = 0;
        while (round < MAX_TOOL_ROUNDS) {
            const functionCalls = (interaction.steps || []).filter(step => step && step.type === 'function_call');
            if (functionCalls.length === 0) break;

            const resultSteps = [];
            for (const call of functionCalls) {
                let output;
                try {
                    output = await executeToolCall(call, ctx);
                } catch (toolErr) {
                    output = { ok: false, error: toolErr.message || 'Tool execution error' };
                }
                executedActions.push({
                    tool: call.name,
                    args: call.arguments || {},
                    ok: Boolean(output?.ok),
                    summary: output?.error || output?.message || (output?.sentCount !== undefined ? `Sent ${output.sentCount}/${output.totalTargets}` : 'done')
                });
                resultSteps.push({
                    type: 'function_result',
                    call_id: call.id,
                    name: call.name,
                    result: JSON.stringify(output)
                });
            }

            interaction = await ai.interactions.create({
                model: AGENT_MODEL,
                system_instruction: systemInstruction,
                previous_interaction_id: interaction.id,
                input: resultSteps,
                tools: AGENT_TOOLS
            });
            round++;
        }

        const reply = String(interaction?.output_text || '').trim() || 'জি বস, আপনার নির্দেশটি সম্পন্ন হয়েছে।';
        pushHistory('admin', text);
        pushHistory('agent', reply, executedActions);

        return {
            skipped: false,
            muted: getState().muted,
            reply,
            actions: executedActions,
            state: getState()
        };
    } catch (err) {
        console.error('[ADMIN AGENT] Gemini error:', err.message);
        const errReply = `⚠️ AI Agent এই মুহূর্তে উত্তর দিতে পারছে না: ${escapeHtml(err.message || 'upstream error')}`;
        return {
            skipped: false,
            error: err.message,
            reply: errReply,
            actions: executedActions,
            state: getState()
        };
    }
}

async function getDiagnostics() {
    const gmSettings = db.data?.adminSettings?.groupManagement || {};
    const worker = await livestreamBridge.health().catch(e => ({ ok: false, workerUp: false, message: e.message }));
    return {
        geminiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
        model: AGENT_MODEL,
        transcribeModel: TRANSCRIBE_MODEL,
        state: getState(),
        connectedChatsCount: getConnectedChats().length,
        registeredUsersCount: getUniqueRegisteredUserIds().length,
        livestream: {
            credentialsConfigured: Boolean(gmSettings.userbotApiId && gmSettings.userbotApiHash && gmSettings.userbotSessionString),
            workerUp: Boolean(worker?.workerUp),
            stackInstalled: Boolean(worker?.stack?.installed),
            pyrogramReady: Boolean(worker?.pyrogramReady),
            pytgcallsReady: Boolean(worker?.pytgcallsReady),
            ffmpeg: Boolean(worker?.ffmpeg),
            ytDlp: Boolean(worker?.ytDlp),
            message: worker?.message || worker?.lastError || ''
        },
        history: getHistory()
    };
}

async function executeBroadcastTool(args = {}, botOverride = null) {
    const bot = botOverride || global.botInstance || null;
    if (!bot || typeof bot.sendMessage !== 'function') {
        return { ok: false, error: 'Telegram bot instance is not currently connected.' };
    }
    const scope = args.scope;
    const formattedHtml = sanitizeBroadcastHtml(args.message);
    const shouldPin = Boolean(args.pin);
    if (!formattedHtml) {
        return { ok: false, error: 'Broadcast message cannot be empty.' };
    }

    let targetIds = [];
    let targetLabels = [];
    let unmatchedNames = [];

    if (scope === 'users_only') {
        targetIds = getUniqueRegisteredUserIds();
        targetLabels = [`${targetIds.length} registered users`];
        if (targetIds.length === 0) {
            return { ok: false, error: 'No registered bot users found to broadcast to.' };
        }
    } else if (scope === 'all_chats') {
        const chats = getConnectedChats();
        targetIds = chats.map(c => c.id);
        targetLabels = chats.map(c => `${c.title} (${c.type})`);
        if (targetIds.length === 0) {
            return { ok: false, error: 'No connected channels or groups found.' };
        }
    } else if (scope === 'specific_chats') {
        const requested = Array.isArray(args.targetNames) ? args.targetNames : [];
        if (requested.length === 0) {
            return { ok: false, error: 'Please specify at least one channel or group name.' };
        }
        const res = findChatsByNames(requested);
        targetIds = res.matched.map(c => c.id);
        targetLabels = res.matched.map(c => `${c.title} (${c.type})`);
        unmatchedNames = res.unmatched;
        if (targetIds.length === 0) {
            return {
                ok: false,
                error: 'No connected channel/group matched the requested names.',
                unmatchedNames,
                availableChats: getConnectedChats().map(c => c.title)
            };
        }
    } else {
        return { ok: false, error: `Invalid broadcast scope: ${scope}` };
    }

    let sentCount = 0;
    let failedCount = 0;
    const errors = [];

    for (const tid of targetIds) {
        try {
            const sent = await bot.sendMessage(tid, formattedHtml, {
                parse_mode: 'HTML',
                disable_web_page_preview: true
            });
            sentCount++;
            if (shouldPin && scope !== 'users_only' && sent?.message_id) {
                await bot.pinChatMessage(tid, sent.message_id, { disable_notification: true }).catch(() => {});
            }
        } catch (err) {
            failedCount++;
            if (errors.length < 5) {
                errors.push(`${tid}: ${err.message || 'failed'}`);
            }
        }
        if (targetIds.length > 1) {
            await new Promise(r => setTimeout(r, 35));
        }
    }

    if (typeof db.logActivity === 'function') {
        db.logActivity(
            'agent_broadcast',
            `AI Agent broadcast [${scope}]: sent ${sentCount}/${targetIds.length}` + (failedCount ? `, failed ${failedCount}` : ''),
            { chatTitle: scope === 'users_only' ? 'Registered Users Only' : targetLabels.slice(0, 3).join(', ') }
        );
    }

    return {
        ok: sentCount > 0,
        scope,
        totalTargets: targetIds.length,
        sentCount,
        failedCount,
        targets: targetLabels.slice(0, 20),
        unmatchedNames,
        sampleErrors: errors,
        sentPreview: String(args.message || '').slice(0, 300)
    };
}

/**
 * Generate a spoken WAV voice reply for two-way Telegram voice conversation (`gemini-3.8-flash-lite-tts`).
 */
async function synthesizeVoiceReply(rawText, voiceName = 'Zephyr') {
    const audioAi = getAudioGeminiClient();
    if (!audioAi) return { ok: false, error: 'GEMINI_API_KEY missing' };
    const cleanText = String(rawText || '')
        .replace(/<[^>]+>/g, '')
        .replace(/\*\*|\*/g, '')
        .replace(/`+/g, '')
        .trim()
        .slice(0, 1200);
    if (!cleanText) return { ok: false, error: 'Empty reply text' };

    try {
        const interaction = await audioAi.interactions.create({
            model: TTS_MODEL,
            input: [
                {
                    type: 'text',
                    text: cleanText,
                    annotations: [
                        {
                            type: 'speech_metadata',
                            style: 'Natural, warm, crisp personal live voice assistant'
                        }
                    ]
                }
            ],
            response_format: { type: 'audio' },
            generation_config: {
                speech_config: [
                    {
                        voice: ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(voiceName) ? voiceName : 'Zephyr'
                    }
                ]
            },
            store: false
        });
        const audio = interaction?.output_audio;
        if (audio?.data) {
            return { ok: true, buffer: Buffer.from(audio.data, 'base64'), mimeType: 'audio/wav' };
        }
        return { ok: false, error: 'No audio returned' };
    } catch (err) {
        console.error('[ADMIN AGENT] TTS error:', err.message);
        return { ok: false, error: err.message };
    }
}

module.exports = {
    handleMessage,
    executeBroadcastTool,
    transcribeVoiceBuffer,
    synthesizeVoiceReply,
    getState,
    setMuted,
    setActiveLiveChat,
    clearActiveLiveChat,
    getHistory,
    clearHistory,
    getDiagnostics,
    getConnectedChats,
    findChatsByNames,
    getUniqueRegisteredUserIds,
    isUnmutePhrase,
    isMutePhrase
};
