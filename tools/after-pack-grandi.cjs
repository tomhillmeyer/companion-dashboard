/**
 * electron-builder afterPack hook: keep only the NDI native package that
 * matches the target platform/arch.
 *
 * npm installs optional dependencies for more than one architecture in some
 * environments, and electron-builder copies every production package it finds.
 * Shipping the wrong `@grandi/*` package wastes ~30 MB per target.
 */

const fs = require('node:fs');
const path = require('node:path');

// electron-builder Arch enum
const ARCH_NAMES = {
    0: 'ia32',
    1: 'x64',
    2: 'armv7l',
    3: 'arm64',
    4: 'universal',
};

const PRODUCT_RESOURCES = (context) => {
    const { appOutDir, packager, electronPlatformName } = context;
    if (electronPlatformName === 'darwin') {
        return path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources');
    }
    return path.join(appOutDir, 'resources');
};

exports.default = async function afterPack(context) {
    const { electronPlatformName, arch } = context;
    const archName = ARCH_NAMES[arch] || String(arch);
    const resources = PRODUCT_RESOURCES(context);
    const grandiDir = path.join(resources, 'app.asar.unpacked', 'node_modules', '@grandi');
    if (!fs.existsSync(grandiDir)) return;

    const keep = new Set();
    if (archName === 'universal') {
        keep.add(`${electronPlatformName}-x64`);
        keep.add(`${electronPlatformName}-arm64`);
    } else {
        keep.add(`${electronPlatformName}-${archName}`);
    }

    for (const entry of fs.readdirSync(grandiDir)) {
        if (keep.has(entry)) continue;
        fs.rmSync(path.join(grandiDir, entry), { recursive: true, force: true });
        console.log(`[afterPack] removed unused NDI package @grandi/${entry}`);
    }

    // The JS loader is inside the asar and is harmless, but the native package
    // for another arch can confuse node-gyp-build if left behind.
};
