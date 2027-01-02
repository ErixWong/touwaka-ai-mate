/**
 * grep 的 worker 入口（issue #1343 评审补修）
 *
 * 存在的唯一理由：pattern 是模型/用户给的正则，`(a+)+$` 这类在主进程同步匹配会 ReDoS，
 * Promise.race 式的超时掐不断同步代码。跑在 worker_threads 里，主进程就能用
 * worker.terminate() 硬杀它。
 */

import { parentPort, workerData } from 'worker_threads';
import { grepInTarget } from './fs-grep-core.js';

const { targetPath, params, limits } = workerData;

try {
  const result = await grepInTarget({ targetPath, params, limits });
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error.message });
}
