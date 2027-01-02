/**
 * 测试沙箱 fs 模块路径限制
 *
 * 实现来自 lib/sandbox-fs.js（唯一实现，issue #1342 起不再复制粘贴）
 *
 * 运行方式：node tests/test-sandbox-fs-restriction.js
 */

import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRestrictedFs } from '../lib/sandbox-fs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 测试用例
async function runTests() {
  const testDataDir = path.join(__dirname, 'test-sandbox-data');
  const outsideDir = path.join(__dirname, 'outside-sandbox');

  // 创建测试目录
  if (!fs.existsSync(testDataDir)) {
    fs.mkdirSync(testDataDir, { recursive: true });
  }
  if (!fs.existsSync(outsideDir)) {
    fs.mkdirSync(outsideDir, { recursive: true });
  }

  // 创建测试文件
  const allowedFile = path.join(testDataDir, 'allowed.txt');
  const disallowedFile = path.join(outsideDir, 'disallowed.txt');

  fs.writeFileSync(allowedFile, 'This file is in allowed path', 'utf-8');
  fs.writeFileSync(disallowedFile, 'This file is outside allowed path', 'utf-8');

  // 创建受限 fs
  const restrictedFs = createRestrictedFs([testDataDir], testDataDir);

  console.log('='.repeat(60));
  console.log('沙箱 fs 路径限制测试');
  console.log('='.repeat(60));
  console.log(`允许的路径: ${testDataDir}`);
  console.log(`禁止的路径: ${outsideDir}`);
  console.log('');

  let passed = 0;
  let failed = 0;

  // 测试 1: 允许读取允许路径内的文件
  try {
    const content = restrictedFs.readFileSync(allowedFile, 'utf-8');
    console.log(`✅ 测试 1 通过: 可以读取允许路径内的文件`);
    passed++;
  } catch (error) {
    console.log(`❌ 测试 1 失败: ${error.message}`);
    failed++;
  }

  // 测试 2: 禁止读取允许路径外的文件
  try {
    restrictedFs.readFileSync(disallowedFile, 'utf-8');
    console.log(`❌ 测试 2 失败: 应该禁止读取允许路径外的文件`);
    failed++;
  } catch (error) {
    if (error.message.includes('Path not allowed')) {
      console.log(`✅ 测试 2 通过: 正确阻止了禁止路径的访问`);
      passed++;
    } else {
      console.log(`❌ 测试 2 失败: 错误类型不正确 - ${error.message}`);
      failed++;
    }
  }

  // 测试 3: existsSync 检查
  try {
    restrictedFs.existsSync(disallowedFile);
    console.log(`❌ 测试 3 失败: existsSync 应该被阻止`);
    failed++;
  } catch (error) {
    if (error.message.includes('Path not allowed')) {
      console.log(`✅ 测试 3 通过: existsSync 被正确阻止`);
      passed++;
    } else {
      console.log(`❌ 测试 3 失败: 错误类型不正确 - ${error.message}`);
      failed++;
    }
  }

  // 测试 4: 允许写入允许路径内的文件
  try {
    const testWriteFile = path.join(testDataDir, 'test-write.txt');
    restrictedFs.writeFileSync(testWriteFile, 'test content', 'utf-8');
    console.log(`✅ 测试 4 通过: 可以写入允许路径内的文件`);
    passed++;
    // 清理
    fs.unlinkSync(testWriteFile);
  } catch (error) {
    console.log(`❌ 测试 4 失败: ${error.message}`);
    failed++;
  }

  // 测试 5: 禁止写入允许路径外的文件
  try {
    restrictedFs.writeFileSync(disallowedFile, 'test content', 'utf-8');
    console.log(`❌ 测试 5 失败: 应该禁止写入允许路径外的文件`);
    failed++;
  } catch (error) {
    if (error.message.includes('Path not allowed')) {
      console.log(`✅ 测试 5 通过: 正确阻止了禁止路径的写入`);
      passed++;
    } else {
      console.log(`❌ 测试 5 失败: 错误类型不正确 - ${error.message}`);
      failed++;
    }
  }

  // 测试 6: 管理员权限测试（多个允许路径）
  const adminFs = createRestrictedFs([testDataDir, outsideDir], testDataDir);
  try {
    adminFs.readFileSync(disallowedFile, 'utf-8');
    console.log(`✅ 测试 6 通过: 管理员可以访问多个路径`);
    passed++;
  } catch (error) {
    console.log(`❌ 测试 6 失败: ${error.message}`);
    failed++;
  }

  // 测试 7: 非路径方法不应该被阻止
  try {
    const stats = restrictedFs.statSync(allowedFile);
    console.log(`✅ 测试 7 通过: statSync 在允许路径内正常工作`);
    passed++;
  } catch (error) {
    console.log(`❌ 测试 7 失败: ${error.message}`);
    failed++;
  }

  // 测试 8: 相对路径应按 baseCwd 解析到允许目录
  try {
    const relativeFile = 'relative-write.txt';
    restrictedFs.writeFileSync(relativeFile, 'relative content', 'utf-8');
    const expectedPath = path.join(testDataDir, relativeFile);
    const content = fs.readFileSync(expectedPath, 'utf-8');
    if (content !== 'relative content') {
      throw new Error('写入内容不匹配');
    }
    console.log('✅ 测试 8 通过: 相对路径正确解析到工作目录');
    passed++;
    fs.unlinkSync(expectedPath);
  } catch (error) {
    console.log(`❌ 测试 8 失败: ${error.message}`);
    failed++;
  }

  // 测试 9: 相对路径越权应被阻止
  try {
    restrictedFs.writeFileSync('../escape.txt', 'escape', 'utf-8');
    console.log('❌ 测试 9 失败: 应该阻止通过相对路径越权');
    failed++;
  } catch (error) {
    if (error.message.includes('Path not allowed')) {
      console.log('✅ 测试 9 通过: 正确阻止了相对路径越权');
      passed++;
    } else {
      console.log(`❌ 测试 9 失败: 错误类型不正确 - ${error.message}`);
      failed++;
    }
  }

  // 测试 10: fs.promises 相对路径应按 baseCwd 解析
  try {
    const restrictedPromises = restrictedFs.promises;
    const relativeFile = 'promises-write.txt';
    await restrictedPromises.writeFile(relativeFile, 'promises content', 'utf-8');
    const expectedPath = path.join(testDataDir, relativeFile);
    const content = await fsPromises.readFile(expectedPath, 'utf-8');
    if (content !== 'promises content') {
      throw new Error('写入内容不匹配');
    }
    console.log('✅ 测试 10 通过: fs.promises 相对路径正确解析到工作目录');
    passed++;
    fs.unlinkSync(expectedPath);
  } catch (error) {
    console.log(`❌ 测试 10 失败: ${error.message}`);
    failed++;
  }

  // 测试 11: 允许目录内指向外部的符号链接应被拒绝（canonical 校验，issue #1342）
  const outsideLinkTarget = path.join(outsideDir, 'symlink-target.txt');
  const insideLinkPath = path.join(testDataDir, 'escape-link.txt');
  try {
    fs.writeFileSync(outsideLinkTarget, 'outside content', 'utf-8');
    // 用原生 fs 造链接，受限 fs 只负责读
    fs.symlinkSync(outsideLinkTarget, insideLinkPath);
    try {
      restrictedFs.readFileSync(insideLinkPath, 'utf-8');
      console.log('❌ 测试 11 失败: 应该阻止读取指向外部的符号链接');
      failed++;
    } catch (error) {
      if (error.message.includes('Path not allowed')) {
        console.log('✅ 测试 11 通过: 正确阻止了指向外部的符号链接');
        passed++;
      } else {
        console.log(`❌ 测试 11 失败: 错误类型不正确 - ${error.message}`);
        failed++;
      }
    }
  } catch (error) {
    console.log(`❌ 测试 11 失败: ${error.message}`);
    failed++;
  } finally {
    // 清理：先删符号链接，否则 rmdirSync 会失败
    if (fs.existsSync(insideLinkPath)) {
      fs.unlinkSync(insideLinkPath);
    }
    if (fs.existsSync(outsideLinkTarget)) {
      fs.unlinkSync(outsideLinkTarget);
    }
  }

  // 清理测试文件
  fs.unlinkSync(allowedFile);
  fs.unlinkSync(disallowedFile);
  fs.rmdirSync(testDataDir);
  fs.rmdirSync(outsideDir);

  console.log('');
  console.log('='.repeat(60));
  console.log(`测试结果: ${passed} 通过, ${failed} 失败`);
  console.log('='.repeat(60));

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error('测试执行失败:', error);
  process.exit(1);
});
