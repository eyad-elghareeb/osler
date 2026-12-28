# استضافة Osler ذاتياً

Osler مفتوح المصدر بالكامل ومصمم عشان يتستضاف ذاتياً من أي جهة — كلية طب، برنامج إقامة، مجموعة دراسية، أو معلّم فردي. يأخذك هذا الدليل في إنشاء **نسخة كاملة من الصفر** (واجهة + خادم سحابي + قاعدة بيانات)، ثم تخصيص الهوية، التوسّع، والتحديث.

> **المستودع:** <https://github.com/eyad-elghareeb/osler> · **الترخيص:** GNU Affero General Public License v3.0 only (AGPL-3.0-only) القياسية؛ الاستخدام التجاري والتربح مسموحان مع الحفاظ على إشعارات النسب والترخيص وفتح تعديلات الخدمة الشبكية وفق AGPL — انظر [LICENSE](./LICENSE) و[docs/licensing.md](./docs/licensing.md)
>
> الخطوات في **القسم 4** هي التسلسل المعتمد — معالج الإعداد في تطبيق سطح المكتب بيعمل أتمتة للخطوات دي بالضبط.
>
> **هتعمل Fork؟** [`docs/fork-deploy.ar.md`](docs/fork-deploy.ar.md) ([English](docs/fork-deploy.md)) هو الطريق الأقصر: وصّل حساب Cloudflare بتاعك مرة واحدة، وكل push على `main` في الـ fork بيبني ويرحّل وينشر نسختك كـ Worker واحد. الدليل ده يفضل هو الـ A→Z اليدوي (Pages + Worker) والمرجع لكل اللي النشر بالدفع بيعمله تلقائياً.

[English](SELF-HOSTING.md) · العربية

---

## 1. ما الذي ستبنيه

| الجزء | الخدمة | الخطة المجانية |
|---|---|---|
| **الواجهة** — PWA قابل للتثبيت | Cloudflare Pages | طلبات غير محدودة |
| **الخادم** — الحسابات، المزامنة، واجهة الإدارة | Cloudflare Worker | 100 ألف طلب/يوم |
| **قاعدة البيانات** — المستخدمون، الجلسات، المزامنة، الـ telemetry | Cloudflare D1 | 500 ميجابايت/قاعدة |
| **تخزين المحتوى** — حزم المحتوى المُدارة | Cloudflare R2 (اختياري) | 10 جيجابايت-شهر |

كل شيء يعمل براحة على الخطة المجانية. النسخة «محلية أولاً»: يمكن للطلاب استخدام التطبيق دون حساب، ويضيف الخادم السحابي الحسابات والمزامنة بين الأجهزة فقط.

**المتطلبات:** Node.js 22 (`.nvmrc`) و npm و Git وحساب [Cloudflare](https://dash.cloudflare.com/) وتسجيل دخول مرة عبر `npx wrangler login`.

**التكلفة والسعة:** راجع [`docs/hosting-costs.md`](docs/hosting-costs.md) — الخطة المجانية تكفي عادةً لـ 200–300 مستخدم يومياً.

---

## 2. الحصول على الكود

```bash
# اعمل Fork للمستودع على GitHub وبعدين:
git clone https://github.com/<your-username>/osler.git
cd osler
git remote add upstream https://github.com/eyad-elghareeb/osler.git
npm install
```

يتيح لك `upstream` سحب التحديثات مع الحفاظ على تخصيصاتك — انظر القسم 8.

---

## 3. إعداد نسختك

كل قرارات التخصيص في ملف واحد: **`public/osler.config.json`** (المخطط في [`src/lib/osler/config.ts`](src/lib/osler/config.ts)؛ يدمج المحمّل ملفك مع الإعدادات الافتراضية، لذا يعمل أي ملف جزئي).

> **هذا الملف عام.** الملف ده بيقدّمه السيرفر من جذر الموقع والمتصفح بيقرأه، أي أن `GET /osler.config.json` يعيده للجميع. ضع فيه الهوية والإعدادات فقط. الأسرار الحقيقية (رموز API، `JWT_SECRET`، `GEMINI_ENCRYPTION_KEY`، `AUDIT_HMAC_KEY`، أسرار OAuth، مفتاح Turnstile السري) بيحطّوها في بيئة Worker عبر `wrangler secret put` — انظر الخطوة 4 (تعيين أسرار Worker). التفاصيل: [`docs/environment.md` §4.0](docs/environment.md#40-it-is-public-by-necessity--do-not-put-secrets-here).

| القسم | ما يتحكم به |
|---|---|
| `site.{name,shortName,tagline,githubRepo,organisation,supportEmail,url}` | عنوان الصفحة، ملف PWA، العلامة، قسم «حول»، معاينات التواصل الاجتماعي |
| `engines.<id>.{enabled,label,singular,color,icon}` | نظام الإضافات — تفعيل/تعطيل المحركات السبعة |
| `themes.{default,custom[]}` | الثيم الافتراضي ولوحات ألوان oklch المخصصة |
| `cloud.{enabled,apiUrl,turnstileSiteKey,syncQbank,syncFlashcards}` | الخادم السحابي والمزامنة — `cloud.apiUrl` هو عنوان Worker (يُضبط في الخطوة 6) |
| `defaults.{view,language,quiz,ai,sync}` | القيم الافتراضية عند أول استخدام |
| `contentOrder` | ترتيب يدوي للمجلدات وحزم المحتوى يكتبه استوديو المحتوى |

**إضافات المحركات تحت إدارة المدير**: يقرر مدير النسخة المحركات المتاحة للمستخدمين. تعطيل أي محرك يخفيه ويوقف تحميل محتواه دون حذفه.

**قيم المختبرات بتتجهز بشكل منفصل**، وليس في `osler.config.json`. تأتي النسخة بملف خاص: `public/osler-content/labs/labs.json`. هذا الملف طبقة إضافية فوق القيم المدمجة في `src/lib/osler/labs.ts`؛ العناصر بتتطابق بالاسم بعد إزالة المسافات، والحقول المحذوفة بتحتفظ بالقيمة الافتراضية.

لا يوجد ملف → تظهر القيم المدمجة. حذف الملف من نسخة تعمل بيبطل كاش الأوفلاين (من آخر سحب ناجح) عشان القيم الافتراضية تغلب.

---

## 4. نشر نسخة كاملة A → Z (Cloudflare، الخطة المجانية)

كل خطوة تسرد الأمر والملفات التي تلمسها وطريقة التحقق. مرتّبة عشان النسخة ما تفضلش نص جاهزة.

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

**إيميل المعاملات** يحتاج أحد مزوّدين: عامل Gmail Relay في `cloudflare/email-worker/` أو Resend (`RESEND_API_KEY` + `EMAIL_FROM`). بدونهما التطبيق بيشتغل بس رسائل إعادة تعيين كلمة المرور ما بتتبعتش.

### الخطوة 5 — تطبيق الترحيلات ونشر Worker

```bash
npm run db:migrate
npm run db:migrate:exams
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

**التحقق:** افتح `https://<name>.pages.dev` — المفروض الإعدادات ← المزامنة توريك إن الخادم السحابي متاح.

### الخطوة 8 — إنشاء أول مدير

الصلاحية **مش** بتتدى عند التسجيل. سجّل من `/login` وبعدين ارفع نفسك:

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

- **عمل shard لـ D1** (~2.5 جيجابايت) عبر `npm run db:shard` في وقت قليل الزحام — انظر [`cloudflare/worker/README.md`](cloudflare/worker/README.md).
- **Turnstile وتسجيل Google والبريد ولوحة الحصص** — كل منها سر + تبديل إعداد.
- **نطاق مخصص** — أضفه لمشروع Pages وحدّث `ALLOWED_ORIGIN` و `site.url` ثم أعد النشر.

---

## 5. تطبيق سطح المكتب (بيعمل أتمتة للقسمين 3 و4)

تطبيق سطح المكتب في [`native-instance-manager/`](native-instance-manager/) هو **مولّد ومدير نسخ**: بيحوّل الخطوات اليدوية اللي فوق لتدفقات موجّهة، وبيضيف اللمسات النهائية (أسرار تسجيل Google، ترقية أول مدير، فحص صحة الخادم). هو نافذة Rust من غير webview، وبيتثبّت للمستخدم الحالي من صفحة الإصدارات. انظر [`docs/desktop-app.md`](docs/desktop-app.md).

```bash
cd native-instance-manager
cargo run --release           # development
```

أمر `osler` بينزل في نفس مجلد النافذة، ومش على PATH: شغّله من هناك زي ما [`docs/cli.md`](docs/cli.md) بيشرح.

تأليف المحتوى ليس جزءاً من تطبيق الإدارة — قم به في تطبيق الويب أو محررك المفضل.

---

## 6. الثيمات

الثيمات الجاهزة (14 لوحة) في الكود (`src/lib/osler/themes.ts`) وتختار الافتراضي بـ `themes.default`. وإضافة `themes.custom[]` غير فاضية **بتستبدل** المجموعة كلها بلوحات ببراندك (غيابها أو فراغها يعني الجاهزة). كل إدخال له `id` و `name` و `variant` (`"dark"` | `"light"`) وتجاوزات oklch اختيارية لكل رموز التصميم. انظر [`docs/hosting.md`](docs/hosting.md) لمثال.

---

## 7. إضافة المحتوى

المحتوى موجود في `public/osler-content/` داخل مجلدات الفئات:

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

**الخيار A — محدّث النسخ في تطبيق سطح المكتب (موصى به):** افتح مدير النسخ ← «Check for Updates». بيعرض الفروق وبياخد نسخة احتياطية في `.osler-backup/` وبيادمج التحديثات وهو بيحافظ على المحتوى والهوية والأسرار.

**الخيار B — Git:**

```bash
git fetch upstream
git merge upstream/main
# حل التعارضات في osler.config.json (عادةً احتفظ بملفك)
git push origin main
```

بعد ما تسحب تغييرات الخادم، أعد تشغيل `npm run db:migrate` قبل ما تنشر Worker تاني.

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

المساهمات مرحب بها — يفضل تتبع `AGENTS.md`، وخصوصاً قاعدة إرسال كل سلسلة إنجليزية مع ترجمتها العربية في نفس الالتزام.
