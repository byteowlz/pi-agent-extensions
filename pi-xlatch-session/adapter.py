#!/usr/bin/python3
"""
xlatch -> pi session adapter.

Reads one xlatch JSON input document on stdin, forwards it to ONE pi session
over a private Unix domain socket, and writes one JSON result on stdout.

The target session is bound by --socket, which comes from the registered
manifest's fixed args. Shared content can never select a different session:
any "socket"/"session"/"slot" field in the input payload is ignored.

Shared files are written to the --dir directory (also fixed in the manifest,
never supplied by the phone) and only their resulting PATH is sent to the
session, so large payloads never cross the socket or enter the transcript.

Success returns a JSON result on stdout. Rejections also write a readable
error to stderr and exit nonzero so xlatch reports a failed job.
"""

import base64
import binascii
import errno
import fcntl
import json
import os
import re
import shutil
import socket
import sys
import time
import uuid

CONNECT_TIMEOUT_S = 5.0
REPLY_TIMEOUT_S = 15.0
MAX_REPLY_BYTES = 64 * 1024
SAFE_CHARS = re.compile(r"[^A-Za-z0-9._-]")


def emit(doc):
    sys.stdout.write(json.dumps(doc))
    sys.stdout.flush()
    if doc.get("ok") is False:
        sys.stderr.write(str(doc.get("text") or "pi bridge rejected the share") + "\n")
        raise SystemExit(1)
    raise SystemExit(0)


def parse_args(argv):
    # Fixed manifest args only: --socket <abs path> [--dir <abs path>]
    opts = {"socket": None, "dir": None}
    rest = argv[1:]
    while rest:
        flag = rest.pop(0)
        key = flag[2:] if flag.startswith("--") else None
        if key not in opts or not rest:
            emit({"ok": False, "text": "pi bridge: adapter misconfigured (bad arguments)."})
        opts[key] = rest.pop(0)
    if not opts["socket"] or not opts["socket"].startswith("/"):
        emit({"ok": False, "text": "pi bridge: adapter misconfigured (socket path must be absolute)."})
    if opts["dir"] is not None and not opts["dir"].startswith("/"):
        emit({"ok": False, "text": "pi bridge: adapter misconfigured (dir must be absolute)."})
    return opts


def safe_basename(name):
    """Derive a filename the phone cannot use to escape the destination dir."""
    base = os.path.basename(str(name or "").replace("\\", "/").strip())
    base = SAFE_CHARS.sub("_", base).lstrip(".")
    if not base or base in (".", ".."):
        base = "shared"
    stem, ext = os.path.splitext(base)
    return (stem[:80] or "shared") + ext[:16]


def save_file(directory, name, data_b64):
    try:
        blob = base64.b64decode(data_b64 or "", validate=True)
    except (binascii.Error, ValueError):
        emit({"ok": False, "text": "pi bridge: shared file was not valid base64."})
    if not blob:
        emit({"ok": False, "text": "pi bridge: shared file was empty."})
    return write_file(directory, name, blob=blob)


def write_file(directory, name, blob=None, source=None):
    try:
        os.makedirs(directory, mode=0o700, exist_ok=True)
    except OSError:
        emit({"ok": False, "text": "pi bridge: cannot create the destination directory."})

    base = safe_basename(name)
    stem, ext = os.path.splitext(base)
    # Never overwrite an existing file; O_EXCL also closes the race.
    for attempt in range(500):
        candidate = os.path.join(directory, base if attempt == 0 else f"{stem}-{attempt}{ext}")
        try:
            fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            continue
        except OSError as exc:
            if exc.errno == errno.EACCES:
                emit({"ok": False, "text": "pi bridge: permission denied writing the shared file."})
            emit({"ok": False, "text": "pi bridge: could not write the shared file."})
        try:
            with os.fdopen(fd, "wb") as destination:
                if source is not None:
                    with open(source, "rb") as incoming:
                        shutil.copyfileobj(incoming, destination, length=1024 * 1024)
                else:
                    destination.write(blob)
                destination.flush()
                os.fsync(destination.fileno())
            return candidate, os.path.getsize(candidate)
        except OSError:
            try:
                os.unlink(candidate)
            except OSError:
                pass
            emit({"ok": False, "text": "pi bridge: could not copy the shared file."})
    emit({"ok": False, "text": "pi bridge: too many name collisions in the destination directory."})


def copy_file(directory, name, source):
    if not isinstance(source, str) or not os.path.isabs(source):
        emit({"ok": False, "text": "pi bridge: executor did not provide a valid file path."})
    if not os.path.isfile(source):
        emit({"ok": False, "text": "pi bridge: uploaded file is no longer available."})
    return write_file(directory, name, source=source)


def read_input():
    raw = sys.stdin.buffer.read()
    if not raw:
        emit({"ok": False, "text": "pi bridge: no input received."})
    try:
        doc = json.loads(raw.decode("utf-8"))
    except Exception:
        emit({"ok": False, "text": "pi bridge: input was not valid JSON."})
    if not isinstance(doc, dict):
        emit({"ok": False, "text": "pi bridge: input must be a JSON object."})
    return doc


def build_payload(doc, directory):
    """Keep only the fields the session is allowed to see.

    A file may arrive with accompanying text (a note the user typed in the
    app). Both are forwarded; the file is never dropped in favour of the note.
    """
    mime = doc.get("mime_type")
    text = doc.get("text")
    file_obj = doc.get("file")

    note = text.strip() if isinstance(text, str) and text.strip() else None
    payload = {"mime_type": mime if isinstance(mime, str) else None}

    if isinstance(file_obj, dict):
        if not directory:
            emit({"ok": False, "text": "pi bridge: this action is not configured to accept files."})
        if isinstance(file_obj.get("path"), str):
            path, size = copy_file(directory, file_obj.get("name"), file_obj.get("path"))
        else:
            path, size = save_file(directory, file_obj.get("name"), file_obj.get("data_base64"))
        fmime = file_obj.get("mime_type")
        payload["kind"] = "file"
        payload["path"] = path
        payload["name"] = os.path.basename(path)
        payload["bytes"] = size
        payload["file_mime_type"] = fmime if isinstance(fmime, str) else mime
        payload["note"] = note
        return payload

    if note:
        payload["kind"] = "text"
        payload["text"] = note
        return payload

    emit({"ok": False, "text": "pi bridge: nothing shareable in input (expected text or file)."})


def durable_payload(sock_path, doc, directory):
    """An installed listener binds the mailbox; callers cannot choose its owner."""
    owner = sock_path + ".owner.json"
    if not os.path.exists(owner):
        return None, None
    with open(owner, encoding="utf-8") as source:
        session_id = json.load(source).get("session_id")
    if not isinstance(session_id, str) or not session_id:
        raise ValueError("Mailbox has no session owner")
    mailbox = sock_path + ".mailbox"
    os.makedirs(mailbox, mode=0o700, exist_ok=True)
    lock_fd = os.open(os.path.join(mailbox, ".lock"), os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(lock_fd, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if len([name for name in os.listdir(mailbox) if name.endswith(".json")]) >= 50:
            raise ValueError("50 shares are already waiting; resume the receiving Pi session first")
        payload = build_payload(doc, directory)
        delivery_id = uuid.uuid4().hex
        payload.update(mailbox_id=delivery_id, mailbox_session=session_id)
        record = json.dumps({"id": delivery_id, "session_id": session_id, "created_at": time.time(), "payload": payload}).encode("utf-8")
        if len(record) > 512 * 1024:
            raise ValueError("Mailbox message exceeds 512 KiB")
        final = os.path.join(mailbox, delivery_id + ".json")
        temporary = final + ".tmp"
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "wb") as target:
                target.write(record)
                target.flush()
                os.fsync(target.fileno())
            os.replace(temporary, final)
            directory_fd = os.open(mailbox, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return payload, final


def queued(record):
    if record and not os.path.exists(record):
        emit({"ok": True, "delivery": "immediate", "text": "Accepted by the receiving Pi session."})
    if record:
        emit({"ok": True, "delivery": "parked", "text": "Saved on the server for the original Pi session. It will be delivered when that session resumes."})


def fail(record, message):
    queued(record)
    emit({"ok": False, "text": message})


def connect_session(sock_path, record):
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.settimeout(CONNECT_TIMEOUT_S)
    try:
        connection.connect(sock_path)
        return connection
    except (FileNotFoundError, ConnectionRefusedError):
        fail(record, "pi session is not connected. In the target pi session run /xlatch and choose Connect.")
    except PermissionError:
        fail(record, "pi bridge: permission denied on the session socket.")
    except OSError as exc:
        fail(record, f"pi bridge: cannot reach the session socket ({exc.__class__.__name__}).")


def receive_reply(connection, payload, record):
    try:
        connection.settimeout(REPLY_TIMEOUT_S)
        connection.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        chunks = bytearray()
        while b"\n" not in chunks and len(chunks) < MAX_REPLY_BYTES:
            chunk = connection.recv(4096)
            if not chunk:
                break
            chunks.extend(chunk)
    except socket.timeout:
        fail(record, "pi session did not acknowledge in time.")
    except OSError as exc:
        fail(record, f"pi bridge: transport error ({exc.__class__.__name__}).")
    finally:
        connection.close()
    return checked_reply(bytes(chunks).split(b"\n", 1)[0], record)


def checked_reply(line, record):
    if not line.strip():
        fail(record, "pi session closed the connection without acknowledging.")
    try:
        reply = json.loads(line)
    except (ValueError, UnicodeError):
        fail(record, "pi session sent a malformed acknowledgment.")
    if not isinstance(reply, dict):
        fail(record, "pi session sent an invalid acknowledgment.")
    if not reply.get("ok"):
        fail(record, str(reply.get("error") or reply.get("text") or "pi session rejected the content."))
    return reply


def finish_record(record):
    try:
        os.unlink(record)
    except FileNotFoundError:
        # The receiving extension normally removes it before acknowledging.
        return


def main():
    opts = parse_args(sys.argv)
    doc = read_input()
    try:
        payload, record = durable_payload(opts["socket"], doc, opts["dir"])
    except ValueError as exc:
        emit({"ok": False, "text": f"pi bridge: could not save to the session mailbox ({exc})."})
    except OSError:
        emit({"ok": False, "text": "pi bridge: mailbox storage is unavailable. Check server storage and permissions."})
    connection = connect_session(opts["socket"], record)
    if payload is None:
        payload = build_payload(doc, opts["dir"])
    reply = receive_reply(connection, payload, record)
    if record and reply.get("delivery") != "parked":
        finish_record(record)
    emit({
        "ok": True,
        "text": str(reply.get("text") or "Delivered to pi."),
        "session": str(reply.get("session") or ""),
        "delivery": str(reply.get("delivery") or ""),
    })


if __name__ == "__main__":
    main()
