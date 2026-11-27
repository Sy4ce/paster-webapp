'use strict';

/* 投影加载器 — drop a .litematic, the server hands back its Base64, and the
   page cuts that string into chunks sized by the visitor. The upload itself is
   thrown away server-side, so changing the chunk size re-splits locally and
   never sends the file again. */

const MAX_SEGMENTS_FALLBACK = 16;

const els = {
  vitals: document.getElementById('vitals'),
  vitalsText: document.getElementById('vitalsText'),
  drop: document.getElementById('drop'),
  file: document.getElementById('file'),
  dropMain: document.getElementById('dropMain'),
  dropMeta: document.getElementById('dropMeta'),
  chars: document.getElementById('chars'),
  plan: document.getElementById('plan'),
  planFix: document.getElementById('planFix'),
  progress: document.getElementById('progress'),
  progressBar: document.getElementById('progressBar'),
  notice: document.getElementById('notice'),
  perf: document.getElementById('perf'),
  collect: document.getElementById('collect'),
  resultSummary: document.getElementById('resultSummary'),
  resultNotice: document.getElementById('resultNotice'),
  segments: document.getElementById('segments'),
  copyAll: document.getElementById('copyAll'),
  download: document.getElementById('download'),
};

const DEFAULT_DROP_MAIN = els.dropMain.textContent;

let limits = null;          // { maxFileBytes, maxSegments }
let busy = false;
let selectedFile = null;
let encoded = null;         // { name, size, base64 }
let rendered = [];          // chunks from the last successful render

/* ------------------------------------------------------------------ format */

function fmtBytes(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / 1048576).toFixed(bytes % 1048576 === 0 ? 0 : 1) + ' MiB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(bytes % 1024 === 0 ? 0 : 1) + ' KiB';
  return bytes + ' B';
}

function fmtInt(value) {
  return value.toLocaleString('en-US');
}

function maxSegments() {
  return limits && limits.maxSegments ? limits.maxSegments : MAX_SEGMENTS_FALLBACK;
}

/* Base64 is 4 characters per 3 bytes plus padding, so the final length is known
   before the upload starts — that is enough to preview the segment count. */
function base64LengthOf(byteCount) {
  return Math.ceil(byteCount / 3) * 4;
}

function currentChars() {
  const raw = els.chars.value.trim();
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function splitInto(text, size) {
  const chunks = [];
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push(text.slice(offset, offset + size));
  }
  return chunks;
}

function idleMeta() {
  return limits
    ? `支持 .litematic · 单文件 ≤ ${fmtBytes(limits.maxFileBytes)}`
    : '投影大小需 ≤ 1 MiB';
}

/* ------------------------------------------------------------------ status */

function setVitals(state, text) {
  els.vitals.dataset.state = state;
  els.vitalsText.textContent = text;
}

function showNotice(message) {
  els.notice.textContent = message;
  els.notice.hidden = false;
}

function clearNotice() {
  els.notice.hidden = true;
  els.notice.textContent = '';
}

function showResultNotice(message) {
  els.resultNotice.textContent = message;
  els.resultNotice.hidden = false;
}

function hideResultNotice() {
  els.resultNotice.hidden = true;
  els.resultNotice.textContent = '';
}

function setBusy(value) {
  busy = value;
  els.drop.classList.toggle('is-busy', value);
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    const body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/* The free tier unloads idle apps, so the very first request of the day can sit
   there for tens of seconds. Say so instead of looking broken. */
async function loadHealth() {
  try {
    const { ok, body } = await fetchJson('/api/health', 60000);
    if (!ok || !body || body.status !== 'ok') throw new Error('health unavailable');
    limits = body;
    setVitals('live', `单文件 ≤ ${fmtBytes(body.maxFileBytes)} · 上限 ${maxSegments()} 段`);
    if (!busy && !selectedFile) els.dropMeta.textContent = idleMeta();
    renderPlan();
  } catch {
    setVitals('waking', '正在唤醒服务器…');
    if (!busy && !selectedFile) els.dropMeta.textContent = '系统启动需要十几秒';
    setTimeout(loadHealth, 5000);
  }
}

/* -------------------------------------------------------- segment planning */

function renderPlan() {
  const chars = currentChars();
  const length = encoded
    ? encoded.base64.length
    : selectedFile
      ? base64LengthOf(selectedFile.size)
      : null;
  const cap = maxSegments();

  els.plan.classList.remove('is-bad');
  els.planFix.hidden = true;

  if (length === null) {
    els.plan.textContent = `最多 ${cap} 段 · 选择文件后预览分段`;
    return;
  }

  if (chars === null) {
    els.plan.textContent = '每段字符数需要是大于 0 的整数。';
    els.plan.classList.add('is-bad');
    return;
  }

  const count = Math.ceil(length / chars);
  if (count > cap) {
    const need = Math.ceil(length / cap);
    els.plan.textContent = `共 ${fmtInt(length)} 字符，按每段 ${fmtInt(chars)} 字符会拆成 ${fmtInt(count)} 段，超过 ${cap} 段上限；每段至少 ${fmtInt(need)} 字符。`;
    els.plan.classList.add('is-bad');
    els.planFix.textContent = `改为 ${fmtInt(need)} 字符/段`;
    els.planFix.dataset.chars = String(need);
    els.planFix.hidden = false;
    return;
  }

  els.plan.textContent = `Base64 共 ${fmtInt(length)} 字符 · 拆成 ${fmtInt(count)} 段（每段 ≤ ${fmtInt(chars)} 字符，上限 ${cap} 段）`;
}

/* ------------------------------------------------------------------ upload */

function convert(file) {
  if (!file || busy) return;

  clearNotice();
  els.drop.classList.remove('is-over');

  const name = file.name || '';
  if (!name.toLowerCase().endsWith('.litematic')) {
    showNotice('只支持 .litematic 投影文件。');
    return;
  }
  if (file.size === 0) {
    showNotice('这个文件是空的，换一个再试。');
    return;
  }
  const cap = limits && limits.maxFileBytes;
  if (cap && file.size > cap) {
    showNotice(`这个文件 ${fmtBytes(file.size)}，超过 ${fmtBytes(cap)} 上限。`);
    return;
  }

  selectedFile = file;
  encoded = null;
  rendered = [];
  els.perf.hidden = true;
  els.collect.hidden = true;
  els.segments.textContent = '';
  els.copyAll.disabled = true;
  els.download.disabled = true;
  hideResultNotice();

  const form = new FormData();
  form.append('file', file, file.name);

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/encode');
  xhr.responseType = 'json';

  setBusy(true);
  els.dropMain.textContent = `正在转换 ${name}`;
  els.dropMeta.textContent = `${fmtBytes(file.size)} · 0%`;
  els.progress.hidden = false;
  els.progressBar.style.width = '0%';
  renderPlan();

  xhr.upload.addEventListener('progress', (event) => {
    if (!event.lengthComputable) return;
    const percent = Math.round((event.loaded / event.total) * 100);
    els.progressBar.style.width = percent + '%';
    els.dropMeta.textContent = percent >= 100
      ? `${fmtBytes(file.size)} · 正在转换…`
      : `${fmtBytes(file.size)} · ${percent}%`;
  });

  xhr.addEventListener('load', () => {
    els.progress.hidden = true;
    els.progressBar.style.width = '0%';
    setBusy(false);

    const body = xhr.response;
    if (xhr.status === 200 && body && typeof body.base64 === 'string') {
      encoded = {
        name: typeof body.name === 'string' && body.name ? body.name : name,
        size: typeof body.size === 'number' ? body.size : file.size,
        base64: body.base64,
      };
      els.dropMain.textContent = encoded.name;
      els.dropMeta.textContent = `${fmtBytes(encoded.size)} · 点击更换文件`;
      renderPlan();
      renderSegments(true);
      return;
    }

    resetSelection();
    showNotice(messageFor(xhr.status, body));
  });

  xhr.addEventListener('error', () => {
    els.progress.hidden = true;
    els.progressBar.style.width = '0%';
    setBusy(false);
    resetSelection();
    showNotice('连接服务器失败，请稍后再试。');
  });

  xhr.send(form);
}

function resetSelection() {
  selectedFile = null;
  encoded = null;
  rendered = [];
  els.dropMain.textContent = DEFAULT_DROP_MAIN;
  els.dropMeta.textContent = idleMeta();
  els.perf.hidden = true;
  els.collect.hidden = true;
  els.segments.textContent = '';
  els.copyAll.disabled = true;
  els.download.disabled = true;
  hideResultNotice();
  renderPlan();
}

function messageFor(status, body) {
  if (body && typeof body.error === 'string') return body.error;
  if (status === 413) return '文件超过上限。';
  if (status === 400) return '没有收到有效的投影文件，请重新选择。';
  return `转换失败（HTTP ${status || '无响应'}）。稍后再试。`;
}

/* ------------------------------------------------------- segment rendering */

function renderSegments(reveal) {
  els.segments.textContent = '';
  rendered = [];
  els.copyAll.disabled = true;
  els.download.disabled = true;
  hideResultNotice();

  if (!encoded) {
    els.perf.hidden = true;
    els.collect.hidden = true;
    return;
  }

  els.perf.hidden = false;
  els.collect.hidden = false;
  if (reveal) {
    els.collect.classList.remove('is-in');
    void els.collect.offsetWidth;
    els.collect.classList.add('is-in');
  }

  const chars = currentChars();
  const cap = maxSegments();
  const total = encoded.base64.length;

  if (chars === null) {
    els.resultSummary.textContent = `${encoded.name} · Base64 ${fmtInt(total)} 字符`;
    showResultNotice('每段字符数无效，请填写大于 0 的整数。');
    return;
  }

  const count = Math.ceil(total / chars);
  if (count > cap) {
    els.resultSummary.textContent = `${encoded.name} · Base64 ${fmtInt(total)} 字符`;
    showResultNotice(`当前每段字符数会拆成 ${fmtInt(count)} 段，超过 ${cap} 段上限；请调大每段字符数。`);
    return;
  }

  const chunks = splitInto(encoded.base64, chars);
  rendered = chunks;

  els.resultSummary.textContent =
    `${encoded.name} · ${fmtBytes(encoded.size)} · Base64 ${fmtInt(total)} 字符 · ${fmtInt(chunks.length)} 段`;

  chunks.forEach((chunk, index) => {
    els.segments.append(buildSegmentRow(chunk, index + 1, chunks.length));
  });

  els.copyAll.disabled = false;
  els.download.disabled = false;

  if (reveal) {
    els.collect.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function buildSegmentRow(chunk, index, total) {
  const item = document.createElement('li');
  item.className = 'segment';

  const head = document.createElement('div');
  head.className = 'segment-head';

  const number = document.createElement('span');
  number.className = 'segment-no';
  number.textContent = String(index).padStart(2, '0');

  const meta = document.createElement('span');
  meta.className = 'segment-meta';
  meta.textContent = `${fmtInt(chunk.length)} 字符 · 第 ${fmtInt(index)} / ${fmtInt(total)} 段`;

  const copy = document.createElement('button');
  copy.className = 'button button--sm button--ghost';
  copy.type = 'button';
  copy.textContent = '复制';
  copy.setAttribute('aria-label', `复制第 ${index} 段`);
  copy.addEventListener('click', () => copyText(chunk, copy, '复制'));

  head.append(number, meta, copy);

  const preview = document.createElement('pre');
  preview.className = 'segment-preview';
  preview.textContent = previewOf(chunk);

  item.append(head, preview);
  return item;
}

function previewOf(chunk) {
  if (chunk.length <= 200) return chunk;
  return chunk.slice(0, 152) + '…' + chunk.slice(-32);
}

/* --------------------------------------------------------------- clipboard */

async function copyText(text, button, label) {
  try {
    await navigator.clipboard.writeText(text);
    clearNotice();
    flashButton(button, label);
  } catch {
    showNotice('复制失败，请用「下载 TXT」保存后手动复制。');
  }
}

function flashButton(button, label) {
  if (!button.dataset.label) button.dataset.label = label;
  button.textContent = '已复制';
  button.classList.add('is-done');
  clearTimeout(button.copyTimer);
  button.copyTimer = setTimeout(() => {
    button.textContent = button.dataset.label;
    button.classList.remove('is-done');
  }, 1600);
}

function downloadAll() {
  if (!encoded || rendered.length === 0) return;

  const stem = (encoded.name || 'projection')
    .replace(/\.litematic$/i, '')
    .replace(/[\\/:*?"<>|]/g, '_');
  const blob = new Blob([rendered.join('\n\n') + '\n'], { type: 'text/plain;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `${stem}-base64.txt`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

/* ------------------------------------------------------------------ wiring */

els.file.addEventListener('change', () => {
  const file = els.file.files && els.file.files[0];
  els.file.value = '';
  convert(file);
});

['dragenter', 'dragover'].forEach((type) => {
  els.drop.addEventListener(type, (event) => {
    event.preventDefault();
    if (!busy) els.drop.classList.add('is-over');
  });
});

['dragleave', 'dragend'].forEach((type) => {
  els.drop.addEventListener(type, () => els.drop.classList.remove('is-over'));
});

els.drop.addEventListener('drop', (event) => {
  event.preventDefault();
  els.drop.classList.remove('is-over');
  const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
  convert(file);
});

els.chars.addEventListener('input', () => {
  renderPlan();
  if (encoded) renderSegments(false);
});

els.planFix.addEventListener('click', () => {
  const value = els.planFix.dataset.chars;
  if (!value) return;
  els.chars.value = value;
  renderPlan();
  if (encoded) renderSegments(false);
});

els.copyAll.addEventListener('click', () => {
  if (encoded) copyText(encoded.base64, els.copyAll, '复制全部');
});

els.download.addEventListener('click', downloadAll);

loadHealth();
