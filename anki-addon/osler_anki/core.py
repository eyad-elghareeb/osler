"""Pure helpers for the Osler Anki add-on (no Anki imports, unit-testable)."""
from __future__ import annotations

import ipaddress
import re
from urllib.parse import urlparse

ANKICONNECT_ADDON_ID = "2055492159"
ANKICONNECT_URL = "https://ankiweb.net/shared/info/2055492159"
ADDON_VERSION = "1.0.0"

# Field order is frozen and must match the Osler Worker .apkg writer
# (cloudflare/worker/src/apkg/collection.ts) and the AnkiConnect client.
MODELS = [
    {
        "id": 1720000000003,
        "name": "Osler MCQ",
        "fields": ["Question", "Choices", "CorrectIndexes", "Answer", "Explanation",
                   "Images", "Source", "PersonalNotes", "OslerIdentity", "OslerHash"],
        "css": ".card{font-family:sans-serif;font-size:20px;text-align:start;line-height:1.55}"
               ".osler-choice{display:block;width:100%;text-align:start;margin:.4em 0;padding:.6em;"
               "border:1px solid #888;border-radius:.5em;background:transparent;color:inherit}"
               ".osler-choice.correct{border-color:#1a7f37;background:rgba(26,127,55,.15)}"
               ".osler-choice.wrong{border-color:#cf222e;background:rgba(207,34,46,.15)}",
        "templates": [{
            "name": "MCQ",
            "qfmt": "{{Question}}<div id='osler-choices'>{{Choices}}</div>"
                    "<script>(function(){var correct='{{CorrectIndexes}}'.split(',').map(Number);"
                    "document.querySelectorAll('.osler-choice').forEach(function(b,i){"
                    "b.addEventListener('click',function(){"
                    "document.querySelectorAll('.osler-choice').forEach(function(x,j){"
                    "x.disabled=true;if(correct.indexOf(j)>=0)x.classList.add('correct');});"
                    "if(correct.indexOf(i)<0)b.classList.add('wrong');});});})();</script>",
            "afmt": "{{FrontSide}}<hr id=answer>{{Answer}}{{Explanation}}{{Images}}{{Source}}"
                    "{{#PersonalNotes}}<div>{{PersonalNotes}}</div>{{/PersonalNotes}}",
        }],
    },
    {
        "id": 1720000000004,
        "name": "Osler Written",
        "fields": ["Question", "ModelAnswer", "Explanation", "Images", "Source",
                   "PersonalNotes", "OslerIdentity", "OslerHash"],
        "css": ".card{font-family:sans-serif;font-size:20px;text-align:start;line-height:1.55}",
        "templates": [{
            "name": "Written",
            "qfmt": "{{Question}}",
            "afmt": "{{FrontSide}}<hr id=answer>{{ModelAnswer}}{{Explanation}}{{Images}}{{Source}}"
                    "{{#PersonalNotes}}<div>{{PersonalNotes}}</div>{{/PersonalNotes}}",
        }],
    },
    {
        "id": 1720000000001,
        "name": "Osler Basic",
        "fields": ["Front", "Back"],
        "css": ".card{font-family:sans-serif;font-size:20px;text-align:start;line-height:1.55}",
        "templates": [{"name": "Card 1", "qfmt": "{{Front}}",
                       "afmt": "{{FrontSide}}<hr id=answer>{{Back}}"}],
    },
    {
        "id": 1720000000002,
        "name": "Osler Cloze",
        "fields": ["Text", "Extra"],
        "css": ".card{font-family:sans-serif;font-size:20px;text-align:start;line-height:1.55}"
               ".cloze{font-weight:bold;color:#0969da}",
        "templates": [{"name": "Cloze", "qfmt": "{{cloze:Text}}",
                       "afmt": "{{cloze:Text}}<br>{{Extra}}"}],
        "cloze": True,
    },
]

_DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_DEFAULT_PORTS = {"http": 80, "https": 443}


def _canonical_host(host):
    """Return (serialized host, is_loopback), or raise ValueError.

    The serialized form is the one a browser puts in its Origin header:
    IPv6 in brackets and compressed, DNS labels lower-case. A trailing
    root dot is preserved because the browser preserves it too.
    """
    if not host:
        raise ValueError("origin host is invalid")
    if ":" in host:
        try:
            address = ipaddress.IPv6Address(host)
        except ValueError:
            raise ValueError("origin host is invalid") from None
        return f"[{address.compressed}]", address.is_loopback

    trailing_dot = host.endswith(".")
    dns_host = host[:-1] if trailing_dot else host
    if not dns_host or len(dns_host) > 253:
        raise ValueError("origin host is invalid")

    # Browsers also accept inet_aton spellings (0177.0.0.1, 2130706433)
    # and then serialize a different host. Refuse those spellings instead
    # of writing an origin that can never match, or silently rewriting
    # what the student typed into a different-looking address.
    if re.fullmatch(r"[0-9.]+", dns_host):
        try:
            address = ipaddress.IPv4Address(dns_host)
        except ValueError:
            raise ValueError("origin host is invalid") from None
        if str(address) != dns_host:
            raise ValueError("origin host is invalid")
        return host, address.is_loopback

    labels = dns_host.split(".")
    for label in labels:
        if not _DNS_LABEL_RE.fullmatch(label):
            raise ValueError("origin host is invalid")
        if label.startswith("xn--"):
            try:
                label.encode("idna")
            except UnicodeError:
                raise ValueError("origin host is invalid") from None
    return host, dns_host == "localhost"


def normalize_origin(value):
    """Return (origin, warning) or raise ValueError.

    Exact origins only: scheme://host[:port], no path/query/credentials,
    never a wildcard. HTTPS is required except for loopback development.
    The result is browser-canonical, including omitting a default port,
    because AnkiConnect compares it with the Origin header exactly.
    """
    if not isinstance(value, str) or not value.strip():
        raise ValueError("origin is empty")
    raw = value.strip()
    if "*" in raw:
        raise ValueError("wildcard origins are never allowed")
    # urlparse silently strips tabs/newlines, which would join two host
    # fragments into a third host. Reject every control/space/backslash
    # spelling instead of guessing what was meant.
    if any(ord(char) <= 0x20 or ord(char) == 0x7F for char in raw) or "\\" in raw:
        raise ValueError("origin host is invalid")
    if "?" in raw or "#" in raw:
        raise ValueError("origin must not contain a path, query or fragment")

    candidate = raw
    if candidate.startswith("//"):
        candidate = "https:" + candidate
    elif "://" not in candidate:
        candidate = "https://" + candidate
    parsed = urlparse(candidate)
    scheme = parsed.scheme.lower()
    if scheme not in _DEFAULT_PORTS:
        raise ValueError("Osler origin must use HTTPS")
    if "@" in parsed.netloc:
        raise ValueError("origin must not contain credentials")
    if parsed.path not in ("", "/"):
        raise ValueError("origin must not contain a path, query or fragment")
    try:
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        raise ValueError("origin host or port is invalid") from None
    serialized_host, is_loopback = _canonical_host(host)
    if port is not None and not 1 <= port <= 65535:
        raise ValueError("origin port is invalid")

    warning = None
    if scheme == "http":
        if not is_loopback:
            raise ValueError("Osler origin must use HTTPS (except localhost)")
        warning = "localhost-http"
    origin = f"{scheme}://{serialized_host}"
    if port is not None and port != _DEFAULT_PORTS[scheme]:
        origin += f":{port}"
    return origin, warning


def _canonical_existing(origin):
    """Canonicalize a stored http(s) origin; preserve anything else."""
    try:
        return normalize_origin(origin)[0]
    except (TypeError, ValueError):
        return origin


def merge_ankiconnect_config(config, origins, remove_wildcard=False):
    """Merge exact Osler origins into AnkiConnect's webCorsOriginList.

    Preserves every other setting and existing origin. Returns
    (new_config, added, had_wildcard). Never adds '*'.
    """
    merged = dict(config or {})
    existing = merged.get("webCorsOriginList")
    stored = [o for o in existing if isinstance(o, str)] if isinstance(existing, list) else []
    had_wildcard = "*" in stored
    if remove_wildcard:
        stored = [o for o in stored if o != "*"]
    # A stored default-port spelling is the same origin but never matches
    # the browser header; canonicalize and de-duplicate it in place while
    # preserving unrelated entries such as file:// exactly as they are.
    current = []
    for origin in stored:
        canonical = _canonical_existing(origin)
        if canonical not in current:
            current.append(canonical)
    added = []
    for origin in origins:
        normalized, _ = normalize_origin(origin)
        if normalized not in current:
            current.append(normalized)
            added.append(normalized)
    merged["webCorsOriginList"] = current
    return merged, added, had_wildcard


def remove_origins(config, origins):
    merged = dict(config or {})
    drop = set()
    for origin in origins:
        try:
            drop.add(normalize_origin(origin)[0])
        except ValueError:
            drop.add(origin)
    existing = merged.get("webCorsOriginList")
    current = [o for o in existing if isinstance(o, str)] if isinstance(existing, list) else []
    merged["webCorsOriginList"] = [
        o for o in current if o not in drop and _canonical_existing(o) not in drop
    ]
    return merged


def model_field_mismatch(existing_fields, model):
    """True when a same-named note type exists with different fields.

    The add-on must never overwrite a student-edited note type.
    """
    return list(existing_fields or []) != list(model["fields"])
