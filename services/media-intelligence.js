const axios = require('axios');
const { GoogleGenAI } = require('@google/genai');
const db = require('../db');
const config = require('../config');
const videoDownloaderService = require('./video-downloader');

let jarvisAgent = null;
try {
    jarvisAgent = require('./jarvis-agent');
} catch {}

const COUNTRY_GUIDES = {
    BD: {
        name: 'Bangladesh',
        code: 'BD',
        tz: 'BST (UTC+6)',
        peakTime: '4:00 PM – 10:30 PM BST',
        langHint: 'Bangla + English (Banglish hook + clear Bangla/English CTA)',
        tips: 'Combine scroll-stopping English/Bangla hooks in the first 2 seconds with clean subtitles. Evening traffic surges between 5:30 PM and 10:30 PM BST across Facebook Reels, TikTok, and YouTube Shorts.'
    },
    US: {
        name: 'United States',
        code: 'US',
        tz: 'EST/PST',
        peakTime: '12:00 PM – 3:00 PM & 6:00 PM – 9:30 PM EST',
        langHint: 'Punchy US English with high-CPM curiosity hooks',
        tips: 'Prioritize 3-second retention hooks, crisp captions, and searchable long-tail phrases to capture US browse & suggested feeds for higher RPM.'
    },
    GB: {
        name: 'United Kingdom',
        code: 'GB',
        tz: 'GMT/BST',
        peakTime: '5:00 PM – 8:30 PM GMT',
        langHint: 'UK English, conversational storytelling tone',
        tips: 'Short, witty intros with bold contrast text overlays and community question CTAs drive strong UK share velocity.'
    },
    IN: {
        name: 'India',
        code: 'IN',
        tz: 'IST (UTC+5:30)',
        peakTime: '3:30 PM – 9:30 PM IST',
        langHint: 'Hindi/Regional + English mix for pan-India reach',
        tips: 'High-energy storytelling paired with regional trending tags works best during late-afternoon commute and prime evening hours.'
    },
    SA: {
        name: 'Saudi Arabia',
        code: 'SA',
        tz: 'AST (UTC+3)',
        peakTime: '6:00 PM – 11:30 PM AST',
        langHint: 'Modern Arabic + English hybrid keywords',
        tips: 'Prime evening engagement in Saudi Arabia peaks late evening; pair bold visual hooks with Arabic + English discovery hashtags.'
    },
    AE: {
        name: 'United Arab Emirates',
        code: 'AE',
        tz: 'GST (UTC+4)',
        peakTime: '6:30 PM – 11:00 PM GST',
        langHint: 'English + Arabic luxury/lifestyle framing',
        tips: 'High-income GCC traffic engages strongly with crisp HD thumbnails and concise value-first descriptions.'
    },
    MY: {
        name: 'Malaysia',
        code: 'MY',
        tz: 'MYT (UTC+8)',
        peakTime: '6:00 PM – 10:00 PM MYT',
        langHint: 'English + Bahasa Melayu bilingual tags',
        tips: 'Bilingual Bahasa Melayu + English hashtags unlock both local Malay For-You feeds and broader SEA traffic.'
    },
    SG: {
        name: 'Singapore',
        code: 'SG',
        tz: 'SGT (UTC+8)',
        peakTime: '7:00 PM – 10:30 PM SGT',
        langHint: 'Crisp English with fast-paced value hooks',
        tips: 'Clean minimalist titles with immediate value takeaways perform best during weekday evening commute hours.'
    },
    DE: {
        name: 'Germany',
        code: 'DE',
        tz: 'CET (UTC+1)',
        peakTime: '4:30 PM – 8:30 PM CET',
        langHint: 'German/English structured informational framing',
        tips: 'Structured titles and clear topic keywords outperform clickbait in DACH search and browse recommendations.'
    },
    RU: {
        name: 'Russia',
        code: 'RU',
        tz: 'MSK (UTC+3)',
        peakTime: '5:00 PM – 10:00 PM MSK',
        langHint: 'Russian/English engaging hook & pinned poll CTA',
        tips: 'Encourage active comment discussions with a pinned prompt right at upload.'
    },
    CA: {
        name: 'Canada',
        code: 'CA',
        tz: 'EST/PST',
        peakTime: '12:30 PM – 3:00 PM & 6:30 PM – 9:00 PM EST',
        langHint: 'North American English with high-retention hooks',
        tips: 'Target evergreen search intent plus Shorts/Reels cross-posting during North American peak evening traffic.'
    },
    GL: {
        name: 'Global',
        code: 'GL',
        tz: 'UTC',
        peakTime: '1:00 PM – 5:00 PM UTC (Cross-Region Overlap)',
        langHint: 'Universal clear English with visual curiosity hooks',
        tips: 'Publish during the EU-Americas overlap window with universal emotional hooks and non-region-locked keywords.'
    }
};

function safeParseJson(text) {
    if (!text) return null;
    if (typeof text === 'object') return text;
    const raw = String(text).trim();
    const unfenced = raw
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
    try {
        return JSON.parse(unfenced);
    } catch {
        const firstBrace = unfenced.indexOf('{');
        const lastBrace = unfenced.lastIndexOf('}');
        if (firstBrace >= 0 && lastBrace > firstBrace) {
            try {
                return JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
            } catch {}
        }
        return null;
    }
}

function getActiveAdminAgent() {
    try {
        if (jarvisAgent && typeof jarvisAgent.getAgentById === 'function') {
            return jarvisAgent.getAgentById();
        }
    } catch {}
    const settings = db.data?.adminSettings || {};
    const agents = Array.isArray(settings.aiAgents) ? settings.aiAgents : [];
    const activeId = settings.activeAgentId;
    return agents.find(a => a.id === activeId) || agents[0] || null;
}

function collectConfiguredGeminiKeys() {
    const keys = [];
    const pushKey = (k) => {
        if (k && typeof k === 'string' && k.trim().length > 10 && !keys.includes(k.trim())) {
            keys.push(k.trim());
        }
    };
    pushKey(process.env.GEMINI_API_KEY);
    pushKey(db.data?.apiKeys?.geminiApiKey);
    const providers = db.data?.providers || {};
    for (const p of Object.values(providers)) {
        if (p && p.status !== 'inactive' && Array.isArray(p.geminiApiKeys)) {
            p.geminiApiKeys.forEach(pushKey);
        }
    }
    return keys;
}

function normalizeEndpoint(rawUrl, fallbackUrl) {
    const base = String(rawUrl || '').trim();
    if (!base) return fallbackUrl;
    if (base.endsWith('/chat/completions')) return base;
    return base.replace(/\/+$/, '') + '/chat/completions';
}

async function callOpenAiCompatible({ url, apiKey, model, systemPrompt, userPrompt }) {
    const res = await axios.post(url, {
        model,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
        ],
        temperature: 0.45,
        response_format: { type: 'json_object' }
    }, {
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
        },
        timeout: 22000
    });
    const content = res.data?.choices?.[0]?.message?.content;
    return safeParseJson(content);
}

/**
 * Calls whichever AI Assistant / AI Agent / API key is configured in the Admin Panel or environment.
 * Priority:
 *  1. Admin AI Assistant (db.data.apiKeys.aiAssistantKey + aiAssistantUrl + aiAssistantModel + aiAssistantPrompt)
 *  2. Active Admin AI Agent (jarvisAgent + Gemini API keys from env/providers)
 *  3. Admin OpenRouter API Key
 *  4. Admin AI Moderator API Key
 *  5. OpenAI API Key
 */
async function callConfiguredAdminAI(systemPrompt, userPrompt) {
    const apiKeys = db.data?.apiKeys || {};
    const adminSettings = db.data?.adminSettings || {};
    const activeAgent = getActiveAdminAgent();
    const agentNote = activeAgent?.name ? `\nActive Admin AI Agent: ${activeAgent.name} (${activeAgent.role || 'Assistant'}).` : '';
    const customAssistantPrompt = apiKeys.aiAssistantPrompt ? `\nAdmin Assistant Instruction: ${String(apiKeys.aiAssistantPrompt).slice(0, 400)}` : '';
    const fullSystem = `${systemPrompt}${agentNote}${customAssistantPrompt}\nReturn strictly valid JSON with no markdown code fences.`;

    // 1. Admin Panel "AI Assistant" configuration
    if (apiKeys.aiAssistantKey && String(apiKeys.aiAssistantKey).trim()) {
        const key = String(apiKeys.aiAssistantKey).trim();
        const url = String(apiKeys.aiAssistantUrl || '').trim();
        const model = String(apiKeys.aiAssistantModel || '').trim();

        if (key.startsWith('AIza') || url.includes('generativelanguage.googleapis.com')) {
            try {
                const ai = new GoogleGenAI({ apiKey: key, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
                const gemModel = model && model.startsWith('gemini') ? model : 'gemini-3.1-flash-lite';
                const resp = await Promise.race([
                    ai.models.generateContent({
                        model: gemModel,
                        contents: [{ role: 'user', parts: [{ text: `${fullSystem}\n\n${userPrompt}` }] }],
                        config: { responseMimeType: 'application/json', temperature: 0.4, maxOutputTokens: 1400 }
                    }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Gemini timeout')), 14000))
                ]);
                const parsed = safeParseJson(resp?.text);
                if (parsed) {
                    return { data: parsed, engineInfo: { provider: 'Admin AI Assistant (Gemini)', agentName: activeAgent?.name || 'AI Assistant', model: gemModel } };
                }
            } catch (e) {
                console.warn('[MediaIntel] Admin Assistant Gemini error:', e.message);
            }
        } else {
            try {
                const isOr = key.startsWith('sk-or-') || url.includes('openrouter.ai');
                const isGroq = key.startsWith('gsk_') || url.includes('groq.com');
                const targetUrl = normalizeEndpoint(
                    url,
                    isOr ? 'https://openrouter.ai/api/v1/chat/completions' :
                    (isGroq ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions')
                );
                const targetModel = model || (isOr ? 'openai/gpt-4o-mini' : (isGroq ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini'));
                const parsed = await callOpenAiCompatible({ url: targetUrl, apiKey: key, model: targetModel, systemPrompt: fullSystem, userPrompt });
                if (parsed) {
                    return { data: parsed, engineInfo: { provider: 'Admin AI Assistant', agentName: activeAgent?.name || 'AI Assistant', model: targetModel } };
                }
            } catch (e) {
                console.warn('[MediaIntel] Admin Assistant endpoint error:', e.message);
            }
        }
    }

    // 2. Active Admin AI Agent (J.A.R.V.I.S. / Custom Agents) + Gemini Keys
    const geminiKeys = collectConfiguredGeminiKeys();
    for (const gKey of geminiKeys) {
        const candidateModels = [];
        // Prefer fast structured JSON model first when available, fallback to active agent model
        candidateModels.push('gemini-3.1-flash-lite');
        if (activeAgent?.model) candidateModels.push(activeAgent.model);
        candidateModels.push('gemini-4-hydrogen', 'gemini-2.5-flash');
        const uniqueModels = [...new Set(candidateModels)];

        for (const m of uniqueModels) {
            try {
                const ai = new GoogleGenAI({ apiKey: gKey, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
                const resp = await Promise.race([
                    ai.models.generateContent({
                        model: m,
                        contents: [{ role: 'user', parts: [{ text: `${fullSystem}\n\n${userPrompt}` }] }],
                        config: { responseMimeType: 'application/json', temperature: 0.4, maxOutputTokens: 1400 }
                    }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Gemini timeout')), 12000))
                ]);
                const parsed = safeParseJson(resp?.text);
                if (parsed) {
                    return { data: parsed, engineInfo: { provider: 'Admin AI Agent (Gemini)', agentName: activeAgent?.name || 'J.A.R.V.I.S.', model: m } };
                }
            } catch (e) {
                const msg = String(e?.message || '');
                if (/API_KEY_INVALID|invalid api key|PERMISSION_DENIED/i.test(msg)) break;
            }
        }
    }

    // 3. Admin OpenRouter Key
    const orKey = apiKeys.openRouterKey || apiKeys.openrouterApiKey || process.env.OPENROUTER_API_KEY;
    if (orKey && String(orKey).trim()) {
        try {
            const parsed = await callOpenAiCompatible({
                url: 'https://openrouter.ai/api/v1/chat/completions',
                apiKey: String(orKey).trim(),
                model: 'openai/gpt-4o-mini',
                systemPrompt: fullSystem,
                userPrompt
            });
            if (parsed) {
                return { data: parsed, engineInfo: { provider: 'OpenRouter AI', agentName: activeAgent?.name || 'OpenRouter', model: 'gpt-4o-mini' } };
            }
        } catch (e) {
            console.warn('[MediaIntel] OpenRouter error:', e.message);
        }
    }

    // 4. Admin AI Moderator Key
    const modCfg = adminSettings.aiModerator || {};
    if (modCfg.apiKey && String(modCfg.apiKey).trim()) {
        try {
            const mKey = String(modCfg.apiKey).trim();
            const isOr = mKey.startsWith('sk-or-');
            const parsed = await callOpenAiCompatible({
                url: isOr ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions',
                apiKey: mKey,
                model: modCfg.model || (isOr ? 'openai/gpt-4o-mini' : 'gpt-4o-mini'),
                systemPrompt: fullSystem,
                userPrompt
            });
            if (parsed) {
                return { data: parsed, engineInfo: { provider: 'Admin AI Moderator Engine', agentName: activeAgent?.name || 'AI Engine', model: modCfg.model || 'gpt-4o-mini' } };
            }
        } catch (e) {
            console.warn('[MediaIntel] AI Moderator key error:', e.message);
        }
    }

    // 5. OpenAI Env Key
    const oaKey = config.OPENAI_API_KEY || process.env.OPENAI_API_KEY;
    if (oaKey && String(oaKey).trim()) {
        try {
            const parsed = await callOpenAiCompatible({
                url: 'https://api.openai.com/v1/chat/completions',
                apiKey: String(oaKey).trim(),
                model: config.OPENAI_MODEL || 'gpt-4o-mini',
                systemPrompt: fullSystem,
                userPrompt
            });
            if (parsed) {
                return { data: parsed, engineInfo: { provider: 'OpenAI', agentName: activeAgent?.name || 'OpenAI', model: config.OPENAI_MODEL || 'gpt-4o-mini' } };
            }
        } catch (e) {
            console.warn('[MediaIntel] OpenAI error:', e.message);
        }
    }

    return {
        data: null,
        engineInfo: {
            provider: 'Multi-Signal Engine',
            agentName: activeAgent?.name || 'Deep Analyzer',
            model: 'Live Metadata + Registry Audit'
        }
    };
}

function extractMusicQuery({ title, description, musicInfo }) {
    if (musicInfo && musicInfo.title) {
        const t = String(musicInfo.title).trim();
        const a = String(musicInfo.author || '').trim();
        if (!/^original sound/i.test(t) && !/^suara asli/i.test(t) && !/^sonido original/i.test(t)) {
            return a ? `${a} ${t}` : t;
        }
    }
    const text = `${title || ''}\n${description || ''}`;
    const ytLicenseMatch = text.match(/(?:Song|Track|Music)\s*[:\-]\s*([^\n]{3,80})/i);
    if (ytLicenseMatch) return ytLicenseMatch[1].trim();
    const artistTrackMatch = String(title || '').match(/^([^|\-–]{2,40})\s*[\-–]\s*([^|\(\[]{2,50})/);
    if (artistTrackMatch && /official|audio|music|song|lyrics|remix|cover|mv|video/i.test(text)) {
        return `${artistTrackMatch[1].trim()} ${artistTrackMatch[2].trim()}`;
    }
    return '';
}

async function lookupMusicRegistry(query) {
    if (!query || query.length < 3) return null;
    const cleanQ = String(query).trim().slice(0, 120);

    const [itunesRes, deezerRes, mbRes] = await Promise.allSettled([
        axios.get('https://itunes.apple.com/search', {
            params: { term: cleanQ, media: 'music', limit: 3 },
            timeout: 3800
        }),
        axios.get('https://api.deezer.com/search', {
            params: { q: cleanQ, limit: 3 },
            timeout: 3800
        }),
        axios.get('https://musicbrainz.org/ws/2/recording/', {
            params: { query: cleanQ, limit: 3, fmt: 'json' },
            headers: { 'User-Agent': 'AutoVerifyMediaAuditor/2.0 (https://autoverify.app)' },
            timeout: 3800
        })
    ]);

    const matchedSources = [];
    let best = null;

    if (itunesRes.status === 'fulfilled') {
        const item = itunesRes.value?.data?.results?.[0];
        if (item && item.trackName) {
            matchedSources.push('iTunes / Apple Music');
            best = {
                trackName: item.trackName,
                artistName: item.artistName || '',
                albumName: item.collectionName || '',
                copyright: item.copyright || '',
                genre: item.primaryGenreName || ''
            };
        }
    }

    if (deezerRes.status === 'fulfilled') {
        const dz = deezerRes.value?.data?.data?.[0];
        if (dz && dz.title) {
            matchedSources.push('Deezer Commercial Catalog');
            if (!best) {
                best = {
                    trackName: dz.title,
                    artistName: dz.artist?.name || '',
                    albumName: dz.album?.title || '',
                    copyright: 'Registered Commercial Release (Deezer)',
                    genre: 'Commercial Music'
                };
            }
        }
    }

    if (mbRes.status === 'fulfilled') {
        const recs = mbRes.value?.data?.recordings;
        const mb = Array.isArray(recs) ? recs.find(r => (r.score || 0) >= 80) : null;
        if (mb && mb.title) {
            matchedSources.push('MusicBrainz Open Registry');
            if (!best) {
                best = {
                    trackName: mb.title,
                    artistName: mb['artist-credit']?.[0]?.name || '',
                    albumName: mb.releases?.[0]?.title || '',
                    copyright: mb.releases?.[0]?.date ? `Published (${mb.releases[0].date})` : 'Registered Recording (MusicBrainz)',
                    genre: ''
                };
            }
        }
    }

    if (best && matchedSources.length > 0) {
        return {
            matched: true,
            source: matchedSources.join(' + '),
            matchedDatabases: matchedSources,
            ...best
        };
    }
    return null;
}

async function inspectMediaSignals(input) {
    let { url, title, description, author, platform, mediaType, musicInfo, mediaMeta } = input;
    const detectedPlatform = platform || videoDownloaderService.detectPlatform(url || '');

    // If metadata or mediaMeta wasn't passed cleanly, attempt lightweight extraction
    if (url && (!title || !mediaMeta || (!musicInfo && detectedPlatform === 'tiktok'))) {
        try {
            const extracted = await videoDownloaderService.extractMedia(url, 'http://localhost');
            if (extracted && extracted.success) {
                title = title || extracted.title || '';
                description = description || extracted.description || '';
                author = author || extracted.author || '';
                mediaType = mediaType || extracted.mediaType || 'video';
                musicInfo = musicInfo || extracted.musicInfo || null;
                mediaMeta = mediaMeta || extracted.mediaMeta || null;
            }
        } catch {}
    }

    const rawLicense = String(mediaMeta?.license || musicInfo?.license || '').trim();
    const categories = Array.isArray(mediaMeta?.categories) ? mediaMeta.categories.join(' ') : '';
    const combinedText = `${url || ''} ${title || ''} ${description || ''} ${musicInfo?.title || ''} ${rawLicense} ${categories}`.toLowerCase();

    const isOriginalAudio = Boolean(
        musicInfo?.isOriginal ||
        /original sound|suara asli|sonido original|son original|own voice|original audio/i.test(musicInfo?.title || '')
    );

    const hasCreativeCommonsLicense = /creative commons|cc[\s-]?by|no copyright|nocopyright|royalty[\s-]?free|public domain|\bncs\b/i.test(`${rawLicense} ${combinedText}`);
    const hasStandardLicense = /standard youtube license|all rights reserved|©|℗|copyrighted|licensed by/i.test(`${rawLicense} ${combinedText}`) && !hasCreativeCommonsLicense;

    const hasSafeLicense = hasCreativeCommonsLicense;
    const hasCommercialMusicKeywords = /official (music )?video|official audio|lyrics|lyric video|remix|cover song|vevo|umg|sony music|warner music|t-series|licensed to youtube|provided to youtube by|spotify|apple music|deezer|record label/i.test(combinedText);
    const isOfficialVisualOrBroadcast = /official (music )?video|movie clip|trailer|netflix|hbo|disney|marvel|highlights|fifa|ipl|espn|icc|tv show|episode|drama|serial|full movie|natok|news report|vevo|sony pictures|warner bros/i.test(combinedText);

    const musicQuery = extractMusicQuery({ title, description, musicInfo });
    const registryMatch = hasSafeLicense ? null : await lookupMusicRegistry(musicQuery);

    const hasLicensedMusic = Boolean(
        !hasSafeLicense && (
            registryMatch?.matched ||
            hasCommercialMusicKeywords ||
            (musicInfo?.title && !isOriginalAudio) ||
            detectedPlatform === 'tiktok'
        )
    );

    const isPhoto = mediaType === 'photo' || mediaType === 'carousel';
    const hasVerifiedVisualOwner = Boolean(mediaMeta?.channelVerified || isOfficialVisualOrBroadcast || hasStandardLicense);

    return {
        url: url || '',
        title: title || 'Untitled Media',
        description: description || '',
        author: author || '',
        platform: detectedPlatform,
        mediaType: mediaType || 'video',
        musicInfo: musicInfo || {},
        mediaMeta: mediaMeta || {},
        rawLicense,
        categories,
        isPhoto,
        isOriginalAudio,
        hasCreativeCommonsLicense,
        hasStandardLicense,
        hasSafeLicense,
        hasCommercialKeywords: hasCommercialMusicKeywords || isOfficialVisualOrBroadcast,
        isOfficialVisualOrBroadcast,
        hasVerifiedVisualOwner,
        hasLicensedMusic,
        registryMatch
    };
}

function buildDeterministicCopyrightReport(signals) {
    const p = signals.platform;
    const isTT = p === 'tiktok';
    const isYT = p === 'youtube';
    const isMeta = p === 'facebook' || p === 'instagram' || p === 'threads';
    const isPhoto = signals.isPhoto;
    const reg = signals.registryMatch;
    const regStr = reg ? ` Commercial track match (${reg.source}): "${reg.trackName}" by ${reg.artistName}${reg.copyright ? ' (' + reg.copyright + ')' : ''}.` : '';

    const safeLicense = signals.hasSafeLicense;
    const highAudioRisk = signals.hasLicensedMusic && !isPhoto;
    const highVideoRisk = !safeLicense && (signals.isOfficialVisualOrBroadcast || (signals.hasStandardLicense && Boolean(signals.author)));

    // Explicit License Check summary
    const licenseType = safeLicense
        ? (signals.rawLicense && /creative commons/i.test(signals.rawLicense) ? signals.rawLicense : 'Creative Commons / Royalty-Free Signal')
        : (signals.rawLicense || (isYT ? 'Standard YouTube License (Default All Rights Reserved)' : `${p.toUpperCase()} Platform Standard License (All Rights Reserved)`));

    const licenseCheck = {
        licenseType,
        reuseAllowed: safeLicense,
        sourceEvidence: signals.rawLicense
            ? `Explicit license metadata found: "${signals.rawLicense}"`
            : (safeLicense
                ? 'Title/description declares Royalty-Free, NCS, or Creative Commons CC-BY permission.'
                : 'No open/Creative Commons license key detected — creator & rights-holder ownership remains protected by default copyright.'),
        summary: safeLicense
            ? 'Open/Royalty-Free license detected. Keep creator attribution if CC-BY requires it.'
            : 'Standard All-Rights-Reserved License: Reposting without permission or transformation triggers copyright claims.'
    };

    // Separate Music vs Video Copyright Verdicts
    const musicCopyright = {
        hasCopyright: !isPhoto && !safeLicense && (Boolean(reg) || highAudioRisk),
        riskLevel: safeLicense || isPhoto ? 'safe' : (Boolean(reg) || isTT ? 'high' : (highAudioRisk ? 'high' : 'low')),
        track: reg?.trackName || signals.musicInfo?.title || (signals.isOriginalAudio ? 'Original Creator Audio' : (isPhoto ? 'No Audio (Photo/Image)' : 'Embedded Video Audio')),
        artist: reg?.artistName || signals.musicInfo?.author || signals.author || 'Unknown',
        matchedDatabases: reg?.matchedDatabases || (reg?.source ? [reg.source] : []),
        reason: isPhoto
            ? 'Photo/image post — no background audio track to trigger music Content ID.'
            : (safeLicense
                ? 'Music/audio carries Creative Commons or Royalty-Free signals; safe across platforms when credited properly.'
                : (reg
                    ? `COPYRIGHTED MUSIC DETECTED via ${reg.source}: "${reg.trackName}" by ${reg.artistName}. Audio muting, Content ID claim, or monetization block is highly likely.`
                    : (isTT
                        ? 'COPYRIGHTED / PLATFORM-LOCKED AUDIO: TikTok sound rights do not transfer to YouTube, Facebook, Instagram, or Snapchat payouts.'
                        : (signals.isOriginalAudio
                            ? 'Original creator voice/sound detected — low commercial label risk, though original creator still owns audio recording rights.'
                            : 'No commercial song match in iTunes/Deezer/MusicBrainz, but unverified background audio may still be fingerprinted.'))))
    };

    const videoCopyright = {
        hasCopyright: !safeLicense && (signals.isOfficialVisualOrBroadcast || signals.hasStandardLicense || isPhoto),
        riskLevel: safeLicense ? 'safe' : (signals.isOfficialVisualOrBroadcast ? 'critical' : (signals.hasStandardLicense || isPhoto ? 'caution' : 'caution')),
        contentCategory: signals.isOfficialVisualOrBroadcast ? 'Official / Broadcast / Studio Footage' : (isPhoto ? 'Visual Photography / Graphics' : (signals.categories || 'Creator / UGC Video')),
        reason: safeLicense
            ? 'Visual clip marked Creative Commons / Royalty-Free — safe for remix/reuse with proper credit.'
            : (signals.isOfficialVisualOrBroadcast
                ? 'HIGH VIDEO COPYRIGHT RISK: Official MV, movie/TV, or sports broadcast visuals are strictly policed by YouTube Visual Content ID, Meta Rights Manager & manual DMCA takedowns.'
                : (isPhoto
                    ? 'VISUAL RIGHTS CAUTION: Photographer/creator retains visual copyright. Unedited photo reposts trigger Meta Unoriginality / DMCA strikes.'
                    : `Standard Video Rights (${signals.author || 'Original Creator'}): Even if you mute the music, re-uploading raw unedited footage can cause Visual Content ID / Unoriginal Content strikes.`))
    };

    const results = {
        youtube: {
            name: 'YouTube (Content ID & Shorts)',
            status: !safeLicense && (highAudioRisk || isTT || highVideoRisk),
            riskLevel: safeLicense ? 'safe' : (signals.isOfficialVisualOrBroadcast || highAudioRisk || isTT ? 'high' : 'caution'),
            explanation: safeLicense
                ? 'Creative Commons / Royalty-Free signals detected. Add creator attribution to stay Monetization-safe on YouTube.'
                : (isTT
                    ? `High Risk: TikTok music licenses do not transfer to YouTube Content ID.${regStr} Swap audio inside YouTube Shorts/Studio before publishing.`
                    : (highAudioRisk || signals.isOfficialVisualOrBroadcast
                        ? `Content ID Match Risk: ${signals.isOfficialVisualOrBroadcast ? 'Official broadcast/MV visuals' : 'Copyrighted audio track'} detected.${regStr} Expect revenue claim, mute, or block.`
                        : 'Low commercial song match, but re-uploading raw third-party video without commentary risks visual Content ID or Reused Content rejection.'))
        },
        tiktok: {
            name: 'TikTok (Audio & CML)',
            status: !safeLicense && ((signals.hasCommercialKeywords || Boolean(reg)) && !isTT || signals.isOfficialVisualOrBroadcast),
            riskLevel: safeLicense || (isTT && !signals.isOfficialVisualOrBroadcast) ? 'safe' : (reg || signals.isOfficialVisualOrBroadcast ? 'caution' : 'safe'),
            explanation: isTT
                ? 'Native TikTok audio is cleared for TikTok personal accounts; Commercial Music Library rules still apply for brand/sponsored posts.'
                : (reg
                    ? `Use TikTok's built-in Sound library instead of raw uploaded audio for "${reg.trackName}" to prevent muting.`
                    : 'Clear for Personal Accounts; avoid unedited movie/TV footage that triggers TikTok Originality/DMCA strikes.')
        },
        facebook: {
            name: 'Facebook (Meta Rights Manager)',
            status: !safeLicense && (highAudioRisk || isTT || isPhoto || signals.isOfficialVisualOrBroadcast),
            riskLevel: safeLicense ? 'safe' : (highAudioRisk || isTT || signals.isOfficialVisualOrBroadcast ? 'critical' : 'caution'),
            explanation: safeLicense
                ? 'Clean audio license detected. Add original reaction/caption so Facebook Reels In-Stream Ads approve originality.'
                : (isTT
                    ? `CRITICAL RISK: Meta Rights Manager aggressively flags cross-posted TikTok audio & watermarks.${regStr} Expect mute or page monetization restriction.`
                    : (isPhoto
                        ? 'Visual Reuse Caution: Reposting unedited photos/carousels triggers Meta Unoriginal Content reach limits.'
                        : `Meta Rights Manager Risk: Protected audio/video detected.${regStr} Swap track via Meta Sound Collection before uploading.`))
        },
        instagram: {
            name: 'Instagram (Reels Audio Policy)',
            status: !safeLicense && (highAudioRisk || isTT || signals.isOfficialVisualOrBroadcast),
            riskLevel: safeLicense ? 'safe' : (highAudioRisk || isTT || signals.isOfficialVisualOrBroadcast ? 'high' : 'caution'),
            explanation: safeLicense
                ? 'No commercial audio conflict found. Safe for Reels with original creator credit.'
                : (isTT
                    ? `High Risk: TikTok music licenses do not carry over to Instagram Reels.${regStr} Replace audio with an in-app Reels sound.`
                    : `Reels Audio/Visual Caution:${regStr} Business accounts face stricter commercial licensing limits than Creator accounts.`)
        },
        twitter: {
            name: 'X / Twitter (DMCA Policy)',
            status: Boolean(reg) || signals.isOfficialVisualOrBroadcast,
            riskLevel: signals.isOfficialVisualOrBroadcast ? 'high' : (Boolean(reg) || signals.hasCommercialKeywords ? 'caution' : 'safe'),
            explanation: signals.isOfficialVisualOrBroadcast || Boolean(reg)
                ? `DMCA Risk: Label tracks (${reg?.trackName || 'commercial audio'}) and sports/TV broadcasts receive fast rights-holder DMCA takedowns on X.`
                : 'Low automated audio blocking on X, though original creators can submit manual DMCA notices for uncredited reposts.'
        },
        threads: {
            name: 'Threads (Meta Audio Rights)',
            status: !safeLicense && (highAudioRisk || isTT || signals.isOfficialVisualOrBroadcast),
            riskLevel: safeLicense ? 'safe' : (highAudioRisk || isTT ? 'high' : 'caution'),
            explanation: highAudioRisk || isTT
                ? 'Threads shares Meta Rights Manager enforcement with Instagram & Facebook. Strip copyrighted background audio before posting.'
                : 'Low copyright conflict risk; credit the original creator when reposting visual media.'
        },
        snapchat: {
            name: 'Snapchat (Spotlight Licensing)',
            status: !safeLicense && (highAudioRisk || isTT || signals.isOfficialVisualOrBroadcast),
            riskLevel: safeLicense ? 'safe' : (highAudioRisk || isTT || signals.isOfficialVisualOrBroadcast ? 'high' : 'safe'),
            explanation: highAudioRisk || isTT || signals.isOfficialVisualOrBroadcast
                ? 'Spotlight payouts require Snapchat-licensed Sounds or 100% original video & audio without third-party watermarks.'
                : 'Eligible for Spotlight if visuals are original or substantially transformed.'
        },
        vimeo: {
            name: 'Vimeo (Commercial & DMCA)',
            status: !safeLicense && (Boolean(reg) || signals.isOfficialVisualOrBroadcast),
            riskLevel: safeLicense ? 'safe' : (Boolean(reg) || signals.isOfficialVisualOrBroadcast ? 'high' : 'caution'),
            explanation: Boolean(reg) || signals.isOfficialVisualOrBroadcast
                ? `Vimeo strictly bans unauthorized commercial music (${reg?.trackName || 'licensed track'}) and studio footage via automated Audible Magic checks.`
                : 'Safe on Vimeo if video & audio are original or licensed under Creative Commons.'
        },
        dailymotion: {
            name: 'Dailymotion (Fingerprint & Monetization)',
            status: !safeLicense && (Boolean(reg) || signals.isOfficialVisualOrBroadcast || highAudioRisk),
            riskLevel: safeLicense ? 'safe' : (Boolean(reg) || signals.isOfficialVisualOrBroadcast ? 'high' : 'caution'),
            explanation: Boolean(reg) || signals.isOfficialVisualOrBroadcast
                ? 'Dailymotion fingerprints studio video & label music during upload and demonetizes or geo-blocks matched clips.'
                : 'Generally safe for commentary/UGC clips when original creator credit and clean audio are used.'
        },
        pinterest_reddit: {
            name: 'Pinterest / Reddit / Web (DMCA)',
            status: isPhoto ? !safeLicense : Boolean(reg && signals.hasCommercialKeywords),
            riskLevel: safeLicense ? 'safe' : (isPhoto || reg ? 'caution' : 'safe'),
            explanation: isPhoto
                ? 'Visual DMCA Caution: Photographers and brands enforce image rights on Pinterest/Web; link original source or transform before reuse.'
                : 'Standard DMCA notice-and-takedown applies. Credit the original creator and avoid paid/watermarked stock clips.'
        }
    };

    const platformList = Object.values(results);
    const flaggedCount = platformList.filter(r => r.status).length;
    let overallScore = 92 - flaggedCount * 7 - (reg ? 14 : 0) - (isTT ? 7 : 0) - (signals.isOfficialVisualOrBroadcast ? 15 : 0);
    if (safeLicense) overallScore = Math.max(overallScore, 90);
    overallScore = Math.max(12, Math.min(98, overallScore));

    const overallVerdict = overallScore >= 80
        ? 'SAFE TO PUBLISH'
        : (overallScore >= 55 ? 'CAUTION RECOMMENDED' : (overallScore >= 35 ? 'HIGH COPYRIGHT RISK' : 'CRITICAL LICENSING CONFLICT'));

    const monetizationStatus = overallScore >= 80
        ? 'Eligible (Clean Signals)'
        : (overallScore >= 55 ? 'Limited / Attribution Needed' : 'High Risk of Claim, Mute or Strike');

    const recommendations = [];
    if (musicCopyright.hasCopyright) {
        recommendations.push(reg
            ? `Music Fix: Mute/replace "${reg.trackName}" (${reg.artistName}) using YouTube Audio Library or Meta Sound Collection.`
            : 'Music Fix: Strip the source soundtrack and attach native trending audio inside each target platform.');
    }
    if (videoCopyright.hasCopyright) {
        recommendations.push('Video Fix: Remove watermarks, trim/mirror responsibly, and add 25%+ voiceover, facecam, or editing transformation.');
    }
    if (isMeta || isTT || !safeLicense) {
        recommendations.push(signals.author
            ? `License & Credit: Verified source "${licenseCheck.licenseType}". Credit ${signals.author} and obtain permission before commercial ads.`
            : `License Check: Detected "${licenseCheck.licenseType}". Add commentary or use CC-BY licensed assets for safe monetization.`);
    }

    return {
        overallScore,
        overallVerdict,
        monetizationStatus,
        licenseCheck,
        musicCopyright,
        videoCopyright,
        detectedAudio: {
            track: musicCopyright.track,
            artist: musicCopyright.artist,
            isCommercial: Boolean(reg || (signals.hasLicensedMusic && !signals.isOriginalAudio)),
            isOriginalSound: signals.isOriginalAudio,
            registryMatch: reg || null
        },
        recommendations: recommendations.slice(0, 3),
        results
    };
}

async function auditCopyright(input) {
    const signals = await inspectMediaSignals(input);
    const fallback = buildDeterministicCopyrightReport(signals);

    const systemPrompt = `You are an elite multi-platform Digital Copyright, Licensing & Rights Manager Auditor.
Analyze the provided real media metadata, License key, Music Catalog matches (iTunes, Deezer, MusicBrainz), and Visual Signals.
Return a sharp copyright risk report separating Music Copyright vs Video Copyright across ALL 10 platforms.
IMPORTANT:
- Keep each platform's "explanation" concise (1-2 crisp sentences, max 24 words).
- Explicitly distinguish whether AUDIO/MUSIC has copyright vs whether VIDEO/VISUALS have copyright.
- Note that TikTok sound rights do NOT transfer to YouTube Content ID, Meta Rights Manager (Facebook/Instagram/Threads), Vimeo, or Snapchat.
- Return ONLY a valid JSON object matching this exact structure:
{
  "overallScore": 0-100,
  "overallVerdict": "SAFE TO PUBLISH" | "CAUTION RECOMMENDED" | "HIGH COPYRIGHT RISK" | "CRITICAL LICENSING CONFLICT",
  "monetizationStatus": "short monetization eligibility summary",
  "musicCopyright": { "hasCopyright": true/false, "riskLevel": "safe"|"low"|"caution"|"high"|"critical", "reason": "1 concise sentence" },
  "videoCopyright": { "hasCopyright": true/false, "riskLevel": "safe"|"low"|"caution"|"high"|"critical", "reason": "1 concise sentence" },
  "recommendations": ["actionable tip 1", "actionable tip 2", "actionable tip 3"],
  "results": {
    "youtube": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "tiktok": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "facebook": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "instagram": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "twitter": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "threads": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "snapchat": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "vimeo": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "dailymotion": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." },
    "pinterest_reddit": { "status": true/false, "riskLevel": "safe"|"caution"|"high"|"critical", "explanation": "..." }
  }
}`;

    const userPrompt = `Media Audit Input:
- Source URL: ${signals.url}
- Detected Source Platform: ${signals.platform}
- Media Type: ${signals.mediaType}
- Title: ${signals.title}
- Creator/Author: ${signals.author || 'Unknown'}
- License Metadata: ${signals.rawLicense || 'None explicitly declared'}
- Categories: ${signals.categories || 'General'}
- Description: ${signals.description.slice(0, 550) || 'N/A'}
- Audio/Track Metadata: ${JSON.stringify(signals.musicInfo)}
- Music Registries Match (iTunes/Deezer/MusicBrainz): ${JSON.stringify(signals.registryMatch || 'None')}
- Original Sound Flag: ${signals.isOriginalAudio}
- Creative Commons / Royalty-Free Signal: ${signals.hasCreativeCommonsLicense}
- Official Broadcast/MV Visual Signal: ${signals.isOfficialVisualOrBroadcast}`;

    const aiRes = await callConfiguredAdminAI(systemPrompt, userPrompt);
    const aiData = aiRes.data;

    if (aiData && aiData.results && aiData.results.youtube && aiData.results.facebook) {
        const mergedResults = {};
        for (const key of Object.keys(fallback.results)) {
            const fbItem = fallback.results[key];
            const aiItem = aiData.results[key] || {};
            mergedResults[key] = {
                name: fbItem.name,
                status: typeof aiItem.status === 'boolean' ? aiItem.status : fbItem.status,
                riskLevel: ['safe', 'caution', 'high', 'critical'].includes(aiItem.riskLevel) ? aiItem.riskLevel : fbItem.riskLevel,
                explanation: aiItem.explanation || fbItem.explanation
            };
        }

        const mergedMusic = {
            ...fallback.musicCopyright,
            ...(aiData.musicCopyright && typeof aiData.musicCopyright === 'object' ? {
                hasCopyright: typeof aiData.musicCopyright.hasCopyright === 'boolean' ? aiData.musicCopyright.hasCopyright : fallback.musicCopyright.hasCopyright,
                riskLevel: ['safe', 'low', 'caution', 'high', 'critical'].includes(aiData.musicCopyright.riskLevel) ? aiData.musicCopyright.riskLevel : fallback.musicCopyright.riskLevel,
                reason: aiData.musicCopyright.reason || fallback.musicCopyright.reason
            } : {})
        };

        const mergedVideo = {
            ...fallback.videoCopyright,
            ...(aiData.videoCopyright && typeof aiData.videoCopyright === 'object' ? {
                hasCopyright: typeof aiData.videoCopyright.hasCopyright === 'boolean' ? aiData.videoCopyright.hasCopyright : fallback.videoCopyright.hasCopyright,
                riskLevel: ['safe', 'low', 'caution', 'high', 'critical'].includes(aiData.videoCopyright.riskLevel) ? aiData.videoCopyright.riskLevel : fallback.videoCopyright.riskLevel,
                reason: aiData.videoCopyright.reason || fallback.videoCopyright.reason
            } : {})
        };

        return {
            overallScore: typeof aiData.overallScore === 'number' ? Math.max(5, Math.min(100, Math.round(aiData.overallScore))) : fallback.overallScore,
            overallVerdict: aiData.overallVerdict || fallback.overallVerdict,
            monetizationStatus: aiData.monetizationStatus || fallback.monetizationStatus,
            licenseCheck: fallback.licenseCheck,
            musicCopyright: mergedMusic,
            videoCopyright: mergedVideo,
            detectedAudio: fallback.detectedAudio,
            recommendations: Array.isArray(aiData.recommendations) && aiData.recommendations.length > 0
                ? aiData.recommendations.slice(0, 4)
                : fallback.recommendations,
            results: mergedResults,
            sourcePlatform: signals.platform,
            mediaType: signals.mediaType,
            engineInfo: aiRes.engineInfo
        };
    }

    return {
        ...fallback,
        sourcePlatform: signals.platform,
        mediaType: signals.mediaType,
        engineInfo: aiRes.engineInfo
    };
}

function buildDeterministicSeo({ url, title, description, author, platform, country }) {
    const cCode = COUNTRY_GUIDES[country] ? country : 'BD';
    const guide = COUNTRY_GUIDES[cCode];
    const plat = String(platform || 'youtube').toLowerCase();
    const rawTitle = String(title || '').replace(/https?:\/\/\S+/g, '').trim();
    const cleanTopic = rawTitle ? rawTitle.slice(0, 72) : 'Trending Viral Highlight';

    // Extract real hashtags & keywords from title/description
    const hashMatches = `${title || ''} ${description || ''}`.match(/#[a-zA-Z0-9_\u0980-\u09FF\u0600-\u06FF]+/g) || [];
    const extractedTags = hashMatches.map(h => h.replace(/^#/, '')).filter(Boolean);
    const wordTokens = cleanTopic
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3 && !/^(the|and|for|with|this|that|from|video|tiktok|shorts|reels)$/i.test(w))
        .slice(0, 4);

    const baseTags = [
        ...extractedTags,
        ...wordTokens.map(w => w.toLowerCase()),
        plat === 'youtube' ? 'shorts' : plat,
        cCode === 'BD' ? 'bangladesh' : guide.name.toLowerCase().replace(/\s+/g, ''),
        'viral',
        'trending',
        'foryou'
    ];
    const uniqueTags = [...new Set(baseTags.map(t => String(t).replace(/^#/, '').trim()).filter(Boolean))].slice(0, 10);

    const altTitles = [
        `🔥 ${cleanTopic} — Watch Until the End!`,
        `${cleanTopic} | ${guide.name} Trending ${new Date().getFullYear()}`,
        `Why Everyone in ${guide.name} Is Talking About This 👀 (${plat.toUpperCase()})`
    ];

    const banglaLine = cCode === 'BD'
        ? '\n\nভিডিওটি ভালো লাগলে অবশ্যই লাইক, কমেন্ট এবং শেয়ার করবেন!'
        : '';

    const richDesc = `${altTitles[0]}\n\n✨ Curated & optimized for ${plat.toUpperCase()} (${guide.name} audience — ${guide.tz}).${banglaLine}\n\n💬 Drop your thoughts in the comments & subscribe/follow for daily ${wordTokens[0] || 'trending'} updates!${author ? `\n🎬 Source Credit: ${author}` : ''}\n\n${uniqueTags.map(t => '#' + t).join(' ')}`;

    const longTailKeywords = [
        `${cleanTopic.slice(0, 40)} ${plat}`,
        `${wordTokens[0] || 'trending'} ${guide.name.toLowerCase()} ${new Date().getFullYear()}`,
        `best ${wordTokens[0] || 'viral'} clip ${plat}`,
        `${plat} viral ${wordTokens[1] || 'moments'}`
    ];

    return {
        seoScore: rawTitle.length > 12 ? 89 : 82,
        title: altTitles[0],
        altTitles,
        description: richDesc,
        thumbnailHook: wordTokens.length >= 2 ? `${wordTokens[0].toUpperCase()} SECRET! 😱` : 'WATCH THIS NOW! 🔥',
        pinnedComment: cCode === 'BD'
            ? 'আপনার মতামত কমেন্টে জানান 👇 কোন অংশটা সবচেয়ে ভালো লেগেছে?'
            : 'Rate this 1–10 in the comments! 👇 Would you try this?',
        tags: uniqueTags,
        longTailKeywords,
        category: plat === 'tiktok' ? 'Trending & Entertainment' : 'Entertainment / Creator Highlights',
        bestPostingTime: `${guide.peakTime} (${guide.tz})`,
        tips: `Target Market: ${guide.name} (${guide.tz}). Peak Window: ${guide.peakTime}. ${guide.tips}`
    };
}

async function generateAdvancedSeo(input) {
    const { url, title, description, author, platform, mediaType, country } = input;
    const cCode = COUNTRY_GUIDES[country] ? country : 'BD';
    const guide = COUNTRY_GUIDES[cCode];
    const plat = String(platform || 'youtube').toLowerCase();

    const fallback = buildDeterministicSeo({ url, title, description, author, platform: plat, country: cCode });

    const systemPrompt = `You are a World-Class Social Media Growth Strategist & SEO AI Agent.
Generate an advanced, conversion-focused SEO & algorithm boost pack for ${plat.toUpperCase()} targeting ${guide.name} (${cCode}, timezone ${guide.tz}).
Language & market tone guidance: ${guide.langHint}.
Return ONLY a valid JSON object matching this exact schema:
{
  "seoScore": 85-99,
  "title": "Primary high-CTR viral title",
  "altTitles": ["Curiosity/CTR hook title", "Search-optimized SEO title", "Short-form punchy title"],
  "description": "Rich formatted platform-native description with line breaks, emojis, CTA, and hashtags",
  "thumbnailHook": "3 to 5 bold words for cover/thumbnail text",
  "pinnedComment": "Engaging first comment question to spark replies",
  "tags": ["8 to 12 concise hashtags without # symbol"],
  "longTailKeywords": ["4 to 5 high-intent search phrases"],
  "category": "Best suited platform category",
  "bestPostingTime": "Specific peak posting hours in ${guide.tz}",
  "tips": "Actionable algorithm & retention strategy tailored to ${plat} in ${guide.name}"
}`;

    const userPrompt = `Content Details:
- URL: ${url || 'N/A'}
- Source Creator: ${author || 'N/A'}
- Media Type: ${mediaType || 'video'}
- Original Title: ${title || 'N/A'}
- Original Description: ${(description || '').slice(0, 700) || 'N/A'}
- Target Platform: ${plat}
- Target Country: ${guide.name} (${cCode})`;

    const aiRes = await callConfiguredAdminAI(systemPrompt, userPrompt);
    const aiData = aiRes.data;

    if (aiData && aiData.title && aiData.description) {
        return {
            seo: {
                seoScore: typeof aiData.seoScore === 'number' ? Math.max(60, Math.min(100, Math.round(aiData.seoScore))) : 94,
                title: aiData.title,
                altTitles: Array.isArray(aiData.altTitles) && aiData.altTitles.length > 0 ? aiData.altTitles.slice(0, 3) : [aiData.title, ...fallback.altTitles.slice(1)],
                description: aiData.description,
                thumbnailHook: aiData.thumbnailHook || fallback.thumbnailHook,
                pinnedComment: aiData.pinnedComment || fallback.pinnedComment,
                tags: Array.isArray(aiData.tags) && aiData.tags.length > 0 ? aiData.tags.map(t => String(t).replace(/^#/, '').trim()).filter(Boolean).slice(0, 12) : fallback.tags,
                longTailKeywords: Array.isArray(aiData.longTailKeywords) && aiData.longTailKeywords.length > 0 ? aiData.longTailKeywords.slice(0, 5) : fallback.longTailKeywords,
                category: aiData.category || fallback.category,
                bestPostingTime: aiData.bestPostingTime || fallback.bestPostingTime,
                tips: aiData.tips || fallback.tips
            },
            engineInfo: aiRes.engineInfo
        };
    }

    return {
        seo: fallback,
        engineInfo: aiRes.engineInfo
    };
}

module.exports = {
    COUNTRY_GUIDES,
    inspectMediaSignals,
    auditCopyright,
    generateAdvancedSeo,
    callConfiguredAdminAI
};
