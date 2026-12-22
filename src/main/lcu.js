const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const axios = require('./services/http');
const { RIOT_ROOT_CA, riotAgent } = require('./services/riot-tls');

// One keep-alive agent for every LCU call instead of a new TLS agent per
// request. The client's certificate is checked against Riot's root.
const lcuAgent = riotAgent({ keepAlive: true });

// The client's websocket names one event stream per API path:
// "/lol-gameflow/v1/gameflow-phase" → "OnJsonApiEvent_lol-gameflow_v1_gameflow-phase".
// A subscription also covers the paths below it.
function eventName(uri) {
    return `OnJsonApiEvent${uri.replace(/\//g, '_')}`;
}

class LCUConnector {
    constructor() {
        this.credentials = null;
        this.ws = null;
        // API paths whose events are wanted (subscribe()). Empty means all
        // events, the client's whole firehose.
        this.subscriptions = new Set();
        this.handlers = [];
        this.connectHandlers = [];
        this.disconnectHandlers = [];
        this.connected = false;
    }

    stop() {
        if (this.ws) {
            try { this.ws.terminate(); } catch {}
            this.ws = null;
        }
    }

    async getLockfileData(leaguePath) {
        const lockfilePath = path.join(path.dirname(leaguePath), 'lockfile');
        if (!fs.existsSync(lockfilePath)) return null;

        try {
            const content = fs.readFileSync(lockfilePath, 'utf8');
            const [, , port, password, protocol] = content.split(':');
            return { port, password, protocol };
        } catch (e) {
            return null;
        }
    }

    async connect(leaguePath) {
        // Also bail if a handshake is already in flight (this.ws set but not yet
        // 'open'/'closed') — the 5s reconnect poll would otherwise terminate and
        // replace an in-progress socket every tick during a slow LCU startup,
        // preventing the handshake from ever completing.
        if (this.connected || this.ws) return;

        const data = await this.getLockfileData(leaguePath);
        if (!data) return;

        this.credentials = data;
        // The client always writes "https"; plain http is honoured so tests can
        // run a local server without a certificate.
        const scheme = data.protocol === 'http' ? 'ws' : 'wss';
        const url = `${scheme}://riot:${data.password}@127.0.0.1:${data.port}`;

        const socket = new WebSocket(url, { ca: RIOT_ROOT_CA, handshakeTimeout: 10000 });
        this.ws = socket;
        // Tracked per socket: the 'error' that precedes 'close' when the client
        // is killed (ECONNRESET) must not erase that this socket was connected.
        let opened = false;

        socket.on('open', () => {
            if (this.ws !== socket) return;
            opened = true;
            this.connected = true;
            console.log('LCU Connected');
            const names = this.subscriptions.size ? [...this.subscriptions].map(eventName) : ['OnJsonApiEvent'];
            for (const name of names) socket.send(JSON.stringify([5, name]));
            this.connectHandlers.forEach(h => h());
        });

        socket.on('message', (msg) => {
            if (!msg || this.ws !== socket) return;
            try {
                const json = JSON.parse(msg);
                if (json[0] === 8 && typeof json[1] === 'string' && json[1].startsWith('OnJsonApiEvent')) {
                    this.handleEvent(json[2]);
                }
            } catch {}
        });

        socket.on('close', () => {
            if (this.ws !== socket) return;
            const wasConnected = opened;
            this.connected = false;
            this.ws = null;
            this.credentials = null;
            // A stale lockfile (client closed/crashed) makes every 5s poll fail
            // the handshake — only a real connected→closed transition is a
            // disconnect, otherwise the UI and Discord status got reset every poll.
            if (wasConnected) this.disconnectHandlers.forEach(h => h());
        });

        socket.on('error', (e) => {
            if (this.ws !== socket) return;
            // 'close' always follows and runs the disconnect handling.
            this.connected = false;
            if (opened) console.log('LCU socket error:', e.message);
        });
    }

    // Asks for the events of one API path (and the paths below it), now if
    // the socket is open and on every later connect.
    subscribe(uri) {
        if (this.subscriptions.has(uri)) return;
        this.subscriptions.add(uri);
        if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify([5, eventName(uri)]));
        }
    }

    handleEvent(event) {
        this.handlers.forEach(h => h(event));
    }

    onEvent(callback)      { this.handlers.push(callback); }
    onConnect(callback)    { this.connectHandlers.push(callback); }
    onDisconnect(callback) { this.disconnectHandlers.push(callback); }

    // Removes one module's own handler; other modules' handlers stay.
    offEvent(callback)      { this.handlers = this.handlers.filter(h => h !== callback); }
    offConnect(callback)    { this.connectHandlers = this.connectHandlers.filter(h => h !== callback); }
    offDisconnect(callback) { this.disconnectHandlers = this.disconnectHandlers.filter(h => h !== callback); }

    clearHandlers() {
        this.handlers = [];
        this.connectHandlers = [];
        this.disconnectHandlers = [];
    }

    // API Call helper. opts.verbose logs the status even for 404/400/500 —
    // for probing multiple candidate endpoints (e.g. mastery) where those
    // codes are the actual signal needed to tell which one is wrong, instead
    // of silently discarding it like the default suppression does.
    async request(method, endpoint, body = null, opts = {}) {
        if (!this.credentials) return null;

        try {
            const scheme = this.credentials.protocol === 'http' ? 'http' : 'https';
            const url = `${scheme}://127.0.0.1:${this.credentials.port}${endpoint}`;
            const auth = Buffer.from(`riot:${this.credentials.password}`).toString('base64');

            const config = {
                method,
                url,
                headers: {
                    'Authorization': `Basic ${auth}`,
                    'Content-Type': 'application/json'
                },
                httpsAgent: lcuAgent,
                // A wedged client used to hang callers forever (no timeout).
                timeout: opts.timeout || 8000,
            };

            if (body) config.data = body;

            const response = await axios(config);
            return response.data;
        } catch (e) {
            const status = e.response?.status;
            // 404/400/500 on LCU endpoints are expected during client startup or
            // when an endpoint doesn't exist in the current client version — don't spam the log
            if (opts.verbose || (status !== 404 && status !== 400 && status !== 500)) {
                console.error(`LCU Request Error ${endpoint}:`, status, e.message);
            }
            return null;
        }
    }
}

module.exports = new LCUConnector();
module.exports.eventName = eventName;
