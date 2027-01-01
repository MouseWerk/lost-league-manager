// Follows the running game (Live Client Data, what the scoreboard shows) to
// draw how it went: the item gold lead over time, and CS, vision and kill
// participation at 10 and 20 minutes next to the player's own average. Works
// with the overlay switched off; the Live page shows the last game.

const state = require('../state');
const liveClient = require('./live-client');
const Stats = require('../../renderer/js/overlay-stats.js');

const { isBrawl } = require('../../renderer/js/ui-lib.js');

const POLL_MS = 10000;
const MARKS = [600, 1200]; // seconds
const MARK_SLACK = 45;     // a mark read later than this is not that minute any more
const KEEP = 30;           // games per account in the averages
const MAX_MISSES = 60;     // ten minutes without an answer: the game is gone

let timer = null;
let busy = false;
let misses = 0;
let game = null; // the running game, or the last one

function send(channel, data) {
    for (const win of [state.mainWindow, state.overlayWindow]) {
        if (win && !win.isDestroyed()) win.webContents.send(channel, data);
    }
}

// One reading of /allgamedata, or null while it has no player (loading,
// spectating) or is Brawl.
function readSample(all) {
    const players = Array.isArray(all?.allPlayers) ? all.allPlayers : [];
    Stats.setPrices(require('./item-data').getItemPrices());
    const id = all?.activePlayer?.riotId || '';
    const me = id ? players.find((p) => p.riotId === id) : null;
    const t = Math.floor(Number(all?.gameData?.gameTime) || 0);
    if (!me || t <= 0 || isBrawl(null, all.gameData.gameMode)) return null;
    const them = me.team === 'ORDER' ? 'CHAOS' : 'ORDER';
    const opp = Stats.laneOpponent(me, players);
    return {
        t,
        lead: Stats.itemGold(players, me.team) - Stats.itemGold(players, them),
        kills: [Stats.kills(players, me.team), Stats.kills(players, them)],
        cs: me.scores?.creepScore || 0,
        oppCs: opp ? opp.scores?.creepScore || 0 : null,
        vision: Math.round(me.scores?.wardScore || 0),
        kp: Stats.killParticipation(me, players),
        kda: [me.scores?.kills || 0, me.scores?.deaths || 0, me.scores?.assists || 0],
        champion: me.championName || '',
        opponent: opp?.championName || '',
        riotId: id,
        mode: all.gameData.gameMode || '',
    };
}

function newGame(s) {
    return { riotId: s.riotId, champion: s.champion, opponent: s.opponent, mode: s.mode, samples: [], marks: {}, won: null, ended: false };
}

// Adds a reading to a game; a clock that jumped back is another game.
function addSample(g, s) {
    const last = g?.samples.at(-1);
    if (!g || g.ended || g.riotId !== s.riotId || (last && s.t < last.t - 60)) g = newGame(s);
    const prev = g.samples.at(-1);
    if (prev && s.t <= prev.t) return g;
    if (!g.opponent) g.opponent = s.opponent;
    for (const at of MARKS) {
        if (!g.marks[at] && s.t >= at && s.t <= at + MARK_SLACK) {
            g.marks[at] = { cs: s.cs, oppCs: s.oppCs, vision: s.vision, kp: s.kp, lead: s.lead };
        }
    }
    const { t, lead, kills, cs, vision, kp, kda } = s;
    g.samples.push({ t, lead, kills, cs, vision, kp, kda });
    return g;
}

// ── The player's own average at each mark ───────────────────────────────────

function loadMarks() {
    return require('./json-store').loadJson(state.paths.gameMarks, {}, 'game marks',
        (v) => v !== null && typeof v === 'object' && !Array.isArray(v));
}

const keyOf = (riotId) => String(riotId || '').trim().toLowerCase();

function averages(riotId) {
    const games = loadMarks()[keyOf(riotId)] || [];
    const out = {};
    for (const at of MARKS) {
        const rows = games.map((g) => g[at]).filter(Boolean);
        const avg = (key) => {
            const v = rows.map((r) => r[key]).filter((n) => typeof n === 'number');
            return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
        };
        if (rows.length) out[at] = { games: rows.length, cs: avg('cs'), vision: avg('vision'), kp: avg('kp') };
    }
    return out;
}

// Only real Summoner's Rift games count, and only for saved accounts.
function saveMarks(g) {
    if (g.mode !== 'CLASSIC' || !Object.keys(g.marks).length) return;
    const { loadAccounts } = require('./storage');
    const key = keyOf(g.riotId);
    if (!loadAccounts().some((a) => keyOf(a.riotId) === key)) return;
    const data = loadMarks();
    data[key] = [...(data[key] || []), g.marks].slice(-KEEP);
    require('./json-store').saveJson(state.paths.gameMarks, data, 'game marks');
}

function forgetMarks(riotId) {
    const data = loadMarks();
    if (!data[keyOf(riotId)]) return;
    delete data[keyOf(riotId)];
    require('./json-store').saveJson(state.paths.gameMarks, data, 'game marks');
}

function renameMarks(oldId, newId) {
    const data = loadMarks();
    if (!data[keyOf(oldId)] || !keyOf(newId) || keyOf(oldId) === keyOf(newId)) return;
    data[keyOf(newId)] = [...(data[keyOf(newId)] || []), ...data[keyOf(oldId)]].slice(-KEEP);
    delete data[keyOf(oldId)];
    require('./json-store').saveJson(state.paths.gameMarks, data, 'game marks');
}

// ── After the game ──────────────────────────────────────────────────────────

// The client's end-of-game screen: result, and damage and gold, which the
// running game does not tell. null for a shape it does not know.
function readEndOfGame(eog) {
    const team = (Array.isArray(eog?.teams) ? eog.teams : []).find((t) => t.isPlayerTeam);
    const me = eog?.localPlayer?.stats;
    if (!team || !me) return null;
    const n = (stats, key) => Number(stats?.[key]) || 0;
    const damage = n(me, 'TOTAL_DAMAGE_DEALT_TO_CHAMPIONS');
    const teamDamage = (team.players || []).reduce((s, p) => s + n(p.stats, 'TOTAL_DAMAGE_DEALT_TO_CHAMPIONS'), 0);
    const kills = (team.players || []).reduce((s, p) => s + n(p.stats, 'CHAMPIONS_KILLED'), 0);
    const kda = [n(me, 'CHAMPIONS_KILLED'), n(me, 'NUM_DEATHS'), n(me, 'ASSISTS')];
    const minutes = (Number(eog.gameLength) || 0) / 60;
    return {
        won: !!team.isWinningTeam,
        kda,
        kp: kills ? Math.round(((kda[0] + kda[2]) / kills) * 100) : null,
        damage,
        damageShare: teamDamage ? Math.round((damage / teamDamage) * 100) : null,
        dpm: minutes ? Math.round(damage / minutes) : null,
        gold: n(me, 'GOLD_EARNED'),
        gpm: minutes ? Math.round(n(me, 'GOLD_EARNED') / minutes) : null,
        cs: n(me, 'MINIONS_KILLED') + n(me, 'NEUTRAL_MINIONS_KILLED'),
        vision: n(me, 'VISION_SCORE'),
        duration: Number(eog.gameLength) || 0,
    };
}

// The client fills them in a moment after it says the game is over.
const EOG_TRIES = 4;
async function loadEndOfGame(tries = EOG_TRIES, wait = 3000) {
    const of = game;
    let result = null;
    for (let i = 0; i < tries && !result; i++) {
        if (i) await new Promise((r) => { setTimeout(r, wait).unref?.(); });
        const block = await require('../lcu').request('GET', '/lol-end-of-game/v1/eog-stats-block');
        if (of !== game || isBrawl(null, block?.gameMode)) return;
        result = readEndOfGame(block);
        try {
            if (result) require('./player-notes').recordGame(block);
        } catch { /* logged by saveJson already */ }
    }
    if (!result || !of || of.result) return;
    of.result = result;
    of.won = result.won;
    send('game-progress', view());
}

// ── Following the game ──────────────────────────────────────────────────────

function view() {
    return game;
}

async function tick() {
    if (busy) return;
    busy = true;
    try {
        const all = await liveClient.liveClientGet('allgamedata');
        if (!timer) return; // the game ended while this was read
        misses = 0;
        const s = readSample(all);
        if (!s) return;
        const before = game;
        game = addSample(game, s);
        if (game !== before) game.averages = averages(s.riotId); // once per game: a file read
        const end = (all.events?.Events || []).find((e) => e.EventName === 'GameEnd');
        if (end) game.won = end.Result === 'Win';
        send('game-progress', view());
    } catch {
        // Still loading, or just closed.
        if (++misses >= MAX_MISSES) finish();
    } finally {
        busy = false;
    }
}

function stop() {
    clearInterval(timer);
    timer = null;
}

// The game is over, or gone for good (the client closed): keep its marks.
function finish() {
    stop();
    if (!game || game.ended) return;
    game.ended = true;
    try { saveMarks(game); } catch (e) { console.log('[Recorder]', e.message); }
    send('game-progress', view());
}

function onGameflowPhase(phase) {
    if (phase === 'InProgress') {
        if (timer) return;
        misses = 0;
        timer = setInterval(tick, POLL_MS);
        timer.unref?.();
        tick();
    } else if (phase !== 'Reconnect' && timer) {
        finish();
    }
    if (phase === 'EndOfGame') loadEndOfGame().catch(() => {});
}

module.exports = { onGameflowPhase, readSample, addSample, averages, saveMarks, forgetMarks, renameMarks, readEndOfGame, view, loadEndOfGame, finish, _tick: tick, _setGame: (g) => { game = g; }, _game: () => game };
