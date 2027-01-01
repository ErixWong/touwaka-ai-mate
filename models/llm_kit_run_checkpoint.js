import _sequelize from 'sequelize';
const { Model, Sequelize } = _sequelize;

export default class llm_kit_run_checkpoint extends Model {
  static init(sequelize, DataTypes) {
  return super.init({
    run_id: {
      type: DataTypes.STRING(64),
      allowNull: false,
      primaryKey: true,
      comment: "erix runId，即 chat_requests.request_id"
    },
    snapshot_json: {
      type: DataTypes.TEXT,
      allowNull: false,
      comment: "run 级 snapshot 原样（整份覆盖写）"
    },
    revision: {
      type: DataTypes.BIGINT,
      allowNull: false,
      comment: "单 run 单调 CAS 版本号；并发写用 revision 条件更新"
    },
    updated_at: {
      type: DataTypes.DATE,
      allowNull: false,
      comment: "应用侧写入"
    }
  }, {
    sequelize,
    tableName: 'llm_kit_run_checkpoint',
    timestamps: false,
    freezeTableName: true,
    indexes: [
      {
        name: "PRIMARY",
        unique: true,
        using: "BTREE",
        fields: [
          { name: "run_id" },
        ]
      },
    ]
  });
  }
}
