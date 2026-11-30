/**
 * `lib/skill-ledger.js` 纯函数对账的期望值表（issue #1318）
 *
 * 命名成 `.test.mjs` 后缀是为了被 `scripts/run-tests.mjs` 的发现规则扫到
 * （`test-xxx.mjs` 那种命名不会被扫到）。**不连库、不读真实 `data/` 目录**：输入全部手搓，
 * 期望值逐字钉死（不是 `assert.ok(arr.length)` 这种弱断言），因为本模块的全部价值就在于
 * 「同一输入永远同一输出」——排序/归一化一旦漂了，这些字面必须先红。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  reconcileSkillLedger,
  normalizeSkillSourcePath,
  skillDirName,
} from '../lib/skill-ledger.js';

test('reconcileSkillLedger：DB 与磁盘全一致 ⇒ ok=true 且四个数组都是空', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 1, name: 'pdf', source_path: 'skills/pdf', is_active: true },
      { id: 2, name: 'docx', source_path: 'skills/docx', is_active: true },
    ],
    diskDirs: ['docx', 'pdf'],
  });

  assert.deepStrictEqual(result, {
    ok: true,
    missingOnDisk: [],
    unregistered: [],
    inactiveMissingOnDisk: [],
    duplicateSourcePath: [],
  });
});

test('reconcileSkillLedger：活跃行缺目录 ⇒ ok=false，missingOnDisk 精确等于单行（含 resolvedPath）', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 41, name: 'kb-editor', source_path: 'skills/kb-editor', is_active: true },
      { id: 42, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskDirs: ['pdf'],
  });

  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingOnDisk, [
    {
      id: 41,
      name: 'kb-editor',
      source_path: 'skills/kb-editor',
      dirName: 'kb-editor',
      resolvedPath: 'data/skills/kb-editor',
    },
  ]);
  assert.deepStrictEqual(result.unregistered, []);
  assert.deepStrictEqual(result.inactiveMissingOnDisk, []);
  assert.deepStrictEqual(result.duplicateSourcePath, []);
});

test('reconcileSkillLedger：is_active=false 且缺目录 ⇒ ok=true，只进 inactiveMissingOnDisk', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 7, name: 'legacy-ssh', source_path: 'skills/legacy-ssh', is_active: false },
    ],
    diskDirs: ['pdf'],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.missingOnDisk, []);
  assert.deepStrictEqual(result.inactiveMissingOnDisk, [
    {
      id: 7,
      name: 'legacy-ssh',
      source_path: 'skills/legacy-ssh',
      dirName: 'legacy-ssh',
      resolvedPath: 'data/skills/legacy-ssh',
    },
  ]);
  // 磁盘那个 pdf 没有任何行指向它 ⇒ 仍然是未登记目录（与 is_active 无关）
  assert.deepStrictEqual(result.unregistered, ['pdf']);
});

test('reconcileSkillLedger：磁盘多出未登记目录 ⇒ ok=true，unregistered 排序后精确匹配', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 1, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskDirs: ['wikijs', 'Docx', 'pdf', 'alpha-tool'],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.missingOnDisk, []);
  assert.deepStrictEqual(result.unregistered, ['Docx', 'alpha-tool', 'wikijs']);
  assert.deepStrictEqual(result.inactiveMissingOnDisk, []);
  assert.deepStrictEqual(result.duplicateSourcePath, []);
});

test('reconcileSkillLedger：skills/pdf 与 data/skills/pdf 两种写法指向同一目录 ⇒ 都不误报 missing', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 101, name: 'pdf-a', source_path: 'skills/pdf', is_active: true },
      { id: 102, name: 'pdf-b', source_path: 'data/skills/pdf', is_active: true },
      { id: 103, name: 'pdf-c', source_path: 'pdf', is_active: true },
    ],
    diskDirs: ['pdf'],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.missingOnDisk, []);
  assert.deepStrictEqual(result.unregistered, []);
  // 三种写法归并成同一个目录 ⇒ 判为「多行指向同一目录」，只报不判失败
  assert.deepStrictEqual(result.duplicateSourcePath, [
    { source_path: 'pdf', ids: [101, 102, 103] },
  ]);
});

test('reconcileSkillLedger：两行指向同一 source_path ⇒ duplicateSourcePath 的 ids 排序后精确匹配', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 9, name: 'docx-old', source_path: 'skills/docx', is_active: true },
      { id: 3, name: 'docx-new', source_path: 'skills/docx', is_active: true },
      { id: 12, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskDirs: ['docx', 'pdf'],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.duplicateSourcePath, [
    { source_path: 'docx', ids: [3, 9] },
  ]);
  // ids 排序与输入顺序无关：换序必须给出同一份输出
  const reordered = reconcileSkillLedger({
    dbRows: [
      { id: 12, name: 'pdf', source_path: 'skills/pdf', is_active: true },
      { id: 3, name: 'docx-new', source_path: 'skills/docx', is_active: true },
      { id: 9, name: 'docx-old', source_path: 'skills/docx', is_active: true },
    ],
    diskDirs: ['pdf', 'docx'],
  });
  assert.deepStrictEqual(reordered, result);
});

test('normalizeSkillSourcePath：反斜杠 / ./ 前缀 / 尾部斜杠 三种写法输出同一个字面值', () => {
  assert.equal(normalizeSkillSourcePath('skills\\erix-ssh'), 'skills/erix-ssh');
  assert.equal(normalizeSkillSourcePath('./skills/erix-ssh/'), 'skills/erix-ssh');
  assert.equal(normalizeSkillSourcePath('skills/erix-ssh'), 'skills/erix-ssh');
  // 取目录名同样三者归一
  assert.equal(skillDirName('skills\\erix-ssh'), 'erix-ssh');
  assert.equal(skillDirName('./data/skills/erix-ssh/'), 'erix-ssh');
  assert.equal(skillDirName('erix-ssh'), 'erix-ssh');
  // 空/非字符串归一成 ''
  assert.equal(normalizeSkillSourcePath(null), '');
  assert.equal(normalizeSkillSourcePath(''), '');
});

test('reconcileSkillLedger：活跃行 source_path 为空 ⇒ 判 missing，resolvedPath 为空串', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 55, name: 'no-path', source_path: null, is_active: true },
    ],
    diskDirs: ['pdf'],
  });

  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingOnDisk, [
    { id: 55, name: 'no-path', source_path: '', dirName: '', resolvedPath: '' },
  ]);
  // 目录名取不到 ⇒ 不参与重复归并
  assert.deepStrictEqual(result.duplicateSourcePath, []);
});
