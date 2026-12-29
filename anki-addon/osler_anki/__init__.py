"""Osler Anki Setup add-on.

Setup/verification only: it helps the student install AnkiConnect (with
explicit confirmation, from the official AnkiWeb add-on), allow their exact
Osler origin(s) in AnkiConnect, create the Osler note types, and test the
local connection. It is not a delivery channel: no queue, no polling, no
task pulling, no AnkiWeb password. Export itself happens from the Osler
website talking to AnkiConnect on 127.0.0.1:8765, or via a .apkg download.
"""
from __future__ import annotations

import json
import urllib.request

from .core import (
    ADDON_VERSION,
    ANKICONNECT_ADDON_ID,
    ANKICONNECT_URL,
    MODELS,
    merge_ankiconnect_config,
    model_field_mismatch,
    normalize_origin,
    remove_origins,
)

try:
    from aqt import mw
    from aqt.qt import (
        QAction, QDialog, QHBoxLayout, QLabel, QLineEdit, QListWidget,
        QMessageBox, QPushButton, QVBoxLayout,
    )
    from aqt.utils import showInfo, showWarning
except Exception:  # pragma: no cover - outside Anki (tests, packaging)
    mw = None

STRINGS = {
    "ar": {
        "title": "إعداد Osler مع Anki",
        "intro": "الإضافة دي للإعداد والتحقق بس: بتساعدك تثبّت AnkiConnect وتسمح لعنوان Osler بتاعك بالظبط وتجهّز أنواع الكروت. مفيش طابور ومفيش توصيل من هنا، والتصدير بيحصل من موقع Osler أو بملف .apkg.",
        "origin": "عنوان نسخة Osler (مثال: https://osler.example.com)",
        "add": "إضافة العنوان والسماح بيه في AnkiConnect",
        "remove": "حذف العنوان المحدد",
        "models": "إنشاء/التحقق من أنواع كروت Osler",
        "test": "اختبار اتصال AnkiConnect",
        "install": "تثبيت AnkiConnect",
        "status_ok": "AnkiConnect بيرد. افتح Osler وجرّب التصدير، وبعدها اعمل Sync في Anki لو عايز الكروت على أجهزة تانية.",
        "status_fail": "AnkiConnect مش بيرد. اتأكد إنه متثبت وإن Anki اتعمل له Restart بعد التثبيت.",
        "install_confirm": "هنثبّت AnkiConnect من مصدره الرسمي على AnkiWeb Add-ons (كود %s) عشان موقع Osler يقدر يكلّم Anki على جهازك. ممكن Anki يحتاج Restart بعدها. نكمل؟",
        "install_manual": "التثبيت التلقائي مش متاح هنا. ثبّته يدويًا: Tools → Add-ons → Get Add-ons… وحط الكود %s وبعدين اعمل Restart لـ Anki. ملف .apkg لسه متاح من Osler في أي وقت.",
        "wildcard": "لقينا '*' في إعدادات AnkiConnect، وده بيسمح لأي موقع. شيله من إعدادات AnkiConnect وخلي العناوين المحددة بس.",
        "https_warn": "العنوان ده مش HTTPS. كمّل بس لو ده تطوير محلي وانت فاهم المخاطرة.",
        "model_mismatch": "نوع الكارت %s موجود بحقول مختلفة، فمش هنغيّره. راجعه بنفسك أو سمّيه اسم تاني وشغّل الإعداد تاني.",
        "done": "تمام.",
    },
    "en": {
        "title": "Osler Anki Setup",
        "intro": "Setup and verification only: install AnkiConnect, allow your exact Osler origin, and create the Osler note types. No queue and no delivery here; export happens from the Osler website or via a .apkg file.",
        "origin": "Osler instance origin (e.g. https://osler.example.com)",
        "add": "Add origin and allow it in AnkiConnect",
        "remove": "Remove selected origin",
        "models": "Create/verify Osler note types",
        "test": "Test AnkiConnect connection",
        "install": "Install AnkiConnect",
        "status_ok": "AnkiConnect is responding. Open Osler and export, then sync in Anki if you want the cards on other devices.",
        "status_fail": "AnkiConnect is not responding. Make sure it is installed and Anki was restarted after installing.",
        "install_confirm": "Install AnkiConnect from its official AnkiWeb Add-ons source (code %s) so the Osler website can talk to Anki on this device? Anki may need a restart afterwards.",
        "install_manual": "Automatic install is not available here. Install manually: Tools → Add-ons → Get Add-ons…, enter code %s, then restart Anki. The .apkg download in Osler stays available either way.",
        "wildcard": "Found '*' in AnkiConnect config, which allows any website. Remove it in AnkiConnect config and keep exact origins only.",
        "https_warn": "This origin is not HTTPS. Continue only for local development you understand.",
        "model_mismatch": "Note type %s exists with different fields, so it was left untouched. Review it yourself or rename it and run setup again.",
        "done": "Done.",
    },
}


def _lang():
    try:
        config = mw.addonManager.getConfig(__name__.split(".")[0]) or {}
        return "en" if config.get("language") == "en" else "ar"
    except Exception:
        return "ar"


def _t(key):
    return STRINGS[_lang()][key]


def _own_config():
    return mw.addonManager.getConfig(__name__.split(".")[0]) or {"origins": [], "language": "ar"}


def _save_own_config(config):
    mw.addonManager.writeConfig(__name__.split(".")[0], config)


def ankiconnect_installed():
    try:
        return ANKICONNECT_ADDON_ID in mw.addonManager.allAddons()
    except Exception:
        return False


def ankiconnect_responding(timeout=3):
    try:
        request = urllib.request.Request(
            "http://127.0.0.1:8765",
            data=json.dumps({"action": "version", "version": 6}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return payload.get("error") is None and isinstance(payload.get("result"), int)
    except Exception:
        return False


def install_ankiconnect():
    """Explicit-confirmation install from the official AnkiWeb add-on.

    Tries Anki's own add-on manager APIs; if this Anki version does not
    expose a programmatic install, shows the short manual steps with the
    official code. Never installs silently or from an unofficial source.
    """
    answer = QMessageBox.question(
        mw, _t("title"), _t("install_confirm") % ANKICONNECT_ADDON_ID,
        QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
    )
    if answer != QMessageBox.StandardButton.Yes:
        return
    manager = mw.addonManager
    for method_name in ("installAddon", "download_and_install", "downloadAndInstall"):
        method = getattr(manager, method_name, None)
        if callable(method):
            try:
                method(ANKICONNECT_ADDON_ID)
                showInfo(_t("done"))
                return
            except Exception:
                break
    showWarning(_t("install_manual") % ANKICONNECT_ADDON_ID)


def allow_origin(origin):
    normalized, warning = normalize_origin(origin)
    if warning:
        showWarning(_t("https_warn"))
    config = _own_config()
    origins = [o for o in config.get("origins", []) if isinstance(o, str)]
    if normalized not in origins:
        origins.append(normalized)
    config["origins"] = origins
    _save_own_config(config)
    if ankiconnect_installed():
        current = mw.addonManager.getConfig(ANKICONNECT_ADDON_ID) or {}
        merged, _added, had_wildcard = merge_ankiconnect_config(current, origins)
        mw.addonManager.writeConfig(ANKICONNECT_ADDON_ID, merged)
        if had_wildcard:
            showWarning(_t("wildcard"))
    return normalized


def forget_origin(origin):
    config = _own_config()
    config["origins"] = [o for o in config.get("origins", []) if o != origin]
    _save_own_config(config)
    if ankiconnect_installed():
        current = mw.addonManager.getConfig(ANKICONNECT_ADDON_ID) or {}
        mw.addonManager.writeConfig(ANKICONNECT_ADDON_ID, remove_origins(current, [origin]))


def ensure_models():
    """Create Osler note types if missing; never overwrite edited ones."""
    problems = []
    models = mw.col.models
    for spec in MODELS:
        existing = models.by_name(spec["name"])
        if existing is not None:
            fields = [field["name"] for field in existing.get("flds", [])]
            if model_field_mismatch(fields, spec):
                problems.append(_t("model_mismatch") % spec["name"])
            continue
        model = models.new(spec["name"])
        model["id"] = spec["id"]
        if spec.get("cloze"):
            model["type"] = 1
        for field_name in spec["fields"]:
            models.add_field(model, models.new_field(field_name))
        model["css"] = spec["css"]
        for template in spec["templates"]:
            card = models.new_template(template["name"])
            card["qfmt"] = template["qfmt"]
            card["afmt"] = template["afmt"]
            models.add_template(model, card)
        models.add(model)
    return problems


if mw is not None:
    class SetupDialog(QDialog):
        def __init__(self, parent=None):
            super().__init__(parent)
            self.setWindowTitle(_t("title"))
            layout = QVBoxLayout(self)
            intro = QLabel(_t("intro"))
            intro.setWordWrap(True)
            layout.addWidget(intro)
            self.origin_input = QLineEdit()
            self.origin_input.setPlaceholderText(_t("origin"))
            layout.addWidget(self.origin_input)
            self.origins_list = QListWidget()
            layout.addWidget(self.origins_list)
            self.refresh_origins()
            buttons = [
                (_t("add"), self.on_add),
                (_t("remove"), self.on_remove),
                (_t("models"), self.on_models),
                (_t("test"), self.on_test),
                (_t("install"), install_ankiconnect),
            ]
            for label, handler in buttons:
                button = QPushButton(label)
                button.clicked.connect(handler)
                layout.addWidget(button)
            self.status = QLabel(f"Osler Anki Setup {ADDON_VERSION} · AnkiConnect: {ANKICONNECT_URL}")
            self.status.setWordWrap(True)
            layout.addWidget(self.status)

        def refresh_origins(self):
            self.origins_list.clear()
            for origin in _own_config().get("origins", []):
                self.origins_list.addItem(origin)

        def on_add(self):
            try:
                allow_origin(self.origin_input.text())
            except ValueError as error:
                showWarning(str(error))
                return
            self.origin_input.clear()
            self.refresh_origins()
            showInfo(_t("done"))

        def on_remove(self):
            item = self.origins_list.currentItem()
            if item is not None:
                forget_origin(item.text())
                self.refresh_origins()

        def on_models(self):
            problems = ensure_models()
            if problems:
                showWarning("\n".join(problems))
            else:
                showInfo(_t("done"))

        def on_test(self):
            showInfo(_t("status_ok") if ankiconnect_responding() else _t("status_fail"))


    def open_setup():
        dialog = SetupDialog(mw)
        dialog.exec()

if mw is not None:
    action = QAction("Osler Anki Setup", mw)
    action.triggered.connect(open_setup)
    mw.form.menuTools.addAction(action)
