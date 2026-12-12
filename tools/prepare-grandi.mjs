#!/usr/bin/env node
/**
 * Ensure the Grandi native package for a target platform/arch is present in
 * node_modules so electron-builder can bundle it.
 *
 * npm only installs the optional dependency matching the build host. When
 * cross-building (e.g. a Linux .deb or Windows installer from an arm64 Mac),
 * the target's `@grandi/<platform>-<arch>` package must be materialized.
 *
 * Usage:
 *   node tools/prepare-grandi.mjs                 # current platform/arch
 *   node tools/prepare-grandi.mjs linux x64
 *   node tools/prepare-grandi.mjs @grandi/win32-x64
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = String(packageJson.dependencies?.grandi || '').replace(/^[^0-9]*/, '') || '2.0.2';

const packages = {
    'darwin-x64': '@grandi/darwin-x64',
    'darwin-arm64': '@grandi/darwin-arm64',
    'linux-x64': '@grandi/linux-x64',
    'linux-arm64': '@grandi/linux-arm64',
    'linux-armv7l': '@grandi/linux-armv7l',
    'win32-x64': '@grandi/win32-x64',
    'win32-ia32': '@grandi/win32-ia32',
};

function resolveRequested(args) {
    if (args.length === 0) {
        return [packages[`${process.platform}-${process.arch}`]].filter(Boolean);
    }
    if (args.every(arg => arg.startsWith('@grandi/'))) {
        return args;
    }
    if (args.length === 2) {
        const name = packages[`${args[0]}-${args[1]}`];
        return name ? [name] : [];
    }
    return [];
}

const requested = resolveRequested(process.argv.slice(2));
if (requested.length === 0) {
    console.error('Unsupported Grandi target. Supported:');
    for (const key of Object.keys(packages)) console.error(`  ${key}`);
    process.exit(1);
}

for (const packageName of requested) {
    const destination = path.join(root, 'node_modules', ...packageName.split('/'));
    if (fs.existsSync(destination)) {
        console.log(`${packageName} already present`);
        continue;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grandi-platform-'));
    try {
        fs.mkdirSync(path.join(root, 'node_modules', '@grandi'), { recursive: true });

        const output = execFileSync(
            'npm',
            ['pack', `${packageName}@${version}`, '--pack-destination', tempDir],
            { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
        );
        const tarball = String(output).trim().split('\n').filter(Boolean).pop();
        if (!tarball) throw new Error(`npm pack produced no tarball for ${packageName}`);

        execFileSync('tar', ['-xzf', path.join(tempDir, tarball), '-C', tempDir], { stdio: 'inherit' });
        fs.cpSync(path.join(tempDir, 'package'), destination, { recursive: true });
        console.log(`Installed ${packageName}@${version}`);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}
