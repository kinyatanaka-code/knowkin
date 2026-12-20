// 脳を見せる：本人が選んだ相手にだけ、自分の脳の「仕事の分」と「AIとの会話」を読ませる（2026-12-20 田中さん）
//   本人が知らないうちに中身が見える形にすると、knowkin に正直な記録を残してもらえなくなる。
//   なので、見せるかどうか・だれに見せるか・どの引き出しを外すかは、いつも見せる本人が決める。
//   見せないもの：プライベート（area=life）のタスクと目的、本人が外した引き出し、メール・チャット・録音などの原本
import { pool } from './db.js';
import { companyAccess } from './auth.js';
import { AI_SOURCES, getCore } from './brain.js';

const AI_KEYS = Object.keys(AI_SOURCES);
const isTeam = async (uid) => (await companyAccess(uid).catch(() => ({ allowed: false }))).allowed;

/** 自分の脳を見せている相手と、自分に見せてくれている人 */
export async function myShares(uid) {
  const given = (await pool.query(
    `SELECT s.viewer_id AS id, u.name, u.email, s.hidden_genres, to_char(s.created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS since,
            to_char(s.last_viewed_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI') AS last_viewed
       FROM brain_shares s JOIN users u ON u.id = s.viewer_id WHERE s.owner_id = $1 ORDER BY s.created_at`, [uid])).rows;
  const received = (await pool.query(
    `SELECT s.owner_id AS id, u.name, u.email, to_char(s.created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS since
       FROM brain_shares s JOIN users u ON u.id = s.owner_id WHERE s.viewer_id = $1 ORDER BY u.name`, [uid])).rows;
  const genres = (await pool.query(
    `SELECT genre, count(*)::int AS n, count(*) FILTER (WHERE area = 'life')::int AS life FROM units
      WHERE user_id = $1 AND genre <> '' GROUP BY genre ORDER BY n DESC`, [uid])).rows;
  return { team: await isTeam(uid), given, received, genres };
}

/** 見せる相手を足す（相手は会社のメールアドレスで knowkin に登録している人だけ） */
export async function grantShare(uid, email) {
  if (!(await isTeam(uid))) return { ok: false, message: '脳を見せられるのは、会社のメールアドレスで登録した人どうしだけです。' };
  const e = String(email || '').trim().toLowerCase();
  const v = (await pool.query('SELECT id, name, email FROM users WHERE lower(email) = $1', [e])).rows[0];
  if (!v) return { ok: false, message: `${e} の knowkin のアカウントが見つかりませんでした。相手が先に登録している必要があります。` };
  if (v.id === uid) return { ok: false, message: '自分には見せられません。' };
  if (!(await isTeam(v.id))) return { ok: false, message: '相手が会社のメールアドレスで登録していないので、見せられません。' };
  // 最初は、プライベートのタスクのほうが多い引き出しを外しておく（本人があとで選び直せる）
  const hidden = (await pool.query(
    `SELECT genre FROM units WHERE user_id = $1 AND genre <> '' GROUP BY genre
      HAVING count(*) FILTER (WHERE area = 'life') > count(*) FILTER (WHERE area = 'work')`, [uid])).rows.map((r) => r.genre);
  await pool.query(
    `INSERT INTO brain_shares(owner_id, viewer_id, hidden_genres) VALUES($1, $2, $3) ON CONFLICT (owner_id, viewer_id) DO NOTHING`, [uid, v.id, hidden]);
  return { ok: true, message: `${v.name || v.email}さんに、脳の仕事の分とAIとの会話を見せるようにしました。${hidden.length ? `プライベートが多い引き出し（${hidden.join('、')}）は外してあります。` : ''}` };
}

export async function revokeShare(uid, viewerId) {
  const r = await pool.query('DELETE FROM brain_shares WHERE owner_id = $1 AND viewer_id = $2', [uid, Number(viewerId)]);
  return { ok: r.rowCount > 0, message: r.rowCount ? '見せるのをやめました。相手からはもう見えません。' : '見せている相手ではありませんでした。' };
}

export async function setHiddenGenres(uid, viewerId, genres) {
  const g = (Array.isArray(genres) ? genres : []).map((x) => String(x).slice(0, 20)).slice(0, 200);
  const r = await pool.query('UPDATE brain_shares SET hidden_genres = $3 WHERE owner_id = $1 AND viewer_id = $2', [uid, Number(viewerId), g]);
  return { ok: r.rowCount > 0, message: r.rowCount ? '見せない引き出しを変えました。' : '見せている相手ではありませんでした。' };
}

/** 見せてもらっている人の脳（仕事の分＋AIとの会話）。見せてもらっていなければ null */
export async function sharedBrain(viewerId, ownerId, { q = '', genre = '' } = {}) {
  const s = (await pool.query(
    `SELECT s.hidden_genres, u.name, u.email FROM brain_shares s JOIN users u ON u.id = s.owner_id
      WHERE s.owner_id = $1 AND s.viewer_id = $2`, [Number(ownerId), viewerId])).rows[0];
  if (!s) return null;
  // 相手と自分が今も会社の人か（退職などでメールアドレスが変わったら見せない）
  if (!(await isTeam(viewerId)) || !(await isTeam(Number(ownerId)))) return null;
  await pool.query('UPDATE brain_shares SET last_viewed_at = now() WHERE owner_id = $1 AND viewer_id = $2', [Number(ownerId), viewerId]);
  const oid = Number(ownerId), hidden = s.hidden_genres || [];
  const base = `user_id = $1 AND area <> 'life' AND NOT (genre = ANY($2::text[]))`;
  const tasks = (await pool.query(
    `SELECT id, type, content, due, genre, people, tags, to_char(created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS at
       FROM units WHERE ${base} AND type IN ('task', 'goal') AND NOT done ORDER BY due ASC NULLS LAST, created_at DESC LIMIT 200`, [oid, hidden])).rows;
  const params = [oid, hidden];
  let cond = `${base} AND type NOT IN ('task', 'goal')`;
  if (q) { params.push(`%${String(q).slice(0, 60)}%`); cond += ` AND (content ILIKE $${params.length} OR quote ILIKE $${params.length} OR array_to_string(people, ' ') ILIKE $${params.length} OR array_to_string(tags, ' ') ILIKE $${params.length} OR company ILIKE $${params.length})`; }
  if (genre) { params.push(String(genre)); cond += ` AND genre = $${params.length}`; }
  const units = (await pool.query(
    `SELECT id, type, content, quote, reason, people, tags, genre, realm, company, importance, count,
            to_char(created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS at
       FROM units WHERE ${cond} ORDER BY created_at DESC LIMIT 300`, params)).rows;
  const genres = (await pool.query(
    `SELECT genre, count(*)::int AS n FROM units WHERE ${base} AND genre <> '' AND type NOT IN ('task', 'goal') GROUP BY genre ORDER BY n DESC`, [oid, hidden])).rows;
  const ai = (await pool.query(
    `SELECT id, source, left(text, 4000) AS text, length(text) AS chars, to_char(recorded_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI') AS at
       FROM memos WHERE user_id = $1 AND source = ANY($2::text[]) AND left(text, 14) <> 'knowkin-skill:'
      ORDER BY recorded_at DESC LIMIT 150`, [oid, AI_KEYS])).rows;
  return { owner: { id: oid, name: s.name || s.email }, core: await getCore(oid), tasks, units, genres, ai, ai_names: AI_SOURCES };
}
