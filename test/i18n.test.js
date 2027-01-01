// Interface language (issue #24): the engine in src/renderer/js/i18n.js and
// the French dictionary.
require('./helpers/a-fakes');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const i18n = require('../src/renderer/js/i18n.js');
const FR = require('../src/renderer/js/i18n-fr.js');

test('English stays as written', () => {
    i18n.setLanguage('en');
    assert.equal(i18n.t('Accounts'), 'Accounts');
    assert.equal(i18n.t('Launch {}', 'Smurf'), 'Launch Smurf');
});

test('French: exact text, patterns, numbers and ranks', () => {
    i18n.setLanguage('fr');
    assert.equal(i18n.t('Accounts'), 'Comptes');
    assert.equal(i18n.t('3 accounts'), '3 comptes');
    // {n} takes numbers only.
    assert.equal(i18n.t('Your accounts'), 'Vos comptes');
    assert.equal(i18n.t('Gold II'), 'Or II');
    assert.equal(i18n.t('GOLD IV 45 LP'), 'OR IV 45 PL');
    // The inserted text is translated too when the dictionary has it.
    assert.match(i18n.t('Export failed: Wrong passphrase. Check it and try again.'), /^Échec.*Phrase secrète/);
    // Names and unknown text pass through.
    assert.equal(i18n.t('Teemo'), 'Teemo');
    i18n.setLanguage('en');
});

test('the setting resolves to a language; system follows Windows', () => {
    assert.equal(i18n.resolve('fr', 'en-US'), 'fr');
    assert.equal(i18n.resolve('en', 'fr-FR'), 'en');
    assert.equal(i18n.resolve('system', 'fr-CA'), 'fr');
    assert.equal(i18n.resolve(undefined, 'de-DE'), 'en');
    assert.equal(i18n.resolve(undefined, 'fr-FR'), 'en', 'English is the default');
});

test('new installs start in English; older ones without a setting keep following Windows', () => {
    const { savedLanguage } = require('../src/main/services/i18n');
    assert.equal(savedLanguage({}), 'en');
    assert.equal(savedLanguage({ autoAccept: true }), 'system');
    assert.equal(savedLanguage({ language: 'fr' }), 'fr');
});

test('the Riot notice is in the app', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
    const notice = html.match(/<p class="about-legal">([^<]+)</)[1];
    assert.match(notice, /isn't endorsed by Riot Games/);
    assert.ok(FR[notice], 'translated');
});

test('every French entry keeps the placeholders of its key', () => {
    for (const [en, fr] of Object.entries(FR)) {
        const holes = (en.match(/\{n?\}/g) || []).length;
        const filled = (fr.match(/\{\d*n?\}/g) || []).length;
        assert.equal(filled, holes, en);
    }
});

test('both pages load the dictionary and the engine before their scripts', () => {
    for (const [page, first] of [['index.html', 'js/ui-lib.js'], ['overlay.html', 'js/overlay-stats.js']]) {
        const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', page), 'utf8');
        const fr = html.indexOf('js/i18n-fr.js');
        const engine = html.indexOf('js/i18n.js');
        assert.ok(fr > 0 && fr < engine && engine < html.indexOf(first), page);
    }
});
