/**
 * issue #1331 静态守卫：scripts/upgrade-database.js 不得再把库名硬编码进迁移步骤的 check。
 *
 * 由来：步骤 `app_invoice/contract extension tables FK migrate to autonomous tables` 的
 * check() 曾把待查项写成 `expectDb: 'touwaka_mate'` 并拿它去查 INFORMATION_SCHEMA，
 * 而 migrate() 用的是 `process.env.DB_NAME || 'touwaka_mate'` ⇒ DB_NAME 为别的库名时
 * check 查的是别人的 schema，恒返回"已做过"，该步骤在改名库上永不执行。
 *
 * 本闸只钉**可机械判定的事实**（源码文本层面的两件事），不审注释/文案语义：
 *   (a) 源码里不再出现 `expectDb` 标识符；
 *   (b) 每个 `touwaka_mate` 字面量（单引号或双引号）所在行都必须是"默认值兜底"形态
 *       （`process.env.DB_NAME || 'touwaka_mate'`）——即它只作为环境变量缺失时的兜底存在。
 *
 * 连库无关：本文件只读源码文本，`node --test` 单跑必过。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE_PATH = path.join(REPO_ROOT, "scripts", "upgrade-database.js");
const source = readFileSync(SOURCE_PATH, "utf8");
const lines = source.split(/\r?\n/);

// 默认库名兜底的唯一合法形态：process.env.DB_NAME || 'touwaka_mate'（单双引号都算）
const DEFAULT_FALLBACK = /process\.env\.DB_NAME\s*\|\|\s*['"]touwaka_mate['"]/;
// 单引号与双引号都必须匹配：主 agent 实测只写单引号时，`schema: "touwaka_mate"` 这类
// 双引号 + 换字段名的硬编码会绕过本闸（把库名重新写死、病根原样长回来）。
const LITERAL = /['"]touwaka_mate['"]/;

test("upgrade-database.js no longer carries the expectDb identifier (issue #1331)", () => {
  const hits = lines
    .map((line, index) => ({ line, no: index + 1 }))
    .filter(({ line }) => /\bexpectDb\b/.test(line));

  assert.deepEqual(
    hits,
    [],
    `expectDb must be gone: hardcoded per-item db names make a migration check read the wrong ` +
      `schema when DB_NAME differs. Offending lines: ` +
      `${hits.map(({ no, line }) => `${no}: ${line.trim()}`).join(" | ")}`,
  );
});

test("every 'touwaka_mate' literal in upgrade-database.js is a DB_NAME default fallback", () => {
  const offenders = lines
    .map((line, index) => ({ line, no: index + 1 }))
    .filter(({ line }) => LITERAL.test(line) && !DEFAULT_FALLBACK.test(line));

  assert.deepEqual(
    offenders,
    [],
    `'touwaka_mate' may only appear as \`process.env.DB_NAME || 'touwaka_mate'\` — a literal used ` +
      `anywhere else pins the migration to one database name. Offending lines: ` +
      `${offenders.map(({ no, line }) => `${no}: ${line.trim()}`).join(" | ")}`,
  );
});
