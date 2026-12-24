import crypto from 'node:crypto';
import { isKnowkinAdmin, adminUsage } from './admin.js';
import express from 'express';
import multer from 'multer';
import cron from 'node-cron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { migrate, pool } from './db.js';
import { companyDetail, kinbotStatus, listCompanies, syncKinbot } from './kinbot-sync.js';
import { upstreamTools } from './upstream.js';
import { buildExportFiles, buildExportText, exportConfig, exportToGitHub } from './github-export.js';
import { buildExportTables } from './sheet-export.js';
import { buildMeetingDocs, buildProposalLibrary, buildReport, buildSfOpenDeals } from './report-export.js';
import { skillMain, skillRules } from './skill-export.js';
import { saveSkill, skillForScreen, skillsForScreen } from './skills.js';
import { grantShare, myShares, revokeShare, setHiddenGenres, sharedBrain } from './brain-share.js';
import { ORGANIZE_MARK, organizeApply, organizeBatch } from './organize.js';
import { CHAT_TOOLS, applyCalls, applyJob, jobPrompt, nextJob, nowDoc, takeJobRequest } from './gemini-jobs.js';
import { BUILD_TAG } from './build.js';
import { getWorksByIds, listWorks, saveWork, workText } from './works.js';
import { designDoc, pageImage, saveSlidesPdf, slidesNeeded, syncDeckDesigns } from './deck-design.js';
import { apiKeyEnv, provider, model, aiEnabled } from './ai.js';
import {
  addMemo, addPhoto, addTask, addVoice, requestCore, classifyMemoById, getPhoto, mergeCategory, updateCategory, deleteUnit, getState, growCore, growCoresIfChanged, updateUnit, coreText, getCore, getOpenTasks, getMemo, AI_SOURCES,
} from './brain.js';
import {
  changePassword, clearFailures, companyAccess, createSession, createUser, destroySession, firstUser, getLinkToken, login, noteFailure, userName,
  rotateLinkToken, signupState, tooManyAttempts, userFromLinkToken, userFromSession,
  SESSION_MAX_AGE,
} from './auth.js';
import { buildMcpServer } from './mcp.js';
import { getGrowth, rateQuiz, requestQuiz } from './growth.js';
import { addMilestone, renameMilestone, requestTasks, setMilestone, snapshotGoals, updateGoal } from './goals.js';
import { authUrl, googleEnabled, googleStatus, handleCallback, listSpaces, setSpaceExcluded, syncAll, syncUser, unlink } from './google.js';
import { baseUrl, clientNameFromAccessToken, mcpUnauthorized, oauthRouter, revokeAllTokens, userIdFromAccessToken } from './oauth.js';
import { SKILL_CLIENTS, installScript, newInstallCode, revokeSkillKeys, skillKeyStatus, skillZip, userFromSkillKey } from './claude-skill.js';
import { handleEvents, issueCode, lineStatus, unlinkLine, verifySignature } from './line.js';

const { MCP_SECRET, PORT = 3000 } = process.env;
for (const k of ['DATABASE_URL', apiKeyEnv].filter(Boolean)) {
  if (!process.env[k]) { console.error(`環境変数 ${k} が設定されていません`); process.exit(1); }
}

const app = express();
app.set('trust proxy', 1);
// LINEのWebhook（署名の確認に生の本文が要るので、JSONの読み取りより前に置く）
app.post('/line/webhook', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (!verifySignature(raw, req.get('x-line-signature'))) return res.status(401).end();
  res.status(200).end();
  let body = {};
  try { body = JSON.parse(raw.toString('utf8')); } catch { return; }
  handleEvents(body.events).catch((e) => console.error('LINE', e));
});
// Google スライドの PDF を受け取る入口だけは大きいので、ふつうの読み取り（5MB まで）を通さない
const json5 = express.json({ limit: '5mb' });
app.use((req, res, next) => (req.path === '/api/design/slides' ? next() : json5(req, res, next)));
const dir = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(dir, '..', 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, build: BUILD_TAG }));
app.use(oauthRouter());

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  res.status(500).json({ error: e.message || 'サーバーでエラーが起きました' });
});

// ---- セッション（クッキー） ----
const COOKIE = 'kk_session';
function readCookie(req, name) {
  const m = (req.get('cookie') || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}
function setSessionCookie(req, res, token, maxAge) {
  const secure = req.secure ? '; Secure' : '';
  res.set('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}
async function currentUser(req) {
  const h = req.get('authorization') || '';
  if (h.startsWith('Bearer ')) return userFromLinkToken(h.slice(7));
  return userFromSession(readCookie(req, COOKIE));
}

// ---- アカウント ----
const authApi = express.Router();
authApi.get('/status', wrap(async (req, res) => {
  const user = await currentUser(req);
  // ログイン中なら、クッキーの期限も開くたびに延ばす
  const tok = readCookie(req, COOKIE);
  if (user && tok && !(req.get('authorization') || '').startsWith('Bearer ')) setSessionCookie(req, res, tok, SESSION_MAX_AGE);
  res.json({ user, signup: await signupState() });
}));
authApi.post('/signup', wrap(async (req, res) => {
  try {
    const user = await createUser(req.body || {});
    const s = await createSession(user.id);
    setSessionCookie(req, res, s.token, s.maxAge);
    res.json({ user });
  } catch (e) { res.status(400).json({ error: e.message }); }
}));
authApi.post('/login', wrap(async (req, res) => {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'ログインの失敗が続いたため、15分ほど待ってからお試しください' });
  const user = await login(req.body?.email, req.body?.password);
  if (!user) { noteFailure(req.ip); return res.status(401).json({ error: 'メールアドレスかパスワードが違います' }); }
  clearFailures(req.ip);
  const s = await createSession(user.id);
  setSessionCookie(req, res, s.token, s.maxAge);
  res.json({ user });
}));
authApi.post('/logout', wrap(async (req, res) => {
  await destroySession(readCookie(req, COOKIE));
  setSessionCookie(req, res, '', 0);
  res.json({ ok: true });
}));
app.use('/api/auth', authApi);

// ---- ログインが必要なAPI ----
const api = express.Router();
api.use((req, res, next) => {
  currentUser(req).then((user) => {
    if (!user) return res.status(401).json({ error: 'ログインしてください' });
    req.user = user; req.uid = user.id;
    next();
  }).catch(next);
});
api.get('/state', wrap(async (req, res) => res.json({ ...(await getState(req.uid)), aiEnabled, user: req.user })));
// 長い文字起こしを、文の切れ目で maxLen 字ほどずつに分ける
function splitLongText(text, maxLen) {
  if (text.length <= maxLen) return [text];
  const out = []; let rest = text;
  while (rest.length > maxLen) {
    const win = rest.slice(0, maxLen);
    let cut = Math.max(win.lastIndexOf('。'), win.lastIndexOf('\n'), win.lastIndexOf('？'), win.lastIndexOf('！'));
    if (cut < maxLen * 0.6) cut = maxLen - 1;
    out.push(rest.slice(0, cut + 1).trim()); rest = rest.slice(cut + 1);
  }
  if (rest.trim()) out.push(rest.trim());
  return out;
}
api.post('/memos', express.text({ type: 'text/*', limit: '5mb' }), wrap(async (req, res) => {
  // ショートカットからは JSON {text, source:'voicememo'} か、本文そのもの（text/plain）で送れる
  const body = typeof req.body === 'string' ? { text: req.body, source: 'voicememo' } : (req.body || {});
  const text = String(body.text || '').trim();
  if (!text) return res.status(400).json({ error: '内容が空です' });
  // Gemini に整理させたやりとり（頼みごと・答えの JSON）は、AI履歴に残さない（同じ記録が二重に入るため）
  if (text.includes(ORGANIZE_MARK)) return res.json({ ok: true, skipped: 'organize' });
  if (body.source === 'voicememo') {
    // iPhoneのボイスメモの文字起こし。ref があればそれで、なければ本文から、同じ録音を二度入れない
    const base = body.ref ? 'voicememo:' + String(body.ref).slice(0, 120)
      : 'voicememo:' + crypto.createHash('sha1').update(text).digest('hex').slice(0, 20);
    const head = String(body.title || '').trim().slice(0, 80);
    // ショートカットで同じ文字起こしをもう送っていたら、入れない
    if (body.ref) {
      const h = 'voicememo:' + crypto.createHash('sha1').update(text).digest('hex').slice(0, 20);
      const { rows } = await pool.query('SELECT 1 FROM memos WHERE user_id = $1 AND ref = $2 LIMIT 1', [req.uid, h]);
      if (rows.length) return res.json({ ok: true, parts: 0, added: 0, duplicate: true, message: 'このボイスメモはもうショートカットで送られています' });
    }
    // 長い録音（1日分など）は、およそ1時間分（1万2千字）ずつに分けて別のメモにする
    const parts = splitLongText(text, 12000);
    let added = 0, dup = 0;
    for (let i = 0; i < parts.length; i++) {
      const label = head || 'ボイスメモ';
      const t = parts.length > 1 ? `【${label}（${i + 1}/${parts.length}）】\n${parts[i]}` : (head ? `【${label}】\n${parts[i]}` : parts[i]);
      const r = await addMemo(req.uid, t, 'voice', null, parts.length > 1 ? `${base}#${i + 1}` : base);
      if (r?.duplicate) dup++; else added++;
    }
    return res.json({ ok: true, parts: parts.length, added, duplicate: dup > 0 && added === 0,
      message: added ? `knowkinに送りました（${parts.length}つに分けて${added}件）` : 'このボイスメモはもう送られています' });
  }
  // AIとの会話を貼り付けて残す（コネクタが使えない会社のGeminiなど）
  if (AI_SOURCES[body.source]) {
    const head = String(body.title || '').trim().slice(0, 80);
    // ref があれば同じものを二度入れない（Apps Script がドライブのフォルダから自動で送るとき、ドキュメントのIDを ref にする）
    const ref = body.ref ? `ai:${String(body.ref).slice(0, 150)}` : null;
    const r = await addMemo(req.uid, head ? `【${AI_SOURCES[body.source]}との会話：${head}】\n${text}` : text, body.source, null, ref);
    if (head && r.memo_id) await pool.query('UPDATE memos SET title = $1 WHERE id = $2 AND user_id = $3', [head, r.memo_id, req.uid]);
    // Gemini のチャットで本人に頼まれた書きかえ（タスク・目的・手入れの依頼）が答えに入っていれば、決めた道具だけ動かす。
    //   同じやりとりは ref で二度入らないので、二度動くこともない（2026-11-22 田中さん「タスク・目的も Gemini で」）
    if (!r.duplicate && body.source === 'gemini' && text.includes('knowkin_calls')) {
      try { r.calls = await applyCalls(req.uid, text, CHAT_TOOLS); console.log(`[gemini] チャットの書きかえ：${r.calls.map((c) => `${c.tool}${c.ok ? '' : '（失敗）'}`).join('・')}`); }
      catch (e) { r.calls_error = e.message; }
    }
    return res.json(r);
  }
  const source = body.source === 'voice' ? 'voice' : 'text';
  res.json(await addMemo(req.uid, text, source));
}));
api.get('/memos/:id', wrap(async (req, res) => {
  const m = await getMemo(req.uid, Number(req.params.id));
  if (!m) return res.status(404).json({ error: '見つかりません' });
  res.json(m);
}));
api.post('/memos/:id/classify', wrap(async (req, res) => res.json(await classifyMemoById(req.uid, Number(req.params.id)))));
api.patch('/units/:id', wrap(async (req, res) => {
  const u = await updateUnit(req.uid, Number(req.params.id), req.body || {});
  if (!u) return res.status(404).json({ error: '見つかりません' });
  res.json(u);
}));
api.delete('/units/:id', wrap(async (req, res) => { await deleteUnit(req.uid, Number(req.params.id)); res.json({ ok: true }); }));
api.post('/core/grow', wrap(async (req, res) => {
  const core = await growCore(req.uid);
  if (!core) return res.status(400).json({ error: '教訓・判断・価値観などが3つ以上たまってから育ててください' });
  res.json(core);
}));
api.get('/handoff', wrap(async (req, res) => res.type('text/plain').send(coreText(await getCore(req.uid), await getOpenTasks(req.uid)))));
api.get('/account', wrap(async (req, res) => {
  const base = baseUrl(req);
  const key = await getLinkToken(req.uid);
  res.json({ user: req.user, isAdmin: await isKnowkinAdmin(req.user).catch(() => false), mcpUrl: `${base}/mcp`, keyUrl: `${base}/mcp/${key}`, voiceUrl: `${base}/api/voice`, key,
    google: { enabled: googleEnabled, ...(await googleStatus(req.uid)) } });
}));
// ---- 管理者：みんなの蓄積（数と動きだけ。中身は返さない）（2026-12-14 田中さん「ちゃんと蓄積されているのかを見たい。中身は見ないで数と動きだけ」） ----
//   管理者は KNOWKIN_ADMINS（メールをカンマ区切り）。無ければ、いちばん最初に作られたアカウント（このknowkinを立てた人）
// 管理者かどうか・全アカウントの数と動き（中身は見ない）は src/admin.js（コネクタの道具からも使うため、2026-12-16 に分けた）
api.get('/admin/usage', wrap(async (req, res) => {
  if (!(await isKnowkinAdmin(req.user))) return res.status(403).json({ error: '管理者だけが見られます' });
  res.json({ ok: true, users: await adminUsage() });
}));
// ---- GitHubへの書き出し（コネクタが使えないAIに読ませる用） ----
// まとめたテキスト（Apps ScriptからGoogleドキュメントに書き出してGeminiのスキルに読ませる）。連携キーの Bearer で読める
// 企業情報（kinbot・kincall・kinXsから取り込んだ記録と、企業についての記憶）
api.get('/companies', wrap(async (req, res) => res.json(await listCompanies(req.uid, String(req.query.q || '').trim().slice(0, 60)))));
api.get('/companies/:key', wrap(async (req, res) => res.json(await companyDetail(req.uid, String(req.params.key).slice(0, 100)))));
// 連携先情報：kinbot・kincall・kinXs につながっているか・使える道具
api.get('/upstreams', wrap(async (req, res) => {
  const owner = await firstUser();
  const list = await upstreamTools(req.query.refresh === '1');
  res.json({ owner: Boolean(owner && owner.id === req.uid), list: list.map((u) => ({ key: u.key, label: u.label, about: u.about, ok: u.ok, error: u.error || '', tools: u.tools.map((t) => t.name) })) });
}));
// つながっているAI（コネクタでログイン中のもの）と、最後に使われた時刻
api.get('/ai-clients', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.client_name AS client, max(t.expires_at) AS until FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
     WHERE t.user_id = $1 AND t.expires_at > now() GROUP BY c.client_name`, [req.uid]);
  const used = (await pool.query(`SELECT client, max(at) AS last FROM mcp_log WHERE user_id = $1 GROUP BY client`, [req.uid])).rows;
  res.json({ clients: rows.map((r) => ({ client: r.client, key: aiKeyFromClient(r.client) })), used: used.map((u) => ({ client: u.client, key: aiKeyFromClient(u.client) || (u.client === 'キー付きURL' ? 'key' : ''), last: u.last })) });
}));
// 連携するのアイコンの差し替え（本人が用意した画像）
api.get('/tool-icons', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT tool, data FROM tool_icons WHERE user_id = $1', [req.uid]);
  res.json(Object.fromEntries(rows.map((r) => [r.tool, r.data])));
}));
api.put('/tool-icons/:tool', wrap(async (req, res) => {
  const tool = String(req.params.tool).slice(0, 30); const data = String((req.body && req.body.data) || '');
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 300000) return res.status(400).json({ error: '画像が大きすぎるか、形式が違います（PNG・JPEG・WebP）' });
  await pool.query('INSERT INTO tool_icons(user_id, tool, data) VALUES($1,$2,$3) ON CONFLICT (user_id, tool) DO UPDATE SET data = EXCLUDED.data', [req.uid, tool, data]);
  res.json({ ok: true });
}));
api.delete('/tool-icons/:tool', wrap(async (req, res) => {
  await pool.query('DELETE FROM tool_icons WHERE user_id = $1 AND tool = $2', [req.uid, String(req.params.tool).slice(0, 30)]);
  res.json({ ok: true });
}));
api.get('/mcp-log', wrap(async (req, res) => res.json((await pool.query(
  `SELECT client, method, tool, status, ms, bytes, to_char(at AT TIME ZONE 'Asia/Tokyo', 'MM/DD HH24:MI:SS') AS at FROM mcp_log WHERE user_id = $1 ORDER BY id DESC LIMIT 30`, [req.uid])).rows)));
api.get('/kinbot/status', wrap(async (req, res) => res.json(await kinbotStatus(req.uid))));
api.post('/kinbot/sync', wrap(async (req, res) => res.json(await syncKinbot(req.uid, { maxPages: 4 }))));
api.get('/export/text', wrap(async (req, res) => res.type('text/plain; charset=utf-8').send(await buildExportText(req.uid))));
// Gemini のスキルの中身（gemini-skill/ から。Apps Script がドキュメントに書き、スキルが読む）
api.get('/export/skill', wrap(async (req, res) => {
  res.type('text/plain; charset=utf-8').send(req.query.part === 'rules' ? await skillRules() : await skillMain());
}));
// Gemini に手入れ（整理・仕分け・置き場所・引き出し・目的のタスク・再現度テスト・核）をさせる。拡張機能が1時間ごと（と、頼まれたとき）に回す
api.get('/gemini-jobs/next', wrap(async (req, res) => {
  const skip = String(req.query.skip || '').split(',').filter(Boolean);
  for (let i = 0; i < 8; i++) {
    const job = await nextJob(req.uid, skip);
    if (!job) return res.json({ job: null });
    const prompt = await jobPrompt(req.uid, job).catch((e) => { console.error('[gemini-jobs]', job, e.message); return null; });
    if (prompt) return res.json({ job, prompt });
    skip.push(job);
  }
  res.json({ job: null });
}));
api.post('/gemini-jobs/apply', wrap(async (req, res) => {
  try {
    const b = req.body || {};
    const results = await applyJob(req.uid, String(b.job || ''), b.answer);
    console.log(`[gemini-jobs] ${b.job}：${results.filter((r) => r.ok).length}/${results.length} 件の道具を動かしました`);
    res.json({ ok: true, results });
  } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.get('/export/now', wrap(async (req, res) => res.type('text/plain; charset=utf-8').send(await nowDoc(req.uid))));
api.get('/gemini-jobs/requested', wrap(async (req, res) => res.json({ requested: await takeJobRequest(req.uid) })));
// Gemini に整理させる（拡張機能「knowkin for Gemini」が1時間ごとに、頼みごとをもらって Gemini に貼り、答えの JSON を返す）
api.get('/organize/batch', wrap(async (req, res) => res.json(await organizeBatch(req.uid))));
api.post('/organize/apply', wrap(async (req, res) => {
  try {
    const b = req.body || {};
    const r = await organizeApply(req.uid, b.answer, Array.isArray(b.batch) ? b.batch : []);
    console.log(`[organize] Gemini の整理：${r.saved}件のメモ・${r.added}件の記憶（飛ばした ${r.skipped}・形が違う ${r.bad}）`);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }
}));
// Salesforce の進行中の商談（チームの、まだ閉じていない商談）
api.get('/export/sf-open', wrap(async (req, res) => {
  try { res.type('text/plain; charset=utf-8').send(await buildSfOpenDeals(req.uid)); } catch (e) { res.status(400).json({ error: e.message }); }
}));
// 提案資料ライブラリ（送った提案資料からベースを数えて作る）
api.get('/export/proposals', wrap(async (req, res) => {
  try { res.type('text/plain; charset=utf-8').send(await buildProposalLibrary(req.uid)); } catch (e) { res.status(400).json({ error: e.message }); }
}));
// 提案資料の見た目（色・字体・文字の大きさ・置き方・箱などの部品。2026-11-22）
//   images=1 のときは、絵を入れる場所に [[絵:ref#page]] の印を入れる（Apps Script がそこに絵を差し込む）
api.get('/export/design', wrap(async (req, res) => {
  try { res.type('text/plain; charset=utf-8').send((await designDoc(req.uid, { withImages: req.query.images === '1' })).text); } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.get('/design/image', wrap(async (req, res) => {
  const img = await pageImage(req.uid, String(req.query.ref || ''), Number(req.query.page) || 1);
  if (!img) return res.status(404).json({ error: 'その資料のページの絵はまだありません' });
  res.type('image/jpeg').set('Cache-Control', 'private, max-age=3600').send(Buffer.from(img));
}));
// Google スライドは knowkin から開けないので、Apps Script が PDF にして送ってくる
api.get('/design/slides-needed', wrap(async (req, res) => {
  try { res.json({ slides: await slidesNeeded(req.uid) }); } catch (e) { res.status(400).json({ error: e.message }); }
}));
//   数えるのに時間がかかる（Apps Script は待てる時間が短い）ので、受け取ったらすぐ返事をして、あとで数える
api.post('/design/slides', express.json({ limit: '60mb' }), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.file_id) return res.status(400).json({ error: 'file_id がありません' });
  saveSlidesPdf(req.uid, b).then((r) => console.log('slides design', r.ref, r.pages || r.error)).catch((e) => console.error('slides design failed', e.message));
  res.json({ ok: true, queued: true });
}));
// すぐ数えたいとき（ふだんは1時間ごと）
api.post('/design/sync', wrap(async (req, res) => {
  try { res.json(await syncDeckDesigns(req.uid, { max: Math.min(5, Number(req.body?.max) || 3) })); } catch (e) { res.status(400).json({ error: e.message }); }
}));
// 作ったもの（Claude・Gemini が作った資料など）を Gemini に渡す。ids なし＝一覧（名前と更新の印だけ）、ids あり＝本文つき
api.get('/export/works', wrap(async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);
  if (ids.length) return res.json({ works: (await getWorksByIds(req.uid, ids)).map((w) => ({ id: w.id, ref: w.ref, title: w.title, updated: `${w.updated}#${w.version}`, text: workText(w) })) });
  res.json({ works: (await listWorks(req.uid, { limit: 150 })).map((w) => ({ id: w.id, ref: w.ref, title: w.title, kind: w.kind, company: w.company, updated: `${w.updated}#${w.version}`, created: w.created })) });
}));
// 作ったものを直接残す（画面・ほかの道具から。AI からは save_work）
api.post('/works', wrap(async (req, res) => {
  try { res.json(await saveWork(req.uid, { ...(req.body || {}), ai: (req.body && req.body.ai) || null })); } catch (e) { res.status(400).json({ error: e.message }); }
}));
// 議事録を1件ずつ（Apps Script が1件1ドキュメントにして、Gemini が会社名で探して読めるようにする）
api.get('/export/meetings', wrap(async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 40);
    const days = Math.min(180, Number(req.query.days) || 60);
    // ids なし＝一覧（名前と更新の印だけ）、ids あり＝その商談だけ本文つき。全部の本文を一度に返すと重すぎるため
    res.json({ meetings: await buildMeetingDocs(req.uid, days, '', ids.length ? { ids } : { listOnly: true }) });
  } catch (e) { res.status(400).json({ error: e.message }); }
}));
// 先に数えておいた分析レポート（Gemini が件数・率を数え間違えないように）
api.get('/export/report', wrap(async (req, res) => {
  try { res.type('text/plain; charset=utf-8').send(await buildReport(req.uid)); } catch (e) { res.status(400).json({ error: e.message }); }
}));
// 連携先の中身を表で（Apps Script がスプレッドシートに書き、会社のGeminiのスキルに付ける）
api.get('/export/tables', wrap(async (req, res) => {
  try { res.json(await buildExportTables(req.uid, req.query.part === 'history' ? 'history' : 'recent')); } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.get('/export/preview', wrap(async (req, res) => { res.json({ config: { repo: exportConfig().repo, ready: exportConfig().ready }, files: await buildExportFiles(req.uid) }); }));
api.post('/export/github', wrap(async (req, res) => {
  try { const written = await exportToGitHub(req.uid); res.json({ ok: true, written }); }
  catch (e) { res.status(400).json({ error: e.message }); }
}));
api.post('/account/rotate', wrap(async (req, res) => { await rotateLinkToken(req.uid); res.json({ ok: true }); }));
api.post('/account/disconnect', wrap(async (req, res) => { await revokeAllTokens(req.uid); await revokeSkillKeys(req.uid); res.json({ ok: true }); }));
// ---- Claude のスキル（コネクタが使えないアカウント用）。合言葉を作れるのは画面からだけ（連携キーから別の合言葉を増やせないように） ----
const screenOnly = (req, res, next) => ((req.get('authorization') || '').startsWith('Bearer ') ? res.status(403).json({ error: 'knowkin の画面から行ってください' }) : next());
api.get('/claude-skill', wrap(async (req, res) => res.json(await skillKeyStatus(req.uid))));
api.post('/claude-skill/zip', screenOnly, wrap(async (req, res) => {
  const zip = await skillZip(req.user, baseUrl(req));
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="knowkin-skill.zip"', 'Cache-Control': 'no-store' }).send(zip);
}));
api.post('/claude-skill/code', screenOnly, wrap(async (req, res) => {
  const u = `${baseUrl(req)}/skill/install/${await newInstallCode(req.uid)}`;
  res.set('Cache-Control', 'no-store').json({ mac: `curl -fsSL "${u}" | sh`, win: `irm "${u}?os=win" | iex` });
}));
api.delete('/claude-skill/:client', screenOnly, wrap(async (req, res) => {
  if (!SKILL_CLIENTS.includes(req.params.client)) return res.status(400).json({ error: '入れ方の名前が違います' });
  await revokeSkillKeys(req.uid, req.params.client); res.json({ ok: true });
}));
api.post('/account/password', wrap(async (req, res) => {
  try { await changePassword(req.uid, req.body?.current, req.body?.next); } catch (e) { return res.status(400).json({ error: e.message }); }
  setSessionCookie(req, res, '', 0);
  res.json({ ok: true });
}));

// 録音・ボイスメモ（Web画面から、またはショートカットから Bearer <連携キー> で送る）
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
api.post('/voice', (req, res, next) => upload.single('file')(req, res, (err) => {
  if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'ファイルが大きすぎます（100MBまで）' : 'ファイルを受け取れませんでした' });
  next();
}), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '音声ファイル（file）がありません' });
  const args = [req.uid, req.file.buffer, req.file.originalname || 'memo.m4a', req.file.mimetype];
  if (!(req.get('accept') || '').includes('application/x-ndjson')) return res.json(await addVoice(...args));
  // Web画面向け：進み具合を1行ずつ送る
  res.status(200).set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const send = (o) => res.write(JSON.stringify(o) + '\n');
  const beat = setInterval(() => send({ stage: 'beat' }), 8000);
  send({ stage: 'received' });
  try {
    const result = await addVoice(...args, (stage, info = {}) => send({ stage, ...info }));
    send({ stage: 'done', result });
  } catch (e) {
    console.error(e);
    send({ stage: 'error', error: e.message || '処理に失敗しました' });
  } finally {
    clearInterval(beat);
    res.end();
  }
}));
// 写真（ホワイトボード・手書きメモなど）
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
api.post('/photos', (req, res, next) => photoUpload.single('file')(req, res, (err) => {
  if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? '写真が大きすぎます（25MBまで）' : '写真を受け取れませんでした' });
  next();
}), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '写真（file）がありません' });
  res.json(await addPhoto(req.uid, req.file.buffer, req.file.mimetype, req.body?.caption));
}));
api.get('/photos/:id', wrap(async (req, res) => {
  const p = await getPhoto(req.uid, Number(req.params.id));
  if (!p) return res.status(404).end();
  res.set({ 'Content-Type': p.mime, 'Cache-Control': 'private, max-age=86400' }).send(Buffer.from(p.data));
}));
api.get('/growth', wrap(async (req, res) => res.json(await getGrowth(req.uid))));
// 脳を見せる（本人が選んだ相手にだけ、仕事の分とAIとの会話を見せる）（2026-12-20 田中さん「鶴川さんの脳も見れるようにしたい」）
api.get('/brain-shares', wrap(async (req, res) => res.json(await myShares(req.uid))));
api.post('/brain-shares', wrap(async (req, res) => { const r = await grantShare(req.uid, (req.body || {}).email); res.status(r.ok ? 200 : 400).json(r.ok ? r : { error: r.message }); }));
api.delete('/brain-shares/:viewer', wrap(async (req, res) => res.json(await revokeShare(req.uid, req.params.viewer))));
api.post('/brain-shares/:viewer/hidden', wrap(async (req, res) => res.json(await setHiddenGenres(req.uid, req.params.viewer, (req.body || {}).genres))));
api.get('/shared-brain/:owner', wrap(async (req, res) => {
  const d = await sharedBrain(req.uid, req.params.owner, { q: req.query.q || '', genre: req.query.genre || '' });
  if (!d) return res.status(404).json({ error: 'この人の脳は見られません。見せる設定がはずされた可能性があります。' });
  res.json(d);
}));
// スキル（本人がAIに教えた手順・決まり）を画面でも見る・直す（2026-12-20 田中さん「knowkinの画面でも見れるように」）
//   会社のみんなのスキルは、会社のメールアドレスの人だけに見せる（コネクタと同じ決まり）
const skillTeam = async (uid) => (await companyAccess(uid).catch(() => ({ allowed: false }))).allowed;
api.get('/skills', wrap(async (req, res) => res.json(await skillsForScreen(req.uid, { team: await skillTeam(req.uid) }))));
api.get('/skills/:key', wrap(async (req, res) => {
  const s = await skillForScreen(req.uid, req.params.key, { team: await skillTeam(req.uid) });
  if (!s) return res.status(404).json({ error: 'スキルが見つかりませんでした。消されたか、見る権限がない可能性があります。' });
  res.json(s);
}));
api.post('/skills', wrap(async (req, res) => {
  const b = req.body || {};
  const r = await saveSkill(req.uid, { id: b.id ? Number(b.id) : undefined, name: b.name, when_to_use: b.when_to_use, body: b.body,
    shared: b.shared === undefined ? undefined : Boolean(b.shared), archive: Boolean(b.archive), team: await skillTeam(req.uid) });
  res.status(r.ok ? 200 : 400).json(r.ok ? r : { error: r.message });
}));
api.post('/quiz/request', wrap(async (req, res) => { await requestQuiz(req.uid); res.json({ ok: true }); }));
api.post('/core/request', wrap(async (req, res) => { await requestCore(req.uid); res.json({ ok: true }); }));
api.post('/quiz/:id/rate', wrap(async (req, res) => {
  try { await rateQuiz(req.uid, Number(req.params.id), String(req.body?.rating || ''), req.body?.correction); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
}));
api.post('/tasks', wrap(async (req, res) => {
  try { res.json(await addTask(req.uid, req.body || {})); } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.patch('/goals/:id', wrap(async (req, res) => {
  try { await updateGoal(req.uid, Number(req.params.id), req.body || {}); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.post('/goals/:id/request-tasks', wrap(async (req, res) => {
  try { await requestTasks(req.uid, Number(req.params.id)); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.post('/goals/:id/milestones', wrap(async (req, res) => {
  try { await addMilestone(req.uid, Number(req.params.id), req.body?.title); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.patch('/goals/:id/milestones/:mid', wrap(async (req, res) => {
  try {
    if (typeof req.body?.title === 'string') await renameMilestone(req.uid, Number(req.params.id), Number(req.params.mid), req.body.title);
    if (typeof req.body?.done === 'boolean') await setMilestone(req.uid, Number(req.params.id), Number(req.params.mid), req.body.done);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
}));
api.patch('/categories/:id', wrap(async (req, res) => {
  const c = await updateCategory(req.uid, Number(req.params.id), req.body || {});
  if (!c) return res.status(404).json({ error: '見つかりません' });
  res.json(c);
}));
api.post('/categories/:id/merge', wrap(async (req, res) => {
  try { res.json(await mergeCategory(req.uid, Number(req.params.id), String(req.body?.into || ''))); }
  catch (e) { res.status(400).json({ error: e.message }); }
}));
// ---- Google（Gmail・Googleチャット）連携 ----
const googleRedirect = (req) => process.env.GOOGLE_REDIRECT_URI || `${baseUrl(req)}/api/google/callback`;
app.get('/api/google/callback', wrap(async (req, res) => {
  if (req.query.error) return res.redirect('/?google=denied');
  try {
    const { uid } = await handleCallback(String(req.query.code || ''), String(req.query.state || ''));
    syncUser(uid).catch((e) => console.error('first google sync', e.message));
    res.redirect('/?google=connected');
  } catch (e) { res.redirect('/?google=error&msg=' + encodeURIComponent(e.message)); }
}));
api.get('/google/connect', wrap(async (req, res) => {
  if (!googleEnabled) return res.status(400).send('Google連携が設定されていません（GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET が必要です）');
  res.redirect(authUrl(req.uid, googleRedirect(req)));
}));
api.post('/google/sync', wrap(async (req, res) => res.json(await syncUser(req.uid))));
api.post('/google/disconnect', wrap(async (req, res) => { await unlink(req.uid); res.json({ ok: true }); }));
api.get('/line/status', wrap(async (req, res) => res.json(await lineStatus(req.uid))));
api.post('/line/code', wrap(async (req, res) => res.json({ code: await issueCode(req.uid) })));
api.post('/line/unlink', wrap(async (req, res) => { await unlinkLine(req.uid); res.json({ ok: true }); }));
api.get('/google/spaces', wrap(async (req, res) => res.json(await listSpaces(req.uid))));
api.patch('/google/spaces', wrap(async (req, res) => { await setSpaceExcluded(req.uid, req.body?.name, req.body?.excluded); res.json({ ok: true }); }));
app.use('/api', api);
// Claude Code に入れるスクリプト。番号は1回きりで、使うと消える
app.get('/skill/install/:code', wrap(async (req, res) => {
  const win = req.query.os === 'win';
  res.set('Cache-Control', 'no-store').type('text/plain; charset=utf-8');
  const s = await installScript(req.params.code, baseUrl(req), win);
  if (s) return res.send(s);
  const msg = 'このコマンドは使えません（使用済みか、作り直したため）。knowkin の「連携する」→ Claude で新しいコマンドを作ってください';
  res.send(win ? `Write-Host '${msg}'\r\n` : `echo '${msg}'\nexit 1\n`);
}));

// ---- MCP（Claude.aiのコネクタ用）: URLの連携キーでアカウントを特定 ----
async function mcpUser(key) {
  if (MCP_SECRET && key === MCP_SECRET) return firstUser(); // アカウント機能を入れる前に登録したコネクタURL
  return userFromLinkToken(key);
}
// コネクタを登録したAIの名前から、AI履歴の取り込み元を決める
function aiKeyFromClient(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return '';
  if (n.includes('claude') || n.includes('anthropic')) return 'claude';
  if (n.includes('chatgpt') || n.includes('openai')) return 'chatgpt';
  if (n.includes('gemini') || n.includes('google')) return 'gemini';
  if (n.includes('copilot') || n.includes('microsoft')) return 'copilot';
  if (n.includes('musu')) return 'musu';
  return 'ai';
}
// AIからの呼び出しを記録する（どのAIが・何を呼んで・何秒かかって・どれだけ返したか）
function logMcp(uid, client, req, res) {
  const t0 = Date.now(); let bytes = 0;
  const w = res.write.bind(res), e = res.end.bind(res);
  res.write = (c, ...a) => { if (c) bytes += Buffer.byteLength(c); return w(c, ...a); };
  res.end = (c, ...a) => { if (c && typeof c !== 'function') bytes += Buffer.byteLength(c); return e(c, ...a); };
  const msgs = Array.isArray(req.body) ? req.body : [req.body || {}];
  const method = msgs.map((m) => m && m.method).filter(Boolean).join(',').slice(0, 100);
  const tool = msgs.map((m) => m && m.params && m.params.name).filter(Boolean).join(',').slice(0, 100);
  res.on('finish', () => {
    pool.query('INSERT INTO mcp_log(user_id, client, method, tool, status, ms, bytes) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [uid, String(client || '').slice(0, 80), method, tool, res.statusCode, Date.now() - t0, bytes]).catch(() => {});
    if (Math.random() < 0.05) pool.query(`DELETE FROM mcp_log WHERE at < now() - interval '3 days'`).catch(() => {});
  });
}
async function serveMcp(uid, req, res, ai = '', client = '') {
  logMcp(uid, client || ai || 'キー付きURL', req, res);
  // 連携先の道具（kinbot・kincall・kinXs）と商談の記録は、持ち主と会社のメールアドレスの人だけに出す。社外の人に会社のデータを読ませないため
  //（2026-12-09 田中さん「鶴川さんにはknowkinを登録してもらう。ネオキャリアの人間のため」。前は持ち主だけ）
  const acc = await companyAccess(uid);
  const upstream = acc.allowed ? await upstreamTools().catch(() => []) : [];
  const server = buildMcpServer(uid, { ai, upstream, bizUid: acc.allowed ? acc.ownerId : uid, who: await userName(uid), team: acc.allowed });
  // 結果は1回のJSONで返す（ストリームで返すと、AIによっては受け取れずに待ち続けるため）
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
// キーでつなぐAI（OAuth を使わない）は名前が分からないので、URL の ?ai=musu などで決める。AI履歴に、そのAIの名前で残すため（2026-12-13 田中さん）
const aiFromQuery = (req) => { const k = String(req.query.ai || '').toLowerCase(); return AI_SOURCES[k] && k !== 'ai' ? k : ''; };
// OAuthでログインしてつなぐURL（Claude.aiのカスタムコネクタにはこちらを登録）
app.post('/mcp', async (req, res) => {
  try {
    const h = req.get('authorization') || '';
    const uid = h.startsWith('Bearer ') ? await userIdFromAccessToken(h.slice(7)) : null;
    if (!uid) {
      const sk = h.startsWith('Bearer ') ? await userFromSkillKey(h.slice(7).trim()) : null;
      if (sk) return await serveMcp(sk.id, req, res, 'claude', sk.client === 'claude-code-skill' ? 'Claude Code（スキル）' : 'Claude（スキル）');
      //   OAuth を使えない AI（musu など）は、連携キーを Bearer で付けてつなぐ（2026-12-13 田中さん。キー入りURL /mcp/<キー> と同じ扱い）
      const user = h.startsWith('Bearer ') ? await mcpUser(h.slice(7).trim()) : null;
      if (!user) return mcpUnauthorized(req, res);
      const ai = aiFromQuery(req);
      return await serveMcp(user.id, req, res, ai, ai || 'APIキー（ヘッダ）');
    }
    const client = await clientNameFromAccessToken(h.slice(7));
    await serveMcp(uid, req, res, aiKeyFromClient(client), client);
  } catch (e) {
    console.error('MCP error', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
app.get('/mcp', (req, res) => {
  const h = req.get('authorization') || '';
  if (!h.startsWith('Bearer ')) return mcpUnauthorized(req, res);
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
});
app.delete('/mcp', (_req, res) => res.status(405).end());

// 連携キー入りのURL（OAuthを使わない接続用）
app.post('/mcp/:key', async (req, res) => {
  try {
    const user = await mcpUser(req.params.key);
    if (!user) return res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unknown connector URL' }, id: null });
    const ai = aiFromQuery(req);
    await serveMcp(user.id, req, res, ai, ai);
  } catch (e) {
    console.error('MCP error', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
const notAllowed = (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
app.get('/mcp/:key', notAllowed);
app.delete('/mcp/:key', notAllowed);

// ---- Gmail・Googleチャットの取り込み：毎時30分（3時間ごとの整理ルーティンの前に貯めておく） ----
cron.schedule('30 * * * *', () => { syncAll().catch((e) => console.error('google sync failed', e)); }, { timezone: 'Asia/Tokyo' });

// ---- GitHubへの書き出し：毎時40分（設定されているときだけ。持ち主＝最初のアカウント） ----
cron.schedule('40 * * * *', async () => {
  if (!exportConfig().ready) return;
  try {
    const u = await firstUser(); if (!u) return;
    const w = await exportToGitHub(u.id);
    if (w.length) console.log(`GitHubに書き出し：${w.join(', ')}`);
  } catch (e) { console.error('github export failed', e.message); }
}, { timezone: 'Asia/Tokyo' });

// ---- 目的の足あと：毎日23:50に進み具合を記録 ----
// kinbot・kincall・kinXs の取り込み：毎時15分（過去分は1回あたり種類ごとに最大5,000件ずつ進む）
cron.schedule('15 * * * *', async () => {
  try { const u = await firstUser(); if (u) console.log('kinbot sync', JSON.stringify(await syncKinbot(u.id))); }
  catch (e) { console.error('kinbot sync failed', e); }
}, { timezone: 'Asia/Tokyo' });
// 提案資料の見た目を数える：毎時25分に3件ずつ（AI は使わない。サーバーの中で絵にして数えるだけ）
cron.schedule('25 * * * *', async () => {
  try { const u = await firstUser(); if (u) { const r = await syncDeckDesigns(u.id); if (r.done?.length) console.log('deck design', JSON.stringify(r)); } }
  catch (e) { console.error('deck design failed', e.message); }
}, { timezone: 'Asia/Tokyo' });
cron.schedule('50 23 * * *', () => { snapshotGoals().catch((e) => console.error('goal snapshot failed', e)); }, { timezone: 'Asia/Tokyo' });

// ---- 夜間バッチ：毎日3時（日本時間）に核を育て直す（サーバー側のAIを使う場合のみ） ----
cron.schedule('0 3 * * *', () => {
  growCoresIfChanged().then((n) => n && console.log(`${n}人の核を更新しました`)).catch((e) => console.error('夜間バッチ失敗', e));
}, { timezone: 'Asia/Tokyo' });

await migrate();
app.listen(PORT, () => console.log(`knowkin listening on :${PORT}（AI: ${provider} / ${model} / build ${BUILD_TAG}）`));
