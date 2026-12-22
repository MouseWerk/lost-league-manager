// Fixes for the clients and the game: restart the League client's window,
// clear a sign-in loop, repair game files, reconnect to a game, Vanguard,
// low spec mode and the game boost.

const fs = require('fs');
const path = require('path');
const lcu = require('../../lcu');
const state = require('../../state');
const common = require('./common');

const launch = () => require('../../ipc/launch');

const NOT_CONNECTED = { success: false, message: 'Start the League client first.' };

// Reloads the League client's window; the lobby and queue stay.
async function restartClientUi() {
    if (!lcu.connected) return NOT_CONNECTED;
    const res = await lcu.request('POST', '/riotclient/kill-and-restart-ux');
    return res === null ? { success: false, message: 'The League client did not restart its window.' } : { success: true };
}

async function reconnect() {
    if (!lcu.connected) return NOT_CONNECTED;
    const phase = await lcu.request('GET', '/lol-gameflow/v1/gameflow-phase');
    if (phase !== 'Reconnect') return { success: false, message: 'There is no game to reconnect to.' };
    const res = await lcu.request('POST', '/lol-gameflow/v1/reconnect');
    return res === null ? { success: false, message: 'The League client could not reconnect.' } : { success: true };
}

// The Riot Client's own files that keep a broken sign-in. The app keeps each
// account's saved sign-in itself and puts it back at the next Play.
function signInFiles() {
    const riot = path.join(common.localAppData(), 'Riot Games', 'Riot Client');
    return [
        path.join(riot, 'Data', 'RiotGamesPrivateSettings.yaml'),
        path.join(riot, 'Data', 'RiotClientPrivateSettings.yaml'),
        path.join(riot, 'Cache'),
        path.join(riot, 'Data', 'Cache'),
    ];
}

async function fixLoginLoop() {
    const l = launch();
    if (l.isLaunchInProgress()) return { success: false, message: 'A launch is in progress. Cancel it first.' };
    const code = await l.closeClients(l.CLIENT_PROCESS_NAMES);
    if (code !== 0) return { success: false, message: 'Could not close the Riot Client.' };
    let removed = 0;
    for (const p of signInFiles()) {
        if (!fs.existsSync(p)) continue;
        try { fs.rmSync(p, { recursive: true, force: true }); removed++; } catch { /* in use */ }
    }
    return { success: true, removed };
}

// Asks the Riot Client to check League's files and repair them (it does so
// once the game is closed).
async function repairGame() {
    try {
        const res = await launch().riotClientRequest('PUT', '/product-integration/v1/app-repair/apply',
            { repairCode: 'default', repairReason: 'Requested from Lost League Manager' });
        if (res === null) return { success: false, message: 'Start the Riot Client first.' };
        return { success: true };
    } catch (e) {
        return { success: false, manual: true, message: 'The Riot Client did not start the repair. Open its settings, choose League of Legends and click Repair.' };
    }
}

// ── Vanguard ────────────────────────────────────────────────────────────────

// vgk is the driver that starts with Windows; vgc the service a game starts.
function vanguardVerdict(services) {
    const by = Object.fromEntries((services || []).map(s => [String(s.Name).toLowerCase(), s]));
    if (!by.vgk && !by.vgc) return { state: 'missing', message: 'Vanguard is not installed. Start League from the Riot Client to install it.' };
    // A driver that is switched off does not start with a restart either.
    if (by.vgk?.StartType === 'Disabled') {
        return { state: 'disabled', message: 'The Vanguard service is turned off. Turn it back on.' };
    }
    if (!by.vgk || by.vgk.Status !== 'Running') {
        return { state: 'restart', message: 'Vanguard is installed but not running. Restart your PC.' };
    }
    if (by.vgc && by.vgc.StartType === 'Disabled') {
        return { state: 'disabled', message: 'The Vanguard service is turned off. Turn it back on.' };
    }
    return { state: 'ok', message: 'Vanguard is installed and running.' };
}

async function vanguardStatus() {
    const res = await common.powershell(
        "Get-Service vgc,vgk -ErrorAction SilentlyContinue | Select-Object Name,@{n='Status';e={\"$($_.Status)\"}},@{n='StartType';e={\"$($_.StartType)\"}} | ConvertTo-Json -Compress");
    let services = [];
    try {
        const parsed = JSON.parse(res.stdout.trim() || '[]');
        services = Array.isArray(parsed) ? parsed : [parsed];
    } catch { /* none */ }
    return { success: true, services, ...vanguardVerdict(services) };
}

// Sets Vanguard's driver and service back to how Riot installs them and
// starts the service. Windows
// asks the player for admin rights.
async function repairVanguard() {
    const inner = 'sc.exe config vgk start= system; Set-Service vgc -StartupType Manual; Start-Service vgc';
    const res = await common.powershell(
        `Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile','-Command',${common.psQuote(inner)}`,
        { timeout: 120000 });
    if (res.code !== 0) return { success: false, message: 'Vanguard was not changed (admin rights were not given).' };
    return vanguardStatus();
}

// ── Low spec mode ───────────────────────────────────────────────────────────

const UX_SETTINGS = '/lol-settings/v1/local/lol-user-experience';

async function lowSpecMode() {
    if (!lcu.connected) return NOT_CONNECTED;
    const res = await lcu.request('GET', UX_SETTINGS);
    if (!res) return { success: false, message: 'The League client did not send its settings.' };
    return { success: true, enabled: !!res.data?.potatoModeEnabled };
}

async function setLowSpecMode(enabled) {
    if (!lcu.connected) return NOT_CONNECTED;
    const res = await lcu.request('PATCH', UX_SETTINGS, { data: { potatoModeEnabled: !!enabled }, schemaVersion: 3 });
    if (res === null) return { success: false, message: 'The League client did not save the setting.' };
    return lowSpecMode();
}

// ── Game boost ──────────────────────────────────────────────────────────────

const GPU_KEY = 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences';

function gameExe() {
    const dir = common.gameDir();
    return dir ? path.join(dir, 'Game', 'League of Legends.exe') : null;
}

// Windows' per-app graphics setting: 2 = high performance (the dedicated GPU).
const GPU_HIGH = 'GpuPreference=2;';

// Switched on, the player's own choice for the game is remembered
// (config.gpuPreferenceBefore) and comes back when it is switched off.
async function setGpuPreference(on) {
    const exe = gameExe();
    if (!exe) return false;
    const { config } = state;
    if (on) {
        const now = await common.run('reg.exe', ['query', GPU_KEY, '/v', exe]);
        const value = now.code === 0 ? /REG_SZ\s+(\S.*?)\s*$/m.exec(now.stdout)?.[1] : null;
        // Also when it already was high performance: switching the boost off
        // must not delete the player's own choice.
        if (value && !config.gpuPreferenceBefore) config.gpuPreferenceBefore = value;
    }
    const value = on ? GPU_HIGH : config.gpuPreferenceBefore;
    const res = await common.run('reg.exe', value
        ? ['add', GPU_KEY, '/v', exe, '/t', 'REG_SZ', '/d', value, '/f']
        : ['delete', GPU_KEY, '/v', exe, '/f']);
    if (!on && res.code === 0) delete config.gpuPreferenceBefore;
    return res.code === 0 || !on;
}

async function setGameBoost(on) {
    state.config.gameBoost = !!on;
    const gpu = await setGpuPreference(!!on);
    require('../storage').saveConfig();
    return { success: true, enabled: !!on, gpu };
}

let boosting = false;
// Called when a game starts: waits for the game's process and raises its CPU
// priority. Only while the setting is on.
async function boostRunningGame() {
    if (!state.config.gameBoost || boosting) return false;
    boosting = true;
    try {
        const res = await common.powershell(
            "for ($i = 0; $i -lt 60; $i++) { $p = Get-Process 'League of Legends' -ErrorAction SilentlyContinue; "
            + "if ($p) { $p | ForEach-Object { $_.PriorityClass = 'High' }; exit 0 }; Start-Sleep -Seconds 2 }; exit 3",
            { timeout: 150000 });
        return res.code === 0;
    } finally {
        boosting = false;
    }
}

module.exports = {
    restartClientUi, reconnect, fixLoginLoop, signInFiles, repairGame,
    vanguardVerdict, vanguardStatus, repairVanguard,
    lowSpecMode, setLowSpecMode, setGameBoost, setGpuPreference, boostRunningGame, gameExe,
};
