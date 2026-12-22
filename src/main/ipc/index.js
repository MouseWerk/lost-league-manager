const accounts       = require('./accounts');
const launch         = require('./launch');
const stats          = require('./stats');
const overlayHandlers = require('./overlay-handlers');
const clientControls = require('./client-controls');
const config         = require('./config');
const updater        = require('./updater');
const lolData        = require('./lol-data');
const lobbyCheck     = require('./lobby-check');
const champBuild     = require('./champ-build');
const session        = require('./session');
const valorant       = require('./valorant');
const tools          = require('./tools');
const queue          = require('./queue');
const { ipcMain }    = require('electron');
const { withGuardedIpc } = require('../security');

// Every handler registered here answers only the app's own pages.
function registerAll() {
    withGuardedIpc(ipcMain, registerHandlers);
}

function registerHandlers() {
    accounts.register();
    launch.register();
    stats.register();
    overlayHandlers.register();
    clientControls.register();
    config.register();
    updater.register();
    lolData.register();
    lobbyCheck.register();
    champBuild.register();
    session.register();
    valorant.register();
    tools.register();
    queue.register();
}

module.exports = { registerAll };
