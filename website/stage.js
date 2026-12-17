const SVG_NS = 'http://www.w3.org/2000/svg';

function parseAkInputs(svgEl) {
  const inputMeta = new Map();
  const nodes = svgEl.querySelectorAll('metadata *');
  nodes.forEach((node) => {
    if (node.localName === 'input') {
      const id = node.getAttribute('id');
      if (id) {
        inputMeta.set(id, {
          id,
          label: node.getAttribute('label') || node.getAttribute('short') || id,
          short: node.getAttribute('short') || id,
        });
      }
    }
  });
  return inputMeta;
}

function createOledOverlay(svgEl, profileText, keyText) {
  const oledModule = svgEl.querySelector('#kivo-k18-oled-module');
  if (!oledModule) return null;

  const group = document.createElementNS(SVG_NS, 'g');
  group.setAttribute('class', 'ak-oled-live');
  group.setAttribute('pointer-events', 'none');

  const line1 = document.createElementNS(SVG_NS, 'text');
  line1.setAttribute('x', '76');
  line1.setAttribute('y', '81');
  line1.setAttribute('fill', '#7dd3fc');
  line1.setAttribute('font-size', '9');
  line1.setAttribute('font-weight', '600');
  line1.setAttribute('font-family', 'ui-monospace, SFMono-Regular, Menlo, monospace');
  line1.setAttribute('letter-spacing', '0.6');
  line1.textContent = profileText;

  const line2 = document.createElementNS(SVG_NS, 'text');
  line2.setAttribute('x', '76');
  line2.setAttribute('y', '97');
  line2.setAttribute('fill', '#f8fafc');
  line2.setAttribute('font-size', '11');
  line2.setAttribute('font-weight', '700');
  line2.setAttribute('font-family', 'ui-monospace, SFMono-Regular, Menlo, monospace');
  line2.textContent = keyText;

  group.append(line1, line2);
  oledModule.appendChild(group);

  return {
    update(nextKeyText) {
      line2.textContent = nextKeyText;
    },
  };
}

function applyMobileSilk(svgEl, dynamicSilk) {
  if (!dynamicSilk) return;
  Object.entries(dynamicSilk).forEach(([keyId, text]) => {
    const group = svgEl.querySelector(`[data-ak-key="${CSS.escape(keyId)}"]`);
    const labelEl = group?.querySelector('text');
    if (labelEl) {
      labelEl.textContent = text;
    }
  });
}

function findLegacyKeyElement(svgEl, keyId) {
  const byAkKey = svgEl.querySelector(`[data-ak-key="${CSS.escape(keyId)}"]`);
  if (byAkKey) return byAkKey;
  const suffix = keyId.startsWith('xbox.') ? keyId.slice('xbox.'.length) : keyId;
  return svgEl.querySelector(`.key[data-key="${CSS.escape(suffix)}"]`);
}

export function mountDeviceStage(container, device, { onSelect, onFire }) {
  container.innerHTML = '';

  const parser = new DOMParser();
  const doc = parser.parseFromString(device.svgRaw, 'image/svg+xml');
  const svgEl = doc.documentElement;

  const inputMeta = parseAkInputs(svgEl);

  // Clean embedded metadata to keep DOM light and avoid namespace quirks.
  svgEl.querySelector('metadata')?.remove();
  // Remove native tabindex on underlying elements so our interactive overlay layer handles keyboard focus cleanly.
  svgEl.querySelectorAll('[tabindex]').forEach((el) => el.removeAttribute('tabindex'));

  svgEl.removeAttribute('width');
  svgEl.removeAttribute('height');
  svgEl.classList.add('stage-svg', `stage-svg--${device.aspect}`);

  const importedSvg = document.importNode(svgEl, true);
  applyMobileSilk(importedSvg, device.dynamicSilk);

  const regionGroup = importedSvg.querySelector('[data-ak-regions="true"]');
  const hotspots = new Map();
  const legacyEls = new Map();

  const overlayLayer = document.createElementNS(SVG_NS, 'g');
  overlayLayer.setAttribute('class', 'ak-hotspot-layer');

  if (regionGroup) {
    const regionPaths = regionGroup.querySelectorAll('[data-ak-region]');
    regionPaths.forEach((regionPath) => {
      const keyId = regionPath.getAttribute('data-ak-region');
      const d = regionPath.getAttribute('d');
      if (!keyId || !d) return;

      const meta = inputMeta.get(keyId);
      const mapped = Boolean(device.mappings[keyId]);
      const label = device.mappings[keyId]?.label || meta?.label || keyId;

      const hotspot = document.createElementNS(SVG_NS, 'g');
      hotspot.setAttribute('class', mapped ? 'ak-hotspot is-mapped' : 'ak-hotspot');
      hotspot.setAttribute('data-key', keyId);
      hotspot.setAttribute('role', 'button');
      hotspot.setAttribute('tabindex', '0');
      hotspot.setAttribute('aria-label', mapped ? `${label}（已映射，点击试按）` : `${label}（可自定义映射）`);

      const transform = regionPath.getAttribute('transform');
      if (transform) {
        hotspot.setAttribute('transform', transform);
      }

      const shape = document.createElementNS(SVG_NS, 'path');
      shape.setAttribute('d', d);
      shape.setAttribute('class', 'ak-hotspot-shape');
      hotspot.appendChild(shape);

      hotspot.addEventListener('pointerenter', () => {
        onSelect(keyId, { source: 'hover' });
      });

      hotspot.addEventListener('click', (event) => {
        event.stopPropagation();
        onSelect(keyId, { source: 'click' });
        onFire(keyId);
      });

      hotspot.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(keyId, { source: 'keyboard' });
          onFire(keyId);
        }
      });

      overlayLayer.appendChild(hotspot);
      hotspots.set(keyId, hotspot);

      const legacyEl = findLegacyKeyElement(importedSvg, keyId);
      if (legacyEl) {
        if (mapped) legacyEl.classList.add('mapped');
        legacyEls.set(keyId, legacyEl);
      }
    });

    importedSvg.appendChild(overlayLayer);
  }

  let oled = null;
  if (device.oledProfile) {
    const initialMapping = device.mappings[device.defaultKey];
    oled = createOledOverlay(importedSvg, device.oledProfile, initialMapping?.oled || 'Ready');
  }

  container.appendChild(importedSvg);

  let fireTimer = null;

  return {
    inputMeta,
    setSelected(keyId) {
      hotspots.forEach((el, id) => {
        el.classList.toggle('is-selected', id === keyId);
      });
      legacyEls.forEach((el, id) => {
        el.classList.toggle('selected', id === keyId);
      });
      if (oled) {
        const mapped = device.mappings[keyId];
        const fallbackLabel = inputMeta.get(keyId)?.short || keyId;
        oled.update(mapped?.oled || `${fallbackLabel} · Custom`);
      }
    },
    pulseFired(keyId) {
      window.clearTimeout(fireTimer);
      hotspots.forEach((el) => el.classList.remove('is-fired'));
      legacyEls.forEach((el) => el.classList.remove('pressed'));

      const hotspot = hotspots.get(keyId);
      const legacy = legacyEls.get(keyId);
      hotspot?.classList.add('is-fired');
      legacy?.classList.add('pressed');

      fireTimer = window.setTimeout(() => {
        hotspot?.classList.remove('is-fired');
        legacy?.classList.remove('pressed');
      }, 420);
    },
    destroy() {
      window.clearTimeout(fireTimer);
    },
  };
}
