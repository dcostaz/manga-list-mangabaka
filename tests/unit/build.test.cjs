'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const { buildRuntimePluginPackage, locateTracker, buildManifest, packageVersionOf } = require('../../scripts/build-runtime-plugin-package.cjs');
const pkg = require('../../package.json');

test('the package holds the three layers, the manifest twice, the merged settings, and no SDK', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'template-build-'));
    try {
        const { id } = locateTracker();
        const { outputPath } = await buildRuntimePluginPackage({ outputPath: path.join(dir, 'out.zip') });
        const zip = await JSZip.loadAsync(fs.readFileSync(outputPath));
        const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
        const reg = `apiwrappers/reg-${id}`;
        assert.deepEqual(names, [
            'images/mangabaka-icon.svg',
            `${reg}/client-${id}.cjs`,
            `${reg}/${id}-api-settings.json`,
            `${reg}/mapping-${id}.cjs`,
            `${reg}/plugin-${id}.cjs`,
            `${reg}/plugin-package.json`,
            'plugin-package.json',
        ].sort());
        const root = JSON.parse(await zip.file('plugin-package.json').async('string'));
        const beside = JSON.parse(await zip.file(`${reg}/plugin-package.json`).async('string'));
        assert.deepEqual(root, beside);
        assert.equal(root.packageVersion, pkg.version, "the manifest carries the package's own version (A40)");
        assert.equal(root.entrypoints.pluginModule, `${reg}/plugin-${id}.cjs`);
        const settings = JSON.parse(await zip.file(`${reg}/${id}-api-settings.json`).async('string'));
        assert.deepEqual(Object.keys(settings).sort(), ['metadata', 'schema', 'settings']);
        assert.equal(settings.settings['cache.provider'], undefined, 'a deleted key (Decision 5) does not ship');
        assert.ok(!('credentials.primary' in settings.schema) && !('credentials.primary' in settings.settings), 'credentials.primary does not ship: a credential is never a setting');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the manifest's packageVersion is package.json's, never one written by hand (A40)", () => {
    const { manifest } = locateTracker();
    assert.equal(buildManifest({ ...manifest, packageVersion: '9.9.9' }, '1.0.0').packageVersion, pkg.version);
    assert.equal(packageVersionOf('4.10.2'), '4.10.2');
    for (const bad of ['4.5', 'v4.5.0', '4.5.0-beta.1', '', undefined]) {
        assert.throws(() => packageVersionOf(bad), /must be MAJOR\.MINOR\.PATCH/, String(bad));
    }
});
