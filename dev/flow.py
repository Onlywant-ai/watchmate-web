"""웹 서버를 거쳐 부모 -> 가족 -> 반영 흐름을 돌려 본다.

사용: python dev/flow.py <yes|no|checks> [남길 말] [입력 글]
  yes / no : 첫 번째 부탁에 그 답을 넣고 반영한 뒤 다시 계산된 시간표를 찍는다
  checks   : 에이전트를 한 번만 부르고 서버 규칙(다시 누르기, 남의 열쇠, 답 바뀜, 이미 반영)을 확인한다
주소는 환경 변수 WM_BASE로 바꾼다(기본 http://127.0.0.1:8787).
"""
import json, os, secrets, sys, urllib.request, urllib.error

B = os.environ.get("WM_BASE", "http://127.0.0.1:8787")
TEXT = (
    "화요일 하원은 15:30이고 나는 16:30에 도착해.\n가족 답장은 아래와 같아.\n"
    "[할머니] [오후 8:12] 화요일 3시 반에 데리러 가서 4시 10분까지는 볼 수 있어\n"
    "[이모] [오후 8:31] 4시 10분부터는 아마 갈 수 있을 듯?\n할머니는 내가 전화로 확인했어. 확정이야."
)


def call(method, path, body=None, owner=None):
    # 파이썬 기본 요청기 이름(Python-urllib)은 Cloudflare 가 막는다(error code: 1010). 점검 도구 이름을 밝혀 보낸다.
    h = {"content-type": "application/json", "user-agent": "watchmate-check/1.0"}
    if owner:
        h["authorization"] = "Bearer " + owner
    r = urllib.request.Request(B + path, data=json.dumps(body).encode() if body is not None else None, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=240) as x:
            return x.status, json.loads(x.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")


def create(text):
    pid, owner = secrets.token_urlsafe(12), secrets.token_urlsafe(16)
    s, d = call("POST", "/api/plans", {"id": pid, "text": text}, owner)
    return pid, owner, s, d


def first_link(pid, owner, version):
    """링크로 보낼 수 있는 첫 부탁의 번호를 서버에 물어 찾는다(번호가 틀리면 400)."""
    for i in range(6):
        s, d = call("POST", f"/api/plans/{pid}/requests", {"ask": i, "to": "고모", "v": version}, owner)
        if s == 201:
            return i, d["rid"]
    return None, None


def seen_at(pid, owner, rid):
    s, d = call("GET", f"/api/plans/{pid}", owner=owner)
    r = next(x for x in d["plan"]["requests"] if x["rid"] == rid)
    return r["response"]["at"], r


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "yes"
    note = sys.argv[2] if len(sys.argv) > 2 else ""
    text = sys.argv[3] if len(sys.argv) > 3 else TEXT
    pid, owner, s, d = create(text)
    print("create:", s)
    if s != 201:
        print(d)
        sys.exit(1)
    print(d["plan"]["answer"])
    print("-" * 30)
    version = d["plan"]["answeredAt"]
    index, rid = first_link(pid, owner, version)
    print("link: ask", index, "rid ok" if rid else "없음")
    if not rid:
        sys.exit(1)
    token = f"{pid}.{rid}"

    if mode in ("yes", "no"):
        print("family:", call("POST", f"/api/r/{token}", {"answer": mode, "note": note}))
        at, r = seen_at(pid, owner, rid)
        print("부모 화면:", r["to"], r["day"], r["start"], r["end"], r["response"]["answer"], r["response"]["note"])
        s, d = call("POST", f"/api/plans/{pid}/apply", {"rid": rid, "seenAt": at}, owner)
        print("apply:", s)
        print(d["plan"]["answer"] if s == 200 else d)
    else:
        ok = True

        def check(name, cond, extra=""):
            nonlocal ok
            ok = ok and bool(cond)
            print(("통과  " if cond else "실패  ") + name, extra)

        s, d2 = call("POST", "/api/plans", {"id": pid, "text": text}, owner)
        check("같은 번호로 다시 누르면 새로 계산하지 않고 같은 답", s == 200 and d2["plan"]["answer"] == d["plan"]["answer"], s)
        s, _ = call("POST", "/api/plans", {"id": pid, "text": text}, secrets.token_urlsafe(16))
        check("남의 열쇠로 같은 번호를 쓰면 거절", s == 409, s)
        s, _ = call("POST", "/api/plans", {"id": secrets.token_urlsafe(12), "text": text})
        check("열쇠 없이는 일정을 만들 수 없음", s == 400, s)
        s, _ = call("GET", f"/api/plans/{pid}", owner=secrets.token_urlsafe(16))
        check("남의 열쇠로는 시간표를 못 읽음", s == 404, s)
        s, _ = call("GET", f"/api/plans/{pid}")
        check("열쇠 없이는 시간표를 못 읽음", s == 404, s)
        s, again = call("POST", f"/api/plans/{pid}/requests", {"ask": index, "to": "고모", "v": version}, owner)
        check("같은 부탁의 링크는 하나만", s == 201 and again["rid"] == rid, s)
        s, _ = call("POST", f"/api/plans/{pid}/requests", {"ask": 25, "to": "고모", "v": version}, owner)
        check("없는 부탁 번호는 거절", s == 400, s)
        s, _ = call("POST", f"/api/plans/{pid}/requests", {"ask": index, "to": "고모", "v": version - 1}, owner)
        check("옛 시간표를 보고 누른 링크 만들기는 거절", s == 409, s)
        s, _ = call("POST", f"/api/plans/{pid}/apply", {"rid": rid, "seenAt": 1}, owner)
        check("답이 없으면 반영 못 함", s == 409, s)
        s, f = call("GET", f"/api/r/{token}")
        fields = {"day", "start", "end", "to", "message", "answer", "hasNote", "applied"}
        check("가족 화면은 부탁 하나만 받음", s == 200 and set(f["request"]) == fields, sorted(f.get("request", {})))
        s, _ = call("POST", f"/api/r/{token}", {"answer": "maybe"})
        check("정해진 답만 받음", s == 400, s)
        call("POST", f"/api/r/{token}", {"answer": "yes", "note": "4시 20분까지만 가능해요"})
        at, _ = seen_at(pid, owner, rid)
        s, f = call("GET", f"/api/r/{token}")
        check("가족 화면에 남긴 말은 다시 내려가지 않음", f["request"]["hasNote"] is True and "4시 20분" not in json.dumps(f, ensure_ascii=False))
        call("POST", f"/api/r/{token}", {"answer": "yes", "note": ""})
        at2, r2 = seen_at(pid, owner, rid)
        check("답을 다시 보내면 판 번호가 커지고 남긴 말은 지워짐", at2 > at and r2["response"]["note"] == "", (at, at2))
        s, e = call("POST", f"/api/plans/{pid}/apply", {"rid": rid, "seenAt": at}, owner)
        check("부모가 본 뒤 답이 바뀌면 반영하지 않음", s == 409 and e["error"]["code"] == "changed", s)
        s, _ = call("POST", f"/api/r/{pid}.{'x' * 12}", {"answer": "yes"})
        check("없는 링크는 404", s == 404, s)
        s, _ = call("POST", "/api/plans", {"id": "short", "text": text}, owner)
        check("짧은 번호는 거절", s == 400, s)
        s, _ = call("POST", "/api/plans", {"id": secrets.token_urlsafe(12), "text": "가" * 2001}, secrets.token_urlsafe(16))
        check("너무 긴 글은 거절", s == 400, s)
        print("전체:", "통과" if ok else "실패")
    s, _ = call("DELETE", f"/api/plans/{pid}", owner=owner)
    s2, _ = call("GET", f"/api/r/{token}")
    print("지우기:", s, "지운 뒤 가족 링크:", s2)


main()
