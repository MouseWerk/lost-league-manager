const { ipcMain } = require('electron');
const lcu = require('../lcu');

// Queue controls on the Live page: open a lobby for a queue, choose roles,
// find a match, play again. Every one of these runs because the player
// clicked it; nothing here starts a queue by itself.

const POSITIONS = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY', 'FILL'];
// Shown first, in this order; whatever else the client offers follows by name.
const QUEUE_ORDER = [420, 440, 400, 480, 490, 450, 2400, 1700];
const QUEUES_TTL_MS = 5 * 60 * 1000;

let queueCache = { at: 0, list: [] };
lcu.onDisconnect?.(() => { queueCache = { at: 0, list: [] }; });

// The queues the client itself offers right now: [{ id, name, group }].
function offeredQueues(raw) {
    const { queueName } = require('../../renderer/js/ui-lib.js');
    const seen = new Set();
    return (Array.isArray(raw) ? raw : [])
        .filter((q) => q?.id > 0 && !q.isCustom && q.isVisible !== false && q.isEnabled !== false
            && q.queueAvailability === 'Available' && ['PvP', 'VersusAi'].includes(q.category))
        .map((q) => {
            const known = queueName(q.id, null);
            return {
                id: q.id,
                name: known !== 'Other' && q.category === 'PvP' ? known : q.shortName || q.description || q.name || queueName(q.id, q.gameMode),
                group: q.category === 'PvP' ? 'pvp' : 'ai',
            };
        })
        .filter((q) => !seen.has(q.name) && seen.add(q.name))
        .sort((a, b) => {
            const rank = (q) => (QUEUE_ORDER.indexOf(q.id) + 1 || 99) + (q.group === 'ai' ? 100 : 0);
            return rank(a) - rank(b) || a.name.localeCompare(b.name);
        });
}

async function getQueues() {
    if (queueCache.list.length && Date.now() - queueCache.at < QUEUES_TTL_MS) return queueCache.list;
    const list = offeredQueues(await lcu.request('GET', '/lol-game-queues/v1/queues'));
    if (list.length) queueCache = { at: Date.now(), list };
    return list;
}

// What the Live page needs of a lobby; null outside one.
function lobbyView(lobby) {
    const cfg = lobby?.gameConfig;
    if (!cfg) return null;
    const { queueName } = require('../../renderer/js/ui-lib.js');
    const me = lobby.localMember || {};
    const pos = (v) => (POSITIONS.includes(v) ? v : '');
    return {
        queueId: cfg.queueId,
        name: queueName(cfg.queueId, cfg.gameMode),
        custom: !!cfg.isCustom,
        needsRoles: !!cfg.showPositionSelector,
        // Quickplay-style queues: champions are chosen in the lobby, in the client.
        needsChampions: !!cfg.showQuickPlaySlotSelection,
        first: pos(me.firstPositionPreference),
        second: pos(me.secondPositionPreference),
        isLeader: !!me.isLeader,
        canStart: !!lobby.canStartActivity,
        members: Array.isArray(lobby.members) ? lobby.members.length : 1,
    };
}

const OFFLINE = { success: false, message: 'The League client is not running' };

async function act(method, url, body, message) {
    if (!lcu.connected) return { ...OFFLINE };
    // null means failed; a success without content is ''.
    const res = await lcu.request(method, url, body, { verbose: true });
    return res === null ? { success: false, message } : { success: true };
}

async function getQueueState() {
    if (!lcu.connected) return { connected: false };
    const [phase, lobby, queues] = await Promise.all([
        lcu.request('GET', '/lol-gameflow/v1/gameflow-phase'),
        lcu.request('GET', '/lol-lobby/v2/lobby'),
        getQueues(),
    ]);
    return { connected: true, phase: phase || 'None', lobby: lobbyView(lobby), queues };
}

async function createLobby(queueId) {
    if (!lcu.connected) return { ...OFFLINE };
    // Only a queue the client offers: anything else is a bug or a stale page.
    if (!(await getQueues()).some((q) => q.id === queueId)) return { success: false, message: 'This queue is not available now' };
    const phase = await lcu.request('GET', '/lol-gameflow/v1/gameflow-phase');
    if (!['None', 'Lobby', 'EndOfGame'].includes(phase)) return { success: false, message: 'You cannot change the queue now' };
    return act('POST', '/lol-lobby/v2/lobby', { queueId }, 'The client did not open this queue');
}

async function setRoles(first, second) {
    if (!POSITIONS.includes(first)) return { success: false, message: 'Choose a role first' };
    // With Fill first there is no second role.
    const other = first === 'FILL' ? 'UNSELECTED' : second;
    if (other !== 'UNSELECTED' && (!POSITIONS.includes(other) || other === first)) return { success: false, message: 'Choose two different roles' };
    return act('PUT', '/lol-lobby/v2/lobby/members/localMember/position-preferences', { firstPreference: first, secondPreference: other }, 'The client did not accept these roles');
}

async function startSearch() {
    if (!lcu.connected) return { ...OFFLINE };
    const lobby = lobbyView(await lcu.request('GET', '/lol-lobby/v2/lobby'));
    if (!lobby) return { success: false, message: 'Open a lobby first' };
    if (!lobby.isLeader) return { success: false, message: 'Only the party leader can start the queue' };
    if (!lobby.canStart) {
        return {
            success: false,
            message: lobby.needsRoles && !lobby.first ? 'Choose a role first'
                : lobby.needsChampions ? 'Choose your champions in the League client first'
                    : 'The client cannot start this queue yet. Look there for the reason.',
        };
    }
    return act('POST', '/lol-lobby/v2/lobby/matchmaking/search', null, 'The client did not start the queue. Look there for the reason.');
}

function register() {
    ipcMain.handle('queue-state', () => getQueueState());
    ipcMain.handle('queue-create', (event, queueId) => createLobby(queueId));
    ipcMain.handle('queue-roles', (event, first, second) => setRoles(first, second));
    ipcMain.handle('queue-start', () => startSearch());
    ipcMain.handle('queue-stop', () => act('DELETE', '/lol-lobby/v2/lobby/matchmaking/search', null, 'The client did not stop the queue'));
    ipcMain.handle('queue-leave', () => act('DELETE', '/lol-lobby/v2/lobby', null, 'The client did not leave the lobby'));
    ipcMain.handle('queue-play-again', () => act('POST', '/lol-lobby/v2/play-again', null, 'The client did not open the lobby again'));
    ipcMain.handle('decline-match', async () => {
        // A pending automatic accept must not win over the click.
        require('../lcu-events').cancelPendingAccept();
        return act('POST', '/lol-matchmaking/v1/ready-check/decline', null, 'The match could not be declined. Decline it in the League client.');
    });
}

module.exports = { register, offeredQueues, lobbyView, getQueueState, createLobby, setRoles, startSearch };
