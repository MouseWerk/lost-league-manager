// Ranked stats from the League client (/lol-ranked/v1/ranked-stats/<puuid>,
// current-ranked-stats) as the app shows them.

function capFirst(s) {
    return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : '';
}

// One queue ("RANKED_SOLO_5x5", "RANKED_FLEX_SR") of a ranked-stats reply:
// in queueMap and queues; some client versions had it at the top level.
function queueStats(ranked, queueType) {
    return ranked?.queueMap?.[queueType]
        || (Array.isArray(ranked?.queues) ? ranked.queues.find(q => q?.queueType === queueType) : null)
        || ranked?.[queueType]
        || null;
}

// The client may leave out other players' losses and send 0. That many wins
// without a loss is taken as "not known" rather than a 100% win rate.
const WINS_WITHOUT_LOSS = 10;

// { tier, lp, winLose, ratio, raw* } or null when the queue has no rank.
function formatLcuRanked(q) {
    if (!q || !q.tier || q.tier === 'NONE' || q.tier === 'UNRANKED') return null;
    const isApex = ['MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(q.tier);
    const tier   = isApex ? capFirst(q.tier) : `${capFirst(q.tier)} ${q.division || ''}`.trim();
    const w = q.wins   || 0;
    const l = q.losses || 0;
    const known = !(l === 0 && w >= WINS_WITHOUT_LOSS);
    return {
        tier,
        lp:      `${q.leaguePoints ?? 0} LP`,
        winLose: known ? `${w}W ${l}L` : '',
        ratio:   known && w + l > 0 ? `${Math.round(w / (w + l) * 100)}%` : '',
        // Unformatted values for rank-history tracking.
        rawTier:     q.tier,
        rawDivision: q.division,
        rawLp:       q.leaguePoints,
    };
}

module.exports = { queueStats, formatLcuRanked };
