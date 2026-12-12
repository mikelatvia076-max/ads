// ============================================================
// PWA-REGISTER.JS
// Registers the service worker so the site can be installed
// and can receive push notifications, without pulling in the
// chat/socket.io logic that client.js needs (that only loads
// on the /nodi.html chat page).
//
// Registers immediately (not on window "load") so scanners
// like PWABuilder, which don't always wait for the load event
// to fire, can detect it right away.
//
// Also keeps an already-installed copy of the app updated (by
// reloading once a new service worker takes over) and blocks
// the screen whenever the device has no internet connection.
// ============================================================

if ("serviceWorker" in navigator) {

    navigator.serviceWorker
        .register("/sw.js")
        .then((registration) => {

            // Check for a new sw.js whenever the app is brought
            // back to the foreground, so a copy that's been open
            // for a while still notices a new deploy instead of
            // waiting on the browser's own (much longer) check
            // cycle.
            document.addEventListener("visibilitychange", () => {
                if (document.visibilityState === "visible") {
                    registration.update().catch(() => {});
                }
            });

        })
        .catch(error => console.error("Service worker registration failed:", error));

    // Once a new service worker takes control (because it called
    // skipWaiting()), reload this tab so it ends up running the
    // new version end-to-end instead of the old page paired with
    // a new worker. Guarded so this can only fire once per tab
    // even if control changes more than once.
    let hasReloadedForUpdate = false;

    navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (hasReloadedForUpdate) return;
        hasReloadedForUpdate = true;
        window.location.reload();
    });

}

// ============================================================
// OFFLINE BLOCK
// Covers the whole screen whenever there's no network, so the
// app can't be used offline even if it was already open when
// the connection dropped (the service worker's navigate handler
// only catches fresh page loads, not an already-open tab).
// ============================================================

(function () {

    function buildOfflineOverlay() {

        const overlay = document.createElement("div");
        overlay.id = "pwaOfflineOverlay";
        overlay.className = "hidden";

        overlay.innerHTML =
            '<div class="pwa-offline-box">' +
                '<div class="pwa-offline-icon">&#128225;</div>' +
                '<h1>No internet connection</h1>' +
                '<p>This app needs an internet connection. Reconnect and try again.</p>' +
                '<button id="pwaOfflineRetryBtn" type="button">Retry</button>' +
            '</div>';

        const style = document.createElement("style");
        style.textContent =
            '#pwaOfflineOverlay {' +
                'position: fixed; inset: 0; z-index: 2000000;' +
                'display: flex; align-items: center; justify-content: center;' +
                'padding: 24px; text-align: center;' +
                'background: linear-gradient(135deg, #063b8f, #0b5ed7 35%, #087f5b 70%, #7c3aed);' +
                'color: #ffffff;' +
            '}' +
            '#pwaOfflineOverlay.hidden { display: none; }' +
            '.pwa-offline-box { max-width: 380px; }' +
            '.pwa-offline-icon { font-size: 46px; margin-bottom: 14px; }' +
            '#pwaOfflineOverlay h1 { font-size: 20px; margin: 0 0 10px; }' +
            '#pwaOfflineOverlay p { font-size: 14px; opacity: 0.9; line-height: 1.5; margin: 0 0 22px; }' +
            '#pwaOfflineRetryBtn {' +
                'padding: 12px 26px; border: none; border-radius: 50px;' +
                'background: #f2a900; color: #063b8f; font-weight: 700;' +
                'font-size: 14px; cursor: pointer;' +
            '}';

        document.head.appendChild(style);
        document.body.appendChild(overlay);

        document.getElementById("pwaOfflineRetryBtn").addEventListener("click", () => {
            window.location.reload();
        });

        return overlay;
    }

    function initOfflineGuard() {

        const overlay = buildOfflineOverlay();

        function refresh() {
            if (navigator.onLine) {
                overlay.classList.add("hidden");
            } else {
                overlay.classList.remove("hidden");
            }
        }

        window.addEventListener("online", refresh);
        window.addEventListener("offline", refresh);

        refresh();
    }

    if (document.body) {
        initOfflineGuard();
    } else {
        document.addEventListener("DOMContentLoaded", initOfflineGuard);
    }

})();
// ============================================================
// INSTALL BANNER
// Shown at the top until the app is installed. Closing it hides
// it for 24 hours.
// ============================================================

(function () {

    const HIDE_MS = 24 * 60 * 60 * 1000;

    const read = key => {
        try { return localStorage.getItem(key); } catch { return null; }
    };
    const write = (key, value) => {
        try {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        } catch { /* private mode: banner just comes back */ }
    };

    const standalone =
        window.matchMedia("(display-mode: standalone)").matches ||
        window.navigator.standalone === true;

    if (standalone) {
        write("hsInstalled", "1");
        return;
    }

    const isIOS =
        /iphone|ipad|ipod/i.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

    let installPrompt = null;
    let banner = null;

    // Must be listened for immediately: Chrome fires it early.
    window.addEventListener("beforeinstallprompt", event => {
        event.preventDefault();
        installPrompt = event;
        // Chrome only offers this when the app is NOT installed.
        write("hsInstalled", null);
        show();
    });

    window.addEventListener("appinstalled", () => {
        write("hsInstalled", "1");
        remove();
    });

    function remove() {
        if (banner) {
            banner.remove();
            document.body.style.paddingTop = "";
        }
        banner = null;
    }

    function show() {
        if (banner || !document.body) return;
        if (read("hsInstalled")) return;
        if (Date.now() - Number(read("hsInstallClosedAt") || 0) < HIDE_MS) return;

        banner = document.createElement("div");
        banner.setAttribute("role", "region");
        banner.setAttribute("aria-label", "Install app");
        banner.style.cssText =
            "position:fixed;top:0;left:0;right:0;z-index:1999999;display:flex;" +
            "align-items:center;gap:10px;padding:10px 12px;" +
            "padding-top:calc(10px + env(safe-area-inset-top));" +
            "background:#0b7d5b;color:#fff;font:14px/1.4 system-ui,sans-serif;" +
            "box-shadow:0 4px 14px rgba(0,0,0,.3);";

        const text = document.createElement("span");
        text.style.cssText = "flex:1;min-width:0;";
        text.textContent = "📲 Install HigherSpace Connect on your device";

        const install = document.createElement("button");
        install.type = "button";
        install.textContent = "Install";
        install.style.cssText =
            "flex:none;width:auto;margin:0;border:0;border-radius:50px;padding:8px 18px;" +
            "background:#f2a900;color:#063b8f;font-weight:700;cursor:pointer;";

        const close = document.createElement("button");
        close.type = "button";
        close.textContent = "✕";
        close.setAttribute("aria-label", "Close");
        close.style.cssText =
            "flex:none;width:auto;margin:0;border:0;padding:6px 8px;" +
            "background:transparent;color:#fff;font-size:16px;cursor:pointer;";

        install.addEventListener("click", async () => {
            if (installPrompt) {
                const prompt = installPrompt;
                installPrompt = null;
                prompt.prompt();
                const choice = await prompt.userChoice;
                if (choice.outcome === "accepted") remove();
                return;
            }
            // No one-tap install in this browser: say how to do it.
            text.textContent = isIOS
                ? "Tap the Share button, then \"Add to Home Screen\"."
                : "Open the browser menu (⋮), then \"Install app\" or \"Add to Home screen\".";
            install.remove();
        });

        close.addEventListener("click", () => {
            write("hsInstallClosedAt", String(Date.now()));
            remove();
        });

        banner.append(text, install, close);
        document.body.appendChild(banner);
        // Push the page down so the banner does not cover the menu.
        document.body.style.paddingTop = `${banner.offsetHeight}px`;
    }

    // Give Chrome a moment to send its prompt before showing.
    const start = () => setTimeout(show, 1500);

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start);
    } else {
        start();
    }

})();