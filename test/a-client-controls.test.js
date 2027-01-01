const fx = require('./helpers/a-fakes');
const test = require('node:test');
const assert = require('node:assert/strict');
const lcu = require('../src/main/lcu');
const clientControls = require('../src/main/ipc/client-controls');

clientControls.register();

function fakeLcu(routes) {
    lcu.connected = true;
    lcu.request = async (method, endpoint) => {
        const r = routes[`${method} ${endpoint}`];
        return r === undefined ? null : r;
    };
}

function reset() {
    fx.spawned.length = 0;
    fx.setSpawnBehavior((child) => { if (child.isPowerShellCommand) child.exit(0); });
}

test('a kill that cannot start is reported, not swallowed as success', async () => {
    reset();
    fx.setSpawnBehavior((child) => setImmediate(() => child.emit('error', new Error('spawn powershell.exe ENOENT'))));
    assert.equal((await fx.invoke('fix-client')).success, false);
});

test('fix client closes the Riot Client UI too', async () => {
    reset();
    assert.deepEqual(await fx.invoke('fix-client'), { success: true });
    assert.ok(fx.spawned[0].args.at(-1).includes("'Riot Client'"));
});

// get-lobby-members looked up champ-select teammates without checking whether
// the game hides their names (Riot policy); it and two other handlers were
// never used, so they are gone.
test('no handler resolves champion select names outside the lobby check', () => {
    // Overwolf does not approve apps that help with dodging.
    assert.throws(() => fx.invoke('dodge-queue'), /No IPC handler/);
    assert.throws(() => fx.invoke('get-lobby-members'), /No IPC handler/);
    assert.throws(() => fx.invoke('set-status-message', 'hi'), /No IPC handler/);
    assert.throws(() => fx.invoke('set-profile-background', {}), /No IPC handler/);
    const preload = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8');
    assert.doesNotMatch(preload, /getLobbyMembers|setStatusMessage|setProfileBackground/);
});
