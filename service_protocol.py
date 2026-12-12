"""Optional read-only service for other local AstrBot plugins."""
from typing import Protocol
from astrbot.api.star import service_contract


@service_contract('coo-health')
class BridgeHealth(Protocol):
    """Anonymous bridge status, without chat text or account identifiers."""

    async def snapshot(self) -> dict:
        """Read connection state, versions, aggregate counters and route counts."""
        ...


class HealthProvider(BridgeHealth):
    def __init__(self, bridge):
        self.bridge = bridge

    async def snapshot(self) -> dict:
        routes = self.bridge._platform_routes()
        return {**self.bridge.server.health(), 'connected': self.bridge.server.connected,
                'routes': len(routes), 'ready': sum(bool(r.get('scope', {}).get('ready')) for r in routes)}
