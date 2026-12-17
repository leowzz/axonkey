import { APP_PROFILES, GALLERY_DEVICES, STAGE_DEVICES } from './devices.js';
import { mountDeviceStage } from './stage.js';

const TRIGGER_LABELS = {
  click: '单击',
  double: '双击',
  hold: '长按',
};

const ACTION_TYPE_LABELS = {
  shortcut: '快捷键',
  prompt: '提示词文本',
  sequence: '组合序列',
  voice: '虚拟麦克风',
  overlay: '桌面浮窗',
  command: '后台命令',
  http: 'HTTP 请求',
  media: '媒体控制',
};

const previews = {
  home: {
    source: new URL('../docs/images/axonkey-home.webp', import.meta.url).href,
    alt: 'Axonkey 设备总览，展示已接入设备、连接状态与当前配置',
  },
  mapping: {
    source: new URL('../docs/images/axonkey-mapping.webp', import.meta.url).href,
    alt: 'Axonkey 按键配置，展示设备交互图、三态触发与可视化行为编辑器',
  },
};

// State
let currentDevice = STAGE_DEVICES[0];
let currentKeyId = currentDevice.defaultKey;
let currentTrigger = 'click';
let stageController = null;
let voicePulseTimer = null;
let signalTimer = null;

// DOM refs
const deviceTabsEl = document.querySelector('#device-tabs');
const deviceSpecsEl = document.querySelector('#device-specs');
const stageContainerEl = document.querySelector('#device-stage');
const stageStatusEl = document.querySelector('#stage-status');
const inspectorKeyEl = document.querySelector('#inspector-key');
const inspectorIdEl = document.querySelector('#inspector-id');
const triggerTabsEl = document.querySelector('#trigger-tabs');
const actionCardEl = document.querySelector('#action-card');
const voiceMeterEl = document.querySelector('#voice-meter');
const voiceChannelEl = document.querySelector('#voice-channel');
const signalLogEl = document.querySelector('#signal-log');
const signalTextEl = document.querySelector('#signal-text');
const fireBtnEl = document.querySelector('#btn-fire');

function getPreferredTrigger(mapping) {
  if (!mapping) return 'click';
  if (mapping.hold && mapping.hold.type === 'voice') return 'hold';
  if (mapping.click) return 'click';
  if (mapping.double) return 'double';
  if (mapping.hold) return 'hold';
  return 'click';
}

function renderActionVisual(action) {
  const wrap = document.createElement('div');
  wrap.className = 'action-visual';

  if (action.keys) {
    action.keys.forEach((key) => {
      const kbd = document.createElement('kbd');
      kbd.className = 'keycap';
      kbd.textContent = key;
      wrap.appendChild(kbd);
    });
  } else if (action.steps) {
    action.steps.forEach((step, idx) => {
      const pill = document.createElement('span');
      pill.className = 'step-pill';
      pill.textContent = step;
      wrap.appendChild(pill);
      if (idx < action.steps.length - 1) {
        const arrow = document.createElement('span');
        arrow.className = 'step-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '→';
        wrap.appendChild(arrow);
      }
    });
  } else if (action.text) {
    const quote = document.createElement('div');
    quote.className = 'prompt-quote';
    quote.textContent = `“${action.text}”`;
    wrap.appendChild(quote);
  } else if (action.command) {
    const code = document.createElement('div');
    code.className = 'cmd-quote';
    code.textContent = action.command;
    wrap.appendChild(code);
  } else if (action.channel) {
    const pill = document.createElement('span');
    pill.className = 'step-pill';
    pill.textContent = action.channel;
    wrap.appendChild(pill);
  }

  return wrap;
}

function renderInspector() {
  const mapping = currentDevice.mappings[currentKeyId];
  const meta = stageController?.inputMeta.get(currentKeyId);
  const label = mapping?.label || meta?.label || currentKeyId;

  inspectorKeyEl.textContent = label;
  inspectorIdEl.textContent = currentKeyId;

  triggerTabsEl.querySelectorAll('button').forEach((btn) => {
    const trigger = btn.dataset.trigger;
    btn.setAttribute('aria-selected', String(trigger === currentTrigger));
    btn.classList.toggle('has-action', Boolean(mapping?.[trigger]));
  });

  actionCardEl.innerHTML = '';
  const action = mapping?.[currentTrigger];

  if (action) {
    const badge = document.createElement('span');
    badge.className = 'action-type';
    badge.textContent = ACTION_TYPE_LABELS[action.type] || '自定义';

    const title = document.createElement('h3');
    title.className = 'action-title';
    title.textContent = action.title;

    const summary = document.createElement('p');
    summary.className = 'action-summary';
    summary.textContent = action.summary;

    actionCardEl.append(badge, title, renderActionVisual(action), summary);
  } else {
    const empty = document.createElement('div');
    empty.className = 'action-empty';
    empty.textContent = `「${label}」的${TRIGGER_LABELS[currentTrigger]}触发尚未绑定示例动作，可在 Axonkey 中自由配置快捷键、文本、命令或组合序列。`;
    actionCardEl.appendChild(empty);
  }

  const showVoice = Boolean(currentDevice.voiceKey);
  voiceMeterEl.hidden = !showVoice;
  if (showVoice) {
    voiceChannelEl.textContent = currentDevice.voiceChannel;
    const isVoiceSelected = currentKeyId === currentDevice.voiceKey && currentTrigger === 'hold';
    voiceMeterEl.classList.toggle('is-active', isVoiceSelected);
  }
}

function triggerSignal(keyId) {
  const mapping = currentDevice.mappings[keyId];
  const meta = stageController?.inputMeta.get(keyId);
  const label = mapping?.label || meta?.label || keyId;
  const action = mapping?.[currentTrigger] || mapping?.[getPreferredTrigger(mapping)];

  stageController?.pulseFired(keyId);

  window.clearTimeout(signalTimer);
  signalLogEl.classList.add('is-active');
  signalTextEl.textContent = action
    ? `已触发 · ${label} (${TRIGGER_LABELS[currentTrigger]}) → ${action.title}`
    : `捕获输入 · ${keyId}`;

  signalTimer = window.setTimeout(() => {
    signalLogEl.classList.remove('is-active');
  }, 900);

  if (currentDevice.voiceKey && keyId === currentDevice.voiceKey) {
    window.clearTimeout(voicePulseTimer);
    voiceMeterEl.classList.add('is-active');
    voicePulseTimer = window.setTimeout(() => {
      const keepActive = currentKeyId === currentDevice.voiceKey && currentTrigger === 'hold';
      voiceMeterEl.classList.toggle('is-active', keepActive);
    }, 1200);
  }
}

function selectKey(keyId, { source = 'program' } = {}) {
  if (currentKeyId === keyId && source === 'hover') return;
  currentKeyId = keyId;
  const mapping = currentDevice.mappings[keyId];
  if (source !== 'trigger-tab') {
    currentTrigger = getPreferredTrigger(mapping);
  }
  stageController?.setSelected(keyId);
  renderInspector();
}

function selectDevice(deviceId, { scrollToWorkbench = false } = {}) {
  const next = STAGE_DEVICES.find((item) => item.id === deviceId);
  if (!next) return;

  currentDevice = next;
  currentKeyId = next.defaultKey;
  currentTrigger = getPreferredTrigger(next.mappings[currentKeyId]);

  deviceTabsEl.querySelectorAll('button').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.device === deviceId));
  });

  deviceSpecsEl.innerHTML = '';
  [next.model, next.transport, next.platforms].forEach((text) => {
    const chip = document.createElement('span');
    chip.className = 'spec-chip';
    chip.textContent = text;
    deviceSpecsEl.appendChild(chip);
  });
  if (next.repoUrl) {
    const link = document.createElement('a');
    link.className = 'spec-chip spec-chip--link';
    link.href = next.repoUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'GitHub ↗';
    link.setAttribute('aria-label', `前往 ${next.name} GitHub 仓库`);
    deviceSpecsEl.appendChild(link);
  }

  stageController?.destroy();
  stageController = mountDeviceStage(stageContainerEl, next, {
    onSelect: (keyId, meta) => selectKey(keyId, meta),
    onFire: (keyId) => triggerSignal(keyId),
  });

  stageController.setSelected(currentKeyId);
  stageStatusEl.textContent = `${next.name} · 点击任意按键试按`;
  renderInspector();

  if (scrollToWorkbench) {
    document.querySelector('#workbench')?.scrollIntoView({ behavior: 'smooth' });
  }
}

function initWorkbench() {
  STAGE_DEVICES.forEach((device) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'device-tab';
    btn.setAttribute('role', 'tab');
    btn.dataset.device = device.id;
    btn.textContent = device.shortName;
    btn.addEventListener('click', () => selectDevice(device.id));
    deviceTabsEl.appendChild(btn);
  });

  triggerTabsEl.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentTrigger = btn.dataset.trigger;
      renderInspector();
      triggerSignal(currentKeyId);
    });
  });

  fireBtnEl.addEventListener('click', () => triggerSignal(currentKeyId));

  selectDevice(STAGE_DEVICES[0].id);
}

function initGallery() {
  const grid = document.querySelector('#gallery-grid');
  GALLERY_DEVICES.forEach((item) => {
    const card = document.createElement('article');
    card.className = item.stageId ? 'gallery-card gallery-card--interactive' : 'gallery-card';

    const visual = document.createElement(item.stageId ? 'button' : 'div');
    visual.className = 'gallery-visual';
    if (item.stageId) {
      visual.type = 'button';
      visual.setAttribute('aria-label', `在顶部工作台体验 ${item.name}`);
      visual.addEventListener('click', () => selectDevice(item.stageId, { scrollToWorkbench: true }));
    }

    const img = document.createElement('img');
    img.src = item.image;
    img.alt = item.name;
    img.loading = 'lazy';
    visual.appendChild(img);

    if (item.secondaryImage) {
      const secondary = document.createElement('img');
      secondary.src = item.secondaryImage;
      secondary.alt = '';
      secondary.className = 'secondary';
      secondary.loading = 'lazy';
      visual.appendChild(secondary);
    }

    const meta = document.createElement('div');
    meta.className = 'gallery-meta';

    const title = document.createElement('h3');
    title.textContent = item.name;

    const badge = document.createElement('span');
    badge.className = 'gallery-count';
    badge.textContent = item.count;

    meta.append(title, badge);

    const desc = document.createElement('p');
    desc.textContent = item.detail;

    card.append(visual, meta, desc);

    if (item.stageId || item.repoUrl) {
      const footer = document.createElement('div');
      footer.className = 'gallery-actions';

      if (item.stageId) {
        const tryBtn = document.createElement('button');
        tryBtn.type = 'button';
        tryBtn.className = 'gallery-link';
        tryBtn.textContent = '交互体验 ↑';
        tryBtn.addEventListener('click', () => selectDevice(item.stageId, { scrollToWorkbench: true }));
        footer.appendChild(tryBtn);
      }

      if (item.repoUrl) {
        const repoLink = document.createElement('a');
        repoLink.className = 'gallery-link gallery-link--repo';
        repoLink.href = item.repoUrl;
        repoLink.target = '_blank';
        repoLink.rel = 'noopener noreferrer';
        repoLink.textContent = 'GitHub 仓库 ↗';
        footer.appendChild(repoLink);
      }

      card.appendChild(footer);
    }

    grid.appendChild(card);
  });
}

function initAppProfiles() {
  const tabsEl = document.querySelector('#app-profile-tabs');
  const tableEl = document.querySelector('#app-profile-table');

  function renderProfile(profileId) {
    const target = APP_PROFILES.find((item) => item.id === profileId) || APP_PROFILES[0];
    tabsEl.querySelectorAll('button').forEach((btn) => {
      btn.setAttribute('aria-selected', String(btn.dataset.profile === target.id));
    });

    tableEl.innerHTML = '';
    target.rows.forEach((row) => {
      const div = document.createElement('div');
      div.className = 'profile-row';
      const key = document.createElement('strong');
      key.textContent = row.key;
      const action = document.createElement('span');
      action.textContent = row.action;
      div.append(key, action);
      tableEl.appendChild(div);
    });
  }

  APP_PROFILES.forEach((item) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'profile-pill';
    btn.setAttribute('role', 'tab');
    btn.dataset.profile = item.id;
    btn.textContent = item.app;
    btn.addEventListener('click', () => renderProfile(item.id));
    tabsEl.appendChild(btn);
  });

  renderProfile(APP_PROFILES[0].id);
}

function initScreenshots() {
  const screenshot = document.querySelector('#app-screenshot');
  const previewButtons = document.querySelectorAll('[data-preview]');
  const viewer = document.querySelector('#image-viewer');
  const viewerImage = document.querySelector('#viewer-image');
  const openScreenshot = document.querySelector('#open-screenshot');

  function selectPreview(button) {
    const preview = previews[button.dataset.preview];
    if (!preview) return;
    screenshot.src = preview.source;
    screenshot.alt = preview.alt;
    previewButtons.forEach((item) => {
      item.setAttribute('aria-pressed', String(item === button));
    });
  }

  previewButtons.forEach((button) => {
    button.addEventListener('click', () => selectPreview(button));
  });
  selectPreview(document.querySelector('[data-preview][aria-pressed="true"]'));

  openScreenshot.addEventListener('click', () => {
    viewerImage.src = screenshot.src;
    viewerImage.alt = screenshot.alt;
    viewer.showModal();
  });

  viewer.querySelector('.viewer-close').addEventListener('click', () => viewer.close());
  viewer.addEventListener('click', (event) => {
    if (event.target === viewer) viewer.close();
  });
  viewer.addEventListener('close', () => openScreenshot.focus({ preventScroll: true }));
}

function initTheme() {
  const toggleBtn = document.querySelector('#theme-toggle');
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  const stored = window.localStorage.getItem('axonkey-website-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  let theme = stored || (prefersDark ? 'dark' : 'light');

  function applyTheme(next) {
    theme = next;
    document.documentElement.dataset.theme = next;
    toggleBtn.setAttribute('aria-pressed', String(next === 'dark'));
    if (metaTheme) {
      metaTheme.content = next === 'dark' ? '#0e1116' : '#f5f6f8';
    }
  }

  applyTheme(theme);
  toggleBtn.addEventListener('click', () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    window.localStorage.setItem('axonkey-website-theme', next);
    applyTheme(next);
  });
}

initTheme();
initWorkbench();
initGallery();
initAppProfiles();
initScreenshots();
