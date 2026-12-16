// 管理者まわり（2026-12-16 に server.js から分けた。コネクタの道具 get_accounts_usage からも使うため）
//   管理者＝環境変数 KNOWKIN_ADMINS のメール（無ければ、いちばん最初に作ったアカウント＝田中さん）
//   全アカウントの「数と動き」だけを返す。メモや記憶の中身は返さない（2026-12-14 田中さん「中身は見ないで数と動きだけ」）
import { pool } from './db.js';
import { AI_SOURCES } from './brain.js';

export async function isKnowkinAdmin(user) {
  if (!user) return false;
  const list = String(process.env.KNOWKIN_ADMINS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (list.length) return list.includes(String(user.email || '').toLowerCase());
  const { rows } = await pool.query('SELECT min(id) AS id FROM users');
  return rows[0] && Number(rows[0].id) === Number(user.id);
}

export async function adminUsage() {
  const ai = Object.keys(AI_SOURCES);
  const { rows } = await pool.query(`
    SELECT u.id, u.name, u.email, u.created_at,
      (SELECT count(*) FROM memos m WHERE m.user_id = u.id)::int AS memos,
      (SELECT count(*) FROM memos m WHERE m.user_id = u.id AND m.recorded_at > now() - interval '7 days')::int AS memos7,
      (SELECT max(m.recorded_at) FROM memos m WHERE m.user_id = u.id) AS last_memo,
      (SELECT count(*) FROM memos m WHERE m.user_id = u.id AND NOT m.classified)::int AS unclassified,
      (SELECT count(*) FROM memos m WHERE m.user_id = u.id AND m.source = ANY($1) AND m.recorded_at > now() - interval '7 days')::int AS ai7,
      (SELECT count(*) FROM units x WHERE x.user_id = u.id)::int AS units,
      (SELECT count(*) FROM units x WHERE x.user_id = u.id AND x.created_at > now() - interval '7 days')::int AS units7,
      (SELECT count(*) FROM units x WHERE x.user_id = u.id AND x.type = 'task' AND NOT x.done)::int AS tasks_open,
      (SELECT count(*) FROM units x WHERE x.user_id = u.id AND x.type = 'task' AND NOT x.done AND x.due < (now() AT TIME ZONE 'Asia/Tokyo')::date)::int AS tasks_overdue,
      (SELECT count(*) FROM units x WHERE x.user_id = u.id AND x.type = 'task' AND x.done AND x.done_at > now() - interval '7 days')::int AS tasks_done7,
      (SELECT max(l.at) FROM mcp_log l WHERE l.user_id = u.id) AS last_ai,
      EXISTS (SELECT 1 FROM cores c WHERE c.user_id = u.id) AS has_core,
      g.user_id IS NOT NULL AS google, g.last_sync_at AS google_sync, (coalesce(g.last_error, '') <> '') AS google_err
    FROM users u LEFT JOIN google_links g ON g.user_id = u.id
    ORDER BY u.id`, [ai]);
  return rows;
}
