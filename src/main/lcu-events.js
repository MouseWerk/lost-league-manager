const { Notification } = require('electron');
const { t } = require('./services/i18n');
const path  = require('path');
const lcu   = require('./lcu');
const state = require('./state');
const { appLog } = require('./services/app-log');
const discordRpc = require('./services/discord-rpc');
const accountStatus = require('./services/account-status');
const collection = require('./services/collection');
const isVaultLocked = () => require('./services/vault').isVaultLocked();

// The login/summoner endpoints 404 for a few seconds while the client boots.
// Each retry waits for the path's next event, or BOOT_RETRY_MS at most.
const BOOT_RETRIES = 6;
const BOOT_RETRY_MS = 5000;

const GAME_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect']);

// The client paths onEvent() acts on: only these are passed on, instead
// of every event the client sends (thousands in champ select).
const EVENT_PATHS = [
    '/lol-gameflow/v1/gameflow-phase',
    '/lol-matchmaking/v1/ready-check',
    '/lol-chat/v1/me',
    '/lol-champ-select/v1/session',
    '/lol-lobby/v2/lobby',
    // Only to wake the boot retries (bootWait) as soon as the client is ready.
    '/lol-login/v1/session',
    '/lol-summoner/v1/current-summoner',
];

// Callers waiting for the next event of a path (nextEvent()).
const eventWaiters = new Map();

function nextEvent(uri) {
    return new Promise((resolve) => {
        if (!eventWaiters.has(uri)) eventWaiters.set(uri, new Set());
        eventWaiters.get(uri).add(resolve);
    });
}

function wakeWaiters(uri) {
    const waiting = eventWaiters.get(uri);
    if (!waiting) return;
    eventWaiters.delete(uri);
    waiting.forEach((resolve) => resolve());
}

// Between boot retries: the client's next event for the path (it is ready
// now), or BOOT_RETRY_MS when no event comes.
function bootWait(uri) {
    return Promise.race([later(BOOT_RETRY_MS), nextEvent(uri)]);
}

// Bumped on every connect and disconnect: work started for one connection
// (account detection, Riot ID linking) is dropped once it is stale.
let connectionSeq = 0;
// Bumped on every gameflow Update event, so the phase fetched on connect
// never overwrites a newer phase that arrived while it was in flight.
let phaseEventSeq = 0;
// Champion the random skin was rolled for in the current champ select.
let skinRolledFor = null;
// Set once auto-accept has answered the current ready check.
let readyCheckAccepted = false;
let lastReadyCheckLog = ''; // its updates repeat every second
let acceptTimer = null; // the automatic accept waiting for its delay
let turnsAnnounced = new Set(); // champ select actions already notified

function cancelPendingAccept() {
    clearTimeout(acceptTimer);
    acceptTimer = null;
}

async function acceptReadyCheck() {
    acceptTimer = null;
    if (!state.config.autoAccept) return; // switched off while it waited
    appLog('[LCU] Auto-accepting match...');
    // lcu.request() never throws; it returns null on failure.
    const result = await lcu.request('POST', '/lol-matchmaking/v1/ready-check/accept', null, { verbose: true });
    if (result === null) {
        appLog('[LCU] Auto-accept failed, the ready check may have expired');
    } else {
        appLog('[LCU] Auto-accepted');
    }
}

function notify(title, body) {
    try {
        const n = new Notification({ title, body, icon: path.join(__dirname, '../renderer/assets/logo.png') });
        n.on('click', () => require('./windows').showMainWindow());
        n.show();
    } catch (e) {
        console.error('[Notify] Toast failed:', e.message);
    }
}

// The player's own ban or pick that is running now and was not announced yet.
function newTurn(session) {
    const mine = (Array.isArray(session?.actions) ? session.actions.flat() : [])
        .find((a) => a?.isInProgress && !a.completed && a.actorCellId === session.localPlayerCellId
            && (a.type === 'pick' || a.type === 'ban') && !turnsAnnounced.has(a.id));
    if (!mine) return null;
    turnsAnnounced.add(mine.id);
    return mine.type;
}
// Set once "minimize on game start" has hidden the window for this game.
let minimizedThisGame = false;

function send(win, channel, ...args) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function later(ms) {
    return new Promise((r) => {
        const t = setTimeout(r, ms);
        if (typeof t?.unref === 'function') t.unref();
    });
}

function sameUsername(a, b) {
    return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

async function setAppearOffline() {
    if (state.currentAccount?.appearOffline) {
        const result = await lcu.request('PUT', '/lol-chat/v1/me', { availability: 'offline' });
        if (result === null) console.error('[LCU] setAppearOffline failed');
    }
}

// Reads which account the client is signed in with and makes it the current
// account (or none, when it is not saved here). Done on every connect: the
// previous value can belong to an account that was launched earlier, failed,
// or was replaced by a manual sign-in, and its settings must not apply.
async function detectSignedInAccount(conn) {
    // Locked: no account is read; unlocking runs this again (onVaultUnlocked).
    if (isVaultLocked()) {
        state.currentAccount = null;
        return null;
    }
    let session = null;
    for (let i = 0; i < BOOT_RETRIES; i++) {
        session = await lcu.request('GET', '/lol-login/v1/session');
        if (conn !== connectionSeq) return null;
        if (session?.username) break;
        await bootWait('/lol-login/v1/session');
        if (conn !== connectionSeq) return null;
    }
    const { loadAccounts } = require('./services/storage');
    const matched = session?.username
        ? loadAccounts().find(a => sameUsername(a.username, session.username))
        : null;
    state.currentAccount = matched ? { ...matched } : null;
    // The login name is account data: not sent while the vault is locked
    // (the renderer re-reads it with get-current-account after unlocking).
    send(state.mainWindow, 'active-account-detected', isVaultLocked() ? null : matched?.username ?? null);
    return matched?.username ?? null;
}

// If the signed-in account is saved here without a Riot ID/region, fill them
// in from the client so its card gets rank/icon/stats with no manual setup.
async function linkRiotIdFromClient(username, conn = connectionSeq) {
    if (!username) return;
    const { loadAccounts, saveAccounts } = require('./services/storage');
    const { broadcastAccountsUpdate } = require('./windows');
    const { LCU_REGION_TO_APP } = require('./ipc/stats');
    const findIn = (list) => list.find(a => sameUsername(a.username, username));
    const needsLink = (a) => a && (!a.riotId || !a.region);

    if (!needsLink(findIn(loadAccounts()))) return;

    let me = null;
    for (let i = 0; i < BOOT_RETRIES && !me?.gameName; i++) {
        me = await lcu.request('GET', '/lol-summoner/v1/current-summoner');
        if (conn !== connectionSeq) return;
        if (!me?.gameName) await bootWait('/lol-summoner/v1/current-summoner');
        if (conn !== connectionSeq) return;
    }
    if (!me?.gameName) return;
    const rl = await lcu.request('GET', '/riotclient/region-locale');
    if (conn !== connectionSeq) return;
    const region = LCU_REGION_TO_APP[(rl?.region || rl?.webRegion || '').toLowerCase()] || '';

    // Re-read after the awaits (up to 30 s): saving the list loaded before
    // them reverted every add, delete, edit or reorder made in the meantime.
    const accounts = loadAccounts();
    const acc = findIn(accounts);
    if (!needsLink(acc)) return;
    if (!acc.riotId) acc.riotId = `${me.gameName}#${me.tagLine}`;
    if (!acc.region && region) acc.region = region;
    saveAccounts(accounts);
    if (sameUsername(state.currentAccount?.username, acc.username)) {
        state.currentAccount = { ...state.currentAccount, riotId: acc.riotId, region: acc.region };
    }
    broadcastAccountsUpdate();
    console.log(`[LCU] Linked ${acc.username} → ${acc.riotId} (${acc.region || '?'})`);
}

function applyGameflowPhase(phase, { fromEvent = false } = {}) {
    send(state.mainWindow, 'lcu-gameflow', phase);
    require('./overlay-manager').onGameflowPhase(phase);
    require('./services/game-recorder').onGameflowPhase(phase);
    discordRpc.setGameflowPhase(phase);
    discordContext(phase).catch(() => {});

    // Queue-pop toast notification (only for a live change, not on connect)
    if (fromEvent && phase === 'ReadyCheck' && state.config.toastOnQueuePop !== false) {
        notify(t('Match Found!'), t('Your queue has popped — ready to accept?'));
    }

    // Independent of the overlay (it used to sit inside the overlay branch and
    // so never ran). Once per game, so a window the user reopens mid-game
    // stays open.
    if (phase === 'InProgress' && state.config.gameBoost) {
        require('./services/tools/client-fixes').boostRunningGame().catch(() => {});
    }
    if (phase === 'InProgress') {
        const win = state.mainWindow;
        if (state.config.minimizeOnGameStart && !minimizedThisGame && win && !win.isDestroyed()) {
            win.hide();
            minimizedThisGame = true;
        }
    } else if (!GAME_PHASES.has(phase)) {
        minimizedThisGame = false;
    }

    // A finished game: the account has played, and its decay bank changed.
    if (fromEvent && phase === 'EndOfGame' && state.currentAccount?.username) {
        const username = state.currentAccount.username;
        lcu.request('GET', '/lol-gameflow/v1/session')
            .then((session) => {
                const queue = String(session?.gameData?.queue?.type || '');
                accountStatus.recordLastPlayed(username, Date.now(), { ranked: queue.startsWith('RANKED_') });
            })
            .catch(() => accountStatus.recordLastPlayed(username));
        accountStatus.captureStatus(username)
            .then(() => collection.captureCollection(username))
            .then(() => require('./windows').broadcastAccountsUpdate())
            .catch((e) => console.log('[LCU] Status after game skipped:', e.message));
    }
}

let discordChampion = 0;
function discordChampionChanged(session) {
    const me = (session?.myTeam || []).find((m) => m.cellId === session?.localPlayerCellId);
    const id = me?.championId || 0;
    if (id === discordChampion) return;
    discordChampion = id;
    discordContext('ChampSelect').catch(() => {});
}

// Rank and game for the Discord status (no names): the solo rank, and in
// champion select and in game the champion and queue.
const GAME_CONTEXT_PHASES = new Set(['ChampSelect', 'GameStart', 'InProgress', 'Reconnect']);
async function discordContext(phase) {
    if (state.config.discordRpcEnabled === false || state.config.discordShowDetails === false) return;
    const conn = connectionSeq;
    const [ranked, me] = await Promise.all([
        lcu.request('GET', '/lol-ranked/v1/current-ranked-stats'),
        lcu.request('GET', '/lol-summoner/v1/current-summoner'),
    ]);
    const solo = require('./services/lcu-ranked').queueStats(ranked, 'RANKED_SOLO_5x5');
    const tier = String(solo?.tier || '').toLowerCase();
    const apex = ['master', 'grandmaster', 'challenger'].includes(tier);
    const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : '');
    const rank = tier && tier !== 'none' && tier !== 'unranked'
        ? `${cap(tier)}${apex ? '' : ` ${solo.division || ''}`.trimEnd()} ${solo.leaguePoints ?? 0} LP`
        : '';
    const out = { rank, tier: rank ? tier : '' };
    if (GAME_CONTEXT_PHASES.has(phase)) {
        const session = await lcu.request('GET', '/lol-gameflow/v1/session');
        const q = session?.gameData?.queue;
        out.queue = q?.description || q?.shortName
            || require('../renderer/js/ui-lib.js').queueName(q?.id, q?.gameMode);
        if (out.queue === 'Other') out.queue = '';
        let championId = 0;
        if (phase === 'ChampSelect') {
            championId = await lcu.request('GET', '/lol-champ-select/v1/current-champion') || 0;
        } else {
            const mine = (session?.gameData?.playerChampionSelections || []).find((s) => me?.puuid && s.puuid === me.puuid);
            championId = mine?.championId || 0;
        }
        if (championId) {
            const championData = require('./services/champion-data');
            const key = championData.getIdToNameMap()[championId];
            const entry = key ? championData.getChampionList().find((c) => c.key === key) : null;
            out.champion = entry?.name || key || '';
            out.championIcon = key ? championData.getIdToImageMap()[key] || null : null;
        }
    }
    if (conn === connectionSeq) discordRpc.setContext(out); // not after the client closed
}

async function onConnect() {
    const conn = ++connectionSeq;
    skinRolledFor = null;
    readyCheckAccepted = false;
    lastReadyCheckLog = '';
    cancelPendingAccept();
    turnsAnnounced = new Set();
    appLog('[LCU] Connected');
    send(state.mainWindow, 'lcu-connected');

    const accountWork = (async () => {
        const username = await detectSignedInAccount(conn);
        if (conn !== connectionSeq) return;
        // Right away, not only when the next chat update arrives.
        await setAppearOffline();
        await linkRiotIdFromClient(username, conn);
        if (conn !== connectionSeq) return;
        await syncWithClient(username, conn);
        if (conn !== connectionSeq) return;
        await accountStatus.captureStatus(username);
        await collection.captureCollection(username).catch((e) => console.log('[LCU] Collection skipped:', e.message));
        if (username) require('./windows').broadcastAccountsUpdate();
    })().catch(e => console.log('[LCU] Account detection skipped:', e.message));

    const phaseWork = (async () => {
        const seqBefore = phaseEventSeq;
        const phase = await lcu.request('GET', '/lol-gameflow/v1/gameflow-phase');
        if (conn !== connectionSeq || !phase) return;
        if (phaseEventSeq !== seqBefore) return; // a newer Update event already applied
        applyGameflowPhase(phase);
    })().catch(e => console.log('[LCU] Gameflow phase skipped:', e.message));

    await Promise.all([accountWork, phaseWork]);
}

function onDisconnect() {
    connectionSeq++;
    // Waiting boot retries end now and see the connection is gone.
    [...eventWaiters.keys()].forEach(wakeWaiters);
    skinRolledFor = null;
    // Champion select is gone with the client, without its Delete event.
    require('./ipc/champ-build').resetAutoImport();
    send(state.mainWindow, 'champ-select-end');
    readyCheckAccepted = false;
    lastReadyCheckLog = '';
    cancelPendingAccept();
    turnsAnnounced = new Set();
    state.currentAccount = null;
    appLog('[LCU] Disconnected');
    send(state.mainWindow, 'lcu-disconnected');
    send(state.mainWindow, 'active-account-detected', null);
    discordRpc.setIdle();
    require('./overlay-manager').onGameflowPhase('None');
}

async function rollRandomSkin(session) {
    const localCellId = session?.localPlayerCellId;
    const allActions  = Array.isArray(session?.actions) ? session.actions.flat() : [];
    // The champion you hold now (after a trade, or given in ARAM), else the
    // one of your completed pick.
    const held        = require('./ipc/champ-build').pickFromSession(session);
    const myPick      = held?.locked ? held : allActions.find(
        a => a.actorCellId === localCellId && a.type === 'pick' && a.completed
    );
    // Once per pick: champ select keeps sending updates (timer, other
    // players' picks, trades) and each one used to roll a new skin,
    // overwriting the user's own choice a second later.
    if (!myPick?.championId || skinRolledFor === myPick.championId) return;
    skinRolledFor = myPick.championId;

    const skins = await lcu.request('GET', '/lol-champ-select/v1/skin-carousel-skins');
    const usable = Array.isArray(skins) ? skins.filter(s => s.ownership?.owned && !s.disabled) : [];
    if (!usable.length) return;
    const randomSkin = usable[Math.floor(Math.random() * usable.length)];
    const result = await lcu.request('PATCH', '/lol-champ-select/v1/session/my-selection', { selectedSkinId: randomSkin.id });
    if (result === null) console.error('[LCU] autoSkinRandom: selecting the skin failed');
}

async function onEvent(event) {
    if (event?.uri) wakeWaiters(event.uri);
    try {
        // Gameflow phase → overlay visibility + notify renderer
        if (event.uri === '/lol-gameflow/v1/gameflow-phase' && event.eventType === 'Update') {
            phaseEventSeq++;
            appLog(`[LCU] Phase: ${event.data}`);
            applyGameflowPhase(event.data, { fromEvent: true });
        }

        // Auto-accept ready check, once per ready check: its updates repeat
        // (timer) until the response flips, and each one used to POST again.
        if (event.uri === '/lol-matchmaking/v1/ready-check') {
            const data = event.data;
            const now = `${data?.state ?? 'gone'}, answer ${data?.playerResponse ?? '-'}, auto-accept ${state.config.autoAccept ? 'on' : 'off'}`;
            if (now !== lastReadyCheckLog) appLog(`[LCU] Ready check: ${now}`);
            lastReadyCheckLog = now;
            if (data?.state !== 'InProgress') {
                readyCheckAccepted = false;
                cancelPendingAccept();
            } else if (data.playerResponse !== 'None') {
                cancelPendingAccept(); // answered by hand while it waited
            } else if (state.config.autoAccept && !readyCheckAccepted) {
                readyCheckAccepted = true;
                const delay = Number(state.config.autoAcceptDelay) || 0;
                if (delay > 0) acceptTimer = setTimeout(() => acceptReadyCheck().catch(() => {}), delay * 1000);
                else await acceptReadyCheck();
            }
        }

        // Appear offline enforcement
        if (event.uri === '/lol-chat/v1/me' && event.eventType === 'Update') {
            if (state.currentAccount?.appearOffline && event.data?.availability !== 'offline') {
                await setAppearOffline();
            }
        }

        // Someone joined, roles or the queue changed: the Live page reloads.
        if (event.uri === '/lol-lobby/v2/lobby') send(state.mainWindow, 'lobby-changed');

        if (event.uri === '/lol-champ-select/v1/session') {
            if (event.eventType === 'Update' || event.eventType === 'Create') {
                send(state.mainWindow, 'champ-select-update', event.data);
                const turn = state.config.turnAlerts ? newTurn(event.data) : null;
                if (turn) notify(t('Your turn!'), turn === 'ban' ? t('Choose a champion to ban.') : t('Pick your champion.'));
                // Auto champ lock is intentionally not implemented: instant-locking
                // through the LCU API is not permitted under the Riot ToS.
                if (state.currentAccount?.autoSkinRandom) await rollRandomSkin(event.data);
                discordChampionChanged(event.data);
                const imported = await require('./ipc/champ-build').autoImportOnLock(event.data);
                if (imported) send(state.mainWindow, 'build-imported', imported);
            } else if (event.eventType === 'Delete') {
                skinRolledFor = null;
                turnsAnnounced = new Set();
                require('./ipc/champ-build').resetAutoImport();
                send(state.mainWindow, 'champ-select-end');
            }
        }
    } catch (e) {
        console.error('[LCU] Event handler error:', e.message);
    }
}

function registerLcuEvents() {
    // Drop only our own handlers if called again: clearHandlers() also wiped
    // other modules' handlers (stats.js resets its client region on disconnect).
    lcu.offConnect(onConnect);
    lcu.offDisconnect(onDisconnect);
    lcu.offEvent(onEvent);
    skinRolledFor = null;
    readyCheckAccepted = false;
    lastReadyCheckLog = '';
    cancelPendingAccept();
    turnsAnnounced = new Set();
    minimizedThisGame = false;
    lcu.onConnect(onConnect);
    lcu.onDisconnect(onDisconnect);
    lcu.onEvent(onEvent);
    EVENT_PATHS.forEach((uri) => lcu.want?.(uri));
}

// What the client says about the signed-in player, against the saved
// account: keeps its PUUID, follows a Riot ID change, and offers to add an
// account that is not saved here. Nothing while the vault is locked.
async function syncWithClient(username, conn = connectionSeq) {
    if (isVaultLocked()) return;
    const me = await lcu.request('GET', '/lol-summoner/v1/current-summoner');
    if (conn !== connectionSeq || !me?.gameName) return;
    const clientId = `${me.gameName}#${me.tagLine || ''}`;
    const { loadAccounts, saveAccounts } = require('./services/storage');
    if (!username) {
        const session = await lcu.request('GET', '/lol-login/v1/session');
        if (conn !== connectionSeq || !session?.username) return;
        const rl = await lcu.request('GET', '/riotclient/region-locale');
        const { LCU_REGION_TO_APP } = require('./ipc/stats');
        send(state.mainWindow, 'unknown-account-signed-in', {
            username: session.username,
            riotId: clientId,
            region: LCU_REGION_TO_APP[(rl?.region || rl?.webRegion || '').toLowerCase()] || '',
            profileIconId: me.profileIconId || null,
            level: me.summonerLevel || null,
        });
        return;
    }
    const accounts = loadAccounts();
    const acc = accounts.find((a) => sameUsername(a.username, username));
    if (!acc) return;
    if (me.puuid && acc.puuid !== me.puuid) {
        acc.puuid = me.puuid;
        saveAccounts(accounts);
    }
    const old = String(acc.riotId || '');
    if (old && old.toLowerCase() !== clientId.toLowerCase()) {
        const changed = require('./services/riot-id-rename').renameAccountRiotId(old, clientId);
        if (changed.length) {
            console.log(`[LCU] Riot ID changed: ${old} -> ${clientId}`);
            if (sameUsername(state.currentAccount?.username, username)) state.currentAccount = { ...state.currentAccount, riotId: clientId };
            require('./ipc/stats').notifyRename(changed, old, clientId);
        }
    }
}

// After the vault is unlocked: match the signed-in account, link its Riot ID
// and read its status, which were skipped while it was locked.
async function onVaultUnlocked() {
    if (!lcu.connected) return;
    const conn = connectionSeq;
    const username = await detectSignedInAccount(conn);
    if (conn !== connectionSeq) return;
    if (!username) return syncWithClient(null, conn); // offers to add the account
    await setAppearOffline();
    await linkRiotIdFromClient(username, conn);
    if (conn !== connectionSeq) return;
    await syncWithClient(username, conn);
    if (conn !== connectionSeq) return;
    await accountStatus.captureStatus(username);
    await collection.captureCollection(username).catch((e) => console.log('[LCU] Collection skipped:', e.message));
    require('./windows').broadcastAccountsUpdate();
}

module.exports = { registerLcuEvents, cancelPendingAccept, onVaultUnlocked, syncWithClient, EVENT_PATHS };
