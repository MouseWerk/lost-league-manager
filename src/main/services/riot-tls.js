const fs = require('fs');
const https = require('https');
const path = require('path');

// The League client, the Riot Client and the game's Live Client Data API serve
// HTTPS on 127.0.0.1 with certificates signed by Riot's own root, the "LoL
// Game Engineering Certificate Authority" that Riot publishes at
// https://static.developer.riotgames.com/docs/lol/riotgames.pem (valid until
// 2043). Checking against it, instead of turning certificate checks off,
// means another program on the port cannot pose as the client.
const RIOT_ROOT_CA = fs.readFileSync(path.join(__dirname, '..', 'certs', 'riotgames.pem'));

// An HTTPS agent that trusts only Riot's root.
function riotAgent(options = {}) {
    return new https.Agent({ ...options, ca: RIOT_ROOT_CA });
}

module.exports = { RIOT_ROOT_CA, riotAgent };
