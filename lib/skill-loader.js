/**
 * Skill Loader - 技能加载器
 * 支持从文件系统或数据库加载技能
 *
 * 架构：
 * - 文件系统模式（推荐用于 Docker 共享卷）: /shared/skills/{skillId}/index.js 或 index.py
 * - 数据库模式（适合单实例）: 从 skills 表读取元数据，代码通过 source_path 从文件系统加载
 *
 * 注：index_js 和 config 字段已从 skills 表移除
 * - 代码通过 source_path 字段指定的路径从文件系统加载
 * - 配置通过 skill_parameters 表管理
 *
 * 安全说明：
 * - 技能代码在子进程中执行，提供真正的隔离
 * - 主进程通过 IPC 与子进程通信
 * - 子进程有资源限制（CPU时间、内存）
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import logger from './logger.js';
import { getSystemSettingService } from '../server/services/system-setting.service.js';
import { getDataBasePath, getSkillsPath, getSkillPath, getWorkspaceRoot, getFontsPath } from './paths.js';
import { buildSkillToolFunctionName } from './skill-tool-naming.js';
import { isRetiredSkill } from './retired-skills.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 默认超时配置（毫秒）- 实际值从系统设置读取
const DEFAULT_SKILL_EXECUTION_TIMEOUT = 60000; // 60秒
// 技能子进程最大内存（MB）
const SKILL_MEMORY_LIMIT = 128; // 128MB
// 技能运行器脚本路径
const SKILL_RUNNER_PATH = path.join(__dirname, 'skill-runner.js');

class SkillLoader {
  /**
   * @param {Database} db - 数据库实例
   * @param {object} options - 配置选项
   * @param {string} options.skillsBasePath - 文件系统模式下的基础路径（默认 data/skills）
   */
  constructor(db, options = {}) {
    this.db = db;
    // 默认使用独立的 skills 目录配置
    this.skillsBasePath = options.skillsBasePath || getSkillsPath();

    // 技能缓存
    this.skillCache = new Map();
  }

  /**
   * 加载专家启用的所有技能
   * @param {string} expertId - 专家ID
   * @returns {Promise<Array>} 技能实例列表
   */
  async loadSkillsForExpert(expertId) {
    // 从数据库获取专家启用的技能
    const skillRows = await this.db.getExpertSkills(expertId);
    
    logger.debug(`[SkillLoader] 从数据库获取到 ${skillRows.length} 个技能记录 for expert ${expertId}`);
    skillRows.forEach((row, i) => {
      logger.debug(`[SkillLoader] 技能记录 ${i + 1}: id=${row.id}, name=${row.name}, source_type=${row.source_type}, source_path=${row.source_path}`);
    });

    const skills = [];
    for (const row of skillRows) {
      if (isRetiredSkill(row)) {
        logger.info(`[SkillLoader] 跳过已退役技能: ${row.name || row.id}`);
        continue;
      }
      try {
        const skill = await this.loadSkill(row);
        if (skill) {
          skills.push(skill);
          logger.debug(`[SkillLoader] 技能加载成功: ${skill.id}`);
        }
      } catch (error) {
        logger.error(`[SkillLoader] 加载技能 ${row.id} 失败:`, error.message);
      }
    }

    logger.debug(`[SkillLoader] 专家 ${expertId} 最终加载了 ${skills.length} 个技能`);
    return skills;
  }

  /**
   * 加载单个技能
   * @param {object} skillRow - 数据库中的技能记录
   * @returns {Promise<object>} 技能实例
   */
  async loadSkill(skillRow) {
    const cacheKey = `${skillRow.id}_${skillRow.updated_at}`;

    // 检查缓存
    if (this.skillCache.has(cacheKey)) {
      return this.skillCache.get(cacheKey);
    }

    // 从数据库加载技能的工具定义
    const skill = await this.loadSkillFromDatabase(skillRow);

    // 缓存技能
    this.skillCache.set(cacheKey, skill);

    return skill;
  }

  /**
   * 从数据库加载技能（包含工具定义）
   * @param {object} skillRow - 技能数据库记录
   * @returns {Promise<object>} 技能实例
   */
  async loadSkillFromDatabase(skillRow) {
    // 合并专家级别的配置
    const expertConfig = this.parseExpertConfig(skillRow.expert_config);

    // 构建基础技能对象
    // Issue #417: 添加 mark 字段用于生成稳定的 tool_name
    const skill = {
      id: skillRow.id,
      name: skillRow.name,
      mark: skillRow.mark || skillRow.id,  // 技能标识，fallback 到 id
      description: skillRow.description,
      skillMd: skillRow.skill_md,  // 可选的 skill.md 内容
      config: expertConfig,  // 只使用专家级别的配置
      sourcePath: skillRow.source_path,  // 可选的源码路径
      tools: [],  // 稍后填充
    };

    // 从 skill_tools 表加载工具定义（传入完整 skill 对象）
    skill.tools = await this.loadSkillTools(skill);

    return skill;
  }

  /**
   * 从 skill_tools 表加载工具定义
   * @param {object} skill - 技能对象（包含 id 和 name）
   * @returns {Promise<Array>} 工具定义数组
   */
  async loadSkillTools(skill) {
    try {
      const SkillTool = this.db.getModel('skill_tool');
      if (!SkillTool) {
        logger.warn(`[SkillLoader] SkillTool model not found`);
        return [];
      }

      // 只加载非驻留工具（is_resident = 0 或 null）
      // 驻留工具（is_resident = 1）是内部使用的，不应该暴露给 LLM
      const toolRows = await SkillTool.findAll({
        where: {
          skill_id: skill.id,
          is_resident: false,  // 只加载普通工具
        },
        raw: true,
      });

      logger.debug(`[SkillLoader] 从 skill_tools 表加载了 ${toolRows.length} 个工具 for skill ${skill.id}（已过滤驻留工具）`);

      return toolRows.map(row => this.convertToolToOpenAIFormat(row, skill));
    } catch (error) {
      logger.error(`[SkillLoader] 加载技能 ${skill.id} 的工具失败:`, error.message);
      return [];
    }
  }

  /**
   * 将 skill_tools 表的记录转换为 OpenAI 工具格式
   * @param {object} toolRow - skill_tools 表的记录
   * @param {object} skill - 技能对象（包含 id 和 name）
   * @returns {object} OpenAI 格式的工具定义
   */
  convertToolToOpenAIFormat(toolRow, skill) {
    // 解析 parameters 字段
    let parameters = this.createEmptyParametersSchema();
    
    if (toolRow.parameters) {
      try {
        const paramsObj = typeof toolRow.parameters === 'string' ? JSON.parse(toolRow.parameters) : toolRow.parameters;
        if (paramsObj.type === 'object' && paramsObj.properties) {
          // 已经是完整的 JSON Schema 格式
          parameters = this.normalizeParametersSchema(paramsObj, toolRow.id);
        } else if (paramsObj.parameters) {
          // 嵌套在 parameters 字段中
          parameters = this.normalizeParametersSchema(paramsObj.parameters, toolRow.id);
        } else if (paramsObj.properties) {
          // 只有 properties 字段
          parameters = this.normalizeParametersSchema({
            type: 'object',
            properties: paramsObj.properties,
            required: paramsObj.required || [],
          }, toolRow.id);
        }
      } catch (e) {
        logger.warn(`[SkillLoader] 解析 parameters 字段失败 for tool ${toolRow.id}:`, e.message);
      }
    }
    
    // 如果 parameters 为空或解析失败，尝试从 description 字段解析参数
    // 格式: - `param` (type, required/optional): description
    if (Object.keys(parameters.properties || {}).length === 0 && toolRow.description) {
      const parsedParams = this.parseParametersFromDescription(toolRow.description);
      if (Object.keys(parsedParams).length > 0) {
        const required = Object.keys(parsedParams).filter(k => parsedParams[k].required);
        parameters = {
          type: 'object',
          properties: Object.fromEntries(
            Object.entries(parsedParams).map(([k, v]) => [k, { type: v.type, description: v.description }])
          ),
          required,
        };
        parameters = this.normalizeParametersSchema(parameters, toolRow.id);
        logger.debug(`[SkillLoader] 从 description 解析到 ${Object.keys(parsedParams).length} 个参数 for tool ${toolRow.id}`);
      }
    }

    // 使用 skill_mark__tool_name 格式作为工具名称（LLM友好，语义清晰）
    // Issue #417: 技能工具名称统一方案
    const toolId = toolRow.id;  // 保留数据库 ID 用于内部引用
    const skillMark = skill.mark || skill.id;  // 使用 mark 字段，fallback 到 id
    const toolFunctionName = buildSkillToolFunctionName(skillMark, toolRow.name);  // 如 "kb-search__search"

    return {
      type: 'function',
      function: {
        name: toolFunctionName,  // 使用 toolName__skillIdShort 格式，LLM 可读
        description: toolRow.description || '',
        parameters,
      },
      // 保留原始信息用于执行和显示
      _meta: {
        toolId: toolId,              // 工具 ID（skill_tools.id）- 用于数据库查询
        toolFunctionName,            // 完整工具函数名（toolName__skillIdShort）
        skillId: skill.id,           // 所属技能 ID
        skillName: skill.name,       // 技能名称（用于显示）
        toolName: toolRow.name,      // 工具名称（用于执行）
        scriptPath: toolRow.script_path || 'index.js',  // 工具入口脚本路径
        command: toolRow.command,
        endpoint: toolRow.endpoint,
        method: toolRow.method,
      },
    };
  }

  /**
   * 构建空的 OpenAI function parameters schema。
   * @returns {{type: string, properties: object, required: string[]}}
   */
  createEmptyParametersSchema() {
    return { type: 'object', properties: {}, required: [] };
  }

  /**
   * 归一化 skill_tools.parameters，防止坏数据直接透传给 LLM。
   *
   * 这里不是完整 JSON Schema validator；它只做运行时需要的最小治理：
   * - 根节点固定为 object schema
   * - properties 必须是对象
   * - required 必须是已存在属性名数组
   * - 属性 schema 必须是对象；清理 property-level required；仅修正明确非法的 type
   *
   * @param {object} schema - 原始 parameters schema
   * @param {string} toolId - 日志上下文中的工具 ID
   * @returns {object} 归一化后的 schema
   */
  normalizeParametersSchema(schema, toolId = '') {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      logger.warn(`[SkillLoader] parameters schema 不是对象，已回退为空 schema for tool ${toolId}`);
      return this.createEmptyParametersSchema();
    }

    const rawProperties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? schema.properties
      : {};

    const properties = Object.fromEntries(
      Object.entries(rawProperties)
        .filter(([name]) => typeof name === 'string' && name.length > 0)
        .map(([name, propertySchema]) => [name, this.normalizePropertySchema(propertySchema)])
    );

    const propertyNames = new Set(Object.keys(properties));
    const required = Array.isArray(schema.required)
      ? schema.required.filter(name => typeof name === 'string' && propertyNames.has(name))
      : [];

    return {
      ...schema,
      type: 'object',
      properties,
      required,
    };
  }

  /**
   * 归一化单个参数的 JSON Schema。
   * @param {object|string} propertySchema - 原始属性 schema
   * @returns {object} 归一化后的属性 schema
   */
  normalizePropertySchema(propertySchema) {
    const allowedTypes = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);
    const schema = propertySchema && typeof propertySchema === 'object' && !Array.isArray(propertySchema)
      ? { ...propertySchema }
      : { type: typeof propertySchema === 'string' ? propertySchema : 'string' };

    delete schema.required;

    if (schema.type === undefined) {
      return schema;
    }

    if (Array.isArray(schema.type)) {
      schema.type = schema.type.filter(type => allowedTypes.has(type));
      if (schema.type.length === 0) {
        schema.type = 'string';
      }
    } else if (!allowedTypes.has(schema.type)) {
      schema.type = 'string';
    }

    if (schema.type === 'object' && schema.properties && (typeof schema.properties !== 'object' || Array.isArray(schema.properties))) {
      delete schema.properties;
    }

    return schema;
  }

  /**
   * 将字符串转换为 URL 友好的 slug 格式
   * @param {string} str - 原始字符串
   * @returns {string} slug 化的字符串
   */
  slugify(str) {
    return str
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')  // 非字母数字替换为下划线
      .replace(/^_|_$/g, '');       // 去掉首尾下划线
  }

  // 用户代码执行技能 ID（数据库中注册的技能 ID）
  static USER_CODE_EXECUTOR_SKILL_ID = 'user-code-executor';

  /**
    * 在子进程中执行技能工具
    * 提供真正的沙箱隔离
    *
    * @param {string} skillId - 技能ID
    * @param {string} toolName - 工具名称
    * @param {object} params - 工具参数
    * @param {object} context - 执行上下文 (userId, expertId, accessToken等)
    * @param {string} scriptPath - 工具入口脚本路径（相对于技能目录，默认 'index.js'）
    * @returns {Promise<object>} 执行结果
    */
  async executeSkillTool(skillId, toolName, params, context = {}, scriptPath = 'index.js') {
    const startTime = Date.now();
    
    // 特殊处理：user-code-executor 技能直接执行用户代码（不加载技能文件）
    if (skillId === SkillLoader.USER_CODE_EXECUTOR_SKILL_ID) {
      logger.debug(`[SkillLoader] 检测到 user-code-executor 技能，直接执行用户代码`);
      const { code, script_path } = params;
      return this.executeUserCode(code, context, script_path);
    }
    
    // 1. 准备阶段：获取配置和构建环境变量
    let env;
    let timeoutConfig;
    try {
      // 从数据库读取该技能的参数和 source_path
      // 传入 userId 以支持用户级别参数覆盖
      const userId = context?.userId || null;
      const config = await this.getSkillConfig(skillId, userId);
      const sourcePath = await this.getSkillSourcePath(skillId);
      
      // 获取包白名单配置
      const packageWhitelist = await this.getPackageWhitelist();
      
      // 获取超时配置
      const settingService = getSystemSettingService(this.db);
      timeoutConfig = await settingService.getTimeoutConfig();
      
      logger.debug(`[SkillLoader] 执行技能工具: ${skillId}.${toolName}`, {
        sourcePath,
        scriptPath,
        configKeys: Object.keys(config),
        hasToken: !!context?.accessToken,
        nodeModulesCount: packageWhitelist.allowed_node_modules.length,
        pythonPackagesCount: packageWhitelist.allowed_python_packages.length,
        timeoutConfig,
      });
      
      // 构建该技能的最小化环境变量（安全隔离）
      env = this.buildSkillEnvironment(skillId, config, sourcePath, scriptPath, context, packageWhitelist, timeoutConfig);
    } catch (error) {
      // 捕获 buildSkillEnvironment 的同步错误（如 source_path 缺失）
      logger.error(`[SkillLoader] 构建技能环境失败: ${skillId}.${toolName}`, error.message);
      throw error;
    }
    
    logger.debug(`[SkillLoader] 技能环境 DATA_BASE_PATH: ${env.DATA_BASE_PATH}, SCRIPT_PATH: ${env.SCRIPT_PATH}`);

    // 2. 执行阶段：在子进程中运行技能
    return this.executeInSubprocess(skillId, toolName, params, context, env, startTime, timeoutConfig);
  }

  /**
   * 在子进程中执行技能（内部方法）
   * @param {string} skillId - 技能ID
   * @param {string} toolName - 工具名称
   * @param {object} params - 工具参数
   * @param {object} context - 执行上下文
   * @param {object} env - 环境变量
   * @param {number} startTime - 开始时间
   * @param {object} timeoutConfig - 超时配置
   * @returns {Promise<object>} 执行结果
   */
  async executeInSubprocess(skillId, toolName, params, context, env, startTime, timeoutConfig = null) {
    // 获取技能调用超时配置（秒 -> 毫秒）
    const settingService = getSystemSettingService(this.db);
    const skillCallTimeout = await settingService.getTimeout('skill_call');
    const executionTimeout = skillCallTimeout * 1000; // 转换为毫秒
    
    logger.debug(`[SkillLoader] 技能调用超时设置: ${skillCallTimeout}秒 (${executionTimeout}ms)`);
    
    return new Promise((resolve, reject) => {
      // 启动子进程
      const proc = spawn('node', [SKILL_RUNNER_PATH, skillId, toolName], {
        env,
        timeout: executionTimeout,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      proc.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      proc.on('close', (code) => {
        const duration = Date.now() - startTime;
        
        if (stderr) {
          // 技能的 console.log 输出到 stderr，使用 info 级别确保可见
          logger.debug(`[SkillLoader] ${skillId} stderr:\n${stderr}`);
        }

        // 尝试解析 stdout（即使 exit code 非 0，错误详情也在 stdout 的 JSON 中）
        try {
          const result = JSON.parse(stdout);
          
          if (result.success) {
            logger.debug(`[SkillLoader] 技能执行完成: ${skillId}.${toolName} (${duration}ms)`);
            resolve(result.data);
          } else {
            // 技能执行失败，使用 JSON 中的错误信息
            const errorMsg = result.error || 'Skill execution failed';
            logger.error(`[SkillLoader] 技能执行失败: ${skillId}.${toolName} - ${errorMsg}`);
            if (result.stack) {
              logger.error(`[SkillLoader] 错误堆栈: ${result.stack}`);
            }
            reject(new Error(`${skillId}.${toolName}: ${errorMsg}`));
          }
        } catch (parseError) {
          // JSON 解析失败
          if (code !== 0) {
            reject(new Error(`Skill ${skillId} exited with code ${code}: ${stderr || stdout}`));
          } else {
            reject(new Error(`Failed to parse skill output: ${parseError.message}`));
          }
        }
      });

      proc.on('error', (error) => {
        reject(new Error(`Failed to spawn skill process: ${error.message}`));
      });

      // 发送参数到子进程
      const input = JSON.stringify({ params, context });
      proc.stdin.write(input);
      proc.stdin.end();
    });
  }

  // 特殊技能ID：用户代码直接执行（不加载技能文件）
  static USER_CODE_SKILL_ID = '__user_code__';

  /**
   * 执行用户代码（直接在 VM 沙箱中执行，不加载技能文件）
   *
   * @param {string} code - 用户代码
   * @param {object} context - 执行上下文 (userId, expertId, accessToken等)
   * @param {string} scriptPath - 脚本路径（可选，用于从文件加载代码）
   * @returns {Promise<object>} 执行结果
   */
  async executeUserCode(code, context = {}, scriptPath = null) {
    const startTime = Date.now();
    
    // 获取超时配置
    const settingService = getSystemSettingService(this.db);
    const timeoutConfig = await settingService.getTimeoutConfig();
    const skillCallTimeout = await settingService.getTimeout('skill_call');
    const executionTimeout = skillCallTimeout * 1000;
    
    logger.debug(`[SkillLoader] 执行用户代码`, {
      hasCode: !!code,
      scriptPath,
      timeout: skillCallTimeout,
    });
    
    // 构建环境变量
    const env = this.buildUserCodeEnvironment(context, timeoutConfig);
    
    // 准备参数
    const params = { code };
    if (scriptPath) {
      params.script_path = scriptPath;
    }
    
    return new Promise((resolve, reject) => {
      // 启动子进程
      const proc = spawn('node', [SKILL_RUNNER_PATH, SkillLoader.USER_CODE_SKILL_ID, 'execute_javascript'], {
        env,
        timeout: executionTimeout,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      proc.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      proc.on('close', (code) => {
        const duration = Date.now() - startTime;
        
        if (stderr) {
          logger.debug(`[SkillLoader] user-code stderr:\n${stderr}`);
        }

        try {
          const result = JSON.parse(stdout);
          
          if (result.success) {
            logger.debug(`[SkillLoader] 用户代码执行完成 (${duration}ms)`);
            resolve(result.data);
          } else {
            const errorMsg = result.data?.error || 'User code execution failed';
            logger.error(`[SkillLoader] 用户代码执行失败: ${errorMsg}`);
            reject(new Error(`User code execution failed: ${errorMsg}`));
          }
        } catch (parseError) {
          if (code !== 0) {
            reject(new Error(`User code process exited with code ${code}: ${stderr || stdout}`));
          } else {
            reject(new Error(`Failed to parse user code output: ${parseError.message}`));
          }
        }
      });

      proc.on('error', (error) => {
        reject(new Error(`Failed to spawn user code process: ${error.message}`));
      });

      // 发送参数到子进程
      const input = JSON.stringify({ params, context });
      proc.stdin.write(input);
      proc.stdin.end();
    });
  }

  /**
   * 构建用户代码执行的环境变量
   *
   * @param {object} userContext - 用户上下文
   * @param {object} timeoutConfig - 超时配置
   * @returns {object} 环境变量对象
   */
  buildUserCodeEnvironment(userContext, timeoutConfig = null) {
    // 最小化系统环境变量
    const allowedSystemVars = ['PATH', 'NODE_ENV', 'HOME', 'TMPDIR', 'LANG', 'TZ', 'PYTHON_PATH'];
    const systemEnv = Object.fromEntries(
      allowedSystemVars
        .filter(key => process.env[key])
        .map(key => [key, process.env[key]])
    );

    // 计算数据基础路径
    const dataBasePath = getDataBasePath();

    // 确定工作目录
    const workingDirectory = userContext.workingDirectory || null;

    // 构建环境变量
    const baseEnv = {
      ...systemEnv,
      SKILL_ID: SkillLoader.USER_CODE_SKILL_ID,
      DATA_BASE_PATH: dataBasePath,
      SKILLS_BASE_PATH: getSkillsPath(),
      FONTS_BASE_PATH: getFontsPath(),
      USER_ID: String(userContext.userId || ''),
      EXPERT_ID: String(userContext.expertId || ''),
      IS_ADMIN: userContext.isAdmin ? 'true' : 'false',
      IS_SKILL_CREATOR: userContext.isSkillCreator ? 'true' : 'false',
      WORKING_DIRECTORY: workingDirectory || '',
      PROJECT_ROOT: process.cwd(),
      NODE_OPTIONS: `--max-old-space-size=${SKILL_MEMORY_LIMIT}`,
    };

    // 添加超时配置
    if (timeoutConfig) {
      baseEnv.VM_TIMEOUT = String((timeoutConfig.vm_execution || 30) * 1000);
    }

    return baseEnv;
  }

  /**
   * 解析专家配置
   */
  parseExpertConfig(config) {
    if (!config) return {};
    if (typeof config === 'object') return config;
    try {
      return JSON.parse(config);
    } catch {
      return {};
    }
  }

  /**
   * 解析 JSON 字段
   */
  parseJson(field) {
    if (!field) return {};
    if (typeof field === 'object') return field;
    try {
      return JSON.parse(field);
    } catch {
      return {};
    }
  }

  /**
   * 查找 skill.md 文件（支持大小写变体）
   * @param {string} skillPath - 技能目录路径
   * @returns {string|null} 找到的文件路径，未找到返回 null
   */
  findSkillMdFile(skillPath) {
    const variants = ['skill.md', 'SKILL.md', 'Skill.md'];
    for (const variant of variants) {
      const fullPath = path.join(skillPath, variant);
      if (fs.existsSync(fullPath)) {
        return fullPath;
      }
    }
    return null;
  }

  findSkillEntryFile(skillPath) {
    const variants = ['index.js', 'index.py'];
    for (const variant of variants) {
      const fullPath = path.join(skillPath, variant);
      if (fs.existsSync(fullPath)) {
        return fullPath;
      }
    }
    return null;
  }

  /**
   * 从数据库获取技能配置参数
   * 支持环境变量占位符替换：${ENV_VAR} 格式
   * 支持用户级别参数覆盖（当提供 userId 时）
   * @param {string} skillId - 技能ID
   * @param {string} userId - 用户ID（可选，用于获取用户覆盖的参数）
   * @returns {Promise<object>} 配置对象
   */
  async getSkillConfig(skillId, userId = null) {
    try {
      const SkillParameter = this.db.getModel('skill_parameter');
      if (!SkillParameter) {
        logger.warn(`[SkillLoader] SkillParameter model not found`);
        return {};
      }

      // 获取全局参数
      const globalParams = await SkillParameter.findAll({
        where: { skill_id: skillId },
        raw: true,
      });

      // 如果有 userId，获取用户覆盖的参数
      let userParams = [];
      if (userId) {
        const UserSkillParameter = this.db.getModel('user_skill_parameter');
        if (UserSkillParameter) {
          userParams = await UserSkillParameter.findAll({
            where: { user_id: userId, skill_id: skillId },
            raw: true,
          });
        }
      }

      // 构建用户参数映射
      const userParamMap = {};
      userParams.forEach(p => {
        userParamMap[p.param_name] = p.param_value;
      });

      // 合并参数：全局参数 + 用户覆盖
      return globalParams.reduce((acc, p) => {
        // 支持环境变量占位符替换：${ENV_VAR}
        let value = p.param_value;
        
        // 如果允许用户覆盖且有用户值，使用用户值
        if (p.allow_user_override && userParamMap[p.param_name] !== undefined) {
          value = userParamMap[p.param_name];
          logger.debug(`[SkillLoader] 使用用户覆盖参数: ${p.param_name} for skill ${skillId}, user ${userId}`);
        }
        
        if (value && typeof value === 'string') {
          value = value.replace(/\$\{([^}]+)\}/g, (match, envVar) => {
            const envValue = process.env[envVar];
            if (envValue === undefined) {
              logger.warn(`[SkillLoader] 环境变量 ${envVar} 未定义，参数 ${p.param_name}`);
              return match; // 保留原始占位符
            }
            return envValue;
          });
        }
        acc[p.param_name] = value;
        return acc;
      }, {});
    } catch (error) {
      logger.error(`[SkillLoader] Failed to get skill config for ${skillId}:`, error.message);
      return {};
    }
  }

  /**
   * 从数据库获取技能的 source_path
   * @param {string} skillId - 技能ID
   * @returns {Promise<string|null>} 源码路径（已规范化为正斜杠）
   */
  async getSkillSourcePath(skillId) {
    try {
      const Skill = this.db.getModel('skill');
      if (!Skill) {
        logger.warn(`[SkillLoader] Skill model not found`);
        return null;
      }

      // 优先按 id 查询，如果没找到则按 name 查询（支持传入技能名称的情况）
      let skill = await Skill.findOne({
        where: { id: skillId },
        attributes: ['source_path'],
        raw: true,
      });

      // 如果按 id 没找到，尝试按 name 查询
      if (!skill?.source_path) {
        skill = await Skill.findOne({
          where: { name: skillId },
          attributes: ['source_path'],
          raw: true,
        });
        if (skill?.source_path) {
          logger.debug(`[SkillLoader] 通过 name 查询到 source_path for ${skillId}`);
        }
      }

      // 如果按 name 也没找到，尝试按 mark 查询
      if (!skill?.source_path) {
        skill = await Skill.findOne({
          where: { mark: skillId },
          attributes: ['source_path'],
          raw: true,
        });
        if (skill?.source_path) {
          logger.debug(`[SkillLoader] 通过 mark 查询到 source_path for ${skillId}`);
        }
      }

      if (!skill?.source_path) {
        return null;
      }

      // 跨平台兼容：统一使用正斜杠（Windows 注册的技能可能使用反斜杠）
      const normalizedPath = skill.source_path.replace(/\\/g, '/');
      logger.debug(`[SkillLoader] 规范化路径: ${skill.source_path} -> ${normalizedPath}`);

      return normalizedPath;
    } catch (error) {
      logger.error(`[SkillLoader] Failed to get source_path for ${skillId}:`, error.message);
      return null;
    }
  }

  /**
   * 从数据库获取包白名单配置
   * 默认值为空数组，实际值从数据库 system_settings 表加载
   * @returns {Promise<{allowed_node_modules: string[], allowed_python_packages: string[]}>}
   */
  async getPackageWhitelist() {
    // 默认空数组（实际值应从数据库加载）
    const EMPTY_WHITELIST = {
      allowed_node_modules: [],
      allowed_python_packages: [],
    };

    try {
      const SystemSetting = this.db.getModel('system_setting');
      if (!SystemSetting) {
        logger.warn(`[SkillLoader] SystemSetting model not found, returning empty whitelist`);
        return EMPTY_WHITELIST;
      }

      const [nodeSetting, pythonSetting] = await Promise.all([
        SystemSetting.findOne({ where: { setting_key: 'allowed_node_modules' }, raw: true }),
        SystemSetting.findOne({ where: { setting_key: 'allowed_python_packages' }, raw: true }),
      ]);

      return {
        allowed_node_modules: nodeSetting
          ? JSON.parse(nodeSetting.setting_value)
          : EMPTY_WHITELIST.allowed_node_modules,
        allowed_python_packages: pythonSetting
          ? JSON.parse(pythonSetting.setting_value)
          : EMPTY_WHITELIST.allowed_python_packages,
      };
    } catch (error) {
      logger.error(`[SkillLoader] Failed to get package whitelist:`, error.message);
      return EMPTY_WHITELIST;
    }
  }

  /**
   * 构建技能的最小化环境变量
   * 安全原则：只暴露该技能需要的配置，不暴露其他技能或系统环境变量
   *
   * @param {string} skillId - 技能ID
   * @param {object} config - 技能配置对象
   * @param {string|null} sourcePath - 技能源码路径（来自数据库的 source_path 字段）
   * @param {string} scriptPath - 工具入口脚本路径（相对于技能目录，默认 'index.js'）
   * @param {object} userContext - 用户上下文（包含 accessToken, userId, workingDirectory 等）
   * @param {object} packageWhitelist - 包白名单配置（包含 allowed_node_modules 和 allowed_python_packages）
   * @param {object} timeoutConfig - 超时配置（包含 vm_execution, python_execution 等，单位：秒）
   * @returns {object} 环境变量对象
   */
  buildSkillEnvironment(skillId, config, sourcePath = null, scriptPath = 'index.js', userContext = {}, packageWhitelist = null, timeoutConfig = null) {
    // 最小化系统环境变量白名单（仅保留必要的）
    // 注意：移除 INTERNAL_API_SECRET，技能应使用用户 Token 认证
    // 注意：API_BASE 在下面单独设置，不需要从系统环境变量继承
    // PYTHON_PATH：Python 技能由 skill-runner 子进程执行，而子进程环境只来自这份白名单；
    // 漏了它，skill-runner 会回退到系统 python3，装进 venv 的依赖全部用不上（#1317 评审发现）。
    const allowedSystemVars = ['PATH', 'NODE_ENV', 'HOME', 'TMPDIR', 'LANG', 'TZ', 'PYTHON_PATH', 'DATA_BASE_PATH', 'SKILLS_BASE_PATH', 'FONTS_BASE_PATH'];
    const systemEnv = Object.fromEntries(
      allowedSystemVars
        .filter(key => process.env[key])
        .map(key => [key, process.env[key]])
    );

    // 系统保留的环境变量名（不可被用户参数覆盖）
    const RESERVED_ENV_VARS = [
      'SKILL_ID', 'DATA_BASE_PATH', 'SKILLS_BASE_PATH', 'FONTS_BASE_PATH', 'SKILL_CONFIG', 'NODE_OPTIONS', 'SCRIPT_PATH',
      'USER_ACCESS_TOKEN', 'USER_ID', 'EXPERT_ID', 'API_BASE', 'WORKING_DIRECTORY',  // 安全关键参数
      'ALLOWED_NODE_MODULES', 'ALLOWED_PYTHON_PACKAGES',  // 包白名单
      'VM_TIMEOUT', 'PYTHON_TIMEOUT',  // 超时配置
    ];

    // 展开配置为独立环境变量（检查冲突）
    const configEnv = {};
    for (const [key, value] of Object.entries(config)) {
      const envVarName = `SKILL_${key.toUpperCase()}`;
      if (RESERVED_ENV_VARS.includes(envVarName)) {
        logger.warn(`[SkillLoader] 参数名 "${key}" 与系统保留变量冲突，跳过环境变量注入`);
        continue;
      }
      configEnv[envVarName] = String(value);
    }

    // 计算数据基础路径（优先使用环境变量，否则默认为 cwd/data）
    const dataBasePath = getDataBasePath();

    // 确定技能路径：技能目录 = dataBasePath + source_path
    // - 绝对路径：直接使用
    // - 相对路径：dataBasePath + source_path
    // - 无 source_path：报错（必须有 source_path）
    if (!sourcePath) {
      throw new Error(`Skill ${skillId} has no source_path configured`);
    }
    
    const skillPath = getSkillPath(sourcePath);

    // 以 DB 为权威（issue #1318）：skills 行说目录在哪，磁盘就必须真的在那。
    // 缺目录在这里直接抛错，文案同时点名「解析后的绝对路径」与「原始 source_path」，
    // 而不是等到子进程 cwd 不存在时冒出一句看不出技能的 ENOENT。
    // 判据与 scripts/check-skill-ledger.mjs 同源（那条是批量对账闸，这里是加载期的单点闸）。
    if (!fs.existsSync(skillPath)) {
      throw new Error(`技能目录不存在: ${skillPath}（skills.source_path=${sourcePath}）`);
    }

    // 确定工作目录（用于 Python 子进程的 cwd）
    // 注意：现在统一传递绝对路径，不再转换为相对路径
    let workingDirectory = userContext.workingDirectory || null;
    
    // 验证：如果是相对路径，抛出错误（强制使用绝对路径）
    if (workingDirectory && !path.isAbsolute(workingDirectory)) {
      logger.error(`[SkillLoader] 工作目录必须是绝对路径，收到: ${workingDirectory}`);
      throw new Error(`工作目录必须是绝对路径，请传递绝对路径而非相对路径`);
    }
    
    if (workingDirectory) {
      logger.debug(`[SkillLoader] 设置工作目录(绝对路径): ${workingDirectory}`);
    }

    // 构建基础环境变量
    const baseEnv = {
      ...systemEnv,               // 1. 最小化系统变量
      SKILL_ID: skillId,          // 2. 当前技能ID
      SKILL_PATH: skillPath,      // 3. 技能目录路径（解决 source_path 不匹配问题）
      SCRIPT_PATH: scriptPath,    // 4. 工具入口脚本路径（相对于技能目录）
      DATA_BASE_PATH: dataBasePath,  // 5. 数据基础路径（默认 data 目录根）
      SKILLS_BASE_PATH: getSkillsPath(),
      FONTS_BASE_PATH: getFontsPath(),
      SKILL_CONFIG: JSON.stringify(config),  // 6. 完整配置JSON
      // 用户认证信息（用于 API 调用）
      USER_ACCESS_TOKEN: userContext.accessToken || '',  // 7. 用户 JWT Token
      USER_ID: String(userContext.userId || ''),         // 8. 用户 ID
      EXPERT_ID: String(userContext.expertId || ''),     // 9. 专家 ID
      IS_ADMIN: userContext.isAdmin ? 'true' : 'false',   // 10. 是否管理员（便捷属性）
      IS_SKILL_CREATOR: userContext.isSkillCreator ? 'true' : 'false',  // 11. 是否技能创作者
      API_BASE: process.env.API_BASE || 'http://localhost:3017',  // 12. API 基础地址
      WORKING_DIRECTORY: workingDirectory || '',         // 13. 工作目录（绝对路径）
      PROJECT_ROOT: process.cwd(),                       // 14. 项目根目录（供管理员访问）
      ...configEnv,               // 15. 展开的配置环境变量
      NODE_OPTIONS: `--max-old-space-size=${SKILL_MEMORY_LIMIT}`,
    };

    // 添加包白名单环境变量（如果提供）
    if (packageWhitelist) {
      baseEnv.ALLOWED_NODE_MODULES = JSON.stringify(packageWhitelist.allowed_node_modules || []);
      baseEnv.ALLOWED_PYTHON_PACKAGES = JSON.stringify(packageWhitelist.allowed_python_packages || []);
    }

    // 添加超时配置环境变量（如果提供，单位：毫秒）
    if (timeoutConfig) {
      // VM 执行超时（秒 -> 毫秒）
      baseEnv.VM_TIMEOUT = String((timeoutConfig.vm_execution || 30) * 1000);
      // Python 执行超时（秒 -> 毫秒）
      baseEnv.PYTHON_TIMEOUT = String((timeoutConfig.python_execution || 300) * 1000);
      logger.debug(`[SkillLoader] 超时配置: VM=${timeoutConfig.vm_execution}s, Python=${timeoutConfig.python_execution}s`);
    }

    return baseEnv;
  }

  /**
   * 获取技能的工具定义
   * 直接返回从 skill_tools 表加载的工具
   * @param {object} skill - 技能实例
   * @returns {Array} OpenAI 格式的工具定义数组
   */
  getToolDefinitions(skill) {
    // 如果已经有从数据库加载的工具，直接返回
    if (skill.tools && skill.tools.length > 0) {
      return skill.tools;
    }

    // 兼容：如果没有 tools 但有 skillMd，尝试从 Markdown 解析
    if (skill.skillMd) {
      try {
        const tools = this.parseToolsFromMarkdown(skill.skillMd, skill);
        return tools;
      } catch (error) {
        logger.error(`[SkillLoader] 解析技能 ${skill.id} 的工具定义失败:`, error.message);
      }
    }

    return [];
  }

  /**
   * 从 Markdown 解析工具定义
   * @param {string} markdown - skill.md 内容
   * @param {object} skill - 技能对象（包含 id 和 name）
   * @returns {Array} OpenAI 格式的工具定义数组
   */
  parseToolsFromMarkdown(markdown, skill) {
    const tools = [];
    
    // 查找工具部分（支持 ## Tools / ## 工具 / ## 工具清单 / ## Commands 等）
    const toolSectionMatch = markdown.match(/##\s+(Tools|工具[\u4e00-\u9fa5]*|Commands|命令[\u4e00-\u9fa5]*)\s*\n([\s\S]*?)(?=##|$)/i);
    if (!toolSectionMatch) {
      return tools;
    }
    
    const toolSection = toolSectionMatch[2];
    
    // 解析每个工具（### toolName 格式）
    const toolMatches = toolSection.matchAll(/###\s+(\w+)\s*\n([\s\S]*?)(?=###|$)/g);
    
    for (const match of toolMatches) {
      const toolName = match[1];
      const toolDesc = match[2].trim();
      
      // 解析参数（从描述中提取）
      const parameters = this.parseParametersFromDescription(toolDesc);
      const parameterSchema = this.normalizeParametersSchema({
        type: 'object',
        properties: parameters,
        required: Object.keys(parameters).filter(k => parameters[k].required),
      }, `${skill.id}.${toolName}`);
      
      // 从 Markdown 解析的工具使用 skill_mark__tool_name 格式（与 convertToolToOpenAIFormat 一致）
      // Issue #417: 技能工具名称统一方案
      const skillMark = skill.mark || skill.id;  // 使用 mark 字段，fallback 到 id
      const toolFunctionName = buildSkillToolFunctionName(skillMark, toolName);
      
      tools.push({
        type: 'function',
        function: {
          name: toolFunctionName,
          description: this.extractFirstSentence(toolDesc),
          parameters: parameterSchema,
        },
        // 保留原始信息用于执行和显示
        _meta: {
          toolId: null,  // Markdown 解析的工具没有数据库 ID
          toolFunctionName,
          skillId: skill.id,
          skillName: skill.name,
          toolName: toolName,
        },
      });
    }
    
    return tools;
  }

  /**
   * 从工具描述中解析参数
   */
  parseParametersFromDescription(description) {
    const parameters = {};
    
    // 匹配参数行: - `param` (type, required): description
    const paramMatches = description.matchAll(/[-*]\s+`(\w+)`\s*\(([^)]+)\):\s*(.+)/g);
    
    for (const match of paramMatches) {
      const name = match[1];
      const typeInfo = match[2].split(',').map(s => s.trim());
      const desc = match[3];
      
      const paramType = typeInfo[0] || 'string';
      const required = typeInfo.includes('required');
      
      parameters[name] = {
        type: paramType,
        description: desc,
        required,
      };
    }
    
    return parameters;
  }

  /**
   * 提取第一行作为描述
   */
  extractFirstSentence(text) {
    const firstLine = text.split('\n')[0].trim();
    // 限制长度
    return firstLine.length > 100 ? firstLine.substring(0, 100) + '...' : firstLine;
  }

  /**
   * 重新加载技能（用于动态更新）
   * @param {string} skillId - 技能ID
   */
  invalidateCache(skillId = null) {
    if (skillId) {
      // 删除该技能的所有缓存条目
      for (const key of this.skillCache.keys()) {
        if (key.startsWith(`${skillId}_`)) {
          this.skillCache.delete(key);
        }
      }
      logger.debug(`[SkillLoader] 技能缓存已清除: ${skillId}`);
    } else {
      this.skillCache.clear();
      logger.debug('[SkillLoader] 所有技能缓存已清除');
    }
  }

  /**
   * 扫描技能目录（文件系统模式）
   * 用于自动发现新技能
   * @returns {Promise<Array>} 发现的技能列表
   */
  async scanSkillsDirectory() {
    if (!fs.existsSync(this.skillsBasePath)) {
      logger.warn(`[SkillLoader] 技能目录不存在: ${this.skillsBasePath}`);
      return [];
    }

    const skills = [];
    const entries = fs.readdirSync(this.skillsBasePath, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const skillPath = path.join(this.skillsBasePath, entry.name);
        const entryFilePath = this.findSkillEntryFile(skillPath);

        if (entryFilePath) {
          skills.push({
            id: entry.name,
            path: skillPath,
          });
        }
      }
    }

    return skills;
  }
}

export default SkillLoader;
