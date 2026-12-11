// Keeps the app's own windows on the app's own pages, and its IPC handlers
// answering only those pages.
//
// The preload scripts give a page the whole IPC surface, including
// get-account-password while the vault is open. Should a window ever end up
// on a web page (a link that navigates, a redirect, a window.open), that page
// must neither stay there nor be able to call a handler.
//
// Scoped on purpose: only windows passed to lockDownWindow and handlers
// registered inside withGuardedIpc are affected. Overwolf runs windows and IPC
// of its own (package manager, overlay), which must keep working.

const path = require('path');
const { fileURLToPath } = require('url');

const RENDERER_DIR = path.resolve(__dirname, '../renderer');

// The only permission a page here uses: navigator.clipboard.writeText
// (copy username / password).
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write']);

const ourContents = new WeakSet();

// True for a file:// URL of a page under src/renderer (index.html, overlay.html).
function isAppPage(url) {
    if (typeof url !== 'string' || !url.startsWith('file:')) return false;
    let file;
    try {
        file = path.resolve(fileURLToPath(url.split('#')[0].split('?')[0]));
    } catch {
        return false;
    }
    const root = RENDERER_DIR + path.sep;
    // Windows paths compare case-insensitively.
    return process.platform === 'win32'
        ? file.toLowerCase().startsWith(root.toLowerCase())
        : file.startsWith(root);
}

// An IPC event comes from one of the app's pages (the main frame or a frame
// of it showing an app page; never a web page).
function isTrustedSender(event) {
    const frame = event?.senderFrame;
    return !!frame && isAppPage(frame.url);
}

function lockDownWindow(win) {
    const wc = win?.webContents;
    if (!wc || typeof wc.on !== 'function') return;
    ourContents.add(wc);

    const stayHome = (e, url) => { if (!isAppPage(url)) e.preventDefault(); };
    wc.on('will-navigate', stayHome);
    wc.on('will-redirect', stayHome);
    wc.on('will-attach-webview', (e) => e.preventDefault());
    // Links to outside pages go through the main process's own allow-listed
    // handlers (open-external, open-opgg, ...), never a new window.
    wc.setWindowOpenHandler?.(() => ({ action: 'deny' }));

    const ses = wc.session;
    if (ses && !ses.__llmPermissionsSet) {
        ses.__llmPermissionsSet = true;
        // Other windows sharing the session (Overwolf's) keep Electron's
        // default, which grants.
        ses.setPermissionRequestHandler?.((contents, permission, callback) => {
            callback(ourContents.has(contents) ? ALLOWED_PERMISSIONS.has(permission) : true);
        });
        ses.setPermissionCheckHandler?.((contents, permission) =>
            (contents && ourContents.has(contents)) ? ALLOWED_PERMISSIONS.has(permission) : true);
    }
}

// Runs `register` with ipcMain.handle / ipcMain.on wrapped, so every handler
// it registers refuses events that do not come from an app page.
function withGuardedIpc(ipcMain, register) {
    const { handle, on } = ipcMain;
    ipcMain.handle = (channel, listener) => handle.call(ipcMain, channel, (event, ...args) => {
        if (!isTrustedSender(event)) {
            console.warn(`[Security] Blocked '${channel}' from ${event?.senderFrame?.url || 'an unknown sender'}`);
            throw new Error('Blocked: not sent by the app');
        }
        return listener(event, ...args);
    });
    ipcMain.on = (channel, listener) => on.call(ipcMain, channel, (event, ...args) => {
        if (!isTrustedSender(event)) {
            console.warn(`[Security] Ignored '${channel}' from ${event?.senderFrame?.url || 'an unknown sender'}`);
            try { event.returnValue = null; } catch { /* not a sendSync */ }
            return;
        }
        return listener(event, ...args);
    });
    try {
        register();
    } finally {
        ipcMain.handle = handle;
        ipcMain.on = on;
    }
}

module.exports = { isAppPage, isTrustedSender, lockDownWindow, withGuardedIpc, RENDERER_DIR };
