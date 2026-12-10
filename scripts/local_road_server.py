#!/usr/bin/env python3
"""Local-only HTTP bridge between World index.html and the SQLite road cache.

Binds exclusively to 127.0.0.1. It is not a public server and does not expose
Overpass to the browser. The browser requests cells; one background worker
downloads missing cells sequentially and persists them in the local database.
"""
from __future__ import annotations

import argparse
import json
import queue
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from local_road_tiles import (
    DEFAULT_DB,
    DEFAULT_DEGREES,
    DEFAULT_ENDPOINTS,
    cell_bbox,
    download_cells,
    init_db,
    parse_cell,
)
from road_tile_grid import cells_for_bbox, expand_cells


class RoadTileService:
    def __init__(self, database: Path, degrees: float, prefetch_ring: int,
                 delay: float, segment_length: float, endpoints: tuple[str, ...]):
        self.database = database
        self.degrees = degrees
        self.prefetch_ring = prefetch_ring
        self.delay = delay
        self.segment_length = segment_length
        self.endpoints = endpoints
        self.jobs: queue.Queue[str] = queue.Queue()
        self.lock = threading.Lock()
        self.states: dict[str, str] = {}
        self.paused = False
        self.worker = threading.Thread(target=self._work, daemon=True, name="world-road-downloader")
        self.worker.start()

    def request_cells(self, cells: list[str]) -> dict:
        accepted, ready, already_pending = [], [], []
        connection = init_db(self.database)
        try:
            for value in cells:
                parse_cell(value)
                row = connection.execute(
                    "SELECT status FROM tiles WHERE cell_id=?", (value,)
                ).fetchone()
                if row and row["status"] == "ready":
                    ready.append(value)
                    continue
                with self.lock:
                    if value in self.states:
                        already_pending.append(value)
                        continue
                    self.states[value] = "queued"
                    self.jobs.put(value)
                    accepted.append(value)
        finally:
            connection.close()
        return {
            "accepted": accepted,
            "ready": ready,
            "alreadyPending": already_pending,
            "total": len(cells),
        }

    def get_status(self, cells: list[str]) -> list[dict]:
        connection = init_db(self.database)
        try:
            rows = {
                row["cell_id"]: dict(row)
                for row in connection.execute(
                    f"SELECT cell_id,status,downloaded_at,way_count,segment_count,error "
                    f"FROM tiles WHERE cell_id IN ({','.join('?' for _ in cells)})",
                    cells,
                ).fetchall()
            } if cells else {}
        finally:
            connection.close()
        result = []
        with self.lock:
            for value in cells:
                row = rows.get(value)
                state = self.states.get(value)
                if state == "queued" and self.paused:
                    status = "paused"
                elif state:
                    status = state
                elif row:
                    status = row["status"]
                else:
                    status = "missing"
                result.append({
                    "cellId": value,
                    "status": status,
                    "downloadedAt": row.get("downloaded_at") if row else None,
                    "ways": row.get("way_count", 0) if row else 0,
                    "segments": row.get("segment_count", 0) if row else 0,
                    "error": row.get("error") if row else None,
                })
        return result

    def get_segments(self, cells: list[str]) -> list[dict]:
        connection = init_db(self.database)
        try:
            rows = connection.execute(
                f"""SELECT segment_id,cell_id,way_id,segment_index,highway,length_m,coordinates_json
                    FROM segments WHERE cell_id IN ({','.join('?' for _ in cells)})
                    ORDER BY cell_id,segment_id""",
                cells,
            ).fetchall() if cells else []
            return [{
                "id": row["segment_id"],
                "cellId": row["cell_id"],
                "wayId": row["way_id"],
                "segmentIndex": row["segment_index"],
                "highway": row["highway"],
                "lengthM": row["length_m"],
                "coordinates": json.loads(row["coordinates_json"]),
            } for row in rows]
        finally:
            connection.close()

    def _work(self) -> None:
        while True:
            while self.paused:
                time.sleep(1)
            value = self.jobs.get()
            with self.lock:
                self.states[value] = "downloading"
            stop_after_rate_limit = False
            try:
                connection = init_db(self.database)
                try:
                    result = download_cells(
                        connection, [value], self.endpoints, self.degrees,
                        self.delay, self.segment_length, force=True
                    )
                    if result["failed"]:
                        row = connection.execute(
                            "SELECT error FROM tiles WHERE cell_id=?", (value,)
                        ).fetchone()
                        stop_after_rate_limit = bool(
                            row and row["error"] and "HTTP 429" in row["error"]
                        )
                finally:
                    connection.close()
                state = "error" if result["failed"] else "ready"
            except Exception:
                state = "error"
            finally:
                with self.lock:
                    self.states[value] = state
                    if stop_after_rate_limit:
                        self.paused = True
                self.jobs.task_done()
                # Keep terminal states briefly visible to the browser, then let
                # SQLite become the authoritative source on the next status read.
                timer = threading.Timer(3.0, self._clear_state, args=(value, state))
                timer.daemon = True
                timer.start()
                if stop_after_rate_limit:
                    print("[road-local] queue paused after HTTP 429; restart the helper later to resume.")

    def _clear_state(self, value: str, expected: str) -> None:
        with self.lock:
            if self.states.get(value) == expected:
                self.states.pop(value, None)


class RoadRequestHandler(BaseHTTPRequestHandler):
    server_version = "WorldLocalRoadBridge/1.0"

    @property
    def service(self) -> RoadTileService:
        return self.server.service  # type: ignore[attr-defined]

    def _send_json(self, status: int, payload: dict | list) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        origin = self.headers.get("Origin", "")
        allowed = (
            origin in ("null", "https://wildwavestylez.github.io")
            or origin.startswith("http://localhost:")
            or origin.startswith("http://127.0.0.1:")
        )
        self.send_response(status)
        if allowed:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _valid_host(self) -> bool:
        host = self.headers.get("Host", "").split(":")[0].lower()
        return host in ("127.0.0.1", "localhost")

    def do_OPTIONS(self) -> None:
        if not self._valid_host():
            self._send_json(403, {"error": "local host only"})
            return
        origin = self.headers.get("Origin", "")
        allowed = (
            origin in ("null", "https://wildwavestylez.github.io")
            or origin.startswith("http://localhost:")
            or origin.startswith("http://127.0.0.1:")
        )
        self.send_response(204)
        if allowed:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        if not self._valid_host():
            self._send_json(403, {"error": "local host only"})
            return
        parsed = urlparse(self.path)
        params = parse_qs(parsed.query)
        if parsed.path == "/health":
            self._send_json(200, {
                "ok": True,
                "service": "World local road cache",
                "tileDegrees": self.service.degrees,
                "prefetchRing": self.service.prefetch_ring,
                "paused": self.service.paused,
            })
            return
        if parsed.path in ("/api/roads/status", "/api/roads/segments"):
            raw = params.get("cells", [""])[0]
            cells = [value for value in raw.split(",") if value]
            if len(cells) > 100:
                self._send_json(400, {"error": "maximum 100 cells per request"})
                return
            try:
                for value in cells:
                    parse_cell(value)
                if parsed.path.endswith("/status"):
                    self._send_json(200, {"cells": self.service.get_status(cells)})
                else:
                    self._send_json(200, {"segments": self.service.get_segments(cells)})
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self) -> None:
        if not self._valid_host():
            self._send_json(403, {"error": "local host only"})
            return
        if urlparse(self.path).path != "/api/roads/request":
            self._send_json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 1 or length > 64_000:
                raise ValueError("request body must be between 1 and 64000 bytes")
            payload = json.loads(self.rfile.read(length))
            if "cells" in payload:
                cells = sorted(set(payload["cells"]))
            elif "bbox" in payload:
                cells = cells_for_bbox(*payload["bbox"], degrees=self.service.degrees)
                ring = payload.get("prefetchRing", self.service.prefetch_ring)
                cells = expand_cells(cells, ring, self.service.degrees)
            else:
                raise ValueError("provide cells or bbox")
            if not isinstance(cells, list) or not all(isinstance(value, str) for value in cells):
                raise ValueError("cells must be an array of cell IDs")
            if len(cells) > 100:
                raise ValueError("maximum 100 cells per request")
            result = self.service.request_cells(cells)
            self._send_json(202, result)
        except (ValueError, TypeError, json.JSONDecodeError) as exc:
            self._send_json(400, {"error": str(exc)})

    def log_message(self, fmt: str, *args) -> None:
        print("[road-local] " + fmt % args)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, default=DEFAULT_DB)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--tile-degrees", type=float, default=DEFAULT_DEGREES)
    parser.add_argument("--prefetch-ring", type=int, default=0)
    parser.add_argument("--delay", type=float, default=2.0)
    parser.add_argument("--segment-length", type=float, default=200.0)
    parser.add_argument("--endpoint", action="append", dest="endpoints")
    args = parser.parse_args()
    if not 0 < args.tile_degrees <= 1 or not 0 <= args.prefetch_ring <= 3:
        parser.error("invalid tile size or prefetch ring")
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")

    service = RoadTileService(
        args.database, args.tile_degrees, args.prefetch_ring, args.delay,
        args.segment_length, tuple(args.endpoints or DEFAULT_ENDPOINTS)
    )
    server = ThreadingHTTPServer(("127.0.0.1", args.port), RoadRequestHandler)
    server.service = service  # type: ignore[attr-defined]
    print(f"World local road bridge listening on http://127.0.0.1:{args.port}")
    print(f"SQLite database: {args.database.resolve()}")
    print("Press Ctrl+C to stop. This service is bound to localhost only.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping local road bridge.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
