// How the players of a game have been doing lately, from their last games on
// OP.GG: form, streak, main role, averages, and who plays together. Only for
// players whose names the game shows (lobby-check.js decides that).

const opgg = require('./opgg-api');

const GAMES = 20;
// Summoner's Rift 5v5 only: roles and CS mean nothing elsewhere, and Riot does
// not allow Brawl or League Classic games in statistics.
const QUEUES = new Set(['Ranked Solo', 'Ranked Flex', 'Normal', 'Quickplay', 'Swiftplay', 'Clash']);
const ROLES = { TOP: 'top', JUNGLE: 'jungle', MID: 'mid', MIDDLE: 'mid', ADC: 'adc', BOTTOM: 'adc', SUPPORT: 'support', UTILITY: 'support' };
const PREMADE_GAMES = 3; // shared games that make two teammates a group

// OP.GG's ids and the start time name one game alike for everyone in it.
const gameKey = (m) => m.id || `${m.createdAt}:${m.duration}`;
const roleOf = (p) => ROLES[String(p || '').toUpperCase()] || null;
const round1 = (n) => Math.round(n * 10) / 10;

// The player's form from their games (matches.js shape, newest first), or
// null without any. streak: 4 = four wins in a row, -3 = three losses.
function formOf(matches, position) {
    const list = (Array.isArray(matches) ? matches : []).filter((m) => QUEUES.has(m.queue) && !m.remake)
        .sort((a, b) => b.createdAt - a.createdAt);
    if (!list.length) return null;
    const sum = (key) => list.reduce((n, m) => n + (m[key] || 0), 0);
    let streak = 0;
    for (const m of list) {
        if (m.win !== list[0].win) break;
        streak += m.win ? 1 : -1;
    }
    const roles = {};
    for (const m of list) { const r = roleOf(m.position); if (r) roles[r] = (roles[r] || 0) + 1; }
    const [mainRole, mainGames] = Object.entries(roles).sort((a, b) => b[1] - a[1])[0] || [null, 0];
    const role = roleOf(position);
    const minutes = sum('duration') / 60;
    return {
        games: list.length,
        wins: list.filter((m) => m.win).length,
        streak,
        results: list.slice(0, 5).map((m) => !!m.win),
        kda: round1((sum('kills') + sum('assists')) / Math.max(1, sum('deaths'))),
        deaths: round1(sum('deaths') / list.length),
        csMin: minutes ? round1(sum('cs') / minutes) : null,
        dpm: minutes ? Math.round(sum('damage') / minutes) : null,
        mainRole,
        mainRoleShare: Math.round((mainGames / list.length) * 100),
        role,
        roleGames: role ? roles[role] || 0 : null,
    };
}

// Groups that queue together: teammates with several recent games in common,
// on the same side (same result). entries: [{ key, team, matches }] ->
// { key: group number }, numbered from 1.
function premadeGroups(entries) {
    const parent = new Map(entries.map((e) => [e.key, e.key]));
    const find = (k) => { while (parent.get(k) !== k) k = parent.get(k); return k; };
    for (let i = 0; i < entries.length; i++) {
        const a = entries[i];
        const mine = new Map((a.matches || []).map((m) => [gameKey(m), m.win]));
        for (const b of entries.slice(i + 1)) {
            if (a.team !== b.team) continue;
            const shared = (b.matches || []).filter((m) => mine.has(gameKey(m)) && mine.get(gameKey(m)) === m.win).length;
            if (shared >= PREMADE_GAMES) parent.set(find(b.key), find(a.key));
        }
    }
    const members = {};
    for (const e of entries) (members[find(e.key)] ||= []).push(e.key);
    const out = {};
    let n = 0;
    for (const group of Object.values(members)) {
        if (group.length < 2) continue;
        n++;
        for (const key of group) out[key] = n;
    }
    return out;
}

const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// players: [{ gameName, tagLine, team, position }] -> { "Name#TAG": { recent,
// premade, lastSeason, peak } }. Players OP.GG does not know are left out.
async function scoutPlayers(players, region) {
    const list = (Array.isArray(players) ? players : []).slice(0, 10)
        .map((p) => ({ gameName: text(p?.gameName, 32), tagLine: text(p?.tagLine, 16), team: text(p?.team, 16), position: text(p?.position, 16) }))
        .filter((p) => p.gameName && p.tagLine);
    const entries = (await Promise.all(list.map(async (p) => {
        try {
            const [matches, profile] = await Promise.all([
                opgg.getRecentMatches(p.gameName, p.tagLine, region, GAMES),
                opgg.getProfile(p.gameName, p.tagLine, region).catch(() => null),
            ]);
            return { key: `${p.gameName}#${p.tagLine}`, team: p.team, position: p.position, matches, lastSeason: profile?.lastSeason || '', peak: profile?.peak || '' };
        } catch {
            return null;
        }
    }))).filter(Boolean);
    const groups = premadeGroups(entries);
    return Object.fromEntries(entries.map((e) => [e.key, { recent: formOf(e.matches, e.position), premade: groups[e.key] || 0, lastSeason: e.lastSeason, peak: e.peak }]));
}

module.exports = { scoutPlayers, formOf, premadeGroups };
