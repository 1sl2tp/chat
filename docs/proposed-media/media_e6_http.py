"""E6 HTTP boundary candidate for trusted CHAT media owner. NOT DEPLOYED.
No DB/service credentials, public SQL grants or second writer in this module.
The host supplies an authenticated, least-privilege owner per request.
"""
import json
import re

MAX_REQUEST = 65536
TOKEN = re.compile(r"Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)")
def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result

def make_media_app(owner_factory, verify_image, finish_ticket, uuid_ok, allowed_origin):
    if not isinstance(allowed_origin, str) or not allowed_origin.startswith("https://") or allowed_origin.endswith("/"):
        raise ValueError("explicit HTTPS origin required")
    def app(environ, start_response):
        origin = environ.get("HTTP_ORIGIN", "")
        headers = [("Content-Type", "application/json; charset=utf-8"),
                   ("Cache-Control", "no-store"), ("Vary", "Origin"),
                   ("X-Content-Type-Options", "nosniff")]
        if origin == allowed_origin:
            headers += [("Access-Control-Allow-Origin", allowed_origin),
                        ("Access-Control-Allow-Methods", "POST, OPTIONS"),
                        ("Access-Control-Allow-Headers", "Authorization, Content-Type")]
        def reply(status, value):
            body = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            start_response(status, headers + [("Content-Length", str(len(body)))])
            return [body]
        if origin and origin != allowed_origin:
            return reply("403 Forbidden", {"ok": False, "code": "origin_denied"})
        path = environ.get("PATH_INFO")
        method = environ.get("REQUEST_METHOD")
        if path not in ("/media/prepare", "/media/finish") or environ.get("QUERY_STRING"):
            return reply("404 Not Found", {"ok": False, "code": "not_found"})
        if method == "OPTIONS" and origin == allowed_origin:
            return reply("200 OK", {"ok": True})
        if method != "POST":
            return reply("405 Method Not Allowed", {"ok": False, "code": "method_denied"})
        auth = TOKEN.fullmatch(environ.get("HTTP_AUTHORIZATION", ""))
        if auth is None or len(auth.group(1)) > 16384:
            return reply("401 Unauthorized", {"ok": False, "code": "authentication_required"})
        if environ.get("CONTENT_TYPE", "").split(";", 1)[0].strip().lower() != "application/json":
            return reply("415 Unsupported Media Type", {"ok": False, "code": "content_type"})
        try:
            raw_length = environ.get("CONTENT_LENGTH", "")
            if not raw_length.isascii() or not raw_length.isdecimal() or not 1 <= int(raw_length) <= MAX_REQUEST:
                raise ValueError("request size")
            raw = environ["wsgi.input"].read(int(raw_length))
            if len(raw) != int(raw_length):
                raise ValueError("truncated request")
            body = json.loads(raw, object_pairs_hook=unique_object)
            if not isinstance(body, dict):
                raise ValueError("request")
            credential = auth.group(1)
            owner = owner_factory()
            if path == "/media/finish":
                ack = finish_ticket(credential, body, owner, verify_image)
                return reply("200 OK", {"ok": True, "ack": ack})
            # Client submits image metadata only. Server derives canonical
            # account/path, order and ticket scope; no proof or actor accepted.
            if set(body) != {"room", "client_id", "body", "images"}:
                raise ValueError("fields")
            room, client, message, images = body["room"], body["client_id"], body["body"], body["images"]
            if (not uuid_ok(room) or not isinstance(client, str) or not client.startswith("0v:")
                    or not uuid_ok(client[3:]) or not isinstance(message, str)
                    or len(message) > 8000 or message != message.strip(" ")
                    or not isinstance(images, list) or not 1 <= len(images) <= 8):
                raise ValueError("manifest")
            scope = owner.authorize(credential, room)
            actor = scope["account"]
            if not uuid_ok(actor):
                raise PermissionError("scope")
            manifest, seen = [], set()
            for i, image in enumerate(images):
                if not isinstance(image, dict) or set(image) != {"id", "sha256", "size", "mime", "width", "height"}:
                    raise ValueError("image fields")
                aid, size, mime, w, h, digest = (image[k] for k in ("id","size","mime","width","height","sha256"))
                if (not uuid_ok(aid) or aid in seen or type(size) is not int or not 1 <= size <= 15728640
                        or mime not in ("image/jpeg","image/png") or type(w) is not int or type(h) is not int
                        or not 1 <= w <= 4096 or not 1 <= h <= 4096 or w*h > 4000000
                        or not isinstance(digest,str) or re.fullmatch(r"[0-9a-f]{64}",digest) is None):
                    raise ValueError("image")
                seen.add(aid)
                manifest.append(dict(id=aid,kind="image",storage_key="/".join((actor,room,aid)),
                    mime_type=mime,size_bytes=size,content_hash=digest,width_px=w,height_px=h,sort_index=i))
            reserved = owner.reserve_verified(credential, room, client, message, manifest)
            # Only exact immutable paths, state and expiry are exposed.
            return reply("200 OK", {"ok": True, "state": reserved["state"], "expires_at": reserved["expires_at"],
                "paths": [item["storage_key"] for item in manifest]})
        except PermissionError:
            return reply("403 Forbidden", {"ok": False, "code": "media_denied"})
        except (ValueError, TypeError, UnicodeError):
            return reply("400 Bad Request", {"ok": False, "code": "media_invalid"})
        except Exception:
            # Owner errors must not disclose SQL, keys, tokens or private paths.
            return reply("503 Service Unavailable", {"ok": False, "code": "media_unavailable"})
    return app
