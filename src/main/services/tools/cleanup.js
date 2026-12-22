// Disk cleanup (old replays, screenshots, logs, crash dumps) and a zip of
// the logs for a Riot support ticket, with secrets and account names taken out.

const fs = require('fs');
const os = require('os');
const path = require('path');
const common = require('./common');

function categories() {
    const game = common.gameDir();
    const riot = path.join(common.localAppData(), 'Riot Games', 'Riot Client');
    const list = [
        { key: 'replays', label: 'Replays', dirs: [path.join(common.documentsDir(), 'League of Legends', 'Replays')] },
        { key: 'screenshots', label: 'Screenshots', dirs: game ? [path.join(game, 'Screenshots')] : [] },
        { key: 'gameLogs', label: 'Game logs', dirs: game ? [path.join(game, 'Logs', 'GameLogs')] : [] },
        { key: 'clientLogs', label: 'League client logs', dirs: game ? [path.join(game, 'Logs', 'LeagueClient Logs'), path.join(game, 'Logs', 'Performance Logs')] : [] },
        { key: 'crashes', label: 'Crash reports', dirs: game ? [path.join(game, 'Logs', 'GameCrashes')] : [] },
        { key: 'riotClientLogs', label: 'Riot Client logs', dirs: [path.join(riot, 'Logs')] },
    ];
    return list;
}

// File work is asynchronous here: these folders can hold thousands of files,
// and the app would stand still meanwhile.
function scan() {
    return Promise.all(categories().map(async (c) => {
        const sizes = await Promise.all(c.dirs.map(d => common.folderSize(d)));
        return {
            key: c.key, label: c.label,
            bytes: sizes.reduce((n, s) => n + s.bytes, 0),
            files: sizes.reduce((n, s) => n + s.files, 0),
        };
    }));
}

// Deletes the files in the chosen categories. Files that are in use (a running
// client's current log) stay. Returns the bytes freed.
async function clean(keys) {
    const wanted = new Set(Array.isArray(keys) ? keys : []);
    let freed = 0, removed = 0, skipped = 0;
    for (const c of categories()) {
        if (!wanted.has(c.key)) continue;
        for (const root of c.dirs) {
            const walk = async (dir) => {
                let entries;
                try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
                for (const e of entries) {
                    const p = path.join(dir, e.name);
                    if (e.isDirectory()) {
                        await walk(p);
                        try { await fs.promises.rmdir(p); } catch { /* not empty */ }
                    } else if (e.isFile()) {
                        try {
                            const { size } = await fs.promises.stat(p);
                            await fs.promises.unlink(p);
                            freed += size; removed++;
                        } catch { skipped++; }
                    }
                }
            };
            await walk(root);
        }
    }
    return { success: true, freed, removed, skipped };
}

// ── Log package ─────────────────────────────────────────────────────────────

const LOG_EXT = /\.(log|txt|json|yaml)$/i;
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_TOTAL = 150 * 1024 * 1024;

function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Takes passwords, tokens and the given names (logins, Riot IDs) out of a log.
function redact(text, names = []) {
    let out = String(text)
        .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, '[token]')
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,}/gi, '$1 [token]')
        .replace(/(\\?"?(?:[a-z_]*token|password|passwd|[a-z_]*secret|ssid|clid|csid|tdid|session[_-]?id)\\?"?\s*[:=]\s*\\?"?)([^"\\\s,&;}]+)/gi, '$1[removed]')
        .replace(/(riot:)[A-Za-z0-9_-]{10,}/g, '$1[removed]');
    const words = [...new Set(names.map(n => String(n || '').trim()).filter(n => n.length >= 3))]
        .sort((a, b) => b.length - a.length);
    for (const w of words) out = out.replace(new RegExp(escapeRe(w), 'gi'), '[account]');
    return out;
}

function logSources() {
    const game = common.gameDir();
    const riot = path.join(common.localAppData(), 'Riot Games', 'Riot Client');
    return [
        game && { name: 'League', dir: path.join(game, 'Logs') },
        { name: 'Riot Client', dir: path.join(riot, 'Logs') },
    ].filter(Boolean);
}

// Copies the last week's logs into a temp folder, redacted, and zips it to
// `dest`; the newest first, up to MAX_TOTAL. Crash dumps are left out: they
// are copies of the program's memory, where secrets cannot be taken out.
async function createLogPackage(dest, names = [], now = Date.now()) {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-logs-'));
    let total = 0, count = 0, zip = null;
    try {
        const found = [];
        const walk = async (dir, rel) => {
            let entries;
            try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
            for (const e of entries) {
                const p = path.join(dir, e.name);
                const r = path.join(rel, e.name);
                if (e.isDirectory()) { await walk(p, r); continue; }
                if (!e.isFile() || !LOG_EXT.test(e.name)) continue;
                try {
                    const st = await fs.promises.stat(p);
                    if (now - st.mtimeMs <= MAX_AGE_MS) found.push({ p, r, size: st.size, mtime: st.mtimeMs });
                } catch { /* gone */ }
            }
        };
        for (const src of logSources()) await walk(src.dir, src.name);
        for (const f of found.sort((a, b) => b.mtime - a.mtime)) {
            if (total + f.size > MAX_TOTAL) continue;
            const out = path.join(staging, f.r);
            try {
                await fs.promises.mkdir(path.dirname(out), { recursive: true });
                await fs.promises.writeFile(out, redact(await fs.promises.readFile(f.p, 'utf8'), names));
                total += f.size; count++;
            } catch { /* locked */ }
        }
        if (!count) return { success: false, message: 'No logs from the last 7 days found.' };
        // An earlier package stays until the new one is complete.
        zip = path.join(os.tmpdir(), `${path.basename(staging)}.zip`);
        const res = await common.powershell(
            `Compress-Archive -Path (Join-Path ${common.psQuote(staging)} '*') -DestinationPath ${common.psQuote(zip)} -Force`,
            { timeout: 120000 });
        if (res.code !== 0 || !fs.existsSync(zip)) return { success: false, message: 'Could not create the zip file.' };
        fs.copyFileSync(zip, dest);
        return { success: true, files: count, path: dest };
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
        if (zip) fs.rmSync(zip, { force: true });
    }
}

module.exports = { categories, scan, clean, redact, createLogPackage };
