/**
 * Unified ephemeral RAM-only prompt + stablePrefixEnd cache shared by
 * turns.mjs and prompt-routes.mjs.
 *
 * Strictly scoped to (user, avatar, chat, tryId), bounded per-user and globally,
 * and cleared automatically on story drop, model switch, user eviction, and shutdown.
 */
import { randomBytes } from 'node:crypto';
import { TENANT_LIMITS } from './tenant.mjs';

const cleanChat = (file) => String(file || '').replace(/\.jsonl$/, '');

export function createPromptCache({ memory = null } = {}) {
    const entries = new Map();

    function sweep(now = Date.now()) {
        for (const [token, entry] of entries) {
            if (now > entry.expiresAt || (entry.tryId && !memory?.byId(entry.user, entry.tryId))) {
                entries.delete(token);
            }
        }
    }

    function put({
        prompt = '',
        stablePrefixEnd = null,
        messages = null,
        system = '',
        systemStable = false,
        stablePrefixMsgCount = 0,
        routeMode = 'local',
        model = '',
        routeEpoch = 0,
        user,
        avatar = '',
        chat = '',
        tryId = '',
    }) {
        const now = Date.now();
        sweep(now);
        const owner = String(user || '');
        const userTokens = [];
        for (const [tok, entry] of entries) {
            if (entry.user === owner) userTokens.push(tok);
        }
        while (userTokens.length >= TENANT_LIMITS.promptCachePerUser) {
            entries.delete(userTokens.shift());
        }
        while (entries.size >= TENANT_LIMITS.promptCacheGlobal) {
            entries.delete(entries.keys().next().value);
        }
        const token = `pt_${randomBytes(16).toString('hex')}`;
        const cleanPrefix = Number.isInteger(stablePrefixEnd) && stablePrefixEnd > 0 ? stablePrefixEnd : null;
        entries.set(token, {
            prompt: String(prompt ?? ''),
            stablePrefixEnd: cleanPrefix,
            messages: Array.isArray(messages) ? messages : null,
            system: String(system || ''),
            systemStable: Boolean(systemStable),
            stablePrefixMsgCount: Number.isInteger(stablePrefixMsgCount) && stablePrefixMsgCount > 0 ? stablePrefixMsgCount : 0,
            routeMode: routeMode === 'api' ? 'api' : 'local',
            model: String(model || ''),
            routeEpoch: Number.isInteger(routeEpoch) ? routeEpoch : 0,
            user: owner,
            avatar: String(avatar || ''),
            chat: String(chat || ''),
            tryId: String(tryId || ''),
            expiresAt: now + (tryId ? TENANT_LIMITS.promptTtlTryMs : TENANT_LIMITS.promptTtlSavedMs),
        });
        return token;
    }

    function get(token, { user, avatar = '', chat = '', tryId = '' } = {}) {
        if (typeof token !== 'string' || !token) return null;
        const now = Date.now();
        sweep(now);
        const entry = entries.get(token);
        if (!entry) return null;
        if (entry.user !== String(user || '')
            || entry.avatar !== String(avatar || '')
            || entry.chat !== String(chat || '')
            || entry.tryId !== String(tryId || '')) {
            return null;
        }
        if (entry.tryId && !memory?.byId(entry.user, entry.tryId)) {
            entries.delete(token);
            return null;
        }
        return {
            prompt: entry.prompt,
            stablePrefixEnd: entry.stablePrefixEnd,
            messages: entry.messages,
            system: entry.system,
            systemStable: entry.systemStable,
            stablePrefixMsgCount: entry.stablePrefixMsgCount,
            routeMode: entry.routeMode,
            model: entry.model,
            routeEpoch: entry.routeEpoch,
        };
    }

    function resolvePrompt(token, scope) {
        const hit = get(token, scope);
        return hit ? hit.prompt : null;
    }

    function clearFor(file, avatar, user = null) {
        const targetFile = cleanChat(file);
        for (const [tok, entry] of entries) {
            if (cleanChat(entry.chat) !== targetFile) continue;
            if (avatar !== undefined && entry.avatar !== String(avatar || '')) continue;
            if (user !== null && entry.user !== String(user || '')) continue;
            entries.delete(tok);
        }
    }

    function evictUser(user) {
        const owner = String(user || '');
        if (!owner) return;
        for (const [tok, entry] of [...entries]) {
            if (entry.user === owner) entries.delete(tok);
        }
    }

    function clear() {
        entries.clear();
    }

    return { put, get, resolvePrompt, clearFor, evictUser, clear };
}
