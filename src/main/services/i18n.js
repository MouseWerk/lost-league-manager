// Interface language for the main process: tray menu, jump list,
// notifications and dialogs. The pages translate themselves with the same
// engine and dictionaries (src/renderer/js/i18n.js).
const { app } = require('electron');
const state = require('../state');
const engine = require('../../renderer/js/i18n.js');

function systemLocale() {
    try { return app.getPreferredSystemLanguages?.()[0] || app.getLocale?.() || ''; } catch { return ''; }
}

// 'en' or 'fr': the setting, or for 'system' (the default) the language of Windows.
function language(setting = state.config.language) {
    return engine.resolve(setting, systemLocale());
}

let current = null;
function t(text, ...args) {
    const lang = language();
    if (lang !== current) { engine.setLanguage(lang); current = lang; }
    return engine.t(text, ...args);
}

module.exports = { t, language, LANGUAGES: engine.LANGUAGES, LOCALES: { en: 'en-US', fr: 'fr-FR' } };
