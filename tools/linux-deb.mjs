import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Linux .deb builds use electron-builder's bundled fpm, which creates the
 * archive with `ar`. macOS's system ar now silently drops non-Mach-O members,
 * producing an empty 96-byte .deb. This wrapper puts GNU ar on PATH and
 * verifies the resulting package.
 *
 * Requires `brew install binutils` on macOS. No extra flags are needed for
 * callers; electron-builder args are passed straight through.
 */

const args = process.argv.slice(2);
const isMac = process.platform === 'darwin';

function isGnuAr(binary) {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8' });
    return result.status === 0 && /GNU ar/i.test(`${result.stdout}${result.stderr}`);
}

function findGnuAr() {
    const candidates = [];

    if (process.env.GNU_AR) candidates.push(process.env.GNU_AR);
    if (isMac) {
        candidates.push('/opt/homebrew/opt/binutils/bin/gar');
        candidates.push('/usr/local/opt/binutils/bin/gar');
    }
    candidates.push('gar');
    candidates.push('ar');

    for (const candidate of candidates) {
        if (!candidate) continue;
        if (candidate.includes('/') && !fs.existsSync(candidate)) continue;
        if (isGnuAr(candidate)) return candidate;
    }
    return null;
}

function fail(message) {
    console.error(`\n[linux-deb] ${message}\n`);
    process.exit(1);
}

const gnuAr = findGnuAr();
if (!gnuAr) {
    fail(
        isMac
            ? 'GNU ar is required. Install it with: brew install binutils'
            : 'GNU ar is required but was not found.'
    );
}

// fpm probes for `ar` and `gar`; make both resolve to GNU ar.
const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-deb-ar-'));
const cleanup = () => fs.rmSync(shimDir, { recursive: true, force: true });
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

for (const name of ['ar', 'gar']) {
    fs.symlinkSync(gnuAr, path.join(shimDir, name));
}

// GNU binutils also provides ranlib next to gar; use it if present.
const gnuRanlib = path.join(path.dirname(gnuAr), 'ranlib');
if (fs.existsSync(gnuRanlib)) {
    fs.symlinkSync(gnuRanlib, path.join(shimDir, 'ranlib'));
}

const env = {
    ...process.env,
    PATH: `${shimDir}${path.delimiter}${process.env.PATH || ''}`,
};

console.log(`[linux-deb] Using GNU ar: ${gnuAr}`);
console.log(`[linux-deb] Running: electron-builder ${args.join(' ')}`);

const buildStartedAt = Date.now();
const child = spawn('electron-builder', args, { stdio: 'inherit', env });

child.on('error', (error) => fail(`Failed to start electron-builder: ${error.message}`));
child.on('close', (code) => {
    if (code !== 0) {
        cleanup();
        process.exit(code ?? 1);
    }

    const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const outputDir = 'out';
    const debs = fs.existsSync(outputDir)
        ? fs.readdirSync(outputDir).filter(name =>
            name.endsWith('.deb') &&
            name.includes(`-${packageJson.version}-linux-`) &&
            fs.statSync(path.join(outputDir, name)).mtimeMs >= buildStartedAt - 2000
        )
        : [];

    if (debs.length === 0) {
        fail('Build finished but no new Linux .deb was produced.');
    }

    let failed = false;
    for (const deb of debs) {
        const file = path.join(outputDir, deb);
        const { size } = fs.statSync(file);
        const listing = spawnSync(gnuAr, ['t', file], { encoding: 'utf8' });
        const members = listing.status === 0 ? listing.stdout : '';
        const ok = size > 1024 * 1024 && members.includes('debian-binary');

        if (ok) {
            console.log(`[linux-deb] OK ${deb} (${Math.round(size / 1024 / 1024)} MB)`);
        } else {
            failed = true;
            console.error(
                `[linux-deb] INVALID ${deb}: ${Math.round(size / 1024)} KB, ` +
                `members: ${members.trim().replace(/\n/g, ', ') || '(none)'}`
            );
        }
    }

    cleanup();
    process.exit(failed ? 1 : 0);
});
