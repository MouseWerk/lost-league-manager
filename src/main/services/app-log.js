const fs = require('fs');
const state = require('../state');

// A small log of what the League client told the app (connected, phases,
// ready checks, auto-accept), so a report like "auto-accept does nothing" can
// be looked up. No names, ids or chat: only fixed words and client states.
// app.log in the data folder; the previous one is kept as app.log.old.
const MAX_BYTES = 256 * 1024;

function appLog(text) {
    console.log(text);
    const file = state.paths.log;
    try {
        if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.old`);
        fs.appendFileSync(file, `${new Date().toISOString()} ${text}\n`);
    } catch { /* a log must never break the app */ }
}

module.exports = { appLog, MAX_BYTES };
