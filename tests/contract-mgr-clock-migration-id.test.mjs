// #1326 追加：钉住 `apps/contract-mgr/migrations/20250520_register_clock.js` 的 id 生成
//
// 【为什么钉这个文件】它是本仓**没有任何 runner 引用**的手工迁移（`grep -rn "contract-mgr/migrations"`
//   在 server/lib/scripts/apps 里 0 命中），所以它的 `up()` 从来没在测试或 CI 里跑过。master 上那行写的是
//   `require('../../lib/utils.js').default.newID(20)`，里面**叠了两个独立 bug**：
//   1) 这个文件是 ESM（仓库根 `package.json` 是 `"type": "module"`，`apps/contract-mgr/` 没有自己的
//      package.json）⇒ ESM 作用域里没有 `require`，真用桩子跑 `up()` 实测抛
//      `ReferenceError: require is not defined`（master 与切片 3b 交回的版本都抛，属既有潜伏 bug，
//      不是切片 3b 引入，3b 只是忠实保留了原写法）；
//   2) 相对路径少一层：`apps/contract-mgr/migrations/` 到 `lib/` 要上跳**三层**，`../../lib/...` 指向的是
//      `apps/lib/...`。就算 `require` 可用也会 `Cannot find module .../apps/lib/utils.js`。
//   ⇒ 两条都修掉并钉住，否则谁手动跑它都会在插主键那一步炸。
//
// 【注入什么变异会红】
//   1) 把 import 换回裸 `require('../../../lib/id.js')` ⇒ 第 1 格（静态：ESM 文件里不许出现裸 require）红，
//      第 2 格也跟着抛 ReferenceError；
//   1b) 相对路径少写一层（`../../lib/id.js`）⇒ 第 1 格的路径断言红，第 2 格抛 Cannot find module
//      （这正是 master 原样里的第二个 bug）；
//   2) 把 `newId('app_clock_registry')` 换回 `Utils.newID(20)` ⇒ 第 2 格红（`acr_` 前缀缺失、主体长度不对）；
//   3) `up()` 里不再插 `app_clock_registry` ⇒ 第 2 格红（断言「恰好一条 INSERT」）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { looksLikeOrderedId } from '../lib/id.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = path.join(
  REPO_ROOT,
  'apps/contract-mgr/migrations/20250520_register_clock.js',
);

test('格 1｜该迁移是 ESM 文件，里面不许出现裸 require()', () => {
  const src = fs.readFileSync(MIGRATION, 'utf8');
  assert.match(src, /^import \{ newId \} from '\.\.\/\.\.\/\.\.\/lib\/id\.js';$/m);
  assert.doesNotMatch(
    src,
    /(^|[^.\w])require\s*\(/,
    'ESM 文件里 require 未定义（真跑到这一行必抛 ReferenceError），要拿 lib/id.js 就用 import',
  );
  assert.doesNotMatch(
    src,
    /from '\.\.\/\.\.\/lib\//,
    '从 apps/contract-mgr/migrations/ 到 lib/ 要上跳三层，`../../lib/` 指的是 apps/lib/（master 原样的第二个 bug）',
  );
});

test('格 2｜真跑 up()：插进 app_clock_registry 的主键必须是 acr_ 的有序形状', async () => {
  const migration = (await import(`file://${MIGRATION}`)).default;
  const inserts = [];
  const sequelize = {
    QueryTypes: { SELECT: 'SELECT' },
    query: async (sql, options) => {
      if (/INSERT/i.test(sql)) {
        inserts.push(options.replacements[0]);
        return [{ insertId: 1 }, []];
      }
      // SELECT 两处：mini_apps 存在性检查（mysql2 风格 [rows, fields]）与 check() 的 QueryTypes.SELECT
      if (/FROM mini_apps/i.test(sql)) return [[{ id: 'contract-mgr' }], []];
      return [{ id: 'acr_existing' }];
    },
  };

  await migration.up(sequelize);

  assert.equal(inserts.length, 1, `up() 应该恰好插一条，实得 ${inserts.length} 条`);
  assert.match(
    inserts[0],
    /^acr_/,
    `主键必须带 app_clock_registry 的前缀 acr_，实得：${inserts[0]}`,
  );
  assert.ok(
    looksLikeOrderedId(inserts[0]),
    `主键必须匹配「前缀_ + 9 位时间戳 + 1 位工位 + 10 位同毫秒计数」，实得：${inserts[0]}`,
  );
});
