// The Tools page services: settings backups, connection, cleanup, loot,
// Vanguard.
const fx = require('./helpers/a-fakes');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const state = require('../src/main/state');
const lcu = require('../src/main/lcu');
const common = require('../src/main/services/tools/common');
const gameSettings = require('../src/main/services/tools/game-settings');
const network = require('../src/main/services/tools/network');
const cleanup = require('../src/main/services/tools/cleanup');
const loot = require('../src/main/services/tools/loot');
const fixes = require('../src/main/services/tools/client-fixes');

function fakeInstall() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-lol-'));
    fs.mkdirSync(path.join(root, 'Config'));
    fs.writeFileSync(path.join(root, 'LeagueClient.exe'), '');
    fs.writeFileSync(path.join(root, 'Config', 'game.cfg'), '[General]\nWidth=1920\n');
    fs.writeFileSync(path.join(root, 'Config', 'input.ini'), '[GameEvents]\nevtCastSpell1=[q]\n');
    fs.writeFileSync(path.join(root, 'Config', 'PersistedSettings.json'), '{"files":[]}');
    state.config.lolPath = path.join(root, 'LeagueClient.exe');
    return root;
}

common.isProcessRunning = async () => false;

test('a backup restores the settings it saved, also onto a locked install', async () => {
    const root = fakeInstall();
    const cfg = path.join(root, 'Config', 'game.cfg');
    const made = gameSettings.createBackup({ account: 'Main#EUW' });
    assert.equal(made.success, true);
    assert.deepEqual(made.backup.files.sort(), ['PersistedSettings.json', 'game.cfg', 'input.ini']);
    assert.equal(gameSettings.listBackups()[0].account, 'Main#EUW');

    fs.writeFileSync(cfg, '[General]\nWidth=800\n');
    assert.equal(gameSettings.setLocked(true).success, true);
    assert.equal(gameSettings.isLocked(), true);

    const res = await gameSettings.restoreBackup(made.backup.id);
    assert.equal(res.success, true);
    assert.match(fs.readFileSync(cfg, 'utf8'), /Width=1920/);
    assert.equal(gameSettings.isLocked(), true, 'stays locked after a restore');
    gameSettings.setLocked(false);
    assert.equal(gameSettings.isLocked(), false);
});

test('restore refuses while the game runs, and unknown or crafted ids', async () => {
    fakeInstall();
    const made = gameSettings.createBackup({});
    common.isProcessRunning = async () => true;
    assert.match((await gameSettings.restoreBackup(made.backup.id)).message, /Close the game/);
    common.isProcessRunning = async () => false;
    for (const id of ['../../evil', '', null, '20260101-000000-000']) {
        assert.equal((await gameSettings.restoreBackup(id)).success, false);
    }
    assert.equal(gameSettings.deleteBackup('..').success, false);
    assert.equal(gameSettings.deleteBackup(made.backup.id).success, true);
});

test('reset saves a backup and removes the settings files', async () => {
    const root = fakeInstall();
    const before = gameSettings.listBackups().length;
    const res = await gameSettings.resetSettings();
    assert.equal(res.success, true);
    assert.equal(res.removed, 3);
    assert.equal(fs.existsSync(path.join(root, 'Config', 'game.cfg')), false);
    assert.equal(gameSettings.listBackups().length, before + 1);
    assert.equal(gameSettings.listBackups()[0].label, 'Before reset');
});

test('ping output is read in any Windows language', () => {
    const en = 'Reply from 1.2.3.4: bytes=32 time=24ms TTL=55\r\nReply from 1.2.3.4: bytes=32 time=30ms TTL=55\r\nRequest timed out.';
    const de = 'Antwort von 1.2.3.4: Bytes=32 Zeit=14ms TTL=117\r\nAntwort von 1.2.3.4: Bytes=32 Zeit<1ms TTL=117';
    const fr = 'Réponse de 1.2.3.4 : octets=32 temps=18 ms TTL=50';
    assert.deepEqual(network.parsePing(en), [24, 30]);
    assert.deepEqual(network.parsePing(de), [14, 0.5]);
    assert.deepEqual(network.parsePing(fr), [18]);
    assert.deepEqual(network.summarize([24, 30, null], 3), { ms: 27, min: 24, max: 30, loss: 33 });
    assert.equal(network.summarize([20, 1030, 22], 3).ms, 22, 'one slow try does not skew it');
    assert.deepEqual(network.summarize([null, null], 2), { ms: null, min: null, max: null, loss: 100 });
});

test('server status lists maintenances and incidents in English', async () => {
    const http = require('../src/main/services/http');
    const realGet = http.get;
    let asked = null;
    http.get = async (url) => {
        asked = url;
        return { data: {
            name: 'EU West',
            maintenances: [],
            incidents: [{
                incident_severity: 'warning', created_at: '2026-12-10T08:00:00Z',
                titles: [{ locale: 'de_DE', content: 'Probleme' }, { locale: 'en_US', content: 'Gameplay Issues' }],
                updates: [{ translations: [{ locale: 'en_US', content: 'We are looking into it.' }] }],
            }],
        } };
    };
    try {
        const res = await network.serverStatus('euw');
        assert.match(asked, /status\/euw1\.json$/);
        assert.equal(res.success, true);
        assert.deepEqual(res.items[0], { kind: 'incident', severity: 'warning', title: 'Gameplay Issues', detail: 'We are looking into it.', since: '2026-12-10T08:00:00Z' });
        assert.equal((await network.serverStatus('../x')).success, false);
    } finally {
        http.get = realGet;
    }
});

test('support logs lose tokens, passwords and account names', () => {
    const log = [
        'Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk',
        '"access_token":"abc123secretvalue"',
        'password=hunter2xyz&remember=true',
        'Signed in as SmurfLogin (Sarius#Lost)',
        'riot:9aF3kLm2PqRsTuVw',
        '{"dds":"{\\"clientSecret\\":\\"discoSecretValue123\\",\\"refreshToken\\":\\"pubdRefreshValue456\\"}"}',
    ].join('\n');
    const out = cleanup.redact(log, ['SmurfLogin', 'Sarius#Lost', 'Sarius', 'Lost', 'ab']);
    assert.doesNotMatch(out, /eyJ|abc123secretvalue|hunter2xyz|SmurfLogin|Sarius|9aF3kLm2|discoSecretValue|pubdRefreshValue/);
    assert.match(out, /Bearer \[token\]/);
    assert.match(out, /remember=true/);
});

test('cleanup sizes each kind and deletes only the chosen ones', async () => {
    const root = fakeInstall();
    const logs = path.join(root, 'Logs', 'GameLogs', '2026-12-01');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'r3dlog.txt'), 'x'.repeat(2048));
    fs.mkdirSync(path.join(root, 'Screenshots'));
    fs.writeFileSync(path.join(root, 'Screenshots', 'shot.png'), 'y'.repeat(100));
    const scan = Object.fromEntries((await cleanup.scan()).map(c => [c.key, c]));
    assert.equal(scan.gameLogs.bytes, 2048);
    assert.equal(scan.screenshots.files, 1);
    const res = await cleanup.clean(['gameLogs']);
    assert.equal(res.freed, 2048);
    assert.equal(fs.existsSync(path.join(root, 'Screenshots', 'shot.png')), true);
    assert.equal(fs.existsSync(logs), false);
});

test('loot: shards of owned champions go, one of each other champion stays', () => {
    const plan = loot.planShards([
        { type: 'CHAMPION_RENTAL', lootId: 'CHAMPION_RENTAL_1', itemDesc: 'Annie', count: 2, itemStatus: 'OWNED', disenchantRecipeName: 'CHAMPION_RENTAL_disenchant', disenchantValue: 90 },
        { type: 'CHAMPION_RENTAL', lootId: 'CHAMPION_RENTAL_2', itemDesc: 'Olaf', count: 3, itemStatus: 'NONE', disenchantRecipeName: 'CHAMPION_RENTAL_disenchant', disenchantValue: 270 },
        { type: 'CHAMPION_RENTAL', lootId: 'CHAMPION_RENTAL_3', itemDesc: 'Teemo', count: 1, itemStatus: 'NONE', disenchantRecipeName: 'CHAMPION_RENTAL_disenchant', disenchantValue: 180 },
        { type: 'SKIN_RENTAL', lootId: 'SKIN_RENTAL_1', count: 4, disenchantRecipeName: 'SKIN_RENTAL_disenchant', disenchantValue: 100 },
    ]);
    assert.deepEqual(plan.map(s => [s.name, s.count, s.be]), [['Olaf', 2, 540], ['Annie', 2, 180]]);
});

test('loot: only capsules that need no key open', () => {
    const recipes = [
        { recipeName: 'CHEST_generic_OPEN', type: 'OPEN', slots: [{ lootIds: ['CHEST_generic'] }, { lootIds: ['MATERIAL_key'] }] },
        { recipeName: 'CHEST_187_OPEN', type: 'OPEN', slots: [{ lootIds: ['CHEST_187'] }] },
    ];
    assert.equal(loot.keylessOpenRecipe(recipes, 'CHEST_generic'), null);
    assert.equal(loot.keylessOpenRecipe(recipes, 'CHEST_187').recipeName, 'CHEST_187_OPEN');
});

test('loot cleanup crafts what it planned', async () => {
    const posts = [];
    lcu.connected = true;
    let signedIn = 'puuid-a';
    lcu.request = async (method, uri, body) => {
        if (uri === '/lol-summoner/v1/current-summoner') return { puuid: signedIn };
        if (method === 'GET' && uri === '/lol-loot/v1/player-loot') {
            return [
                { type: 'CHAMPION_RENTAL', lootId: 'CHAMPION_RENTAL_1', count: 2, itemStatus: 'OWNED', disenchantRecipeName: 'CHAMPION_RENTAL_disenchant', disenchantValue: 90 },
                { type: 'CHEST', lootId: 'CHEST_187', count: 1, localizedName: 'Capsule' },
            ];
        }
        if (method === 'GET' && uri.startsWith('/lol-loot/v1/recipes/initial-item/')) {
            return [{ recipeName: 'CHEST_187_OPEN', type: 'OPEN', slots: [{ lootIds: ['CHEST_187'] }] }];
        }
        if (method === 'POST') { posts.push([uri, body]); return {}; }
        return null;
    };
    assert.equal((await loot.plan()).puuid, 'puuid-a');
    signedIn = 'puuid-b';
    assert.equal((await loot.run('puuid-a')).success, false, 'another account signed in since the preview');
    assert.equal(posts.length, 0);
    signedIn = 'puuid-a';
    const res = await loot.run('puuid-a');
    assert.deepEqual(res, { success: true, shards: 2, be: 180, capsules: 1, failed: 0 });
    assert.deepEqual(posts, [
        ['/lol-loot/v1/recipes/CHAMPION_RENTAL_disenchant/craft?repeat=2', ['CHAMPION_RENTAL_1']],
        ['/lol-loot/v1/recipes/CHEST_187_OPEN/craft?repeat=1', ['CHEST_187']],
    ]);
    lcu.connected = false;
    assert.equal((await loot.plan()).success, false);
});

test('reconnect only when the client waits for it', async () => {
    let posted = false;
    lcu.connected = true;
    lcu.request = async (method, uri) => {
        if (uri === '/lol-gameflow/v1/gameflow-phase') return 'Lobby';
        if (method === 'POST') posted = true;
        return null;
    };
    assert.match((await fixes.reconnect()).message, /no game to reconnect/);
    assert.equal(posted, false);
    lcu.request = async (method, uri) => (uri === '/lol-gameflow/v1/gameflow-phase' ? 'Reconnect' : '');
    assert.equal((await fixes.reconnect()).success, true);
    lcu.connected = false;
});

test('Vanguard verdicts', () => {
    assert.equal(fixes.vanguardVerdict([]).state, 'missing');
    assert.equal(fixes.vanguardVerdict([{ Name: 'vgk', Status: 'Stopped' }, { Name: 'vgc', Status: 'Stopped', StartType: 'Manual' }]).state, 'restart');
    assert.equal(fixes.vanguardVerdict([{ Name: 'vgk', Status: 'Running' }, { Name: 'vgc', Status: 'Stopped', StartType: 'Disabled' }]).state, 'disabled');
    assert.equal(fixes.vanguardVerdict([{ Name: 'vgk', Status: 'Running' }, { Name: 'vgc', Status: 'Running', StartType: 'Manual' }]).state, 'ok');
});

test('every tool handler answers only the app', () => {
    require('../src/main/ipc/index').registerAll();
    const { invokeFrom } = require('./helpers/fake-electron');
    for (const ch of ['tools-loot-run', 'tools-settings-reset', 'tools-fix-login-loop', 'tools-cleanup-run']) {
        assert.throws(() => invokeFrom('https://evil.example/', ch), /Blocked/);
    }
});

test('a backup made while the settings are locked does not lock them on restore', async () => {
    const root = fakeInstall();
    const dir = path.join(root, 'Config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'game.cfg'), 'a=1');
    fs.writeFileSync(path.join(dir, 'PersistedSettings.json'), '{}');
    gameSettings.setLocked(true);
    const { backup } = gameSettings.createBackup({ label: 'x' });
    gameSettings.setLocked(false);
    const common = require('../src/main/services/tools/common');
    const run = common.run;
    const res = await gameSettings.restoreBackup(backup.id);
    common.run = run;
    assert.equal(res.success, true, res.message);
    assert.equal(gameSettings.isLocked(), false);
    gameSettings.deleteBackup(backup.id);
});

test('a switched-off Vanguard driver is offered the repair, not a restart', () => {
    assert.equal(fixes.vanguardVerdict([{ Name: 'vgk', Status: 'Stopped', StartType: 'Disabled' }]).state, 'disabled');
});
