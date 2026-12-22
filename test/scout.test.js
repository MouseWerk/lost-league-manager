// Player scouting, the game recorder, draft help and what the overlay shows
// from them.
require('./helpers/fake-electron');
const test = require('node:test');
const assert = require('node:assert/strict');

const { formOf, premadeGroups } = require('../src/main/services/scout');
const recorder = require('../src/main/services/game-recorder');
const Stats = require('../src/renderer/js/overlay-stats.js');
const { takenChampions } = require('../src/main/ipc/champ-build');
const { playersFromActiveGame } = require('../src/main/ipc/lobby-check');

const game = (i, over = {}) => ({
    id: `g${i}`, createdAt: 1000 - i, duration: 1800, queue: 'Ranked Solo', win: true, position: 'MID',
    kills: 5, deaths: 2, assists: 5, cs: 180, damage: 18000, ...over,
});

test('form: streak, averages and main role come from Rift games only', () => {
    const list = [game(1), game(2), game(3), game(4, { win: false, position: 'TOP' }), game(0, { queue: 'Arena', win: false }), game(5, { remake: true, win: false })];
    const f = formOf(list, 'TOP');
    assert.equal(f.games, 4);
    assert.equal(f.wins, 3);
    assert.equal(f.streak, 3);
    assert.equal(f.kda, 5);
    assert.equal(f.csMin, 6);
    assert.equal(f.dpm, 600);
    assert.equal(f.mainRole, 'mid');
    assert.equal(f.mainRoleShare, 75);
    assert.equal(f.roleGames, 1);
    assert.equal(formOf([game(1, { win: false }), game(2, { win: false })]).streak, -2);
    assert.equal(formOf([]), null);
    assert.equal(formOf([game(1, { queue: 'Brawl' })]), null);
});

test('premades: three shared games on one side; opponents and one-off teammates are not a group', () => {
    const shared = [game(1), game(2), game(3)];
    const flipped = shared.map((m) => ({ ...m, win: false }));
    const groups = premadeGroups([
        { key: 'A', team: 'mine', matches: shared },
        { key: 'B', team: 'mine', matches: shared },
        { key: 'C', team: 'mine', matches: [game(1)] },
        { key: 'D', team: 'mine', matches: flipped },
        { key: 'E', team: 'enemy', matches: shared },
    ]);
    assert.deepEqual(groups, { A: 1, B: 1 });
});

test('scout tags', () => {
    const recent = { games: 20, wins: 14, streak: 4, role: 'mid', mainRole: 'top', mainRoleShare: 80, roleGames: 1, kda: 3 };
    assert.deepEqual(Stats.scoutTags({ premade: 2, recent }).map((t) => t.text), ['Group 2', '4 win streak', 'Off-role', 'On form']);
    assert.deepEqual(Stats.scoutTags({ recent: { games: 3, wins: 0, streak: -3 } }).map((t) => t.text), ['3 loss streak']);
    assert.deepEqual(Stats.scoutTags(null), []);
    // Good news about an enemy is bad news about a teammate.
    const tags = Stats.scoutTags({ premade: 1, recent: { games: 3, wins: 0, streak: -3 } });
    assert.deepEqual(Stats.tagsFor(tags, false).map((t) => t.tone), ['info', 'good']);
    assert.deepEqual(Stats.tagsFor(tags, true).map((t) => t.tone), ['info', 'bad']);
    assert.equal(Stats.formText({ recent }), '14W 6L, 3 KDA');
});

const P = (name, team, position, creepScore, price) => ({
    riotId: `${name}#X`, riotIdGameName: name, team, position, championName: name, items: [{ price, count: 1 }],
    scores: { kills: 1, deaths: 0, assists: 1, creepScore, wardScore: 7.6 },
});
const all = (gameTime) => ({
    activePlayer: { riotId: 'Me#X' }, gameData: { gameTime, gameMode: 'CLASSIC' },
    allPlayers: [P('Me', 'ORDER', 'MIDDLE', 80, 3000), P('Foe', 'CHAOS', 'MIDDLE', 70, 1000)],
});

test('recorder: lead, marks at 10 minutes, and a new game when the clock jumps back', () => {
    assert.equal(recorder.readSample({}), null);
    assert.equal(recorder.readSample({ ...all(100), activePlayer: { riotId: 'Spectator#1' } }), null);
    let g = recorder.addSample(null, recorder.readSample(all(300)));
    assert.equal(g.samples[0].lead, 2000);
    g = recorder.addSample(g, recorder.readSample(all(605)));
    assert.deepEqual(g.marks[600], { cs: 80, oppCs: 70, vision: 8, kp: 200, lead: 2000 });
    assert.equal(recorder.addSample(g, recorder.readSample(all(605))).samples.length, 2);
    const next = recorder.addSample(g, recorder.readSample(all(30)));
    assert.notEqual(next, g);
    // Joined late: 25 minutes in is not the 20 minute mark.
    assert.deepEqual(recorder.addSample(null, recorder.readSample(all(1500))).marks, {});
});

test('recorder: end of game numbers', () => {
    const s = (k, d, a, dmg) => ({ CHAMPIONS_KILLED: k, NUM_DEATHS: d, ASSISTS: a, TOTAL_DAMAGE_DEALT_TO_CHAMPIONS: dmg, GOLD_EARNED: 12000, VISION_SCORE: 20, MINIONS_KILLED: 150, NEUTRAL_MINIONS_KILLED: 10 });
    const r = recorder.readEndOfGame({ gameLength: 1800, localPlayer: { stats: s(5, 1, 5, 30000) }, teams: [{ isPlayerTeam: true, isWinningTeam: true, players: [{ stats: s(5, 1, 5, 30000) }, { stats: s(15, 1, 5, 70000) }] }] });
    assert.deepEqual([r.won, r.kp, r.dpm, r.damageShare, r.gpm, r.cs], [true, 50, 1000, 30, 400, 160]);
    assert.equal(recorder.readEndOfGame(null), null);
    assert.equal(recorder.readEndOfGame({ teams: [] }), null);
});

test('lead chart and mark rows', () => {
    assert.equal(Stats.leadChart([{ t: 1, lead: 1 }], 100, 50), '');
    const svg = Stats.leadChart([{ t: 0, lead: 1000 }, { t: 100, lead: -1000 }], 100, 50);
    assert.match(svg, /50\.0,25\.0/); // the crossing sits on the line
    assert.doesNotMatch(svg, /NaN|undefined/);
    const rows = Stats.markRows({ marks: { 600: { cs: 80, oppCs: 70, vision: 8 } }, averages: { 600: { cs: 75.5, vision: 6 } } });
    assert.deepEqual(rows[0], { label: 'CS at 10 min', you: 80, average: 75.5, lane: 70 });
    assert.equal(rows.length, 2);
    assert.deepEqual(Stats.markRows(null), []);
});

test('camp timers: only camps the minimap shows; an unseen kill never gets one', () => {
    let c = Stats.campUpdate({}, { name: 'Blue West', alive: false, icon_status: '1' }, 100);
    c = Stats.campUpdate(c, { name: 'Red East', alive: false, vision: false, icon_status: '0' }, 100);
    c = Stats.campUpdate(c, { name: 'Red East', alive: false, vision: true, icon_status: '1' }, 150);
    assert.deepEqual(Stats.campTimers(c, 200), [{ name: 'Blue, west side', at: 400 }]);
    c = Stats.campUpdate(c, { name: 'Blue West', alive: true, icon_status: '0' }, 400);
    assert.deepEqual(Stats.campTimers(c, 200), []);
    assert.deepEqual(Stats.campUpdate({}, { name: 'Baron', alive: false, icon_status: '1' }, 1), {});
});

test('draft: bans and locked picks are taken, my own hover is not', () => {
    const taken = takenChampions({
        localPlayerCellId: 1,
        actions: [[{ type: 'ban', completed: true, championId: 10, actorCellId: 1 }], [{ type: 'pick', completed: true, championId: 11, actorCellId: 2 }, { type: 'pick', completed: false, championId: 12, actorCellId: 3 }, { type: 'pick', completed: true, championId: 13, actorCellId: 1 }]],
        bans: { myTeamBans: [14], theirTeamBans: [-1] },
    });
    assert.deepEqual([...taken].sort(), [10, 11, 14]);
});

test('live game lookup keeps players without a Riot ID hidden', () => {
    const { players } = playersFromActiveGame({ gameQueueConfigId: 420, participants: [
        { puuid: 'p1', riotId: 'Me#X', teamId: 100, championId: 1 }, { puuid: null, riotId: 'Annie', teamId: 100, championId: 1 }, { puuid: 'p2', riotId: 'Foe#Y', teamId: 200, championId: 1 },
    ] }, 'p1');
    assert.deepEqual(players.map((p) => [p.team, !!p.hidden, p.gameName]), [['mine', false, 'Me'], ['mine', true, undefined], ['enemy', false, 'Foe']]);
});

test('the end-of-game numbers are asked for again until the client has them', async (t) => {
    const lcu = require('../src/main/lcu');
    const stats = { CHAMPIONS_KILLED: 4, NUM_DEATHS: 2, ASSISTS: 6, TOTAL_DAMAGE_DEALT_TO_CHAMPIONS: 100 };
    const block = { gameLength: 600, localPlayer: { stats }, teams: [{ isPlayerTeam: true, isWinningTeam: true, players: [{ stats }] }] };
    let asked = 0;
    t.mock.method(lcu, 'request', async () => (++asked < 3 ? null : block));
    recorder._setGame({ samples: [], marks: {} });
    // The wait between tries does not keep Node alive by itself, as the app does.
    const alive = setInterval(() => {}, 1000);
    t.after(() => { clearInterval(alive); recorder._setGame(null); });
    await recorder.loadEndOfGame(4, 1);
    assert.equal(asked, 3);
    assert.equal(recorder._game().result.won, true);
});
