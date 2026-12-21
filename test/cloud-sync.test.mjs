import assert from 'node:assert/strict'
import test from 'node:test'
import { RelayClient, RelayError } from '../src/cloud/relayClient.ts'
import { uploadCloud, readCloud, fingerprint, SyncConflict } from '../src/cloud/cloudSync.ts'
import { registerHooks } from 'node:module'
import { createDataBackup } from '../src/dataBackup.ts'
import { createBehavior, createDefaultBehaviorMap, createEmptyBehaviorMap } from '../src/behaviorModel.ts'
import { createDefaultDeviceProfiles } from '../src/deviceProfiles.ts'
import { sampleData } from './fixtures/data-backup.mjs'

const assets = registerHooks({
  load(url, context, next) {
    return url.endsWith('.svg')
      ? { format: 'module', source: 'export default "asset.svg"', shortCircuit: true }
      : next(url, context)
  },
})
const { createCloudSnapshot, prepareCloudRestore } = await import('../src/cloud/cloudData.ts')
assets.deregister()

const source = {
  source_platform: 'macos',
  source_installation_id: '00000000-0000-4000-8000-000000000001',
  source_computer_name: null,
}
const stored = new Map()
globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) }
const session = () => ({
  access_token: 'access',
  refresh_token: 'refresh',
  expires_at: Date.now() / 1000 + 900,
  user: { id: 'test-user', email: 'user@example.invalid', phone: null },
})

test('a logged-out client makes no startup requests and rejects cloud access locally', async () => {
  const calls = []
  const client = new RelayClient(
    async (...args) => {
      calls.push(args)
    },
    null,
    () => {},
  )
  assert.deepEqual(calls, [])
  await assert.rejects(client.request('GET', '/app-settings/axonkey'), /请先登录/)
  assert.deepEqual(calls, [])
})

test('login uses the app domain and persists credentials without touching configurations', async () => {
  const calls = [],
    saved = []
  const client = new RelayClient(
    async (method, path, body) => {
      calls.push({ method, path, body })
      return { status: 200, body: path.endsWith('/code') ? { retry_after: 60 } : session() }
    },
    null,
    value => saved.push(value),
  )
  await client.sendCode('sms', ' 13800000000 ', 'one-time-cap-token')
  await client.login('email', ' user@example.invalid ', '123456')
  assert.deepEqual(
    calls.map(call => call.path),
    ['/auth/v2/code', '/auth/v2/verify'],
  )
  assert.equal(calls[0].body.captcha_token, 'one-time-cap-token')
  assert.equal(calls[0].body.phone, '13800000000')
  assert.equal(calls[1].body.email, 'user@example.invalid')
  assert.equal(calls[1].body.app_id, 'axonkey')
  assert.equal(saved[0].user.id, 'test-user')
})

test('refresh persists its retry ID before sending and reuses it after a timeout and restart', async () => {
  let saved = { ...session(), expires_at: 0 }
  let firstRequest
  const client = new RelayClient(
    async (_method, path, body) => {
      assert.equal(path, '/auth/refresh')
      assert.equal(saved.requestId, body.request_id)
      firstRequest = body
      throw new Error('network timeout')
    },
    saved,
    value => {
      saved = structuredClone(value)
    },
  )
  await assert.rejects(client.request('GET', '/app-settings/axonkey'), /timeout/)
  const restarted = new RelayClient(
    async (_method, path, body) => {
      if (path === '/auth/refresh') {
        assert.deepEqual(body, firstRequest)
        return { status: 200, body: { ...session(), refresh_token: 'rotated' } }
      }
      return { status: 200, body: { ok: true } }
    },
    saved,
    value => {
      saved = structuredClone(value)
    },
  )
  assert.deepEqual(await restarted.request('GET', '/app-settings/axonkey'), { ok: true })
  assert.equal(saved.refresh_token, 'rotated')
  assert.equal(saved.requestId, undefined)
})

test('new authentication never falls back to an unprotected legacy endpoint', async () => {
  const calls = []
  const client = new RelayClient(
    async (_method, path) => {
      calls.push(path)
      return { status: 404, body: { code: 'not_found', detail: 'upgrade required' } }
    },
    null,
    () => {},
  )
  await assert.rejects(client.sendCode('email', 'user@example.invalid', 'one-time-cap-token'), RelayError)
  assert.deepEqual(calls, ['/auth/v2/code'])
})

test('captcha discovery uses an unauthenticated request without refreshing existing sessions', async () => {
  const calls = []
  const config = { enabled: true, api_endpoint: 'https://cap.example/site/', assets_url: 'https://cap.example/assets/' }
  const client = new RelayClient(
    async (...args) => {
      calls.push(args)
      return { status: 200, body: config }
    },
    { ...session(), expires_at: 0 },
    () => {},
  )
  assert.deepEqual(await client.captcha(), config)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['GET', '/auth/captcha', undefined, undefined, undefined])
})

test('concurrent requests share one refresh, and service outages keep credentials', async () => {
  let refreshes = 0
  const client = new RelayClient(
    async (_method, path) => {
      if (path === '/auth/refresh') {
        refreshes++
        await new Promise(resolve => setTimeout(resolve, 10))
        return { status: 200, body: session() }
      }
      return { status: 503, body: { code: 'service_unavailable', detail: '服务暂不可用' } }
    },
    { ...session(), expires_at: 0 },
    () => {},
  )
  const results = await Promise.allSettled([client.request('GET', '/one'), client.request('GET', '/two')])
  assert.equal(refreshes, 1)
  assert.ok(results.every(result => result.status === 'rejected'))
  assert.equal(client.session.refresh_token, 'refresh')
})

test('a failed retry-ID save prevents refresh from consuming credentials', async () => {
  let calls = 0
  const initial = { ...session(), expires_at: 0 }
  const client = new RelayClient(
    async () => {
      calls++
      return { status: 200, body: session() }
    },
    initial,
    async () => {
      throw new Error('disk full')
    },
  )
  await assert.rejects(client.request('GET', '/app-settings/axonkey'), /disk full/)
  assert.equal(calls, 0)
  assert.equal(client.session, initial)
})

test('malformed successful auth responses never become an active login', async () => {
  const client = new RelayClient(
    async () => ({ status: 200, body: { access_token: 'incomplete' } }),
    null,
    () => {},
  )
  await assert.rejects(client.login('email', 'user@example.invalid', '123456'), /响应无效/)
  assert.equal(client.session, null)
})

test('invalid sessions clear login, while business refusals keep the session', async () => {
  for (const status of [401, 403, 429]) {
    const client = new RelayClient(
      async () => ({ status, body: { code: 'rejected' } }),
      session(),
      () => {},
    )
    await assert.rejects(client.request('GET', '/one'), RelayError)
    assert.equal(client.session === null, status === 401)
  }
  const client = new RelayClient(
    async () => {
      throw new Error('offline')
    },
    session(),
    () => {},
  )
  await assert.rejects(client.logout(), /offline/)
  assert.equal(client.session, null)
})

function cloudServer({
  documents = [],
  settings = null,
  models = [{ id: 'model', code: 'rc003' }],
  failWrite = 0,
} = {}) {
  const writes = []
  const client = new RelayClient(
    async (method, path, body, _token, conditions) => {
      const etag = '"opaque-version"'
      if (method === 'GET') {
        if (path.startsWith('/v2/device-models')) return { status: 200, body: { items: models } }
        if (path.startsWith('/v2/device-configs?'))
          return { status: 200, body: { items: documents, total: documents.length } }
        if (path.startsWith('/v2/device-configs/'))
          return { status: 200, etag, body: documents.find(doc => path.endsWith('/' + doc.id)) }
        return settings ? { status: 200, etag, body: settings } : { status: 404, body: { code: 'not_found' } }
      }
      assert.equal(body.revision, undefined)
      if (method === 'PUT')
        assert.deepEqual(conditions, path.endsWith('/axonkey') && !settings ? { ifNoneMatch: '*' } : { ifMatch: etag })
      writes.push({ method, path, body, conditions })
      if (writes.length === failWrite) throw new Error('offline')
      const previous = path.endsWith('/axonkey') ? settings : documents.find(doc => path.endsWith('/' + doc.id))
      return { status: 200, etag, body: { ...body, id: 'remote', revision: (previous?.revision ?? 0) + 1 } }
    },
    session(),
    () => {},
  )
  return { client, writes }
}
const snapshot = () => ({
  source,
  documents: [{ key: 'local-instance', kind: 'rc003', config: { name: 'Local' } }],
  settings: { enabled: true },
})
const remote = () => ({
  ...source,
  id: 'remote',
  model_id: 'model',
  instance_key: 'local-instance',
  schema_version: 1,
  revision: 2,
  config: { name: 'Cloud' },
})

test('first upload creates documents and settings with conditional creation and remembers successes', async () => {
  const server = cloudServer()
  let memory = {}
  await uploadCloud(server.client, snapshot(), memory, value => {
    memory = value
  })
  assert.equal(server.writes.length, 2)
  assert.ok(server.writes.every(write => write.body.revision === undefined))
  assert.equal(memory['rc003/local-instance'].revision, 1)
  assert.equal(memory.settings.revision, 1)
})

test('first upload fills empty or compatible partial settings without an unnecessary conflict', async () => {
  for (const settings of [{}, { enabled: true }, { enabled: true, sidebarCollapsed: false }]) {
    const server = cloudServer({ settings: { schema_version: 1, revision: 3, settings } })
    const data = snapshot()
    data.settings = { enabled: true, mouseEnabled: true }
    await uploadCloud(server.client, { ...data, source }, {}, () => {})
    const written = server.writes.find(write => write.path === '/v2/app-settings/axonkey')
    assert.equal(written.body.revision, undefined)
    assert.deepEqual(written.body.settings, { ...settings, ...data.settings })
  }
})

test('a different first cloud value requests a choice, while a later revision change remains protected', async () => {
  const server = cloudServer({ settings: { schema_version: 1, revision: 3, settings: { enabled: false } } })
  for (const [memory, initial] of [
    [{}, true],
    [{ settings: { revision: 2 } }, false],
  ]) {
    await assert.rejects(
      uploadCloud(server.client, snapshot(), memory, () => {}),
      error => error instanceof SyncConflict && error.initial === initial,
    )
    assert.equal(server.writes.length, 0)
  }
})

test('unknown or changed cloud data conflicts before any writes, explicit overwrite uses fetched revisions', async () => {
  for (const memory of [{}, { 'rc003/local-instance': { revision: 1, content: '{}' } }]) {
    const server = cloudServer({ documents: [remote()] })
    await assert.rejects(
      uploadCloud(server.client, snapshot(), memory, () => {}),
      SyncConflict,
    )
    assert.equal(server.writes.length, 0)
    await uploadCloud(server.client, snapshot(), memory, () => {}, true)
    assert.equal(server.writes[0].body.revision, undefined)
    assert.equal(server.writes[0].conditions.ifMatch, '"opaque-version"')
  }
})

test('known revisions allow local edits; partial failure retains only successful revisions', async () => {
  const server = cloudServer({ documents: [remote()], failWrite: 2 })
  let memory = { 'rc003/local-instance': { revision: 2, content: '{}' } }
  await assert.rejects(
    uploadCloud(server.client, snapshot(), memory, value => {
      memory = value
    }),
    /offline/,
  )
  assert.equal(memory['rc003/local-instance'].revision, 3)
  assert.equal(memory.settings, undefined)
})

test('equal JSON ignores key order and does not write; remotely deleted known data conflicts', async () => {
  const data = snapshot()
  const server = cloudServer({
    documents: [{ ...remote(), config: data.documents[0].config }],
    settings: { schema_version: 1, revision: 4, settings: data.settings },
  })
  await uploadCloud(server.client, { ...data, source }, {}, () => {})
  assert.equal(server.writes.length, 0)
  assert.equal(fingerprint({ b: 1, a: 2 }), fingerprint({ a: 2, b: 1 }))
  await assert.rejects(
    uploadCloud(cloudServer().client, data, { settings: { revision: 4, content: '{}' } }, () => {}),
    SyncConflict,
  )
})

test('missing model and newer schemas stop upload without partial writes', async () => {
  const server = cloudServer({ models: [] })
  await assert.rejects(
    uploadCloud(server.client, snapshot(), {}, () => {}),
    /型号/,
  )
  assert.equal(server.writes.length, 0)
  await assert.rejects(readCloud(cloudServer({ documents: [{ ...remote(), schema_version: 3 }] }).client), /版本较新/)
})

function initialBackup(behaviors = createDefaultBehaviorMap()) {
  return createDataBackup({ ...sampleData(), ...createDefaultDeviceProfiles(behaviors), behaviors }, '1.8.5')
}

test('new users and empty profiles upload preferences without creating legacy device documents', async () => {
  for (const behaviors of [createDefaultBehaviorMap(), createEmptyBehaviorMap()]) {
    const data = createCloudSnapshot(initialBackup(behaviors), [])
    assert.deepEqual(data.documents, [])
    const server = cloudServer({ models: [] })
    await uploadCloud(server.client, { ...data, source }, {}, () => {})
    assert.deepEqual(
      server.writes.map(write => write.path),
      ['/v2/app-settings/axonkey'],
    )
    assert.equal(server.writes[0].body.settings.savedBehaviors.length, 1)
  }
})

test('only configured legacy devices upload, including disabled and inactive mappings', async () => {
  const backup = initialBackup()
  const mouse = backup.profiles.find(profile => profile.deviceId === 'mouse')
  backup.profiles.push({ ...structuredClone(mouse), id: 'mouse:custom', name: '自定义' })
  backup.profiles.at(-1).keys['top.up'].longPress = [
    createBehavior({ type: 'disabled', id: 'disable', enabled: false }),
  ]
  backup.settings.mouseEnabled = false
  const data = createCloudSnapshot(backup, [])
  assert.deepEqual(
    data.documents.map(doc => doc.key),
    ['system-mouse'],
  )
  assert.equal(data.documents[0].config.enabled, false)
  assert.equal(data.documents[0].config.profiles.length, 2)
  assert.equal(data.documents[0].config.activeProfileId, mouse.id)
  const server = cloudServer({ models: [{ id: 'mouse', code: 'mouse' }] })
  await uploadCloud(server.client, { ...data, source }, {}, () => {})
  assert.equal(server.writes[0].body.instance_key, 'system-mouse')
})

test('application mappings upload even when their profiles have no actions', () => {
  const backup = initialBackup(createEmptyBehaviorMap())
  const mouse = backup.profiles.find(profile => profile.deviceId === 'mouse')
  mouse.applicationIds = ['windows:c:\\apps\\editor.exe']
  backup.applicationProfileSwitching = { mouse: false }
  const legacy = createCloudSnapshot(backup, []).documents.find(item => item.kind === 'mouse')
  assert.equal(legacy.config.appProfileSwitching, false)
  assert.deepEqual(legacy.config.profiles.find(profile => profile.id === mouse.id).applicationIds, ['windows:c:\\apps\\editor.exe'])

  const instance = {
    id: 'remote-with-app',
    kind: 'rc003',
    name: '应用遥控器',
    binding: null,
    enabled: true,
    activeProfileId: 'default',
    profiles: [{ id: 'default', name: '默认配置', behaviors: {} }],
    appProfileSwitching: true,
    applicationProfiles: [{ application: { id: 'editor', name: 'Editor', path: 'C:\\Editor.exe' }, profileId: 'default' }],
  }
  const managed = createCloudSnapshot(initialBackup(createEmptyBehaviorMap()), [instance]).documents.find(item => item.key === instance.id)
  assert.deepEqual(managed.config.applicationProfiles, instance.applicationProfiles)
})

test('legacy mouse cloud documents retain application mappings and switch state', () => {
  const backup = createDataBackup(sampleData(), '1.8.20')
  const mouseProfiles = backup.profiles.filter(profile => profile.deviceId === 'mouse')
  mouseProfiles[0].applicationIds = ['windows:c:\\apps\\editor.exe']
  backup.applicationProfileSwitching = { mouse: false }
  const document = createCloudSnapshot(backup, []).documents.find(item => item.kind === 'mouse')
  assert.deepEqual(document.config.profiles.find(profile => profile.id === mouseProfiles[0].id).applicationIds, ['windows:c:\\apps\\editor.exe'])
  assert.equal(document.config.appProfileSwitching, false)
})

test('clearing a previously synced mapping updates its cloud document without creating empty devices', async () => {
  const behaviors = createEmptyBehaviorMap()
  behaviors.power.click = [createBehavior({ type: 'key', key: 'Enter', id: 'custom' })]
  const configured = createCloudSnapshot(initialBackup(behaviors), [])
  const document = { ...remote(), instance_key: 'legacy-rc003', config: configured.documents[0].config }
  const memory = { 'rc003/legacy-rc003': { revision: 2 } }
  const data = createCloudSnapshot(initialBackup(createEmptyBehaviorMap()), [], memory)
  assert.deepEqual(
    data.documents.map(doc => doc.key),
    ['legacy-rc003'],
  )
  assert.deepEqual(
    createCloudSnapshot(initialBackup(), [], memory).documents.map(doc => doc.key),
    ['legacy-rc003'],
  )
  const server = cloudServer({ documents: [document] })
  await uploadCloud(server.client, { ...data, source }, memory, () => {})
  assert.equal(server.writes[0].method, 'PUT')
  assert.equal(server.writes[0].path, '/v2/device-configs/remote')
  assert.ok(
    Object.values(server.writes[0].body.config.profiles[0].behaviors).every(triggers =>
      Object.values(triggers).every(actions => actions.length === 0),
    ),
  )
})

test('selective restore preserves bindings and active profiles, skips repeats and keeps edited copies', () => {
  stored.clear()
  const backup = createDataBackup(sampleData(), '1.7.15')
  const behaviors = {
    power: { click: [createBehavior({ type: 'key', key: 'Enter', id: 'action' })], doubleClick: [], longPress: [] },
  }
  const instance = {
    id: 'instance',
    kind: 'rc003',
    name: 'Living room',
    enabled: true,
    binding: 'physical-id',
    audioGainDb: 6,
    voiceDoubleHold: true,
    activeProfileId: 'default',
    appProfileSwitching: true,
    applicationProfiles: [{ application: { id: 'editor', name: 'Editor', path: 'C:\\Editor.exe' }, profileId: 'default' }],
    profiles: [{ id: 'default', name: 'Default', behaviors }],
  }
  const data = createCloudSnapshot(backup, [instance])
  assert.equal(data.documents[0].config.voiceDoubleHold, true)
  for (const key of ['binding', 'bindingQuality', 'quarborTarget'])
    assert.equal(data.documents[0].config[key], undefined)
  const document = {
    ...remote(),
    config: { ...data.documents[0].config, profiles: [{ ...instance.profiles[0], app_version: '1.7.15' }] },
    source_platform: 'windows',
  }
  const cloud = {
    models: [{ id: 'model', code: 'rc003' }],
    documents: [document],
    settings: { schema_version: 1, revision: 1, settings: { ...data.settings, enabled: false } },
  }
  const selection = {
    devices: [{ documentId: document.id, profileIds: ['default'], targetId: instance.id }],
    settings: false,
    savedBehaviors: false,
  }
  const restored = prepareCloudRestore(cloud, backup, [instance], selection)
  assert.equal(restored.instances[0].binding, 'physical-id')
  assert.equal(restored.instances[0].activeProfileId, 'default')
  assert.equal(restored.instances[0].applicationProfiles[0].profileId, 'default')
  assert.equal(restored.instances[0].profiles.length, 2)
  assert.equal(restored.backup.settings.enabled, backup.settings.enabled)
  assert.equal(restored.instances[0].profiles[1].app_version, '1.7.15')
  stored.set('axonkey.cloud-profile-metadata.v1', JSON.stringify(restored.metadata))
  assert.equal(prepareCloudRestore(cloud, backup, restored.instances, selection).instances[0].profiles.length, 2)
  restored.instances[0].profiles[1].behaviors.power.click[0].key = 'Space'
  assert.equal(prepareCloudRestore(cloud, backup, restored.instances, selection).instances[0].profiles.length, 3)
  const created = prepareCloudRestore(cloud, backup, [], {
    ...selection,
    devices: [{ ...selection.devices[0], targetId: 'new:local-copy' }],
  })
  assert.equal(created.instances[0].id, 'local-copy')
  assert.equal(created.instances[0].binding, null)
  assert.equal(created.instances[0].enabled, false)
  assert.equal(created.instances[0].profiles.length, 1)
  assert.equal(created.instances[0].applicationProfiles[0].profileId, created.instances[0].profiles[0].id)
  assert.notEqual(created.instances[0].applicationProfiles[0].profileId, 'default')
  assert.throws(() => prepareCloudRestore(cloud, backup, [{ ...instance, kind: 'cmiotA15' }], selection), /同型号/)
  cloud.documents[0].config.profiles[0].behaviors.unknownInput = { click: [], doubleClick: [], longPress: [] }
  assert.throws(
    () =>
      prepareCloudRestore(cloud, backup, [], {
        ...selection,
        devices: [{ ...selection.devices[0], targetId: 'new:copy' }],
      }),
    /不支持/,
  )
})

test('request diagnostics correlate server IDs and refresh retries without logging payloads or remote detail', async t => {
  const logs = []
  const previousWindow = globalThis.window
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (command, args) => {
        assert.equal(command, 'plugin:log|log')
        if (args.message.startsWith('[relay] ')) logs.push(JSON.parse(args.message.slice(8)))
      },
    },
  }
  t.after(() => {
    globalThis.window = previousWindow
  })
  let refreshCalls = 0
  let status = 409
  const client = new RelayClient(
    async (_method, path) => {
      if (path === '/auth/refresh') {
        refreshCalls++
        return refreshCalls === 1
          ? {
              status: 503,
              requestId: 'server-refresh-failed',
              body: { code: 'service_unavailable', detail: 'SECRET_REMOTE_DETAIL' },
            }
          : {
              status: 200,
              requestId: 'server-refresh-success',
              body: { ...session(), access_token: 'SECRET_ACCESS', refresh_token: 'SECRET_REFRESH' },
            }
      }
      return {
        status,
        requestId: 'server-document',
        body: { code: status === 409 ? 'revision_conflict' : 'session_invalid', detail: 'SECRET_REMOTE_DETAIL' },
      }
    },
    { ...session(), expires_at: 0, refresh_token: 'SECRET_OLD_REFRESH' },
    () => {},
  )
  await assert.rejects(client.request('PUT', '/app-settings/axonkey', { secret: 'SECRET_CONFIGURATION' }))
  await assert.rejects(client.request('PUT', '/app-settings/axonkey', { secret: 'SECRET_CONFIGURATION' }))
  const refresh = logs.filter(log => log.event === 'session.refresh.start')
  assert.deepEqual(
    refresh.map(log => log.retry),
    [false, true],
  )
  assert.equal(refresh[0].refresh_request_id, refresh[1].refresh_request_id)
  assert.ok(
    logs.some(
      log => log.event === 'session.refresh.failed' && log.status === 503 && log.code === 'service_unavailable',
    ),
  )
  assert.ok(
    logs.some(
      log =>
        log.event === 'request.complete' &&
        log.server_request_id === 'server-document' &&
        log.status === 409 &&
        typeof log.duration_ms === 'number',
    ),
  )
  status = 401
  await assert.rejects(client.request('GET', '/app-settings/axonkey'))
  assert.equal(client.session, null)
  assert.ok(logs.some(log => log.event === 'session.invalidated'))
  assert.ok(!JSON.stringify(logs).includes('SECRET_'))
})

test('log write failures do not interrupt account requests', async t => {
  const previousWindow = globalThis.window
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async () => {
        throw new Error('log disk unavailable')
      },
    },
  }
  t.after(() => {
    globalThis.window = previousWindow
  })
  const client = new RelayClient(
    async () => ({ status: 200, body: session() }),
    null,
    () => {},
  )
  await client.login('email', 'user@example.invalid', '123456')
  assert.equal(client.session.user.id, 'test-user')
})

test('pagination reads all devices and preserves opaque ETags', async () => {
  const offsets = []
  const client = new RelayClient(
    async (_method, path) => {
      if (path.includes('device-models')) return { status: 200, body: { items: [] } }
      if (path.includes('device-configs?')) {
        const offset = Number(new URLSearchParams(path.split('?')[1]).get('offset'))
        offsets.push(offset)
        return {
          status: 200,
          body: {
            total: 101,
            items: Array.from({ length: offset ? 1 : 100 }, (_, n) => ({ ...remote(), id: String(offset + n) })),
          },
        }
      }
      return { status: 404, body: {} }
    },
    session(),
    () => {},
  )
  assert.equal((await readCloud(client)).documents.length, 101)
  assert.deepEqual(offsets, [0, 100])
})

test('upload never updates another installation even with an identical instance key', async () => {
  const server = cloudServer({ documents: [{ ...remote(), source_installation_id: 'other-computer' }] })
  await uploadCloud(server.client, snapshot(), {}, () => {})
  assert.equal(server.writes[0].method, 'POST')
  assert.equal(server.writes[0].body.schema_version, 2)
  assert.equal(server.writes[0].body.source_platform, 'macos')
})

test('profile versions survive unchanged uploads and restored origins survive local editing', async () => {
  stored.clear()
  const { annotateSnapshot, profileContent } = await import('../src/cloud/cloudMetadata.ts')
  const profile = { id: 'profile', name: 'Read', behaviors: {} }
  const raw = { documents: [{ key: 'device', kind: 'rc003', config: { profiles: [profile] } }], settings: {} }
  const first = annotateSnapshot(raw, source, '1.8.5', true)
  assert.equal(first.documents[0].config.profiles[0].app_version, null)
  assert.notEqual(first.documents[0].key, 'device')
  profile.behaviors = { power: {} }
  assert.equal(annotateSnapshot(raw, source, '1.8.5').documents[0].config.profiles[0].app_version, '1.8.5')
  assert.equal(annotateSnapshot(raw, source, '1.9.0').documents[0].config.profiles[0].app_version, '1.8.5')
  const origin = {
    device_config_id: 'cloud',
    profile_id: 'old',
    revision: 1,
    source_platform: 'windows',
    source_computer_name: 'Office',
    app_version: '1.7.0',
  }
  stored.set(
    'axonkey.cloud-profile-metadata.v1',
    JSON.stringify({
      'device/profile': { content: profileContent(profile), app_version: '1.7.0', restored_from: origin },
    }),
  )
  const restored = annotateSnapshot(raw, source, '1.9.0').documents[0].config.profiles[0]
  assert.equal(restored.app_version, '1.7.0')
  profile.name = 'Updated'
  const edited = annotateSnapshot(raw, source, '1.9.0').documents[0].config.profiles[0]
  assert.equal(edited.app_version, '1.9.0')
  assert.deepEqual(edited.restored_from, origin)
})

test('empty managed devices do not upload until configured, but previously synced ones can be cleared', () => {
  const instance = {
    id: 'empty',
    kind: 'rc003',
    name: 'Empty',
    binding: null,
    enabled: false,
    activeProfileId: 'default',
    profiles: [{ id: 'default', name: 'Default', behaviors: {} }],
  }
  assert.equal(createCloudSnapshot(initialBackup(), [instance]).documents.length, 0)
  assert.equal(createCloudSnapshot(initialBackup(), [instance], { 'rc003/empty': { revision: 1 } }).documents.length, 1)
})

test('mouse restore appends only the selected profile without switching or replacing settings', () => {
  stored.clear()
  const backup = createDataBackup(sampleData(), '1.8.5')
  const doc = createCloudSnapshot(backup, []).documents.find(item => item.kind === 'mouse')
  const cloud = {
    models: [{ id: 'mouse', code: 'mouse' }],
    documents: [{ ...remote(), model_id: 'mouse', config: doc.config }],
    settings: null,
  }
  const id = doc.config.profiles[0].id
  const result = prepareCloudRestore(cloud, backup, [], {
    devices: [{ documentId: 'remote', profileIds: [id], targetId: 'legacy:mouse' }],
    settings: false,
    savedBehaviors: false,
  })
  assert.equal(result.instances.length, 0)
  assert.equal(result.backup.profiles.length, backup.profiles.length + 1)
  assert.deepEqual(result.backup.activeProfileIds, backup.activeProfileIds)
})

test('mouse application mappings restore with the selected profile and switch state', () => {
  const backup = initialBackup(createEmptyBehaviorMap())
  const mouse = backup.profiles.find(profile => profile.deviceId === 'mouse')
  mouse.applicationIds = ['windows:c:\\apps\\editor.exe']
  backup.applicationProfileSwitching = { mouse: false }
  const doc = createCloudSnapshot(backup, []).documents.find(item => item.kind === 'mouse')
  const cloud = {
    models: [{ id: 'mouse', code: 'mouse' }],
    documents: [{ ...remote(), model_id: 'mouse', config: doc.config }],
    settings: null,
  }
  const result = prepareCloudRestore(cloud, backup, [], {
    devices: [{ documentId: 'remote', profileIds: [mouse.id], targetId: 'legacy:mouse' }],
    settings: false,
    savedBehaviors: false,
  })
  const restored = result.backup.profiles.at(-1)
  assert.deepEqual(restored.applicationIds, mouse.applicationIds)
  assert.deepEqual(result.backup.applicationProfileSwitching, { mouse: false })
})

test('Kivo K18 Lite display settings trigger cloud snapshot, bump profile versions, round-trip restore, and validate Relay bounds', async () => {
  stored.clear()
  const { annotateSnapshot } = await import('../src/cloud/cloudMetadata.ts')
  const backup = initialBackup(createEmptyBehaviorMap())

  // 1. Untouched Kivo K18 Lite (no display or default display + auto empty lines + no behaviors) does not create empty cloud documents
  const untouched = {
    id: 'k18-untouched',
    kind: 'kivoK18Lite',
    name: 'Kivo K18 Lite',
    binding: 'usb-serial-1',
    enabled: true,
    activeProfileId: 'default',
    display: { brightness: 100, sleepTimeoutSec: 180, showKeyToast: true, showProfileToast: true },
    profiles: [
      { id: 'default', name: '默认配置', behaviors: {}, display: { mode: 'auto', line1: '', line2: '' } },
    ],
  }
  assert.equal(createCloudSnapshot(backup, [untouched]).documents.length, 0)

  // 2. Custom device display (even without key mappings) or custom profile display triggers cloud snapshot
  const deviceDisplayOnly = {
    ...structuredClone(untouched),
    id: 'k18-bright',
    display: { brightness: 65, sleepTimeoutSec: 0, showKeyToast: false, showProfileToast: true },
  }
  const snapDeviceDisplay = createCloudSnapshot(backup, [deviceDisplayOnly])
  assert.equal(snapDeviceDisplay.documents.length, 1)
  assert.deepEqual(snapDeviceDisplay.documents[0].config.display, {
    brightness: 65,
    sleepTimeoutSec: 0,
    showKeyToast: false,
    showProfileToast: true,
  })

  const profileDisplayOnly = {
    ...structuredClone(untouched),
    id: 'k18-profile-oled',
    display: undefined,
    profiles: [
      {
        id: 'default',
        name: '剪辑方案',
        behaviors: {},
        display: { mode: 'custom', line1: 'DaVinci Resolve', line2: '时间线快剪' },
      },
    ],
  }
  const snapProfileDisplay = createCloudSnapshot(backup, [profileDisplayOnly])
  assert.equal(snapProfileDisplay.documents.length, 1)
  assert.equal('display' in snapProfileDisplay.documents[0].config, false)
  assert.deepEqual(snapProfileDisplay.documents[0].config.profiles[0].display, {
    mode: 'custom',
    line1: 'DaVinci Resolve',
    line2: '时间线快剪',
  })

  // 3. annotateSnapshot bumps app_version when profile.display changes and uploads cleanly
  const firstAnnotated = annotateSnapshot(snapProfileDisplay, source, '1.9.9')
  assert.equal(firstAnnotated.documents[0].config.profiles[0].app_version, '1.9.9')
  assert.equal(annotateSnapshot(snapProfileDisplay, source, '1.10.0').documents[0].config.profiles[0].app_version, '1.9.9')
  profileDisplayOnly.profiles[0].display.line2 = '调色面板'
  const updatedSnap = createCloudSnapshot(backup, [profileDisplayOnly])
  assert.equal(annotateSnapshot(updatedSnap, source, '1.10.0').documents[0].config.profiles[0].app_version, '1.10.0')

  // 4. Full Kivo K18 Lite round-trip restore to new instance & existing bound instance (including 64-CJK and 64-emoji rune bounds)
  const cjk64 = '屏'.repeat(64)
  const emoji64 = '🎹'.repeat(64)
  const fullKivo = {
    id: 'k18-full',
    kind: 'kivoK18Lite',
    name: '桌面宏键盘',
    binding: 'usb-serial-full',
    enabled: true,
    activeProfileId: 'code',
    display: { brightness: 80, sleepTimeoutSec: 300, showKeyToast: true, showProfileToast: false },
    profiles: [
      {
        id: 'code',
        name: '编程模式',
        behaviors: {
          'kivo.k18Lite.k01': {
            click: [createBehavior({ type: 'key', key: 'Ctrl', id: 'k18-ctrl' })],
            doubleClick: [],
            longPress: [],
          },
        },
        display: { mode: 'custom', line1: cjk64, line2: emoji64 },
      },
      {
        id: 'auto-prof',
        name: '自动标题',
        behaviors: {},
        display: { mode: 'auto', line1: '保留草稿', line2: '' },
      },
    ],
  }
  const kivoSnap = createCloudSnapshot(backup, [fullKivo])
  const cloudDoc = {
    ...remote(),
    id: 'doc-k18',
    model_id: 'model-kivo',
    config: {
      ...kivoSnap.documents[0].config,
      profiles: kivoSnap.documents[0].config.profiles.map(p => ({ ...p, app_version: '1.9.9' })),
    },
  }
  const cloud = {
    models: [{ id: 'model-kivo', code: 'kivoK18Lite' }],
    documents: [cloudDoc],
    settings: null,
  }

  // Restore into a brand-new local K18 instance
  const restoredNew = prepareCloudRestore(cloud, backup, [], {
    devices: [{ documentId: 'doc-k18', profileIds: ['code', 'auto-prof'], targetId: 'new:k18-restored' }],
    settings: false,
    savedBehaviors: false,
  })
  assert.equal(restoredNew.instances.length, 1)
  assert.equal(restoredNew.instances[0].kind, 'kivoK18Lite')
  assert.deepEqual(restoredNew.instances[0].display, fullKivo.display)
  assert.deepEqual(restoredNew.instances[0].profiles[0].display, { mode: 'custom', line1: cjk64, line2: emoji64 })
  assert.deepEqual(restoredNew.instances[0].profiles[1].display, { mode: 'auto', line1: '保留草稿', line2: '' })

  // Restore into an existing bound local K18 instance without local display settings -> adopts cloud display settings
  const existingBound = {
    id: 'k18-local-bound',
    kind: 'kivoK18Lite',
    name: '本机 K18',
    binding: 'usb-local-serial',
    enabled: true,
    activeProfileId: 'local-default',
    profiles: [{ id: 'local-default', name: '默认配置', behaviors: {} }],
  }
  const restoredExisting = prepareCloudRestore(cloud, backup, [existingBound], {
    devices: [{ documentId: 'doc-k18', profileIds: ['code'], targetId: 'k18-local-bound' }],
    settings: false,
    savedBehaviors: false,
  })
  assert.equal(restoredExisting.instances[0].binding, 'usb-local-serial')
  assert.deepEqual(restoredExisting.instances[0].display, fullKivo.display)
  assert.equal(restoredExisting.instances[0].profiles.length, 2)
  assert.deepEqual(restoredExisting.instances[0].profiles[1].display, { mode: 'custom', line1: cjk64, line2: emoji64 })

  // 5. Reject out-of-range or malformed display payloads matching Relay ValidateConfigV2
  const invalidConfigs = [
    { ...cloudDoc.config, display: { brightness: -1, sleepTimeoutSec: 180, showKeyToast: true, showProfileToast: true } },
    { ...cloudDoc.config, display: { brightness: 101, sleepTimeoutSec: 180, showKeyToast: true, showProfileToast: true } },
    { ...cloudDoc.config, display: { brightness: 50.5, sleepTimeoutSec: 180, showKeyToast: true, showProfileToast: true } },
    { ...cloudDoc.config, display: { brightness: 80, sleepTimeoutSec: 1, showKeyToast: true, showProfileToast: true } },
    { ...cloudDoc.config, display: { brightness: 80, sleepTimeoutSec: 14, showKeyToast: true, showProfileToast: true } },
    { ...cloudDoc.config, display: { brightness: 80, sleepTimeoutSec: 3601, showKeyToast: true, showProfileToast: true } },
    { ...cloudDoc.config, display: { brightness: 80, sleepTimeoutSec: 60, showKeyToast: true } },
    { ...cloudDoc.config, display: { brightness: 80, sleepTimeoutSec: 60, showKeyToast: true, showProfileToast: true, extra: 1 } },
    {
      ...cloudDoc.config,
      profiles: [{ ...cloudDoc.config.profiles[0], display: { mode: 'manual', line1: 'a', line2: 'b' } }],
    },
    {
      ...cloudDoc.config,
      profiles: [{ ...cloudDoc.config.profiles[0], display: { mode: 'custom', line1: '屏'.repeat(65), line2: '' } }],
    },
    {
      ...cloudDoc.config,
      profiles: [{ ...cloudDoc.config.profiles[0], display: { mode: 'custom', line1: '', line2: '🎹'.repeat(65) } }],
    },
    {
      ...cloudDoc.config,
      profiles: [{ ...cloudDoc.config.profiles[0], display: { mode: 'custom', line1: 'bad\nline', line2: '' } }],
    },
    {
      ...cloudDoc.config,
      profiles: [{ ...cloudDoc.config.profiles[0], display: { mode: 'custom', line1: 'a', line2: 'b', unknown: true } }],
    },
  ]
  for (const badConfig of invalidConfigs) {
    assert.throws(
      () =>
        prepareCloudRestore(
          { ...cloud, documents: [{ ...cloudDoc, config: badConfig }] },
          backup,
          [],
          { devices: [{ documentId: 'doc-k18', profileIds: ['code'], targetId: 'new:bad' }], settings: false, savedBehaviors: false },
        ),
      /不支持或不完整/,
    )
  }
})

test('console-added minimal button-only device supports cloud snapshot and restore via getSupportPackages', async () => {
  const { setRuntimeSupportPackages, resetRuntimeSupportPackages } = await import('../src/devices/integration/model.ts')
  const { parseRuntimeDescriptorSvg } = await import('../src/devices/shared/descriptorSvg.ts')
  const miniPadSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg"
     xmlns:ak="urn:axonkey:device:1"
     width="240" height="240" viewBox="0 0 240 240"
     data-ak-schema="axonkey.device/1"
     data-ak-device="acme.mini-pad"
     data-ak-revision="1"
     data-ak-status="active">
  <metadata>
    <ak:device schema="axonkey.device/1" id="acme.mini-pad" vendor="Acme" model="MP-2" revision="1" display-name="Acme 双键小板" status="active">
      <ak:identity>
        <ak:match transport="usb-hid" vid="0x2E8A" pid="0xB002" usage-page="0xFF60" usage="0x01" required="true" />
      </ak:identity>
      <ak:reports>
        <ak:report id="captured-buttons" direction="input" report-id="0x01" length="4" encoding="bit-field" prefix="0x01" state-group="captured-buttons" />
      </ak:reports>
      <ak:inputs>
        <ak:input id="acme.mini-pad.k1" label="按键 1" short="K1" icon="center" kind="button" target="#k1" order="0" original="false" binding="captured"><ak:source report="captured-buttons" offset="1" bit="0" width="8" equals="0x01" /></ak:input>
        <ak:input id="acme.mini-pad.k2" label="按键 2" short="K2" icon="center" kind="button" target="#k2" order="1" original="false" binding="captured"><ak:source report="captured-buttons" offset="1" bit="0" width="8" equals="0x02" /></ak:input>
      </ak:inputs>
    </ak:device>
  </metadata>
  <g id="k1"><rect x="20" y="20" width="80" height="80" /></g>
  <g id="k2"><rect x="140" y="20" width="80" height="80" /></g>
  <path data-ak-region="acme.mini-pad.k1" data-ak-anchor="60 60" d="M20 20h80v80h-80z" />
  <path data-ak-region="acme.mini-pad.k2" data-ak-anchor="180 60" d="M140 20h80v80h-80z" />
</svg>`
  const parsed = parseRuntimeDescriptorSvg(miniPadSvg, {
    kind: 'consoleMiniPad',
    name: 'Acme 双键小板',
    model: 'MP-2',
  })
  setRuntimeSupportPackages([parsed.supportPackage])
  try {
    const backup = createDataBackup(sampleData(), '1.8.13')
    const localInst = {
      id: 'mini-1',
      kind: 'consoleMiniPad',
      name: '桌面双键板',
      binding: 'phys-mini-1',
      enabled: true,
      activeProfileId: 'default',
      profiles: [
        {
          id: 'default',
          name: '默认方案',
          behaviors: {
            'acme.mini-pad.k1': {
              click: [createBehavior({ type: 'key', key: 'Space', id: 'mini-space' })],
              doubleClick: [],
              longPress: [],
            },
          },
        },
      ],
    }
    const snap = createCloudSnapshot(backup, [localInst])
    assert.equal(snap.documents.length, 3)
    const miniDoc = snap.documents.find(d => d.kind === 'consoleMiniPad')
    assert.ok(miniDoc)

    const cloud = {
      models: [{ id: 'model-mini', code: 'consoleMiniPad' }],
      documents: [
        {
          ...remote(),
          id: 'doc-mini',
          model_id: 'model-mini',
          config: {
            ...miniDoc.config,
            profiles: miniDoc.config.profiles.map(p => ({ ...p, app_version: '1.8.13' })),
          },
        },
      ],
      settings: null,
    }
    const restored = prepareCloudRestore(cloud, backup, [], {
      devices: [{ documentId: 'doc-mini', profileIds: ['default'], targetId: 'new:mini-restored' }],
      settings: false,
      savedBehaviors: false,
    })
    assert.equal(restored.instances.length, 1)
    assert.equal(restored.instances[0].kind, 'consoleMiniPad')
    assert.equal(restored.instances[0].profiles[0].behaviors['acme.mini-pad.k1'].click[0].key, 'Space')
  } finally {
    resetRuntimeSupportPackages()
  }
})

test('uploadCloud skips localCustom devices missing from cloud models while syncing built-in devices and settings', async () => {
  const server = cloudServer({ models: [{ id: 'model-rc003', code: 'rc003' }] })
  let memory = {}
  const mixedSnapshot = {
    source,
    documents: [
      { key: 'custom-pad-1', kind: 'custom.pad', localCustom: true, config: { name: 'My Custom Pad' } },
      { key: 'local-rc003', kind: 'rc003', config: { name: 'Built-in Remote' } },
    ],
    settings: { enabled: true },
  }
  const result = await uploadCloud(server.client, mixedSnapshot, memory, value => {
    memory = value
  })
  assert.deepEqual(result, {
    uploadedDocuments: 1,
    skippedCustomDevices: 1,
    skippedCustomKinds: ['custom.pad'],
  })
  assert.deepEqual(
    server.writes.map(write => write.path),
    ['/v2/device-configs', '/v2/app-settings/axonkey'],
  )
  assert.equal(server.writes[0].body.instance_key, 'local-rc003')
  assert.equal(memory['rc003/local-rc003'].revision, 1)
  assert.equal(memory['custom.pad/custom-pad-1'], undefined)
  assert.equal(memory.settings.revision, 1)
})

test('createCloudSnapshot strips sensitive HTTP headers from device profiles and saved behaviors', () => {
  const backup = createDataBackup(sampleData(), '1.9.21')
  const mixedHttp = createBehavior({
    type: 'httpRequest',
    id: 'http-mixed',
    method: 'POST',
    url: 'https://api.example.com/hook',
    headers: {
      Authorization: 'Bearer secret-token',
      'X-API-Key': 'api-key-123',
      Cookie: 'sid=secret-cookie',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: '{"ok":true}',
  })
  const allSensitiveHttp = createBehavior({
    type: 'httpRequest',
    id: 'http-only-secret',
    method: 'GET',
    url: 'https://api.example.com/me',
    headers: {
      Authorization: 'Bearer secret-only',
      'X-Custom-Token': 'tok-456',
    },
  })
  backup.savedBehaviors.push({ id: 'saved-http', name: 'Webhook', behaviors: [mixedHttp, allSensitiveHttp] })
  const instance = {
    id: 'remote-http',
    kind: 'rc003',
    name: 'HTTP 遥控器',
    binding: null,
    enabled: true,
    activeProfileId: 'default',
    profiles: [
      {
        id: 'default',
        name: '默认配置',
        behaviors: {
          power: { click: [mixedHttp, allSensitiveHttp], doubleClick: [], longPress: [] },
        },
      },
    ],
  }

  const snap = createCloudSnapshot(backup, [instance])
  const docBehaviors = snap.documents.find(doc => doc.key === 'remote-http').config.profiles[0].behaviors.power.click
  assert.deepEqual(docBehaviors[0].headers, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  })
  assert.equal('headers' in docBehaviors[1], false)

  const savedHttp = snap.settings.savedBehaviors.find(item => item.id === 'saved-http').behaviors
  assert.deepEqual(savedHttp[0].headers, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  })
  assert.equal('headers' in savedHttp[1], false)
  assert.ok(!JSON.stringify(snap).includes('secret-token'))
  assert.ok(!JSON.stringify(snap).includes('api-key-123'))
  assert.ok(!JSON.stringify(snap).includes('secret-cookie'))
  assert.ok(!JSON.stringify(snap).includes('secret-only'))
  assert.ok(!JSON.stringify(snap).includes('tok-456'))
})

test('RelayClient sessionEpoch blocks concurrent refresh from resurrecting a logged-out session without TypeError', async () => {
  let saved = session()
  let resolveLogout
  let resolveRefresh
  let refreshStarted
  const refreshInFlight = new Promise(resolve => {
    refreshStarted = resolve
  })
  let refreshCount = 0

  const client = new RelayClient(
    async (_method, path) => {
      if (path === '/auth/logout') {
        return new Promise(resolve => {
          resolveLogout = resolve
        })
      }
      if (path === '/auth/refresh') {
        refreshCount += 1
        refreshStarted()
        return new Promise(resolve => {
          resolveRefresh = resolve
        })
      }
      return { status: 401, body: { code: 'access_token_expired', detail: 'expired' } }
    },
    saved,
    value => {
      saved = value ? structuredClone(value) : null
    },
  )

  const logoutPromise = client.logout()
  const req1 = client.request('GET', '/one')
  const req2 = client.request('GET', '/two')

  await refreshInFlight
  assert.equal(refreshCount, 1)

  resolveLogout({ status: 200, body: {} })
  await logoutPromise
  assert.equal(client.session, null)
  assert.equal(saved, null)

  resolveRefresh({
    status: 200,
    body: { ...session(), access_token: 'resurrected-access', refresh_token: 'resurrected-refresh' },
  })

  const [r1, r2] = await Promise.allSettled([req1, req2])
  for (const outcome of [r1, r2]) {
    assert.equal(outcome.status, 'rejected')
    assert.ok(outcome.reason instanceof RelayError)
    assert.equal(outcome.reason.code, 'login_required')
    assert.ok(!(outcome.reason instanceof TypeError))
  }
  assert.equal(client.session, null)
  assert.equal(saved, null)
})

test('cloud restore accepts axonkeyMobile dynamic tile inputs and per-profile mobileDeck, rejecting invalid data', async () => {
  stored.clear()
  const backup = initialBackup(createEmptyBehaviorMap())
  const mobileDeck = {
    activePageId: 'custom-work',
    trackpadSplit: 0,
    pointerSensitivity: 1.4,
    scrollSensitivity: 1.0,
    pages: [
      {
        id: 'custom-work',
        name: '自定义面板',
        layout: 'grid',
        columns: 2,
        tiles: [
          {
            id: 'tile.mxvwa7p1hxri2',
            label: '确认',
            icon: 'enter',
            accent: 'blue',
            colSpan: 1,
            rowSpan: 1,
            mode: 'gesture',
          },
        ],
      },
    ],
  }
  const mobileInstance = {
    id: 'mobile-1',
    kind: 'axonkeyMobile',
    name: 'Axonkey Mobile',
    binding: null,
    enabled: true,
    activeProfileId: 'p1',
    profiles: [
      {
        id: 'p1',
        name: '通用遥控与语音输入',
        mobileDeck,
        behaviors: {
          'tile.mxvwi1e5txsw7': { click: [], doubleClick: [], longPress: [] },
          'tile.mxvwa7p1hxri2': {
            click: [createBehavior({ type: 'key', key: 'Enter', id: 'tile-enter' })],
            doubleClick: [],
            longPress: [],
          },
          'remote.back': {
            click: [createBehavior({ type: 'key', key: 'Backspace', id: 'back-click' })],
            doubleClick: [],
            longPress: [],
          },
          'mobile.voice': {
            click: [createBehavior({ type: 'shortcut', keys: ['Ctrl', 'Shift', 'D'], id: 'voice-shortcut' })],
            doubleClick: [],
            longPress: [],
          },
        },
      },
    ],
  }
  const snap = createCloudSnapshot(backup, [mobileInstance])
  const cloud = {
    models: [{ id: 'model-mobile', code: 'axonkeyMobile' }],
    documents: [
      {
        ...remote(),
        id: 'doc-mobile',
        model_id: 'model-mobile',
        config: {
          ...snap.documents[0].config,
          profiles: snap.documents[0].config.profiles.map(p => ({ ...p, app_version: '1.10.18' })),
        },
      },
    ],
    settings: null,
  }

  const restored = prepareCloudRestore(cloud, backup, [], {
    devices: [{ documentId: 'doc-mobile', profileIds: ['p1'], targetId: 'new:mobile-restored' }],
    settings: false,
    savedBehaviors: false,
  })
  assert.equal(restored.instances.length, 1)
  assert.equal(restored.instances[0].kind, 'axonkeyMobile')
  assert.equal(restored.instances[0].profiles[0].behaviors['tile.mxvwa7p1hxri2'].click[0].key, 'Enter')
  assert.deepEqual(restored.instances[0].profiles[0].behaviors['mobile.voice'].click[0].keys, ['Ctrl', 'Shift', 'D'])
  assert.equal(restored.instances[0].profiles[0].mobileDeck?.activePageId, 'custom-work')
  assert.equal(restored.instances[0].profiles[0].mobileDeck?.pages[0].tiles[0].label, '确认')

  const { profileContent } = await import('../src/cloud/cloudMetadata.ts')
  const fpA = profileContent(mobileInstance.profiles[0])
  const editedLayoutProfile = structuredClone(mobileInstance.profiles[0])
  editedLayoutProfile.mobileDeck.pages[0].tiles[0].label = '发送'
  assert.notEqual(fpA, profileContent(editedLayoutProfile))

  const invalidCloud = structuredClone(cloud)
  invalidCloud.documents[0].config.profiles[0].behaviors['bad key with spaces'] = {
    click: [],
    doubleClick: [],
    longPress: [],
  }
  assert.throws(
    () =>
      prepareCloudRestore(invalidCloud, backup, [], {
        devices: [{ documentId: 'doc-mobile', profileIds: ['p1'], targetId: 'new:mobile-invalid' }],
        settings: false,
        savedBehaviors: false,
      }),
    /云端设备配置包含不支持或不完整的数据/,
  )

  const invalidDeckCloud = structuredClone(cloud)
  invalidDeckCloud.documents[0].config.profiles[0].mobileDeck.activePageId = 'missing'
  assert.throws(
    () =>
      prepareCloudRestore(invalidDeckCloud, backup, [], {
        devices: [{ documentId: 'doc-mobile', profileIds: ['p1'], targetId: 'new:mobile-invalid-deck' }],
        settings: false,
        savedBehaviors: false,
      }),
    /云端设备配置包含不支持或不完整的数据/,
  )
})
