// Interface language for the main process: tray menu, jump list,
// notifications and dialogs. The pages translate themselves with the same
// engine and dictionaries (src/renderer/js/i18n.js).
const { app } = require('electron');
const state = require('../state');
const engine = require('../../renderer/js/i18n.js');

function systemLocale() {
    try { return app.getPreferredSystemLanguages?.()[0] || app.getLocale?.() || ''; } catch { return ''; }
}

// The language setting of a config file. English is the default; files from
// before it was (up to 1.16.1) have no setting and keep following Windows.
function savedLanguage(config) {
    if (!config || !Object.keys(config).length) return 'en'; // first start
    return config.language || 'system';
}

// 'en' or 'fr': the setting, or for 'system' the language of Windows.
function language(setting = state.config.language) {
    return engine.resolve(setting, systemLocale());
}

let current = null;
function t(text, ...args) {
    const lang = language();
    if (lang !== current) { engine.setLanguage(lang); current = lang; }
    return engine.t(text, ...args);
}

module.exports = { t, language, savedLanguage, LANGUAGES: engine.LANGUAGES, LOCALES: { en: 'en-US', fr: 'fr-FR' } };
