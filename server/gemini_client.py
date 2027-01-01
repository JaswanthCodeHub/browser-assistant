"""Opt-in Google Gemini backup provider with multi-key rotation and multimodal support."""

from __future__ import annotations

import hashlib
import logging
import os
import re
import time
from typing import Any

import httpx

from local_security import redact
from study_tools import ProviderText

logger = logging.getLogger("browser-assistant")

DEFAULT_GEMINI_MODEL = "gemini-3-flash-preview"
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
_KEY_PLACEHOLDERS = {"", "your_gemini_api_key_here", "your_google_api_key_here"}
_key_cooldowns: dict[str, float] = {}
_key_index = 0


def _key_id(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]


def _parse_retry_after(header_value: str | None, default: float = 60.0) -> float:
    if not header_value:
        return default
    try:
        delay = float(str(header_value).strip())
        if delay > 0:
            return max(1.0, min(300.0, delay))
    except ValueError:
        pass
    return default


def load_gemini_keys() -> list[str]:
    """Read deduplicated Gemini API keys from GEMINI_API_KEY and GEMINI_API_KEY_2..7."""
    keys: list[str] = []
    for env_var in ("GEMINI_API_KEY", *(f"GEMINI_API_KEY_{i}" for i in range(2, 8))):
        raw = os.getenv(env_var, "").strip()
        if raw and raw not in _KEY_PLACEHOLDERS and raw not in keys:
            keys.append(raw)
    return keys


def configured_model() -> str:
    return os.getenv("GEMINI_MODEL", DEFAULT_GEMINI_MODEL).strip() or DEFAULT_GEMINI_MODEL


def configured_models(preferred: str | None = None) -> list[str]:
    extras = [m.strip() for m in os.getenv("GEMINI_FALLBACK_MODELS", "").split(",") if m.strip()]
    ordered = [preferred or configured_model(), configured_model(), *extras]
    return list(dict.fromkeys(m for m in ordered if m))


def is_configured() -> bool:
    return bool(load_gemini_keys())


def key_count() -> int:
    return len(load_gemini_keys())


def clear_cooldowns() -> None:
    _key_cooldowns.clear()


def _scrub(text: str, keys: list[str]) -> str:
    cleaned = redact(str(text))
    for key in keys:
        if key:
            cleaned = cleaned.replace(key, "[REDACTED]")
    return cleaned


def _data_url_to_inline_data(url: str) -> dict[str, Any] | None:
    match = re.fullmatch(r"data:(image/(?:jpeg|jpg|png|webp|gif));base64,(.+)", url.strip(), re.S | re.I)
    if not match:
        return None
    mime = match.group(1).lower()
    if mime == "image/jpg":
        mime = "image/jpeg"
    data = re.sub(r"\s+", "", match.group(2))
    if not data:
        return None
    return {"inlineData": {"mimeType": mime, "data": data}}


def messages_to_gemini_payload(
    messages: list[dict[str, Any]],
    *,
    temperature: float = 0.2,
    max_output_tokens: int = 2048,
    structured: bool = True,
) -> dict[str, Any]:
    """Convert OpenAI-style chat messages (text + data URL images) into Gemini v1beta payload."""
    system_parts: list[dict[str, Any]] = []
    contents: list[dict[str, Any]] = []

    for message in messages:
        role = str(message.get("role", "user")).lower()
        raw_content = message.get("content", "")
        parts: list[dict[str, Any]] = []
        if isinstance(raw_content, str):
            if raw_content.strip():
                parts.append({"text": raw_content})
        elif isinstance(raw_content, list):
            for block in raw_content:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                    parts.append({"text": block["text"]})
                elif btype == "image_url":
                    image_url = block.get("image_url")
                    url = image_url.get("url") if isinstance(image_url, dict) else image_url
                    if isinstance(url, str):
                        inline = _data_url_to_inline_data(url)
                        if inline:
                            parts.append(inline)
        if not parts:
            continue
        if role == "system":
            system_parts.extend(parts)
            continue
        gemini_role = "model" if role == "assistant" else "user"
        contents.append({"role": gemini_role, "parts": parts})

    generation_config: dict[str, Any] = {
        "temperature": temperature,
        "maxOutputTokens": max(256, int(max_output_tokens)),
    }
    if structured:
        generation_config["responseMimeType"] = "application/json"

    payload: dict[str, Any] = {
        "contents": contents,
        "generationConfig": generation_config,
    }
    if system_parts:
        payload["systemInstruction"] = {"parts": system_parts}
    return payload


def _extract_response_text(data: dict[str, Any]) -> str:
    candidates = data.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise RuntimeError("Gemini returned no candidates")
    first = candidates[0] if isinstance(candidates[0], dict) else {}
    finish_reason = str(first.get("finishReason") or "").upper()
    if finish_reason == "MAX_TOKENS":
        raise RuntimeError("Gemini stopped at MAX_TOKENS")
    content = first.get("content")
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list):
        raise RuntimeError("Gemini returned empty content")
    text_chunks = [
        part.get("text", "")
        for part in parts
        if isinstance(part, dict) and isinstance(part.get("text"), str) and not part.get("thought")
    ]
    text = "".join(text_chunks).strip()
    if not text:
        raise RuntimeError("Gemini returned empty text")
    return text


async def try_gemini(
    messages: list[dict[str, Any]],
    *,
    model: str | None = None,
    temperature: float = 0.2,
    _token_limit: int = 1024,
    structured: bool = True,
    timeout_seconds: float = 30.0,
) -> ProviderText:
    """Call Google Gemini REST API with key rotation and model fallback."""
    global _key_index
    keys = load_gemini_keys()
    if not keys:
        raise RuntimeError("Gemini backup provider is not configured")

    models = configured_models(model)
    # Gemini 3 models count thinking tokens toward maxOutputTokens, so keep headroom for JSON.
    max_tokens = max(int(_token_limit or 1024), 2048)
    payload = messages_to_gemini_payload(
        messages,
        temperature=temperature,
        max_output_tokens=max_tokens,
        structured=structured,
    )
    if not payload.get("contents"):
        raise RuntimeError("Gemini request has no content")

    last_error = "Gemini backup request failed"
    now = time.monotonic()
    total_keys = len(keys)
    start_idx = _key_index % total_keys

    async with httpx.AsyncClient(timeout=timeout_seconds) as client:
        for offset in range(total_keys):
            idx = (start_idx + offset) % total_keys
            key = keys[idx]
            key_hash = _key_id(key)
            if _key_cooldowns.get(key_hash, 0.0) > now:
                continue
            for model_id in models:
                clean_model_id = model_id.removeprefix("models/")
                url = f"{GEMINI_API_BASE}/{clean_model_id}:generateContent"
                try:
                    response = await client.post(
                        url,
                        json=payload,
                        headers={
                            "Content-Type": "application/json",
                            "x-goog-api-key": key,
                        },
                    )
                except httpx.HTTPError as exc:
                    last_error = _scrub(f"Gemini transport error: {type(exc).__name__}", keys)
                    logger.warning("Gemini key #%d model %s transport error (%s)", idx + 1, clean_model_id, type(exc).__name__)
                    break

                if response.status_code == 200:
                    try:
                        text = _extract_response_text(response.json())
                    except Exception as exc:
                        last_error = _scrub(f"Gemini response error: {exc}", keys)
                        continue
                    _key_index = (idx + 1) % total_keys
                    _key_cooldowns.pop(key_hash, None)
                    return ProviderText(text, clean_model_id)

                status = response.status_code
                last_error = _scrub(f"Gemini HTTP {status}", keys)
                if status == 404:
                    logger.info("Gemini key #%d does not have access to %s (404); trying next model", idx + 1, clean_model_id)
                    continue
                if status in {401, 403}:
                    _key_cooldowns[key_hash] = time.monotonic() + 300.0
                    logger.warning("Gemini key #%d rejected (%d); rotating", idx + 1, status)
                    break
                if status == 429:
                    headers = getattr(response, "headers", None) or {}
                    retry_after = _parse_retry_after(headers.get("retry-after") or headers.get("Retry-After"))
                    _key_cooldowns[key_hash] = time.monotonic() + retry_after
                    logger.warning("Gemini key #%d rate-limited (429); rotating (cooldown %.0fs)", idx + 1, retry_after)
                    break
                if status >= 500:
                    logger.warning("Gemini key #%d model %s server error (%d)", idx + 1, clean_model_id, status)
                    continue
                if 400 <= status < 500:
                    raise RuntimeError(last_error)
                break

    raise RuntimeError(last_error)
