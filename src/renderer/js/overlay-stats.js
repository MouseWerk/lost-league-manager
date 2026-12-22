// Game numbers for the overlay's Game and Players panels, from Live Client
// data (all_players, events). Only what the scoreboard (Tab) and the kill
// feed show in the game, and when taken objectives come back; nothing about
// enemy cooldowns (Riot policy). Loaded before overlay.js; tests require it.
(function (root) {
  "use strict";

  const OBJECTIVES = {
    DragonKill: "dragons",
    BaronKill: "barons",
    HeraldKill: "heralds",
    HordeKill: "grubs",
    AtakhanKill: "atakhan",
  };

  // Whose tower or inhibitor it was, from its name (Turret_T1_L_03_A,
  // Turret_TOrder_L1_..., Barracks_T2_R1): blue is ORDER, red CHAOS.
  function ownerOf(name) {
    if (/_T(1|100|Order)_/i.test(name)) return "ORDER";
    if (/_T(2|200|Chaos)_/i.test(name)) return "CHAOS";
    return null;
  }

  function teamOf(players, name) {
    const p = (players || []).find((x) => x.riotIdGameName === name || x.summonerName === name || x.riotId === name);
    return p ? p.team : null;
  }

  // Full item prices (Data Dragon) by item id. The game's own `price` is not
  // documented as the full price, so it only stands in for unknown items.
  let prices = {};
  function setPrices(map) {
    if (map && typeof map === "object") prices = map;
  }

  // Item value of one player.
  function playerGold(p) {
    return ((p && p.items) || []).reduce((s, it) => s + (prices[it.itemID] || it.price || 0) * (it.count || 1), 0);
  }

  // Item value a team holds (what Tab shows as items), not gold earned.
  function itemGold(players, team) {
    return (players || []).filter((p) => p.team === team).reduce((s, p) => s + playerGold(p), 0);
  }

  function kills(players, team) {
    return (players || []).filter((p) => p.team === team).reduce((s, p) => s + (p.scores?.kills || 0), 0);
  }

  // Towers and the big monsters per team, from the game's event feed.
  // A tower named Turret_T1_... belongs to blue (ORDER), so red took it.
  function objectives(events, players) {
    const blank = () => ({ towers: 0, inhibitors: 0, dragons: 0, barons: 0, heralds: 0, grubs: 0, atakhan: 0 });
    const out = { ORDER: blank(), CHAOS: blank() };
    for (const e of events || []) {
      if (e.EventName === "TurretKilled" || e.EventName === "InhibKilled") {
        const name = String(e.TurretKilled || e.InhibKilled || "");
        const owner = ownerOf(name);
        if (!owner) continue;
        const taker = owner === "ORDER" ? "CHAOS" : "ORDER";
        out[taker][e.EventName === "TurretKilled" ? "towers" : "inhibitors"]++;
        continue;
      }
      const key = OBJECTIVES[e.EventName];
      if (!key) continue;
      const team = teamOf(players, e.KillerName);
      if (team && out[team]) out[team][key]++;
    }
    return out;
  }

  // Share of the team's kills you took part in, 0-100, or null before any.
  function killParticipation(me, players) {
    if (!me) return null;
    const team = kills(players, me.team);
    if (!team) return null;
    return Math.round((((me.scores?.kills || 0) + (me.scores?.assists || 0)) / team) * 100);
  }

  // The enemy in your position (lane opponent), when positions are known.
  function laneOpponent(me, players) {
    if (!me || !me.position || me.position === "NONE") return null;
    return (players || []).find((p) => p.team !== me.team && p.position === me.position) || null;
  }

  // Short labels for a player, as Porofessor shows them, from their solo
  // record (wins, losses / winLose) and season games on the champion they
  // play (overlay-handlers.js championRecord). Most telling first.
  function playerTags(rec, championName) {
    const tags = [];
    if (!rec) return tags;
    const m = /(\d+)W\s+(\d+)L/.exec(rec.winLose || "");
    const known = !!m; // without the record there is no win rate to judge
    const wins = m ? Number(m[1]) : 0;
    const losses = m ? Number(m[2]) : 0;
    const games = rec.games ?? (m ? wins + losses : null);
    const champGames = rec.champGames;
    if (typeof champGames === "number" && games) {
      if (champGames >= 20 && champGames / games >= 0.5) tags.push({ text: "One-trick", tone: "info" });
      else if (championName && rec.mainChampion && rec.mainChampion === championName && champGames >= 10) tags.push({ text: "Main", tone: "info" });
      if (champGames === 0 && rec.poolSize >= 10 && games >= 30) tags.push({ text: "New on champ", tone: "good" });
      if (champGames >= 10) {
        const wr = Math.round((rec.champWins / champGames) * 100);
        if (wr >= 60) tags.push({ text: `${wr}% on champ`, tone: "bad" });
      }
    }
    if (games !== null && games !== undefined) {
      if (games > 0 && games < 15) tags.push({ text: "Few games", tone: "neutral" });
      if (known && wins + losses >= 20) {
        const wr = Math.round((wins / (wins + losses)) * 100);
        if (wr >= 60) tags.push({ text: "High win rate", tone: "bad" });
        else if (wr <= 43) tags.push({ text: "Low win rate", tone: "good" });
      }
    }
    return tags;
  }

  // Labels from a player's last games (scout.js): streak, form, playing
  // outside their main role, and who queues together (same number).
  function scoutTags(scout) {
    const tags = [];
    if (!scout) return tags;
    if (scout.premade) tags.push({ text: `Group ${scout.premade}`, tone: "info" });
    const r = scout.recent;
    if (!r) return tags;
    if (r.streak >= 3) tags.push({ text: `${r.streak} win streak`, tone: "bad" });
    else if (r.streak <= -3) tags.push({ text: `${-r.streak} loss streak`, tone: "good" });
    if (r.games >= 8) {
      if (r.role && r.mainRole && r.role !== r.mainRole && r.mainRoleShare >= 50 && r.roleGames / r.games <= 0.1) {
        tags.push({ text: "Off-role", tone: "good" });
      }
      const wr = r.wins / r.games;
      if (wr >= 0.65) tags.push({ text: "On form", tone: "bad" });
      else if (wr <= 0.35) tags.push({ text: "Off form", tone: "good" });
    }
    return tags;
  }

  // The tags judge a player as an enemy: a loss streak is good news. On your
  // own team the same tag means the opposite.
  function tagsFor(tags, onMyTeam) {
    const flip = { good: "bad", bad: "good" };
    return onMyTeam ? tags.map((t) => ({ ...t, tone: flip[t.tone] || t.tone })) : tags;
  }

  // "12W 8L, 3.1 KDA" of the last games, or ''.
  function formText(scout) {
    const r = scout && scout.recent;
    return r ? `${r.wins}W ${r.games - r.wins}L, ${r.kda} KDA` : "";
  }

  // The lead over time as two areas, above the line when your team is ahead,
  // below when behind. samples: [{ t, lead }]; numbers only, so safe as markup.
  function leadChart(samples, width, height) {
    const list = (samples || []).filter((s) => Number.isFinite(s.t) && Number.isFinite(s.lead));
    if (list.length < 2) return "";
    const from = list[0].t;
    const span = Math.max(1, list[list.length - 1].t - from);
    const top = Math.max(1000, ...list.map((s) => Math.abs(s.lead)));
    const mid = height / 2;
    const x = (t) => (((t - from) / span) * width).toFixed(1);
    const y = (v) => (mid - (v / top) * (mid - 2)).toFixed(1);
    // Where the lead changes hands the two areas meet on the line.
    const pts = [list[0]];
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1];
      const b = list[i];
      if (a.lead * b.lead < 0) pts.push({ t: a.t + ((b.t - a.t) * Math.abs(a.lead)) / (Math.abs(a.lead) + Math.abs(b.lead)), lead: 0 });
      pts.push(b);
    }
    const area = (clamp) => `${x(from)},${mid} ${pts.map((p) => `${x(p.t)},${y(clamp(p.lead))}`).join(" ")} ${width},${mid}`;
    const marks = [600, 1200].filter((t) => t > from && t < from + span)
      .map((t) => `<line class="lead-mark" x1="${x(t)}" x2="${x(t)}" y1="0" y2="${height}"></line>`).join("");
    return `<svg class="lead-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Item gold lead over time">${marks}<polygon class="lead-up" points="${area((v) => Math.max(0, v))}"></polygon><polygon class="lead-down" points="${area((v) => Math.min(0, v))}"></polygon><line class="lead-zero" x1="0" x2="${width}" y1="${mid}" y2="${mid}"></line></svg>`;
  }

  // The 10 and 20 minute marks as rows: [{ label, you, average, lane }].
  function markRows(progress) {
    const out = [];
    for (const at of [600, 1200]) {
      const m = progress && progress.marks && progress.marks[at];
      if (!m) continue;
      const avg = (progress.averages || {})[at] || {};
      const min = at / 60;
      out.push({ label: `CS at ${min} min`, you: m.cs, average: avg.cs ?? null, lane: m.oppCs ?? null });
      out.push({ label: `Vision at ${min} min`, you: m.vision, average: avg.vision ?? null, lane: null });
    }
    return out;
  }

  // ── Jungle camps ──────────────────────────────────────────────────────────
  // Overwolf tells when a camp dies even when you did not see it. Only camps
  // the minimap itself shows as respawning get a timer: the rest would be
  // information the game does not give you (Riot policy).
  const CAMP_RESPAWN = { Blue: 300, Red: 300, Gromp: 135, Wolves: 135, Raptors: 135, Krug: 135 };
  function campUpdate(camps, raw, gameTime) {
    const m = /^(Blue|Red|Gromp|Wolves|Raptors|Krug)s? (West|East)$/.exec((raw && raw.name) || "");
    if (!m) return camps;
    const next = { ...camps };
    const isDead = raw.alive === false || raw.alive === "false";
    const shown = Number(raw.icon_status) > 0;
    if (!isDead) delete next[raw.name];
    // The icon seen only later: the time of the kill is not known to you.
    else if (!next[raw.name]) next[raw.name] = shown ? { name: `${m[1]}, ${m[2].toLowerCase()} side`, at: gameTime + CAMP_RESPAWN[m[1]] } : { hidden: true };
    return next;
  }
  function campTimers(camps, gameTime) {
    return Object.values(camps || {}).filter((c) => !c.hidden && c.at > gameTime).sort((a, b) => a.at - b.at);
  }

  // When objectives come back after being taken (what the kill feed and the
  // game's own timers show): next dragon, baron, and each inhibitor.
  // Seconds of game time; only future ones are returned.
  // A team's fourth dragon gives the soul; from then on only Elder spawns.
  const SOUL_DRAGONS = 4;
  const RESPAWN = { DragonKill: 300, ElderKill: 360, BaronKill: 360, InhibKilled: 300 };
  function objectiveTimers(events, gameTime, players) {
    const taken = {};
    const out = [];
    let dragon = null;
    let elder = null;
    let baron = null;
    const inhibs = {};
    for (const e of events || []) {
      if (e.EventName === "DragonKill") {
        if (/Elder/i.test(e.DragonType || "")) elder = Math.max(elder || 0, e.EventTime + RESPAWN.ElderKill);
        else {
          const team = teamOf(players, e.KillerName);
          if (team) taken[team] = (taken[team] || 0) + 1;
          if (team && taken[team] >= SOUL_DRAGONS) elder = Math.max(elder || 0, e.EventTime + RESPAWN.ElderKill);
          else dragon = Math.max(dragon || 0, e.EventTime + RESPAWN.DragonKill);
        }
      }
      if (e.EventName === "BaronKill") baron = Math.max(baron || 0, e.EventTime + RESPAWN.BaronKill);
      if (e.EventName === "InhibKilled") inhibs[e.InhibKilled] = e.EventTime + RESPAWN.InhibKilled;
    }
    // After a soul or an Elder kill the next spawn is Elder.
    if (elder && elder > gameTime && (!dragon || elder >= dragon)) out.push({ name: "Elder Dragon", at: elder });
    else if (dragon && dragon > gameTime) out.push({ name: "Dragon", at: dragon });
    if (baron && baron > gameTime) out.push({ name: "Baron", at: baron });
    for (const [id, at] of Object.entries(inhibs)) {
      if (at <= gameTime) continue;
      const side = ownerOf(id) === "ORDER" ? "Blue" : "Red";
      out.push({ name: `${side} inhibitor`, at });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  const api = { setPrices, itemGold, playerGold, kills, objectives, killParticipation, laneOpponent, teamOf, playerTags, scoutTags, tagsFor, formText, leadChart, markRows, campUpdate, campTimers, objectiveTimers };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OverlayStats = api;
})(this);
