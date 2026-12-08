import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
function pidNamespace() {
    // On Linux, distinguish PID namespaces (e.g. containers) on the same host.
    let namespace = '';
    if (process.platform === 'linux') {
        try {
            namespace = fs.readlinkSync('/proc/self/ns/pid');
        }
        catch { /* no procfs */ }
    }
    return createHash('sha256').update(`${os.hostname()}\0${process.platform}\0${namespace}`).digest('hex').slice(0, 24);
}
const host = pidNamespace();
const leasePattern = /^\.engine-([a-f0-9]{24})-(\d+)-[a-f0-9]{16}\.lease$/;
function peerMightBeAlive(hostTag, pid) {
    if (hostTag !== host || !Number.isSafeInteger(pid) || pid <= 0)
        return true;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err.code !== 'ESRCH';
    }
}
/** Publish our intent before inspecting peers. If both contenders see each
 * other, both yield; no shared lock can disappear between inspection and use.
 * A crashed local PID leaves a uniquely named marker that cannot mask a new lease. */
export async function withRunLease(runDir, fn) {
    const name = `.engine-${host}-${process.pid}-${randomBytes(8).toString('hex')}.lease`;
    const file = path.join(runDir, name);
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    try {
        for (const peer of fs.readdirSync(runDir)) {
            if (peer === name)
                continue;
            const match = leasePattern.exec(peer);
            if (!match)
                continue;
            if (peerMightBeAlive(match[1], Number(match[2])))
                throw new Error('This run is already active in another engine.');
        }
        return await fn();
    }
    finally {
        try {
            fs.unlinkSync(file);
        }
        catch { /* ignore cleanup after a lost workspace */ }
    }
}
