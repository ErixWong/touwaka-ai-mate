/**
 * Skill Controller - 技能控制器
 * 
 * 字段名规则：全栈统一使用数据库字段名（snake_case），不做任何转换
 * 
 * 使用 Sequelize ORM 进行数据库操作
 */

import logger from '../../lib/logger.js';
import Utils from '../../lib/utils.js';
import { newId } from '../../lib/id.js';
import fsOriginal from 'fs';
import path from 'path';
import { getSkillPath, getSkillsPath } from '../../lib/paths.js';
import { isRetiredSkill } from '../../lib/retired-skills.js';
import SkillRegistrationService from '../services/skill-registration.service.js';

class SkillController {
  constructor(db) {
    this.db = db;
    this.Skill = db.getModel('skill');
    this.SkillTool = db.getModel('skill_tool');
    this.SkillParameter = db.getModel('skill_parameter');
    this.UserSkillParameter = db.getModel('user_skill_parameter');
    this.skillRegistrationService = new SkillRegistrationService(db);
  }

  /**
   * 获取技能列表
   */
  async list(ctx) {
    try {
      const { is_active } = ctx.query;

      const where = {};
      if (is_active !== undefined) {
        // 支持多种格式：布尔值 true/false，字符串 'true'/'false'，'1'/'0'
        where.is_active = is_active === true || is_active === 'true' || is_active === '1' || is_active === 1;
      }

      const skills = (await this.Skill.findAll({
        where,
        attributes: [
          'id', 'name', 'mark', 'description', 'version', 'author', 'tags',
          'source_type', 'source_path', 'source_url',
          'security_score', 'security_warnings',
          'is_active', 'created_at', 'updated_at'
        ],
        order: [['created_at', 'DESC']],
        raw: true,
      })).filter(skill => !isRetiredSkill(skill));

      // 获取每个技能的工具数量
      const skillIds = skills.map(s => s.id);
      const toolCounts = await this.SkillTool.findAll({
        attributes: [
          'skill_id',
          [this.db.sequelize.fn('COUNT', this.db.sequelize.col('id')), 'count']
        ],
        where: { skill_id: skillIds },
        group: ['skill_id'],
        raw: true,
      });

      const toolCountMap = {};
      toolCounts.forEach(t => {
        toolCountMap[t.skill_id] = parseInt(t.count);
      });

      const formattedSkills = skills.map(s => {
        // 安全解析 JSON 字段
        let tags = [];
        try {
          tags = s.tags ? (typeof s.tags === 'string' ? JSON.parse(s.tags) : s.tags) : [];
        } catch (e) {
          logger.warn(`Failed to parse tags for skill ${s.id}:`, e.message);
        }
        
        let securityWarnings = [];
        try {
          securityWarnings = s.security_warnings
            ? (typeof s.security_warnings === 'string' ? JSON.parse(s.security_warnings) : s.security_warnings)
            : [];
        } catch (e) {
          logger.warn(`Failed to parse security_warnings for skill ${s.id}:`, e.message);
        }
        
        return {
          ...s,
          is_active: !!s.is_active,
          tags,
          security_warnings: securityWarnings,
          tool_count: toolCountMap[s.id] || 0,
        };
      });

      ctx.success({ skills: formattedSkills });
    } catch (error) {
      logger.error('Get skills error:', error.message, error.stack);
      ctx.error('获取技能列表失败: ' + error.message, 500);
    }
  }

  /**
   * 获取技能详情（含工具清单和已分配专家）
   */
  async get(ctx) {
    try {
      const { id } = ctx.params;

      // 通过 ID 或名称查找
      let skill = await this.Skill.findOne({
        where: { id },
        raw: true,
      });

      if (!skill) {
        // 尝试按名称查找
        skill = await this.Skill.findOne({
          where: { name: id },
          raw: true,
        });
      }

      if (!skill) {
        ctx.error('技能不存在', 404);
        return;
      }

      // 获取工具清单
      if (isRetiredSkill(skill)) {
        ctx.error('Skill is retired', 410);
        return;
      }

      const tools = await this.SkillTool.findAll({
        where: { skill_id: skill.id },
        raw: true,
      });

      // 获取已分配的专家
      const ExpertSkill = this.db.getModel('expert_skill');
      const Expert = this.db.getModel('expert');
      const assigned_experts = await ExpertSkill.findAll({
        where: { skill_id: skill.id },
        include: [{
          model: Expert,
          as: 'expert',
          attributes: ['id', 'name', 'introduction'],
        }],
        raw: true,
      });

      // 安全解析 JSON 字段
      let tags = [];
      try {
        tags = skill.tags ? (typeof skill.tags === 'string' ? JSON.parse(skill.tags) : skill.tags) : [];
      } catch (e) {
        logger.warn(`Failed to parse tags for skill ${skill.id}:`, e.message);
      }

      let securityWarnings = [];
      try {
        securityWarnings = skill.security_warnings
          ? (typeof skill.security_warnings === 'string' ? JSON.parse(skill.security_warnings) : skill.security_warnings)
          : [];
      } catch (e) {
        logger.warn(`Failed to parse security_warnings for skill ${skill.id}:`, e.message);
      }

      ctx.success({
        skill: {
          ...skill,
          is_active: !!skill.is_active,
          tags,
          security_warnings: securityWarnings,
          tools: tools.map(t => ({
            ...t,
            is_resident: !!t.is_resident,
          })),
          assigned_experts: assigned_experts.map(e => ({
            id: e['expert.id'] || e.expert_id,
            name: e['expert.name'] || 'Unknown',
            introduction: e['expert.introduction'] || '',
            is_enabled: !!e.is_enabled,
          })),
        }
      });
    } catch (error) {
      logger.error('Get skill error:', error);
      ctx.error('获取技能详情失败', 500);
    }
  }

  /**
   * 更新技能
   */
  async update(ctx) {
    try {
      const { id } = ctx.params;
      const { name, mark, description, is_active, source_path, source_url, author, version, tags } = ctx.request.body;

      logger.info('[SkillController] update() called:', {
        id,
        is_active,
        is_active_type: typeof is_active,
        body: ctx.request.body
      });

      // 检查技能是否存在
      const existing = await this.Skill.findOne({ where: { id } });
      if (!existing) {
        ctx.error('技能不存在', 404);
        return;
      }

      const updates = {};
      if (name !== undefined) updates.name = name;
      if (mark !== undefined) {
        // 验证 mark 格式：只允许小写字母、数字、连字符
        const markPattern = /^[a-z0-9-]+$/;
        if (!markPattern.test(mark)) {
          ctx.error('mark 格式无效（只允许小写字母、数字、连字符）', 400);
          return;
        }
        updates.mark = mark;
      }
      if (description !== undefined) updates.description = description;
      if (is_active !== undefined) updates.is_active = is_active ? true : false;
      if (source_path !== undefined) updates.source_path = source_path;
      if (source_url !== undefined) updates.source_url = source_url;
      if (author !== undefined) updates.author = author;
      if (version !== undefined) updates.version = version;
      if (tags !== undefined) updates.tags = Array.isArray(tags) ? JSON.stringify(tags) : tags;

      logger.info('[SkillController] updates to apply:', updates);

      if (Object.keys(updates).length === 0) {
        ctx.error('没有要更新的字段', 400);
        return;
      }

      const updateResult = await this.Skill.update(updates, { where: { id } });
      logger.info('[SkillController] update result:', updateResult);

      // 验证更新是否成功
      const afterUpdate = await this.Skill.findOne({ where: { id }, raw: true });
      logger.info('[SkillController] after update, is_active in DB:', afterUpdate?.is_active);

      ctx.success({ id }, '技能更新成功');
    } catch (error) {
      logger.error('Update skill error:', error);
      ctx.error('更新技能失败: ' + error.message, 500);
    }
  }

  /**
   * 删除技能
   */
  async delete(ctx) {
    try {
      const { id } = ctx.params;

      // 检查技能是否存在
      const existing = await this.Skill.findOne({ where: { id } });
      if (!existing) {
        ctx.error('技能不存在', 404);
        return;
      }

      // 删除关联的工具
      await this.SkillTool.destroy({ where: { skill_id: id } });
      
      // 删除关联的参数
      await this.SkillParameter.destroy({ where: { skill_id: id } });
      
      // 删除技能
      await this.Skill.destroy({ where: { id } });

      ctx.success({ id }, '技能删除成功');
    } catch (error) {
      logger.error('Delete skill error:', error);
      ctx.error('删除技能失败：' + error.message, 500);
    }
  }

  /**
   * 获取技能参数
   * GET /api/skills/:id/parameters
   */
  async getParameters(ctx) {
    try {
      const { id } = ctx.params;

      // 检查技能是否存在
      const skill = await this.Skill.findOne({ where: { id } });
      if (!skill) {
        ctx.error('技能不存在', 404);
        return;
      }

      const parameters = await this.SkillParameter.findAll({
        where: { skill_id: id },
        order: [['created_at', 'ASC']],
        raw: true,
      });

      ctx.success({
        parameters: parameters.map(p => ({
          id: p.id,
          skill_id: p.skill_id,
          param_name: p.param_name,
          param_value: p.param_value,
          is_secret: !!p.is_secret,
          created_at: p.created_at,
          updated_at: p.updated_at,
        })),
      });
    } catch (error) {
      logger.error('Get skill parameters error:', error);
      ctx.error('获取技能参数失败: ' + error.message, 500);
    }
  }

  /**
   * 保存技能参数（全量替换）
   * POST /api/skills/:id/parameters
   */
  async saveParameters(ctx) {
    let transaction = null;
    try {
      const { id } = ctx.params;
      const { parameters } = ctx.request.body;

      if (!Array.isArray(parameters)) {
        ctx.error('参数格式错误，需要数组', 400);
        return;
      }

      // 检查技能是否存在
      const skill = await this.Skill.findOne({ where: { id } });
      if (!skill) {
        ctx.error('技能不存在', 404);
        return;
      }

      // 验证参数名格式（只允许字母、数字、下划线，不能以数字开头）
      const paramNamePattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
      for (const param of parameters) {
        if (param.param_name && !paramNamePattern.test(param.param_name)) {
          ctx.error(`参数名格式无效 ${param.param_name}（只允许字母、数字、下划线，且不能以数字开头）`, 400);
          return;
        }
      }

      // 验证参数名唯一性
      const names = parameters.map(p => p.param_name);
      const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
      if (duplicates.length > 0) {
        ctx.error(`参数名重复 ${duplicates.join(', ')}`, 400);
        return;
      }

      // 开始事务
      transaction = await this.db.sequelize.transaction();

      // 删除旧参数
      await this.SkillParameter.destroy({
        where: { skill_id: id },
        transaction,
      });

      // 创建新参数
      const createdParameters = [];
      for (const param of parameters) {
        if (!param.param_name || param.param_name.trim() === '') {
          continue; // 跳过空参数名
        }

        const newParam = await this.SkillParameter.create({
          id: newId('skill_parameter'),
          skill_id: id,
          param_name: param.param_name.trim(),
          param_value: param.param_value || '',
          is_secret: param.is_secret ? true : false,
        }, { transaction });

        createdParameters.push(newParam.get({ plain: true }));
      }

      // 提交事务
      await transaction.commit();
      transaction = null;

      ctx.success({
        parameters: createdParameters.map(p => ({
          id: p.id,
          skill_id: p.skill_id,
          param_name: p.param_name,
          param_value: p.param_value,
          is_secret: !!p.is_secret,
        })),
      }, '参数保存成功');
    } catch (error) {
      // 回滚事务
      if (transaction) {
        await transaction.rollback().catch(() => {});
      }
      logger.error('Save skill parameters error:', error);
      ctx.error('保存技能参数失败: ' + error.message, 500);
    }
  }

  // ==================== Skills Studio API ====================

  /**
   * 注册技能（从本地路径）
   * POST /api/skills/register
   */
  async register(ctx) {
    try {
      const {
        source_path,
        name: providedName,
        description: providedDescription,
      } = ctx.request.body || {};

      if (!source_path) {
        ctx.error('source_path is required', 400);
        return;
      }

      const pathValidation = this.#validateSkillSourcePath(source_path);
      if (!pathValidation.valid) {
        ctx.error(pathValidation.error || 'Invalid skill path', 400);
        return;
      }

      const result = await this.skillRegistrationService.register({
        sourcePath: source_path,
        fullPath: pathValidation.fullPath,
        providedName,
        providedDescription,
      });

      ctx.success({
        ...result,
        message: `Skill "${result.name}" ${result.action} with ${result.tools_registered} tools`,
      });
    } catch (error) {
      logger.error('Register skill error:', error);
      ctx.error('Skill registration failed: ' + error.message, 500);
    }
  }

  // Legacy implementation retained temporarily for rollback comparison.
  /*
   * Retained in source history during the migration window only. It is not
   * executable; all callers must use SkillRegistrationService.
  async registerLegacy(ctx) {
    try {
      const { source_path, name: provided_name, description: provided_desc, tools: provided_tools } = ctx.request.body;

      logger.info('[SkillController] register() called with:', {
        source_path,
        provided_name,
        provided_desc,
        provided_tools_type: typeof provided_tools,
        provided_tools_is_array: Array.isArray(provided_tools),
        provided_tools_length: provided_tools?.length,
      });

      if (!source_path) {
        ctx.error('source_path is required', 400);
        return;
      }

      // 安全验证：确保路径在当前技能目录根内
      const pathValidation = this.#validateSkillSourcePath(source_path);
      
      if (!pathValidation.valid) {
        ctx.error(pathValidation.error || 'Invalid skill path', 400);
        return;
      }
      
      const full_path = pathValidation.fullPath;

      // 读取 SKILL.md
      const skill_md_path = path.join(full_path, 'SKILL.md');
      if (!fsOriginal.existsSync(skill_md_path)) {
        ctx.error(`SKILL.md not found in ${source_path}`, 404);
        return;
      }

      const skill_md = fsOriginal.readFileSync(skill_md_path, 'utf-8');
      const skill_info = {
        name: provided_name || path.basename(full_path),
        description: provided_desc || '',
        version: '1.0.0',
        author: '',
        tags: [],
      };
      const skill_name = provided_name || skill_info.name || path.basename(full_path);
      const skill_desc = provided_desc || skill_info.description || '';

      // 检查技能目录中是否有可执行的入口文件
      // 支持多种入口文件：index.js, index.py, 或通过 tools[].script_path 指定的文件
      const hasIndexJs = fsOriginal.existsSync(path.join(full_path, 'index.js'));
      const hasIndexPy = fsOriginal.existsSync(path.join(full_path, 'index.py'));
      
      // 检查提供的工具中是否有指定 script_path 的入口文件
      let hasCustomEntry = false;
      if (provided_tools && Array.isArray(provided_tools)) {
        for (const tool of provided_tools) {
          if (tool.script_path) {
            const customEntryPath = path.join(full_path, tool.script_path);
            if (fsOriginal.existsSync(customEntryPath)) {
              hasCustomEntry = true;
              logger.info(`[SkillController] Found custom entry file: ${tool.script_path}`);
              break;
            }
          }
        }
      }
      
      // 如果没有任何入口文件，报错
      if (!hasIndexJs && !hasIndexPy && !hasCustomEntry) {
        ctx.error(`No entry file found in ${source_path}. Expected: index.js, index.py, or custom script_path in tools`, 404);
        return;
      }

      // 检查是否已存在同名技能
      const existing_skill = await this.Skill.findOne({
        where: { name: skill_name },
        raw: true,
      });

      const skill_id = existing_skill?.id || newId('skill');
      const is_update = !!existing_skill;

      // 生成 mark 字段：基于目录名生成，格式为小写字母、数字、连字符
      // 如果是更新且已有 mark，保留原 mark；否则根据目录名生成
      const dirName = path.basename(full_path);
      const generatedMark = dirName
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')  // 非法字符替换为连字符
        .replace(/-+/g, '-')          // 多个连字符合并为一个
        .replace(/^-|-$/g, '');       // 移除首尾连字符
      const skill_mark = existing_skill?.mark || generatedMark || skill_id.slice(-8);

      // 插入或更新技能
      await this.Skill.upsert({
        id: skill_id,
        name: skill_name,
        mark: skill_mark,
        description: skill_desc,
        version: skill_info.version || '1.0.0',
        author: skill_info.author || '',
        tags: skill_info.tags ? JSON.stringify(skill_info.tags) : '[]',
        source_type: 'local',
        source_path: 'skills/' + path.basename(full_path),  // 存储规范化路径，如 skills/file-operations
        skill_md,
        is_active: true,
      });

      // 同步更新技能表的 updated_at，触发 SkillLoader 缓存失效
      // 注意：upsert() 在更新已存在记录时可能不会自动更新 updated_at（取决于 Sequelize 配置）
      await this.Skill.update(
        { updated_at: new Date() },
        { where: { id: skill_id } }
      );

      // 删除旧的工具定义
      await this.SkillTool.destroy({ where: { skill_id } });

      // 使用传入的 tools 参数，如果没有则尝试从 index.js 加载
      let tools_to_register = provided_tools;
      
      logger.info('[SkillController] tools_to_register initial:', {
        type: typeof tools_to_register,
        isArray: Array.isArray(tools_to_register),
        length: tools_to_register?.length,
      });
      
      if (!tools_to_register || (Array.isArray(tools_to_register) && tools_to_register.length === 0)) {
        // 尝试加载入口文件获取工具定义
        // 优先使用 index.js，如果不存在则使用其他入口文件
        const entryFile = hasIndexJs ? 'index.js' : (hasIndexPy ? 'index.py' : null);
        
        if (entryFile) {
          logger.info(`[SkillController] No tools provided, trying to load from ${entryFile}`);
          try {
            const entry_path = path.join(full_path, entryFile);
            
            if (entryFile.endsWith('.js')) {
              // JavaScript 技能：使用 import 加载
              const { pathToFileURL } = await import('url');
              const entry_url = pathToFileURL(entry_path).href + '?t=' + Date.now();
              logger.info('[SkillController] Loading JS skill from:', entry_url);
              
              const index_module = await import(entry_url);
              const skill_module = index_module.default || index_module;

              if (skill_module.getTools && typeof skill_module.getTools === 'function') {
                tools_to_register = skill_module.getTools();
                logger.info(`[SkillController] Loaded tools from ${entryFile}:`, tools_to_register?.length);
              }
            } else if (entryFile.endsWith('.py')) {
              // Python 技能：使用子进程调用获取工具定义
              logger.info('[SkillController] Loading Python skill getTools from:', entry_path);
              const { execFile } = await import('child_process');
              const { promisify } = await import('util');
              const execFileAsync = promisify(execFile);
              
              try {
                // 调用 Python 脚本获取工具定义
                const { stdout } = await execFileAsync('python', [entry_path, '--get-tools'], {
                  timeout: 10000,
                  maxBuffer: 1024 * 1024, // 1MB
                });
                
                const pythonTools = JSON.parse(stdout);
                if (Array.isArray(pythonTools) && pythonTools.length > 0) {
                  // 转换 Python 工具定义为系统格式
                  tools_to_register = pythonTools.map(tool => ({
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                    script_path: 'index.py',
                  }));
                  logger.info(`[SkillController] Loaded ${tools_to_register.length} tools from Python skill`);
                }
              } catch (pyErr) {
                logger.warn(`[SkillController] Failed to load Python getTools:`, pyErr.message);
              }
            }
          } catch (err) {
            logger.warn(`Could not parse tools from ${source_path}:`, err.message);
          }
        } else {
          logger.info('[SkillController] No tools provided and no standard entry file found, using custom script_path');
        }
      }

      // 插入工具定义
      let registered_tools = 0;
      if (tools_to_register && Array.isArray(tools_to_register)) {
        logger.info('[SkillController] Processing tools:', tools_to_register.length);
        for (const tool of tools_to_register) {
          const tool_name = tool.function?.name || tool.name;
          const tool_desc = tool.function?.description || tool.description;
          const tool_params = tool.function?.parameters || tool.parameters;
          const tool_script_path = tool.script_path;

          logger.info('[SkillController] Processing tool:', {
            tool_name,
            tool_desc: tool_desc?.substring(0, 50),
            tool_script_path,
          });

          if (!tool_name) {
            logger.warn(`Skipping tool without name:`, tool);
            continue;
          }

          // 检查 script_path 是否提供
          if (!tool_script_path) {
            ctx.error(`工具 "${tool_name}" 缺少 script_path 字段，请提供入口文件路径（如 index.js 或 index.py）`, 400);
            return;
          }

          await this.SkillTool.create({
            id: newId('skill_tool'),
            skill_id,
            name: tool_name,
            description: tool_desc || '',
            parameters: tool_params ? JSON.stringify(tool_params) : '{}',
            script_path: tool_script_path,
          });
          registered_tools++;
        }
      } else {
        logger.warn('[SkillController] No tools to register:', {
          tools_to_register,
          isArray: Array.isArray(tools_to_register),
        });
      }

      logger.info('[SkillController] Registered tools count:', registered_tools);

      ctx.success({
        skill_id,
        name: skill_name,
        action: is_update ? 'updated' : 'created',
        tools_registered: registered_tools,
        message: `Skill "${skill_name}" ${is_update ? 'updated' : 'registered'} with ${registered_tools} tools`,
      });
    } catch (error) {
      logger.error('Register skill error:', error);
      ctx.error('注册技能失败: ' + error.message, 500);
    }
  }

  */

  /**
   * 分配技能给专家
   * POST /api/skills/assign
   */
  async assign(ctx) {
    try {
      const { skill_id, expert_id } = ctx.request.body;

      if (!skill_id || !expert_id) {
        ctx.error('skill_id and expert_id are required', 400);
        return;
      }

      // 查找技能
      const skill = await this.Skill.findOne({
        where: { id: skill_id },
        raw: true,
      });
      if (!skill) {
        // 尝试按名称查找
        const skill_by_name = await this.Skill.findOne({
          where: { name: skill_id },
          raw: true,
        });
        if (!skill_by_name) {
          ctx.error(`Skill not found: ${skill_id}`, 404);
          return;
        }
      }
      const actual_skill_id = skill?.id || skill_id;

      if (isRetiredSkill(skill) || isRetiredSkill(skill_id)) {
        ctx.error('Skill is retired', 410);
        return;
      }

      // 查找专家
      const Expert = this.db.getModel('expert');
      const expert = await Expert.findOne({
        where: { id: expert_id },
        raw: true,
      });
      if (!expert) {
        // 尝试按名称查找
        const expert_by_name = await Expert.findOne({
          where: { name: expert_id },
          raw: true,
        });
        if (!expert_by_name) {
          ctx.error(`Expert not found: ${expert_id}`, 404);
          return;
        }
      }
      const actual_expert_id = expert?.id || expert_id;

      // 检查是否已关联
      const ExpertSkill = this.db.getModel('expert_skill');
      const existing = await ExpertSkill.findOne({
        where: { expert_id: actual_expert_id, skill_id: actual_skill_id },
        raw: true,
      });

      if (existing) {
        // 更新为启用状态
        await ExpertSkill.update(
          { is_enabled: true },
          { where: { id: existing.id } }
        );
        ctx.success({ message: 'Skill already assigned, enabled now' });
        return;
      }

      // 创建关联
      await ExpertSkill.create({
        id: Utils.newID(20),
        expert_id: actual_expert_id,
        skill_id: actual_skill_id,
        is_enabled: true,
      });

      ctx.success({ message: 'Skill assigned to expert successfully' });
    } catch (error) {
      logger.error('Assign skill error:', error);
      ctx.error('分配技能失败: ' + error.message, 500);
    }
  }

  /**
   * 取消技能分配
   * POST /api/skills/unassign
   */
  async unassign(ctx) {
    try {
      const { skill_id, expert_id } = ctx.request.body;

      if (!skill_id || !expert_id) {
        ctx.error('skill_id and expert_id are required', 400);
        return;
      }

      // 查找技能
      const skill = await this.Skill.findOne({
        where: { id: skill_id },
        raw: true,
      });
      const actual_skill_id = skill?.id || skill_id;

      // 查找专家
      const Expert = this.db.getModel('expert');
      const expert = await Expert.findOne({
        where: { id: expert_id },
        raw: true,
      });
      const actual_expert_id = expert?.id || expert_id;

      // 删除关联
      const ExpertSkill = this.db.getModel('expert_skill');
      const result = await ExpertSkill.destroy({
        where: {
          expert_id: actual_expert_id,
          skill_id: actual_skill_id,
        },
      });

      if (result === 0) {
        ctx.error('Skill was not assigned to this expert', 404);
        return;
      }

      ctx.success({ message: 'Skill unassigned from expert successfully' });
    } catch (error) {
      logger.error('Unassign skill error:', error);
      ctx.error('取消分配失败: ' + error.message, 500);
    }
  }

  /**
   * 更新工具信息
   * PUT /api/skills/:id/tools/:tool_id
   */
  async updateTool(ctx) {
    try {
      const { id, tool_id } = ctx.params;
      const { name, description, script_path, parameters, is_resident } = ctx.request.body;

      // 检查工具是否存在
      const tool = await this.SkillTool.findOne({
        where: { id: tool_id, skill_id: id },
      });

      if (!tool) {
        ctx.error('工具不存在', 404);
        return;
      }

      const updates = {};
      if (name !== undefined) updates.name = name;
      if (description !== undefined) updates.description = description;
      if (script_path !== undefined) updates.script_path = script_path;
      if (parameters !== undefined) updates.parameters = typeof parameters === 'string' ? parameters : JSON.stringify(parameters);
      if (is_resident !== undefined) updates.is_resident = is_resident ? true : false;

      if (Object.keys(updates).length === 0) {
        ctx.error('没有要更新的字段', 400);
        return;
      }

      await this.SkillTool.update(updates, { where: { id: tool_id } });

      // 同步更新技能表的 updated_at，触发 SkillLoader 缓存失效
      await this.Skill.update(
        { updated_at: new Date() },
        { where: { id } }
      );

      ctx.success({ id: tool_id }, '工具更新成功');
    } catch (error) {
      logger.error('Update tool error:', error);
      ctx.error('更新工具失败: ' + error.message, 500);
    }
  }

  /**
   * 批量更新技能工具
   * PUT /api/skills/:id/tools
   */
  async updateTools(ctx) {
    let transaction = null;
    try {
      const { id } = ctx.params;
      const { tools } = ctx.request.body;

      if (!Array.isArray(tools)) {
        ctx.error('工具格式错误，需要数组', 400);
        return;
      }

      // 检查技能是否存在
      const skill = await this.Skill.findOne({ where: { id } });
      if (!skill) {
        ctx.error('技能不存在', 404);
        return;
      }

      // 开始事务
      transaction = await this.db.sequelize.transaction();

      // 逐个更新工具
      for (const tool of tools) {
        if (!tool.id) continue;

        const updates = {};
        if (tool.name !== undefined) updates.name = tool.name;
        if (tool.description !== undefined) updates.description = tool.description;
        if (tool.script_path !== undefined) updates.script_path = tool.script_path;
        if (tool.parameters !== undefined) updates.parameters = typeof tool.parameters === 'string' ? tool.parameters : JSON.stringify(tool.parameters);
        if (tool.is_resident !== undefined) updates.is_resident = tool.is_resident ? true : false;

        if (Object.keys(updates).length > 0) {
          await this.SkillTool.update(updates, {
            where: { id: tool.id, skill_id: id },
            transaction,
          });
        }
      }

      // 同步更新技能表的 updated_at，触发 SkillLoader 缓存失效
      await this.Skill.update(
        { updated_at: new Date() },
        { where: { id }, transaction }
      );

      // 提交事务
      await transaction.commit();
      transaction = null;

      ctx.success({ updated: tools.length }, '工具更新成功');
    } catch (error) {
      // 回滚事务
      if (transaction) {
        await transaction.rollback().catch(() => {});
      }
      logger.error('Update tools error:', error);
      ctx.error('更新工具失败: ' + error.message, 500);
    }
  }

  /**
   * 启用/禁用技能
   * PATCH /api/skills/:id/toggle
   */
  async toggle(ctx) {
    try {
      const { id } = ctx.params;
      const { is_active } = ctx.request.body;

      const skill = await this.Skill.findOne({
        where: { id },
        raw: true,
      });

      if (!skill) {
        ctx.error('Skill not found', 404);
        return;
      }

      await this.Skill.update(
        { is_active: is_active ? true : false },
        { where: { id } }
      );

      ctx.success({
        message: `Skill "${skill.name}" ${is_active ? 'enabled' : 'disabled'}`,
      });
    } catch (error) {
      logger.error('Toggle skill error:', error);
      ctx.error('切换技能状态失败: ' + error.message, 500);
    }
  }

  // ==================== 技能目录文件管理 API ====================

  /**
   * 规范化技能源路径
   * 将数据库中的 source_path 转换为完整的文件系统路径
   *
   * @param {string} sourcePath - 数据库中的源路径
   * @param {string} PROJECT_ROOT - 项目根目录
   * @returns {{ path: string, error: string | null }} 完整的文件系统路径或错误信息
   */
  #normalizeSkillPath(sourcePath, PROJECT_ROOT) {
    // 检查空字符串或无效路径
    if (!sourcePath || sourcePath.trim() === '') {
      return { path: '', error: '技能源路径为空，请重新注册技能' };
    }
    
    // 统一路径分隔符为正斜杠，便于判断（兼容 Windows 和 Unix）
    sourcePath = sourcePath.replace(/\\/g, '/');
    
    return {
      path: getSkillPath(sourcePath),
      error: null
    };
  }

  /**
   * 校验技能源码路径是否位于技能目录根内
   * 兼容 skills/foo、data/skills/foo、foo、绝对路径 四种输入
   */
  #validateSkillSourcePath(sourcePath) {
    if (!sourcePath || sourcePath.trim() === '') {
      return { valid: false, fullPath: '', error: 'source_path is required' };
    }

    const fullPath = getSkillPath(sourcePath);
    const skillsBasePath = path.resolve(getSkillsPath());
    const normalizedFullPath = path.resolve(fullPath);
    const isAllowed = normalizedFullPath === skillsBasePath || normalizedFullPath.startsWith(skillsBasePath + path.sep);

    if (!isAllowed) {
      return {
        valid: false,
        fullPath: normalizedFullPath,
        error: `Invalid path: skill must be inside ${skillsBasePath}`,
      };
    }

    if (!fsOriginal.existsSync(normalizedFullPath)) {
      return {
        valid: false,
        fullPath: normalizedFullPath,
        error: `Directory not found: ${sourcePath}`,
      };
    }

    return { valid: true, fullPath: normalizedFullPath };
  }

  /**
   * 获取技能目录文件列表
   * GET /api/skills/:id/files
   *
   * :id 可以是 skill_id 或者目录名（如 "file-operations"）
   */
  async listFiles(ctx) {
    try {
      const { id } = ctx.params;
      const { subdir } = ctx.query;

      logger.info('[listFiles] Request params:', { id, subdir });

      // 尝试通过 ID 或名称查找技能
      let skill = await this.Skill.findOne({ where: { id }, raw: true });
      
      // 如果没找到，尝试按名称查找
      if (!skill) {
        skill = await this.Skill.findOne({ where: { name: id }, raw: true });
      }

      const PROJECT_ROOT = process.cwd();
      let skillPath;
      
      if (skill && skill.source_path) {
        // 已注册技能，使用 source_path
        const result = this.#normalizeSkillPath(skill.source_path, PROJECT_ROOT);
        if (result.error) {
          ctx.error(result.error, 400);
          return;
        }
        skillPath = result.path;
      } else {
        // 未注册目录，直接使用 skills 目录下的同名目录
        skillPath = path.join(getSkillsPath(), id);
      }

      logger.info('[listFiles] Computed skillPath:', { skillPath, exists: skillPath ? fsOriginal.existsSync(skillPath) : false });

      if (!skillPath || !fsOriginal.existsSync(skillPath)) {
        ctx.error('技能目录不存在', 404);
        return;
      }

      // 构建目标目录路径
      let targetPath = skillPath;
      if (subdir) {
        // 安全检查：防止路径遍历攻击
        const normalizedSubdir = path.normalize(subdir).replace(/^(\.\.(\/|\\|$))+/, '');
        targetPath = path.join(skillPath, normalizedSubdir);
        
        // 确保目标路径仍在技能目录内
        if (!targetPath.startsWith(skillPath)) {
          ctx.error('非法路径', 403);
          return;
        }
      }

      // 读取目录内容
      const items = fsOriginal.readdirSync(targetPath, { withFileTypes: true });
      const files = items.map(item => {
        const itemPath = path.join(targetPath, item.name);
        const stats = fsOriginal.statSync(itemPath);
        
        return {
          name: item.name,
          type: item.isDirectory() ? 'directory' : 'file',
          path: subdir ? `${subdir}/${item.name}` : item.name,
          size: item.isFile() ? stats.size : 0,
          modified_at: stats.mtime.toISOString(),
        };
      });

      // 排序：目录在前，然后按名称排序
      files.sort((a, b) => {
        if (a.type === 'directory' && b.type !== 'directory') return -1;
        if (a.type !== 'directory' && b.type === 'directory') return 1;
        return a.name.localeCompare(b.name);
      });

      ctx.success({ files });
    } catch (error) {
      logger.error('List skill files error:', error);
      ctx.error('获取文件列表失败: ' + error.message, 500);
    }
  }

  /**
   * 获取文件内容
   * GET /api/skills/:id/files/content
   *
   * :id 可以是 skill_id 或者目录名（如 "file-operations"）
   */
  async getFileContent(ctx) {
    try {
      const { id } = ctx.params;
      const { path: filePath } = ctx.query;

      if (!filePath) {
        ctx.error('文件路径不能为空', 400);
        return;
      }

      // 尝试通过 ID 或名称查找技能
      let skill = await this.Skill.findOne({ where: { id }, raw: true });

      // 如果没找到，尝试按名称查找
      if (!skill) {
        skill = await this.Skill.findOne({ where: { name: id }, raw: true });
      }

      const PROJECT_ROOT = process.cwd();
      let skillPath;
      
      if (skill && skill.source_path) {
        // 已注册技能，使用 source_path
        const result = this.#normalizeSkillPath(skill.source_path, PROJECT_ROOT);
        if (result.error) {
          ctx.error(result.error, 400);
          return;
        }
        skillPath = result.path;
      } else {
        // 未注册目录，直接使用 skills 目录下的同名目录
        skillPath = path.join(getSkillsPath(), id);
      }

      if (!skillPath || !fsOriginal.existsSync(skillPath)) {
        ctx.error('技能目录不存在', 404);
        return;
      }

      // 安全检查：防止路径遍历攻击
      const normalizedPath = path.normalize(filePath).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = path.join(skillPath, normalizedPath);

      // 确保文件路径仍在技能目录内
      if (!fullPath.startsWith(skillPath)) {
        ctx.error('非法路径', 403);
        return;
      }

      if (!fsOriginal.existsSync(fullPath)) {
        ctx.error('文件不存在', 404);
        return;
      }

      const stats = fsOriginal.statSync(fullPath);
      if (stats.isDirectory()) {
        ctx.error('不能读取目录内容', 400);
        return;
      }

      // 检查文件大小（限制 1MB）
      if (stats.size > 1024 * 1024) {
        ctx.error('文件过大，请下载查看', 400);
        return;
      }

      const content = fsOriginal.readFileSync(fullPath, 'utf-8');

      ctx.success({
        content,
        path: filePath,
        size: stats.size,
        modified_at: stats.mtime.toISOString(),
      });
    } catch (error) {
      logger.error('Get file content error:', error);
      ctx.error('获取文件内容失败: ' + error.message, 500);
    }
  }

  /**
   * 列出所有技能目录（纯文件系统操作）
   * GET /api/skills/directories
   *
   * 注意：注册状态由前端通过 skills 列表判断，后端只返回目录基本信息
   */
  async listDirectories(ctx) {
    try {
      const skillsDir = getSkillsPath();

      // 确保 data/skills 目录存在
      if (!fsOriginal.existsSync(skillsDir)) {
        fsOriginal.mkdirSync(skillsDir, { recursive: true });
      }

      // 读取目录内容
      const items = fsOriginal.readdirSync(skillsDir, { withFileTypes: true });
      const directories = [];

      // 列表接口只读取已注册的静态信息；不要为获取描述而执行技能入口代码。
      let registeredSkills = [];
      if (typeof this.Skill.findAll === 'function') {
        try {
          registeredSkills = await this.Skill.findAll({
            attributes: ['name', 'description', 'source_path'],
            raw: true,
          });
        } catch (error) {
          logger.warn(`Failed to load registered skill metadata: ${error.message}`);
        }
      }
      const registeredByPath = new Map(
        registeredSkills.map(skill => [String(skill.source_path || '').replace(/\\/g, '/'), skill])
      );

      // 遍历目录
      for (const item of items) {
        if (!item.isDirectory()) continue;

        const dirName = item.name;
        const dirPath = path.join(skillsDir, dirName);
        const relativePath = `skills/${dirName}`;
        const entrypoint = ['index.js', 'index.py'].find(fileName => (
          fsOriginal.existsSync(path.join(dirPath, fileName))
        )) || null;
        const statusPath = path.join(dirPath, 'STATUS.md');
        let lifecycle_status = 'active';
        if (fsOriginal.existsSync(statusPath)) {
          const status = fsOriginal.readFileSync(statusPath, 'utf8');
          if (/^Status:\s*frozen draft\.?\s*$/im.test(status)) {
            lifecycle_status = 'frozen';
          }
        }
        const registered = registeredByPath.get(relativePath);

        directories.push({
          name: dirName,
          path: relativePath,
          description: registered?.description || '',
          descriptor_status: entrypoint ? 'ready' : 'unavailable',
          lifecycle_status,
          runtime: entrypoint?.endsWith('.py') ? 'python' : entrypoint ? 'node' : null,
          entrypoint,
        });
      }

      // 按名称排序
      directories.sort((a, b) => a.name.localeCompare(b.name));

      ctx.success({ directories });
    } catch (error) {
      logger.error('List skill directories error:', error);
      ctx.error('获取技能目录列表失败: ' + error.message, 500);
    }
  }

  /**
   * 创建新技能目录
   * POST /api/skills/directories
   */
  async createDirectory(ctx) {
    try {
      const { name, description } = ctx.request.body;

      if (!name) {
        ctx.error('目录名称不能为空', 400);
        return;
      }

      // 验证目录名格式（只允许字母、数字、下划线、连字符）
      const namePattern = /^[a-zA-Z0-9_-]+$/;
      if (!namePattern.test(name)) {
        ctx.error('目录名称只能包含字母、数字、下划线和连字符', 400);
        return;
      }

      const skillsDir = getSkillsPath();
      const newDirPath = path.join(skillsDir, name);

      // 检查目录是否已存在
      if (fsOriginal.existsSync(newDirPath)) {
        ctx.error('目录已存在', 400);
        return;
      }

      // 创建目录结构
      fsOriginal.mkdirSync(newDirPath, { recursive: true });

      // 新目录直接生成 SkillDefinition v1 入口，不再生成 SKILL.md 作为注册依据。
      const skillDefinition = {
        schema_version: 1,
        skill: {
          id: name,
          name,
          description: typeof description === 'string' ? description : '新技能描述',
          version: '1.0.0',
          runtime: 'node',
          entrypoint: 'index.js',
          tags: [],
          scenarios: [],
        },
        tools: [],
      };
      const indexJsContent = `function getSkillDefinition() {\n  return ${JSON.stringify(skillDefinition, null, 2)};\n}\n\nmodule.exports = { getSkillDefinition };\n`;

      fsOriginal.writeFileSync(path.join(newDirPath, 'index.js'), indexJsContent, 'utf-8');

      ctx.success({
        name,
        path: `skills/${name}`,
        message: '技能目录创建成功',
      });
    } catch (error) {
      logger.error('Create skill directory error:', error);
      ctx.error('创建技能目录失败: ' + error.message, 500);
    }
  }

  // ==================== 用户技能参数 API ====================

  /**
   * 获取用户的技能参数
   * GET /api/skills/:id/my-parameters
   * 
   * 返回：合并后的参数列表（全局参数 + 用户覆盖值）
   * - 对于 allow_user_override=true 的参数，用户可以设置自己的值
   * - 对于 allow_user_override=false 的参数，用户只能查看全局值
   */
  async getMyParameters(ctx) {
    try {
      const { id } = ctx.params;
      const userId = ctx.state.session?.id;

      if (!userId) {
        ctx.error('用户未认证', 401);
        return;
      }

      // 检查技能是否存在
      const skill = await this.Skill.findOne({ where: { id } });
      if (!skill) {
        ctx.error('技能不存在', 404);
        return;
      }

      // 获取全局参数
      const globalParams = await this.SkillParameter.findAll({
        where: { skill_id: id },
        order: [['created_at', 'ASC']],
        raw: true,
      });

      // 获取用户参数
      const userParams = await this.UserSkillParameter.findAll({
        where: { user_id: userId, skill_id: id },
        raw: true,
      });

      // 构建用户参数映射
      const userParamMap = {};
      userParams.forEach(p => {
        userParamMap[p.param_name] = p;
      });

      // 合并参数：返回全局参数定义 + 用户覆盖值
      const mergedParams = globalParams.map(gp => {
        const up = userParamMap[gp.param_name];
        const allowOverride = !!gp.allow_user_override;
        const hasUserValue = !!(up && up.param_value !== null && up.param_value !== undefined && up.param_value !== '');
        
        return {
          id: gp.id,
          param_name: gp.param_name,
          // 注意：不返回合并后的值，只返回用户设置的值（如果有）
          // 这是为了保护敏感信息（如 API keys），避免在 UI 中暴露全局默认值
          param_value: hasUserValue ? up.param_value : '',
          user_value: up?.param_value || null, // 用户覆盖值（供参考）
          is_secret: !!gp.is_secret,
          allow_user_override: allowOverride,
          description: gp.description || '',
          has_user_override: hasUserValue,
        };
      });

      ctx.success({
        parameters: mergedParams,
        skill_id: id,
        user_id: userId,
      });
    } catch (error) {
      logger.error('Get my parameters error:', error);
      ctx.error('获取用户参数失败: ' + error.message, 500);
    }
  }

  /**
   * 保存用户的技能参数
   * POST /api/skills/:id/my-parameters
   * 
   * 只保存用户覆盖的参数值，不修改全局参数
   * 安全检查：
   * 1. 只能覆盖 allow_user_override=true 的参数
   * 2. 不能覆盖 is_secret=true 且 allow_user_override=false 的参数
   */
  async saveMyParameters(ctx) {
    let transaction = null;
    try {
      const { id } = ctx.params;
      const { parameters } = ctx.request.body;
      const userId = ctx.state.session?.id;

      if (!userId) {
        ctx.error('用户未认证', 401);
        return;
      }

      if (!Array.isArray(parameters)) {
        ctx.error('参数格式错误，需要数组', 400);
        return;
      }

      // 检查技能是否存在
      const skill = await this.Skill.findOne({ where: { id } });
      if (!skill) {
        ctx.error('技能不存在', 404);
        return;
      }

      // 获取全局参数定义
      const globalParams = await this.SkillParameter.findAll({
        where: { skill_id: id },
        raw: true,
      });

      // 构建全局参数映射
      const globalParamMap = {};
      globalParams.forEach(gp => {
        globalParamMap[gp.param_name] = gp;
      });

      // 验证：检查是否有不允许覆盖的参数
      for (const param of parameters) {
        const gp = globalParamMap[param.param_name];
        if (!gp) {
          ctx.error(`参数 ${param.param_name} 不存在`, 400);
          return;
        }
        if (!gp.allow_user_override) {
          ctx.error(`参数 ${param.param_name} 不允许用户覆盖`, 403);
          return;
        }
      }

      // 开始事务
      transaction = await this.db.sequelize.transaction();

      // 删除用户的旧参数
      await this.UserSkillParameter.destroy({
        where: { user_id: userId, skill_id: id },
        transaction,
      });

      // 创建新的用户参数
      const createdParams = [];
      for (const param of parameters) {
        if (!param.param_name || param.param_name.trim() === '') {
          continue;
        }

        // 只保存与全局值不同的参数（优化存储）
        const gp = globalParamMap[param.param_name];
        if (param.param_value === gp.param_value) {
          continue; // 值相同，不需要存储
        }

        const newParam = await this.UserSkillParameter.create({
          id: newId('user_skill_parameter'),
          user_id: userId,
          skill_id: id,
          param_name: param.param_name.trim(),
          param_value: param.param_value || '',
        }, { transaction });

        createdParams.push(newParam.get({ plain: true }));
      }

      // 提交事务
      await transaction.commit();
      transaction = null;

      ctx.success({
        parameters: createdParams.map(p => ({
          id: p.id,
          param_name: p.param_name,
          param_value: p.param_value,
        })),
        message: '用户参数保存成功',
      }, '用户参数保存成功');
    } catch (error) {
      if (transaction) {
        await transaction.rollback().catch(() => {});
      }
      logger.error('Save my parameters error:', error);
      ctx.error('保存用户参数失败: ' + error.message, 500);
    }
  }
}

export default SkillController;
