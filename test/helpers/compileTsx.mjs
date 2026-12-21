import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const nodeRequire = createRequire(import.meta.url)

function resolveRelativeModule(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`, `${base}/index.tsx`]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function compileInternal(filePath, stubs, globals, cache) {
  const resolved = isAbsolute(filePath) ? filePath : resolve(repoRoot, filePath)
  if (cache.has(resolved)) return cache.get(resolved).exports

  const source = ts.transpileModule(readFileSync(resolved, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: resolved,
  }).outputText

  const module = { exports: {} }
  cache.set(resolved, module)

  const localRequire = id => {
    if (id in stubs) return stubs[id]
    if (id.endsWith('.css')) return {}
    if (id.startsWith('./') || id.startsWith('../')) {
      const target = resolveRelativeModule(resolved, id)
      if (!target) {
        throw new Error(`Cannot resolve relative import ${id} from ${resolved}`)
      }
      if (target.endsWith('.json')) {
        return JSON.parse(readFileSync(target, 'utf8'))
      }
      return compileInternal(target, stubs, globals, cache)
    }
    return nodeRequire(id)
  }

  vm.runInNewContext(
    source,
    {
      module,
      exports: module.exports,
      require: localRequire,
      console,
      crypto: globalThis.crypto,
      structuredClone: globalThis.structuredClone,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      document: { body: {}, activeElement: null, addEventListener() {}, removeEventListener() {} },
      HTMLElement: class {},
      ...globals,
    },
    { filename: resolved },
  )
  return module.exports
}

/**
 * Compiles a local `.ts`/`.tsx` file inside a Node VM context while automatically resolving
 * unstubbed relative `.ts`/`.tsx` imports against each file's own directory.
 */
export function compileTsx(filePath, stubs = {}, globals = {}) {
  return compileInternal(filePath, stubs, globals, new Map())
}
