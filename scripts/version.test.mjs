import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkVersions, nextPatchVersion, numericVersion, readEnvVersion } from './version.mjs'

function withEnvFile(contents, callback) {
  const directory = mkdtempSync(join(tmpdir(), 'axonkey-version-'))
  const path = join(directory, '.env')
  writeFileSync(path, contents)
  try {
    callback(path)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('reads and increments the version from an env file', () => {
  withEnvFile('version=1.2.3\n', (path) => {
    const version = numericVersion(readEnvVersion(path))
    assert.equal(version, '1.2.3')
    assert.equal(nextPatchVersion(version), '1.2.4')
  })
})

test('accepts a Windows line ending', () => {
  withEnvFile('version=1.2.3\r\n', (path) => {
    assert.equal(readEnvVersion(path), 'v1.2.3')
  })
})

for (const contents of ['', 'version=v1.2.3\n', 'version=01.2.3\n', 'version=1.2.3\nversion=1.2.4\n']) {
  test(`rejects invalid env version ${JSON.stringify(contents)}`, () => {
    withEnvFile(contents, (path) => {
      assert.throws(() => readEnvVersion(path), /exactly one version=X\.Y\.Z line/)
    })
  })
}

test('reports how to initialize a missing env file', () => {
  assert.throws(
    () => readEnvVersion(join(tmpdir(), 'missing-axonkey-version', '.env')),
    /Copy-Item \.env\.example \.env/,
  )
})

test('checkVersions respects an explicit envFile path', () => {
  const root = mkdtempSync(join(tmpdir(), 'axonkey-check-env-'))
  try {
    mkdirSync(join(root, 'src-tauri'))
    writeFileSync(join(root, '.env'), 'version=9.9.9\n')
    writeFileSync(join(root, '.env.custom'), 'version=1.2.3\n')
    writeFileSync(join(root, '.env.example'), 'version=1.2.3\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'axonkey-ui', version: '1.2.3' }))
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
      name: 'axonkey-ui',
      version: '1.2.3',
      packages: { '': { version: '1.2.3' } },
    }))
    writeFileSync(join(root, 'src-tauri', 'Cargo.toml'), '[package]\nname = "axonkey"\nversion = "1.2.3"\n')
    writeFileSync(join(root, 'src-tauri', 'Cargo.lock'), '[[package]]\nname = "axonkey"\nversion = "1.2.3"\n')
    writeFileSync(join(root, 'src-tauri', 'tauri.conf.json'), JSON.stringify({ version: '1.2.3' }))

    assert.equal(checkVersions('v1.2.3', root, '.env.custom'), 'v1.2.3')
    assert.equal(checkVersions(undefined, root, '.env.custom'), 'v1.2.3')
    writeFileSync(join(root, '.env.custom'), 'version=1.2.4\n')
    assert.throws(() => checkVersions('v1.2.3', root, '.env.custom'), /\.env\.custom=v1\.2\.4/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
