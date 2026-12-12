"""投递层：把 Cortico 要说的文字发到 QQ，并记住每个会话的 umo。

两件事分开：
- umo 登记：按「平台实例 + 会话」索引，避免两个 QQ 账号在同一个群时互相覆盖。
- 发送：带每分钟上限，失败一律返回 (False, 原因)，不抛。
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import functools
import inspect
import json
import os
import re
import shutil
import tempfile
import time
from collections import OrderedDict
from typing import Any, Callable

from astrbot.api import logger

try:  # AstrBot 以包方式加载插件；单元测试把插件目录直接放进 sys.path
    from . import errors as codes
except ImportError:  # pragma: no cover - 单文件加载（测试/脚本）
    import errors as codes

CONV_KINDS = ("group", "private")

# 落盘间隔：群消息密集时别每来一条就写一次盘。
UMO_SAVE_INTERVAL = 10.0
# 最多记住多少个会话；和内存表一致。
UMO_MAX = 500
# 超过这个时间没再出现的会话，不能再作为发送目标。
UMO_TTL_SECONDS = 30 * 24 * 60 * 60
# 单次平台发送的上限；超时后结果就是「未知」，不能当成功，也不能当没发。
SEND_TIMEOUT = 20.0

# 当前异步发送任务的捕获上下文：(expected_umo, expected_kind, expected_id, captured_list)
_SEND_CAPTURE_CTX: contextvars.ContextVar[tuple[str, str, str, list[Any]] | None] = (
    contextvars.ContextVar("cortico_send_capture", default=None)
)
_SEND_ACTIONS = frozenset(("send_group_msg", "send_private_msg", "send_msg"))
_QQ_SUBSESSION_RE = re.compile(r"^\d+_\d+$")


def _matches_send_target(action: str, params: Any, expected_kind: str, expected_id: str) -> bool:
    if not expected_kind or not expected_id or not isinstance(params, dict):
        return False
    if action == "send_group_msg":
        return expected_kind == "group" and _s(params.get("group_id")).strip() == expected_id
    if action == "send_private_msg":
        return expected_kind == "private" and _s(params.get("user_id")).strip() == expected_id
    if action == "send_msg":
        msg_type = _s(params.get("message_type")).strip().lower()
        if msg_type == "group" or (not msg_type and params.get("group_id") is not None):
            return expected_kind == "group" and _s(params.get("group_id")).strip() == expected_id
        if msg_type == "private" or (not msg_type and params.get("user_id") is not None):
            return expected_kind == "private" and _s(params.get("user_id")).strip() == expected_id
    return False


def _s(value: Any) -> str:
    return "" if value is None else str(value)


def _num(value: Any, default: float = 0.0) -> float:
    """把磁盘/内存里的时间戳收敛成 float；坏值返回 default，绝不抛。"""
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _join_notes(notes: list[str]) -> str:
    return "；".join(n for n in notes if n)


class Delivery:
    def __init__(self, context, config: Callable[[], dict], data_dir: str = ""):
        self._context = context
        self._config = config
        # UMO 是主键；旧键 "平台|类型|会话" 只做迁移索引。
        self._umos: dict[str, dict] = {}
        self._legacy: dict[str, str] = {}
        self._send_stamps: list[float] = []
        self._sent_messages: OrderedDict[tuple[str, str], float] = OrderedDict()
        self._last_sent_by_umo: OrderedDict[str, str] = OrderedDict()
        # 重启后会话表为空会发不出去；把 umo 落到插件数据目录。
        self._umos_file = os.path.join(data_dir, "umos.json") if data_dir else ""
        self._last_save_attempt = 0.0
        self._dirty = False
        self._migration_pending = False
        self._load_umos()

    # ---------- umo 登记 ----------

    @staticmethod
    def _parse_umo(value: str):
        """platform:MsgType:session；session 里允许冒号。"""
        text = _s(value).strip()
        if not text or len(text) > 512:
            return None
        parts = text.split(":", 2)
        if len(parts) != 3:
            return None
        platform, msg_type, session = parts
        if not platform or not msg_type or not session:
            return None
        if msg_type not in ("GroupMessage", "FriendMessage"):
            return None
        kind = "group" if msg_type == "GroupMessage" else "private"
        return platform, kind, session

    def _load_umos(self) -> None:
        if not self._umos_file or not os.path.isfile(self._umos_file):
            return
        try:
            with open(self._umos_file, "r", encoding="utf-8") as f:
                raw = json.load(f)
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"Cortico Bridge: 读取会话表失败，按空表启动 —— {exc}")
            return
        if not isinstance(raw, dict):
            return

        migrated = False
        version = raw.get("version")
        is_v2 = str(version) == "2"
        umos = raw.get("umos") if isinstance(raw.get("umos"), dict) else {}
        legacy = raw.get("legacy") if isinstance(raw.get("legacy"), dict) else {}

        if is_v2:
            # 字符串 "2" 也按 v2 读；空表同样读 legacy（C-002/C-009）。
            for key, item in umos.items():
                if not isinstance(item, dict):
                    continue
                umo = _s(item.get("umo") or key).strip()
                parsed = self._parse_umo(umo)
                if parsed is None:
                    continue
                platform, kind, conv_id = parsed
                ts = _num(item.get("lastSeen"))
                self._umos[umo] = {
                    "umo": umo,
                    "platform": _s(item.get("platform") or platform),
                    "kind": _s(item.get("kind") or kind),
                    "id": _s(item.get("id") or conv_id),
                    "name": _s(item.get("name")),
                    "firstSeen": _num(item.get("firstSeen"), ts),
                    "lastSeen": ts,
                    "lastMessageId": _s(item.get("lastMessageId")),
                    "lastSender": _s(item.get("lastSender")),
                }
            for key, value in legacy.items():
                target = _s(value).strip()
                if target:
                    self._legacy[_s(key)] = target
        else:
            # v1：键是「平台|类型|会话」，值是 {umo, ts} 或 [umo, ts]。
            for key, value in raw.items():
                if key in ("version", "umos", "legacy"):
                    continue
                umo = ""
                ts = 0.0
                if isinstance(value, dict):
                    umo = _s(value.get("umo")).strip()
                    try:
                        ts = float(value.get("ts") or 0)
                    except (TypeError, ValueError):
                        ts = 0.0
                elif isinstance(value, (list, tuple)) and value:
                    umo = _s(value[0]).strip()
                    if len(value) > 1:
                        try:
                            ts = float(value[1])
                        except (TypeError, ValueError):
                            ts = 0.0
                if self._parse_umo(umo) is None or "|" not in _s(key):
                    continue
                parts = _s(key).split("|", 2)
                if len(parts) != 3:
                    continue
                platform, kind, conv_id = parts
                self._umos[umo] = {
                    "umo": umo,
                    "platform": platform,
                    "kind": kind,
                    "id": conv_id,
                    "name": "",
                    "firstSeen": ts,
                    "lastSeen": ts,
                    "lastMessageId": "",
                    "lastSender": "",
                }
                self._legacy[_s(key)] = umo
                migrated = True

        self._prune()
        if migrated:
            self._migration_pending = True
            self._save_umos(force=True)
        elif self._umos:
            logger.info(f"Cortico Bridge: 从磁盘恢复 {len(self._umos)} 个 UMO")

    def _backup_legacy_umos(self) -> None:
        directory = os.path.dirname(self._umos_file)
        backup = os.path.join(directory, "umos.v1.json")
        if os.path.isfile(backup):
            return
        fd, tmp = tempfile.mkstemp(dir=directory, prefix="umos.v1.", suffix=".tmp")
        try:
            os.close(fd)
            shutil.copyfile(self._umos_file, tmp)
            os.replace(tmp, backup)
        finally:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
        logger.info("Cortico Bridge: 已备份旧会话表到 %s", backup)

    def _fresh(self, ts: float) -> bool:
        return bool(ts) and time.time() - ts <= UMO_TTL_SECONDS

    def _prune(self) -> None:
        if len(self._umos) > UMO_MAX:
            keep = sorted(
                self._umos.items(),
                key=lambda kv: _num(kv[1].get("lastSeen")),
                reverse=True,
            )[:UMO_MAX]
            self._umos = dict(keep)
        alive = set(self._umos)
        self._legacy = {k: v for k, v in self._legacy.items() if v in alive}

    def _save_umos(self, force: bool = False) -> None:
        if not self._umos_file:
            return
        now = time.time()
        if not force and now - self._last_save_attempt < UMO_SAVE_INTERVAL:
            self._dirty = True
            return
        self._last_save_attempt = now
        if self._migration_pending:
            try:
                self._backup_legacy_umos()
            except OSError as exc:
                self._dirty = True
                logger.warning("Cortico Bridge: 备份旧会话表失败，暂缓写入 v2 —— %s", exc)
                return
        try:
            os.makedirs(os.path.dirname(self._umos_file), exist_ok=True)
            payload = {
                "version": 2,
                "umos": {umo: dict(item) for umo, item in self._umos.items()},
                "legacy": dict(self._legacy),
            }
            tmp = self._umos_file + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=0)
            with contextlib.suppress(OSError):
                os.chmod(tmp, 0o600)
            os.replace(tmp, self._umos_file)
            self._dirty = False
            if self._migration_pending:
                self._migration_pending = False
                logger.info(f"Cortico Bridge: 会话表已迁移到 UMO v2，共 {len(self._umos)} 条")
        except Exception as exc:  # noqa: BLE001
            self._dirty = True
            logger.debug(f"Cortico Bridge: 会话表落盘失败 —— {exc}")

    def flush(self) -> None:
        if self._dirty or self._last_save_attempt == 0:
            self._save_umos(force=True)

    def remember(
        self,
        platform_id: str,
        conv_kind: str,
        conv_id: str,
        umo: str,
        message_id: str = "",
        sender: str = "",
        name: str = "",
    ) -> None:
        target = _s(umo).strip()
        parsed = self._parse_umo(target)
        if parsed is None:
            return
        platform, kind, session = parsed
        now = time.time()
        entry = self._umos.get(target)
        if entry is None:
            entry = {
                "umo": target,
                "platform": platform,
                "kind": kind,
                "id": session,
                "name": "",
                "firstSeen": now,
                "lastSeen": now,
                "lastMessageId": "",
                "lastSender": "",
            }
            self._umos[target] = entry
        else:
            entry["platform"] = platform
            entry["kind"] = kind
            entry["id"] = session
            entry["lastSeen"] = now
        if message_id:
            entry["lastMessageId"] = _s(message_id)
        if sender:
            entry["lastSender"] = _s(sender)
        clean_name = _s(name).strip()[:120]
        if clean_name and entry.get("name") != clean_name:
            entry["name"] = clean_name
            self._dirty = True
        if platform_id and conv_kind and conv_id:
            self._legacy[f"{platform_id}|{conv_kind}|{conv_id}"] = target
        self._prune()
        self._save_umos()

    def has_umo(self, umo: str) -> bool:
        """桥最近见过的 UMO；只允许向这些会话发送。"""
        target = _s(umo).strip()
        entry = self._umos.get(target)
        return bool(entry and self._fresh(_num(entry.get("lastSeen"))))

    def umo_for(self, platform_id: str, conv_kind: str, conv_id: str) -> str | None:
        """由旧会话键找 UMO；只在最近见过的条目里找。

        精确命中也要检查 TTL；后缀匹配必须唯一，多个平台同时见过就返回 None，
        不按「最近」猜，避免 default/default1 混发。
        """
        if platform_id:
            hit = self._legacy.get(f"{platform_id}|{conv_kind}|{conv_id}")
            if hit and self.has_umo(hit):
                return hit
        suffix = f"|{conv_kind}|{conv_id}"
        candidates = {
            umo
            for key, umo in self._legacy.items()
            if key.endswith(suffix) and self.has_umo(umo)
        }
        if len(candidates) == 1:
            return next(iter(candidates))
        return None

    def merge_aliases(self, aliases: dict[str, Any]) -> None:
        """从宿主 AstrBot 的 UmoAlias 表补齐会话名称；绝不覆盖已有条目的 lastSeen。"""
        if not isinstance(aliases, dict) or not aliases:
            return
        now = time.time()
        existing_fresh_ts = [
            _num(item.get("lastSeen"))
            for item in self._umos.values()
            if self._fresh(_num(item.get("lastSeen")))
        ]
        floor_ts = now - UMO_TTL_SECONDS + 1.0
        if existing_fresh_ts:
            oldest = min(existing_fresh_ts)
            fallback_ts = max(floor_ts, oldest - 60.0)
            if fallback_ts >= oldest:
                fallback_ts = max(floor_ts, oldest - 1.0)
            fallback_ts = min(fallback_ts, now - 1.0)
        else:
            fallback_ts = now - 60.0

        changed = False
        for raw_umo, raw_val in aliases.items():
            if isinstance(raw_val, tuple) and len(raw_val) == 2:
                raw_name, raw_ts = raw_val
            else:
                raw_name, raw_ts = raw_val, None
            target = _s(raw_umo).strip()
            clean_name = _s(raw_name).strip()[:120]
            if not target or not clean_name:
                continue
            parsed = self._parse_umo(target)
            if parsed is None:
                continue
            platform, kind, session = parsed
            if clean_name == session:
                continue
            entry = self._umos.get(target)
            if entry is not None:
                if not self._fresh(_num(entry.get("lastSeen"))):
                    continue
                if entry.get("name") != clean_name:
                    entry["name"] = clean_name
                    self._dirty = True
                    changed = True
                continue
            # 双重防线：拒绝明显来自 QQ unique_session 的 uid_gid 成员子会话
            if kind == "group" and _QQ_SUBSESSION_RE.fullmatch(session):
                continue
            if raw_ts is not None:
                ts = _num(raw_ts, 0.0)
                if not self._fresh(ts):
                    continue
                ts = min(ts, now - 1.0)
            else:
                ts = fallback_ts
            self._umos[target] = {
                "umo": target,
                "platform": platform,
                "kind": kind,
                "id": session,
                "name": clean_name,
                "firstSeen": ts,
                "lastSeen": ts,
                "lastMessageId": "",
                "lastSender": "",
            }
            self._dirty = True
            changed = True
        if changed:
            self._prune()
            self._save_umos()

    def _record_sent_result(self, umo: str, raw_ret: Any) -> None:
        msg_id = ""
        if isinstance(raw_ret, dict):
            if raw_ret.get("status") == "failed":
                return
            inner = raw_ret.get("data") if isinstance(raw_ret.get("data"), dict) else raw_ret
            msg_id = _s(inner.get("message_id") or inner.get("id") or raw_ret.get("message_id") or raw_ret.get("id")).strip()
        elif isinstance(raw_ret, int) and not isinstance(raw_ret, bool):
            msg_id = str(raw_ret)
        elif isinstance(raw_ret, str) and raw_ret.strip():
            msg_id = raw_ret.strip()
        if not msg_id or not umo:
            return
        now = time.time()
        key = (umo, msg_id)
        self._sent_messages[key] = now
        self._sent_messages.move_to_end(key)
        self._last_sent_by_umo[umo] = msg_id
        self._last_sent_by_umo.move_to_end(umo)
        while len(self._sent_messages) > 120:
            self._sent_messages.popitem(last=False)
        while len(self._last_sent_by_umo) > 60:
            self._last_sent_by_umo.popitem(last=False)

    def claim_recall_target(self, umo: str, message_id: str = "", ttl: float = 120.0) -> str:
        """校验并消费一条由本桥在 ttl 秒内发出的消息 ID，防止误撤他人消息。"""
        target_id = _s(message_id).strip() or self._last_sent_by_umo.get(umo, "")
        if not umo or not target_id:
            return ""
        key = (umo, target_id)
        stamp = self._sent_messages.get(key)
        if stamp is None or time.time() - stamp > ttl:
            self._sent_messages.pop(key, None)
            return ""
        self._sent_messages.pop(key, None)
        if self._last_sent_by_umo.get(umo) == target_id:
            self._last_sent_by_umo.pop(umo, None)
        return target_id

    def last_sent_id(self, umo: str) -> str:
        return self._last_sent_by_umo.get(umo, "")

    def known_conversations(self) -> list[dict]:
        now = time.time()
        rows = []
        for umo, item in self._umos.items():
            ts = _num(item.get("lastSeen"))
            if not self._fresh(ts):
                continue
            rows.append(
                (
                    ts,
                    {
                        "key": umo,
                        "umo": umo,
                        "platform": item.get("platform", ""),
                        "kind": item.get("kind", ""),
                        "id": item.get("id", ""),
                        "name": item.get("name", ""),
                        "age_sec": round(now - ts),
                    },
                )
            )
        rows.sort(key=lambda pair: pair[0], reverse=True)
        return [row for _, row in rows]

    # ---------- 发送 ----------

    def _limit(self) -> int:
        try:
            return int(self._config().get("max_sends_per_minute", 30) or 0)
        except (TypeError, ValueError):
            return 30

    def _tts_enabled(self) -> bool:
        return bool(self._config().get("tts_enabled", False))

    def _tts_limit(self) -> int:
        try:
            return int(self._config().get("tts_max_chars", 120) or 0)
        except (TypeError, ValueError):
            return 120

    def allow(self) -> bool:
        limit = self._limit()
        if limit <= 0:
            return True
        now = time.time()
        self._send_stamps = [t for t in self._send_stamps if now - t < 60]
        if len(self._send_stamps) >= limit:
            return False
        self._send_stamps.append(now)
        return True

    def _find_provider(self, kind: str, provider_id: str):
        """按 id 从 AstrBot 的 provider 实例表里找；找不到返回 None。

        这是「只借注册表」的关键：不依赖 AstrBot 的「当前 provider」，
        也就不受 provider_tts_settings.enable 这个全局开关影响。
        """
        getter = getattr(self._context, f"get_all_{kind}_providers", None)
        if not callable(getter):
            return None
        try:
            providers = getter() or []
        except Exception:  # noqa: BLE001
            return None
        for provider in providers:
            try:
                if _s(getattr(provider.meta(), "id", "")) == provider_id:
                    return provider
            except Exception:  # noqa: BLE001
                continue
        return None

    async def _tts_provider(self, umo: str):
        """拿 TTS provider：配置指定优先，其次才是 AstrBot 的当前 provider。

        指定了 id 却找不到时直接返回 None，不偷偷换成别的 provider；
        否则面板显示 A、实际用 B，语音会变得不可预期。
        """
        wanted = _s(self._config().get("tts_provider_id", "")).strip()
        if wanted:
            found = self._find_provider("tts", wanted)
            if found is None:
                logger.warning(
                    "Cortico Bridge: 配置的 TTS provider %s 没有找到，本条不发语音" % wanted
                )
            return found
        getter = getattr(self._context, "get_using_tts_provider_async", None)
        if callable(getter):
            return await getter(umo=umo)
        return self._context.get_using_tts_provider(umo)

    async def _compose_chain(
        self,
        umo: str,
        text: str,
        reply_to: str,
        image: dict | None,
        voice: bool,
        allow_text_fallback: bool,
        at: list[str] | None = None,
        conv_kind: str = "",
        faces: list[int] | None = None,
    ) -> tuple[Any, bool, bool, bool, list[str], bool]:
        """构造消息链；返回 (chain, 用了语音, 加了引用, 加了图, notes, 是否中止)。

        构造阶段的异常直接向上抛，由 send 判断为「确定没发」。
        `at` 只在群里生效；私聊里给 at 会被忽略并在备注说明。
        """
        from astrbot.api.event import MessageChain
        from astrbot.api.message_components import At, Image, Plain, Record, Reply

        notes: list[str] = []
        chain = MessageChain()
        reply_added = False
        image_added = False
        used_voice = False
        at_list = list(at or [])

        if reply_to:
            try:
                chain.chain.append(Reply(id=reply_to))
                reply_added = True
            except Exception as exc:  # 引用失败不影响正文
                logger.debug("Cortico Bridge: 引用构造失败 —— %s", exc, exc_info=True)
                notes.append("引用失败，已忽略引用")

        if at_list:
            if conv_kind and conv_kind != "group":
                notes.append("私聊里 @ 不生效，已忽略")
            else:
                for qq in at_list:
                    try:
                        chain.chain.append(At(qq=qq))
                    except Exception as exc:  # @ 失败不影响正文
                        logger.debug("Cortico Bridge: @ 构造失败 —— %s", exc, exc_info=True)
                        notes.append("@ 构造失败，已忽略")
                        break

        if voice:
            if not self._tts_enabled():
                notes.append("TTS 没有在插件配置里打开，已改发文字")
            elif not text.strip():
                notes.append("语音需要正文")
            elif self._tts_limit() > 0 and len(text) > self._tts_limit():
                notes.append(f"文字超过 {self._tts_limit()} 字，已改发文字")
            else:
                try:
                    provider = await self._tts_provider(umo)
                    if provider is None:
                        wanted = _s(self._config().get("tts_provider_id", "")).strip()
                        notes.append(
                            f"配置的 TTS Provider {wanted} 不可用，已改发文字"
                            if wanted
                            else "AstrBot 没有可用的 TTS Provider，已改发文字"
                        )
                    else:
                        audio_path = await asyncio.wait_for(
                            provider.get_audio(text), timeout=30
                        )
                        if not audio_path:
                            notes.append("TTS 没有生成音频，已改发文字")
                        else:
                            chain.chain.append(Record.fromFileSystem(audio_path))
                            used_voice = True
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "Cortico Bridge: TTS 失败（%s）", type(exc).__name__
                    )
                    notes.append("TTS 失败，已改发文字")

        # 试听/禁回退：语音没合成出来就直接失败，绝不偷偷发文字。
        if voice and not used_voice and not allow_text_fallback:
            return chain, used_voice, reply_added, image_added, notes, True

        if text and not used_voice:
            chain.chain.append(Plain(text))
        if faces and not used_voice:
            try:
                from astrbot.api.message_components import Face
                for fid in faces:
                    chain.chain.append(Face(id=int(fid)))
            except Exception as exc:
                logger.debug("Cortico Bridge: QQ 原生表情构造失败 —— %s", exc)
                notes.append("原生表情构造失败，已忽略表情")
        if image:
            chain.chain.append(Image.fromBase64(_s(image.get("base64"))))
            image_added = True
        return chain, used_voice, reply_added, image_added, notes, False

    @staticmethod
    def _is_real_callable(obj: Any) -> bool:
        return callable(obj) and not isinstance(obj, functools.partial)

    def _call_action_holder(self, bot):
        """定位真实承载 call_action 的对象（优先 aiocqhttp 的 bot._api / bot.api，再退回 bot）。"""
        if bot is None:
            return None
        for attr in ("_api", "api"):
            holder = getattr(bot, attr, None)
            if holder is None or isinstance(holder, functools.partial):
                continue
            fn = getattr(holder, "call_action", None)
            if self._is_real_callable(fn):
                return holder
        fn = getattr(bot, "call_action", None)
        if self._is_real_callable(fn):
            return bot
        return None

    def _ensure_call_action_wrapped(self, bot) -> None:
        """幂等地包装 call_action，通过 ContextVar 精准捕获当前发送任务的 message_id。"""
        holder = self._call_action_holder(bot)
        if holder is None:
            return
        orig = getattr(holder, "call_action", None)
        if not self._is_real_callable(orig) or getattr(orig, "_cortico_wrapped_call_action", False):
            return

        @functools.wraps(orig)
        async def _wrapped_call_action(*args, **kwargs):
            result = orig(*args, **kwargs)
            if inspect.isawaitable(result):
                result = await result
            ctx = _SEND_CAPTURE_CTX.get()
            if ctx is not None:
                action = _s(args[0] if args else kwargs.get("action", "")).strip()
                if action in _SEND_ACTIONS:
                    _expected_umo, expected_kind, expected_id, captured_list = ctx
                    params = args[1] if len(args) > 1 and isinstance(args[1], dict) else kwargs
                    if _matches_send_target(action, params, expected_kind, expected_id):
                        captured_list.append(result)
            return result

        setattr(_wrapped_call_action, "_cortico_wrapped_call_action", True)
        try:
            setattr(holder, "call_action", _wrapped_call_action)
            with contextlib.suppress(AttributeError, TypeError):
                setattr(holder, "_cortico_wrapped_call_action", True)
        except (AttributeError, TypeError):
            logger.debug("Cortico Bridge: 无法包装 call_action（%s）", type(holder).__name__)

    def _resolve_bot_for_umo(self, umo: str, reply_event=None):
        bot = getattr(reply_event, "bot", None) if reply_event is not None else None
        if bot is not None:
            return bot
        parsed = self._parse_umo(umo)
        get_inst = getattr(self._context, "get_platform_inst", None)
        if parsed and callable(get_inst):
            inst = get_inst(parsed[0])
            return getattr(inst, "bot", None)
        return None

    async def _send_once(self, umo: str, chain, reply_event=None) -> Any:
        bot = self._resolve_bot_for_umo(umo, reply_event)
        parsed = self._parse_umo(umo)
        expected_kind = parsed[1] if parsed else ""
        expected_id = parsed[2] if parsed else ""
        captured: list[Any] = []

        if bot is not None:
            self._ensure_call_action_wrapped(bot)

        raw_hooks = None
        if bot is not None:
            if hasattr(bot, "__dict__") and "_on_called_api_funcs" in bot.__dict__:
                raw_hooks = bot.__dict__["_on_called_api_funcs"]
            elif not hasattr(bot, "__dict__"):
                raw_hooks = getattr(bot, "_on_called_api_funcs", None)
        hooks = raw_hooks if isinstance(raw_hooks, list) else None

        async def _api_hook(api: str, data: Any, result: Any) -> None:
            if api in _SEND_ACTIONS and _matches_send_target(api, data, expected_kind, expected_id):
                captured.append(result)

        if hooks is not None:
            hooks.append(_api_hook)
        ctx_token = _SEND_CAPTURE_CTX.set((umo, expected_kind, expected_id, captured))
        try:
            send = reply_event.send(chain) if reply_event is not None else self._context.send_message(umo, chain)
            res = await asyncio.wait_for(send, timeout=SEND_TIMEOUT)
        finally:
            _SEND_CAPTURE_CTX.reset(ctx_token)
            if hooks is not None and _api_hook in hooks:
                hooks.remove(_api_hook)
        for item in captured:
            self._record_sent_result(umo, item)
        if res is not False and res is not True and res is not None:
            self._record_sent_result(umo, res)
        return res

    async def _send_plain(self, umo: str, text: str, reply_event=None) -> tuple[str, str]:
        """降级发一条纯文字；返回 (status, note)。

        status: ok / false（确定没发）/ timeout / error（可能已发）。
        """
        try:
            from astrbot.api.event import MessageChain
            from astrbot.api.message_components import Plain

            chain = MessageChain()
            chain.chain.append(Plain(text))
        except Exception as exc:  # noqa: BLE001
            logger.debug("Cortico Bridge: 纯文字链构造失败 —— %s", exc, exc_info=True)
            return "error", "改发纯文字也失败"
        try:
            ok = await (self._send_once(umo, chain) if reply_event is None else self._send_once(umo, chain, reply_event))
        except asyncio.TimeoutError:
            logger.warning(
                "Cortico Bridge: 纯文字发送超过 %.0f 秒没有确认，消息可能已经发出",
                SEND_TIMEOUT,
            )
            return "timeout", "平台发送超时，可能已发出"
        except Exception as exc:  # noqa: BLE001
            logger.warning("Cortico Bridge: 纯文字发送失败（%s）", type(exc).__name__)
            return "error", "发送异常，可能已发出"
        if ok is False:
            return "false", "AstrBot 没有找到该会话对应的平台"
        return "ok", ""

    async def send(
        self,
        platform_id: str,
        conv_kind: str,
        conv_id: str,
        text: str,
        reply_to: str = "",
        image: dict | None = None,
        voice: bool = False,
        umo: str = "",
        allow_text_fallback: bool = True,
        at: list[str] | None = None,
        *,
        faces: list[int] | None = None,
        may_dispatch: Callable[[], bool] | None = None,
        reply_event=None,
    ) -> tuple[bool, str, bool, bool, str]:
        """发一条消息。返回 (成功, 备注, 是否真的用了语音, 结果是否未知, 错误码)。

        语音是「尽量」：没开 TTS、没 Provider、太长或合成失败，都会退回文字，
        并在备注里说明，不把整条消息吞掉。`allow_text_fallback=False`（试听）
        时，语音没合成出来就直接失败，不构造纯文字链。

        附件失败的降级只用于「确定没发」：构造阶段异常、平台明确 `ok is False`。
        超时/未知异常可能已经送达，不重试，返回 `uncertain=True`。
        """
        # 单通道：只认 UMO。旧帧的 conv 在升级时已经迁移成 UMO，不再运行时猜。
        target = _s(umo).strip()
        if not target:
            return False, "这一帧没有带 umo，桥只按 umo 发送", False, False, codes.MISSING_UMO
        parsed = self._parse_umo(target)
        if parsed is None:
            logger.debug("Cortico Bridge: 非法 UMO —— %r", target)
            return False, "会话标识格式不正确", False, False, codes.INVALID_UMO
        platform_id, conv_kind, conv_id = parsed
        umo = target
        if not self.has_umo(umo):
            logger.debug("Cortico Bridge: 未知会话 %r", umo)
            return False, "桥还没有见过这个会话，先让对方发一条消息", False, False, codes.UNKNOWN_UMO
        if not self.allow():
            return False, f"已达到每分钟 {self._limit()} 条的上限，本条没有发出", False, False, codes.RATE_LIMITED
        if voice and not text.strip():
            return False, "语音需要正文", False, False, codes.VOICE_NEEDS_TEXT

        try:
            chain, used_voice, reply_added, image_added, notes, aborted = (
                await self._compose_chain(
                    umo, text, reply_to, image, voice, allow_text_fallback, at or [], conv_kind, faces or []
                )
            )
        except Exception as exc:  # noqa: BLE001
            # 构造阶段抛错 = 还没交给平台，确定没发。
            logger.debug("Cortico Bridge: 附件构造失败（%s）", type(exc).__name__)
            if text.strip() and allow_text_fallback:
                if may_dispatch is not None and not may_dispatch():
                    return False, "该会话未获授权", False, False, codes.SCOPE_DENIED
                status, why = await (self._send_plain(umo, text) if reply_event is None else self._send_plain(umo, text, reply_event))
                if status == "ok":
                    return True, "附件构造失败，已改发纯文字", False, False, ""
                if status == "false":
                    return False, "附件构造失败，改发纯文字也没有发出", False, False, codes.PLATFORM_MISSING
                error_code = codes.SEND_TIMEOUT if status == "timeout" else codes.SEND_FAILED
                return False, why, False, True, error_code
            return False, "附件构造失败，本条没有发出", False, False, codes.SEND_FAILED

        if aborted:
            return False, _join_notes(notes) or "语音不可用，本条没有发出", False, False, codes.TTS_UNAVAILABLE

        if not chain.chain:
            return False, "正文和图片都是空的", False, False, codes.EMPTY_MESSAGE

        # 按实际 append 进链的组件判断，不用入参：引用构造失败/语音回退都不算附件。
        had_attachment = reply_added or image_added or used_voice
        note = _join_notes(notes)

        if may_dispatch is not None and not may_dispatch():
            return False, "该会话未获授权", False, False, codes.SCOPE_DENIED
        try:
            ok = await (self._send_once(umo, chain) if reply_event is None else self._send_once(umo, chain, reply_event))
        except asyncio.TimeoutError:
            logger.warning(
                "Cortico Bridge: 平台发送超过 %.0f 秒没有确认，消息可能已经发出",
                SEND_TIMEOUT,
            )
            return False, "平台发送超时，可能已发出", used_voice, True, codes.SEND_TIMEOUT
        except Exception as exc:  # noqa: BLE001
            logger.warning("Cortico Bridge: 发送失败（%s）", type(exc).__name__)
            return False, "发送异常，可能已发出", used_voice, True, codes.SEND_FAILED

        if ok is False:
            # 平台明确说没发：有附件且还有正文时，降级重试一次纯文字。
            if had_attachment and text.strip() and allow_text_fallback:
                if may_dispatch is not None and not may_dispatch():
                    return False, "该会话未获授权", False, False, codes.SCOPE_DENIED
                status, why = await (self._send_plain(umo, text) if reply_event is None else self._send_plain(umo, text, reply_event))
                if status == "ok":
                    notes.append("附件未发出，已改发纯文字")
                    return True, _join_notes(notes), False, False, ""
                if status == "false":
                    notes.append("改发纯文字也没有发出")
                    return False, _join_notes(notes), used_voice, False, codes.PLATFORM_MISSING
                notes.append(why)
                error_code = codes.SEND_TIMEOUT if status == "timeout" else codes.SEND_FAILED
                return False, _join_notes(notes), False, True, error_code
            notes.append("AstrBot 没有找到该会话对应的平台")
            return False, _join_notes(notes), used_voice, False, codes.PLATFORM_MISSING
        return True, note, used_voice, False, ""
