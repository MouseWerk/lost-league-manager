// Defects found in a full read of the app; each test is one of them.
const { invoke } = require('./helpers/fake-electron');
const test = require('node:test');
const assert = require('node:assert/strict');
const lcu = require('../src/main/lcu');
const imports = require('../src/main/services/client-import');

const build = { mode: 'ranked', position: 'mid', runes: { primaryStyleId: 8100, subStyleId: 8000, perkIds: [1, 2, 3], names: ['a'] }, items: { starter: [1056], boots: [3020], core: [6655], late: [3157] }, skills: ['Q'] };

test('without the current item sets nothing is written (a PUT would wipe them)', async (t) => {
    const calls = [];
    t.mock.method(lcu, 'request', async (method, url) => {
        calls.push(method);
        return url.includes('current-summoner') ? { summonerId: 1, accountId: 2 } : null;
    });
    const res = await imports.importItemSet(build, 'Ahri', 103);
    assert.equal(res.success, false);
    assert.equal(calls.includes('PUT'), false);
});

test('a refused rune page brings the replaced page back', async (t) => {
    const posts = [];
    const mine = { id: 5, name: 'My page', isDeletable: true, current: true, primaryStyleId: 1, subStyleId: 2, selectedPerkIds: [1, 2] };
    t.mock.method(lcu, 'request', async (method, url, body) => {
        if (method === 'GET') return url.endsWith('/pages') ? [mine] : { ownedPageCount: 1 };
        if (method === 'POST') { posts.push(body.name); return null; }
        return {};
    });
    const res = await imports.importRunes(build, 'Ahri', { replaceCurrent: true });
    assert.equal(res.success, false);
    assert.equal(posts.at(-1), 'My page');
});

test('Master, Grandmaster and Challenger share one LP ladder', () => {
    const lib = require('../src/renderer/js/ui-lib.js');
    const { rankScore } = require('../src/main/services/rank-history');
    assert.equal(rankScore('GRANDMASTER', null, 500) - rankScore('MASTER', null, 480), 20);
    assert.equal(lib.scoreLabel(lib.ladderScore('MASTER', 450), 'MASTER'), 'Master 450 LP');
    assert.equal(lib.scoreLabel(lib.ladderScore('CHALLENGER', 900), 'CHALLENGER'), 'Challenger 900 LP');
    const at = (tier, lp) => [{ ts: 1, tier, score: lib.ladderScore(tier, lp) }];
    assert.equal(lib.goalProgress(at('MASTER', 420), 'GRANDMASTER').reached, false);
    assert.equal(lib.goalProgress(at('CHALLENGER', 900), 'GRANDMASTER').reached, true);
    assert.equal(lib.goalProgress(at('MASTER', 0), 'MASTER').reached, true);
});

test('the soul dragon makes Elder the next one', () => {
    const S = require('../src/renderer/js/overlay-stats.js');
    const players = [{ riotIdGameName: 'A', team: 'ORDER' }, { riotIdGameName: 'B', team: 'CHAOS' }];
    const d = (EventTime, KillerName) => ({ EventName: 'DragonKill', DragonType: 'Fire', EventTime, KillerName });
    const list = [d(300, 'A'), d(600, 'B'), d(900, 'A'), d(1200, 'A')];
    assert.deepEqual(S.objectiveTimers(list, 1250, players), [{ name: 'Dragon', at: 1500 }]);
    assert.deepEqual(S.objectiveTimers([...list, d(1700, 'A')], 1750, players), [{ name: 'Elder Dragon', at: 2060 }]);
});

test('item gold uses the full price when it is known', () => {
    const S = require('../src/renderer/js/overlay-stats.js');
    S.setPrices({ 3089: 3500 });
    assert.equal(S.playerGold({ items: [{ itemID: 3089, price: 1100, count: 1 }, { itemID: 1, price: 50, count: 2 }] }), 3600);
    S.setPrices({});
});

test('unknown Blue Essence stays unknown, and a broken OP.GG link is no player', () => {
    const lib = require('../src/renderer/js/ui-lib.js');
    assert.equal(lib.overviewTotals([{ acc: { status: { wallet: { rp: 5, be: null } } } }]).be, null);
    assert.equal(require('../src/main/services/opgg-api').parseRiotIdInput('https://op.gg/lol/summoners/euw/100%-TAG'), null);
});
