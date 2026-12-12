"""A per-event native AstrBot provider for bridges running without a model."""

from __future__ import annotations

from uuid import uuid4


ADAPTER_TYPE = "cortico_bridge_local_placeholder"
READY_TEXT = "我准备好了"
UNAVAILABLE_TEXT = "Coo 桥暂不可用，这条消息未能交给 Coo。"


def _adapter_type():
    from astrbot.core.provider.entities import LLMResponse
    from astrbot.core.provider.provider import Provider
    from astrbot.core.provider.register import provider_cls_map, register_provider_adapter

    registered = provider_cls_map.get(ADAPTER_TYPE)
    if registered is not None:
        previous = registered.cls_type
        if getattr(previous, "__module__", None) != __name__:
            raise RuntimeError("Coo bridge local provider adapter name is already in use")
        return previous

    @register_provider_adapter(ADAPTER_TYPE, "Coo 桥内置的本地接力提供商")
    class BridgePlaceholderProvider(Provider):
        def get_current_key(self) -> str:
            return ""

        def set_key(self, key: str) -> None:
            pass

        async def get_models(self) -> list[str]:
            return [ADAPTER_TYPE]

        async def test(self, timeout: float = 45.0):
            return LLMResponse(role="assistant", completion_text=READY_TEXT)

        async def text_chat(self, *args, **kwargs):
            return LLMResponse(role="assistant", completion_text=UNAVAILABLE_TEXT)

        async def text_chat_stream(self, *args, **kwargs):
            yield LLMResponse(role="assistant", completion_text=UNAVAILABLE_TEXT, is_chunk=True)
            yield LLMResponse(role="assistant", completion_text=UNAVAILABLE_TEXT)

    return BridgePlaceholderProvider


def native_local_chat(event, config: dict) -> bool:
    """Use AstrBot's existing wake decision and local agent requirements."""
    if not getattr(event, "is_at_or_wake_command", False) or getattr(event, "call_llm", False):
        return False
    if event.get_extra("provider_request") is not None:
        return False
    if (config.get("agent_runner") or {}).get("runner_type", "local") != "local":
        return False

    # AgentRequestSubStage removes duplicate bot prefixes before the native
    # builder evaluates the additional model-specific wake prefix.
    prefix = config.get("provider_settings", {}).get("wake_prefix", "")
    if prefix:
        try:
            from astrbot.core.agent_input import matches_provider_wake_prefix
        except ModuleNotFoundError as exc:
            if exc.name not in ('astrbot.core.agent_input', 'astrbot.core'):
                raise
            from astrbot.core.astr_main_agent import _matches_provider_wake_prefix as matches_provider_wake_prefix

        wakes = config.get("wake_prefix", ())
        for wake in (wakes,) if isinstance(wakes, str) else wakes:
            if prefix.startswith(wake):
                prefix = prefix[len(wake):]
        return matches_provider_wake_prefix(event, prefix)
    return True


class LocalBridgeProvider:
    def __init__(self, context) -> None:
        self.context = context
        self._id = f"{ADAPTER_TYPE}_{uuid4().hex}"
        self._instance = None
        self._closed = False

    def _install(self):
        if self._closed:
            return None
        manager = self.context.provider_manager
        existing = manager.inst_map.get(self._id)
        if existing is not None:
            if existing is self._instance:
                return existing
            raise RuntimeError("Coo bridge local provider ID is already in use")

        provider = _adapter_type()({
            "id": self._id,
            "type": ADAPTER_TYPE,
            "enable": True,
            "model": ADAPTER_TYPE,
            "api_base": "",
            "max_context_tokens": 128000,
            # The provider can receive the native request shape directly.
            # This prevents AstrBot from switching the event to a vision model.
            "modalities": ["text", "image", "audio", "video"],
        }, manager.provider_settings)
        provider.set_model(ADAPTER_TYPE)
        # Context.get_provider_by_id resolves selected_provider directly from
        # inst_map. The native default resolver uses provider_insts[0] instead.
        manager.inst_map[self._id] = provider
        self._instance = provider
        return provider

    async def native_provider_missing(self, event) -> bool:
        if self._closed or event.get_extra("selected_provider") is not None:
            return False
        try:
            locale = event.get_extra("locale")
            locale_options = {"locale": locale} if isinstance(locale, str) else {}
            provider = await self.context.get_using_provider_async(umo=event.unified_msg_origin, **locale_options)
        except ValueError:
            # Preserve a native selection error, including an incompatible type.
            return False
        return provider is None

    def select(self, event) -> None:
        if event.get_extra("selected_provider") is None and self._install() is not None:
            event.set_extra("selected_provider", self._id)

    def close(self) -> None:
        self._closed = True
        if self._instance is not None:
            manager = self.context.provider_manager
            if manager.inst_map.get(self._id) is self._instance:
                del manager.inst_map[self._id]
            self._instance = None
