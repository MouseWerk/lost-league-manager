// Loot cleanup for the account signed into the League client: champion shards
// you do not need become Blue Essence, and capsules that need no key open.
//
// A shard of a champion the account owns is only worth its Blue Essence. Of a
// champion it does not own, one shard is kept (it unlocks the champion cheaper)
// and the rest are disenchanted.

const lcu = require('../../lcu');

function shardName(l) {
    return l.itemDesc || l.localizedName || l.lootName || l.lootId;
}

// The shards to disenchant, from /lol-loot/v1/player-loot.
function planShards(loot) {
    const shards = [];
    for (const l of Array.isArray(loot) ? loot : []) {
        if (l?.type !== 'CHAMPION_RENTAL' || !(l.count > 0)) continue;
        if (!l.disenchantRecipeName || !(l.disenchantValue > 0)) continue;
        const owned = l.itemStatus === 'OWNED';
        const count = owned ? l.count : l.count - 1;
        if (count <= 0) continue;
        shards.push({ lootId: l.lootId, recipe: l.disenchantRecipeName, name: shardName(l), count, be: count * l.disenchantValue, owned });
    }
    return shards.sort((a, b) => b.be - a.be);
}

// A recipe opens a capsule on its own when its only ingredient is the capsule.
function keylessOpenRecipe(recipes, lootId) {
    return (Array.isArray(recipes) ? recipes : []).find(r =>
        r?.recipeName && Array.isArray(r.slots) && r.slots.length === 1
        && Array.isArray(r.slots[0].lootIds) && r.slots[0].lootIds.length === 1
        && r.slots[0].lootIds[0] === lootId
        && /OPEN/i.test(String(r.type || r.recipeName))) || null;
}

async function signedInPuuid() {
    return (await lcu.request('GET', '/lol-summoner/v1/current-summoner'))?.puuid || null;
}

async function plan() {
    if (!lcu.connected) return { success: false, message: 'Start the League client and sign in first.' };
    const puuid = await signedInPuuid();
    const loot = await lcu.request('GET', '/lol-loot/v1/player-loot');
    if (!Array.isArray(loot)) return { success: false, message: 'The League client did not send the loot.' };
    const shards = planShards(loot);
    const capsules = [];
    for (const l of loot) {
        if (l?.type !== 'CHEST' || !(l.count > 0)) continue;
        const recipes = await lcu.request('GET', `/lol-loot/v1/recipes/initial-item/${encodeURIComponent(l.lootId)}`);
        const recipe = keylessOpenRecipe(recipes, l.lootId);
        if (recipe) capsules.push({ lootId: l.lootId, recipe: recipe.recipeName, name: l.localizedName || l.lootName || l.lootId, count: l.count });
    }
    return {
        success: true,
        puuid, // whose loot this is; run() works on this account only
        shards,
        capsules,
        totalBe: shards.reduce((s, x) => s + x.be, 0),
        shardCount: shards.reduce((s, x) => s + x.count, 0),
        capsuleCount: capsules.reduce((s, x) => s + x.count, 0),
    };
}

function craft(recipe, lootId, repeat) {
    return lcu.request('POST',
        `/lol-loot/v1/recipes/${encodeURIComponent(recipe)}/craft?repeat=${repeat}`,
        [lootId], { timeout: 30000 });
}

const SWITCHED = 'Another account is signed in now. Check the loot again.';

// Plans again (loot may have changed since the preview) and crafts, only
// while the account the preview was for (`puuid`) is still signed in.
async function run(puuid) {
    if (!puuid) return { success: false, message: 'Check the loot first.' };
    const p = await plan();
    if (!p.success) return p;
    if (p.puuid !== puuid) return { success: false, message: SWITCHED };
    let shardsDone = 0, be = 0, capsulesDone = 0, failed = 0;
    const result = () => ({ shards: shardsDone, be, capsules: capsulesDone, failed });
    for (const s of p.shards) {
        if (await signedInPuuid() !== puuid) return { success: false, message: SWITCHED, ...result() };
        const res = await craft(s.recipe, s.lootId, s.count);
        if (res === null) { failed++; continue; }
        shardsDone += s.count; be += s.be;
    }
    for (const c of p.capsules) {
        if (await signedInPuuid() !== puuid) return { success: false, message: SWITCHED, ...result() };
        const res = await craft(c.recipe, c.lootId, c.count);
        if (res === null) { failed++; continue; }
        capsulesDone += c.count;
    }
    return { success: true, ...result() };
}

module.exports = { planShards, keylessOpenRecipe, plan, run };
