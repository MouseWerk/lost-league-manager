// The account row shows more than the rank: LP and win rate, the flex rank
// of solo-unranked accounts, when the account last played and its Blue
// Essence. And hover is visible on the panel's buttons in the dark theme.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { rankDetail, compactNumber, shortAgo, cardFacts } = require('../src/renderer/js/ui-lib.js');

const DAY = 86400000;
const NOW = Date.UTC(2026, 10, 2, 12);

test('the line under the rank: LP and win rate, else the flex rank', () => {
    assert.equal(rankDetail({ tier: 'Diamond II', lp: '64 LP', ratio: '58%' }), '64 LP, 58% WR');
    assert.equal(rankDetail({ tier: 'Unranked', flexTier: 'Gold I', flexLp: '3 LP' }), 'Flex Gold I 3 LP');
    assert.equal(rankDetail({ tier: 'Unranked', flexTier: 'Unranked' }), '');
    assert.equal(rankDetail({ tier: 'N/A' }), '');
    assert.equal(rankDetail(null), '');
});

test('numbers and ages are short enough for the row', () => {
    assert.equal(compactNumber(109416), '109.4k');
    assert.equal(compactNumber(41000), '41k');
    assert.equal(compactNumber(276), '276');
    assert.equal(compactNumber(2500000), '2.5M');
    assert.equal(shortAgo(NOW - 2 * 3600000, NOW), 'today');
    assert.equal(shortAgo(NOW - DAY, NOW), 'yesterday');
    assert.equal(shortAgo(NOW - 5 * DAY, NOW), '5d ago');
    assert.equal(shortAgo(NOW - 21 * DAY, NOW), '3w ago');
    assert.equal(shortAgo(NOW - 90 * DAY, NOW), '3mo ago');
});

test('facts next to the Riot ID: last played (or signed in) and Blue Essence', () => {
    assert.deepEqual(cardFacts({ status: { lastPlayed: NOW - 3 * DAY, wallet: { be: 109416, rp: 276 } } }, NOW), [
        { kind: 'played', text: 'Played 3d ago' },
        { kind: 'be', text: '109.4k' },
    ]);
    assert.deepEqual(cardFacts({ lastUsed: NOW - DAY }, NOW), [{ kind: 'played', text: 'Signed in yesterday' }]);
    assert.deepEqual(cardFacts({}, NOW), []);
});

test('the row renders the facts and the rank detail', () => {
    const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'js', 'app.js'), 'utf8');
    assert.match(app, /<span class="card-facts"><\/span>/);
    assert.match(app, /cardFacts\(account, Date\.now\(\), currentQuery\)/);
    assert.match(app, /rankDetail\(stats\)/);
});

// Relative luminance difference of two hex colors, as a contrast ratio.
function contrast(a, b) {
    const lum = (hex) => {
        const [r, g, bl] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
            .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
}

test('dark theme: hover stands out from buttons and the panel', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'css', 'tokens.css'), 'utf8');
    const dark = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'));
    const tok = (name) => dark.match(new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`))[1];
    assert.ok(contrast(tok('bg-hover'), tok('surface-raised')) >= 1.15, 'hover vs button background');
    assert.ok(contrast(tok('bg-hover'), tok('surface')) >= 1.2, 'hover vs panel');
});

test('the panel tools are one row of six icon buttons, each named for screen readers', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
    const block = html.match(/<div class="profile-tools">([\s\S]*?)<\/div>/);
    assert.ok(block, 'profile-tools row');
    const tools = [...block[1].matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    assert.equal(tools.length, 6);
    for (const [, attrs, inner] of tools) {
        assert.match(attrs, /class="profile-tool\b/, 'same button for every tool, delete included');
        assert.match(attrs, /aria-label="[A-Z][^"]+"/);
        assert.match(attrs, /data-tooltip="[A-Z][^"]+"/);
        assert.match(inner, /<i class="fas [\w-]+" aria-hidden="true"/);
    }
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'css', 'accounts.css'), 'utf8');
    assert.match(css, /\.profile-tools \{[^}]*grid-template-columns: repeat\(6, minmax\(0, 1fr\)\)/);
});

test('the panel comes first with Play, then tabs that each control their panel', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
    const body = html.slice(html.indexOf('id="accountDetailBody"'), html.indexOf('</aside>'));
    assert.ok(body.indexOf('id="profileLaunchBtn"') < body.indexOf('role="tablist"'), 'Play above the tabs');
    const tabs = [...body.matchAll(/<button\b[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
    assert.deepEqual(tabs.map((t) => t.match(/data-profile-tab="(\w+)"/)[1]), ['overview', 'games', 'collection', 'store', 'valgames', 'notes']);
    for (const t of tabs) {
        const id = t.match(/aria-controls="(\w+)"/)[1];
        const tabId = t.match(/ id="(\w+)"/)[1];
        assert.match(body, new RegExp(`id="${id}"[^>]*role="tabpanel"[^>]*aria-labelledby="${tabId}"`));
    }
    // The pieces each tab shows sit in that tab's panel.
    const panels = Object.fromEntries(body.split('<div id="profileTab').slice(1).map((p) => [p.slice(0, p.indexOf('"')), p]));
    assert.match(panels.Overview, /id="profileSoloTier"[\s\S]*id="valorantPanel"[\s\S]*id="profileWalletWrap"/);
    assert.match(panels.Games, /id="profileMatchHistoryStrip"/);
    assert.match(panels.Store, /id="valStoreWrap"[\s\S]*id="valNightWrap"/);
    assert.match(panels.ValGames, /id="valMatchesWrap"/);
    assert.doesNotMatch(panels.Overview, /id="valStoreWrap"|id="valMatchesWrap"/);
    assert.match(panels.Collection, /id="profileCollectionWrap"/);
    assert.match(panels.Notes, /id="profileNotes"/);
});

test('What\'s new for 1.11.0 opens with the steps for signing in without typing', () => {
    const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'js', 'app.js'), 'utf8');
    const pkg = require('../package.json');
    const intros = app.slice(app.indexOf('const PATCH_INTROS = {'), app.indexOf('const PATCH_NOTES = {'));
    assert.match(intros, /"1\.11\.0": \{/, 'the 1.11.0 intro');
    assert.ok(pkg.version, 'package version');
    assert.match(intros, /title: "Sign in without typing"/);
    assert.match(intros, /Stay signed in/);
    assert.match(app, /renderPatchIntro\(PATCH_INTROS\[version\]\)/);
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
    assert.match(html, /<div id="patchNotesIntro" class="patch-intro" hidden><\/div>\s*<ul id="patchNotesList"/);
    // The panel button the steps name exists with that label.
    assert.match(html, /id="profileSignInBtn"[^>]*aria-label="Sign in"/);
});

test('in the account panel only the open tab\'s content scrolls', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'css', 'accounts.css'), 'utf8');
    assert.match(css, /\.account-detail \{[^}]*overflow: hidden;/, 'the panel itself does not scroll');
    assert.match(css, /\.account-detail-body > \.profile-tab-panel \{[^}]*overflow-y: auto;/, 'the tab content scrolls');
    assert.match(css, /\.account-detail-body > \* \{ flex-shrink: 0; \}/, 'header, Play, tools and tabs keep their size');
    assert.match(css, /\.account-detail-body > \.profile-tab-panel\[hidden\] \{ display: none; \}/);
});
