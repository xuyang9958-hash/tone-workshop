'use strict';

/* ————————————————————————————————————————————————
   音色工坊 · 前端
   所有音频处理都通过本地 Python/ffmpeg 服务完成。
   ———————————————————————————————————————————————— */

const $ = (id) => document.getElementById(id);
const TIMBRE_KEYS = ['pitch', 'formant', 'body', 'warmth', 'presence', 'air', 'rasp', 'breath'];
const SPEED_KEY = 'speed';
const PARAM_KEYS = [...TIMBRE_KEYS, SPEED_KEY];
const PARAM_DEFAULTS = { speed: 1 };
const SUPPORTED_EXT = new Set([
  '.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma',
  '.aiff', '.aif', '.aifc', '.caf', '.mka', '.webm',
]);
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const MAX_WAVE_BYTES = 120 * 1024 * 1024;

const PARAM_CONFIG = {
  pitch: {
    label: '音高', sub: 'PITCH', min: -12, max: 12, step: 0.5, bipolar: true,
    hint: '升高或降低音高，保持原有时长。',
    format: (v) => formatSigned(v, ' 半音', 1),
  },
  formant: {
    label: '共振峰', sub: 'FORMANT', min: -25, max: 25, step: 1, bipolar: true,
    hint: '负值让声道更宽、更暗；正值更紧、更亮。',
    format: (v) => formatSigned(v, ' %', 0),
  },
  body: {
    label: '低频厚度', sub: '120 Hz', min: -12, max: 12, step: 0.5, bipolar: true,
    hint: '胸腔与低频的厚度。',
    format: (v) => formatSigned(v, ' dB', 1),
  },
  warmth: {
    label: '中频温度', sub: '400 Hz', min: -12, max: 12, step: 0.5, bipolar: true,
    hint: '声音的暖意与木质厚度。',
    format: (v) => formatSigned(v, ' dB', 1),
  },
  presence: {
    label: '靠前感', sub: '3 kHz', min: -12, max: 12, step: 0.5, bipolar: true,
    hint: '更靠前清晰，或更后退松弛。',
    format: (v) => formatSigned(v, ' dB', 1),
  },
  air: {
    label: '空气感', sub: '10 kHz', min: -12, max: 12, step: 0.5, bipolar: true,
    hint: '齿音与高频的空气感。',
    format: (v) => formatSigned(v, ' dB', 1),
  },
  rasp: {
    label: '颗粒 / 沙哑', sub: 'GRIT', min: 0, max: 100, step: 1, bipolar: false,
    hint: '轻微削波与高频颗粒，让声音更有砂砾感。',
    format: (v) => `${Math.round(v)}`,
  },
  breath: {
    label: '气声', sub: 'BREATH', min: 0, max: 100, step: 1, bipolar: false,
    hint: '在停顿和尾音里加入被门限控制的呼吸噪声。',
    format: (v) => `${Math.round(v)}`,
  },
  speed: {
    label: '速度', sub: 'SPEED', min: 0.1, max: 3, step: 0.05, bipolar: false, origin: 1,
    hint: '调整播放速度（0.1×–3.0×）；时长随之改变，音高与音色保持不变。',
    format: (v) => `${Number(Number(v).toFixed(2))}×`,
  },
};

const GROUPS = [
  { title: '速度', note: 'SPEED', params: ['speed'] },
  { title: '声线', note: 'VOICE', params: ['pitch', 'formant'] },
  { title: '频谱', note: 'TONE', params: ['body', 'warmth', 'presence', 'air'] },
  { title: '质感', note: 'TEXTURE', params: ['rasp', 'breath'] },
];

const PRESETS = [
  {
    id: 'original', name: '原声直出', desc: '全部归零，保留原始质地',
    params: { pitch: 0, formant: 0, body: 0, warmth: 0, presence: 0, air: 0, rasp: 0, breath: 0 },
  },
  {
    id: 'sea', name: '海系 · 厚湿低', desc: '低频厚实，带潮湿的呼吸感',
    params: { pitch: -2, formant: -12, body: 4.5, warmth: 2, presence: -3, air: -1, rasp: 18, breath: 30 },
  },
  {
    id: 'shore', name: '滩系 · 干颗粒', desc: '干净利落，砂砾般的颗粒',
    params: { pitch: -1, formant: 4, body: -2, warmth: 0, presence: 3, air: 0, rasp: 42, breath: 6 },
  },
  {
    id: 'official', name: '官系 · 稳净', desc: '咬字稳，线条干净克制',
    params: { pitch: 0, formant: -2, body: 0, warmth: 2, presence: 1.5, air: 0.5, rasp: 4, breath: 4 },
  },
  {
    id: 'spiral', name: '螺伯 · 深水低鸣', desc: '深水一样的低鸣与气息',
    params: { pitch: -7, formant: -16, body: 6, warmth: 1, presence: -4, air: -3, rasp: 35, breath: 35 },
  },
  {
    id: 'elder', name: '老年 · 薄气沧桑', desc: '声带松弛，薄气与颗粒',
    params: { pitch: -3, formant: -6, body: -3, warmth: -3, presence: -4, air: -2, rasp: 38, breath: 50 },
  },
  {
    id: 'child', name: '童声 · 清亮头声', desc: '头腔更亮，声音更轻',
    params: { pitch: 5, formant: 18, body: -3, warmth: 0, presence: 2, air: 3, rasp: 0, breath: 8 },
  },
  {
    id: 'radio', name: '收音机 · 复古广播', desc: '中频突出，老式广播的颗粒',
    params: { pitch: 0, formant: -2, body: -9, warmth: 5, presence: -5, air: -12, rasp: 52, breath: 20 },
  },
];

const els = {
  audio: $('audio'),
  workspace: $('workspace'),
  queueCount: $('queueCount'),
  addBtn: $('addBtn'),
  fileInput: $('fileInput'),
  queueEmpty: $('queueEmpty'),
  queueList: $('queueList'),
  emptyState: $('emptyState'),
  playerArea: $('playerArea'),
  fileName: $('fileName'),
  fileMeta: $('fileMeta'),
  itemStatus: $('itemStatus'),
  waveHint: $('waveHint'),
  waveWrap: $('waveWrap'),
  waveCanvas: $('waveCanvas'),
  waveMessage: $('waveMessage'),
  playhead: $('playhead'),
  playBtn: $('playBtn'),
  playIcon: $('playIcon'),
  currentTime: $('currentTime'),
  totalTime: $('totalTime'),
  seekBar: $('seekBar'),
  staleHint: $('staleHint'),
  audioNote: $('audioNote'),
  shapePanel: $('shapePanel'),
  resetBtn: $('resetBtn'),
  presetHint: $('presetHint'),
  presetGrid: $('presetGrid'),
  sliderGroups: $('sliderGroups'),
  formatSelect: $('formatSelect'),
  loudnessSelect: $('loudnessSelect'),
  loudnessHint: $('loudnessHint'),
  previewBtn: $('previewBtn'),
  exportBtn: $('exportBtn'),
  applyAllBtn: $('applyAllBtn'),
  panelVeil: $('panelVeil'),
  batchBtn: $('batchBtn'),
  batchDialog: $('batchDialog'),
  batchClose: $('batchClose'),
  batchSummary: $('batchSummary'),
  batchProgressTrack: document.querySelector('.progress-track'),
  batchBar: $('batchBar'),
  batchList: $('batchList'),
  batchError: $('batchError'),
  batchBackground: $('batchBackground'),
  batchDownload: $('batchDownload'),
  toastHost: $('toastHost'),
  dropOverlay: $('dropOverlay'),
  engineStatus: $('engineStatus'),
  engineStatusText: $('engineStatusText'),
  engineAlert: $('engineAlert'),
  engineAlertTitle: $('engineAlertTitle'),
  engineAlertText: $('engineAlertText'),
  abButtons: Array.from(document.querySelectorAll('.ab-btn')),
};

const state = {
  items: new Map(),
  order: [],
  activeId: null,
  engineReady: false,
  uploading: false,
  batchActive: false,
  batchJob: null,
  batchToast: null,
  player: {
    mode: 'original',
    url: null,
    loadToken: 0,
    waveToken: 0,
    peaksOriginal: null,
    peaksShaped: null,
    peaksShapedUrl: null,
    peaksItemId: null,
    waveShapedFailed: false,
  },
};

const sliderEls = new Map();
const presetButtons = new Map();
const wavePeaks = new Map();
const waveRequests = new Map();
let audioContext = null;
let rafId = null;

/* ————— small utilities ————— */
function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}

function formatTime(seconds) {
  const sec = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tenths = Math.floor(sec * 10);
  const minutes = Math.floor(tenths / 600);
  const rest = (tenths % 600) / 10;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}

function formatSigned(value, unit, digits) {
  const rounded = Number(Number(value).toFixed(digits));
  const abs = Math.abs(rounded).toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
  const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : '';
  return `${sign}${abs}${unit}`;
}

function paramDefault(key) {
  return Number.isFinite(PARAM_DEFAULTS[key]) ? PARAM_DEFAULTS[key] : 0;
}

function paramValue(item, key) {
  const raw = item && item.params ? item.params[key] : undefined;
  if (raw === undefined || raw === null || raw === '') return paramDefault(key);
  const value = Number(raw);
  return Number.isFinite(value) ? value : paramDefault(key);
}

function defaultParams() {
  const params = {};
  PARAM_KEYS.forEach((key) => { params[key] = paramDefault(key); });
  return params;
}

function detectPreset(item) {
  const found = PRESETS.find((preset) =>
    TIMBRE_KEYS.every((key) => Math.abs((item.params[key] || 0) - (preset.params[key] || 0)) < 0.001));
  return found ? found.id : 'custom';
}

function requestParams(item) {
  return { ...item.params, loudness: item.loudness };
}

function previewKey(item) {
  return `${PARAM_KEYS.map((key) => Number(item.params[key]).toFixed(3)).join('|')}|${item.loudness}`;
}

function outputKey(item) {
  return `${previewKey(item)}|${item.format}`;
}

function isPreviewFresh(item) {
  return Boolean(item && item.preview && item.preview.key === previewKey(item));
}

function isOutputFresh(item) {
  return Boolean(item && item.output && item.output.key === outputKey(item));
}

function getShapedUrl(item) {
  if (!item) return null;
  if (isPreviewFresh(item)) return item.preview.url;
  if (isOutputFresh(item)) return item.output.url;
  return null;
}

function isPristine(item) {
  return item.loudness === 'match'
    && TIMBRE_KEYS.every((key) => Math.abs(item.params[key] || 0) < 0.001)
    && Math.abs(paramValue(item, SPEED_KEY) - 1) < 0.001;
}

function statusFor(item) {
  if (item.exportBusy) return { key: 'processing', label: '导出中…' };
  if (item.previewBusy) return { key: 'processing', label: '塑形中…' };
  if (isOutputFresh(item)) return { key: 'exported', label: '已导出' };
  if (isPreviewFresh(item)) return { key: 'preview', label: '已试听' };
  if (item.preview || item.output || !isPristine(item)) return { key: 'edited', label: '待试听' };
  return { key: 'new', label: '未塑形' };
}

function activeItem() {
  return state.activeId ? state.items.get(state.activeId) || null : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ————— API ————— */
async function apiFetch(url, options = {}) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (err) {
    throw new Error('连接不到本地服务，请确认音色工坊仍在运行。');
  }
  let data = null;
  const text = await response.text();
  if (text) {
    try { data = JSON.parse(text); } catch (_) { data = null; }
  }
  if (!response.ok) {
    throw new Error((data && data.error) || `请求失败（${response.status}）`);
  }
  if (data === null) throw new Error('本地服务返回了空响应。');
  return data;
}

function apiJson(url, payload) {
  return apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/* ————— toasts ————— */
function toast(message, type = 'info', action = null, options = {}) {
  const { timeout = 4200, sticky = false } = options;
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  if (type === 'error') node.setAttribute('role', 'alert');

  const text = document.createElement('span');
  text.className = 'toast-message';
  text.textContent = message;
  node.append(text);

  if (action) {
    const control = document.createElement('a');
    control.className = 'toast-action';
    control.textContent = action.label;
    if (action.href) {
      control.href = action.href;
      if (action.download) control.setAttribute('download', action.download);
    } else {
      control.href = '#';
      control.addEventListener('click', (event) => {
        event.preventDefault();
        if (action.onClick) action.onClick();
        dismiss();
      });
    }
    if (action.onClick && action.href) {
      control.addEventListener('click', () => {
        dismiss();
        action.onClick();
      });
    }
    node.append(control);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', '关闭提示');
  const closeIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const closeUse = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  closeUse.setAttribute('href', '#i-x');
  closeIcon.append(closeUse);
  closeBtn.append(closeIcon);
  closeBtn.addEventListener('click', () => dismiss());
  node.append(closeBtn);

  function dismiss() {
    if (!node.isConnected || node.classList.contains('leaving')) return;
    node.classList.add('leaving');
    window.setTimeout(() => node.remove(), 220);
  }

  els.toastHost.append(node);
  while (els.toastHost.children.length > 4) {
    els.toastHost.firstElementChild.remove();
  }

  let timer = null;
  if (!sticky) timer = window.setTimeout(dismiss, timeout);
  return { el: node, dismiss: () => { if (timer) window.clearTimeout(timer); dismiss(); } };
}

/* ————— controls construction ————— */
function buildPresets() {
  PRESETS.forEach((preset) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'preset-card';
    button.dataset.preset = preset.id;
    button.setAttribute('aria-pressed', 'false');

    const name = document.createElement('span');
    name.className = 'preset-name';
    const nameText = document.createElement('span');
    nameText.textContent = preset.name;
    name.append(nameText);

    const desc = document.createElement('span');
    desc.className = 'preset-desc';
    desc.textContent = preset.desc;

    button.append(name, desc);
    button.addEventListener('click', () => {
      const item = activeItem();
      if (!item) return;
      const speed = paramValue(item, SPEED_KEY);
      item.params = defaultParams();
      TIMBRE_KEYS.forEach((key) => { item.params[key] = preset.params[key] || 0; });
      item.params[SPEED_KEY] = speed;
      item.presetId = preset.id;
      syncPanel();
      syncShapedWaveformIfNeeded();
    });

    presetButtons.set(preset.id, button);
    els.presetGrid.append(button);
  });
}

function buildSliders() {
  GROUPS.forEach((group) => {
    const section = document.createElement('section');
    section.className = 'slider-group';

    const head = document.createElement('div');
    head.className = 'section-head';
    const title = document.createElement('h3');
    title.textContent = group.title;
    const note = document.createElement('span');
    note.className = 'section-note';
    note.textContent = group.note;
    head.append(title, note);
    section.append(head);

    group.params.forEach((key) => {
      const cfg = PARAM_CONFIG[key];
      const row = document.createElement('div');
      row.className = 'slider-row';

      const top = document.createElement('div');
      top.className = 'slider-head';
      const label = document.createElement('label');
      label.className = 'slider-label';
      label.htmlFor = `slider-${key}`;
      label.textContent = cfg.label;
      const small = document.createElement('small');
      small.textContent = cfg.sub;
      label.append(small);
      const valueEl = document.createElement('span');
      valueEl.className = 'slider-value';
      valueEl.dataset.zero = 'true';
      valueEl.textContent = cfg.format(paramDefault(key));
      top.append(label, valueEl);

      const input = document.createElement('input');
      input.type = 'range';
      input.className = 'tone-slider';
      input.id = `slider-${key}`;
      input.min = String(cfg.min);
      input.max = String(cfg.max);
      input.step = String(cfg.step);
      input.value = String(paramDefault(key));
      input.dataset.key = key;
      input.title = cfg.hint || '';
      input.setAttribute('aria-label', cfg.label);

      input.addEventListener('input', () => {
        const item = activeItem();
        if (!item) return;
        const value = Number(input.value);
        item.params[key] = value;
        item.presetId = detectPreset(item);
        updateSliderVisual(key, value);
        updatePresetUI();
        updateStatusUI();
        syncShapedWaveformIfNeeded();
      });

      sliderEls.set(key, { input, valueEl });
      row.append(top, input);
      if (key === SPEED_KEY) {
        const hint = document.createElement('p');
        hint.className = 'field-hint speed-hint';
        hint.id = 'speedHint';
        row.append(hint);
        els.speedHint = hint;
      }
      section.append(row);
    });

    els.sliderGroups.append(section);
  });
}

function updateSliderVisual(key, value) {
  const cfg = PARAM_CONFIG[key];
  const refs = sliderEls.get(key);
  if (!refs) return;
  refs.input.value = String(value);
  refs.valueEl.textContent = cfg.format(value);
  refs.valueEl.dataset.zero = Math.abs(value - paramDefault(key)) < 0.0001 ? 'true' : 'false';
  const pct = clamp(((value - cfg.min) / (cfg.max - cfg.min)) * 100, 0, 100);
  const origin = Number.isFinite(cfg.origin) ? cfg.origin : (cfg.bipolar ? (cfg.min + cfg.max) / 2 : cfg.min);
  const originPct = clamp(((origin - cfg.min) / (cfg.max - cfg.min)) * 100, 0, 100);
  const start = Math.min(originPct, pct);
  const end = Math.max(originPct, pct);
  refs.input.style.setProperty('--fill-start', `${start}%`);
  refs.input.style.setProperty('--fill-end', `${end}%`);
  refs.input.setAttribute('aria-valuetext', cfg.format(value));
  if (key === SPEED_KEY) updateSpeedHint();
}

function updateSpeedHint() {
  const hint = els.speedHint;
  if (!hint) return;
  const item = activeItem();
  if (!item) {
    hint.textContent = '调速 0.1×–3.0×；输出时长随速度变化，音高与音色保持不变。';
    return;
  }
  const source = Number(item.meta && item.meta.duration) || 0;
  const speed = clamp(paramValue(item, SPEED_KEY), 0.1, 3);
  const label = PARAM_CONFIG.speed.format(speed);
  hint.textContent = Math.abs(speed - 1) < 0.0001
    ? `调速 0.1×–3.0×；${label} 保持原时长 ${formatTime(source)}。`
    : `当前 ${label}；原时长 ${formatTime(source)} → 预计 ${formatTime(source / speed)}。`;
}

function updatePresetUI() {
  const item = activeItem();
  const pid = item ? item.presetId : null;
  presetButtons.forEach((button, id) => {
    const active = id === pid;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  if (!item) {
    els.presetHint.textContent = '选择起点';
    return;
  }
  const preset = PRESETS.find((entry) => entry.id === pid);
  els.presetHint.textContent = preset ? preset.desc : '手动微调 · 自定义';
}

function updateLoudnessHint() {
  const item = activeItem();
  els.loudnessHint.textContent = item && item.loudness === 'norm16'
    ? '统一到 -16 LUFS 并限制峰值，适合播客、视频与成片交付。'
    : '保持原音频的整体响度，只改变音色与速度。';
}

/* ————— queue and status rendering ————— */
function renderQueue() {
  const scrollTop = els.queueList.scrollTop;
  els.queueList.replaceChildren();
  els.queueCount.textContent = String(state.order.length);
  els.queueEmpty.hidden = state.order.length > 0;

  state.order.forEach((id, index) => {
    const item = state.items.get(id);
    if (!item) return;
    const status = statusFor(item);
    const row = document.createElement('li');
    row.className = `queue-item${id === state.activeId ? ' active' : ''}`;
    row.dataset.id = id;
    row.dataset.status = status.key;

    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'queue-select';
    select.setAttribute('aria-label', `选择 ${item.name}`);
    if (id === state.activeId) select.setAttribute('aria-current', 'true');

    const number = document.createElement('span');
    number.className = 'queue-index';
    number.textContent = String(index + 1).padStart(2, '0');

    const main = document.createElement('span');
    main.className = 'queue-main';
    const name = document.createElement('span');
    name.className = 'queue-name';
    name.textContent = item.name;
    const meta = document.createElement('span');
    meta.className = 'queue-meta';
    const dot = document.createElement('span');
    dot.className = 'queue-status';
    const duration = document.createElement('span');
    duration.textContent = formatTime(item.meta.duration);
    const statusText = document.createElement('span');
    statusText.className = 'queue-status-text';
    statusText.textContent = status.label;
    meta.append(dot, duration, statusText);
    main.append(name, meta);
    select.append(number, main);
    select.addEventListener('click', () => selectItem(id));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'queue-remove';
    remove.setAttribute('aria-label', `移除 ${item.name}`);
    const removeIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const removeUse = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    removeUse.setAttribute('href', '#i-trash');
    removeIcon.append(removeUse);
    remove.append(removeIcon);
    remove.addEventListener('click', () => removeItem(id));

    row.append(select, remove);
    els.queueList.append(row);
  });

  els.queueList.scrollTop = scrollTop;
  updateActionButtons();
}

function updateStatusUI() {
  const active = activeItem();
  state.order.forEach((id) => {
    const item = state.items.get(id);
    if (!item) return;
    const status = statusFor(item);
    const row = els.queueList.querySelector(`.queue-item[data-id="${id}"]`);
    if (row) {
      row.dataset.status = status.key;
      const label = row.querySelector('.queue-status-text');
      if (label) label.textContent = status.label;
    }
  });
  if (active) {
    const status = statusFor(active);
    els.itemStatus.dataset.status = status.key;
    els.itemStatus.textContent = status.label;
  }
  updateActionButtons();
  updateStaleHint();
  updateWaveHint();
}

function updateActionButtons() {
  const item = activeItem();
  const hasItem = Boolean(item);
  const engineOk = state.engineReady;

  els.previewBtn.disabled = !hasItem || !engineOk || Boolean(item && item.previewBusy);
  els.previewBtn.classList.toggle('is-loading', Boolean(item && item.previewBusy));
  const previewLabel = els.previewBtn.querySelector('span');
  if (previewLabel) previewLabel.textContent = item && item.previewBusy ? '塑形中…' : '试听重塑';

  els.exportBtn.disabled = !hasItem || !engineOk || Boolean(item && item.exportBusy);
  els.exportBtn.classList.toggle('is-loading', Boolean(item && item.exportBusy));
  const exportLabel = els.exportBtn.querySelector('span');
  if (exportLabel) exportLabel.textContent = item && item.exportBusy ? '导出中…' : '导出音色';

  els.applyAllBtn.disabled = !hasItem || !engineOk || state.order.length < 2;
  els.resetBtn.disabled = !hasItem;

  els.addBtn.disabled = state.uploading;
  els.addBtn.classList.toggle('is-loading', state.uploading);
  const addLabel = els.addBtn.querySelector('span');
  if (addLabel) addLabel.textContent = state.uploading ? '导入中…' : '添加音频';

  els.batchBtn.disabled = state.order.length === 0 || !engineOk;
  els.batchBtn.classList.toggle('is-loading', state.batchActive);
  const batchLabel = els.batchBtn.querySelector('span');
  if (batchLabel) {
    if (state.batchActive && state.batchJob) {
      batchLabel.textContent = `批量处理中 ${state.batchJob.done || 0}/${state.batchJob.total || 0}`;
    } else if (state.batchActive) {
      batchLabel.textContent = '批量处理中';
    } else {
      batchLabel.textContent = '批量导出 ZIP';
    }
  }
}

function updateStaleHint() {
  const item = activeItem();
  const stale = Boolean(item && item.preview && !isPreviewFresh(item));
  els.staleHint.hidden = !stale;
  els.audioNote.hidden = stale;
}

function updateWaveHint() {
  const item = activeItem();
  if (!item) {
    els.waveHint.textContent = '试听后会出现重塑波形';
    return;
  }
  const shapedUrl = getShapedUrl(item);
  const shapedReady = shapedUrl && state.player.peaksShapedUrl === shapedUrl && state.player.peaksShaped;
  if (shapedReady) {
    els.waveHint.textContent = Math.abs(paramValue(item, SPEED_KEY) - 1) >= 0.001
      ? '叠加对比（时长不同）· 琥珀原声 / 青色重塑'
      : '叠加对比 · 琥珀原声 / 青色重塑';
  } else if (shapedUrl && state.player.waveShapedFailed) {
    els.waveHint.textContent = '重塑波形暂时无法显示';
  } else if (shapedUrl) {
    els.waveHint.textContent = '正在绘制重塑波形…';
  } else if (item.preview && !isPreviewFresh(item)) {
    els.waveHint.textContent = '重塑波形待刷新';
  } else {
    els.waveHint.textContent = '试听后会出现重塑波形';
  }
}

function renderFileMeta(item) {
  els.fileMeta.replaceChildren();
  if (!item) return;
  const meta = item.meta || {};
  const ext = (item.name.split('.').pop() || '').toUpperCase();
  const rate = meta.sample_rate ? `${Number((meta.sample_rate / 1000).toFixed(1))} kHz` : '';
  const channels = meta.channels === 1 ? '单声道' : meta.channels === 2 ? '立体声' : meta.channels ? `${meta.channels} 声道` : '';
  const codec = (meta.codec || ext || 'AUDIO').toUpperCase();
  [formatTime(meta.duration), rate, channels, codec].filter(Boolean).forEach((label) => {
    const badge = document.createElement('span');
    badge.className = 'meta-badge';
    badge.textContent = label;
    els.fileMeta.append(badge);
  });
}

/* ————— panel sync ————— */
function syncPanel() {
  const item = activeItem();
  const has = Boolean(item);
  els.workspace.classList.toggle('no-file', !has);
  els.workspace.classList.toggle('has-file', has);
  els.shapePanel.classList.toggle('disabled', !has);
  els.panelVeil.hidden = has;
  els.emptyState.hidden = has;
  els.playerArea.hidden = !has;

  if (!has) {
    els.fileName.textContent = '—';
    els.fileMeta.replaceChildren();
    els.itemStatus.textContent = '未塑形';
    delete els.itemStatus.dataset.status;
    els.formatSelect.value = 'wav24';
    els.loudnessSelect.value = 'match';
    updateLoudnessHint();
    PARAM_KEYS.forEach((key) => updateSliderVisual(key, paramDefault(key)));
    updatePresetUI();
    updateActionButtons();
    updateStaleHint();
    updateWaveHint();
    return;
  }

  els.fileName.textContent = item.name;
  renderFileMeta(item);
  els.formatSelect.value = item.format;
  els.loudnessSelect.value = item.loudness;
  updateLoudnessHint();
  PARAM_KEYS.forEach((key) => updateSliderVisual(key, paramValue(item, key)));
  updatePresetUI();
  updateAB();
  updateStatusUI();
}

/* ————— waveform ————— */
function getAudioContext() {
  if (!audioContext) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) throw new Error('no-audio-context');
    audioContext = new Ctor();
  }
  return audioContext;
}

function computePeaks(buffer, bins = 1600) {
  const channels = Math.min(buffer.numberOfChannels, 2);
  const data = [];
  for (let c = 0; c < channels; c += 1) data.push(buffer.getChannelData(c));
  const length = buffer.length;
  const peaks = new Float32Array(bins);
  if (!length) return peaks;

  for (let i = 0; i < bins; i += 1) {
    const start = Math.floor((i * length) / bins);
    const end = Math.max(start + 1, Math.floor(((i + 1) * length) / bins));
    const stride = Math.max(1, Math.floor((end - start) / 96));
    let peak = 0;
    for (let c = 0; c < data.length; c += 1) {
      const channel = data[c];
      for (let j = start; j < end; j += stride) {
        const value = Math.abs(channel[j]);
        if (value > peak) peak = value;
      }
    }
    peaks[i] = peak;
  }

  let maxPeak = 0;
  for (let i = 0; i < bins; i += 1) if (peaks[i] > maxPeak) maxPeak = peaks[i];
  if (maxPeak > 1e-5) {
    for (let i = 0; i < bins; i += 1) peaks[i] = Math.min(1, peaks[i] / maxPeak);
  }
  return peaks;
}

async function getWavePeaks(url, size = 0) {
  if (wavePeaks.has(url)) return wavePeaks.get(url);
  if (size && size > MAX_WAVE_BYTES) {
    const error = new Error('too-large');
    error.code = 'too-large';
    throw error;
  }
  if (waveRequests.has(url)) return waveRequests.get(url);
  const request = (async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('wave-fetch-failed');
    const buffer = await response.arrayBuffer();
    const ctx = getAudioContext();
    const decoded = await ctx.decodeAudioData(buffer);
    const peaks = computePeaks(decoded);
    wavePeaks.set(url, peaks);
    return peaks;
  })();
  waveRequests.set(url, request);
  try {
    return await request;
  } finally {
    waveRequests.delete(url);
  }
}

function clearWaveformState() {
  state.player.waveToken += 1;
  state.player.peaksOriginal = null;
  state.player.peaksShaped = null;
  state.player.peaksShapedUrl = null;
  state.player.peaksItemId = null;
  state.player.waveShapedFailed = false;
  if (els.waveCanvas) {
    const ctx = els.waveCanvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, els.waveCanvas.width, els.waveCanvas.height);
  }
}

async function refreshWaveforms() {
  const item = activeItem();
  if (!item) {
    clearWaveformState();
    return;
  }
  const token = ++state.player.waveToken;
  const origUrl = item.url;
  const shapedUrl = getShapedUrl(item);

  state.player.peaksItemId = item.id;
  state.player.waveShapedFailed = false;
  state.player.peaksOriginal = wavePeaks.get(origUrl) || null;
  if (shapedUrl && wavePeaks.has(shapedUrl)) {
    state.player.peaksShaped = wavePeaks.get(shapedUrl);
    state.player.peaksShapedUrl = shapedUrl;
  } else {
    state.player.peaksShaped = null;
    state.player.peaksShapedUrl = null;
  }

  if (!state.player.peaksOriginal) {
    els.waveMessage.hidden = false;
    els.waveMessage.textContent = '读取波形…';
  } else {
    els.waveMessage.hidden = true;
  }
  updateWaveHint();
  drawWaveform();

  const originalRequest = getWavePeaks(origUrl, item.size).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  const shapedRequest = shapedUrl
    ? getWavePeaks(shapedUrl, 0).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    )
    : Promise.resolve(null);

  const [originalResult, shapedResult] = await Promise.all([originalRequest, shapedRequest]);
  if (token !== state.player.waveToken || activeItem() !== item) return;

  if (originalResult.ok) {
    state.player.peaksOriginal = originalResult.value;
    els.waveMessage.hidden = true;
  } else {
    state.player.peaksOriginal = null;
    els.waveMessage.hidden = false;
    els.waveMessage.textContent = originalResult.error && originalResult.error.code === 'too-large'
      ? '文件较大，已跳过波形绘制'
      : '这段音频的波形暂时无法显示';
  }

  if (shapedUrl && shapedResult) {
    if (shapedResult.ok) {
      state.player.peaksShaped = shapedResult.value;
      state.player.peaksShapedUrl = shapedUrl;
    } else {
      state.player.peaksShaped = null;
      state.player.peaksShapedUrl = null;
      state.player.waveShapedFailed = true;
    }
  } else {
    state.player.peaksShaped = null;
    state.player.peaksShapedUrl = null;
  }

  updateWaveHint();
  drawWaveform();
}

function syncShapedWaveformIfNeeded() {
  const item = activeItem();
  if (!item) return;
  const wanted = getShapedUrl(item);
  if (!wanted) {
    if (state.player.peaksShaped || state.player.peaksShapedUrl) {
      state.player.peaksShaped = null;
      state.player.peaksShapedUrl = null;
      updateWaveHint();
      drawWaveform();
    } else {
      updateWaveHint();
    }
    return;
  }
  if (state.player.peaksShapedUrl === wanted && state.player.peaksShaped) return;
  refreshWaveforms();
}

function drawPeakLayer(ctx, peaks, width, height, colorEdge, colorCenter, lineWidth) {
  if (!peaks || !peaks.length) return;
  const bars = Math.max(8, Math.floor(width / 4));
  const center = height / 2;
  const amplitude = height * 0.4;
  const gradient = ctx.createLinearGradient(0, 0, width, 0);
  gradient.addColorStop(0, colorEdge);
  gradient.addColorStop(0.5, colorCenter);
  gradient.addColorStop(1, colorEdge);
  ctx.strokeStyle = gradient;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.beginPath();
  for (let i = 0; i < bars; i += 1) {
    const start = Math.floor((i * peaks.length) / bars);
    const end = Math.max(start + 1, Math.floor(((i + 1) * peaks.length) / bars));
    let peak = 0;
    for (let j = start; j < end; j += 1) if (peaks[j] > peak) peak = peaks[j];
    const half = Math.max(1, peak * amplitude);
    const x = ((i + 0.5) * width) / bars;
    ctx.moveTo(x, center - half);
    ctx.lineTo(x, center + half);
  }
  ctx.stroke();
}

function drawWaveform() {
  const canvas = els.waveCanvas;
  const wrap = els.waveWrap;
  if (!canvas || !wrap) return;
  const rect = wrap.getBoundingClientRect();
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (width <= 0 || height <= 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  if (state.player.peaksOriginal) {
    drawPeakLayer(
      ctx, state.player.peaksOriginal, width, height,
      'rgba(239, 183, 108, 0.2)', 'rgba(239, 183, 108, 0.72)', 2.3,
    );
  }
  if (state.player.peaksShaped) {
    drawPeakLayer(
      ctx, state.player.peaksShaped, width, height,
      'rgba(105, 227, 208, 0.32)', 'rgba(105, 227, 208, 0.98)', 1.35,
    );
  }
}

/* ————— player ————— */
function setPlayIcon(playing) {
  els.playIcon.setAttribute('href', playing ? '#i-pause' : '#i-play');
  els.playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
}

function playAudio() {
  const result = els.audio.play();
  if (result && typeof result.catch === 'function') {
    result.catch((err) => {
      if (!err || err.name === 'AbortError') return;
      if (err.name === 'NotAllowedError') {
        toast('浏览器拦截了自动播放，请再点一次播放按钮。', 'warn');
      } else {
        toast('无法播放这段音频，可能需要先导出为 WAV 或 MP3。', 'error');
      }
    });
  }
}

function switchAudioSource(url, { autoplay = false, preserveTime = false } = {}) {
  const audio = els.audio;
  const absolute = new URL(url, window.location.href).href;

  if (state.player.url === absolute && audio.readyState >= 1) {
    if (autoplay) playAudio();
    return Promise.resolve(true);
  }

  const token = ++state.player.loadToken;
  const targetTime = preserveTime && !audio.ended ? audio.currentTime : 0;
  audio.pause();
  audio.src = absolute;
  state.player.url = absolute;
  audio.load();

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      audio.removeEventListener('loadedmetadata', onLoaded);
      audio.removeEventListener('error', onError);
    };
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (token !== state.player.loadToken) {
        resolve(false);
        return;
      }
      if (!ok) {
        toast('浏览器无法播放这段音频，格式可能不受支持。', 'error');
        setPlayIcon(false);
        resolve(false);
        return;
      }
      const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      try {
        audio.currentTime = Math.min(targetTime, Math.max(0, duration - 0.01));
      } catch (_) { /* 浏览器还未完全可寻址 */ }
      updateProgress();
      if (autoplay) playAudio();
      resolve(true);
    };
    const onLoaded = () => finish(true);
    const onError = () => finish(false);
    audio.addEventListener('loadedmetadata', onLoaded, { once: true });
    audio.addEventListener('error', onError, { once: true });
    if (audio.readyState >= 1) window.setTimeout(() => finish(true), 0);
  });
}

function updateAB() {
  els.abButtons.forEach((button) => {
    const active = button.dataset.mode === state.player.mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function updateProgress() {
  const audio = els.audio;
  const item = activeItem();
  const duration = Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration
    : (item && item.meta && Number.isFinite(item.meta.duration) ? item.meta.duration : 0);
  const current = clamp(Number.isFinite(audio.currentTime) ? audio.currentTime : 0, 0, duration || 0);
  els.currentTime.textContent = formatTime(current);
  els.totalTime.textContent = formatTime(duration);
  const ratio = duration > 0 ? current / duration : 0;
  els.seekBar.value = String(Math.round(ratio * 1000));
  els.seekBar.style.setProperty('--fill', `${ratio * 100}%`);
  if (duration > 0 && state.player.url && item) {
    els.playhead.hidden = false;
    els.playhead.style.left = `${ratio * 100}%`;
  } else {
    els.playhead.hidden = true;
  }
}

function resetTransportUI(item) {
  els.currentTime.textContent = '00:00.0';
  els.totalTime.textContent = formatTime(item && item.meta ? item.meta.duration : 0);
  els.seekBar.value = '0';
  els.seekBar.style.setProperty('--fill', '0%');
  els.playhead.hidden = true;
  setPlayIcon(false);
}

function tickProgress() {
  updateProgress();
  if (!els.audio.paused) {
    rafId = window.requestAnimationFrame(tickProgress);
  } else {
    rafId = null;
  }
}

async function activateMode(mode, { autoplay = false } = {}) {
  const item = activeItem();
  if (!item) return false;

  if (mode === 'reshaped') {
    let url = getShapedUrl(item);
    if (!url) {
      const preview = await ensurePreview(item);
      if (!preview || activeItem() !== item) return false;
      url = getShapedUrl(item);
      if (!url) return false;
    }
    state.player.mode = 'reshaped';
    updateAB();
    return switchAudioSource(url, { autoplay, preserveTime: true });
  }

  state.player.mode = 'original';
  updateAB();
  return switchAudioSource(item.url, { autoplay, preserveTime: true });
}

/* ————— preview / export ————— */
async function ensurePreview(item) {
  if (!item || item.removed) return null;
  const key = previewKey(item);
  if (isPreviewFresh(item)) return item.preview;
  if (item.previewBusy) return item.previewPromise;
  if (!state.engineReady) {
    toast('引擎还没有就绪，暂时无法生成试听。', 'error');
    return null;
  }

  item.previewBusy = true;
  updateStatusUI();

  const promise = (async () => {
    const data = await apiJson('/api/process', {
      id: item.id,
      params: requestParams(item),
      format: item.format,
      preview: true,
    });
    return data;
  })();
  item.previewPromise = promise;

  try {
    const data = await promise;
    if (item.removed) return null;
    item.preview = {
      url: data.url,
      filename: data.filename,
      meta: data.meta,
      key,
    };
    if (activeItem() === item) {
      refreshWaveforms();
    }
    updateStatusUI();
    return item.preview;
  } catch (err) {
    if (!item.removed) toast(err.message || '试听生成失败。', 'error');
    return null;
  } finally {
    if (item.previewPromise === promise) {
      item.previewPromise = null;
      item.previewBusy = false;
      if (!item.removed) {
        updateStatusUI();
        syncShapedWaveformIfNeeded();
      }
    }
  }
}

function triggerDownload(url, filename) {
  const link = document.createElement('a');
  link.href = url;
  if (filename) link.setAttribute('download', filename);
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  window.setTimeout(() => link.remove(), 1000);
}

async function exportActive() {
  const item = activeItem();
  if (!item || item.exportBusy || !state.engineReady) return;

  const key = outputKey(item);
  item.exportBusy = true;
  updateStatusUI();

  try {
    const data = await apiJson('/api/process', {
      id: item.id,
      params: requestParams(item),
      format: item.format,
      preview: false,
    });
    if (item.removed) return;
    item.output = {
      url: data.url,
      downloadUrl: data.download_url,
      filename: data.filename,
      meta: data.meta,
      key,
    };
    triggerDownload(data.download_url, data.filename);
    toast(`已导出：${data.filename}`, 'success');
    if (activeItem() === item) refreshWaveforms();
  } catch (err) {
    if (!item.removed) toast(err.message || '导出失败，请稍后再试。', 'error');
  } finally {
    item.exportBusy = false;
    if (!item.removed) {
      updateStatusUI();
      syncShapedWaveformIfNeeded();
    }
  }
}

/* ————— queue actions ————— */
function resetItemSettings(item) {
  item.params = defaultParams();
  item.loudness = 'match';
  item.presetId = 'original';
}

async function selectItem(id) {
  if (!id || id === state.activeId) return;
  const item = state.items.get(id);
  if (!item) return;

  state.activeId = id;
  els.audio.pause();
  state.player.mode = 'original';
  state.player.url = null;
  setPlayIcon(false);
  resetTransportUI(item);

  clearWaveformState();
  els.waveMessage.hidden = false;
  els.waveMessage.textContent = '读取波形…';

  syncPanel();
  renderQueue();
  updateAB();
  switchAudioSource(item.url, { autoplay: false, preserveTime: false });
  refreshWaveforms();
}

function addItem(data) {
  const item = {
    id: data.id,
    name: data.name,
    url: data.url,
    meta: data.meta || {},
    size: Number(data.size) || 0,
    params: defaultParams(),
    loudness: 'match',
    format: 'wav24',
    presetId: 'original',
    preview: null,
    previewPromise: null,
    previewBusy: false,
    output: null,
    exportBusy: false,
    removed: false,
  };
  state.items.set(item.id, item);
  state.order.push(item.id);
  const wasEmpty = !state.activeId;
  renderQueue();
  if (wasEmpty) {
    selectItem(item.id);
  } else {
    updateStatusUI();
  }
}

function isAllowedFile(file) {
  const ext = `.${(file.name.split('.').pop() || '').toLowerCase()}`;
  return SUPPORTED_EXT.has(ext) && file.size > 0 && file.size <= MAX_UPLOAD_BYTES;
}

async function uploadOne(file) {
  const data = await apiFetch(`/api/upload?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  addItem(data);
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []).filter((file) => file && file.name);
  if (!files.length) return;
  if (state.uploading) {
    toast('正在导入上一批音频，请稍候。', 'warn');
    return;
  }

  const allowed = files.filter(isAllowedFile);
  const ignored = files.length - allowed.length;
  if (!allowed.length) {
    toast('没有可添加的音频：仅支持常见音频格式，单个文件不超过 500 MB。', 'error');
    return;
  }

  state.uploading = true;
  updateActionButtons();
  const progressToast = toast(`正在导入 ${allowed.length} 段音频…`, 'info', null, { timeout: 12000 });
  let ok = 0;
  const errors = [];
  try {
    for (const file of allowed) {
      try {
        await uploadOne(file);
        ok += 1;
      } catch (err) {
        errors.push(`${file.name}：${err.message}`);
      }
    }
  } finally {
    progressToast.dismiss();
    state.uploading = false;
    updateActionButtons();
  }

  if (ok > 0) {
    toast(
      `已添加 ${ok} 段音频${ignored > 0 ? `，忽略 ${ignored} 个不支持或过大的文件` : ''}`,
      'success',
    );
  }
  if (errors.length) {
    const extra = errors.length > 1 ? ` 等 ${errors.length} 个文件失败` : '';
    toast(`${errors[0]}${extra}`, 'error', null, { timeout: 6500 });
  }
}

async function removeItem(id) {
  if (state.batchActive) {
    toast('批量处理还在进行，完成后就可以移除素材了。', 'warn');
    return;
  }
  const item = state.items.get(id);
  if (!item) return;
  const index = state.order.indexOf(id);
  const wasActive = id === state.activeId;
  item.removed = true;
  state.items.delete(id);
  state.order = state.order.filter((entry) => entry !== id);

  if (wasActive) {
    els.audio.pause();
    els.audio.removeAttribute('src');
    els.audio.load();
    state.player.url = null;
    state.player.mode = 'original';
    state.player.loadToken += 1;
    state.activeId = null;
    clearWaveformState();
    resetTransportUI(null);
    els.audioNote.hidden = false;
  }

  try {
    await apiJson('/api/remove', { id });
  } catch (_) { /* 素材已经从界面移除，服务端清理失败不会影响当前操作 */ }

  if (wasActive) {
    const nextId = state.order[Math.min(Math.max(index, 0), state.order.length - 1)] || null;
    state.activeId = null;
    if (nextId) {
      selectItem(nextId);
    } else {
      syncPanel();
      renderQueue();
    }
  } else {
    renderQueue();
    updateStatusUI();
    syncPanel();
  }
}

/* ————— batch ————— */
function resetBatchDialog() {
  els.batchSummary.textContent = '正在准备…';
  els.batchBar.style.width = '0%';
  els.batchProgressTrack.setAttribute('aria-valuenow', '0');
  els.batchList.replaceChildren();
  els.batchError.hidden = true;
  els.batchError.textContent = '';
  els.batchDownload.hidden = true;
  els.batchDownload.removeAttribute('href');
  els.batchDownload.removeAttribute('download');
  els.batchBackground.hidden = false;
  els.batchBackground.disabled = false;
  els.batchBackground.textContent = '放到后台继续';
}

function openBatchDialog() {
  if (!els.batchDialog.open) els.batchDialog.showModal();
}

function batchItemLabel(status) {
  switch (status) {
    case 'queued': return '等待';
    case 'processing': return '处理中';
    case 'done': return '完成';
    case 'error': return '失败';
    default: return '';
  }
}

function renderBatch(job) {
  if (!job) return;
  const total = job.total || 0;
  const done = job.done || 0;
  const failed = job.failed || 0;
  const pct = job.status === 'done' || job.status === 'zipping'
    ? 100
    : total > 0 ? clamp(Math.round((done / total) * 100), 0, 99) : 0;

  els.batchBar.style.width = `${pct}%`;
  els.batchProgressTrack.setAttribute('aria-valuenow', String(pct));

  if (job.status === 'running') {
    els.batchSummary.textContent = job.current
      ? `正在重塑 · ${job.current}（已完成 ${done}/${total}）`
      : `正在准备音频（${total} 段）…`;
  } else if (job.status === 'zipping') {
    els.batchSummary.textContent = '正在把成品打包成一个 ZIP…';
  } else if (job.status === 'done') {
    const success = total - failed;
    els.batchSummary.textContent = failed > 0
      ? `批量完成：${success} 段成功，${failed} 段失败，成功部分已打包成 ZIP。`
      : `全部完成：${success} 段音频已打成一个 ZIP。`;
  } else if (job.status === 'error') {
    els.batchSummary.textContent = '批量处理没有完成。';
  } else {
    els.batchSummary.textContent = '正在准备…';
  }

  els.batchList.replaceChildren();
  (job.items || []).forEach((entry) => {
    const row = document.createElement('li');
    row.className = 'batch-item';
    row.dataset.status = entry.status || 'queued';
    if (entry.error) row.title = entry.error;

    const name = document.createElement('span');
    name.className = 'batch-item-name';
    name.textContent = entry.name;
    const status = document.createElement('span');
    status.className = 'batch-item-status';
    const dot = document.createElement('span');
    dot.className = 'batch-dot';
    const label = document.createElement('span');
    label.textContent = batchItemLabel(entry.status || 'queued');
    status.append(dot, label);
    row.append(name, status);
    els.batchList.append(row);
  });

  if (job.error) {
    els.batchError.hidden = false;
    els.batchError.textContent = job.error;
  } else if (job.status === 'done' && failed > 0) {
    els.batchError.hidden = false;
    els.batchError.textContent = `${failed} 段音频处理失败，已跳过并仍打包成功的部分。`;
  } else {
    els.batchError.hidden = true;
    els.batchError.textContent = '';
  }

  if (job.status === 'done' && job.download_url) {
    els.batchDownload.href = job.download_url;
    els.batchDownload.setAttribute('download', job.filename || '音色工坊_批量重塑.zip');
    els.batchDownload.hidden = false;
    els.batchBackground.hidden = false;
    els.batchBackground.textContent = '关闭';
  } else if (job.status === 'error') {
    els.batchDownload.hidden = true;
    els.batchBackground.hidden = false;
    els.batchBackground.textContent = '关闭';
  } else {
    els.batchDownload.hidden = true;
    els.batchBackground.hidden = false;
    els.batchBackground.textContent = '放到后台继续';
  }

  updateActionButtons();
}

async function pollBatch(jobId) {
  while (state.batchActive && state.batchJob && state.batchJob.id === jobId) {
    let job;
    try {
      job = await apiFetch(`/api/batch/status?job=${encodeURIComponent(jobId)}`);
    } catch (err) {
      state.batchActive = false;
      renderBatch({ ...state.batchJob, status: 'error', error: err.message });
      toast(err.message || '批量任务查询失败。', 'error');
      updateActionButtons();
      updateStatusUI();
      return;
    }
    if (!state.batchActive || !state.batchJob || state.batchJob.id !== jobId) return;
    state.batchJob = job;
    renderBatch(job);

    if (job.status === 'done' || job.status === 'error') {
      state.batchActive = false;
      updateActionButtons();
      updateStatusUI();
      if (job.status === 'done') {
        if (state.batchToast) state.batchToast.dismiss();
        const failed = job.failed || 0;
        const action = job.download_url
          ? { label: '下载 ZIP', href: job.download_url, download: job.filename }
          : null;
        state.batchToast = toast(
          failed > 0 ? `批量完成，${failed} 段失败，成功部分已打包。` : '批量重塑完成，ZIP 已经打包好。',
          failed > 0 ? 'warn' : 'success',
          action,
          { sticky: true },
        );
      }
      return;
    }
    await sleep(650);
  }
}

async function startBatch() {
  if (!state.engineReady) {
    toast('引擎还没有就绪，暂时无法批量导出。', 'error');
    return;
  }
  if (state.batchActive) {
    openBatchDialog();
    if (state.batchJob) renderBatch(state.batchJob);
    return;
  }
  if (!state.order.length) return;

  const batchItems = state.order.map((id) => {
    const item = state.items.get(id);
    return { id: item.id, name: item.name, params: requestParams(item), format: item.format };
  });

  if (state.batchToast) {
    state.batchToast.dismiss();
    state.batchToast = null;
  }
  resetBatchDialog();
  state.batchActive = true;
  state.batchJob = {
    id: null,
    status: 'running',
    total: batchItems.length,
    done: 0,
    current: '',
    error: null,
    failed: 0,
    items: batchItems.map((entry) => ({ name: entry.name, status: 'queued', error: null })),
  };
  renderBatch(state.batchJob);
  updateActionButtons();
  updateStatusUI();
  openBatchDialog();

  try {
    const response = await apiJson('/api/batch', {
      items: batchItems.map((entry) => ({ id: entry.id, params: entry.params, format: entry.format })),
    });
    if (!state.batchActive) return;
    state.batchJob = {
      ...state.batchJob,
      id: response.job_id,
      total: response.total || batchItems.length,
    };
    renderBatch(state.batchJob);
    pollBatch(response.job_id);
  } catch (err) {
    state.batchActive = false;
    state.batchJob = null;
    toast(err.message || '批量处理启动失败。', 'error');
    if (els.batchDialog.open) els.batchDialog.close();
    updateActionButtons();
    updateStatusUI();
  }
}

/* ————— event wiring ————— */
function bindAudioEvents() {
  const audio = els.audio;
  audio.addEventListener('play', () => {
    setPlayIcon(true);
    if (!rafId) rafId = window.requestAnimationFrame(tickProgress);
  });
  audio.addEventListener('pause', () => {
    setPlayIcon(false);
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    updateProgress();
  });
  audio.addEventListener('ended', () => {
    setPlayIcon(false);
    updateProgress();
  });
  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('durationchange', updateProgress);
  audio.addEventListener('loadedmetadata', updateProgress);
  audio.addEventListener('error', () => {
    setPlayIcon(false);
  });

  els.seekBar.addEventListener('input', () => {
    const audioEl = els.audio;
    const duration = audioEl.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const ratio = Number(els.seekBar.value) / 1000;
    try { audioEl.currentTime = ratio * duration; } catch (_) { /* ignore */ }
    updateProgress();
  });
}

function bindPlayerButtons() {
  els.playBtn.addEventListener('click', async () => {
    const item = activeItem();
    if (!item) return;
    const audioEl = els.audio;
    if (!audioEl.paused) {
      audioEl.pause();
      return;
    }
    if (state.player.mode === 'reshaped') {
      let url = getShapedUrl(item);
      if (!url) {
        const preview = await ensurePreview(item);
        if (!preview || activeItem() !== item) return;
        url = getShapedUrl(item);
        if (!url) return;
      }
      state.player.mode = 'reshaped';
      updateAB();
      await switchAudioSource(url, { autoplay: true, preserveTime: true });
    } else {
      state.player.mode = 'original';
      updateAB();
      await switchAudioSource(item.url, { autoplay: true, preserveTime: true });
    }
  });

  els.abButtons.forEach((button) => {
    button.addEventListener('click', async () => {
      const item = activeItem();
      if (!item) return;
      const mode = button.dataset.mode;
      const wasPlaying = !els.audio.paused;
      await activateMode(mode, { autoplay: wasPlaying });
    });
  });

  els.previewBtn.addEventListener('click', async () => {
    const item = activeItem();
    if (!item || item.previewBusy) return;
    await activateMode('reshaped', { autoplay: true });
  });

  els.exportBtn.addEventListener('click', exportActive);

  els.applyAllBtn.addEventListener('click', () => {
    const source = activeItem();
    if (!source) return;
    state.order.forEach((id) => {
      const item = state.items.get(id);
      if (item.id === source.id) return;
      item.params = { ...source.params };
      item.loudness = source.loudness;
      item.format = source.format;
      item.presetId = source.presetId;
    });
    renderQueue();
    updateStatusUI();
    syncShapedWaveformIfNeeded();
    updateSpeedHint();
    toast(`已把当前音色与速度设置应用到全部 ${state.order.length} 段音频。`, 'success');
  });
}

function bindPanelEvents() {
  els.resetBtn.addEventListener('click', () => {
    const item = activeItem();
    if (!item) return;
    resetItemSettings(item);
    syncPanel();
    syncShapedWaveformIfNeeded();
  });

  els.formatSelect.addEventListener('change', () => {
    const item = activeItem();
    if (!item) return;
    item.format = els.formatSelect.value;
    updateStatusUI();
    syncShapedWaveformIfNeeded();
  });

  els.loudnessSelect.addEventListener('change', () => {
    const item = activeItem();
    if (!item) return;
    item.loudness = els.loudnessSelect.value;
    updateLoudnessHint();
    updateStatusUI();
    syncShapedWaveformIfNeeded();
  });
}

function bindUploadEvents() {
  const openPicker = () => {
    if (state.uploading) return;
    els.fileInput.click();
  };
  els.addBtn.addEventListener('click', openPicker);
  els.emptyState.addEventListener('click', openPicker);
  els.emptyState.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPicker();
    }
  });
  els.fileInput.addEventListener('change', () => {
    const files = Array.from(els.fileInput.files);
    els.fileInput.value = '';
    uploadFiles(files);
  });

  let dragDepth = 0;
  const droppedFiles = (transfer) => {
    if (!transfer) return [];
    const files = Array.from(transfer.files || []);
    if (files.length) return files;
    return Array.from(transfer.items || [])
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter(Boolean);
  };
  window.addEventListener('dragenter', (event) => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    dragDepth += 1;
    els.dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (event) => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (!event.dataTransfer) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.hidden = true;
  });
  window.addEventListener('drop', (event) => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    dragDepth = 0;
    els.dropOverlay.hidden = true;
    uploadFiles(droppedFiles(event.dataTransfer));
  });
  window.addEventListener('dragend', () => {
    dragDepth = 0;
    els.dropOverlay.hidden = true;
  });
}

function bindBatchEvents() {
  els.batchBtn.addEventListener('click', () => {
    if (state.batchActive) {
      openBatchDialog();
      if (state.batchJob) renderBatch(state.batchJob);
    } else {
      startBatch();
    }
  });
  els.batchClose.addEventListener('click', () => els.batchDialog.close());
  els.batchDialog.addEventListener('click', (event) => {
    if (event.target === els.batchDialog) els.batchDialog.close();
  });
  els.batchBackground.addEventListener('click', () => {
    els.batchDialog.close();
  });
}

async function checkHealth() {
  els.engineStatus.className = 'status-pill checking';
  els.engineStatusText.textContent = '检查引擎…';
  try {
    const info = await apiFetch('/api/health');
    if (info.ok) {
      state.engineReady = true;
      els.engineStatus.className = 'status-pill ready';
      els.engineStatusText.textContent = '引擎就绪';
      els.engineStatus.title = info.version || 'ffmpeg 就绪';
      els.engineAlert.hidden = true;
    } else {
      state.engineReady = false;
      els.engineStatus.className = 'status-pill error';
      els.engineStatusText.textContent = '引擎未就绪';
      els.engineStatus.title = info.error || 'ffmpeg 滤镜不完整';
      els.engineAlert.hidden = false;
      els.engineAlertTitle.textContent = info.error ? '还没有找到 ffmpeg' : 'ffmpeg 组件不完整';
      const missing = info.missing_filters && info.missing_filters.length
        ? `缺少滤镜：${info.missing_filters.join('、')}。`
        : '';
      els.engineAlertText.replaceChildren(document.createTextNode(
        `${missing}请先安装完整的 ffmpeg 并加入系统 PATH。Windows 可在终端运行 `,
      ));
      const code = document.createElement('code');
      code.textContent = 'winget install Gyan.FFmpeg';
      els.engineAlertText.append(code, document.createTextNode('，然后重新打开音色工坊。详见 README.md。'));
    }
  } catch (err) {
    state.engineReady = false;
    els.engineStatus.className = 'status-pill error';
    els.engineStatusText.textContent = '服务未连接';
    els.engineStatus.title = err.message || '';
    els.engineAlert.hidden = false;
    els.engineAlertTitle.textContent = '连接不到本地服务';
    els.engineAlertText.textContent = '请确认音色工坊的终端窗口仍在运行，然后刷新这个页面。';
  }
  updateActionButtons();
  updateStatusUI();
}

function init() {
  buildPresets();
  buildSliders();
  bindAudioEvents();
  bindPlayerButtons();
  bindPanelEvents();
  bindUploadEvents();
  bindBatchEvents();

  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(() => drawWaveform());
    observer.observe(els.waveWrap);
  } else {
    window.addEventListener('resize', () => drawWaveform());
  }

  syncPanel();
  renderQueue();
  checkHealth();
}

init();
