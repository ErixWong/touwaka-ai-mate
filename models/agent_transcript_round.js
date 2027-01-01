import _sequelize from 'sequelize';
const { Model, Sequelize } = _sequelize;

export default class agent_transcript_round extends Model {
  static init(sequelize, DataTypes) {
  return super.init({
    id: {
      type: DataTypes.STRING(32),
      allowNull: false,
      primaryKey: true,
      comment: "Utils.newID，前缀 atr_（AGENTS.md §3.4 \/ 决策①）"
    },
    request_id: {
      type: DataTypes.STRING(64),
      allowNull: false,
      comment: "erix runId，即 chat_requests.request_id"
    },
    round_no: {
      type: DataTypes.INTEGER,
      allowNull: false,
      comment: "轮次序号；同轮可有多行（引擎行 + appendUserTurn 预写行），是属性不是身份"
    },
    dedup_key: {
      type: DataTypes.STRING(255),
      allowNull: false,
      comment: "erix RoundRecord.dedupKey，领域身份；唯一性只落在这一列（决策①）",
      unique: "uk_atr_dedup_key"
    },
    record_json: {
      type: DataTypes.TEXT,
      allowNull: false,
      comment: "全量 RoundRecord 原样 = 引擎面唯一真相（决策③′）"
    },
    created_at: {
      type: DataTypes.DATE,
      allowNull: false,
      comment: "应用侧写入"
    },
    updated_at: {
      type: DataTypes.DATE,
      allowNull: true,
      comment: "应用侧写入"
    }
  }, {
    sequelize,
    tableName: 'agent_transcript_rounds',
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
        name: "uk_atr_dedup_key",
        unique: true,
        using: "BTREE",
        fields: [
          { name: "dedup_key" },
        ]
      },
      {
        name: "idx_atr_request_round",
        using: "BTREE",
        fields: [
          { name: "request_id" },
          { name: "round_no" },
        ]
      },
    ]
  });
  }
}
