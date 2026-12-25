/**
 * Shared plain-English descriptions for local Story AI startup & guard states.
 * Used by both the server (503 responses) and browser shell (status banner & splash pill).
 */

export function describeRecoveryStatus(reason) {
    const key = String(reason || 'backend').trim().toLowerCase();
    if (key === 'checking' || key === 'cleanup') {
        return {
            reason: key,
            transient: true,
            offline: false,
            message: 'Connecting to your local Story AI…',
        };
    }
    if (key === 'offline') {
        return {
            reason: 'offline',
            transient: false,
            offline: true,
            message: 'Your local Story AI (KoboldCpp) isn’t running yet. Start it from Setup or relaunch Depart.',
        };
    }
    if (key === 'auth') {
        return {
            reason: 'auth',
            transient: false,
            offline: false,
            message: 'KoboldCpp is running, but its password doesn’t match Depart. Restart Depart (or use your Desktop shortcut) to reconnect.',
        };
    }
    if (key === 'admin') {
        return {
            reason: 'admin',
            transient: false,
            offline: false,
            message: 'KoboldCpp is running without admin mode enabled (or is still loading a model). Launch it through Depart so model switching works.',
        };
    }
    if (key === 'occupied') {
        return {
            reason: 'occupied',
            transient: false,
            offline: false,
            message: 'KoboldCpp still has an earlier session held in memory. Restart KoboldCpp or Depart to clear it.',
        };
    }
    if (key === 'unknown-lock') {
        return {
            reason: 'unknown-lock',
            transient: true,
            offline: false,
            message: 'Waiting for another Depart process to finish with KoboldCpp…',
        };
    }
    return {
        reason: key || 'backend',
        transient: false,
        offline: false,
        message: 'Couldn’t reach your local Story AI yet. Restart KoboldCpp or Depart to reconnect.',
    };
}
