const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const APP_DATA_PATH = app.getPath('userData');

let RESOURCES_PATH;
if (app.isPackaged) {
    const nested = path.join(process.resourcesPath, 'resources');
    RESOURCES_PATH = fs.existsSync(path.join(nested, 'scripts', 'login.ps1'))
        ? nested
        : process.resourcesPath;
} else {
    RESOURCES_PATH = path.join(__dirname, '../../resources');
}

const state = {
    mainWindow: null,
    overlayWindow: null,
    tray: null,
    currentAccount: null,
    owOverlayPackage: null,
    // Session-only (not persisted) — true once the vault password has been
    // verified by the main process for this app run. Every account IPC checks
    // it through services/vault.js; the renderer's lock-screen overlay alone is
    // not a trust boundary (devtools/console can call exposed IPC methods directly).
    vaultUnlocked: false,

    config: {
        lolPath: 'C:\\Riot Games\\League of Legends\\LeagueClient.exe',
        autoAccept: false,
        autoAcceptDelay: 0, // seconds to wait before accepting
        turnAlerts: false, // notification when it is your turn in champion select
        autoImportSpells: false, // OP.GG summoner spells once a champion is locked
        overlayEnabled: false,
        overlayShowRanked: true,
        overlayShowBuilds: true,
        overlayOpacity: 1.0,
        overlayHotkey: 'Ctrl+Shift+H',
        overlayLocked: false,
        uiScale: 1.0,
        game: 'lol', // which game Play starts: 'lol' or 'valorant' (top bar)
        language: 'en', // 'system' follows Windows; 'en' / 'fr' force one
        theme: 'system', // 'system' follows Windows; 'light' / 'dark' force one
        density: 'compact', // 'roomy' gives the larger controls of 1.7
        autoImportBuild: false, // OP.GG runes and item set once a champion is locked
        startWithWindows: false,
        startMinimized: false,
        staySignedIn: true, // tick "Stay signed in" when the password is typed
        minimizeOnGameStart: false,
        checkUpdatesOnStartup: true,
        toastOnQueuePop: true,
        discordRpcEnabled: true,
        discordShowDetails: true, // rank, champion and queue in the Discord status
        // The Riot API key is not kept here: it is stored encrypted as
        // riotApiKeyEnc and read through services/secrets.js. The vault keeps
        // vaultKdf/vaultSalt/vaultHash (scrypt); vaultPasswordHash is the
        // unsalted SHA-256 of older versions, replaced on the first unlock.
        vaultEnabled: false,
    },

    paths: {
        accounts:    path.join(APP_DATA_PATH, 'accounts.json'),
        config:      path.join(APP_DATA_PATH, 'config.json'),
        rankHistory: path.join(APP_DATA_PATH, 'rank-history.json'),
        honorWatch:  path.join(APP_DATA_PATH, 'honor-watch.json'),
        accountStatus: path.join(APP_DATA_PATH, 'account-status.json'),
        matchStore:  path.join(APP_DATA_PATH, 'match-store.json'),
        gameMarks:   path.join(APP_DATA_PATH, 'game-marks.json'),
        riotSessions: path.join(APP_DATA_PATH, 'riot-sessions.json'),
        collection:  path.join(APP_DATA_PATH, 'collection.json'),
        valorant:    path.join(APP_DATA_PATH, 'valorant.json'),
        playerNotes: path.join(APP_DATA_PATH, 'player-notes.json'),
        log:         path.join(APP_DATA_PATH, 'app.log'),
    },

    RESOURCES_PATH,
    LOL_GEP_GAME_ID:     5426,
    LOL_OVERLAY_CLASS_ID: 54261,
};

module.exports = state;
