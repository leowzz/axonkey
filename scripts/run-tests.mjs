import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

// AppBottomBar and AppSettingsPanel are deprecated/zero-reference components being removed.
const excludedTests = new Set([
  'test/app-bottom-bar.test.mjs',
])

function collectTests(directory) {
  return readdirSync(join(root, directory))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `${directory}/${name}`)
    .filter((relativePath) => !excludedTests.has(relativePath))
}

const files = [
  ...collectTests('test'),
  ...collectTests('scripts'),
]

const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], {
  cwd: root,
  stdio: 'inherit',
})

if (result.error) throw result.error
process.exit(result.status ?? 1)
