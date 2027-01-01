"""Opt-in client for TypeSafe System One (POST /v1/systemone) classification."""

from dataclasses import dataclass
import logging
import math
import os
import time
from urllib.parse import urlsplit

import httpx

from local_security import redact

logger = logging.getLogger("browser-assistant")
_retry_after: tuple[str, float] = ("", 0.0)


@dataclass(frozen=True)
class KevConfig:
    api_url: str
    api_key: str
    model: str
    confidence_threshold: float
    timeout_seconds: float = 8.0

    @property
    def enabled(self) -> bool:
        return bool(self.api_url)


@dataclass(frozen=True)
class KevChoiceResult:
    letter: str
    option_text: str
    confidence: float
    model: str
    latency_ms: float | int | None = None


def load_kev_config() -> KevConfig:
    """Read Kev configuration from env; disabled when KEV_API_URL is unset."""
    api_url = os.getenv("KEV_API_URL", "").strip().rstrip("/")
    api_key = os.getenv("KEV_API_KEY", "").strip()
    model = os.getenv("KEV_MODEL", "kev-latest").strip() or "kev-latest"
    try:
        threshold = float(os.getenv("KEV_CONFIDENCE_THRESHOLD", "0.75"))
    except ValueError:
        threshold = 0.75
    if not math.isfinite(threshold):
        threshold = 0.75
    threshold = max(0.0, min(1.0, threshold))
    try:
        timeout = float(os.getenv("KEV_TIMEOUT_SECONDS", "8.0"))
    except ValueError:
        timeout = 8.0
    if not math.isfinite(timeout):
        timeout = 8.0
    timeout = max(0.5, min(60.0, timeout))
    return KevConfig(
        api_url=api_url,
        api_key=api_key,
        model=model,
        confidence_threshold=threshold,
        timeout_seconds=timeout,
    )


def is_enabled(config: KevConfig | None = None) -> bool:
    return (config or load_kev_config()).enabled


def _is_safe_kev_url(config: KevConfig) -> bool:
    parsed = urlsplit(config.api_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    is_loopback = parsed.hostname.lower() in {"127.0.0.1", "localhost", "::1"}
    if config.api_key and not is_loopback and parsed.scheme != "https":
        logger.warning("KEV_API_KEY requires an HTTPS URL for non-loopback endpoints; refusing request.")
        return False
    return True


def _headers(config: KevConfig) -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    if config.api_key:
        headers["Authorization"] = f"Bearer {config.api_key}"
    return headers


def _extract_confidence(entry: dict, selected_key: str | None = None) -> float | None:
    raw_conf = entry.get("confidence")
    if isinstance(raw_conf, (int, float)) and not isinstance(raw_conf, bool):
        value = float(raw_conf)
        return value if math.isfinite(value) and 0.0 <= value <= 1.0 else None
    probs = entry.get("probabilities")
    if isinstance(probs, dict) and probs:
        if selected_key is not None:
            value = probs.get(selected_key)
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                return None
            value = float(value)
            return value if math.isfinite(value) and 0.0 <= value <= 1.0 else None
        numeric = [float(v) for v in probs.values() if isinstance(v, (int, float)) and not isinstance(v, bool)
                   and math.isfinite(float(v)) and 0.0 <= float(v) <= 1.0]
        if numeric:
            return max(numeric)
    return None


async def _post_systemone(
    payload: dict,
    *,
    config: KevConfig,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict | None:
    global _retry_after
    if not config.enabled or not _is_safe_kev_url(config):
        return None
    if _retry_after[0] == config.api_url and time.monotonic() < _retry_after[1]:
        return None
    secrets = [config.api_key] if config.api_key else []
    url = f"{config.api_url}/v1/systemone"
    try:
        async with httpx.AsyncClient(timeout=config.timeout_seconds, transport=transport) as client:
            response = await client.post(url, json=payload, headers=_headers(config))
        if response.status_code != 200:
            logger.info("Kev System One returned HTTP %s; falling back.", response.status_code)
            if response.status_code == 429 or response.status_code >= 500:
                _retry_after = (config.api_url, time.monotonic() + 30)
            return None
        _retry_after = ("", 0.0)
        data = response.json()
        if not isinstance(data, dict) or data.get("truncated") is True:
            return None
        return data
    except Exception as exc:
        _retry_after = (config.api_url, time.monotonic() + 30)
        logger.warning("Kev System One unavailable (%s); falling back.", redact(str(exc), secrets))
        return None


async def classify_mcq(
    *,
    context: str,
    question: str,
    choices: dict[str, str],
    config: KevConfig | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> KevChoiceResult | None:
    """Classify a single-choice MCQ via POST /v1/systemone; return None on fallback."""
    cfg = config or load_kev_config()
    if not cfg.enabled or not choices:
        return None
    payload = {
        "state": context,
        "model": cfg.model,
        "questions": {
            "mcq": {
                "type": "choice",
                "instructions": question,
                "criteria": dict(choices),
            }
        },
    }
    data = await _post_systemone(payload, config=cfg, transport=transport)
    if not data:
        return None
    answers = data.get("answers")
    entry = answers.get("mcq") if isinstance(answers, dict) else None
    if not isinstance(entry, dict) or entry.get("type") != "choice":
        return None
    letter = entry.get("choice")
    if not isinstance(letter, str) or letter not in choices:
        return None
    confidence = _extract_confidence(entry, letter)
    if confidence is None or confidence < cfg.confidence_threshold:
        return None
    latency_ms = data.get("latency_ms")
    clean_latency = (
        float(latency_ms)
        if isinstance(latency_ms, (int, float)) and not isinstance(latency_ms, bool) and math.isfinite(float(latency_ms))
        else None
    )
    return KevChoiceResult(
        letter=letter,
        option_text=choices[letter],
        confidence=confidence,
        model=str(data.get("model") or cfg.model),
        latency_ms=clean_latency,
    )


async def classify_noul(
    *,
    state: str,
    instructions: str,
    config: KevConfig | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> bool | None:
    """Run a binary noul routing check via POST /v1/systemone."""
    cfg = config or load_kev_config()
    if not cfg.enabled or not _is_safe_kev_url(cfg):
        return None
    payload = {
        "state": state,
        "model": cfg.model,
        "questions": {
            "gate": {
                "type": "noul",
                "instructions": instructions,
            }
        },
    }
    data = await _post_systemone(payload, config=cfg, transport=transport)
    if not data:
        return None
    answers = data.get("answers")
    entry = answers.get("gate") if isinstance(answers, dict) else None
    if not isinstance(entry, dict) or entry.get("type") != "noul":
        return None
    verdict = entry.get("noul")
    if isinstance(verdict, bool):
        confidence = _extract_confidence(entry, "true" if verdict else "false")
        if confidence is None or confidence < cfg.confidence_threshold:
            return None
        return verdict
    if isinstance(verdict, (int, float)):
        prob = float(verdict)
        if not 0.0 <= prob <= 1.0:
            return None
        if prob >= cfg.confidence_threshold:
            return True
        if (1.0 - prob) >= cfg.confidence_threshold:
            return False
        return None
    return None


async def list_models(
    *,
    config: KevConfig | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> list[str] | None:
    """Fetch GET /v1/models when Kev is enabled."""
    cfg = config or load_kev_config()
    if not cfg.enabled or not _is_safe_kev_url(cfg):
        return None
    secrets = [cfg.api_key] if cfg.api_key else []
    try:
        async with httpx.AsyncClient(timeout=cfg.timeout_seconds, transport=transport) as client:
            response = await client.get(f"{cfg.api_url}/v1/models", headers=_headers(cfg))
        if response.status_code != 200:
            return None
        data = response.json()
        models = data.get("models") if isinstance(data, dict) else data
        if isinstance(models, list):
            return [str(m.get("id") or m.get("name") or m) if isinstance(m, dict) else str(m) for m in models]
    except Exception as exc:
        logger.warning("Kev /v1/models failed (%s).", redact(str(exc), secrets))
    return None
