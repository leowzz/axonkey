import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const versionSource = String.raw`(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.([1-9]\d*))?`
const versionPattern = new RegExp(`^${versionSource}$`)
const tagVersionPattern = new RegExp(`^v${versionSource}$`)
const envVersionPattern = new RegExp(`^version=(${versionSource})$`)
export const versionFiles = [
  '.env.example',
  'package.json',
  'package-lock.json',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'src-tauri/tauri.conf.json',
]

function absolutePath(root, path) {
  return isAbsolute(path) ? path : join(root, path)
}

function readJson(root, path) {
  try {
    return JSON.parse(readFileSync(absolutePath(root, path), 'utf8'))
  } catch (error) {
    throw new Error(`${path}: invalid or missing JSON`, { cause: error })
  }
}

function jsonContent(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function linesWithEndings(source) {
  return source.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function lineValue(line) {
  return line.replace(/\r?\n$/, '')
}

function findTomlSectionVersion(source, header, path) {
  const lines = linesWithEndings(source)
  const sections = lines
    .map((line, index) => [lineValue(line).trim(), index])
    .filter(([line]) => line === header)
  if (sections.length !== 1) throw new Error(`${path}: expected exactly one ${header} section`)

  const start = sections[0][1] + 1
  const end = lines.findIndex((line, index) => index >= start && /^\s*\[/.test(lineValue(line)))
  const sectionEnd = end === -1 ? lines.length : end
  const versions = []
  for (let index = start; index < sectionEnd; index += 1) {
    if (/^\s*version\s*=\s*"[^"]+"\s*$/.test(lineValue(lines[index]))) versions.push(index)
  }
  if (versions.length !== 1) throw new Error(`${path}: expected exactly one version field in ${header}`)
  return { lines, index: versions[0] }
}

function findCargoLockPackageVersion(source, packageName, path) {
  const lines = linesWithEndings(source)
  const starts = lines
    .map((line, index) => [lineValue(line).trim(), index])
    .filter(([line]) => line === '[[package]]')
    .map(([, index]) => index)
  const candidates = []

  for (let position = 0; position < starts.length; position += 1) {
    const start = starts[position] + 1
    const end = starts[position + 1] ?? lines.length
    const names = []
    const versions = []
    for (let index = start; index < end; index += 1) {
      const line = lineValue(lines[index])
      if (/^name\s*=\s*"[^"]+"\s*$/.test(line)) names.push(line.match(/"([^"]+)"/)?.[1])
      if (/^version\s*=\s*"[^"]+"\s*$/.test(line)) versions.push(index)
    }
    if (names.length === 1 && names[0] === packageName) candidates.push({ versions })
  }

  if (candidates.length !== 1) throw new Error(`${path}: expected exactly one ${packageName} package`)
  if (candidates[0].versions.length !== 1) {
    throw new Error(`${path}: expected exactly one version field for ${packageName}`)
  }
  return { lines, index: candidates[0].versions[0] }
}

function quotedVersion(line) {
  const value = lineValue(line).match(/"([^"]+)"/)?.[1]
  if (!value) throw new Error('Version field is missing a quoted value')
  return value
}

function updatedTomlSection(source, header, version, path) {
  const { lines, index } = findTomlSectionVersion(source, header, path)
  const indent = lineValue(lines[index]).match(/^\s*/)?.[0] ?? ''
  lines[index] = `${indent}version = "${version}"\n`
  return lines.join('')
}

function updatedCargoLockPackage(source, packageName, version, path) {
  const { lines, index } = findCargoLockPackageVersion(source, packageName, path)
  lines[index] = `version = "${version}"\n`
  return lines.join('')
}

export function validateTagVersion(value) {
  const match = tagVersionPattern.exec(value)
  if (!match) throw new Error(`Invalid version "${value}". Expected vMAJOR.MINOR.PATCH with optional -alpha.N, -beta.N or -rc.N (N >= 1), for example v0.2.6-beta.1.`)
  return value
}

export function numericVersion(tag) {
  return validateTagVersion(tag).slice(1)
}

export function parseVersion(value) {
  const match = versionPattern.exec(value)
  if (!match) throw new Error(`Invalid version "${value}". Expected MAJOR.MINOR.PATCH, for example 0.2.6.`)
  return match.slice(1, 4).map(Number)
}

export function isPrerelease(version) {
  parseVersion(version)
  return version.includes('-')
}

export function compareVersions(left, right) {
  parseVersion(left)
  parseVersion(right)
  const a = versionPattern.exec(left)
  const b = versionPattern.exec(right)
  const compare = (x, y) => x < y ? -1 : x > y ? 1 : 0
  for (let index = 1; index <= 3; index += 1) {
    const result = compare(BigInt(a[index]), BigInt(b[index]))
    if (result) return result
  }
  const channels = ['alpha', 'beta', 'rc', undefined]
  const channelOrder = compare(channels.indexOf(a[4]), channels.indexOf(b[4]))
  if (channelOrder) return channelOrder
  return a[4] ? compare(BigInt(a[5]), BigInt(b[5])) : 0
}

export function nextPatchVersion(current) {
  if (isPrerelease(current)) {
    throw new Error('Prerelease versions require an explicit V, for example V=v1.2.3-beta.2 or V=v1.2.3')
  }
  const [major, minor, patch] = current.split('.').map(BigInt)
  return `${major}.${minor}.${patch + 1n}`
}

export function nextPatchTag(tag) {
  return `v${nextPatchVersion(numericVersion(tag))}`
}

function resolveEnvArguments(rootOrPath, envFile) {
  if (envFile !== undefined) return { root: rootOrPath ?? repositoryRoot, envFile }
  if (rootOrPath === undefined) return { root: repositoryRoot, envFile: '.env' }
  if (isAbsolute(rootOrPath)) return { root: repositoryRoot, envFile: rootOrPath }
  if (rootOrPath === '.env' || rootOrPath.startsWith('.env') || rootOrPath.endsWith('.env')) {
    return { root: repositoryRoot, envFile: rootOrPath }
  }
  return { root: rootOrPath, envFile: '.env' }
}

export function readEnvVersion(rootOrPath, envFile) {
  const resolved = resolveEnvArguments(rootOrPath, envFile)
  let source
  try {
    source = readFileSync(absolutePath(resolved.root, resolved.envFile), 'utf8')
  } catch (error) {
    throw new Error(`Missing ${resolved.envFile}; run: cp .env.example .env (PowerShell: Copy-Item .env.example .env)`, {
      cause: error,
    })
  }
  const normalized = source.replace(/\r\n/g, '\n').replace(/\n$/, '')
  const lines = normalized.split('\n').filter((line) => /^\s*version\s*=/.test(line))
  const match = lines.length === 1 ? lines[0].match(envVersionPattern) : null
  if (!match) {
    throw new Error(
      `${resolved.envFile} must contain exactly one version=X.Y.Z line (Expected MAJOR.MINOR.PATCH with optional -alpha.N, -beta.N or -rc.N (N >= 1), for example 0.2.6-beta.1.)`,
    )
  }
  return `v${match[1]}`
}

export function readVersions(root = repositoryRoot) {
  const packageJson = readJson(root, 'package.json')
  const packageLock = readJson(root, 'package-lock.json')
  const tauriConfig = readJson(root, 'src-tauri/tauri.conf.json')
  if (typeof packageJson?.version !== 'string') throw new Error('package.json: root version must be a string')
  if (typeof packageLock?.version !== 'string') throw new Error('package-lock.json: root version must be a string')
  if (typeof packageLock?.packages?.['']?.version !== 'string') {
    throw new Error('package-lock.json: packages root version must be a string')
  }
  if (typeof tauriConfig?.version !== 'string') {
    throw new Error('src-tauri/tauri.conf.json: root version must be a string')
  }
  const cargoTomlPath = 'src-tauri/Cargo.toml'
  const cargoLockPath = 'src-tauri/Cargo.lock'
  const cargoToml = readFileSync(absolutePath(root, cargoTomlPath), 'utf8')
  const cargoLock = readFileSync(absolutePath(root, cargoLockPath), 'utf8')
  const cargoManifestVersion = findTomlSectionVersion(cargoToml, '[package]', cargoTomlPath)
  const cargoPackageVersion = findCargoLockPackageVersion(cargoLock, 'axonkey', cargoLockPath)

  return {
    '.env.example': numericVersion(readEnvVersion(root, '.env.example')),
    'package.json': packageJson?.version,
    'package-lock.json': packageLock?.version,
    'package-lock.json root package': packageLock?.packages?.['']?.version,
    'src-tauri/Cargo.toml': quotedVersion(cargoManifestVersion.lines[cargoManifestVersion.index]),
    'src-tauri/Cargo.lock': quotedVersion(cargoPackageVersion.lines[cargoPackageVersion.index]),
    'src-tauri/tauri.conf.json': tauriConfig?.version,
  }
}

export function checkVersions(expectedTag, root = repositoryRoot, envFile = '.env') {
  const envTag = readEnvVersion(root, envFile)
  const targetTag = expectedTag ? validateTagVersion(expectedTag) : envTag
  const targetVersion = numericVersion(targetTag)
  const versions = readVersions(root)
  const mismatches = Object.entries(versions)
    .filter(([, version]) => version !== targetVersion)
    .map(([path, version]) => `${path}=${version ?? 'missing'}`)
  if (envTag !== targetTag) mismatches.unshift(`${envFile}=${envTag}`)
  if (mismatches.length > 0) {
    throw new Error(`Repository version ${targetTag} mismatch: ${mismatches.join(', ')}`)
  }
  return targetTag
}

export function assertVersionsMatch(envFile = '.env') {
  const envTag = readEnvVersion(repositoryRoot, envFile)
  const targetVersion = numericVersion(envTag)
  const versions = readVersions(repositoryRoot)
  const mismatches = Object.entries(versions)
    .filter(([, version]) => version !== targetVersion)
    .map(([path, version]) => `  ${path}: ${version ?? 'missing'}`)
  if (mismatches.length > 0) throw new Error(`Version files are out of sync:\n${mismatches.join('\n')}`)
  return targetVersion
}

function updateArguments(rootOrEnvFile) {
  if (rootOrEnvFile === undefined) return { root: repositoryRoot, envFile: '.env' }
  if (isAbsolute(rootOrEnvFile)) return { root: rootOrEnvFile, envFile: '.env' }
  if (rootOrEnvFile === '.env' || rootOrEnvFile.startsWith('.env') || rootOrEnvFile.endsWith('.env')) {
    return { root: repositoryRoot, envFile: rootOrEnvFile }
  }
  return { root: rootOrEnvFile, envFile: '.env' }
}

export function updateVersions(requestedVersion, rootOrEnvFile) {
  const { root, envFile } = updateArguments(rootOrEnvFile)
  const tag = requestedVersion.startsWith('v') ? validateTagVersion(requestedVersion) : `v${requestedVersion}`
  const version = numericVersion(tag)

  readEnvVersion(root, envFile)
  readVersions(root)

  const packageJson = readJson(root, 'package.json')
  packageJson.version = version

  const packageLock = readJson(root, 'package-lock.json')
  if (!packageLock?.packages?.['']) throw new Error('package-lock.json: packages root entry is required')
  packageLock.version = version
  packageLock.packages[''].version = version

  const tauriConfig = readJson(root, 'src-tauri/tauri.conf.json')
  tauriConfig.version = version

  const cargoTomlPath = 'src-tauri/Cargo.toml'
  const cargoLockPath = 'src-tauri/Cargo.lock'
  const cargoToml = readFileSync(absolutePath(root, cargoTomlPath), 'utf8')
  const cargoLock = readFileSync(absolutePath(root, cargoLockPath), 'utf8')
  const contents = new Map([
    [envFile, readFileSync(absolutePath(root, envFile), 'utf8').replace(/^version=[^\r\n]*/m, `version=${version}`)],
    ['.env.example', readFileSync(absolutePath(root, '.env.example'), 'utf8').replace(/^version=[^\r\n]*/m, `version=${version}`)],
    ['package.json', jsonContent(packageJson)],
    ['package-lock.json', jsonContent(packageLock)],
    [cargoTomlPath, updatedTomlSection(cargoToml, '[package]', version, cargoTomlPath)],
    [cargoLockPath, updatedCargoLockPackage(cargoLock, 'axonkey', version, cargoLockPath)],
    ['src-tauri/tauri.conf.json', jsonContent(tauriConfig)],
  ])

  for (const [path, content] of contents) writeFileSync(absolutePath(root, path), content, 'utf8')
}
