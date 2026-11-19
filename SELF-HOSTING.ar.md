# استضافة Osler ذاتياً

Osler مفتوح المصدر بالكامل ومصمم ليُستضاف ذاتياً من قبل أي جهة — كلية طب، برنامج إقامة، مجموعة دراسية، أو معلّم فردي. يأخذك هذا الدليل في إنشاء **نسخة كاملة من الصفر** (واجهة + خادم سحابي + قاعدة بيانات)، ثم تخصيص الهوية، التوسّع، والتحديث.

> **المستودع:** <https://github.com/eyad-elghareeb/osler> · **الترخيص:** MIT — انظر [LICENSE](./LICENSE)
>
> الخطوات في **القسم 4** هي التسلسل المعتمد — معالج الإعداد في تطبيق Tauri يؤتمت هذه الخطوات بالضبط.

[English](SELF-HOSTING.md) · العربية

---

## 1. ما الذي ستبنيه

| الجزء | الخدمة | الخطة المجانية |
|---|---|---|
| **الواجهة** — PWA قابل للتثبيت | Cloudflare Pages | طلبات غير محدودة |
| **الخادم** — الحسابات، المزامنة، واجهة الإدارة | Cloudflare Worker | 100 ألف طلب/يوم |
| **قاعدة البيانات** — المستخدمون، الجلسات، المزامنة، القياسات | Cloudflare D1 | 500 ميجابايت/قاعدة |
| **تخزين المحتوى** — حزم المحتوى المُدارة | Cloudflare R2 (اختياري) | 10 جيجابايت-شهر |

كل شيء يعمل براحة على الخطة المجانية. النسخة «محلية أولاً»: يمكن للطلاب استخدام التطبيق دون حساب، ويضيف الخادم السحابي الحسابات والمزامنة بين الأجهزة فقط.

**المتطلبات:** Node.js 22 (`.nvmrc`) و npm و Git وحساب [Cloudflare](https://dash.cloudflare.com/) وتسجيل دخول مرة عبر `npx wrangler login`.

**التكلفة والسعة:** راجع [`docs/hosting-costs.md`](docs/hosting-costs.md) — الخطة المجانية تكفي عادةً لـ 200–300 مستخدم يومياً.

---

## 2. الحصول على الكود

```bash
# انسخ المستودع (Fork) على GitHub ثم:
git clone https://github.com/<your-username>/osler.git
cd osler
git remote add upstream https://github.com/eyad-elghareeb/osler.git
npm install
```

يتيح لك `upstream` سحب التحديثات مع الحفاظ على تخصيصاتك — انظر القسم 8.

---

## 3. إعداد نسختك

كل قرارات التخصيص في ملف واحد: **`public/osler.config.json`** (المخطط في [`src/lib/osler/config.ts`](src/lib/osler/config.ts)؛ يدمج المحمّل ملفك مع الإعدادات الافتراضية، لذا يعمل أي ملف جزئي).

> **هذا الملف عام.** يُقدَّم من جذر الموقع ويقرأه المتصفح، أي أن `GET /osler.config.json` يعيده للجميع. ضع فيه الهوية والإعدادات فقط. الأسرار الحقيقية (رموز API، `JWT_SECRET`، `GEMINI_ENCRYPTION_KEY`، `AUDIT_HMAC_KEY`، أسرار OAuth، مفتاح Turnstile السري) توضع في بيئة Worker عبر `wrangler secret put` — انظر [الخطوة 4](#step-4--set-the-worker-secrets). التفاصيل: [`docs/environment.md` §4.0](docs/environment.md#40-it-is-public-by-necessity--do-not-put-secrets-here).

| القسم | ما يتحكم به |
|---|---|
| `site.{name,shortName,tagline,githubRepo,organisation,supportEmail,url}` | عنوان الصفحة، ملف PWA، العلامة، قسم «حول»، معاينات التواصل الاجتماعي |
| `engines.<id>.{enabled,label,singular,color,icon}` | نظام الإضافات — تفعيل/تعطيل المحركات السبعة |
| `themes.{default,custom[]}` | الثيم الافتراضي ولوحات ألوان oklch المخصصة |
| `cloud.{enabled,apiUrl,turnstileSiteKey,syncQbank,syncFlashcards}` | الخادم السحابي والمزامنة — `cloud.apiUrl` هو عنوان Worker (يُضبط في الخطوة 6) |
| `defaults.{view,language,quiz,ai,sync}` | القيم الافتراضية عند أول استخدام |
| `contentOrder` | ترتيب يدوي للمجلدات وحزم المحتوى يكتبه استوديو المحتوى |

**إضافات المحركات تحت إدارة المدير**: يقرر مدير النسخة المحركات المتاحة للمستخدمين. تعطيل أي محرك يخفيه ويوقف تحميل محتواه دون حذفه.

**قيم المختبرات تُعدّ بشكل منفصل**، وليس في `osler.config.json`. تأتي النسخة بملف خاص: `public/osler-content/labs/labs.json`. هذا الملف طبقة إضافية فوق القيم المدمجة في `src/lib/osler/labs.ts`؛ تُطابق العناصر بالاسم بعد إزالة المسافات، والحقول المحذوفة تحتفظ بالقيمة الافتراضية.

لا يوجد ملف → تظهر القيم المدمجة. حذف الملف من نسخة تعمل يُبطل ذاكرة التخزين المؤقت دون اتصال (من آخر جلب ناجح) بحيث تسود القيم الافتراضية.

---

## 4. نشر نسخة كاملة A → Z (Cloudflare، الخطة المجانية)

كل خطوة تسرد الأمر والملفات التي تلمسها وطريقة التحقق. مرتّبة بحيث لا تبقى النسخة نصف مُعدّة.

### الخطوة 1 — تسجيل الدخول واختيار الأسماء

```bash
npx wrangler login         # يفتح المتصفح لتفويض حساب Cloudflare
```

اختر:
- **اسم مشروع Pages** → يصبح عنوان الواجهة `https://<name>.pages.dev`.
- اسم Worker الافتراضي `osler-cloud` في `cloudflare/worker/wrangler.toml` — غيّره إذا نشرت نسخاً متعددة.

### الخطوة 2 — إنشاء قاعدة البيانات الأساسية

```bash
cd cloudflare/worker
npx wrangler d1 create osler-cloud
```

انسخ `database_id` إلى `cloudflare/worker/wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "osler-cloud"
database_id = "<paste-the-uuid-here>"
```

**التحقق:** `npx wrangler d1 list` يعرض `osler-cloud`.

> R2 (اختياري لإدارة المحتوى عبر الويب): `npx wrangler r2 bucket create osler-content`.

### الخطوة 3 — توجيه Worker إلى الواجهة

في `cloudflare/worker/wrangler.toml` → `[vars]`:

```toml
ALLOWED_ORIGIN = "https://<name>.pages.dev"
WORKER_URL      = "https://osler-cloud.<account-subdomain>.workers.dev"
```

`ALLOWED_ORIGIN` إلزامي للـ CORS — أي عدم تطابق يعني فشل كل طلبات المتصفح.

### الخطوة 4 — تعيين أسرار Worker

```bash
npx wrangler secret put JWT_SECRET        # مطلوب — openssl rand -base64 32
```

أسرار اختيارية: `AUDIT_HMAC_KEY` و `TURNSTILE_SECRET_KEY` و `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` و `GEMINI_ENCRYPTION_KEY` و `CF_ANALYTICS_TOKEN`. التفاصيل في [`docs/environment.md`](docs/environment.md).

**البريد الإلكتروني المعاملاتي** يحتاج أحد مزوّدين: عامل Gmail Relay في `cloudflare/email-worker/` أو Resend (`RESEND_API_KEY` + `EMAIL_FROM`). بدونهما يعمل التطبيق لكن لا تُرسل رسائل إعادة التعيين.

### الخطوة 5 — تطبيق الترحيلات ونشر Worker

```bash
npm run db:migrate
npm run deploy
```

**التحقق:** `curl https://<worker-url>/v1/health` → `{"ok":true,...}`.

### الخطوة 6 — توجيه الواجهة إلى Worker

في `public/osler.config.json`:

```jsonc
"cloud": {
  "enabled": true,
  "apiUrl": "https://osler-cloud.<account-subdomain>.workers.dev",
  "syncQbank": true,
  "syncFlashcards": true
}
```

### الخطوة 7 — بناء الواجهة ونشرها

```bash
npm run generate-manifests
npm run build
npx wrangler pages deploy out --project-name <name>
```

**التحقق:** افتح `https://<name>.pages.dev` — يجب أن تُظهر الإعدادات ← المزامنة الخادم السحابي كمتاح.

### الخطوة 8 — إنشاء أول مدير

الصلاحية **لا** تُمنح عند التسجيل. سجّل من `/login` ثم ارفع نفسك:

```bash
npx wrangler d1 execute osler-cloud --remote \
  --command "UPDATE users SET role = 'admin' WHERE username = '<your-username>' COLLATE NOCASE;"
```

### الخطوة 9 — التحقق من كامل المجموعة

- [ ] `GET /v1/health` يعيد `ok`
- [ ] التسجيل والدخول يعملان
- [ ] يتزامن تقدّم الاختبارات بين جهازين أو متصفحين بنفس الحساب
- [ ] الإدارة ← التحليلات تعرض حصص Cloudflare

### الخطوة 10 — التوسّع الاختياري

- **تقسيم D1** (~2.5 جيجابايت) عبر `npm run db:shard` في وقت قليل الزحام — انظر [`cloudflare/worker/README.md`](cloudflare/worker/README.md).
- **Turnstile وتسجيل Google والبريد ولوحة الحصص** — كل منها سر + تبديل إعداد.
- **نطاق مخصص** — أضفه لمشروع Pages وحدّث `ALLOWED_ORIGIN` و `site.url` ثم أعد النشر.

---

## 5. مجموعة سطح المكتب Tauri (تؤتمت القسمين 3–4)

تطبيق [`tauri-admin/`](tauri-admin/) هو **مولّد ومدير نسخ** يحوّل الخطوات اليدوية إلى تدفقات موجهة ويضيف اللمسات النهائية (أسرار تسجيل Google، ترقية أول مدير، فحص صحة الخادم). انظر [`docs/tauri-admin.md`](docs/tauri-admin.md).

```bash
cd tauri-admin
cargo tauri dev
cargo tauri build
```

تأليف المحتوى ليس جزءاً من تطبيق الإدارة — قم به في تطبيق الويب أو محررك المفضل.

---

## 6. الثيمات

إضافة `themes.custom[]` تعرّف لوحات بالعلامة التجارية. كل إدخال له `id` و `name` و `variant` (`"dark"` | `"light"`) وتجاوزات oklch اختيارية لكل رموز التصميم. انظر [`docs/hosting.md`](docs/hosting.md) لمثال.

---

## 7. إضافة المحتوى

يعيش المحتوى في `public/osler-content/` داخل مجلدات الفئات:

```
public/osler-content/
├── qbank/           ← quiz / bank / written
├── flashcard/       ← flashcard
├── osce/            ← osce
├── library/         ← article (Markdown)
└── videos/          ← video
```

بعد إضافة أو حذف حزمة:

```bash
npm run generate-manifests
```

يمكن لكل حزمة إعلان `lang: "en" | "ar"` لعرض المحتوى باتجاه RTL داخل واجهة إنجليزية والعكس. المواصفات الكاملة: [`AGENTS.md`](AGENTS.md) → «نظام المحتوى».

---

## 8. الحفاظ على تحديث نسختك

**الخيار A — تحديث Tauri (موصى به):** افتحمدير النسخ ← «Check for Updates». يعرض الفروق وينسخ نسخة احتياطية إلى `.osler-backup/` ويدمج التحديثات مع حماية المحتوى والهوية والأسرار.

**الخيار B — Git:**

```bash
git fetch upstream
git merge upstream/main
# حل التعارضات في osler.config.json (عادةً احتفظ بملفك)
git push origin main
```

بعد سحب تغييرات الخادم أعد `npm run db:migrate` قبل نشر Worker مجدداً.

---

## 9. قائمة التخصيص

- [ ] `site.name`, `site.shortName`, `site.tagline`, `site.githubRepo`, `site.organisation`, `site.url`
- [ ] ضبط `engines` حسب الجمهور
- [ ] إضافة ثيم مخصص في `themes.custom`
- [ ] ضبط `defaults.language.ui`
- [ ] استبدال `public/assets/icon.svg` وأيقونات PWA
- [ ] إضافة المحتوى + `npm run generate-manifests`
- [ ] النشر (القسم 4) وترقية أول مدير (الخطوة 8)

---

## 10. الحصول على المساعدة

- **المصدر والمشاكل:** <https://github.com/eyad-elghareeb/osler>
- **التوثيق الكامل:** [`docs/`](docs/) — الاستضافة، النشر، الأمان، الإدارة، واجهة API، المتغيرات، استكشاف الأخطاء
- **التكلفة والسعة:** [`docs/hosting-costs.md`](docs/hosting-costs.md)
- **دليل الوكيل الذكي:** [`docs/agent-setup.md`](docs/agent-setup.md)
- **الاتفاقيات:** [`AGENTS.md`](AGENTS.md)

المساهمات مرحب بها — يرجى اتباع `AGENTS.md`، وخصوصاً قاعدة إرسال كل سلسلة إنجليزية مع ترجمتها العربية في نفس الالتزام.
