const fs = require('fs');
const path = require('path');
require('dotenv').config();

const SEED_DB_FILE = path.join(__dirname, 'database.json');
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.RENDER_DISK_PATH || process.env.FLY_VOLUME_DIR || __dirname;
try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (e) {
    console.warn('⚠️ Could not ensure DATA_DIR:', e.message);
}
const DB_FILE = path.join(DATA_DIR, 'database.json');
const DB_BAK_FILE = path.join(DATA_DIR, 'database.json.bak');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

// If running with an external persistent volume that does not have database.json yet, seed it once
try {
    if (DB_FILE !== SEED_DB_FILE && !fs.existsSync(DB_FILE) && fs.existsSync(SEED_DB_FILE)) {
        fs.copyFileSync(SEED_DB_FILE, DB_FILE);
        console.log(`📦 Seeded initial database.json to persistent volume: ${DB_FILE}`);
    }
} catch (e) {
    console.warn('⚠️ Could not seed database.json to DATA_DIR:', e.message);
}

// Default initial data
const defaultData = {
    users: {},
    groups: {}, // Store Group/Channel IDs
    moderationStats: { deletedMessages: 0 },
    codes: {},
    settings: {
        dailyBonus: 50,
        refBonus: 50, // Updated to 50
        systemVersion: Date.now(), // Real-time update tracker
        taskReward: 10,
        adReward: 5,
        zeroBalanceAdReward: 5,
        countryAdRewards: {
            "USA": 15,
            "GBR": 12,
            "CAN": 12,
            "AUS": 12,
            "DEU": 10,
            "FRA": 10,
            "IND": 5,
            "BGD": 4,
            "PAK": 4
        },
        costs: {
            spotify: 50,
            youtube: 50,
            teacher: 100, // Bolt.new
            gpt: 100,
            military: 100,
            gemini: 50,
            gmail: 20,
            hotmail: 25,
            tempmail: 10,
            student: 50,
            renewmail: 30,
            live2fa: 10,
            liveInstagram: 1,
            proxyChecker: 1
        },
        transferCost: 5, // Default transfer fee
        supportCost: 10,
        // Exchange Rates: 1 USD = 1000 Gems, 1 Gem = 100 Tokens
        usdToGems: 1000,
        gemToToken: 100,
        usdToToken: 100000,
        exchangeFee: 2,   // 2% fee
        transferFee: 5    // 5% fee
    },
    tasks: {
        "task_youtube": {
            name: "Youtube Channel",
            url: "https://youtube.com/@AutosVerify",
            reward: 10,
            gems: 1
        },
        "task_telegram_group": {
            name: "Telegram Group",
            url: "https://t.me/AutosVerifyGroup",
            reward: 10,
            gems: 1
        },
        "task_telegram_channel": {
            name: "Telegram Channel",
            url: "https://t.me/AutosVerifyCh",
            reward: 10,
            gems: 1
        }
    },
    cards: {
        "gemini": [],
        "chatgpt": [],
        "spotify": []
    },
    cardPrices: {
        "gemini": 150,
        "chatgpt": 200,
        "spotify": 50
    },
    serviceNames: {},
    scheduledBroadcasts: [],
    tickets: [],
    payments: [],
    transactions: [], // NEW: Transaction history
    serverLogs: [], // NEW: Log for server problems
    vpnAccounts: {
        "nordvpn": [],
        "expressvpn": [],
        "surfshark": [],
        "cyberghost": [],
        "protonvpn": []
    },
    vpnPrices: {
        "nordvpn": 100,
        "expressvpn": 120,
        "surfshark": 80,
        "cyberghost": 70,
        "protonvpn": 90
    },
    vpnServiceNames: {
        "nordvpn": "🛡️ NordVPN",
        "expressvpn": "⚡ ExpressVPN",
        "surfshark": "🦈 Surfshark",
        "cyberghost": "👻 CyberGhost",
        "protonvpn": "🔒 ProtonVPN"
    },
    // Email Pool for Premium Services
    emailPool: {
        gmail: [],   // Array of { email, password, note, addedAt, assignedTo, assignedAt }
        hotmail: []
    },
    // Manual Numbers Pool
    manualNumbers: [], // Array of { id, platform, number, otp, status, addedAt }
    // API Keys and Configuration
    apiKeys: {
        adminId: process.env.ADMIN_ID || '',
        openRouterKey: '',
        bytezKey: '',
        miniAppUrl: 'https://autosverify.up.railway.app',
        backupBotToken: process.env.BACKUP_BOT_TOKEN || '',
        requiredChannel: '@AutosVerify',
        requiredGroup: '@AutosVerifyCh',
        requiredChannels: ['@AutosVerify'],
        requiredGroups: ['@AutosVerifyCh', '@AutosVerifyBD'],
        smtpLabsKey: '',
        gmailClientId: '',
        gmailClientSecret: ''
    },
    // Service Categories for new Services Management system
    serviceCategories: [
        {
            id: "virtual-cards",
            name: "Virtual Cards",
            description: "API Keys & Accounts",
            icon: "fa-credit-card",
            color: "from-orange-500 to-red-600",
            type: "card",
            order: 1
        },
        {
            id: "vpn",
            name: "VPN Services",
            description: "VPN Accounts & Keys",
            icon: "fa-shield-alt",
            color: "from-cyan-500 to-blue-600",
            type: "account",
            order: 2
        }
    ],
    // Service Items with their types and stock
    serviceItems: {
        "gemini": { categoryId: "virtual-cards", type: "apikey", name: "Gemini", icon: "fa-brain", color: "from-purple-500 to-pink-600", price: 150 },
        "chatgpt": { categoryId: "virtual-cards", type: "apikey", name: "ChatGPT", icon: "fa-robot", color: "from-green-500 to-emerald-600", price: 200 },
        "4jibit": { categoryId: "virtual-cards", type: "apikey", name: "4jibit", icon: "fa-key", color: "from-blue-500 to-indigo-600", price: 100 },
        "spotify": { categoryId: "virtual-cards", type: "account", name: "Spotify", icon: "fa-music", color: "from-green-400 to-green-600", price: 50 },
        "nordvpn": { categoryId: "vpn", type: "account", name: "NordVPN", icon: "fa-shield-alt", color: "from-blue-600 to-blue-800", price: 100 },
        "expressvpn": { categoryId: "vpn", type: "account", name: "ExpressVPN", icon: "fa-bolt", color: "from-red-500 to-red-700", price: 120 },
        "surfshark": { categoryId: "vpn", type: "account", name: "Surfshark", icon: "fa-water", color: "from-cyan-500 to-teal-600", price: 80 },
        "cyberghost": { categoryId: "vpn", type: "account", name: "CyberGhost", icon: "fa-ghost", color: "from-yellow-500 to-orange-600", price: 70 },
        "protonvpn": { categoryId: "vpn", type: "account", name: "ProtonVPN", icon: "fa-lock", color: "from-purple-600 to-indigo-800", price: 90 }
    },
    adminSettings: {
        supportCost: 10,
        gmailCost: 20, // Default Gmail Cost
        tempMailCost: 10, // Default Temp Mail Cost
        hotmailCost: 25, // Default Hotmail Cost
        studentEmailCost: 50, // Default Student Email Cost
        renewMailCost: 30, // Default Custom Renew Cost
        creditRates: {
            crypto: 0.01,
            bkash: 1,
            nagad: 1
        },
        // Welcome credits for new users
        welcomeCredits: 50,
        botName: 'Auto Verify', // Customizable bot display name
        requireTelegram: false, // Disabled until enabled from Admin Button Management
        autoApproveJoinRequests: true, // NEW: Auto-approve join requests to groups/channels
        // Mother Email (IMAP) Configurations
        motherEmailConfigs: {
            gmail: { email: '', password: '', host: 'imap.gmail.com', port: 993 },
            hotmail: { email: '', password: '', host: 'imap-mail.outlook.com', port: 993 }
        },
        // Group Management Settings
        groupManagement: {
            autoDeleteSystemMessages: true, // Auto-delete join/leave messages
            deleteJoinMessages: true,
            deleteLeaveMessages: true,
            deletePinMessages: true,
            deleteVoiceChatStarted: true,
            deleteVoiceChatEnded: true,
            deleteVideoChatStarted: true,
            deleteVideoChatEnded: true,
            deleteVideoChatScheduled: true,
            deleteVideoChatParticipantsInvited: true,
            deleteProximityAlertTriggered: false,
            deleteAutoDeleteTimerChanged: false,
            deleteMessageAutoDeleteTimerChanged: false,
            deleteMigrateToChat: false,
            deleteMigrateFromChat: false,
            deleteChannelChatCreated: false,
            deleteSupergroupChatCreated: false,
            deleteDeleteGroupPhoto: false,
            deleteDeleteGroupStickerSet: false,
            deleteGroupPhotoChanged: false,
            deleteGroupStickerSetChanged: false,
            deleteTitleChanged: false,
            deleteDescriptionChanged: false,
            deletePinnedMessage: true,
            deleteGeneralForumTopicHidden: false,
            deleteGeneralForumTopicUnhidden: false,
            deleteForumTopicCreated: false,
            deleteForumTopicEdited: false,
            deleteForumTopicClosed: false,
            deleteForumTopicReopened: false,
            deleteForumTopic: false,
            deleteForumTopicIsGeneral: false,
            deleteWebAppData: false,
            deleteWebAppDataSent: false,
            deleteWebAppDataReceived: false,
            deletePassportData: false,
            deletePassportDataSent: false,
            deletePassportDataReceived: false,
            deleteProximityAlertTriggeredIn: false,
            deleteProximityAlertTriggeredOut: false,
            deleteBoostAdded: false,
            deleteChatBackgroundSet: false,
            deleteChatBackground: false,
            deleteGiveawayCreated: false,
            deleteGiveawayCompleted: false,
            deleteGiveawayWinners: false,
            deleteGiveawayPrizeStars: false,
            deletePaidMediaPurchased: false,
            deleteUsersShared: false,
            deleteChatShared: false,
            deleteConnectedWebsite: false,
            deleteWriteAccessAllowed: false,
            deleteVideoMessage: false,
            deleteVoiceMessage: false,
            deleteContact: false,
            deleteLocation: false,
            deleteVenue: false,
            deletePoll: false,
            deleteDice: false,
            deleteGame: false,
            deleteInvoice: false,
            deleteSuccessfulPayment: false,
            deleteSuccessfulPaymentStars: false,
            deleteRefundedPayment: false,
            deletePaymentRefunded: false,
            deleteGiftSent: false,
            deleteGiftReceived: false,
            deleteStarGiftSent: false,
            deleteStarGiftReceived: false,
            deleteStarTransaction: false,
            deleteStarTransactions: false,
            deleteChatJoinRequest: false,
            deleteChatMemberUpdated: false,
            deleteChatMember: false,
            deleteChatMembers: false,
            deleteChatMemberCount: false,
            deleteChatMemberStatus: false,
            deleteChatMemberUsername: false,
            deleteChatMemberFirstName: false,
            deleteChatMemberLastName: false,
            deleteChatMemberLanguageCode: false,
            deleteChatMemberIsBot: false,
            deleteChatMemberIsPremium: false,
            deleteChatMemberAddedToAttachmentMenu: false,
            deleteChatMemberCanJoinGroups: false,
            deleteChatMemberCanReadAllGroupMessages: false,
            deleteChatMemberSupportsInlineQueries: false
        }
    },
    featureFlags: {
        // Admin Panel Buttons
        admin_manage_user: true,
        admin_manage_cards: true,
        admin_manage_apps: true,
        admin_manage_vpn: true,
        admin_manage_codes: true,
        admin_manage_tasks: true,
        admin_manage_costs: true,
        admin_payments: true,
        admin_backup: true,
        admin_settings: true,
        admin_stats: true,
        admin_broadcast: true,
        admin_upload_file: true,
        admin_group_controller: true,
        // User Features
        buy_cards: true,
        buy_vpn: true,
        buy_premium_app: true,
        verification: true,
        support: true,
        referral: true,
        daily_bonus: true,
        tasks: true,
        transfer: true,
        redeem_code: true,
        premiumMail: true,
        home_premiumMail: true,
        joinRequired: false,
        requireTelegram: false
    },
    services: {},
    shopItems: {},
    itemSales: {}, // NEW: User item submissions for selling
    joinRequests: [], // Telegram Group/Channel join requests
    // Generic API Providers (New System)
    providers: {}, // { id: { title, type, apiUrl, apiKey (enc), priority, status, healthStats... } }
    broadcasts: [], // Ensure broadcast storage structure
    pendingDeposits: [], // { id, userId, method, amount, txnId, screenshot, date, status: 'pending'|'approved'|'rejected', autoApproved: true|false }
    cryptoMethods: {
        bkash: { name: "bKash", type: "local", subtitle: "Personal (Send Money) · Instant BDT", details: "01700000000", email: "", qr: "/api/qr?text=01700000000", autoQr: true, qrContent: "01700000000", status: "active" },
        nagad: { name: "Nagad", type: "local", subtitle: "Personal (Send Money) · Instant BDT", details: "01800000000", email: "", qr: "/api/qr?text=01800000000", autoQr: true, qrContent: "01800000000", status: "active" },
        rocket: { name: "Rocket", type: "local", subtitle: "Personal (Send Money) · Instant BDT", details: "01900000000", email: "", qr: "/api/qr?text=01900000000", autoQr: true, qrContent: "01900000000", status: "active" },
        binance: { name: "Binance Pay", type: "crypto", subtitle: "Binance Pay · Instant USD", details: "39996280", email: "boyearn705@gmail.com", qr: "/api/qr?text=39996280", autoQr: true, qrContent: "39996280", status: "active" }
    },
    sellingRewards: {
        "Gmail": 50,
        "TikTok": 100,
        "Facebook": 80,
        "Telegram": 120,
        "Discord": 150,
        "Other": 40,
        "2faMultiplier": 1.5 // 50% bonus
    },
    adSettings: {
        moneytag: {
            publisherId: "10602267",
            adUnitId: "show_10602267",
            sdkFunc: "show_10602267",
            sdkUrl: "//libtl.com/sdk.js",
            scriptCode: "<script src='//libtl.com/sdk.js' data-zone='10602267' data-sdk='show_10602267'></script>",
            directUrl: "",
            rewardFormat: "auto",
            inAppEnabled: true,
            inAppSettings: {
                frequency: 2,
                capping: 0.1,
                interval: 30,
                timeout: 5,
                everyPage: false
            },
            placements: {
                watchAd: true,
                homeBanner: true,
                zeroBalance: true,
                dailyBonus: true,
                giftClaim: true,
                quizScratch: true,
                taskVerify: true,
                inAppAuto: true
            },
            enabled: true
        }
    }
};

/* Encryption Helper */
const crypto = require('crypto');
const ENCRYPTION_KEY = (process.env.ENCRYPTION_KEY || 'default_secret_key_32_bytes_long____').padEnd(32, '0').slice(0, 32);
const IV_LENGTH = 16;

function encrypt(text) {
    if (!text) return null;
    try {
        let iv = crypto.randomBytes(IV_LENGTH);
        let cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(ENCRYPTION_KEY), iv);
        let encrypted = cipher.update(text);
        encrypted = Buffer.concat([encrypted, cipher.final()]);
        return iv.toString('hex') + ':' + encrypted.toString('hex');
    } catch (e) { console.error("Encrypt Error:", e); return null; }
}

function decrypt(text) {
    if (!text) return null;
    try {
        let textParts = text.split(':');
        let iv = Buffer.from(textParts.shift(), 'hex');
        let encryptedText = Buffer.from(textParts.join(':'), 'hex');
        let decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(ENCRYPTION_KEY), iv);
        let decrypted = decipher.update(encryptedText);
        decrypted = Buffer.concat([decrypted, decipher.final()]);
        return decrypted.toString();
    } catch (e) { console.error("Decrypt Error:", e); return null; }
}


// ==================== MYSQL POOL ====================
const mysql = require('mysql2/promise');
let pool = null;

function getPool() {
    if (!pool) {
        pool = mysql.createPool({
            host: process.env.DB_HOST || 'localhost',
            port: parseInt(process.env.DB_PORT || '3306'),
            user: process.env.DB_USER || 'root',
            password: process.env.DB_PASSWORD || '',
            database: process.env.DB_NAME || 'autosverify',
            waitForConnections: true,
            connectionLimit: 10,
            queueLimit: 0,
            connectTimeout: 5000  // 5 s — fail fast when DB is unavailable (e.g. local dev)
        });
    }
    return pool;
}

class Database {
    constructor() {
        this.data = defaultData;
        this.ready = false;
        this.DB_FILE = DB_FILE; // Expose for server.js file size stats
        this.BACKUP_DIR = BACKUP_DIR;
        this.DATA_DIR = DATA_DIR;

        this._mysqlSaveTimer = null;
        this._mysqlSavePending = false;
        this._mysqlAvailable = false; // Track if MySQL is reachable
        
        // ===== BAN CACHING SYSTEM =====
        // In-memory cache for banned IDs (for instant lookup without DB read)
        this._bannedCache = new Map(); // { userId -> true }
        this._banCacheTime = 0; // Last update time
        this._BAN_CACHE_TTL = 5 * 60 * 1000; // Refresh every 5 minutes
        
        // Real-time update tracking
        this._systemVersion = Date.now();

        this._isWiped = false;

        // Initialize Asynchronously
        this.dbReady = this.init();
    }

    async load() {
        console.log("🔄 Manual Database Load triggered...");
        this.ready = false;
        await this.init();
        return this.data;
    }

    _readValidJsonFile(filePath) {
        try {
            if (!filePath || !fs.existsSync(filePath)) return null;
            const raw = fs.readFileSync(filePath, 'utf8');
            if (!raw || !raw.trim()) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            return parsed;
        } catch (e) {
            console.error(`[DB] Corrupt or unreadable JSON file (${filePath}):`, e.message);
            return null;
        }
    }

    _recoverLocalData() {
        let localData = this._readValidJsonFile(DB_FILE);
        if (localData) return localData;

        // Primary database.json failed/corrupted — recover automatically from .bak
        const bakData = this._readValidJsonFile(DB_BAK_FILE);
        if (bakData) {
            console.warn('🛡️ Recovered database from database.json.bak after primary file error!');
            return bakData;
        }

        // Fallback: check backups/ directory for most recent valid JSON snapshot
        try {
            if (fs.existsSync(BACKUP_DIR)) {
                const files = fs.readdirSync(BACKUP_DIR)
                    .filter(f => f.endsWith('.json'))
                    .map(f => ({ name: f, mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
                    .sort((a, b) => b.mtime - a.mtime);
                for (const f of files) {
                    const recovered = this._readValidJsonFile(path.join(BACKUP_DIR, f.name));
                    if (recovered) {
                        console.warn(`🛡️ Recovered database from backup snapshot: ${f.name}`);
                        return recovered;
                    }
                }
            }
        } catch (e) {
            console.error('[DB] Backup recovery scan error:', e.message);
        }
        return null;
    }

    async init() {
        console.log("🛠️ Starting Database Initialization...");

        // 1. Try to connect to MySQL and create tables
        try {
            const db = getPool();
            let conn;
            try {
                conn = await db.getConnection();
                await conn.query(`
                    CREATE TABLE IF NOT EXISTS bot_settings (
                        \`key\` VARCHAR(255) PRIMARY KEY,
                        value LONGTEXT,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
                    )
                `);
                await conn.query(`
                    CREATE TABLE IF NOT EXISTS bot_users (
                        user_id BIGINT PRIMARY KEY,
                        data LONGTEXT,
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
                    )
                `);
                this._mysqlAvailable = true;
                console.log("✅ MySQL connected and tables ready.");
            } finally {
                if (conn) conn.release();
            }
        } catch (e) {
            this._mysqlAvailable = false;
            console.warn("⚠️ MySQL unavailable — falling back to local disk (database.json):", e.message);
        }

        // 2. Load local disk data with automatic .bak / backup recovery
        const localData = this._recoverLocalData();

        if (this._mysqlAvailable) {
            // 3a. Try to load data from MySQL
            let mysqlHasData = false;
            let mysqlReadFailed = false;
            try {
                const db = getPool();
                const [settingsRows] = await db.query('SELECT `key`, value FROM bot_settings');
                const [userRows] = await db.query('SELECT user_id, data FROM bot_users');

                if (settingsRows.length > 0 || userRows.length > 0) {
                    mysqlHasData = true;
                    // Apply settings rows to this.data
                    const merged = { ...defaultData };
                    for (const row of settingsRows) {
                        try { merged[row.key] = JSON.parse(row.value); } catch (_) { merged[row.key] = row.value; }
                    }
                    // Apply user rows
                    if (!merged.users) merged.users = {};
                    for (const row of userRows) {
                        try {
                            const userData = JSON.parse(row.data);
                            merged.users[String(row.user_id)] = userData;
                        } catch (_) {}
                    }
                    this.data = merged;
                    console.log("✅ Database loaded from MySQL. Keys:", Object.keys(this.data));
                    if (this.data.users) console.log("✅ Found users in MySQL. Count:", Object.keys(this.data.users).length);
                }
            } catch (e) {
                mysqlReadFailed = true;
                console.error("⚠️ Failed to load from MySQL (preserving existing data):", e.message);
            }

            // 3b. Only migrate local → MySQL if MySQL genuinely had 0 rows (not on query error!)
            if (mysqlReadFailed) {
                if (localData) {
                    this.data = { ...defaultData, ...localData };
                    console.warn("⚠️ Loaded recovered local disk due to MySQL read error; skipping MySQL overwrite.");
                }
            } else if (!mysqlHasData && localData) {
                console.log("📤 Migrating local data to MySQL...");
                this.data = { ...defaultData, ...localData };
                await this._upsertToMySQL();
                console.log("✅ Migration to MySQL complete.");
            } else if (!mysqlHasData && !localData) {
                console.warn("⚠️ No data found (local or MySQL). Starting fresh.");
            }
        } else {
            // 3c. MySQL unavailable — use local disk only
            if (localData) {
                this.data = { ...defaultData, ...localData };
                console.warn("⚠️ Using local disk fallback. MySQL syncing disabled.");
            } else {
                console.warn("⚠️ No data found (local or remote). Starting fresh.");
            }
        }

        // Preserve admin's saved joinRequired / requireTelegram toggles across restarts (default OFF if unset)
        if (!this.data.featureFlags) this.data.featureFlags = {};
        if (this.data.featureFlags.joinRequired === undefined) this.data.featureFlags.joinRequired = false;
        if (this.data.featureFlags.requireTelegram === undefined) this.data.featureFlags.requireTelegram = false;

        if (!this.data.apiKeys) this.data.apiKeys = {};
        this.data.apiKeys = { ...defaultData.apiKeys, ...this.data.apiKeys };
        if (!this.data.apiKeys.requiredChannels || !this.data.apiKeys.requiredChannels.length) {
            this.data.apiKeys.requiredChannels = ['@AutosVerify'];
        }
        if (!this.data.apiKeys.requiredGroups || !this.data.apiKeys.requiredGroups.length) {
            this.data.apiKeys.requiredGroups = ['@AutosVerifyCh', '@AutosVerifyBD'];
        }
        if (!this.data.apiKeys.requiredChannel) this.data.apiKeys.requiredChannel = '@AutosVerify';
        if (!this.data.apiKeys.requiredGroup) this.data.apiKeys.requiredGroup = '@AutosVerifyCh';
        if (this.data.apiKeys.adminId === undefined) this.data.apiKeys.adminId = defaultData.apiKeys.adminId;
        if (this.data.apiKeys.backupBotToken === undefined) this.data.apiKeys.backupBotToken = defaultData.apiKeys.backupBotToken;
        if (this.data.apiKeys.miniAppUrl === undefined) this.data.apiKeys.miniAppUrl = 'https://autosverify.up.railway.app';

        if (!this.data.adSettings || typeof this.data.adSettings !== 'object') {
            this.data.adSettings = {};
        }
        if (!this.data.adSettings.moneytag && !this.data.adSettings.monetag && !this.data.adSettings._monetagSeeded) {
            this.data.adSettings.moneytag = JSON.parse(JSON.stringify(defaultData.adSettings.moneytag));
            this.data.adSettings._monetagSeeded = true;
        }

        // Migrate deposit methods to clean direct 4-method structure (bKash, Nagad, Rocket, Binance)
        if (!this.data.settings) this.data.settings = {};
        if (!this.data.cryptoMethods || typeof this.data.cryptoMethods !== 'object') {
            this.data.cryptoMethods = {};
        }
        if (!this.data.settings._depositMethodsCleanedV2) {
            const legacyRemoved = new Set(['bitget', 'gateio', 'usdt', 'bitcoin', 'web3']);
            const cleaned = {};
            const orderedKeys = ['bkash', 'nagad', 'rocket', 'binance'];
            for (const key of orderedKeys) {
                const existing = this.data.cryptoMethods[key];
                const fallback = defaultData.cryptoMethods[key];
                cleaned[key] = existing
                    ? { ...fallback, ...existing, type: fallback.type }
                    : { ...fallback };
            }
            for (const [k, v] of Object.entries(this.data.cryptoMethods)) {
                if (!orderedKeys.includes(k) && !legacyRemoved.has(String(k).toLowerCase())) {
                    cleaned[k] = v;
                }
            }
            this.data.cryptoMethods = cleaned;
            this.data.settings._depositMethodsCleanedV2 = true;
        }
        if (!this.data.settings._localMethodsAutoQrV1) {
            for (const key of ['bkash', 'nagad', 'rocket']) {
                const m = this.data.cryptoMethods[key];
                if (m && typeof m === 'object' && !m.qrDisabled) {
                    const num = String(m.details || '').trim();
                    if (num) {
                        m.qr = `/api/qr?text=${encodeURIComponent(num)}`;
                        m.qrContent = num;
                        m.autoQr = true;
                    }
                }
            }
            this.data.settings._localMethodsAutoQrV1 = true;
        }
        if (this.data.cryptoMethods.binance && typeof this.data.cryptoMethods.binance === 'object') {
            const b = this.data.cryptoMethods.binance;
            if ((typeof b.qr === 'string' && b.qr.includes('api.qrserver.com')) || (b.autoQr && !b.qrDisabled)) {
                const payload = String(b.qrContent || b.details || '39996280').trim();
                b.qr = `/api/qr?text=${encodeURIComponent(payload)}`;
                b.qrContent = payload;
                b.autoQr = true;
            }
        }

        await this.save(true);

        this.ready = true;
        console.log("✅ Database is ready.");
    }

    deleteLocalBackup() {
        console.log("ℹ️ Local backup deletion skipped (kept for persistence safety).");
    }

    // Internal: upsert all data to MySQL
    async _upsertToMySQL() {
        if (!this._mysqlAvailable) return;
        let conn = null;
        try {
            const db = getPool();
            conn = await db.getConnection();
            // Upsert each top-level key except 'users'
            for (const [key, value] of Object.entries(this.data)) {
                if (key === 'users') continue;
                try {
                    const serialized = JSON.stringify(value);
                    await conn.query(
                        'INSERT INTO bot_settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value), updated_at=NOW()',
                        [key, serialized]
                    );
                } catch (e) {
                    console.error(`[MySQL] Failed to upsert setting key "${key}":`, e.message);
                }
            }
            // Upsert each user
            if (this.data.users && typeof this.data.users === 'object') {
                for (const [userId, userData] of Object.entries(this.data.users)) {
                    const numericUid = Number(userId);
                    if (!Number.isSafeInteger(numericUid) || numericUid <= 0) continue;
                    try {
                        const serialized = JSON.stringify(userData);
                        await conn.query(
                            'INSERT INTO bot_users (user_id, data) VALUES (?, ?) ON DUPLICATE KEY UPDATE data=VALUES(data), updated_at=NOW()',
                            [numericUid, serialized]
                        );
                    } catch (e) {
                        console.error(`[MySQL] Failed to upsert user ${userId}:`, e.message);
                    }
                }
            }
        } catch (e) {
            console.error("[MySQL] _upsertToMySQL error:", e.message);
        } finally {
            if (conn) {
                try { conn.release(); } catch (_) {}
            }
        }
    }

    async save(force = false) {
        if (!this.ready && !force) return;

        if (!this.data.settings) this.data.settings = {};
        this._systemVersion = Date.now();
        this.data.settings.systemVersion = this._systemVersion;

        // Always write local disk backup first (no data loss)
        this.saveLocalBackup();

        if (force) {
            if (this._mysqlSaveTimer) {
                clearTimeout(this._mysqlSaveTimer);
                this._mysqlSaveTimer = null;
            }
            this._mysqlSavePending = false;
            try {
                await this._upsertToMySQL();
            } catch (e) {
                console.error("[MySQL] Force sync error:", e.message);
            }
            return;
        }

        this._mysqlSavePending = true;
        if (this._mysqlSaveTimer) return;

        return new Promise((resolve) => {
            this._mysqlSaveTimer = setTimeout(async () => {
                this._mysqlSaveTimer = null;
                if (!this._mysqlSavePending) {
                    resolve();
                    return;
                }
                this._mysqlSavePending = false;
                try {
                    await this._upsertToMySQL();
                } catch (e) {
                    console.error("[MySQL] Debounced sync error:", e.message);
                }
                resolve();
            }, 50);
        });
    }

    saveLocalBackup() {
        const tmpFile = `${DB_FILE}.tmp.${process.pid}`;
        try {
            if (!this.data || typeof this.data !== 'object') return;
            const serialized = JSON.stringify(this.data, null, 2);
            if (!serialized || serialized.length < 10 || !serialized.trim().startsWith('{')) {
                console.error("❌ Aborted saveLocalBackup: serialized data invalid.");
                return;
            }
            const dir = path.dirname(DB_FILE);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

            // Rotate previous valid database.json to .bak before replacing
            if (fs.existsSync(DB_FILE)) {
                try {
                    const st = fs.statSync(DB_FILE);
                    if (st.size > 10) {
                        const bakTmp = `${DB_BAK_FILE}.tmp.${process.pid}`;
                        fs.copyFileSync(DB_FILE, bakTmp);
                        fs.renameSync(bakTmp, DB_BAK_FILE);
                    }
                } catch (_) {}
            }

            // Atomic write: write temp file then rename into place
            fs.writeFileSync(tmpFile, serialized, 'utf8');
            fs.renameSync(tmpFile, DB_FILE);
        } catch (e) {
            console.error("❌ Failed to save local backup atomically:", e.message);
            try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
        }
    }

    // SERVER LOGGING SYSTEM
    logError(type, message, context = {}) {
        if (!this.ready) return;
        const logEntry = {
            id: Date.now() + Math.random().toString(36).substr(2, 5),
            timestamp: new Date().toLocaleString(),
            type: type || 'error',
            message: message || 'Unknown error',
            context: context,
            status: 'unsolved'
        };
        if (!this.data.serverLogs) this.data.serverLogs = [];
        this.data.serverLogs.unshift(logEntry);
        // Keep only last 100 logs
        if (this.data.serverLogs.length > 100) {
            this.data.serverLogs = this.data.serverLogs.slice(0, 100);
        }
        this.save();
        console.warn(`⚠️ [LOGGED] ${type}: ${message}`);
    }

    clearLogs() {
        if (!this.ready) return false;
        this.data.serverLogs = [];
        this.save(true);
        return true;
    }

    solveLog(logId) {
        if (!this.ready || !Array.isArray(this.data.serverLogs)) return false;
        const log = this.data.serverLogs.find(l => l.id === logId);
        if (log) {
            log.status = 'solved';
            this.save(true);
            return true;
        }
        return false;
    }

    triggerSystemUpdate() {
        if (!this.ready) return;
        this._systemVersion = Date.now();
        if (!this.data.settings) this.data.settings = {};
        this.data.settings.systemVersion = this._systemVersion;
        this.save(true);
    }

    async wipe() {
        if (!this.ready) return;
        this._isWiped = true;

        // Clean user and system operational data
        this.data.users = {};
        this.data.groups = {};
        this.data.moderationStats = { deletedMessages: 0 };
        this.data.codes = {};
        this.data.tickets = [];
        this.data.payments = [];
        this.data.transactions = [];
        this.data.serverLogs = [];
        this.data.scheduledBroadcasts = [];
        this.data.mailSessions = {};
        this.data.numberSessions = {};
        this.data.gmails = [];
        this.data.smmOrders = [];
        this.data.itemSales = {};
        this.data.pendingDeposits = [];
        this.data.manualNumbers = [];
        this.data.pendingDeletions = [];
        this.data.liveStreams = {};
        this.data.emailPool = { gmail: [], hotmail: [] };

        if (this.data.cards) {
            Object.keys(this.data.cards).forEach(k => this.data.cards[k] = []);
        }
        if (this.data.vpnAccounts) {
            Object.keys(this.data.vpnAccounts).forEach(k => this.data.vpnAccounts[k] = []);
        }

        // Save local JSON backup
        this.saveLocalBackup();

        // Upsert wiped state to MySQL
        await this.save(true);

        // Realtime notification update
        this.triggerSystemUpdate();
        return true;
    }

    getUser(userId) {
        if (!userId) return null;
        
        // Handle common non-numeric strings silently
        const stringId = String(userId).trim();
        if (stringId === 'gifts' || stringId === 'undefined' || stringId === 'null') {
            return null;
        }

        const numericId = typeof userId === 'number' ? userId : parseInt(userId);
        if (isNaN(numericId) || numericId <= 0) {
            // Only log if it's not a common expected non-numeric string
            if (!/^[a-zA-Z_]+$/.test(stringId)) {
                console.error(`[DB] Invalid userId rejected: ${userId}`);
            }
            return null;
        }

        const id = numericId.toString();

        if (!this.data.users[id]) {
            const welcomeCredits = 200;
            this.data.users[id] = {
                id: numericId,
                balance: welcomeCredits,
                balance_tokens: welcomeCredits,
                tokens: welcomeCredits,
                gems: 200,
                Gems: 200,
                balance_Gems: 200,
                usd: 200.0,
                balance_usd: 200.0,
                joinedAt: Date.now(),
                referrer: null,
                lastDaily: null,
                tasksDone: [],
                referralCount: 0,
                referredBy: null,
                username: null,
                successfulVerifications: 0,
                failedVerifications: 0,
                cardsPurchased: 0,
                blocked: false,
                adminVerified: false,
                isSuspended: false,
                language: 'en',
                lastActive: Date.now(),
                dailyStreak: 0,
                lastDaily: 0,
                apiStatus: 'allow',
                history: [
                    {
                        type: 'bonus',
                        amount: welcomeCredits,
                        reward: `+${welcomeCredits} Tokens`,
                        date: Date.now(),
                        detail: 'Welcome Bonus'
                    }
                ]
            };
            this.save();
        } else {
            if (id === '12345678') {
                const u = this.data.users[id];
                if ((u.tokens || 0) < 200) u.tokens = 200;
                if ((u.balance_tokens || 0) < 200) u.balance_tokens = 200;
                if ((u.gems || 0) < 200) u.gems = 200;
                if ((u.Gems || 0) < 200) u.Gems = 200;
                if ((u.balance_Gems || 0) < 200) u.balance_Gems = 200;
                if ((u.usd || 0) < 200) u.usd = 200.0;
            }
            // Only initialize missing history field for unmigrated records — never refill intentionally cleared history ([])
            const existing = this.data.users[id];
            if (!Array.isArray(existing.history) && !existing.historyCleared) {
                existing.history = [];
                this.save();
            }
        }

        // Auto-sync gems: if Gems and balance_Gems differ, take the higher value
        const u = this.data.users[id];
        const gemsA = parseFloat(u.Gems || 0);
        const gemsB = parseFloat(u.balance_Gems || 0);
        if (gemsA !== gemsB) {
            const synced = Math.max(gemsA, gemsB);
            u.Gems = synced;
            u.balance_Gems = synced;
            // No immediate save here — will be saved on next write operation
        }

        return this.data.users[id];
    }

    updateUserActivity(userId) {
        if (!this.data.users) return;
        const id = userId.toString();
        if (this.data.users[id]) {
            this.data.users[id].lastActive = Date.now();
            this.save();
        }
    }

    saveGroup(chatId, title, type, memberCount, extra = {}) {
        if (!this.data.groups) this.data.groups = {};
        const id = chatId.toString();
        const prev = this.data.groups[id] || {};

        this.data.groups[id] = {
            ...prev,
            id: chatId,
            title: title || prev.title || id,
            type: type || prev.type || 'group',
            username: extra.username !== undefined ? extra.username : (prev.username || ''),
            inviteLink: extra.inviteLink !== undefined ? extra.inviteLink : (prev.inviteLink || ''),
            memberCount: memberCount || prev.memberCount || 0,
            addedAt: prev.addedAt || Date.now(),
            lastActive: Date.now(),
            settings: {
                welcomeEnabled: true,
                welcomeMode: 'dm', // default to direct private DM to prevent group spam
                welcomeText: '',
                welcomeImageEnabled: true,
                welcomeCardTheme: 'cyber', // 'cyber' | 'emerald' | 'royal' | 'sunset'
                welcomeCardSubtitle: '',
                autoDeleteSeconds: 60,
                autoApproveJoin: true,
                antiLink: false,
                antiSpam: false,
                captchaEnabled: false,
                captchaTimeoutSeconds: 90,
                captchaAction: 'mute', // 'mute' | 'kick'
                nightModeEnabled: false,
                nightStartHour: 23,
                nightEndHour: 7,
                nightLockedNow: false,
                autoFilters: [],
                warnEnabled: true,
                maxWarns: 3,
                warnAction: 'mute', // 'mute' | 'kick' | 'ban'
                forceSubChannels: [],
                activityRewardEnabled: false,
                activityRewardAmount: 5,
                ...(prev.settings || {}),
                ...(extra.settings || {})
            }
        };
        this.save();
    }

    getGroup(chatId) {
        if (!this.data.groups) this.data.groups = {};
        const id = String(chatId);
        return this.data.groups[id] || null;
    }

    updateGroupSettings(chatId, newSettings = {}) {
        if (!this.data.groups) this.data.groups = {};
        const id = String(chatId);
        if (!this.data.groups[id]) {
            this.data.groups[id] = {
                id: chatId,
                title: id,
                type: String(chatId).startsWith('@') ? 'channel' : 'group',
                memberCount: 0,
                addedAt: Date.now(),
                lastActive: Date.now(),
                settings: {}
            };
        }
        const prevSettings = this.data.groups[id].settings || {};
        this.data.groups[id].settings = {
            ...prevSettings,
            ...newSettings
        };
        this.data.groups[id].lastActive = Date.now();
        this.save();
        return this.data.groups[id];
    }

    getGroups() {
        if (!this.data.groups) this.data.groups = {};

        // Auto-register configured required channel/group if set in API keys or settings
        const apiKeys = this.data.apiKeys || {};
        const settings = this.data.settings || {};

        const reqChannel = apiKeys.requiredChannel || settings.requiredChannel || '';
        const reqGroup = apiKeys.requiredGroup || settings.requiredGroup || '';

        if (reqChannel) {
            const key = reqChannel.startsWith('@') ? reqChannel : ('@' + reqChannel);
            if (!this.data.groups[key] && !this.data.groups[reqChannel]) {
                this.data.groups[key] = {
                    id: key,
                    title: reqChannel,
                    type: 'channel',
                    memberCount: 0,
                    addedAt: Date.now(),
                    lastActive: Date.now()
                };
            }
        }

        if (reqGroup) {
            const key = reqGroup.startsWith('@') ? reqGroup : ('@' + reqGroup);
            if (!this.data.groups[key] && !this.data.groups[reqGroup]) {
                this.data.groups[key] = {
                    id: key,
                    title: reqGroup,
                    type: 'group',
                    memberCount: 0,
                    addedAt: Date.now(),
                    lastActive: Date.now()
                };
            }
        }

        if (Object.keys(this.data.groups).length === 0 && !reqChannel && !reqGroup) {
            this.data.groups['@MyTelegramChannel'] = {
                id: '@MyTelegramChannel',
                title: 'My Telegram Channel',
                type: 'channel',
                memberCount: 1250,
                addedAt: Date.now(),
                lastActive: Date.now()
            };
            this.data.groups['@MyTelegramGroup'] = {
                id: '@MyTelegramGroup',
                title: 'My Telegram Group',
                type: 'group',
                memberCount: 450,
                addedAt: Date.now(),
                lastActive: Date.now()
            };
        }

        return Object.values(this.data.groups || {});
    }

    incrementDeletedMessages(count = 1) {
        if (!this.data.moderationStats) this.data.moderationStats = { deletedMessages: 0 };
        this.data.moderationStats.deletedMessages += count;
        this.save();
    }

    getDeletedMessagesCount() {
        return this.data.moderationStats?.deletedMessages || 0;
    }

    async updateUser(userOrId, updates = null, forceSave = false) {
        // Handle both formats: updateUser(userObject) or updateUser(userId, updates)
        let userId, userData;

        if (typeof userOrId === 'object' && userOrId.id !== undefined) {
            // First format: updateUser(userObject)
            userId = userOrId.id;
            userData = userOrId;
        } else {
            // Second format: updateUser(userId, updates)
            userId = userOrId;
            userData = updates;
        }

        // Validate userId
        const numericId = typeof userId === 'number' ? userId : parseInt(userId);
        if (isNaN(numericId) || numericId <= 0) {
            console.error(`[DB] updateUser: Invalid userId rejected: ${userId}`);
            return false;
        }

        const id = numericId.toString();

        // If user doesn't exist, create it
        if (!this.data.users[id]) {
            this.data.users[id] = {
                id: numericId,
                balance: 0,
                balance_tokens: 0, // New: Tokens (TC) currency
                joinedAt: Date.now(),
                referrer: null,
                lastDaily: null,
                tasksDone: [],
                referralCount: 0,
                referredBy: null,
                username: null,
                successfulVerifications: 0,
                failedVerifications: 0,
                cardsPurchased: 0,
                blocked: false,
                language: 'en',
                usd: 0.00
            };
        }

        // Apply updates
        if (userData && typeof userData === 'object') {
            Object.keys(userData).forEach(key => {
                if (key !== 'id') { // Don't overwrite ID
                    const newValue = userData[key];
                    const existingValue = this.data.users[id][key];

                    // CRITICAL PROTECTION: Do not overwrite apiKey or apiStatus with null/undefined 
                    // if they already exist in the database. This prevents race conditions 
                    // from stale objects in the bot/server.
                    if ((key === 'apiKey' || key === 'apiStatus') && (newValue === null || newValue === undefined) && existingValue) {
                        // Keep existing value
                        return;
                    }

                    this.data.users[id][key] = newValue;
                }
            });
        }

        await this.save(forceSave);
        return true;
    }

    getUsers() {
        return Object.values(this.data.users || {});
    }

    // Helper: get canonical token balance
    getTokenBalance(user) {
        // Prefer balance_tokens (canonical) → tokens → balance → 0
        if (user.balance_tokens !== undefined && user.balance_tokens !== null) return user.balance_tokens;
        if (user.tokens !== undefined && user.tokens !== null) return user.tokens;
        return user.balance || 0;
    }

    // Helper: set canonical token balance (keeps all fields in sync)
    setTokenBalance(user, amount) {
        const val = Math.max(0, Math.round(amount));
        user.tokens = val;
        user.balance_tokens = val;
        user.balance = val;
        this.updateUser(user);
        this.save();
    }

    // Helper: get canonical gem balance (both Gems and balance_Gems fields)
    getGemBalance(user) {
        if (user.balance_Gems !== undefined && user.balance_Gems !== null) return parseFloat(user.balance_Gems) || 0;
        if (user.Gems !== undefined && user.Gems !== null) return parseFloat(user.Gems) || 0;
        return 0;
    }

    // Helper: set canonical gem balance (keeps both Gems fields in sync)
    setGemBalance(user, amount) {
        const val = Math.max(0, parseFloat(amount.toFixed ? amount.toFixed(4) : amount) || 0);
        user.Gems = val;
        user.balance_Gems = val;
        this.updateUser(user);
        this.save();
    }


    addCredit(userId, amount, currency = 'Tokens') {
        const user = this.getUser(userId);
        if (!user) return 0;

        if (currency === 'USD' || currency === 'Dollars' || currency === 'usd') {
            user.usd = parseFloat(((user.usd || 0) + parseFloat(amount)).toFixed(3));
        } else {
            const current = this.getTokenBalance(user);
            this.setTokenBalance(user, current + parseInt(amount));
        }

        this.save();
        return (currency === 'USD' || currency === 'usd') ? user.usd : user.tokens;
    }

    setLanguage(userId, lang) {
        const user = this.getUser(userId);
        user.language = lang;
        this.save();
    }

    // ==================== REFERRAL CODE SYSTEM ====================
    // Generate a random referral code like ref_QMD2UE
    generateReferralCode() {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        let code = '';
        for (let i = 0; i < 6; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return 'ref_' + code;
    }

    // Get or create referral code for a user
    getReferralCode(userId) {
        const user = this.getUser(userId);
        if (!user) return null;

        // If user already has a code, return it
        if (user.referralCode) return user.referralCode;

        // Generate a new unique code
        let code;
        let attempts = 0;
        do {
            code = this.generateReferralCode();
            attempts++;
            // Check if code is already used by another user
            const existingUser = Object.values(this.data.users || {}).find(u => u.referralCode === code);
            if (!existingUser) break;
        } while (attempts < 10);

        // Save code to user
        user.referralCode = code;
        this.save();
        return code;
    }

    // Get userId from referral code
    getUserIdFromReferralCode(code) {
        if (!code) return null;
        const cleanCode = String(code).trim();

        // Find user with this referral code
        const users = Object.values(this.data.users || {});
        const user = users.find(u => u.referralCode === cleanCode);
        if (user) return user.id;

        // Fallback: try to parse old format (ref_userId or just userId)
        if (cleanCode.startsWith('ref_')) {
            const possibleId = cleanCode.replace('ref_', '');
            // Check if it's a numeric ID
            if (/^\d+$/.test(possibleId)) {
                const numericId = parseInt(possibleId);
                if (this.data.users[String(numericId)]) return numericId;
            }
        }

        return null;
    }

    // Referrals - Create pending referral when user clicks link
    handleReferral(newUserId, referrerCode) {
        const newUser = this.getUser(newUserId);
        // If already referred or self-referral, ignore
        if (newUser.referredBy || String(newUserId) === String(referrerCode)) return false;

        // Get referrer userId from code
        const referrerId = this.getUserIdFromReferralCode(referrerCode);
        if (!referrerId || String(referrerId) === String(newUserId)) return false;

        const referrer = this.getUser(referrerId);
        if (!referrer) return false;

        // Set referral relationship
        newUser.referredBy = String(referrerId);
        newUser.referredByCode = referrer.referralCode || referrerCode;
        newUser.referralVerified = false; // Track verification status

        // Track in referrer's list as PENDING (not rewarded yet)
        if (!referrer.referredUsers) referrer.referredUsers = [];
        referrer.referredUsers.push({
            userId: String(newUserId),
            date: Date.now(),
            rewarded: false, // Pending until verified
            status: 'Pending'
        });

        // DO NOT add bonus yet - wait for verification
        // DO NOT increment referralCount yet - wait for verification

        this.save();
        return true;
    }

    // Verify referral and give reward after user completes requirements
    verifyReferral(newUserId) {
        const newUser = this.getUser(newUserId);
        if (!newUser || !newUser.referredBy || newUser.referralVerified) return false;

        const referrerId = newUser.referredBy;
        const referrer = this.getUser(referrerId);
        if (!referrer) return false;

        // Find the pending referral record
        if (!referrer.referredUsers) return false;
        const referralRecord = referrer.referredUsers.find(r => r.userId === String(newUserId));
        if (!referralRecord || referralRecord.rewarded) return false; // Already rewarded or not found

        // Mark as verified
        newUser.referralVerified = true;
        referralRecord.rewarded = true;
        referralRecord.status = 'Verified';
        referralRecord.verifiedDate = Date.now();

        // Increment count
        if (!referrer.referralCount) referrer.referralCount = 0;
        referrer.referralCount++;

        // Add bonus to referrer (keep all balance fields in sync)
        const refBonus = (this.data.settings && this.data.settings.refBonus) || 50;
        const referrerBalance = this.getTokenBalance(referrer);
        this.setTokenBalance(referrer, referrerBalance + refBonus);

        // Add to referrer's history (only once, not in addTransaction)
        if (!referrer.history) referrer.history = [];
        referrer.history.unshift({
            type: 'referral_bonus',
            amount: refBonus,
            currency: 'tokens',
            date: Date.now(),
            details: `Referred and verified user #${newUserId}`,
            reward: `+${refBonus} TC`,
            status: 'Verified',
            userId: newUserId
        });

        // Add transaction record (global transactions only, no duplicate history)
        this.addTransaction(referrerId, 'referral', refBonus, 'TC', `Referral bonus from verified user #${newUserId}`, 'user-check');

        this.save();

        // Notify referrer
        return {
            referrerId,
            newUserId,
            refBonus,
            referrerName: referrer.firstName || referrer.username || 'User'
        };
    }

    getTopReferrers(limit = 10) {
        const users = Object.values(this.data.users);
        // Filter users with > 0 referrals and sort
        const top = users
            .filter(u => u.referralCount > 0)
            .sort((a, b) => b.referralCount - a.referralCount)
            .slice(0, limit);
        return top;
    }

    deductCredit(userId, amount) {
        const user = this.getUser(userId);
        if (!user) return false;

        const currentBalance = this.getTokenBalance(user);
        if (currentBalance < amount) return false;

        this.setTokenBalance(user, currentBalance - amount);

        this.save();
        return true;
    }

    getSettings() {
        if (!this.data.settings) this.data.settings = {};
        if (!this.data.settings.paymentMethods) {
            const config = require('./config');
            this.data.settings.paymentMethods = JSON.parse(JSON.stringify(config.PAYMENT_METHODS));
            this.save();
        }
        return this.data.settings;
    }

    updateSetting(key, value) {
        this.data.settings[key] = value;
        this.save();
    }

    updateSettings(settings) {
        this.data.settings = { ...this.data.settings, ...settings };
        this.save();
    }

    updateCost(service, cost) {
        this.data.settings.costs[service] = cost;
        this.save();
    }

    // Codes — canonical implementation (single definition below at PROMO CODE SYSTEM)

    // Daily
    claimDaily(userId) {
        const user = this.getUser(userId);
        if (!user) return { success: false, message: "User not found" };

        const now = Date.now();
        const oneDay = 24 * 60 * 60 * 1000;
        const lastClaim = user.lastDaily || 0;

        // Check if 24h passed
        if (lastClaim > 0 && (now - lastClaim < oneDay)) {
            const remaining = oneDay - (now - lastClaim);
            const hours = Math.floor(remaining / 3600000);
            const mins = Math.floor((remaining % 3600000) / 60000);
            return { success: false, msg: `Come back in ${hours}h ${mins}m`, message: `Come back in ${hours}h ${mins}m` };
        }

        // Streak Logic: Reset if missed a day (more than 48h)
        if (lastClaim > 0 && (now - lastClaim > oneDay * 2)) {
            user.dailyStreak = 0;
        }

        user.dailyStreak = (user.dailyStreak || 0) + 1;
        if (user.dailyStreak > 7) user.dailyStreak = 1; // Reset to Day 1 after Day 7

        user.lastDaily = now;

        // Reward Calculation
        const dailyBonus = (this.data.settings && this.data.settings.dailyBonus) || 50;
        const rewards = [dailyBonus, dailyBonus * 2, dailyBonus * 3, dailyBonus * 4, dailyBonus * 5, dailyBonus * 6, dailyBonus * 10];
        const reward = rewards[user.dailyStreak - 1] || dailyBonus;

        const currentBalance = this.getTokenBalance(user);
        this.setTokenBalance(user, currentBalance + reward);

        if (!user.history) user.history = [];
        user.history.unshift({
            type: 'daily_bonus',
            amount: reward,
            currency: 'tokens',
            date: now
        });

        this.save();
        return {
            success: true,
            amount: reward,
            reward: reward,
            newStreak: user.dailyStreak,
            newBalance: user.tokens
        };
    }

    // Tasks
    getTasks() {
        return this.data.tasks || {};
    }

    createTask(name, url, reward, gems = 0, icon = null) {
        if (!this.data.tasks) this.data.tasks = {};
        const id = 'task_' + Date.now();
        const parsedReward = Math.max(0, parseInt(reward, 10) || 0);
        const parsedGems = Math.max(0, parseInt(gems, 10) || 0);
        this.data.tasks[id] = {
            name,
            url,
            reward: parsedReward,
            gems: parsedGems,
            icon: icon || null
        };
        this.save();
        return id;
    }

    deleteTask(taskId) {
        if (this.data.tasks && this.data.tasks[taskId]) {
            delete this.data.tasks[taskId];
            this.save();
            return true;
        }
        return false;
    }

    completeTask(userId, taskId) {
        const user = this.getUser(userId);
        const task = this.data.tasks ? this.data.tasks[taskId] : null;

        if (!task) return { success: false, msg: "Task not found" };

        if (!user.tasksDone) user.tasksDone = [];
        if (user.tasksDone.includes(taskId)) return { success: false, msg: "Already completed" };

        user.tasksDone.push(taskId);
        const currentTokens = this.getTokenBalance(user);
        this.setTokenBalance(user, currentTokens + (task.reward || 0));
        if (task.gems > 0) {
            const currentGems = this.getGemBalance(user);
            this.setGemBalance(user, currentGems + task.gems);
        }
        this.updateUser(user);
        this.save();
        return { success: true, reward: task.reward };
    }

    // Card Management
    addCard(service, details) {
        if (!this.data.cards) this.data.cards = { "gemini": [], "chatgpt": [], "spotify": [] };
        if (!this.data.cards[service]) this.data.cards[service] = [];
        this.data.cards[service].push(details);
        this.save();
        return true;
    }

    getCard(service) {
        if (!this.data.cards || !this.data.cards[service] || this.data.cards[service].length === 0) {
            return null;
        }
        const card = this.data.cards[service].shift(); // Remove first available card
        // Keep service intact at stock 0 so admin-created products/prices never disappear automatically
        this.save();
        return card;
    }

    getCardCounts() {
        const counts = {};
        const services = Object.keys(this.data.cards || {});
        services.forEach(s => {
            counts[s] = this.data.cards[s].length;
        });
        return counts;
    }

    clearCards(service) {
        if (this.data.cards && this.data.cards[service]) {
            this.data.cards[service] = [];
            this.save();
            return true;
        }
        return false;
    }

    getCardPrice(service) {
        if (this.data.cardPrices && this.data.cardPrices[service]) return this.data.cardPrices[service];
        return 100; // Default fallback
    }

    updatePrice(service, price) {
        if (!this.data.cardPrices) this.data.cardPrices = {};
        this.data.cardPrices[service] = parseInt(price);
        this.save();
    }

    getServices() {
        const fromPrices = Object.keys(this.data.cardPrices || {});
        const fromStock = Object.keys(this.data.cards || {});
        const fromNames = Object.keys(this.data.serviceNames || {});

        // Merge all known service IDs
        const allIds = [...new Set([...fromPrices, ...fromStock, ...fromNames])];

        // Filter out empty or invalid IDs just in case
        const validIds = allIds.filter(id => id && typeof id === 'string' && id.length > 0);

        return validIds.map(sid => {
            const stock = (this.data.cards && this.data.cards[sid]) ? this.data.cards[sid].length : 0;
            const price = (this.data.cardPrices && this.data.cardPrices[sid]) ? this.data.cardPrices[sid] : 100;
            const name = (this.data.serviceNames && this.data.serviceNames[sid]) ? this.data.serviceNames[sid] : sid.toUpperCase();

            return { id: sid, name: name, price: price, stock: stock };
        });
    }

    // Service Management


    createService(id, name, price, section = 'all') {
        if (!this.data.cards) this.data.cards = {};
        if (!this.data.serviceNames) this.data.serviceNames = {};
        if (!this.data.cardPrices) this.data.cardPrices = {};
        if (!this.data.serviceSections) this.data.serviceSections = {};

        if (!this.data.cards[id]) this.data.cards[id] = [];
        this.data.serviceNames[id] = name;
        this.data.cardPrices[id] = parseInt(price);
        this.data.serviceSections[id] = section;
        this.save();
    }

    deleteService(id) {
        if (this.data.cards && this.data.cards[id]) delete this.data.cards[id];
        if (this.data.serviceNames && this.data.serviceNames[id]) delete this.data.serviceNames[id];
        if (this.data.cardPrices && this.data.cardPrices[id]) delete this.data.cardPrices[id];
        if (this.data.serviceSections && this.data.serviceSections[id]) delete this.data.serviceSections[id];
        if (this.data.vpnPrices && this.data.vpnPrices[id]) delete this.data.vpnPrices[id];
        if (this.data.vpnAccounts && this.data.vpnAccounts[id]) delete this.data.vpnAccounts[id];
        if (this.data.vpnServiceNames && this.data.vpnServiceNames[id]) delete this.data.vpnServiceNames[id];
        if (this.data.services && this.data.services[id]) delete this.data.services[id];
        if (this.data.shopItems && this.data.shopItems[id]) delete this.data.shopItems[id];
        if (this.data.serviceItems && this.data.serviceItems[id]) delete this.data.serviceItems[id];
        if (this.data.serviceIcons && this.data.serviceIcons[id]) delete this.data.serviceIcons[id];
        if (this.data.serviceDescriptions && this.data.serviceDescriptions[id]) delete this.data.serviceDescriptions[id];
        if (this.data.premiumAccounts) {
            this.data.premiumAccounts = this.data.premiumAccounts.filter(a => a.type !== id);
        }
        if (this.data.settings && this.data.settings.costs && this.data.settings.costs[id]) {
            delete this.data.settings.costs[id];
        }
        this.save();
        return true;
    }

    getServiceSection(id) {
        return this.data.serviceSections?.[id] || 'all';
    }

    updateServiceSection(id, section) {
        if (!this.data.serviceSections) this.data.serviceSections = {};
        this.data.serviceSections[id] = section;
        this.save();
    }

    getServicesBySection(section) {
        const allServices = this.getServices();
        if (section === 'all') return allServices;
        return allServices.filter(s => this.getServiceSection(s.id) === section);
    }

    // ==================== SERVICE CATEGORIES & ITEMS (NEW SYSTEM) ====================

    getServiceCategories() {
        return this.data.serviceCategories || [];
    }

    createServiceCategory(categoryData) {
        if (!this.data.serviceCategories) this.data.serviceCategories = [];
        const newCategory = {
            id: categoryData.id || 'cat_' + Date.now(),
            name: categoryData.name || 'New Category',
            description: categoryData.description || '',
            icon: categoryData.icon || 'fa-box',
            color: categoryData.color || 'from-blue-500 to-purple-600',
            type: categoryData.type || 'card',
            order: categoryData.order || this.data.serviceCategories.length + 1
        };
        this.data.serviceCategories.push(newCategory);
        this.save();
        return newCategory;
    }

    updateServiceCategory(categoryId, updates) {
        if (!this.data.serviceCategories) return null;
        const index = this.data.serviceCategories.findIndex(c => c.id === categoryId);
        if (index === -1) return null;
        this.data.serviceCategories[index] = { ...this.data.serviceCategories[index], ...updates };
        this.save();
        return this.data.serviceCategories[index];
    }

    deleteServiceCategory(categoryId) {
        if (!this.data.serviceCategories) return false;
        const index = this.data.serviceCategories.findIndex(c => c.id === categoryId);
        if (index === -1) return false;
        this.data.serviceCategories.splice(index, 1);

        // Also delete all items in this category
        if (this.data.serviceItems) {
            Object.keys(this.data.serviceItems).forEach(itemId => {
                if (this.data.serviceItems[itemId].categoryId === categoryId) {
                    this.deleteService(itemId);
                }
            });
        }

        this.save();
        return true;
    }

    getServiceItems(categoryId = null) {
        const items = this.data.serviceItems || {};
        if (categoryId) {
            const filtered = {};
            Object.keys(items).forEach(key => {
                if (items[key].categoryId === categoryId) {
                    filtered[key] = items[key];
                }
            });
            return filtered;
        }
        return items;
    }

    createServiceItem(itemId, itemData) {
        if (!this.data.serviceItems) this.data.serviceItems = {};
        if (!this.data.cards) this.data.cards = {};
        if (!this.data.vpnAccounts) this.data.vpnAccounts = {};

        this.data.serviceItems[itemId] = {
            categoryId: itemData.categoryId,
            type: itemData.type || 'apikey',
            name: itemData.name || itemId,
            icon: itemData.icon || 'fa-key',
            color: itemData.color || 'from-blue-500 to-purple-600',
            price: itemData.price || 100
        };

        // Initialize stock storage based on type
        if (itemData.type === 'card' || itemData.type === 'apikey') {
            if (!this.data.cards[itemId]) this.data.cards[itemId] = [];
        } else if (itemData.type === 'account' || itemData.categoryId === 'vpn') {
            if (!this.data.vpnAccounts[itemId]) this.data.vpnAccounts[itemId] = [];
        }

        this.save();
        return this.data.serviceItems[itemId];
    }

    updateServiceItem(itemId, updates) {
        if (!this.data.serviceItems || !this.data.serviceItems[itemId]) return null;
        this.data.serviceItems[itemId] = { ...this.data.serviceItems[itemId], ...updates };
        this.save();
        return this.data.serviceItems[itemId];
    }

    deleteServiceItem(itemId) {
        if (!this.data.serviceItems || !this.data.serviceItems[itemId]) return false;
        delete this.data.serviceItems[itemId];
        // Also delete stock
        if (this.data.cards && this.data.cards[itemId]) delete this.data.cards[itemId];
        if (this.data.vpnAccounts && this.data.vpnAccounts[itemId]) delete this.data.vpnAccounts[itemId];
        this.save();
        return true;
    }

    getServiceItemStock(itemId) {
        const item = this.data.serviceItems?.[itemId];
        if (!item) return 0;

        if (item.type === 'card' || item.type === 'apikey') {
            return this.data.cards?.[itemId]?.length || 0;
        } else if (item.type === 'account' || item.categoryId === 'vpn') {
            return this.data.vpnAccounts?.[itemId]?.length || 0;
        }
        return 0;
    }

    // ==================== TRANSACTION HISTORY ====================

    addTransaction(userId, type, amount, currency, title, icon = 'circle') {
        if (!this.data.transactions) this.data.transactions = [];

        const transaction = {
            id: Date.now().toString(36) + Math.random().toString(36).substr(2),
            user_id: userId.toString(),
            type: type, // 'deposit', 'withdraw', 'service', 'exchange', 'bonus'
            amount: amount,
            currency: currency, // 'Tokens', 'Gems', 'USD'
            title: title,
            icon: icon,
            timestamp: Date.now()
        };

        this.data.transactions.unshift(transaction); // Add to beginning

        // DO NOT auto-add to user history here - causes duplicates
        // History should be added manually in each function for proper control

        // Limit history size per user or globally to prevent bloat (keep last 1000 globally)
        if (this.data.transactions.length > 1000) {
            this.data.transactions = this.data.transactions.slice(0, 1000);
        }

        this.save();
        return transaction;
    }

    // ==================== SMS GATEWAYS (PROVIDERS) ====================

    getSmsGateways() {
        if (!this.data.smsGateways) this.data.smsGateways = {};
        return this.data.smsGateways;
    }

    saveSmsGateway(id, config) {
        if (!this.data.smsGateways) this.data.smsGateways = {};
        this.data.smsGateways[id] = config;
        this.save();
    }

    deleteSmsGateway(id) {
        if (this.data.smsGateways && this.data.smsGateways[id]) {
            delete this.data.smsGateways[id];
            this.save();
            return true;
        }
        return false;
    }

    // ==================== EMAIL GATEWAYS (PROVIDERS) ====================

    getEmailGateways() {
        if (!this.data.emailGateways) this.data.emailGateways = {};
        return this.data.emailGateways;
    }

    saveEmailGateway(id, config) {
        if (!this.data.emailGateways) this.data.emailGateways = {};
        this.data.emailGateways[id] = config;
        this.save();
    }

    deleteEmailGateway(id) {
        if (this.data.emailGateways && this.data.emailGateways[id]) {
            delete this.data.emailGateways[id];
            this.save();
            return true;
        }
        return false;
    }

    // ==================== ACTIVE ORDERS (NUMBERS) ====================

    getActiveOrders() {
        if (!this.data.activeOrders) this.data.activeOrders = {};
        return this.data.activeOrders;
    }

    saveActiveOrder(order) {
        if (!this.data.activeOrders) this.data.activeOrders = {};
        this.data.activeOrders[order.id] = order;
        this.save();
    }

    updateActiveOrder(id, updates) {
        if (!this.data.activeOrders) this.data.activeOrders = {};
        if (this.data.activeOrders[id]) {
            this.data.activeOrders[id] = { ...this.data.activeOrders[id], ...updates };
            this.save();
            return true;
        }
        return false;
    }

    // Scheduled Broadcasts
    getScheduledBroadcasts() {
        if (!this.data.scheduledBroadcasts) this.data.scheduledBroadcasts = [];
        return this.data.scheduledBroadcasts;
    }

    addScheduledBroadcast(broadcast) {
        if (!this.data.scheduledBroadcasts) this.data.scheduledBroadcasts = [];
        broadcast.id = Date.now().toString();
        this.data.scheduledBroadcasts.push(broadcast);
        this.save();
        return broadcast.id;
    }

    removeScheduledBroadcast(id) {
        if (!this.data.scheduledBroadcasts) return false;
        const index = this.data.scheduledBroadcasts.findIndex(b => b.id === id);
        if (index !== -1) {
            this.data.scheduledBroadcasts.splice(index, 1);
            this.save();
            return true;
        }
        return false;
    }

    // ==================== SUPPORT TICKETS ====================

    createTicket(userId, subject, message) {
        if (!this.data.tickets) this.data.tickets = [];

        const ticket = {
            id: `TICKET-${Date.now()}`,
            userId: userId,
            subject: subject,
            message: message,
            status: 'open', // open, replied, closed
            createdAt: Date.now(),
            replies: []
        };

        this.data.tickets.push(ticket);
        this.save();
        return ticket.id;
    }

    getTickets(userId = null) {
        if (!this.data.tickets) this.data.tickets = [];
        if (userId) {
            return this.data.tickets.filter(t => t.userId === userId);
        }
        return this.data.tickets;
    }

    getTicket(ticketId) {
        if (!this.data.tickets) return null;
        return this.data.tickets.find(t => t.id === ticketId);
    }

    replyToTicket(ticketId, message, isAdmin = false) {
        const ticket = this.getTicket(ticketId);
        if (!ticket) return false;

        ticket.replies.push({
            message: message,
            timestamp: Date.now(),
            isAdmin: isAdmin
        });

        ticket.status = isAdmin ? 'replied' : 'open';
        this.save();
        return true;
    }

    closeTicket(ticketId) {
        const ticket = this.getTicket(ticketId);
        if (!ticket) return false;

        ticket.status = 'closed';
        this.save();
        return true;
    }

    // ==================== PAYMENT SYSTEM ====================

    createPayment(userId, amount, method, trxId = null) {
        if (!this.data.payments) this.data.payments = [];

        const payment = {
            id: `PAY-${Date.now()}`,
            userId: userId,
            amount: amount,
            method: method, // crypto, bkash, nagad, etc.
            status: 'pending', // pending, confirmed, rejected
            createdAt: Date.now(),
            trxId: trxId
        };

        this.data.payments.push(payment);
        this.save();
        return payment;
    }

    // ==================== EMAIL SERVICES SYSTEM ====================

    getEmailServices() {
        if (!this.data.emailServices) this.data.emailServices = {};
        return this.data.emailServices; // { "gemini": { name: "Gemini AI", price: 10, stock: [] } }
    }

    createEmailService(id, name, price) {
        if (!this.data.emailServices) this.data.emailServices = {};
        if (!this.data.emailServices[id]) {
            this.data.emailServices[id] = {
                name: name,
                price: parseInt(price),
                stock: []
            };
            this.save();
            return true;
        }
        return false;
    }

    deleteEmailService(id) {
        if (this.data.emailServices && this.data.emailServices[id]) {
            delete this.data.emailServices[id];
            this.save();
            return true;
        }
        return false;
    }

    addEmailStock(serviceId, emails) {
        // emails = [{ email, password }]
        if (!this.data.emailServices) this.data.emailServices = {};
        if (!this.data.emailServices[serviceId]) return false;

        this.data.emailServices[serviceId].stock.push(...emails);
        this.save();
        return true;
    }

    getAvailableEmailForUser(userId, serviceId) {
        const user = this.getUser(userId); // Ensure user object exists (though passed logic usually handles it)

        // 1. Check OAuth Pool (Priority)
        if (this.data.gmails) {
            // Find an OAuth email assigned to this SERVICE, which is NOT assigned to ANY USER yet.
            const oauthEmail = this.data.gmails.find(g =>
                g.oauth === true &&
                g.service === serviceId &&
                !g.assignedTo
            );

            if (oauthEmail) {
                // Initialize user.usedEmails if needed
                if (!user.usedEmails) user.usedEmails = [];
                user.usedEmails.push(oauthEmail.email);

                oauthEmail.assignedTo = userId;
                oauthEmail.assignedAt = Date.now();
                this.save();

                // Return compatible object
                return {
                    email: oauthEmail.email,
                    password: 'OAuth-Secured', // No password shown
                    oauth: true,
                    refreshToken: oauthEmail.refreshToken,
                    source: 'oauth'
                };
            }
        }

        // 2. Check Legacy Stock (service.stock)
        if (!this.data.emailServices || !this.data.emailServices[serviceId]) return null;

        const service = this.data.emailServices[serviceId];
        const usedEmails = user.usedEmails || [];

        // Find first email in stock that hasn't been used by this user
        let selectedIndex = -1;

        for (let i = 0; i < service.stock.length; i++) {
            if (!usedEmails.includes(service.stock[i].email)) {
                selectedIndex = i;
                break;
            }
        }

        if (selectedIndex === -1) return null;

        // Extract the email
        const emailObj = service.stock.splice(selectedIndex, 1)[0];

        // Add to global gmails list implementation
        this.addGmail(emailObj.email, emailObj.password);
        const saved = this.getGmail(emailObj.email);
        if (saved) {
            saved.assignedTo = userId;
            // saved.service = serviceId; // Optional tracking
            saved.source = 'start_stock';
            this.save();
        }

        // Update user used list
        if (!user.usedEmails) user.usedEmails = [];
        user.usedEmails.push(emailObj.email);
        this.updateUser(user);

        return saved; // Return the full object
    }


    getPayments(userId = null) {
        if (!this.data.payments) this.data.payments = [];
        if (userId) {
            return this.data.payments.filter(p => p.userId === userId);
        }
        return this.data.payments;
    }

    getPayment(paymentId) {
        if (!this.data.payments) return null;
        return this.data.payments.find(p => p.id === paymentId);
    }

    confirmPayment(paymentId, txnId = null) {
        const payment = this.getPayment(paymentId);
        if (!payment || payment.status !== 'pending') return false;

        payment.status = 'confirmed';
        payment.confirmedAt = Date.now();
        if (txnId) payment.txnId = txnId;

        // Add balance to user
        this.addCredit(payment.userId, payment.amount);
        this.save();
        return true;
    }

    rejectPayment(paymentId) {
        const payment = this.getPayment(paymentId);
        if (!payment || payment.status !== 'pending') return false;

        payment.status = 'rejected';
        this.save();
        return true;
    }

    // Undo payment (admin can reverse decision)
    undoPayment(paymentId) {
        const payment = this.getPayment(paymentId);
        if (!payment) return false;

        // If was confirmed, remove credits
        if (payment.status === 'confirmed') {
            this.addCredit(payment.userId, -payment.amount);
        }

        payment.status = 'pending';
        payment.confirmedAt = null;
        this.save();
        return true;
    }

    // ==================== ADMIN SETTINGS ====================

    getSupportCost() {
        if (!this.data.adminSettings) {
            this.data.adminSettings = { supportCost: 10, creditRates: { crypto: 0.01, bkash: 1, nagad: 1 } };
        }
        return this.data.adminSettings.supportCost || 10;
    }

    setSupportCost(cost) {
        if (!this.data.adminSettings) {
            this.data.adminSettings = { supportCost: 10, creditRates: { crypto: 0.01, bkash: 1, nagad: 1 } };
        }
        this.data.adminSettings.supportCost = cost;
        this.save();
    }

    getCreditRate(method) {
        if (!this.data.adminSettings || !this.data.adminSettings.creditRates) {
            this.data.adminSettings = { supportCost: 10, creditRates: { crypto: 0.01, bkash: 1, nagad: 1 } };
        }
        return this.data.adminSettings.creditRates[method] || 1;
    }

    setCreditRate(method, rate) {
        if (!this.data.adminSettings) {
            this.data.adminSettings = { supportCost: 10, creditRates: { crypto: 0.01, bkash: 1, nagad: 1 } };
        }
        if (!this.data.adminSettings.creditRates) {
            this.data.adminSettings.creditRates = {};
        }
        this.data.adminSettings.creditRates[method] = rate;
        this.save();
    }

    // ==================== BACKUP & RESTORE ====================

    createBackup(isAuto = false) {
        const backupDir = BACKUP_DIR;
        if (!fs.existsSync(backupDir)) {
            fs.mkdirSync(backupDir, { recursive: true });
        }

        // Clean old AUTO backups if isAuto is true
        if (isAuto) {
            try {
                const files = fs.readdirSync(backupDir).filter(f => f.startsWith('auto_backup_'));
                files.sort((a, b) => {
                    return fs.statSync(path.join(backupDir, b)).mtime.getTime() -
                        fs.statSync(path.join(backupDir, a)).mtime.getTime();
                });
                if (files.length >= 1) {
                    files.slice(0).forEach(f => fs.unlinkSync(path.join(backupDir, f)));
                }
            } catch (e) {
                console.error("Error cleaning old backups:", e);
            }
        }

        const prefix = isAuto ? 'auto_backup_' : 'backup_';
        const timestamp = new Date().toISOString().replace(/:/g, '-').split('.')[0];
        const backupFile = path.join(backupDir, `${prefix}${timestamp}.json`);
        const tmpBackup = `${backupFile}.tmp.${process.pid}`;

        // Atomic backup write
        fs.writeFileSync(tmpBackup, JSON.stringify(this.data, null, 2), 'utf8');
        fs.renameSync(tmpBackup, backupFile);

        // Cleanup old files logic (Post-creation cleanup to be safe)
        if (isAuto) {
            try {
                const files = fs.readdirSync(backupDir).filter(f => f.startsWith('auto_backup_') && f !== path.basename(backupFile));
                files.forEach(f => fs.unlinkSync(path.join(backupDir, f)));
            } catch (e) { }
        }

        return backupFile;
    }

    getBackupsList() {
        const backupDir = BACKUP_DIR;
        if (!fs.existsSync(backupDir)) {
            return [];
        }

        const files = fs.readdirSync(backupDir)
            .filter(f => f.endsWith('.json'))
            .map(f => {
                const filePath = path.join(backupDir, f);
                const stats = fs.statSync(filePath);
                return {
                    name: f,
                    path: filePath,
                    size: stats.size,
                    created: stats.mtime
                };
            })
            .sort((a, b) => b.created - a.created);

        return files;
    }

    restoreBackup(backupPath) {
        try {
            if (!fs.existsSync(backupPath)) {
                return { success: false, msg: 'Backup file not found' };
            }

            const data = fs.readFileSync(backupPath, 'utf8');
            const parsed = JSON.parse(data);

            // Basic Validation
            if (!parsed.users || !parsed.settings) {
                return { success: false, msg: 'Invalid backup file structure' };
            }

            // Restore with MERGE (Keep new structures if missing in backup)
            // 1. Restore Users completely (Users data is critical)
            this.data.users = parsed.users;

            // 2. Restore Settings but merge with default settings to keep new features
            // If backup doesn't have 'groupRules', use existing/default ones.
            this.data.settings = { ...this.data.settings, ...parsed.settings };

            // Ensure groupRules exist even if backup didn't have them
            if (!this.data.settings.groupRules) {
                this.data.settings.groupRules = {
                    welcome: true, cleanService: true, allowLinks: false,
                    allowPhotos: true, allowFiles: true, allowVoice: true,
                    allowForward: true, blockEmails: true, blockCC: true
                };
            }

            // 3. Restore VPN and Cards independently if they exist, or keep defaults
            if (parsed.cards) this.data.cards = parsed.cards;
            if (parsed.cardPrices) this.data.cardPrices = parsed.cardPrices;

            if (parsed.vpnAccounts) this.data.vpnAccounts = parsed.vpnAccounts;
            else if (!this.data.vpnAccounts) this.data.vpnAccounts = defaultData.vpnAccounts; // Init if missing

            if (parsed.vpnPrices) this.data.vpnPrices = parsed.vpnPrices;
            else if (!this.data.vpnPrices) this.data.vpnPrices = defaultData.vpnPrices; // Init if missing

            if (parsed.vpnServiceNames) this.data.vpnServiceNames = parsed.vpnServiceNames;
            else if (!this.data.vpnServiceNames) this.data.vpnServiceNames = defaultData.vpnServiceNames; // Init if missing


            this.save();
            return { success: true };
        } catch (error) {
            console.error(error);
            return { success: false, msg: 'Restore failed: ' + error.message };
        }
    }

    // === NEW: DYNAMIC PAYMENT METHODS ===
    // Get full settings including paymentMethods


    // Add or Update Payment Method
    addPaymentMethod(key, details) {
        this.getSettings(); // Ensure initialized
        this.data.settings.paymentMethods[key] = details;
        this.save();
    }

    // Delete Payment Method
    deletePaymentMethod(key) {
        this.getSettings(); // Ensure initialized
        if (this.data.settings.paymentMethods[key]) {
            delete this.data.settings.paymentMethods[key];
            this.save();
            return true;
        }
        return false;
    }


    // ==================== GROUP CONTROLLER SYSTEM ====================

    getGroupSettings() {
        if (!this.data.adminSettings) this.data.adminSettings = {};
        if (!this.data.adminSettings.groupManagement) {
            this.data.adminSettings.groupManagement = {
                autoDeleteSystemMessages: true,
                deleteJoinMessages: true,
                deleteLeaveMessages: true,
                deletePinMessages: false,
                welcomeMessage: true,
                welcomeMessageText: "👋 Welcome {name} to {title}!",
                deleteTitleChanged: false,
                deleteGroupPhotoChanged: false,
                joinRequestSendDm: true,
                joinRequestNameFilter: false,
                joinAutoWelcomeDm: true,
                joinRequestApprovedText: "",
                botDeskDescription: ""
            };
            this.save();
        } else {
            let modified = false;
            const gm = this.data.adminSettings.groupManagement;
            if (gm.welcomeMessage === undefined) { gm.welcomeMessage = true; modified = true; }
            if (!gm.welcomeMessageText) { gm.welcomeMessageText = "👋 Welcome {name} to {title}!"; modified = true; }
            if (gm.joinRequestSendDm === undefined) { gm.joinRequestSendDm = true; modified = true; }
            if (gm.joinRequestNameFilter === undefined) { gm.joinRequestNameFilter = false; modified = true; }
            if (gm.joinAutoWelcomeDm === undefined) { gm.joinAutoWelcomeDm = true; modified = true; }
            if (modified) this.save();
        }
        return this.data.adminSettings.groupManagement;
    }

    toggleGroupSetting(key) {
        const rules = this.getGroupSettings();
        if (rules.hasOwnProperty(key)) {
            rules[key] = !rules[key];
            this.save();
            return rules[key];
        }
        return null;
    }

    // Warning System for Links
    addWarning(chatId, userId) {
        if (!this.data.groupWarnings) this.data.groupWarnings = {};
        const key = `${chatId}_${userId}`;

        if (!this.data.groupWarnings[key]) this.data.groupWarnings[key] = 0;
        this.data.groupWarnings[key]++;

        this.save();
        return this.data.groupWarnings[key];
    }

    resetWarnings(chatId, userId) {
        if (!this.data.groupWarnings) return;
        const key = `${chatId}_${userId}`;
        delete this.data.groupWarnings[key];
        this.save();
    }

    // ==================== PREMIUM APPS ====================

    getPremiumApps() {
        if (!this.data.settings.premiumApps) {
            this.data.settings.premiumApps = {}; // { id: { name, link, addedAt } }
            this.save();
        }
        return this.data.settings.premiumApps;
    }

    addPremiumApp(id, name, link, price = 0) {
        this.getPremiumApps(); // Ensure init
        this.data.settings.premiumApps[id] = {
            id: id,
            name: name,
            link: link,
            price: parseInt(price),
            addedAt: Date.now()
        };
        this.save();
    }

    deletePremiumApp(id) {
        this.getPremiumApps();
        if (this.data.settings.premiumApps[id]) {
            delete this.data.settings.premiumApps[id];
            this.save();
            return true;
        }
        return false;
    }

    // ==================== PROMO CODE SYSTEM ====================

    createCode(code, amount, uses) {
        this.getSettings();
        if (!this.data.settings.codes) this.data.settings.codes = {};

        this.data.settings.codes[code] = {
            amount: amount,
            maxUses: uses,
            uses: 0,
            createdAt: Date.now(),
            redeemedBy: []
        };
        this.save();
    }

    deleteCode(code) {
        this.getSettings();
        if (this.data.settings.codes && this.data.settings.codes[code]) {
            delete this.data.settings.codes[code];
            this.save();
            return true;
        }
        return false;
    }

    redeemCode(userId, code) {
        this.getSettings();
        if (!this.data.settings.codes) return { success: false, msg: 'Invalid Code' };

        const promo = this.data.settings.codes[code];

        if (!promo) {
            return { success: false, msg: '❌ This promo code does not exist or has expired.' };
        }

        // Check if max uses exceeded (maxUses: 0 means unlimited)
        if (promo.maxUses > 0 && promo.uses >= promo.maxUses) {
            // Auto-delete exhausted code
            delete this.data.settings.codes[code];
            this.save();
            return { success: false, msg: '❌ This promo code has expired and is no longer available.' };
        }

        if (!promo.redeemedBy) promo.redeemedBy = [];
        if (promo.redeemedBy.includes(userId)) {
            return { success: false, msg: 'You have already redeemed this code!' };
        }

        promo.uses++;
        promo.redeemedBy.push(userId);

        // Auto-delete code if uses reached maxUses
        if (promo.maxUses > 0 && promo.uses >= promo.maxUses) {
            delete this.data.settings.codes[code];
            console.log(`[DB] Promo code ${code} auto-deleted (uses exhausted)`);
        }

        // Add Balance
        const newBalance = this.addCredit(userId, promo.amount);
        this.save();
        return { success: true, amount: promo.amount, msg: 'Redeemed Successfully' };
    }

    // ==================== VPN ACCOUNT SYSTEM (Card System Clone) ====================

    // Add VPN Account
    addVPN(service, vpnData) {
        if (!this.data.vpnAccounts) this.data.vpnAccounts = {};
        if (!this.data.vpnAccounts[service]) this.data.vpnAccounts[service] = [];

        this.data.vpnAccounts[service].push({
            email: vpnData.email,
            password: vpnData.password,
            addedAt: Date.now()
        });
        this.save();
    }

    // Get VPN Account (for purchase)
    getVPN(service) {
        if (!this.data.vpnAccounts || !this.data.vpnAccounts[service]) return null;
        if (this.data.vpnAccounts[service].length === 0) return null;

        // Remove and return first account
        const account = this.data.vpnAccounts[service].shift();
        // Keep VPN service intact at stock 0 so admin-created products/prices never vanish automatically
        this.save();
        return account;
    }

    // Get VPN Stock Counts
    getVPNCounts() {
        const counts = {};
        const services = Object.keys(this.data.vpnAccounts || {});
        services.forEach(s => {
            counts[s] = this.data.vpnAccounts[s].length;
        });
        return counts;
    }

    // Clear VPN Stock
    clearVPNAccounts(service) {
        if (this.data.vpnAccounts && this.data.vpnAccounts[service]) {
            this.data.vpnAccounts[service] = [];
            this.save();
            return true;
        }
        return false;
    }

    // Get VPN Price
    getVPNPrice(service) {
        if (this.data.vpnPrices && this.data.vpnPrices[service]) return this.data.vpnPrices[service];
        return 100; // Default fallback
    }

    // Update VPN Price
    updateVPNPrice(service, price) {
        if (!this.data.vpnPrices) this.data.vpnPrices = {};
        this.data.vpnPrices[service] = parseInt(price);
        this.save();
    }

    // Set VPN Price (alias for updateVPNPrice)
    setVPNPrice(service, price) {
        this.updateVPNPrice(service, price);
    }

    // Get all VPN Services (Returns array like getServices())
    getVPNServices() {
        const fromPrices = Object.keys(this.data.vpnPrices || {});
        const fromStock = Object.keys(this.data.vpnAccounts || {});
        const fromNames = Object.keys(this.data.vpnServiceNames || {});

        // Merge all known service IDs
        const allIds = [...new Set([...fromPrices, ...fromStock, ...fromNames])];

        // Filter out empty or invalid IDs
        const validIds = allIds.filter(id => id && typeof id === 'string' && id.length > 0);

        return validIds.map(sid => {
            const stock = (this.data.vpnAccounts && this.data.vpnAccounts[sid]) ? this.data.vpnAccounts[sid].length : 0;
            const price = (this.data.vpnPrices && this.data.vpnPrices[sid]) ? this.data.vpnPrices[sid] : 100;
            const name = (this.data.vpnServiceNames && this.data.vpnServiceNames[sid]) ? this.data.vpnServiceNames[sid] : sid.toUpperCase();

            return { id: sid, name: name, price: price, stock: stock };
        });
    }

    // Create VPN Service
    createVPNService(id, name, price) {
        if (!this.data.vpnAccounts) this.data.vpnAccounts = {};
        if (!this.data.vpnServiceNames) this.data.vpnServiceNames = {};
        if (!this.data.vpnPrices) this.data.vpnPrices = {};

        if (!this.data.vpnAccounts[id]) this.data.vpnAccounts[id] = [];
        this.data.vpnServiceNames[id] = name;
        this.data.vpnPrices[id] = parseInt(price);
        this.save();
    }

    // Delete VPN Service
    deleteVPNService(id) {
        if (this.data.vpnAccounts && this.data.vpnAccounts[id]) delete this.data.vpnAccounts[id];
        if (this.data.vpnServiceNames && this.data.vpnServiceNames[id]) delete this.data.vpnServiceNames[id];
        if (this.data.vpnPrices && this.data.vpnPrices[id]) delete this.data.vpnPrices[id];
        this.save();
    }

    // Update VPN Service Name
    updateVPNName(id, name) {
        if (!this.data.vpnServiceNames) this.data.vpnServiceNames = {};
        this.data.vpnServiceNames[id] = name;
        this.save();
    }

    // Get VPN Service by ID
    getVPNService(id) {
        const services = this.getVPNServices();
        return services.find(s => s.id === id) || null;
    }

    // ==================== FEATURE FLAGS / BUTTON MANAGEMENT ====================

    getFeatureFlags() {
        if (!this.data.featureFlags) {
            // Initialize with defaults if not exists
            this.data.featureFlags = {
                admin_manage_user: true,
                admin_manage_cards: true,
                admin_manage_apps: true,
                admin_manage_vpn: true,
                admin_manage_codes: true,
                admin_manage_tasks: true,
                admin_manage_costs: true,
                admin_payments: true,
                admin_backup: true,
                admin_settings: true,
                admin_stats: true,
                admin_broadcast: true,
                admin_upload_file: true,
                admin_group_controller: true,
                buy_cards: true,
                buy_vpn: true,
                buy_premium_app: true,
                verification: true,
                support: true,
                referral: true,
                daily_bonus: true,
                tasks: true,
                transfer: true,
                redeem_code: true
            };
            this.save();
        }
        return this.data.featureFlags;
    }

    isFeatureEnabled(featureKey) {
        const flags = this.getFeatureFlags();
        return flags[featureKey] !== false; // Default to true if not set
    }

    toggleFeature(featureKey) {
        const flags = this.getFeatureFlags();
        if (flags.hasOwnProperty(featureKey)) {
            flags[featureKey] = !flags[featureKey];
            this.save();
            return flags[featureKey];
        }
        return null;
    }

    setFeatureState(featureKey, state) {
        const flags = this.getFeatureFlags();
        flags[featureKey] = !!state;
        this.save();
        return flags[featureKey];
    }

    // ==================== WEB PANEL AUTHENTICATION ====================

    createWebLoginToken(userId) {
        if (!this.data.webTokens) this.data.webTokens = {};

        // Clean expired tokens first
        const now = Date.now();
        Object.keys(this.data.webTokens).forEach(t => {
            if (this.data.webTokens[t].expires < now) {
                delete this.data.webTokens[t];
            }
        });

        // Generate simple random token
        const token = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);

        this.data.webTokens[token] = {
            userId: userId,
            expires: now + 60 * 60 * 1000 // 1 hour validity
        };

        this.save();
        return token;
    }

    verifyWebLoginToken(token) {
        if (!this.data.webTokens || !this.data.webTokens[token]) return null;

        const info = this.data.webTokens[token];
        if (Date.now() > info.expires) {
            delete this.data.webTokens[token];
            this.save();
            return null;
        }

        return this.getUser(info.userId);
    }

    // ==================== BACKUP MANAGEMENT ====================

    deleteAllBackups() {
        const backupDir = path.join(__dirname, 'backups');

        if (fs.existsSync(backupDir)) {
            const files = fs.readdirSync(backupDir).filter(f => f.endsWith('.json'));
            for (const file of files) {
                try {
                    fs.unlinkSync(path.join(backupDir, file));
                } catch (e) {
                    console.error('Failed to delete backup file:', file, e);
                }
            }
        }
    }

    // ==================== APPS MANAGEMENT ====================
    getApps() {
        return this.data.apps || [];
    }

    createApp(name, price, description, type = 'account', content = '') {
        if (!this.data.apps) this.data.apps = [];
        const id = 'app_' + Date.now();
        const newApp = {
            id,
            name,
            price: parseInt(price),
            description,
            type, // 'account' or 'link'
            content, // URL if link
            stock: type === 'link' ? 9999 : 0,
            createdAt: new Date().toISOString()
        };
        this.data.apps.push(newApp);
        this.save();
        return newApp;
    }

    buyApp(userId, appId) {
        const user = this.getUser(userId);
        const app = (this.data.apps || []).find(a => a.id === appId);
        if (!app) return { success: false, error: 'App not found' };
        if (user.balance < app.price) return { success: false, error: 'Insufficient balance' };

        let deliveredContent = '';

        if (app.type === 'link') {
            deliveredContent = app.content;
        } else {
            if (!this.data.appStock || !this.data.appStock[appId] || this.data.appStock[appId].length === 0) {
                return { success: false, error: 'Out of stock' };
            }
            deliveredContent = this.data.appStock[appId].shift();
        }

        this.deductCredit(userId, app.price);
        if (!user.purchaseHistory) user.purchaseHistory = [];
        user.purchaseHistory.push({
            item: app.name,
            category: 'App',
            amount: app.price,
            date: new Date().toISOString(),
            details: deliveredContent,
            isLink: app.type === 'link'
        });

        this.save();
        return { success: true, content: deliveredContent, type: app.type };
    }

    // ==================== GEMS TOKEN SYSTEM ====================

    // ==================== ITEM SALES SYSTEM ====================

    getItemSales() {
        if (!this.data.itemSales) {
            this.data.itemSales = {};
            this.save();
        }
        return this.data.itemSales;
    }

    saveItemSale(saleData) {
        if (!this.data.itemSales) this.data.itemSales = {};
        this.data.itemSales[saleData.id] = saleData;
        this.save();
        return saleData;
    }

    deleteItemSale(saleId) {
        if (this.data.itemSales && this.data.itemSales[saleId]) {
            delete this.data.itemSales[saleId];
            this.save();
            return true;
        }
        return false;
    }

    updateItemSaleStatus(saleId, status, updates = {}) {
        if (!this.data.itemSales || !this.data.itemSales[saleId]) return false;

        const sale = this.data.itemSales[saleId];
        sale.status = status;
        sale.updatedAt = Date.now();

        // Apply any additional updates
        Object.keys(updates).forEach(key => {
            sale[key] = updates[key];
        });

        this.save();
        return sale;
    }

    // ==================== WELCOME CREDITS ====================

    getWelcomeCredits() {
        if (!this.data.adminSettings) {
            this.data.adminSettings = { welcomeCredits: 50 };
        }
        return this.data.adminSettings.welcomeCredits || 50;
    }

    setWelcomeCredits(amount) {
        if (!this.data.adminSettings) {
            this.data.adminSettings = {};
        }
        this.data.adminSettings.welcomeCredits = parseInt(amount);
        this.save();
        return { success: true, welcomeCredits: this.data.adminSettings.welcomeCredits };
    }

    // ==================== MONETAG AD SDK SETTINGS ====================

    getAdSdkSettings() {
        if (!this.data.adminSettings) {
            this.data.adminSettings = {};
        }
        return {
            enabled: this.data.adminSettings.adSdkEnabled || false,
            sdkUrl: this.data.adminSettings.adSdkUrl || '',
            zoneId: this.data.adminSettings.adZoneId || '',
            sdkKey: this.data.adminSettings.adSdkKey || '',
            rewardAmount: this.data.adminSettings.adRewardAmount || 5
        };
    }

    setAdSdkSettings(settings) {
        if (!this.data.adminSettings) {
            this.data.adminSettings = {};
        }

        this.data.adminSettings.adSdkEnabled = settings.enabled || false;
        this.data.adminSettings.adSdkUrl = settings.sdkUrl || '';
        this.data.adminSettings.adZoneId = settings.zoneId || '';
        this.data.adminSettings.adSdkKey = settings.sdkKey || '';
        this.data.adminSettings.adRewardAmount = parseInt(settings.rewardAmount) || 5;

        this.save();
        return {
            success: true,
            settings: this.getAdSdkSettings()
        };
    }

    // Parse SDK link and extract zone ID and SDK key
    parseSdkLink(sdkLink) {
        // Extract from: <script src='//libtl.com/sdk.js' data-zone='9716370' data-sdk='show_9716370'></script>
        const zoneMatch = sdkLink.match(/data-zone=['"](\d+)['"]/);
        const sdkMatch = sdkLink.match(/data-sdk=['"]([^'"]+)['"]/);

        return {
            zoneId: zoneMatch ? zoneMatch[1] : '',
            sdkKey: sdkMatch ? sdkMatch[1] : '',
            sdkUrl: '//libtl.com/sdk.js'
        };
    }

    // ==================== GMAIL SYSTEM ====================

    getGmails() {
        return this.data.gmails || [];
    }

    addOAuthGmail(email, refreshToken, serviceId) {
        if (!this.data.gmails) this.data.gmails = [];

        // Check if exists
        const existing = this.data.gmails.find(g => g.email === email);
        if (existing) {
            existing.refreshToken = refreshToken; // Update token
            existing.oauth = true;
            existing.provider = 'google';
            if (serviceId) existing.service = serviceId; // Auto-assign service
            this.save();
            return;
        }

        const newGmail = {
            email: email,
            password: 'OAUTH-TOKEN-SECURE', // Placeholder
            refreshToken: refreshToken,
            oauth: true,
            provider: 'google',
            service: serviceId || null, // Auto-assign service
            addedAt: Date.now(),
            stockAdded: true
        };

        this.data.gmails.push(newGmail);
        this.save();
    }

    addGmail(email, password) {
        if (!this.data.gmails) this.data.gmails = [];
        this.data.gmails.push({
            email,
            password,
            otp: null,
            assignedTo: null,
            date: new Date().toISOString()
        });
        this.save();
        return true;
    }

    // Modifying this to check balance first would be circular here.
    // Instead we just return available account, bot handles balance check.
    getAvailableGmail(userId) {
        if (!this.data.gmails) return null;
        // Find one not assigned
        const account = this.data.gmails.find(g => !g.assignedTo);
        if (account) {
            account.assignedTo = userId;
            account.date = new Date().toISOString();
            this.save();
        }
        return account;
    }

    getGmailCost() {
        return this.data.adminSettings.gmailCost || 50;
    }

    setGmailCost(amount) {
        if (!this.data.adminSettings) this.data.adminSettings = {};
        this.data.adminSettings.gmailCost = amount;
        this.save();
    }

    getGmail(email) {
        if (!this.data.gmails) return null;
        return this.data.gmails.find(g => g.email === email);
    }

    // Get last gmail assigned to user
    getUserLastGmail(userId) {
        if (!this.data.gmails) return null;
        // Find last one assigned to this user
        // We'll search simply for any assigned to this user. Ideally sort by date.
        const userGmails = this.data.gmails.filter(g => String(g.assignedTo) === String(userId));
        if (userGmails.length === 0) return null;
        return userGmails[userGmails.length - 1]; // Return last one
    }

    updateGmailOtp(email, otp) {
        const account = this.getGmail(email);
        if (account) {
            account.otp = otp;
            account.otpTime = Date.now();
            this.save();
            return true;
        }
        return false;
    }

    deleteGmail(email) {
        if (!this.data.gmails) return false;
        const initial = this.data.gmails.length;
        this.data.gmails = this.data.gmails.filter(g => g.email !== email);
        this.save();
        return this.data.gmails.length < initial;
    }

    // ==================== GENERIC PROVIDER MANAGER ====================
    getProviders(showSecrets = false) {
        if (!this.data.providers) return {};
        if (showSecrets) return this.data.providers; // Use carefully (e.g. for backup)

        // Return Masked for UI
        const masked = {};
        Object.entries(this.data.providers).forEach(([id, p]) => {
            masked[id] = {
                ...p,
                apiKey: (p.apiKey ? '✅ Secret Set' : '❌ Missing'), // Masked Indicator
                apiKeyStatus: (p.apiKey ? true : false)
            };
        });
        return masked;
    }

    getProviderDecrypted(providerId) {
        if (!this.data.providers || !this.data.providers[providerId]) return null;
        const p = this.data.providers[providerId];
        // Decrypt logic relying on global 'decrypt' function we added earlier
        const rawKey = p.apiKey ? decrypt(p.apiKey) : null;
        return { ...p, apiKey: rawKey };
    }

    saveProvider(id, config) {
        if (!this.data.providers) this.data.providers = {};

        // Handle Key Encryption
        // Logic: If apiKey is provided and looks like plaintext (no ':'), encrypt it.
        // If apiKey is undefined/null/empty strings, keep existing if ID exists.

        // Get existing to preserve key if not updating
        const existing = this.data.providers[id] || {};

        let finalKey = existing.apiKey;

        if (config.apiKey && config.apiKey.length > 0 && config.apiKey !== '***') {
            // New key provided
            finalKey = encrypt(config.apiKey);
        }

        this.data.providers[id] = {
            ...config,
            apiKey: finalKey,
            updatedAt: Date.now()
        };
        this.save();
        return id;
    }

    deleteProvider(id) {
        if (this.data.providers && this.data.providers[id]) {
            delete this.data.providers[id];
            this.save();
            return true;
        }
        return false;
    }

    // ==================== AUTO CLEANUP SYSTEM (DISABLED) ====================
    cleanupOldHistory(days = 7) {
        // Auto-deletion disabled: preserve all user purchase history, payments, and tickets indefinitely.
        return 0;
    }
    
    // ===== BAN CACHE METHODS =====
    isBanned(userId) {
        if (userId === undefined || userId === null || userId === '') return false;
        const uid = String(userId).trim();
        const user = this.data?.users?.[uid];
        if (!user) {
            this._bannedCache.set(uid, false);
            return false;
        }
        if ((user.banned === true || user.blocked === true) && user.banExpiresAt && Date.now() > Number(user.banExpiresAt)) {
            user.banned = false;
            user.blocked = false;
            user.status = 'active';
            delete user.banExpiresAt;
            delete user.banReason;
            user.bannedAt = null;
            this._bannedCache.set(uid, false);
            try { this.updateUser(user); this.save(); } catch (e) {}
            return false;
        }
        const isBanned = user.banned === true || user.blocked === true;
        this._bannedCache.set(uid, isBanned);
        return isBanned;
    }

    _refreshBanCache() {
        this._bannedCache.clear();
        const users = this.data.users || {};
        for (const [userId, user] of Object.entries(users)) {
            if (!user) continue;
            if ((user.banned === true || user.blocked === true) && user.banExpiresAt && Date.now() > Number(user.banExpiresAt)) {
                user.banned = false;
                user.blocked = false;
                user.status = 'active';
                delete user.banExpiresAt;
                delete user.banReason;
                continue;
            }
            if (user.banned === true || user.blocked === true) {
                this._bannedCache.set(userId, true);
            }
        }
        this._banCacheTime = Date.now();
        console.log(`[BAN CACHE] Refreshed - ${this._bannedCache.size} banned users cached`);
    }

    setBanned(userId, banned = true, options = {}) {
        const uid = String(userId).trim();
        if (!uid) return false;
        const user = this.getUser(uid);
        if (!user) return false;

        const flag = Boolean(banned);
        user.banned = flag;
        user.blocked = flag;
        user.status = flag ? 'banned' : 'active';
        if (flag) {
            user.bannedAt = new Date().toISOString();
            user.banReason = options.reason ? String(options.reason).trim().slice(0, 200) : (user.banReason || 'Violation of platform rules');
            const hrs = Number(options.durationHours || 0);
            if (Number.isFinite(hrs) && hrs > 0) {
                user.banExpiresAt = Date.now() + hrs * 60 * 60 * 1000;
            } else {
                delete user.banExpiresAt;
            }
        } else {
            user.bannedAt = null;
            delete user.banReason;
            delete user.banExpiresAt;
        }
        this.updateUser(user);

        this._bannedCache.set(uid, flag);
        this._banCacheTime = Date.now();
        this.save(true);

        console.log(`[BAN UPDATE] User ${uid} ban status set to: ${flag}`);
        return true;
    }

    getSystemVersion() {
        return this.data.settings?.systemVersion || this._systemVersion;
    }

    updateSystemVersion() {
        this._systemVersion = Date.now();
        if (!this.data.settings) this.data.settings = {};
        this.data.settings.systemVersion = this._systemVersion;
        return this._systemVersion;
    }
    
    // ===== REFERRAL LEADERBOARD SYSTEM =====
    getWeeklyReferrals() {
        if (!this.data.leaderboards) this.data.leaderboards = {};
        if (!this.data.leaderboards.weekly) {
            this.data.leaderboards.weekly = {
                week: Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000)),
                referrers: {} // { userId -> count }
            };
        }
        return this.data.leaderboards.weekly;
    }
    
    getMonthlyReferrals() {
        if (!this.data.leaderboards) this.data.leaderboards = {};
        if (!this.data.leaderboards.monthly) {
            this.data.leaderboards.monthly = {
                month: Math.floor(Date.now() / (30 * 24 * 60 * 60 * 1000)),
                referrers: {} // { userId -> count }
            };
        }
        return this.data.leaderboards.monthly;
    }
    
    recordWeeklyReferral(referrerId) {
        const weekly = this.getWeeklyReferrals();
        const currentWeek = Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000));
        
        // Reset if week changed
        if (currentWeek !== weekly.week) {
            this.data.leaderboards.weekly = {
                week: currentWeek,
                referrers: {}
            };
        }
        
        // Increment count
        const weeklyBoard = this.data.leaderboards.weekly;
        weeklyBoard.referrers[String(referrerId)] = (weeklyBoard.referrers[String(referrerId)] || 0) + 1;
        this.save();
    }
    
    recordMonthlyReferral(referrerId) {
        const monthly = this.getMonthlyReferrals();
        const currentMonth = Math.floor(Date.now() / (30 * 24 * 60 * 60 * 1000));
        
        // Reset if month changed
        if (currentMonth !== monthly.month) {
            this.data.leaderboards.monthly = {
                month: currentMonth,
                referrers: {}
            };
        }
        
        // Increment count
        const monthlyBoard = this.data.leaderboards.monthly;
        monthlyBoard.referrers[String(referrerId)] = (monthlyBoard.referrers[String(referrerId)] || 0) + 1;
        this.save();
    }
    
    getWeeklyLeaderboard(limit = 10) {
        const weekly = this.getWeeklyReferrals();
        const sorted = Object.entries(weekly.referrers)
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([userId, count], index) => ({
                rank: index + 1,
                userId,
                count,
                user: this.getUser(userId)
            }));
        return sorted;
    }
    
    getMonthlyLeaderboard(limit = 10) {
        const monthly = this.getMonthlyReferrals();
        const sorted = Object.entries(monthly.referrers)
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([userId, count], index) => ({
                rank: index + 1,
                userId,
                count,
                user: this.getUser(userId)
            }));
        return sorted;
    }
    
    // Record referral reward distribution
    recordReferralReward(referrerId, referralUserId, amount, status = 'pending') {
        const user = this.getUser(referrerId);
        if (!user) return false;
        
        if (!user.referralRewards) user.referralRewards = [];
        user.referralRewards.unshift({
            date: Date.now(),
            referralUserId,
            amount,
            status, // pending, approved, distributed
            approvedAt: null,
            distributedAt: null
        });
        
        this.updateUser(user);
        this.save();
        return true;
    }
    
    approveReferralReward(referrerId, rewardIndex, adminId) {
        const user = this.getUser(referrerId);
        if (!user || !user.referralRewards || !user.referralRewards[rewardIndex]) return false;
        
        const reward = user.referralRewards[rewardIndex];
        reward.status = 'approved';
        reward.approvedAt = Date.now();
        reward.approvedBy = adminId;
        
        this.updateUser(user);
        this.save();
        return true;
    }
    
    distributeReferralRewards(referrerId) {
        const user = this.getUser(referrerId);
        if (!user || !user.referralRewards) return { distributed: 0, total: 0 };
        
        let distributed = 0;
        let total = 0;
        
        for (const reward of user.referralRewards) {
            if (reward.status === 'approved' && !reward.distributedAt) {
                // Add balance to user
                const currentBalance = this.getTokenBalance(user);
                this.setTokenBalance(user, currentBalance + reward.amount);
                
                // Add to history
                if (!user.history) user.history = [];
                user.history.unshift({
                    type: 'referral_reward_distributed',
                    amount: reward.amount,
                    currency: 'tokens',
                    date: Date.now(),
                    detail: `Referral reward for user #${reward.referralUserId} distributed`,
                    status: 'Distributed'
                });
                
                reward.status = 'distributed';
                reward.distributedAt = Date.now();
                distributed++;
            }
            total++;
        }
        
        if (distributed > 0) {
            this.updateUser(user);
            this.save();
        }
        
        return { distributed, total };
    }

    // ==================== VIP PLANS & GATEKEEPER SUBSCRIPTIONS ====================
    getVipPlans() {
        if (!Array.isArray(this.data.vipPlans)) this.data.vipPlans = [];
        return this.data.vipPlans;
    }

    saveVipPlan(plan) {
        if (!Array.isArray(this.data.vipPlans)) this.data.vipPlans = [];
        const id = plan.id || ('vip_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
        const normalized = {
            id,
            name: String(plan.name || 'VIP Access').trim(),
            description: String(plan.description || '').trim(),
            chatIds: Array.isArray(plan.chatIds) ? plan.chatIds.map(String).filter(Boolean) : [],
            price: Math.max(0, Number(plan.price) || 0),
            currency: plan.currency === 'gems' ? 'gems' : 'tokens',
            durationDays: (plan.durationDays !== undefined && plan.durationDays !== null && plan.durationDays !== '') ? Math.max(0, Number(plan.durationDays) || 0) : 30, // 0 = lifetime
            badge: String(plan.badge || 'VIP').trim(),
            active: plan.active !== false,
            createdAt: plan.createdAt || Date.now(),
            updatedAt: Date.now()
        };
        const idx = this.data.vipPlans.findIndex(p => String(p.id) === String(id));
        if (idx !== -1) {
            this.data.vipPlans[idx] = { ...this.data.vipPlans[idx], ...normalized };
        } else {
            this.data.vipPlans.unshift(normalized);
        }
        this.save();
        return normalized;
    }

    deleteVipPlan(planId) {
        if (!Array.isArray(this.data.vipPlans)) return false;
        const before = this.data.vipPlans.length;
        this.data.vipPlans = this.data.vipPlans.filter(p => String(p.id) !== String(planId));
        if (this.data.vipPlans.length !== before) {
            this.save();
            return true;
        }
        return false;
    }

    getVipSubscriptions(userId = null) {
        if (!Array.isArray(this.data.vipSubscriptions)) this.data.vipSubscriptions = [];
        if (userId !== null && userId !== undefined) {
            return this.data.vipSubscriptions.filter(s => String(s.userId) === String(userId));
        }
        return this.data.vipSubscriptions;
    }

    saveVipSubscription(sub) {
        if (!Array.isArray(this.data.vipSubscriptions)) this.data.vipSubscriptions = [];
        const id = sub.id || ('vsub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
        const normalized = {
            id,
            ...sub
        };
        const idx = this.data.vipSubscriptions.findIndex(s => String(s.id) === String(id));
        if (idx !== -1) {
            this.data.vipSubscriptions[idx] = { ...this.data.vipSubscriptions[idx], ...normalized };
        } else {
            this.data.vipSubscriptions.unshift(normalized);
        }
        this.save();
        return normalized;
    }

    // ==================== SCHEDULED AUTO-POSTER ====================
    getScheduledPosts() {
        if (!Array.isArray(this.data.scheduledPosts)) this.data.scheduledPosts = [];
        return this.data.scheduledPosts;
    }

    saveScheduledPost(post) {
        if (!Array.isArray(this.data.scheduledPosts)) this.data.scheduledPosts = [];
        const id = post.id || ('spost_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
        const intervalHours = Math.max(0, Number(post.intervalHours) || 0);
        const now = Date.now();
        const normalized = {
            id,
            title: String(post.title || 'Scheduled Post').trim(),
            message: String(post.message || ''),
            mediaType: post.mediaType === 'photo' ? 'photo' : 'none',
            mediaUrl: String(post.mediaUrl || '').trim(),
            buttons: Array.isArray(post.buttons) ? post.buttons : [],
            targetChatIds: Array.isArray(post.targetChatIds) ? post.targetChatIds.map(String).filter(Boolean) : [],
            intervalHours,
            nextRunAt: post.nextRunAt ? Number(post.nextRunAt) : (intervalHours > 0 ? now + intervalHours * 3600 * 1000 : now + 60000),
            lastSentAt: post.lastSentAt || null,
            lastMessageIds: post.lastMessageIds || {},
            pinMessage: post.pinMessage === true,
            deletePrevious: post.deletePrevious === true,
            enabled: post.enabled !== false,
            sendCount: Number(post.sendCount) || 0,
            createdAt: post.createdAt || now,
            updatedAt: now
        };
        const idx = this.data.scheduledPosts.findIndex(p => String(p.id) === String(id));
        if (idx !== -1) {
            this.data.scheduledPosts[idx] = { ...this.data.scheduledPosts[idx], ...normalized };
        } else {
            this.data.scheduledPosts.unshift(normalized);
        }
        this.save();
        return normalized;
    }

    deleteScheduledPost(postId) {
        if (!Array.isArray(this.data.scheduledPosts)) return false;
        const before = this.data.scheduledPosts.length;
        this.data.scheduledPosts = this.data.scheduledPosts.filter(p => String(p.id) !== String(postId));
        if (this.data.scheduledPosts.length !== before) {
            this.save();
            return true;
        }
        return false;
    }

    // ==================== PER-CHAT WARNINGS (/warn) ====================
    getUserWarns(chatId, userId) {
        if (!this.data.groupWarnings) this.data.groupWarnings = {};
        const key = `${String(chatId)}_${String(userId)}`;
        const entry = this.data.groupWarnings[key];
        if (!entry || typeof entry !== 'object') return { count: 0, reasons: [] };
        return {
            count: Number(entry.count) || 0,
            reasons: Array.isArray(entry.reasons) ? entry.reasons : [],
            suspensions: Number(entry.suspensions) || 0
        };
    }

    addUserWarn(chatId, userId, reason = 'Rule violation', byAdminId = '') {
        if (!this.data.groupWarnings) this.data.groupWarnings = {};
        const key = `${String(chatId)}_${String(userId)}`;
        const cur = this.getUserWarns(chatId, userId);
        cur.count += 1;
        cur.reasons.unshift({
            reason: String(reason || 'Rule violation').slice(0, 200),
            by: String(byAdminId || 'system'),
            at: Date.now()
        });
        if (cur.reasons.length > 20) cur.reasons = cur.reasons.slice(0, 20);
        this.data.groupWarnings[key] = cur;
        this.save();
        return cur;
    }

    clearUserWarns(chatId, userId) {
        if (!this.data.groupWarnings) this.data.groupWarnings = {};
        const key = `${String(chatId)}_${String(userId)}`;
        delete this.data.groupWarnings[key];
        this.save();
        return true;
    }

    // ==================== PER-CHAT ACTIVE MEMBER LEADERBOARD ====================
    recordGroupChatActivity(chatId, userObj = {}) {
        if (!chatId || !userObj || !userObj.id) return null;
        if (!this.data.chatLeaderboard) this.data.chatLeaderboard = {};
        const cid = String(chatId);
        const uid = String(userObj.id);
        if (!this.data.chatLeaderboard[cid]) this.data.chatLeaderboard[cid] = {};
        const cur = this.data.chatLeaderboard[cid][uid] || {
            userId: uid,
            name: userObj.first_name || userObj.username || uid,
            username: userObj.username || '',
            count: 0,
            lastMessageAt: 0,
            lastRewardAt: 0
        };
        cur.name = userObj.first_name || cur.name || uid;
        cur.username = userObj.username || cur.username || '';
        cur.count = (Number(cur.count) || 0) + 1;
        cur.lastMessageAt = Date.now();
        this.data.chatLeaderboard[cid][uid] = cur;
        this.save();
        return cur;
    }

    getGroupChatLeaderboard(chatId, limit = 10) {
        if (!this.data.chatLeaderboard) return [];
        const board = this.data.chatLeaderboard[String(chatId)] || {};
        return Object.values(board)
            .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
            .slice(0, limit);
    }

    // ==================== ADMIN-ONLY ACTIVITY & SECURITY LOG ====================
    logActivity(type, summary, details = {}) {
        if (!Array.isArray(this.data.adminActivityLogs)) this.data.adminActivityLogs = [];
        const entry = {
            id: 'act_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            type: String(type || 'info'),
            summary: String(summary || ''),
            chatId: details.chatId ? String(details.chatId) : '',
            chatTitle: details.chatTitle ? String(details.chatTitle) : '',
            userId: details.userId ? String(details.userId) : '',
            userName: details.userName ? String(details.userName) : '',
            timestamp: Date.now()
        };
        this.data.adminActivityLogs.unshift(entry);
        if (this.data.adminActivityLogs.length > 250) {
            this.data.adminActivityLogs = this.data.adminActivityLogs.slice(0, 250);
        }
        this.save();
        return entry;
    }

    getActivityLogs(limit = 100) {
        if (!Array.isArray(this.data.adminActivityLogs)) this.data.adminActivityLogs = [];
        return this.data.adminActivityLogs.slice(0, limit);
    }

    clearActivityLogs() {
        this.data.adminActivityLogs = [];
        this.save();
        return true;
    }
}

const dbInstance = new Database();

process.on('SIGINT', () => {
    try { dbInstance.saveLocalBackup(); } catch (e) {}
    process.exit(0);
});

process.on('SIGTERM', () => {
    try { dbInstance.saveLocalBackup(); } catch (e) {}
    process.exit(0);
});

process.on('exit', () => {
    try { dbInstance.saveLocalBackup(); } catch (e) {}
});

module.exports = dbInstance;
