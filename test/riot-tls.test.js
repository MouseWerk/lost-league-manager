const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { RIOT_ROOT_CA, riotAgent } = require('../src/main/services/riot-tls');

// The bundled file is Riot's published root, not some other certificate.
test('the bundled root is Riot\'s LoL Game Engineering CA', () => {
    const cert = new crypto.X509Certificate(RIOT_ROOT_CA);
    assert.match(cert.subject, /CN=LoL Game Engineering Certificate Authority/);
    assert.equal(cert.fingerprint256, 'CA:8C:9D:32:5B:4C:DC:46:4C:6C:94:A5:85:C8:5E:91:EC:23:D4:0B:A5:BF:3A:E2:82:2B:95:1A:4A:50:4E:A3');
    assert.ok(new Date(cert.validTo) > new Date('2040-01-01'));
});

// A server on the port with any other certificate is refused, so another
// program cannot pose as the League or Riot Client.
test('a server without a Riot certificate is refused', async (t) => {
    const fx = path.join(__dirname, 'fixtures');
    const server = https.createServer({
        key: fs.readFileSync(path.join(fx, 'not-riot-key.pem')),
        cert: fs.readFileSync(path.join(fx, 'not-riot-cert.pem')),
    }, (req, res) => res.end('{}'));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const err = await new Promise((resolve) => {
        https.get({ host: '127.0.0.1', port: server.address().port, path: '/', agent: riotAgent() }, (res) => {
            res.resume();
            resolve(null);
        }).on('error', resolve);
    });
    assert.ok(err, 'the request failed');
    assert.match(err.code, /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/);
});

test('every local Riot connection uses the Riot root, none turns checks off', () => {
    const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8');
    for (const f of ['lcu.js', 'services/live-client.js', 'ipc/launch.js']) {
        assert.doesNotMatch(src(f), /rejectUnauthorized/, f);
        assert.match(src(f), /riot-tls/, f);
    }
});
