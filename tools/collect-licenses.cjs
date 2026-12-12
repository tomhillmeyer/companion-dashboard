#!/usr/bin/env node
/**
 * electron-builder `beforePack` hook.
 *
 * Generates the `licenses/` folder that is copied into the packaged app via
 * `build.extraResources`. It collects:
 *   - the app's own license
 *   - the NDI SDK license + NDI third-party notices for the target platform
 *   - grandi's Apache-2.0 LICENSE/NOTICE
 *   - the bundled Work Sans font license
 *   - every production npm dependency's license text + an index
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LICENSES = path.join(ROOT, 'licenses');
const NPM_LICENSES = path.join(LICENSES, 'npm');

const ARCH_NAMES = {
    0: 'ia32',
    1: 'x64',
    2: 'armv7l',
    3: 'arm64',
    4: 'universal',
};

function copyFile(source, destination) {
    if (!fs.existsSync(source)) return false;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    return true;
}

function copyLicenseFiles(packageDir, destinationDir) {
    let copied = false;
    let entries;
    try {
        entries = fs.readdirSync(packageDir, { withFileTypes: true });
    } catch {
        return false;
    }
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!/^(licen[cs]e|copying|notice)/i.test(entry.name)) continue;
        fs.mkdirSync(destinationDir, { recursive: true });
        fs.copyFileSync(path.join(packageDir, entry.name), path.join(destinationDir, entry.name));
        copied = true;
    }
    return copied;
}

function ndiPackageName(platform, arch) {
    const archName = ARCH_NAMES[arch] || process.arch;
    const normalized = archName === 'universal' ? 'arm64' : archName;
    return {
        name: `@grandi/${platform}-${normalized}`,
        dir: path.join(ROOT, 'node_modules', '@grandi', `${platform}-${normalized}`),
    };
}

function collectNpmPackages() {
    const lockPath = path.join(ROOT, 'package-lock.json');
    if (!fs.existsSync(lockPath)) return [];

    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const packages = lock.packages || {};
    const collected = [];

    for (const [key, meta] of Object.entries(packages)) {
        if (!key || !key.startsWith('node_modules/')) continue;
        if (meta && (meta.dev || meta.link)) continue;

        const packageDir = path.join(ROOT, key);
        const manifestPath = path.join(packageDir, 'package.json');
        if (!fs.existsSync(manifestPath)) continue; // optional dependency not installed

        let manifest;
        try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        } catch {
            continue;
        }

        const name = manifest.name || meta.name || key.replace(/^node_modules\//, '');
        const version = manifest.version || meta.version || '';
        const licenseValue = manifest.license || meta.license || 'UNKNOWN';
        const license = typeof licenseValue === 'string'
            ? licenseValue
            : (licenseValue && licenseValue.type) || 'UNKNOWN';

        const safeName = `${name}@${version}`.replace(/[^a-zA-Z0-9._@-]+/g, '_');
        const destination = path.join(NPM_LICENSES, safeName);
        copyLicenseFiles(packageDir, destination);

        collected.push({ name, version, license });
    }

    collected.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
    return collected;
}

function generate(context = {}) {
    fs.rmSync(LICENSES, { recursive: true, force: true });
    fs.mkdirSync(NPM_LICENSES, { recursive: true });

    const platform = context.electronPlatformName || process.platform;
    const arch = typeof context.arch === 'number' ? context.arch : ({ x64: 1, arm64: 3, ia32: 0, armv7l: 2 }[process.arch] ?? 1);
    const ndi = ndiPackageName(platform, arch);

    // App license
    copyFile(path.join(ROOT, 'LICENSE.txt'), path.join(LICENSES, 'Companion-Dashboard-LICENSE.txt'));
    copyFile(path.join(ROOT, 'COMMERCIAL-LICENSE.md'), path.join(LICENSES, 'Companion-Dashboard-Commercial-License.md'));

    // NDI SDK license + third-party notices shipped beside the runtime
    const ndiPdf = copyFile(path.join(ndi.dir, 'LICENSE.pdf'), path.join(LICENSES, 'NDI-SDK-LICENSE.pdf'));
    if (!ndiPdf) {
        copyFile(path.join(ndi.dir, 'LICENSE'), path.join(LICENSES, 'NDI-SDK-LICENSE.txt'));
    }
    copyFile(path.join(ndi.dir, 'libndi_licenses.txt'), path.join(LICENSES, 'NDI-libndi_licenses.txt'));

    // Grandi
    copyFile(path.join(ROOT, 'node_modules', 'grandi', 'LICENSE'), path.join(LICENSES, 'grandi-LICENSE.txt'));
    copyFile(path.join(ROOT, 'node_modules', 'grandi', 'NOTICE'), path.join(LICENSES, 'grandi-NOTICE.txt'));

    // Bundled font
    copyFile(path.join(ROOT, 'public', 'Work_Sans', 'OFL.txt'), path.join(LICENSES, 'Work-Sans-OFL.txt'));
    copyFile(path.join(ROOT, 'public', 'Work_Sans', 'README.txt'), path.join(LICENSES, 'Work-Sans-README.txt'));

    // npm dependency notices
    const npmPackages = collectNpmPackages();
    const lines = [
        '# Third-Party Notices',
        '',
        'Companion Dashboard is created by Tom Hillmeyer / Creativeland, LLC and is independent from Bitfocus, Bitfocus Companion, Vizrt NDI AB, and NewTek.',
        '',
        '## Bundled SDKs and assets',
        '',
        '- **NDI® SDK** — NDI® is a registered trademark of Vizrt NDI AB. See `NDI-SDK-LICENSE.pdf` (or `.txt`) and `NDI-libndi_licenses.txt`. NDI® Tools are not included.',
        '- **grandi** — Apache-2.0. See `grandi-LICENSE.txt` and `grandi-NOTICE.txt`.',
        '- **Work Sans** — SIL Open Font License 1.1. See `Work-Sans-OFL.txt`.',
        '- **Electron / Chromium** — see `LICENSE.electron.txt` and `LICENSES.chromium.html` in the application Resources folder.',
        '',
        '## npm packages',
        '',
        '| Package | License |',
        '| --- | --- |',
        ...npmPackages.map(pkg => `| ${pkg.name}@${pkg.version} | ${pkg.license} |`),
        '',
        'Full license texts are in the `npm/` folder. Additional license files are also retained inside the application bundle.',
        '',
    ];
    fs.writeFileSync(path.join(LICENSES, 'THIRD-PARTY-NOTICES.md'), lines.join('\n'));

    fs.writeFileSync(path.join(LICENSES, 'README.txt'), [
        'Companion Dashboard — licenses and notices',
        '',
        'Files in this folder:',
        '- Companion-Dashboard-LICENSE.txt',
        '- Companion-Dashboard-Commercial-License.md',
        '- NDI-SDK-LICENSE.pdf (or .txt)',
        '- NDI-libndi_licenses.txt',
        '- grandi-LICENSE.txt / grandi-NOTICE.txt',
        '- Work-Sans-OFL.txt / Work-Sans-README.txt',
        '- THIRD-PARTY-NOTICES.md',
        '- npm/ (full license texts for production dependencies)',
        '',
        'NDI® is a registered trademark of Vizrt NDI AB.',
        '',
    ].join('\n'));

    console.log(`[licenses] generated ${LICENSES}`);
    console.log(`[licenses] NDI package: ${ndi.name}`);
    console.log(`[licenses] npm packages: ${npmPackages.length}`);
}

exports.default = async (context) => generate(context);
