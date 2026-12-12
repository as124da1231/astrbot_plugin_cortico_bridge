"""Read-only bridge summaries shared by the dashboard and World."""
from functools import lru_cache


@lru_cache(maxsize=1)
def core_version():
    try:
        from astrbot.api.util import get_astrbot_version
    except ImportError:
        import astrbot
        return getattr(astrbot, '__version__', '')
    return get_astrbot_version()


def route_summary(policy, enabled, owner, admins):
    """Describe configured eligibility, without guessing the host wake decision."""
    full = policy.get('mode') == 'full'
    follow = full and policy.get('follow_astrbot') is True
    auto = policy.get('auto_admin') is True and not policy.get('owner_id')
    excluded = set(policy.get('exclude_umos') or [])

    def remaining(key):
        return len({x for x in policy.get(key, []) if x not in excluded and x.split(':', 2)[-1] not in excluded})

    group = '关闭'
    private = '关闭'
    if follow:
        group = private = '跟随 AstrBot'
    elif full:
        if policy.get('group_scope') == 'all':
            group = '全部群聊'
        elif remaining('group_allow'):
            group = f"名单 {remaining('group_allow')} 项"
    pm = policy.get('private_mode', 'owner') if full else 'owner'
    if not follow:
        if pm == 'all':
            private = '全部私聊'
        elif pm == 'allowlist':
            n = remaining('private_allow')
            if n:
                private = f'名单 {n} 项'
            if set(policy.get('legacy_admin_bypass', [])) & set(admins):
                private = (private + '、' if n else '') + '原授权管理员'
        elif pm == 'owner':
            if auto and admins:
                private = '跟随管理员'
            elif not auto and owner[1] and not excluded.intersection(owner):
                private = '指定主人'
    hint = ''
    if not follow and pm == 'owner' and private == '关闭':
        hint = ('请先设置 AstrBot 管理员' if auto else '主人私聊已屏蔽' if owner[1]
                else '等待主人首次私聊' if owner[0] else '尚未指定主人')
    if group == private == '关闭':
        hint = ' · '.join(filter(None, ('群名单为空' if full and not remaining('group_allow') else '', hint or '暂无可接入的会话')))
    return {'ready': bool(enabled and (group != '关闭' or private != '关闭')),
            'group': group, 'private': private, 'excluded': len(excluded), 'hint': hint if enabled else ''}


def health_report(bridge, version):
    server = bridge.server
    return {'core': core_version(), 'plugin': version, 'protocol': 3,
            'world': getattr(server, 'world_version', '') if server.connected else '',
            'service': getattr(bridge, '_service_ready', False),
            'pending': len(getattr(server, '_message_receipts', {})),
            'stats': {k: bridge.stats.get(k, 0) for k in ('accepted', 'sent', 'failed', 'skipped', 'delivery_unknown', 'send_unknown')}}
