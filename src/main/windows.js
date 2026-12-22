const { app, BrowserWindow, Tray, Menu, screen } = require('electron');
const path = require('path');
const state = require('./state');
const { t } = require('./services/i18n');
const { lockDownWindow } = require('./security');

let _launchCallback = null;

// Visible, not minimized, in front: from the tray, a notification or a second start.
function showMainWindow() {
    const win = state.mainWindow;
    if (!win || win.isDestroyed?.()) return;
    win.show();
    if (win.isMinimized?.()) win.restore();
    win.focus();
}

// Favourites, then the ones played last: the tray and the taskbar menu have
// room for a few accounts only.
function accountsForMenus(max) {
    const { loadAccounts } = require('./services/storage');
    return [...loadAccounts()]
        .sort((a, b) => (b.isFavourite ? 1 : 0) - (a.isFavourite ? 1 : 0) || (b.lastUsed || 0) - (a.lastUsed || 0))
        .slice(0, max);
}

// A frameless window has no system menu of its own. This is the same one, for
// Alt+Space, a right-click on the top bar and Shift+right-click in the taskbar.
const WM_TASKBAR_MENU = 0x0313;
function windowMenuTemplate(win) {
    const minimized = !!win.isMinimized?.();
    return [
        { label: t('Restore'), enabled: minimized, click: showMainWindow },
        { label: t('Minimize'), enabled: !minimized, click: () => win.minimize() },
        { type: 'separator' },
        { label: t('Close to tray'), accelerator: 'Alt+F4', click: () => win.close() },
        { label: t('Quit'), click: () => { app.isQuiting = true; app.quit(); } },
    ];
}

function addWindowMenu(win) {
    const open = (at) => Menu.buildFromTemplate(windowMenuTemplate(win)).popup({ window: win, ...at });
    win.on('system-context-menu', (e) => {
        e.preventDefault();
        open(); // at the mouse pointer
    });
    win.webContents.on('before-input-event', (e, input) => {
        if (input.type !== 'keyDown' || !input.alt || input.control || input.code !== 'Space') return;
        e.preventDefault();
        open({ x: 8, y: 8 });
    });
    win.hookWindowMessage?.(WM_TASKBAR_MENU, () => open());
}

function setLaunchCallback(fn) {
    _launchCallback = fn;
}

// Required lazily: ipc/launch requires this module.
const launchModule = () => require('./ipc/launch');

function createMainWindow() {
    const scale  = state.config.uiScale || 1.0;
    const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
    const width  = Math.min(scale !== 1.0 ? Math.round(1100 * scale) : 1100, sw);
    const height = Math.min(scale !== 1.0 ? Math.round(680  * scale) : 680,  sh);
    state.mainWindow = new BrowserWindow({
        width,
        height,
        frame: false,
        transparent: true,
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        show: false,
        icon: path.join(__dirname, '../renderer/assets/logo.ico'),
        webPreferences: {
            preload: path.join(__dirname, '../preload/preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            // No DevTools in installed builds: its console can call every
            // exposed IPC method, the vault gate in main notwithstanding.
            devTools: !app.isPackaged,
        },
    });

    lockDownWindow(state.mainWindow);
    addWindowMenu(state.mainWindow);
    state.mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

    state.mainWindow.once('ready-to-show', () => {
        // A `--launch=` of a minimize-on-launch account may already have
        // hidden the window; showing it here undid that.
        if (state.config.startMinimized || launchModule().isWindowHiddenByLaunch()) return;
        state.mainWindow.show();
    });

    state.mainWindow.on('close', (e) => {
        if (!app.isQuiting) {
            e.preventDefault();
            state.mainWindow.hide();
        }
    });

    state.mainWindow.on('closed', () => {
        if (state.overlayWindow && !state.overlayWindow.isDestroyed()) {
            state.overlayWindow.destroy();
            state.overlayWindow = null;
        }
    });
}

const OVERLAY_WIDTH = 384; // .ov-root in overlay.css; the page sets the height

// Top right of the main screen.
function defaultOverlayPosition() {
    const { width } = screen.getPrimaryDisplay().workAreaSize;
    return { x: width - OVERLAY_WIDTH - 16, y: 16 };
}

// The last place the player dragged it to, as long as a screen still shows
// the bar there (an unplugged monitor left it out of sight).
function overlayPosition() {
    const { overlayX: x, overlayY: y } = state.config;
    if (!Number.isInteger(x) || !Number.isInteger(y)) return defaultOverlayPosition();
    const screens = screen.getAllDisplays?.() || [];
    const visible = !screens.length || screens.some(({ bounds: b }) =>
        x + OVERLAY_WIDTH > b.x + 80 && x < b.x + b.width - 80 && y >= b.y - 20 && y < b.y + b.height - 40);
    return visible ? { x, y } : defaultOverlayPosition();
}

function createOverlayWindow(owOverlay, onReady = null) {
    const w = OVERLAY_WIDTH;
    const { x, y } = overlayPosition();
    const opts = {
        name: 'overlay',
        width: w,
        height: 62,
        x,
        y,
        transparent: true,
        frame: false,
        resizable: false,
        skipTaskbar: true,
        // Never activated: clicks reach it, but the keyboard stays with League
        // (a focused overlay swallowed every key until the game was clicked).
        focusable: false,
        show: false,
        webPreferences: {
            preload: path.join(__dirname, '../preload/overlay-preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            devTools: !app.isPackaged,
        },
    };

    const finish = (rawWin) => {
        const bw = rawWin?.window ?? rawWin?.browserWindow ?? rawWin;
        if (!bw) throw new Error('[Overlay] Window handle missing after createWindow');

        state.overlayWindow = bw;
        lockDownWindow(bw);

        state.overlayWindow.setIgnoreMouseEvents(true, { forward: true });
        // Keep the place the player dragged it to (Lock in the overlay
        // stops dragging; Reset position forgets it).
        let moveTimer = null;
        state.overlayWindow.on?.('moved', () => {
            clearTimeout(moveTimer);
            moveTimer = setTimeout(() => {
                if (!state.overlayWindow || state.overlayWindow.isDestroyed()) return;
                const [x, y] = state.overlayWindow.getPosition();
                state.config.overlayX = x;
                state.config.overlayY = y;
                require('./services/storage').saveConfig();
            }, 400);
        });
        state.overlayWindow.loadFile(path.join(__dirname, '../renderer/overlay.html'));

        const sendInit = () => {
            if (!state.overlayWindow || state.overlayWindow.isDestroyed()) return;
            const championData = require('./services/champion-data');
            const itemData = require('./services/item-data');
            // Opacity is applied by the page (CSS); setOpacity does not work on
            // transparent windows and doubled it where it did.
            const opacity = typeof state.config.overlayOpacity === 'number'
                ? state.config.overlayOpacity : 1.0;
            const itemNames = {};
            for (const it of itemData.getItemList?.() || []) if (it?.id && it?.name) itemNames[it.id] = it.name;
            state.overlayWindow.webContents.send('overlay-init', {
                itemNames,
                ddragonVersion: championData.getLatestVersion(),
                champKeyMap: championData.getNameToKeyMap(),
                showRanked:  state.config.overlayShowRanked  !== false,
                showBuilds:  state.config.overlayShowBuilds  !== false,
                opacity,
                hotkey:  state.config.overlayHotkey  || 'Ctrl+Shift+H',
                locked:  state.config.overlayLocked  || false,
                csGoal:  state.config.overlayCsGoal  || 8,
            });
            // The page starts with no phase; one sent before it had loaded is lost.
            state.overlayWindow.webContents.send('overlay-phase', state.gameflowPhase || 'None');
        };
        state.overlayWindow.webContents.on('did-finish-load', () => {
            sendInit();
            // Started during a game: champion keys and item names may still be
            // loading; send them again once they are there.
            require('./services/item-data').whenReady().then(sendInit).catch(() => {});
        });
    };

    // viaOverwolf: an Overwolf overlay window is drawn only inside the game
    // it was injected into; the fallback is a plain window on top of it.
    const done = (rawWin, viaOverwolf) => {
        finish(rawWin);
        state.overlayViaOverwolf = viaOverwolf;
        if (onReady) onReady();
    };
    const fallback = () => {
        // 'toolbar' keeps it out of Alt+Tab and the taskbar.
        const fb = new BrowserWindow({ ...opts, type: 'toolbar' });
        fb.setAlwaysOnTop(true, 'screen-saver');
        done(fb, false);
    };
    if (owOverlay) {
        owOverlay.createWindow(opts)
            .then((w) => done(w, true))
            .catch(e => {
                console.error('[Overlay] createWindow failed, using BrowserWindow fallback:', e.message);
                fallback();
            });
    } else {
        fallback();
    }
}

// Built when the menu opens, so it always matches the vault state and the
// account list without every unlock or edit having to rebuild it. While the
// vault is locked it names no accounts; the launch itself (launchFromOutside)
// shows the window, or keeps it hidden for minimize-on-launch accounts.
function buildTrayMenu() {
    let acctItems;
    if (launchModule().isVaultLocked()) {
        acctItems = [{ label: t('Unlock to see your accounts'), enabled: false }];
    } else {
        acctItems = accountsForMenus(10).map(acc => ({
            label: `${acc.label || acc.username}${acc.region ? '  ' + acc.region.toUpperCase() : ''}`,
            click: () => { if (_launchCallback) _launchCallback(acc.username); },
        }));
    }

    return Menu.buildFromTemplate([
        { label: 'Lost League Manager', enabled: false },
        { type: 'separator' },
        ...acctItems,
        { type: 'separator' },
        { label: t('Open'), click: showMainWindow },
        { type: 'separator' },
        { label: t('Quit'), click: () => { app.isQuiting = true; app.quit(); } },
    ]);
}

function createTray() {
    const iconPath = path.join(__dirname, '../renderer/assets/logo.ico');
    state.tray = new Tray(iconPath);
    state.tray.setToolTip('Lost League Manager');
    state.tray.on('click',        showMainWindow);
    state.tray.on('double-click', showMainWindow);
    state.tray.on('right-click',  () => state.tray.popUpContextMenu(buildTrayMenu()));
}

// Windows keeps the jump list after the app exits, so it lists no accounts
// while the vault is locked; it is rebuilt on the next accounts update.
function updateJumpList() {
    if (process.platform !== 'win32') return;
    const accounts = require('./services/vault').isVaultEnabled() ? [] : accountsForMenus(5);

    const tasks = accounts.map(acc => {
        let args = `"--launch=${acc.username}"`; // quoted: a name may hold a space
        if (!app.isPackaged) args = `"${app.getAppPath?.() || '.'}" ${args}`;
        return {
            program: process.execPath,
            arguments: args,
            iconPath: process.execPath,
            iconIndex: 0,
            title: t('Launch {}', acc.label || acc.username),
            description: t('Login to {}', acc.label || acc.username),
        };
    });

    try {
        app.setUserTasks(tasks);
    } catch (e) {
        console.error('[JumpList] Failed to set tasks:', e.message);
    }
}

function broadcastAccountsUpdate() {
    BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) win.webContents.send('accounts-updated');
    });
    updateJumpList();
}

module.exports = {
    defaultOverlayPosition, overlayPosition,
    showMainWindow, windowMenuTemplate,
    createMainWindow,
    createOverlayWindow,
    createTray,
    updateJumpList,
    broadcastAccountsUpdate,
    setLaunchCallback,
};
