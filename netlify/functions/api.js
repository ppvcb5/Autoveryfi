const serverless = require('serverless-http');

if (!global.emitLog) {
    global.emitLog = (message) => console.log(`[LOG] ${message}`);
}

const db = require('../../db');
const { app } = require('../../database/server');

const serverlessHandler = serverless(app);

exports.handler = async (event, context) => {
    context.callbackWaitsForEmptyEventLoop = false;
    try {
        const timeout = new Promise((resolve) => setTimeout(resolve, 6000));
        await Promise.race([db.dbReady, timeout]);
    } catch (e) {
        console.warn('[NETLIFY] dbReady wait warning:', e.message);
    }
    return serverlessHandler(event, context);
};
