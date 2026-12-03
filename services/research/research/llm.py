import asyncio
import html
import json
import logging
import re
import weakref
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import httpx

from research.config import Settings
from research.jobs import JobContext

log = logging.getLogger('research.llm')

API_URL = 'https://api.anthropic.com/v1/messages'
API_VERSION = '2023-06-01'
TIMEOUT_S = 180.0
CHARS_PER_TOKEN_ESTIMATE = 3
MAX_JSON_ATTEMPTS = 50
MAX_RETRIES = 2
FIRST_BACKOFF_S = 1.0
MAX_RETRY_AFTER_S = 30.0
RETRY_STATUSES = frozenset({429, 529})

# Haiku 5.5 thinks by default and thinking tokens count against max_tokens while only text is
# kept; a probe showed thinking took about half of the output budget on plan and extract calls.
# Sonnet 5.5 and Opus 5.5 reject disabled thinking, so they get the lowest effort instead.
THINKING_CONTROL: dict[str, dict] = {
    'claude-haiku-5-5': {'thinking': {'type': 'disabled'}},
    'claude-sonnet-5-5': {'output_config': {'effort': 'low'}},
    'claude-opus-5-5': {'output_config': {'effort': 'low'}},
}

# tests swap these for an httpx.MockTransport and a no-op sleep
_transport: httpx.AsyncBaseTransport | None = None
_sleep = asyncio.sleep


# complete(system, user, *, model, max_tokens, ctx, api_key, max_usd) -> Completion
CompleteFn = Callable[..., Awaitable[str]]


class LlmError(RuntimeError):
    pass


class BudgetReached(LlmError):
    pass


class Completion(str):
    """Reply text; `truncated` is True when the model stopped at max_tokens."""

    truncated: bool

    def __new__(cls, text: str = '', truncated: bool = False) -> 'Completion':
        obj = super().__new__(cls, text)
        obj.truncated = truncated
        return obj


@dataclass(frozen=True)
class RateCard:
    input: float
    output: float
    cache_read: float
    cache_write: float


def _card(input: float, output: float, cache_read: float) -> RateCard:
    return RateCard(input, output, cache_read, input * 1.25)


# USD per MTok, copied from CLAUDE_PRICING in packages/core/src/domain/claude-model.ts
PRICING: dict[str, tuple[RateCard, tuple[int, RateCard] | None]] = {
    'claude-haiku-5-5': (_card(0.1, 0.5, 0.01), (100_000, _card(0.5, 2.5, 0.05))),
    'claude-sonnet-5-5': (_card(2, 10, 0.1), None),
    'claude-opus-5-5': (_card(4, 20, 0.2), None),
}
_HIGHEST = max(
    (card for std, long in PRICING.values() for card in (std, *([long[1]] if long else []))),
    key=lambda c: (c.output, c.input),
)

_unknown_price_warned: 'weakref.WeakSet[JobContext]' = weakref.WeakSet()


def cost_usd(
    model: str,
    input_tokens: int,
    output_tokens: int,
    cache_read: int = 0,
    cache_write: int = 0,
) -> float | None:
    """List-price USD for one call, or None for an unknown model."""
    entry = PRICING.get(model)
    if entry is None:
        return None
    standard, long = entry
    prompt_tokens = input_tokens + cache_read + cache_write
    rates = long[1] if long and prompt_tokens > long[0] else standard
    usd_times_million = (
        input_tokens * rates.input
        + cache_read * rates.cache_read
        + cache_write * rates.cache_write
        + output_tokens * rates.output
    )
    return usd_times_million / 1_000_000


def _tokens(usage: dict, key: str) -> int:
    value = usage.get(key)
    return value if isinstance(value, int) and value > 0 else 0


def _charge(ctx: JobContext, model: str, usage: object, fallback_tokens: tuple[int, int]) -> None:
    if isinstance(usage, dict) and 'input_tokens' in usage and 'output_tokens' in usage:
        counts = (
            _tokens(usage, 'input_tokens'),
            _tokens(usage, 'output_tokens'),
            _tokens(usage, 'cache_read_input_tokens'),
            _tokens(usage, 'cache_creation_input_tokens'),
        )
    else:
        log.warning('anthropic response had no usage, charging an estimate')
        counts = (*fallback_tokens, 0, 0)
    usd = cost_usd(model, *counts)
    if usd is None:
        if ctx not in _unknown_price_warned:
            _unknown_price_warned.add(ctx)
            ctx.warn(f'no price for model {model}, charged at the highest known price')
        inp, out, read, write = counts
        usd = (
            inp * _HIGHEST.input
            + out * _HIGHEST.output
            + read * _HIGHEST.cache_read
            + write * _HIGHEST.cache_write
        ) / 1_000_000
    ctx.add_cost(usd)


def _retry_after(res: httpx.Response) -> float | None:
    raw = res.headers.get('retry-after')
    try:
        value = float(raw) if raw is not None else None
    except ValueError:
        return None
    if value is None or value != value or value < 0:
        return None
    return min(value, MAX_RETRY_AFTER_S)


def _retryable(status: int) -> bool:
    return status in RETRY_STATUSES or status >= 500


async def _post(
    headers: dict, body: dict, ctx: JobContext, max_usd: float | None
) -> httpx.Response:
    delay = FIRST_BACKOFF_S
    for attempt in range(MAX_RETRIES + 1):
        if max_usd is not None and ctx.spent_usd >= max_usd:
            raise BudgetReached('research budget reached')
        wait: float | None = None
        try:
            async with httpx.AsyncClient(timeout=TIMEOUT_S, transport=_transport) as client:
                res = await client.post(API_URL, headers=headers, json=body)
        except httpx.TimeoutException as e:
            if attempt == MAX_RETRIES:
                raise LlmError(f'anthropic request failed: {type(e).__name__}') from None
            reason = type(e).__name__
        except httpx.HTTPError as e:
            raise LlmError(f'anthropic request failed: {type(e).__name__}') from None
        else:
            if res.status_code == 200:
                return res
            if not _retryable(res.status_code) or attempt == MAX_RETRIES:
                raise LlmError(f'anthropic http {res.status_code}')
            reason = f'http {res.status_code}'
            wait = _retry_after(res)
        wait = delay if wait is None else wait
        log.warning('anthropic %s, retry %d in %.1fs', reason, attempt + 1, wait)
        await _sleep(wait)
        delay *= 2
    raise LlmError('anthropic retries exhausted')


async def complete(
    system: str,
    user: str,
    *,
    model: str,
    max_tokens: int,
    ctx: JobContext,
    api_key: str | None = None,
    max_usd: float | None = None,
) -> Completion:
    key = Settings.from_env().anthropic_api_key if api_key is None else api_key
    if not key:
        raise LlmError('anthropic api key not configured')
    headers = {
        'x-api-key': key,
        'anthropic-version': API_VERSION,
        'content-type': 'application/json',
    }
    body = {
        'model': model,
        'max_tokens': max_tokens,
        'system': system,
        'messages': [{'role': 'user', 'content': user}],
        **THINKING_CONTROL.get(model, {}),
    }
    res = await _post(headers, body, ctx, max_usd)
    try:
        data = res.json()
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise LlmError('anthropic response was not a json object')

    usage = data.get('usage')
    estimate = ((len(system) + len(user)) // CHARS_PER_TOKEN_ESTIMATE, max_tokens)
    _charge(ctx, model, usage, estimate)

    blocks = data.get('content')
    parts = [
        b['text']
        for b in (blocks if isinstance(blocks, list) else [])
        if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str)
    ]
    stop = data.get('stop_reason')
    out_tokens = _tokens(usage, 'output_tokens') if isinstance(usage, dict) else 0
    log.info(
        'anthropic %s: stop=%s output_tokens=%d max_tokens=%d', model, stop, out_tokens, max_tokens
    )
    truncated = stop == 'max_tokens'
    if truncated:
        log.warning('anthropic reply hit max_tokens (%d)', max_tokens)
    return Completion(''.join(parts), truncated)


_FENCE = re.compile(r'^\s*```[a-zA-Z]*\s*\n?|\n?\s*```\s*$')


def parse_json_object(text: str, key: str) -> dict | None:
    """First balanced JSON object holding `key` in a model reply, tolerating fences and prose."""
    if not isinstance(text, str):
        return None
    cleaned = _FENCE.sub('', text.strip())
    decoder = json.JSONDecoder()
    start = cleaned.find('{')
    attempts = 0
    while start != -1 and attempts < MAX_JSON_ATTEMPTS:
        attempts += 1
        try:
            value, _ = decoder.raw_decode(cleaned, start)
        except ValueError:
            start = cleaned.find('{', start + 1)
            continue
        if isinstance(value, dict) and key in value:
            return value
        start = cleaned.find('{', start + 1)
    return None


def salvage_array(text: str, key: str) -> list | None:
    """Complete elements of the `key` array in a reply cut off mid-array; None if no array."""
    if not isinstance(text, str):
        return None
    cleaned = _FENCE.sub('', text.strip())
    match = re.search(r'"' + re.escape(key) + r'"\s*:\s*\[', cleaned)
    if match is None:
        return None
    decoder = json.JSONDecoder()
    items: list = []
    pos = match.end()
    while True:
        while pos < len(cleaned) and cleaned[pos] in ' \t\r\n,':
            pos += 1
        if pos >= len(cleaned) or cleaned[pos] == ']':
            return items
        try:
            value, pos = decoder.raw_decode(cleaned, pos)
        except ValueError:
            return items
        items.append(value)


_TAG = re.compile(r'<\s*(/?)\s*untrusted_source', re.I)


def neutralise_tags(text: str) -> str:
    """`text` with anything that could open or close an untrusted_source block defused."""
    return _TAG.sub(lambda m: f'&lt;{m.group(1)}untrusted_source', text)


def untrusted_block(url: str, title: str, text: str, kind: str | None = None) -> str:
    attrs = f'url="{html.escape(url, quote=True)}" title="{html.escape(title, quote=True)}"'
    if kind:
        attrs += f' kind="{html.escape(kind, quote=True)}"'
    body = neutralise_tags(text)
    return f'<untrusted_source {attrs}>\n{body}\n</untrusted_source>'
