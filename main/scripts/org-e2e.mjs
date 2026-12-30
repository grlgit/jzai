// 组织架构重构 T6：管理接口端到端。只对临时库使用（在其中直接建测试管理员与数据），不要指向在用的库。
// 用法（main 目录）：
//   createdb jianzhi_orgtest && pg_dump jianzhi | psql -q -d jianzhi_orgtest
//   npx nest build && PG_DATABASE=jianzhi_orgtest PORT=18799 node dist/main &
//   PGPASSWORD=… ORG_E2E_DB=jianzhi_orgtest ORG_E2E_PORT=18799 node scripts/org-e2e.mjs
// 注意：主台启动时会为各应用重新生成数据库角色口令（角色是整个 PostgreSQL 实例共用的，与库无关）。
// 只要同一个 PostgreSQL 上还有在运行的主台（如本机 docker 实例），它的应用连接就会全部认证失败——
// 必须用独立的 PostgreSQL 实例（如 docker run -p 55432:5432 postgres:14-alpine）做临时库，不能只换库名。
import { createRequire } from 'module';
const require = createRequire(new URL('../package.json', import.meta.url));
const bcrypt = require('bcryptjs');
const { Client } = require('pg');

const DB_NAME = process.env.ORG_E2E_DB;
if (!DB_NAME) { console.error('请用 ORG_E2E_DB 指定临时库'); process.exit(2); }
const BASE = `http://localhost:${process.env.ORG_E2E_PORT ?? '18799'}/api`;
const db = new Client({ host: process.env.PG_HOST ?? 'localhost', user: process.env.PG_USER ?? 'postgres', password: process.env.PGPASSWORD, database: DB_NAME });
await db.connect();
const pwd = 'OrgE2e!' + Date.now();
await db.query(`DELETE FROM jz_users WHERE email IN ('org-e2e-admin@test.local', 'org-e2e-user@test.local')`);
await db.query(
  `INSERT INTO jz_users (id, name, username, email, password, role_id, status) VALUES ('org-e2e-admin', 'E2E管理员', 'orge2e', 'org-e2e-admin@test.local', $1, 'admin', 'active')`,
  [await bcrypt.hash(pwd, 10)],
);

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };

const login = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'org-e2e-admin@test.local', password: pwd }) }).then(r => r.json());
const token = login.accessToken ?? login.access_token ?? login.token;
if (!token) { console.log('login failed', login); process.exit(1); }
const api = async (path, method = 'GET', body) => {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : null };
};

// 1. 默认组织与存量部门
const tree = (await api('org/tree')).data;
const root = tree.find(n => n.kind === 'org' && !n.parentId);
check('迁移后有默认组织，现有部门挂在其下', !!root && tree.filter(n => n.kind === 'dept').every(n => n.orgId === root.id), root ? root.name : '');

// 2. 子组织、多级部门、移动
const sub = (await api('org/units', 'POST', { kind: 'org', parentId: root.id, name: 'E2E子公司', legalName: 'E2E子公司有限公司' })).data;
const a = (await api('org/units', 'POST', { parentId: root.id, name: 'E2E-A部' })).data;
const b = (await api('org/units', 'POST', { parentId: a.id, name: 'E2E-B组' })).data;
const c = (await api('org/units', 'POST', { parentId: b.id, name: 'E2E-C小组' })).data;
check('建子组织与三级部门', !!(sub.id && c.id) && c.orgId === root.id);
const cyc = await api(`org/units/${a.id}/move`, 'POST', { parentId: c.id });
check('移到自己的下级被拒绝（400）', cyc.status === 400, cyc.data?.message);
const mv = await api(`org/units/${a.id}/move`, 'POST', { parentId: sub.id });
const tree2 = (await api(`org/tree?orgId=${sub.id}`)).data;
check('移到子公司后整棵子树归子公司', mv.status === 201 && tree2.filter(n => [a.id, b.id, c.id].includes(n.id)).every(n => n.orgId === sub.id));

// 3. 岗位与序列
const cat = (await api('org/position-categories', 'POST', { orgId: sub.id, name: '管理序列' })).data;
const head = (await api('org/positions', 'POST', { departmentId: a.id, name: 'A部经理', isHead: true, categoryId: cat.id, grade: 'M2' })).data;
const staff = (await api('org/positions', 'POST', { departmentId: c.id, name: 'C专员', reportsToId: head.id, headcount: 3 })).data;
const cycPos = await api(`org/positions/${head.id}`, 'PUT', { reportsToId: staff.id });
check('岗位创建；汇报关系成环被拒绝', !!staff.id && cycPos.status === 400, cycPos.data?.message);
const wrongOrg = await api('org/positions', 'POST', { orgId: root.id, departmentId: a.id, name: '错配' });
check('部门不属于指定组织时拒绝', wrongOrg.status === 400);

// 4. 任职
const u = (await api('users', 'POST', { name: 'E2E员工', email: 'org-e2e-user@test.local', password: 'Abc12345!x', roleId: 'user' })).data;
const set = await api(`users/${u.id}/positions`, 'PUT', { positions: [{ positionId: staff.id }, { positionId: head.id, isPrimary: true }] });
check('设置两个岗位，一个主岗', set.status === 200 && set.data.length === 2 && set.data[0].positionId === head.id && set.data[0].isPrimary);
const asg = (await api(`org/assignments?userIds=${u.id}`)).data[u.id];
check('任职查询带部门与组织', asg.every(x => x.orgId === sub.id) && asg.some(x => x.departmentName === 'E2E-C小组'));
const membersC = (await api(`org/units/${c.id}/members`)).data;
check('任职派生部门成员（source=position）', membersC.some(m => m.userId === u.id && m.source === 'position'));
const two = await api(`users/${u.id}/positions`, 'PUT', { positions: [{ positionId: staff.id, isPrimary: true }, { positionId: head.id, isPrimary: true }] });
check('两个主岗被拒绝', two.status === 400);

// 5. 删除阻塞
const del = await api(`org/units/${a.id}`, 'DELETE');
check('删除有下级与岗位的部门返回 409 与阻塞项', del.status === 409 && del.data?.details?.blockers?.children === 1 && del.data?.details?.blockers?.positions === 1, JSON.stringify(del.data?.details));
const delPos = await api(`org/positions/${staff.id}`, 'DELETE');
check('删除有人任职的岗位返回 409', delPos.status === 409);

// 6. 旧接口
const legacy = await api('departments', 'POST', { name: 'E2E旧接口部门', slug: 'e2e-legacy' });
check('旧接口新建部门挂到默认组织', legacy.status === 201 && legacy.data.parent_id === root.id && legacy.data.kind === 'dept');

// 7. 资料展示值
const prof = await db.query(`SELECT position, department FROM jz_user_profiles WHERE user_id = $1`, [u.id]);
check('资料展示值为主岗', prof.rows[0]?.position === 'A部经理' && prof.rows[0]?.department === 'E2E-A部', JSON.stringify(prof.rows[0]));

// 8. 普通用户无权限
const ulogin = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'org-e2e-user@test.local', password: 'Abc12345!x' }) }).then(r => r.json());
const ut = ulogin.accessToken ?? ulogin.access_token ?? ulogin.token;
const denied = await fetch(`${BASE}/org/tree`, { headers: { Authorization: `Bearer ${ut}` } });
check('普通用户访问组织接口 403', denied.status === 403);

await db.end();
const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
