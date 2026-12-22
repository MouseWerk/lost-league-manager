// Queue controls, accept delay, turn alerts, summoner spells and player notes.
const fx = require('./helpers/a-fakes');
const { invoke } = require('./helpers/fake-electron');
const test = require('node:test');
const assert = require('node:assert/strict');
const state = require('../src/main/state');
const lcu = require('../src/main/lcu');
const { registerLcuEvents } = require('../src/main/lcu-events');
const queue = require('../src/main/ipc/queue');
const clientImport = require('../src/main/services/client-import');
const champBuild = require('../src/main/ipc/champ-build');
const notes = require('../src/main/services/player-notes');
const recorder = require('../src/main/services/game-recorder');
queue.register();

let calls;
function setup(routes = {}, config = {}) {
    calls = [];
    state.mainWindow = fx.fakeWindow();
    state.overlayWindow = null;
    state.currentAccount = null;
    Object.assign(state.config, { autoAccept: false, autoAcceptDelay: 0, turnAlerts: false, toastOnQueuePop: false, autoImportBuild: false, autoImportSpells: false }, config);
    lcu.connected = true;
    lcu.request = async (method, endpoint, body) => {
        calls.push(`${method} ${endpoint}`);
        const r = routes[`${method} ${endpoint}`];
        return typeof r === 'function' ? r(body) : r === undefined ? null : r;
    };
    registerLcuEvents();
}
const emit = (uri, data, eventType = 'Update') => Promise.all(lcu.handlers.map((h) => h({ uri, eventType, data })));
const ACCEPT = 'POST /lol-matchmaking/v1/ready-check/accept';
const READY = '/lol-matchmaking/v1/ready-check';
const Q = (id, over = {}) => ({ id, name: `Q${id}`, shortName: `Q${id}`, category: 'PvP', queueAvailability: 'Available', isVisible: true, isEnabled: true, ...over });

test('only queues the client offers are listed, ranked first, bots last', () => {
    const list = queue.offeredQueues([Q(870, { category: 'VersusAi', shortName: 'Intro' }), Q(450), Q(420), Q(700, { queueAvailability: 'PlatformDisabled' }), Q(3100, { isCustom: true }), Q(9999)]);
    assert.deepEqual(list.map((q) => q.id), [420, 450, 9999, 870]);
    assert.equal(list[0].name, 'Ranked Solo/Duo');
    assert.equal(list[2].name, 'Q9999');
    assert.deepEqual(queue.offeredQueues(null), []);
});

test('a lobby opens only for an offered queue and only while nothing runs', async () => {
    const bodies = [];
    let phase = 'None';
    setup({ 'GET /lol-game-queues/v1/queues': [Q(420)], 'GET /lol-gameflow/v1/gameflow-phase': () => phase, 'POST /lol-lobby/v2/lobby': (b) => { bodies.push(b); return {}; } });
    assert.equal((await invoke('queue-create', 1234)).success, false);
    assert.equal((await invoke('queue-create', 420)).success, true);
    phase = 'InProgress';
    assert.equal((await invoke('queue-create', 420)).success, false);
    assert.deepEqual(bodies, [{ queueId: 420 }]);
});

test('the queue starts only for the leader of a ready lobby', async () => {
    const lobby = { canStartActivity: true, gameConfig: { queueId: 420, showPositionSelector: true }, localMember: { isLeader: true, firstPositionPreference: 'TOP', secondPositionPreference: 'MIDDLE' }, members: [{}] };
    let now = lobby;
    setup({ 'GET /lol-lobby/v2/lobby': () => now, 'POST /lol-lobby/v2/lobby/matchmaking/search': '' });
    assert.equal((await invoke('queue-start')).success, true, "'' is a success without content");
    now = { ...lobby, localMember: { isLeader: false } };
    assert.match((await invoke('queue-start')).message, /leader/);
    now = { ...lobby, canStartActivity: false, localMember: { isLeader: true, firstPositionPreference: 'UNSELECTED' } };
    assert.match((await invoke('queue-start')).message, /role/);
    assert.equal(calls.filter((c) => c.endsWith('/search')).length, 1);
    assert.equal((await invoke('queue-stop')).success, false, 'a refused request is not a success');
});

test('roles are checked, and Fill has no second role', async () => {
    const sent = [];
    setup({ 'PUT /lol-lobby/v2/lobby/members/localMember/position-preferences': (b) => { sent.push(b); return ''; } });
    assert.equal((await invoke('queue-roles', 'TOP', 'TOP')).success, false);
    assert.equal((await invoke('queue-roles', 'ADMIN', 'TOP')).success, false);
    assert.equal((await invoke('queue-roles', 'FILL', 'TOP')).success, true);
    assert.equal((await invoke('queue-roles', 'TOP', 'JUNGLE')).success, true);
    assert.deepEqual(sent, [{ firstPreference: 'FILL', secondPreference: 'UNSELECTED' }, { firstPreference: 'TOP', secondPreference: 'JUNGLE' }]);
});

test('auto-accept waits for its delay and is called off by an answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setup({ [ACCEPT]: '' }, { autoAccept: true, autoAcceptDelay: 4 });
    const pop = { state: 'InProgress', playerResponse: 'None' };
    await emit(READY, pop);
    t.mock.timers.tick(3900);
    assert.ok(!calls.includes(ACCEPT));
    await emit(READY, pop); // the client's own timer updates change nothing
    t.mock.timers.tick(200);
    assert.equal(calls.filter((c) => c === ACCEPT).length, 1);

    await emit(READY, { state: 'Invalid' });
    await emit(READY, pop);
    await emit(READY, { state: 'InProgress', playerResponse: 'Declined' });
    t.mock.timers.tick(9000);
    assert.equal(calls.filter((c) => c === ACCEPT).length, 1, 'declined by hand');

    await emit(READY, { state: 'Invalid' });
    await emit(READY, pop);
    await invoke('decline-match');
    await emit(READY, pop);
    t.mock.timers.tick(9000);
    assert.equal(calls.filter((c) => c === ACCEPT).length, 1, 'declined in the app');
});

test('your turn is announced once per ban and pick, never for others', async () => {
    setup({}, { turnAlerts: true });
    const before = fx.notifications.length;
    const s = (over) => ({ localPlayerCellId: 1, myTeam: [], actions: [[{ id: 1, actorCellId: 1, type: 'ban', isInProgress: true, completed: false, ...over }, { id: 2, actorCellId: 3, type: 'pick', isInProgress: true }]] });
    const URI = '/lol-champ-select/v1/session';
    await emit(URI, s());
    await emit(URI, s());
    await emit(URI, s({ id: 5, type: 'pick' }));
    assert.equal(fx.notifications.length - before, 2);
    await emit(URI, null, 'Delete');
    await emit(URI, s());
    assert.equal(fx.notifications.length - before, 3, 'the next champion select starts over');
});

test('spells keep the key they are on', async () => {
    let mine;
    const sent = [];
    setup({ 'GET /lol-champ-select/v1/session/my-selection': () => mine, 'PATCH /lol-champ-select/v1/session/my-selection': (b) => { sent.push(b); return ''; } });
    mine = { spell1Id: 12, spell2Id: 4 };
    assert.equal((await clientImport.importSpells({ spells: [4, 14] })).success, true);
    assert.deepEqual(sent, [{ spell1Id: 14, spell2Id: 4 }]);
    mine = { spell1Id: 14, spell2Id: 4 };
    assert.equal((await clientImport.importSpells({ spells: [4, 14] })).unchanged, true);
    assert.equal((await clientImport.importSpells({ spells: [] })).success, false);
});

test('a pick counts as locked after a trade and in ARAM', () => {
    const s = (championId, actions) => champBuild.pickFromSession({ localPlayerCellId: 0, myTeam: [{ cellId: 0, championId }], actions }).locked;
    assert.equal(s(7, [[{ actorCellId: 0, type: 'pick', completed: true, championId: 1 }]]), true);
    assert.equal(s(7, []), true);
    assert.equal(s(7, [[{ actorCellId: 3, type: 'pick', completed: true, championId: 1 }]]), false);
});

test('runes: with a Riot preset selected the player is told, not asked again', async () => {
    const pages = [{ id: 1, name: 'Mine', isDeletable: true }, { id: 2, name: 'Preset', isDeletable: false, current: true }];
    setup({ 'GET /lol-perks/v1/pages': pages, 'GET /lol-perks/v1/inventory': { ownedPageCount: 1 } });
    const r = await clientImport.importRunes({ runes: { perkIds: [] } }, 'Ahri', { replaceCurrent: true });
    assert.equal(r.success, false);
    assert.ok(!r.needsConfirm);
    assert.ok(!calls.some((c) => c.startsWith('DELETE')));
});

const eog = (gameId, won) => ({ gameId, teams: [
    { isPlayerTeam: true, isWinningTeam: won, players: [{ isLocalPlayer: true, riotIdGameName: 'Me', riotIdTagLine: 'EUW' }, { riotIdGameName: 'Pal', riotIdTagLine: 'EUW', championName: 'Ahri' }, { riotIdGameName: '', riotIdTagLine: '' }] },
    { isPlayerTeam: false, isWinningTeam: !won, players: [{ riotIdGameName: 'constructor', riotIdTagLine: 'X' }, { botPlayer: true, riotIdGameName: 'Bot', riotIdTagLine: 'B' }] },
] });

test('notes and shared games: counted once per game, never for hidden players', () => {
    assert.equal(notes.recordGame(eog(1, true)), true);
    assert.equal(notes.recordGame(eog(1, true)), false, 'the same game twice');
    assert.equal(notes.recordGame(eog(2, false)), true);
    assert.equal(notes.setNote('Pal#EUW', '  roams\n a lot ', 'good').success, true);
    assert.equal(notes.setNote('no tag', 'x').success, false);
    const [pal, foe, hidden, self] = notes.attach([{ gameName: 'pal', tagLine: 'euw' }, { gameName: 'constructor', tagLine: 'X' }, { hidden: true, gameName: 'Pal', tagLine: 'EUW' }, { isSelf: true, gameName: 'Me', tagLine: 'EUW' }]);
    assert.equal(pal.note.text, 'roams a lot');
    assert.deepEqual([pal.met.with, pal.met.withWins, foe.met.against, foe.met.againstWins], [2, 1, 2, 1]);
    assert.ok(!('note' in hidden) && !('met' in self));
    notes.setNote('PAL#euw', '');
    assert.equal(notes.attach([{ gameName: 'Pal', tagLine: 'EUW' }])[0].note, null);
});

test('a locked vault keeps notes closed', () => {
    Object.assign(state.config, { vaultEnabled: true, vaultHash: 'x' });
    state.vaultUnlocked = false;
    try {
        assert.notEqual(notes.setNote('Pal#EUW', 'x')?.success, true);
        assert.ok(!('met' in notes.attach([{ gameName: 'Pal', tagLine: 'EUW' }])[0]));
        assert.equal(notes.recordGame(eog(3, true)), false);
    } finally {
        Object.assign(state.config, { vaultEnabled: false, vaultHash: undefined });
    }
});

test('a game whose client went away is still closed', () => {
    setup();
    recorder._setGame({ riotId: 'A#B', mode: 'CLASSIC', samples: [], marks: {}, ended: false });
    recorder.finish();
    assert.equal(recorder._game().ended, true);
    recorder._setGame(null);
});
