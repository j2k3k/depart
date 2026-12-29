/**
 * Depart Storage, World Rules, Importer, and Prompt/LLM Router.
 * Composes focused route modules under ./routes/ with an Express-5-safe,
 * fail-closed per-route Try write policy (no private router.stack introspection).
 */
import express from 'express';
import { createStorageState } from './story-files.mjs';
import { createStoryCatalog } from './story-catalog.mjs';
import { registerChatsRoutes } from './routes/chats-routes.mjs';
import { registerImportRoutes } from './routes/import-routes.mjs';
import { registerWorldsRoutes } from './routes/worlds-routes.mjs';
import { registerPromptRoutes } from './routes/prompt-routes.mjs';

const DEFAULT_TRY_ERROR = 'Cannot modify saved disk data during a Try.';

function makeTryBlocker({ status = 409, error = DEFAULT_TRY_ERROR } = {}) {
    return (req, res, next) => {
        if (req.headers['x-depart-try'] === '1') {
            return res.status(status).json({ error });
        }
        return next();
    };
}

const defaultTryBlocker = makeTryBlocker();

/**
 * Wraps an Express router so every registered route is fail-closed against `X-Depart-Try: 1`
 * unless explicitly opted in with `{ allowTry: true }`.
 */
function createPolicyRouter(router) {
    const register = (method, routePath, ...args) => {
        let policy = {};
        let handlers = args;
        if (args.length > 1 && args[0] && typeof args[0] === 'object' && typeof args[0] !== 'function') {
            [policy, ...handlers] = args;
        }
        if (policy.allowTry === true) {
            return router[method](routePath, ...handlers);
        }
        const blocker = policy.tryStatus || policy.tryError
            ? makeTryBlocker({ status: policy.tryStatus || 409, error: policy.tryError || DEFAULT_TRY_ERROR })
            : defaultTryBlocker;
        return router[method](routePath, blocker, ...handlers);
    };

    return {
        get: (p, ...args) => register('get', p, ...args),
        post: (p, ...args) => register('post', p, ...args),
        put: (p, ...args) => register('put', p, ...args),
        patch: (p, ...args) => register('patch', p, ...args),
        delete: (p, ...args) => register('delete', p, ...args),
    };
}

export function createStorageRouter({
    tokenizer,
    getRelay,
    storyEvents = null,
    catalog = null,
    eventBus = null,
    defaultPlayerName = 'Traveler',
    tts = {},
    requireAdmin = null,
    projectRoot = '',
    getConfig = null,
    addonFetch = null,
}) {
    const router = express.Router();
    const state = createStorageState();
    const storyCatalog = catalog || createStoryCatalog();

    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });

    const guardedRouter = createPolicyRouter(router);

    registerChatsRoutes(guardedRouter, { state, getRelay, storyEvents, catalog: storyCatalog, eventBus, defaultPlayerName });
    registerImportRoutes(guardedRouter, {
        state, storyEvents, catalog: storyCatalog, eventBus, defaultPlayerName,
        requireAdmin, projectRoot, getConfig, addonFetch,
    });
    registerWorldsRoutes(guardedRouter, { tts, catalog: storyCatalog, eventBus });
    registerPromptRoutes(guardedRouter, { tokenizer, getRelay });

    router.evictUser = (_handle, userRoot) => {
        state.evictUserDir(userRoot);
    };

    return router;
}
