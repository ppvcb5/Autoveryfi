const { Resvg } = require('@resvg/resvg-js');

const THEMES = {
    cyber: {
        bg1: '#090d1a',
        bg2: '#111c3a',
        accent1: '#22d3ee',
        accent2: '#6366f1',
        badgeBg: 'rgba(34,211,238,0.16)',
        badgeStroke: '#22d3ee',
        badgeText: '#67e8f9',
        ring: '#22d3ee'
    },
    emerald: {
        bg1: '#06130e',
        bg2: '#0f2920',
        accent1: '#10b981',
        accent2: '#059669',
        badgeBg: 'rgba(16,185,129,0.16)',
        badgeStroke: '#10b981',
        badgeText: '#6ee7b7',
        ring: '#34d399'
    },
    royal: {
        bg1: '#120b1f',
        bg2: '#241442',
        accent1: '#f59e0b',
        accent2: '#a855f7',
        badgeBg: 'rgba(245,158,11,0.16)',
        badgeStroke: '#f59e0b',
        badgeText: '#fcd34d',
        ring: '#fbbf24'
    },
    sunset: {
        bg1: '#1a0b12',
        bg2: '#331222',
        accent1: '#fb7185',
        accent2: '#f97316',
        badgeBg: 'rgba(251,113,133,0.16)',
        badgeStroke: '#fb7185',
        badgeText: '#fda4af',
        ring: '#fb7185'
    }
};

function escapeXml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function truncateText(str, maxLen) {
    const s = String(str || '').trim();
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function getInitials(name) {
    const clean = String(name || 'U').replace(/[^\p{L}\p{N}\s]/gu, '').trim();
    if (!clean) return 'U';
    const parts = clean.split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return clean.slice(0, 2).toUpperCase();
}

async function fetchTelegramAvatarDataUri(bot, userId) {
    if (!bot || !userId || typeof bot.getUserProfilePhotos !== 'function') return '';
    try {
        const photos = await bot.getUserProfilePhotos(userId, { limit: 1 });
        if (!photos || !photos.photos || photos.photos.length === 0) return '';
        const sizes = photos.photos[0];
        const chosen = sizes[Math.min(1, sizes.length - 1)] || sizes[0];
        if (!chosen || !chosen.file_id) return '';
        const fileLink = await bot.getFileLink(chosen.file_id);
        if (!fileLink) return '';
        const resp = await fetch(fileLink, { signal: AbortSignal.timeout(4000) });
        if (!resp.ok) return '';
        const arrBuf = await resp.arrayBuffer();
        const b64 = Buffer.from(arrBuf).toString('base64');
        const mime = resp.headers.get('content-type') || 'image/jpeg';
        return `data:${mime};base64,${b64}`;
    } catch (e) {
        return '';
    }
}

function maskUserId(rawId) {
    const s = String(rawId || '').trim();
    if (!s) return 'Verified';
    if (s.length <= 4) return s.slice(0, 1) + '****';
    if (s.length <= 6) return s.slice(0, 2) + '****';
    return s.slice(0, 3) + '****' + s.slice(-2);
}

function maskUsername(rawUname) {
    const clean = String(rawUname || '').replace(/@+/g, '').replace(/\s+/g, '').trim();
    if (!clean) return '';
    if (clean.length <= 2) return '@' + clean.slice(0, 1) + '****';
    if (clean.length <= 5) return '@' + clean.slice(0, 2) + '****';
    return '@' + clean.slice(0, 3) + '****';
}

async function generateWelcomeCardBuffer({
    memberName = 'New Member',
    username = '',
    userId = '',
    chatTitle = 'Telegram Community',
    chatType = 'group',
    memberCount = 0,
    theme = 'cyber',
    subtitle = '',
    avatarDataUri = ''
} = {}) {
    const palette = THEMES[theme] || THEMES.cyber;
    const safeName = escapeXml(truncateText(memberName, 24));
    const maskedDisplay = username ? maskUsername(username) : `ID: ${maskUserId(userId)}`;
    const safeHandle = escapeXml(truncateText(maskedDisplay, 28));
    const safeChatTitle = escapeXml(truncateText(chatTitle, 30));
    const safeTypeLabel = chatType === 'channel' ? 'OFFICIAL CHANNEL' : 'OFFICIAL GROUP';
    const safeSubtitle = escapeXml(truncateText(subtitle || 'Stay active, follow the rules, and enjoy full access!', 56));
    const initials = escapeXml(getInitials(memberName));
    const countBadge = memberCount && Number(memberCount) > 0 ? `MEMBER #${Number(memberCount).toLocaleString()}` : 'VERIFIED ACCESS';

    const avatarBlock = avatarDataUri
        ? `<image href="${avatarDataUri}" x="76" y="114" width="172" height="172" clip-path="url(#avatarClip)" preserveAspectRatio="xMidYMid slice" />`
        : `<circle cx="162" cy="200" r="86" fill="url(#accentGrad)" />
           <text x="162" y="220" text-anchor="middle" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="60" font-weight="700">${initials}</text>`;

    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg width="960" height="420" viewBox="0 0 960 420" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${palette.bg1}" />
      <stop offset="100%" stop-color="${palette.bg2}" />
    </linearGradient>
    <linearGradient id="accentGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${palette.accent1}" />
      <stop offset="100%" stop-color="${palette.accent2}" />
    </linearGradient>
    <clipPath id="avatarClip">
      <circle cx="162" cy="200" r="86" />
    </clipPath>
  </defs>

  <!-- Background -->
  <rect width="960" height="420" rx="28" fill="url(#bgGrad)" />

  <!-- Decorative Ambient Orbs -->
  <circle cx="860" cy="60" r="180" fill="${palette.accent1}" fill-opacity="0.09" />
  <circle cx="110" cy="390" r="160" fill="${palette.accent2}" fill-opacity="0.11" />

  <!-- Subtle Grid Lines -->
  <rect x="24" y="24" width="912" height="372" rx="22" fill="rgba(255,255,255,0.03)" stroke="rgba(255,255,255,0.12)" stroke-width="1.5" />

  <!-- Top Accent Bar -->
  <rect x="24" y="24" width="912" height="6" rx="3" fill="url(#accentGrad)" />

  <!-- Avatar Ring & Image -->
  <circle cx="162" cy="200" r="94" fill="none" stroke="url(#accentGrad)" stroke-width="5" />
  <circle cx="162" cy="200" r="88" fill="#0b1120" />
  ${avatarBlock}

  <!-- Verified Check Badge on Avatar -->
  <circle cx="224" cy="264" r="20" fill="${palette.accent1}" stroke="#090d1a" stroke-width="4" />
  <path d="M215 264 L221 270 L234 257" fill="none" stroke="#090d1a" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" />

  <!-- Top Pill Badges -->
  <rect x="296" y="70" width="186" height="34" rx="10" fill="${palette.badgeBg}" stroke="${palette.badgeStroke}" stroke-width="1.2" />
  <text x="389" y="92" text-anchor="middle" fill="${palette.badgeText}" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="700" letter-spacing="1.2">${safeTypeLabel}</text>

  <rect x="498" y="70" width="190" height="34" rx="10" fill="rgba(255,255,255,0.07)" stroke="rgba(255,255,255,0.18)" stroke-width="1.2" />
  <text x="593" y="92" text-anchor="middle" fill="#e2e8f0" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="700" letter-spacing="0.8">${countBadge}</text>

  <!-- Main Heading -->
  <text x="296" y="148" fill="${palette.accent1}" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700" letter-spacing="1">WELCOME TO ${safeChatTitle}</text>

  <!-- Member Name -->
  <text x="296" y="206" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="46" font-weight="700">${safeName}</text>

  <!-- Username / ID -->
  <text x="296" y="248" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="500">${safeHandle}</text>

  <!-- Divider -->
  <line x1="296" y1="278" x2="890" y2="278" stroke="rgba(255,255,255,0.12)" stroke-width="1.5" />

  <!-- Subtitle Footer -->
  <text x="296" y="318" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="18" font-weight="400">${safeSubtitle}</text>

  <!-- Bottom Corner Timestamp/Signature -->
  <text x="890" y="366" text-anchor="end" fill="rgba(255,255,255,0.38)" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="600">POWERED BY MOTHER BOT ENGINE</text>
</svg>`;

    const resvg = new Resvg(svg, {
        fitTo: { mode: 'width', value: 960 }
    });
    const pngData = resvg.render();
    return pngData.asPng();
}

async function generateLiveGuardCardBuffer({
    chatTitle = 'Live Community',
    chatType = 'group',
    theme = 'sunset'
} = {}) {
    const palette = THEMES[theme] || THEMES.sunset;
    const safeChatTitle = escapeXml(truncateText(chatTitle, 32));
    const safeTypeLabel = chatType === 'channel' ? 'CHANNEL LIVE STREAM' : 'GROUP LIVE STREAM';

    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg width="960" height="400" viewBox="0 0 960 400" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="liveBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${palette.bg1}" />
      <stop offset="100%" stop-color="${palette.bg2}" />
    </linearGradient>
    <linearGradient id="liveAccent" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#f43f5e" />
      <stop offset="100%" stop-color="${palette.accent1}" />
    </linearGradient>
  </defs>
  <rect width="960" height="400" rx="28" fill="url(#liveBg)" />
  <circle cx="850" cy="70" r="170" fill="#f43f5e" fill-opacity="0.12" />
  <circle cx="110" cy="340" r="150" fill="${palette.accent2}" fill-opacity="0.12" />
  <rect x="24" y="24" width="912" height="352" rx="22" fill="rgba(255,255,255,0.03)" stroke="rgba(255,255,255,0.14)" stroke-width="1.5" />
  <rect x="24" y="24" width="912" height="6" rx="3" fill="url(#liveAccent)" />

  <!-- Shield Emblem -->
  <circle cx="155" cy="200" r="82" fill="rgba(244,63,94,0.12)" stroke="url(#liveAccent)" stroke-width="4" />
  <path d="M155 138 L206 160 V204 C206 238 184 265 155 276 C126 265 104 238 104 204 V160 Z" fill="rgba(244,63,94,0.22)" stroke="#fb7185" stroke-width="4" />
  <path d="M135 204 L149 218 L178 188" fill="none" stroke="#ffffff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" />

  <!-- Badges -->
  <rect x="280" y="64" width="150" height="32" rx="10" fill="rgba(244,63,94,0.22)" stroke="#fb7185" stroke-width="1.2" />
  <circle cx="300" cy="80" r="5" fill="#fb7185" />
  <text x="364" y="85" text-anchor="middle" fill="#fecdd3" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="700">LIVE ACTIVE</text>

  <rect x="444" y="64" width="224" height="32" rx="10" fill="${palette.badgeBg}" stroke="${palette.badgeStroke}" stroke-width="1.2" />
  <text x="556" y="85" text-anchor="middle" fill="${palette.badgeText}" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="700">${safeTypeLabel}</text>

  <!-- Title -->
  <text x="280" y="148" fill="#ffffff" font-family="DejaVu Sans, Arial, sans-serif" font-size="38" font-weight="700">${safeChatTitle}</text>
  <text x="280" y="188" fill="${palette.accent1}" font-family="DejaVu Sans, Arial, sans-serif" font-size="20" font-weight="700">LIVE GUARD SHIELD ACTIVATED</text>

  <line x1="280" y1="214" x2="888" y2="214" stroke="rgba(255,255,255,0.12)" stroke-width="1.5" />

  <!-- Security Rules -->
  <text x="280" y="252" fill="#e2e8f0" font-family="DejaVu Sans, Arial, sans-serif" font-size="18" font-weight="600">• Bot Assistant Auto-Joined Stream Protection</text>
  <text x="280" y="286" fill="#fca5a5" font-family="DejaVu Sans, Arial, sans-serif" font-size="18" font-weight="600">• Joining with Channel Account = Instant Ban</text>
  <text x="280" y="320" fill="#a7f3d0" font-family="DejaVu Sans, Arial, sans-serif" font-size="18" font-weight="600">• Real Members Only • Anti-Spam &amp; Anti-Link ON</text>

  <text x="890" y="356" text-anchor="end" fill="rgba(255,255,255,0.38)" font-family="DejaVu Sans, Arial, sans-serif" font-size="12" font-weight="600">LIVE STREAM GUARD • MOTHER BOT ENGINE</text>
</svg>`;

    const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: 960 } });
    return resvg.render().asPng();
}

module.exports = {
    generateWelcomeCardBuffer,
    generateLiveGuardCardBuffer,
    fetchTelegramAvatarDataUri,
    maskUserId,
    maskUsername,
    THEMES
};
