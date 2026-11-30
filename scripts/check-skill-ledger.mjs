#!/usr/bin/env node
/**
 * 技能台账（`skills` 表）与磁盘技能目录（`data/skills/`）的对账闸（issue #1318）
 *
 * 判据全部来自 `lib/skill-ledger.js` 的纯函数 `reconcileSkillLedger()`，本文件只做三件事：
 *   1. 连库读 `SELECT id, name, source_path, is_active FROM skills`（**只读，不修数据**：
 *      本命令一条 UPDATE/INSERT/DELETE 都没有，也永远不会碰 `data/skills/` 下的文件）；
 *   2. 扫 `getSkillsPath()` 的**直接子目录**（一层，不递归）；
 *   3. 打印四段漂移明细并按 `ok` 决定退出码。
 *
 * 权威口径：**以 DB 为权威**——`is_active = 1` 的行必须在磁盘存在（缺 ⇒ 判失败）；
 * 磁盘上未登记的目录只报不判失败（可能是还没注册的技能草稿）。详见 `lib/skill-ledger.js` 头注释。
 *
 * 用法：
 *   DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=touwaka DB_PASSWORD=*** DB_NAME=touwaka_mate \
 *     node scripts/check-skill-ledger.mjs            # 人读的四段报告
 *   node scripts/check-skill-ledger.mjs --json       # 原始结果 JSON，供脚本消费
 *   node scripts/check-skill-ledger.mjs --help
 *
 * `DB_*` 也可由 `.env` 提供（照 `scripts/inspect-multimodal-models.js` 的 `dotenv.config()` 模板）。
 *
 * 退出码：
 *   0 = `ok = true`（无 `missingOnDisk`；`unregistered` / `inactiveMissingOnDisk` /
 *       `duplicateSourcePath` 只报不判失败）
 *   1 = 有 `missingOnDisk`（DB 活跃但磁盘无目录）
 *   2 = 连库失败 / 缺 `DB_*` 环境变量 / 参数错误
 */

import dotenv from 'dotenv';
dotenv.config();

import { readdirSync } from 'node:fs';
import Database from '../lib/db.js';
import { getSkillsPath, getSkillPath } from '../lib/paths.js';
import { reconcileSkillLedger } from '../lib/skill-ledger.js';
import { bitToBoolean } from '../lib/llm-kit-adapters/bit-column.js';

const USAGE = `用法: node scripts/check-skill-ledger.mjs [--json] [--help]
需要环境变量: DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME（或写在 .env 里）
退出码: 0=一致 / 1=DB 活跃技能缺目录 / 2=连库或参数错误（本命令只读，不修数据）`;

const args = process.argv.slice(2);
let asJson = false;
for (const arg of args) {
  if (arg === '--json') {
    asJson = true;
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else {
    console.error(`未知参数: ${arg}`);
    console.error(USAGE);
    process.exit(2);
  }
}

const REQUIRED_ENV = ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'];
const missingEnv = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missingEnv.length > 0) {
  console.error(`缺少环境变量: ${missingEnv.join(', ')}`);
  console.error(USAGE);
  process.exit(2);
}

/**
 * 只扫 `data/skills` 的直接子目录名（`withFileTypes` + `isDirectory()`）。
 * 目录不存在时返回空数组——那本身就是最大的漂移，交给对账段报出来。
 */
function listSkillDirs(skillsRoot) {
  try {
    return readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    console.error(`无法读取技能目录 ${skillsRoot}: ${error.message}`);
    return [];
  }
}

const skillsRoot = getSkillsPath();
const db = new Database({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

// 退出码集中决定：`process.exit()` 会跳过 `finally`，所以先记账、关掉连接、最后才退出。
let exitCode = 2;

try {
  await db.connect();

  const rows = await db.query(
    `SELECT id, name, source_path, is_active FROM skills`
  );

  // `is_active` 是 BIT(1)：lib/db.js 的连接级 typeCast 通常已转 boolean，但不许依赖连接配置，
  // 统一过仓内唯一实现 bitToBoolean()（认 Buffer / Uint8Array / number / string / boolean / null）。
  const dbRows = rows.map((row) => ({
    id: row.id,
    name: row.name,
    source_path: row.source_path,
    is_active: bitToBoolean(row.is_active),
  }));
  const diskDirs = listSkillDirs(skillsRoot);

  const result = reconcileSkillLedger({ dbRows, diskDirs, skillsRoot });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    exitCode = result.ok ? 0 : 1;
  } else {
    console.log(
      result.ok
        ? `OK: DB 与磁盘一致（${dbRows.length} 个技能）`
        : `不 OK: DB 活跃技能缺目录 ${result.missingOnDisk.length} 个（skills 台账共 ${dbRows.length} 行，磁盘目录 ${diskDirs.length} 个）`
    );

    console.log(`\n[1] missingOnDisk —— DB 活跃但磁盘无目录（${result.missingOnDisk.length} 项，判失败）`);
    for (const item of result.missingOnDisk) {
      console.log(
        `  - id=${item.id} name=${item.name} source_path=${item.source_path || '(空)'} ` +
        `resolvedPath=${getSkillPath(item.source_path) || '(无法解析)'}`
      );
    }

    console.log(`\n[2] unregistered —— 磁盘有但 DB 未登记（${result.unregistered.length} 项，只报不判失败）`);
    for (const dir of result.unregistered) {
      console.log(`  - ${dir}`);
    }

    console.log(`\n[3] inactiveMissingOnDisk —— 停用且磁盘无目录（${result.inactiveMissingOnDisk.length} 项，只报不判失败）`);
    for (const item of result.inactiveMissingOnDisk) {
      console.log(
        `  - id=${item.id} name=${item.name} source_path=${item.source_path || '(空)'} ` +
        `resolvedPath=${getSkillPath(item.source_path) || '(无法解析)'}`
      );
    }

    console.log(`\n[4] duplicateSourcePath —— 多行指向同一目录（${result.duplicateSourcePath.length} 项，只报不判失败）`);
    for (const item of result.duplicateSourcePath) {
      console.log(`  - source_path=${item.source_path} ids=${JSON.stringify(item.ids)}`);
    }

    exitCode = result.ok ? 0 : 1;
  }
} catch (error) {
  console.error(`对账失败（连库/查询错误）: ${error.message}`);
  exitCode = 2;
} finally {
  await db.close();
}

process.exit(exitCode);
