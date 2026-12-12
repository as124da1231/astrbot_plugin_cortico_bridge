"""Convert AstrBot and OneBot chains to the same bounded, ordered wire format."""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass, field
import json
import mimetypes
from pathlib import Path
import re
from urllib.parse import parse_qsl, urlsplit
from urllib.request import url2pathname


LABELS = {
    "plain": "文字", "image": "图片", "record": "语音", "video": "视频",
    "file": "文件", "face": "表情", "at": "提及", "node": "转发条目",
    "nodes": "合并转发", "poke": "戳一戳", "reply": "引用", "forward": "合并转发",
    "rps": "猜拳", "dice": "骰子", "shake": "抖动", "share": "链接分享",
    "contact": "联系人分享", "location": "位置", "music": "音乐",
    "actionrow": "按钮行", "button": "按钮", "buttoninteraction": "按钮点击",
    "json": "卡片", "unknown": "未知组件",
}
MAX_DEPTH = 5
MAX_SEGMENTS = 120
MAX_COMPONENT_PATH = 24
MAX_COMPONENT_TEXT = 24_000
MAX_COMPONENT_FILES = 8
MAX_COMPONENT_FILE_BYTES = 6 * 1024 * 1024
READ_COMPONENT_TOOL = "cortico_read_message_component"
_FILE_ID = re.compile(r"[a-zA-Z0-9_+=./-]{1,512}")
_LINK_CREDENTIALS = {
    "auth", "authorization", "access_token", "api_key", "apikey", "ex", "hm", "key",
    "password", "rkey", "sig", "signature", "skey", "token", "x-cos-security-token",
}

@dataclass(slots=True)
class ComponentReceipt:
    text: str
    images: list[dict] = field(default_factory=list)
    audio: dict[str, str] | None = None
    files: list[dict[str, str]] = field(default_factory=list)
    media_limit: int = 2


@dataclass(slots=True)
class AttachmentSource:
    component: object | None = None
    resource_id: str = ""
    bus_id: int | None = None
    hosted_url: str = ""


@dataclass(slots=True)
class ComponentPage:
    segments: list[dict]
    total: int
    media: dict[int, str | AttachmentSource]
    origins: dict[int, str] = field(default_factory=dict)
    settings: dict | None = None


# Wire keys map to the field names used by typed components and raw OneBot segments.
_FIELDS = {
    "plain": {"text": ("text",)},
    "face": {"id": ("id",), "name": ("name",)},
    "at": {"id": ("qq", "id"), "name": ("name",)},
    "file": {"name": ("name", "file_name"), "size": ("size", "file_size")},
    "record": {"text": ("text",), "duration": ("duration",)},
    "video": {"name": ("name", "file_name"), "duration": ("duration",), "size": ("size", "file_size")},
    "image": {"summary": ("summary",), "width": ("width",), "height": ("height",)},
    "reply": {
        "id": ("id", "message_id"), "name": ("sender_nickname",),
        "sender": ("sender_id", "qq"), "time": ("time",), "text": ("message_str", "text"),
    },
    "node": {"id": ("id", "message_id"), "name": ("name", "nickname"), "sender": ("uin", "user_id"), "time": ("time",)},
    "forward": {"id": ("id", "message_id")},
    "poke": {"id": ("id",), "target": ("qq", "target_id"), "kind": ("_type", "type")},
    "rps": {"result": ("result", "value")},
    "dice": {"result": ("result", "value")},
    "share": {"cover": ("image",), "title": ("title",), "text": ("content",), "url": ("url",)},
    "contact": {"id": ("id",), "kind": ("_type", "type"), "name": ("name",)},
    "location": {"lat": ("lat",), "lon": ("lon",), "title": ("title",), "text": ("content",)},
    "music": {"cover": ("image",), "audio": ("audio",), "id": ("id",), "kind": ("_type", "type"), "title": ("title",), "text": ("content",), "url": ("url",)},
    "actionrow": {"text": ("fallback_text",)},
    "button": {"title": ("label",), "style": ("style",)},
    "buttoninteraction": {"id": ("source_message_id",)},
    "unknown": {"text": ("text", "summary", "alt"), "id": ("id", "emoji_id")},
}


# Values are persisted by AstrBot. The same schema supplies validation and the console controls.
COMPONENT_OPTIONS = {
    "text_limit": {"label": "单个组件正文", "min": 1, "max": MAX_COMPONENT_TEXT, "default": 1600, "unlimited": True},
    "page_size": {"label": "每页最多条目", "min": 1, "max": 120, "default": 8},
    "scan_depth": {"label": "自动展开层数", "min": 1, "max": MAX_COMPONENT_PATH, "default": 5, "unlimited": True},
    "scan_limit": {"label": "自动检查组件数", "min": 1, "max": 2_147_483_647, "default": 256, "unlimited": True},
    "media_count": {"label": "每批原件数量", "min": 0, "max": MAX_COMPONENT_FILES, "default": 2},
    "media_mib": {"label": "每批原件总大小", "min": 1, "max": MAX_COMPONENT_FILE_BYTES // (1024 * 1024), "default": 6},
}
COMPONENT_DEFAULTS = {key: spec["default"] for key, spec in COMPONENT_OPTIONS.items()} | {"summary_only": []}
# Keep identifiers needed for routing a reference and media handles in either display mode.
SUMMARY_FIELDS = {"plain": ("text",), "json": ("app", "title", "forward_id"),
    "at": ("id", "name"), "reply": ("id", "text"), "node": ("id", "name"), "forward": ("id",),
    "image": ("summary",), "record": ("text",), "music": ("title", "id"), "share": ("title",),
    "file": ("name",), "video": ("name",), "button": ("title",), "actionrow": ("text",),
    "buttoninteraction": ("id",), "unknown": ("kind", "text"), "face": ("id",), "poke": ("target",),
    "rps": ("result",), "dice": ("result",), "contact": ("id",), "location": ("title",)}

def component_fields(kind):
    if kind == "json":
        return ["app", "title", "text", "url", "cover", "forward_id"]
    keys = list(_FIELDS.get(kind, {}))
    if kind == "unknown":
        keys.append("kind")
    return keys

def validated_component_settings(value):
    if not isinstance(value, dict) or set(value) != set(COMPONENT_DEFAULTS):
        raise ValueError("组件配置字段不完整，请刷新后重试。")
    for key, rule in COMPONENT_OPTIONS.items():
        item = value[key]
        if item is None and rule.get("unlimited"):
            continue
        if type(item) is not int or not rule["min"] <= item <= rule["max"]:
            raise ValueError(f'{rule["label"]}须填写 {rule["min"]} 至 {rule["max"]} 的整数。')
    kinds = value["summary_only"]
    if not isinstance(kinds, list) or any(not isinstance(k, str) or k not in LABELS for k in kinds):
        raise ValueError("包含无效的组件类型。")
    return {**value, "summary_only": sorted(set(kinds))}


def _read(obj, key):
    reader = getattr(obj, "get", None)
    return reader(key) if callable(reader) else getattr(obj, key, None)


def _scalar(value, limit=320):
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        return ""
    return str(value)[:limit]


def _first(obj, *names, limit=320):
    for name in names:
        value = _scalar(_read(obj, name), limit)
        if value:
            return value
    return ""


def _safe_link(value):
    try:
        url = urlsplit(value)
        if url.scheme not in ("https", "http") or not url.hostname or url.username or url.password:
            return ""
        if (attachment_url(value, "qq") or attachment_url(value, "discord")
                or url.hostname == "api.telegram.org" and url.path.startswith("/file/bot")):
            return ""
        pairs = parse_qsl(url.query, keep_blank_values=True, max_num_fields=32)
        if any(key.lower() in _LINK_CREDENTIALS or key.lower().startswith(("x-amz-", "x-goog-"))
               for key, _ in pairs):
            return url._replace(query="", fragment="").geturl()
        return value
    except ValueError:
        return ""


def attachment_name(value):
    if not isinstance(value, str) or "://" in value or value.lower().startswith(("base64:", "data:")):
        return ""
    name = "".join(char for char in value.replace("\\", "/").rsplit("/", 1)[-1]
                   if char.isprintable() and char not in '<>:"|?*').strip(" .")
    return name[:160]


def _attachment_source(kind, item, data, onebot_files, hosted):
    if not isinstance(item, dict):
        # Only host-defined typed media expose these native resolution methods.
        try:
            from astrbot.api import message_components
        except ImportError:
            return None
        cls = getattr(message_components, {"file": "File", "video": "Video"}.get(kind, ""), None)
        if cls is not None and isinstance(item, cls):
            return AttachmentSource(component=item)
    if onebot_files and kind == "file" and isinstance(item, dict):
        resource = _read(data, "file_id")
        if isinstance(resource, str) and _FILE_ID.fullmatch(resource) and ".." not in resource.split("/"):
            bus_id = _read(data, "busid")
            return AttachmentSource(resource_id=resource, bus_id=bus_id if type(bus_id) is int else None)
    if onebot_files and hosted and isinstance(item, dict) and (url := attachment_url(_read(data, "url"), "qq")):
        return AttachmentSource(hosted_url=url)
    return None


def _card_fields(raw, text_limit=1600):
    if isinstance(raw, str) and len(raw) <= 64_000:
        try:
            raw = json.loads(raw)
        except ValueError:
            return {}
    if not isinstance(raw, dict):
        return {}
    slots = [raw]
    meta = raw.get("meta")
    if isinstance(meta, dict):
        slots.extend(value for value in list(meta.values())[:12] if isinstance(value, dict))
    fields = {}
    for slot in slots:
        for key, names in {
            "app": ("app", "view"), "title": ("title", "prompt"),
            "cover": ("preview", "image"), "text": ("desc", "description", "summary"), "url": ("jumpUrl", "qqdocurl", "url"),
        }.items():
            value = _first(slot, *names, limit=text_limit if key == "text" else 320)
            if key in ("url", "audio", "cover"):
                value = _safe_link(value)
            if value:
                fields.setdefault(key, value)
    if raw.get("app") == "com.tencent.multimsg":
        detail = meta.get("detail") if isinstance(meta, dict) else None
        if isinstance(detail, dict):
            fields["forward_id"] = _first(detail, "resid")
    return fields


def _nodes(value):
    if not isinstance(value, list):
        return []
    return [
        row if isinstance(row, dict) and row.get("type") == "node" else {
            "type": "node",
            "data": {
                "name": _first(_read(row, "sender"), "card", "nickname") or _first(row, "name", "nickname"),
                "uin": _first(_read(row, "sender"), "user_id") or _first(row, "uin", "user_id"),
                "id": _first(row, "message_id", "id"),
                "time": _read(row, "time"),
                "content": _read(row, "content") or _read(row, "message") or _read(row, "raw_message"),
            },
        }
        for row in value
    ]


def normalize_segments(
    chain, media_text=None, *, limit=MAX_SEGMENTS, quoted_images=None,
    quoted_records=None, deferred_media=None, onebot_files=False, origins=None, hosted_nodes=False, settings=None,
):
    policy = settings or COMPONENT_DEFAULTS
    text_limit = policy["text_limit"] or MAX_COMPONENT_TEXT
    remaining = limit
    direct_images = sum(type(item).__name__ == "Image" for item in chain) if quoted_images is not None else 0

    def visit(items, depth, inside_reply=False):
        nonlocal remaining
        if not isinstance(items, (list, tuple)) or depth > MAX_DEPTH:
            return []
        output = []
        image_slot = 0
        for index, item in enumerate(items):
            if remaining == 0:
                break
            remaining -= 1
            raw_type = _read(item, "type")
            raw_type = getattr(raw_type, "value", raw_type)
            name = (_scalar(raw_type, 48) or type(item).__name__).lower()
            kind = {
                "text": "plain", "atall": "at", "markdown": "plain", "voice": "record", "ptt": "record",
            }.get(name, name)
            data = item.get("data", item) if isinstance(item, dict) else item
            original = kind
            if kind not in LABELS:
                kind = "unknown"
            fields = {}
            for key, keys in _FIELDS.get(kind, {}).items():
                value = _first(data, *keys, limit=text_limit if key == "text" else 320)
                if key in ("url", "audio", "cover"):
                    value = _safe_link(value)
                if kind in ("file", "video") and key == "name":
                    if not value and isinstance(item, dict) and kind == "file":
                        value = _first(data, "file")
                    value = attachment_name(value)
                if value:
                    fields[key] = value
            if original != kind:
                fields["kind"] = original[:48]
            if name == "markdown":
                fields["text"] = _first(data, "markdown", "content", "text", limit=text_limit)
            if kind == "json":
                fields = _card_fields(_read(data, "data") or data, text_limit)
            if kind == "at" and name == "atall":
                fields.setdefault("id", "all")
            if depth == 0 and kind in ("record", "image") and media_text and media_text.get(index):
                fields["text"] = media_text[index][:text_limit]
            if kind in policy["summary_only"]:
                fields = {key: value for key, value in fields.items() if key in SUMMARY_FIELDS.get(kind, ())}
            if kind in ("image", "record"):
                fields["media_state"] = "described" if kind == "record" and fields.get("text") else "unavailable"
            elif kind in ("file", "video", "music"):
                fields["media_state"] = "metadata"
            if depth == 0 and kind == "image":
                fields["slot"] = str(image_slot)
                image_slot += 1
            elif inside_reply and kind == "image" and quoted_images is not None and type(item).__name__ == "Image":
                fields["slot"] = str(direct_images + len(quoted_images))
                quoted_images.append(item)
            child_key = {"actionrow": "buttons", "reply": "chain", "node": "content", "nodes": "nodes", "forward": "content"}.get(kind)
            nested = _read(data, child_key) if child_key else None
            if not nested and kind == "node":
                nested = _read(data, "message")
            if kind == "actionrow" and isinstance(nested, list):
                nested = [({"type": "button", "data": child} if isinstance(child, dict) and "type" not in child else child)
                          for child in nested]
            if kind == "forward" and isinstance(nested, list):
                nested = _nodes(nested)
            if isinstance(nested, str) and kind == "node":
                nested = [{"type": "text", "data": {"text": nested}}]
            children = visit(nested, depth + 1, kind == "reply") if isinstance(nested, (list, tuple)) else []
            segment = {"type": kind, "fields": fields}
            if origins is not None and (reference := fields.get("id")) and (
                kind == "reply" and not isinstance(item, dict) and children
                or kind == "node" and hosted_nodes and depth == 0
            ):
                origins[id(segment)] = reference
            if inside_reply and kind == "record" and quoted_records is not None and type(item).__name__ == "Record":
                quoted_records.append((fields, item))
            if deferred_media is not None and (kind == "record" or kind == "image" and fields["media_state"] != "described"):
                url = qq_media_url(_read(data, "url"))
                if not url and kind == "record":
                    url = qq_media_url(_read(data, "file"))
                if url:
                    deferred_media[id(segment)] = url
                    if fields["media_state"] != "described":
                        fields["media_state"] = "deferred"
            if deferred_media is not None and kind in ("file", "video"):
                source = _attachment_source(kind, item, data, onebot_files, hosted_nodes)
                if source is not None:
                    deferred_media[id(segment)] = source
                    fields["media_state"] = "deferred"
            if children:
                segment["children"] = children
            if isinstance(nested, (list, tuple)) and len(children) < len(nested):
                segment["truncated"] = True
            output.append(segment)
        return output

    return visit(chain, 0)


def event_segments(
    event, raw, media_text=None, quoted_images=None, quoted_records=None, deferred_media=None, *,
    onebot_files=False, origins=None, settings=None,
):
    chain = event.get_messages() or []
    typed = normalize_segments(
        chain, media_text, quoted_images=quoted_images, quoted_records=quoted_records,
        deferred_media=deferred_media, origins=origins, settings=settings,
    )
    original = _read(raw, "message")
    if not isinstance(original, list) or not original:
        return typed
    ordered = normalize_segments(original, deferred_media=deferred_media, onebot_files=onebot_files, settings=settings)
    # The adapter enriches quotes and mentions, but can drop failed files or merge
    # adjacent text. Raw order plus ID-based enrichment preserves both histories.
    enhanced = {
        (part["type"], part["fields"].get("id")): part
        for part in typed
        if part["type"] in ("reply", "at") and part["fields"].get("id")
    }
    for part in ordered:
        match = enhanced.get((part["type"], part["fields"].get("id")))
        if match:
            part["fields"].update(match["fields"])
            if "children" in match:
                part["children"] = match["children"]
            if match.get("truncated"):
                part["truncated"] = True
            if origins is not None and id(match) in origins:
                origins[id(part)] = origins[id(match)]
    for kind, keys in (("image", ("slot", "text")), ("record", ("text",))):
        targets = [part for part in ordered if part["type"] == kind]
        sources = [part for part in typed if part["type"] == kind]
        if len(targets) == len(sources):
            for target, source in zip(targets, sources, strict=True):
                for key in keys:
                    if value := source["fields"].get(key):
                        target["fields"][key] = value
                if kind == "record" and target["fields"].get("text"):
                    target["fields"]["media_state"] = "described"
                if kind == "record" and deferred_media is not None:
                    if url := deferred_media.get(id(source)):
                        deferred_media.setdefault(id(target), url)
                        if not target["fields"].get("text"):
                            target["fields"]["media_state"] = "deferred"
        elif kind == "image":
            for target in targets:
                target["fields"].pop("slot", None)
    for kind in ("file", "video"):
        targets = [part for part in ordered if part["type"] == kind]
        sources = [part for part in typed if part["type"] == kind]
        for target, source in zip(targets, sources, strict=True) if len(targets) == len(sources) else ():
            name = target["fields"].get("name")
            source_name = source["fields"].get("name")
            if name and source_name and name != source_name:
                continue
            if source_name:
                target["fields"].setdefault("name", source_name)
            if deferred_media is not None and id(source) in deferred_media:
                deferred_media[id(target)] = deferred_media[id(source)]
                target["fields"]["media_state"] = "deferred"
    live = set()
    nodes = ordered.copy()
    while nodes:
        node = nodes.pop()
        live.add(id(node))
        nodes.extend(node.get("children", ()))
    for index in (deferred_media, origins):
        if index is not None:
            for key in index.keys() - live:
                del index[key]
    return ordered


def forward_id(segment):
    fields = segment["fields"]
    if segment["type"] == "forward":
        return fields.get("id")
    if segment["type"] == "json":
        return fields.get("forward_id")
    return None


def annotate_images(segments, images, failures, marks, *, enabled=True):
    failed = {item["index"] for item in failures}
    by_slot = {
        slot: index
        for index, slot in enumerate(i for i in range(len(marks)) if i not in failed)
        if index < len(images)
    }
    for segment in segments:
        _annotate_image_tree(segment, marks, by_slot, enabled)


def _annotate_image_tree(segment, marks, by_slot, enabled):
    fields = segment["fields"]
    slot = fields.get("slot")
    if slot is not None:
        slot = int(slot)
        if slot < len(marks) and marks[slot]:
            fields["text"] = marks[slot]
        if not enabled:
            fields["media_state"] = "disabled"
        elif fields.get("text", "").startswith("[图片："):
            fields["media_state"] = "described"
        if slot in by_slot:
            fields["attachment"] = str(by_slot[slot])
            fields["media_state"] = "attached"
    for child in segment.get("children", []):
        _annotate_image_tree(child, marks, by_slot, enabled)


def qq_media_url(value):
    """Only transport media from QQ CDN endpoints supplied by OneBot."""
    if not isinstance(value, str) or len(value) > 4096:
        return ""
    try:
        parsed = urlsplit(value)
        host = parsed.hostname or ""
        known = host == "multimedia.nt.qq.com.cn" or host.endswith(".qpic.cn") or host.endswith(".gtimg.cn")
        if parsed.scheme == "https" and known and not parsed.username and not parsed.password and parsed.port in (None, 443):
            return value
    except ValueError:
        pass
    return ""


def attachment_url(value, channel):
    if not isinstance(value, str) or len(value) > 4096:
        return ""
    try:
        url = urlsplit(value)
        if url.scheme != "https" or url.username or url.password or url.port not in (None, 443):
            return ""
    except ValueError:
        return ""
    host = url.hostname
    if channel == "qq":
        if qq_media_url(value) or host == "grouptalk.c2c.qq.com":
            return value
        if host and re.fullmatch(r"gftn(?:-https)?[a-z0-9-]*\.qq\.com", host):
            return value
    if (channel == "discord" and host in ("cdn.discordapp.com", "media.discordapp.net")
            and url.path.startswith(("/attachments/", "/ephemeral-attachments/"))):
        return value
    if channel == "telegram" and host == "api.telegram.org" and url.path.startswith("/file/bot"):
        return value
    return ""


async def download_qq_media(url, max_bytes):
    if not qq_media_url(url):
        raise ValueError("Unsupported media URL")
    return await _download_media(url, max_bytes)


async def _download_media(url, max_bytes):
    """Read a bounded CDN response without forwarding credentials or redirects."""
    import aiohttp

    async with aiohttp.ClientSession(
        timeout=aiohttp.ClientTimeout(total=8), auto_decompress=False,
        headers={"Accept-Encoding": "identity"},
    ) as session:
        async with session.get(url, allow_redirects=False) as response:
            if (response.status != 200 or (response.content_length or 0) > max_bytes
                    or response.headers.get("Content-Encoding", "").lower() not in ("", "identity")):
                raise ValueError("Media is unavailable or too large")
            data = bytearray()
            async for chunk in response.content.iter_chunked(64 * 1024):
                if len(data) + len(chunk) > max_bytes:
                    raise ValueError("Media is too large")
                data.extend(chunk)
            if not data:
                raise ValueError("Media is empty")
            return bytes(data)


def _local_attachment(value, max_bytes):
    if not isinstance(value, str) or not value or len(value) > 4096:
        return None
    if value.startswith("file://"):
        uri = urlsplit(value)
        if uri.netloc or uri.query or uri.fragment:
            return None
        value = url2pathname(uri.path)
    if "://" in value or not Path(value).is_absolute() or Path(value).drive.startswith("\\\\"):
        return None
    from astrbot.core.utils.astrbot_path import get_astrbot_temp_path

    resolved = Path(value).resolve()
    archive = Path(get_astrbot_temp_path()).resolve()
    if not resolved.is_relative_to(archive) or not resolved.is_file():
        return None
    if resolved.stat().st_size > max_bytes:
        raise ValueError("Media is too large")
    with resolved.open("rb") as handle:
        data = handle.read(max_bytes + 1)
    if not data or len(data) > max_bytes:
        raise ValueError("Media is empty or too large")
    return data


async def _onebot_resource_url(attachment, source, kind, conv_id):
    if not hasattr(source, "bot"):
        return ""
    routing = {"self_id": int(self_id)} if (self_id := str(source.get_self_id())).isdigit() else {}
    if kind == "group" and conv_id.isdigit():
        action = "get_group_file_url"
        routing["group_id"] = int(conv_id)
        if attachment.bus_id is not None:
            routing["busid"] = attachment.bus_id
    elif kind == "private" and (sender := str(source.get_sender_id())).isdigit():
        action = "get_private_file_url"
        routing["user_id"] = int(sender)
    else:
        return ""
    result = await asyncio.wait_for(
        source.bot.call_action(action, file_id=attachment.resource_id, **routing), timeout=4,
    )
    if not isinstance(result, dict) or result.get("status") == "failed":
        return ""
    result = result.get("data", result)
    return attachment_url(_read(result, "url"), "qq")


async def attachment_bytes(attachment, source, channel, kind, conv_id, max_bytes):
    component = attachment.component
    if component is None:
        url = ""
        if channel == "qq":
            url = (attachment_url(attachment.hosted_url, channel) or
                   await _onebot_resource_url(attachment, source, kind, conv_id))
        if not url:
            raise ValueError("Adapter did not supply an attachment URL")
        return await _download_media(url, max_bytes)

    if callable(getattr(component, "get_file", None)):
        # Obtain the native reference without letting the helper read unbounded bytes.
        value = await asyncio.wait_for(component.get_file(allow_return_url=True), timeout=4)
        candidates = (getattr(component, "file_", None), value)
    else:
        # Video's path converter downloads remote content before enforcing our cap.
        candidates = (getattr(component, "path", None), getattr(component, "url", None),
                      getattr(component, "file", None))
    for value in candidates:
        if not isinstance(value, str) or not value:
            continue
        if value.startswith("base64://"):
            encoded = value[9:]
            if len(encoded) > 4 * ((max_bytes + 2) // 3):
                raise ValueError("Media is too large")
            data = base64.b64decode(encoded, validate=True)
            if not data or len(data) > max_bytes:
                raise ValueError("Media is empty or too large")
            return data
        if url := attachment_url(value, channel):
            return await _download_media(url, max_bytes)
        if data := await asyncio.to_thread(_local_attachment, value, max_bytes):
            return data
    raise ValueError("Adapter attachment does not have an authorized source")


def attachment_payload(kind, name, data):
    mime = ""
    if kind == "video":
        if len(data) >= 12 and data[4:8] == b"ftyp":
            mime = "video/quicktime" if data[8:12] == b"qt  " else "video/mp4"
        elif data.startswith(b"\x1a\x45\xdf\xa3"):
            mime = "video/webm" if b"webm" in data[:4096] else "video/x-matroska"
        elif data.startswith(b"RIFF") and data[8:12] == b"AVI ":
            mime = "video/x-msvideo"
    name = attachment_name(name)
    suffix = Path(name).suffix.lower()
    mime = mime or {".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv",
                    ".json": "application/json"}.get(suffix, "")
    mime = mime or (mimetypes.guess_type(name, strict=False)[0] if name else None) or "application/octet-stream"
    if not name:
        name = "视频" if kind == "video" else "文件"
        name += {"video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
                 "video/x-matroska": ".mkv", "video/x-msvideo": ".avi"}.get(mime, ".bin")
    return {"name": name, "mime": mime, "base64": base64.b64encode(data).decode("ascii")}


def audio_suffix(data):
    if data.startswith((b"#!SILK_V3", b"\x02#!SILK_V3")):
        return ".silk"
    if data.startswith(b"#!AMR"):
        return ".amr"
    if data.startswith(b"OggS"):
        return ".ogg"
    if data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        return ".wav"
    if data.startswith(b"ID3") or len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0:
        return ".mp3"
    return ""


async def fetch_forward(bot, reference, bot_id, settings=None):
    """Read a forward already present in an allowed message via its own bot."""
    routing = {"self_id": int(bot_id)} if str(bot_id).isdigit() else {}
    response = await asyncio.wait_for(
        bot.call_action("get_forward_msg", id=reference, message_id=reference, **routing),
        timeout=4,
    )
    if isinstance(response, dict):
        if response.get("status") == "failed":
            raise ValueError("adapter refused forward")
        response = response.get("data", response)
    if isinstance(response, dict):
        response = response.get("messages", response.get("message"))
    if not isinstance(response, list):
        raise ValueError("adapter returned no forward messages")
    # Normalize one node at a time so long first messages cannot eat later entries.
    media, origins = {}, {}
    segments = [normalize_segments([node], deferred_media=media, onebot_files=True,
                                   origins=origins, hosted_nodes=True, settings=settings)[0]
                for node in _nodes(response)]
    return ComponentPage(segments, len(response), media, origins)


def render_detail(segment, path=()):
    kind = segment["type"]
    fields = segment["fields"]
    ref = ".".join(map(str, path))
    prefix = f"{ref} " if ref else ""
    if kind == "plain":
        return prefix + fields.get("text", "")
    values = [
        f"{key}={value}" for key, value in fields.items()
        if key not in ("slot", "forward_id", "attachment", "media_state") and value not in ("", "0")
    ]
    head = prefix + f"[{LABELS[kind]}]" + (" " + " · ".join(values) if values else "")
    state = fields.get("media_state")
    if state == "deferred":
        head += "（打开此组件可读取媒体）"
    elif state == "metadata":
        head += "（仅有组件资料）"
    elif state == "disabled":
        head += "（媒体处理已关闭）"
    elif state == "unavailable" and not fields.get("text"):
        head += "（没有可读的媒体内容）"
    if kind == "forward" and not fields.get("id") and not segment.get("children"):
        head += "（QQ 没有提供可展开内容）"
    children = [
        render_detail(child, (*path, index) if path else ())
        for index, child in enumerate(segment.get("children", []), 1)
    ]
    if segment.get("truncated"):
        children.append("（部分内容超出读取上限）")
    return "\n".join([head, *children])
