const { app, globalShortcut, dialog } = require('electron');
const lcu = require('./lcu');

// ── Shared state must be required before anything that imports it ────────────
const state = require('./state');

// Dates, numbers and the date picker follow the interface language, whatever
// language Windows uses (they read "Mi., 4. Nov." on a German PC). The switch
// has to be set before the app is ready, so the setting is read here.
{
    const fs = require('fs');
    const i18n = require('./services/i18n');
    let setting = 'en';
    try { setting = i18n.savedLanguage(JSON.parse(fs.readFileSync(state.paths.config, 'utf8'))); } catch { /* first start */ }
    app.commandLine.appendSwitch('lang', i18n.LOCALES[i18n.language(setting)]);
}

// ── Core modules ─────────────────────────────────────────────────────────────
const { loadConfig, saveConfig, migratePasswords, dataFileProblemText } = require('./services/storage');
const jsonStore = require('./services/json-store');
const { resolveLolPath }               = require('./services/league-path');
const { fetchChampionData }            = require('./services/champion-data');
const { fetchItemData }                = require('./services/item-data');
const { registerLcuEvents }            = require('./lcu-events');
const { initAutoUpdater }              = require('./ipc/updater');
const { registerAll: registerIpc }     = require('./ipc/index');
const { launchFromOutside } = require('./ipc/launch');
const windows = require('./windows');
const { initOverwolf } = require('./overwolf');
const discordRpc = require('./services/discord-rpc');

// Jump-list entries pass `--launch=<username>`; usernames may contain '='.
function launchArgUsername(argv) {
    const arg = argv.find(a => a.startsWith('--launch='));
    return arg ? arg.slice('--launch='.length) : null;
}

// ── Single-instance lock ──────────────────────────────────────────────────────
app.isQuiting = false;
// The ID of the installed shortcuts (build.appId in package.json): the running
// window joins its pinned icon, and the taskbar menu and notifications carry
// the app's name. Not for a dev run, which would take over the installed app's.
if (app.isPackaged) app.setAppUserModelId?.('com.lostgames.leaguelogin');
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', (event, commandLine) => {
        const username = launchArgUsername(commandLine);
        // launchFromOutside shows the window itself (lock screen while the
        // vault is locked) unless the account minimizes on launch.
        if (username) {
            launchFromOutside(username);
        } else {
            windows.showMainWindow();
        }
    });
}

// ── App ready ─────────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
    // These touch disk (config/accounts.json) or the network (Data Dragon) and
    // can throw — previously an unhandled rejection here (e.g. accounts.json
    // locked by AV/OneDrive, or a full disk) would silently kill the entire
    // boot sequence with no window, no tray, and no visible error.
    try {
        loadConfig();
        require('./ipc/config').applyTheme();
        migratePasswords();
    } catch (e) {
        console.error('[Boot] Failed to load/migrate account data:', e.message);
        dialog.showErrorBox('Lost League Manager',
            `Failed to read your saved accounts/settings:\n${e.message}\n\n` +
            'The app will still start. If a file was damaged, a copy of it was kept next to it ' +
            '(named above); otherwise check that accounts.json/config.json are not locked by ' +
            'another program, such as antivirus or OneDrive.');
    }

    // Heal a stale/wrong lolPath (moved drive, reinstalled, first run) before
    // anything starts polling for the LCU connection.
    const resolvedLolPath = resolveLolPath(state.config.lolPath);
    if (resolvedLolPath && resolvedLolPath !== state.config.lolPath) {
        console.log(`[Boot] League install auto-detected at ${resolvedLolPath}`);
        state.config.lolPath = resolvedLolPath;
        // A config.json that could not be read refuses saves; boot goes on.
        try { saveConfig(); } catch (e) { console.error('[Boot] Could not save the detected League path:', e.message); }
    }

    try {
        windows.createMainWindow();
        windows.createTray();
        windows.setLaunchCallback(launchFromOutside);
        windows.updateJumpList();

        registerIpc();
        registerLcuEvents();

        // From here on, a data file that turns out damaged or unreadable is
        // not overwritten; the renderer shows what happened.
        jsonStore.setNoticeListener((notice) => {
            const win = state.mainWindow;
            if (win && !win.isDestroyed()) win.webContents.send('data-file-problem', dataFileProblemText(notice));
        });
        jsonStore.markBooted();
        initOverwolf();
        // The overlay window and its hotkey come from overlay-manager.js once
        // Overwolf's overlay package is ready (or failed), if the overlay is on.
        // The update check and Discord load large libraries: they start once
        // the window shows its content, so they never hold up the first paint.
        state.mainWindow.webContents.once('did-finish-load', () => setTimeout(() => {
            initAutoUpdater();
            discordRpc.init();
        }, 1500));
        // Data Dragon is fetched once the window has its content, so the
        // download (and its HTTP library) never delays the first paint.
        // Handlers that need the champion maps await championData.whenReady().
        state.mainWindow.webContents.once('did-finish-load', () => {
            fetchChampionData()
                .catch(e => console.error('[Boot] fetchChampionData failed:', e.message))
                .then(() => fetchItemData());
        });
    } catch (e) {
        console.error('[Boot] Failed to initialize application window:', e.message);
        dialog.showErrorBox('Lost League Manager', `Failed to start:\n${e.message}`);
        app.quit();
        return;
    }

    // Handle --launch= argument on first run, once the page is loaded: the
    // launch's first messages were sent before the renderer listened, and
    // its result (errors included) was dropped.
    const launchUsername = launchArgUsername(process.argv);
    if (launchUsername) {
        state.mainWindow.webContents.once('did-finish-load', () => launchFromOutside(launchUsername));
    }

    // Poll for LCU connection
    setInterval(() => lcu.connect(state.config.lolPath), 5000);

    app.on('activate', () => {
        if (!state.mainWindow) windows.createMainWindow();
    });
});

app.on('window-all-closed', () => {
    lcu.stop();
    globalShortcut.unregisterAll();
    if (app.isQuiting && process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
    // Every quit (installer, OS shutdown, app.quit()) must get past the
    // window's hide-to-tray close handler, not only the tray's Quit item.
    app.isQuiting = true;
    discordRpc.shutdown();
});

module.exports = { launchArgUsername };
