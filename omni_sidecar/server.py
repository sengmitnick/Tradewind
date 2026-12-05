"""Loopback HTTP worker. The public Node gateway authenticates glasses and supplies the grant."""
import asyncio
from collections import OrderedDict, deque
import hashlib
import hmac
import json
import os
import secrets
import time

from aiohttp import web

from .media import InvalidSegment, MediaInput, decode_segment
from .peer import OmniPeer
from .shengwang import CallFailure, Reservation, ShengwangPeer


CHUNK_LIMIT = 2 * 1024 * 1024
MAX_CALLS = 4
CALL_SECONDS = 300
STARTUP_SECONDS = 60
IDLE_SECONDS = 25
GRANT_SECONDS = 600
CLOSED_SECONDS = 15
POLL_SECONDS = 1.2
PAGE_BYTES = 48 * 1024
MAX_EVENTS = 768
MAX_EVENT_BYTES = 2 * 1024 * 1024
WORKER = web.AppKey("omni_worker", object)


def result(data, status=200):
    return web.json_response(data, status=status, headers={"Cache-Control": "no-store"},
                             dumps=lambda obj: json.dumps(obj, ensure_ascii=False, separators=(",", ":")))


def reject(message, status):
    return result({"error": message}, status)


def integer(value):
    if not value.isascii() or not value.isdigit() or len(value) > 12:
        raise ValueError
    return int(value)


class Events:
    def __init__(self):
        self.rows = deque()
        self.size = 0
        self.cursor = 0
        self.changed = asyncio.Event()

    def append(self, event):
        self.cursor += 1
        row = {**event, "id": self.cursor}
        size = len(json.dumps(row, ensure_ascii=False).encode()) + 1
        self.rows.append((row, size))
        self.size += size
        while len(self.rows) > MAX_EVENTS or self.size > MAX_EVENT_BYTES:
            self.size -= self.rows.popleft()[1]
        self.changed.set()

    def page(self, after):
        if after > self.cursor or after < (self.rows[0][0]["id"] - 1 if self.rows else self.cursor):
            raise ValueError
        rows = []
        total = 0
        for row, size in self.rows:
            if row["id"] <= after:
                continue
            if rows and total + size > PAGE_BYTES:
                break
            rows.append(row)
            total += size
        cursor = rows[-1]["id"] if rows else after
        return {"events": rows, "cursor": cursor, "more": cursor < self.cursor}

    async def wait(self, after, call):
        if self.cursor == after and not call.closed:
            self.changed.clear()
            try:
                await asyncio.wait_for(self.changed.wait(), POLL_SECONDS)
            except TimeoutError:
                pass
        return self.page(after)


class Call:
    def __init__(self, owner, grant, peer_factory, reservation=None):
        self.id = secrets.token_urlsafe(24)
        self.owner = owner
        self.grant = grant
        self.peer_factory = peer_factory
        self.reservation = reservation
        self.media = MediaInput()
        self.peer = None
        self.connection = None
        self.cleanup = None
        self.journal = Events()
        self.uploading = False
        self.polling = 0
        self.seq = 0
        self.recent = OrderedDict()
        self.started = self.last_chunk = time.monotonic()
        self.closed = False
        self.closed_at = None
        self.decode_errors = 0
        self.event_counts = dict.fromkeys(("ready", "speech_started", "response_started", "response_done", "audio"), 0)
        # The provider lease belongs to this call from admission onward, even if
        # the glasses disconnect before they deliver their first camera frame.
        if reservation:
            self.peer = peer_factory(self.media.audio, self.media.video, self.emit, reservation)

    async def emit(self, event):
        if self.closed:
            return
        self.journal.append(event)
        kind = event["type"]
        if kind in self.event_counts:
            self.event_counts[kind] += 1
        if kind == "error":
            self.begin_close("model_error")

    async def start_peer(self):
        try:
            await asyncio.wait_for(self.peer.start(), 55)
        except CallFailure as error:
            await self.emit({"type": "error", "message": str(error)})
        except Exception:
            if not self.closed:
                message = "视频通话连接失败，请重新发起" if self.reservation else "实时模型连接失败，请重新发起通话"
                await self.emit({"type": "error", "message": message})

    async def ingest(self, seq, body):
        digest = hashlib.sha256(body).digest()
        if seq < self.seq:
            if self.recent.get(seq) == digest:
                return result({"nextSeq": self.seq})
            return result({"error": "分片与已接收内容不符或已过期", "nextSeq": self.seq}, 409)
        if seq != self.seq:
            return result({"error": "分片顺序错误", "nextSeq": self.seq}, 409)
        # The source produces ~1–2 segments/second. Bound total decode work per call.
        if self.seq >= 16 + (time.monotonic() - self.started) * 5:
            return reject("媒体上传过快", 429)
        try:
            frames, duration = await asyncio.to_thread(decode_segment, body)
        except InvalidSegment:
            self.decode_errors += 1
            return reject("无法解码该实时 MP4 分片", 422)
        if self.closed:
            return reject("通话已结束", 410)
        self.media.publish(frames, duration)
        self.last_chunk = time.monotonic()
        self.recent[seq] = digest
        if len(self.recent) > 32:
            self.recent.popitem(last=False)
        self.seq += 1
        if self.connection is None and self.media.audio.decoded and self.media.video.decoded:
            if self.peer is None:
                self.peer = self.peer_factory(self.media.audio, self.media.video, self.emit)
            self.connection = asyncio.create_task(self.start_peer())
        return result({"nextSeq": self.seq})

    def begin_close(self, cause, notice=None):
        if self.closed:
            return
        self.closed = True
        self.closed_at = time.monotonic()
        if notice:
            self.journal.append({"type": "error", "message": notice})
        self.journal.changed.set()
        self.media.close()
        # A peer error is emitted by a peer-owned task. Let that callback return
        # before cancelling and joining peer tasks from a separate teardown task.
        self.cleanup = asyncio.create_task(self.release_peer())
        # Emit aggregate counters only. Never include identifiers, event payloads or exception text.
        audio = self.media.audio
        summary = {
            "event": "glance_call_closed", "reason": cause, "duration_ms": round((self.closed_at - self.started) * 1000),
            "segments": self.seq, "decode_errors": self.decode_errors, "model_ready": bool(self.event_counts["ready"]),
            "speech_starts": self.event_counts["speech_started"], "replies_started": self.event_counts["response_started"],
            "replies_completed": self.event_counts["response_done"], "downlink_audio_events": self.event_counts["audio"],
            "audio_frames_decoded": audio.decoded, "video_frames_decoded": self.media.video.decoded,
            "audio_packets_sent": audio.sent, "audio_silence_samples": audio.silence_samples,
            "audio_dropped_samples": audio.dropped_samples,
        }
        print(json.dumps(summary, separators=(",", ":")), flush=True)

    async def release_peer(self):
        if self.connection is not None and not self.connection.done():
            self.connection.cancel()
            await asyncio.gather(self.connection, return_exceptions=True)
        if self.peer is not None:
            await self.peer.close()

    async def close(self, cause="client_hangup", notice=None):
        self.begin_close(cause, notice)
        await asyncio.shield(self.cleanup)

    def timeout_reason(self, now):
        if now - self.started >= CALL_SECONDS:
            return "duration_limit"
        if self.seq == 0:
            return "startup_timeout" if now - self.started >= STARTUP_SECONDS else None
        if now - self.last_chunk >= IDLE_SECONDS:
            return "uplink_idle"
        return None


class Worker:
    def __init__(self, secret, peer_factory, video_peer_factory):
        self.secret = secret.encode()
        self.calls = {}
        self.grants = {}
        self.peer_factory = peer_factory
        self.video_peer_factory = video_peer_factory

    def token(self, call):
        return hmac.new(self.secret, ("call/" + call.id).encode(), hashlib.sha256).hexdigest()

    def lookup(self, request):
        call = self.calls.get(request.match_info["id"])
        bearer = request.headers.get("Authorization", "")
        if call and hmac.compare_digest(bearer.encode(), ("Bearer " + self.token(call)).encode()):
            return call
        return None

    def admission(self, call, status):
        ttl = max(0, int(CALL_SECONDS - (time.monotonic() - call.started)))
        receipt = {"id": call.id, "token": self.token(call), "expiresIn": ttl, "nextSeq": call.seq}
        if call.reservation:
            receipt["provider"] = "shengwang"
        return result(receipt, status)

    async def start(self, request):
        owner = request.headers.get("X-Omni-Owner", "")
        grant = request.headers.get("X-Omni-Grant", "")
        if not (0 < len(owner) <= 160 and 0 < len(grant) <= 160):
            return reject("缺少通话授权", 403)
        if request.content_type != "application/json":
            return reject("需要 JSON 请求", 415)
        try:
            await asyncio.wait_for(request.content.readexactly(4097), 4)
            return reject("请求过大", 413)
        except asyncio.IncompleteReadError as exc:
            raw = exc.partial
        except TimeoutError:
            return reject("请求超时", 408)
        try:
            data = json.loads(raw)
        except (UnicodeDecodeError, ValueError):
            return reject("请求格式无效", 400)
        if not isinstance(data, dict) or str(data.get("mimeType", "")).split(";", 1)[0] != "video/mp4":
            return reject("只接受 MP4 实时通话", 415)
        reservation = None
        if "provider" in data or "agora" in data:
            if data.get("provider") != "shengwang":
                return reject("视频通话服务无效", 400)
            try:
                reservation = Reservation.parse(data.get("agora"))
            except ValueError:
                return reject("视频通话授权无效", 400)
        if grant in self.grants:
            _, call_id = self.grants[grant]
            previous = self.calls.get(call_id)
            reservation_id = reservation.id if reservation else None
            if (previous and not previous.closed and previous.owner == owner
                    and reservation_id == (previous.reservation.id if previous.reservation else None)):
                return self.admission(previous, 200)
            return reject("通话授权已使用", 409)
        active = [c for c in self.calls.values() if not c.closed]
        if any(c.owner == owner for c in active):
            return reject("该设备已有通话", 409)
        if len(active) >= MAX_CALLS or len(self.calls) >= 48 or len(self.grants) >= 1024:
            return reject("通话资源繁忙", 429)
        call = Call(owner, grant, self.video_peer_factory if reservation else self.peer_factory, reservation)
        self.calls[call.id] = call
        self.grants[grant] = (time.monotonic() + GRANT_SECONDS, call.id)
        return self.admission(call, 201)

    async def chunk(self, request):
        call = self.lookup(request)
        if call is None:
            return reject("找不到通话", 404)
        if call.closed:
            return reject("通话已结束", 410)
        try:
            seq = integer(request.match_info["seq"])
        except ValueError:
            return reject("分片序号无效", 400)
        if request.content_type not in {"video/mp4", "application/octet-stream"}:
            return reject("需要 MP4 二进制分片", 415)
        if call.uploading:
            return reject("chunk_in_progress", 429)
        call.uploading = True
        try:
            if request.content_length and request.content_length > CHUNK_LIMIT:
                return reject("媒体分片过大", 413)
            body = await asyncio.wait_for(request.read(), 8)
            if not body or len(body) > CHUNK_LIMIT:
                return reject("媒体分片长度无效", 413)
            return await call.ingest(seq, body)
        except TimeoutError:
            return reject("上传超时", 408)
        finally:
            call.uploading = False

    async def events(self, request):
        call = self.lookup(request)
        if call is None:
            return reject("找不到通话", 404)
        try:
            after = integer(request.query.get("after", "0"))
        except ValueError:
            return reject("游标无效", 400)
        wait = request.query.getall("wait", [])
        if wait and wait != ["0"]:
            return reject("invalid_wait", 400)
        if call.polling >= 2:
            return reject("回复读取过于频繁", 429)
        call.polling += 1
        try:
            page = call.journal.page(after) if wait else await call.journal.wait(after, call)
            return result({**page, "closed": call.closed})
        except ValueError:
            return reject("回复游标已失效", 410)
        finally:
            call.polling -= 1

    async def delete(self, request):
        call = self.lookup(request)
        if call is None:
            return reject("找不到通话", 404)
        await call.close()
        return web.Response(status=204, headers={"Cache-Control": "no-store"})

    async def sweep(self):
        while True:
            await asyncio.sleep(2)
            now = time.monotonic()
            for call in list(self.calls.values()):
                if call.closed:
                    if now - call.closed_at >= CLOSED_SECONDS:
                        self.calls.pop(call.id, None)
                elif (cause := call.timeout_reason(now)) is not None:
                    await call.close(cause, "通话超时，请重新发起")
            self.grants = {key: val for key, val in self.grants.items() if val[0] > now}


def create_app(secret, peer_factory=OmniPeer, video_peer_factory=ShengwangPeer):
    if len(secret) < 24:
        raise ValueError("OMNI_INTERNAL_SECRET must contain at least 24 characters")
    worker = Worker(secret, peer_factory, video_peer_factory)

    @web.middleware
    async def internal(request, handler):
        provided = request.headers.get("X-Omni-Internal", "").encode()
        if not hmac.compare_digest(provided, worker.secret):
            return reject("未授权", 403)
        return await handler(request)

    async def lifecycle(app):
        sweep = asyncio.create_task(worker.sweep())
        yield
        sweep.cancel()
        await asyncio.gather(sweep, return_exceptions=True)
        await asyncio.gather(*(call.close("worker_shutdown") for call in worker.calls.values()))

    app = web.Application(middlewares=[internal], client_max_size=CHUNK_LIMIT + 1)
    app[WORKER] = worker
    app.cleanup_ctx.append(lifecycle)
    app.router.add_post("/calls", worker.start)
    app.router.add_post("/calls/{id}/chunks/{seq}", worker.chunk)
    app.router.add_get("/calls/{id}/events", worker.events)
    app.router.add_delete("/calls/{id}", worker.delete)
    return app


if __name__ == "__main__":
    app = create_app(os.environ.get("OMNI_INTERNAL_SECRET", ""))
    web.run_app(app, host="127.0.0.1", port=int(os.getenv("OMNI_SIDECAR_PORT", "18770")), access_log=None)
