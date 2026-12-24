// Claude のスキルで knowkin につなぐ（2026-12-24 田中さん「皆葉さんに knowkin を使えるようにしたい。コネクタできないアカウント」）
//   会社の Claude ではカスタムコネクタが止められている人がいるので、kinbot のスキルと同じ形で、
//   その人専用の合言葉を入れたスキルから、コネクタと同じ道具（/mcp）を呼ぶ。
//   合言葉は本人の記憶だけに効き、DB にはハッシュだけを置く。入れ方は2つで、合言葉も別（片方を作り直しても、もう片方は止まらない）
//     claude-skill      … claude.ai に zip を上げる（組織のコード実行の通信許可に knowkin のドメインが要る）
//     claude-code-skill … Claude Code に1回きりのコマンドで入れる（本人のパソコンから通信するので許可は要らない）
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'claude-skill');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const SKILL_CLIENTS = ['claude-skill', 'claude-code-skill'];

/** 合言葉を作る。同じ入れ方の前の合言葉は使えなくなる */
async function issueKey(uid, client) {
  const key = `kks_${crypto.randomBytes(32).toString('base64url')}`;
  await pool.query(
    `INSERT INTO skill_keys(user_id, client, key_hash) VALUES($1, $2, $3)
     ON CONFLICT (user_id, client) DO UPDATE SET key_hash = EXCLUDED.key_hash, created_at = now(), last_used_at = NULL`, [uid, client, sha256(key)]);
  return key;
}
/** 合言葉から人を探す（/mcp だけで使う。画面用の API には使えないようにして、できることを道具だけにしぼる） */
export async function userFromSkillKey(key) {
  if (!String(key || '').startsWith('kks_')) return null;
  const { rows } = await pool.query(
    'UPDATE skill_keys SET last_used_at = now() WHERE key_hash = $1 RETURNING user_id, client', [sha256(key)]);
  return rows[0] ? { id: rows[0].user_id, client: rows[0].client } : null;
}
export async function skillKeyStatus(uid) {
  const { rows } = await pool.query('SELECT client, created_at, last_used_at FROM skill_keys WHERE user_id = $1', [uid]);
  return Object.fromEntries(rows.map((r) => [r.client, { created_at: r.created_at, last_used_at: r.last_used_at }]));
}
/** client を省くと、両方の合言葉と、まだ使っていないコマンドを止める */
export async function revokeSkillKeys(uid, client = null) {
  await pool.query('DELETE FROM skill_keys WHERE user_id = $1 AND ($2::text IS NULL OR client = $2)', [uid, client]);
  if (!client || client === 'claude-code-skill') await pool.query('DELETE FROM skill_install_codes WHERE user_id = $1', [uid]);
}

// ---- 中身 ----
async function skillFiles({ base, token, who }) {
  const note = 'この合言葉はあなた専用です。人に渡さないでください。止めるときは knowkin の「連携する」→ Claude から';
  return [
    ['SKILL.md', await readFile(path.join(DIR, 'SKILL.md'), 'utf8')],
    ['config.json', JSON.stringify({ base, token, who, note }, null, 2) + '\n'],
    ['scripts/knowkin.py', await readFile(path.join(DIR, 'knowkin.py'), 'utf8')],
  ];
}
// zlib.crc32 は古い Node 20 に無く、本番が起動しなくなるおそれがあるので自分で数える
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
// ライブラリを増やさないため、圧縮しない形の zip を自分で組み立てる（中身は十数KB）
function makeZip(files) {
  const locals = [], centrals = []; let off = 0;
  const n = new Date();
  const time = (n.getHours() << 11) | (n.getMinutes() << 5) | (n.getSeconds() >> 1);
  const date = ((n.getFullYear() - 1980) << 9) | ((n.getMonth() + 1) << 5) | n.getDate();
  for (const [fname, body] of files) {
    const name = Buffer.from(fname, 'utf8'), data = Buffer.from(body, 'utf8'), crc = crc32(data);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0x0800, 6); l.writeUInt16LE(time, 10); l.writeUInt16LE(date, 12);
    l.writeUInt32LE(crc, 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    locals.push(l, name, data); centrals.push(c, name); off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
export async function skillZip(user, base) {
  const token = await issueKey(user.id, 'claude-skill');
  return makeZip((await skillFiles({ base, token, who: user.name })).map(([n, b]) => [`knowkin/${n}`, b]));
}

// ---- Claude Code に入れるコマンド（1回きり・1人1つ。合言葉はコマンドに出さず、実行したときに初めて作る） ----
export async function newInstallCode(uid) {
  const code = crypto.randomBytes(16).toString('hex');
  await pool.query(
    `INSERT INTO skill_install_codes(user_id, code_hash) VALUES($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, created_at = now()`, [uid, sha256(code)]);
  return code;
}
export async function installScript(code, base, win) {
  const { rows } = await pool.query(
    'DELETE FROM skill_install_codes c USING users u WHERE c.code_hash = $1 AND u.id = c.user_id RETURNING u.id, u.name', [sha256(String(code))]);
  if (!rows[0]) return null;
  const files = await skillFiles({ base, token: await issueKey(rows[0].id, 'claude-code-skill'), who: rows[0].name });
  const b64 = (t) => Buffer.from(t, 'utf8').toString('base64');   // 改行や記号の取りちがえを防ぐ
  if (win) {
    return [
      "$ErrorActionPreference = 'Stop'",
      "$D = Join-Path $HOME '.claude\\skills\\knowkin'",
      "New-Item -ItemType Directory -Force -Path (Join-Path $D 'scripts') | Out-Null",
      ...files.map(([n, t]) => `[IO.File]::WriteAllBytes((Join-Path $D '${n.replace('/', '\\')}'), [Convert]::FromBase64String('${b64(t)}'))`),
      'Write-Host "knowkin のスキルを入れました：$D"',
      "Write-Host 'Claude Code を開き直して「knowkin を見て、今日やることを教えて」のように話しかけてください'",
    ].join('\r\n') + '\r\n';
  }
  return ['#!/bin/sh', 'set -e', 'umask 077', 'D="$HOME/.claude/skills/knowkin"', 'mkdir -p "$D/scripts"',
    // base64 の戻し方は OS で違うので、このスキルにどのみち要る python3 で戻す
    'command -v python3 >/dev/null || { echo "Python 3 が見つかりません。入れてから、knowkin で新しいコマンドを作り直してください"; exit 1; }',
    ...files.map(([n, t]) => `python3 -c 'import base64,sys;open(sys.argv[1],"wb").write(base64.b64decode(sys.argv[2]))' "$D/${n}" '${b64(t)}'`),
    'echo "knowkin のスキルを入れました：$D"',
    'echo "Claude Code を開き直して「knowkin を見て、今日やることを教えて」のように話しかけてください"'].join('\n') + '\n';
}
