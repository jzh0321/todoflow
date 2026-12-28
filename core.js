/* TodoFlow core: pure data + crypto logic. Browser + Node (for tests). */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TodoCore = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';
  const STATUSES = ['todo', 'doing', 'done'];
  const DEFAULT_GROUPS = ['工作', '生活', '学习'];
  const PBKDF2_ITERATIONS = 210000;

  function uid() {
    if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function normalizeLink(link) {
    let s = String(link || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) {
      if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s)) s = 'https://' + s;
      else return '';
    }
    try { return new URL(s).href; } catch (e) { return ''; }
  }
  function normalizeTask(t) {
    if (!t || typeof t !== 'object' || !t.id) return null;
    const now = Date.now();
    return {
      id: String(t.id),
      title: String(t.title || '').trim(),
      note: String(t.note || ''),
      link: normalizeLink(t.link),
      status: STATUSES.includes(t.status) ? t.status : 'todo', // legacy 'later' lands in todo
      group: String(t.group || '').trim().slice(0, 20),
      priority: [0, 1, 2, 3].includes(t.priority) ? t.priority : 0, // 0 none 1 low 2 mid 3 high
      due: typeof t.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.due) ? t.due : '',
      tags: Array.isArray(t.tags) ? [...new Set(t.tags.map(x => String(x).trim()).filter(Boolean))].slice(0, 12) : [],
      order: Number.isFinite(t.order) ? t.order : now,
      createdAt: Number.isFinite(t.createdAt) ? t.createdAt : now,
      updatedAt: Number.isFinite(t.updatedAt) ? t.updatedAt : now,
      completedAt: Number.isFinite(t.completedAt) ? t.completedAt : null,
      deletedAt: Number.isFinite(t.deletedAt) ? t.deletedAt : null,
      demo: !!t.demo,
    };
  }

  /* Per-task last-write-wins merge. Tombstones (deletedAt) travel with the
     package so a delete on one device is not resurrected by another. */
  function mergeTasks(local, remote) {
    const byId = new Map();
    for (const list of [local || [], remote || []]) {
      for (const raw of list) {
        const t = normalizeTask(raw);
        if (!t) continue;
        const prev = byId.get(t.id);
        if (!prev || t.updatedAt > prev.updatedAt) byId.set(t.id, t);
      }
    }
    return [...byId.values()];
  }

  // removed: names the user renamed away or deleted; they stay gone even
  // though defaults would otherwise be re-added on every merge
  function mergeGroups(local, remote, removed) {
    const gone = new Set((removed || []).map(g => String(g || '').trim()));
    const out = [];
    for (const list of [DEFAULT_GROUPS, local || [], remote || []]) {
      for (const g of list) {
        const name = String(g || '').trim().slice(0, 20);
        if (name && !gone.has(name) && !out.includes(name)) out.push(name);
      }
    }
    return out.slice(0, 30);
  }
  function mergeRemovedGroups(local, remote) {
    const out = [];
    for (const list of [local || [], remote || []]) {
      for (const g of list) {
        const name = String(g || '').trim().slice(0, 20);
        if (name && !out.includes(name)) out.push(name);
      }
    }
    return out.slice(0, 60);
  }

  function visibleTasks(tasks) {
    return (tasks || []).filter(t => !t.deletedAt && t.title);
  }

  function sortTasks(tasks) {
    return [...tasks].sort((a, b) => (a.order - b.order) || (a.createdAt - b.createdAt));
  }

  /* Order value that lands between neighbours; renormalize when gaps vanish. */
  function orderBetween(before, after) {
    if (before == null && after == null) return Date.now();
    if (before == null) return after - 1024;
    if (after == null) return before + 1024;
    if (after - before < 1e-6) return null; // caller renormalizes the column
    return before + (after - before) / 2;
  }

  function renormalize(tasks) {
    const base = Date.now();
    return sortTasks(tasks).map((t, i) => ({ ...t, order: base + i * 1024 }));
  }

  /* Drop tombstones older than 90 days so the package stays small. */
  function pruneTombstones(tasks, now) {
    const cutoff = (now || Date.now()) - 90 * 24 * 3600 * 1000;
    return (tasks || []).filter(t => !(t.deletedAt && t.deletedAt < cutoff));
  }

  function tasksFingerprint(tasks) {
    const rows = (tasks || [])
      .map(t => [t.id, t.updatedAt, t.deletedAt || 0].join(':'))
      .sort();
    return rows.join('|');
  }

  /* ---- encryption: PBKDF2-SHA256 (210k) + AES-256-GCM, same recipe as 时衍 ---- */
  function b64encode(buf) {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function b64decode(str) {
    const s = atob(str);
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes;
  }

  async function deriveKey(passphrase, salt, iterations) {
    const material = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  async function encryptJson(obj, passphrase, format, extra) {
    if (!passphrase) throw new Error('未设置加密口令');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
    const plain = new TextEncoder().encode(JSON.stringify(obj));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
    return Object.assign({
      app: 'todoflow', format, v: 1, kdf: 'PBKDF2-SHA256',
      iterations: PBKDF2_ITERATIONS,
      salt: b64encode(salt), iv: b64encode(iv), cipher: b64encode(cipher),
    }, extra || {});
  }

  async function decryptJson(envelope, passphrase, format) {
    if (!envelope || envelope.format !== format) throw new Error('格式不对，不是 TodoFlow 加密内容');
    if (!passphrase) throw new Error('未设置加密口令');
    const key = await deriveKey(
      passphrase, b64decode(envelope.salt), envelope.iterations || PBKDF2_ITERATIONS);
    let plain;
    try {
      plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64decode(envelope.iv) }, key, b64decode(envelope.cipher));
    } catch (e) {
      throw new Error('解密失败：口令不对，或数据已损坏');
    }
    return JSON.parse(new TextDecoder().decode(plain));
  }

  async function encryptPackage(pkg, passphrase) {
    return encryptJson(pkg, passphrase, 'todoflow-enc',
      { updatedAt: pkg.exportedAt || Date.now(), deviceId: pkg.deviceId || '' });
  }

  async function decryptPackage(envelope, passphrase) {
    const pkg = await decryptJson(envelope, passphrase, 'todoflow-enc');
    if (!pkg || pkg.app !== 'todoflow' || !Array.isArray(pkg.tasks)) {
      throw new Error('加密包内容不完整');
    }
    return pkg;
  }

  /* WebDAV config as one copyable string: TFDAV2.<base64url>
     Same compact scheme as 时衍 SYDAV3: positional JSON array
     [url, user, pass, path?, auto?], https:// prefix and defaults omitted
     (default path, auto=true; auto=false writes 0 with "" path placeholder),
     raw-deflate compressed when shorter, marker byte 0x01 compressed /
     0x00 raw, Base64URL without padding. Not encrypted: it contains the
     WebDAV password, treat it as a password. Import accepts TFDAV2 only. */
  const DEFAULT_CONFIG_PATH = 'todoflow/todoflow.enc.json';
  function b64urlEncodeBytes(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecodeBytes(str) {
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - b64.length % 4) % 4));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  async function deflateRaw(bytes) {
    if (typeof CompressionStream === 'undefined') return null;
    try {
      const stream = new Blob([bytes]).stream()
        .pipeThrough(new CompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) { return null; }
  }
  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器不支持解压配置串，请换新版浏览器导入');
    }
    const stream = new Blob([bytes]).stream()
      .pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function encodeConfig(config) {
    const url = String((config && config.url) || '').trim();
    const user = String((config && config.user) || '').trim();
    if (!url || !user) throw new Error('地址和用户名都要填');
    const fields = [
      url.replace(/^https:\/\//i, ''),
      user,
      String(config.pass || ''),
    ];
    const path = String(config.path || '').trim();
    const auto = config.auto !== false;
    if (path && path !== DEFAULT_CONFIG_PATH) fields.push(path);
    else if (!auto) fields.push(''); // placeholder keeps auto position
    if (!auto) fields.push(0);
    const raw = new TextEncoder().encode(JSON.stringify(fields));
    const comp = await deflateRaw(raw);
    const useComp = comp && comp.length < raw.length;
    const body = new Uint8Array(1 + (useComp ? comp.length : raw.length));
    body[0] = useComp ? 1 : 0;
    body.set(useComp ? comp : raw, 1);
    return 'TFDAV2.' + b64urlEncodeBytes(body);
  }
  async function decodeConfig(text) {
    const raw = String(text || '').trim();
    const m = raw.match(/TFDAV2\.[A-Za-z0-9_-]+/);
    if (!m) throw new Error('不是 TodoFlow 配置串（应以 TFDAV2. 开头）');
    let fields;
    try {
      const body = b64urlDecodeBytes(m[0].slice('TFDAV2.'.length));
      const data = body[0] === 1 ? await inflateRaw(body.subarray(1)) : body.subarray(1);
      fields = JSON.parse(new TextDecoder().decode(data));
    } catch (e) {
      if (e && /不支持解压/.test(e.message)) throw e;
      throw new Error('配置串已损坏，复制时可能漏了字符');
    }
    if (!Array.isArray(fields) || !fields[0] || !fields[1]) {
      throw new Error('配置串内容不完整');
    }
    let url = String(fields[0]).trim();
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    return {
      url,
      user: String(fields[1]).trim(),
      pass: String(fields[2] || ''),
      path: String(fields[3] || '').trim() || DEFAULT_CONFIG_PATH,
      auto: fields[4] !== 0,
    };
  }

  /* Quick-add syntax: "交报告 #工作 !高 明天" -> title/tags/priority/due */
  function parseQuickAdd(text, today) {
    const base = today ? new Date(today + 'T00:00:00') : new Date();
    const fmt = d => {
      const p = n => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    };
    const addDays = n => { const d = new Date(base); d.setDate(d.getDate() + n); return fmt(d); };
    let title = ' ' + String(text || '') + ' ';
    let link = '';
    title = title.replace(/https?:\/\/[^\s]+/, m => { link = normalizeLink(m); return ' '; });
    const tags = [];
    let group = '';
    title = title.replace(/@([^\s@]+)/, (_, g) => { group = g; return ' '; });
    title = title.replace(/#([^\s#]+)/g, (_, tag) => { tags.push(tag); return ' '; });
    let priority = 0;
    title = title.replace(/!(高|中|低|3|2|1)(?=\s)/g, (_, p) => {
      priority = { '高': 3, '中': 2, '低': 1, '3': 3, '2': 2, '1': 1 }[p];
      return ' ';
    });
    let due = '';
    const dateWords = [
      [/今天|今日/, () => addDays(0)],
      [/明天|明日/, () => addDays(1)],
      [/后天/, () => addDays(2)],
      [/下周/, () => addDays(7)],
      [/(\d{1,2})月(\d{1,2})日/, m => {
        const y = base.getFullYear();
        let d = new Date(y, +m[1] - 1, +m[2]);
        if (fmt(d) < fmt(base)) d = new Date(y + 1, +m[1] - 1, +m[2]);
        return fmt(d);
      }],
      [/(\d{4}-\d{2}-\d{2})/, m => m[1]],
    ];
    for (const [re, fn] of dateWords) {
      const m = title.match(re);
      if (m) { due = fn(m); title = title.replace(re, ' '); break; }
    }
    return { title: title.replace(/\s+/g, ' ').trim(), tags, priority, due, group, link };
  }

  return {
    STATUSES, DEFAULT_GROUPS, PBKDF2_ITERATIONS, uid, normalizeTask, normalizeLink, mergeTasks, visibleTasks,
    sortTasks, mergeGroups, mergeRemovedGroups, orderBetween, renormalize, pruneTombstones, tasksFingerprint,
    encryptPackage, decryptPackage, encodeConfig, decodeConfig, DEFAULT_CONFIG_PATH, parseQuickAdd,
  };
});
