#!/usr/bin/env python3
"""Smoke test for a running Paster instance. Standard library only.

    python tools/smoke.py https://paster-sy4ce.azurewebsites.net

It uploads a synthetic .litematic payload, checks the returned Base64 decodes
back to the same bytes, verifies the 16-segment arithmetic the browser relies
on, and exercises the clean errors for bad input.
"""

from __future__ import annotations

import base64
import binascii
import json
import math
import sys
import urllib.error
import urllib.request
import uuid

TIMEOUT = 120


def call(request: urllib.request.Request) -> tuple[int, dict, bytes]:
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def get(url: str) -> tuple[int, dict, bytes]:
    return call(urllib.request.Request(url, headers={"accept": "*/*"}))


def upload(url: str, filename: str, payload: bytes) -> tuple[int, dict, bytes]:
    boundary = "----paster" + uuid.uuid4().hex
    body = b"".join(
        [
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'.encode("utf-8"),
            b"Content-Type: application/octet-stream\r\n\r\n",
            payload,
            b"\r\n",
            f"--{boundary}--\r\n".encode(),
        ]
    )
    request = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    return call(request)


def report(label: str, ok: bool, detail: str = "") -> bool:
    print(f"{'PASS' if ok else 'FAIL'}  {label}{(' - ' + detail) if detail else ''}")
    return ok


def main() -> int:
    base = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5000").rstrip("/")
    passed = True

    status, _, body = get(f"{base}/api/health")
    health = json.loads(body or b"{}")
    passed &= report(
        "GET /api/health",
        status == 200 and health.get("status") == "ok",
        json.dumps(health, ensure_ascii=False),
    )
    passed &= report(
        "health advertises the 16-segment cap",
        health.get("maxSegments") == 16 and isinstance(health.get("maxFileBytes"), int),
        f"maxSegments={health.get('maxSegments')} maxFileBytes={health.get('maxFileBytes')}",
    )

    status, _, body = get(f"{base}/")
    page = body.decode("utf-8", "replace")
    passed &= report(
        "GET /",
        status == 200 and "投影加载器" in page and "每段字符数" in page,
        f"{status}, {len(body)} bytes",
    )

    payload = bytes(range(256)) * 4  # 1 KiB
    status, _, body = upload(f"{base}/api/encode", "smoke-test.litematic", payload)
    result = json.loads(body or b"{}")
    encoded = result.get("base64", "")
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        decoded = b""
    passed &= report(
        "POST /api/encode",
        status == 200 and result.get("size") == len(payload) and decoded == payload,
        f"{status}, {result.get('base64Length')} base64 chars",
    )
    passed &= report(
        "base64Length matches the payload",
        result.get("base64Length") == len(encoded) == math.ceil(len(payload) / 3) * 4,
        f"{result.get('base64Length')}",
    )

    # Splitting lives in the browser; mirror the fallback here so the arithmetic
    # that has to fit inside 16 segments is covered end to end.
    total = len(encoded)
    if total:
        chars = max(1, math.ceil(total / 16))
        chunks = [encoded[offset : offset + chars] for offset in range(0, total, chars)]
        passed &= report(
            "base64 splits into ≤ 16 segments",
            len(chunks) <= 16 and "".join(chunks) == encoded,
            f"{len(chunks)} segments of ≤ {chars} chars",
        )

    status, _, body = upload(f"{base}/api/encode", "设计稿.litematic", b"abc")
    unicode_file = json.loads(body or b"{}")
    passed &= report(
        "unicode filename accepted",
        status == 200 and "设计稿" in unicode_file.get("name", ""),
        f"{status}, name={unicode_file.get('name')}",
    )

    status, _, body = upload(f"{base}/api/encode", "notes.txt", b"x" * 64)
    problem = json.loads(body or b"{}")
    passed &= report(
        "non-litematic upload rejected cleanly",
        status == 400 and isinstance(problem.get("error"), str),
        f"{status}, error={problem.get('error')}",
    )

    status, _, body = upload(f"{base}/api/encode", "empty.litematic", b"")
    problem = json.loads(body or b"{}")
    passed &= report(
        "empty upload rejected cleanly",
        status == 400 and isinstance(problem.get("error"), str),
        f"{status}, error={problem.get('error')}",
    )

    cap = health.get("maxFileBytes") or 1024 * 1024
    status, _, body = upload(f"{base}/api/encode", "too-big.litematic", b"0" * (cap + 4096))
    problem = json.loads(body or b"{}")
    passed &= report(
        "oversized upload rejected cleanly",
        status == 413 and isinstance(problem.get("error"), str),
        f"{status}, error={problem.get('error')}",
    )

    status, _, body = get(f"{base}/api/nope")
    passed &= report("unknown api route returns json", status == 404 and b"error" in body, str(status))

    print("\n" + ("all checks passed" if passed else "some checks FAILED"))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
