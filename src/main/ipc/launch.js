const { ipcMain, Notification } = require('electron');
const { t } = require('../services/i18n');
const path = require('path');
const fs   = require('fs');
const os   = require('os');
const axios = require('../services/http');
// Called as childProcess.spawn (not destructured) so tests can stand in a fake.
const childProcess = require('child_process');
const state = require('../state');
const { loadAccounts, updateAccounts } = require('../services/storage');
const { decrypt } = require('../services/encryption');
const { broadcastAccountsUpdate } = require('../windows');
const lcu = require('../lcu');
const riotSessions = require('../services/riot-sessions');
const accountStatus = require('../services/account-status');

// Everything that has to be gone before another account can sign in. Current
// Riot Client builds run their UI as "Riot Client.exe", older ones as
// RiotClientUx; LeagueClientUxRender is League's renderer process.
const CLIENT_PROCESS_NAMES = [
    'LeagueClient', 'LeagueClientUx', 'LeagueClientUxRender',
    'RiotClientServices', 'RiotClientUx', 'Riot Client',
    // Valorant goes with the Riot Client it was signed in through.
    'VALORANT-Win64-Shipping', 'VALORANT',
];
// The games the app starts: the Riot Client's product id, the process that
// shows the game came up, and its name in messages.
const GAMES = {
    lol:      { product: 'league_of_legends', process: 'LeagueClient', name: 'League' },
    valorant: { product: 'valorant', process: 'VALORANT-Win64-Shipping', name: 'Valorant' },
};
const gameOf = (launch) => GAMES[launch?.game] || GAMES.lol;
const LEAGUE_PROCESS_NAMES = ['LeagueClient', 'LeagueClientUx', 'LeagueClientUxRender'];

// Phases in which restarting the clients would throw the player out of a game.
const IN_GAME_PHASES = new Set(['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']);

// The kill command waits up to 10 s for the processes to exit; this is the
// outer bound for powershell.exe itself (start-up included).
const POWERSHELL_TIMEOUT_MS = 20000;
// After login.ps1 saw LeagueClient start, the LCU lockfile poll (every 5 s in
// main.js) plus the client's own boot can take a while before
// /lol-login/v1/session answers.
const SESSION_CHECK_TIMEOUT_MS = 60000;
const SESSION_CHECK_INTERVAL_MS = 1000;

// The Riot Client's certificate ("rclient", for localhost and 127.0.0.1) is
// signed by Riot's root.
const riotClientAgent = require('../services/riot-tls').riotAgent();

// After the sign-in, how often League is asked to start (when it has not come
// up yet) and how long that is tried before login.ps1's own fallback is left.
const LEAGUE_START_RETRY_MS = 12000;
const LEAGUE_START_MAX_TRIES = 3;
const LEAGUE_START_TIMEOUT_MS = 90000;
const AUTH_POLL_MS = 1000;
// How long a restored sign-in may take before the password is typed instead,
// and how long the user has to sign in by hand (Sign in in the account panel).
const SIGNIN_TIMEOUTS = { saved: 25000, starting: 60000, manual: 180000 };

function send(channel, ...args) {
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send(channel, ...args);
    }
}

// The vault gate lives in services/vault.js (required lazily: it requires
// storage, which requires this module's dependencies).
function isVaultLocked() {
    return require('../services/vault').isVaultLocked();
}

function sameUsername(a, b) {
    return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function later(ms, fn) {
    const t = setTimeout(fn, ms);
    if (typeof t?.unref === 'function') t.unref();
    return t;
}

const sleep = (ms) => new Promise(r => later(ms, r));

// Riot's own record of where the Riot Client lives (written by its installer),
// so non-standard installs (Steam library, custom drives) are found reliably.
function riotClientFromInstallsJson() {
    try {
        const file = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Riot Games', 'RiotClientInstalls.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const leagueDir = path.dirname(state.config.lolPath || '').replace(/\\/g, '/').toLowerCase();
        const associated = Object.entries(data.associated_client || {})
            .find(([dir]) => dir.replace(/\/$/, '').toLowerCase() === leagueDir)?.[1];
        return [associated, data.rc_live, data.rc_default].filter(Boolean).map(p => path.normalize(p));
    } catch {
        return [];
    }
}

function discoverRiotClientPath() {
    const base = path.dirname(path.dirname(state.config.lolPath));
    const candidates = [
        ...riotClientFromInstallsJson(),
        path.join(base, 'Riot Client', 'RiotClientServices.exe'),
        'C:\\Riot Games\\Riot Client\\RiotClientServices.exe',
        'D:\\Riot Games\\Riot Client\\RiotClientServices.exe',
        ...['E', 'F', 'G'].map(d => `${d}:\\Riot Games\\Riot Client\\RiotClientServices.exe`),
    ];
    return candidates.find(p => fs.existsSync(p)) || null;
}

// Stops the processes, then waits (up to 10 s) until they are really gone, so
// the new Riot Client never starts next to a dying one whose window the login
// script could pick. With graceMs, first gives them that long to exit on their
// own (after askClientsToQuit()), and force-stops only what is left.
function killProcessesCommand(names, graceMs = 0) {
    const list = names.map(n => `'${n}'`).join(',');
    const grace = Math.max(0, Math.ceil(graceMs / 250));
    return `$n = @(${list}); `
        + (grace ? `for ($i = 0; $i -lt ${grace} -and (Get-Process -Name $n -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }; ` : '')
        + 'Get-Process -Name $n -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; '
        + 'for ($i = 0; $i -lt 40 -and (Get-Process -Name $n -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }';
}

// Runs a PowerShell command without a console window and resolves with its
// exit code (null if it could not start or hung). Never rejects: a failed
// spawn used to be an unhandled 'error' event that crashed the main process.
function runPowerShell(command) {
    return new Promise((resolve) => {
        let child;
        try {
            child = childProcess.spawn('powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', command],
                { windowsHide: true, stdio: 'ignore' });
        } catch (e) {
            console.error('[Launch] powershell.exe could not start:', e.message);
            resolve(null);
            return;
        }
        const timer = later(POWERSHELL_TIMEOUT_MS, () => resolve(null));
        child.once('error', (e) => {
            clearTimeout(timer);
            console.error('[Launch] powershell.exe failed:', e.message);
            resolve(null);
        });
        child.once('close', (code) => {
            clearTimeout(timer);
            resolve(code);
        });
    });
}

// Launches the exe directly (no shell) instead of building a `powershell -Command`
// string: riotClientPath/lolPath are derived from user/config-supplied paths,
// and interpolating them into a shell command string is a command-injection
// vector (a path containing `"; ...` would execute arbitrary commands).
// Returns false when there is nothing to start; onError gets async spawn failures.
function launchClient(riotClientPath, onError = () => {}, product = GAMES.lol.product) {
    let target = null;
    let args = [];
    if (riotClientPath) {
        target = riotClientPath;
        args = [`--launch-product=${product}`, '--launch-patchline=live'];
    } else if (product === GAMES.lol.product && state.config.lolPath && fs.existsSync(state.config.lolPath)) {
        target = state.config.lolPath;
    }
    if (!target) return false;
    try {
        const child = childProcess.spawn(target, args, { detached: true, stdio: 'ignore' });
        child.on('error', (e) => {
            console.error('[Launch] Could not start', target, e.message);
            onError(e);
        });
        child.unref();
    } catch (e) {
        console.error('[Launch] Could not start', target, e.message);
        onError(e);
    }
    return true;
}

// Maps one line of login.ps1 output to a progress update, or null for lines
// that are not a progress step (debug output, errors: those are reported
// through the exit code instead of as "Logging in...").
function statusForLine(line, game = 'League') {
    if (line.includes('Waiting for Riot Client'))   return { message: 'Waiting for the Riot Client window...', progress: 55 };
    if (line.includes('Found window'))              return { message: 'Client found, entering login...', progress: 65 };
    if (line.includes('Credentials submitted'))     return { message: `Waiting for ${game} to start...`, progress: 80 };
    if (line.includes('Polling for the game'))      return { message: `Waiting for ${game} to start...`, progress: 82 };
    if (line.includes('Launch triggered'))          return { message: `Launching ${game}...`, progress: 88 };
    if (line.includes('Game client detected'))      return { message: `${game} is starting...`, progress: 95 };
    return null;
}

// stdout 'data' chunks can hold several lines or half of one.
function createLineSplitter() {
    let buffer = '';
    return (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        return lines.map(l => l.trim()).filter(Boolean);
    };
}

// Compares the account the League client is signed in with against the one
// that was launched. ok: null means the session could not be read.
function verifyLoggedInAccount(expectedUsername, session) {
    const actual = session?.username;
    if (!actual) return { ok: null };
    if (sameUsername(actual, expectedUsername)) return { ok: true };
    return { ok: false, actual };
}

function riotClientLockfilePath() {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Riot Games', 'Riot Client', 'Config', 'lockfile');
}

// How long the clients get to exit after askClientsToQuit() before they are
// force-stopped.
const QUIT_GRACE_MS = 4000;

// Asks the League client and the Riot Client to quit through their local
// APIs (process-control, documented by the community, not by Riot), so they
// shut down cleanly and write their settings and sign-in. Returns true when
// at least one was asked. Valorant has no such call; it is stopped with the
// Riot Client or force-stopped after the grace time.
async function askClientsToQuit() {
    const lcu = require('../lcu');
    const asks = [];
    if (lcu.connected) {
        asks.push(lcu.request('POST', '/process-control/v1/process/quit', null, { timeout: 2000 }).then(() => true, () => false));
    }
    asks.push(riotClientRequest('POST', '/process-control/v1/process/quit').then((res) => !!res, () => false));
    return (await Promise.all(asks)).some(Boolean);
}

// Closes the given clients: asks them to quit, gives them QUIT_GRACE_MS, then
// force-stops what is left. Resolves with powershell's exit code.
async function closeClients(names) {
    const asked = await askClientsToQuit().catch(() => false);
    return runPowerShell(killProcessesCommand(names, asked ? QUIT_GRACE_MS : 0));
}

// A request to the Riot Client's local API (port and password from its
// lockfile). Throws like axios; null when the client is not running.
async function riotClientRequest(method, endpoint, data) {
    let parts;
    try {
        parts = fs.readFileSync(riotClientLockfilePath(), 'utf8').trim().split(':');
    } catch {
        return null;
    }
    const [, , port, password, protocol] = parts;
    if (!port || !password) return null;
    const scheme = protocol === 'http' ? 'http' : 'https';
    return axios({
        method,
        url: `${scheme}://127.0.0.1:${port}${endpoint}`,
        auth: { username: 'riot', password },
        httpsAgent: riotClientAgent,
        timeout: 3000,
        ...(data === undefined ? {} : { data }),
    });
}

// Asks the Riot Client's local API whether someone is signed in:
// 'signed-in', 'signed-out', or 'unknown' when the client is not reachable.
async function riotClientAuthState() {
    try {
        const res = await riotClientRequest('GET', '/rso-auth/v1/authorization');
        return res ? 'signed-in' : 'unknown';
    } catch (e) {
        return e.response?.status === 404 ? 'signed-out' : 'unknown';
    }
}

// Starts a game the way the Riot Client's Play button does.
async function riotClientStartProduct(product = GAMES.lol.product) {
    try {
        return !!(await riotClientRequest('POST', `/product-launcher/v1/products/${product}/patchlines/live`));
    } catch (e) {
        console.log(`[Launch] Riot Client did not start ${product}:`, e.response?.status || e.message);
        return false;
    }
}

function riotClientStartLeague() {
    return riotClientStartProduct(GAMES.lol.product);
}

// The Riot account signed into the Riot Client: { username, info } or null.
async function riotClientUser() {
    try {
        const info = accountStatus.decodeUserInfo((await riotClientRequest('GET', '/riot-client-auth/v1/userinfo'))?.data);
        const username = info?.username || info?.preferred_username || info?.acct?.username || '';
        return info ? { username: String(username), info } : null;
    } catch {
        return null;
    }
}

// Whether the Riot Client reports a running Valorant session.
async function valorantRunning() {
    try {
        const sessions = (await riotClientRequest('GET', '/product-session/v1/external-sessions'))?.data;
        return !!sessions && Object.values(sessions).some((s) => s?.productId === GAMES.valorant.product);
    } catch {
        return false;
    }
}

// True when the Riot Client is open on its sign-in page (nobody signed in) and
// no game runs: a launch can then use that window instead of closing the
// client and starting it again (#17).
async function riotClientOnSignInPage() {
    if (lcu.connected || await valorantRunning()) return false;
    return await riotClientAuthState() === 'signed-out';
}

// After the credentials are in, the Riot Client often stays on its home page
// instead of starting League (its --launch-product start is unreliable once
// the sign-in takes a moment). As soon as it reports a signed-in player, ask
// it to start League, and again while League has not come up. Ends when
// login.ps1 sees League (the script exits), on cancel, or after the timeout.
// Nothing is asked before the sign-in finished, so a verification code or a
// captcha is never interrupted.
async function startLeagueAfterSignIn(launch) {
    const deadline = Date.now() + LEAGUE_START_TIMEOUT_MS;
    let tries = 0;
    let lastTry = 0;
    while (isCurrent(launch) && launch.child && Date.now() < deadline && tries < LEAGUE_START_MAX_TRIES) {
        if (Date.now() - lastTry >= LEAGUE_START_RETRY_MS && await riotClientAuthState() === 'signed-in') {
            if (!isCurrent(launch) || !launch.child) return;
            if (!launch.banChecked) {
                launch.banChecked = true;
                if (await checkBan(launch)) return;
            }
            lastTry = Date.now();
            tries++;
            if (await riotClientStartProduct(gameOf(launch).product)) status(launch, `Launching ${gameOf(launch).name}...`, 88);
        }
        await sleep(AUTH_POLL_MS);
    }
}

// ── Launch state ────────────────────────────────────────────────────────────
// One launch at a time. Every step after an await re-checks that its launch is
// still the active one, so Cancel works in every phase and a cancelled flow
// never spawns the login script or types credentials.
let launchSeq = 0;
let activeLaunch = null; // { seq, username, label, child, hidWindow, progress }

function isCurrent(launch) {
    return activeLaunch === launch;
}

function isLaunchInProgress() {
    return activeLaunch !== null;
}

// True while a launch has hidden the main window (minimize on launch), so the
// window's first ready-to-show does not bring it back.
function isWindowHiddenByLaunch() {
    return !!activeLaunch?.hidWindow;
}

function status(launch, message, progress, extra = {}) {
    if (!isCurrent(launch)) return;
    // Progress never goes backwards within one launch.
    launch.progress = Math.max(launch.progress, progress);
    send('login-status', { message, progress: launch.progress, ...extra });
}

// Clears the overlay after a finished launch unless a newer one started since.
function clearStatusLater(ms) {
    const seq = launchSeq;
    later(ms, () => {
        if (launchSeq === seq && !activeLaunch) send('login-status', null);
    });
}

function notify(title, body) {
    try {
        const n = new Notification({
            title: t(title),
            body: t(body),
            icon: path.join(__dirname, '../../renderer/assets/logo.png'),
        });
        n.on('click', showMainWindow);
        n.show();
    } catch { /* notifications may not be supported in this environment */ }
}

function showMainWindow() {
    require('../windows').showMainWindow();
}

// Brings the window back for a message the user has to see (minimize on
// launch would otherwise leave it hidden), with a notification if it was hidden.
function revealWindow(title, message) {
    const win = state.mainWindow;
    if (!win || win.isDestroyed()) return;
    const wasHidden = !win.isVisible();
    showMainWindow();
    if (wasHidden) notify(title, message);
}

function fail(launch, message, kind) {
    if (!isCurrent(launch)) return;
    activeLaunch = null;
    if (launch.child) {
        try { launch.child.kill(); } catch { /* already gone */ }
    }
    send('login-status', { message, progress: 0, error: true, kind });
    revealWindow('Login did not complete', message);
    clearStatusLater(5000);
}

function succeed(launch, message) {
    if (!isCurrent(launch)) return;
    send('login-status', { message, progress: 100, kind: 'done' });
    activeLaunch = null;
    clearStatusLater(3000);
}

// Polls the League client for the signed-in account until it answers, the
// launch is cancelled, or the timeout passes (then null).
async function waitForSession(launch) {
    const deadline = Date.now() + SESSION_CHECK_TIMEOUT_MS;
    while (isCurrent(launch) && Date.now() < deadline) {
        if (lcu.connected) {
            const session = await lcu.request('GET', '/lol-login/v1/session', null, { timeout: 3000 });
            if (session?.username) return session;
        }
        await sleep(SESSION_CHECK_INTERVAL_MS);
    }
    return null;
}

const NEEDS_ACTION_MESSAGES = {
    'signed-out': 'Sign-in did not complete. Check the Riot Client: wrong password, a verification code or a captcha?',
    'signed-in':  'Signed in, but League did not start. Click Play in the Riot Client.',
    'unknown':    'League did not start. Finish signing in or click Play in the Riot Client.',
};

async function onLoginScriptExit(launch, code, signal) {
    if (!isCurrent(launch)) return; // cancelled: the user already got login-status null
    launch.child = null;

    // The already open Riot Client had no window to type into (closed to the
    // tray): do the usual restart instead.
    if (code === 6 && launch.restart) {
        const restart = launch.restart;
        launch.restart = null;
        await restart();
        return;
    }

    if (code === 0) {
        status(launch, 'Checking the signed-in account...', 98);
        const check = verifyLoggedInAccount(launch.username, launch.game === 'valorant'
            ? await riotClientUser()
            : await waitForSession(launch));
        if (!isCurrent(launch)) return;
        if (check.ok === false) {
            fail(launch, `Signed in as ${check.actual}, not ${launch.label}. Sign out in the Riot Client and try again.`, 'wrong-account');
            return;
        }
        if (check.ok) riotSessions.captureSignIn(launch.username);
        succeed(launch, 'Done!');
        notify(`${gameOf(launch).name} Launched!`, `${launch.label} is ready to play.`);
        afterValorantSignIn(launch);
        return;
    }

    // League never came up: wrong password, 2FA, captcha, or keystrokes that
    // reached the client before its UI was ready all end here.
    if (code === 3) {
        const auth = await riotClientAuthState();
        fail(launch, NEEDS_ACTION_MESSAGES[auth] || NEEDS_ACTION_MESSAGES.unknown, 'needs-action');
        return;
    }

    let message;
    if (code === 1) message = 'The Riot Client window did not appear. Start the Riot Client and try again.';
    else if (code === 2) message = 'Could not bring the Riot Client window to the front. Click it and try again.';
    else if (code === 5) message = 'The login stopped because of an unexpected error. Try again; details are in %TEMP%\\leaguelogin_debug.txt.';
    else if (code === null) message = `The login was interrupted${signal ? ` (${signal})` : ''}. Try again.`;
    else message = 'Login failed. Check the Riot Client window and try again.';
    fail(launch, message, 'failed');
}

// Once the Riot Client is signed in: reads whether the account is banned,
// stores it for the list, and stops the launch while a ban runs (League
// would only show its ban screen). Returns true when the launch stopped.
async function checkBan(launch) {
    let info;
    try {
        info = (await riotClientRequest('GET', '/riot-client-auth/v1/userinfo'))?.data;
    } catch {
        return false; // no user info: nothing known, the launch goes on
    }
    const valorant = launch.game === 'valorant';
    const ban = accountStatus.parseBan(info, valorant ? ['valorant', 'riot'] : undefined);
    if (ban === undefined || !isCurrent(launch)) return false;
    // The list shows League bans; a Valorant ban only stops this launch.
    if (!valorant) {
        accountStatus.recordBan(launch.username, ban);
        broadcastAccountsUpdate();
    }
    if (!ban || (!ban.permanent && ban.until <= Date.now())) return false;
    fail(launch, ban.permanent
        ? `${launch.label} is permanently banned.`
        : `${launch.label} is suspended until ${new Date(ban.until).toLocaleString()}.`, 'banned');
    return true;
}

// Waits until the Riot Client reports a signed-in player, the launch is
// cancelled or the time is up. Returns true when signed in.
async function waitForSignIn(launch, timeoutMs, { stopWhenSignedOut = false } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (isCurrent(launch) && Date.now() < deadline) {
        const auth = await riotClientAuthState();
        if (auth === 'signed-in') return true;
        if (stopWhenSignedOut && auth === 'signed-out') return false;
        await sleep(AUTH_POLL_MS);
    }
    return false;
}

// Valorant has no League client to ask: the Riot Client says who is signed
// in, and its session list shows when Valorant is up. Polls until then, the
// launch is cancelled or the timeout passes (false).
async function waitForValorant(launch) {
    const deadline = Date.now() + SESSION_CHECK_TIMEOUT_MS;
    while (isCurrent(launch) && Date.now() < deadline) {
        if (await valorantRunning()) return true;
        await sleep(SESSION_CHECK_INTERVAL_MS);
    }
    return false;
}

// After a Valorant sign-in: read rank, store, wallet and inventory in the
// background; nothing waits for it.
function afterValorantSignIn(launch) {
    if (launch.game !== 'valorant') return;
    require('../services/valorant').captureForAccount(launch.username)
        .then((ok) => { if (ok) broadcastAccountsUpdate(); })
        .catch((e) => console.log('[Valorant] Capture after sign-in skipped:', e.message));
}

async function finishSignedInValorant(launch) {
    status(launch, 'Launching Valorant...', 88);
    await riotClientStartProduct(GAMES.valorant.product);
    const check = verifyLoggedInAccount(launch.username, await riotClientUser());
    if (!isCurrent(launch)) return;
    if (check.ok === false) {
        riotSessions.forgetSignIn(launch.username);
        fail(launch, `Signed in as ${check.actual}, not ${launch.label}. Sign out in the Riot Client and try again.`, 'wrong-account');
        return;
    }
    let up = await waitForValorant(launch);
    if (!up && isCurrent(launch)) {
        await riotClientStartProduct(GAMES.valorant.product);
        up = await waitForValorant(launch);
    }
    if (!isCurrent(launch)) return;
    if (!up) {
        fail(launch, 'Signed in, but Valorant did not start. Click Play in the Riot Client.', 'needs-action');
        return;
    }
    const kept = riotSessions.captureSignIn(launch.username);
    succeed(launch, launch.manual && !kept
        ? 'Signed in. "Stay signed in" was not ticked, so the password is typed next time.'
        : 'Done!');
    notify('Valorant Launched!', `${launch.label} is ready to play.`);
    afterValorantSignIn(launch);
}

// After a sign-in without typing: start League, check the account in the
// League client and keep the (refreshed) sign-in for next time.
async function finishSignedIn(launch) {
    if (await checkBan(launch)) return;
    if (launch.game === 'valorant') return finishSignedInValorant(launch);
    status(launch, 'Launching League...', 88);
    await riotClientStartLeague();
    let session = null;
    for (let i = 0; i < 2 && isCurrent(launch) && !session; i++) {
        session = await waitForSession(launch);
        if (!session && isCurrent(launch)) await riotClientStartLeague();
    }
    if (!isCurrent(launch)) return;
    const check = verifyLoggedInAccount(launch.username, session);
    if (check.ok === false) {
        // The saved sign-in belongs to someone else: never use it again.
        riotSessions.forgetSignIn(launch.username);
        fail(launch, `Signed in as ${check.actual}, not ${launch.label}. Sign out in the Riot Client and try again.`, 'wrong-account');
        return;
    }
    if (check.ok === null) {
        fail(launch, NEEDS_ACTION_MESSAGES['signed-in'], 'needs-action');
        return;
    }
    const kept = riotSessions.captureSignIn(launch.username);
    succeed(launch, launch.manual && !kept
        ? 'Signed in. "Stay signed in" was not ticked, so the password is typed next time.'
        : 'Done!');
    notify('League Launched!', `${launch.label} is ready to play.`);
}

// The Riot Client starts with this account's saved sign-in. When it is not
// signed in after a short wait (the sign-in expired or was revoked), the
// saved copy is dropped and the password is typed instead.
async function signInWithSaved(launch, account, password, riotClientPath, notBefore) {
    status(launch, 'Signing in with the saved sign-in...', 60);
    if (await waitForSignIn(launch, SIGNIN_TIMEOUTS.saved)) {
        await finishSignedIn(launch);
        return;
    }
    if (!isCurrent(launch)) return;
    // Still starting or updating itself: that says nothing about the saved
    // sign-in, so wait on and keep it.
    if (await riotClientAuthState() !== 'signed-out') {
        status(launch, 'The Riot Client is still starting...', 60);
        if (await waitForSignIn(launch, SIGNIN_TIMEOUTS.starting, { stopWhenSignedOut: true })) {
            await finishSignedIn(launch);
            return;
        }
        if (!isCurrent(launch)) return;
        if (await riotClientAuthState() !== 'signed-out') {
            fail(launch, 'The Riot Client did not finish starting. Try again once it is open.', 'needs-action');
            return;
        }
    }
    riotSessions.forgetSignIn(launch.username);
    if (!password) {
        fail(launch, 'The saved sign-in expired. Click Sign in in the account panel, or save the password for this account.', 'needs-action');
        return;
    }
    status(launch, 'The saved sign-in expired. Typing the password...', 62);
    startLoginScript(launch, account, password, riotClientPath, notBefore);
}

// Sign in (account panel): the user signs in in the Riot Client (with "Stay signed
// in" ticked); the app starts League and keeps that sign-in for next time.
async function signInByHand(launch) {
    status(launch, 'Sign in to this account in the Riot Client and tick "Stay signed in".', 55);
    if (await waitForSignIn(launch, SIGNIN_TIMEOUTS.manual)) {
        await finishSignedIn(launch);
        return;
    }
    if (isCurrent(launch)) fail(launch, 'No sign-in in the Riot Client. Try again when you are ready.', 'needs-action');
}

function startLoginScript(launch, account, password, riotClientPath, notBefore, { existingWindow = false } = {}) {
    const loginScriptPath = path.join(state.RESOURCES_PATH, 'scripts', 'login.ps1');

    // Password is sent over stdin rather than as a command-line argument:
    // process argv is readable by other local processes/users for the life of
    // the child (e.g. Task Manager's "Command line" column). Base64 because
    // Windows PowerShell decodes console input with the OEM code page, which
    // garbled every non-ASCII character (ä, ß, €).
    const child = childProcess.spawn('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', loginScriptPath,
        '-Username', account.username,
        '-RiotClientPath', riotClientPath || '',
        '-NotBefore', String(notBefore),
        '-Product', gameOf(launch).product,
        '-GameProcess', gameOf(launch).process,
        // Ticked, the sign-in is kept (riotSessions.captureSignIn) and the
        // next launch of this account skips typing.
        ...(state.config.staySignedIn !== false ? ['-StaySignedIn'] : []),
        ...(existingWindow ? ['-ExistingWindow'] : []),
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    launch.child = child;

    child.on('error', (e) => {
        console.error('[Launch] Login script failed to start:', e.message);
        fail(launch, 'The login script could not start (powershell.exe). Try again.', 'failed');
    });
    child.stdin.on('error', (e) => console.error('[Launch] Login script stdin:', e.message));
    child.stdin.write(Buffer.from(password, 'utf8').toString('base64') + '\n');
    child.stdin.end();

    const splitLines = createLineSplitter();
    child.stdout.on('data', (data) => {
        for (const line of splitLines(data)) {
            console.log('[Login Script]:', line);
            const step = statusForLine(line, gameOf(launch).name);
            if (step && step.progress >= launch.progress) status(launch, step.message, step.progress);
            if (line.includes('Credentials submitted') && !launch.startingLeague) {
                launch.startingLeague = true;
                startLeagueAfterSignIn(launch).catch(e => console.log('[Launch] League start after sign-in:', e.message));
            }
        }
    });
    child.stderr.on('data', (data) => {
        console.error('[Login Script stderr]:', data.toString());
    });
    child.on('close', (code, signal) => {
        onLoginScriptExit(launch, code, signal)
            .catch(e => fail(launch, `Login failed: ${e.message}`, 'failed'));
    });
}

const CANCELLED = Object.freeze({ success: false, cancelled: true });

// Closes the games and the Riot Client, starts the client again and signs in:
// with the saved sign-in, by hand (Sign in) or by typing the password.
async function restartAndSignIn(launch, account, password) {
    const manual = launch.manual;
    status(launch, 'Closing the games and the Riot Client...', 10);
    await closeClients(CLIENT_PROCESS_NAMES);
    if (!isCurrent(launch)) return CANCELLED;

    // The Riot Client reads its kept sign-in at start: put this account's
    // in place (or clear another account's) while it is closed.
    const restored = riotSessions.restoreSignIn(manual ? null : account.username);

    status(launch, 'Launching Riot Client...', 30);
    const riotClientPath = discoverRiotClientPath();
    // The login script only accepts Riot Client windows created after this
    // point, never one that survived the kill above.
    const notBefore = Date.now();
    const started = launchClient(riotClientPath, (e) =>
        fail(launch, `Could not start the Riot Client (${e.code || e.message}).`, 'failed'), gameOf(launch).product);
    if (!started) {
        const message = launch.game === 'valorant'
            ? 'Could not find the Riot Client. Install Valorant or start the Riot Client once.'
            : 'Could not find the Riot Client or League of Legends. Set the path in Settings.';
        fail(launch, message, 'failed');
        return { success: false, message, reported: true };
    }

    if (manual) {
        signInByHand(launch).catch(e => fail(launch, `Login failed: ${e.message}`, 'failed'));
    } else if (restored) {
        signInWithSaved(launch, account, password, riotClientPath, notBefore)
            .catch(e => fail(launch, `Login failed: ${e.message}`, 'failed'));
    } else {
        status(launch, 'Waiting for the Riot Client window...', 50);
        startLoginScript(launch, account, password, riotClientPath, notBefore);
    }
    return { success: true };
}

async function executeAccountLaunch(username, opts = {}) {
    if (isVaultLocked()) return { success: false, locked: true, message: 'Vault is locked' };
    if (activeLaunch) return { success: false, busy: true, message: 'A launch is already in progress' };

    const accounts = loadAccounts();
    const idx = accounts.findIndex(a => a.username === username);
    if (idx < 0) return { success: false, message: 'Account not found' };
    const account = accounts[idx];

    // Checked before hiding the window: with minimizeOnLaunch on, failing
    // after the hide left the user with no visible window or error.
    const manual = !!opts.manual;
    const password = decrypt(account.password);
    if (!password && !manual && !riotSessions.hasSignIn(account.username)) {
        // Usually means this password was encrypted under a key tied to
        // machine state that's since changed (e.g. a Windows update removing
        // wmic): the ciphertext can't be recovered, but re-saving the
        // password re-encrypts it under the current key.
        return { success: false, message: 'Saved password could not be read (often after a Windows update). Edit this account, re-enter its password and try again.' };
    }

    const launch = {
        seq: ++launchSeq,
        username: account.username,
        label: account.label || account.username,
        child: null,
        hidWindow: false,
        progress: 0,
        manual,
        // Which game Play starts: the one picked in the top bar, or League.
        game: GAMES[opts.game] ? opts.game : (GAMES[state.config.game] ? state.config.game : 'lol'),
    };
    // Claimed before the first await: a second launch (tray, jump list,
    // another click) now gets `busy` instead of running in parallel and
    // typing a second account into the same Riot Client.
    activeLaunch = launch;

    try {
        // Valorant: already running for this account, nothing to do.
        if (launch.game === 'valorant' && await valorantRunning()) {
            const user = await riotClientUser();
            if (!isCurrent(launch)) return CANCELLED;
            if (sameUsername(user?.username, account.username)) {
                updateAccounts((fresh) => {
                    const current = fresh.find(a => sameUsername(a.username, account.username));
                    if (!current) return false;
                    current.lastUsed = Date.now();
                });
                broadcastAccountsUpdate();
                send('launch-account-info', accountMeta(account));
                succeed(launch, 'Already logged in!');
                afterValorantSignIn(launch);
                return { success: true };
            }
        }
        if (lcu.connected) {
            const [session, phase] = await Promise.all([
                lcu.request('GET', '/lol-login/v1/session', null, { timeout: 3000 }),
                lcu.request('GET', '/lol-gameflow/v1/gameflow-phase', null, { timeout: 3000 }),
            ]);
            if (!isCurrent(launch)) return CANCELLED;
            if (launch.game === 'lol' && sameUsername(session?.username, account.username)) {
                updateAccounts((fresh) => {
                    const current = fresh.find(a => sameUsername(a.username, account.username));
                    if (!current) return false;
                    current.lastUsed = Date.now();
                });
                broadcastAccountsUpdate();
                send('launch-account-info', accountMeta(account));
                succeed(launch, 'Already logged in!');
                return { success: true };
            }
            if (IN_GAME_PHASES.has(phase) && !opts.confirmed) {
                activeLaunch = null;
                return { success: false, needsConfirm: true, message: 'You are in a game. Launching another account closes League.' };
            }
            // The signed-in account's sign-in is the freshest copy there is:
            // keep it before the clients close (only for saved accounts).
            if (session?.username && accounts.some(a => sameUsername(a.username, session.username))) {
                riotSessions.captureSignIn(session.username);
            }
        }
        // Launching closes Valorant too: ask during a match or agent select,
        // or when the Riot Client does not say where the player is.
        if (!opts.confirmed && await valorantRunning()) {
            const loop = await require('../services/valorant').valorantLoopState();
            if (!isCurrent(launch)) return CANCELLED;
            if (loop !== 'MENUS') {
                activeLaunch = null;
                return { success: false, needsConfirm: true, message: 'Valorant is running. Launching another account closes it.' };
            }
        }
        if (!isCurrent(launch)) return CANCELLED;

        updateAccounts((fresh) => {
            const current = fresh.find(a => sameUsername(a.username, account.username));
            if (!current) return false; // deleted meanwhile: don't bring it back
            current.lastUsed = Date.now();
        });
        broadcastAccountsUpdate();
        send('launch-account-info', accountMeta(account));

        if (account.minimizeOnLaunch && state.mainWindow && !state.mainWindow.isDestroyed()) {
            state.mainWindow.hide();
            launch.hidWindow = true;
        }
        // Already on the sign-in page: sign in there instead of closing the
        // client. Not for a saved sign-in, which the client only reads when
        // it starts.
        const usesSavedSignIn = !manual && riotSessions.hasSignIn(account.username);
        if (!usesSavedSignIn && await riotClientOnSignInPage()) {
            if (!isCurrent(launch)) return CANCELLED;
            if (manual) {
                signInByHand(launch).catch(e => fail(launch, `Login failed: ${e.message}`, 'failed'));
                return { success: true };
            }
            launch.restart = () => restartAndSignIn(launch, account, password)
                .catch(e => fail(launch, `Login failed: ${e.message}`, 'failed'));
            status(launch, 'The Riot Client is already open. Signing in...', 50);
            startLoginScript(launch, account, password, discoverRiotClientPath(), 0, { existingWindow: true });
            return { success: true };
        }
        if (!isCurrent(launch)) return CANCELLED;
        return await restartAndSignIn(launch, account, password);
    } catch (e) {
        console.error('[Launch] Unexpected error:', e);
        const message = `Launch failed: ${e.message}`;
        const wasCurrent = isCurrent(launch);
        fail(launch, message, 'failed');
        return { success: false, message, reported: wasCurrent };
    }
}

function accountMeta(account) {
    return {
        label:    account.label || account.username,
        username: account.username,
        region:   (account.region || '').toUpperCase(),
    };
}

function cancelLaunch() {
    const launch = activeLaunch;
    if (!launch) return { success: false, message: 'No launch in progress' };
    activeLaunch = null;
    if (launch.child) {
        try { launch.child.kill(); } catch { /* already gone */ }
    }
    send('login-status', null);
    return { success: true };
}

// Tray, jump list and `--launch=`: no renderer is waiting on the result, so
// the window (lock screen, error) is shown here instead.
async function launchFromOutside(username) {
    if (isVaultLocked()) {
        showMainWindow();
        return { success: false, locked: true, message: 'Vault is locked' };
    }
    const win = state.mainWindow;
    const wasHidden = !!win && !win.isDestroyed() && !win.isVisible();
    const account = loadAccounts().find(a => a.username === username);
    if (!account?.minimizeOnLaunch) showMainWindow();

    const res = await executeAccountLaunch(username);
    if (res.busy) {
        showMainWindow(); // the running launch's progress is on screen
    } else if (!res.success && !res.cancelled && !res.reported) {
        send('login-status', { message: res.message, progress: 0, error: true, kind: 'failed' });
        clearStatusLater(5000);
        showMainWindow();
        if (wasHidden) notify('Could not launch', res.message);
    }
    return res;
}

function register() {
    ipcMain.handle('launch-account', (event, username, opts) =>
        executeAccountLaunch(username, {
            confirmed: !!opts?.confirmed,
            manual: !!opts?.manual,
            game: opts?.game === 'valorant' || opts?.game === 'lol' ? opts.game : undefined,
        }));

    // Plain "open the client" for the Live page's empty state: no account
    // login, just gets League/Riot Client running so the LCU can connect.
    ipcMain.handle('launch-league-client', () => {
        if (launchClient(discoverRiotClientPath())) return { success: true };
        return { success: false, message: 'Could not find Riot Client or League of Legends. Set the path in Settings.' };
    });

    ipcMain.handle('cancel-launch', () => cancelLaunch());

    // The signed-in login name is account data: hidden while the vault is locked.
    ipcMain.handle('get-current-account', () => (isVaultLocked() ? null : state.currentAccount?.username ?? null));
}

module.exports = {
    register,
    executeAccountLaunch,
    launchFromOutside,
    cancelLaunch,
    isLaunchInProgress,
    isWindowHiddenByLaunch,
    isVaultLocked,
    riotClientFromInstallsJson,
    riotClientRequest,
    riotClientUser,
    valorantRunning,
    GAMES,
    statusForLine,
    verifyLoggedInAccount,
    killProcessesCommand,
    closeClients,
    runPowerShell,
    CLIENT_PROCESS_NAMES,
    LEAGUE_PROCESS_NAMES,
    SIGNIN_TIMEOUTS,
};
