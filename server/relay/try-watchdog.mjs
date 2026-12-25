// Deliberately separate process. On SIGKILL of the relay, the kernel closes
// the IPC pipe. Stay alive with the engine lock until erasure is confirmed.
import { setTimeout as sleep } from 'node:timers/promises';
import { readRegularSecret } from '../util.mjs';
import { lockEngine, abortPrivate, erasePrivate } from './try-guard.mjs';

let config, release, recovering = false;
async function recover() {
    if (recovering) return;
    recovering = true;
    if (config) {
        await abortPrivate(config);
        while (!await erasePrivate(config)) {
            await sleep(2000);
            // The launcher may have replaced the model and rotated its
            // local credential while this detached process was waiting.
            if (config.passwordFile) {
                const password = readRegularSecret(config.passwordFile);
                if (password) config.password = password;
            }
        }
    }
    await release?.();
    process.exit(0);
}
process.on('disconnect', recover);
process.on('message', async message => {
    if (recovering) return;
    if (message.init) {
        try { release = await lockEngine(message.init.port); }
        catch { process.send?.(false); return; }
        config = message.init;
    } else if (message.done) {
        config = null;
        process.send?.(true, recover);
        return;
    } else if (config) {
        config.ticket = message.ticket;
    }
    if (process.connected) process.send(true, err => { if (err) recover(); });
});
