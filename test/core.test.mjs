import assert from 'node:assert';
import { createRequire } from 'node:module';
const C = createRequire(import.meta.url)('../core.js');

const t = (id, updatedAt, extra = {}) => C.normalizeTask({
  id, title: id, status: 'todo', order: updatedAt, createdAt: 1, updatedAt, ...extra,
});

// merge: newer wins, tombstone propagates, no resurrection
let merged = C.mergeTasks([t('a', 100), t('b', 100)], [t('a', 200, { title: 'a-new' }), t('b', 300, { deletedAt: 300 })]);
assert.equal(merged.find(x => x.id === 'a').title, 'a-new');
assert.equal(C.visibleTasks(merged).length, 1);
merged = C.mergeTasks(merged, [t('b', 100)]); // stale copy must not resurrect
assert.equal(C.visibleTasks(merged).length, 1);

// orderBetween + renormalize
assert.equal(C.orderBetween(null, null) > 0, true);
assert.equal(C.orderBetween(100, 200), 150);
assert.equal(C.orderBetween(100, 100), null);
assert.equal(C.renormalize([t('x', 5), t('y', 3)])[0].id, 'y');

// quick-add parsing
let p = C.parseQuickAdd('交季度报告 #工作 #汇报 !高 明天', '2026-12-22');
assert.deepEqual(p, { title: '交季度报告', tags: ['工作', '汇报'], priority: 3, due: '2026-12-23', group: '', link: '' });
p = C.parseQuickAdd('订机票 12月25日', '2026-12-22');
assert.equal(p.due, '2026-12-25');
p = C.parseQuickAdd('普通待办', '2026-12-22');
assert.deepEqual(p, { title: '普通待办', tags: [], priority: 0, due: '', group: '', link: '' });
p = C.parseQuickAdd('交报告 @工作 #汇报', '2026-12-22');
assert.equal(p.group, '工作');
assert.equal(C.normalizeTask({ id: 'x', title: 'x', status: 'later' }).status, 'todo');
assert.deepEqual(C.mergeGroups(['健身'], ['工作', '阅读']), ['工作', '生活', '学习', '健身', '阅读']);

// encryption roundtrip + wrong passphrase
const pkg = { app: 'todoflow', version: 1, exportedAt: 123, deviceId: 'dev', tasks: [t('a', 100)] };
const env = await C.encryptPackage(pkg, '口令-test');
assert.equal(env.format, 'todoflow-enc');
assert.ok(!JSON.stringify(env).includes('"title"'), 'ciphertext must not leak plaintext');
const back = await C.decryptPackage(env, '口令-test');
assert.equal(back.tasks[0].id, 'a');
await assert.rejects(() => C.decryptPackage(env, 'wrong'), /解密失败/);

const cfgText = await C.encryptConfig(
  { url: 'https://dav.example.com/', user: 'zai', pass: 'secret-pass', key: 'data-key', path: 'todoflow/todoflow.enc.json', auto: true },
  'export-pass');
assert.ok(cfgText.startsWith('TFDAV1.'));
assert.ok(!cfgText.includes('secret-pass') && !cfgText.includes('data-key'));
const cfgBack = await C.decryptConfig(cfgText, 'export-pass');
assert.equal(cfgBack.user, 'zai');
await assert.rejects(() => C.decryptConfig(cfgText, 'wrong'), /解密失败/);

const withLink = C.parseQuickAdd('看这篇 https://example.com/a?b=1#frag @学习', '2026-12-22');
assert.equal(withLink.link, 'https://example.com/a?b=1#frag');
assert.equal(withLink.title, '看这篇');
assert.equal(C.normalizeLink('example.com/x'), 'https://example.com/x');
assert.equal(C.normalizeLink('不是链接'), '');

console.log('core tests passed');
