"""Coo's native exact-id provider scope and fallback contract."""

import sys
import types
import unittest
from unittest import mock

from test_policy import FakeContext, FakeEvent, Plain, make_bridge

from plugin.bridge_provider import ADAPTER_TYPE, LocalBridgeProvider, READY_TEXT, UNAVAILABLE_TEXT


class _Provider:
    def __init__(self, config, settings):
        self.provider_config = config
        self.provider_settings = settings

    def set_model(self, model):
        self.model = model


class _ProviderContext(FakeContext):
    def __init__(self):
        super().__init__()
        self.provider_manager = types.SimpleNamespace(
            inst_map={}, provider_insts=[], curr_provider_inst=None, provider_settings={},
        )
        self.profile = {
            "agent_runner": {"runner_type": "local"},
            "provider_settings": {"enable": True},
            "wake_prefix": ["/", "Coo"],
        }

    def get_config(self, *, umo=None):
        return self.profile

    def get_provider_by_id(self, provider_id):
        return self.provider_manager.inst_map.get(provider_id)

    async def get_using_provider_async(self, umo=None, *, locale="zh-CN"):
        providers = self.provider_manager.provider_insts
        return providers[0] if providers else None


class LocalBridgeProviderTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.context = _ProviderContext()
        self.bridge = make_bridge(context=self.context)
        self.bridge._local_bridge_provider = LocalBridgeProvider(self.context)
        self.registration = {}

        def register(name, description):
            def register_type(cls):
                if name in self.registration:
                    raise ValueError("adapter registered twice")
                self.registration[name] = types.SimpleNamespace(cls_type=cls)
                return cls
            return register_type

        def native_matches(event, prefix):
            return not prefix or event.get_message_str().startswith(prefix)

        def module(name, **attributes):
            return types.SimpleNamespace(__name__=name, **attributes)

        modules = {
            "astrbot.core.provider.provider": module("provider", Provider=_Provider),
            "astrbot.core.provider.entities": module("entities", LLMResponse=types.SimpleNamespace),
            "astrbot.core.provider.register": module("register",
                                                    provider_cls_map=self.registration,
                                                    register_provider_adapter=register),
            "astrbot.core.astr_main_agent": module("astr_main_agent", _matches_provider_wake_prefix=native_matches),
        }
        patch = mock.patch.dict(sys.modules, modules)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self.bridge._local_bridge_provider.close)

    @staticmethod
    def event(text="早上好", *, group="1"):
        event = FakeEvent(text, [Plain(text)], group_id=group)
        event.is_at_or_wake_command = True
        return event

    async def test_only_explicit_native_lookup_resolves_placeholder(self):
        event = self.event()
        await self.bridge.observe_all_messages(event)
        provider = self.context.get_provider_by_id(event.get_extra("selected_provider"))
        self.assertEqual(provider.model, ADAPTER_TYPE)
        self.assertEqual((await provider.test()).completion_text, READY_TEXT)
        # A real chat gets a status even if its text mimics AstrBot's provider test prompt.
        self.assertEqual((await provider.text_chat(prompt="REPLY `PONG` ONLY")).completion_text, UNAVAILABLE_TEXT)
        frames = [frame async for frame in provider.text_chat_stream(prompt="真实对话")]
        self.assertEqual([frame.completion_text for frame in frames], [UNAVAILABLE_TEXT, UNAVAILABLE_TEXT])
        self.assertTrue(frames[0].is_chunk)
        self.assertFalse(getattr(frames[1], "is_chunk", False))
        self.assertIsNone(await self.context.get_using_provider_async(event.unified_msg_origin))
        self.assertIsNone(await self.context.get_using_provider_async("other:FriendMessage:1"))
        self.assertIsNone(self.context.provider_manager.curr_provider_inst)
        await self.bridge.on_llm_request(event, None)
        self.assertTrue(event.is_stopped())
        self.assertEqual(len(self.bridge.server.pushed), 1)

    async def test_configured_native_and_explicit_provider_choices_are_preserved(self):
        real = object()
        self.context.provider_manager.provider_insts.append(real)
        self.context.provider_manager.curr_provider_inst = real
        default_event = self.event()
        await self.bridge.observe_all_messages(default_event)
        self.assertIsNone(default_event.get_extra("selected_provider"))
        explicit = self.event()
        explicit.set_extra("selected_provider", "some-native-provider")
        self.context.provider_manager.provider_insts.clear()
        await self.bridge.observe_all_messages(explicit)
        self.assertEqual(explicit.get_extra("selected_provider"), "some-native-provider")
        self.assertFalse(self.context.provider_manager.inst_map)
        localized = self.event()
        localized.set_extra("locale", "en-US")
        with mock.patch.object(self.context, "get_using_provider_async", return_value=real) as get_provider:
            await self.bridge.observe_all_messages(localized)
        get_provider.assert_awaited_once_with(umo=localized.unified_msg_origin, locale="en-US")
        self.assertIsNone(localized.get_extra("selected_provider"))

    async def test_native_wake_prefix_and_provider_prefix_are_preserved(self):
        # The native waking stage already removed the main wake prefix.
        self.context.profile["provider_settings"]["wake_prefix"] = "Coo请回答"
        idle = self.event("随便说说")
        idle.is_at_or_wake_command = False
        missing_extra_prefix = self.event("随便说说")
        for event in (idle, missing_extra_prefix):
            await self.bridge.observe_all_messages(event)
            self.assertIsNone(event.get_extra("selected_provider"))
        ready = self.event("请回答今天的安排")
        await self.bridge.observe_all_messages(ready)
        self.assertIsNotNone(ready.get_extra("selected_provider"))

    async def test_offline_denied_muted_and_third_party_events_leave_no_provider(self):
        event = self.event()
        self.bridge.server.connected = False
        await self.bridge.observe_all_messages(event)
        self.bridge.server.connected = True
        self.bridge.config.update({"group_scope": "allowlist", "group_allow": ["default:GroupMessage:2"]})
        await self.bridge.observe_all_messages(event)
        self.bridge.config.update({"group_scope": "all"})
        event.session_llm_enabled = False
        await self.bridge.observe_all_messages(event)
        event.session_llm_enabled = True
        self.context.profile["provider_settings"]["enable"] = False
        await self.bridge.observe_all_messages(event)
        self.context.profile["provider_settings"]["enable"] = True
        self.context.profile["agent_runner"]["runner_type"] = "dify"
        await self.bridge.observe_all_messages(event)
        self.context.profile["agent_runner"]["runner_type"] = "local"
        event.set_extra("provider_request", object())
        await self.bridge.observe_all_messages(event)
        self.assertIsNone(event.get_extra("selected_provider"))
        self.assertFalse(self.context.provider_manager.inst_map)

    async def test_disconnect_while_loading_selection_and_unload_do_not_leave_aliases(self):
        async def disconnect(**kwargs):
            self.bridge.server.connected = False

        event = self.event()
        with mock.patch.object(self.context, "get_using_provider_async", side_effect=disconnect):
            await self.bridge.observe_all_messages(event)
        self.assertIsNone(event.get_extra("selected_provider"))
        self.assertFalse(self.context.provider_manager.inst_map)

        self.bridge.server.connected = True
        await self.bridge.observe_all_messages(event)
        old_id = event.get_extra("selected_provider")
        successor = LocalBridgeProvider(self.context)
        successor_event = self.event()
        successor.select(successor_event)
        new_id = successor_event.get_extra("selected_provider")
        self.assertEqual(len(self.registration), 1)
        self.assertNotEqual(old_id, new_id)
        self.bridge._local_bridge_provider.close()
        self.assertIsNone(self.context.get_provider_by_id(old_id))
        self.assertIsNotNone(self.context.get_provider_by_id(new_id))
        successor.close()
        self.assertFalse(self.context.provider_manager.inst_map)

    async def test_selected_request_loses_connection_before_handoff(self):
        event = self.event()
        await self.bridge.observe_all_messages(event)
        provider = self.context.get_provider_by_id(event.get_extra("selected_provider"))
        self.bridge.server.connected = False
        await self.bridge.on_llm_request(event, None)
        self.assertEqual(self.bridge.server.pushed, [])
        self.assertFalse(event.is_stopped())
        self.assertEqual((await provider.text_chat(prompt="请继续")).completion_text, UNAVAILABLE_TEXT)
