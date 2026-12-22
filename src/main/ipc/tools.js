// The Tools page: client fixes, game settings, connection, performance,
// cleanup and loot. The work is in services/tools/*.

const { ipcMain, dialog, shell, app } = require('electron');
const path = require('path');
const fs = require('fs');
const lcu = require('../lcu');
const { t } = require('../services/i18n');
const state = require('../state');
const common = require('../services/tools/common');
const gameSettings = require('../services/tools/game-settings');
const network = require('../services/tools/network');
const cleanup = require('../services/tools/cleanup');
const loot = require('../services/tools/loot');
const fixes = require('../services/tools/client-fixes');

// Any thrown error becomes { success: false, message }.
function safe(fn) {
    return async (event, ...args) => {
        try {
            return await fn(...args);
        } catch (e) {
            console.error('[Tools]', e.message);
            return { success: false, message: e.message };
        }
    };
}

async function signedInAccountName() {
    if (!lcu.connected) return '';
    const s = await lcu.request('GET', '/lol-summoner/v1/current-summoner');
    return s?.gameName ? `${s.gameName}#${s.tagLine || ''}` : '';
}

// Logins and Riot IDs of the saved accounts, taken out of support logs. Not
// the tag on its own: "EUW" is also in server names the logs need.
function accountNames() {
    const { loadAccounts } = require('../services/storage');
    const names = [];
    for (const a of loadAccounts()) {
        names.push(a.username);
        if (a.riotId) names.push(a.riotId, String(a.riotId).split('#')[0]);
    }
    return names;
}

function register() {
    // ── Client fixes ──
    ipcMain.handle('tools-restart-client-ui', safe(() => fixes.restartClientUi()));
    ipcMain.handle('tools-fix-login-loop', safe(() => fixes.fixLoginLoop()));
    ipcMain.handle('tools-repair-game', safe(() => fixes.repairGame()));
    ipcMain.handle('tools-reconnect', safe(() => fixes.reconnect()));
    ipcMain.handle('tools-vanguard-status', safe(() => fixes.vanguardStatus()));
    ipcMain.handle('tools-vanguard-repair', safe(() => fixes.repairVanguard()));

    // ── Game settings ──
    ipcMain.handle('tools-settings-state', safe(async () => ({
        success: true,
        found: !!gameSettings.configDir(),
        locked: gameSettings.isLocked(),
        backups: gameSettings.listBackups(),
    })));
    ipcMain.handle('tools-settings-backup', safe(async (label) => {
        const account = await signedInAccountName();
        return gameSettings.createBackup({ label: typeof label === 'string' ? label : '', account });
    }));
    ipcMain.handle('tools-settings-restore', safe((id) => gameSettings.restoreBackup(id)));
    ipcMain.handle('tools-settings-delete', safe((id) => gameSettings.deleteBackup(id)));
    ipcMain.handle('tools-settings-lock', safe((locked) => gameSettings.setLocked(!!locked)));
    ipcMain.handle('tools-settings-reset', safe(() => gameSettings.resetSettings()));

    // ── Connection ──
    ipcMain.handle('tools-ping', safe(async () => ({ success: true, servers: await network.pingServers() })));
    ipcMain.handle('tools-server-status', safe((region) => network.serverStatus(region)));
    ipcMain.handle('tools-flush-dns', safe(() => network.flushDns()));

    // ── Performance ──
    ipcMain.handle('tools-performance-state', safe(async () => {
        const low = await fixes.lowSpecMode();
        return { success: true, gameBoost: !!state.config.gameBoost, lowSpec: low.success ? low.enabled : null };
    }));
    ipcMain.handle('tools-set-game-boost', safe((on) => fixes.setGameBoost(!!on)));
    ipcMain.handle('tools-set-low-spec', safe((on) => fixes.setLowSpecMode(!!on)));

    // ── Clean up ──
    ipcMain.handle('tools-cleanup-scan', safe(async () => ({ success: true, categories: await cleanup.scan() })));
    ipcMain.handle('tools-cleanup-run', safe(async (keys) => {
        if (await common.isProcessRunning('League of Legends')) {
            return { success: false, message: 'Close the game first.' };
        }
        return cleanup.clean(keys);
    }));
    ipcMain.handle('tools-log-package', safe(async () => {
        const stamp = new Date().toISOString().slice(0, 10);
        const res = await dialog.showSaveDialog(state.mainWindow, {
            title: t('Save logs for Riot support'),
            defaultPath: path.join(app.getPath('desktop'), `riot-logs-${stamp}.zip`),
            filters: [{ name: 'Zip', extensions: ['zip'] }],
        });
        if (res.canceled || !res.filePath) return { success: false, canceled: true };
        const out = await cleanup.createLogPackage(res.filePath, accountNames());
        if (out.success) shell.showItemInFolder(out.path);
        return out;
    }));
    ipcMain.handle('tools-open-folder', safe(async (which) => {
        const game = common.gameDir();
        const dirs = {
            game,
            logs: game && path.join(game, 'Logs'),
            replays: path.join(common.documentsDir(), 'League of Legends', 'Replays'),
        };
        const dir = dirs[which];
        if (!dir || !fs.existsSync(dir)) return { success: false, message: 'Folder not found. Select LeagueClient.exe in Settings.' };
        await shell.openPath(dir);
        return { success: true };
    }));

    // ── Loot ──
    ipcMain.handle('tools-loot-plan', safe(() => loot.plan()));
    ipcMain.handle('tools-loot-run', safe((puuid) => loot.run(puuid)));
}

module.exports = { register };
