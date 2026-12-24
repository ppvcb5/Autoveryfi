const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

function getYtDlpPath() {
    const localBin = path.join(process.cwd(), 'yt-dlp');
    if (fs.existsSync(localBin)) return localBin;
    return 'yt-dlp';
}

function getYtDlpCookieArgs() {
    const candidates = [
        process.env.YT_COOKIES_PATH,
        path.join(process.cwd(), 'yt_cookies.txt'),
        path.join(__dirname, '..', 'yt_cookies.txt')
    ].filter(Boolean);
    for (const p of candidates) {
        try {
            if (fs.existsSync(p) && fs.statSync(p).size > 20) {
                return ['--cookies', p];
            }
        } catch {}
    }
    return [];
}

function extractYouTubeId(rawUrl) {
    const u = String(rawUrl || '').trim();
    const m = u.match(/(?:youtube\.com\/(?:watch\?.*?v=|shorts\/|embed\/|live\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
    if (m) return m[1];
    try {
        const parsed = new URL(u);
        const v = parsed.searchParams.get('v');
        if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
    } catch {}
    return null;
}

const ytResolvedCache = new Map();
const YT_CACHE_TTL_MS = 10 * 60 * 1000;

function isSafeExternalUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || '').trim());
        if (!['http:', 'https:'].includes(parsed.protocol)) return false;
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (!host || host === 'localhost' || host === '0.0.0.0' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) return false;
        if (/^(127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)) return false;
        return true;
    } catch (_) { return false; }
}

function normalizeUrl(rawUrl) {
    let u = String(rawUrl || '').trim();
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) {
        u = 'https://' + u;
    }
    return isSafeExternalUrl(u) ? u : '';
}

function detectPlatform(url) {
    const u = String(url || '').toLowerCase();
    if (/tiktok\.com|vt\.tiktok\.com|vm\.tiktok\.com/.test(u)) return 'tiktok';
    if (/youtube\.com|youtu\.be|music\.youtube\.com/.test(u)) return 'youtube';
    if (/instagram\.com|instagr\.am/.test(u)) return 'instagram';
    if (/facebook\.com|fb\.watch|fb\.com/.test(u)) return 'facebook';
    if (/twitter\.com|x\.com|t\.co/.test(u)) return 'twitter';
    if (/threads\.net|threads\.com/.test(u)) return 'threads';
    if (/snapchat\.com|t\.snapchat\.com/.test(u)) return 'snapchat';
    if (/pinterest\.com|pin\.it/.test(u)) return 'pinterest';
    if (/reddit\.com|redd\.it/.test(u)) return 'reddit';
    if (/twitch\.tv/.test(u)) return 'twitch';
    if (/vimeo\.com/.test(u)) return 'vimeo';
    if (/dailymotion\.com|dai\.ly/.test(u)) return 'dailymotion';
    if (/soundcloud\.com/.test(u)) return 'soundcloud';
    if (/bilibili\.com|b23\.tv/.test(u)) return 'bilibili';
    if (/likee\.video|like\.video/.test(u)) return 'likee';
    if (/snackvideo\.com|sck\.io/.test(u)) return 'snackvideo';
    if (/linkedin\.com/.test(u)) return 'linkedin';
    if (/tumblr\.com/.test(u)) return 'tumblr';
    if (/vk\.com|vkvideo\.ru/.test(u)) return 'vk';
    if (/capcut\.com/.test(u)) return 'capcut';
    if (/\.((mp4|webm|mov|m4v|mkv|avi|mp3|m4a|wav|aac|ogg|jpg|jpeg|png|webp|gif))(\?|$|#)/i.test(u)) return 'direct';
    return 'web';
}

function proxyStreamUrl(baseUrl, targetUrl, title, ext, isAudio = false, referer = '') {
    const params = new URLSearchParams({
        url: targetUrl,
        title: (title || 'media').slice(0, 80),
        ext: (ext || (isAudio ? 'mp3' : 'mp4')).toLowerCase()
    });
    if (isAudio) params.set('is_audio', 'true');
    if (referer) params.set('ref', referer);
    return `${baseUrl}/api/video-downloader/download-stream?${params.toString()}`;
}

function proxyMergedUrl(baseUrl, pageUrl, title, height = '') {
    const params = new URLSearchParams({
        url: pageUrl,
        title: (title || 'video').slice(0, 80)
    });
    if (height) params.set('height', String(height));
    return `${baseUrl}/api/video-downloader/download-merged?${params.toString()}`;
}

function proxyAudioExtractUrl(baseUrl, pageUrl, title) {
    const params = new URLSearchParams({
        url: pageUrl,
        title: (title || 'audio').slice(0, 80)
    });
    return `${baseUrl}/api/video-downloader/download-audio?${params.toString()}`;
}

function proxyYouTubeUrl(baseUrl, videoId, type, quality, title) {
    const params = new URLSearchParams({
        id: videoId,
        type: type === 'audio' || type === 'mp3' ? 'mp3' : 'mp4',
        quality: String(quality || (type === 'audio' || type === 'mp3' ? '320' : '720')),
        title: (title || 'youtube_media').slice(0, 80)
    });
    return `${baseUrl}/api/video-downloader/download-yt?${params.toString()}`;
}

async function resolveRedirects(url) {
    try {
        const res = await axios.get(url, {
            maxRedirects: 8,
            timeout: 8000,
            headers: { 'User-Agent': CHROME_UA },
            validateStatus: () => true,
            responseType: 'stream'
        });
        if (res.data && typeof res.data.destroy === 'function') res.data.destroy();
        const finalUrl = res.request?.res?.responseUrl || url;
        return finalUrl || url;
    } catch {
        return url;
    }
}

// 1. Direct file links (.mp4, .jpg, .png, .mp3, etc.)
async function extractDirectMedia(url, baseUrl) {
    try {
        const cleanPath = url.split('?')[0].split('#')[0];
        const extMatch = cleanPath.match(/\.([a-z0-9]{2,5})$/i);
        const ext = extMatch ? extMatch[1].toLowerCase() : 'mp4';
        const isImg = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext);
        const isAud = ['mp3', 'm4a', 'wav', 'aac', 'ogg', 'flac'].includes(ext);
        const title = decodeURIComponent(path.basename(cleanPath) || 'Direct Media').replace(/\.[a-z0-9]+$/i, '') || 'Direct Media';

        let sizeStr = '';
        try {
            const head = await axios.head(url, { timeout: 6000, headers: { 'User-Agent': CHROME_UA } });
            const len = parseInt(head.headers['content-length'] || '0', 10);
            if (len > 0) sizeStr = ` (${(len / (1024 * 1024)).toFixed(1)} MB)`;
        } catch {}

        const type = isImg ? 'image' : (isAud ? 'audio' : 'mp4');
        const proxied = proxyStreamUrl(baseUrl, url, title, ext, isAud, url);

        return {
            success: true,
            title,
            platform: 'direct',
            mediaType: isImg ? 'photo' : (isAud ? 'audio' : 'video'),
            thumbnail: isImg ? url : '',
            description: url,
            formats: [{
                quality: `${isImg ? 'Original Photo' : isAud ? 'Audio' : 'Original Video'} (${ext.toUpperCase()})${sizeStr}`,
                url: proxied,
                rawUrl: url,
                type,
                ext
            }],
            downloadUrl: proxied
        };
    } catch {
        return null;
    }
}

// 2. TikTok (Videos + Watermark-free + Photo Carousels/Slideshows + Stories + Audio)
async function extractTikTok(url, baseUrl) {
    const metadata = { title: '', author: '', thumbnail: '', description: '' };

    // oEmbed for guaranteed caption/author/cover
    try {
        const oeRes = await axios.get(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`, {
            headers: { 'User-Agent': CHROME_UA },
            timeout: 7000
        });
        if (oeRes.data) {
            metadata.title = oeRes.data.title || '';
            metadata.author = oeRes.data.author_unique_id ? `@${oeRes.data.author_unique_id}` : (oeRes.data.author_name || '');
            metadata.thumbnail = oeRes.data.thumbnail_url || '';
            metadata.description = oeRes.data.title || '';
        }
    } catch {}

    // tikwm.com supports videos AND photo slideshows (`images` array) AND stories!
    try {
        const res = await axios.get(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`, {
            headers: { 'User-Agent': CHROME_UA },
            timeout: 12000
        });
        const d = res.data;
        if (d && d.code === 0 && d.data) {
            const data = d.data;
            const caption = data.title || metadata.title || '';
            const authorHandle = data.author?.unique_id ? `@${data.author.unique_id}` : metadata.author;
            const authorNick = data.author?.nickname || '';
            const authorStr = authorHandle ? (authorNick ? `${authorNick} (${authorHandle})` : authorHandle) : metadata.author;
            const title = caption || (authorHandle ? `TikTok by ${authorHandle}` : 'TikTok Media');

            const fixTk = (u) => (!u ? '' : (u.startsWith('http') ? u : `https://www.tikwm.com${u}`));
            const cover = fixTk(data.cover || data.origin_cover) || metadata.thumbnail;
            const hdPlay = fixTk(data.hdplay);
            const play = fixTk(data.play);
            const wmPlay = fixTk(data.wmplay);
            const music = fixTk(data.music || data.music_info?.play);
            const images = Array.isArray(data.images) ? data.images.map(fixTk).filter(Boolean) : [];

            const formats = [];

            if (images.length > 0) {
                images.forEach((imgUrl, idx) => {
                    formats.push({
                        quality: `Photo Slide ${idx + 1} (HD)`,
                        url: proxyStreamUrl(baseUrl, imgUrl, `${title}_slide_${idx + 1}`, 'jpg', false, 'https://www.tiktok.com/'),
                        rawUrl: imgUrl,
                        type: 'image',
                        ext: 'jpg'
                    });
                });
            }

            if (hdPlay) {
                const sizeMb = data.hd_size ? ` (${(data.hd_size / (1024 * 1024)).toFixed(1)} MB)` : '';
                formats.push({
                    quality: `Full HD (No Watermark)${sizeMb}`,
                    url: proxyStreamUrl(baseUrl, hdPlay, title, 'mp4', false, 'https://www.tiktok.com/'),
                    rawUrl: hdPlay,
                    type: 'mp4',
                    ext: 'mp4'
                });
            }
            if (play && play !== hdPlay) {
                const sizeMb = data.size ? ` (${(data.size / (1024 * 1024)).toFixed(1)} MB)` : '';
                formats.push({
                    quality: `HD (No Watermark)${sizeMb}`,
                    url: proxyStreamUrl(baseUrl, play, title, 'mp4', false, 'https://www.tiktok.com/'),
                    rawUrl: play,
                    type: 'mp4',
                    ext: 'mp4'
                });
            }
            if (wmPlay) {
                formats.push({
                    quality: 'Standard (Watermark)',
                    url: proxyStreamUrl(baseUrl, wmPlay, title, 'mp4', false, 'https://www.tiktok.com/'),
                    rawUrl: wmPlay,
                    type: 'mp4',
                    ext: 'mp4'
                });
            }
            if (music) {
                formats.push({
                    quality: data.music_info?.title ? `Audio MP3 - ${data.music_info.title.slice(0, 32)}` : 'Audio MP3 (Original Sound)',
                    url: proxyStreamUrl(baseUrl, music, title, 'mp3', true, 'https://www.tiktok.com/'),
                    rawUrl: music,
                    type: 'audio',
                    ext: 'mp3'
                });
            }

            if (formats.length > 0) {
                return {
                    success: true,
                    title,
                    author: authorStr,
                    thumbnail: cover || images[0] || '',
                    description: caption,
                    duration: data.duration || 0,
                    platform: 'tiktok',
                    mediaType: images.length > 0 ? 'carousel' : 'video',
                    musicInfo: {
                        title: data.music_info?.title || '',
                        author: data.music_info?.author || '',
                        album: data.music_info?.album || '',
                        isOriginal: data.music_info?.original === true
                    },
                    formats,
                    downloadUrl: formats[0].url
                };
            }
        }
    } catch (e) {
        console.warn('[VideoDL] tikwm failed:', e.message);
    }

    // Fallback 2: tikmate
    try {
        const resp = await axios.post('https://api.tikmate.app/api/lookup',
            `url=${encodeURIComponent(url)}`,
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': CHROME_UA }, timeout: 9000 });
        const d = resp.data;
        if (d && d.token) {
            const dlUrl = `https://tikmate.app/download/${d.token}/${d.id}.mp4`;
            const title = d.author ? `TikTok by @${d.author}` : (metadata.title || 'TikTok Video');
            return {
                success: true,
                title,
                author: d.author ? `@${d.author}` : metadata.author,
                thumbnail: d.cover || metadata.thumbnail || '',
                description: d.desc || metadata.description || '',
                platform: 'tiktok',
                mediaType: 'video',
                formats: [
                    { quality: 'HD (No Watermark)', url: proxyStreamUrl(baseUrl, dlUrl, title, 'mp4'), rawUrl: dlUrl, type: 'mp4', ext: 'mp4' },
                    { quality: 'Audio MP3', url: proxyStreamUrl(baseUrl, dlUrl.replace('.mp4', '.mp3'), title, 'mp3', true), rawUrl: dlUrl.replace('.mp4', '.mp3'), type: 'audio', ext: 'mp3' }
                ],
                downloadUrl: proxyStreamUrl(baseUrl, dlUrl, title, 'mp4')
            };
        }
    } catch {}

    // Fallback 3: lovetik open API
    try {
        const ltRes = await axios.post('https://lovetik.com/api/ajaxSearch',
            `query=${encodeURIComponent(url)}`,
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': CHROME_UA }, timeout: 9000 });
        const ld = ltRes.data;
        if (ld && ld.status === 'ok' && Array.isArray(ld.links) && ld.links.length > 0) {
            const title = ld.desc || metadata.title || 'TikTok Media';
            const formats = [];
            ld.links.forEach((lnk) => {
                if (!lnk || !lnk.a) return;
                const isAud = (lnk.ft === 1 || /mp3/i.test(lnk.t || ''));
                formats.push({
                    quality: lnk.t ? lnk.t.replace(/<[^>]+>/g, '').trim() : (isAud ? 'Audio MP3' : 'HD Video'),
                    url: proxyStreamUrl(baseUrl, lnk.a, title, isAud ? 'mp3' : 'mp4', isAud, 'https://www.tiktok.com/'),
                    rawUrl: lnk.a,
                    type: isAud ? 'audio' : 'mp4',
                    ext: isAud ? 'mp3' : 'mp4'
                });
            });
            if (formats.length > 0) {
                return {
                    success: true,
                    title,
                    author: ld.author || metadata.author || '',
                    thumbnail: ld.cover || metadata.thumbnail || '',
                    description: ld.desc || metadata.description || '',
                    platform: 'tiktok',
                    mediaType: 'video',
                    formats,
                    downloadUrl: formats[0].url
                };
            }
        }
    } catch {}

    return metadata.title ? { _partialMeta: metadata } : null;
}

// 3. Twitter / X specialized API (vxtwitter handles videos, GIFs, multi-photo tweets!)
async function extractTwitter(url, baseUrl) {
    try {
        const vxUrl = url
            .replace(/^https?:\/\/(www\.|mobile\.)?(twitter\.com|x\.com)/i, 'https://api.vxtwitter.com');
        if (!vxUrl.includes('api.vxtwitter.com')) return null;

        const res = await axios.get(vxUrl, {
            headers: { 'User-Agent': CHROME_UA },
            timeout: 10000
        });
        const d = res.data;
        if (!d || (!Array.isArray(d.media_extended) && !Array.isArray(d.mediaURLs))) return null;

        const title = d.text ? d.text.slice(0, 90) : (d.user_screen_name ? `X Post by @${d.user_screen_name}` : 'X / Twitter Media');
        const author = d.user_screen_name ? `@${d.user_screen_name}` : (d.user_name || '');
        const formats = [];
        let thumb = '';

        const mediaItems = Array.isArray(d.media_extended) ? d.media_extended : [];
        mediaItems.forEach((m, idx) => {
            if (!m || !m.url) return;
            if (!thumb) thumb = m.thumbnail_url || (m.type === 'image' ? m.url : '');
            if (m.type === 'video' || m.type === 'gif') {
                formats.push({
                    quality: m.type === 'gif' ? `GIF Video ${idx + 1} (MP4)` : `HD Video ${mediaItems.length > 1 ? idx + 1 : ''} (MP4)`.trim(),
                    url: proxyStreamUrl(baseUrl, m.url, `${title}_${idx + 1}`, 'mp4', false, 'https://x.com/'),
                    rawUrl: m.url,
                    type: 'mp4',
                    ext: 'mp4'
                });
            } else if (m.type === 'image') {
                const highRes = m.url.includes('pbs.twimg.com') && !m.url.includes('name=') ? `${m.url}?name=orig` : m.url;
                formats.push({
                    quality: `Photo ${idx + 1} (Original HD)`,
                    url: proxyStreamUrl(baseUrl, highRes, `${title}_photo_${idx + 1}`, 'jpg', false, 'https://x.com/'),
                    rawUrl: highRes,
                    type: 'image',
                    ext: 'jpg'
                });
            }
        });

        if (formats.length === 0 && Array.isArray(d.mediaURLs)) {
            d.mediaURLs.forEach((u, idx) => {
                const isVid = /\.mp4/i.test(u);
                if (!thumb && !isVid) thumb = u;
                formats.push({
                    quality: isVid ? `Video ${idx + 1} (MP4)` : `Photo ${idx + 1} (HD)`,
                    url: proxyStreamUrl(baseUrl, u, `${title}_${idx + 1}`, isVid ? 'mp4' : 'jpg', false, 'https://x.com/'),
                    rawUrl: u,
                    type: isVid ? 'mp4' : 'image',
                    ext: isVid ? 'mp4' : 'jpg'
                });
            });
        }

        if (formats.some(f => f.type === 'mp4')) {
            formats.push({
                quality: 'Audio MP3 (Extracted)',
                url: proxyAudioExtractUrl(baseUrl, url, title),
                rawUrl: url,
                type: 'audio',
                ext: 'mp3'
            });
        }

        if (formats.length > 0) {
            const hasPhoto = formats.some(f => f.type === 'image');
            const hasVideo = formats.some(f => f.type === 'mp4');
            return {
                success: true,
                title,
                author,
                thumbnail: thumb,
                description: d.text || '',
                platform: 'twitter',
                mediaType: hasPhoto && !hasVideo ? (formats.length > 1 ? 'carousel' : 'photo') : (formats.length > 2 ? 'carousel' : 'video'),
                formats,
                downloadUrl: formats[0].url
            };
        }
    } catch (e) {
        console.warn('[VideoDL] vxtwitter failed:', e.message);
    }

    // Fallback 2: Open-Source FxTwitter API (api.fxtwitter.com)
    try {
        const fxUrl = url.replace(/^https?:\/\/(www\.|mobile\.)?(twitter\.com|x\.com)/i, 'https://api.fxtwitter.com');
        if (fxUrl.includes('api.fxtwitter.com')) {
            const res = await axios.get(fxUrl, { headers: { 'User-Agent': CHROME_UA }, timeout: 9000 });
            const tweet = res.data?.tweet;
            if (tweet && tweet.media) {
                const title = tweet.text ? tweet.text.slice(0, 90) : 'X / Twitter Media';
                const author = tweet.author?.screen_name ? `@${tweet.author.screen_name}` : '';
                const formats = [];
                let thumb = '';
                (tweet.media.videos || []).forEach((v, idx) => {
                    if (!v?.url) return;
                    if (!thumb) thumb = v.thumbnail_url || '';
                    formats.push({
                        quality: `HD Video ${idx + 1} (MP4)`,
                        url: proxyStreamUrl(baseUrl, v.url, `${title}_${idx + 1}`, 'mp4', false, 'https://x.com/'),
                        rawUrl: v.url,
                        type: 'mp4',
                        ext: 'mp4'
                    });
                });
                (tweet.media.photos || []).forEach((p, idx) => {
                    if (!p?.url) return;
                    if (!thumb) thumb = p.url;
                    formats.push({
                        quality: `Photo ${idx + 1} (HD)`,
                        url: proxyStreamUrl(baseUrl, p.url, `${title}_photo_${idx + 1}`, 'jpg', false, 'https://x.com/'),
                        rawUrl: p.url,
                        type: 'image',
                        ext: 'jpg'
                    });
                });
                if (formats.length > 0) {
                    const hasPhoto = formats.some(f => f.type === 'image');
                    const hasVideo = formats.some(f => f.type === 'mp4');
                    return {
                        success: true,
                        title,
                        author,
                        thumbnail: thumb,
                        description: tweet.text || '',
                        platform: 'twitter',
                        mediaType: hasPhoto && !hasVideo ? (formats.length > 1 ? 'carousel' : 'photo') : 'video',
                        formats,
                        downloadUrl: formats[0].url
                    };
                }
            }
        }
    } catch (e) {
        console.warn('[VideoDL] fxtwitter failed:', e.message);
    }

    return null;
}

// 4. Reddit JSON API (videos + galleries + photos)
async function extractReddit(url, baseUrl) {
    try {
        const cleanUrl = url.split('?')[0].replace(/\/$/, '');
        const jsonUrl = cleanUrl.endsWith('.json') ? cleanUrl : `${cleanUrl}.json`;
        const res = await axios.get(jsonUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AutoVerifyMediaBot/1.0)' },
            timeout: 10000
        });
        const post = res.data?.[0]?.data?.children?.[0]?.data;
        if (!post) return null;

        const title = post.title || 'Reddit Media';
        const author = post.author ? `u/${post.author}` : '';
        const formats = [];
        let thumb = (post.thumbnail && post.thumbnail.startsWith('http')) ? post.thumbnail : '';

        // Reddit gallery
        if (post.is_gallery && post.media_metadata) {
            const order = post.gallery_data?.items?.map(i => i.media_id) || Object.keys(post.media_metadata);
            order.forEach((id, idx) => {
                const meta = post.media_metadata[id];
                const rawSrc = meta?.s?.u || meta?.s?.gif;
                if (rawSrc) {
                    const imgUrl = rawSrc.replace(/&amp;/g, '&');
                    if (!thumb) thumb = imgUrl;
                    formats.push({
                        quality: `Gallery Photo ${idx + 1} (HD)`,
                        url: proxyStreamUrl(baseUrl, imgUrl, `${title}_${idx + 1}`, 'jpg', false, 'https://www.reddit.com/'),
                        rawUrl: imgUrl,
                        type: 'image',
                        ext: 'jpg'
                    });
                }
            });
        }

        // Reddit video (use merged yt-dlp if possible, plus fallback mp4)
        const rv = post.secure_media?.reddit_video || post.media?.reddit_video;
        if (rv?.fallback_url) {
            const fallbackMp4 = rv.fallback_url.replace(/&amp;/g, '&');
            formats.push({
                quality: `HD Video + Audio (Merged MP4)`,
                url: proxyMergedUrl(baseUrl, url, title),
                rawUrl: fallbackMp4,
                type: 'mp4',
                ext: 'mp4'
            });
            formats.push({
                quality: `Direct Video Stream (${rv.height || 720}p)`,
                url: proxyStreamUrl(baseUrl, fallbackMp4, title, 'mp4', false, 'https://www.reddit.com/'),
                rawUrl: fallbackMp4,
                type: 'mp4',
                ext: 'mp4'
            });
            formats.push({
                quality: 'Audio MP3',
                url: proxyAudioExtractUrl(baseUrl, url, title),
                rawUrl: url,
                type: 'audio',
                ext: 'mp3'
            });
        }

        // Direct image post
        if (formats.length === 0 && post.url_overridden_by_dest && /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(post.url_overridden_by_dest)) {
            const imgUrl = post.url_overridden_by_dest.replace(/&amp;/g, '&');
            thumb = imgUrl;
            formats.push({
                quality: 'Original Photo (HD)',
                url: proxyStreamUrl(baseUrl, imgUrl, title, 'jpg', false, 'https://www.reddit.com/'),
                rawUrl: imgUrl,
                type: 'image',
                ext: 'jpg'
            });
        }

        if (formats.length > 0) {
            return {
                success: true,
                title,
                author,
                thumbnail: thumb,
                description: post.selftext || '',
                platform: 'reddit',
                mediaType: post.is_gallery ? 'carousel' : (formats[0].type === 'image' ? 'photo' : 'video'),
                formats,
                downloadUrl: formats[0].url
            };
        }
    } catch (e) {
        console.warn('[VideoDL] Reddit JSON failed:', e.message);
    }
    return null;
}

// 5. YouTube Invidious + Piped open-source fallbacks
async function extractYouTubeInvidious(videoId, baseUrl) {
    const instances = [
        'https://inv.nadeko.net',
        'https://invidious.nerdvpn.de',
        'https://yewtu.be',
        'https://invidious.privacyredirect.com'
    ];
    for (const host of instances) {
        try {
            const res = await axios.get(`${host}/api/v1/videos/${videoId}`, {
                headers: { 'User-Agent': CHROME_UA },
                timeout: 6500
            });
            const d = res.data;
            if (!d || !d.title) continue;
            const title = d.title || 'YouTube Video';
            const thumbnail = (d.videoThumbnails && d.videoThumbnails[0]?.url) || `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`;
            const formats = [];

            (d.formatStreams || []).forEach(f => {
                if (!f.url) return;
                const ext = (f.container || 'mp4').toLowerCase();
                formats.push({
                    quality: `${f.qualityLabel || f.resolution || '720p'} - Direct (${ext.toUpperCase()})`,
                    url: proxyStreamUrl(baseUrl, f.url, title, ext),
                    rawUrl: f.url,
                    type: 'mp4',
                    ext
                });
            });

            const audStreams = (d.adaptiveFormats || []).filter(f => f.type && f.type.startsWith('audio/') && f.url);
            audStreams.slice(0, 2).forEach(f => {
                const ext = (f.container || 'm4a').toLowerCase();
                formats.push({
                    quality: `Audio ${ext.toUpperCase()} (${Math.round((f.bitrate || 128000) / 1000)}kbps)`,
                    url: proxyStreamUrl(baseUrl, f.url, title, ext, true),
                    rawUrl: f.url,
                    type: 'audio',
                    ext
                });
            });

            if (formats.length > 0) {
                return {
                    success: true,
                    title,
                    author: d.author || '',
                    thumbnail,
                    description: d.description || '',
                    duration: d.lengthSeconds || 0,
                    platform: 'youtube',
                    mediaType: 'video',
                    mediaMeta: {
                        license: d.license || '',
                        categories: d.genre ? [d.genre] : [],
                        channelVerified: Boolean(d.authorVerified),
                        uploader: d.author || ''
                    },
                    formats,
                    downloadUrl: formats[0].url
                };
            }
        } catch {}
    }
    return null;
}

async function extractYouTubePiped(videoId, baseUrl) {
    const pipedInstances = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.adminforge.de',
        'https://api.piped.private.coffee',
        'https://pipedapi.smnz.de',
        'https://pipedapi.lunar.icu'
    ];
    for (const api of pipedInstances) {
        try {
            const res = await axios.get(`${api}/streams/${videoId}`, { timeout: 6500 });
            if (res.data && res.data.title) {
                const pipedData = res.data;
                const title = pipedData.title || 'YouTube Video';
                const thumbnail = pipedData.thumbnailUrl || `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`;
                const formats = [];

                const combined = (pipedData.videoStreams || []).filter(s => s.videoOnly === false && s.url);
                combined.forEach(f => {
                    const ext = (f.format || 'mp4').toLowerCase();
                    formats.push({
                        quality: `${f.quality || '720p'} - Direct (${ext.toUpperCase()})`,
                        url: proxyStreamUrl(baseUrl, f.url, title, ext),
                        rawUrl: f.url,
                        type: 'mp4',
                        ext
                    });
                });

                const videoOnly = (pipedData.videoStreams || []).filter(s => s.videoOnly === true && s.url);
                videoOnly.slice(0, 3).forEach(f => {
                    const ext = (f.format || 'mp4').toLowerCase();
                    formats.push({
                        quality: `${f.quality || '1080p'} - Video Only (${ext.toUpperCase()})`,
                        url: proxyStreamUrl(baseUrl, f.url, title, ext),
                        rawUrl: f.url,
                        type: 'mp4',
                        ext
                    });
                });

                const audio = pipedData.audioStreams || [];
                const seenAud = new Set();
                audio.forEach(f => {
                    if (!f.url) return;
                    const ext = (f.format || 'M4A').toLowerCase() === 'webm' ? 'webm' : 'm4a';
                    const key = `${ext}_${f.bitrate}`;
                    if (seenAud.has(key)) return;
                    seenAud.add(key);
                    formats.push({
                        quality: `Audio ${ext.toUpperCase()} - ${f.bitrate ? f.bitrate + 'kbps' : 'HQ'}`,
                        url: proxyStreamUrl(baseUrl, f.url, title, ext, true),
                        rawUrl: f.url,
                        type: 'audio',
                        ext
                    });
                });

                if (formats.length > 0) {
                    return {
                        success: true,
                        title,
                        author: pipedData.uploader || '',
                        thumbnail,
                        description: pipedData.description || '',
                        duration: pipedData.duration || 0,
                        platform: 'youtube',
                        mediaType: 'video',
                        mediaMeta: {
                            license: pipedData.license || '',
                            categories: pipedData.category ? [pipedData.category] : [],
                            channelVerified: Boolean(pipedData.uploaderVerified),
                            uploader: pipedData.uploader || ''
                        },
                        formats,
                        downloadUrl: formats[0].url
                    };
                }
            }
        } catch {}
    }
    return null;
}

// 5b. Reliable YouTube Metadata + CDN Converter (oEmbed + Clipto meta + CnvMP3 CDN)
const CNV_HEADERS = {
    'Content-Type': 'application/json',
    'User-Agent': CHROME_UA,
    'Origin': 'https://cnvmp3.com',
    'Referer': 'https://cnvmp3.com/v55'
};

async function fetchCliptoRaw(url, timeoutMs = 10000) {
    try {
        const res = await axios.post('https://www.clipto.com/api/youtube', { url }, {
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': CHROME_UA,
                'Origin': 'https://www.clipto.com',
                'Referer': 'https://www.clipto.com/'
            },
            timeout: timeoutMs
        });
        if (res.data && res.data.success && Array.isArray(res.data.medias)) {
            return res.data;
        }
    } catch {}
    return null;
}

async function resolveYouTubeDownloadUrl(videoIdOrUrl, type = 'mp4', quality = '720', titleHint = '') {
    const vid = extractYouTubeId(videoIdOrUrl) || (/^[a-zA-Z0-9_-]{11}$/.test(String(videoIdOrUrl || '').trim()) ? String(videoIdOrUrl).trim() : null);
    if (!vid) return null;

    const isAudio = (type === 'audio' || type === 'mp3');
    const normType = isAudio ? 'mp3' : 'mp4';
    const reqQ = parseInt(quality, 10) || (isAudio ? 320 : 720);
    const cacheKey = `${vid}:${normType}:${reqQ}`;
    const cached = ytResolvedCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < YT_CACHE_TTL_MS) {
        return cached.data;
    }

    const canonicalUrl = `https://www.youtube.com/watch?v=${vid}`;
    let videoTitle = String(titleHint || '').trim();
    if (!videoTitle || videoTitle === 'youtube_media') {
        try {
            const gd = await axios.post('https://cnvmp3.com/get_video_data.php', { url: canonicalUrl, token: '1234' }, {
                headers: CNV_HEADERS,
                timeout: 10000
            });
            if (gd.data?.title) videoTitle = gd.data.title;
        } catch {}
    }
    if (!videoTitle) videoTitle = `YouTube_${vid}`;

    const candidates = isAudio
        ? [...new Set([reqQ, 320, 128, 4])]
        : [...new Set([reqQ, 720, 480, 360])];

    for (const qVal of candidates) {
        try {
            const dl = await axios.post('https://cnvmp3.com/download_video_ucep.php', {
                url: canonicalUrl,
                title: videoTitle,
                formatValue: isAudio ? 1 : 0,
                quality: qVal
            }, {
                headers: CNV_HEADERS,
                timeout: 30000
            });
            const rawLink = dl.data && dl.data.success && dl.data.download_link ? String(dl.data.download_link).trim() : '';
            if (rawLink && /^https?:\/\//i.test(rawLink)) {
                const safeLink = rawLink.replace(/ /g, '%20').replace(/#/g, '%23');
                const resolved = {
                    url: safeLink,
                    referer: 'https://cnvmp3.com/',
                    title: videoTitle,
                    ext: normType,
                    quality: qVal
                };
                ytResolvedCache.set(cacheKey, { ts: Date.now(), data: resolved });
                return resolved;
            }
        } catch (err) {
            console.warn(`[VideoDL] CnvMP3 ${normType} q=${qVal} failed:`, err.message);
        }
    }

    return null;
}

async function extractYouTubeFast(url, videoId, baseUrl) {
    if (!videoId) return null;
    const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const [oeRes, cliptoRes, cnvRes] = await Promise.allSettled([
        axios.get(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
            headers: { 'User-Agent': CHROME_UA },
            timeout: 7000
        }),
        fetchCliptoRaw(canonicalUrl, 9000),
        axios.post('https://cnvmp3.com/get_video_data.php', { url: canonicalUrl, token: '1234' }, {
            headers: CNV_HEADERS,
            timeout: 9000
        })
    ]);

    const oeData = oeRes.status === 'fulfilled' ? oeRes.value?.data : null;
    const cliptoData = cliptoRes.status === 'fulfilled' ? cliptoRes.value : null;
    const cnvData = cnvRes.status === 'fulfilled' ? cnvRes.value?.data : null;

    const title = (cliptoData?.title || cnvData?.title || oeData?.title || '').trim();
    if (!title && !cnvData?.success && !oeData?.title) {
        return null;
    }

    const finalTitle = title || `YouTube Video (${videoId})`;
    const author = (cliptoData?.author || oeData?.author_name || '').trim();
    const thumbnail = cliptoData?.thumbnail || oeData?.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const duration = Number(cliptoData?.duration || 0) || 0;

    // Detect max available resolution from Clipto formats when available
    let maxH = 1080;
    const detectedHeights = new Set();
    if (Array.isArray(cliptoData?.medias)) {
        cliptoData.medias.forEach(m => {
            const hm = String(m.quality || '').match(/(\d{3,4})p/i);
            if (hm) detectedHeights.add(parseInt(hm[1], 10));
        });
        if (detectedHeights.size > 0) {
            maxH = Math.max(...detectedHeights);
        }
    }

    const formats = [];
    const videoHeights = [1080, 720, 480, 360].filter(h => h <= Math.max(720, maxH));
    // Put 720p HD first if maxH <= 720, otherwise 1080p Full HD first
    videoHeights.forEach(h => {
        const label = h === 1080 ? '1080p Full HD (MP4)' : (h === 720 ? '720p HD (MP4)' : `${h}p (MP4)`);
        const ytProxy = proxyYouTubeUrl(baseUrl, videoId, 'mp4', h, finalTitle);
        formats.push({
            quality: label,
            url: ytProxy,
            rawUrl: canonicalUrl,
            type: 'mp4',
            ext: 'mp4'
        });
    });

    formats.push({
        quality: 'Audio MP3 (320kbps HQ)',
        url: proxyYouTubeUrl(baseUrl, videoId, 'mp3', 320, finalTitle),
        rawUrl: canonicalUrl,
        type: 'audio',
        ext: 'mp3'
    });
    formats.push({
        quality: 'Audio MP3 (128kbps)',
        url: proxyYouTubeUrl(baseUrl, videoId, 'mp3', 128, finalTitle),
        rawUrl: canonicalUrl,
        type: 'audio',
        ext: 'mp3'
    });

    return {
        success: true,
        title: finalTitle,
        author,
        thumbnail,
        description: oeData?.title || finalTitle,
        duration,
        platform: 'youtube',
        mediaType: /\/shorts\//i.test(url) ? 'video' : 'video',
        mediaMeta: {
            license: '',
            categories: [],
            channelVerified: false,
            uploader: author
        },
        formats,
        downloadUrl: formats[0].url
    };
}

// 5c. Multi-platform Clipto extractor (TikTok, Facebook, Instagram, Threads, X, Pinterest, Vimeo, Dailymotion, Reddit)
async function extractClipto(url, platform, baseUrl) {
    if (platform === 'youtube') return null; // YouTube uses non-IP-locked resolver above
    const d = await fetchCliptoRaw(url, 11000);
    if (!d || !Array.isArray(d.medias) || d.medias.length === 0) return null;

    const title = (d.title || `${platform.toUpperCase()} Media`).trim();
    const author = (d.author || '').trim();
    const thumbnail = d.thumbnail || '';
    const refOrigin = (() => { try { return new URL(url).origin + '/'; } catch { return ''; } })();

    const formats = [];
    const seen = new Set();

    d.medias.forEach((m, idx) => {
        if (!m || !m.url || seen.has(m.url)) return;
        seen.add(m.url);
        const ext = String(m.extension || (m.type === 'audio' ? 'mp3' : (m.type === 'image' ? 'jpg' : 'mp4'))).toLowerCase();
        const isAud = m.type === 'audio' || ext === 'mp3' || ext === 'm4a';
        const isImg = m.type === 'image' || ['jpg', 'jpeg', 'png', 'webp'].includes(ext);
        const qLabel = m.quality
            ? `${m.quality} (${ext.toUpperCase()})`
            : (isImg ? `Photo ${idx + 1} (HD)` : (isAud ? `Audio (${ext.toUpperCase()})` : `HD Video (${ext.toUpperCase()})`));
        formats.push({
            quality: qLabel,
            url: proxyStreamUrl(baseUrl, m.url, title, ext, isAud, refOrigin),
            rawUrl: m.url,
            type: isImg ? 'image' : (isAud ? 'audio' : 'mp4'),
            ext
        });
    });

    if (formats.length === 0) return null;
    const hasVid = formats.some(f => f.type === 'mp4');
    const hasImg = formats.some(f => f.type === 'image');

    return {
        success: true,
        title,
        author,
        thumbnail,
        description: d.title || '',
        duration: Number(d.duration || 0) || 0,
        platform,
        mediaType: /\/stories\//i.test(url) ? 'story' : (hasVid ? 'video' : (hasImg ? (formats.length > 1 ? 'carousel' : 'photo') : 'audio')),
        formats,
        downloadUrl: formats[0].url
    };
}

// 6. Universal yt-dlp Extractor (1000+ sites: YouTube, Instagram, Facebook, Threads, Vimeo, Pinterest, Stories, Carousels, etc.)
function runYtDlpJson(url, timeoutMs = 25000) {
    return new Promise((resolve) => {
        const bin = getYtDlpPath();
        const args = [
            '--no-warnings',
            '--ignore-errors',
            '--js-runtimes', 'node',
            '--playlist-end', '15',
            '--user-agent', CHROME_UA,
            ...getYtDlpCookieArgs(),
            '-J',
            url
        ];
        execFile(bin, args, { maxBuffer: 25 * 1024 * 1024, timeout: timeoutMs }, (err, stdout) => {
            if (!stdout || !stdout.trim()) return resolve(null);
            try {
                // yt-dlp may output multiple JSON lines on warnings/errors; parse last valid JSON object
                const trimmed = stdout.trim();
                const parsed = JSON.parse(trimmed);
                resolve(parsed);
            } catch {
                resolve(null);
            }
        });
    });
}

function buildResultFromYtDlp(info, url, platform, baseUrl) {
    if (!info) return null;
    const isStory = /\/stories\//i.test(url);

    // Handle multi-item posts / carousels / story collections
    if (Array.isArray(info.entries) && info.entries.length > 0) {
        const validEntries = info.entries.filter(Boolean);
        const formats = [];
        let title = info.title || validEntries[0]?.title || `${platform.toUpperCase()} Media`;
        let thumb = info.thumbnail || validEntries[0]?.thumbnail || '';
        const author = info.uploader || validEntries[0]?.uploader || '';

        validEntries.forEach((entry, idx) => {
            const eUrl = entry.url || entry.webpage_url;
            const eThumb = entry.thumbnail;
            if (!thumb && eThumb) thumb = eThumb;
            const combined = (entry.formats || []).filter(f => f.vcodec !== 'none' && f.acodec !== 'none' && f.url);
            combined.sort((a, b) => (b.height || 0) - (a.height || 0));
            const bestVid = combined[0] || (entry.formats || []).find(f => f.vcodec !== 'none' && f.url);
            if (bestVid && bestVid.url) {
                const q = bestVid.height ? `${bestVid.height}p` : 'HD';
                formats.push({
                    quality: `Item ${idx + 1} - Video (${q})`,
                    url: proxyStreamUrl(baseUrl, bestVid.url, `${title}_${idx + 1}`, bestVid.ext || 'mp4', false, url),
                    rawUrl: bestVid.url,
                    type: 'mp4',
                    ext: bestVid.ext || 'mp4'
                });
            } else if (eUrl && /\.(jpg|jpeg|png|webp)(\?|$)/i.test(eUrl)) {
                formats.push({
                    quality: `Photo ${idx + 1} (HD)`,
                    url: proxyStreamUrl(baseUrl, eUrl, `${title}_${idx + 1}`, 'jpg', false, url),
                    rawUrl: eUrl,
                    type: 'image',
                    ext: 'jpg'
                });
            } else if (eThumb) {
                formats.push({
                    quality: `Photo ${idx + 1} (HD)`,
                    url: proxyStreamUrl(baseUrl, eThumb, `${title}_${idx + 1}`, 'jpg', false, url),
                    rawUrl: eThumb,
                    type: 'image',
                    ext: 'jpg'
                });
            }
        });

        if (formats.length > 0) {
            return {
                success: true,
                title,
                author,
                thumbnail: thumb,
                description: info.description || '',
                platform,
                mediaType: isStory ? 'story' : 'carousel',
                formats,
                downloadUrl: formats[0].url
            };
        }
        if (validEntries.length === 1) {
            info = validEntries[0];
        }
    }

    const title = info.title || `${platform.charAt(0).toUpperCase() + platform.slice(1)} Media`;
    const thumbnail = info.thumbnail || '';
    const description = info.description || '';
    const author = info.uploader || info.channel || info.uploader_id || '';
    const allFormats = Array.isArray(info.formats) ? info.formats : [];
    const formats = [];

    const hasVideoOnly = allFormats.some(f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none'));
    const hasCombined = allFormats.some(f => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.url);

    // 1. High quality server-merged MP4 (bestvideo+bestaudio) for 1080p/720p/4K when duration < 45 mins
    if ((hasVideoOnly || hasCombined) && (!info.duration || info.duration < 2700)) {
        const heights = [...new Set(allFormats.filter(f => f.height && f.vcodec !== 'none').map(f => f.height))].sort((a, b) => b - a);
        const topH = heights[0] || '';
        const label = topH ? `Best Quality ${topH}p (Merged MP4)` : 'Best Quality HD (Merged MP4)';
        formats.push({
            quality: label,
            url: proxyMergedUrl(baseUrl, url, title),
            rawUrl: url,
            type: 'mp4',
            ext: 'mp4'
        });
    }

    // 2. Direct pre-merged video+audio streams
    const combinedFormats = allFormats
        .filter(f => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.url)
        .sort((a, b) => (b.height || 0) - (a.height || 0));

    const seenQualities = new Set();
    combinedFormats.forEach(f => {
        const h = f.height ? `${f.height}p` : (f.format_note || 'HD');
        const ext = (f.ext || 'mp4').toLowerCase();
        const key = `${h}_${ext}`;
        if (seenQualities.has(key)) return;
        seenQualities.add(key);
        const sizeBytes = f.filesize || f.filesize_approx;
        const sizeStr = sizeBytes ? ` (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB)` : '';
        formats.push({
            quality: `${h} Direct (${ext.toUpperCase()})${sizeStr}`,
            url: proxyStreamUrl(baseUrl, f.url, title, ext, false, url),
            rawUrl: f.url,
            type: 'mp4',
            ext
        });
    });

    // 3. Direct url fallback from top-level info.url if no combined formats
    if (formats.length === 0 && info.url) {
        const ext = (info.ext || 'mp4').toLowerCase();
        const isImg = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext);
        const isAud = ['mp3', 'm4a', 'wav', 'aac', 'ogg'].includes(ext);
        formats.push({
            quality: isImg ? 'Original Photo (HD)' : (isAud ? `Audio (${ext.toUpperCase()})` : `HD (${ext.toUpperCase()})`),
            url: proxyStreamUrl(baseUrl, info.url, title, ext, isAud, url),
            rawUrl: info.url,
            type: isImg ? 'image' : (isAud ? 'audio' : 'mp4'),
            ext
        });
    }

    // 4. Audio-only streams + MP3 extraction
    const audioFormats = allFormats
        .filter(f => (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none' && f.url)
        .sort((a, b) => (b.abr || 0) - (a.abr || 0));

    const seenAud = new Set();
    audioFormats.slice(0, 3).forEach(f => {
        const ext = f.ext === 'mp3' ? 'mp3' : (f.ext === 'm4a' ? 'm4a' : 'webm');
        if (seenAud.has(ext)) return;
        seenAud.add(ext);
        const sizeBytes = f.filesize || f.filesize_approx;
        const sizeStr = sizeBytes ? ` (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB)` : '';
        formats.push({
            quality: `Audio ${ext.toUpperCase()}${f.abr ? ' ' + Math.round(f.abr) + 'kbps' : ''}${sizeStr}`,
            url: proxyStreamUrl(baseUrl, f.url, title, ext, true, url),
            rawUrl: f.url,
            type: 'audio',
            ext
        });
    });

    if ((hasVideoOnly || hasCombined) && (!info.duration || info.duration < 2700)) {
        formats.push({
            quality: 'Audio MP3 (320kbps Converted)',
            url: proxyAudioExtractUrl(baseUrl, url, title),
            rawUrl: url,
            type: 'audio',
            ext: 'mp3'
        });
    }

    // 5. Image formats if thumbnail is actually the primary post (or no video)
    if (formats.length === 0 && thumbnail) {
        formats.push({
            quality: 'Photo (HD)',
            url: proxyStreamUrl(baseUrl, thumbnail, title, 'jpg', false, url),
            rawUrl: thumbnail,
            type: 'image',
            ext: 'jpg'
        });
    }

    if (formats.length === 0) return null;

    return {
        success: true,
        title,
        author,
        thumbnail,
        description,
        duration: info.duration || 0,
        platform,
        mediaType: isStory ? 'story' : (formats.every(f => f.type === 'image') ? 'photo' : (formats.every(f => f.type === 'audio') ? 'audio' : 'video')),
        musicInfo: {
            title: info.track || info.alt_title || '',
            author: info.artist || info.creator || '',
            album: info.album || '',
            license: info.license || '',
            isOriginal: false
        },
        mediaMeta: {
            license: info.license || '',
            categories: Array.isArray(info.categories) ? info.categories : [],
            channelVerified: Boolean(info.channel_is_verified),
            uploader: author || '',
            viewCount: info.view_count || 0
        },
        formats,
        downloadUrl: formats[0].url
    };
}

// 7. Cobalt fallback (multiple public instances)
async function extractCobalt(url, platform, baseUrl, extraMeta = null) {
    const endpoints = [
        'https://api.cobalt.tools/',
        'https://cobalt-api.kwiatekmiki.com/',
        'https://co.wuk.sh/'
    ];
    const payload = {
        url,
        videoQuality: '1080',
        audioFormat: 'mp3',
        audioBitrate: '320',
        filenamePattern: 'classic'
    };
    const headers = {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Referer': 'https://cobalt.tools/',
        'Origin': 'https://cobalt.tools',
        'User-Agent': CHROME_UA
    };

    for (const ep of endpoints) {
        try {
            const res = await axios.post(ep, payload, { headers, timeout: 10000 });
            const cd = res.data;
            if (!cd) continue;

            if (cd.url) {
                const title = cd.filename || extraMeta?.title || `${platform.toUpperCase()} Media`;
                const isAud = /\.mp3|\.m4a/i.test(cd.filename || '') || cd.status === 'audio';
                const isImg = /\.(jpg|jpeg|png|webp)$/i.test(cd.filename || '');
                const ext = isImg ? 'jpg' : (isAud ? 'mp3' : 'mp4');
                const formats = [{
                    quality: isImg ? 'Original Photo (HD)' : (isAud ? 'Audio MP3' : 'HD Video (No Watermark)'),
                    url: proxyStreamUrl(baseUrl, cd.url, title, ext, isAud, url),
                    rawUrl: cd.url,
                    type: isImg ? 'image' : (isAud ? 'audio' : 'mp4'),
                    ext
                }];
                if (!isAud && !isImg) {
                    formats.push({
                        quality: 'Audio MP3 (Converted)',
                        url: proxyAudioExtractUrl(baseUrl, url, title),
                        rawUrl: url,
                        type: 'audio',
                        ext: 'mp3'
                    });
                }
                return {
                    success: true,
                    title,
                    author: extraMeta?.author || '',
                    thumbnail: cd.thumbnail || extraMeta?.thumbnail || '',
                    description: extraMeta?.description || '',
                    platform,
                    mediaType: isImg ? 'photo' : (isAud ? 'audio' : 'video'),
                    formats,
                    downloadUrl: formats[0].url
                };
            }
            if (Array.isArray(cd.picker) && cd.picker.length > 0) {
                const title = extraMeta?.title || `${platform.toUpperCase()} Carousel`;
                const formats = cd.picker.map((item, i) => {
                    const isPhoto = item.type === 'photo';
                    const ext = isPhoto ? 'jpg' : 'mp4';
                    return {
                        quality: isPhoto ? `Photo ${i + 1} (HD)` : `Video ${i + 1} (HD)`,
                        url: proxyStreamUrl(baseUrl, item.url, `${title}_${i + 1}`, ext, false, url),
                        rawUrl: item.url,
                        type: isPhoto ? 'image' : 'mp4',
                        ext
                    };
                });
                if (cd.audio) {
                    formats.push({
                        quality: 'Background Audio (MP3)',
                        url: proxyStreamUrl(baseUrl, cd.audio, title, 'mp3', true, url),
                        rawUrl: cd.audio,
                        type: 'audio',
                        ext: 'mp3'
                    });
                }
                return {
                    success: true,
                    title,
                    author: extraMeta?.author || '',
                    thumbnail: cd.thumbnail || extraMeta?.thumbnail || formats.find(f => f.type === 'image')?.rawUrl || '',
                    description: extraMeta?.description || '',
                    platform,
                    mediaType: 'carousel',
                    formats,
                    downloadUrl: formats[0].url
                };
            }
        } catch {}
    }
    return null;
}

// 8. Universal HTML / OpenGraph / Embedded Video & Image Scraper (Pinterest, Instagram public posts, Facebook, any website!)
async function extractUniversalHtml(url, platform, baseUrl) {
    try {
        const res = await axios.get(url, {
            headers: {
                'User-Agent': platform === 'instagram' || platform === 'facebook' ? MOBILE_UA : CHROME_UA,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9'
            },
            timeout: 12000,
            maxRedirects: 6
        });

        const html = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
        if (!html) return null;

        const $ = cheerio.load(html);
        const ogTitle = $('meta[property="og:title"]').attr('content') || $('meta[name="twitter:title"]').attr('content') || $('title').text().trim() || `${platform.toUpperCase()} Media`;
        const ogDesc = $('meta[property="og:description"]').attr('content') || $('meta[name="description"]').attr('content') || '';
        const ogImage = $('meta[property="og:image"]').attr('content') || $('meta[property="og:image:secure_url"]').attr('content') || $('meta[name="twitter:image"]').attr('content') || '';

        const videoUrls = new Set();
        const imageUrls = new Set();

        const addVideo = (v) => {
            if (!v || typeof v !== 'string') return;
            const clean = v.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
            if (/^https?:\/\//i.test(clean) && !clean.includes('blank.mp4')) videoUrls.add(clean);
        };
        const addImage = (img) => {
            if (!img || typeof img !== 'string') return;
            const clean = img.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
            if (/^https?:\/\//i.test(clean) && !/favicon|sprite|logo_small|1x1/i.test(clean)) imageUrls.add(clean);
        };

        // OpenGraph / Twitter meta tags
        $('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[name="twitter:player:stream"]').each((_, el) => {
            addVideo($(el).attr('content'));
        });
        if (ogImage) addImage(ogImage);

        // <video> & <source> tags
        $('video, video source').each((_, el) => {
            addVideo($(el).attr('src'));
        });

        // Embedded JSON video/image URLs (Instagram / Facebook / Pinterest / Threads)
        const jsonVideoMatches = html.match(/"(?:video_url|playable_url|playable_url_quality_hd|browser_native_hd_url|browser_native_sd_url|contentUrl|hd_src|sd_src)"\s*:\s*"(https?:[^"]+)"/g) || [];
        jsonVideoMatches.forEach(m => {
            const urlPart = m.match(/"(https?:[^"]+)"/)?.[1];
            if (urlPart) addVideo(urlPart);
        });

        // Pinterest high-res originals
        if (platform === 'pinterest') {
            const pinOriginals = html.match(/https:\/\/i\.pinimg\.com\/originals\/[a-zA-Z0-9/_-]+\.(?:jpg|jpeg|png|webp|gif)/g) || [];
            pinOriginals.forEach(addImage);
            const pinVideos = html.match(/https:\/\/v1\.pinimg\.com\/videos\/[^"'\s]+\.mp4/g) || [];
            pinVideos.forEach(addVideo);
        }

        // Direct mp4 URLs found inside page scripts
        const mp4Matches = html.match(/https?:\/\/[^"'\s<>\\]+\.mp4(?:\?[^"'\s<>\\]*)?/gi) || [];
        mp4Matches.slice(0, 5).forEach(addVideo);

        const formats = [];
        let vIdx = 1;
        for (const vUrl of videoUrls) {
            formats.push({
                quality: videoUrls.size > 1 ? `HD Video ${vIdx++} (MP4)` : 'HD Video (MP4)',
                url: proxyStreamUrl(baseUrl, vUrl, ogTitle, 'mp4', false, url),
                rawUrl: vUrl,
                type: 'mp4',
                ext: 'mp4'
            });
        }

        let iIdx = 1;
        for (const iUrl of imageUrls) {
            formats.push({
                quality: imageUrls.size > 1 ? `Photo ${iIdx++} (HD)` : 'Original Photo (HD)',
                url: proxyStreamUrl(baseUrl, iUrl, `${ogTitle}_photo_${iIdx}`, 'jpg', false, url),
                rawUrl: iUrl,
                type: 'image',
                ext: 'jpg'
            });
        }

        if (formats.length > 0) {
            const hasVideo = formats.some(f => f.type === 'mp4');
            return {
                success: true,
                title: ogTitle,
                author: '',
                thumbnail: Array.from(imageUrls)[0] || ogImage || '',
                description: ogDesc,
                platform,
                mediaType: /\/stories\//i.test(url) ? 'story' : (hasVideo ? 'video' : (imageUrls.size > 1 ? 'carousel' : 'photo')),
                formats,
                downloadUrl: formats[0].url
            };
        }
    } catch (e) {
        console.warn('[VideoDL] Universal HTML scrape failed:', e.message);
    }
    return null;
}

// 8b. Specialized Keyless Public Platform Extractors (Instagram Embed, Vimeo Config, Dailymotion Metadata)
async function extractPlatformDirectApi(url, platform, baseUrl) {
    // Vimeo Player Config API
    if (platform === 'vimeo') {
        const vmId = url.match(/vimeo\.com\/(?:video\/)?(\d+)/)?.[1];
        if (vmId) {
            try {
                const res = await axios.get(`https://player.vimeo.com/video/${vmId}/config`, {
                    headers: { 'User-Agent': CHROME_UA, 'Referer': 'https://vimeo.com/' },
                    timeout: 8000
                });
                const cfg = res.data;
                const files = cfg?.request?.files?.progressive || [];
                if (files.length > 0) {
                    files.sort((a, b) => (b.height || 0) - (a.height || 0));
                    const title = cfg?.video?.title || 'Vimeo Video';
                    const author = cfg?.video?.owner?.name || '';
                    const thumb = cfg?.video?.thumbs?.['1280'] || cfg?.video?.thumbs?.base || '';
                    const formats = files.map(f => ({
                        quality: `${f.quality || (f.height ? f.height + 'p' : 'HD')} (MP4)`,
                        url: proxyStreamUrl(baseUrl, f.url, title, 'mp4', false, url),
                        rawUrl: f.url,
                        type: 'mp4',
                        ext: 'mp4'
                    }));
                    return {
                        success: true,
                        title,
                        author,
                        thumbnail: thumb,
                        description: '',
                        duration: cfg?.video?.duration || 0,
                        platform: 'vimeo',
                        mediaType: 'video',
                        formats,
                        downloadUrl: formats[0].url
                    };
                }
            } catch {}
        }
    }

    // Dailymotion Public Metadata API
    if (platform === 'dailymotion') {
        const dmId = url.match(/(?:dailymotion\.com\/video\/|dai\.ly\/)([a-zA-Z0-9]+)/)?.[1];
        if (dmId) {
            try {
                const res = await axios.get(`https://www.dailymotion.com/player/metadata/video/${dmId}`, {
                    headers: { 'User-Agent': CHROME_UA },
                    timeout: 8000
                });
                const md = res.data;
                const title = md?.title || 'Dailymotion Video';
                const author = md?.owner?.screenname || '';
                const thumb = md?.posters?.['720'] || md?.posters?.['480'] || '';
                const quals = md?.qualities || {};
                const formats = [];
                for (const qKey of ['1080', '720', '480', '380', '240', 'auto']) {
                    const list = Array.isArray(quals[qKey]) ? quals[qKey] : [];
                    const mp4 = list.find(i => i?.type === 'video/mp4' && i.url);
                    if (mp4) {
                        formats.push({
                            quality: `${qKey}p (MP4)`,
                            url: proxyStreamUrl(baseUrl, mp4.url, title, 'mp4', false, url),
                            rawUrl: mp4.url,
                            type: 'mp4',
                            ext: 'mp4'
                        });
                    }
                }
                if (formats.length > 0) {
                    return {
                        success: true,
                        title,
                        author,
                        thumbnail: thumb,
                        description: '',
                        duration: md?.duration || 0,
                        platform: 'dailymotion',
                        mediaType: 'video',
                        formats,
                        downloadUrl: formats[0].url
                    };
                }
            } catch {}
        }
    }

    // Instagram public embed page extractor (posts, reels, carousels without login)
    if (platform === 'instagram') {
        const igMatch = url.match(/instagram\.com\/(?:p|reel|tv|reels)\/([a-zA-Z0-9_-]+)/);
        if (igMatch) {
            try {
                const embedUrl = `https://www.instagram.com/p/${igMatch[1]}/embed/captioned/`;
                const res = await axios.get(embedUrl, {
                    headers: { 'User-Agent': CHROME_UA, 'Accept': 'text/html' },
                    timeout: 9000
                });
                const html = typeof res.data === 'string' ? res.data : '';
                if (html) {
                    const $ = cheerio.load(html);
                    const author = $('.UsernameText').first().text().trim() || '';
                    const caption = $('.Caption').first().text().trim() || '';
                    const vids = html.match(/https?:\/\/[^"'\s\\]+\.mp4[^"'\s\\]*/g) || [];
                    const imgs = [];
                    $('img.EmbeddedMediaImage, img._aa63').each((_, el) => {
                        const s = $(el).attr('src');
                        if (s) imgs.push(s.replace(/&amp;/g, '&'));
                    });
                    const formats = [];
                    const seen = new Set();
                    vids.forEach((rawV, idx) => {
                        const cleanV = rawV.replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
                        if (seen.has(cleanV)) return;
                        seen.add(cleanV);
                        formats.push({
                            quality: vids.length > 1 ? `HD Reel/Video ${idx + 1} (MP4)` : 'HD Video (MP4)',
                            url: proxyStreamUrl(baseUrl, cleanV, caption || `Instagram_${igMatch[1]}`, 'mp4', false, 'https://www.instagram.com/'),
                            rawUrl: cleanV,
                            type: 'mp4',
                            ext: 'mp4'
                        });
                    });
                    imgs.forEach((imgU, idx) => {
                        if (seen.has(imgU)) return;
                        seen.add(imgU);
                        formats.push({
                            quality: imgs.length > 1 ? `Photo Slide ${idx + 1} (HD)` : 'Original Photo (HD)',
                            url: proxyStreamUrl(baseUrl, imgU, caption || `Instagram_${igMatch[1]}`, 'jpg', false, 'https://www.instagram.com/'),
                            rawUrl: imgU,
                            type: 'image',
                            ext: 'jpg'
                        });
                    });
                    if (formats.length > 0) {
                        const hasVid = formats.some(f => f.type === 'mp4');
                        return {
                            success: true,
                            title: caption ? caption.slice(0, 90) : (author ? `Instagram by @${author}` : 'Instagram Media'),
                            author: author ? (author.startsWith('@') ? author : '@' + author) : '',
                            thumbnail: imgs[0] || '',
                            description: caption,
                            platform: 'instagram',
                            mediaType: hasVid ? 'video' : (imgs.length > 1 ? 'carousel' : 'photo'),
                            formats,
                            downloadUrl: formats[0].url
                        };
                    }
                }
            } catch {}
        }
    }

    return null;
}

async function extractMedia(rawUrl, baseUrl) {
    let url = normalizeUrl(rawUrl);
    if (!url) return { success: false, message: 'URL is required' };

    // Resolve short links (vt.tiktok.com, fb.watch, pin.it, t.co, vm.tiktok.com)
    if (/vt\.tiktok\.com|vm\.tiktok\.com|fb\.watch|pin\.it|t\.co|b23\.tv|dai\.ly|instagr\.am/i.test(url)) {
        url = await resolveRedirects(url);
    }

    const platform = detectPlatform(url);
    let partialMeta = null;

    // 1. Direct media link
    if (platform === 'direct') {
        const directRes = await extractDirectMedia(url, baseUrl);
        if (directRes) return directRes;
    }

    // 2. TikTok (videos + photo carousels + stories + watermark-free)
    if (platform === 'tiktok') {
        const tkRes = await extractTikTok(url, baseUrl);
        if (tkRes && tkRes.success) return tkRes;
        if (tkRes && tkRes._partialMeta) partialMeta = tkRes._partialMeta;
    }

    // 3. Twitter / X (vxtwitter + fxtwitter)
    if (platform === 'twitter') {
        const twRes = await extractTwitter(url, baseUrl);
        if (twRes && twRes.success) return twRes;
    }

    // 4. Reddit (videos + galleries + photos)
    if (platform === 'reddit') {
        const rdRes = await extractReddit(url, baseUrl);
        if (rdRes && rdRes.success) return rdRes;
    }

    // 5. YouTube: yt-dlp (if cookies configured) -> Fast CDN Converter + Metadata (cnvmp3 + oEmbed + clipto) -> Invidious -> Piped
    if (platform === 'youtube') {
        const ytId = extractYouTubeId(url);
        if (getYtDlpCookieArgs().length > 0) {
            const ytDlpInfo = await runYtDlpJson(url, 18000);
            const ytRes = buildResultFromYtDlp(ytDlpInfo, url, 'youtube', baseUrl);
            if (ytRes && ytRes.success) return ytRes;
        }
        if (ytId) {
            const ytFastRes = await extractYouTubeFast(url, ytId, baseUrl);
            if (ytFastRes && ytFastRes.success) return ytFastRes;
            const invRes = await extractYouTubeInvidious(ytId, baseUrl);
            if (invRes && invRes.success) return invRes;
            const pipedRes = await extractYouTubePiped(ytId, baseUrl);
            if (pipedRes && pipedRes.success) return pipedRes;
        }
        const ytDlpFallback = await runYtDlpJson(url, 15000);
        const ytDlpRes = buildResultFromYtDlp(ytDlpFallback, url, 'youtube', baseUrl);
        if (ytDlpRes && ytDlpRes.success) return ytDlpRes;
    }

    // 6. Universal yt-dlp for ALL OTHER 1000+ platforms (Instagram, Facebook, Threads, Vimeo, Pinterest, Snapchat, Twitch, Dailymotion, SoundCloud, Bilibili, VK, Tumblr, etc.)
    if (platform !== 'youtube') {
        const ytdlpInfo = await runYtDlpJson(url, 22000);
        const ytdlpRes = buildResultFromYtDlp(ytdlpInfo, url, platform, baseUrl);
        if (ytdlpRes && ytdlpRes.success) return ytdlpRes;
    }

    // 7. Specialized keyless platform APIs (Instagram embed, Vimeo config, Dailymotion metadata)
    const directApiRes = await extractPlatformDirectApi(url, platform, baseUrl);
    if (directApiRes && directApiRes.success) return directApiRes;

    // 8. Clipto universal multi-platform extractor (TikTok, Facebook, Instagram, Threads, X, Pinterest, Vimeo, Dailymotion, Reddit)
    if (platform !== 'youtube') {
        const cliptoRes = await extractClipto(url, platform, baseUrl);
        if (cliptoRes && cliptoRes.success) return cliptoRes;
    }

    // 9. Cobalt public API fallback
    const cobaltRes = await extractCobalt(url, platform, baseUrl, partialMeta);
    if (cobaltRes && cobaltRes.success) return cobaltRes;

    // 10. Universal HTML/OpenGraph/Media scraper fallback (Photos, Stories, Reels, Pinterest pins, arbitrary websites)
    const htmlRes = await extractUniversalHtml(url, platform, baseUrl);
    if (htmlRes && htmlRes.success) return htmlRes;

    return {
        success: false,
        platform,
        message: `Could not extract downloadable media from this ${platform === 'web' ? 'website' : platform} link. Please make sure the post/story is public and try again.`,
        formats: []
    };
}

module.exports = {
    CHROME_UA,
    getYtDlpPath,
    getYtDlpCookieArgs,
    detectPlatform,
    extractYouTubeId,
    extractMedia,
    resolveYouTubeDownloadUrl,
    proxyStreamUrl,
    proxyMergedUrl,
    proxyAudioExtractUrl,
    proxyYouTubeUrl
};
