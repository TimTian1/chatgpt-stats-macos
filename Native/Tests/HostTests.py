"""Run the released framing protocol in an isolated statistics directory."""

import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import uuid

ORIGIN = "chrome-extension://cobodbkcggbeeckejomloamffkpodcnd/"
SCOPE = "b" * 64


def frame(kind, **values):
    body = json.dumps({"type": kind, "version": 1, **values}).encode()
    return struct.pack("<I", len(body)) + body


def answers(raw):
    replies = []
    while raw:
        length, = struct.unpack("<I", raw[:4])
        replies.append(json.loads(raw[4 : 4 + length]))
        raw = raw[4 + length :]
    return replies


binary = sys.argv[1]
with tempfile.TemporaryDirectory(prefix="stats-native-") as temp:
    root = Path(temp) / "native-test-statistics"
    env = {**os.environ, "STATS_TEST_NATIVE_ROOT": str(root)}

    def call(frames, origin=ORIGIN, expected_exit=0):
        process = subprocess.run([binary, origin], input=b"".join(frames), capture_output=True, env=env, timeout=8)
        assert process.returncode == expected_exit, (process.returncode, process.stderr.decode())
        return answers(process.stdout)

    stamp = time.time_ns() // 1_000_000
    first = str(uuid.uuid4())
    message = {"id": "abc", "conversationId": "def", "createdAt": stamp, "mode": "Chat", "model": "test-model"}

    def begin(identifier, count, generated=stamp, scope=SCOPE):
        return frame("begin", snapshotId=identifier, scope=scope, generatedAt=generated, count=count,
                     state={"lastSuccessAt": stamp, "phase": "success"})

    def chunk(identifier, index, records):
        return frame("chunk", snapshotId=identifier, index=index, records=records)

    def commit(identifier, count, chunks):
        return frame("commit", snapshotId=identifier, count=count, chunks=chunks)

    assert call([begin(first, 1), chunk(first, 0, [message]), commit(first, 1, 1)])[-1]["ok"]
    path = root / "Snapshots" / (SCOPE + ".json")
    stored = path.read_bytes()
    assert json.loads(stored)["messages"] == [message]
    assert path.stat().st_mode & 0o777 == 0o600
    assert root.stat().st_mode & 0o777 == 0o700

    invalid = str(uuid.uuid4())
    extra = {**message, "token": "sensitive-synthetic-value"}
    assert call([begin(invalid, 1), chunk(invalid, 0, [extra])])[-1]["ok"] is False
    assert call([begin(invalid, 1), chunk(invalid, 9, [message])])[-1]["ok"] is False
    assert call([begin(invalid, 2), chunk(invalid, 0, [message, message])])[-1]["ok"] is False
    assert call([begin(invalid, 1), commit(invalid, 1, 1)])[-1]["ok"] is False
    assert call([begin(invalid, 1)])[-1]["ok"]  # Partial transmission ends without commit.
    assert call([begin(invalid, 0, stamp - 3000), commit(invalid, 0, 0)])[-1]["ok"] is False
    assert path.read_bytes() == stored
    assert not list(path.parent.glob(".partial-*"))

    second_scope = "c" * 64
    assert call([begin(invalid, 0, stamp + 1, scope=second_scope), commit(invalid, 0, 0)])[-1]["ok"]
    assert json.loads((path.parent / (second_scope + ".json")).read_bytes())["messages"] == []
    recent = str(uuid.uuid4())
    recent_state = {"phase": "error", "lastRecentCompletedAt": stamp, "lastRecentMissing": 2,
                    "lastError": "本轮有部分对话未能读取，已保存可用数据。",
                    "lastCoverage": {"normal": True, "archived": "empty", "projects": "included"},
                    "progress": {"list": "recent", "processed": 3, "total": None}}
    assert call([frame("begin", snapshotId=recent, scope=second_scope, generatedAt=stamp + 2,
                       count=0, state=recent_state), commit(recent, 0, 0)])[-1]["ok"]
    persisted = json.loads((path.parent / (second_scope + ".json")).read_bytes())["state"]
    assert persisted["lastRecentMissing"] == 2 and persisted["lastRecentCompletedAt"] == stamp
    assert persisted["progress"]["list"] == "recent"
    assert persisted["lastCoverage"]["archived"] == "empty"
    assert persisted["lastError"] == "本轮有部分对话未能读取，已保存可用数据。"
    assert call([frame("diagnostic", code="signed_out")])[-1]["ok"]
    assert json.loads((root / "diagnostic.json").read_bytes())["code"] == "signed_out"
    assert call([frame("poll")])[-1]["command"] is None

    command_id = str(uuid.uuid4())
    command_file = root / "command.json"
    command_file.write_text(json.dumps({"id": command_id, "kind": "full", "createdAt": stamp}))
    assert call([frame("poll")])[-1]["command"] == {"id": command_id, "kind": "full"}
    assert call([frame("ack", id=invalid)])[-1]["ok"] and command_file.exists()
    assert call([frame("ack", id=command_id)])[-1]["ok"] and not command_file.exists()
    assert call([frame("poll")], origin="chrome-extension://" + "a" * 32 + "/", expected_exit=2) == []
    assert call([struct.pack("<I", 512 * 1024 + 1)], expected_exit=1) == []
print("Swift native host: framing, rollback, account isolation, privacy and poll/ack verified.")
