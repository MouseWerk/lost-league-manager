// Valorant is only started by the app. Riot allows no ranks, store or loadout
// read through the game's own servers, so none of that is in the app.
const fx = require('./helpers/a-fakes');
const { invoke } = require('./helpers/fake-electron');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const state = require('../src/main/state');
const valorant = require('../src/main/services/valorant');
const launch = require('../src/main/ipc/launch');
require('../src/main/ipc/accounts').register();
require('../src/main/ipc/config').register();

const PUUID = '11111111-2222-4333-8444-555555555555';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');

test('no source file talks to Valorant\'s servers or HenrikDev', () => {
    const src = path.join(__dirname, '..', 'src');
    const files = fs.readdirSync(src, { recursive: true }).filter((f) => /\.(js|html)$/.test(f));
    assert.ok(files.length > 30);
    for (const f of files) {
        assert.doesNotMatch(fs.readFileSync(path.join(src, f), 'utf8'), /pvp\.net|henrikdev\.xyz|valorant-api\.com|entitlements\/v1\/token/, f);
    }
});

test('the handlers for Valorant data are gone', () => {
    for (const channel of ['valorant-account', 'valorant-refresh', 'valorant-loadout', 'valorant-equip', 'valorant-save-set', 'set-henrik-key']) {
        assert.throws(() => invoke(channel), /No IPC handler/, channel);
    }
});

test('the game switch is a config key with two values', async () => {
    assert.equal((await invoke('set-config', { game: 'valorant' })).success, true);
    assert.equal(state.config.game, 'valorant');
    assert.equal((await invoke('set-config', { game: 'tft' })).success, false);
    await invoke('set-config', { game: 'lol' });
});

test('Valorant data of older versions is not sent out, and goes with the account', async () => {
    fx.writeAccounts([{ username: 'Alice' }, { username: 'bob' }]);
    fs.writeFileSync(state.paths.valorant, JSON.stringify({ alice: { rank: { tier: 12 } }, bob: { rank: { tier: 3 } } }));
    assert.ok((await invoke('get-accounts')).every((a) => !('valorant' in a)));
    valorant.forgetAccount('Alice');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(state.paths.valorant, 'utf8'))), ['bob']);
});

test('a HenrikDev key saved by an older version is dropped from the config', () => {
    const config = { henrikKeyEnc: 'abc', game: 'lol' };
    assert.equal(require('../src/main/services/secrets').loadSecrets(config), true);
    assert.deepEqual(config, { game: 'lol' });
});

test('the loop state is read from a Valorant presence, old and new shape', () => {
    assert.equal(valorant.presenceLoopState(b64({ sessionLoopState: 'PREGAME' })), 'PREGAME');
    assert.equal(valorant.presenceLoopState(b64({ matchPresenceData: { sessionLoopState: 'INGAME' } })), 'INGAME');
    assert.equal(valorant.presenceLoopState(b64({ partyId: 'x' })), null);
    assert.equal(valorant.presenceLoopState('not base64 json'), null);
    assert.equal(valorant.presenceLoopState(undefined), null);
});

test('the running match is found through the local presence, the own one only', async (t) => {
    const asked = [];
    t.mock.method(launch, 'riotClientRequest', async (method, endpoint) => {
        asked.push(endpoint);
        if (endpoint === '/chat/v1/session') return { data: { puuid: PUUID } };
        return { data: { presences: [
            { puuid: 'someone-else', product: 'valorant', private: b64({ sessionLoopState: 'MENUS' }) },
            { puuid: PUUID, product: 'valorant', private: b64({ sessionLoopState: 'INGAME' }) },
        ] } };
    });
    assert.equal(await valorant.valorantLoopState(), 'INGAME');
    assert.deepEqual(asked.sort(), ['/chat/v1/session', '/chat/v4/presences']);
});
