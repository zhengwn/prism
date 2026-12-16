"""Webhook delivery (v0.3).

External agents register a callback URL (via the MCP ``prism_register_webhook``
tool). After a sync, the sidecar POSTs matching new items to each enabled
webhook, signed with HMAC-SHA256 so the receiver can verify authenticity.

Security note: an attacker who can register a webhook could otherwise use the
sidecar as an SSRF proxy into the local network / cloud metadata endpoint.
``assert_safe_webhook_url`` blocks non-HTTP(S) schemes and any host that
resolves to a loopback / private / link-local / reserved / multicast address.
It runs at registration and before each delivery. Delivery connects directly
to a validated address while retaining the original HTTP and TLS hostname.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import json
import logging
import secrets
import socket
import uuid
from typing import Any

import httpx

from prism_sidecar import config, privacy, store

log = logging.getLogger(__name__)

# Item fields delivered in a webhook payload — the compact projection, same
# shape prism_recent_items returns. Kept here (not imported from mcp_server)
# so the sidecar delivery path never imports the MCP module.
_ITEM_KEYS = (
    "id", "sourceId", "sourceName", "url", "title", "summary",
    "tags", "author", "publishedAt", "status", "contentType", "durationSec",
)

SIGNATURE_HEADER = "X-Prism-Signature"
DELIVERY_HEADER = "X-Prism-Delivery"


class UnsafeWebhookURL(ValueError):
    """Raised when a webhook URL is not a safe public HTTP(S) target."""


def generate_secret() -> str:
    """A URL-safe signing secret handed to the agent once at registration."""
    return secrets.token_urlsafe(32)


def _ip_is_unsafe(ip: str) -> bool:
    addr = ipaddress.ip_address(ip)
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return not addr.is_global or addr.is_multicast or addr.is_reserved


def _parse_webhook_url(url: str) -> httpx.URL:
    """Validate using the same URL parser as the transport."""
    try:
        parsed = httpx.URL(url)
    except (httpx.InvalidURL, ValueError) as exc:
        raise UnsafeWebhookURL("invalid webhook URL") from exc
    if parsed.scheme not in ("http", "https"):
        raise UnsafeWebhookURL(
            f"webhook url must be http(s), got scheme {parsed.scheme!r}"
        )
    if not parsed.raw_host:
        raise UnsafeWebhookURL("webhook URL has no host")
    if parsed.port is not None and not 1 <= parsed.port <= 65535:
        raise UnsafeWebhookURL("webhook URL has an invalid port")
    return parsed


def _check_resolved_ips(host: str, resolved: list[str]) -> None:
    """Raise UnsafeWebhookURL unless every resolved IP is public."""
    if not resolved:
        raise UnsafeWebhookURL(f"webhook host {host!r} resolved to nothing")
    for ip in resolved:
        if _ip_is_unsafe(ip):
            raise UnsafeWebhookURL(
                f"webhook host {host!r} resolves to a non-public address ({ip}); "
                "loopback / private / link-local targets are blocked"
            )


def assert_safe_webhook_url(url: str) -> None:
    """Raise UnsafeWebhookURL unless ``url`` is an http(s) URL whose host
    resolves entirely to public addresses.

    Synchronous variant — ``socket.getaddrinfo`` BLOCKS. Fine from sync
    code and tests; on the event loop use
    :func:`assert_safe_webhook_url_async` instead, or a slow DNS lookup
    stalls every coroutine in the process.
    """
    parsed = _parse_webhook_url(url)
    host = parsed.raw_host.decode("ascii")
    try:
        infos = socket.getaddrinfo(host, parsed.port, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise UnsafeWebhookURL(f"cannot resolve webhook host {host!r}: {exc}") from exc
    _check_resolved_ips(host, [info[4][0] for info in infos])


async def assert_safe_webhook_url_async(url: str) -> None:
    """Async variant of :func:`assert_safe_webhook_url` for registration."""
    await _resolve_webhook(_parse_webhook_url(url))


async def _resolve_webhook(url: httpx.URL) -> list[str]:
    host = url.raw_host.decode("ascii")
    loop = asyncio.get_running_loop()
    try:
        async with asyncio.timeout(config.WEBHOOK_TIMEOUT_SEC):
            infos = await loop.getaddrinfo(host, url.port, proto=socket.IPPROTO_TCP)
    except (socket.gaierror, TimeoutError) as exc:
        raise UnsafeWebhookURL(f"cannot resolve webhook host {host!r}: {exc}") from exc
    addresses = list(dict.fromkeys(info[4][0] for info in infos))
    _check_resolved_ips(host, addresses)
    return addresses


def sign(secret: str, body: bytes) -> str:
    """The value for the X-Prism-Signature header: ``sha256=<hex hmac>``."""
    mac = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return f"sha256={mac}"


def _brief_item(item: Any) -> dict[str, Any]:
    full = item.model_dump(by_alias=True, mode="json")
    return {k: full[k] for k in _ITEM_KEYS}


def _matches(webhook: store.Webhook, item: Any) -> bool:
    if webhook.source_id is not None and item.source_id != webhook.source_id:
        return False
    if webhook.tag is not None and webhook.tag not in (item.tags_zh or []):
        return False
    return True


async def _deliver_one(
    webhook: store.Webhook,
    matched: list[Any],
) -> None:
    """POST matched items to one webhook and record the result."""
    body = json.dumps(
        {
            "event": "items.new",
            "webhookId": webhook.id,
            "count": len(matched),
            "items": [_brief_item(i) for i in matched],
        },
        ensure_ascii=False,
    ).encode()
    delivery_id = uuid.uuid4().hex
    try:
        url = _parse_webhook_url(webhook.url)
        addresses = await _resolve_webhook(url)
        headers = {
            "Host": url.netloc.decode("ascii"),
            "Content-Type": "application/json",
            SIGNATURE_HEADER: sign(webhook.secret, body),
            DELIVERY_HEADER: delivery_id,
        }
        # Connect to a checked IP, without an environment proxy or a second
        # DNS lookup. Preserve the hostname for HTTP and TLS verification.
        async with httpx.AsyncClient(
            timeout=config.WEBHOOK_TIMEOUT_SEC, trust_env=False, follow_redirects=False,
        ) as client:
            for index, address in enumerate(addresses):
                try:
                    async with client.stream(
                        "POST", url.copy_with(host=address), content=body, headers=headers,
                        extensions={"sni_hostname": url.raw_host.decode("ascii")},
                    ) as response:
                        status_code = response.status_code
                    break
                except (httpx.ConnectError, httpx.ConnectTimeout):
                    if index == len(addresses) - 1:
                        raise
        ok = 200 <= status_code < 300
        status = f"HTTP {status_code}"
        if not ok:
            log.warning(
                "[webhook] %s delivery got %s", webhook.id, status,
            )
    except Exception as exc:  # noqa: BLE001 — one bad webhook must not break sync
        ok = False
        status = f"error: {exc}"
        log.warning("[webhook] %s delivery failed: %s", webhook.id, exc)
    await store.record_webhook_delivery(
        webhook.id, ok=ok, status=status, max_fails=config.WEBHOOK_MAX_FAILS,
    )


async def dispatch_for_items(item_ids: list[str]) -> None:
    """Fan new items out to matching enabled webhooks. Never raises.

    Called from the sync pipeline after a source syncs successfully. A no-op
    when there are no items or no webhooks, so the common case is one cheap
    query.
    """
    if not item_ids:
        return
    try:
        webhooks = await store.list_enabled_webhooks()
        if not webhooks:
            return
        items = []
        for item_id in item_ids:
            item = await store.get_item(item_id)
            if item is not None:
                items.append(item)
        if not items:
            return
        for webhook in webhooks:
            matched = [it for it in items if _matches(webhook, it)]
            if matched:
                if not (await privacy.read()).webhooks:
                    return
                try:
                    await _deliver_one(webhook, matched)
                except Exception:  # noqa: BLE001
                    log.exception("[webhook] %s could not record delivery", webhook.id)
    except Exception:  # noqa: BLE001 — dispatch is best-effort, never break sync
        log.exception("[webhook] dispatch failed")
