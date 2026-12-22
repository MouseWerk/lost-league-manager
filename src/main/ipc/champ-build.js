const { ipcMain } = require('electron');
const lcu = require('../lcu');
const state = require('../state');
const opgg = require('../services/opgg-api');
const championData = require('../services/champion-data');
const clientImport = require('../services/client-import');

// Champ select build import: the OP.GG runes and items for the champion the
// player has picked (or is hovering), and putting them into the client.

const LCU_POSITIONS = { top: 'top', jungle: 'jungle', middle: 'mid', bottom: 'adc', utility: 'support' };

// The local player's champion (picked or hovered), position and whether the
// pick is locked in, from a champ select session. null outside champ select.
function pickFromSession(s) {
    if (!s || !Array.isArray(s.myTeam)) return null;
    const me = s.myTeam.find((m) => m.cellId === s.localPlayerCellId);
    const championId = me?.championId || me?.championPickIntent || 0;
    const picks = (Array.isArray(s.actions) ? s.actions.flat() : []).filter((a) => a?.type === 'pick');
    const mine = picks.filter((a) => a.actorCellId === s.localPlayerCellId);
    return {
        championId,
        position: LCU_POSITIONS[String(me?.assignedPosition || '').toLowerCase()] || null,
        // Also after a trade, when the champion is no longer the picked one.
        // Without any pick actions (ARAM) the champion is given, so it counts.
        locked: !!championId && (mine.some((a) => a.completed) || (!picks.length && !!me?.championId)),
    };
}

// The same, plus the game mode (ARAM has its own builds).
async function currentPick(session) {
    const pick = pickFromSession(session || await lcu.request('GET', '/lol-champ-select/v1/session'));
    if (!pick?.championId) return pick;
    const flow = await lcu.request('GET', '/lol-gameflow/v1/session');
    // OP.GG builds exist for Summoner's Rift and ARAM (ARAM Mayhem uses them
    // too), not for Arena, URF, ...
    const { buildModeFor } = require('../../renderer/js/ui-lib.js');
    return { ...pick, mode: buildModeFor(flow?.gameData?.queue?.gameMode) };
}

function championInfo(championId) {
    const key = championData.getIdToNameMap()[championId] || null;
    const entry = key ? championData.getChampionList().find((c) => c.key === key) : null;
    return { key, name: entry?.name || key || '', icon: key ? championData.getIdToImageMap()[key] || null : null };
}

async function buildForPick(pick, position) {
    if (!pick.mode) throw new Error('No OP.GG builds for this game mode');
    const champ = championInfo(pick.championId);
    if (!champ.key) throw new Error('Unknown champion');
    const pos = opgg.BUILD_POSITIONS.includes(position) ? position : pick.position;
    const build = await opgg.getChampionBuild(champ.key, pos, pick.mode);
    return { champ, build };
}

// Champion select around you: the enemies picked so far (with their lane if
// the game shows it) and your party members' picks.
async function draftContext(session, pick) {
    const s = session || await lcu.request('GET', '/lol-champ-select/v1/session');
    const enemies = (Array.isArray(s?.theirTeam) ? s.theirTeam : [])
        .filter((m) => m.championId > 0)
        .map((m) => ({ ...championInfo(m.championId), championId: m.championId, position: LCU_POSITIONS[String(m.assignedPosition || '').toLowerCase()] || null }));
    const lobby = await lcu.request('GET', '/lol-lobby/v2/lobby');
    const party = new Set((lobby?.members || []).map((m) => m.puuid).filter(Boolean));
    const me = (s?.myTeam || []).find((m) => m.cellId === s.localPlayerCellId);
    const duo = (s?.myTeam || [])
        .filter((m) => m.cellId !== s?.localPlayerCellId && m.puuid && party.has(m.puuid) && (m.championId || m.championPickIntent))
        .map((m) => ({ ...championInfo(m.championId || m.championPickIntent), position: LCU_POSITIONS[String(m.assignedPosition || '').toLowerCase()] || null }));
    const lane = pick?.position ? enemies.find((e) => e.position === pick.position) : null;
    return { enemies, duo, laneOpponent: lane?.key || null, myPuuid: me?.puuid || null };
}

async function getMatchup(opponentKey, position) {
    if (!lcu.connected) return { success: false, message: 'The League client is not running' };
    await championData.whenReady();
    const pick = await currentPick();
    if (!pick?.championId) return { success: false, message: 'Pick or hover a champion first' };
    const me = championInfo(pick.championId);
    const opp = championData.getChampionList().find((c) => c.key === opponentKey);
    if (!me.key || !opp) return { success: false, message: 'Unknown champion' };
    try {
        const guide = await opgg.getMatchupGuide(me.key, opp.key, position || pick.position);
        // Your own games against this champion, from the saved games.
        const { matchupStats } = require('../../renderer/js/ui-lib.js');
        const riotId = state.currentAccount?.riotId;
        const mine = riotId ? matchupStats(require('../services/matches').getStoredMatches(riotId)).find((r) => r.opponent === opp.key) : null;
        return { success: true, champion: me.name, opponent: opp.name, opponentKey: opp.key, guide, mine: mine || null, version: championData.getLatestVersion() };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

async function getDuoSynergy() {
    if (!lcu.connected) return { success: false };
    await championData.whenReady();
    const pick = await currentPick();
    if (!pick?.championId || !pick.position) return { success: false };
    const me = championInfo(pick.championId);
    const { duo } = await draftContext(null, pick);
    const out = [];
    for (const d of duo) {
        if (!d.key || !d.position || d.position === pick.position) continue;
        try {
            const list = await opgg.getSynergies(me.key, pick.position, d.position);
            const hit = list.find((s) => String(s.championId) === String(championData.getChampionIdByKey(d.key)));
            out.push({ champion: d.name, icon: d.icon, position: d.position, ...(hit ? { winRate: hit.winRate, games: hit.games, rank: hit.rank } : {}), best: list.slice(0, 3).map((s) => s.champion) });
        } catch { /* OP.GG has nothing for this pair */ }
    }
    return { success: true, champion: me.name, duo: out };
}

async function getChampBuild(position) {
    if (!lcu.connected) return { success: false, message: 'The League client is not running' };
    await championData.whenReady();
    const pick = await currentPick();
    if (!pick) return { success: false, message: 'Not in champion select' };
    if (!pick.championId) return { success: false, waiting: true, message: 'Pick or hover a champion first' };
    try {
        const { champ, build } = await buildForPick(pick, position);
        const draft = await draftContext(null, pick).catch(() => ({ enemies: [], duo: [], laneOpponent: null }));
        return { success: true, championId: pick.championId, champion: champ.name, icon: champ.icon, version: championData.getLatestVersion(), build, enemies: draft.enemies, laneOpponent: draft.laneOpponent };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

async function importBuild({ what = 'both', position = null, replaceCurrent = false } = {}) {
    if (!lcu.connected) return { success: false, message: 'The League client is not running' };
    await championData.whenReady();
    const pick = await currentPick();
    if (!pick?.championId) return { success: false, message: 'Pick or hover a champion first' };
    let found;
    try {
        found = await buildForPick(pick, position);
    } catch (e) {
        return { success: false, message: e.message };
    }
    const out = { success: true };
    if (what === 'runes' || what === 'both') out.runes = await clientImport.importRunes(found.build, found.champ.name, { replaceCurrent: !!replaceCurrent });
    if (what === 'items' || what === 'both') out.items = await clientImport.importItemSet(found.build, found.champ.name, pick.championId);
    if (what === 'spells') out.spells = await clientImport.importSpells(found.build);
    out.success = [out.runes, out.items, out.spells].filter(Boolean).every((r) => r.success);
    return out;
}

// Draft help before the pick: the strongest champions of the lane that are
// still open, the ones that beat the lane opponent, and bans: what beats the
// champion you are hovering, then the lane's strongest.
const SHOWN = 6;
async function getDraftHelp(position) {
    if (!lcu.connected) return { success: false };
    await championData.whenReady();
    const session = await lcu.request('GET', '/lol-champ-select/v1/session');
    const pick = await currentPick(session);
    if (!pick) return { success: false };
    const flow = pick.mode ? null : await lcu.request('GET', '/lol-gameflow/v1/session');
    const { buildModeFor } = require('../../renderer/js/ui-lib.js');
    const mode = pick.mode || buildModeFor(flow?.gameData?.queue?.gameMode);
    const pos = opgg.BUILD_POSITIONS.includes(position) ? position : pick.position;
    if (mode !== 'ranked' || !pos) return { success: false };
    try {
        const taken = takenChampions(session);
        const { laneOpponent } = await draftContext(session, { ...pick, position: pos });
        const me = pick.championId ? championInfo(pick.championId) : null;
        const [meta, versus, against] = await Promise.all([
            opgg.getLaneMeta(pos),
            laneOpponent ? opgg.getCounters(laneOpponent, pos).catch(() => []) : [],
            me?.key ? opgg.getCounters(me.key, pos).catch(() => []) : [],
        ]);
        const open = (list) => list.map((c) => {
            const id = c.championId || championData.getChampionMap()[String(c.champion).toLowerCase()] || 0;
            return { ...c, championId: id, icon: id ? championInfo(id).icon : null };
        }).filter((c) => !taken.has(c.championId));
        const best = open(meta);
        const beatMe = open(against);
        const opponent = laneOpponent ? championData.getChampionList().find((c) => c.key === laneOpponent)?.name || laneOpponent : '';
        return {
            success: true,
            position: pos,
            locked: pick.locked,
            champion: me?.name || '',
            opponent,
            picks: best.slice(0, SHOWN),
            counters: open(versus).slice(0, SHOWN),
            bans: [...beatMe.map((c) => ({ ...c, against: true })), ...best.filter((c) => c.championId !== pick.championId && !beatMe.some((b) => b.championId === c.championId))].slice(0, SHOWN),
        };
    } catch (e) {
        return { success: false, message: e.message };
    }
}

// Champion ids banned or locked by the other players of a session.
function takenChampions(session) {
    const out = new Set();
    for (const a of (Array.isArray(session?.actions) ? session.actions.flat() : [])) {
        if (a?.completed && a.championId > 0 && !(a.type === 'pick' && a.actorCellId === session.localPlayerCellId)) out.add(a.championId);
    }
    for (const id of [...(session?.bans?.myTeamBans || []), ...(session?.bans?.theirTeamBans || [])]) if (id > 0) out.add(id);
    return out;
}

// Automatic import once the player has locked a champion (Settings >
// Automation). Never replaces a page of the player's own: when all pages are
// taken, it only adds the item set and says so.
let importedFor = null;
async function autoImportOnLock(session) {
    const { autoImportBuild, autoImportSpells } = state.config;
    if (!autoImportBuild && !autoImportSpells) return null;
    // Champ select sends an update every second; only a new locked pick goes on.
    const quick = pickFromSession(session);
    if (!quick?.locked || importedFor === quick.championId) return null;
    importedFor = quick.championId;
    const pick = await currentPick(session);
    if (!pick.mode) return null; // Arena, URF, ...: nothing to import, nothing to say
    await championData.whenReady();
    try {
        const { champ, build } = await buildForPick(pick, null);
        if (importedFor !== quick.championId) return null; // swapped or left meanwhile
        const out = { champion: champ.name };
        // The spells first: they can only be changed until champ select ends.
        if (autoImportSpells) out.spells = await clientImport.importSpells(build);
        if (autoImportBuild) {
            out.runes = await clientImport.importRunes(build, champ.name);
            out.items = await clientImport.importItemSet(build, champ.name, pick.championId);
        }
        return out;
    } catch (e) {
        return { champion: championInfo(pick.championId).name, error: e.message };
    }
}

function resetAutoImport() {
    importedFor = null;
}

function register() {
    ipcMain.handle('get-champ-build', (event, { position } = {}) => getChampBuild(position));
    ipcMain.handle('import-champ-build', (event, opts) => importBuild(opts && typeof opts === 'object' ? opts : {}));
    ipcMain.handle('get-matchup', (event, { opponentKey, position } = {}) => (typeof opponentKey === 'string' ? getMatchup(opponentKey, position) : { success: false }));
    ipcMain.handle('get-duo-synergy', () => getDuoSynergy());
    ipcMain.handle('get-draft-help', (event, { position } = {}) => getDraftHelp(position));
}

module.exports = { register, draftContext, getMatchup, getDuoSynergy, getDraftHelp, takenChampions, pickFromSession, currentPick, getChampBuild, autoImportOnLock, resetAutoImport };
