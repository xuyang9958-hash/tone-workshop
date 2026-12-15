"""音色工坊 · 本地 Web 服务

只使用 Python 标准库：提供静态页面、上传、试听渲染、批量处理与 ZIP 下载。
音频处理全部在本机由 ffmpeg 完成，服务只监听 127.0.0.1。
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import uuid
import webbrowser
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

import engine

ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "static"
WORK_DIR = ROOT / ".work"
UPLOAD_DIR = WORK_DIR / "uploads"
PREVIEW_DIR = WORK_DIR / "previews"
FINAL_DIR = WORK_DIR / "finals"
BATCH_DIR = WORK_DIR / "batches"

MAX_UPLOAD_BYTES = 500 * 1024 * 1024
MAX_JSON_BYTES = 2 * 1024 * 1024
APP_VERSION = "1.2"

FILES: dict[str, dict[str, Any]] = {}
OUTPUTS: dict[str, dict[str, Any]] = {}
JOBS: dict[str, dict[str, Any]] = {}
LOCK = threading.RLock()

STATIC_MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

AUDIO_MIME = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".wma": "audio/x-ms-wma",
    ".aiff": "audio/aiff",
    ".aif": "audio/aiff",
    ".aifc": "audio/aiff",
    ".caf": "audio/x-caf",
    ".mka": "audio/x-matroska",
    ".webm": "audio/webm",
}


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def ensure_dirs() -> None:
    for folder in (STATIC_DIR, UPLOAD_DIR, PREVIEW_DIR, FINAL_DIR, BATCH_DIR):
        folder.mkdir(parents=True, exist_ok=True)


def prune_old_runtime_files(max_age_hours: int = 48) -> None:
    """Remove abandoned temporary files; never touches uploaded source files."""
    cutoff = time.time() - max_age_hours * 3600
    for folder in (UPLOAD_DIR, PREVIEW_DIR, FINAL_DIR, BATCH_DIR):
        if not folder.exists():
            continue
        for entry in folder.iterdir():
            try:
                if entry.stat().st_mtime >= cutoff:
                    continue
                if entry.is_dir():
                    shutil.rmtree(entry, ignore_errors=True)
                else:
                    entry.unlink(missing_ok=True)
            except OSError:
                pass


def clean_name(raw: str) -> str:
    name = Path(str(raw or "audio")).name
    name = re.sub(r'[\x00-\x1f\x7f]', "", name).strip().strip(".")
    return name[:180] or "audio"


def register_output(path: Path, filename: str, mime: str) -> str:
    token = uuid.uuid4().hex[:16]
    with LOCK:
        OUTPUTS[token] = {
            "path": path,
            "filename": filename,
            "mime": mime,
            "created": time.time(),
        }
    return token


def job_public(job: dict[str, Any]) -> dict[str, Any]:
    with LOCK:
        payload = {
            "id": job["id"],
            "status": job["status"],
            "total": job["total"],
            "done": job["done"],
            "current": job["current"],
            "items": [dict(item) for item in job["items"]],
            "error": job["error"],
            "failed": sum(1 for item in job["items"] if item["status"] == "error"),
        }
        token = job.get("zip_token")
        if token:
            with LOCK:
                out = OUTPUTS.get(token)
            payload["download_url"] = f"/api/output/{token}?download=1"
            payload["filename"] = out["filename"] if out else "音色工坊_批量重塑.zip"
        return payload


def run_batch(job_id: str, prepared: list[dict[str, Any]], job_dir: Path) -> None:
    successes: list[tuple[Path, str]] = []
    used_names: dict[str, int] = {}
    try:
        for index, entry in enumerate(prepared):
            name = entry["name"]
            with LOCK:
                job = JOBS[job_id]
                job["current"] = name
                job["items"][index]["status"] = "processing"
            fmt = entry["format"]
            spec = engine.FORMATS[fmt]
            destination = job_dir / f"{index:02d}_{uuid.uuid4().hex[:6]}{spec['ext']}"
            try:
                engine.render(
                    entry["path"], destination, entry["params"],
                    fmt=fmt, meta=entry["meta"],
                )
                base = engine.output_filename(name, fmt)
                if base in used_names:
                    used_names[base] += 1
                    path_obj = Path(base)
                    base = f"{path_obj.stem}_{used_names[base]}{path_obj.suffix}"
                else:
                    used_names[base] = 1
                successes.append((destination, base))
                with LOCK:
                    job = JOBS[job_id]
                    job["items"][index]["status"] = "done"
                    job["done"] = index + 1
            except Exception as exc:  # one bad file must not stop the batch
                with LOCK:
                    job = JOBS[job_id]
                    job["items"][index]["status"] = "error"
                    job["items"][index]["error"] = str(exc)
                    job["done"] = index + 1

        with LOCK:
            job = JOBS[job_id]
            job["current"] = None
            if not successes:
                job["status"] = "error"
                job["error"] = "全部音频都没有处理成功，请检查参数或源文件。"
                return
            job["status"] = "zipping"

        zip_name = time.strftime("音色工坊_批量重塑_%Y%m%d_%H%M.zip")
        zip_path = job_dir / "album.zip"
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
            for path, arcname in successes:
                archive.write(path, arcname)
        token = register_output(zip_path, zip_name, "application/zip")
        with LOCK:
            job = JOBS[job_id]
            job["zip_token"] = token
            job["status"] = "done"
    except Exception as exc:
        traceback.print_exc()
        with LOCK:
            job = JOBS[job_id] if job_id in JOBS else None
            if job is not None:
                job["status"] = "error"
                job["error"] = f"批量打包失败：{exc}"
                job["current"] = None


def content_disposition(kind: str, filename: str) -> str:
    fallback = re.sub(r'[^\x20-\x7e]', "_", filename).replace('"', "_") or "download"
    return f"{kind}; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename)}"


def parse_range(header: str, size: int) -> tuple[int, int] | None | str:
    if not header or not header.lower().startswith("bytes="):
        return None
    spec = header[6:].split(",", 1)[0].strip()
    if "-" not in spec:
        return "invalid"
    start_s, end_s = spec.split("-", 1)
    try:
        if not start_s:
            suffix_length = int(end_s)
            if suffix_length <= 0:
                return "invalid"
            start = max(0, size - suffix_length)
            end = size - 1
        else:
            start = int(start_s)
            end = int(end_s) if end_s else size - 1
    except ValueError:
        return "invalid"
    if start < 0 or end < start or start >= size:
        return "invalid"
    return start, min(end, size - 1)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"TimbreStudio/{APP_VERSION}"

    # Keep the launcher output quiet; real errors are printed explicitly.
    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def do_HEAD(self) -> None:
        self.dispatch(head=True)

    def do_GET(self) -> None:
        self.dispatch(head=False)

    def do_POST(self) -> None:
        self.dispatch(head=False)

    def dispatch(self, head: bool) -> None:
        try:
            parsed = urlsplit(self.path)
            path = parsed.path
            query = parse_qs(parsed.query)
            if self.command == "POST":
                self.handle_post(path, query)
            else:
                self.handle_get(path, query, head=head)
        except ApiError as exc:
            self.send_json(exc.status, {"error": exc.message})
        except engine.EngineError as exc:
            self.send_json(400, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return
        except Exception as exc:
            traceback.print_exc()
            try:
                self.send_json(500, {"error": f"服务器内部错误：{exc}"})
            except OSError:
                pass

    # ---------- request helpers ----------
    def read_content_length(self) -> int:
        raw = self.headers.get("Content-Length")
        if raw is None:
            raise ApiError(411, "缺少 Content-Length。")
        try:
            length = int(raw)
        except ValueError as exc:
            raise ApiError(400, "请求长度无效。") from exc
        if length < 0:
            raise ApiError(400, "请求长度无效。")
        return length

    def read_json(self) -> dict[str, Any]:
        length = self.read_content_length()
        if length > MAX_JSON_BYTES:
            raise ApiError(413, "请求内容过大。")
        body = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, "请求数据不是有效的 JSON。") from exc
        if not isinstance(data, dict):
            raise ApiError(400, "请求数据格式不正确。")
        return data

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    def send_file(
        self,
        path: Path,
        mime: str,
        *,
        filename: str | None = None,
        disposition: str = "inline",
        head: bool = False,
        cache: str = "no-store",
    ) -> None:
        if not path.is_file():
            raise ApiError(404, "文件不存在或已被清理。")
        size = path.stat().st_size
        range_header = self.headers.get("Range")
        parsed_range = parse_range(range_header, size) if range_header else None
        if parsed_range == "invalid":
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        start, end = (0, size - 1) if parsed_range is None else parsed_range
        length = max(0, end - start + 1)
        status = 200 if parsed_range is None else 206
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        if filename:
            self.send_header("Content-Disposition", content_disposition(disposition, filename))
        if parsed_range is not None:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if head or length == 0:
            return
        try:
            with path.open("rb") as handle:
                handle.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = handle.read(min(256 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    # ---------- GET ----------
    def handle_get(self, path: str, query: dict[str, list[str]], *, head: bool) -> None:
        if path in ("/", "/index.html"):
            return self.serve_static("index.html", head=head)
        if path == "/favicon.svg":
            return self.serve_static("favicon.svg", head=head)
        if path.startswith("/static/"):
            return self.serve_static(path[len("/static/"):], head=head)
        if path == "/api/health":
            info = engine.ffmpeg_info()
            info["python"] = sys.version.split()[0]
            info["app_version"] = APP_VERSION
            return self.send_json(200, info)
        if path.startswith("/api/original/"):
            file_id = path.rsplit("/", 1)[-1]
            with LOCK:
                item = FILES.get(file_id)
            if not item:
                raise ApiError(404, "素材不存在，可能已被移除。")
            mime = AUDIO_MIME.get(item["ext"], "application/octet-stream")
            return self.send_file(item["path"], mime, filename=item["name"], head=head)
        if path.startswith("/api/output/"):
            token = path.rsplit("/", 1)[-1]
            with LOCK:
                out = OUTPUTS.get(token)
            if not out:
                raise ApiError(404, "输出文件已过期。")
            disposition = "attachment" if query.get("download") else "inline"
            return self.send_file(
                out["path"], out["mime"], filename=out["filename"],
                disposition=disposition, head=head,
            )
        if path == "/api/batch/status":
            job_id = (query.get("job") or [""])[0]
            with LOCK:
                job = JOBS.get(job_id)
                if not job:
                    raise ApiError(404, "批量任务不存在。")
                payload = job_public(job)
            return self.send_json(200, payload)
        raise ApiError(404, "接口不存在。")

    def serve_static(self, relative: str, *, head: bool) -> None:
        candidate = (STATIC_DIR / relative).resolve()
        try:
            candidate.relative_to(STATIC_DIR.resolve())
        except ValueError:
            raise ApiError(403, "禁止访问。")
        if not candidate.is_file():
            raise ApiError(404, "页面资源不存在。")
        mime = STATIC_MIME.get(candidate.suffix.lower()) or mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        return self.send_file(candidate, mime, head=head)

    # ---------- POST ----------
    def handle_post(self, path: str, query: dict[str, list[str]]) -> None:
        if path == "/api/upload":
            return self.handle_upload(query)
        if path == "/api/process":
            return self.handle_process()
        if path == "/api/batch":
            return self.handle_batch()
        if path == "/api/remove":
            return self.handle_remove()
        raise ApiError(404, "接口不存在。")

    def handle_upload(self, query: dict[str, list[str]]) -> None:
        name = clean_name((query.get("name") or ["audio"])[0])
        ext = Path(name).suffix.lower()
        if ext not in engine.SUPPORTED_INPUTS:
            supported = " ".join(sorted(engine.SUPPORTED_INPUTS))
            raise ApiError(415, f"不支持这个文件格式。可用的格式：{supported}")
        length = self.read_content_length()
        if length <= 0:
            raise ApiError(400, "文件是空的。")
        if length > MAX_UPLOAD_BYTES:
            raise ApiError(413, "文件超过 500 MB 上限，请先压缩或裁剪。")
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        file_id = uuid.uuid4().hex[:12]
        destination = UPLOAD_DIR / f"{file_id}{ext}"
        try:
            remaining = length
            with destination.open("wb") as handle:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ApiError(400, "上传中断。")
                    handle.write(chunk)
                    remaining -= len(chunk)
            meta = engine.probe(destination)
            if meta["duration"] <= 0.05:
                raise ApiError(400, "音频时长过短，无法处理。")
            with LOCK:
                FILES[file_id] = {
                    "id": file_id, "path": destination, "name": name,
                    "ext": ext, "meta": meta, "size": length,
                }
            return self.send_json(200, {
                "id": file_id,
                "name": name,
                "size": length,
                "meta": meta,
                "url": f"/api/original/{file_id}",
            })
        except Exception:
            destination.unlink(missing_ok=True)
            raise

    def handle_process(self) -> None:
        data = self.read_json()
        file_id = str(data.get("id") or "")
        with LOCK:
            item = FILES.get(file_id)
        if not item:
            raise ApiError(404, "素材不存在，可能已被移除。")
        preview = bool(data.get("preview"))
        params = engine.normalize_params(data.get("params") or {})
        if preview:
            fmt = engine.PREVIEW_FORMAT
            destination = PREVIEW_DIR / f"{uuid.uuid4().hex}.wav"
            filename = engine.output_filename(item["name"], fmt, preview=True)
        else:
            fmt = engine.normalize_format(data.get("format"))
            destination = FINAL_DIR / f"{uuid.uuid4().hex}{engine.FORMATS[fmt]['ext']}"
            filename = engine.output_filename(item["name"], fmt)
        destination.parent.mkdir(parents=True, exist_ok=True)
        try:
            meta = engine.render(
                item["path"], destination, params, fmt=fmt, meta=item["meta"],
            )
        except Exception:
            destination.unlink(missing_ok=True)
            raise
        token = register_output(destination, filename, engine.FORMATS[fmt]["mime"])
        return self.send_json(200, {
            "token": token,
            "url": f"/api/output/{token}",
            "download_url": f"/api/output/{token}?download=1",
            "filename": filename,
            "meta": meta,
            "preview": preview,
        })

    def handle_batch(self) -> None:
        data = self.read_json()
        raw_items = data.get("items")
        if not isinstance(raw_items, list) or not raw_items:
            raise ApiError(400, "没有可批量处理的音频。")
        prepared: list[dict[str, Any]] = []
        for index, raw in enumerate(raw_items):
            if not isinstance(raw, dict):
                raise ApiError(400, f"第 {index + 1} 个任务格式不正确。")
            file_id = str(raw.get("id") or "")
            with LOCK:
                item = FILES.get(file_id)
            if not item:
                raise ApiError(404, f"第 {index + 1} 个素材不存在，可能已被移除。")
            params = engine.normalize_params(raw.get("params") or {})
            fmt = engine.normalize_format(raw.get("format"))
            prepared.append({
                "id": file_id,
                "name": item["name"],
                "path": item["path"],
                "meta": item["meta"],
                "params": params,
                "format": fmt,
            })
        job_id = uuid.uuid4().hex[:10]
        job_dir = BATCH_DIR / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        job = {
            "id": job_id,
            "status": "running",
            "total": len(prepared),
            "done": 0,
            "current": prepared[0]["name"],
            "items": [{"name": entry["name"], "status": "queued", "error": None} for entry in prepared],
            "error": None,
            "zip_token": None,
        }
        with LOCK:
            JOBS[job_id] = job
        threading.Thread(target=run_batch, args=(job_id, prepared, job_dir), daemon=True).start()
        return self.send_json(202, {"job_id": job_id, "status": "running", "total": len(prepared)})

    def handle_remove(self) -> None:
        data = self.read_json()
        file_id = str(data.get("id") or "")
        with LOCK:
            item = FILES.pop(file_id, None)
        if not item:
            raise ApiError(404, "素材不存在。")
        try:
            item["path"].unlink(missing_ok=True)
        except OSError:
            pass
        return self.send_json(200, {"ok": True})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def pick_port(preferred: int) -> int:
    if preferred == 0:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        return port
    for port in range(preferred, preferred + 20):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind(("127.0.0.1", port))
            return port
        except OSError:
            continue
        finally:
            sock.close()
    raise RuntimeError(f"端口 {preferred}–{preferred + 19} 都被占用，请用 --port 指定其他端口。")


def find_edge() -> str | None:
    """查找本机 Microsoft Edge；它和资源管理器同为普通权限，拖拽兼容性最好。"""
    if os.name != "nt":
        return None
    for env_name in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        base = os.environ.get(env_name)
        if not base:
            continue
        candidate = Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
        if candidate.is_file():
            return str(candidate)
    return None


def open_browser(url: str) -> None:
    """Windows 上优先使用 Edge，避免默认浏览器以管理员权限运行时拦截拖拽。"""
    edge = find_edge()
    if edge:
        try:
            subprocess.Popen(
                [edge, url],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            return
        except OSError:
            pass
    try:
        webbrowser.open(url)
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="音色工坊 · 本地音色与速度塑形工具")
    parser.add_argument("--port", type=int, default=int(os.environ.get("TIMBRE_PORT", "8765")))
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    args = parser.parse_args()

    ensure_dirs()
    prune_old_runtime_files()
    port = pick_port(args.port)
    try:
        server = Server(("127.0.0.1", port), Handler)
    except OSError as exc:
        print(f"启动失败：无法监听 127.0.0.1:{port}：{exc}")
        return 1
    url = f"http://127.0.0.1:{port}/"
    health = engine.ffmpeg_info()
    print()
    print("  音色工坊 · Timbre Studio")
    print(f"  本地地址：{url}")
    print("  音色与速度塑形；所有处理都在本机完成。")
    if health.get("ok"):
        print("  引擎状态：ffmpeg 就绪")
    else:
        print("  引擎状态：未就绪（请安装 ffmpeg 并加入 PATH，详见 README.md）")
        if health.get("error"):
            print(f"  原因：{health['error']}")
    print("  按 Ctrl+C 停止服务。")
    print()
    sys.stdout.flush()

    if not args.no_browser:
        threading.Timer(0.7, open_browser, args=(url,)).start()
    try:
        server.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        print("\n正在停止音色工坊…")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
