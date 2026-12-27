/**
 * Canonical shared protocol & URL constants for Depart (isomorphic: Node & browser).
 */
export const RELAY_PREFIX = '/api/relay';
export const MEMORY_PICTURE_PREFIX = 'api/relay/memory/';
export const MEMORY_URL_RE = /api\/relay\/memory\//i;
export const STAGED_PICTURE_PREFIX = 'api/relay/paint/staged/';
export const STAGED_FILE_RE = /^([0-9a-f]{32})\.(jpe?g|png|webp)$/i;
export const STAGED_URL_RE = /api\/relay\/paint\/staged\//i;
export const PROTOCOL_VERSION = 5;
