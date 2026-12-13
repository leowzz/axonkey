import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import Renderer, { act } from 'react-test-renderer'
import * as reiconReact from 'reicon-react'
import { createFileRequire } from './helpers/resolve-compiled-require.mjs'

const require = createRequire(import.meta.url)

const text = node =>
  typeof node === 'string' ? node : (Array.isArray(node) ? node : (node?.children ?? [])).map(text).join('')

function transpileTsFile(path) {
  const raw = readFileSync(path, 'utf8').replaceAll(
    'import.meta.url',
    JSON.stringify(`file://${process.cwd().replace(/\\/g, '/')}/${path}`),
  )
  return ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText
}

function createCaptureHarness({ invokeImpl, saveDialogImpl, native = true } = {}) {
  const invokeCalls = []
  const listeners = new Map()
  const downloads = []

  const invoke = async (cmd, args) => {
    invokeCalls.push({ cmd, args })
    if (invokeImpl) return invokeImpl(cmd, args)
    throw new Error(`Unhandled invoke: ${cmd}`)
  }

  const listen = async (eventName, cb) => {
    const set = listeners.get(eventName) ?? new Set()
    set.add(cb)
    listeners.set(eventName, set)
    return () => set.delete(cb)
  }

  const emitCaptureEvent = async payload => {
    const set = listeners.get('axonkey-device-capture') ?? new Set()
    await act(async () => {
      for (const cb of [...set]) {
        cb({ payload })
      }
    })
  }

  const saveDialog = async opts => {
    if (saveDialogImpl) return saveDialogImpl(opts)
    return 'C:/exports/demo-remote.svg'
  }

  class MockElement {
    isConnected = true
    href = ''
    download = ''
    focus() {}
    click() {
      downloads.push({ download: this.download, href: this.href })
    }
    remove() {}
  }

  const mockDocument = {
    activeElement: new MockElement(),
    body: {
      appendChild() {},
    },
    createElement: () => new MockElement(),
    getElementById: () => null,
  }

  const mockWindow = Object.assign(new EventTarget(), native ? { __TAURI_INTERNALS__: {} } : {})
  const clipboardWrites = []

  const baseGlobals = {
    URL: Object.assign(
      function (...args) {
        return new globalThis.URL(...args)
      },
      {
        createObjectURL: () => 'blob:mock-export',
        revokeObjectURL: () => {},
      },
    ),
    Blob: globalThis.Blob,
    crypto: globalThis.crypto,
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    document: mockDocument,
    window: mockWindow,
    HTMLElement: MockElement,
    fetch: async url => {
      const cleanPath = String(url).replace(/^\//, '')
      const content = readFileSync(`public/${cleanPath}`, 'utf8')
      return {
        ok: true,
        status: 200,
        text: async () => content,
      }
    },
    navigator: {
      userAgent: 'Windows NT 10.0; Win64; x64',
      clipboard: {
        writeText: async str => {
          clipboardWrites.push(str)
        },
      },
    },
  }

  function evalModule(path, extraImports = {}) {
    const resolveFileRequire = createFileRequire(path, require, target => evalModule(target, extraImports))
    const code = transpileTsFile(path)
    const module = { exports: {} }
    vm.runInNewContext(code, {
      module,
      exports: module.exports,
      ...baseGlobals,
      require: name => {
        if (name in extraImports) return extraImports[name]
        if (name === '@tauri-apps/api/core') return { invoke }
        if (name === '@tauri-apps/api/event') return { listen }
        if (name === '@tauri-apps/plugin-dialog') return { save: saveDialog }
        if (name === 'react-dom') return { createPortal: node => node }
        if (name === 'reicon-react') return reiconReact
        return resolveFileRequire(name)
      },
    })
    return module.exports
  }

  const integrationModel = require('../src/devices/integration/model.ts')
  const captureModel = evalModule('src/devices/capture/model.ts')
  const captureTemplates = evalModule('src/devices/capture/templates.ts', {
    '../integration/model.ts': integrationModel,
    '../integration/model': integrationModel,
  })
  const captureStage = evalModule('src/devices/capture/CaptureSvgStage.tsx', {
    './model': captureModel,
  })
  const captureDeviceList = evalModule('src/devices/capture/CaptureDeviceList.tsx', {
    './model': captureModel,
  })
  const captureSafetyBanner = evalModule('src/devices/capture/CaptureSafetyBanner.tsx', {
    './model': captureModel,
  })
  const captureSafetyDialog = evalModule('src/devices/capture/CaptureSafetyConfirmDialog.tsx', {
    './model': captureModel,
  })
  const captureTemplateBuilder = evalModule('src/devices/capture/CaptureTemplateBuilder.tsx', {
    './model': captureModel,
    './templates': captureTemplates,
  })
  const captureLearnPanel = evalModule('src/devices/capture/CaptureLearnPanel.tsx', {
    './model': captureModel,
    './templates': captureTemplates,
  })
  const captureVerifyPanel = evalModule('src/devices/capture/CaptureVerifyAndInstallPanel.tsx', {
    './model': captureModel,
  })
  const workbenchMod = evalModule('src/devices/capture/DeviceCaptureWorkbench.tsx', {
    '../../cloud/deviceModelCatalog': require('../src/cloud/deviceModelCatalog.ts'),
    '../generatedDescriptors': require('../src/devices/generatedDescriptors.ts'),
    './model': captureModel,
    './templates': captureTemplates,
    './CaptureSvgStage': captureStage,
    './CaptureDeviceList': captureDeviceList,
    './CaptureSafetyBanner': captureSafetyBanner,
    './CaptureSafetyConfirmDialog': captureSafetyDialog,
    './CaptureTemplateBuilder': captureTemplateBuilder,
    './CaptureLearnPanel': captureLearnPanel,
    './CaptureVerifyAndInstallPanel': captureVerifyPanel,
  })

  return {
    captureModel,
    captureTemplates,
    CaptureDeviceList: captureDeviceList.CaptureDeviceList,
    CaptureSafetyBanner: captureSafetyBanner.CaptureSafetyBanner,
    DeviceCaptureWorkbench: workbenchMod.DeviceCaptureWorkbench,
    evalModule,
    invokeCalls,
    emitCaptureEvent,
    downloads,
    clipboardWrites,
  }
}

const pendingDraftSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:ak="urn:axonkey:device:1" width="320" height="640" viewBox="0 0 320 640" data-ak-schema="axonkey.device/1" data-ak-device="demo-rc1" data-ak-status="draft">
  <metadata>
    <ak:device schema="axonkey.device/1" id="demo-rc1" vendor="Demo" model="RC1" display-name="Demo RC1" status="draft">
      <ak:inputs>
        <ak:input id="demo-rc1.mute" label="静音键" short="静音" icon="mute" kind="button" target="#key-mute" order="1" binding="pending"/>
        <ak:input id="demo-rc1.home" label="主页键" short="主页" icon="home" kind="button" target="#key-home" order="2" binding="pending"/>
        <ak:input id="demo-rc1.back" label="返回键" short="返回" icon="back" kind="button" target="#key-back" order="3" binding="pending"/>
      </ak:inputs>
    </ak:device>
  </metadata>
  <g id="front-view" data-ak-view="front">
    <g id="key-mute" data-ak-key="demo-rc1.mute"><circle cx="80" cy="100" r="24" fill="#222"/></g>
    <g id="key-home" data-ak-key="demo-rc1.home"><circle cx="160" cy="100" r="24" fill="#222"/></g>
    <g id="key-back" data-ak-key="demo-rc1.back"><circle cx="240" cy="100" r="24" fill="#222"/></g>
  </g>
  <g data-ak-regions="true" fill="transparent" pointer-events="none">
    <path data-ak-region="demo-rc1.mute" data-ak-anchor="80 100" d="M 56 100 A 24 24 0 1 0 104 100 A 24 24 0 1 0 56 100 Z"/>
    <path data-ak-region="demo-rc1.home" data-ak-anchor="160 100" d="M 136 100 A 24 24 0 1 0 184 100 A 24 24 0 1 0 136 100 Z"/>
    <path data-ak-region="demo-rc1.back" data-ak-anchor="240 100" d="M 216 100 A 24 24 0 1 0 264 100 A 24 24 0 1 0 216 100 Z"/>
  </g>
</svg>`

test('SVG sanitizer rejects unsafe scripts/handlers/external refs and parses real tcl-rc802a draft', () => {
  const { captureModel } = createCaptureHarness({ native: false })
  const { sanitizeAndExtractSvgStage, parseCaptureDraftSvgLocal, seedSamplesFromDraft } = captureModel

  assert.throws(
    () => sanitizeAndExtractSvgStage('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>'),
    /不允许的标签/,
  )
  assert.throws(
    () => sanitizeAndExtractSvgStage('<svg viewBox="0 0 10 10"><rect width="5" height="5" onclick="evil()"/></svg>'),
    /事件处理属性/,
  )
  assert.throws(
    () => sanitizeAndExtractSvgStage('<svg viewBox="0 0 10 10"><use href="https://evil.example/a.svg#x"/></svg>'),
    /外部资源/,
  )
  assert.throws(
    () => sanitizeAndExtractSvgStage('<!DOCTYPE svg [<!ENTITY xxe "bad">]><svg viewBox="0 0 10 10"></svg>'),
    /DOCTYPE/,
  )

  const tclSvg = readFileSync('docs/device-drafts/tcl-rc802a.svg', 'utf8')
  const stage = sanitizeAndExtractSvgStage(tclSvg)
  assert.equal(stage.viewBox.width, 440)
  assert.equal(stage.viewBox.height, 912)
  assert.equal(stage.hotzones.length, 22)

  const parsed = parseCaptureDraftSvgLocal(tclSvg)
  assert.equal(parsed.deviceId, 'tcl-rc802a')
  assert.equal(parsed.displayName, 'TCL RC802A')
  assert.equal(parsed.inputs.length, 22)

  const seeded = seedSamplesFromDraft(parsed)
  assert.equal(seeded.size, 22)
  assert.equal(seeded.get('tcl-rc802a.mute')?.pressHex, '01 00 00 EF 00 00 00 00 00')
})

test('safety guardrails enforce blocked devices, permanent safety banner, safe-pre-attach UAC dialog, caution 15s keep-alive, and exit cleanup', async () => {
  let candidatesState = [
    {
      targetId: 'ble-remote',
      displayName: 'Demo BLE Remote',
      transport: 'bluetooth-le',
      instanceId: 'BTHLEDEVICE\\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&0416_PID&0301\\8&1111',
      vid: 0x0416,
      pid: 0x0301,
      usagePage: 0x0c,
      usage: 0x01,
      boundToQuarbor: false,
      recoveryActive: false,
      registeredKind: null,
      safetyTier: 'safe',
      safetyReason: null,
      gattInfo: { manufacturer: 'Demo', modelNumber: 'BT_RC1', softwareRevision: '1.0', bluetoothAddress: null },
    },
    {
      targetId: 'usb-keypad',
      displayName: 'Secondary Macro Keypad',
      transport: 'usb-hid',
      instanceId: 'HID\\VID_1234&PID_5678\\7&2222',
      vid: 0x1234,
      pid: 0x5678,
      usagePage: 0x01,
      usage: 0x06,
      boundToQuarbor: false,
      recoveryActive: false,
      registeredKind: null,
      safetyTier: 'caution',
      safetyReason: '检测到副键盘，挂载后将独占拦截该键盘输入',
      gattInfo: null,
    },
    {
      targetId: 'primary-mouse',
      displayName: 'System Primary Mouse',
      transport: 'usb-hid',
      instanceId: 'HID\\VID_046D&PID_C547\\7&3333',
      vid: 0x046d,
      pid: 0xc547,
      usagePage: 0x01,
      usage: 0x02,
      boundToQuarbor: false,
      recoveryActive: false,
      registeredKind: null,
      safetyTier: 'blocked',
      safetyReason: '系统鼠标输入源，禁止挂载拦截驱动以防锁死点击',
      gattInfo: null,
    },
    {
      targetId: 'orphan-pad',
      displayName: 'Orphan Unregistered Pad',
      transport: 'usb-hid',
      instanceId: 'HID\\VID_9999&PID_0001\\7&4444',
      vid: 0x9999,
      pid: 0x0001,
      usagePage: 0x0c,
      usage: 0x01,
      boundToQuarbor: true,
      recoveryActive: false,
      registeredKind: null,
      safetyTier: 'safe',
      safetyReason: null,
      gattInfo: null,
    },
  ]

  const h = createCaptureHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'capture_list_candidates') return candidatesState
      if (cmd === 'capture_list_bound_drivers') return candidatesState.filter(c => c.boundToQuarbor)
      if (cmd === 'capture_parse_draft_svg') return h.captureModel.parseCaptureDraftSvgLocal(args.svgContent)
      if (cmd === 'capture_detach_driver') {
        candidatesState = candidatesState.map(item =>
          item.instanceId === args.instanceId ? { ...item, boundToQuarbor: false } : item,
        )
        return {
          ok: true,
          instanceId: args.instanceId,
          boundToQuarbor: false,
          rebootRequired: false,
          cancelledByUser: false,
          installationState: 'uninstalled',
          message: null,
        }
      }
      if (cmd === 'capture_attach_driver') {
        candidatesState = candidatesState.map(item =>
          item.instanceId === args.instanceId ? { ...item, boundToQuarbor: true } : item,
        )
        return {
          ok: true,
          instanceId: args.instanceId,
          boundToQuarbor: true,
          rebootRequired: false,
          cancelledByUser: false,
          installationState: 'installed',
          message: null,
        }
      }
      if (cmd === 'capture_start_session') {
        return {
          active: true,
          targetId: args.targetId,
          instanceId: args.instanceId,
          transportMode: 'quarbor-pipe',
          driverVersion: '0.9.2.0',
          supportsKeysend: true,
          supportsResetInput: true,
          frameCount: 0,
          streamingReportIds: [],
        }
      }
      if (
        cmd === 'capture_set_workbench_active' ||
        cmd === 'capture_stop_session' ||
        cmd === 'capture_set_live_preview_svg' ||
        cmd === 'capture_arm_key'
      ) {
        return true
      }
      throw new Error(`Unexpected command: ${cmd}`)
    },
  })

  let backCount = 0
  const modal = { showModal() {}, close() {} }
  let view
  await act(async () => {
    view = Renderer.create(
      React.createElement(h.DeviceCaptureWorkbench, {
        native: true,
        platform: 'windows',
        onBack: () => {
          backCount += 1
        },
      }),
      { createNodeMock: node => (node.type === 'dialog' ? modal : null) },
    )
  })

  try {
    // Initial scan requests fast GATT by default
    assert.ok(h.invokeCalls.some(c => c.cmd === 'capture_list_candidates' && c.args.includeGatt === true))

    // 1. Permanent Quarbor safety banner is visible immediately on mount with 1-click restore
    const safetyBanner = view.root.findByProps({ 'data-testid': 'capture-safety-banner' })
    assert.match(text(safetyBanner), /Orphan Unregistered Pad/)
    await act(async () => {
      await safetyBanner.findByType('button').props.onClick()
    })
    assert.ok(
      h.invokeCalls.some(
        c => c.cmd === 'capture_detach_driver' && c.args.instanceId === 'HID\\VID_9999&PID_0001\\7&4444',
      ),
    )
    assert.equal(view.root.findAllByProps({ 'data-testid': 'capture-safety-banner' }).length, 0)

    // 2. Step 1 is immediately the device discovery & attach screen! Blocked primary mouse is disabled
    const blockedCard = view.root.findByProps({ 'data-target-id': 'primary-mouse' })
    assert.match(text(blockedCard), /禁止挂载拦截驱动以防锁死点击/)
    assert.ok(blockedCard.findAllByType('button').every(btn => btn.props.disabled === true))

    // 3. Safe BLE remote opens safe-pre-attach UAC explanation dialog before mounting
    const safeCard = view.root.findByProps({ 'data-target-id': 'ble-remote' })
    const safeAttachBtn = safeCard.findAllByType('button').find(btn => text(btn).includes('一键挂载并连接'))
    await act(async () => {
      safeAttachBtn.props.onClick()
    })
    const safeDialog = view.root.findByType('dialog')
    assert.match(text(safeDialog), /Quarbor/)
    const cancelSafeBtn = safeDialog.findAllByType('button').find(btn => text(btn).includes('取消'))
    await act(async () => {
      cancelSafeBtn.props.onClick()
    })
    assert.equal(view.root.findAllByType('dialog').length, 0)

    // 4. Caution secondary keyboard requires explicit pre-attach confirmation + 15s post-attach keep-alive
    const cautionCard = view.root.findByProps({ 'data-target-id': 'usb-keypad' })
    const attachCautionBtn = cautionCard.findAllByType('button').find(btn => text(btn).includes('一键挂载并连接'))
    await act(async () => {
      attachCautionBtn.props.onClick()
    })

    const dialog = view.root.findByType('dialog')
    assert.match(text(dialog), /确认挂载副键盘拦截驱动/)
    const proceedBtn = () => dialog.findAllByType('button').find(btn => text(btn).includes('继续挂载拦截驱动'))
    assert.equal(proceedBtn().props.disabled, true)

    const confirmCheckbox = dialog.findAllByProps({ type: 'checkbox' })[0]
    await act(async () => {
      confirmCheckbox.props.onChange({ target: { checked: true } })
    })
    assert.equal(proceedBtn().props.disabled, false)

    await act(async () => {
      await proceedBtn().props.onClick()
    })

    assert.ok(
      h.invokeCalls.some(
        c =>
          c.cmd === 'capture_attach_driver' &&
          c.args.instanceId === 'HID\\VID_1234&PID_5678\\7&2222' &&
          c.args.allowCaution === true,
      ),
    )
    assert.ok(h.invokeCalls.some(c => c.cmd === 'capture_start_session' && c.args.passthroughStandardKeys === true))

    // Confirming 15s keep-alive advances into Step 2 (外观与键位)
    const keepAliveDialog = view.root.findByType('dialog')
    assert.match(text(keepAliveDialog), /请确认主键盘与鼠标输入正常/)
    assert.match(text(keepAliveDialog), /15s/)
    const confirmKeepAliveBtn = keepAliveDialog
      .findAllByType('button')
      .find(btn => text(btn).includes('确认主输入正常'))
    await act(async () => {
      confirmKeepAliveBtn.props.onClick()
    })
    assert.equal(view.root.findAllByType('dialog').length, 0)
    assert.ok(view.root.findByProps({ 'aria-label': 'SVG 示意图舞台' }))

    // 5. Closing workbench when session installed Quarbor on an unregistered device prompts exit cleanup
    const backBtn = view.root.findByProps({ 'aria-label': '返回我的设备' })
    await act(async () => {
      backBtn.props.onClick()
    })
    assert.equal(backCount, 0)
    const exitDialog = view.root.findByType('dialog')
    assert.match(text(exitDialog), /退出并恢复原驱动（推荐）/)
    const restoreAndExitBtn = exitDialog
      .findAllByType('button')
      .find(btn => text(btn).includes('退出并恢复原驱动（推荐）'))
    await act(async () => {
      await restoreAndExitBtn.props.onClick()
    })
    assert.equal(backCount, 1)
    assert.ok(
      h.invokeCalls.some(
        c => c.cmd === 'capture_detach_driver' && c.args.instanceId === 'HID\\VID_1234&PID_5678\\7&2222',
      ),
    )
  } finally {
    await act(async () => view.unmount())
  }

  // 6. macOS platform hides CaptureSafetyBanner cleanly
  let macView
  await act(async () => {
    macView = Renderer.create(
      React.createElement(h.CaptureSafetyBanner, {
        platform: 'macos',
        boundCandidates: [{ ...candidatesState[0], boundToQuarbor: true }],
      }),
    )
  })
  assert.equal(macView.toJSON(), null)
  await act(async () => macView.unmount())
})

test('4-step integration studio: connect -> template/clone/import -> learn & drag-drop + collapsible drawer -> verify, install & handoff', async () => {
  const candidate = {
    targetId: 'ble-rc1',
    displayName: 'Demo RC1 Remote',
    transport: 'bluetooth-le',
    instanceId: 'BTHLEDEVICE\\{00001812}_DEV_VID&0416_PID&0301\\8&9999',
    vid: 0x0416,
    pid: 0x0301,
    usagePage: 0x0c,
    usage: 0x01,
    boundToQuarbor: true,
    recoveryActive: false,
    registeredKind: null,
    safetyTier: 'safe',
    safetyReason: null,
    gattInfo: { manufacturer: 'Demo', modelNumber: 'RC1-BLE', softwareRevision: '1.0', bluetoothAddress: null },
  }

  let livePreviewBackendEnabled = true
  const h = createCaptureHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'capture_list_candidates') return [candidate]
      if (cmd === 'capture_list_bound_drivers') return [candidate]
      if (cmd === 'capture_start_session') {
        return {
          active: true,
          targetId: args.targetId,
          instanceId: args.instanceId,
          transportMode: 'quarbor-pipe',
          driverVersion: '0.9.2.0',
          supportsKeysend: false,
          supportsResetInput: true,
          frameCount: 1,
          streamingReportIds: [],
        }
      }
      if (cmd === 'capture_parse_draft_svg') {
        return h.captureModel.parseCaptureDraftSvgLocal(args.svgContent)
      }
      if (cmd === 'capture_arm_key') return true
      if (cmd === 'capture_compile_svg') {
        return h.captureModel.compileCaptureSvgLocal(
          args.draftSvg,
          args.candidate,
          args.samples,
          args.targetStatus ?? undefined,
          args.metadataOverrides ?? null,
        )
      }
      if (cmd === 'capture_set_live_preview_svg') return livePreviewBackendEnabled
      if (cmd === 'capture_save_export') return 'D:/devices/demo-rc1.svg'
      if (cmd === 'install_local_custom_device') {
        return {
          kind: 'demoRc1',
          deviceId: 'demo-rc1',
          name: 'Demo RC1',
          model: 'RC1',
          vendor: 'Demo',
          svg: args.svgContent,
          filePath: 'C:/AppData/axonkey/custom-devices/demo-rc1.svg',
          discoveredDeviceId: 'discovered-ble-rc1',
        }
      }
      if (cmd === 'open_local_custom_devices_dir') return 'C:/AppData/axonkey/custom-devices'
      if (cmd === 'capture_stop_session' || cmd === 'capture_set_workbench_active') return true
      throw new Error(`Unexpected command: ${cmd}`)
    },
  })

  const catalogMod = require('../src/cloud/deviceModelCatalog.ts')
  const realModel = require('../src/devices/integration/model.ts')
  catalogMod.resetLocalCustomDevicesForTest()
  realModel.resetRuntimeSupportPackages()

  let receivedHandoff = null
  let view
  await act(async () => {
    view = Renderer.create(
      React.createElement(h.DeviceCaptureWorkbench, {
        native: true,
        platform: 'windows',
        onBack() {},
        onInstalledLocalDevice: (kind, handoff) => {
          receivedHandoff = { kind, handoff }
        },
      }),
    )
  })

  try {
    // Step 1: Connect bound candidate -> auto-advances to Step 2 (外观与键位)
    const connectBtn = view.root.findAllByType('button').find(btn => text(btn).includes('连接采集'))
    await act(async () => {
      await connectBtn.props.onClick()
    })
    assert.match(text(view.root.findByProps({ className: 'capture-header-status is-connected' })), /会话已连接/)
    assert.ok(view.root.findByProps({ 'aria-label': 'SVG 示意图舞台' }))

    // Step 2: Built-in parametric template is active by default; switch to keypad template then to Import/Clone tab
    const keypadTemplateBtn = view.root.findAllByType('button').find(btn => text(btn).includes('小键盘'))
    await act(async () => {
      keypadTemplateBtn.props.onClick()
    })
    assert.match(text(view.toJSON()), /已适配 0 \/ 9/)

    const importTab = view.root.findAllByProps({ role: 'tab' }).find(tab => text(tab).includes('导入 / 克隆'))
    await act(async () => {
      importTab.props.onClick()
    })

    // Copy AI photo skill prompt & safely clone built-in tcl-rc802a (generates custom.* ID, never collides)
    const copySkillBtn = view.root.findByProps({ 'aria-label': '复制生成 SVG 技能指令' })
    await act(async () => {
      await copySkillBtn.props.onClick()
    })
    assert.match(h.clipboardWrites[0], /axonkey-device-svg/)

    const presetBtn = view.root.findByProps({ 'data-preset-slug': 'tcl-rc802a' })
    await act(async () => {
      await presetBtn.props.onClick()
    })
    assert.match(text(view.toJSON()), /custom\./)
    assert.match(text(view.toJSON()), /已适配 0 \/ 22/)

    // Load local draft SVG demo-rc1.svg
    const fileInput = view.root.findByProps({ 'aria-label': '选择本地 SVG 图稿文件' })
    await act(async () => {
      await fileInput.props.onChange({
        target: {
          value: 'demo-rc1.svg',
          files: [{ name: 'demo-rc1.svg', text: async () => pendingDraftSvg }],
        },
      })
    })
    assert.match(text(view.toJSON()), /已适配 0 \/ 3/)

    // Advance to Step 3 (学习按键)
    const toStep3Btn = view.root.findAllByType('button').find(btn => text(btn).includes('下一步：开始学习按键'))
    await act(async () => {
      toStep3Btn.props.onClick()
    })

    // Right device tree drawer is COLLAPSED by default in Step 3 for clean focus, and toggles cleanly
    const grid = () =>
      view.root.find(
        node => typeof node.props?.className === 'string' && node.props.className.includes('capture-workbench-grid'),
      )
    assert.match(grid().props.className, /is-three-col/)
    assert.match(grid().props.className, /is-drawer-collapsed/)
    assert.ok(view.root.findByProps({ 'aria-label': 'HID 事件流面板' }))

    const expandDrawerBtn = view.root.findByProps({ 'aria-label': '展开设备树' })
    await act(async () => {
      expandDrawerBtn.props.onClick()
    })
    assert.doesNotMatch(grid().props.className, /is-drawer-collapsed/)
    assert.ok(view.root.findByProps({ 'aria-label': '设备树抽屉' }))

    const collapseDrawerBtn = view.root.findByProps({ 'aria-label': '收起设备树' })
    await act(async () => {
      collapseDrawerBtn.props.onClick()
    })
    assert.match(grid().props.className, /is-drawer-collapsed/)

    // Streaming noise report (0x6F) is auto-filtered
    await h.emitCaptureEvent({
      kind: 'rawFrame',
      sequence: 10,
      reportId: 0x6f,
      hex: '6F 12 34 56',
      isStreamingNoise: true,
    })
    assert.match(text(view.toJSON()), /已自动隔离高频流噪声报告 0x6F/)

    // Press + hold repeat + release HID frames merge into ONE combined draggable item
    await h.emitCaptureEvent({
      kind: 'rawFrame',
      sequence: 11,
      reportId: 0x01,
      hex: '01 00 00 EF 00 00',
      isStreamingNoise: false,
    })
    await h.emitCaptureEvent({
      kind: 'rawFrame',
      sequence: 12,
      reportId: 0x01,
      hex: '01 00 00 EF 00 00',
      isStreamingNoise: false,
    })
    assert.match(text(view.root.findByProps({ 'aria-label': 'HID 事件流列表' })), /按下中/)

    await h.emitCaptureEvent({
      kind: 'rawFrame',
      sequence: 13,
      reportId: 0x01,
      hex: '01 00 00 00 00 00',
      isStreamingNoise: false,
    })

    const hidCards = view.root.findByProps({ 'aria-label': 'HID 事件流列表' }).findAllByProps({ role: 'listitem' })
    assert.equal(hidCards.length, 1)
    assert.match(text(hidCards[0]), /Demo RC1 Remote/)
    assert.match(text(hidCards[0]), /按下01 00 00 EF 00 00/)
    assert.match(text(hidCards[0]), /抬起01 00 00 00 00 00/)

    // Export paired HID stream JSON
    const exportJsonBtn = view.root.findAllByType('button').find(btn => text(btn).includes('导出 JSON'))
    await act(async () => {
      exportJsonBtn.props.onClick()
    })
    assert.equal(h.downloads.length, 1)
    assert.match(h.downloads[0].download, /demo-rc1\.capture\.json$/)

    // Drag-and-drop combined HID event card onto SVG hotzone 'demo-rc1.mute'
    const hotzone = id => view.root.findByProps({ 'data-capture-key': id })
    const transferStore = new Map()
    const mockDataTransfer = {
      types: [h.captureModel.HID_EVENT_DRAG_MIME],
      effectAllowed: 'none',
      dropEffect: 'none',
      setData: (mime, val) => transferStore.set(mime, val),
      getData: mime => transferStore.get(mime) || '',
    }
    await act(async () => {
      hidCards[0].props.onDragStart({ dataTransfer: mockDataTransfer })
    })
    await act(async () => {
      hotzone('demo-rc1.mute').props.onDragOver({
        dataTransfer: mockDataTransfer,
        preventDefault() {},
        stopPropagation() {},
      })
    })
    assert.equal(hotzone('demo-rc1.mute').props['data-drop-target'], true)

    await act(async () => {
      hotzone('demo-rc1.mute').props.onDrop({
        dataTransfer: mockDataTransfer,
        preventDefault() {},
        stopPropagation() {},
      })
      hidCards[0].props.onDragEnd()
    })
    assert.equal(hotzone('demo-rc1.mute').props['data-state'], 'captured')
    assert.match(text(view.toJSON()), /已适配 1 \/ 3/)

    // After drag-drop binding mute, auto-advance automatically arms the next pending key (home)!
    assert.equal(hotzone('demo-rc1.home').props['data-state'], 'armed')

    await h.emitCaptureEvent({
      kind: 'keyCaptured',
      sample: {
        inputId: 'demo-rc1.home',
        reportId: 0x01,
        pressHex: '01 00 00 EF 00 00',
        releaseHex: '01 00 00 00 00 00',
        pressLength: 6,
        releaseLength: 6,
        holdCount: 1,
        durationMs: 80,
      },
    })
    assert.match(text(view.toJSON()), /按键冲突：【静音键】与【主页键】按下报文相同/)

    await act(async () => {
      hotzone('demo-rc1.home').props.onClick()
    })
    await h.emitCaptureEvent({
      kind: 'keyCaptured',
      sample: {
        inputId: 'demo-rc1.home',
        reportId: 0x01,
        pressHex: '01 00 00 83 00 00',
        releaseHex: '01 00 00 00 00 00',
        pressLength: 6,
        releaseLength: 6,
        holdCount: 2,
        durationMs: 90,
      },
    })
    assert.doesNotMatch(text(view.toJSON()), /按键冲突/)
    assert.equal(hotzone('demo-rc1.back').props['data-state'], 'armed')

    // Skip pure-IR key (back)
    const skipBtn = view.root.findAllByType('button').find(btn => text(btn).includes('跳过（纯红外/无信号）'))
    await act(async () => {
      skipBtn.props.onClick()
    })
    assert.match(text(view.toJSON()), /已适配 2 \/ 3/)

    // Step 4 (试按并启用): Verify live press/release transitions via rawFrame & liveHit
    livePreviewBackendEnabled = false
    const goStep4 = view.root.findAllByType('button').find(btn => text(btn).includes('下一步：试按并启用'))
    await act(async () => {
      goStep4.props.onClick()
    })

    assert.ok(h.invokeCalls.some(c => c.cmd === 'capture_compile_svg'))
    const testRow = id => view.root.findByProps({ 'data-test-key': id })
    assert.match(text(testRow('demo-rc1.mute')), /待按下.*待抬起/)

    await h.emitCaptureEvent({
      kind: 'rawFrame',
      sequence: 30,
      reportId: 0x01,
      hex: '01 00 00 EF 00 00',
      isStreamingNoise: false,
    })
    assert.equal(hotzone('demo-rc1.mute').props['data-live-phase'], 'pressed')
    await h.emitCaptureEvent({
      kind: 'rawFrame',
      sequence: 31,
      reportId: 0x01,
      hex: '01 00 00 00 00 00',
      isStreamingNoise: false,
    })
    assert.equal(hotzone('demo-rc1.mute').props['data-live-phase'], 'released')
    assert.match(text(testRow('demo-rc1.mute')), /按下 ✓.*抬起 ✓/)

    await h.emitCaptureEvent({
      kind: 'liveHit',
      inputId: 'demo-rc1.home',
      pressed: true,
      reportId: 0x01,
      hex: '01 00 00 83 00 00',
    })
    await h.emitCaptureEvent({
      kind: 'liveHit',
      inputId: 'demo-rc1.home',
      pressed: false,
      reportId: 0x01,
      hex: '01 00 00 00 00 00',
    })
    assert.match(text(view.toJSON()), /已验证 2 \/ 2/)

    // Secondary CTA: Export SVG + Markdown
    const saveBtn = view.root.findAllByType('button').find(btn => text(btn).includes('导出 SVG + 采集记录'))
    await act(async () => {
      await saveBtn.props.onClick()
    })
    const saveCall = h.invokeCalls.find(c => c.cmd === 'capture_save_export')
    assert.ok(saveCall)
    assert.equal(saveCall.args.defaultSvgFilename, 'demo-rc1.svg')
    assert.equal(saveCall.args.defaultMarkdownFilename, 'demo-rc1.md')
    assert.match(saveCall.args.svgContent, /press="01 00 00 EF 00 00"/)
    assert.ok(typeof saveCall.args.markdownContent === 'string' && saveCall.args.markdownContent.length > 0)
    assert.match(text(view.toJSON()), /D:\/devices\/demo-rc1\.svg/)

    // Primary CTA: 保存并立即使用 -> installs locally & passes full handoff
    const installBtn = view.root.findAllByType('button').find(btn => text(btn).includes('保存并立即使用'))
    await act(async () => {
      await installBtn.props.onClick()
    })
    assert.ok(h.invokeCalls.some(c => c.cmd === 'install_local_custom_device'))
    assert.equal(receivedHandoff?.kind, 'demoRc1')
    assert.equal(receivedHandoff?.handoff?.quarborTarget, candidate.instanceId)
    assert.equal(receivedHandoff?.handoff?.discoveredDeviceId, 'discovered-ble-rc1')
    assert.equal(realModel.packageFor('demoRc1').name, 'Demo RC1')
  } finally {
    await act(async () => view.unmount())
    catalogMod.resetLocalCustomDevicesForTest()
    realModel.resetRuntimeSupportPackages()
  }
})

test('browser preview simulator & dynamic learn-as-you-press mode work end-to-end without Tauri backend', async () => {
  const h = createCaptureHarness({ native: false })
  const catalogMod = require('../src/cloud/deviceModelCatalog.ts')
  const realModel = require('../src/devices/integration/model.ts')
  catalogMod.resetLocalCustomDevicesForTest()
  realModel.resetRuntimeSupportPackages()

  let handedOff = null
  const modal = { showModal() {}, close() {} }
  let view
  await act(async () => {
    view = Renderer.create(
      React.createElement(h.DeviceCaptureWorkbench, {
        native: false,
        platform: 'windows',
        onBack() {},
        onInstalledLocalDevice: (kind, handoff) => {
          handedOff = { kind, handoff }
        },
      }),
      { createNodeMock: node => (node.type === 'dialog' ? modal : null) },
    )
  })

  try {
    // Preview simulator shows realistic mock devices (BLE remote, USB keypad, caution kb, blocked mouse)
    assert.match(text(view.toJSON()), /客厅蓝牙电视遥控器/)
    assert.match(text(view.toJSON()), /USB 3×3 快捷小键盘/)
    assert.match(text(view.toJSON()), /无线主鼠标/)

    // "帮我找新设备" wizard + simulated USB plug-in via 刷新对比
    const locateBtn = view.root.findAllByType('button').find(btn => text(btn).includes('帮我找新设备'))
    await act(async () => {
      locateBtn.props.onClick()
    })
    const simPlugBtn = view.root.findAllByType('button').find(btn => text(btn).includes('刷新对比'))
    await act(async () => {
      simPlugBtn.props.onClick()
    })
    assert.match(text(view.toJSON()), /\+ 新增/)

    // Switch back to 全部 filter, then attach simulated BLE remote (with safe-pre-attach dialog) -> auto-advances to Step 2
    const allFilterBtn = view.root.findAllByType('button').find(btn => text(btn).startsWith('全部 ('))
    await act(async () => {
      allFilterBtn.props.onClick()
    })
    const safeCard = view.root.findByProps({ 'data-target-id': 'preview:ble-remote' })
    const attachBtn = safeCard.findAllByType('button').find(btn => text(btn).includes('一键挂载并连接'))
    await act(async () => {
      attachBtn.props.onClick()
    })
    const confirmSafeBtn = view.root
      .findByType('dialog')
      .findAllByType('button')
      .find(btn => text(btn).includes('继续并授权'))
    await act(async () => {
      await confirmSafeBtn.props.onClick()
    })
    assert.ok(view.root.findByProps({ 'data-testid': 'capture-safety-banner' }))

    // Switch to "边按边建键" mode and enter Step 3
    const dynamicTab = view.root.findAllByProps({ role: 'tab' }).find(tab => text(tab).includes('边按边建键'))
    await act(async () => {
      dynamicTab.props.onClick()
    })
    const enterDynamicBtn = view.root
      .findAllByType('button')
      .find(btn => text(btn).includes('进入空白画布，边按边建键'))
    await act(async () => {
      enterDynamicBtn.props.onClick()
    })

    // Simulate gyro noise -> ignored & surfaced
    const simNoiseBtn = view.root.findAllByType('button').find(btn => text(btn).includes('模拟陀螺仪噪声'))
    await act(async () => {
      simNoiseBtn.props.onClick()
    })
    assert.match(text(view.toJSON()), /已自动隔离高频流噪声报告 0x6F/)

    // Simulate 2 distinct key presses -> automatically creates 2 dynamic keys on canvas!
    const simKeyBtn = view.root.findAllByType('button').find(btn => text(btn).includes('模拟按下按键'))
    await act(async () => {
      simKeyBtn.props.onClick()
    })
    await act(async () => {
      simKeyBtn.props.onClick()
    })
    assert.match(text(view.toJSON()), /已适配 2 \/ 2/)

    // Inline rename dynamic key
    const renameInput = view.root.findByProps({ 'aria-label': '重命名当前按键' })
    await act(async () => {
      renameInput.props.onChange({ target: { value: '快捷语音' } })
    })
    assert.match(text(view.toJSON()), /快捷语音/)

    // Enter Step 4 and save locally in browser preview -> registers custom device & removes cleanly via catalog
    const toStep4Btn = view.root.findAllByType('button').find(btn => text(btn).includes('下一步：试按并启用'))
    await act(async () => {
      await toStep4Btn.props.onClick()
    })
    const installBtn = view.root.findAllByType('button').find(btn => text(btn).includes('保存并立即使用'))
    await act(async () => {
      await installBtn.props.onClick()
    })
    assert.ok(handedOff?.kind)
    assert.ok(catalogMod.getLocalCustomDeviceByKind(handedOff.kind))
    assert.equal(catalogMod.removeLocalCustomDevice(handedOff.kind), true)
    assert.equal(catalogMod.getLocalCustomDeviceByKind(handedOff.kind), null)
  } finally {
    await act(async () => view.unmount())
    catalogMod.resetLocalCustomDevicesForTest()
    realModel.resetRuntimeSupportPackages()
  }
})

test('editingLocalKind loads existing local custom SVG and jumps directly to Step 3', async () => {
  const h = createCaptureHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (
        cmd === 'capture_set_workbench_active' ||
        cmd === 'capture_stop_session' ||
        cmd === 'capture_set_live_preview_svg'
      ) {
        return true
      }
      if (cmd === 'capture_list_candidates' || cmd === 'capture_list_bound_drivers') return []
      if (cmd === 'read_local_custom_device_svg') {
        return {
          kind: args.kind,
          deviceId: 'demo-rc1',
          name: 'Demo RC1',
          model: 'RC1',
          vendor: 'Demo',
          svg: pendingDraftSvg,
          filePath: 'C:/AppData/axonkey/custom-devices/demo-rc1.svg',
        }
      }
      if (cmd === 'capture_parse_draft_svg') {
        return h.captureModel.parseCaptureDraftSvgLocal(args.svgContent)
      }
      return true
    },
  })

  let view
  await act(async () => {
    view = Renderer.create(
      React.createElement(h.DeviceCaptureWorkbench, {
        native: true,
        editingLocalKind: 'demoRc1',
        onBack() {},
      }),
    )
  })
  try {
    assert.ok(h.invokeCalls.some(c => c.cmd === 'read_local_custom_device_svg' && c.args.kind === 'demoRc1'))
    assert.match(text(view.toJSON()), /编辑设备 · Demo RC1/)
    assert.ok(view.root.findByProps({ 'aria-label': 'HID 事件流面板' }))
  } finally {
    await act(async () => view.unmount())
  }
})

test('DeviceHub header button and IntegrationDialog link open DeviceCaptureWorkbench', async () => {
  const h = createCaptureHarness({ native: false })
  const model = h.evalModule('src/devices/integration/model.ts')
  const controls = h.evalModule('src/devices/integration/IntegrationControls.tsx')
  const battery = h.evalModule('src/components/BatteryIndicator.tsx')
  const behaviorLibraryContext = h.evalModule('src/cloud/BehaviorLibraryContext.tsx')
  const useDeviceModelCatalog = h.evalModule('src/cloud/useDeviceModelCatalog.ts', {
    './deviceModelCatalog.ts': require('../src/cloud/deviceModelCatalog.ts'),
  })
  const modelMarkdown = h.evalModule('src/devices/integration/ModelMarkdown.tsx', {
    '../../openExternalUrl': require('../src/openExternalUrl.ts'),
  })
  const { DeviceHub } = h.evalModule('src/devices/integration/DeviceHub.tsx', {
    '../../appStorage': require('../src/appStorage.ts'),
    '../../cloud/BehaviorLibraryContext': behaviorLibraryContext,
    '../../cloud/useDeviceModelCatalog': useDeviceModelCatalog,
    './InstanceWorkspace': { InstanceWorkspace: () => null },
    './IntegrationControls': controls,
    './ModelMarkdown': modelMarkdown,
    '../../components/BatteryIndicator': battery,
    './model': model,
    '../capture/DeviceCaptureWorkbench': {
      DeviceCaptureWorkbench: h.DeviceCaptureWorkbench,
    },
  })

  const hubProps = {
    selectedInstanceId: null,
    onSelectInstance() {},
    controller: {
      snapshot: model.emptySnapshot(),
      error: '',
      busy: false,
      refresh: async () => model.emptySnapshot(),
      reorder: async () => {},
      put: async () => model.emptySnapshot(),
      refreshInformation: async () => {},
    },
    native: false,
    platform: 'windows',
    permissions: { accessibility: true, inputMonitoring: true },
    onBrandClick() {},
    onPermissions() {},
    onLegacy() {},
    onOpenAudioCalibration() {},
    onOpenAudioDriver() {},
    onOpenBluetoothSettings() {},
    onOpenDeviceManager() {},
    driverAction: null,
    onInstallDriver() {},
    onUnbindDevice: async () => {},
    onRemoveDevice: async () => {},
    mouseProfileName: '默认配置',
  }

  const modal = { showModal() {}, close() {} }
  let view
  await act(async () => {
    view = Renderer.create(React.createElement(DeviceHub, hubProps), {
      createNodeMock: node => (node.type === 'dialog' ? modal : null),
    })
  })

  try {
    const headerAdaptBtn = view.root.findAllByType('button').find(btn => text(btn).includes('适配新设备'))
    assert.ok(headerAdaptBtn)
    await act(async () => {
      headerAdaptBtn.props.onClick()
    })
    assert.ok(view.root.findByProps({ 'aria-label': '适配新设备工作台' }))
    assert.match(text(view.toJSON()), /浏览器预览模式/)

    const backBtn = view.root.findByProps({ 'aria-label': '返回我的设备' })
    await act(async () => {
      await backBtn.props.onClick()
    })
    assert.equal(view.root.findAllByProps({ 'aria-label': '适配新设备工作台' }).length, 0)

    const addDeviceBtn = view.root.findAllByType('button').find(btn => text(btn).includes('手动添加设备'))
    await act(async () => {
      addDeviceBtn.props.onClick()
    })
    assert.equal(text(view.root.findByProps({ id: 'managed-integration-title' })), '添加设备')
    const modalAdaptLink = view.root.findAllByType('button').find(btn => text(btn).includes('没有找到型号？适配新设备'))
    assert.ok(modalAdaptLink)
    await act(async () => {
      modalAdaptLink.props.onClick()
    })
    assert.ok(view.root.findByProps({ 'aria-label': '适配新设备工作台' }))
  } finally {
    await act(async () => view.unmount())
  }
})

test('automatic temporary snapshot diff, scrollable list/tree CSS contracts, and file-directory tree hierarchy', async () => {
  const cssText = readFileSync('src/styles/capture.css', 'utf8')
  for (const selector of [
    '\\.capture-tree',
    '\\.capture-candidate-list',
    '\\.capture-preset-svg-list',
    '\\.capture-hid-event-list',
    '\\.capture-key-list',
  ]) {
    const blockMatch = cssText.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))
    assert.ok(blockMatch, `${selector} CSS rule must exist`)
    assert.match(blockMatch[1], /flex:\s*1\s+1\s+0/)
    assert.match(blockMatch[1], /min-height:\s*0/)
    assert.match(blockMatch[1], /overflow-y:\s*auto/)
  }
  const testListMatch = cssText.match(/\.capture-test-key-list\s*\{([^}]*)\}/)
  assert.ok(testListMatch)
  assert.match(testListMatch[1], /overflow-y:\s*auto/)
  const gridBlockMatch = cssText.match(/\.capture-workbench-grid\s*\{([^}]*)\}/)
  assert.ok(gridBlockMatch)
  assert.match(gridBlockMatch[1], /grid-template-rows:\s*minmax\(0,\s*1fr\)/)

  const usbHubAncestors = [
    { id: 'USB\\ROOT_HUB30\\5&1', label: 'USB 根集线器(USB 3.0)' },
    { id: 'USB\\VID_05E3&PID_0608\\6&2', label: '通用 USB 集线器 (05E3:0608)' },
  ]
  const oldUsbCandidate = {
    targetId: 'usb-old-dongle',
    displayName: 'Old Test Dongle',
    transport: 'usb-hid',
    instanceId: 'HID\\VID_1111&PID_2222\\7&OLD',
    vid: 0x1111,
    pid: 0x2222,
    usagePage: 0xff00,
    usage: 0x01,
    boundToQuarbor: false,
    recoveryActive: false,
    registeredKind: null,
    safetyTier: 'safe',
    safetyReason: null,
    gattInfo: null,
    ancestors: [...usbHubAncestors, { id: 'USB\\VID_1111&PID_2222\\7&OLD', label: 'USB 输入设备 (1111:2222)' }],
  }
  const existingBleCandidate = {
    targetId: 'ble-remote-1',
    displayName: 'MI RC',
    transport: 'bluetooth-le',
    instanceId: 'BTHLEDEVICE\\{00001812-0000-1000-8000-00805F9B34FB}_DEV\\8&BLE1',
    vid: 0x2717,
    pid: 0x32b8,
    usagePage: 0xff00,
    usage: 0x01,
    boundToQuarbor: true,
    recoveryActive: false,
    registeredKind: 'rc003',
    safetyTier: 'safe',
    safetyReason: null,
    gattInfo: null,
    ancestors: [{ id: 'BTHLE\\DEV_C05D39C2B40E\\A&1', label: 'MI RC' }],
  }
  const newUsbCandidate = {
    targetId: 'usb-new-remote',
    displayName: 'New HID Remote',
    transport: 'usb-hid',
    instanceId: 'HID\\VID_1209&PID_0007&MI_01\\7&NEW',
    vid: 0x1209,
    pid: 0x0007,
    usagePage: 0x0c,
    usage: 0x01,
    boundToQuarbor: false,
    recoveryActive: false,
    registeredKind: null,
    safetyTier: 'safe',
    safetyReason: null,
    gattInfo: null,
    ancestors: [
      ...usbHubAncestors,
      { id: 'USB\\VID_1209&PID_0007\\6&3', label: 'USB Composite Device (1209:0007)' },
      { id: 'USB\\VID_1209&PID_0007&MI_01\\7&NEW', label: 'USB 输入设备 · MI_01' },
    ],
  }

  let liveList = [oldUsbCandidate, existingBleCandidate]
  const harness = createCaptureHarness({
    invokeImpl: async (cmd, args) => {
      if (cmd === 'capture_list_candidates') return liveList
      if (cmd === 'capture_list_bound_drivers') return liveList.filter(c => c.boundToQuarbor)
      if (cmd === 'capture_parse_draft_svg') return harness.captureModel.parseCaptureDraftSvgLocal(args.svgContent)
      return true
    },
  })

  const t0 = 1_700_000_000_000
  const savedSnap = harness.captureModel.setTempCaptureSnapshot(liveList, t0)
  assert.equal(harness.captureModel.getTempCaptureSnapshot(t0 + 60_000)?.entries.length, 2)
  assert.equal(
    harness.captureModel.getTempCaptureSnapshot(t0 + harness.captureModel.CAPTURE_TEMP_SNAPSHOT_TTL_MS + 1),
    null,
  )
  assert.equal(harness.captureModel.formatHidUsageRole(0x0c, 0x01), '多媒体 / 功能键')

  const modelDiff = harness.captureModel.diffCandidatesWithSnapshot([existingBleCandidate, newUsbCandidate], savedSnap)
  assert.deepEqual([...modelDiff.addedIds], ['usb-new-remote'])
  assert.deepEqual(
    modelDiff.removedEntries.map(e => e.targetId),
    ['usb-old-dongle'],
  )

  harness.captureModel.clearTempCaptureSnapshot()

  const view1 = Renderer.create(React.createElement(harness.DeviceCaptureWorkbench, { onBack: () => {} }))
  try {
    await act(async () => {})
    assert.equal(view1.root.findAllByProps({ 'data-diff': 'added' }).length, 0)

    // Unplug oldUsbCandidate, plug newUsbCandidate, click refresh inside Step 1
    liveList = [existingBleCandidate, newUsbCandidate]
    const refreshBtn = view1.root.findByProps({ 'aria-label': '刷新候选设备' })
    await act(async () => {
      refreshBtn.props.onClick()
    })

    // Default Step 1 view is flat card list; toggle to tree view to verify directory hierarchy
    assert.ok(view1.root.findByProps({ role: 'list', 'aria-label': '物理设备候选列表' }))
    const addedCard = view1.root.findByProps({ 'data-target-id': 'usb-new-remote', 'data-diff': 'added' })
    assert.match(text(addedCard), /\+ 新增/)

    const treeBtn = view1.root.findAllByType('button').find(btn => text(btn).trim() === '设备树')
    await act(async () => {
      treeBtn.props.onClick()
    })
    assert.ok(view1.root.findByProps({ role: 'tree', 'aria-label': '物理设备目录树' }))
    const usbFolderBtn = view1.root.findByProps({ 'data-folder-id': 'bus:usb-hid' })
    assert.match(text(usbFolderBtn), /\+1/)
    assert.match(text(usbFolderBtn), /-1/)
  } finally {
    await act(async () => view1.unmount())
  }
})

test('clearing single/all key definitions and preventing display interception during re-capture', async () => {
  const h = createCaptureHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'capture_set_workbench_active') return args.active
      if (cmd === 'capture_list_candidates' || cmd === 'capture_list_bound_drivers') return []
      if (cmd === 'capture_parse_draft_svg') return h.captureModel.parseCaptureDraftSvgLocal(args.svgContent)
      if (cmd === 'capture_arm_key' || cmd === 'capture_stop_session' || cmd === 'capture_set_live_preview_svg') {
        return true
      }
      if (cmd === 'capture_compile_svg') {
        return h.captureModel.compileCaptureSvgLocal(
          args.draftSvg,
          args.candidate,
          args.samples,
          args.targetStatus ?? undefined,
          args.metadataOverrides ?? null,
        )
      }
      return true
    },
  })

  const rc902nSvg = readFileSync('public/device-descriptors/tcl-rc902n.svg', 'utf8')
  const clearedOneSvg = h.captureModel.clearSvgKeyDefinitions(rc902nSvg, new Set(['tcl-rc902n.bookmark']))
  const parsedAfterOne = h.captureModel.parseCaptureDraftSvgLocal(clearedOneSvg)
  assert.equal(parsedAfterOne.inputs.find(i => i.id === 'tcl-rc902n.bookmark').binding, 'pending')
  assert.equal(h.captureModel.seedSamplesFromDraft(parsedAfterOne).size, 21)

  const rc003Svg = readFileSync('public/device-descriptors/rc003.svg', 'utf8')
  const clearedRc003All = h.captureModel.clearSvgKeyDefinitions(rc003Svg)
  assert.ok(h.captureModel.parseCaptureDraftSvgLocal(clearedRc003All).inputs.every(i => i.binding === 'pending'))
  assert.match(clearedRc003All, /id="voice-audio"/)

  let view
  await act(async () => {
    view = Renderer.create(React.createElement(h.DeviceCaptureWorkbench, { native: true, onBack() {} }))
  })
  try {
    assert.ok(h.invokeCalls.some(c => c.cmd === 'capture_set_workbench_active' && c.args.active === true))

    // Load rc902n SVG directly via Step 2 import tab
    const step2Tab = view.root.findAllByType('button').find(b => text(b).includes('2. 外观与键位'))
    await act(async () => step2Tab.props.onClick())
    const importTab = view.root.findAllByProps({ role: 'tab' }).find(t => text(t).includes('导入 / 克隆'))
    await act(async () => importTab.props.onClick())
    const fileInput = view.root.findByProps({ 'aria-label': '选择本地 SVG 图稿文件' })
    await act(async () => {
      await fileInput.props.onChange({
        target: { value: 'tcl-rc902n.svg', files: [{ name: 'tcl-rc902n.svg', text: async () => rc902nSvg }] },
      })
    })
    assert.match(text(view.toJSON()), /已适配 22 \/ 22/)

    // Jump to Step 3 -> clear single key (菜单) -> 21/22, then clear all -> 0/22
    const step3Tab = view.root.findAllByType('button').find(b => text(b).includes('3. 学习按键'))
    await act(async () => step3Tab.props.onClick())
    const keysTab = view.root.findAllByProps({ role: 'tab' }).find(tab => text(tab).includes('按键清单'))
    await act(async () => keysTab.props.onClick())

    const clearMenuBtn = view.root.findByProps({ 'aria-label': '清空 菜单 按键定义' })
    await act(async () => clearMenuBtn.props.onClick())
    assert.match(text(view.toJSON()), /已适配 21 \/ 22/)

    const clearAllBtn = view.root.findByProps({ 'aria-label': '清空全部按键定义' })
    await act(async () => clearAllBtn.props.onClick())
    assert.match(text(view.toJSON()), /已适配 0 \/ 22/)
  } finally {
    await act(async () => view.unmount())
  }
  assert.ok(h.invokeCalls.some(c => c.cmd === 'capture_set_workbench_active' && c.args.active === false))
})

test('accumulateProbeFrame and accumulatePairedHidEvent preserve references on ignored frames and enforce maxItems', () => {
  const { captureModel } = createCaptureHarness({ native: false })
  const { accumulateProbeFrame, accumulatePairedHidEvent, createHidPairTrackerState } = captureModel

  const neutralByReport = new Map()
  const seed = accumulateProbeFrame([], neutralByReport, {
    sequence: 1,
    reportId: 0x01,
    hex: '01 00 00 EF',
    isStreamingNoise: false,
  })
  assert.equal(seed.length, 1)

  const afterNoise = accumulateProbeFrame(seed, neutralByReport, {
    sequence: 2,
    reportId: 0x6f,
    hex: '6F AA BB',
    isStreamingNoise: true,
  })
  assert.equal(afterNoise, seed)

  const afterNeutral = accumulateProbeFrame(seed, neutralByReport, {
    sequence: 3,
    reportId: 0x01,
    hex: '01 00 00 00',
    isStreamingNoise: false,
  })
  assert.equal(afterNeutral, seed)

  const capped = accumulateProbeFrame(
    seed,
    neutralByReport,
    {
      sequence: 4,
      reportId: 0x01,
      hex: '01 00 00 F0',
      isStreamingNoise: false,
    },
    1,
  )
  assert.equal(capped, seed)

  const tracker = createHidPairTrackerState()
  const paired = accumulatePairedHidEvent([], tracker, {
    sequence: 1,
    reportId: 0x01,
    hex: '01 00 00 EF',
    isStreamingNoise: false,
  })
  const pairedAfterNoise = accumulatePairedHidEvent(paired, tracker, {
    sequence: 2,
    reportId: 0x6f,
    hex: '6F AA BB',
    isStreamingNoise: true,
  })
  assert.equal(pairedAfterNoise, paired)
})

test('applyDraftSvg drops out-of-order parse responses and handleInstallLocalAndUse resumes runtime & clears exit cleanup', async () => {
  let candidate = {
    targetId: 'ble-safe-1',
    displayName: 'Safe Remote',
    transport: 'bluetooth-le',
    instanceId: 'BTHLEDEVICE\\{00001812}_DEV_VID&0416_PID&0302\\8&SAFE1',
    vid: 0x0416,
    pid: 0x0302,
    usagePage: 0x0c,
    usage: 0x01,
    boundToQuarbor: false,
    recoveryActive: false,
    registeredKind: null,
    safetyTier: 'safe',
    safetyReason: null,
    gattInfo: null,
  }

  let deferFirstMetadataParse = false
  let resolveDeferredParse = null
  const callTimeline = []

  const h = createCaptureHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      callTimeline.push({ cmd, args })
      if (cmd === 'capture_list_candidates') return [candidate]
      if (cmd === 'capture_list_bound_drivers') return candidate.boundToQuarbor ? [candidate] : []
      if (cmd === 'capture_attach_driver') {
        candidate = { ...candidate, boundToQuarbor: true }
        return {
          ok: true,
          instanceId: args.instanceId,
          boundToQuarbor: true,
          rebootRequired: false,
          cancelledByUser: false,
          installationState: 'installed',
          message: null,
        }
      }
      if (cmd === 'capture_start_session') {
        return {
          active: true,
          targetId: args.targetId,
          instanceId: args.instanceId,
          transportMode: 'quarbor-pipe',
          driverVersion: '0.9.2.0',
          supportsKeysend: true,
          supportsResetInput: true,
          frameCount: 0,
          streamingReportIds: [],
        }
      }
      if (cmd === 'capture_parse_draft_svg') {
        const parsed = h.captureModel.parseCaptureDraftSvgLocal(args.svgContent)
        if (deferFirstMetadataParse && args.svgContent.includes('OldName')) {
          deferFirstMetadataParse = false
          return new Promise(resolve => {
            resolveDeferredParse = () => resolve(parsed)
          })
        }
        return parsed
      }
      if (cmd === 'capture_compile_svg') {
        return h.captureModel.compileCaptureSvgLocal(
          args.draftSvg,
          args.candidate,
          args.samples,
          args.targetStatus ?? undefined,
          args.metadataOverrides ?? null,
        )
      }
      if (cmd === 'install_local_custom_device') {
        return {
          kind: 'customRemoteTest',
          deviceId: 'custom.remote-test',
          name: 'NewName',
          model: 'Safe Remote',
          vendor: 'Custom',
          svg: args.svgContent,
          filePath: 'C:/AppData/axonkey/custom-devices/custom.remote-test.svg',
          discoveredDeviceId: 'disc-safe-1',
        }
      }
      return true
    },
  })

  const catalogMod = require('../src/cloud/deviceModelCatalog.ts')
  const realModel = require('../src/devices/integration/model.ts')
  catalogMod.resetLocalCustomDevicesForTest()
  realModel.resetRuntimeSupportPackages()

  let backCount = 0
  let workbenchInactiveBeforeHandoff = false
  const modal = { showModal() {}, close() {} }
  let view
  await act(async () => {
    view = Renderer.create(
      React.createElement(h.DeviceCaptureWorkbench, {
        native: true,
        platform: 'windows',
        onBack: () => {
          backCount += 1
        },
        onInstalledLocalDevice: () => {
          workbenchInactiveBeforeHandoff = callTimeline.some(
            c => c.cmd === 'capture_set_workbench_active' && c.args?.active === false,
          )
        },
      }),
      { createNodeMock: node => (node.type === 'dialog' ? modal : null) },
    )
  })

  try {
    // Attach safe remote in Step 1 so sessionInstalledInstances tracks it
    const attachBtn = view.root.findAllByType('button').find(b => text(b).includes('一键挂载并连接'))
    await act(async () => attachBtn.props.onClick())
    const confirmSafeBtn = view.root
      .findByType('dialog')
      .findAllByType('button')
      .find(b => text(b).includes('继续并授权'))
    await act(async () => {
      await confirmSafeBtn.props.onClick()
    })

    // Step 2: Type "OldName" (deferred slower parse) then immediately "NewName" (fast parse); resolving OldName late must NOT clobber NewName!
    deferFirstMetadataParse = true
    const nameInput = view.root.findAllByProps({ type: 'text' })[0]
    await act(async () => {
      nameInput.props.onChange({ target: { value: 'OldName' } })
    })
    await act(async () => {
      nameInput.props.onChange({ target: { value: 'NewName' } })
    })
    assert.ok(resolveDeferredParse)
    await act(async () => {
      resolveDeferredParse()
      await Promise.resolve()
    })
    assert.equal(
      view.root.findByProps({ role: 'group', 'aria-label': 'NewName 按键热区' }).props['aria-label'],
      'NewName 按键热区',
    )

    // Step 3 -> capture one key -> Step 4 -> 保存并立即使用
    const toStep3 = view.root.findAllByType('button').find(b => text(b).includes('下一步：开始学习按键'))
    await act(async () => toStep3.props.onClick())
    const firstKeyId = view.root.findAll(n => typeof n.props?.['data-capture-key'] === 'string')[0].props[
      'data-capture-key'
    ]
    await h.emitCaptureEvent({
      kind: 'keyCaptured',
      sample: {
        inputId: firstKeyId,
        reportId: 0x01,
        pressHex: '01 00 00 55 00 00',
        releaseHex: '01 00 00 00 00 00',
        pressLength: 6,
        releaseLength: 6,
        holdCount: 1,
        durationMs: 60,
      },
    })
    const toStep4 = view.root.findAllByType('button').find(b => text(b).includes('下一步：试按并启用'))
    await act(async () => toStep4.props.onClick())

    const installBtn = view.root.findAllByType('button').find(b => text(b).includes('保存并立即使用'))
    await act(async () => {
      await installBtn.props.onClick()
    })

    // 1) capture_set_workbench_active(false) was awaited BEFORE onInstalledLocalDevice handoff
    assert.equal(workbenchInactiveBeforeHandoff, true)

    // 2) Clicking Back afterwards does NOT pop unregistered-driver exit cleanup dialog!
    const backBtn = view.root.findByProps({ 'aria-label': '返回我的设备' })
    await act(async () => backBtn.props.onClick())
    assert.equal(view.root.findAllByType('dialog').length, 0)
    assert.equal(backCount, 1)
  } finally {
    await act(async () => view.unmount())
    catalogMod.resetLocalCustomDevicesForTest()
    realModel.resetRuntimeSupportPackages()
  }
})

test('Step 2 template/variant selection syncs aria-pressed & is-selected, and Step 4 0-key badge stays neutral until keys are captured', async () => {
  const h = createCaptureHarness({
    native: false,
    platform: 'windows',
  })

  let view
  await act(async () => {
    view = Renderer.create(
      React.createElement(h.DeviceCaptureWorkbench, {
        platform: 'windows',
        nativeOverride: false,
        onBack() {},
      }),
    )
  })

  try {
    // Jump to Step 2
    const step2Tab = view.root.findAllByType('button').find(b => text(b).includes('外观与键位'))
    await act(async () => step2Tab.props.onClick())

    const remoteKindBtn = view.root.findByProps({ 'data-template-kind': 'remote' })
    const keypadKindBtn = view.root.findByProps({ 'data-template-kind': 'keypad' })
    assert.equal(remoteKindBtn.props['aria-pressed'], true)
    assert.match(remoteKindBtn.props.className, /\bis-selected\b/)
    assert.equal(keypadKindBtn.props['aria-pressed'], false)

    const standard18Pill = view.root.findAllByType('button').find(b => text(b) === '标准 18 键')
    const compact12Pill = view.root.findAllByType('button').find(b => text(b) === '简约 12 键')
    assert.equal(standard18Pill.props['aria-pressed'], true)
    assert.match(standard18Pill.props.className, /\bis-selected\b/)
    assert.equal(compact12Pill.props['aria-pressed'], false)

    // Switch template kind & verify aria-pressed + is-selected follow
    await act(async () => keypadKindBtn.props.onClick())
    assert.equal(view.root.findByProps({ 'data-template-kind': 'keypad' }).props['aria-pressed'], true)
    assert.match(view.root.findByProps({ 'data-template-kind': 'keypad' }).props.className, /\bis-selected\b/)
    assert.equal(view.root.findByProps({ 'data-template-kind': 'remote' }).props['aria-pressed'], false)

    // Template artwork carries data-artwork-kind="template" for dark-mode stage adaptation
    const artworkImg = view.root.findByProps({ className: 'capture-svg-artwork' })
    assert.equal(artworkImg.props['data-artwork-kind'], 'template')

    // Jump directly to Step 4 with 0 captured keys: validation pill must show neutral 待采集 (not 校验通过)
    const step4Tab = view.root.findAllByType('button').find(b => text(b).includes('试按并启用'))
    await act(async () => step4Tab.props.onClick())
    const zeroKeyPill = view.root.find(
      n => typeof n.props?.className === 'string' && n.props.className.includes('capture-validation-pill'),
    )
    assert.equal(text(zeroKeyPill), '待采集')
    assert.match(zeroKeyPill.props.className, /\bis-pending\b/)
    assert.doesNotMatch(zeroKeyPill.props.className, /\bis-ok\b/)

    // Go to Step 3, arm & simulate one key press, then verify Step 4 flips to 校验通过 (is-ok) with hex payload
    const step3Tab = view.root.findAllByType('button').find(b => text(b).includes('学习按键'))
    await act(async () => step3Tab.props.onClick())
    const startSeqBtn = view.root.findAllByType('button').find(b => text(b).includes('开始逐步学习'))
    await act(async () => startSeqBtn.props.onClick())
    const simPressBtn = view.root.findAllByType('button').find(b => text(b).includes('模拟按下按键'))
    await act(async () => {
      simPressBtn.props.onClick()
      await new Promise(resolve => setTimeout(resolve, 160))
    })

    const nextStep4 = view.root.findAllByType('button').find(b => text(b).includes('下一步：试按并启用'))
    await act(async () => nextStep4.props.onClick())
    const activePill = view.root.find(
      n => typeof n.props?.className === 'string' && n.props.className.includes('capture-validation-pill'),
    )
    assert.equal(text(activePill), '校验通过')
    assert.match(activePill.props.className, /\bis-ok\b/)
    const rows = view.root.findAll(n => typeof n.props?.['data-test-key'] === 'string')
    assert.equal(rows.length, 1)
    assert.ok(rows[0].findByProps({ className: 'capture-test-key-hex' }))
    assert.equal(rows[0].findAllByProps({ className: 'capture-test-key-device' }).length, 0)
  } finally {
    await act(async () => view.unmount())
  }
})
