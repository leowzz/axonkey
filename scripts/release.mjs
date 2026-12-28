import { dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  assertVersionsMatch,
  compareVersions,
  isPrerelease,
  nextPatchVersion,
  numericVersion,
  readEnvVersion,
  updateVersions,
  versionFiles,
} from './version.mjs'

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const requestedTag = (process.argv[2] ?? '').trim()
const requestedRc = process.argv[3] ?? process.env.RC ?? ''
const envFile = process.env.ENV_FILE || '.env'

function run(name, args, { capture = false, allowFailure = false } = {}) {
  const windowsNpm = process.platform === 'win32' && name === 'npm'
  const command = windowsNpm ? (process.env.ComSpec || 'cmd.exe') : name
  const commandArgs = windowsNpm ? ['/d', '/s', '/c', 'npm.cmd', ...args] : args
  const result = spawnSync(command, commandArgs, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  if (result.error) throw result.error
  if (!allowFailure && result.status !== 0) {
    const detail = capture ? (result.stderr || result.stdout || '').trim() : ''
    throw new Error(`${name} ${args.join(' ')} failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`)
  }
  return result
}

function ensureCleanWorktree() {
  const status = run('git', ['status', '--porcelain', '--untracked-files=all'], { capture: true }).stdout.trim()
  if (status) {
    throw new Error(`Releases require a clean Git worktree. Commit or stash these changes first:\n${status}`)
  }
}

function ensureTagIsAvailable(tag) {
  const result = run('git', ['rev-parse', '--quiet', '--verify', `refs/tags/${tag}`], {
    capture: true,
    allowFailure: true,
  })
  if (result.status === 0) throw new Error(`Git tag ${tag} already exists`)
}

function resolveUpstreamRef() {
  const tracked = run('git', ['rev-parse', '--quiet', '--verify', '@{u}'], {
    capture: true,
    allowFailure: true,
  })
  if (tracked.status === 0) return '@{u}'
  const branch = run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    capture: true,
    allowFailure: true,
  })
  if (branch.status !== 0) return null
  const fallback = `refs/remotes/origin/${branch.stdout.trim()}`
  const exists = run('git', ['rev-parse', '--quiet', '--verify', fallback], {
    capture: true,
    allowFailure: true,
  })
  return exists.status === 0 ? fallback : null
}

function ensureNoUnpushedReleaseTagOnHead() {
  const upstream = resolveUpstreamRef()
  if (!upstream) return
  const headIsPushed = run('git', ['merge-base', '--is-ancestor', 'HEAD', upstream], {
    capture: true,
    allowFailure: true,
  })
  if (headIsPushed.status === 0) return
  const tags = run('git', ['tag', '--points-at', 'HEAD'], { capture: true })
    .stdout.trim()
    .split(/\r?\n/)
    .filter((name) => /^v\d+\.\d+\.\d+/.test(name))
  if (tags.length > 0) {
    throw new Error(
      `HEAD already has unpushed release tag ${tags[0]}. Push it directly instead of running release again.`,
    )
  }
}

function ensureReleaseChecksPass() {
  console.log('Running release preflight checks (typecheck + test:release)...')
  run('npm', ['run', 'typecheck'])
  run('npm', ['run', 'test:release'])
}

function createReleaseCommit(version) {
  run('git', ['add', '--', ...versionFiles])
  const stagedDiff = run('git', ['diff', '--cached', '--quiet', '--'], { allowFailure: true })
  if (stagedDiff.status === 1) run('git', ['commit', '-m', `chore: release v${version}`])
  if (stagedDiff.status !== 0 && stagedDiff.status !== 1) {
    throw new Error(`git diff --cached --quiet failed with exit code ${stagedDiff.status}`)
  }
}

function main() {
  const currentTag = readEnvVersion(envFile)
  const currentVersion = numericVersion(currentTag)
  ensureCleanWorktree()
  ensureNoUnpushedReleaseTagOnHead()
  if (requestedRc && !/^[1-9]\d*$/.test(requestedRc)) {
    throw new Error('RC must be a positive integer without leading zeros, for example RC=1')
  }
  let tag
  if (requestedTag) {
    tag = requestedTag.startsWith('v') ? requestedTag : `v${requestedTag}`
    numericVersion(tag)
  } else {
    const baseVersion = requestedRc ? currentVersion.split('-')[0] : currentVersion
    tag = `v${isPrerelease(baseVersion) ? baseVersion.split('-')[0] : nextPatchVersion(baseVersion)}`
  }
  if (requestedRc) {
    if (tag.includes('-')) throw new Error('When RC is specified, V must be a base version such as V=0.2.30')
    tag = `${tag}-rc.${requestedRc}`
  }
  const version = numericVersion(tag)
  if (compareVersions(version, currentVersion) < 0) {
    throw new Error(`Requested version ${version} is older than current version ${currentVersion}`)
  }

  ensureTagIsAvailable(tag)
  ensureReleaseChecksPass()
  console.log(`Preparing Axonkey ${currentTag} -> ${tag}`)

  updateVersions(version, envFile)
  const synchronizedVersion = assertVersionsMatch(envFile)
  if (synchronizedVersion !== version) throw new Error('Version synchronization failed')
  createReleaseCommit(version)

  run('git', ['tag', '--annotate', tag, '--message', `Axonkey ${version}`])
  console.log(`Released ${tag}: version metadata committed and tagged`)
}

try {
  main()
} catch (error) {
  console.error(`\nRelease failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
