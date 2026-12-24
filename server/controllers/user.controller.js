/**
 * User Controller - 用户控制器
 * 
 * 使用 Sequelize ORM 进行数据库操作
 */

import bcrypt from 'bcryptjs';
import logger from '../../lib/logger.js';
import Utils from '../../lib/utils.js';
import { newId } from '../../lib/id.js';
import { Op } from 'sequelize';
import { EMAIL_REGEX, isValidUsername, usernameErrorHint } from '../services/user-validation.service.js';

class UserController {
  constructor(db) {
    this.db = db;
    this.User = db.getModel('user');
    this.UserRole = db.getModel('user_role');
    this.Role = db.getModel('role');
  }

  /**
   * 获取用户列表（支持分页、搜索）
   * 管理员专用
   */
  async getUsers(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const { page: pageNumber = 1, size: pageSize = 10, search = '' } = ctx.query;
      const page = parseInt(pageNumber);
      const size = parseInt(pageSize);
      const offset = (page - 1) * size;
      const limit = size;

      // 构建搜索条件
      const { Op } = this.db;
      const whereClause = search ? {
        [Op.or]: [
          { username: { [Op.like]: `%${search}%` } },
          { email: { [Op.like]: `%${search}%` } },
          { nickname: { [Op.like]: `%${search}%` } },
        ],
      } : {};

      // 查询用户列表
      const { count, rows } = await this.User.findAndCountAll({
        where: whereClause,
        attributes: [
          'id', 'username', 'email', 'nickname', 'avatar',
          'gender', 'birthday', 'occupation', 'location', 'status',
          'invitation_quota', 'last_login', 'created_at', 'updated_at'
        ],
        offset,
        limit,
        order: [['created_at', 'DESC']],
        raw: true,
      });

      // 获取每个用户的角色
      const usersWithRoles = await Promise.all(
        rows.map(async (user) => {
          const roles = await this.UserRole.findAll({
            where: { user_id: user.id },
            include: [{
              model: this.Role,
              as: 'role',
              attributes: ['mark', 'name'],  // mark: 角色标识，name: 显示名称
            }],
            raw: true,
            nest: true,
          });
          return {
            ...user,
            roles: roles.map(r => r.role?.mark).filter(Boolean),  // 返回角色标识
            roleNames: roles.map(r => ({ mark: r.role?.mark, name: r.role?.name })),  // 返回完整角色信息
          };
        })
      );

      const pages = Math.ceil(count / size);

      ctx.success({
        items: usersWithRoles,
        pagination: {
          page,
          size,
          total: count,
          pages,
          has_next: page < pages,
          has_prev: page > 1,
        },
      });
    } catch (error) {
      logger.error('Get users error:', error);
      ctx.error('获取用户列表失败', 500);
    }
  }

  /**
   * 创建新用户
   * 管理员专用
   */
  async createUser(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const {
        username, email, password, nickname,
        gender, birthday, occupation, location, status,
      } = ctx.request.body;

      // 验证必填字段
      if (!username || !email || !password) {
        ctx.error('用户名、邮箱和密码为必填项');
        return;
      }

      // 验证用户名格式：普通用户名（字母开头，仅字母、数字、下划线，6-16位）或邮箱格式
      if (!isValidUsername(username)) {
        ctx.error(usernameErrorHint(), 400);
        return;
      }

      // 验证邮箱格式
      if (!EMAIL_REGEX.test(email)) {
        ctx.error('邮箱格式不正确', 400);
        return;
      }

      // 检查用户名是否已存在
      const existingUsername = await this.User.findOne({
        where: { username },
        raw: true,
      });
      if (existingUsername) {
        ctx.error('用户名已存在', 409);
        return;
      }

      // 检查邮箱是否已存在
      const existingEmail = await this.User.findOne({
        where: { email },
        raw: true,
      });
      if (existingEmail) {
        ctx.error('邮箱已存在', 409);
        return;
      }

      // 交叉冲突检查：邮箱格式用户名不能与现有用户的 email 相同，
      // 新 email 也不能与现有用户（邮箱格式）的 username 相同，避免登录时 Op.or 命中歧义
      const crossConflict = await this.User.findOne({
        where: {
          [Op.or]: [
            { email: username },
            { username: email },
          ],
        },
        raw: true,
      });
      if (crossConflict) {
        ctx.error('用户名或邮箱与现有用户冲突', 409);
        return;
      }

      // 生成用户 ID（使用 Utils.newID 遵循项目规范）
      const userId = newId('user');

      // 哈希密码
      const passwordHash = await bcrypt.hash(password, 10);

      // 创建用户
      await this.User.create({
        id: userId,
        username,
        email,
        password_hash: passwordHash,
        nickname: nickname || username,
        gender: gender || null,
        birthday: birthday || null,
        occupation: occupation || null,
        location: location || null,
        status: status || 'active',
      });

      // 返回创建的用户（不包含密码）
      ctx.success({
        id: userId,
        username,
        email,
        nickname: nickname || username,
        gender,
        birthday,
        occupation,
        location,
        status: status || 'active',
      }, '用户创建成功');
    } catch (error) {
      logger.error('Create user error:', error);
      ctx.error('创建用户失败', 500);
    }
  }

  /**
   * 获取用户信息
   */
  async getUser(ctx) {
    try {
      const { id } = ctx.params;
      const session = ctx.state.session;

      // 只能查看自己或管理员查看任何人
      if (id !== session.id && !session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const user = await this.User.findOne({
        where: { id },
        attributes: ['id', 'email', 'nickname', 'avatar', 'preferences', 'created_at'],
        raw: true,
      });

      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      ctx.success({
        ...user,
        preferences: user.preferences ? JSON.parse(user.preferences) : {},
      });
    } catch (error) {
      logger.error('Get user error:', error);
      ctx.error('获取用户失败', 500);
    }
  }

  /**
   * 更新用户信息（管理员可编辑所有字段）
   */
  async updateUser(ctx) {
    try {
      const { id } = ctx.params;
      const session = ctx.state.session;
      const isSelf = id === session.id;

      if (!isSelf && !session.isAdmin) {
        ctx.error('无权限修改', 403);
        return;
      }

      const {
        username, email, nickname, avatar,
        gender, birthday, occupation, location, status,
      } = ctx.request.body;

      const updates = {};

      // 管理员可修改所有字段
      if (session.isAdmin) {
        if (username !== undefined) updates.username = username;
        if (email !== undefined) updates.email = email;
        if (status !== undefined) updates.status = status;
      }

      // 所有登录用户可修改的字段
      if (nickname !== undefined) updates.nickname = nickname;
      if (avatar !== undefined) updates.avatar = avatar;
      if (gender !== undefined) updates.gender = gender;
      if (birthday !== undefined) updates.birthday = birthday;
      if (occupation !== undefined) updates.occupation = occupation;
      if (location !== undefined) updates.location = location;

      if (Object.keys(updates).length === 0) {
        ctx.error('没有要更新的字段');
        return;
      }

      // 验证用户名格式（如果更新用户名）：普通用户名或邮箱格式，与创建/注册规则一致
      if (updates.username) {
        if (!isValidUsername(updates.username)) {
          ctx.error(usernameErrorHint(), 400);
          return;
        }
      }

      // 验证邮箱格式（如果更新邮箱）
      if (updates.email) {
        if (!EMAIL_REGEX.test(updates.email)) {
          ctx.error('邮箱格式不正确', 400);
          return;
        }
      }

      // 检查用户名和邮箱唯一性（含交叉冲突：邮箱格式用户名不能与现有用户 email 相同，
      // 新 email 也不能与现有用户（邮箱格式）的 username 相同，避免登录 Op.or 命中歧义）
      if (updates.username || updates.email) {
        const { Op } = this.db;
        const existing = await this.User.findOne({
          where: {
            [Op.or]: [
              updates.username ? { username: updates.username } : null,
              updates.email ? { email: updates.email } : null,
              updates.username ? { email: updates.username } : null,
              updates.email ? { username: updates.email } : null,
            ].filter(Boolean),
            id: { [Op.ne]: id },
          },
          raw: true,
        });
        if (existing) {
          if (existing.username === updates.username || existing.email === updates.username) {
            ctx.error('用户名已存在', 409);
            return;
          }
          if (existing.email === updates.email || existing.username === updates.email) {
            ctx.error('邮箱已存在', 409);
            return;
          }
        }
      }

      await this.User.update(updates, { where: { id } });

      ctx.success(null, '更新成功');
    } catch (error) {
      logger.error('Update user error:', error);
      ctx.error('更新失败', 500);
    }
  }

  /**
   * 删除用户
   * 管理员专用
   */
  async deleteUser(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const { id } = ctx.params;

      // 不能删除自己
      if (id === ctx.state.session.id) {
        ctx.error('不能删除自己的账户');
        return;
      }

      const user = await this.User.findOne({ where: { id }, raw: true });
      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      // 删除用户角色关联
      await this.UserRole.destroy({ where: { user_id: id } });

      // 删除用户
      await this.User.destroy({ where: { id } });

      ctx.success(null, '用户已删除');
    } catch (error) {
      logger.error('Delete user error:', error);
      ctx.error('删除用户失败', 500);
    }
  }

  /**
   * 重置用户密码
   * 管理员专用
   */
  async resetPassword(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const { id } = ctx.params;
      const { password } = ctx.request.body;

      if (!password || password.length < 6) {
        ctx.error('密码长度至少为 6 位');
        return;
      }

      const user = await this.User.findOne({ where: { id }, raw: true });
      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      // 哈希新密码
      const passwordHash = await bcrypt.hash(password, 10);

      await this.User.update(
        { password_hash: passwordHash },
        { where: { id } }
      );

      ctx.success(null, '密码重置成功');
    } catch (error) {
      logger.error('Reset password error:', error);
      ctx.error('重置密码失败', 500);
    }
  }

  /**
   * 更新用户偏好设置（通过 URL 参数指定用户 ID）
   * @deprecated 请使用 updateMyPreferences，直接从认证信息获取用户 ID
   */
  async updatePreferences(ctx) {
    try {
      const { id } = ctx.params;

      if (id !== ctx.state.session.id) {
        ctx.error('无权限修改', 403);
        return;
      }

      const preferences = JSON.stringify(ctx.request.body);
      await this.User.update(
        { preferences },
        { where: { id } }
      );

      ctx.success(null, '偏好设置更新成功');
    } catch (error) {
      logger.error('Update preferences error:', error);
      ctx.error('更新偏好设置失败', 500);
    }
  }

  /**
   * 获取当前用户的偏好设置
   * 直接从认证信息获取用户 ID，无需前端传递
   */
  async getMyPreferences(ctx) {
    try {
      const user = await this.User.findOne({
        where: { id: ctx.state.session.id },
        attributes: ['preferences'],
        raw: true,
      });

      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      ctx.success(user.preferences ? JSON.parse(user.preferences) : {});
    } catch (error) {
      logger.error('Get my preferences error:', error);
      ctx.error('获取偏好设置失败', 500);
    }
  }

  /**
   * 更新当前用户的偏好设置
   * 直接从认证信息获取用户 ID，无需前端传递
   */
  async updateMyPreferences(ctx) {
    try {
      const preferences = JSON.stringify(ctx.request.body);
      await this.User.update(
        { preferences },
        { where: { id: ctx.state.session.id } }
      );

      // 返回更新后的偏好设置
      const user = await this.User.findOne({
        where: { id: ctx.state.session.id },
        attributes: ['preferences'],
        raw: true,
      });

      const updatedPreferences = user && user.preferences
        ? JSON.parse(user.preferences)
        : ctx.request.body;

      ctx.success(updatedPreferences, '偏好设置更新成功');
    } catch (error) {
      logger.error('Update my preferences error:', error);
      ctx.error('更新偏好设置失败', 500);
    }
  }

  /**
   * 获取所有角色列表
   * 管理员专用
   */
  async getRoles(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const roles = await this.Role.findAll({
        attributes: ['id', 'mark', 'name', 'description', 'is_system'],  // mark: 角色标识，name: 显示名称
        order: [['mark', 'ASC']],
        raw: true,
      });

      ctx.success(roles);
    } catch (error) {
      logger.error('Get roles error:', error);
      ctx.error('获取角色列表失败', 500);
    }
  }

  /**
   * 更新用户角色
   * 管理员专用
   */
  async updateUserRoles(ctx) {
    let transaction = null;
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const { id } = ctx.params;
      const { roleIds } = ctx.request.body;

      if (!Array.isArray(roleIds)) {
        ctx.error('roleIds 必须是数组', 400);
        return;
      }

      // 检查用户是否存在
      const user = await this.User.findOne({ where: { id }, raw: true });
      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      // 校验所有 roleIds 是否存在
      if (roleIds.length > 0) {
        const existingRoles = await this.Role.findAll({
          where: { id: { [Op.in]: roleIds } },
          attributes: ['id'],
          raw: true,
        });
        const existingRoleIds = existingRoles.map(r => r.id);
        const invalidRoleIds = roleIds.filter(rid => !existingRoleIds.includes(rid));
        
        if (invalidRoleIds.length > 0) {
          ctx.error(`角色不存在: ${invalidRoleIds.join(', ')}`, 400);
          return;
        }
      }

      transaction = await this.db.sequelize.transaction();

      // 删除现有角色（事务内）
      await this.UserRole.destroy({ where: { user_id: id }, transaction });

      // 添加新角色（事务内）
      if (roleIds.length > 0) {
        const roleRecords = roleIds.map(roleId => ({
          user_id: id,
          role_id: roleId,
        }));
        await this.UserRole.bulkCreate(roleRecords, { transaction });
      }

      // 提交事务
      await transaction.commit();
      ctx.success(null, '角色更新成功');
    } catch (error) {
      // 回滚事务
      if (transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          logger.error('Transaction rollback error:', rollbackError.message);
        }
      }
      logger.error('Update user roles error:', error);
      ctx.error('更新角色失败: ' + error.message, 500);
    }
  }

  /**
   * 更新用户组织信息（部门、职位）
   * 管理员专用
   */
  async updateUserOrganization(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const { id } = ctx.params;
      const { department_id, position_id } = ctx.request.body;

      // 检查用户是否存在
      const user = await this.User.findOne({ where: { id }, raw: true });
      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      // 如果设置了职位，必须同时设置部门
      if (position_id && !department_id) {
        ctx.error('设置职位时必须同时设置部门', 400);
        return;
      }

      // 验证部门是否存在
      if (department_id) {
        const Department = this.db.getModel('department');
        const department = await Department.findOne({
          where: { id: department_id, status: 'active' },
          raw: true,
        });
        if (!department) {
          ctx.error('部门不存在', 404);
          return;
        }
      }

      // 验证职位是否存在，且属于所选部门
      if (position_id) {
        const Position = this.db.getModel('position');
        const position = await Position.findOne({
          where: { id: position_id, status: 'active' },
          raw: true,
        });
        if (!position) {
          ctx.error('职位不存在', 404);
          return;
        }
        if (position.department_id !== department_id) {
          ctx.error('职位不属于所选部门', 400);
          return;
        }
      }

      // 事务：职位独占 + 更新用户组织信息
      // 产品语义：一个部门可有多人，但一个人只能任职一个部门（users.department_id 单字段，
      // 直接覆盖即自动转移）；一个职位下目前只放一个人（分配时清空该职位其他成员）。
      const transaction = await this.db.sequelize.transaction();
      try {
        // 分配职位时，先清空该职位其他成员的职位（保留其部门归属：仍是部门的人，只是无职位）
        if (position_id) {
          await this.User.update(
            { position_id: null },
            { where: { position_id, id: { [Op.ne]: id } }, transaction }
          );
        }

        // 更新目标用户的组织信息
        await this.User.update(
          { department_id: department_id || null, position_id: position_id || null },
          { where: { id }, transaction }
        );

        await transaction.commit();
      } catch (err) {
        await transaction.rollback();
        throw err;
      }

      ctx.success({ department_id, position_id }, '组织信息更新成功');
    } catch (error) {
      logger.error('Update user organization error:', error);
      ctx.error('更新组织信息失败', 500);
    }
  }

  /**
   * 用户修改自己的密码
   * 需要验证旧密码
   */
  async changePassword(ctx) {
    try {
      const { old_password, new_password } = ctx.request.body;
      const userId = ctx.state.session.id;

      // 验证必填字段
      if (!old_password || !new_password) {
        ctx.error('旧密码和新密码为必填项');
        return;
      }

      // 验证新密码长度
      if (new_password.length < 6) {
        ctx.error('新密码长度至少为 6 位');
        return;
      }

      // 获取用户信息
      const user = await this.User.findOne({
        where: { id: userId },
        attributes: ['id', 'password_hash'],
        raw: true,
      });

      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      // 验证旧密码
      const validPassword = await bcrypt.compare(old_password, user.password_hash);
      if (!validPassword) {
        ctx.error('旧密码错误', 401);
        return;
      }

      // 哈希新密码
      const passwordHash = await bcrypt.hash(new_password, 10);

      // 更新密码
      await this.User.update(
        { password_hash: passwordHash },
        { where: { id: userId } }
      );

      ctx.success(null, '密码修改成功');
    } catch (error) {
      logger.error('Change password error:', error);
      ctx.error('修改密码失败', 500);
    }
  }

  /**
   * 获取用户组织信息
   */
  async getUserOrganization(ctx) {
    try {
      const { id } = ctx.params;

      // 只能查看自己或管理员查看任何人
      if (id !== ctx.state.session.id && !ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const user = await this.User.findOne({
        where: { id },
        attributes: ['id', 'department_id', 'position_id'],
        raw: true,
      });

      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      const result = {
        department_id: user.department_id,
        position_id: user.position_id,
        department: null,
        position: null,
      };

      // 获取部门信息
      if (user.department_id) {
        const Department = this.db.getModel('department');
        result.department = await Department.findOne({
          where: { id: user.department_id },
          attributes: ['id', 'name', 'level', 'path'],
          raw: true,
        });
      }

      // 获取职位信息
      if (user.position_id) {
        const Position = this.db.getModel('position');
        result.position = await Position.findOne({
          where: { id: user.position_id },
          attributes: ['id', 'name', 'is_manager'],
          raw: true,
        });
      }

      ctx.success(result);
    } catch (error) {
      logger.error('Get user organization error:', error);
      ctx.error('获取组织信息失败', 500);
    }
  }

  /**
   * 更新用户邀请配额
   * 管理员专用
   */
  async updateInvitationQuota(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const { id } = ctx.params;
      const { invitation_quota } = ctx.request.body;

      // 验证配额值
      if (typeof invitation_quota !== 'number' || invitation_quota < 0) {
        ctx.error('邀请配额必须为非负整数', 400);
        return;
      }

      // 检查用户是否存在
      const user = await this.User.findOne({ where: { id }, raw: true });
      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      // 更新邀请配额
      await this.User.update(
        { invitation_quota },
        { where: { id } }
      );

      ctx.success({ invitation_quota }, '邀请配额更新成功');
    } catch (error) {
      logger.error('Update invitation quota error:', error);
      ctx.error('更新邀请配额失败', 500);
    }
  }

  /**
   * 获取用户邀请统计信息
   * 管理员专用
   */
  async getUserInvitationStats(ctx) {
    try {
      // 检查管理员权限
      if (!ctx.state.session.isAdmin) {
        ctx.error('无权限访问', 403);
        return;
      }

      const { id } = ctx.params;

      // 检查用户是否存在
      const user = await this.User.findOne({
        where: { id },
        attributes: ['id', 'username', 'invitation_quota'],
        raw: true,
      });
      if (!user) {
        ctx.error('用户不存在', 404);
        return;
      }

      // 获取邀请码统计
      const Invitation = this.db.getModel('invitation');
      const InvitationUsage = this.db.getModel('invitation_usage');

      const totalInvitations = await Invitation.count({
        where: { creator_id: id },
      });

      const activeInvitations = await Invitation.count({
        where: { creator_id: id, status: 'active' },
      });

      const totalInvitedUsers = await InvitationUsage.count({
        include: [{
          model: Invitation,
          as: 'invitation',
          where: { creator_id: id },
          attributes: [],
        }],
      });

      ctx.success({
        userId: user.id,
        username: user.username,
        invitationQuota: user.invitation_quota,
        usedQuota: totalInvitations,
        remainingQuota: Math.max(0, (user.invitation_quota || 0) - totalInvitations),
        activeInvitations,
        totalInvitedUsers,
      });
    } catch (error) {
      logger.error('Get user invitation stats error:', error);
      ctx.error('获取用户邀请统计失败', 500);
    }
  }
}

export default UserController;
