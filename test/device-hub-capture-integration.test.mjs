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

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function buildLocalCustomSvg({
  deviceId = 'custom.win.remote',
  vendor = 'Acme',
  model = 'WR-1',
  displayName = 'Acme 定制遥控器',
  vid = '0x1234',
  pid = '0x5678',
} = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg"
     xmlns:ak="urn:axonkey:device:1"
     width="240" height="520" viewBox="0 0 240 520"
     data-ak-schema="axonkey.device/1"
     data-ak-device="${deviceId}"
     data-ak-revision="1">
  <metadata>
    <ak:device schema="axonkey.device/1" id="${deviceId}" vendor="${vendor}" model="${model}" revision="1" display-name="${displayName}">
      <ak:identity>
        <ak:match transport="usb-hid" vid="${vid}" pid="${pid}" usage-page="0x0C" usage="0x01" windows-prefix="HID" />
      </ak:identity>
      <ak:reports>
        <ak:report id="consumer" direction="input" report-id="0x02" length="3" encoding="le-u16-single" usage-page="0x0C" payload-offset="1" endian="little" state-group="consumer" />
      </ak:reports>
      <ak:inputs>
        <ak:input id="${deviceId}.ok" label="确认键" short="OK" icon="center" order="0" kind="button" target="#ok-btn" report="consumer" page="0x0C" usage="0x0041" original="true" />
      </ak:inputs>
    </ak:device>
  </metadata>
  <g id="ok-btn"><circle cx="120" cy="180" r="36" fill="#e2e8f0" /></g>
  <path data-ak-region="${deviceId}.ok" data-ak-anchor="120 180" d="M84 180a36 36 0 1 0 72 0a36 36 0 1 0 -72 0" />
</svg>`
}

function createStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  }
}

function createIntegrationHarness({ invokeImpl, native = true, storage = createStorage() } = {}) {
  const invokeCalls = []
  const captureWorkbenchRenders = []
  const listeners = new Map()

  const invoke = async (cmd, args) => {
    invokeCalls.push({ cmd, args })
    if (invokeImpl) return invokeImpl(cmd, args)
    return undefined
  }

  const listen = async (eventName, cb) => {
    const set = listeners.get(eventName) ?? new Set()
    set.add(cb)
    listeners.set(eventName, set)
    return () => set.delete(cb)
  }

  const mockWindow = Object.assign(new EventTarget(), {
    localStorage: storage,
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    ...(native ? { __TAURI_INTERNALS__: {} } : {}),
  })

  function compile(path, imports = {}) {
    const resolveFileRequire = createFileRequire(path, require, target => compile(target, imports))
    const raw = readFileSync(path, 'utf8').replaceAll(
      'import.meta.url',
      JSON.stringify(`file://${process.cwd().replace(/\\/g, '/')}/${path}`),
    )
    const source = ts.transpileModule(raw, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText
    const module = { exports: {} }
    vm.runInNewContext(source, {
      module,
      exports: module.exports,
      URL,
      TextEncoder,
      TextDecoder,
      crypto: globalThis.crypto,
      setTimeout: (...args) => globalThis.setTimeout(...args),
      clearTimeout: (...args) => globalThis.clearTimeout(...args),
      setInterval: (...args) => globalThis.setInterval(...args),
      clearInterval: (...args) => globalThis.clearInterval(...args),
      document: {
        getElementById: () => null,
        activeElement: null,
        body: {},
        hidden: false,
        addEventListener() {},
        removeEventListener() {},
      },
      window: mockWindow,
      localStorage: storage,
      HTMLElement: class {},
      require: name => {
        if (name in imports) return imports[name]
        if (name === '@tauri-apps/api/core') return { invoke }
        if (name === '@tauri-apps/api/event') return { listen }
        if (name === 'react-dom') return { createPortal: node => node }
        if (name === 'reicon-react') return reiconReact
        return resolveFileRequire(name)
      },
    })
    return module.exports
  }

  const integrationModel = compile('src/devices/integration/model.ts')
  const captureModel = compile('src/devices/capture/model.ts')
  const captureSafetyBannerMod = compile('src/devices/capture/CaptureSafetyBanner.tsx', {
    './model': captureModel,
  })
  const descriptorSvgMod = compile('src/devices/shared/descriptorSvg.ts', {
    '../generatedDescriptors.ts': require('../src/devices/generatedDescriptors.ts'),
  })
  const deviceModelCatalogMod = compile('src/cloud/deviceModelCatalog.ts', {
    '../devices/bundledModelCatalog.json': JSON.parse(readFileSync('src/devices/bundledModelCatalog.json', 'utf8')),
    '../devices/integration/model.ts': integrationModel,
    '../devices/integration/model': integrationModel,
    '../devices/shared/descriptorSvg.ts': descriptorSvgMod,
    '../openExternalUrl.ts': require('../src/openExternalUrl.ts'),
    '../runtimeLogging.ts': { logWarn() {}, logError() {} },
    './relayClient.ts': require('../src/cloud/relayClient.ts'),
  })
  const useDeviceModelCatalogMod = compile('src/cloud/useDeviceModelCatalog.ts', {
    './deviceModelCatalog.ts': deviceModelCatalogMod,
    './deviceModelCatalog': deviceModelCatalogMod,
  })
  const behaviorLibraryContextMod = compile('src/cloud/BehaviorLibraryContext.tsx')
  const controlsMod = compile('src/devices/integration/IntegrationControls.tsx')
  const batteryMod = compile('src/components/BatteryIndicator.tsx')
  const modelMarkdownMod = compile('src/devices/integration/ModelMarkdown.tsx', {
    '../../openExternalUrl': require('../src/openExternalUrl.ts'),
  })
  const contextBarMod = compile('src/app/ContextBar.tsx')
  const useDeviceInstancesMod = compile('src/devices/integration/useDeviceInstances.ts', {
    './model': integrationModel,
  })

  function StubCaptureWorkbench(props) {
    captureWorkbenchRenders.push(props)
    return React.createElement('capture-workbench-stub', props)
  }

  const integrationDialogMod = compile('src/devices/integration/IntegrationDialog.tsx', {
    '../../cloud/BehaviorLibraryContext': behaviorLibraryContextMod,
    '../../cloud/deviceModelCatalog': deviceModelCatalogMod,
    '../../cloud/useDeviceModelCatalog': useDeviceModelCatalogMod,
    '../capture/model': captureModel,
    './IntegrationControls': controlsMod,
    './ModelMarkdown': modelMarkdownMod,
    './model': integrationModel,
  })

  const discoveryMod = compile('src/devices/integration/DeviceDiscoverySection.tsx', {
    '../../appStorage': require('../src/appStorage.ts'),
    '../../cloud/BehaviorLibraryContext': behaviorLibraryContextMod,
    '../../cloud/useDeviceModelCatalog': useDeviceModelCatalogMod,
    './IntegrationDialog': integrationDialogMod,
    './model': integrationModel,
    '../../components/BatteryIndicator': batteryMod,
  })

  const deviceHubMod = compile('src/devices/integration/DeviceHub.tsx', {
    '../../app/ContextBar': contextBarMod,
    '../../appStorage': require('../src/appStorage.ts'),
    '../../cloud/BehaviorLibraryContext': behaviorLibraryContextMod,
    '../../cloud/deviceModelCatalog': deviceModelCatalogMod,
    '../../cloud/useDeviceModelCatalog': useDeviceModelCatalogMod,
    '../capture/CaptureSafetyBanner': captureSafetyBannerMod,
    '../capture/DeviceCaptureWorkbench': { DeviceCaptureWorkbench: StubCaptureWorkbench },
    '../capture/model': captureModel,
    './DeviceDiscoverySection': discoveryMod,
    './InstanceWorkspace': { InstanceWorkspace: props => React.createElement('instance-workspace', props) },
    './IntegrationDialog': integrationDialogMod,
    './IntegrationControls': controlsMod,
    './ModelMarkdown': modelMarkdownMod,
    '../../components/BatteryIndicator': batteryMod,
    './model': integrationModel,
  })

  return {
    invokeCalls,
    captureWorkbenchRenders,
    integrationModel,
    captureModel,
    deviceModelCatalogMod,
    useDeviceModelCatalogMod,
    useDeviceInstances: useDeviceInstancesMod.useDeviceInstances,
    DeviceHub: deviceHubMod.DeviceHub,
    IntegrationDialog: integrationDialogMod.IntegrationDialog,
    CaptureSafetyBanner: captureSafetyBannerMod.CaptureSafetyBanner,
    storage,
  }
}

test('useDeviceInstances put/update and newInstance forward quarborTarget cleanly without breaking legacy payloads', async () => {
  const h = createIntegrationHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'device_snapshot') return h.integrationModel.emptySnapshot()
      if (cmd === 'put_device_instance') {
        const saved = { ...args.instance, id: args.instance.id || 'inst-new' }
        return {
          ...h.integrationModel.emptySnapshot(),
          store: { version: 1, revision: args.revision + 1, instances: [saved] },
        }
      }
      return undefined
    },
  })

  // newInstance includes quarborTarget only when provided & non-empty
  const plain = h.integrationModel.newInstance('rc003', 'dev-plain')
  assert.equal('quarborTarget' in plain, false)
  const withTarget = h.integrationModel.newInstance('customWinRemote', 'dev-1', {
    quarborTarget: '  HID\\VID_1234&PID_5678\\1  ',
  })
  assert.equal(withTarget.quarborTarget, 'HID\\VID_1234&PID_5678\\1')

  let controller
  function Host() {
    controller = h.useDeviceInstances(true)
    return null
  }
  let view
  await act(async () => {
    view = Renderer.create(React.createElement(Host))
    await flush()
  })

  try {
    // 1. Legacy put without quarborTarget omits quarborTarget key from invoke args
    await act(async () => {
      await controller.put(plain)
    })
    const firstPut = h.invokeCalls.filter(c => c.cmd === 'put_device_instance')[0]
    assert.equal('quarborTarget' in firstPut.args, false)

    // 2. Put with quarborTarget option forwards both top-level quarborTarget and instance.quarborTarget
    await act(async () => {
      await controller.put(
        { ...h.integrationModel.newInstance('customWinRemote', 'dev-usb'), name: '定制遥控器' },
        { quarborTarget: 'HID\\VID_1234&PID_5678\\NODE1' },
      )
    })
    const secondPut = h.invokeCalls.filter(c => c.cmd === 'put_device_instance')[1]
    assert.equal(secondPut.args.quarborTarget, 'HID\\VID_1234&PID_5678\\NODE1')
    assert.equal(secondPut.args.instance.quarborTarget, 'HID\\VID_1234&PID_5678\\NODE1')

    // 3. Update with quarborTarget option forwards updated quarborTarget
    await act(async () => {
      await controller.update('inst-new', item => ({ ...item, name: '定制遥控器 Pro' }), {
        quarborTarget: 'HID\\VID_1234&PID_5678\\NODE2',
      })
    })
    const thirdPut = h.invokeCalls.filter(c => c.cmd === 'put_device_instance')[2]
    assert.equal(thirdPut.args.quarborTarget, 'HID\\VID_1234&PID_5678\\NODE2')
    assert.equal(thirdPut.args.instance.quarborTarget, 'HID\\VID_1234&PID_5678\\NODE2')
    assert.equal(thirdPut.args.instance.name, '定制遥控器 Pro')
  } finally {
    act(() => view.unmount())
  }
})

test('DeviceHub mounts CaptureSafetyBanner in topSlot on Windows (including offline recovery nodes) and stays hidden on macOS/preview', async () => {
  // Verify AppController passes CaptureSafetyBanner into DeviceHub topSlot
  const appControllerSrc = readFileSync('src/app/AppController.tsx', 'utf8')
  assert.match(
    appControllerSrc,
    /import\s+\{\s*CaptureSafetyBanner\s*\}\s+from\s+['"]\.\.\/devices\/capture\/CaptureSafetyBanner['"]/,
  )
  assert.match(appControllerSrc, /topSlot=\{[\s\S]*?<CaptureSafetyBanner\b/)

  let boundList = [
    {
      targetId: 't-1',
      displayName: 'Acme 定制遥控器',
      transport: 'usb-hid',
      instanceId: 'HID\\VID_1234&PID_5678\\NODE1',
      vid: 0x1234,
      pid: 0x5678,
      usagePage: 12,
      usage: 1,
      boundToQuarbor: false,
      recoveryActive: true,
      registeredKind: 'customWinRemote',
      safetyTier: 'safe',
      safetyReason: '',
    },
  ]
  let refreshCount = 0
  const toasts = []

  const h = createIntegrationHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'capture_list_bound_drivers') return boundList
      if (cmd === 'capture_detach_driver') {
        assert.equal(args.instanceId, 'HID\\VID_1234&PID_5678\\NODE1')
        boundList = []
        return { ok: true, message: 'ok', cancelledByUser: false }
      }
      if (cmd === 'list_local_custom_devices') return []
      return undefined
    },
  })

  const snapshot = h.integrationModel.emptySnapshot()
  const baseProps = {
    mappingStyle: 'visual',
    selectedInstanceId: null,
    onSelectInstance() {},
    controller: {
      snapshot,
      error: '',
      busy: false,
      refresh: async () => {
        refreshCount += 1
        return snapshot
      },
      reorder: async () => {},
      put: async () => snapshot,
      refreshInformation: async () => {},
    },
    native: true,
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
    onToast: msg => toasts.push(msg),
  }

  // 1. Windows native: shows safety banner with offline recovery node and restore button
  let view
  await act(async () => {
    view = Renderer.create(React.createElement(h.DeviceHub, baseProps))
    await flush()
  })
  try {
    const banner = view.root.findByProps({ 'data-testid': 'capture-safety-banner' })
    assert.match(text(banner), /Acme 定制遥控器（待重连）/)
    const restoreBtn = banner.findByProps({ className: 'capture-btn-restore' })
    assert.match(text(restoreBtn), /一键恢复系统原生驱动/)

    await act(async () => {
      await restoreBtn.props.onClick()
      await flush()
    })
    assert.equal(view.root.findAllByProps({ 'data-testid': 'capture-safety-banner' }).length, 0)
    assert.equal(refreshCount, 1)
    assert.ok(toasts.some(msg => msg.includes('Acme 定制遥控器')))
  } finally {
    act(() => view.unmount())
  }

  // 2. macOS native & browser preview: banner stays hidden and never queries bound drivers
  const prevBoundCalls = h.invokeCalls.filter(c => c.cmd === 'capture_list_bound_drivers').length
  let macView
  await act(async () => {
    macView = Renderer.create(React.createElement(h.DeviceHub, { ...baseProps, platform: 'macos' }))
    await flush()
  })
  try {
    assert.equal(macView.root.findAllByProps({ 'data-testid': 'capture-safety-banner' }).length, 0)
    assert.equal(h.invokeCalls.filter(c => c.cmd === 'capture_list_bound_drivers').length, prevBoundCalls)
  } finally {
    act(() => macView.unmount())
  }

  let previewView
  await act(async () => {
    previewView = Renderer.create(React.createElement(h.DeviceHub, { ...baseProps, native: false }))
    await flush()
  })
  try {
    assert.equal(previewView.root.findAllByProps({ 'data-testid': 'capture-safety-banner' }).length, 0)
    assert.equal(h.invokeCalls.filter(c => c.cmd === 'capture_list_bound_drivers').length, prevBoundCalls)
  } finally {
    act(() => previewView.unmount())
  }
})

test('onInstalledLocalDevice auto-activates matched device with quarborTarget into InstanceWorkspace, reuses existing instance, and falls back to IntegrationDialog when unplugged', async () => {
  const customSvg = buildLocalCustomSvg()
  const localEntry = {
    kind: 'customWinRemote',
    deviceId: 'custom.win.remote',
    name: 'Acme 定制遥控器',
    model: 'WR-1',
    vendor: 'Acme',
    svg: customSvg,
    filePath: 'C:/Users/test/AppData/Roaming/com.axonkey.app/custom-devices/custom.win.remote.svg',
  }

  let currentSnapshot
  const putCalls = []
  const h = createIntegrationHarness({
    native: true,
    invokeImpl: async cmd => {
      if (cmd === 'capture_list_bound_drivers') return []
      if (cmd === 'list_local_custom_devices') return [localEntry]
      return undefined
    },
  })
  h.deviceModelCatalogMod.upsertLocalCustomDevice(localEntry)
  currentSnapshot = {
    ...h.integrationModel.emptySnapshot(),
    discovered: [
      {
        id: 'usb-hid-custom-1',
        kind: 'customWinRemote',
        name: 'Acme 定制遥控器',
        transport: 'USB HID',
        identityQuality: 'serial',
        vendorId: 0x1234,
        productId: 0x5678,
        connected: true,
        paired: true,
      },
    ],
  }

  const controller = {
    get snapshot() {
      return currentSnapshot
    },
    error: '',
    busy: false,
    refresh: async () => currentSnapshot,
    reorder: async () => {},
    refreshInformation: async () => {},
    put: async (instance, options) => {
      putCalls.push({ instance, options })
      const saved = {
        ...instance,
        id: instance.id || `inst-${putCalls.length}`,
        quarborTarget: options?.quarborTarget ?? instance.quarborTarget ?? null,
      }
      currentSnapshot = {
        ...currentSnapshot,
        store: {
          ...currentSnapshot.store,
          revision: currentSnapshot.store.revision + 1,
          instances: [...currentSnapshot.store.instances.filter(i => i.id !== saved.id), saved],
        },
        runtime: {
          ...currentSnapshot.runtime,
          [saved.id]: { state: 'exclusive', error: null, reports: 0, driverInstalled: true },
        },
      }
      return currentSnapshot
    },
  }

  let selectedId = null
  let setSelectedRef
  function Host() {
    const [selected, setSelected] = React.useState(null)
    selectedId = selected
    setSelectedRef = setSelected
    return React.createElement(h.DeviceHub, {
      mappingStyle: 'visual',
      selectedInstanceId: selected,
      onSelectInstance: setSelected,
      controller,
      native: true,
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
    })
  }

  let view
  await act(async () => {
    view = Renderer.create(React.createElement(Host), {
      createNodeMock: node => (node.type === 'dialog' ? { showModal() {}, close() {} } : null),
    })
    await flush()
  })

  try {
    // 1. Open capture studio and trigger onInstalledLocalDevice with discoveredDeviceId + quarborTarget
    const adaptBtn = view.root.findAllByType('button').find(b => text(b).includes('适配新设备'))
    await act(async () => {
      adaptBtn.props.onClick()
      await flush()
    })
    const wb = view.root.findByType('capture-workbench-stub')
    assert.equal(wb.props.platform, 'windows')
    assert.equal(wb.props.editingLocalKind, null)

    await act(async () => {
      wb.props.onInstalledLocalDevice('customWinRemote', {
        kind: 'customWinRemote',
        displayName: 'Acme 定制遥控器',
        quarborTarget: 'HID\\VID_1234&PID_5678\\NODE1',
        discoveredDeviceId: 'usb-hid-custom-1',
        filePath: localEntry.filePath,
      })
      await flush()
    })

    // Auto-created instance with binding + quarborTarget, closed workbench, opened InstanceWorkspace directly without IntegrationDialog
    assert.equal(putCalls.length, 1)
    assert.equal(putCalls[0].instance.kind, 'customWinRemote')
    assert.equal(putCalls[0].instance.name, 'Acme 定制遥控器')
    assert.equal(putCalls[0].instance.binding, 'usb-hid-custom-1')
    assert.equal(putCalls[0].instance.quarborTarget, 'HID\\VID_1234&PID_5678\\NODE1')
    assert.equal(putCalls[0].options?.quarborTarget, 'HID\\VID_1234&PID_5678\\NODE1')
    assert.equal(selectedId, 'inst-1')
    assert.equal(view.root.findAllByType('capture-workbench-stub').length, 0)
    assert.equal(view.root.findAllByProps({ className: 'managed-integration-modal' }).length, 0)
    const ws = view.root.findByType('instance-workspace')
    assert.equal(ws.props.instance.id, 'inst-1')

    // 2. Re-installing the same kind while already bound reuses existing instance and updates quarborTarget if changed
    await act(async () => {
      setSelectedRef(null)
      await flush()
    })
    const reAdaptBtn = view.root.findAllByType('button').find(b => text(b).includes('重新适配'))
    await act(async () => {
      reAdaptBtn.props.onClick()
      await flush()
    })
    const wbEdit = view.root.findByType('capture-workbench-stub')
    assert.equal(wbEdit.props.editingLocalKind, 'customWinRemote')
    await act(async () => {
      wbEdit.props.onInstalledLocalDevice('customWinRemote', {
        kind: 'customWinRemote',
        displayName: 'Acme 定制遥控器',
        quarborTarget: 'HID\\VID_1234&PID_5678\\NODE2',
        discoveredDeviceId: 'usb-hid-custom-1',
        filePath: localEntry.filePath,
      })
      await flush()
    })
    assert.equal(putCalls.length, 2)
    assert.equal(putCalls[1].instance.id, 'inst-1')
    assert.equal(putCalls[1].options?.quarborTarget, 'HID\\VID_1234&PID_5678\\NODE2')
    assert.equal(selectedId, 'inst-1')

    // 3. When device is unplugged (no matching discovered item), falls back gracefully to IntegrationDialog with kind pre-selected
    currentSnapshot = {
      ...currentSnapshot,
      discovered: [],
    }
    await act(async () => {
      setSelectedRef(null)
      await flush()
    })
    const adaptBtn2 = view.root.findAllByType('button').find(b => text(b).includes('适配新设备'))
    await act(async () => {
      adaptBtn2.props.onClick()
      await flush()
    })
    const wbOffline = view.root.findByType('capture-workbench-stub')
    assert.equal(wbOffline.props.editingLocalKind, null)
    await act(async () => {
      wbOffline.props.onInstalledLocalDevice('customWinRemote', {
        kind: 'customWinRemote',
        displayName: 'Acme 定制遥控器',
        quarborTarget: null,
        discoveredDeviceId: null,
        filePath: localEntry.filePath,
      })
      await flush()
    })
    assert.equal(putCalls.length, 2)
    assert.equal(selectedId, null)
    assert.equal(view.root.findAllByType('capture-workbench-stub').length, 0)
    const modal = view.root.findByProps({ className: 'managed-integration-modal' })
    assert.match(text(modal), /Acme 定制遥控器/)
  } finally {
    act(() => view.unmount())
    h.deviceModelCatalogMod.resetLocalCustomDevicesForTest()
    h.integrationModel.resetRuntimeSupportPackages()
  }
})

test('local custom models support re-editing and confirmed deletion in both IntegrationDialog and DeviceHub overview', async () => {
  const customSvg = buildLocalCustomSvg({
    deviceId: 'custom.pad.mini',
    vendor: 'DIY',
    model: 'MINI-4',
    displayName: 'DIY 迷你旋钮盘',
  })
  let localEntries = [
    {
      kind: 'customPadMini',
      deviceId: 'custom.pad.mini',
      name: 'DIY 迷你旋钮盘',
      model: 'MINI-4',
      vendor: 'DIY',
      svg: customSvg,
      filePath: 'C:/Users/test/AppData/Roaming/com.axonkey.app/custom-devices/custom.pad.mini.svg',
    },
  ]

  const deletedKinds = []
  let refreshCount = 0
  const toasts = []

  const h = createIntegrationHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'capture_list_bound_drivers') return []
      if (cmd === 'list_local_custom_devices') return localEntries
      if (cmd === 'delete_local_custom_device') {
        deletedKinds.push(args.kind)
        localEntries = localEntries.filter(item => item.kind !== args.kind)
        return true
      }
      return undefined
    },
  })
  h.deviceModelCatalogMod.applyLocalCustomDevices(localEntries)

  const snapshot = {
    ...h.integrationModel.emptySnapshot(),
    store: {
      version: 1,
      revision: 1,
      instances: [{ ...h.integrationModel.newInstance('customPadMini', null), id: 'inst-mini' }],
    },
  }
  const controller = {
    snapshot,
    error: '',
    busy: false,
    refresh: async () => {
      refreshCount += 1
      return snapshot
    },
    reorder: async () => {},
    put: async () => snapshot,
    refreshInformation: async () => {},
  }

  let view
  await act(async () => {
    view = Renderer.create(
      React.createElement(h.DeviceHub, {
        mappingStyle: 'visual',
        selectedInstanceId: null,
        onSelectInstance() {},
        controller,
        native: true,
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
        onToast: msg => toasts.push(msg),
      }),
      { createNodeMock: node => (node.type === 'dialog' ? { showModal() {}, close() {} } : null) },
    )
    await flush()
  })

  try {
    // 1. DeviceHub overview shows 本机自定义型号 section with 重新适配 & 删除型号
    const localSection = view.root.findByProps({ className: 'managed-local-models-section' })
    assert.match(text(localSection), /DIY 迷你旋钮盘/)

    // 2. Open IntegrationDialog (manual add): built-in model has no local actions; local model has 重新适配 & 删除型号
    const manualAddBtn = view.root.findAllByType('button').find(b => text(b).includes('手动添加设备'))
    await act(async () => {
      manualAddBtn.props.onClick()
      await flush()
    })
    const listPane = view.root.findByProps({ className: 'managed-catalog-list-pane' })
    const builtinBtn = listPane.findAllByType('button').find(b => b.props['data-kind'] === 'rc003')
    act(() => {
      builtinBtn.props.onClick()
    })
    const detailPane = view.root.findByProps({ className: 'managed-catalog-detail' })
    assert.equal(detailPane.findAllByProps({ className: 'managed-local-model-actions' }).length, 0)

    const localModelBtn = listPane.findAllByType('button').find(b => b.props['data-kind'] === 'customPadMini')
    act(() => {
      localModelBtn.props.onClick()
    })
    const detailActions = detailPane.findByProps({ className: 'managed-local-model-actions' })
    const editBtn = detailActions.findAllByType('button').find(b => text(b).includes('重新适配'))
    const deleteBtn = detailActions.findAllByType('button').find(b => text(b).includes('删除型号'))
    assert.ok(editBtn)
    assert.ok(deleteBtn)

    // 3. Clicking 重新适配 closes IntegrationDialog and opens DeviceCaptureWorkbench with editingLocalKind
    await act(async () => {
      editBtn.props.onClick()
      await flush()
    })
    assert.equal(view.root.findAllByProps({ className: 'managed-integration-modal' }).length, 0)
    const wb = view.root.findByType('capture-workbench-stub')
    assert.equal(wb.props.editingLocalKind, 'customPadMini')

    // Return back from workbench resets editingLocalKind
    await act(async () => {
      wb.props.onBack()
      await flush()
    })
    assert.equal(view.root.findAllByType('capture-workbench-stub').length, 0)

    // 4. Open IntegrationDialog again, click 删除型号 -> confirmation alertdialog -> cancel does NOT delete
    const manualAddBtn2 = view.root.findAllByType('button').find(b => text(b).includes('手动添加设备'))
    await act(async () => {
      manualAddBtn2.props.onClick()
      await flush()
    })
    const localModelBtn2 = view.root
      .findByProps({ className: 'managed-catalog-list-pane' })
      .findAllByType('button')
      .find(b => b.props['data-kind'] === 'customPadMini')
    act(() => {
      localModelBtn2.props.onClick()
    })
    const deleteBtn2 = view.root
      .findByProps({ className: 'managed-catalog-detail' })
      .findAllByType('button')
      .find(b => text(b).includes('删除型号'))
    act(() => {
      deleteBtn2.props.onClick()
    })

    const confirmDialog = view.root.findByProps({ role: 'alertdialog' })
    assert.match(text(confirmDialog), /确认删除自定义型号/)
    assert.match(text(confirmDialog), /DIY 迷你旋钮盘/)
    assert.match(text(confirmDialog), /当前有 1 台已接入设备正在使用此型号/)

    const cancelBtn = confirmDialog.findAllByType('button').find(b => text(b) === '取消')
    act(() => {
      cancelBtn.props.onClick()
    })
    assert.equal(deletedKinds.length, 0)
    assert.equal(view.root.findAllByProps({ role: 'alertdialog' }).length, 0)

    // 5. Confirm deletion -> calls delete_local_custom_device + removeLocalCustomDevice + refreshes catalog & snapshot
    act(() => {
      deleteBtn2.props.onClick()
    })
    const confirmBtn = view.root
      .findByProps({ role: 'alertdialog' })
      .findAllByType('button')
      .find(b => text(b).includes('确认删除'))
    await act(async () => {
      await confirmBtn.props.onClick()
      await flush()
    })

    assert.deepEqual(deletedKinds, ['customPadMini'])
    assert.equal(h.deviceModelCatalogMod.getLocalCustomDevices().length, 0)
    assert.equal(
      h.integrationModel.getSupportPackages().some(pkg => pkg.kind === 'customPadMini'),
      false,
    )
    assert.ok(refreshCount >= 1)
    assert.ok(toasts.some(msg => msg.includes('DIY 迷你旋钮盘')))
    assert.equal(view.root.findAllByProps({ className: 'managed-local-models-section' }).length, 0)
  } finally {
    act(() => view.unmount())
    h.deviceModelCatalogMod.resetLocalCustomDevicesForTest()
    h.integrationModel.resetRuntimeSupportPackages()
  }
})

test('DeviceHub overview local model delete confirmation and unbound instance reuse on capture handoff', async () => {
  const customSvg = buildLocalCustomSvg({
    deviceId: 'custom.desk.dial',
    vendor: 'Studio',
    model: 'DIAL-2',
    displayName: '桌面旋钮',
  })
  let localEntries = [
    {
      kind: 'customDeskDial',
      deviceId: 'custom.desk.dial',
      name: '桌面旋钮',
      model: 'DIAL-2',
      vendor: 'Studio',
      svg: customSvg,
      filePath: 'C:/Users/test/AppData/Roaming/com.axonkey.app/custom-devices/custom.desk.dial.svg',
    },
  ]
  const deletedKinds = []
  const putCalls = []
  const h = createIntegrationHarness({
    native: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'capture_list_bound_drivers') return []
      if (cmd === 'list_local_custom_devices') return localEntries
      if (cmd === 'delete_local_custom_device') {
        deletedKinds.push(args.kind)
        localEntries = localEntries.filter(item => item.kind !== args.kind)
        return true
      }
      return undefined
    },
  })
  h.deviceModelCatalogMod.applyLocalCustomDevices(localEntries)

  let currentSnapshot = {
    ...h.integrationModel.emptySnapshot(),
    store: {
      version: 1,
      revision: 1,
      instances: [{ ...h.integrationModel.newInstance('customDeskDial', null), id: 'inst-unbound', name: '我的旋钮' }],
    },
    discovered: [
      {
        id: 'usb-dial-1',
        kind: 'customDeskDial',
        name: '桌面旋钮',
        transport: 'USB HID',
        identityQuality: 'serial',
        vendorId: 0x1234,
        productId: 0x5678,
        connected: true,
        paired: true,
      },
    ],
  }
  const controller = {
    get snapshot() {
      return currentSnapshot
    },
    error: '',
    busy: false,
    refresh: async () => currentSnapshot,
    reorder: async () => {},
    refreshInformation: async () => {},
    put: async (instance, options) => {
      putCalls.push({ instance, options })
      const saved = {
        ...instance,
        quarborTarget: options?.quarborTarget ?? instance.quarborTarget ?? null,
      }
      currentSnapshot = {
        ...currentSnapshot,
        store: {
          ...currentSnapshot.store,
          revision: currentSnapshot.store.revision + 1,
          instances: currentSnapshot.store.instances.map(i => (i.id === saved.id ? saved : i)),
        },
      }
      return currentSnapshot
    },
  }

  let selectedId = null
  let setSelectedRef
  function Host() {
    const [selected, setSelected] = React.useState(null)
    selectedId = selected
    setSelectedRef = setSelected
    return React.createElement(h.DeviceHub, {
      mappingStyle: 'visual',
      selectedInstanceId: selected,
      onSelectInstance: setSelected,
      controller,
      native: true,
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
    })
  }

  let view
  await act(async () => {
    view = Renderer.create(React.createElement(Host))
    await flush()
  })

  try {
    // 1. Re-edit from DeviceHub overview -> handoff reuses existing unbound instance & preserves its custom name
    const localSection = view.root.findByProps({ className: 'managed-local-models-section' })
    const reAdaptBtn = localSection.findAllByType('button').find(b => text(b).includes('重新适配'))
    await act(async () => {
      reAdaptBtn.props.onClick()
      await flush()
    })
    const wb = view.root.findByType('capture-workbench-stub')
    assert.equal(wb.props.editingLocalKind, 'customDeskDial')
    await act(async () => {
      wb.props.onInstalledLocalDevice('customDeskDial', {
        kind: 'customDeskDial',
        displayName: '桌面旋钮',
        quarborTarget: 'HID\\VID_1234&PID_5678\\DIAL',
        discoveredDeviceId: 'usb-dial-1',
        filePath: localEntries[0].filePath,
      })
      await flush()
    })
    assert.equal(putCalls.length, 1)
    assert.equal(putCalls[0].instance.id, 'inst-unbound')
    assert.equal(putCalls[0].instance.name, '我的旋钮')
    assert.equal(putCalls[0].instance.binding, 'usb-dial-1')
    assert.equal(putCalls[0].options?.quarborTarget, 'HID\\VID_1234&PID_5678\\DIAL')
    assert.equal(selectedId, 'inst-unbound')

    // 2. Return to overview and delete model directly from overview confirmation dialog
    await act(async () => {
      setSelectedRef(null)
      await flush()
    })
    const deleteBtn = view.root
      .findByProps({ className: 'managed-local-models-section' })
      .findAllByType('button')
      .find(b => text(b).includes('删除型号'))
    act(() => {
      deleteBtn.props.onClick()
    })
    const confirmBtn = view.root
      .findByProps({ role: 'alertdialog' })
      .findAllByType('button')
      .find(b => text(b).includes('确认删除'))
    await act(async () => {
      await confirmBtn.props.onClick()
      await flush()
    })
    assert.deepEqual(deletedKinds, ['customDeskDial'])
    assert.equal(view.root.findAllByProps({ className: 'managed-local-models-section' }).length, 0)
  } finally {
    act(() => view.unmount())
    h.deviceModelCatalogMod.resetLocalCustomDevicesForTest()
    h.integrationModel.resetRuntimeSupportPackages()
  }
})
