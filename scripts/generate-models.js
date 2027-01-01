/**
 * 使用 sequelize-auto 从数据库生成 Sequelize 模型
 * 
 * 运行前确保：
 * 1. 数据库已创建并运行
 * 2. .env 文件已配置正确的数据库连接信息
 * 
 * 运行: node scripts/generate-models.js
 */

import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import SequelizeAuto from 'sequelize-auto';
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';

// 显式指定 .env 文件路径（项目根目录）
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });

// 数据库配置
const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT) || 3306,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  dialect: 'mysql',
  // 可选：指定要生成的表，null 表示全部（仍会应用下方 _backup* 排除规则）
  tables: null,
};

// 验证必需的环境变量
if (!dbConfig.database || !dbConfig.user || !dbConfig.password) {
  console.error('❌ Error: DB_NAME, DB_USER, and DB_PASSWORD are required in .env file');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// issue #1327：排除表名以 `_backup` 开头的表（`_backup*`）。
// 理由：库里存在运维留下的备份表（如 `_backup_mcp_servers_20260820`），它们与业务
// 模型无关，不过滤就会被 sequelize-auto 一并生成成模型，污染 models/ 并被
// init-models.js 装载。规则显式写在这里（而不是靠人肉记住删文件），生成器可重复跑。
// ---------------------------------------------------------------------------
const EXCLUDED_TABLE_PREFIX = '_backup';

async function resolveTablesToGenerate() {
  const conn = await mysql.createConnection({
    host: dbConfig.host,
    port: dbConfig.port,
    user: dbConfig.user,
    password: dbConfig.password,
    database: dbConfig.database,
  });
  try {
    const [rows] = await conn.query('SHOW TABLES');
    const key = Object.keys(rows[0])[0];
    const allTables = rows.map((r) => r[key]).sort();
    const excluded = allTables.filter((t) => t.startsWith(EXCLUDED_TABLE_PREFIX));
    const included = allTables.filter((t) => !t.startsWith(EXCLUDED_TABLE_PREFIX));
    // 打印被排除的表名与数量，别静默
    console.log(`🚫 Excluded ${excluded.length} \`${EXCLUDED_TABLE_PREFIX}*\` backup table(s):`);
    excluded.forEach((t) => console.log(`   - ${t}`));
    console.log(`✅ Tables to generate: ${included.length}`);
    console.log('');
    // 若显式指定了 tables，则在其基础上再套同一排除规则（规则对所有入口一致）
    const base = dbConfig.tables ? dbConfig.tables : included;
    return base.filter((t) => !t.startsWith(EXCLUDED_TABLE_PREFIX));
  } finally {
    await conn.end();
  }
}

dbConfig.tables = await resolveTablesToGenerate();

// 输出目录（直接生成到 models/ 目录）
const outputDir = path.join(__dirname, '..', 'models');

// 确保输出目录存在
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}

console.log('🔄 Generating Sequelize models from database...');
console.log(`   Database: ${dbConfig.database}`);
console.log(`   Host: ${dbConfig.host}:${dbConfig.port}`);
console.log(`   Output: ${outputDir}`);
console.log('');

// 创建 SequelizeAuto 实例
const auto = new SequelizeAuto(
  dbConfig.database,
  dbConfig.user,
  dbConfig.password,
  {
    host: dbConfig.host,
    port: dbConfig.port,
    dialect: dbConfig.dialect,
    directory: outputDir,
    caseFile: 'pascal',         // 文件名使用 PascalCase（与表名一致）
    caseModel: 'pascal',        // 模型名使用 PascalCase
    caseProp: 'camel',          // 属性名使用 camelCase
    singularize: true,          // 模型名单数化
    lang: 'esm',                // 使用 ES Module 语法
    tables: dbConfig.tables,    // 由 resolveTablesToGenerate() 得出（已剔除 _backup*）
    additional: {
      timestamps: false,        // 表中没有统一的时间戳字段
      freezeTableName: true,    // 保持表名不变
    },
  }
);

// 运行生成
auto.run()
  .then((data) => {
    console.log('\n✅ Models generated successfully!');
    console.log(`\n📁 Generated files are in: ${outputDir}`);
    
    // 显示生成的表
    const tables = Object.keys(data.tables);
    console.log(`\n📊 Tables (${tables.length}):`);
    tables.forEach(table => console.log(`   - ${table}`));
    
    console.log('\n⚠️  Note: Model associations are auto-generated from foreign keys.');
    console.log('   You may still need to adjust field types or add validation rules.');
  })
  .catch((err) => {
    console.error('\n❌ Failed to generate models:', err.message);
    if (err.original) {
      console.error('   Original error:', err.original.message);
    }
    process.exit(1);
  });


