const { ipcMain } = require('electron');
const lcu = require('../lcu');
const state = require('../state');
const championData = require('../services/champion-data');
const riotApi = require('../services/riot-api');
const opgg = require('../services/opgg-api');
const { saveConfig } = require('../services/storage');
const { queueStats, formatLcuRanked } = require('../services/lcu-ranked');
const { recordHonorLevel } = require('../services/honor-watch');
const { liveClientGet } = require('../services/live-client');
// App region of the running client (cached per LCU connection), or null /
// "unknown:<raw>" when it can't be mapped (PBE, ...).
const { getClientRegion } = require('./stats');

const ONLINE_REGION = /^[a-z]+$/;

// Solo rank for a lobby player the LCU doesn't know yet: Riot API (2 requests)
// when a key is set, otherwise or on failure OP.GG.
async function onlineSoloRank(gameName, tagLine, region) {
    if (riotApi.getApiKey()) {
        try {
            return await riotApi.getSoloRank(gameName, tagLine, region);
        } catch (e) {
            console.log(`[Overlay Ranked] ${gameName}#${tagLine} Riot API failed:`, e.message);
        }
    }
    const profile = await opgg.getProfile(gameName, tagLine, region);
    return { tier: profile.tier, lp: profile.lp, winLose: profile.winLose, ratio: profile.ratio };
}

const EMPTY_RANK = { tier: 'Unranked', lp: '', winLose: '', ratio: '' };

// The champion's numeric id from a Data Dragon key ("MonkeyKing") or a
// display name ("Wukong", "Kai'Sa").
function championIdOf(champion) {
    const text = String(champion || '');
    return championData.getChampionIdByKey(text)
        ?? championData.getChampionMap()[text.toLowerCase()]
        ?? null;
}

// How a player does on the champion they play this game, from OP.GG's
// season numbers: { champGames, champWins, mainChampion, poolSize, games,
// seasonRecord }. {} when OP.GG has nothing or the server is not covered.
async function championRecord(p, championName) {
    if (!p.gameName || !p.tagLine || !championName) return {};
    const region = await getClientRegion();
    if (!region || !ONLINE_REGION.test(region) || region === 'cn') return {};
    try {
        const profile = await opgg.getProfile(p.gameName, p.tagLine, region);
        const pool = Array.isArray(profile.championPool) ? profile.championPool : [];
        const id = championIdOf(championName);
        const want = String(championName).toLowerCase().replace(/[^a-z]/g, '');
        const champ = pool.find((c) => (id !== null && c.id === id) || String(c.name).toLowerCase().replace(/[^a-z]/g, '') === want);
        const m = /(\d+)W\s+(\d+)L/.exec(profile.winLose || '');
        return {
            champGames: champ ? champ.games : 0,
            champWins: champ ? champ.wins : 0,
            mainChampion: pool[0]?.name || '',
            poolSize: pool.length,
            games: m ? Number(m[1]) + Number(m[2]) : null,
            seasonRecord: m ? { winLose: profile.winLose, ratio: profile.ratio || '' } : null,
        };
    } catch {
        return {};
    }
}

// Rank and champion record as one object. The client may not tell a player's
// losses; the win rate then comes from the season record.
function mergeRecord(rank, champ) {
    const { seasonRecord, ...rest } = champ || {};
    const out = { ...rank, ...rest };
    if (!out.winLose && seasonRecord && out.tier && out.tier !== 'Unranked') Object.assign(out, seasonRecord);
    return out;
}

// Marks a lookup that couldn't be resolved (as opposed to a resolved-but-
// actually-unranked player) so callers know it's worth retrying.
const FAILED_RANK = { ...EMPTY_RANK, failed: true };

// Solo rank of any player by Riot ID (or legacy summoner name): the LCU
// first, then the online sources for the client's server.
async function soloRankForPlayer(p) {
    const key = p.tagLine ? `${p.gameName || p.summonerName}#${p.tagLine}` : (p.gameName || p.summonerName);
    try {
        let summoner = null;

        if (p.gameName && p.tagLine) {
            try {
                summoner = await lcu.request('GET',
                    `/lol-summoner/v2/summoners/by-riot-id/${encodeURIComponent(p.gameName)}/${encodeURIComponent(p.tagLine)}`
                );
            } catch { /* try fallback */ }
        }

        if (!summoner?.puuid && p.summonerName) {
            try {
                const res = await lcu.request('GET',
                    `/lol-summoner/v1/summoners?name=${encodeURIComponent(p.summonerName)}`
                );
                summoner = Array.isArray(res) ? res[0] : res;
            } catch { /* skip */ }
        }

        if (summoner?.puuid) {
            const ranked = await lcu.request('GET', `/lol-ranked/v1/ranked-stats/${summoner.puuid}`);
            // null is a failed request, not an unranked player: look online then.
            if (ranked) return formatLcuRanked(queueStats(ranked, 'RANKED_SOLO_5x5')) || { ...EMPTY_RANK };
        }

        // The LCU hasn't cached this Riot ID locally yet (common for
        // lobby/champ-select players it hasn't looked up before). Fall back to
        // the online sources instead of silently reporting "Unranked", but
        // only for a server they cover.
        if (p.gameName && p.tagLine) {
            const region = await getClientRegion();
            if (!region || !ONLINE_REGION.test(region) || region === 'cn') return { ...FAILED_RANK };
            try {
                return await onlineSoloRank(p.gameName, p.tagLine, region);
            } catch (e) {
                console.log(`[Ranked] ${key} online fallback failed:`, e.message);
                return { ...FAILED_RANK };
            }
        }
        return { ...FAILED_RANK };
    } catch (e) {
        console.log(`[Ranked] ${key}:`, e.message);
        return { ...FAILED_RANK };
    }
}

// The game's position names (Live Client, GEP) to OP.GG's.
const OVERLAY_POSITIONS = { TOP: 'top', JUNGLE: 'jungle', MIDDLE: 'mid', MID: 'mid', BOTTOM: 'adc', ADC: 'adc', UTILITY: 'support', SUPPORT: 'support' };

// The overlay page may only change these, with these values: the hotkey is
// one of the choices it offers (any string used to be registered globally).
const OVERLAY_HOTKEYS = ['Ctrl+Shift+H', 'Ctrl+Shift+X', 'Ctrl+Shift+O', 'F9', 'F10'];
function cleanOverlaySettings(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    if (OVERLAY_HOTKEYS.includes(s.hotkey)) out.hotkey = s.hotkey;
    for (const k of ['locked', 'showRanked', 'showBuilds']) if (typeof s[k] === 'boolean') out[k] = s[k];
    if ([6, 7, 8, 9, 10].includes(s.csGoal)) out.csGoal = s.csGoal;
    return out;
}

function register() {
    // ── Window controls ────────────────────────────────────────────────────────
    ipcMain.on('overlay-interactive', (_, on) => {
        if (state.overlayWindow && !state.overlayWindow.isDestroyed()) {
            state.overlayWindow.setIgnoreMouseEvents(!on, { forward: true });
        }
    });

    // Dragged by the page (pointer moves); kept when the drag ends.
    ipcMain.on('overlay-move', (_, x, y) => {
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        if (state.overlayWindow && !state.overlayWindow.isDestroyed()) {
            state.overlayWindow.setPosition(Math.round(x), Math.round(y));
        }
    });

    ipcMain.on('overlay-save-position', () => {
        if (!state.overlayWindow || state.overlayWindow.isDestroyed()) return;
        const [x, y] = state.overlayWindow.getPosition();
        state.config.overlayX = x;
        state.config.overlayY = y;
        saveConfig();
    });

    ipcMain.on('overlay-resize', (_, w, h) => {
        if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1 || w > 4000 || h > 4000) return;
        if (state.overlayWindow && !state.overlayWindow.isDestroyed()) {
            state.overlayWindow.setSize(Math.round(w), Math.round(h));
        }
    });

    ipcMain.handle('overlay-get-position', () => {
        if (!state.overlayWindow || state.overlayWindow.isDestroyed()) return { x: 0, y: 0 };
        const [x, y] = state.overlayWindow.getPosition();
        return { x, y };
    });

    // ── Opacity ────────────────────────────────────────────────────────────────
    // The page applies it (CSS); the window's own opacity stays at 1.
    ipcMain.handle('overlay-set-opacity', (_, opacity) => {
        const val = Math.max(0.1, Math.min(1.0, Number(opacity) || 1.0));
        state.config.overlayOpacity = val;
        saveConfig();
    });

    // ── Settings ───────────────────────────────────────────────────────────────
    ipcMain.handle('overlay-save-settings', (_, raw) => {
        const settings = cleanOverlaySettings(raw);
        if (settings.hotkey !== undefined && settings.hotkey !== state.config.overlayHotkey) {
            try {
                const { registerOverlayHotkey } = require('../overlay-hotkey');
                registerOverlayHotkey(settings.hotkey);
                state.config.overlayHotkey = settings.hotkey;
                saveConfig();
            } catch (e) {
                console.error('[Overlay] Hotkey re-register failed:', e.message);
            }
        }
        if (settings.locked      !== undefined) state.config.overlayLocked      = settings.locked;
        if (settings.showRanked  !== undefined) state.config.overlayShowRanked  = settings.showRanked;
        if (settings.showBuilds  !== undefined) state.config.overlayShowBuilds  = settings.showBuilds;
        if (settings.csGoal      !== undefined) state.config.overlayCsGoal      = settings.csGoal;
        saveConfig();
        // Push UI updates back to the overlay and to the Settings page
        for (const win of [state.overlayWindow, state.mainWindow]) {
            if (!win || win.isDestroyed()) continue;
            win.webContents.send('overlay-settings-update', {
                showRanked: state.config.overlayShowRanked !== false,
                showBuilds: state.config.overlayShowBuilds !== false,
                locked:     state.config.overlayLocked     || false,
            });
        }
    });

    ipcMain.handle('overlay-reset-position', () => {
        delete state.config.overlayX;
        delete state.config.overlayY;
        saveConfig();
        if (!state.overlayWindow || state.overlayWindow.isDestroyed()) return;
        const { x, y } = require('../windows').defaultOverlayPosition();
        state.overlayWindow.setPosition(x, y);
    });

    // ── Ranked bulk (for overlay ranked panel) ─────────────────────────────────
    // My champion against the lane opponent (win rate on OP.GG).
    ipcMain.handle('overlay-get-matchup', async (event, { champ, opponent, position } = {}) => {
        if (typeof champ !== 'string' || typeof opponent !== 'string') return null;
        try {
            const pos = { TOP: 'top', JUNGLE: 'jungle', MIDDLE: 'mid', BOTTOM: 'adc', UTILITY: 'support' }[position];
            const g = await opgg.getMatchupGuide(champ, opponent, pos);
            return g.winRate === null ? null : { winRate: g.winRate, games: g.games };
        } catch {
            return null;
        }
    });

    ipcMain.handle('overlay-get-ranked-bulk', async (event, players) => {
        const results = {};
        if (!Array.isArray(players)) return results;

        await Promise.allSettled(players.map(async (p) => {
            const name = p.gameName || p.summonerName;
            if (!name) return;
            // Key by full Riot ID (name#tag) so two players sharing a game name but
            // different taglines don't clobber each other's cached ranked data.
            const key = p.tagLine ? `${name}#${p.tagLine}` : name;
            const [rank, champ] = await Promise.all([soloRankForPlayer(p), championRecord(p, p.championName)]);
            results[key] = mergeRecord(rank, champ);
        }));

        return results;
    });

    // ── Build (OP.GG runes, items and skill order) ─────────────────────────────
    ipcMain.handle('overlay-get-builds', async (event, { champKey, gameMode, position } = {}) => {
        if (typeof champKey !== 'string' || !champKey) return { success: false, message: 'No champion yet' };
        try {
            const build = await opgg.getChampionBuild(champKey, OVERLAY_POSITIONS[String(position || '').toUpperCase()] || null,
                require('../../renderer/js/ui-lib.js').buildModeFor(gameMode) === 'aram' ? 'aram' : 'ranked');
            return { success: true, build };
        } catch (e) {
            return { success: false, message: e.message };
        }
    });

    // ── LCU overview (main window dashboard) ──────────────────────────────────
    ipcMain.handle('get-lcu-overview', async () => {
        if (!lcu.connected) return { connected: false };
        try {
            const [summoner, ranked, gameflow, matches, honor] = await Promise.all([
                lcu.request('GET', '/lol-summoner/v1/current-summoner'),
                lcu.request('GET', '/lol-ranked/v1/current-ranked-stats'),
                lcu.request('GET', '/lol-gameflow/v1/gameflow-phase'),
                lcu.request('GET', '/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=9'),
                lcu.request('GET', '/lol-honor-v2/v1/profiles'),
            ]);
            const { isBrawl } = require('../../renderer/js/ui-lib.js');
            if (Array.isArray(matches?.games?.games)) {
                matches.games.games = matches.games.games.filter((g) => !isBrawl(g.queueId, g.gameMode));
            }

            // Mastery: try several endpoint variants (they differ by LCU/client
            // version — see git history for this file); last resort fetches
            // everything and sorts client-side. Candidates within each group are
            // fetched concurrently (order of `endpoints` still decides which
            // result wins if more than one succeeds) rather than one at a time,
            // since they're independent GETs to the same local server and only
            // the first valid one is used.
            const isMasteryList = (res) =>
                Array.isArray(res) && res.length > 0 && res.every(m => m && typeof m.championId === 'number');

            async function firstValidMasteryList(endpoints) {
                if (endpoints.length === 0) return null;
                const results = await Promise.all(endpoints.map(ep => lcu.request('GET', ep)));
                return results.find(isMasteryList) || null;
            }

            const masteryTries = [
                '/lol-champion-mastery/v1/local-player/top-champion-masteries?count=8',
                summoner?.puuid
                    ? `/lol-champion-mastery/v1/champion-masteries/by-puuid/${summoner.puuid}/top?count=8`
                    : null,
                summoner?.puuid
                    ? `/lol-champion-mastery/v1/players/${summoner.puuid}/champion-mastery/top?count=8`
                    : null,
                '/lol-champion-mastery/v1/champion-masteries/top?count=8',
            ].filter(Boolean);

            let mastery = await firstValidMasteryList(masteryTries);

            // Last resort: these two return everything for the current summoner
            // (unsorted, unfiltered), so there's no path-shape to get wrong —
            // just sort client-side and take the top 8.
            if (!mastery) {
                const all = await firstValidMasteryList([
                    '/lol-champion-mastery/v1/local-player/champion-mastery',
                    '/lol-champion-mastery/v1/champion-masteries',
                ]);
                if (all) {
                    mastery = [...all].sort((a, b) => (b.championPoints || 0) - (a.championPoints || 0)).slice(0, 8);
                }
            }

            // Every candidate above is a guess at the real endpoint for this
            // client version — individual 404s are expected and not logged, but
            // if every single one failed that's worth knowing about.
            if (!mastery) {
                console.warn('[Mastery] all candidate endpoints failed or returned no usable data for this client version');
            }
            console.log(`[Mastery] fetched ${mastery?.length ?? 0} champions`);

            // Context data — depends on current phase
            let lobby = null, queueSearch = null, liveGame = null;
            if (gameflow === 'Lobby') {
                lobby = await lcu.request('GET', '/lol-lobby/v2/lobby');
            } else if (gameflow === 'Matchmaking') {
                queueSearch = await lcu.request('GET', '/lol-matchmaking/v1/search');
            } else if (gameflow === 'InProgress') {
                // Live client data (port 2999, HTTPS, no auth). The game clock
                // is in gamestats, HP in activeplayer.
                try {
                    const [player, stats] = await Promise.all([
                        liveClientGet('activeplayer'),
                        liveClientGet('gamestats'),
                    ]);
                    liveGame = { ...player, gameTime: stats?.gameTime };
                } catch { /* client data not available yet */ }
            }

            // state.currentAccount is only ever set by launching an account
            // through this app and is never corrected afterward — if the user
            // manually switches to a different account directly in the Riot
            // Client, it silently goes stale. Verify it against the summoner we
            // actually just fetched before trusting it, so a stale value can't
            // attribute one account's honor data to a different account's record.
            const loggedInRiotId = summoner?.gameName && summoner?.tagLine
                ? `${summoner.gameName}#${summoner.tagLine}`.toLowerCase()
                : null;
            const isCurrentAccountReallyLoggedIn = loggedInRiotId
                && state.currentAccount?.riotId?.toLowerCase() === loggedInRiotId;
            if (typeof honor?.honorLevel === 'number' && isCurrentAccountReallyLoggedIn) {
                recordHonorLevel(state.currentAccount.username, honor.honorLevel);
            }

            return {
                connected: true,
                summoner, ranked, gameflow,
                matches: matches?.games?.games || [],
                mastery: Array.isArray(mastery) ? mastery : [],
                honor, lobby, queueSearch, liveGame,
                ddragonVersion: championData.getLatestVersion(),
                idToNameMap:    championData.getIdToNameMap(),
                championNames:  Object.fromEntries(championData.getChampionList().map((c) => [c.id, c.name])),
            };
        } catch (e) {
            console.error('[LCU Overview]', e.message);
            return { connected: false };
        }
    });
}

module.exports = { register, soloRankForPlayer, championRecord, championIdOf, mergeRecord, cleanOverlaySettings };
