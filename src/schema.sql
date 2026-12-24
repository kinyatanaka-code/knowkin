CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  link_token    TEXT NOT NULL UNIQUE,                 -- コネクタURL・ショートカット用の連携キー
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS memos (
  id          SERIAL PRIMARY KEY,
  source      TEXT NOT NULL DEFAULT 'text',          -- text / voice / claude
  text        TEXT NOT NULL,                          -- 原本（必ず残す）
  classified  BOOLEAN NOT NULL DEFAULT FALSE,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE memos ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT '';
ALTER TABLE memos ADD COLUMN IF NOT EXISTS summary TEXT[] NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS units (
  id          SERIAL PRIMARY KEY,
  memo_id     INTEGER REFERENCES memos(id) ON DELETE SET NULL,
  type        TEXT NOT NULL,                          -- event/input/lesson/idea/decision/value/question/task/goal/person
  content     TEXT NOT NULL,
  quote       TEXT NOT NULL DEFAULT '',               -- 言われた言葉そのまま
  reason      TEXT NOT NULL DEFAULT '',               -- 判断の理由
  people      TEXT[] NOT NULL DEFAULT '{}',
  tags        TEXT[] NOT NULL DEFAULT '{}',
  due         DATE,
  importance  INTEGER NOT NULL DEFAULT 2,             -- 1〜3
  count       INTEGER NOT NULL DEFAULT 1,             -- 同じ内容が繰り返された回数
  dates       DATE[] NOT NULL DEFAULT '{}',
  done        BOOLEAN NOT NULL DEFAULT FALSE,
  done_at     TIMESTAMPTZ,
  reviewed    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS units_type_idx ON units(type);
CREATE INDEX IF NOT EXISTS units_created_idx ON units(created_at DESC);

CREATE TABLE IF NOT EXISTS core (
  id          INTEGER PRIMARY KEY DEFAULT 1,
  data        JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (id = 1)
);

-- アカウントごとにデータを分ける
ALTER TABLE memos ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE units ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS memos_user_idx ON memos(user_id);
CREATE INDEX IF NOT EXISTS units_user_idx ON units(user_id);

CREATE TABLE IF NOT EXISTS cores (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data        JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Claude.aiのコネクタ用 OAuth
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT[] NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,                          -- access / refresh
  client_id   TEXT NOT NULL,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL
);

-- 取り込み元の識別子（kinbot・kincallからの二重取り込みを防ぐ）
ALTER TABLE memos ADD COLUMN IF NOT EXISTS ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS memos_user_ref_idx ON memos(user_id, ref) WHERE ref IS NOT NULL;

-- 写真のメモ
CREATE TABLE IF NOT EXISTS memo_images (
  memo_id     INTEGER PRIMARY KEY REFERENCES memos(id) ON DELETE CASCADE,
  mime        TEXT NOT NULL,
  data        BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 既存の種類に当てはまらない記憶のために、Claudeが自動で作るカテゴリ
CREATE TABLE IF NOT EXISTS categories (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key          TEXT NOT NULL,                         -- 英小文字の識別子（units.type に入る）
  label        TEXT NOT NULL,                         -- 表示名
  description  TEXT NOT NULL DEFAULT '',              -- どんな記憶を入れるか
  layer        TEXT NOT NULL,                         -- 既存の層（event/know/think/act/rel）か 'new'
  layer_label  TEXT NOT NULL DEFAULT '',              -- layer が new のときの新しい層の名前
  reviewed     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, key)
);

-- Google（Gmail・Googleチャット）との連携
CREATE TABLE IF NOT EXISTS google_links (
  user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email          TEXT NOT NULL DEFAULT '',
  refresh_token  TEXT NOT NULL,                        -- 暗号化して保存
  gmail_after    TIMESTAMPTZ,
  chat_after     TIMESTAMPTZ,
  last_sync_at   TIMESTAMPTZ,
  last_result    TEXT NOT NULL DEFAULT '',
  last_error     TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 層の中の「引き出し」（テーマ）
ALTER TABLE units ADD COLUMN IF NOT EXISTS genre TEXT NOT NULL DEFAULT '';

-- 目的（叶えたいこと）と、そこまでの道のり
CREATE TABLE IF NOT EXISTS goals (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  area            TEXT NOT NULL DEFAULT 'work',        -- work / life
  future          TEXT NOT NULL DEFAULT '',            -- 叶えたい未来の姿
  why             TEXT NOT NULL DEFAULT '',            -- なぜそうしたいか
  criteria        TEXT NOT NULL DEFAULT '',            -- 達成の基準
  due             DATE,
  status          TEXT NOT NULL DEFAULT 'candidate',   -- candidate / active / paused / done / dropped
  pinned          BOOLEAN NOT NULL DEFAULT FALSE,
  note            TEXT NOT NULL DEFAULT '',            -- Claudeの見立て（現在地の一言）
  note_at         TIMESTAMPTZ,
  source_memo_id  INTEGER,
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS milestones (
  id        SERIAL PRIMARY KEY,
  goal_id   INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  title     TEXT NOT NULL,
  position  INTEGER NOT NULL DEFAULT 0,
  done      BOOLEAN NOT NULL DEFAULT FALSE,
  done_at   TIMESTAMPTZ
);
ALTER TABLE units ADD COLUMN IF NOT EXISTS goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS goal_snapshots (
  goal_id   INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  day       DATE NOT NULL,
  progress  INTEGER NOT NULL,
  PRIMARY KEY (goal_id, day)
);

-- タスクの分け方：仕事・プライベート と 年・月・週・日
ALTER TABLE units ADD COLUMN IF NOT EXISTS area TEXT NOT NULL DEFAULT '';     -- work / life
ALTER TABLE units ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT '';    -- year / month / week / day
ALTER TABLE units ADD COLUMN IF NOT EXISTS period TEXT NOT NULL DEFAULT '';   -- 2026 / 2026-09 / 2026-W40 / 2026-09-28

-- 目的からタスクを作ってほしいという依頼
ALTER TABLE goals ADD COLUMN IF NOT EXISTS task_request_at TIMESTAMPTZ;

-- 目的を画面から隠す（2026-11-22 田中さん「目的を非表示にできるようにしたい」）。終わった・今は見たくない目的を消さずにしまっておける
ALTER TABLE goals ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false;

-- 脳の再現度テスト：Claudeが「あなたならこう答える」と予想し、本人が採点する
CREATE TABLE IF NOT EXISTS brain_quiz (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question     TEXT NOT NULL,
  prediction   TEXT NOT NULL,
  basis        TEXT NOT NULL DEFAULT '',
  rating       TEXT,                                   -- great / ok / miss
  correction   TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  answered_at  TIMESTAMPTZ
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS quiz_request_at TIMESTAMPTZ;

-- 自分との関わり：direct（自分が当事者）/ peripheral（周辺の情報・自分との関わりが薄い）
ALTER TABLE units ADD COLUMN IF NOT EXISTS relevance TEXT NOT NULL DEFAULT 'direct';
ALTER TABLE units ADD COLUMN IF NOT EXISTS relevance_checked BOOLEAN NOT NULL DEFAULT FALSE;

-- 核を育ててほしいという依頼
ALTER TABLE users ADD COLUMN IF NOT EXISTS core_request_at TIMESTAMPTZ;

-- Googleチャットのスペースごとの取り込み設定
CREATE TABLE IF NOT EXISTS google_spaces (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,                    -- spaces/XXXX
  title        TEXT NOT NULL DEFAULT '',
  excluded     BOOLEAN NOT NULL DEFAULT FALSE,
  msg_count    INTEGER NOT NULL DEFAULT 0,
  last_seen_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, name)
);

-- LINE連携
ALTER TABLE users ADD COLUMN IF NOT EXISTS line_user_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS line_code TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS line_code_expires TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS users_line_user_id ON users(line_user_id) WHERE line_user_id IS NOT NULL;

-- 置き場所：self（自分の脳）/ company（企業情報・部署内）/ nc（ネオキャリアナレッジ・全社）
ALTER TABLE units ADD COLUMN IF NOT EXISTS realm TEXT NOT NULL DEFAULT 'self';
ALTER TABLE units ADD COLUMN IF NOT EXISTS company TEXT NOT NULL DEFAULT '';      -- realm が company のときの会社名
ALTER TABLE units ADD COLUMN IF NOT EXISTS realm_checked BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE units SET realm_checked = TRUE WHERE NOT realm_checked AND type IN ('task','goal');
CREATE INDEX IF NOT EXISTS units_realm_idx ON units(user_id, realm);
CREATE INDEX IF NOT EXISTS memos_source_idx ON memos(user_id, source);

-- 業務ツール（kinbot・kincall・kinXs）から取り込んだ記録。企業情報に会社ごとに並べる（記憶ユニットとは分けて持つ。量が多いので画面の記憶一覧を埋めないため）
CREATE TABLE IF NOT EXISTS biz_records (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ref         TEXT NOT NULL,                  -- 取り込み元の識別子（同じものは上書き）
  source      TEXT NOT NULL DEFAULT 'kinbot', -- kinbot / kincall / kinxs
  kind        TEXT NOT NULL DEFAULT '',       -- 商談・架電・DOC契約 など
  company     TEXT NOT NULL DEFAULT '',
  company_key TEXT NOT NULL DEFAULT '',       -- 「株式会社」などを外した、まとめる用の名前
  title       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',
  people      TEXT[] NOT NULL DEFAULT '{}',
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, ref)
);
CREATE INDEX IF NOT EXISTS biz_records_co_idx ON biz_records(user_id, company_key, at DESC);
CREATE INDEX IF NOT EXISTS biz_records_at_idx ON biz_records(user_id, at DESC);
CREATE TABLE IF NOT EXISTS biz_sync (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  cursor      TEXT NOT NULL DEFAULT '',
  total       INTEGER NOT NULL DEFAULT 0,
  done        BOOLEAN NOT NULL DEFAULT FALSE,  -- 過去分を取り終えたか
  last_at     TIMESTAMPTZ,
  last_error  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, kind)
);

-- AIからの呼び出しの記録（つながらない・止まるときに、どこで止まっているかを見るため。直近だけ残す）
CREATE TABLE IF NOT EXISTS mcp_log (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client     TEXT NOT NULL DEFAULT '',
  method     TEXT NOT NULL DEFAULT '',
  tool       TEXT NOT NULL DEFAULT '',
  status     INTEGER NOT NULL DEFAULT 0,
  ms         INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_log_user_idx ON mcp_log(user_id, at DESC);

-- 連携するのアイコンを、本人が用意した画像に差し替える（128pxに縮めた画像を data URL で持つ）
CREATE TABLE IF NOT EXISTS tool_icons (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool    TEXT NOT NULL,
  data    TEXT NOT NULL,
  PRIMARY KEY (user_id, tool)
);

-- 商談の文字起こし全文（kinbot から）。1件が数万字あるので、要約（biz_records）とは別の箱にする（2026-11-22）
CREATE TABLE IF NOT EXISTS biz_transcripts (
  user_id     INTEGER NOT NULL,
  ref         TEXT NOT NULL,
  bot_id      TEXT NOT NULL DEFAULT '',
  company     TEXT NOT NULL DEFAULT '',
  company_key TEXT NOT NULL DEFAULT '',
  title       TEXT NOT NULL DEFAULT '',
  people      TEXT[] NOT NULL DEFAULT '{}',
  text        TEXT NOT NULL DEFAULT '',
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, ref)
);
CREATE INDEX IF NOT EXISTS biz_transcripts_co_idx ON biz_transcripts(user_id, company_key, at DESC);
CREATE INDEX IF NOT EXISTS biz_transcripts_bot_idx ON biz_transcripts(user_id, bot_id);

-- スキル（仕事中に本人がAIに教えた手順・決まり）。どのAIからも読めるようにknowkinにためる（2026-12-20 田中さん）
--   shared=true は会社のメールアドレスの人みんなのAIが読む。会社の人ならだれでも書き換えられるので、書き換える前の中身を skill_versions に残す
CREATE TABLE IF NOT EXISTS skills (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  when_to_use TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL,
  shared      BOOLEAN NOT NULL DEFAULT false,
  archived    BOOLEAN NOT NULL DEFAULT false,
  updated_by  INTEGER,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS skills_user_idx ON skills(user_id) WHERE NOT archived;
CREATE INDEX IF NOT EXISTS skills_shared_idx ON skills(shared) WHERE NOT archived;
CREATE TABLE IF NOT EXISTS skill_versions (
  id          SERIAL PRIMARY KEY,
  skill_id    INTEGER NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  when_to_use TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL,
  shared      BOOLEAN NOT NULL DEFAULT false,
  edited_by   INTEGER,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 脳を見せる相手（2026-12-20 田中さん「鶴川さんの脳も見れるようにしたい」）
--   見せる本人（owner）が自分で相手を選んだときだけ、相手（viewer）が読める。見せるのは仕事の分とAIとの会話だけ
--   （プライベートのタスク・目的と、本人が外した引き出しは見せない）。最後に見た日を残して、本人にも見えるようにする
CREATE TABLE IF NOT EXISTS brain_shares (
  owner_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewer_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hidden_genres  TEXT[] NOT NULL DEFAULT '{}',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_viewed_at TIMESTAMPTZ,
  PRIMARY KEY (owner_id, viewer_id)
);

-- 目的はAIが会話から自分で作って進める（2026-12-20 田中さん「会話しているだけで勝手に目標を作って、タスクも追いかけてくれるように」）
--   made_by='ai' はAIが作った目的（承認は待たずにすぐ進行中にする。違っていたら本人が手放す）。done_at は達成した日
ALTER TABLE goals ADD COLUMN IF NOT EXISTS made_by TEXT NOT NULL DEFAULT '';
ALTER TABLE goals ADD COLUMN IF NOT EXISTS done_at TIMESTAMPTZ;
UPDATE goals SET done_at = last_activity_at WHERE status = 'done' AND done_at IS NULL;

-- Claude のスキルでつなぐ合言葉（2026-12-24 田中さん「皆葉さんに knowkin を使えるようにしたい。コネクタできないアカウント」）
--   合言葉はハッシュだけを置く。1人につき、claude.ai 用と Claude Code 用で1つずつ。code は Claude Code に入れる1回きりのコマンドの番号
CREATE TABLE IF NOT EXISTS skill_keys (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client       TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, client)
);
CREATE TABLE IF NOT EXISTS skill_install_codes (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
