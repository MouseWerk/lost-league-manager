const state = require('../state');
const vault = require('./vault');

// Your own notes about players, and who you have already played with. Kept in
// one file on this PC, keyed by lower-cased Riot ID. Players whose names the
// game hides never get here: callers pass only names the game shows.

const MAX_NOTE = 200;
const MAX_MET = 3000; // the oldest go first
const TONES = ['good', 'neutral', 'bad'];

const keyOf = (riotId) => String(riotId || '').trim().toLowerCase();
const isRiotId = (v) => typeof v === 'string' && /^[^#]{1,32}#[^#]{1,10}$/.test(v.trim());

function load() {
    const data = require('./json-store').loadJson(state.paths.playerNotes, {}, 'player notes', (v) => v !== null && typeof v === 'object' && !Array.isArray(v));
    // Without a prototype, so that a name such as "constructor" is only a key.
    return { lastGame: data.lastGame || 0, notes: Object.assign(Object.create(null), data.notes), met: Object.assign(Object.create(null), data.met) };
}

function save(data) {
    require('./json-store').saveJson(state.paths.playerNotes, data, 'player notes');
}

// { success } - an empty text removes the note.
function setNote(riotId, text, tone) {
    if (vault.isVaultLocked()) return vault.lockedResult();
    if (!isRiotId(riotId)) return { success: false, message: 'This player has no Riot ID' };
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE);
    const data = load();
    if (clean) data.notes[keyOf(riotId)] = { riotId: riotId.trim(), text: clean, tone: TONES.includes(tone) ? tone : 'neutral', at: Date.now() };
    else delete data.notes[keyOf(riotId)];
    try {
        save(data);
    } catch (e) {
        return { success: false, message: e.message };
    }
    return { success: true, note: data.notes[keyOf(riotId)] || null };
}

// Adds `note` and `met` to player rows ({ gameName, tagLine, hidden, isSelf }).
function attach(players) {
    if (vault.isVaultLocked() || !Array.isArray(players) || !players.length) return players;
    const data = load();
    for (const p of players) {
        if (!p || p.hidden || p.isSelf || !p.gameName || !p.tagLine) continue;
        const key = keyOf(`${p.gameName}#${p.tagLine}`);
        p.note = data.notes[key] || null;
        p.met = data.met[key] || null;
    }
    return players;
}

// The client's end-of-game block: counts everyone in it once per game.
function recordGame(eog, now = Date.now()) {
    if (vault.isVaultLocked()) return false;
    const teams = Array.isArray(eog?.teams) ? eog.teams : [];
    const gameId = Number(eog?.gameId) || 0;
    if (!gameId || !teams.some((t) => t.isPlayerTeam)) return false;
    const data = load();
    if (data.lastGame === gameId) return false;
    data.lastGame = gameId;
    const won = !!teams.find((t) => t.isPlayerTeam).isWinningTeam;
    for (const t of teams) {
        for (const p of t.players || []) {
            const riotId = `${p.riotIdGameName || ''}#${p.riotIdTagLine || ''}`;
            if (p.isLocalPlayer || p.botPlayer || !isRiotId(riotId)) continue;
            const old = data.met[keyOf(riotId)] || { with: 0, withWins: 0, against: 0, againstWins: 0 };
            const side = t.isPlayerTeam ? 'with' : 'against';
            data.met[keyOf(riotId)] = {
                ...old,
                [side]: old[side] + 1,
                [`${side}Wins`]: old[`${side}Wins`] + (won ? 1 : 0),
                at: now,
                champion: String(p.championName || ''),
            };
        }
    }
    const keys = Object.keys(data.met);
    if (keys.length > MAX_MET) {
        keys.sort((a, b) => data.met[a].at - data.met[b].at);
        for (const k of keys.slice(0, keys.length - MAX_MET)) delete data.met[k];
    }
    save(data);
    return true;
}

module.exports = { setNote, attach, recordGame, MAX_NOTE, MAX_MET };
