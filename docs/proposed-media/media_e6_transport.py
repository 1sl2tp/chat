"""Private E6 server transport candidate, NOT DEPLOYED.

Owner adapters must be bound to verified Auth, private ticket transactions,
bounded Storage reads and the existing E5 writer. No public SQL, second
writer, client proof, client-selected bucket or service credentials in replies.
The injected verifier is the existing strict general_image_verify implementation.
"""
import re

MAX_BYTES = 15 * 1024 * 1024
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SHA = re.compile(r"[0-9a-f]{64}")
def uuid_ok(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None

def verify_ticket_bytes(account, room, manifest, owner, verify_image):
    if not uuid_ok(account) or not uuid_ok(room):
        raise ValueError("scope")
    if not isinstance(manifest, list) or not 1 <= len(manifest) <= 8:
        raise ValueError("count")
    proofs = []
    seen = set()
    for index, asset in enumerate(manifest):
        if not isinstance(asset, dict):
            raise ValueError("asset")
        aid = asset.get("id")
        if not uuid_ok(aid) or aid in seen:
            raise ValueError("asset identity")
        seen.add(aid)
        path = account + "/" + room + "/" + aid
        size = asset.get("size_bytes")
        width = asset.get("width_px")
        height = asset.get("height_px")
        digest = asset.get("content_hash")
        mime = asset.get("mime_type")
        if (asset.get("storage_key") != path or asset.get("kind") != "image"
                or type(asset.get("sort_index")) is not int or asset["sort_index"] != index
                or type(size) is not int or not 1 <= size <= MAX_BYTES
                or mime not in ("image/png", "image/jpeg")
                or not isinstance(digest, str) or not SHA.fullmatch(digest)
                or type(width) is not int or type(height) is not int
                or not 1 <= width <= 4096 or not 1 <= height <= 4096
                or width * height > 4000000):
            raise ValueError("manifest")
        before = owner.object_identity(path)
        if (not isinstance(before, dict) or not uuid_ok(before.get("object_id"))
                or not isinstance(before.get("object_version"), str)
                or before["object_version"] in ("", "pending")):
            raise PermissionError("object identity")
        # Owner must stream at most expected size + one byte; never read
        # an arbitrary object fully before checking the bounded length.
        actual = owner.read_bounded(path, size)
        if not isinstance(actual, bytes) or len(actual) != size:
            raise ValueError("size")
        verified = verify_image(actual, size, digest, mime)
        if (verified["width"], verified["height"]) != (width, height):
            raise ValueError("dimensions")
        if before != owner.object_identity(path):
            raise PermissionError("object changed")
        proofs.append(dict(before, **{key: asset[key] for key in
            ("storage_key", "content_hash", "size_bytes", "mime_type", "width_px", "height_px")}))
    return proofs

def finish_ticket(credential, request, owner, verify_image):
    # Request contains only room and key: body, manifest and proof always
    # come from private persisted ticket under current caller authority.
    if (not isinstance(credential, str) or not credential
            or not isinstance(request, dict) or set(request) != {"room", "client_id"}
            or not uuid_ok(request["room"]) or not isinstance(request["client_id"], str)
            or not request["client_id"].startswith("0v:")
            or not uuid_ok(request["client_id"][3:])):
        raise ValueError("request")
    room, client = request["room"], request["client_id"]
    scope = owner.authorize(credential, room)
    ticket = owner.read_ticket(scope, room, client)
    if (ticket["room"] != room or ticket["client_id"] != client
            or ticket["actor"] != scope["account"]):
        raise PermissionError("ticket scope")
    proof = None
    if ticket["proof"] is None:
        proof = verify_ticket_bytes(scope["account"], room, ticket["manifest"], owner, verify_image)
    # Owner reauthorizes and locks ticket, atomically records proof if
    # pending, then calls E5 canonical commit/replay in SAME transaction.
    # If another request committed first, E5 must still verify exact receipt.
    return owner.commit_verified(credential, room, client, proof)
