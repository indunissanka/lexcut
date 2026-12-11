"""Upload finished videos to YouTube and TikTok with the user's own accounts.

Each user registers their own developer apps (a Google Cloud OAuth client of type "Desktop app", and a TikTok
developer app with Login Kit and the Content Posting API) and pastes the IDs in the editor. Sign-in happens on
Google's and TikTok's own pages (OAuth with PKCE); LexCut never sees passwords. App secrets and account tokens
are kept in ~/.opencut/social.json (mode 600) and are never sent to the browser.

Until Google and TikTok review a developer app, its uploads are private: YouTube locks them as private, and TikTok
only accepts posts to private accounts (or sends them to the TikTok inbox as drafts).
"""
import base64
import hashlib
import http.client
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

HOME = Path.home() / ".opencut"
CONFIG = Path(os.environ.get("OPENCUT_SOCIAL_CONFIG", HOME / "social.json"))
STAGE_DIR = Path(__file__).parent / "work" / "uploads"   # exported videos wait here until they are uploaded
MAX_VIDEO = 4_000_000_000
PLATFORMS = ("youtube", "tiktok")
YT_SCOPES = "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly"
TT_SCOPES = "user.info.basic,video.publish,video.upload"
TT_API = "https://open.tiktokapis.com"

_lock = threading.Lock()
PENDING = {}   # state -> {platform, verifier, t}
JOBS = {}
STAGED = {}    # id -> (time, path)


# ---------- settings and tokens ----------
def _load():
    with _lock:
        try:
            return json.loads(CONFIG.read_text())
        except (OSError, ValueError):
            return {}


def _save(cfg):
    with _lock:
        CONFIG.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = CONFIG.with_suffix(".tmp")
        tmp.write_text(json.dumps(cfg, indent=1))
        os.chmod(tmp, 0o600)
        tmp.replace(CONFIG)


def _plat(cfg, p):
    return cfg.setdefault(p, {})


def redirect_uri(platform, port):
    return f"http://localhost:{port}/api/social/{platform}/callback" + ("/" if platform == "tiktok" else "")


def public_status(port):
    cfg = _load()
    out = {}
    for p in PLATFORMS:
        c = cfg.get(p, {})
        out[p] = {"configured": bool(c.get("client_id") and c.get("client_secret")),
                  "client_id": c.get("client_id", ""),
                  "connected": bool(c.get("refresh_token") or c.get("access_token")),
                  "account": c.get("account", ""),
                  "redirect_uri": redirect_uri(p, port)}
    return out


def set_app(platform, client_id, client_secret):
    if platform not in PLATFORMS:
        raise ValueError("unknown platform")
    client_id, client_secret = str(client_id or "").strip(), str(client_secret or "").strip()
    if not client_id or len(client_id) > 300 or len(client_secret) > 300:
        raise ValueError("Paste the client ID and the client secret.")
    cfg = _load()
    c = _plat(cfg, platform)
    if c.get("client_id") != client_id:   # a different app: the old sign-in no longer applies
        for k in ("access_token", "refresh_token", "expires", "account", "open_id"):
            c.pop(k, None)
    c["client_id"] = client_id
    if client_secret:
        c["client_secret"] = client_secret
    _save(cfg)


# ---------- HTTP helpers ----------
def _post_form(url, fields, timeout=60):
    req = urllib.request.Request(url, urllib.parse.urlencode(fields).encode(), {"Content-Type": "application/x-www-form-urlencoded"})
    return _open_json(req, timeout)


def _open_json(req, timeout=60):
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        try:
            j = json.loads(body)
            err = j.get("error")
            msg = (err.get("message") if isinstance(err, dict) else None) or j.get("error_description") or err or body
        except ValueError:
            msg = body
        raise RuntimeError(f"{e.code}: {str(msg)[:400]}")


def _api(method, url, token, body=None, timeout=60):
    data = json.dumps(body).encode() if body is not None else None
    h = {"Authorization": f"Bearer {token}"}
    if data is not None:
        h["Content-Type"] = "application/json; charset=UTF-8"
    return _open_json(urllib.request.Request(url, data, h, method=method), timeout)


# ---------- sign-in ----------
def login_url(platform, port):
    cfg = _load()
    c = cfg.get(platform, {})
    if not (c.get("client_id") and c.get("client_secret")):
        raise ValueError("Add the developer app first (Set up).")
    now = time.time()
    for s in [s for s, v in PENDING.items() if now - v["t"] > 900]:
        PENDING.pop(s, None)
    state = secrets.token_urlsafe(24)
    verifier = secrets.token_urlsafe(64)[:96]   # letters, digits, - and _ only
    PENDING[state] = {"platform": platform, "verifier": verifier, "t": now}
    digest = hashlib.sha256(verifier.encode()).digest()
    if platform == "youtube":
        q = {"client_id": c["client_id"], "redirect_uri": redirect_uri(platform, port), "response_type": "code",
             "scope": YT_SCOPES, "access_type": "offline", "prompt": "consent", "state": state,
             "code_challenge": base64.urlsafe_b64encode(digest).decode().rstrip("="), "code_challenge_method": "S256"}
        return "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode(q)
    q = {"client_key": c["client_id"], "redirect_uri": redirect_uri(platform, port), "response_type": "code",
         "scope": TT_SCOPES, "state": state, "code_challenge": digest.hex(), "code_challenge_method": "S256"}   # TikTok desktop wants hex
    return "https://www.tiktok.com/v2/auth/authorize/?" + urllib.parse.urlencode(q)


def finish_login(platform, port, q):
    """Called when Google or TikTok sends the browser back. Returns a short message for the page."""
    state = (q.get("state") or [""])[0]
    p = PENDING.pop(state, None)
    if not p or p["platform"] != platform:
        raise ValueError("This sign-in link is old or was not started here. Try Connect again.")
    if q.get("error"):
        raise ValueError((q.get("error_description") or q.get("error"))[0])
    code = (q.get("code") or [""])[0]
    if not code:
        raise ValueError("No sign-in code came back.")
    cfg = _load()
    c = _plat(cfg, platform)
    if platform == "youtube":
        t = _post_form("https://oauth2.googleapis.com/token", {"code": code, "client_id": c["client_id"], "client_secret": c["client_secret"],
                                                              "redirect_uri": redirect_uri(platform, port), "grant_type": "authorization_code", "code_verifier": p["verifier"]})
        c["access_token"], c["expires"] = t["access_token"], time.time() + int(t.get("expires_in", 3600)) - 60
        if t.get("refresh_token"):
            c["refresh_token"] = t["refresh_token"]
        try:
            ch = _api("GET", "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", c["access_token"])
            items = ch.get("items") or []
            c["account"] = items[0]["snippet"]["title"] if items else "(no YouTube channel on this account yet)"
        except Exception:
            c["account"] = "YouTube account"
    else:
        t = _post_form(TT_API + "/v2/oauth/token/", {"client_key": c["client_id"], "client_secret": c["client_secret"], "code": code,
                                                     "grant_type": "authorization_code", "redirect_uri": redirect_uri(platform, port), "code_verifier": p["verifier"]})
        if "access_token" not in t:
            raise RuntimeError(t.get("error_description") or t.get("error") or "TikTok did not return a token.")
        c["access_token"], c["refresh_token"] = t["access_token"], t.get("refresh_token", "")
        c["expires"] = time.time() + int(t.get("expires_in", 86400)) - 60
        c["open_id"] = t.get("open_id", "")
        try:
            u = _api("GET", TT_API + "/v2/user/info/?fields=open_id,display_name", c["access_token"])
            c["account"] = u.get("data", {}).get("user", {}).get("display_name") or "TikTok account"
        except Exception:
            c["account"] = "TikTok account"
    _save(cfg)
    return c["account"]


def _token(platform):
    cfg = _load()
    c = cfg.get(platform, {})
    if not (c.get("access_token") or c.get("refresh_token")):
        raise ValueError(f"Connect your {'YouTube' if platform == 'youtube' else 'TikTok'} account first.")
    if c.get("access_token") and time.time() < c.get("expires", 0):
        return c["access_token"]
    if not c.get("refresh_token"):
        raise ValueError("The sign-in has expired. Connect the account again.")
    if platform == "youtube":
        t = _post_form("https://oauth2.googleapis.com/token", {"client_id": c["client_id"], "client_secret": c["client_secret"],
                                                              "refresh_token": c["refresh_token"], "grant_type": "refresh_token"})
    else:
        t = _post_form(TT_API + "/v2/oauth/token/", {"client_key": c["client_id"], "client_secret": c["client_secret"],
                                                     "refresh_token": c["refresh_token"], "grant_type": "refresh_token"})
        if "access_token" not in t:
            raise RuntimeError("The TikTok sign-in has expired. Connect the account again.")
    cfg = _load()
    c = _plat(cfg, platform)
    c["access_token"], c["expires"] = t["access_token"], time.time() + int(t.get("expires_in", 3600)) - 60
    if t.get("refresh_token"):
        c["refresh_token"] = t["refresh_token"]
    _save(cfg)
    return c["access_token"]


def disconnect(platform):
    cfg = _load()
    c = _plat(cfg, platform)
    tok = c.get("refresh_token") or c.get("access_token")
    try:   # also cancel the permission on Google's / TikTok's side
        if tok and platform == "youtube":
            _post_form("https://oauth2.googleapis.com/revoke", {"token": tok}, timeout=20)
        elif c.get("access_token") and platform == "tiktok":
            _post_form(TT_API + "/v2/oauth/revoke/", {"client_key": c["client_id"], "client_secret": c.get("client_secret", ""), "token": c["access_token"]}, timeout=20)
    except Exception:
        pass
    for k in ("access_token", "refresh_token", "expires", "account", "open_id"):
        c.pop(k, None)
    _save(cfg)


def tiktok_creator():
    """What TikTok allows this account to post (privacy choices, maximum length), shown before posting."""
    d = _api("POST", TT_API + "/v2/post/publish/creator_info/query/", _token("tiktok"), {}).get("data", {})
    return {k: d.get(k) for k in ("creator_nickname", "creator_username", "privacy_level_options", "comment_disabled",
                                  "duet_disabled", "stitch_disabled", "max_video_post_duration_sec")}


# ---------- staging the exported file ----------
def stage(rfile, n):
    if n <= 0 or n > MAX_VIDEO:
        raise ValueError("The video is empty or larger than 4 GB.")
    now = time.time()
    for k, (t, f) in list(STAGED.items()):
        if now - t > 6 * 3600:
            STAGED.pop(k, None)
            f.unlink(missing_ok=True)
    STAGE_DIR.mkdir(parents=True, exist_ok=True)
    sid = uuid.uuid4().hex[:12]
    f = STAGE_DIR / f"{sid}.mp4"
    left = n
    with open(f, "wb") as out:
        while left > 0:
            b = rfile.read(min(left, 1 << 20))
            if not b:
                break
            out.write(b)
            left -= len(b)
    if left:
        f.unlink(missing_ok=True)
        raise ValueError("The upload from the page was cut short.")
    STAGED[sid] = (now, f)
    return sid


# ---------- uploads (background jobs) ----------
def _put(url, path, start, length, total, headers):
    u = urllib.parse.urlsplit(url)
    conn = http.client.HTTPSConnection(u.netloc, timeout=600)
    target = u.path + ("?" + u.query if u.query else "")
    conn.putrequest("PUT", target)
    h = {"Content-Length": str(length), "Content-Range": f"bytes {start}-{start + length - 1}/{total}", **headers}
    for k, v in h.items():
        conn.putheader(k, v)
    conn.endheaders()
    with open(path, "rb") as f:
        f.seek(start)
        left = length
        while left > 0:
            b = f.read(min(left, 1 << 20))
            conn.send(b)
            left -= len(b)
    r = conn.getresponse()
    body = r.read()
    hdrs = dict(r.getheaders())
    conn.close()
    return r.status, hdrs, body


def _youtube(job, path, meta):
    tok = _token("youtube")
    size = path.stat().st_size
    privacy = meta.get("privacy") if meta.get("privacy") in ("private", "unlisted", "public") else "private"
    tags = [t.strip() for t in str(meta.get("tags", "")).split(",") if t.strip()][:30]
    body = {"snippet": {"title": str(meta.get("title") or "Untitled")[:100], "description": str(meta.get("description", ""))[:5000],
                        "tags": tags, "categoryId": "22"},
            "status": {"privacyStatus": privacy, "selfDeclaredMadeForKids": bool(meta.get("kids")), "embeddable": True}}
    req = urllib.request.Request("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
                                 json.dumps(body).encode(),
                                 {"Authorization": f"Bearer {tok}", "Content-Type": "application/json; charset=UTF-8",
                                  "X-Upload-Content-Type": "video/mp4", "X-Upload-Content-Length": str(size)}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            loc = r.headers["Location"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"YouTube refused the upload ({e.code}): {e.read().decode('utf-8', 'replace')[:300]}")
    chunk, pos = 16 * 1024 * 1024, 0   # a multiple of 256 KB, as YouTube asks
    while pos < size:
        if job.get("cancel"):
            raise RuntimeError("Cancelled.")
        n = min(chunk, size - pos)
        st, hdrs, b = _put(loc, path, pos, n, size, {"Authorization": f"Bearer {tok}", "Content-Type": "video/mp4"})
        if st in (200, 201):
            vid = json.loads(b)["id"]
            job.update(progress=1.0, url=f"https://youtu.be/{vid}", studio=f"https://studio.youtube.com/video/{vid}/edit")
            return f"Uploaded to YouTube as {privacy}."
        if st != 308:
            raise RuntimeError(f"YouTube upload failed ({st}): {b.decode('utf-8', 'replace')[:300]}")
        rng = {k.lower(): v for k, v in hdrs.items()}.get("range")
        pos = int(rng.split("-")[1]) + 1 if rng else pos
        job["progress"] = pos / size
    raise RuntimeError("YouTube did not confirm the upload.")


def _tiktok(job, path, meta):
    tok = _token("tiktok")
    size = path.stat().st_size
    if size <= 64 * 1024 * 1024:            # one piece (TikTok allows up to 64 MB in one chunk)
        chunk, count = size, 1
    else:                                    # 10 MB pieces; the last one takes the rest
        chunk = 10 * 1024 * 1024
        count = size // chunk
    source = {"source": "FILE_UPLOAD", "video_size": size, "chunk_size": chunk, "total_chunk_count": count}
    drafts = meta.get("mode") == "inbox"
    if drafts:
        r = _api("POST", TT_API + "/v2/post/publish/inbox/video/init/", tok, {"source_info": source})
    else:
        privacy = meta.get("privacy")
        if not privacy:
            raise ValueError("Choose who can see the TikTok post.")
        info = {"title": str(meta.get("title", ""))[:2200], "privacy_level": privacy,
                "disable_comment": not meta.get("comment", True), "disable_duet": not meta.get("duet", True),
                "disable_stitch": not meta.get("stitch", True), "brand_content_toggle": bool(meta.get("branded")),
                "brand_organic_toggle": bool(meta.get("own_brand")), "is_aigc": bool(meta.get("aigc"))}
        r = _api("POST", TT_API + "/v2/post/publish/video/init/", tok, {"post_info": info, "source_info": source})
    err = r.get("error", {})
    if err.get("code") not in (None, "ok"):
        raise RuntimeError(f"TikTok: {err.get('message') or err.get('code')}")
    pid, up = r["data"]["publish_id"], r["data"]["upload_url"]
    for i in range(count):
        if job.get("cancel"):
            raise RuntimeError("Cancelled.")
        start = i * chunk
        n = size - start if i == count - 1 else chunk
        st, _, b = _put(up, path, start, n, size, {"Content-Type": "video/mp4"})
        if st not in (200, 201, 206):
            raise RuntimeError(f"TikTok upload failed ({st}): {b.decode('utf-8', 'replace')[:300]}")
        job["progress"] = 0.9 * (start + n) / size
    for _ in range(120):   # TikTok processes the video, then posts it (or puts it in the inbox)
        time.sleep(3)
        s = _api("POST", TT_API + "/v2/post/publish/status/fetch/", tok, {"publish_id": pid}).get("data", {})
        st = s.get("status", "")
        if st == "FAILED":
            raise RuntimeError("TikTok could not post the video: " + str(s.get("fail_reason") or "unknown reason"))
        if st == "SEND_TO_USER_INBOX" or (drafts and st == "PUBLISH_COMPLETE"):
            job["progress"] = 1.0
            return "Sent to your TikTok inbox. Open the TikTok app to finish the post."
        if st == "PUBLISH_COMPLETE":
            job["progress"] = 1.0
            ids = s.get("publicaly_available_post_id") or s.get("publicly_available_post_id") or []
            if ids:
                job["url"] = f"https://www.tiktok.com/video/{ids[0]}"
            return "Posted to TikTok. It can take a few minutes to appear on your profile."
    return "Uploaded. TikTok is still processing it; check the TikTok app in a few minutes."


def start_upload(b):
    platform = b.get("platform")
    if platform not in PLATFORMS:
        raise ValueError("unknown platform")
    st = STAGED.get(str(b.get("stage", "")))
    if not st:
        raise ValueError("The exported video is gone. Export it again.")
    _token(platform)   # fail now if the account is not connected
    jid = uuid.uuid4().hex[:12]
    job = JOBS[jid] = {"state": "running", "progress": 0.0, "platform": platform, "t": time.time()}
    meta = b.get("meta") or {}

    def run():
        try:
            job["message"] = (_youtube if platform == "youtube" else _tiktok)(job, st[1], meta)
            job["state"] = "done"
        except Exception as e:
            job["state"], job["error"] = "failed", str(e)[:500]
        finally:
            STAGED.pop(str(b.get("stage")), None)
            st[1].unlink(missing_ok=True)
    threading.Thread(target=run, daemon=True).start()
    return jid


# ---------- HTTP entry point ----------
def handle(method, path, q, read_json, rfile, length, port):
    """Returns (status, content type, bytes)."""
    j = lambda code, o: (code, "application/json", json.dumps(o).encode())
    try:
        parts = path.split("/")   # /api/social/<platform>/<action>
        if path == "/api/social/status" and method == "GET":
            return j(200, public_status(port))
        if path == "/api/social/stage" and method == "POST":
            return j(200, {"id": stage(rfile, length)})
        if path == "/api/social/upload" and method == "POST":
            return j(200, {"id": start_upload(read_json())})
        if path == "/api/social/job" and method == "GET":
            job = JOBS.get((q.get("id") or [""])[0])
            if not job:
                return j(404, {"error": "unknown upload"})
            return j(200, {k: v for k, v in job.items() if k != "cancel"})
        if path == "/api/social/cancel" and method == "POST":
            job = JOBS.get(str(read_json().get("id", "")))
            if job:
                job["cancel"] = True
            return j(200, {"ok": True})
        if len(parts) >= 5 and parts[3] in PLATFORMS:
            p, action = parts[3], parts[4]
            if action == "app" and method == "POST":
                b = read_json()
                set_app(p, b.get("client_id"), b.get("client_secret"))
                return j(200, public_status(port))
            if action == "login" and method == "GET":
                return j(200, {"url": login_url(p, port)})
            if action == "callback" and method == "GET":
                try:
                    who = finish_login(p, port, q)
                    msg, ok = f"Connected to {'YouTube' if p == 'youtube' else 'TikTok'} as {who}. You can close this tab.", True
                except Exception as e:
                    msg, ok = f"Sign-in did not work: {e}", False
                html = (f"<!doctype html><meta charset=utf-8><title>LexCut</title><body style=\"font:16px system-ui;background:#16171b;color:#eee;padding:40px\">"
                        f"<h2>{'Connected' if ok else 'Not connected'}</h2><p>{_esc(msg)}</p>"
                        f"<script>try{{localStorage.setItem('oc-social-ping',Date.now())}}catch(e){{}}{'setTimeout(()=>window.close(),1500)' if ok else ''}</script>")
                return 200, "text/html; charset=utf-8", html.encode()
            if action == "disconnect" and method == "POST":
                disconnect(p)
                return j(200, public_status(port))
            if action == "creator" and method == "GET" and p == "tiktok":
                return j(200, tiktok_creator())
        return j(404, {"error": "not found"})
    except ValueError as e:
        return j(400, {"error": str(e)})
    except Exception as e:
        return j(500, {"error": str(e)[:500]})


def _esc(s):
    return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
