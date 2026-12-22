// Shared by the Tools page services: where League keeps its files, and a way
// to run a Windows program and read what it printed.

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const state = require('../../state');

// The League install folder (the one with LeagueClient.exe), or null when the
// path is not set yet.
function gameDir() {
    const p = state.config?.lolPath;
    return typeof p === 'string' && p ? path.dirname(p) : null;
}

function localAppData() {
    return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function documentsDir() {
    try {
        return require('electron').app.getPath('documents');
    } catch {
        return path.join(os.homedir(), 'Documents');
    }
}

// Runs `file` with `args` (no shell), without a window. Resolves with
// { code, stdout, stderr }; code is null when it could not start or timed out.
// Never rejects.
function run(file, args, { timeout = 30000 } = {}) {
    return new Promise((resolve) => {
        let child;
        try {
            child = childProcess.execFile(file, args, { windowsHide: true, timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
                (err, stdout, stderr) => {
                    const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
                    resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
                });
        } catch (e) {
            resolve({ code: null, stdout: '', stderr: e.message });
            return;
        }
        child?.on?.('error', () => {});
    });
}

function powershell(command, opts) {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], opts);
}

// A string as a PowerShell single-quoted literal.
function psQuote(s) {
    return `'${String(s).replace(/'/g, "''")}'`;
}

// Whether a process with this name (without .exe) is running.
async function isProcessRunning(name) {
    const res = await run('tasklist.exe', ['/FI', `IMAGENAME eq ${name}.exe`, '/NH', '/FO', 'CSV']);
    return res.stdout.toLowerCase().includes(`"${name.toLowerCase()}.exe"`);
}

// Total size and file count under a folder (0 when it does not exist).
async function folderSize(dir) {
    let bytes = 0, files = 0;
    const walk = async (d) => {
        let entries;
        try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) await walk(p);
            else if (e.isFile()) {
                try { bytes += (await fs.promises.stat(p)).size; files++; } catch { /* gone */ }
            }
        }
    };
    await walk(dir);
    return { bytes, files };
}

module.exports = { gameDir, localAppData, documentsDir, run, powershell, psQuote, isProcessRunning, folderSize };
