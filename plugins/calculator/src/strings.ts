"use client";

/**
 * Calculator copy (English + Arabic) — plugin-specific strings live in
 * the plugin folder, not in the host dictionaries (Eyad's rule: core
 * keeps only the universal connection/base; the host i18n provider
 * still supplies the current language). Keys keep their historical
 * `calculator.*` (simple keypad) and `sciCalc.*` (scientific
 * calculator) names so call sites read the same as before the move.
 */

import { useI18n } from "@/components/osler/i18n-provider";

const EN = {
  "calculator.title": "Calculator",
  "calculator.history": "History",
  "calculator.clearHistory": "Clear history",
  "calculator.emptyHistory": "No calculations yet",
  "calculator.lastAnswer": "Insert last answer",
  "calculator.memoryAdd": "Add to memory",
  "calculator.memoryRecall": "Recall memory",
  "calculator.memoryClear": "Clear memory",
  "calculator.angleDeg": "Angle mode: degrees. Tap to switch to radians.",
  "calculator.angleRad": "Angle mode: radians. Tap to switch to degrees.",
  "sciCalc.title": "Scientific calculator",
  "sciCalc.open": "Open scientific calculator",
  "sciCalc.float": "Floating calculator",
  "sciCalc.close": "Close calculator",
  "sciCalc.copy": "Copy result",
  "sciCalc.shiftEqualsCopy": "= — SHIFT+= copies the result",
  "sciCalc.copied": "Result copied",
  "sciCalc.copyFailed": "Nothing to copy yet — calculate something first",
  "sciCalc.insertNote": "Insert into note",
  "sciCalc.inserted": "Inserted into your note",
  "sciCalc.noFirmwareTitle": "No firmware loaded",
  "sciCalc.noFirmwareBody": "You selected the ROM engine but no ROM is loaded. Load your .bin file in the plugin settings, or switch the engine back to clean-room WASM there. The file stays in this browser only and never reaches the server.",
  "sciCalc.openSettings": "Open plugin settings",
  "sciCalc.loading": "Starting calculator…",
  "sciCalc.retry": "Try again",
  "sciCalc.loadFailed": "The calculator core could not load. Check your connection and reopen it.",
  "sciCalc.cleanRoom": "Clean-room engine",
  "sciCalc.cleanRoomHelp": "The clean-room WASM engine is the default: no file is needed; it works offline after it has loaded once on this device. Loading your own ROM below is optional — loading one selects the ROM engine for you; switch back to clean-room WASM in the settings below any time.",
  "sciCalc.firmware": "Firmware",
  "sciCalc.firmwareHelp": "Load your own fx-991ES PLUS firmware file (.bin, exactly 131,072 bytes; 2nd edition v5.00.0022 or Ver.4). It is stored only in this browser, never uploaded, and deleted when you uninstall the plugin.",
  "sciCalc.firmwareLoaded": "Loaded: {model} · {build}",
  "sciCalc.firmwareNone": "No firmware file loaded on this browser yet.",
  "sciCalc.firmwareLoad": "Load firmware file",
  "sciCalc.firmwareReplace": "Replace firmware file",
  "sciCalc.firmwareRemove": "Remove firmware",
  "sciCalc.firmwareBadSize": "That file is not 131,072 bytes, so it is not an fx-991ES PLUS firmware image. Nothing was loaded.",
  "sciCalc.firmwareBadStamp": "That image has no known fx-991ES PLUS stamp (found \"{stamp}\"). Nothing was loaded.",
  "sciCalc.firmwareSaved": "Firmware saved in this browser — ROM engine selected",
  "sciCalc.firmwareSavedSessionOnly": "Firmware saved and running now, but the engine choice could not be saved. Pick the ROM engine below and press Save settings.",
  "sciCalc.firmwareRemoved": "Firmware removed — back to the clean-room engine",
  "sciCalc.firmwareRemoveFailed": "The firmware could not be deleted from this browser. Close other Osler tabs and try again.",
  "sciCalc.resetPosition": "Reset floating position",
  "sciCalc.positionReset": "Floating calculator position reset",
  "sciCalc.cover": "Cover reference",
  "sciCalc.coverTitle": "Inside the cover",
  "sciCalc.coverIntro": "The quick reference printed inside the sliding cover: reset keys, scientific constants and unit conversions.",
  "sciCalc.coverQuickKeys": "Quick keys",
  "sciCalc.coverReset": "Initialize (reset everything)",
  "sciCalc.coverContrast": "Display contrast",
  "sciCalc.coverMode": "Calculation mode",
  "sciCalc.coverAngle": "Angle unit",
  "sciCalc.coverFraction": "Fraction / decimal result",
  "sciCalc.coverQr": "Authenticity QR check",
  "sciCalc.coverConstants": "Scientific constants",
  "sciCalc.coverConstantsHow": "Press SHIFT + 7 (CONST), then the two-digit number.",
  "sciCalc.coverConversions": "Unit conversions",
  "sciCalc.coverConversionsHow": "Enter the value, press SHIFT + 8 (CONV), then the two-digit number and =.",
  "sciCalc.coverNote": "Reference data as printed inside the cover, recreated in Osler's own layout.",
  "sciCalc.uninstallWarn": "Uninstalling deletes the firmware file stored in this browser. You will need to load it again if you reinstall.",
} as const;

export type CalculatorCopyKey = keyof typeof EN;

const AR: Record<CalculatorCopyKey, string> = {
  "calculator.title": "آلة حاسبة",
  "calculator.history": "السجل",
  "calculator.clearHistory": "مسح السجل",
  "calculator.emptyHistory": "لا حسابات بعد",
  "calculator.lastAnswer": "إدخال آخر نتيجة",
  "calculator.memoryAdd": "إضافة إلى الذاكرة",
  "calculator.memoryRecall": "استدعاء الذاكرة",
  "calculator.memoryClear": "مسح الذاكرة",
  "calculator.angleDeg": "وضع الزوايا: درجات. اضغط للتبديل إلى الراديان",
  "calculator.angleRad": "وضع الزوايا: راديان. اضغط للتبديل إلى الدرجات",
  "sciCalc.title": "آلة حاسبة علمية",
  "sciCalc.open": "افتح الآلة الحاسبة العلمية",
  "sciCalc.float": "آلة حاسبة عائمة",
  "sciCalc.close": "اقفل الآلة الحاسبة",
  "sciCalc.copy": "انسخ النتيجة",
  "sciCalc.shiftEqualsCopy": "= — SHIFT+= بينسخ النتيجة",
  "sciCalc.copied": "النتيجة اتنسخت",
  "sciCalc.copyFailed": "مفيش حاجة تتنسخ لسه — احسب حاجة الأول",
  "sciCalc.insertNote": "حطّها في النوت",
  "sciCalc.inserted": "اتحطّت في النوت",
  "sciCalc.noFirmwareTitle": "مفيش فيرموير محمّل",
  "sciCalc.noFirmwareBody": "انت اخترت محرك ROM بس مفيش ROM محمّل. حمّل ملف .bin بتاعك من إعدادات الإضافة، أو رجّع المحرك لـ WASM النظيف من هناك. الملف بيقعد في متصفحك بس ومبيوصلش للسيرفر أبدًا.",
  "sciCalc.openSettings": "افتح إعدادات الإضافة",
  "sciCalc.loading": "الآلة بتشتغل…",
  "sciCalc.retry": "حاول تاني",
  "sciCalc.loadFailed": "قلب الآلة مقدرش يتحمّل. شيّك على النت وافتحها تاني.",
  "sciCalc.cleanRoom": "محرك نظيف",
  "sciCalc.cleanRoomHelp": "محرك WASM النظيف هو الافتراضي: مش محتاج ملف وبيشتغل من غير نت بعد ما يتحمّل مرة على الجهاز ده. تحميل الـ ROM بتاعك تحت اختياري — وأول ما تحمّله هنختار محرك ROM مكانك؛ وتقدر ترجع لـ WASM النظيف من الإعدادات تحت في أي وقت.",
  "sciCalc.firmware": "الفيرموير",
  "sciCalc.firmwareHelp": "حمّل ملف فيرموير fx-991ES PLUS بتاعك (.bin، بالظبط 131,072 بايت؛ الإصدار التاني v5.00.0022 أو Ver.4). بيتحفظ في متصفحك بس، ومبيترفعش أبدًا، وبيتمسح لما تلغي تثبيت الإضافة.",
  "sciCalc.firmwareLoaded": "المحمّل: {model} · {build}",
  "sciCalc.firmwareNone": "مفيش ملف فيرموير محمّل في المتصفح ده لسه.",
  "sciCalc.firmwareLoad": "حمّل ملف الفيرموير",
  "sciCalc.firmwareReplace": "بدّل ملف الفيرموير",
  "sciCalc.firmwareRemove": "امسح الفيرموير",
  "sciCalc.firmwareBadSize": "الملف ده مش 131,072 بايت، فمش صورة فيرموير fx-991ES PLUS. مفيش حاجة اتحمّلت.",
  "sciCalc.firmwareBadStamp": "الصورة دي مفيهاش ختم fx-991ES PLUS معروف (لقينا \"{stamp}\"). مفيش حاجة اتحمّلت.",
  "sciCalc.firmwareSaved": "الفيرموير اتحفظ في المتصفح ده — ومحرك ROM اتختار",
  "sciCalc.firmwareSavedSessionOnly": "الفيرموير اتحفظ وشغال دلوقتي، بس اختيار المحرك مقدرش يتحفظ. اختار محرك ROM تحت ودوس حفظ الإعدادات.",
  "sciCalc.firmwareRemoved": "الفيرموير اتمسح — ورجعنا للمحرك النظيف",
  "sciCalc.firmwareRemoveFailed": "الفيرموير مقدرش يتمسح من المتصفح ده. اقفل تبويبات Osler التانية وحاول تاني.",
  "sciCalc.resetPosition": "رجّع الآلة العائمة لمكانها",
  "sciCalc.positionReset": "الآلة العائمة رجعت لمكانها",
  "sciCalc.cover": "مرجع الغطاء",
  "sciCalc.coverTitle": "اللي مكتوب جوه الغطاء",
  "sciCalc.coverIntro": "المرجع السريع المطبوع جوه الغطاء المنزلق: مفاتيح التهيئة والثوابت العلمية وتحويلات الوحدات.",
  "sciCalc.coverQuickKeys": "مفاتيح سريعة",
  "sciCalc.coverReset": "تهيئة (تصفير كل حاجة)",
  "sciCalc.coverContrast": "تباين الشاشة",
  "sciCalc.coverMode": "وضع الحساب",
  "sciCalc.coverAngle": "وحدة الزاوية",
  "sciCalc.coverFraction": "النتيجة كسر / عشري",
  "sciCalc.coverQr": "فحص الأصالة بالـ QR",
  "sciCalc.coverConstants": "الثوابت العلمية",
  "sciCalc.coverConstantsHow": "دوس SHIFT + 7 (CONST) وبعدين الرقم المكوّن من خانتين.",
  "sciCalc.coverConversions": "تحويلات الوحدات",
  "sciCalc.coverConversionsHow": "اكتب القيمة ودوس SHIFT + 8 (CONV) وبعدين الرقم المكوّن من خانتين و =.",
  "sciCalc.coverNote": "بيانات مرجعية زي ما هي مطبوعة جوه الغطاء، معروضة بتخطيط Osler نفسه.",
  "sciCalc.uninstallWarn": "إلغاء التثبيت هيمسح ملف الفيرموير المحفوظ في المتصفح ده. هتحتاج تحمّله تاني لو ثبّتها من جديد.",
};

export type CalculatorCopy = (
  key: CalculatorCopyKey,
  params?: Record<string, string | number>,
) => string;

/** Pure lookup with `{name}` interpolation; Arabic substitutions are
 * bidi-isolated so a Latin model/build cannot reorder the sentence
 * (same contract as the host translate()). */
export function calculatorCopy(
  lang: string,
  key: CalculatorCopyKey,
  params?: Record<string, string | number>,
): string {
  let value = lang === "ar" ? AR[key] : EN[key];
  if (params) {
    for (const [name, raw] of Object.entries(params)) {
      const text = String(raw);
      const substituted =
        lang === "ar" && text.trim() !== "" ? `\u2066${text}\u2069` : text;
      value = value.replaceAll(`{${name}}`, () => substituted);
    }
  }
  return value;
}

export function useCalculatorCopy(): CalculatorCopy {
  const { lang } = useI18n();
  return (key, params) => calculatorCopy(lang, key, params);
}
