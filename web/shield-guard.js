(function () {
    'use strict';

    var activePolicy = {
        domainLock: true,
        antiDevTools: true,
        devtoolsTrap: false,
        antiScreenshot: true,
        privacyWatermark: true,
        allowedHosts: []
    };
    var lockRendered = false;
    var shieldUserContext = { id: '', username: '' };
    var curtainTimer = null;
    var hardHoldUntil = 0;
    var suppressBlurUntil = 0;
    var watermarkObserver = null;
    var isAdminRoute = String((window.location && window.location.pathname) || '').indexOf('/admin') !== -1;

    function isAuthorizedEnvironment(allowedHosts) {
        try {
            if (window.location.protocol === 'file:') return false;
            var host = String(window.location.hostname || '').toLowerCase();
            if (!host) return false;
            if (host === 'localhost' || host === '127.0.0.1') return true;
            if (host.endsWith('.run.app') || host.endsWith('.usercontent.goog') || host.endsWith('.googleusercontent.com')) return true;
            if (host === 'telegram.org' || host.endsWith('.telegram.org') || host === 't.me' || host.endsWith('.t.me')) return true;
            if (Array.isArray(allowedHosts)) {
                for (var i = 0; i < allowedHosts.length; i++) {
                    var h = String(allowedHosts[i] || '').toLowerCase().trim();
                    if (h && (host === h || host.endsWith('.' + h))) return true;
                }
            }
            return false;
        } catch (e) {
            return true;
        }
    }

    function isThirdPartyOrAdActive() {
        if (Date.now() < suppressBlurUntil) return true;
        if (window.__avAdActive) return true;
        if (window.hasActiveAdModal) return true;
        var adOverlay = document.getElementById('ad-watching-overlay');
        if (adOverlay && adOverlay.style.display && adOverlay.style.display !== 'none') return true;
        try {
            var adEl = document.querySelector('.monetag-inapp-container, #monetag-inapp-box, [id*="monetag"], [class*="monetag"], iframe[src*="libtl"], iframe[src*="highperformanceformat"], iframe[src*="pagead"], iframe[src*="adsgram"], [id*="google_ads"]');
            if (adEl) return true;
        } catch (_) {}
        return false;
    }

    function renderShieldBlockScreen(reasonText) {
        if (lockRendered) return;
        lockRendered = true;
        try {
            var overlay = document.createElement('div');
            overlay.id = '__av_shield_lock';
            overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#07080d;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center;font-family:system-ui,-apple-system,sans-serif;';

            var badge = document.createElement('div');
            badge.style.cssText = 'width:68px;height:68px;border-radius:18px;background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.35);display:flex;align-items:center;justify-content:center;font-size:28px;color:#f87171;margin-bottom:16px;';
            badge.textContent = '\uD83D\uDEE1';

            var title = document.createElement('h2');
            title.style.cssText = 'margin:0 0 8px;font-size:20px;font-weight:800;letter-spacing:0.2px;';
            title.textContent = 'Protected Application';

            var desc = document.createElement('p');
            desc.style.cssText = 'margin:0;max-width:360px;font-size:13px;line-height:1.5;color:#94a3b8;';
            desc.textContent = reasonText || 'Unauthorized cloning or inspection is blocked by Security Shield.';

            overlay.appendChild(badge);
            overlay.appendChild(title);
            overlay.appendChild(desc);

            if (document.body) {
                document.body.innerHTML = '';
                document.body.appendChild(overlay);
            } else {
                document.documentElement.appendChild(overlay);
            }
        } catch (e) {}
    }

    function injectAntiCaptureStyles() {
        try {
            var existing = document.getElementById('__av_shield_css');
            if (!existing) {
                existing = document.createElement('style');
                existing.id = '__av_shield_css';
                (document.head || document.documentElement).appendChild(existing);
            }
            if (isAdminRoute || !activePolicy.antiScreenshot) {
                existing.textContent = '';
                if (document.documentElement) document.documentElement.classList.remove('av-screen-locked');
                if (document.body) document.body.classList.remove('av-capture-shield');
                return;
            }
            existing.textContent = [
                'body.av-capture-shield, body.av-capture-shield * { -webkit-touch-callout: none !important; }',
                'body.av-capture-shield { -webkit-user-select: none !important; user-select: none !important; }',
                'body.av-capture-shield input, body.av-capture-shield textarea, body.av-capture-shield select, body.av-capture-shield [contenteditable="true"], body.av-capture-shield .allow-select { -webkit-user-select: text !important; user-select: text !important; -webkit-touch-callout: default !important; }',
                'body.av-capture-shield img { -webkit-user-drag: none; user-drag: none; }',
                'html.av-screen-locked, html.av-screen-locked body { background: #04060b !important; }',
                'html.av-screen-locked body > *:not(#__av_privacy_curtain):not(#__av_shield_lock) { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; }',
                '@media print { html, body, * { display: none !important; visibility: hidden !important; opacity: 0 !important; } }'
            ].join('\n');
            if (document.body) {
                document.body.classList.add('av-capture-shield');
            }
        } catch (e) {}
    }

    function getOrCreatePrivacyCurtain() {
        var el = document.getElementById('__av_privacy_curtain');
        if (el) return el;
        try {
            el = document.createElement('div');
            el.id = '__av_privacy_curtain';
            el.style.cssText = 'position:fixed;inset:0;z-index:2147483645;display:none;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center;background:#04060b;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;user-select:none;-webkit-user-select:none;cursor:pointer;';

            var icon = document.createElement('div');
            icon.style.cssText = 'width:64px;height:64px;border-radius:18px;background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.35);display:flex;align-items:center;justify-content:center;font-size:26px;margin-bottom:14px;';
            icon.textContent = '\uD83D\uDEE1\uFE0F';

            var heading = document.createElement('div');
            heading.id = '__av_curtain_title';
            heading.style.cssText = 'font-size:17px;font-weight:800;letter-spacing:0.2px;margin-bottom:6px;color:#fbbf24;';
            heading.textContent = 'Screen Privacy Protected';

            var msg = document.createElement('div');
            msg.id = '__av_curtain_desc';
            msg.style.cssText = 'font-size:12px;line-height:1.5;color:#94a3b8;max-width:300px;margin-bottom:16px;';
            msg.textContent = 'Screenshots, screen recording, and background previews are blocked by Security Shield.';

            var resumeBtn = document.createElement('button');
            resumeBtn.id = '__av_curtain_resume_btn';
            resumeBtn.style.cssText = 'background:linear-gradient(135deg,#f59e0b,#d97706);color:#000;border:none;padding:10px 22px;border-radius:12px;font-weight:800;font-size:13px;cursor:pointer;box-shadow:0 4px 14px rgba(245,158,11,0.35);';
            resumeBtn.textContent = 'Continue to App / প্রবেশ করুন';
            resumeBtn.onclick = function (e) {
                e.stopPropagation();
                hidePrivacyCurtain(true);
            };

            el.appendChild(icon);
            el.appendChild(heading);
            el.appendChild(msg);
            el.appendChild(resumeBtn);

            el.onclick = function () {
                if (!document.hidden) {
                    hidePrivacyCurtain(true);
                }
            };

            (document.body || document.documentElement).appendChild(el);
        } catch (e) {}
        return el;
    }

    function showPrivacyCurtain(durationMs, customMessage, isHardLock) {
        if (isAdminRoute || !activePolicy.antiScreenshot || lockRendered) return;
        if (!isHardLock && isThirdPartyOrAdActive()) return;

        try {
            if (document.documentElement) {
                document.documentElement.classList.add('av-screen-locked');
            }
        } catch (e) {}
        var el = getOrCreatePrivacyCurtain();
        if (el) {
            var desc = document.getElementById('__av_curtain_desc');
            if (desc && customMessage) {
                desc.textContent = customMessage;
            } else if (desc) {
                desc.textContent = 'Screenshots, screen recording, and background previews are blocked by Security Shield.';
            }
            el.style.display = 'flex';
        }
        if (curtainTimer) {
            clearTimeout(curtainTimer);
            curtainTimer = null;
        }
        if (durationMs && durationMs > 0) {
            var until = Date.now() + durationMs;
            if (isHardLock && until > hardHoldUntil) {
                hardHoldUntil = until;
            }
            curtainTimer = setTimeout(function () {
                curtainTimer = null;
                if (Date.now() >= hardHoldUntil && !document.hidden) {
                    hidePrivacyCurtain(true);
                }
            }, durationMs + 20);
        }
    }

    function hidePrivacyCurtain(force) {
        if (!force && Date.now() < hardHoldUntil) return;
        hardHoldUntil = 0;
        try {
            if (document.documentElement) {
                document.documentElement.classList.remove('av-screen-locked');
            }
        } catch (e) {}
        var el = document.getElementById('__av_privacy_curtain');
        if (el) el.style.display = 'none';
    }

    function clearClipboardForCapture() {
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText('Protected Content').catch(function () {});
            }
        } catch (e) {}
    }

    function resolveUserLabel() {
        try {
            var tgUser = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initDataUnsafe && window.Telegram.WebApp.initDataUnsafe.user;
            var uid = shieldUserContext.id || (tgUser && tgUser.id ? String(tgUser.id) : '');
            var uname = shieldUserContext.username || (tgUser && (tgUser.username || tgUser.first_name) ? String(tgUser.username || tgUser.first_name) : '');
            var botTag = '@AutosVerify_bot';
            if (uid && uname) return botTag + ' \u2022 ID:' + uid + ' \u2022 @' + String(uname).replace(/^@/, '').slice(0, 14) + ' \u2022 PROTECTED';
            if (uid) return botTag + ' \u2022 ID:' + uid + ' \u2022 PROTECTED';
            return botTag + ' \u2022 PROTECTED SESSION \u2022 NO CAPTURE';
        } catch (e) {
            return '@AutosVerify_bot \u2022 PROTECTED SESSION';
        }
    }

    function renderPrivacyWatermark() {
        if (isAdminRoute) return;
        try {
            var existing = document.getElementById('__av_watermark');
            if (!activePolicy.privacyWatermark || lockRendered) {
                if (existing) existing.remove();
                return;
            }
            if (!document.body) return;
            var label = resolveUserLabel().replace(/[<>&"']/g, '');
            var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="380" height="180" viewBox="0 0 380 180">'
                + '<text x="20" y="100" fill="#ffffff" fill-opacity="0.048" font-family="system-ui,sans-serif" font-size="11.5" font-weight="800" letter-spacing="1.2" transform="rotate(-20 190 90)">'
                + label + '</text></svg>';
            var bgUrl = 'url("data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) + '")';

            if (!existing) {
                existing = document.createElement('div');
                existing.id = '__av_watermark';
                document.body.appendChild(existing);
            }
            existing.style.cssText = 'position:fixed;inset:0;z-index:2147483640;pointer-events:none;background-repeat:repeat;background-image:' + bgUrl + ';';
        } catch (e) {}
    }

    function installScreenCaptureBlockers() {
        if (isAdminRoute) return;
        try {
            window.print = function () {
                if (!activePolicy.antiScreenshot) return;
                showPrivacyCurtain(2200, 'Printing and PDF export are blocked by Security Shield.', true);
            };
        } catch (e) {}

        try {
            var md = navigator.mediaDevices;
            if (md) {
                if (typeof md.getDisplayMedia === 'function') {
                    md.getDisplayMedia = function () {
                        if (activePolicy.antiScreenshot) {
                            showPrivacyCurtain(2400, 'Screen recording is blocked by Security Shield.', true);
                            return Promise.reject(new DOMException('Screen capture is disabled by Security Shield.', 'NotAllowedError'));
                        }
                        return Promise.reject(new DOMException('Display media disabled.', 'NotAllowedError'));
                    };
                }
                if (typeof md.getUserMedia === 'function') {
                    var origGetUserMedia = md.getUserMedia.bind(md);
                    md.getUserMedia = function (constraints) {
                        try {
                            var v = constraints && constraints.video;
                            var src = (v && v.mandatory && v.mandatory.chromeMediaSource) || (v && v.mediaSource) || '';
                            if (activePolicy.antiScreenshot && /^(desktop|screen|window|tab)$/i.test(String(src))) {
                                showPrivacyCurtain(2400, 'Screen capture stream is blocked by Security Shield.', true);
                                return Promise.reject(new DOMException('Screen capture is disabled by Security Shield.', 'NotAllowedError'));
                            }
                        } catch (e) {}
                        return origGetUserMedia(constraints);
                    };
                }
            }
            if (typeof navigator.getDisplayMedia === 'function') {
                navigator.getDisplayMedia = function () {
                    showPrivacyCurtain(2400, 'Screen recording is blocked by Security Shield.', true);
                    return Promise.reject(new DOMException('Screen capture is disabled by Security Shield.', 'NotAllowedError'));
                };
            }
        } catch (e) {}
    }

    function isEditableTarget(target) {
        if (!target || typeof target.closest !== 'function') return false;
        return !!target.closest('input, textarea, select, [contenteditable="true"], .allow-select');
    }

    function installInputAndCaptureGuards() {
        // Automatic grace period on file pickers, links, task start buttons, and ad buttons
        document.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || typeof t.closest !== 'function') return;
            var isFile = (t.matches && t.matches('input[type="file"]')) || t.closest('input[type="file"], label:has(input[type="file"])');
            var isLinkOrTask = t.closest('a, [data-task-id], .tcn-btn, #tasksWatchAdCard, button[onclick*="startTask"], button[onclick*="showAdAndEarn"], [onclick*="openLink"], [onclick*="openTelegramLink"]');
            if (isFile || isLinkOrTask) {
                suppressBlurUntil = Date.now() + 60000;
                hidePrivacyCurtain(true);
            }
        }, true);

        // Global hook on window.open so opening third-party tasks/links NEVER triggers the curtain
        try {
            var origOpen = window.open;
            window.open = function () {
                suppressBlurUntil = Date.now() + 60000;
                hidePrivacyCurtain(true);
                return origOpen.apply(this, arguments);
            };
        } catch (_) {}

        // Global hook on Telegram.WebApp openLink & openTelegramLink
        try {
            var bindTgLinkHooks = function () {
                var tg = window.Telegram && window.Telegram.WebApp;
                if (!tg) return;
                if (typeof tg.openLink === 'function' && !tg.openLink.__shieldWrapped) {
                    var origTgLink = tg.openLink;
                    tg.openLink = function () {
                        suppressBlurUntil = Date.now() + 60000;
                        hidePrivacyCurtain(true);
                        return origTgLink.apply(this, arguments);
                    };
                    tg.openLink.__shieldWrapped = true;
                }
                if (typeof tg.openTelegramLink === 'function' && !tg.openTelegramLink.__shieldWrapped) {
                    var origTgTgLink = tg.openTelegramLink;
                    tg.openTelegramLink = function () {
                        suppressBlurUntil = Date.now() + 60000;
                        hidePrivacyCurtain(true);
                        return origTgTgLink.apply(this, arguments);
                    };
                    tg.openTelegramLink.__shieldWrapped = true;
                }
            };
            bindTgLinkHooks();
            setTimeout(bindTgLinkHooks, 1000);
            setTimeout(bindTgLinkHooks, 3000);
        } catch (_) {}

        document.addEventListener('contextmenu', function (e) {
            if (isAdminRoute) return;
            if (!activePolicy.antiDevTools && !activePolicy.antiScreenshot) return;
            if (isEditableTarget(e.target)) return;
            e.preventDefault();
        }, true);

        document.addEventListener('copy', function (e) {
            if (isAdminRoute || !activePolicy.antiScreenshot) return;
            if (window.__avAllowCopy === true || isEditableTarget(e.target)) return;
            e.preventDefault();
        }, true);

        document.addEventListener('cut', function (e) {
            if (isAdminRoute || !activePolicy.antiScreenshot) return;
            if (isEditableTarget(e.target)) return;
            e.preventDefault();
        }, true);

        document.addEventListener('selectstart', function (e) {
            if (isAdminRoute || !activePolicy.antiScreenshot) return;
            if (isEditableTarget(e.target)) return;
            e.preventDefault();
        }, true);

        window.addEventListener('beforeprint', function (e) {
            if (isAdminRoute || !activePolicy.antiScreenshot) return;
            try { e.preventDefault(); } catch (_) {}
            showPrivacyCurtain(2400, 'Printing and PDF export are blocked by Security Shield.', true);
        }, true);

        function handleRestrictedKey(e) {
            var key = String(e.key || '').toUpperCase();
            var code = String(e.code || '').toUpperCase();
            var ctrlOrMeta = e.ctrlKey || e.metaKey;

            if (!isAdminRoute && activePolicy.antiScreenshot) {
                var isHardCaptureKey = key === 'PRINTSCREEN' || code === 'PRINTSCREEN' || e.keyCode === 44 || key === 'SNAPSHOT' || key === 'F13';
                var isPrintShortcut = ctrlOrMeta && key === 'P';
                var isMacShot = e.metaKey && e.shiftKey && (key === '3' || key === '4' || key === '5' || key === 'S');
                var isBrowserShot = (e.ctrlKey || e.metaKey || e.altKey) && e.shiftKey && key === 'S';

                if (isHardCaptureKey || isPrintShortcut || isMacShot || isBrowserShot) {
                    e.preventDefault();
                    e.stopPropagation();
                    clearClipboardForCapture();
                    showPrivacyCurtain(2500, 'Screenshot and print capture are blocked by Security Shield.', true);
                    return false;
                }
            }

            if (activePolicy.antiDevTools && !isAdminRoute) {
                if (key === 'F12') {
                    e.preventDefault();
                    e.stopPropagation();
                    return false;
                }
                if (ctrlOrMeta && e.shiftKey && (key === 'I' || key === 'J' || key === 'C' || key === 'K')) {
                    e.preventDefault();
                    e.stopPropagation();
                    return false;
                }
                if (ctrlOrMeta && !e.shiftKey && (key === 'U' || key === 'S')) {
                    e.preventDefault();
                    e.stopPropagation();
                    return false;
                }
                if (e.metaKey && e.altKey && (key === 'I' || key === 'J' || key === 'C' || key === 'U')) {
                    e.preventDefault();
                    e.stopPropagation();
                    return false;
                }
            }
        }

        document.addEventListener('keydown', handleRestrictedKey, true);
        document.addEventListener('keyup', handleRestrictedKey, true);

        document.addEventListener('dragstart', function (e) {
            if (isAdminRoute) return;
            if (!activePolicy.antiDevTools && !activePolicy.antiScreenshot) return;
            if (isEditableTarget(e.target)) return;
            e.preventDefault();
        }, true);

        // Privacy Curtain ONLY on actual OS tab switch away (when document.hidden is true), NEVER on normal link or ad clicks!
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) {
                if (isThirdPartyOrAdActive()) return;
                showPrivacyCurtain(0, 'Background preview protected by Security Shield.', false);
            } else {
                hidePrivacyCurtain(true);
            }
        });

        window.addEventListener('pageshow', function () {
            hidePrivacyCurtain(true);
        });

        window.addEventListener('focus', function () {
            hidePrivacyCurtain(true);
        });

        ['pointerdown', 'touchstart', 'click'].forEach(function (evtName) {
            window.addEventListener(evtName, function () {
                if (!document.hidden && Date.now() >= hardHoldUntil) {
                    hidePrivacyCurtain(true);
                }
            }, true);
        });

        try {
            var tg = window.Telegram && window.Telegram.WebApp;
            if (tg && typeof tg.onEvent === 'function') {
                tg.onEvent('deactivated', function () {
                    if (isThirdPartyOrAdActive()) return;
                    showPrivacyCurtain(0, 'Background preview protected by Security Shield.', false);
                });
                tg.onEvent('activated', function () {
                    hidePrivacyCurtain(true);
                });
            }
        } catch (e) {}
    }

    function startWatermarkGuardian() {
        if (isAdminRoute || watermarkObserver || !window.MutationObserver) return;
        try {
            var target = document.body || document.documentElement;
            if (!target) return;
            watermarkObserver = new MutationObserver(function () {
                if (!activePolicy.privacyWatermark || lockRendered) return;
                if (!document.getElementById('__av_watermark')) {
                    renderPrivacyWatermark();
                }
            });
            watermarkObserver.observe(target, { childList: true });
        } catch (e) {}
    }

    function startDevToolsTrapWatcher() {
        setInterval(function () {
            if (isAdminRoute || !activePolicy.devtoolsTrap) return;
            if (window.self !== window.top) return;
            var wDiff = Math.abs((window.outerWidth || 0) - (window.innerWidth || 0));
            var hDiff = Math.abs((window.outerHeight || 0) - (window.innerHeight || 0));
            if (wDiff > 220 || hDiff > 220) {
                renderShieldBlockScreen('Developer tools inspection is restricted on this protected page.');
            }
        }, 1800);
    }

    function applyClientPolicy(policy) {
        if (!policy || typeof policy !== 'object') return;
        activePolicy = {
            domainLock: policy.domainLock !== false,
            antiDevTools: policy.antiDevTools !== false,
            devtoolsTrap: policy.devtoolsTrap === true,
            antiScreenshot: policy.antiScreenshot !== false,
            privacyWatermark: policy.privacyWatermark !== false,
            allowedHosts: Array.isArray(policy.allowedHosts) ? policy.allowedHosts : []
        };
        if (activePolicy.domainLock && !isAuthorizedEnvironment(activePolicy.allowedHosts)) {
            renderShieldBlockScreen('This domain is not authorized to run this application.');
            return;
        }
        injectAntiCaptureStyles();
        renderPrivacyWatermark();
        if (!activePolicy.antiScreenshot) {
            hidePrivacyCurtain(true);
        }
    }

    function onDomReady() {
        injectAntiCaptureStyles();
        renderPrivacyWatermark();
        startWatermarkGuardian();
    }

    installScreenCaptureBlockers();
    installInputAndCaptureGuards();
    startDevToolsTrapWatcher();
    injectAntiCaptureStyles();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', onDomReady);
    } else {
        onDomReady();
    }

    try {
        fetch('/api/security/client-policy', { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data && data.success && data.policy) {
                    applyClientPolicy(data.policy);
                }
            })
            .catch(function () {});
    } catch (e) {}

    window.__updateShieldPolicy = applyClientPolicy;
    window.__setShieldUserContext = function (userId, username) {
        shieldUserContext = {
            id: userId ? String(userId) : '',
            username: username ? String(username) : ''
        };
        renderPrivacyWatermark();
    };
    window.__suppressCaptureBlurTemporarily = function (ms) {
        suppressBlurUntil = Date.now() + Math.max(1000, Number(ms) || 30000);
        hidePrivacyCurtain(true);
    };
    window.__hidePrivacyCurtain = hidePrivacyCurtain;
    window.__showPrivacyCurtain = showPrivacyCurtain;
})();
