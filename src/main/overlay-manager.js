const path = require('path');
const childProcess = require('child_process');
const state = require('./state');
const liveClient = require('./services/live-client');

// The in-game overlay: its window, its hotkey, when it is visible, and its
// data when Overwolf's game events (GEP) are missing (then the Live Client
// Data API is read every two seconds and sent in the same shape GEP uses).
//
// Visible while a game loads or runs, the overlay is switched on, the player
// has not hidden it with the hotkey, and the game is in front: Overwolf draws
// its window inside the game; the plain-window fallback follows the
// foreground window, so it never floats over other apps. It is shown without
// taking the focus from the game. Holding Tab shows it too (and its player
// list), as Porofessor does. game-input-watch.ps1 reports the foreground
// window, Tab and the show-or-hide keys without taking them from the game.

const POLL_MS = 2000;
// GEP counts as delivering while its last live data is this recent.
const GEP_FRESH_MS = 6000;
const GAME_PROCESS = 'League of Legends';

let creating = false;
let pollTimer = null;
let userHidden = false;   // hidden with the hotkey until the next game
let gameInFront = false;  // League is the foreground window
let tabHeld = false;      // Tab is down while League is in front
let watcher = null;
let injected = false;     // Overwolf drew its way into this game
let hotkey = 'Ctrl+Shift+H';

// Virtual-key codes of the hotkeys the overlay offers (overlay-handlers.js).
const VK = { Ctrl: 0x11, Shift: 0x10, Alt: 0x12, F9: 0x78, F10: 0x79 };
function hotkeyToVks(text) {
    const vks = [];
    for (const part of String(text || '').split('+')) {
        if (VK[part]) vks.push(VK[part]);
        else if (/^[A-Z]$/.test(part)) vks.push(part.charCodeAt(0));
        else return [];
    }
    return vks;
}

// What the overlay does, in the dev app's log only.
function devLog(...args) {
    if (!require('electron').app.isPackaged) console.log('[Overlay]', ...args);
}

function overlayAlive() {
    return !!state.overlayWindow && !state.overlayWindow.isDestroyed();
}

// Creates the window when the overlay is switched on (Settings > Game
// overlay); safe to call again. The hotkey is registered once it exists.
function ensureOverlay() {
    if (!state.config.overlayEnabled || overlayAlive() || creating) return;
    creating = true;
    const { createOverlayWindow } = require('./windows');
    // After Overwolf could not inject into the game, a plain window it is.
    const ow = state.overlayInjectionFailed ? null : state.owOverlayPackage || null;
    createOverlayWindow(ow, () => {
        creating = false;
        if (!state.config.overlayEnabled) return destroyOverlay(); // switched off meanwhile
        sendToOverlay('overlay-phase', state.gameflowPhase || 'None');
        setHotkey(state.config.overlayHotkey || 'Ctrl+Shift+H');
        showIfInGame();
        // Switched on, or the app started, during a game.
        if (state.gameflowPhase === 'InProgress') startPolling();
    });
}

// Switched off: the window and hotkey go away.
function destroyOverlay() {
    stopPolling();
    stopWatcher();
    if (overlayAlive()) state.overlayWindow.destroy();
    state.overlayWindow = null;
}

// The loading screen counts: it shows the players, as Porofessor does.
function inGame() {
    return state.gameflowPhase === 'InProgress' || state.gameflowPhase === 'GameStart';
}

// Whether the overlay should be on screen now.
function shouldShow() {
    if (!state.config.overlayEnabled || !overlayAlive() || !inGame()) return false;
    if (userHidden && !tabHeld) return false;
    if (state.overlayViaOverwolf) return true; // drawn inside the game only
    return gameInFront;
}

// The show-or-hide keys (overlay settings); the watcher restarts with them.
function setHotkey(text) {
    if (!hotkeyToVks(text).length) return;
    devLog('hotkey', text, watcher ? '(restarting the watch)' : '');
    hotkey = text;
    if (watcher) {
        stopWatcher();
        startWatcher();
    }
}

function applyVisibility() {
    if (!overlayAlive()) return;
    const win = state.overlayWindow;
    if (shouldShow()) {
        if (!win.isVisible?.()) {
            // showInactive keeps the keyboard and mouse with the game.
            if (typeof win.showInactive === 'function') win.showInactive();
            else win.show();
        }
    } else if (win.isVisible?.() !== false) {
        win.hide?.();
    }
}

// A game is running (any mode, practice tool included): ask Overwolf to get
// into it, or follow the foreground window in plain-window mode.
function showIfInGame() {
    if (!state.config.overlayEnabled || !overlayAlive() || !inGame()) return applyVisibility();
    const ow = state.owOverlayPackage;
    if (state.overlayViaOverwolf && !injected && ow && typeof ow.requestGameInjection === 'function') {
        Promise.resolve()
            .then(() => ow.requestGameInjection(state.LOL_GEP_GAME_ID))
            .catch((e) => {
                console.warn('[Overlay] requestGameInjection failed:', e?.message || e);
                useWindowFallback();
            });
    }
    startWatcher();
    applyVisibility();
}

// Overwolf's overlay is in the running game: no need to ask again, and a
// later "already injected" error must not replace the working window.
function markInjected() {
    injected = true;
    showIfInGame();
}

// Overwolf did not get into the game (its game service is missing or does
// not see the game): its window would stay invisible. Open the overlay as a
// plain always-on-top window instead (borderless or windowed game).
function useWindowFallback() {
    if (injected || state.overlayInjectionFailed || !state.config.overlayEnabled) return;
    state.overlayInjectionFailed = true;
    console.log('[Overlay] Using a plain window instead of Overwolf injection');
    if (overlayAlive()) state.overlayWindow.destroy();
    state.overlayWindow = null;
    creating = false;
    ensureOverlay();
}

// The hotkey hides and shows it; hidden stays hidden for the rest of the game.
function toggleByHotkey() {
    userHidden = !userHidden;
    applyVisibility();
}

// ── Foreground window and keys ──────────────────────────────────────────────

// "fg|<pid>|<name>" from game-input-watch.ps1.
function isGameInFront(line) {
    const name = String(line).split('|')[2] || '';
    return name.trim() === GAME_PROCESS;
}

function sendToOverlay(channel, data) {
    if (overlayAlive()) state.overlayWindow.webContents.send(channel, data);
}

// One line of game-input-watch.ps1.
function onWatchLine(line) {
    devLog('watch:', String(line).trim());
    const [kind, value] = String(line).trim().split('|');
    if (kind === 'fg') {
        gameInFront = isGameInFront(line);
        if (!gameInFront && tabHeld) {
            tabHeld = false;
            sendToOverlay('overlay-tab', false);
        }
    } else if (kind === 'tab') {
        // Only Tab pressed in the game; elsewhere it is someone else's key.
        const down = value === '1' && gameInFront;
        if (down === tabHeld) return;
        tabHeld = down;
        sendToOverlay('overlay-tab', down);
    } else if (kind === 'hotkey') {
        if (gameInFront) toggleByHotkey();
        return;
    }
    applyVisibility();
}

function startWatcher() {
    if (watcher) return;
    const script = path.join(state.RESOURCES_PATH, 'scripts', 'game-input-watch.ps1');
    try {
        watcher = childProcess.spawn('powershell.exe', [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
            '-ParentPid', String(process.pid), '-HotkeyKeys', hotkeyToVks(hotkey).join(','),
        ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) {
        console.warn('[Overlay] Foreground watch could not start:', e.message);
        gameInFront = true; // better shown over everything than never
        return;
    }
    // It must not keep the app (or a test run) alive on its own.
    watcher.unref?.();
    watcher.stdout?.unref?.();
    let buffer = '';
    watcher.stdout?.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const line of lines) if (line.trim()) onWatchLine(line);
    });
    // Only this run's child: a stopped one closes after the next has started.
    const child = watcher;
    child.on('error', (e) => {
        console.warn('[Overlay] Foreground watch failed:', e.message);
        if (watcher !== child) return;
        watcher = null;
        gameInFront = true;
        applyVisibility();
    });
    // Ended on its own (blocked by a policy, crashed): the overlay would never
    // learn that the game is in front, so it is shown during the whole game.
    child.on('close', () => {
        if (watcher !== child) return;
        watcher = null;
        gameInFront = true;
        applyVisibility();
    });
    devLog('watch started for', hotkey);
}

function stopWatcher() {
    if (watcher) {
        try { watcher.kill(); } catch { /* already gone */ }
    }
    watcher = null;
    gameInFront = false;
    // Its Tab release will not come any more: let go of the players peek now.
    if (tabHeld) sendToOverlay('overlay-tab', false);
    tabHeld = false;
}

// ── Live Client data ────────────────────────────────────────────────────────

// Live Client data (allgamedata) as GEP info updates.
function liveDataToGepUpdates(all) {
    if (!all || typeof all !== 'object') return [];
    const out = [{ feature: 'matchState', key: 'matchState', value: 'InProgress' }];
    const add = (key, value) => {
        if (value !== undefined && value !== null) out.push({ feature: 'live_client_data', key, value: JSON.stringify(value) });
    };
    add('game_data', all.gameData);
    add('active_player', all.activePlayer);
    add('all_players', Array.isArray(all.allPlayers) ? all.allPlayers : undefined);
    add('events', all.events);
    return out;
}

function markGepLive() {
    state.lastGepLiveAt = Date.now();
}

async function pollOnce() {
    if (!overlayAlive()) return stopPolling();
    if (Date.now() - (state.lastGepLiveAt || 0) < GEP_FRESH_MS) return;
    let all;
    try {
        all = await liveClient.liveClientGet('allgamedata');
    } catch {
        return; // still loading, or the game just ended
    }
    // The game may have ended while this was read; late data would restart the clock.
    if (!overlayAlive() || (state.gameflowPhase && !inGame())) return;
    for (const update of liveDataToGepUpdates(all)) state.overlayWindow.webContents.send('gep-info-update', update);
}

function startPolling() {
    if (pollTimer || !overlayAlive()) return;
    pollTimer = setInterval(pollOnce, POLL_MS);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
}

function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
}

// From the gameflow phase (lcu-events.js).
function onGameflowPhase(phase) {
    const wasInGame = inGame();
    state.gameflowPhase = phase;
    sendToOverlay('overlay-phase', phase);
    if (inGame()) {
        if (!wasInGame) userHidden = false; // a new game shows it again
        ensureOverlay();
        showIfInGame();
        if (phase === 'InProgress') startPolling();
    } else {
        injected = false;
        stopPolling();
        stopWatcher();
        applyVisibility();
        if (overlayAlive() && wasInGame) {
            state.overlayWindow.webContents.send('gep-info-update', { feature: 'matchState', key: 'matchState', value: 'EndOfGame' });
        }
    }
}

module.exports = {
    ensureOverlay, destroyOverlay, showIfInGame, toggleByHotkey,
    setHotkey, hotkeyToVks, onWatchLine, liveDataToGepUpdates, markGepLive, onGameflowPhase,
    markInjected, useWindowFallback, pollOnce, stopPolling,
};
