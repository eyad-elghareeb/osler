"""Pure helpers for the Osler Anki add-on (no Anki imports, unit-testable)."""
from __future__ import annotations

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

_HOST_RE = re.compile(r"^[a-z0-9.-]+$")


def normalize_origin(value):
    """Return (origin, warning) or raise ValueError.

    Exact origins only: scheme://host[:port], no path/query/credentials,
    never a wildcard. HTTPS is required except for localhost development.
    """
    if not isinstance(value, str) or not value.strip():
        raise ValueError("origin is empty")
    raw = value.strip()
    if "*" in raw:
        raise ValueError("wildcard origins are never allowed")
    parsed = urlparse(raw if "://" in raw else "https://" + raw)
    if parsed.username or parsed.password:
        raise ValueError("origin must not contain credentials")
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise ValueError("origin must not contain a path, query or fragment")
    host = (parsed.hostname or "").lower()
    if not host or not _HOST_RE.match(host):
        raise ValueError("origin host is invalid")
    warning = None
    if parsed.scheme == "http":
        if host not in ("localhost", "127.0.0.1"):
            raise ValueError("Osler origin must use HTTPS (except localhost)")
        warning = "localhost-http"
    elif parsed.scheme != "https":
        raise ValueError("Osler origin must use HTTPS")
    origin = f"{parsed.scheme}://{host}"
    if parsed.port:
        origin += f":{parsed.port}"
    return origin, warning


def merge_ankiconnect_config(config, origins, remove_wildcard=False):
    """Merge exact Osler origins into AnkiConnect's webCorsOriginList.

    Preserves every other setting and existing origin. Returns
    (new_config, added, had_wildcard). Never adds '*'.
    """
    merged = dict(config or {})
    existing = merged.get("webCorsOriginList")
    current = [o for o in existing if isinstance(o, str)] if isinstance(existing, list) else []
    had_wildcard = "*" in current
    if remove_wildcard:
        current = [o for o in current if o != "*"]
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
    merged["webCorsOriginList"] = [o for o in current if o not in drop]
    return merged


def model_field_mismatch(existing_fields, model):
    """True when a same-named note type exists with different fields.

    The add-on must never overwrite a student-edited note type.
    """
    return list(existing_fields or []) != list(model["fields"])
