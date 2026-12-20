import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import Renderer from 'react-test-renderer'
import { createFileRequire } from './helpers/resolve-compiled-require.mjs'

const require = createRequire(import.meta.url)
const text = node =>
  typeof node === 'string' ? node : (Array.isArray(node) ? node : (node?.children ?? [])).map(text).join('')

function compile(path, imports = {}) {
  const resolveFileRequire = createFileRequire(path, require, target => compile(target, imports))
  const source = ts.transpileModule(
    readFileSync(path, 'utf8').replaceAll('import.meta.url', JSON.stringify(`file://${process.cwd()}/${path}`)),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    },
  ).outputText
  const module = { exports: {} }
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    URL,
    require: name => (name in imports ? imports[name] : resolveFileRequire(name)),
  })
  return module.exports
}

const { AppSidebar, nextThemePreference } = compile('src/app/AppSidebar.tsx')
const { ContextBar } = compile('src/app/ContextBar.tsx')

const baseSidebarProps = {
  collapsed: false,
  onToggleCollapsed() {},
  activeSection: 'home',
  activeDeviceId: null,
  devices: [
    { id: 'inst-1', name: '小米遥控器', tone: 'ready', statusLabel: '已连接' },
    { id: 'system-mouse', name: '系统鼠标', isMouse: true, tone: 'muted', statusLabel: '系统输入源' },
  ],
  enabled: true,
  onToggleEnabled() {},
  theme: 'light',
  onCycleTheme() {},
  hasUpdate: false,
  onBrandClick() {},
  onOpenHome() {},
  onSelectDevice() {},
  onAddDevice() {},
  onOpenAgentConfig() {},
  onOpenCloud() {},
  onOpenSettings() {},
  onOpenAbout() {},
}

test('nextThemePreference cycles light -> dark -> system -> light', () => {
  assert.equal(nextThemePreference('light'), 'dark')
  assert.equal(nextThemePreference('dark'), 'system')
  assert.equal(nextThemePreference('system'), 'light')
})

test('AppSidebar routes devices, add device, AI config, settings, theme, and global power toggle', () => {
  const events = []
  const renderer = Renderer.create(
    React.createElement(AppSidebar, {
      ...baseSidebarProps,
      onToggleCollapsed: () => events.push('collapse'),
      onOpenHome: () => events.push('home'),
      onSelectDevice: id => events.push(`device:${id}`),
      onAddDevice: () => events.push('add-device'),
      onOpenAgentConfig: () => events.push('ai'),
      onOpenCloud: () => events.push('cloud'),
      onOpenSettings: () => events.push('settings'),
      onOpenAbout: () => events.push('about'),
      onCycleTheme: () => events.push('theme'),
      onToggleEnabled: () => events.push('power'),
    }),
  )

  try {
    renderer.root.findByProps({ 'aria-label': '折叠侧边栏' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '设备总览' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '小米遥控器 · 已连接' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '系统鼠标 · 系统输入源' }).props.onClick()
    const addDeviceButton = renderer.root.findByProps({ 'aria-label': '添加设备' })
    assert.equal(addDeviceButton.props['aria-haspopup'], 'dialog')
    addDeviceButton.props.onClick()
    renderer.root.findByProps({ 'aria-label': 'AI / CLI 配置' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '账号与同步' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '设置' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '关于' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '外观主题：浅色，点击切换为深色' }).props.onClick()
    renderer.root.findByProps({ 'aria-label': '软件功能总开关：映射运行中' }).props.onClick()

    assert.deepEqual(events, [
      'collapse',
      'home',
      'device:inst-1',
      'device:system-mouse',
      'add-device',
      'ai',
      'cloud',
      'settings',
      'about',
      'theme',
      'power',
    ])
  } finally {
    renderer.unmount()
  }
})

test('AppSidebar reflects active device, collapsed icon mode, update badge, and paused state', () => {
  const renderer = Renderer.create(
    React.createElement(AppSidebar, {
      ...baseSidebarProps,
      collapsed: true,
      activeSection: 'device',
      activeDeviceId: 'inst-1',
      enabled: false,
      hasUpdate: true,
      theme: 'dark',
    }),
  )

  try {
    assert.match(renderer.root.findByType('aside').props.className, /\bis-collapsed\b/)
    assert.equal(renderer.root.findByProps({ 'aria-label': '展开侧边栏' }).props['aria-expanded'], false)
    assert.equal(renderer.root.findByProps({ 'aria-label': '小米遥控器 · 已连接' }).props['aria-current'], 'page')
    assert.equal(renderer.root.findAllByProps({ className: 'ax-sidebar-update-dot' }).length, 1)
    assert.ok(renderer.root.findByProps({ 'aria-label': '关于，有新版本可用' }))
    assert.equal(renderer.root.findByProps({ 'aria-label': '软件功能总开关：已暂停' }).props['aria-pressed'], false)

    assert.equal(renderer.root.findByProps({ 'aria-label': '添加设备' }).props['aria-haspopup'], 'dialog')

    renderer.update(
      React.createElement(AppSidebar, {
        ...baseSidebarProps,
        activeSection: 'capture',
        activeDeviceId: null,
      }),
    )
    assert.equal(renderer.root.findByProps({ 'aria-label': '添加设备' }).props['aria-current'], undefined)
    assert.equal(renderer.root.findByProps({ 'aria-label': '设备总览' }).props['aria-current'], undefined)
  } finally {
    renderer.unmount()
  }
})

test('ContextBar renders title, badge, and trailing actions', () => {
  const renderer = Renderer.create(
    React.createElement(ContextBar, {
      title: '我的设备',
      titleId: 'devices-heading',
      badge: React.createElement('span', { className: 'badge' }, '3 台'),
      actions: React.createElement('button', { type: 'button' }, '添加'),
    }),
  )

  try {
    assert.equal(text(renderer.root.findByProps({ id: 'devices-heading' })), '我的设备')
    assert.equal(text(renderer.root.findByProps({ className: 'badge' })), '3 台')
    assert.equal(text(renderer.root.findByType('button')), '添加')
  } finally {
    renderer.unmount()
  }
})
