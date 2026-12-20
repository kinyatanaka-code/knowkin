// 目的（叶えたいこと）と現在地
import { pool } from './db.js';

const s = (v, n = 300) => String(v ?? '').trim().slice(0, n);
const area = (v) => (v === 'life' ? 'life' : 'work');
const date = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

/** 目的ごとの進み具合：済んだ道のりの数を主に、今いる道のりの分をつながったタスクの完了率で足す */
function progressOf(g, ms, tasks) {
  if (g.status === 'done') return 100;
  const total = tasks.length; const done = tasks.filter((t) => t.done).length;
  const taskFrac = total ? done / total : 0;
  if (!ms.length) return Math.round(taskFrac * 95);
  const d = ms.filter((m) => m.done).length;
  if (d === ms.length) return 100; // 道のりをすべて終えたら達成
  return Math.min(99, Math.round(((d + taskFrac) / ms.length) * 100));
}

export async function getGoals(uid, { includeClosed = false } = {}) {
  const { rows: goals } = await pool.query(
    `SELECT g.id, g.user_id, g.title, g.area, g.future, g.why, g.criteria, to_char(g.due, 'YYYY-MM-DD') AS due, g.status, g.pinned, g.hidden,
       g.note, g.note_at, g.source_memo_id, g.last_activity_at, g.created_at, g.task_request_at, g.made_by,
       to_char(g.done_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS done_at
     FROM goals g WHERE g.user_id = $1 ${includeClosed ? "AND g.status <> 'dropped'" : "AND g.status IN ('candidate','active','paused')"}
     ORDER BY (g.status = 'candidate') DESC, g.pinned DESC, g.due ASC NULLS LAST, g.created_at`, [uid]);
  if (!goals.length) return [];
  const ids = goals.map((g) => g.id);
  const [{ rows: ms }, { rows: us }] = await Promise.all([
    pool.query('SELECT * FROM milestones WHERE goal_id = ANY($1) ORDER BY position, id', [ids]),
    pool.query(`SELECT id, goal_id, type, content, done, due, created_at, done_at FROM units WHERE goal_id = ANY($1) ORDER BY created_at`, [ids]),
  ]);
  return goals.map((g) => {
    const m = ms.filter((x) => x.goal_id === g.id);
    const linked = us.filter((u) => u.goal_id === g.id);
    const tasks = linked.filter((u) => u.type === 'task' || u.type === 'goal');
    const acts = [g.last_activity_at, ...m.map((x) => x.done_at), ...linked.flatMap((u) => [u.created_at, u.done_at])].filter(Boolean).map((d) => new Date(d).getTime());
    const last = Math.max(...acts, new Date(g.created_at).getTime());
    const idle = Math.floor((Date.now() - last) / 86400000);
    const nowIdx = m.findIndex((x) => !x.done);
    return {
      ...g, milestones: m.map((x, i) => ({ id: x.id, title: x.title, done: x.done, now: i === nowIdx })),
      linked: linked.map((u) => u.id), tasks_total: tasks.length, tasks_done: tasks.filter((t) => t.done).length,
      progress: progressOf(g, m, tasks), idle_days: idle, stalled: g.status === 'active' && idle >= 14,
    };
  });
}

export async function proposeGoal(uid, a) {
  const title = s(a.title, 60);
  if (!title) throw new Error('title（目的の名前）が必要です');
  const dup = await pool.query(`SELECT id, status FROM goals WHERE user_id = $1 AND title = $2 AND status <> 'dropped'`, [uid, title]);
  if (dup.rows[0]) throw new Error(`同じ名前の目的（id ${dup.rows[0].id}）がすでにあります`);
  // AI が会話から出した目的は、承認を待たずにすぐ進行中にする（2026-12-20 田中さん「勝手に目標を作って追いかけてくれるように」）
  //   違っていたら本人が画面の「手放す」で外せる。made_by で AI が作ったとわかるようにしておく
  const { rows } = await pool.query(
    `INSERT INTO goals(user_id, title, area, future, why, criteria, due, source_memo_id, status, made_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [uid, title, area(a.area), s(a.future), s(a.why), s(a.criteria, 200), date(a.due), a.memo_id || null, a.auto === false ? 'candidate' : 'active', a.auto === false ? '' : 'ai']);
  const id = rows[0].id;
  const list = Array.isArray(a.milestones) ? a.milestones.map((x) => s(x, 80)).filter(Boolean).slice(0, 7) : [];
  for (let i = 0; i < list.length; i++) await pool.query('INSERT INTO milestones(goal_id, title, position) VALUES($1,$2,$3)', [id, list[i], i]);
  return id;
}

async function own(uid, id) {
  const { rows } = await pool.query('SELECT * FROM goals WHERE id = $1 AND user_id = $2', [id, uid]);
  if (!rows[0]) throw new Error('目的が見つかりません');
  return rows[0];
}
const touch = (id) => pool.query('UPDATE goals SET last_activity_at = now() WHERE id = $1', [id]);

export async function updateGoal(uid, id, f) {
  await own(uid, id);
  const sets = []; const p = [id];
  const add = (col, v) => { p.push(v); sets.push(`${col} = $${p.length}`); };
  if (typeof f.title === 'string' && f.title.trim()) add('title', s(f.title, 60));
  if (f.area) add('area', area(f.area));
  for (const k of ['future', 'why', 'criteria']) if (typeof f[k] === 'string') add(k, s(f[k]));
  if (f.due !== undefined) add('due', date(f.due));
  if (['candidate', 'active', 'paused', 'done', 'dropped'].includes(f.status)) {
    add('status', f.status);
    // 達成した日を残す（目的の画面で「〇月〇日に達成」と出すため）。達成を取り消したら消す
    sets.push(f.status === 'done' ? 'done_at = coalesce(done_at, now())' : 'done_at = NULL');
  }
  if (typeof f.pinned === 'boolean') add('pinned', f.pinned);
  // 隠す・戻すだけのときは「動き」に数えない（隠しただけで「22日動きなし」が消えると、本当の進み具合がわからなくなるため）
  const moved = sets.length > 0;
  if (typeof f.hidden === 'boolean') add('hidden', f.hidden);
  if (!sets.length) return;
  await pool.query(`UPDATE goals SET ${sets.join(', ')}${moved ? ', last_activity_at = now()' : ''} WHERE id = $1`, p);
}

export async function setMilestone(uid, goalId, msId, done) {
  await own(uid, goalId);
  await pool.query('UPDATE milestones SET done = $1, done_at = CASE WHEN $1 THEN now() ELSE NULL END WHERE id = $2 AND goal_id = $3', [done, msId, goalId]);
  await touch(goalId);
}
export async function addMilestone(uid, goalId, title) {
  await own(uid, goalId);
  const t = s(title, 80); if (!t) throw new Error('道のりの名前が必要です');
  const { rows } = await pool.query('SELECT coalesce(max(position), -1) + 1 AS p FROM milestones WHERE goal_id = $1', [goalId]);
  await pool.query('INSERT INTO milestones(goal_id, title, position) VALUES($1,$2,$3)', [goalId, t, rows[0].p]);
}

// 道のりをまとめて足す。before_id を指定するとその道のりの前に入れる（指定がなければ最後の道のりの前）
export async function addMilestones(uid, goalId, items = []) {
  await own(uid, goalId);
  const { rows: ms } = await pool.query('SELECT id, title FROM milestones WHERE goal_id = $1 ORDER BY position, id', [goalId]);
  const order = ms.map((m) => ({ id: m.id, title: m.title }));
  const added = [];
  for (const it of items) {
    const t = s(it.title, 80); if (!t) continue;
    if (order.some((m) => m.title === t)) continue; // 同じ名前は足さない
    const { rows } = await pool.query('INSERT INTO milestones(goal_id, title, position, done, done_at) VALUES($1,$2,0,$3,CASE WHEN $3 THEN now() END) RETURNING id',
      [goalId, t, Boolean(it.done)]);
    let at = order.length ? order.length - 1 : 0; // 既定は最後（＝達成）の前
    if (it.before_id) { const i = order.findIndex((m) => m.id === Number(it.before_id)); if (i >= 0) at = i; }
    else if (it.at_end) at = order.length;
    order.splice(at, 0, { id: rows[0].id, title: t });
    added.push(t);
  }
  for (let i = 0; i < order.length; i++) await pool.query('UPDATE milestones SET position = $1 WHERE id = $2', [i, order[i].id]);
  if (added.length) await touch(goalId);
  return added;
}

export async function linkUnits(uid, goalId, unitIds) {
  if (goalId !== null) { const g = await own(uid, goalId); if (!['active', 'paused', 'candidate'].includes(g.status)) throw new Error('その目的は終わっています'); }
  const r = await pool.query('UPDATE units SET goal_id = $1 WHERE user_id = $2 AND id = ANY($3)', [goalId, uid, unitIds]);
  if (goalId) await touch(goalId);
  return r.rowCount;
}

export async function setGoalNote(uid, goalId, note, milestoneUpdates = []) {
  await own(uid, goalId);
  await pool.query('UPDATE goals SET note = $1, note_at = now() WHERE id = $2', [s(note, 400), goalId]);
  for (const m of milestoneUpdates) {
    await pool.query('UPDATE milestones SET done = $1, done_at = CASE WHEN $1 THEN coalesce(done_at, now()) ELSE NULL END WHERE id = $2 AND goal_id = $3', [Boolean(m.done), m.id, goalId]);
  }
}

/** 週ごとの足あと（毎日1回、各目的の進み具合を残す） */
export async function snapshotGoals() {
  const { rows } = await pool.query(`SELECT DISTINCT user_id FROM goals WHERE status = 'active'`);
  for (const r of rows) {
    for (const g of (await getGoals(r.user_id)).filter((x) => x.status === 'active')) {
      await pool.query(`INSERT INTO goal_snapshots(goal_id, day, progress) VALUES($1, (now() AT TIME ZONE 'Asia/Tokyo')::date, $2)
        ON CONFLICT (goal_id, day) DO UPDATE SET progress = EXCLUDED.progress`, [g.id, g.progress]);
    }
  }
}

/** Claudeに渡す文章 */
export function goalsText(goals) {
  const act = goals.filter((g) => g.status === 'active' || g.status === 'paused');
  const cand = goals.filter((g) => g.status === 'candidate');
  const L = [];
  if (act.length) {
    L.push('## 目的と現在地');
    for (const g of act) {
      L.push(`- [目的 id ${g.id}] ${g.title}（${g.area === 'life' ? 'プライベート' : '仕事'}${g.due ? `・${g.due}まで` : ''}${g.status === 'paused' ? '・保留中' : ''}）進み具合 ${g.progress}%${g.stalled ? `・${g.idle_days}日動きなし` : ''}`);
      if (g.future) L.push(`  叶えたい未来：${g.future}`);
      if (g.criteria) L.push(`  達成の基準：${g.criteria}`);
      if (g.milestones.length) L.push(`  道のり：${g.milestones.map((m) => `${m.done ? '✓' : m.now ? '▶' : '・'}${m.title}（id ${m.id}）`).join(' → ')}`);
      if (g.note) L.push(`  現在地：${g.note}`);
    }
  }
  if (cand.length) L.push('', '## 承認待ちの目的の候補（前のしくみで出したもの）', ...cand.map((g) => `- [id ${g.id}] ${g.title}`));
  const done = goals.filter((g) => g.status === 'done');
  if (done.length) L.push('', '## 達成した目的', ...done.map((g) => `- [id ${g.id}] ${g.title}${g.done_at ? `（${g.done_at}に達成）` : ''}`));
  return L.join('\n');
}

// ---- 目的からタスクを作る ----
export async function requestTasks(uid, goalId) {
  const g = await own(uid, goalId);
  if (g.status !== 'active' && g.status !== 'paused') throw new Error('進行中の目的だけタスクを作れます');
  await pool.query('UPDATE goals SET task_request_at = now() WHERE id = $1', [goalId]);
}
export async function pendingTaskRequests(uid) {
  const { rows } = await pool.query(
    `SELECT id, title FROM goals WHERE user_id = $1 AND task_request_at IS NOT NULL AND status IN ('active','paused') ORDER BY task_request_at`, [uid]);
  return rows;
}

/** タスクづくりの材料：目的・道のり・つながった記憶・これまでの知識 */
export async function goalContext(uid, goalId) {
  const goals = await getGoals(uid);
  const g = goals.find((x) => x.id === goalId);
  if (!g) throw new Error('目的が見つかりません');
  const [{ rows: linked }, { rows: knowledge }, { rows: core }, { rows: open }] = await Promise.all([
    pool.query(`SELECT id, type, content, reason, done, due FROM units WHERE user_id = $1 AND goal_id = $2 ORDER BY created_at`, [uid, goalId]),
    pool.query(`SELECT id, type, content, quote, reason, people, count FROM units
      WHERE user_id = $1 AND relevance = 'direct' AND type IN ('lesson','decision','value','input','person','idea','question')
      ORDER BY count DESC, importance DESC, created_at DESC LIMIT 60`, [uid]),
    pool.query('SELECT data FROM cores WHERE user_id = $1', [uid]),
    pool.query(`SELECT id, content, due FROM units WHERE user_id = $1 AND type IN ('task','goal') AND NOT done ORDER BY created_at DESC LIMIT 60`, [uid]),
  ]);
  return { goal: g, linked, knowledge, core: core[0]?.data || null, open };
}

/** Claudeが作ったタスクを、目的につないで「提案」として入れる（本人が見直しで確認する） */
export async function addGoalTasks(uid, goalId, tasks) {
  const g = await own(uid, goalId);
  const { rows: ms } = await pool.query('SELECT id FROM milestones WHERE goal_id = $1', [goalId]);
  const msIds = new Set(ms.map((m) => m.id));
  const { rows: memo } = await pool.query(
    `INSERT INTO memos(user_id, text, source, classified) VALUES($1, $2, 'claude', TRUE) RETURNING id`,
    [uid, `【目的「${g.title}」からClaudeが作ったタスク】\n` + tasks.map((t) => `- ${t.content}`).join('\n')]);
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
  const { resolveTiming } = await import('./period.js');
  let n = 0;
  for (const t of tasks.slice(0, 10)) {
    const content = s(t.content, 300); if (!content) continue;
    const tm = resolveTiming({ scope: t.scope, period: t.period, due: date(t.due) });
    const reason = [t.milestone_id && msIds.has(t.milestone_id) ? `道のり：${t.milestone_title || ''}` : '', s(t.reason, 300)].filter(Boolean).join(' ／ ');
    await pool.query(
      // 見直しを待たずにすぐタスクにする（reviewed=true）。AI が目的から作ったものは「目的から」の印でわかる
      `INSERT INTO units(user_id, memo_id, type, content, reason, tags, due, importance, dates, goal_id, area, scope, period, genre, reviewed)
       VALUES($1, $2, 'task', $3, $4, ARRAY['目的から'], $5, 2, ARRAY[$6::date], $7, $8, $9, $10, $11, TRUE)`,
      [uid, memo[0].id, content, reason, date(t.due), today, goalId, g.area, tm.scope, tm.period, s(t.genre, 20)]);
    n++;
  }
  await pool.query('UPDATE goals SET task_request_at = NULL, last_activity_at = now() WHERE id = $1', [goalId]);
  return n;
}

export async function renameMilestone(uid, goalId, msId, title) {
  await own(uid, goalId);
  const t = s(title, 80); if (!t) throw new Error('道のりの名前が必要です');
  await pool.query('UPDATE milestones SET title = $1 WHERE id = $2 AND goal_id = $3', [t, msId, goalId]);
}
