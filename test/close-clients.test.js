// Closing the clients: they are asked to quit through their local APIs
// first and force-stopped only after a grace time. No real client: the Riot
// Client lockfile sits in the test sandbox and points at a local server.
const fx = require('./helpers/a-fakes');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const lcu = require('../src/main/lcu');
const launch = require('../src/main/ipc/launch');

const lockDir = () => path.join(process.env.LOCALAPPDATA, 'Riot Games', 'Riot Client', 'Config');
const lastCommand = () => fx.spawned.filter(c => c.isPowerShellCommand).at(-1).args.at(-1);

test('the kill command waits for a graceful exit only when asked to', () => {
    const plain = launch.killProcessesCommand(['RiotClientServices']);
    assert.ok(plain.indexOf('Stop-Process') < plain.indexOf('Start-Sleep'), 'no wait before the force-stop');
    const graceful = launch.killProcessesCommand(['RiotClientServices'], 4000);
    assert.match(graceful, /^\$n = @\('RiotClientServices'\); for \(\$i = 0; \$i -lt 16 /);
    assert.ok(graceful.indexOf('Start-Sleep') < graceful.indexOf('Stop-Process'), 'waits, then force-stops what is left');
});

test('the Riot Client and League are asked to quit before the force-stop', async (t) => {
    const posts = [];
    const server = http.createServer((req, res) => {
        posts.push(`${req.method} ${req.url} ${req.headers.authorization || ''}`);
        res.statusCode = 204;
        res.end();
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    fs.mkdirSync(lockDir(), { recursive: true });
    fs.writeFileSync(path.join(lockDir(), 'lockfile'), `Riot Client:1:${server.address().port}:secret:http`);
    t.after(() => fs.rmSync(path.join(lockDir(), 'lockfile'), { force: true }));
    const lcuCalls = [];
    const realRequest = lcu.request;
    lcu.connected = true;
    lcu.request = async (method, endpoint) => { lcuCalls.push(`${method} ${endpoint}`); return null; };
    t.after(() => { lcu.request = realRequest; lcu.connected = false; });

    const code = await launch.closeClients(launch.CLIENT_PROCESS_NAMES);
    assert.equal(code, 0);
    assert.deepEqual(lcuCalls, ['POST /process-control/v1/process/quit']);
    assert.equal(posts.length, 1);
    assert.match(posts[0], /^POST \/process-control\/v1\/process\/quit Basic /);
    assert.match(lastCommand(), /-lt 16 .*Stop-Process -Force/, 'grace time before the force-stop');
});

test('with no client to ask, the force-stop comes at once', async () => {
    fs.rmSync(path.join(lockDir(), 'lockfile'), { force: true });
    lcu.connected = false;
    const code = await launch.closeClients(launch.CLIENT_PROCESS_NAMES);
    assert.equal(code, 0);
    assert.match(lastCommand(), /^\$n = @\([^)]*\); Get-Process -Name \$n -ErrorAction SilentlyContinue \| Stop-Process -Force/);
});
