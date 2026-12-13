import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

const scanTargets = ['README.md', 'src', 'src-tauri/src', 'docs', 'website']
const textExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.rs', '.md', '.html', '.css'])

const forbiddenPatterns = [
  { label: 'WeType / 微信输入法', regex: /微信输入法|wetype/i },
  { label: 'Doubao / 豆包输入法与语音', regex: /豆包(?:输入法|语音)?|doubao/i },
  { label: '防注入 / 反注入表述', regex: /防注入|反注入/ },
]

function collectFiles(entry) {
  const fullPath = join(root, entry)
  const stat = statSync(fullPath)
  if (stat.isFile()) return [fullPath]
  const out = []
  for (const item of readdirSync(fullPath, { withFileTypes: true })) {
    const child = join(fullPath, item.name)
    if (item.isDirectory()) {
      if (item.name === 'node_modules' || item.name === 'target' || item.name === 'dist') continue
      out.push(...collectFiles(relative(root, child)))
    } else if (item.isFile() && textExtensions.has(extname(item.name).toLowerCase())) {
      out.push(child)
    }
  }
  return out
}

test('product source, presets, and user docs stay neutral and avoid third-party IME or anti-injection copy', () => {
  const violations = []

  for (const target of scanTargets) {
    for (const filePath of collectFiles(target)) {
      const content = readFileSync(filePath, 'utf8')
      const lines = content.split(/\r?\n/)
      lines.forEach((line, index) => {
        for (const { label, regex } of forbiddenPatterns) {
          if (regex.test(line)) {
            const relPath = relative(root, filePath).replaceAll('\\', '/')
            violations.push(`${relPath}:${index + 1} [${label}] ${line.trim()}`)
          }
        }
      })
    }
  }

  assert.deepEqual(violations, [], `Found non-neutral third-party IME or anti-injection references:\n${violations.join('\n')}`)
})
