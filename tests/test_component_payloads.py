"""Scoped attachment retrieval and bounded component receipts."""

import base64
from importlib import import_module
import json
from pathlib import Path
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest import mock

from test_policy import FakeEvent, Plain, Reply, main_mod, make_bridge
from test_transport import _Ws, _server, bridge as transport


segments_mod = import_module(f"{main_mod.__package__}.message_segments")


class File:
    def __init__(self, name, file_="", url=""):
        self.name = name
        self.file_ = file_
        self.url = url
        self.get_file = mock.AsyncMock(return_value=url or file_)


class Video:
    def __init__(self, file):
        self.file = file


class ComponentPayloads(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        api = sys.modules["astrbot.api"]
        message_components = getattr(api, "message_components", ModuleType("astrbot.api.message_components"))
        self.enterContext(mock.patch.object(api, "message_components", message_components, create=True))
        self.enterContext(mock.patch.object(message_components, "File", File, create=True))
        self.enterContext(mock.patch.object(message_components, "Video", Video, create=True))
        self.astr = make_bridge()
        self.astr.server.capabilities.update(message_segments=True, component_files=True, component_media=True)

    async def read(self, event, path, **options):
        return await self.astr._read_message_component(
            {"message_id": str(event.message_obj.message_id), "path": path, **options},
            scope=event.unified_msg_origin,
        )

    async def test_native_file_uses_scoped_reference_and_preserves_only_the_basename(self):
        url = "https://grouptalk.c2c.qq.com/file?token=fixture"
        component = File(r"C:\private\report.txt", url=url)
        event = FakeEvent("", message_id="FileA", messages=[component], raw={
            "message": [{"type": "file", "data": {"name": "report.txt", "size": 4}}],
        })
        await self.astr._push_event(event)
        wire = json.dumps(self.astr.server.pushed[-1]["segments"])
        self.assertIn('"media_state": "deferred"', wire)
        self.assertNotIn("private", wire)
        self.assertNotIn(url, wire)
        component.get_file.assert_not_awaited()

        with mock.patch.object(segments_mod, "_download_media", new_callable=mock.AsyncMock, return_value=b"test") as download:
            ok, meta = await self.read(event, [1], include_media=False)
            self.assertTrue(ok)
            self.assertIn("report.txt", meta)
            download.assert_not_awaited()
            ok, result = await self.read(event, [1], include_media=True)
        self.assertTrue(ok)
        component.get_file.assert_awaited_once_with(allow_return_url=True)
        download.assert_awaited_once_with(url, segments_mod.MAX_COMPONENT_FILE_BYTES)
        self.assertEqual(result.files, [{"name": "report.txt", "mime": "text/plain", "base64": "dGVzdA=="}])
        self.assertNotIn("fixture", result.text)

    async def test_attachment_local_cache_is_bounded_to_astrbot_media(self):
        video_data = b"\x00\x00\x00\x10ftypisom0000"
        with tempfile.TemporaryDirectory() as sandbox:
            cache = Path(sandbox, "astrbot-media")
            cache.mkdir()
            clip = cache / "clip.mp4"
            clip.write_bytes(video_data)
            outside = Path(sandbox, "private.txt")
            outside.write_bytes(b"separate data")
            astrbot_path = ModuleType("astrbot.core.utils.astrbot_path")
            astrbot_path.get_astrbot_temp_path = lambda: str(cache)
            with mock.patch.dict(sys.modules, {astrbot_path.__name__: astrbot_path}):
                sources = [Video(clip.as_uri()), File("private.txt", file_=str(outside))]
                event = FakeEvent("", message_id="cache", messages=sources)
                await self.astr._push_event(event)
                _, good = await self.read(event, [1], include_media=True)
                _, bad = await self.read(event, [2], include_media=True)
        self.assertEqual(good.files[0]["mime"], "video/mp4")
        self.assertEqual(base64.b64decode(good.files[0]["base64"]), video_data)
        self.assertEqual(bad.files, [])
        self.assertNotIn(str(outside), bad.text)

    async def test_nested_reply_forward_resolves_only_the_visible_page_and_scope(self):
        quote = Reply("origin")
        quote.id = "origin"
        quote.chain = [
            {"type": "json", "data": {"data": {
                "app": "com.tencent.multimsg", "meta": {"detail": {"resid": "untrusted-card-id"}},
            }}},
        ]
        event = FakeEvent("", messages=[quote, Plain("看里面")], group_id="10001", message_id="outer")
        forward = {"messages": [
            {"message": [{"type": "file", "data": {"file": "a.txt", "file_id": "resource-a", "url": "http://127.0.0.1/a"}}]},
            {"message": [{"type": "file", "data": {"file": "b.txt", "file_id": "resource-b", "group_id": "88888"}}]},
            {"message": [{"type": "file", "data": {"file": "c.txt", "file_id": "resource-c"}}]},
        ]}
        hosted_url = "https://grouptalk.c2c.qq.com/file?auth=fixture"
        event.bot = SimpleNamespace(call_action=mock.AsyncMock(side_effect=[forward, {"url": hosted_url}, {"url": hosted_url}]))
        await self.astr._push_event(event)
        ok, _ = await self.astr._read_message_component(
            {"message_id": "outer", "path": [1], "include_media": True},
            scope="default:GroupMessage:700",
        )
        self.assertFalse(ok)
        event.bot.call_action.assert_not_awaited()
        with mock.patch.object(segments_mod, "_download_media", new_callable=mock.AsyncMock, side_effect=[b"a", b"b"]):
            ok, result = await self.read(event, [1], include_media=True)
        self.assertTrue(ok)
        self.assertEqual([item["name"] for item in result.files], ["a.txt", "b.txt"])
        event.bot.call_action.assert_has_awaits([
            mock.call("get_forward_msg", id="origin", message_id="origin", self_id=999),
            mock.call("get_group_file_url", file_id="resource-a", group_id=10001, self_id=999),
            mock.call("get_group_file_url", file_id="resource-b", group_id=10001, self_id=999),
        ])
        self.assertEqual(event.bot.call_action.await_count, 3)
        self.assertNotIn("untrusted-card-id", result.text)
        self.assertNotIn("fixture", result.text)
        self.assertIn("1.1.1.1", result.text)

    async def test_raw_file_url_and_bad_adapter_response_are_metadata_only(self):
        event = FakeEvent("", message_id="untrusted", raw={"message": [
            {"type": "file", "data": {"name": "secret.txt", "url": "https://127.0.0.1/private"}},
            {"type": "file", "data": {"name": "data.txt", "file_id": "allowed-resource"}},
        ]})
        event.bot = SimpleNamespace(call_action=mock.AsyncMock(return_value={
            "url": "https://grouptalk.c2c.qq.com.attacker.example/leak",
        }))
        await self.astr._push_event(event)
        with mock.patch.object(segments_mod, "_download_media", new_callable=mock.AsyncMock) as download:
            _, meta = await self.read(event, [1], include_media=True)
            self.assertIn("仅有组件资料", meta)
            event.bot.call_action.assert_not_awaited()
            _, result = await self.read(event, [2], include_media=True)
            self.assertEqual(result.files, [])
            self.assertNotIn("attacker", result.text)
            download.assert_not_awaited()

    async def test_container_preserves_the_page_and_total_byte_limit(self):
        quote = Reply("origin")
        quote.id = "origin"
        quote.chain = [File(f"{name}.txt", url=f"https://grouptalk.c2c.qq.com/{name}") for name in "abc"]
        event = FakeEvent("", messages=[quote], message_id="large")
        await self.astr._push_event(event)
        limit = 16

        async def download(url, maximum):
            data = {"a": b"a" * (limit - 2), "b": b"b" * 3, "c": b"cc"}[url[-1]]
            if len(data) > maximum:
                raise ValueError("too large")
            return data

        with (mock.patch.object(segments_mod, "_download_media", side_effect=download),
              mock.patch.object(main_mod, "MAX_COMPONENT_FILE_BYTES", limit)):
            _, result = await self.read(event, [1], include_media=True)
            _, second = await self.read(event, [1], offset=1, include_media=True)
        self.assertEqual([file["name"] for file in result.files], ["a.txt", "c.txt"])
        self.assertEqual([file["name"] for file in second.files], ["b.txt", "c.txt"])

    async def test_container_audio_shares_the_total_limit_with_other_originals(self):
        quote = Reply("origin")
        quote.id = "origin"
        audio_url = "https://multimedia.nt.qq.com.cn/voice?fixture=1"
        after_url = "https://multimedia.nt.qq.com.cn/voice?fixture=2"
        quote.chain = [
            {"type": "record", "data": {"url": audio_url}},
            {"type": "record", "data": {"url": after_url}},
            File("too-large.txt", url="https://grouptalk.c2c.qq.com/large"),
            File("fits.txt", url="https://grouptalk.c2c.qq.com/fit"),
        ]
        event = FakeEvent("", messages=[quote], message_id="voice-and-file")
        self.astr.server.capabilities["component_audio"] = True
        await self.astr._push_event(event)
        voice = b"#!AMR\nvoice"
        limit = 16

        async def file_download(url, maximum):
            self.assertEqual(maximum, limit - len(voice))
            data = b"123456" if url.endswith("/large") else b"fits!"
            if len(data) > maximum:
                raise ValueError("too large")
            return data

        with (
            mock.patch.object(main_mod, "MAX_COMPONENT_FILE_BYTES", limit),
            mock.patch.object(main_mod, "download_qq_media", new_callable=mock.AsyncMock, return_value=voice) as download,
            mock.patch.object(segments_mod, "_download_media", side_effect=file_download),
        ):
            ok, result = await self.read(event, [1], include_media=True)
        self.assertTrue(ok)
        download.assert_awaited_once_with(audio_url, limit)
        self.assertEqual(result.audio, {"mime": "audio/amr", "base64": base64.b64encode(voice).decode()})
        self.assertEqual([file["name"] for file in result.files], ["fits.txt"])

    async def test_wire_ack_negotiates_files_and_does_not_keep_the_bytes(self):
        def item(name):
            return {"name": name, "mime": "text/plain", "base64": "AQID"}

        async def read(*_args, **_kwargs):
            return True, transport.ComponentReceipt("fixture", files=[item("one.txt"), item("two.txt"), item("three.txt")])

        for supported in (False, True):
            server = _server(on_tool=read)
            server.capabilities = {"component_files": supported}
            ws = _Ws()
            await server._handle_tool(ws, {"t": "tool", "rid": "files", "name": "cortico_read_message_component", "turn": "incoming"})
            receipt = ws.last()
            self.assertEqual("files" in receipt, supported)
            if supported:
                self.assertEqual(receipt["files"], [item("one.txt"), item("two.txt")])
                self.assertIsNone(server._cached_ack("files"))
