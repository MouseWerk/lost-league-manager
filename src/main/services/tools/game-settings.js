// Backups of League's game settings (keybinds, graphics, interface): the
// files in <League>\Config that the game reads. A backup made on one account
// and restored while another is signed in copies the settings over.
//
// League keeps a cloud copy of these per account and may put it back at sign-in.
// "Lock" marks the files read-only so neither the game nor that cloud copy
// changes them: every account then plays with the same settings.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const common = require('./common');

const SETTINGS_FILES = ['PersistedSettings.json', 'game.cfg', 'input.ini'];
const MAX_BACKUPS = 50;

function configDir() {
    const dir = common.gameDir();
    return dir ? path.join(dir, 'Config') : null;
}

function backupsDir() {
    return path.join(app.getPath('userData'), 'settings-backups');
}

function existingFiles() {
    const dir = configDir();
    if (!dir) return [];
    return SETTINGS_FILES.map(f => path.join(dir, f)).filter(p => fs.existsSync(p));
}

function isReadOnly(file) {
    try { return (fs.statSync(file).mode & 0o200) === 0; } catch { return false; }
}

function setReadOnly(file, readOnly) {
    fs.chmodSync(file, readOnly ? 0o444 : 0o666);
}

function isLocked() {
    const files = existingFiles();
    return files.length > 0 && files.every(isReadOnly);
}

function setLocked(locked) {
    const files = existingFiles();
    if (!files.length) return { success: false, message: 'No League settings found. Start a game once first.' };
    for (const f of files) setReadOnly(f, locked);
    return { success: true, locked };
}

const ID_RE = /^\d{8}-\d{6}-\d{3}$/;

function newId(now = new Date()) {
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${p(now.getMilliseconds(), 3)}`;
}

function listBackups() {
    let dirs;
    try { dirs = fs.readdirSync(backupsDir()); } catch { return []; }
    const out = [];
    for (const id of dirs) {
        if (!ID_RE.test(id)) continue;
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(backupsDir(), id, 'backup.json'), 'utf8'));
            out.push({ id, label: String(meta.label || ''), account: String(meta.account || ''), created: meta.created, files: meta.files || [] });
        } catch { /* incomplete backup */ }
    }
    return out.sort((a, b) => b.id.localeCompare(a.id));
}

function createBackup({ label = '', account = '' } = {}) {
    const files = existingFiles();
    if (!files.length) return { success: false, message: 'No League settings found. Start a game once first.' };
    const id = newId();
    const dir = path.join(backupsDir(), id);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) {
        const copy = path.join(dir, path.basename(f));
        fs.copyFileSync(f, copy);
        setReadOnly(copy, false); // the copy takes over the lock's read-only flag
    }
    const meta = {
        label: String(label).slice(0, 60),
        account: String(account).slice(0, 60),
        created: new Date().toISOString(),
        files: files.map(f => path.basename(f)),
    };
    fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify(meta, null, 2));
    // Oldest go first once there are too many.
    for (const old of listBackups().slice(MAX_BACKUPS)) deleteBackup(old.id);
    return { success: true, backup: { id, ...meta } };
}

function deleteBackup(id) {
    if (!ID_RE.test(String(id))) return { success: false, message: 'Unknown backup' };
    fs.rmSync(path.join(backupsDir(), id), { recursive: true, force: true });
    return { success: true };
}

async function gameRunning() {
    return common.isProcessRunning('League of Legends');
}

async function restoreBackup(id) {
    if (!ID_RE.test(String(id))) return { success: false, message: 'Unknown backup' };
    const src = path.join(backupsDir(), id);
    const backup = listBackups().find(b => b.id === id);
    if (!backup) return { success: false, message: 'Unknown backup' };
    const dir = configDir();
    if (!dir) return { success: false, message: 'Select LeagueClient.exe in Settings first.' };
    if (await gameRunning()) return { success: false, message: 'Close the game first: it saves its settings when it ends.' };
    const wasLocked = isLocked();
    fs.mkdirSync(dir, { recursive: true });
    for (const name of backup.files) {
        if (!SETTINGS_FILES.includes(name)) continue;
        const target = path.join(dir, name);
        if (fs.existsSync(target)) setReadOnly(target, false);
        fs.copyFileSync(path.join(src, name), target);
        setReadOnly(target, wasLocked); // not the flag of an older backup
    }
    return { success: true };
}

// Saves a backup, then removes the settings files so the game starts with its
// defaults.
async function resetSettings() {
    if (!configDir()) return { success: false, message: 'Select LeagueClient.exe in Settings first.' };
    if (await gameRunning()) return { success: false, message: 'Close the game first.' };
    const files = existingFiles();
    if (!files.length) return { success: true, removed: 0 };
    const backup = createBackup({ label: 'Before reset' });
    if (!backup.success) return backup;
    for (const f of files) {
        setReadOnly(f, false);
        fs.rmSync(f, { force: true });
    }
    return { success: true, removed: files.length, backup: backup.backup };
}

module.exports = {
    SETTINGS_FILES, configDir, backupsDir, listBackups, createBackup, deleteBackup,
    restoreBackup, resetSettings, isLocked, setLocked, newId,
};
