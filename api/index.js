if (!global.emitLog) {
    global.emitLog = (message) => console.log(`[LOG] ${message}`);
}

const db = require('../db');
const { app } = require('../database/server');

module.exports = async (req, res) => {
    try {
        const timeout = new Promise((resolve) => setTimeout(resolve, 6000));
        await Promise.race([db.dbReady, timeout]);
    } catch (e) {
        console.warn('[VERCEL] dbReady wait warning:', e.message);
    }
    return app(req, res);
};
