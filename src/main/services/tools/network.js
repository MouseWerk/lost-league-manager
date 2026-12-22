// Connection tools: latency to Riot's game servers, Riot's own server status,
// and flushing Windows' DNS cache.

const net = require('net');
const http = require('../http');
const common = require('./common');

// Riot Direct addresses of each server's game network. They drop ICMP, so
// latency is the time to open a TCP connection (one round trip), with a normal
// ping as fallback.
const SERVERS = [
    { region: 'euw',  name: 'EU West',              host: '104.160.141.3' },
    { region: 'eune', name: 'EU Nordic & East',     host: '104.160.142.3' },
    { region: 'na',   name: 'North America',        host: '192.64.174.69' },
    { region: 'lan',  name: 'Latin America North',  host: '104.160.136.3' },
    { region: 'br',   name: 'Brazil',               host: '104.160.152.3' },
    { region: 'oce',  name: 'Oceania',              host: '104.160.156.1' },
    { region: 'tr',   name: 'Türkiye',              host: '185.40.64.69' },
    { region: 'ru',   name: 'Russia',               host: '95.172.65.1' },
];

const STATUS_PLATFORMS = {
    euw: 'euw1', eune: 'eun1', na: 'na1', lan: 'la1', las: 'la2', br: 'br1', oce: 'oc1',
    tr: 'tr1', ru: 'ru', kr: 'kr', jp: 'jp1', ph: 'ph2', sg: 'sg2', sea: 'sg2', th: 'th2',
    tw: 'tw2', vn: 'vn2', me: 'me1',
};

function tcpRoundTrip(host, port = 443, timeout = 2000) {
    return new Promise((resolve) => {
        const start = process.hrtime.bigint();
        const socket = net.connect({ host, port });
        const done = (ms) => { socket.destroy(); resolve(ms); };
        socket.setTimeout(timeout, () => done(null));
        socket.once('connect', () => done(Number(process.hrtime.bigint() - start) / 1e6));
        socket.once('error', () => done(null));
    });
}

// Reads Windows ping output in any language: reply lines carry "TTL=" and
// the time as "=24ms", "<1ms" or "= 24 ms".
function parsePing(stdout) {
    const times = [];
    for (const line of String(stdout).split(/\r?\n/)) {
        if (!/TTL=/i.test(line)) continue;
        const m = /[=<]\s*(\d+)\s*ms/i.exec(line);
        if (m) times.push(m[1] === '1' && /<\s*1/.test(line) ? 0.5 : Number(m[1]));
    }
    return times;
}

// ms is the median: one slow try (a cold route) does not skew it.
function summarize(times, sent) {
    const ok = times.filter(t => typeof t === 'number').sort((a, b) => a - b);
    if (!ok.length) return { ms: null, min: null, max: null, loss: 100 };
    const mid = ok.length >> 1;
    const median = ok.length % 2 ? ok[mid] : (ok[mid - 1] + ok[mid]) / 2;
    return {
        ms: Math.round(median),
        min: Math.round(Math.min(...ok)),
        max: Math.round(Math.max(...ok)),
        loss: Math.round(((sent - ok.length) / sent) * 100),
    };
}

async function measure(host, tries = 5) {
    // The first connections also pay for setting up the route; not counted.
    // A normal ping runs beside them, so a server that answers neither is
    // known within five seconds, not after every timeout in a row (over 20).
    const icmp = common.run('ping.exe', ['-n', '3', '-w', '1000', host], { timeout: 5000 });
    const first = await Promise.all([tcpRoundTrip(host, 443, 1500), tcpRoundTrip(host, 443, 1500)]);
    if (first.every(t => t === null)) return { ...summarize(parsePing((await icmp).stdout), 3), method: 'icmp' };
    const times = [];
    for (let i = 0; i < tries; i++) times.push(await tcpRoundTrip(host));
    return { ...summarize(times, tries), method: 'tcp' };
}

async function pingServers() {
    return Promise.all(SERVERS.map(async (s) => ({ region: s.region, name: s.name, ...(await measure(s.host)) })));
}

function pickLocale(list, locale) {
    if (!Array.isArray(list)) return '';
    const want = String(locale || 'en_US');
    return (list.find(x => x.locale === want) || list.find(x => x.locale === 'en_US') || list[0] || {}).content || '';
}

function simplifyEntry(e, kind, locale) {
    const updates = Array.isArray(e.updates) ? e.updates : [];
    const latest = updates[0] ? pickLocale(updates[0].translations, locale) : '';
    return {
        kind,
        severity: e.incident_severity || e.maintenance_status || '',
        title: pickLocale(e.titles, locale),
        detail: latest,
        since: e.created_at || null,
    };
}

// Riot's public status of one server: open maintenances and incidents.
async function serverStatus(region, locale = 'en_US') {
    const platform = STATUS_PLATFORMS[String(region || '').toLowerCase()];
    if (!platform) return { success: false, message: 'Unknown server' };
    try {
        const { data } = await http.get(`https://lol.secure.dyn.riotcdn.net/channels/public/x/status/${platform}.json`, { timeout: 8000 });
        const items = [
            ...(data.maintenances || []).map(e => simplifyEntry(e, 'maintenance', locale)),
            ...(data.incidents || []).map(e => simplifyEntry(e, 'incident', locale)),
        ];
        return { success: true, name: data.name || platform.toUpperCase(), items };
    } catch (e) {
        return { success: false, message: 'Could not reach Riot\'s status page' };
    }
}

async function flushDns() {
    const res = await common.run('ipconfig.exe', ['/flushdns']);
    return res.code === 0 ? { success: true } : { success: false, message: 'Windows could not flush the DNS cache' };
}

module.exports = { SERVERS, STATUS_PLATFORMS, parsePing, summarize, measure, pingServers, serverStatus, flushDns, tcpRoundTrip };
