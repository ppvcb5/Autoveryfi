const net = require('net');
const tls = require('tls');
const dns = require('dns');
const axios = require('axios');

const geoCache = new Map();
const TEST_HOST = 'api.ipify.org';
const FALLBACK_HOST = 'ipinfo.io';
const TEST_PORT = 443;
let cachedTestIp = null;
let cachedTestIpAt = 0;

async function resolveTestHostIp() {
    if (cachedTestIp && Date.now() - cachedTestIpAt < 10 * 60 * 1000) {
        return cachedTestIp;
    }
    return new Promise((resolve) => {
        dns.lookup(TEST_HOST, { family: 4 }, (err, address) => {
            if (!err && address) {
                cachedTestIp = address;
                cachedTestIpAt = Date.now();
                resolve(address);
            } else {
                resolve('104.26.13.205');
            }
        });
    });
}

function isValidPort(p) {
    const num = Number(p);
    return /^\d+$/.test(String(p || '').trim()) && num >= 1 && num <= 65535;
}

function parseHostPort(str) {
    if (!str) return null;
    const s = str.trim();
    if (s.startsWith('[')) {
        const m = s.match(/^\[([^\]]+)\]:(\d+)$/);
        return (m && isValidPort(m[2])) ? { host: m[1], port: m[2] } : null;
    }
    const parts = s.split(':');
    if (parts.length === 2 && isValidPort(parts[1]) && parts[0].trim()) {
        return { host: parts[0].trim(), port: parts[1].trim() };
    }
    return null;
}

/**
 * Parses ALL common proxy string formats:
 * - protocol://user:pass@host:port
 * - protocol://host:port
 * - user:pass@host:port
 * - host:port@user:pass
 * - host:port:user:pass
 * - user:pass:host:port
 * - host:port|user|pass
 * - host,port(,user,pass)
 * - host port (user pass)
 * - [ipv6]:port(:user:pass)
 * - host:port
 */
function parseProxyLine(rawInput) {
    if (!rawInput || typeof rawInput !== 'string') return null;
    let line = rawInput.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return null;

    let protocolHint = null;
    const protoMatch = line.match(/^(https?|socks4a?|socks5h?):\/\//i);
    if (protoMatch) {
        protocolHint = protoMatch[1].toLowerCase();
        if (protocolHint === 'socks4a') protocolHint = 'socks4';
        if (protocolHint === 'socks5h') protocolHint = 'socks5';
        line = line.slice(protoMatch[0].length);
    }

    // Strip any trailing URL path/query
    if (line.includes('/') && !line.includes('@')) {
        line = line.split('/')[0].trim();
    } else if (line.includes('/')) {
        const atPos = line.lastIndexOf('@');
        const slashPos = line.indexOf('/', atPos);
        if (slashPos > -1) line = line.slice(0, slashPos).trim();
    }

    let host = '';
    let portStr = '';
    let user = null;
    let pass = null;

    // 1) Pipe delimited: host:port|user|pass or host|port|user|pass
    if (line.includes('|')) {
        const segs = line.split('|').map(s => s.trim()).filter(Boolean);
        if (segs.length >= 1) {
            const hp = parseHostPort(segs[0]);
            if (hp) {
                host = hp.host;
                portStr = hp.port;
                user = segs[1] || null;
                pass = segs[2] || null;
            } else if (segs.length >= 2 && isValidPort(segs[1])) {
                host = segs[0];
                portStr = segs[1];
                user = segs[2] || null;
                pass = segs[3] || null;
            }
        }
    }
    // 2) @ delimited: user:pass@host:port OR host:port@user:pass
    else if (line.includes('@')) {
        const atIdx = line.lastIndexOf('@');
        const left = line.slice(0, atIdx).trim();
        const right = line.slice(atIdx + 1).trim();

        const leftAsHp = parseHostPort(left);
        const rightAsHp = parseHostPort(right);

        if (rightAsHp) {
            host = rightAsHp.host;
            portStr = rightAsHp.port;
            const colonIdx = left.indexOf(':');
            if (colonIdx > -1) {
                user = left.slice(0, colonIdx);
                pass = left.slice(colonIdx + 1);
            } else {
                user = left || null;
            }
        } else if (leftAsHp) {
            host = leftAsHp.host;
            portStr = leftAsHp.port;
            const colonIdx = right.indexOf(':');
            if (colonIdx > -1) {
                user = right.slice(0, colonIdx);
                pass = right.slice(colonIdx + 1);
            } else {
                user = right || null;
            }
        }
    }
    // 3) IPv6 bracket format: [::1]:port or [::1]:port:user:pass
    else if (line.startsWith('[')) {
        const m = line.match(/^\[([^\]]+)\]:(\d+)(?::([^:]*):(.*))?$/);
        if (m) {
            host = m[1];
            portStr = m[2];
            user = m[3] || null;
            pass = m[4] || null;
        }
    }
    // 4) Comma-separated: host,port,user,pass
    else if (line.includes(',') && !line.includes(':')) {
        const segs = line.split(',').map(s => s.trim());
        if (segs.length >= 2 && isValidPort(segs[1])) {
            host = segs[0];
            portStr = segs[1];
            user = segs[2] || null;
            pass = segs[3] || null;
        }
    }
    // 5) Whitespace / Tab separated: host port [user pass] OR host:port user[:pass]
    else if (/[\s\t]+/.test(line)) {
        const segs = line.split(/[\s\t]+/).map(s => s.trim()).filter(Boolean);
        const firstHp = parseHostPort(segs[0]);
        if (firstHp) {
            host = firstHp.host;
            portStr = firstHp.port;
            if (segs[1]) {
                if (segs[1].includes(':') && !segs[2]) {
                    const c = segs[1].indexOf(':');
                    user = segs[1].slice(0, c);
                    pass = segs[1].slice(c + 1);
                } else {
                    user = segs[1];
                    pass = segs[2] || null;
                }
            }
        } else if (segs.length >= 2 && isValidPort(segs[1])) {
            host = segs[0];
            portStr = segs[1];
            user = segs[2] || null;
            pass = segs[3] || null;
        }
    }
    // 6) Colon-separated: host:port, host:port:user:pass, OR user:pass:host:port
    else {
        const parts = line.split(':');
        if (parts.length === 2) {
            host = parts[0].trim();
            portStr = parts[1].trim();
        } else if (parts.length === 3) {
            if (isValidPort(parts[1])) {
                host = parts[0].trim();
                portStr = parts[1].trim();
                user = parts[2];
            } else if (isValidPort(parts[2])) {
                // user:host:port
                user = parts[0];
                host = parts[1].trim();
                portStr = parts[2].trim();
            }
        } else if (parts.length >= 4) {
            if (isValidPort(parts[1])) {
                // host:port:user:pass
                host = parts[0].trim();
                portStr = parts[1].trim();
                user = parts[2];
                pass = parts.slice(3).join(':');
            } else if (parts.length === 4 && isValidPort(parts[3])) {
                // user:pass:host:port
                user = parts[0];
                pass = parts[1];
                host = parts[2].trim();
                portStr = parts[3].trim();
            }
        }
    }

    const port = parseInt(portStr, 10);
    if (!host || isNaN(port) || port < 1 || port > 65535) return null;

    return {
        protocolHint,
        host,
        port,
        user: user !== null && user !== undefined && user !== '' ? String(user) : null,
        pass: pass !== null && pass !== undefined && pass !== '' ? String(pass) : null,
        raw: rawInput.trim(),
        normalized: user !== null && pass !== null ? `${host}:${port}:${user}:${pass}` : (user ? `${host}:${port}:${user}` : `${host}:${port}`)
    };
}

function extractExitIpFromHttp(rawText) {
    if (!rawText) return null;
    const jsonMatch = rawText.match(/\{[\s\S]*?"ip"\s*:\s*"([0-9a-fA-F.:]+)"[\s\S]*?\}/);
    if (jsonMatch) return jsonMatch[1];

    // Check plain-text IP response after HTTP headers
    const sep = rawText.indexOf('\r\n\r\n');
    if (sep !== -1) {
        const statusLine = rawText.slice(0, rawText.indexOf('\r\n'));
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) return null;
        const body = rawText.slice(sep + 4).trim();
        const plainMatch = body.match(/^(\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]{4,39})$/);
        if (plainMatch) return plainMatch[1];
    }
    return null;
}

function fetchHttpsOverSocket(socket, timeoutMs, targetHost = TEST_HOST) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (val) => {
            if (!done) {
                done = true;
                try { socket.destroy(); } catch {}
                resolve(val);
            }
        };

        const timer = setTimeout(() => finish({ ok: false, error: 'TLS timeout' }), timeoutMs);

        const tlsSock = tls.connect({
            socket,
            servername: targetHost,
            rejectUnauthorized: process.env.PROXY_ALLOW_SELF_SIGNED !== 'true'
        }, () => {
            const path = targetHost === FALLBACK_HOST ? '/json' : '/?format=json';
            tlsSock.write(
                `GET ${path} HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: curl/8.5.0\r\nAccept: application/json\r\nConnection: close\r\n\r\n`
            );
        });

        let raw = '';
        tlsSock.on('data', (chunk) => {
            raw += chunk.toString('utf8');
            const ip = extractExitIpFromHttp(raw);
            if (ip) {
                clearTimeout(timer);
                try { tlsSock.destroy(); } catch {}
                finish({ ok: true, exitIp: ip });
            }
        });

        tlsSock.on('end', () => {
            clearTimeout(timer);
            const ip = extractExitIpFromHttp(raw);
            if (ip) finish({ ok: true, exitIp: ip });
            else finish({ ok: false, error: 'Invalid response' });
        });

        tlsSock.on('error', (e) => {
            clearTimeout(timer);
            finish({ ok: false, error: e.message });
        });
    });
}

// HTTP CONNECT (HTTPS tunneling verification)
function testHttpsConnect(parsed, timeoutMs, targetHost = TEST_HOST) {
    return new Promise((resolve) => {
        const start = Date.now();
        let done = false;
        let sock = null;
        const finish = (res) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                if (!res.alive && sock) {
                    try { sock.destroy(); } catch {}
                }
                resolve(res);
            }
        };

        const timer = setTimeout(() => finish({ alive: false }), timeoutMs);
        sock = net.createConnection({ host: parsed.host, port: parsed.port });

        sock.on('connect', () => {
            let req = `CONNECT ${targetHost}:${TEST_PORT} HTTP/1.1\r\nHost: ${targetHost}:${TEST_PORT}\r\nUser-Agent: ProxyChecker/3.0\r\nProxy-Connection: keep-alive\r\n`;
            if (parsed.user !== null) {
                const auth = Buffer.from(`${parsed.user}:${parsed.pass || ''}`).toString('base64');
                req += `Proxy-Authorization: Basic ${auth}\r\n`;
            }
            req += `\r\n`;
            sock.write(req);
        });

        let headerBuf = '';
        const onData = async (chunk) => {
            headerBuf += chunk.toString('utf8');
            if (!headerBuf.includes('\r\n\r\n')) return;
            sock.removeListener('data', onData);

            const statusLine = headerBuf.split('\r\n')[0] || '';
            if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
                return finish({ alive: false });
            }

            const rem = timeoutMs - (Date.now() - start);
            const tlsRes = await fetchHttpsOverSocket(sock, Math.max(1800, rem), targetHost);
            if (tlsRes.ok) {
                finish({
                    alive: true,
                    protocol: 'HTTPS',
                    latency: Date.now() - start,
                    exitIp: tlsRes.exitIp
                });
            } else {
                finish({ alive: false });
            }
        };

        sock.on('data', onData);
        sock.on('error', () => finish({ alive: false }));
        sock.on('close', () => finish({ alive: false }));
    });
}

// Plain HTTP forward proxy verification (GET http://api.ipify.org/?format=json)
function testHttpForward(parsed, timeoutMs, targetHost = TEST_HOST) {
    return new Promise((resolve) => {
        const start = Date.now();
        let done = false;
        let sock = null;
        const finish = (res) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                if (sock) try { sock.destroy(); } catch {}
                resolve(res);
            }
        };

        const timer = setTimeout(() => finish({ alive: false }), timeoutMs);
        sock = net.createConnection({ host: parsed.host, port: parsed.port });

        sock.on('connect', () => {
            const path = targetHost === FALLBACK_HOST ? '/json' : '/?format=json';
            let req = `GET http://${targetHost}${path} HTTP/1.1\r\nHost: ${targetHost}\r\nUser-Agent: curl/8.5.0\r\nAccept: application/json\r\nConnection: close\r\n`;
            if (parsed.user !== null) {
                const auth = Buffer.from(`${parsed.user}:${parsed.pass || ''}`).toString('base64');
                req += `Proxy-Authorization: Basic ${auth}\r\n`;
            }
            req += `\r\n`;
            sock.write(req);
        });

        let raw = '';
        sock.on('data', (chunk) => {
            raw += chunk.toString('utf8');
            const statusLine = raw.split('\r\n')[0] || '';
            if (/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
                const ip = extractExitIpFromHttp(raw);
                if (ip) {
                    finish({
                        alive: true,
                        protocol: 'HTTP',
                        latency: Date.now() - start,
                        exitIp: ip,
                        anonymity: /\b(via|x-forwarded-for|forwarded|proxy-connection)\b/i.test(raw) ? 'Transparent' : 'Anonymous'
                    });
                }
            }
        });

        sock.on('end', () => {
            const statusLine = raw.split('\r\n')[0] || '';
            const ip = /^HTTP\/1\.[01]\s+200\b/i.test(statusLine) ? extractExitIpFromHttp(raw) : null;
            if (ip) {
                finish({
                    alive: true,
                    protocol: 'HTTP',
                    latency: Date.now() - start,
                    exitIp: ip,
                    anonymity: /\b(via|x-forwarded-for|forwarded|proxy-connection)\b/i.test(raw) ? 'Transparent' : 'Anonymous'
                });
            } else {
                finish({ alive: false });
            }
        });

        sock.on('error', () => finish({ alive: false }));
        sock.on('close', () => finish({ alive: false }));
    });
}

// Full SOCKS5 RFC 1928 + RFC 1929 + TLS verification
function testSocks5(parsed, timeoutMs, targetHost = TEST_HOST) {
    return new Promise((resolve) => {
        const start = Date.now();
        let done = false;
        let sock = null;
        const finish = (res) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                if (!res.alive && sock) try { sock.destroy(); } catch {}
                resolve(res);
            }
        };

        const timer = setTimeout(() => finish({ alive: false }), timeoutMs);
        sock = net.createConnection({ host: parsed.host, port: parsed.port });
        let stage = 'greeting';
        let buf = Buffer.alloc(0);

        sock.on('connect', () => {
            if (parsed.user !== null) {
                sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
            } else {
                sock.write(Buffer.from([0x05, 0x01, 0x00]));
            }
        });

        const sendConnect = () => {
            stage = 'connect';
            const hostBuf = Buffer.from(targetHost, 'ascii');
            const req = Buffer.alloc(4 + 1 + hostBuf.length + 2);
            req[0] = 0x05;
            req[1] = 0x01; // CONNECT
            req[2] = 0x00;
            req[3] = 0x03; // DOMAINNAME
            req[4] = hostBuf.length;
            hostBuf.copy(req, 5);
            req.writeUInt16BE(TEST_PORT, 5 + hostBuf.length);
            sock.write(req);
        };

        const onData = async (chunk) => {
            buf = Buffer.concat([buf, chunk]);

            if (stage === 'greeting' && buf.length >= 2) {
                const ver = buf[0];
                const method = buf[1];
                buf = buf.slice(2);
                if (ver !== 0x05 || method === 0xFF) return finish({ alive: false });

                if (method === 0x02) {
                    if (parsed.user === null) return finish({ alive: false });
                    stage = 'auth';
                    const uBuf = Buffer.from(parsed.user.slice(0, 255), 'utf8');
                    const pBuf = Buffer.from((parsed.pass || '').slice(0, 255), 'utf8');
                    const authPkt = Buffer.alloc(3 + uBuf.length + pBuf.length);
                    authPkt[0] = 0x01;
                    authPkt[1] = uBuf.length;
                    uBuf.copy(authPkt, 2);
                    authPkt[2 + uBuf.length] = pBuf.length;
                    pBuf.copy(authPkt, 3 + uBuf.length);
                    sock.write(authPkt);
                } else if (method === 0x00) {
                    sendConnect();
                } else {
                    return finish({ alive: false });
                }
            }

            if (stage === 'auth' && buf.length >= 2) {
                const authStatus = buf[1];
                buf = buf.slice(2);
                if (authStatus !== 0x00) return finish({ alive: false });
                sendConnect();
            }

            if (stage === 'connect' && buf.length >= 4) {
                const atyp = buf[3];
                let needed = 4;
                if (atyp === 0x01) needed = 10;
                else if (atyp === 0x04) needed = 22;
                else if (atyp === 0x03 && buf.length >= 5) needed = 5 + buf[4] + 2;
                else if (atyp !== 0x03) return finish({ alive: false });

                if (buf.length < needed) return;
                const rep = buf[1];
                if (rep !== 0x00) return finish({ alive: false });

                sock.removeListener('data', onData);
                const rem = timeoutMs - (Date.now() - start);
                const tlsRes = await fetchHttpsOverSocket(sock, Math.max(1800, rem), targetHost);
                if (tlsRes.ok) {
                    finish({
                        alive: true,
                        protocol: 'SOCKS5',
                        latency: Date.now() - start,
                        exitIp: tlsRes.exitIp,
                        anonymity: 'Elite'
                    });
                } else {
                    finish({ alive: false });
                }
            }
        };

        sock.on('data', onData);
        sock.on('error', () => finish({ alive: false }));
        sock.on('close', () => finish({ alive: false }));
    });
}

// SOCKS4 and SOCKS4a + TLS verification
async function testSocks4Variant(parsed, timeoutMs, use4a = false) {
    const targetIp = use4a ? '0.0.0.1' : await resolveTestHostIp();
    return new Promise((resolve) => {
        const start = Date.now();
        let done = false;
        let sock = null;
        const finish = (res) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                if (!res.alive && sock) try { sock.destroy(); } catch {}
                resolve(res);
            }
        };

        const timer = setTimeout(() => finish({ alive: false }), timeoutMs);
        sock = net.createConnection({ host: parsed.host, port: parsed.port });

        sock.on('connect', () => {
            const userBuf = parsed.user ? Buffer.from(parsed.user, 'ascii') : Buffer.alloc(0);
            const domainBuf = use4a ? Buffer.from(TEST_HOST, 'ascii') : Buffer.alloc(0);
            const ipParts = targetIp.split('.').map(n => parseInt(n, 10) & 0xff);
            const extraDomainLen = use4a ? domainBuf.length + 1 : 0;
            const buf = Buffer.alloc(9 + userBuf.length + extraDomainLen);
            buf[0] = 0x04;
            buf[1] = 0x01; // CONNECT
            buf.writeUInt16BE(TEST_PORT, 2);
            buf[4] = ipParts[0]; buf[5] = ipParts[1]; buf[6] = ipParts[2]; buf[7] = ipParts[3];
            if (userBuf.length) userBuf.copy(buf, 8);
            buf[8 + userBuf.length] = 0x00;
            if (use4a) {
                domainBuf.copy(buf, 9 + userBuf.length);
                buf[9 + userBuf.length + domainBuf.length] = 0x00;
            }
            sock.write(buf);
        });

        let respBuf = Buffer.alloc(0);
        const onData = async (chunk) => {
            respBuf = Buffer.concat([respBuf, chunk]);
            if (respBuf.length < 8) return;
            sock.removeListener('data', onData);

            if (respBuf[0] !== 0x00 || respBuf[1] !== 0x5A) {
                return finish({ alive: false });
            }

            const rem = timeoutMs - (Date.now() - start);
            const tlsRes = await fetchHttpsOverSocket(sock, Math.max(1800, rem), TEST_HOST);
            if (tlsRes.ok) {
                finish({
                    alive: true,
                    protocol: 'SOCKS4',
                    latency: Date.now() - start,
                    exitIp: tlsRes.exitIp,
                    anonymity: 'Elite'
                });
            } else {
                finish({ alive: false });
            }
        };

        sock.on('data', onData);
        sock.on('error', () => finish({ alive: false }));
        sock.on('close', () => finish({ alive: false }));
    });
}

async function testSocks4(parsed, timeoutMs) {
    const [r4, r4a] = await Promise.all([
        testSocks4Variant(parsed, timeoutMs, false),
        testSocks4Variant(parsed, timeoutMs, true)
    ]);
    if (r4.alive) return r4;
    if (r4a.alive) return r4a;
    return { alive: false };
}

async function lookupGeoIp(ip) {
    if (!ip || (!/^[\d.]+$/.test(ip) && !ip.includes(':'))) return null;
    if (geoCache.has(ip)) return geoCache.get(ip);

    try {
        const res = await axios.get(`http://ip-api.com/json/${ip}?fields=status,country,countryCode,isp`, { timeout: 1800 });
        if (res.data && res.data.status === 'success') {
            const info = {
                country: res.data.country || 'Unknown',
                countryCode: res.data.countryCode || '',
                isp: res.data.isp || ''
            };
            if (geoCache.size > 2000) {
                const firstKey = geoCache.keys().next().value;
                geoCache.delete(firstKey);
            }
            geoCache.set(ip, info);
            return info;
        }
    } catch { /* fallback below */ }

    try {
        const res2 = await axios.get(`https://ipwho.is/${ip}`, { timeout: 1800 });
        if (res2.data && res2.data.success) {
            const info = {
                country: res2.data.country || 'Unknown',
                countryCode: res2.data.country_code || '',
                isp: (res2.data.connection && res2.data.connection.isp) || ''
            };
            if (geoCache.size > 2000) {
                const firstKey = geoCache.keys().next().value;
                geoCache.delete(firstKey);
            }
            geoCache.set(ip, info);
            return info;
        }
    } catch { /* ignore GeoIP timeouts */ }
    return null;
}

async function checkProxy(rawProxy, requestedType = 'all', timeoutSec = 8) {
    const parsed = parseProxyLine(rawProxy);
    if (!parsed) {
        return { success: false, alive: false, message: 'Invalid proxy format' };
    }

    const timeoutMs = Math.min(Math.max(parseInt(timeoutSec, 10) || 8, 2), 30) * 1000;
    const type = String(requestedType || 'all').toLowerCase();
    const effectiveType = (type === 'all' && parsed.protocolHint) ? parsed.protocolHint : type;

    const runProtocolChecks = async (targetHost) => {
        let checks = [];
        if (effectiveType === 'https') {
            checks = [testHttpsConnect(parsed, timeoutMs, targetHost)];
        } else if (effectiveType === 'http') {
            checks = [testHttpsConnect(parsed, timeoutMs, targetHost), testHttpForward(parsed, timeoutMs, targetHost)];
        } else if (effectiveType === 'socks5') {
            checks = [testSocks5(parsed, timeoutMs, targetHost)];
        } else if (effectiveType === 'socks4') {
            checks = [testSocks4(parsed, timeoutMs)];
        } else {
            // 'all' — probe HTTPS/HTTP, SOCKS5, and SOCKS4/4a concurrently
            checks = [
                testHttpsConnect(parsed, timeoutMs, targetHost),
                testHttpForward(parsed, timeoutMs, targetHost),
                testSocks5(parsed, timeoutMs, targetHost),
                testSocks4(parsed, timeoutMs)
            ];
        }
        const settled = await Promise.allSettled(checks);
        return settled
            .filter(s => s.status === 'fulfilled' && s.value && s.value.alive)
            .map(s => s.value)
            .sort((a, b) => a.latency - b.latency);
    };

    let liveMatches = await runProtocolChecks(TEST_HOST);
    // Fallback endpoint check only if primary target didn't respond (helps if a proxy blocks api.ipify.org)
    if (liveMatches.length === 0 && effectiveType !== 'socks4') {
        liveMatches = await runProtocolChecks(FALLBACK_HOST);
    }

    if (liveMatches.length === 0) {
        return {
            success: true,
            alive: false,
            proxy: parsed.normalized,
            raw: parsed.raw
        };
    }

    const protocols = [...new Set(liveMatches.map(m => m.protocol))];
    // Prefer SOCKS5 > HTTPS > SOCKS4 > HTTP as primary display protocol when multiple match
    const priorityOrder = ['SOCKS5', 'HTTPS', 'SOCKS4', 'HTTP'];
    const primary = liveMatches.find(m => m.protocol === priorityOrder.find(p => protocols.includes(p))) || liveMatches[0];

    const exitIp = primary.exitIp || liveMatches.find(m => m.exitIp)?.exitIp || '';
    const geo = exitIp ? await lookupGeoIp(exitIp) : null;

    let anonymity = primary.anonymity || 'Elite';
    if (protocols.includes('HTTPS') && !liveMatches.some(m => m.anonymity === 'Transparent')) {
        anonymity = 'Elite';
    }

    return {
        success: true,
        alive: true,
        proxy: parsed.normalized,
        raw: parsed.raw,
        host: parsed.host,
        port: parsed.port,
        hasAuth: Boolean(parsed.user),
        protocol: primary.protocol,
        protocols,
        latency: primary.latency,
        exitIp,
        country: geo?.country || 'Unknown',
        countryCode: geo?.countryCode || '',
        isp: geo?.isp || '',
        anonymity
    };
}

module.exports = {
    parseProxyLine,
    checkProxy
};
