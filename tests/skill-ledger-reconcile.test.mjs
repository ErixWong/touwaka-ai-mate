/**
 * `lib/skill-ledger.js` 纯函数对账的期望值表（issue #1318）
 *
 * 命名成 `.test.mjs` 后缀是为了被 `scripts/run-tests.mjs` 的发现规则扫到
 * （`test-xxx.mjs` 那种命名不会被扫到）。**不连库、不读真实 `data/` 目录**：输入全部手搓，
 * 期望值逐字钉死（不是 `assert.ok(arr.length)` 这种弱断言），因为本模块的全部价值就在于
 * 「同一输入永远同一输出」——排序/归一化/**解析口径**一旦漂了，这些字面必须先红。
 *
 * 磁盘侧一律传**绝对路径形态**（`join(skillsRoot, name)`；本文件用缺省的 skillsRoot
 * `'data/skills'` 以便把字面值钉在可读的相对路径上），与 `scripts/check-skill-ledger.mjs`
 * 的真实调用形状一致。存在性判定只认 `resolveSourcePath(source_path)` 与磁盘路径**逐字相等**
 * ——这正是运行时 `lib/paths.js:getSkillPath()` 的口径，对账不许比它更宽容。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import {
  reconcileSkillLedger,
  normalizeSkillSourcePath,
  skillDirName,
} from '../lib/skill-ledger.js';

/** 磁盘目录的绝对路径形状（缺省 skillsRoot = `data/skills`）。 */
const R = (name) => join('data', 'skills', name);

test('reconcileSkillLedger：DB 与磁盘全一致 ⇒ ok=true 且四个数组都是空', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 1, name: 'pdf', source_path: 'skills/pdf', is_active: true },
      { id: 2, name: 'docx', source_path: 'skills/docx', is_active: true },
    ],
    diskPaths: [R('docx'), R('pdf')],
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
    diskPaths: [R('pdf')],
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
    diskPaths: [R('pdf')],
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

test('reconcileSkillLedger：磁盘多出未登记目录 ⇒ ok=true，unregistered 排序后精确匹配（按目录名输出）', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 1, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskPaths: [R('wikijs'), R('Docx'), R('pdf'), R('alpha-tool')],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.missingOnDisk, []);
  // 输入是绝对路径，输出仍是**目录名**（现有语义：磁盘有、DB 无）
  assert.deepStrictEqual(result.unregistered, ['Docx', 'alpha-tool', 'wikijs']);
  assert.deepStrictEqual(result.inactiveMissingOnDisk, []);
  assert.deepStrictEqual(result.duplicateSourcePath, []);
});

test('reconcileSkillLedger：skills/pdf 与 data/skills/pdf 两种写法解析到同一绝对路径 ⇒ 都不误报 missing', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 101, name: 'pdf-a', source_path: 'skills/pdf', is_active: true },
      { id: 102, name: 'pdf-b', source_path: 'data/skills/pdf', is_active: true },
      { id: 103, name: 'pdf-c', source_path: 'pdf', is_active: true },
    ],
    diskPaths: [R('pdf')],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.missingOnDisk, []);
  assert.deepStrictEqual(result.unregistered, []);
  // 三种写法**缺省解析器**都归到同一个绝对路径 ⇒ 判为「多行指向同一目录」，只报不判失败；
  // 归并键就是解析后的绝对路径（不是目录名）
  assert.deepStrictEqual(result.duplicateSourcePath, [
    { source_path: 'data/skills/pdf', ids: [101, 102, 103] },
  ]);
});

test('reconcileSkillLedger：两行指向同一 source_path ⇒ duplicateSourcePath 的 ids 排序后精确匹配', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 9, name: 'docx-old', source_path: 'skills/docx', is_active: true },
      { id: 3, name: 'docx-new', source_path: 'skills/docx', is_active: true },
      { id: 12, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskPaths: [R('docx'), R('pdf')],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.duplicateSourcePath, [
    { source_path: 'data/skills/docx', ids: [3, 9] },
  ]);
  // ids 排序与输入顺序无关：换序必须给出同一份输出
  const reordered = reconcileSkillLedger({
    dbRows: [
      { id: 12, name: 'pdf', source_path: 'skills/pdf', is_active: true },
      { id: 3, name: 'docx-new', source_path: 'skills/docx', is_active: true },
      { id: 9, name: 'docx-old', source_path: 'skills/docx', is_active: true },
    ],
    diskPaths: [R('pdf'), R('docx')],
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
    diskPaths: [R('pdf')],
  });

  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingOnDisk, [
    { id: 55, name: 'no-path', source_path: '', dirName: '', resolvedPath: '' },
  ]);
  // 目录名取不到 ⇒ 不参与重复归并
  assert.deepStrictEqual(result.duplicateSourcePath, []);
});

// ── 评审 ①：对账口径必须与运行时 `getSkillPath()` 一致（下面四条都是修前的假 ok）──────

test('reconcileSkillLedger（回归 1）：绝对路径 /other/skills/pdf 且磁盘有同名 pdf ⇒ 判 missing', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 21, name: 'pdf-external', source_path: '/other/skills/pdf', is_active: true },
    ],
    diskPaths: [R('pdf')],
  });

  assert.equal(result.ok, false);
  // 修前：取目录名 `pdf` 与磁盘 `pdf` 相等 ⇒ 误报 ok=true。运行时 getSkillPath 原样返回
  // `/other/skills/pdf`，而 DATA_BASE_PATH=$PWD/data 下那个路径不存在 ⇒ 必须判缺。
  assert.deepStrictEqual(result.missingOnDisk, [
    {
      id: 21,
      name: 'pdf-external',
      source_path: '/other/skills/pdf',
      dirName: 'pdf',
      resolvedPath: '/other/skills/pdf',
    },
  ]);
  assert.deepStrictEqual(result.inactiveMissingOnDisk, []);
  assert.deepStrictEqual(result.duplicateSourcePath, []);
  // dirName 仍按「DB 里任何行都算已登记」计入 ⇒ pdf 不被报成野生目录
  assert.deepStrictEqual(result.unregistered, []);
});

test('reconcileSkillLedger（回归 2）：skills/pdf/missing 且磁盘只有 pdf ⇒ ok=false', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 22, name: 'pdf-missing', source_path: 'skills/pdf/missing', is_active: true },
    ],
    diskPaths: [R('pdf')],
  });

  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingOnDisk, [
    {
      id: 22,
      name: 'pdf-missing',
      source_path: 'skills/pdf/missing',
      dirName: 'pdf',
      resolvedPath: 'data/skills/pdf/missing',
    },
  ]);
});

test('reconcileSkillLedger（回归 3）：././skills/pdf 与运行时一致判 missing（只剥一层 ./）', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 23, name: 'pdf-dotdot', source_path: '././skills/pdf', is_active: true },
      { id: 24, name: 'pdf-ok', source_path: 'skills/pdf', is_active: true },
    ],
    diskPaths: [R('pdf')],
  });

  // 运行时 getSkillPath('././skills/pdf') = data/skills/skills/pdf（只去一层 ./），
  // 那个路径不存在 ⇒ 必须判缺；同一批里的 'skills/pdf' 仍正常存在，证明不是「全判缺」凑出来的。
  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingOnDisk, [
    {
      id: 23,
      name: 'pdf-dotdot',
      source_path: '././skills/pdf',
      dirName: 'pdf',
      resolvedPath: 'data/skills/skills/pdf',
    },
  ]);
});

test('reconcileSkillLedger（回归 4）：注入 resolveSourcePath 时以注入值为准', () => {
  const alwaysX = () => '/x';

  const injected = reconcileSkillLedger({
    dbRows: [
      { id: 31, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskPaths: ['/x'],
    resolveSourcePath: alwaysX,
  });

  // 注入的解析器说它在 `/x` ⇒ 磁盘 `/x` 命中，ok=true，且 resolvedPath 是注入值而不是
  // 缺省解析出来的 `data/skills/pdf`；unregistered 仍按目录名输出 ⇒ `'x'`
  assert.equal(injected.ok, true);
  assert.deepStrictEqual(injected.missingOnDisk, []);
  assert.deepStrictEqual(injected.unregistered, ['x']);
  assert.deepStrictEqual(injected.duplicateSourcePath, []);

  // 同一份输入不注入 ⇒ 缺省解析器给 `data/skills/pdf`，磁盘只有 `/x` ⇒ 判 missing
  const defaulted = reconcileSkillLedger({
    dbRows: [
      { id: 31, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskPaths: ['/x'],
  });

  assert.equal(defaulted.ok, false);
  assert.deepStrictEqual(defaulted.missingOnDisk, [
    { id: 31, name: 'pdf', source_path: 'skills/pdf', dirName: 'pdf', resolvedPath: 'data/skills/pdf' },
  ]);
});

test('reconcileSkillLedger（回归 5）：缺省解析器把 skills/pdf 与 data/skills/pdf 解析到同一绝对路径', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 41, name: 'pdf-a', source_path: 'skills/pdf', is_active: true },
      { id: 42, name: 'pdf-b', source_path: 'data/skills/pdf', is_active: true },
    ],
    diskPaths: [R('pdf')],
  });

  assert.equal(result.ok, true);
  assert.deepStrictEqual(result.missingOnDisk, []);
  assert.deepStrictEqual(result.inactiveMissingOnDisk, []);
  assert.deepStrictEqual(result.unregistered, []);
  // 两行归并成同一个**绝对路径** ⇒ resolvedPath 字面一致（不是目录名）
  assert.deepStrictEqual(result.duplicateSourcePath, [
    { source_path: 'data/skills/pdf', ids: [41, 42] },
  ]);
});

test('reconcileSkillLedger：磁盘路径不做 trim、只容忍尾部斜杠', () => {
  // `" x "` 与 `"x"` 是两个不同目录（修前的 trim 会把它们合并）
  const spaced = reconcileSkillLedger({
    dbRows: [],
    diskPaths: [R(' x '), R('x')],
  });
  assert.deepStrictEqual(spaced.unregistered, [' x ', 'x']);

  // 尾部斜杠仍然容忍：`data/skills/pdf/` 与 `data/skills/pdf` 是同一目录
  const trailing = reconcileSkillLedger({
    dbRows: [
      { id: 51, name: 'pdf', source_path: 'skills/pdf', is_active: true },
    ],
    diskPaths: ['data/skills/pdf/'],
  });
  assert.equal(trailing.ok, true);
  assert.deepStrictEqual(trailing.unregistered, []);
});

test('reconcileSkillLedger：missingOnDisk 保留输入行序（行序稳定靠 CLI 的 ORDER BY id）', () => {
  const result = reconcileSkillLedger({
    dbRows: [
      { id: 5, name: 'b-missing', source_path: 'skills/b-missing', is_active: true },
      { id: 2, name: 'a-missing', source_path: 'skills/a-missing', is_active: true },
    ],
    diskPaths: [],
  });

  assert.equal(result.ok, false);
  assert.deepStrictEqual(result.missingOnDisk.map((row) => row.id), [5, 2]);
});
