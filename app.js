/* TodoFlow UI + WebDAV low-frequency sync. Data logic lives in core.js. */
(function () {
  'use strict';
  const C = window.TodoCore;
  const $ = s => document.querySelector(s);
  const STATUS_LABEL = { todo: '待办', doing: '进行中', done: '已完成' };
  const PRIORITY_LABEL = { 0: '无', 1: '低', 2: '中', 3: '高' };
  const STATUS_COLOR = { todo: '#f97316', doing: '#4f46e5', done: '#059669' };
  const PRIORITY_COLOR = { 0: '#9ca3af', 1: '#2563eb', 2: '#d97706', 3: '#dc2626' };
  const GROUP_COLOR = { '工作': '#2563eb', '生活': '#059669', '学习': '#ea580c', '': '#9ca3af' };
  const GROUP_PALETTE = ['#7c3aed', '#db2777', '#0891b2', '#65a30d', '#b45309', '#4f46e5'];
  function groupColor(g) {
    if (GROUP_COLOR[g]) return GROUP_COLOR[g];
    let h = 0; for (const ch of String(g)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return GROUP_PALETTE[h % GROUP_PALETTE.length];
  }
  const DATA_KEY = 'todoflow.data.v1';
  // built-in encryption key: everyone opens and uses directly, no passphrase;
  // data is still encrypted before upload, config export carries the same data
  const BUILTIN_KEY = 'todoflow-builtin-key-v1-7f3a9c51e8b24d06a1f5c9e37b820d64';
  const SETTINGS_KEY = 'todoflow.settings.v1';

  /* ---------------- state ---------------- */
  function load(key, fallback) {
    try { return Object.assign({}, fallback, JSON.parse(localStorage.getItem(key) || '{}')); }
    catch (e) { return { ...fallback }; }
  }
  let state = load(DATA_KEY, { tasks: [], groups: C.DEFAULT_GROUPS.slice(), removedGroups: [], dirty: false, lastSyncAt: 0, deviceId: '', seeded: false });
  state.removedGroups = C.mergeRemovedGroups(state.removedGroups, []);
  state.groups = C.mergeGroups(state.groups, [], state.removedGroups);
  if (!state.deviceId) state.deviceId = C.uid();
  state.tasks = (state.tasks || []).map(C.normalizeTask).filter(Boolean);
  let settings = load(SETTINGS_KEY, { url: '', user: '', pass: '', path: 'todoflow/todoflow.enc.json', auto: true, verified: false });
  settings.key = BUILTIN_KEY;
  let query = '';
  let showDone = localStorage.getItem('todoflow.showDone') !== '0';
  let groupFilter = localStorage.getItem('todoflow.groupFilter') || 'all'; // 'all' | '' (未分组) | group name
  if (groupFilter !== 'all' && groupFilter !== '' && !state.groups.includes(groupFilter)) groupFilter = 'all';
  function setGroupFilter(v) { groupFilter = v; localStorage.setItem('todoflow.groupFilter', v); }
  let syncBusy = false;
  let syncError = '';

  function save() { localStorage.setItem(DATA_KEY, JSON.stringify(state)); }
  function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
  function touch() { state.dirty = true; save(); renderSync(); }

  function fmtDate(d) {
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function todayStr(offset) { const d = new Date(); d.setDate(d.getDate() + (offset || 0)); return fmtDate(d); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, ch =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  let toastTimer = 0;
  async function copyText(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg || '已复制'); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast(okMsg || '已复制'); }
      catch (err) { toast('复制失败，长按手动复制'); }
      ta.remove();
    }
  }
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  /* custom confirm / prompt — never window.confirm / window.prompt */
  let dialogResolve = null;
  function closeDialog(value) {
    $('#dialogScrim').classList.remove('open');
    if (dialogResolve) { const r = dialogResolve; dialogResolve = null; r(value); }
  }
  function openDialog({ title, message, okText, input, placeholder, initial }) {
    return new Promise(resolve => {
      dialogResolve = resolve;
      $('#dialogTitle').textContent = title;
      $('#dialogMsg').textContent = message || '';
      $('#dialogMsg').hidden = !message;
      const inp = $('#dialogInput');
      inp.hidden = !input;
      inp.value = initial || '';
      inp.placeholder = placeholder || '';
      $('#dialogOk').textContent = okText || '确定';
      $('#dialogScrim').classList.add('open');
      if (input) setTimeout(() => inp.focus(), 60);
    });
  }
  function askConfirm(title, message, okText) {
    return openDialog({ title, message, okText }).then(v => v === true);
  }
  function askPrompt(title, placeholder, initial) {
    return openDialog({ title, okText: '确定', input: true, placeholder, initial });
  }
  $('#dialogOk').addEventListener('click', () => {
    const inp = $('#dialogInput');
    closeDialog(inp.hidden ? true : inp.value);
  });
  $('#dialogCancel').addEventListener('click', () => closeDialog(null));
  $('#dialogScrim').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeDialog(null);
  });
  $('#dialogInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); closeDialog(e.target.value); }
    if (e.key === 'Escape') closeDialog(null);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && $('#dialogScrim').classList.contains('open')) closeDialog(null);
  });

  /* ---------------- demo data ---------------- */
  function demoTasks() {
    const now = Date.now();
    const mk = (title, status, extra) => C.normalizeTask(Object.assign({
      id: C.uid(), title, status, order: now + Math.random() * 100000,
      createdAt: now, updatedAt: now, demo: true,
    }, extra || {}));
    return [
      mk('把 TodoFlow 装到手机主屏幕', 'todo', { priority: 3, due: todayStr(0), group: '生活', tags: ['TodoFlow'], note: '浏览器菜单 → 添加到主屏幕，之后离线也能打开。' }),
      mk('填 WebDAV 并测试连接', 'todo', { priority: 2, due: todayStr(1), group: '生活', tags: ['TodoFlow'], note: '点右上角同步状态进设置；坚果云若报跨域，用导出/导入加密包中转。' }),
      mk('拖一张卡片到「进行中」试试', 'doing', { group: '学习', tags: ['演示'] }),
      mk('整理本周要推进的三件事', 'doing', { priority: 2, due: todayStr(2), group: '工作', tags: ['周计划'] }),
      mk('以后再想：要不要重复任务', 'todo', { group: '学习', tags: ['想法'] }),
      mk('确认液态玻璃风格', 'done', { completedAt: now, group: '学习', tags: ['演示'] }),
    ];
  }
  if (!state.seeded && state.tasks.length === 0) {
    state.tasks = demoTasks();
    state.seeded = true;
    save();
  }

  /* ---------------- rendering ---------------- */
  function visible() {
    let list = C.visibleTasks(state.tasks);
    if (groupFilter !== 'all') list = list.filter(t => (t.group || '') === groupFilter);
    if (query) {
      const q = query.toLowerCase();
      list = list.filter(t => (t.title + ' ' + t.note + ' ' + t.group + ' ' + t.tags.join(' ')).toLowerCase().includes(q));
    }
    return list;
  }
  function dueChip(t) {
    if (!t.due || t.status === 'done') return '';
    const today = todayStr(0);
    if (t.due < today) return '<span class="chip due-over">已逾期 ' + esc(t.due.slice(5)) + '</span>';
    if (t.due === today) return '<span class="chip due-today">今天到期</span>';
    if (t.due === todayStr(1)) return '<span class="chip due-today">明天到期</span>';
    return '<span class="chip">📅 ' + esc(t.due.slice(5)) + '</span>';
  }
  function cardHtml(t) {
    const chips = [dueChip(t)];
    if (t.group) chips.push('<span class="chip group">' + esc(t.group) + '</span>');
    if (t.priority) chips.push('<span class="chip p' + t.priority + '">!' + PRIORITY_LABEL[t.priority] + '</span>');
    for (const tag of t.tags) chips.push('<span class="chip tag">#' + esc(tag) + '</span>');
    if (t.link) {
      let host = t.link;
      try { host = new URL(t.link).host; } catch (e) {}
      chips.push('<a class="chip link" href="' + esc(t.link) + '" target="_blank" rel="noopener" data-link title="' + esc(t.link) + '">🔗 ' + esc(host) + '</a>');
    }
    return '<article class="card prio-' + (t.priority || 0) + (t.status === 'done' ? ' done' : '') + '" draggable="' + (!query) + '" data-id="' + t.id + '">' +
      '<div class="card-main">' +
      '<button class="check" data-check="' + t.id + '" aria-label="完成/恢复">' + (t.status === 'done' ? '✓' : '') + '</button>' +
      '<div class="card-body"><div class="card-title">' + esc(t.title) + '</div>' +
      (t.note ? '<div class="card-note" title="点击复制描述">' + esc(t.note) + '</div>' : '') +
      (chips.join('') ? '<div class="meta">' + chips.join('') + '</div>' : '') +
      '</div><button class="card-edit" data-edit="' + t.id + '" title="编辑（或双击卡片）" aria-label="编辑">✎</button><span class="grip" title="拖拽">⠿</span></div></article>';
  }
  function render() {
    const list = visible();
    const byStatus = {};
    for (const s of C.STATUSES) byStatus[s] = C.sortTasks(list.filter(t => t.status === s));
    $('#board').classList.toggle('hide-done', !showDone);
    document.body.classList.toggle('hide-done', !showDone);
    if (!showDone && document.body.dataset.tab === 'done') document.body.dataset.tab = 'todo';
    $('#board').innerHTML = C.STATUSES.map(s =>
      '<section class="col glass" data-status="' + s + '">' +
      '<div class="col-head"><span class="col-dot"></span><span class="col-title">' + STATUS_LABEL[s] + '</span>' +
      '<span class="col-count">' + byStatus[s].length + '</span>' +
      (s === 'done'
        ? (byStatus.done.length
          ? '<button class="col-clear" id="clearDoneGroupBtn" title="只清空当前选中分组的已完成">清空</button>' : '')
        : '<button class="col-add" data-add="' + s + '" aria-label="在此列添加">＋</button>') + '</div>' +
      '<div class="col-list" data-list="' + s + '">' +
      (byStatus[s].length ? byStatus[s].map(cardHtml).join('')
        : '<div class="empty">' + (query ? '没有匹配的待办' : '拖卡片到这里<br>或点 ＋ 添加') + '</div>') +
      '</div></section>').join('');
    $('#tabs').innerHTML = C.STATUSES.map(s =>
      '<button data-tab-btn="' + s + '" class="' + (document.body.dataset.tab === s ? 'on' : '') + '">' +
      STATUS_LABEL[s] + '<span class="n">' + byStatus[s].length + '</span></button>').join('');
    const allVisible = C.visibleTasks(state.tasks);
    const gCount = g => allVisible.filter(t => (t.group || '') === g).length;
    const gBtn = (val, label, n) => '<button class="group-chip' + (groupFilter === val ? ' on' : '') +
      '" data-group-filter="' + esc(val) + '">' + label + '<span class="n">' + n + '</span></button>';
    $('#groupBar').innerHTML = '<span class="glabel">分组</span>' +
      gBtn('all', '全部', allVisible.length) +
      state.groups.map(g => gBtn(g, esc(g), gCount(g))).join('') +
      (gCount('') ? gBtn('', '未分组', gCount('')) : '') +
      '<button class="group-chip add" id="addGroupBtn">＋ 分组</button>' +
      '<button class="group-chip" id="manageGroupBtn">管理分组</button>' +
      '<span class="done-actions">' +
      '<button class="group-chip" id="toggleDoneBtn">' + (showDone ? '隐藏已完成' : '显示已完成') + '</button>' +
      (allVisible.some(t => t.status === 'done')
        ? '<button class="group-chip" id="clearDoneBtn">清空已完成</button>' : '') +
      '</span>';
    const today = todayStr(0);
    const overdue = allVisible.filter(t => t.due && t.due < today && t.status !== 'done').length;
    const dueToday = allVisible.filter(t => t.due === today && t.status !== 'done').length;
    if (overdue || dueToday) {
      $('#groupBar').innerHTML += '<span class="due-note">' +
        (overdue ? '<b>已逾期 ' + overdue + '</b>' : '') +
        (overdue && dueToday ? ' · ' : '') +
        (dueToday ? '今天到期 ' + dueToday : '') + '</span>';
    }
    bindCards();
    renderSync();
  }
  function configured() { return !!(settings.url && settings.user); }
  function renderSync() {
    const dot = $('#syncDot'), label = $('#syncLabel');
    if (syncBusy) { dot.className = 'sync-dot busy'; label.textContent = '同步中…'; return; }
    if (syncError) { dot.className = 'sync-dot err'; label.textContent = '同步失败，点重试'; return; }
    if (!configured()) { dot.className = 'sync-dot'; label.textContent = '未配置同步'; return; }
    if (state.dirty) { dot.className = 'sync-dot dirty'; label.textContent = '有改动待同步'; return; }
    dot.className = 'sync-dot ok';
    label.textContent = state.lastSyncAt
      ? '已同步 ' + new Date(state.lastSyncAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      : '已配置，待首次同步';
  }

  /* ---------------- task ops ---------------- */
  function addTask(parsed, status) {
    const now = Date.now();
    const col = C.sortTasks(C.visibleTasks(state.tasks).filter(t => t.status === status));
    const t = C.normalizeTask({
      id: C.uid(), title: parsed.title, note: parsed.note || '', link: parsed.link || '', status,
      priority: parsed.priority || 0, due: parsed.due || '', tags: parsed.tags || [],
      group: parsed.group || (groupFilter !== 'all' ? groupFilter : ''),
      order: col.length ? col[col.length - 1].order + 1024 : now,
      createdAt: now, updatedAt: now,
    });
    if (t.group && !state.groups.includes(t.group)) { state.removedGroups = state.removedGroups.filter(g => g !== t.group); state.groups = C.mergeGroups(state.groups, [t.group], state.removedGroups); }
    state.tasks.push(t);
    touch(); render();
    return t;
  }
  function updateTask(id, patch) {
    const t = state.tasks.find(x => x.id === id);
    if (!t) return;
    Object.assign(t, patch, { updatedAt: Date.now() });
    if (patch.status === 'done' && !t.completedAt) t.completedAt = Date.now();
    if (patch.status && patch.status !== 'done') t.completedAt = null;
    touch(); render();
  }
  function moveTask(id, status, beforeId) {
    const t = state.tasks.find(x => x.id === id);
    if (!t) return;
    const col = C.sortTasks(C.visibleTasks(state.tasks).filter(x => x.status === status && x.id !== id));
    let idx = beforeId ? col.findIndex(x => x.id === beforeId) : col.length;
    if (idx < 0) idx = col.length;
    const before = idx > 0 ? col[idx - 1].order : null;
    const after = idx < col.length ? col[idx].order : null;
    let order = C.orderBetween(before, after);
    if (order === null) {
      const renorm = C.renormalize(col);
      for (const r of renorm) {
        const orig = state.tasks.find(x => x.id === r.id);
        if (orig) orig.order = r.order;
      }
      order = C.orderBetween(idx > 0 ? renorm[idx - 1].order : null, idx < renorm.length ? renorm[idx].order : null);
    }
    updateTask(id, { status, order });
  }

  /* ---------------- drag & drop (PC) ---------------- */
  let dragId = null;
  function bindCards() {
    document.querySelectorAll('.card').forEach(card => {
      card.addEventListener('dragstart', e => {
        dragId = card.dataset.id;
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', dragId); } catch (err) {}
      });
      card.addEventListener('dragend', () => {
        dragId = null;
        document.querySelectorAll('.drag-over,.drop-before,.drop-after')
          .forEach(el => el.classList.remove('drag-over', 'drop-before', 'drop-after'));
        render();
      });
      let clickTimer = null;
      card.addEventListener('click', e => {
        if (e.target.closest('[data-check],[data-edit],[data-link]')) return;
        // single click copies the description; double click edits
        clearTimeout(clickTimer);
        clickTimer = setTimeout(() => {
          const t = state.tasks.find(x => x.id === card.dataset.id);
          if (t) copyText(t.note || t.title, t.note ? '描述已复制' : '标题已复制');
        }, 260);
      });
      card.addEventListener('dblclick', e => {
        if (e.target.closest('[data-check],[data-link]')) return;
        clearTimeout(clickTimer);
        openEditor(card.dataset.id);
      });
    });
    document.querySelectorAll('[data-check]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const t = state.tasks.find(x => x.id === btn.dataset.check);
        if (t) updateTask(t.id, { status: t.status === 'done' ? 'todo' : 'done' });
      });
    });
    document.querySelectorAll('[data-edit]').forEach(btn => {
      btn.addEventListener('click', e => { e.stopPropagation(); openEditor(btn.dataset.edit); });
    });
    document.querySelectorAll('[data-link]').forEach(a => {
      a.addEventListener('click', e => e.stopPropagation());
    });
    document.querySelectorAll('[data-add]').forEach(btn => {
      btn.addEventListener('click', () => openEditor(null, btn.dataset.add));
    });
    // whole column is the drop target: head, padding and empty space below cards all accept the drop
    document.querySelectorAll('.col').forEach(list => {
      list.addEventListener('dragover', e => {
        if (!dragId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        list.classList.add('drag-over');
        const over = e.target.closest('.card');
        document.querySelectorAll('.drop-before,.drop-after')
          .forEach(el => el.classList.remove('drop-before', 'drop-after'));
        if (over && over.dataset.id !== dragId) {
          const r = over.getBoundingClientRect();
          over.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
        }
      });
      list.addEventListener('dragleave', e => {
        if (!list.contains(e.relatedTarget)) list.classList.remove('drag-over');
      });
      list.addEventListener('drop', e => {
        e.preventDefault();
        if (!dragId) return;
        const status = list.dataset.status;
        const over = e.target.closest('.card');
        let beforeId = null;
        if (over && over.dataset.id !== dragId) {
          const r = over.getBoundingClientRect();
          if (e.clientY < r.top + r.height / 2) beforeId = over.dataset.id;
          else {
            const col = C.sortTasks(C.visibleTasks(state.tasks).filter(t => t.status === status && t.id !== dragId));
            const i = col.findIndex(t => t.id === over.dataset.id);
            beforeId = i >= 0 && i + 1 < col.length ? col[i + 1].id : null;
          }
        }
        const id = dragId; dragId = null;
        moveTask(id, status, beforeId);
      });
    });
  }

  /* ---------------- editor ---------------- */
  let editingId = null;
  let draft = { status: 'todo', priority: 0, group: '' };
  function segHtml(el, options, value, attr) {
    el.innerHTML = options.map(([v, label, color]) =>
      '<button type="button" data-' + attr + '="' + esc(v) + '" class="' + (String(value) === String(v) ? 'on' : '') +
      '" style="--c:' + (color || '#9ca3af') + '">' + esc(label) + '</button>').join('');
  }
  const statusOptions = () => C.STATUSES.map(s => [s, STATUS_LABEL[s], STATUS_COLOR[s]]);
  const priorityOptions = () => [0, 1, 2, 3].map(p => [p, PRIORITY_LABEL[p], PRIORITY_COLOR[p]]);
  const groupOptions = () => [['', '未分组', GROUP_COLOR['']]].concat(state.groups.map(g => [g, g, groupColor(g)]));
  function openEditor(id, status) {
    editingId = id;
    const t = id ? state.tasks.find(x => x.id === id) : null;
    draft = { status: t ? t.status : (status || 'todo'), priority: t ? t.priority : 0,
      group: t ? (t.group || '') : (groupFilter !== 'all' ? groupFilter : '') };
    $('#editorTitle').textContent = t ? '编辑待办' : '新建待办';
    $('#fTitle').value = t ? t.title : '';
    $('#fNote').value = t ? t.note : '';
    $('#fLink').value = t ? (t.link || '') : '';
    $('#fDue').value = t ? t.due : '';
    $('#fTags').value = t ? t.tags.join(' ') : '';
    $('#fDelete').style.visibility = t ? 'visible' : 'hidden';
    $('#fDelete').textContent = '删除';
    segHtml($('#fStatus'), statusOptions(), draft.status, 'status');
    segHtml($('#fPriority'), priorityOptions(), draft.priority, 'priority');
    segHtml($('#fGroup'), groupOptions(), draft.group, 'group');
    $('#editorScrim').classList.add('open');
    setTimeout(() => $('#fTitle').focus(), 60);
  }
  function closeSheet(id) { $('#' + id).classList.remove('open'); }
  $('#fStatus').addEventListener('click', e => {
    const b = e.target.closest('[data-status]'); if (!b) return;
    draft.status = b.dataset.status;
    segHtml($('#fStatus'), statusOptions(), draft.status, 'status');
  });
  $('#fPriority').addEventListener('click', e => {
    const b = e.target.closest('[data-priority]'); if (!b) return;
    draft.priority = +b.dataset.priority;
    segHtml($('#fPriority'), priorityOptions(), draft.priority, 'priority');
  });
  $('#fGroup').addEventListener('click', e => {
    const b = e.target.closest('[data-group]'); if (!b) return;
    draft.group = b.dataset.group;
    segHtml($('#fGroup'), groupOptions(), draft.group, 'group');
  });
  document.querySelector('.due-quick').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    $('#fDue').value = b.dataset.dueClear ? '' : todayStr(+b.dataset.dueDays);
  });
  $('#fSave').addEventListener('click', () => {
    const title = $('#fTitle').value.trim();
    if (!title) { toast('标题不能为空'); return; }
    const patch = {
      title, note: $('#fNote').value.trim(), link: C.normalizeLink($('#fLink').value), status: draft.status, priority: draft.priority, group: draft.group,
      due: $('#fDue').value || '',
      tags: $('#fTags').value.split(/[\s,，]+/).map(s => s.replace(/^#/, '')).filter(Boolean),
    };
    if (editingId) updateTask(editingId, patch);
    else addTask(patch, draft.status);
    closeSheet('editorScrim');
  });
  // Enter saves in the editor (except in the note textarea, where it breaks lines)
  $('#editorScrim').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.target.tagName === 'TEXTAREA') return;
    e.preventDefault();
    $('#fSave').click();
  });
  // Enter saves in settings too (except config-string textarea)
  $('#settingsScrim').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.target.tagName === 'TEXTAREA') return;
    if (!$('#configForm').hidden) { e.preventDefault(); $('#sSave').click(); }
  });
  $('#fDelete').addEventListener('click', () => {
    if (!editingId) return;
    const btn = $('#fDelete');
    if (btn.textContent !== '确认删除？') {
      btn.textContent = '确认删除？';
      setTimeout(() => { btn.textContent = '删除'; }, 3000);
      return;
    }
    updateTask(editingId, { deletedAt: Date.now() });
    closeSheet('editorScrim');
    toast('已删除（同步后各设备一致）');
  });
  document.querySelectorAll('[data-close]').forEach(b =>
    b.addEventListener('click', () => closeSheet(b.dataset.close)));
  document.querySelectorAll('.scrim').forEach(s =>
    s.addEventListener('click', e => { if (e.target === s) s.classList.remove('open'); }));

  /* ---------------- quick add / search / tabs ---------------- */
  $('#quickForm').addEventListener('submit', e => {
    e.preventDefault();
    const input = $('#quickInput');
    const parsed = C.parseQuickAdd(input.value, todayStr(0));
    if (!parsed.title) return;
    const tab = document.body.dataset.tab;
    addTask(parsed, tab === 'done' ? 'todo' : tab);
    input.value = '';
    toast('已添加');
  });
  $('#search').addEventListener('input', e => { query = e.target.value.trim(); render(); });
  $('#groupBar').addEventListener('click', async e => {
    if (e.target.closest('#toggleDoneBtn')) {
      showDone = !showDone;
      localStorage.setItem('todoflow.showDone', showDone ? '1' : '0');
      render();
      toast(showDone ? '已显示已完成' : '已隐藏已完成');
      return;
    }
    if (e.target.closest('#clearDoneBtn')) { await clearDone('all'); return; }
    if (e.target.closest('#addGroupBtn')) {
      const name = ((await askPrompt('新建分组', '分组名称')) || '').trim().slice(0, 20);
      if (!name) return;
      if (state.groups.includes(name)) { toast('分组已存在'); return; }
      state.removedGroups = state.removedGroups.filter(g => g !== name);
      state.groups = C.mergeGroups(state.groups, [name], state.removedGroups);
      setGroupFilter(name);
      touch(); render();
      return;
    }
    if (e.target.closest('#manageGroupBtn')) { openGroupManage(); return; }
    const b = e.target.closest('[data-group-filter]'); if (!b) return;
    setGroupFilter(b.dataset.groupFilter);
    render();
  });
  $('#tabs').addEventListener('click', e => {
    const b = e.target.closest('[data-tab-btn]'); if (!b) return;
    document.body.dataset.tab = b.dataset.tabBtn;
    render();
  });

  /* ---------------- WebDAV sync ---------------- */
  function davUrl() {
    const base = settings.url.replace(/\/?$/, '/');
    const path = (settings.path || 'todoflow/todoflow.enc.json').replace(/^\/+/, '');
    return base + path.split('/').map(encodeURIComponent).join('/');
  }
  function authHeader() {
    return 'Basic ' + btoa(unescape(encodeURIComponent(settings.user + ':' + settings.pass)));
  }
  async function davFetch(method, body, keepalive) {
    let res;
    try {
      res = await fetch(davUrl(), {
        method,
        headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
        body: body || undefined,
        cache: 'no-store', credentials: 'omit', keepalive: !!keepalive,
      });
    } catch (e) {
      throw new Error('连不上 WebDAV：多半是跨域（CORS）被浏览器拦截，或地址/网络不对。坚果云等公有 WebDAV 通常不允许网页直连，可用加密包导出/导入中转，或同域反代自建 WebDAV。');
    }
    return res;
  }
  async function ensureParentDir() {
    const parts = (settings.path || '').split('/').filter(Boolean);
    if (parts.length < 2) return;
    const base = settings.url.replace(/\/?$/, '/');
    let cur = base;
    for (const part of parts.slice(0, -1)) {
      cur += encodeURIComponent(part) + '/';
      try {
        await fetch(cur, { method: 'MKCOL', headers: { Authorization: authHeader() }, credentials: 'omit' });
      } catch (e) { /* already exists or CORS; PUT result will tell */ }
    }
  }
  function buildPackage(tasks) {
    // demo tasks never leave this device
    return { app: 'todoflow', version: 1, exportedAt: Date.now(), deviceId: state.deviceId,
      tasks: tasks.filter(t => !t.demo), groups: state.groups, removedGroups: state.removedGroups };
  }

  async function syncNow(reason) {
    if (syncBusy) return;
    if (!configured()) {
      if (reason === 'manual') { openSettings(); toast('先填 WebDAV 地址和用户名'); }
      return;
    }
    syncBusy = true; syncError = ''; renderSync();
    try {
      const res = await davFetch('GET');
      let remoteTasks = [];
      let remoteGroups = [];
      let remoteRemoved = [];
      let remoteExists = false;
      if (res.status === 200) {
        remoteExists = true;
        const envelope = await res.json();
        const pkg = await C.decryptPackage(envelope, settings.key);
        remoteTasks = pkg.tasks.filter(t => !(t && t.demo));
        remoteGroups = pkg.groups || [];
        remoteRemoved = pkg.removedGroups || [];
      } else if (res.status === 401 || res.status === 403) {
        throw new Error('WebDAV 认证失败：检查用户名和应用密码');
      } else if (res.status !== 404) {
        throw new Error('WebDAV 读取失败（HTTP ' + res.status + '）');
      }
      let merged = C.pruneTombstones(C.mergeTasks(state.tasks, remoteTasks));
      // joining existing cloud data: drop local demo tasks so they don't mix with real ones
      let demoRemoved = 0;
      if (remoteExists) {
        const before = merged.length;
        merged = merged.filter(t => !t.demo);
        demoRemoved = before - merged.length;
      }
      const mergedRemoved = C.mergeRemovedGroups(state.removedGroups, remoteRemoved);
      const mergedGroups = C.mergeGroups(state.groups, remoteGroups, mergedRemoved);
      const needUpload = !remoteExists || state.dirty ||
        C.tasksFingerprint(merged.filter(t => !t.demo)) !== C.tasksFingerprint(remoteTasks.map(C.normalizeTask).filter(Boolean)) ||
        JSON.stringify(mergedGroups) !== JSON.stringify(C.mergeGroups(remoteGroups, [], remoteRemoved)) ||
        JSON.stringify(mergedRemoved) !== JSON.stringify(C.mergeRemovedGroups(remoteRemoved, []));
      if (needUpload) {
        await ensureParentDir();
        state.groups = mergedGroups; state.removedGroups = mergedRemoved;
        const envelope = await C.encryptPackage(buildPackage(merged), settings.key);
        const put = await davFetch('PUT', JSON.stringify(envelope), reason === 'hide');
        if (!put.ok) throw new Error('WebDAV 上传失败（HTTP ' + put.status + '）');
      }
      // edits made while sync was in flight must survive: re-merge current
      // local state over the sync snapshot instead of overwriting it
      let finalTasks = C.pruneTombstones(C.mergeTasks(state.tasks, merged));
      if (remoteExists) finalTasks = finalTasks.filter(t => !t.demo);
      const finalRemoved = C.mergeRemovedGroups(state.removedGroups, mergedRemoved);
      const finalGroups = C.mergeGroups(state.groups, mergedGroups, finalRemoved);
      state.tasks = finalTasks;
      state.groups = finalGroups;
      state.removedGroups = finalRemoved;
      if (groupFilter !== 'all' && groupFilter !== '' && !finalGroups.includes(groupFilter)) setGroupFilter('all');
      state.dirty =
        C.tasksFingerprint(finalTasks.filter(t => !t.demo)) !==
          C.tasksFingerprint(merged.filter(t => !t.demo)) ||
        JSON.stringify(finalGroups) !== JSON.stringify(mergedGroups) ||
        JSON.stringify(finalRemoved) !== JSON.stringify(mergedRemoved);
      state.lastSyncAt = Date.now();
      if (!settings.verified) {
        settings.verified = true;
        saveSettings();
        renderConfigVisibility();
        refreshConfigString();
      }
      save(); render();
      if (reason === 'manual') toast(demoRemoved ? '同步完成，已清除本地演示数据 ' + demoRemoved + ' 条 ✓' : '同步完成 ✓');
    } catch (e) {
      syncError = e.message || String(e);
      if (reason === 'manual') toast(syncError);
      renderSync();
    } finally {
      syncBusy = false;
      renderSync();
    }
  }

  /* low-frequency triggers: open / back-to-foreground (stale only),
     hide (flush dirty), 30-min dirty check, manual button.
     No per-edit debounce uploads. */
  function maybeSyncOnOpen() {
    if (!settings.auto || !configured()) return;
    if (state.dirty || Date.now() - state.lastSyncAt > 10 * 60 * 1000) syncNow('open');
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (settings.auto && state.dirty && configured()) syncNow('hide');
    } else {
      maybeSyncOnOpen();
    }
  });
  window.addEventListener('pagehide', () => {
    if (settings.auto && state.dirty && configured()) syncNow('hide');
  });
  setInterval(() => {
    if (settings.auto && state.dirty && configured() && document.visibilityState === 'visible') syncNow('interval');
  }, 30 * 60 * 1000);
  $('#syncBtn').addEventListener('click', () => {
    if (!configured()) openSettings();
    else syncNow('manual');
  });

  /* ---------------- settings ---------------- */
  function renderConfigVisibility() {
    const collapsed = !!(settings.verified && configured());
    $('#configSummary').hidden = !collapsed;
    $('#configForm').hidden = collapsed;
    if (collapsed) {
      let host = settings.url;
      try { host = new URL(settings.url).hostname; } catch (e) {}
      const hostParts = host.split('.');
      const maskedHost = hostParts.length > 1
        ? hostParts[0].slice(0, 2) + '•••.' + hostParts[hostParts.length - 1]
        : host.slice(0, 2) + '•••';
      const maskedUser = settings.user ? settings.user[0] + '•••' : '•••';
      $('#configMasked').innerHTML =
        '服务器 <b>' + esc(maskedHost) + '</b> · 路径 <b>' + esc(settings.path) + '</b><br>' +
        '用户名 <b>' + esc(maskedUser) + '</b> · 应用密码 <b>••••••</b>' +
        (settings.auto ? ' · 低频自动同步开' : ' · 自动同步关');
    }
  }
  function fillSettingsForm() {
    $('#sUrl').value = settings.url;
    $('#sUser').value = settings.user;
    $('#sPass').value = settings.pass;
    $('#sPath').value = settings.path;
    $('#sAuto').checked = !!settings.auto;
  }
  let configStringCache = { fingerprint: '', text: '' };
  async function refreshConfigString() {
    if (!configured()) return '';
    const { verified, key, ...config } = settings;
    const fingerprint = JSON.stringify(config);
    if (configStringCache.fingerprint !== fingerprint) {
      configStringCache = { fingerprint, text: await C.encodeConfig(config) };
    }
    $('#cfgText').value = configStringCache.text;
    return configStringCache.text;
  }
  function openSettings() {
    fillSettingsForm();
    renderConfigVisibility();
    refreshConfigString();
    $('#sStatus').textContent = state.lastSyncAt
      ? '上次同步：' + new Date(state.lastSyncAt).toLocaleString('zh-CN') + '。凭据只保存在本机浏览器。'
      : '凭据只保存在本机浏览器，不上传到本站任何服务器（本站没有服务器）。';
    $('#settingsScrim').classList.add('open');
  }
  function readSettings() {
    const next = {
      url: $('#sUrl').value.trim(),
      user: $('#sUser').value.trim(),
      pass: $('#sPass').value,
      key: BUILTIN_KEY,
      path: $('#sPath').value.trim() || 'todoflow/todoflow.enc.json',
      auto: $('#sAuto').checked,
    };
    const unchanged = ['url', 'user', 'pass', 'path'].every(k => settings[k] === next[k]);
    settings = Object.assign(next, { verified: unchanged && !!settings.verified });
    saveSettings();
    renderSync();
  }
  async function testConnection() {
    if (!settings.url || !settings.user) { toast('先填地址和用户名'); return false; }
    toast('测试中…');
    try {
      const res = await davFetch('GET');
      if (res.status === 200 || res.status === 404) {
        settings.verified = true;
        saveSettings();
        renderConfigVisibility();
        refreshConfigString();
        toast(res.status === 200 ? '连接正常，配置已隐藏 ✓' : '连接正常，首次同步会创建数据，配置已隐藏 ✓');
        return true;
      }
      if (res.status === 401 || res.status === 403) toast('认证失败：检查用户名和应用密码');
      else toast('服务器返回 HTTP ' + res.status);
      return false;
    } catch (e) { toast(e.message); return false; }
  }
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#sTest').addEventListener('click', async () => { readSettings(); await testConnection(); });
  $('#sEditConfig').addEventListener('click', () => {
    $('#configSummary').hidden = true;
    $('#configForm').hidden = false;
  });
  $('#sSync2').addEventListener('click', async () => {
    if (!configured()) { toast('地址和用户名都要填'); return; }
    await syncNow('manual');
  });
  async function exportConfig() {
    if (!$('#configForm').hidden) readSettings();
    if (!configured()) { toast('先填好 WebDAV 配置再导出'); return; }
    try {
      const text = await refreshConfigString();
      await copyText(text, '配置已导出并复制，去另一台设备点「导入配置」');
    } catch (e) { toast(e.message); }
  }
  $('#sExportConfig2').addEventListener('click', exportConfig);
  $('#sImportConfig').addEventListener('click', async () => {
    // auto-read clipboard; fall back to whatever is pasted in the box
    try {
      const clip = await navigator.clipboard.readText();
      const m = clip && clip.match(/TFDAV2\.[A-Za-z0-9_-]+/);
      if (m) $('#cfgText').value = m[0];
    } catch (e) { /* clipboard permission denied: use pasted text */ }
    if (!$('#cfgText').value.trim()) {
      toast('剪切板里没有配置串，长按粘贴到框里再点导入');
      $('#cfgText').focus();
      return;
    }
    try {
      const config = await C.decodeConfig($('#cfgText').value);
      settings = {
        url: String(config.url || '').trim(),
        user: String(config.user || '').trim(),
        pass: String(config.pass || ''),
        key: BUILTIN_KEY,
        path: String(config.path || 'todoflow/todoflow.enc.json'),
        auto: config.auto !== false,
        verified: false,
      };
      saveSettings();
      fillSettingsForm();
      renderConfigVisibility();
      renderSync();
      toast('配置已导入，正在测试连接…');
      if (await testConnection()) { refreshConfigString(); toast('导入成功，连接正常，配置已隐藏 ✓'); }
    } catch (e) { toast(e.message || '导入失败'); }
  });
  $('#sSave').addEventListener('click', async () => {
    readSettings();
    await refreshConfigString();
    toast('配置已保存，配置串已自动生成');
  });
  $('#sSync').addEventListener('click', async () => {
    readSettings();
    if (!configured()) { toast('地址和用户名都要填'); return; }
    await syncNow('manual');
    if (!syncError) {
      settings.verified = true;
      saveSettings();
      renderConfigVisibility();
      closeSheet('settingsScrim');
    }
  });
  $('#sExport').addEventListener('click', async () => {
    readSettings();
    const envelope = await C.encryptPackage(buildPackage(C.pruneTombstones(state.tasks)), settings.key);
    const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'todoflow-' + todayStr(0) + '.enc.json';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('加密包已导出');
  });
  $('#sImportBtn').addEventListener('click', () => $('#sImport').click());
  $('#sImport').addEventListener('change', async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    readSettings();
    try {
      const envelope = JSON.parse(await file.text());
      const pkg = await C.decryptPackage(envelope, settings.key);
      const before = C.visibleTasks(state.tasks).length;
      state.tasks = C.pruneTombstones(C.mergeTasks(state.tasks, pkg.tasks.filter(t => !(t && t.demo))));
      state.removedGroups = C.mergeRemovedGroups(state.removedGroups, pkg.removedGroups || []);
      state.groups = C.mergeGroups(state.groups, pkg.groups || [], state.removedGroups);
      touch(); render();
      toast('导入合并完成：' + before + ' → ' + C.visibleTasks(state.tasks).length + ' 条');
    } catch (err) { toast(err.message || '导入失败'); }
  });
  $('#sDemo').addEventListener('click', () => {
    state.tasks = C.mergeTasks(state.tasks, demoTasks());
    touch(); render(); toast('演示数据已载入');
  });
  $('#sClearDemo').addEventListener('click', () => {
    const before = state.tasks.length;
    state.tasks = state.tasks.filter(t => !t.demo);
    const n = before - state.tasks.length;
    touch(); render(); toast(n ? '已清除 ' + n + ' 条演示数据' : '没有演示数据');
  });

  /* ---------------- group manage: rename / delete ---------------- */
  function renderGroupManage() {
    $('#groupManageList').innerHTML = state.groups.length ? state.groups.map(g => {
      const n = C.visibleTasks(state.tasks).filter(t => (t.group || '') === g).length;
      return '<div class="gm-row"><span class="gm-dot" style="background:' + groupColor(g) + '"></span>' +
        '<span class="gm-name">' + esc(g) + '</span><span class="gm-count">' + n + ' 条</span>' +
        '<button class="gm-btn" data-gm-rename="' + esc(g) + '">重命名</button>' +
        '<button class="gm-btn danger" data-gm-delete="' + esc(g) + '">删除</button></div>';
    }).join('') : '<p class="hint">暂无分组，点分组条的「＋ 分组」新建。</p>';
  }
  function openGroupManage() { renderGroupManage(); $('#groupManageScrim').classList.add('open'); }
  $('#groupManageClose').addEventListener('click', () => closeSheet('groupManageScrim'));
  $('#groupManageScrim').addEventListener('click', async e => {
    if (e.target === e.currentTarget) { closeSheet('groupManageScrim'); return; }
    const rb = e.target.closest('[data-gm-rename]');
    const db = e.target.closest('[data-gm-delete]');
    if (rb) {
      const old = rb.dataset.gmRename;
      const name = ((await askPrompt('重命名分组', '新名称', old)) || '').trim().slice(0, 20);
      if (!name || name === old) return;
      if (state.groups.includes(name)) { toast('分组已存在'); return; }
      const now = Date.now();
      state.groups = state.groups.map(g => (g === old ? name : g));
      state.removedGroups = C.mergeRemovedGroups(state.removedGroups.filter(g => g !== name), [old]);
      for (const t of state.tasks) if ((t.group || '') === old) { t.group = name; t.updatedAt = now; }
      if (groupFilter === old) setGroupFilter(name);
      touch(); render(); renderGroupManage();
      toast('已重命名为「' + name + '」');
      return;
    }
    if (db) {
      const name = db.dataset.gmDelete;
      const n = C.visibleTasks(state.tasks).filter(t => (t.group || '') === name).length;
      const ok = await askConfirm('删除分组「' + name + '」？',
        n ? '该分组下 ' + n + ' 条待办会变为未分组，待办本身不删除。' : '该分组下没有待办，删除后可重新新建。', '删除');
      if (!ok) return;
      const now = Date.now();
      state.groups = state.groups.filter(g => g !== name);
      state.removedGroups = C.mergeRemovedGroups(state.removedGroups, [name]);
      for (const t of state.tasks) if ((t.group || '') === name) { t.group = ''; t.updatedAt = now; }
      if (groupFilter === name) setGroupFilter('all');
      touch(); render(); renderGroupManage();
      toast('已删除分组「' + name + '」');
    }
  });

  /* ---------------- clear done (all / current group) ---------------- */
  async function clearDone(scope) {
    const done = state.tasks.filter(t => t.status === 'done' && !t.deletedAt &&
      (scope === 'all' || (t.group || '') === scope));
    if (!done.length) { toast('没有已完成待办'); return; }
    const label = scope === 'all' ? '全部' : '「' + (scope || '未分组') + '」分组的';
    const ok = await askConfirm('清空已完成',
      '清空' + label + ' ' + done.length + ' 条已完成待办？删除会同步到各设备。', '清空');
    if (!ok) return;
    const now = Date.now();
    for (const t of done) { t.deletedAt = now; if (!t.demo) t.updatedAt = now; }
    state.tasks = state.tasks.filter(t => !t.demo || !t.deletedAt);
    touch(); render();
    toast('已清空 ' + done.length + ' 条已完成');
  }
  $('#board').addEventListener('click', async e => {
    if (e.target.closest('#clearDoneGroupBtn')) await clearDone(groupFilter);
  });

  /* ---------------- double-click title: force update + pull latest ---------------- */
  let forceUpdating = false;
  $('#logo').addEventListener('dblclick', async () => {
    if (forceUpdating) return;
    forceUpdating = true;
    toast('正在拉取最新数据并强制更新…');
    try { if (configured()) await syncNow('manual'); } catch (e) { /* still update the app */ }
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.update().catch(() => {})));
        await Promise.all(regs.map(r => r.unregister().catch(() => {})));
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
    } catch (e) { /* reload anyway */ }
    const url = new URL(location.href);
    url.searchParams.set('v', String(Date.now()));
    location.replace(url.toString());
  });

  /* ---------------- PWA ---------------- */
  let installPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    installPrompt = e;
    $('#installBtn').hidden = false;
  });
  $('#installBtn').addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    $('#installBtn').hidden = true;
  });
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  render();
  maybeSyncOnOpen();
})();
