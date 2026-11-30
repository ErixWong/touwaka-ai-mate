/**
 * 技能台账（`skills` 表）与磁盘技能目录（`data/skills/`）的对账 —— 纯函数（issue #1318）
 *
 * ── 权威口径（本模块的唯一判据，勿改）────────────────────────────────────────────
 * **以 DB 为权威**：`skills.is_active = 1` 的行**必须**在磁盘上有对应目录，缺了就是漂移，
 * 必须判失败（`ok = false`）。反过来，磁盘上出现 DB 未登记的目录**只报不判失败**
 * （`unregistered`）——那可能是还没注册的技能草稿，磁盘不是权威，不能反过来否决 DB。
 * 同理，`is_active = 0` 的行缺目录也只报不判失败（`inactiveMissingOnDisk`）：
 * 停用的技能本就可能已被清理，把它判红只会淹没真问题。
 *
 * ── 为什么单独一个模块 ────────────────────────────────────────────────────────────
 * `skills` 表与 `data/skills/` 已经漂移（DB 有 `kb-editor` 行但磁盘无目录；磁盘有
 * `wikijs` 目录但 DB 无行），而**没有任何机器判据能发现**这件事。本模块把「怎么算漂移」
 * 抽成可测的纯函数（不连库、不碰 fs），CLI（`scripts/check-skill-ledger.mjs`）与未来的
 * 加载期校验都只能复用这里的判据，不许各写一份——否则「闸说一致、加载说缺目录」会长期并存。
 *
 * ── 纯函数纪律 ────────────────────────────────────────────────────────────────────
 * 本文件**不许**出现 fs 访问、`path.resolve`、`process.env`、`process.cwd()` 等副作用：
 * 只允许 `node:path` 的 `basename` / `join` / `isAbsolute`（纯字符串运算）。
 * 路径基准（`data/skills` 的绝对位置）由调用方通过 `skillsRoot` 传入，函数内部不推导。
 * 同一输入永远同一输出，测试据此钉死字面值；但**并非所有数组都排序**：
 * `unregistered` 与 `duplicateSourcePath` 排序后返回，`missingOnDisk` /
 * `inactiveMissingOnDisk` **保留输入行序**（本函数不做二次排序），行序稳定性由调用方
 * SQL 的 `ORDER BY id` 保证（见 `scripts/check-skill-ledger.mjs`）。
 */

import { basename, isAbsolute, join } from 'node:path';

/**
 * 归一化 `skills.source_path`，让 `skills/x`、`data/skills/x`、`x` 三种写法可比。
 *
 * 规则（顺序即语义）：
 *   1. 非字符串（`null` / `undefined` / 数字等）→ `''`；
 *   2. 去掉首尾空白；
 *   3. 反斜杠全部换成正斜杠（Windows 注册的技能写的是 `skills\erix-ssh`，见
 *      `lib/paths.js:143` `getSkillPath()` 与 `lib/skill-loader.js` 的同款归一化）；
 *   4. 反复去掉开头的 `./`（`./skills/x` 与 `skills/x` 是同一目录）；
 *   5. 去掉尾部多余的 `/`（`skills/x/` 与 `skills/x` 是同一目录）。
 *
 * 刻意**不做**的：不剥 `skills/` / `data/skills/` 前缀（那是「取目录名」的事，见
 * {@link skillDirName}）、不解析成绝对路径（会引入 `cwd` 副作用）、不动大小写。
 *
 * @param {string|null|undefined} sourcePath 原始 `skills.source_path`
 * @returns {string} 归一化后的路径；无法归一化时为 `''`
 *
 * @example
 * normalizeSkillSourcePath('skills\\erix-ssh')  // => 'skills/erix-ssh'
 * normalizeSkillSourcePath('./skills/erix-ssh/')// => 'skills/erix-ssh'
 */
export function normalizeSkillSourcePath(sourcePath) {
  if (typeof sourcePath !== 'string') {
    return '';
  }

  let normalized = sourcePath.trim().replace(/\\/g, '/');

  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }

  normalized = normalized.replace(/\/+$/, '');

  return normalized;
}

/**
 * 从 `source_path` 取出 `data/skills/` 下的**直接子目录名**（对账用的比对键）。
 *
 * 剥离顺序：先 {@link normalizeSkillSourcePath}，再依次尝试剥 `data/skills/`、`skills/`
 * 前缀，最后取第一段路径——磁盘扫描只枚举直接子目录，所以 `skills/foo/bar` 归到 `foo`。
 * 绝对路径（`/srv/data/skills/x`）取最后一个 `skills/` 之后的段，取不到就用 `basename`。
 *
 * @param {string|null|undefined} sourcePath 原始 `skills.source_path`
 * @returns {string} 目录名；空/非法输入时 `''`（调用方据此判「无法定位目录」）
 */
export function skillDirName(sourcePath) {
  const normalized = normalizeSkillSourcePath(sourcePath);
  if (!normalized) {
    return '';
  }

  if (isAbsolute(normalized)) {
    const matched = normalized.match(/(?:^|\/)skills\/([^/]+)/);
    return matched ? matched[1] : basename(normalized);
  }

  let rest = normalized;
  if (rest.startsWith('data/skills/')) {
    rest = rest.slice('data/skills/'.length);
  } else if (rest.startsWith('skills/')) {
    rest = rest.slice('skills/'.length);
  }

  return rest.split('/')[0] || '';
}

/**
 * 存在性比较**唯一**允许的归一化：去尾部斜杠（`/a/b/` 与 `/a/b` 是同一目录）。
 * 刻意不做别的：不 trim、不剥前缀、不折叠 `.`、不动大小写——多做任何一步都会让对账比
 * 运行时更宽容，从而漏掉真漂移（issue #1318 评审第 ① 条）。
 */
function stripTrailingSlashes(value) {
  return String(value ?? '').replace(/\/+$/, '');
}

/**
 * 缺省的 `source_path` 解析器：**逐字镜像** `lib/paths.js:getSkillPath()` 的语义，
 * 只是把路径基准从 `getSkillsPath()`（读 `process.env`）换成调用方传入的 `skillsRoot`，
 * 以保持本模块的纯函数纪律。
 *
 * 语义（顺序即语义，与 `getSkillPath()` 一一对应）：
 *   1. falsy / 非字符串 → `null`（对应 `getSkillPath()` 的 `if (!sourcePath) return null`）；
 *   2. 绝对路径**原样返回**（在反斜杠归一化**之前**判断，与 `getSkillPath()` 同序）；
 *   3. `\` → `/`，且**只去掉一层** `./`（`././skills/x` 因此映射成 `<root>/skills/x`，
 *      与运行时一致——这正是「对账说存在、运行时打不开」的那类漂移）；
 *   4. 去尾部 `/`；
 *   5. `skills/x` 与 `data/skills/x` 都映射成 `join(skillsRoot, 'x')`；
 *   6. 其他一律 `join(skillsRoot, p)`。
 *
 * CLI 不走这条缺省分支：它注入真的 `getSkillPath`（见 `scripts/check-skill-ledger.mjs`），
 * 保证对账与运行时用的是**同一个**解析器；本函数只是给「不想引 `lib/paths.js`」的调用方
 * 一个同语义的纯实现，并有自己的测试用例钉住。
 *
 * @param {string} skillsRoot 技能根目录（相对或绝对，调用方决定）
 * @returns {(sourcePath: string|null|undefined) => string|null}
 */
function createDefaultResolveSourcePath(skillsRoot) {
  return (sourcePath) => {
    if (!sourcePath || typeof sourcePath !== 'string') {
      return null;
    }

    if (isAbsolute(sourcePath)) {
      return stripTrailingSlashes(sourcePath);
    }

    const normalized = stripTrailingSlashes(
      sourcePath.replace(/\\/g, '/').replace(/^\.\//, ''),
    );

    if (normalized.startsWith('skills/')) {
      return join(skillsRoot, normalized.slice('skills/'.length));
    }

    if (normalized.startsWith('data/skills/')) {
      return join(skillsRoot, normalized.slice('data/skills/'.length));
    }

    return join(skillsRoot, normalized);
  };
}

/**
 * 稳定排序：数字按数值升序，其余按字符串升序；数字排在非数字之前。
 * 目的是让 `ids`（DB 主键，可能是数字自增也可能是字符串 mark）在任何驱动返回顺序下
 * 都给出同一份输出——测试要钉字面值，排序规则不能是「看 mysql2 心情」。
 */
function compareStable(a, b) {
  const aNum = typeof a === 'number';
  const bNum = typeof b === 'number';
  if (aNum && bNum) {
    return a - b;
  }
  if (aNum !== bNum) {
    return aNum ? -1 : 1;
  }
  const aStr = String(a);
  const bStr = String(b);
  if (aStr < bStr) return -1;
  if (aStr > bStr) return 1;
  return 0;
}

/**
 * 对账 `skills` 台账与磁盘技能目录。
 *
 * @param {object} input
 * @param {Array<{id:*, name?:string, source_path?:string|null, is_active:boolean}>} [input.dbRows]
 *        `skills` 表行；**`is_active` 必须已由调用方转成 boolean**（`BIT(1)` 的原始值是
 *        `Buffer`，在纯函数里判会静默恒真，故本函数只认 `=== true`）。
 * @param {string[]} [input.diskPaths] 磁盘上扫到的技能目录**绝对路径**（一层，不递归）；
 *        CLI 侧用 `join(getSkillsPath(), name)` 生成。**不做 `trim()`**：真实目录名可以
 *        带首尾空格，trim 会把 `" x "` 与 `"x"` 归并成一个不存在的目录。
 * @param {string} [input.skillsRoot] 缺省解析器的路径基准，默认 `'data/skills'`；CLI 传
 *        `getSkillsPath()` 以得到绝对路径。函数内部不推导它。
 * @param {(sourcePath: string|null|undefined) => string|null} [input.resolveSourcePath]
 *        **注入的解析器**，CLI 传真 `getSkillPath`（`lib/paths.js`）——对账与运行时用同
 *        一个解析器才能天然一致。缺省用 {@link createDefaultResolveSourcePath}（同语义纯函数）。
 * @returns {{
 *   ok: boolean,
 *   missingOnDisk: Array<{id:*, name:string, source_path:string, dirName:string, resolvedPath:string}>,
 *   unregistered: string[],
 *   inactiveMissingOnDisk: Array<{id:*, name:string, source_path:string, dirName:string, resolvedPath:string}>,
 *   duplicateSourcePath: Array<{source_path:string, ids:*[]}>
 * }} 对账结果，语义如下：
 *   - `ok`：**只由 `missingOnDisk` 是否为空决定**（以 DB 为权威；其余三段只报不判失败）。
 *   - 存在性判定：`resolveSourcePath(row.source_path)` 是否**逐字等于**某个 `diskPaths` 元素
 *     （比较前两边只做 `replace(/\/+$/, '')`，没有其他归一化）。绝对路径 source_path 不会
 *     因为同名目录在 `skillsRoot` 下就被判存在；`skills/pdf/missing` 也不会因为磁盘有
 *     `pdf` 就被判存在（两者都是评审 ① 里的假 `ok`）。
 *     `source_path` 为空/解析不出路径（`null`）的活跃行也算缺（它根本定位不到目录）。
 *   - `unregistered`：磁盘有、DB 未登记的**目录名**（升序；`basename(diskPath)`）。DB 里
 *     **任何**行（含 `is_active=0`）取到的目录名都算「已登记」——停用的技能目录不该被
 *     报成野生目录。
 *   - `inactiveMissingOnDisk`：`is_active = false` 且磁盘无目录的行，只报不判失败。
 *   - `duplicateSourcePath`：多行解析到**同一绝对路径**（所以 `skills/pdf` 与
 *     `data/skills/pdf` 会算重复）。`source_path` 字段装的是归并键（解析后的绝对路径），
 *     `ids` 升序。只报不判失败：重复本身不使运行时行为错误，但会让「哪行是权威」变得不可判读。
 */
export function reconcileSkillLedger({
  dbRows = [],
  diskPaths = [],
  skillsRoot = join('data', 'skills'),
  resolveSourcePath,
} = {}) {
  const resolve = typeof resolveSourcePath === 'function'
    ? resolveSourcePath
    : createDefaultResolveSourcePath(skillsRoot);

  const rows = (Array.isArray(dbRows) ? dbRows : []).map((row) => {
    const sourcePath = typeof row?.source_path === 'string' ? row.source_path : '';
    const resolvedRaw = resolve(sourcePath);
    const resolvedPath = typeof resolvedRaw === 'string' ? stripTrailingSlashes(resolvedRaw) : '';

    return {
      id: row?.id,
      name: typeof row?.name === 'string' ? row.name : '',
      source_path: sourcePath,
      dirName: skillDirName(sourcePath),
      resolvedPath,
      isActive: row?.is_active === true,
    };
  });

  // 磁盘侧只做“去尾部斜杠”一种归一化（见 {@link stripTrailingSlashes}），且**不 trim**。
  const diskEntries = (Array.isArray(diskPaths) ? diskPaths : [])
    .map((diskPath) => stripTrailingSlashes(typeof diskPath === 'string' ? diskPath : String(diskPath ?? '')))
    .filter((diskPath) => diskPath !== '');

  const diskSet = new Set(diskEntries);

  // 存在性 = 解析后的路径与某个磁盘目录**逐字相等**（与运行时 `getSkillPath` 同一口径）。
  // `resolvedPath === ''`（source_path 空/解析不出）永远不在集合里 ⇒ 天然算缺。
  const existsOnDisk = (row) => diskSet.has(row.resolvedPath);

  const missingOnDisk = rows
    .filter((row) => row.isActive && !existsOnDisk(row))
    .map(({ isActive, ...rest }) => rest);

  const inactiveMissingOnDisk = rows
    .filter((row) => !row.isActive && !existsOnDisk(row))
    .map(({ isActive, ...rest }) => rest);

  const registeredDirs = new Set(rows.map((row) => row.dirName).filter((dir) => dir !== ''));

  const unregistered = [...new Set(diskEntries.map((diskPath) => basename(diskPath)))]
    .filter((dir) => !registeredDirs.has(dir))
    .sort(compareStable);

  const groups = new Map();
  for (const row of rows) {
    if (row.resolvedPath === '') {
      continue;
    }
    if (!groups.has(row.resolvedPath)) {
      groups.set(row.resolvedPath, []);
    }
    groups.get(row.resolvedPath).push(row.id);
  }

  const duplicateSourcePath = [...groups.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([source_path, ids]) => ({ source_path, ids: [...ids].sort(compareStable) }))
    .sort((a, b) => compareStable(a.source_path, b.source_path));

  return {
    ok: missingOnDisk.length === 0,
    missingOnDisk,
    unregistered,
    inactiveMissingOnDisk,
    duplicateSourcePath,
  };
}
