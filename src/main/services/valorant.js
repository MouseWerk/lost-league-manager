const state = require('../state');
const { loadJson, saveJson } = require('./json-store');

// Valorant: the app only starts it, through the Riot Client (see launch.js).
// It reads no ranks, store, wallet, games or loadout: Riot allows none of
// that through the game's own servers. The one thing asked is the Riot
// Client's local chat presence, to not close a running match.

// The "sessionLoopState" in a Valorant chat presence's private part (base64
// JSON): 'MENUS', 'PREGAME' (agent select) or 'INGAME'. Newer clients nest it
// in matchPresenceData. Null when it is not there.
function presenceLoopState(privateB64) {
    try {
        const p = JSON.parse(Buffer.from(String(privateB64 || ''), 'base64').toString('utf8'));
        const s = p?.matchPresenceData?.sessionLoopState || p?.sessionLoopState;
        return typeof s === 'string' ? s : null;
    } catch {
        return null;
    }
}

// Where the signed-in player is in Valorant, from the Riot Client's own chat
// presence: a local call, no request to Riot's game servers. Null when it
// cannot be read.
async function valorantLoopState() {
    try {
        const rc = require('../ipc/launch').riotClientRequest;
        const [session, presences] = await Promise.all([rc('GET', '/chat/v1/session'), rc('GET', '/chat/v4/presences')]);
        const puuid = session?.data?.puuid;
        if (!puuid) return null;
        const mine = (presences?.data?.presences || []).find((p) => p?.puuid === puuid && p?.product === 'valorant');
        return mine ? presenceLoopState(mine.private) : null;
    } catch {
        return null;
    }
}

// Versions up to 1.16.2 kept Valorant data per account in valorant.json.
// Nothing reads it any more; a deleted account's part still goes with it.
function forgetAccount(username) {
    const data = loadJson(state.paths.valorant, {}, 'valorant', (v) => v !== null && typeof v === 'object' && !Array.isArray(v));
    const key = typeof username === 'string' ? username.toLowerCase() : '';
    if (!Object.hasOwn(data, key)) return;
    delete data[key];
    try {
        saveJson(state.paths.valorant, data, 'valorant');
    } catch { /* logged by saveJson already */ }
}

module.exports = { presenceLoopState, valorantLoopState, forgetAccount };
