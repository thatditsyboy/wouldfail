"""Read-only GitHub REST client for the study harvest. Stdlib only.

Guarantees, each pinned by a test (study/tests/test_ghclient.py):
- GET only, and only on an allowlist of read endpoints; anything else raises before a request is made.
- Search calls are spaced (30/min documented; commit search hits secondary limits, so >= 8 s).
- X-RateLimit-Remaining 0 -> sleep until X-RateLimit-Reset; 403/429 with Retry-After or a secondary-limit
  message -> back off and retry; 5xx -> retry with backoff; other 4xx -> GhError.
- The token is sent only in the Authorization header and never appears in errors or logs.
"""
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.github.com"
ALLOWED = [re.compile(p) for p in (
    r"^/search/issues$", r"^/search/commits$", r"^/rate_limit$",
    r"^/repos/[\w.-]+/[\w.-]+$",
    r"^/repos/[\w.-]+/[\w.-]+/pulls/\d+$",
    r"^/repos/[\w.-]+/[\w.-]+/pulls/\d+/(files|commits)$",
    r"^/repos/[\w.-]+/[\w.-]+/commits/[0-9a-f]{7,40}/pulls$",
)]
SEARCH_INTERVAL = 2.2
COMMIT_SEARCH_INTERVAL = 8.0
MAX_TRIES = 6


class GhError(Exception):
    pass


def urllib_transport(url, headers, timeout=60):
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()


class ReadOnlyGitHub:
    def __init__(self, token=None, transport=urllib_transport, sleep=time.sleep, clock=time.time, log=None):
        self._token = token
        self._transport = transport
        self._sleep = sleep
        self._clock = clock
        self._log = log or (lambda msg: None)
        self._last = {"search": 0.0, "commits": 0.0}
        self.cache = {}
        self.calls = 0

    def request(self, method, path, **kw):
        """The only entry point that could ever take another method, so it refuses them."""
        if method != "GET":
            raise GhError(f"read-only client: {method} refused")
        return self.get(path, **kw)

    def get(self, path, params=None, cache=False):
        if not any(rx.match(path) for rx in ALLOWED):
            raise GhError(f"endpoint not on the read allowlist: {path}")
        url = API + path + ("?" + urllib.parse.urlencode(params) if params else "")
        if cache and url in self.cache:
            return self.cache[url]
        kind = "commits" if path == "/search/commits" else ("search" if path.startswith("/search/") else None)
        headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
                   "User-Agent": "study-harvester"}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        backoff = 30.0
        for attempt in range(1, MAX_TRIES + 1):
            if kind:
                gap = (COMMIT_SEARCH_INTERVAL if kind == "commits" else SEARCH_INTERVAL) - (self._clock() - self._last[kind])
                if gap > 0:
                    self._sleep(gap)
                self._last[kind] = self._clock()
            status, rh, body = self._transport(url, headers)
            self.calls += 1
            if status == 200:
                data = json.loads(body or b"null")
                if cache:
                    self.cache[url] = data
                if rh.get("x-ratelimit-remaining") == "0":
                    self._wait_reset(rh)
                return data
            text = (body or b"")[:300].decode("utf-8", "replace")
            if status in (403, 429) and (rh.get("retry-after") or "secondary rate limit" in text.lower()
                                         or rh.get("x-ratelimit-remaining") == "0"):
                if rh.get("retry-after"):
                    wait = float(rh["retry-after"])
                elif rh.get("x-ratelimit-remaining") == "0":
                    wait = self._reset_wait(rh)
                else:
                    wait = backoff
                    backoff *= 2
                self._log(f"rate limited on {path} (attempt {attempt}); sleeping {wait:.0f}s")
                self._sleep(wait)
                continue
            if status >= 500:
                self._log(f"HTTP {status} on {path} (attempt {attempt}); retrying")
                self._sleep(min(5.0 * attempt, 60.0))
                continue
            raise GhError(f"HTTP {status} on {path}: {text}")
        raise GhError(f"gave up on {path} after {MAX_TRIES} tries")

    def _reset_wait(self, rh):
        try:
            return max(1.0, float(rh.get("x-ratelimit-reset", "0")) - self._clock() + 1.0)
        except ValueError:
            return 60.0

    def _wait_reset(self, rh):
        wait = self._reset_wait(rh)
        self._log(f"rate limit exhausted; sleeping {wait:.0f}s until reset")
        self._sleep(wait)

    # ------------------------------------------------------------------ helpers
    def search_issues(self, q, page=1):
        return self.get("/search/issues", {"q": q, "per_page": 100, "page": page})

    def repo(self, full_name):
        return self.get(f"/repos/{full_name}", cache=True)

    def pull(self, full_name, number):
        return self.get(f"/repos/{full_name}/pulls/{number}")

    def paged(self, path, max_pages):
        out = []
        for page in range(1, max_pages + 1):
            items = self.get(path, {"per_page": 100, "page": page})
            out += items
            if len(items) < 100:
                return out, False
        return out, True

    def pull_files(self, full_name, number, max_pages=10):
        return self.paged(f"/repos/{full_name}/pulls/{number}/files", max_pages)

    def pull_commits(self, full_name, number):
        return self.paged(f"/repos/{full_name}/pulls/{number}/commits", 3)[0]
