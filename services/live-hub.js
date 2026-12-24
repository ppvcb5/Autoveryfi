const crypto = require('crypto');
const { WebSocketServer } = require('ws');

function hashValue(val) {
    try {
        return crypto.createHash('md5').update(JSON.stringify(val || null)).digest('hex');
    } catch (e) {
        return String(Date.now());
    }
}

function createLiveHub() {
    const wsClients = new Set();      // { ws, userId }
    const sseClients = new Set();     // { res, userId }
    let _db = null;
    let _diffTimer = null;
    let _lastGlobalConfigHash = '';
    let _lastGlobalCatalogHash = '';
    const _userSnapshots = new Map(); // userId -> { userHash, notifHash, msgHash }

    const wss = new WebSocketServer({ noServer: true });

    wss.on('connection', (ws, req) => {
        let clientUserId = null;
        try {
            const urlObj = new URL(req.url, 'http://localhost');
            const uid = urlObj.searchParams.get('userId');
            if (uid && /^\d+$/.test(String(uid))) {
                clientUserId = String(uid);
            }
        } catch (e) { /* ignore */ }

        const client = { ws, userId: clientUserId, isAlive: true };
        wsClients.add(client);

        try {
            ws.send(JSON.stringify({ type: 'connected', ts: Date.now() }));
        } catch (e) { /* ignore */ }

        ws.on('pong', () => {
            client.isAlive = true;
        });

        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(raw.toString());
                if (msg && msg.type === 'subscribe' && msg.userId && /^\d+$/.test(String(msg.userId))) {
                    client.userId = String(msg.userId);
                    snapshotUserForClient(client.userId);
                } else if (msg && msg.type === 'ping') {
                    if (ws.readyState === 1) {
                        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
                    }
                }
            } catch (e) { /* ignore malformed message */ }
        });

        ws.on('close', () => {
            wsClients.delete(client);
            cleanupUnusedUserSnapshot(client.userId);
        });

        ws.on('error', () => {
            wsClients.delete(client);
            cleanupUnusedUserSnapshot(client.userId);
        });
    });

    // Keep WebSocket connections healthy without aggressive reconnect loops
    const heartbeatInterval = setInterval(() => {
        for (const client of wsClients) {
            if (client.ws.readyState !== 1) {
                wsClients.delete(client);
                continue;
            }
            if (!client.isAlive) {
                try { client.ws.terminate(); } catch (e) { /* ignore */ }
                wsClients.delete(client);
                continue;
            }
            client.isAlive = false;
            try { client.ws.ping(); } catch (e) { /* ignore */ }
        }
    }, 30000);
    if (heartbeatInterval.unref) heartbeatInterval.unref();

    function cleanupUnusedUserSnapshot(userId) {
        if (!userId) return;
        for (const c of wsClients) {
            if (c.userId === userId) return;
        }
        for (const c of sseClients) {
            if (c.userId === userId) return;
        }
        _userSnapshots.delete(userId);
    }

    function sendWs(ws, payloadStr) {
        if (ws && ws.readyState === 1) {
            try { ws.send(payloadStr); } catch (e) { /* ignore */ }
        }
    }

    function sendSse(res, eventName, payloadStr) {
        if (res && !res.writableEnded) {
            try {
                res.write(`event: ${eventName}\ndata: ${payloadStr}\n\n`);
            } catch (e) { /* ignore */ }
        }
    }

    function broadcastAll(type, payload = {}) {
        const message = JSON.stringify({ type, payload, ts: Date.now() });
        for (const c of wsClients) {
            sendWs(c.ws, message);
        }
        for (const c of sseClients) {
            sendSse(c.res, type, message);
        }
    }

    function broadcastToUser(userId, type, payload = {}) {
        const uid = String(userId || '');
        if (!uid) return;
        const message = JSON.stringify({ type, payload, ts: Date.now() });
        for (const c of wsClients) {
            if (c.userId === uid) sendWs(c.ws, message);
        }
        for (const c of sseClients) {
            if (c.userId === uid) sendSse(c.res, type, message);
        }
    }

    function getConnectedUserIds() {
        const ids = new Set();
        for (const c of wsClients) {
            if (c.userId) ids.add(c.userId);
        }
        for (const c of sseClients) {
            if (c.userId) ids.add(c.userId);
        }
        return ids;
    }

    function buildUserSnap(data, uid) {
        const u = data && data.users ? data.users[uid] : null;
        const userNotifs = (u && Array.isArray(u.notifications)) ? u.notifications : [];
        const globalBroadcasts = Array.isArray(data?.broadcasts) ? data.broadcasts : [];
        const supportMsgs = (data?.supportMessages && Array.isArray(data.supportMessages[uid]))
            ? data.supportMessages[uid]
            : ((u && Array.isArray(u.messages)) ? u.messages : []);

        const currentAdminId = String(
            data?.apiKeys?.adminId || data?.settings?.adminId || data?.adminSettings?.adminId || process.env.ADMIN_ID || ''
        ).trim();
        const isAdminUser = Boolean(
            u && (
                (currentAdminId && currentAdminId !== '0' && String(u.id || uid).trim() === currentAdminId) ||
                (!currentAdminId && (u.role === 'admin' || u.role === 'superadmin'))
            )
        );

        const userSummary = u ? {
            tokens: Number(u.balance_tokens ?? u.tokens ?? 0),
            Gems: Number(u.balance_Gems ?? u.Gems ?? u.gems ?? 0),
            usd: Number(u.usd ?? 0),
            verified: !!u.verified,
            adminVerified: !!u.adminVerified,
            banned: !!u.banned,
            role: u.role || 'user',
            isAdmin: isAdminUser,
            unlimitedBalance: isAdminUser,
            apiStatus: u.apiStatus || 'allow',
            invites: Number(u.invites || 0),
            dailyStreak: Number(u.dailyStreak || 0),
            lastClaim: Number(u.lastDailyClaim || u.lastClaim || 0),
            completedTasks: Array.isArray(u.completedTasks) ? u.completedTasks : [],
            historyCount: Array.isArray(u.history) ? u.history.length : 0,
            historyTopDate: Array.isArray(u.history) && u.history[0] ? u.history[0].date : 0,
            purchasedCount: Array.isArray(u.purchasedAccounts) ? u.purchasedAccounts.length : 0
        } : null;

        const notifSig = {
            uc: userNotifs.length,
            ur: userNotifs.filter(n => !n.read).length,
            uLast: userNotifs[0] ? `${userNotifs[0].id}:${userNotifs[0].read}:${userNotifs[0].claimed}` : '',
            gb: globalBroadcasts.length,
            gbLast: globalBroadcasts[0] ? globalBroadcasts[0].id : ''
        };

        const msgSig = {
            c: supportMsgs.length,
            last: supportMsgs[supportMsgs.length - 1] ? supportMsgs[supportMsgs.length - 1].timestamp : 0
        };

        return {
            userSummary,
            userHash: hashValue(userSummary),
            notifHash: hashValue(notifSig),
            msgHash: hashValue(msgSig)
        };
    }

    function snapshotUserForClient(uid) {
        if (!_db || !_db.data || !uid) return;
        if (!_userSnapshots.has(uid)) {
            const snap = buildUserSnap(_db.data, uid);
            _userSnapshots.set(uid, {
                userHash: snap.userHash,
                notifHash: snap.notifHash,
                msgHash: snap.msgHash
            });
        }
    }

    function computeGlobalHashes(data) {
        const s = (data && data.settings) || {};
        const configObj = {
            features: s.features || {},
            featureFlags: (data && data.featureFlags) || {},
            adminSettings: (data && data.adminSettings) ? {
                botName: data.adminSettings.botName,
                requireTelegram: data.adminSettings.requireTelegram,
                supportCost: data.adminSettings.supportCost,
                welcomeCredits: data.adminSettings.welcomeCredits
            } : {},
            costs: s.costs || {},
            maintenance: !!s.maintenance,
            botName: s.botName,
            supportLink: s.supportLink,
            requiredChannel: s.requiredChannel,
            requiredGroup: s.requiredGroup,
            autoFolderLink: s.autoFolderLink,
            emailServiceEnabled: s.emailServiceEnabled,
            tempMailEnabled: s.tempMailEnabled,
            refBonus: s.refBonus,
            dailyBonus: s.dailyBonus,
            taskReward: s.taskReward,
            usdToToken: s.usdToToken,
            usdToGems: s.usdToGems,
            gemToToken: s.gemToToken
        };
        const catalogObj = {
            services: data?.services,
            serviceItems: data?.serviceItems,
            serviceCategories: data?.serviceCategories,
            shopItems: data?.shopItems,
            tasks: data?.tasks,
            cards: data?.cards,
            cardPrices: data?.cardPrices,
            vpnAccounts: data?.vpnAccounts,
            vpnPrices: data?.vpnPrices,
            userItemSalesCount: Array.isArray(data?.userItemSales) ? data.userItemSales.length : 0,
            userItemSalesStatus: Array.isArray(data?.userItemSales) ? data.userItemSales.map(i => `${i.id}:${i.status}:${i.stock}`) : []
        };
        return {
            configHash: hashValue(configObj),
            catalogHash: hashValue(catalogObj)
        };
    }

    function flushDiffs() {
        if (!_db || !_db.data) return;
        const hasAnyClients = wsClients.size > 0 || sseClients.size > 0;
        const data = _db.data;
        const { configHash, catalogHash } = computeGlobalHashes(data);

        if (_lastGlobalConfigHash && configHash !== _lastGlobalConfigHash) {
            _lastGlobalConfigHash = configHash;
            if (hasAnyClients) broadcastAll('config:updated', { configHash });
        } else if (!_lastGlobalConfigHash) {
            _lastGlobalConfigHash = configHash;
        }

        if (_lastGlobalCatalogHash && catalogHash !== _lastGlobalCatalogHash) {
            _lastGlobalCatalogHash = catalogHash;
            if (hasAnyClients) broadcastAll('catalog:updated', { catalogHash });
        } else if (!_lastGlobalCatalogHash) {
            _lastGlobalCatalogHash = catalogHash;
        }

        if (!hasAnyClients) return;

        const connectedUids = getConnectedUserIds();
        for (const uid of connectedUids) {
            const snap = buildUserSnap(data, uid);
            const prev = _userSnapshots.get(uid);
            if (!prev) {
                _userSnapshots.set(uid, {
                    userHash: snap.userHash,
                    notifHash: snap.notifHash,
                    msgHash: snap.msgHash
                });
                continue;
            }
            if (snap.userHash !== prev.userHash) {
                prev.userHash = snap.userHash;
                if (snap.userSummary) {
                    broadcastToUser(uid, 'user:updated', snap.userSummary);
                }
            }
            if (snap.notifHash !== prev.notifHash) {
                prev.notifHash = snap.notifHash;
                broadcastToUser(uid, 'notifications:updated', { uid });
            }
            if (snap.msgHash !== prev.msgHash) {
                prev.msgHash = snap.msgHash;
                broadcastToUser(uid, 'messages:updated', { uid });
            }
        }
    }

    function scheduleDiff() {
        if (_diffTimer) return;
        _diffTimer = setTimeout(() => {
            _diffTimer = null;
            try {
                flushDiffs();
            } catch (e) {
                console.error('[LIVE_HUB] Diff error:', e.message);
            }
        }, 120);
    }

    function hookDatabase(db) {
        if (!db || db._liveHubHooked) return;
        _db = db;
        db._liveHubHooked = true;

        if (db.data) {
            const { configHash, catalogHash } = computeGlobalHashes(db.data);
            _lastGlobalConfigHash = configHash;
            _lastGlobalCatalogHash = catalogHash;
        }

        const origSave = db.save.bind(db);
        db.save = function (...args) {
            const res = origSave(...args);
            scheduleDiff();
            return res;
        };
    }

    function attachSseEndpoint(app) {
        if (!app) return;
        app.get('/api/live/stream', (req, res) => {
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            if (typeof res.flushHeaders === 'function') res.flushHeaders();

            const rawUid = req.query.userId || req.headers['x-user-id'];
            const userId = (rawUid && /^\d+$/.test(String(rawUid))) ? String(rawUid) : null;
            const client = { res, userId };
            sseClients.add(client);
            if (userId) snapshotUserForClient(userId);

            sendSse(res, 'connected', JSON.stringify({ type: 'connected', ts: Date.now() }));

            const keepAlive = setInterval(() => {
                if (!res.writableEnded) {
                    try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
                }
            }, 25000);

            req.on('close', () => {
                clearInterval(keepAlive);
                sseClients.delete(client);
                cleanupUnusedUserSnapshot(userId);
            });
        });
    }

    function publishUser(userId) {
        if (!_db || !_db.data || !userId) return;
        const uid = String(userId);
        const snap = buildUserSnap(_db.data, uid);
        if (snap && snap.userSummary) {
            _userSnapshots.set(uid, {
                userHash: snap.userHash,
                notifHash: snap.notifHash,
                msgHash: snap.msgHash
            });
            broadcastToUser(uid, 'user:updated', snap.userSummary);
        }
        scheduleDiff();
    }

    function publishAll(type = 'config:updated', payload = {}) {
        broadcastAll(type, payload);
    }

    return {
        wss,
        hookDatabase,
        attachSseEndpoint,
        broadcastAll,
        broadcastToUser,
        publishUser,
        publishAll,
        scheduleDiff
    };
}

module.exports = createLiveHub();
