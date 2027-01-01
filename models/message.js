import _sequelize from 'sequelize';
const { Model, Sequelize } = _sequelize;

export default class message extends Model {
  static init(sequelize, DataTypes) {
  return super.init({
    id: {
      type: DataTypes.STRING(32),
      allowNull: false,
      primaryKey: true
    },
    request_id: {
      type: DataTypes.STRING(64),
      allowNull: true,
      comment: "所属聊天请求ID"
    },
    topic_id: {
      type: DataTypes.STRING(32),
      allowNull: true,
      references: {
        model: 'topics',
        key: 'id'
      }
    },
    user_id: {
      type: DataTypes.STRING(32),
      allowNull: false,
      comment: "消息所属用户ID，便于直接查询",
      references: {
        model: 'users',
        key: 'id'
      }
    },
    expert_id: {
      type: DataTypes.STRING(32),
      allowNull: true,
      comment: "专家ID，便于直接查询",
      references: {
        model: 'experts',
        key: 'id'
      }
    },
    role: {
      type: DataTypes.ENUM('system','user','assistant','tool'),
      allowNull: false
    },
    content: {
      type: DataTypes.TEXT,
      allowNull: false,
      comment: "消息内容，支持长文本"
    },
    reasoning_content: {
      type: DataTypes.TEXT,
      allowNull: true,
      comment: "思考过程内容（DeepSeek reasoning_content 输出）"
    },
    content_type: {
      type: DataTypes.BLOB,
      allowNull: true,
      defaultValue: "text"
    },
    prompt_tokens: {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: 0,
      comment: "输入 token 数量"
    },
    completion_tokens: {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: 0,
      comment: "输出 token 数量"
    },
    cost: {
      type: DataTypes.DECIMAL(10,6),
      allowNull: true,
      defaultValue: 0.000000
    },
    latency_ms: {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: 0
    },
    provider_name: {
      type: DataTypes.STRING(128),
      allowNull: true
    },
    model_name: {
      type: DataTypes.STRING(128),
      allowNull: true
    },
    inner_voice: {
      type: DataTypes.TEXT,
      allowNull: true,
      comment: "内心独白（JSON格式）"
    },
    tool_calls: {
      type: DataTypes.TEXT,
      allowNull: true,
      comment: "工具调用（JSON格式）"
    },
    error_info: {
      type: DataTypes.TEXT,
      allowNull: true,
      comment: "错误信息（JSON格式）"
    },
    is_deleted: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
      defaultValue: false
    },
    created_at: {
      type: DataTypes.DATE(3),
      allowNull: true,
      defaultValue: "current_timestamp(3)"
    },
    round_id: {
      type: DataTypes.STRING(32),
      allowNull: true,
      comment: "关联 agent_rounds.id（存量行为 NULL 合法）"
    },
    sequence_no: {
      type: DataTypes.INTEGER,
      allowNull: true,
      comment: "round 内消息序号"
    },
    meta_json: {
      type: DataTypes.TEXT,
      allowNull: true,
      comment: "canonical message.meta 原样 JSON（含引擎保留键 meta.source）；历史行为 NULL"
    }
  }, {
    sequelize,
    tableName: 'messages',
    timestamps: false,
    freezeTableName: true,
    indexes: [
      {
        name: "PRIMARY",
        unique: true,
        using: "BTREE",
        fields: [
          { name: "id" },
        ]
      },
      {
        name: "uk_messages_round_seq",
        unique: true,
        using: "BTREE",
        fields: [
          { name: "round_id" },
          { name: "sequence_no" },
        ]
      },
      {
        name: "idx_topic",
        using: "BTREE",
        fields: [
          { name: "topic_id" },
        ]
      },
      {
        name: "idx_user",
        using: "BTREE",
        fields: [
          { name: "user_id" },
        ]
      },
      {
        name: "idx_expert",
        using: "BTREE",
        fields: [
          { name: "expert_id" },
        ]
      },
      {
        name: "idx_role",
        using: "BTREE",
        fields: [
          { name: "role" },
        ]
      },
      {
        name: "idx_created",
        using: "BTREE",
        fields: [
          { name: "created_at" },
        ]
      },
      {
        name: "idx_request",
        using: "BTREE",
        fields: [
          { name: "request_id" },
        ]
      },
      {
        name: "idx_messages_round",
        using: "BTREE",
        fields: [
          { name: "round_id" },
        ]
      },
    ]
  });
  }
}
