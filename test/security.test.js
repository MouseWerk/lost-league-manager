const { fakeElectron, invoke, invokeFrom, APP_PAGE_URL } = require('./helpers/fake-electron');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');
const security = require('../src/main/security');

const overlayUrl = pathToFileURL(path.join(__dirname, '../src/renderer/overlay.html')).href;

test('only pages under src/renderer count as app pages', () => {
    assert.equal(security.isAppPage(APP_PAGE_URL), true);
    assert.equal(security.isAppPage(overlayUrl), true);
    assert.equal(security.isAppPage(APP_PAGE_URL + '#settings'), true);
    assert.equal(security.isAppPage('https://www.op.gg/'), false);
    assert.equal(security.isAppPage('file:///C:/Windows/System32/drivers/etc/hosts'), false);
    // A sibling folder whose name starts with "renderer" is not inside it.
    assert.equal(security.isAppPage(pathToFileURL(path.join(__dirname, '../src/renderer-evil/index.html')).href), false);
    assert.equal(security.isAppPage(pathToFileURL(path.join(__dirname, '../src/renderer/../main/main.js')).href), false);
    assert.equal(security.isAppPage(null), false);
});

test('guarded handlers answer app pages and refuse everything else', async () => {
    security.withGuardedIpc(fakeElectron.ipcMain, () => {
        fakeElectron.ipcMain.handle('test-secret', () => 'secret');
    });
    assert.equal(await invoke('test-secret'), 'secret');
    assert.equal(await invokeFrom(overlayUrl, 'test-secret'), 'secret');
    for (const url of ['https://evil.example/', 'file:///C:/Users/Public/x.html', null]) {
        assert.throws(() => invokeFrom(url, 'test-secret'), /Blocked/, `refused from ${url}`);
    }
});

test('ipcMain is restored after registration, so other handlers are not wrapped', () => {
    const before = fakeElectron.ipcMain.handle;
    security.withGuardedIpc(fakeElectron.ipcMain, () => {});
    assert.equal(fakeElectron.ipcMain.handle, before);
    fakeElectron.ipcMain.handle('test-unguarded', () => 'ok');
    assert.equal(invokeFrom('https://overwolf.example/', 'test-unguarded'), 'ok');
});

test('every handler the app registers is guarded', () => {
    require('./helpers/a-fakes');
    require('../src/main/ipc/index').registerAll();
    assert.throws(() => invokeFrom('https://evil.example/', 'get-account-password', 'alice'), /Blocked/);
    assert.throws(() => invokeFrom('https://evil.example/', 'get-accounts'), /Blocked/);
});

function fakeWindow() {
    const wc = new EventEmitter();
    wc.openHandler = null;
    wc.setWindowOpenHandler = (fn) => { wc.openHandler = fn; };
    wc.session = {
        setPermissionRequestHandler(fn) { this.request = fn; },
        setPermissionCheckHandler(fn) { this.check = fn; },
    };
    return { webContents: wc };
}

function navigate(wc, event, url) {
    let prevented = false;
    wc.emit(event, { preventDefault: () => { prevented = true; } }, url);
    return prevented;
}

test('a locked window stays on app pages and opens no windows', () => {
    const win = fakeWindow();
    security.lockDownWindow(win);
    const wc = win.webContents;
    assert.equal(navigate(wc, 'will-navigate', 'https://evil.example/'), true);
    assert.equal(navigate(wc, 'will-redirect', 'https://evil.example/'), true);
    assert.equal(navigate(wc, 'will-navigate', overlayUrl), false);
    assert.equal(navigate(wc, 'will-attach-webview', 'https://evil.example/'), true);
    assert.deepEqual(wc.openHandler({ url: 'https://evil.example/' }), { action: 'deny' });
});

test('permissions: only clipboard writes for app windows, defaults for others', () => {
    const win = fakeWindow();
    security.lockDownWindow(win);
    const { session } = win.webContents;
    const ask = (contents, permission) => { let r; session.request(contents, permission, (v) => { r = v; }); return r; };
    assert.equal(ask(win.webContents, 'clipboard-sanitized-write'), true);
    assert.equal(ask(win.webContents, 'media'), false);
    assert.equal(ask(win.webContents, 'notifications'), false);
    assert.equal(session.check(win.webContents, 'geolocation'), false);
    const overwolfWindow = new EventEmitter();
    assert.equal(ask(overwolfWindow, 'media'), true, 'windows that are not ours keep the default');
});
