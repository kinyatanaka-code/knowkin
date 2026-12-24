#!/usr/bin/env python3
# knowkin の道具を、コネクタを使わずに呼ぶための小さなプログラム（Claude のスキル用・2026-12-24）
#   python3 knowkin.py start                      … 決まりとブリーフィング（会話の最初に1回）
#   python3 knowkin.py memo < 発言                … 本人の発言を残す（引数で渡してもよい）
#   python3 knowkin.py tools [言葉]               … 道具の一覧
#   python3 knowkin.py help <道具>                … 1つの道具のくわしい説明
#   python3 knowkin.py call <道具> '<JSON>' か -  … 道具を呼ぶ（- は標準入力から）
import json, os, sys, urllib.request, urllib.error

# Windows の Python は文字コードが違うことがあり、日本語が化けるので UTF-8 にそろえる
for s in (sys.stdin, sys.stdout, sys.stderr):
    try:
        s.reconfigure(encoding="utf-8")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))


def load_cfg():
    for p in (os.path.join(HERE, "..", "config.json"), os.path.join(HERE, "config.json")):
        if os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                return json.load(f)
    sys.exit("config.json が見つかりません。knowkin の「連携する」→ Claude からスキルを入れ直してください。")


def rpc(method, params=None):
    cfg = load_cfg()
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode("utf-8")
    req = urllib.request.Request(cfg["base"].rstrip("/") + "/mcp", data=body, method="POST", headers={
        "content-type": "application/json", "accept": "application/json, text/event-stream",
        "authorization": "Bearer " + cfg["token"], "user-agent": "knowkin-skill/1.0",
    })
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            data = json.loads(r.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        if e.code == 401:
            sys.exit("認証に失敗しました。合言葉が無効になっています。knowkin の「連携する」→ Claude から、スキルを入れ直してください。")
        txt = e.read().decode("utf-8", "replace")[:300]
        if e.code == 403:
            sys.exit(f"knowkin に接続できません（403）。組織の管理者に、Claude のコード実行の通信許可へ {cfg['base']} のドメインを足してもらうか、Claude Code で使ってください。{txt}")
        sys.exit(f"knowkin からエラーが返りました（{e.code}）：{txt}")
    except (urllib.error.URLError, OSError) as e:
        sys.exit(f"knowkin に接続できません（{getattr(e, 'reason', e)}）。組織の管理者に、Claude のコード実行の通信許可へ {cfg['base']} のドメインを足してもらうか、Claude Code で使ってください。")
    if isinstance(data, dict) and data.get("error"):
        sys.exit("エラー：" + str(data["error"].get("message", data["error"])))
    return (data or {}).get("result", {})


def call(name, args):
    res = rpc("tools/call", {"name": name, "arguments": args})
    for c in res.get("content", []):
        print(c.get("text", "") if c.get("type") == "text" else json.dumps(c, ensure_ascii=False)[:2000])
    if res.get("isError"):
        sys.exit(1)


def tools():
    return rpc("tools/list").get("tools", [])


def arg_names(t):
    sc = t.get("inputSchema") or {}
    req = set(sc.get("required") or [])
    return ", ".join(k + ("*" if k in req else "") for k in (sc.get("properties") or {}))


def main():
    a = sys.argv[1:]
    cmd = a[0] if a else ""
    if cmd == "start":
        res = rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "Claude（スキル）", "version": "1.0"}})
        print("# 答え方の決まり（道具の名前は knowkin.py call <道具> で呼ぶ）\n")
        print(res.get("instructions", ""))
        print("\n# いまの状況（ブリーフィング）\n")
        call("get_briefing", {})
    elif cmd == "memo":
        text = (" ".join(a[1:]) if len(a) > 1 else sys.stdin.read()).strip()
        if not text:
            sys.exit("残す言葉がありません")
        call("add_memo", {"text": text})
    elif cmd == "tools":
        w = a[1] if len(a) > 1 else ""
        for t in tools():
            line = f"■ {t.get('name')}（{arg_names(t)}）\n  {str(t.get('description', '')).strip()[:140]}"
            if not w or w in line or w in str(t.get("description", "")):
                print(line)
    elif cmd == "help" and len(a) > 1:
        t = next((x for x in tools() if x.get("name") == a[1]), None)
        if not t:
            sys.exit(f"{a[1]} という道具はありません。tools で一覧を見てください。")
        print(t.get("description", ""))
        print("\n入れる値：")
        print(json.dumps(t.get("inputSchema") or {}, ensure_ascii=False, indent=1))
    elif cmd == "call" and len(a) > 1:
        raw = sys.stdin.read() if len(a) > 2 and a[2] == "-" else (a[2] if len(a) > 2 else "")
        try:
            args = json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError as e:
            sys.exit(f"入れる値が JSON になっていません：{e}")
        call(a[1], args)
    else:
        print("使い方：start / memo / tools [言葉] / help <道具> / call <道具> '<JSON>'")


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:  # 出力を head などで途中まで読んだとき
        os.dup2(os.open(os.devnull, os.O_WRONLY), 1)
