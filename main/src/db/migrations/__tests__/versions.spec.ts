/**
 * 迁移的版本号不能重复（2026-12-23：057_icon_library 与 057_open_api 曾共用 57，迁移按版本号记录，同号的第二个被跳过或在新装时主键冲突）。
 * 059_icon_library 与 060_open_api_repair 全部为 IF NOT EXISTS，可以在已执行过的库上重复执行。
 */
import * as fs from 'fs';
import * as path from 'path';
import { loadMigrations } from '../index';
describe('迁移的版本号', () => {
  it('每个版本号只有一个文件', () => {
    const versions = loadMigrations().map(m => m.version);
    const dup = versions.filter((v, i) => versions.indexOf(v) !== i);
    expect(dup).toEqual([]);
  });
  it('059_icon_library、060_open_api_repair 可重复执行（只有 IF NOT EXISTS 的建表、建索引与加列）', () => {
    for (const f of ['059_icon_library.sql', '060_open_api_repair.sql']) {
      const sql = fs.readFileSync(path.join(__dirname, '..', f), 'utf-8').replace(/--.*$/gm, '');
      const statements = sql.split(';').map(s => s.trim()).filter(Boolean);
      for (const s of statements) expect([f, /^(CREATE TABLE IF NOT EXISTS|CREATE INDEX IF NOT EXISTS|ALTER TABLE \S+ ADD COLUMN IF NOT EXISTS)/i.test(s)]).toEqual([f, true]);
    }
  });
});
