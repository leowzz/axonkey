import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const html = new URL('../docs/architecture-3d.html', import.meta.url)
const cache = new URL('../.build/axonkey-3d/', import.meta.url)
const three = new URL('node_modules/three/', cache)
const manifest = JSON.parse(await readFile(new URL('package.json', three), 'utf8'))
if (manifest.version !== '0.180.0') throw Error('Expected three@0.180.0 in .build/axonkey-3d')

const result = await build({
  stdin: {
    resolveDir: fileURLToPath(cache),
    contents: `
      export { WebGLRenderer, Scene, OrthographicCamera, Group, Color, Mesh, PlaneGeometry,
        MeshBasicMaterial, ShaderMaterial, LineSegments, BufferGeometry, BufferAttribute, Float32BufferAttribute,
        Points, CanvasTexture, SRGBColorSpace, Vector2, Vector3, AdditiveBlending,
        Raycaster, CatmullRomCurve3, TubeGeometry, ConeGeometry, SphereGeometry, TorusGeometry } from 'three'
      export { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
      export { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
      export { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
      export { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'
      export { OutputPass } from 'three/addons/postprocessing/OutputPass.js'`,
  },
  bundle: true,
  minify: true,
  supported: { 'template-literal': false },
  format: 'iife',
  globalName: 'THREE',
  legalComments: 'none',
  write: false,
})
const license = await readFile(new URL('LICENSE', three), 'utf8')
const runtime = `/*! three.js ${manifest.version}\n${license}*/\n${result.outputFiles[0].text}`
const source = await readFile(html, 'utf8')
const slot = /<script id="three-runtime">[\s\S]*?<\/script>/
if (!slot.test(source)) throw Error('Missing three-runtime script')
await writeFile(html, source.replace(slot, () => `<script id="three-runtime">${runtime}</script>`))
