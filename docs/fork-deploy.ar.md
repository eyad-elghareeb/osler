# النشر من Fork بالـ Push: اعمل Fork، وصّل Cloudflare، وانشر بالدفع

[English](fork-deploy.md) · العربية

اعمل Fork لـ Osler، وصّل حساب Cloudflare **بتاعك انت** مرة واحدة، وبعد كده
**كل push على فرع `main` في الـ fork بتاعك هينشر نسختك**: التطبيق والـ API
مع بعض في Worker واحد على Cloudflare، وقواعد بيانات D1 وباكت R2 بيتعملوا لك
في أول تشغيل، وترحيلات قاعدة البيانات بتتطبق قبل الـ Worker في كل تشغيل.
مفيش مشروع Pages، ومفيش أوامر نشر يدوية، وأي agent عنده صلاحية push على
الـ fork يقدر يطبق patch وينشره بالـ push — وتوكن Cloudflare ما بيخرجش من
GitHub أبداً.

> ده مسار الـ fork. المصدر الأصلي (`eyad-elghareeb/osler`) ما بيتنشرش كده
> أبداً: النشر عنده يدوي ([`deploy-setup.md`](deploy-setup.md))، والـ workflow
> اللي في الدليل ده بيعدّي نفسه هناك. الدليل اليدوي الكامل من الصفر في
> [`../SELF-HOSTING.ar.md`](../SELF-HOSTING.ar.md)، والتخصيص والمزامنة مع
> المصدر في [`forking.md`](forking.md).

## الـ push الواحد بيعمل إيه

الـ workflow اللي اسمه `.github/workflows/deploy-cloudflare.yml` بيشتغل
job واحد عند push على `main` (أو تشغيل يدوي). بالترتيب:

1. **بيقرر** بـ `scripts/fork-deploy-guard.mjs`: لو الريبو هو المصدر الأصلي
   أو `ALLOW_PRODUCTION_DEPLOY` مش `true` بالظبط → التشغيل **بيتخطى** (أخضر،
   ومفيش حاجة اتنشرت)؛ ولو `osler-mu61` موجودة في `SITE_URL` أو اسم الـ
   Worker → **رفض صريح**.
2. **بيبني** التطبيق (`npm ci`، توليد الـ manifests، وبعدين `npm run build`
   مع `NEXT_PUBLIC_SITE_URL` = الـ `SITE_URL` بتاعك).
3. **بيتأكد إن الموارد موجودة**: D1 باسم `osler-cloud` و`osler-exams`، وباكت
   R2 باسم `osler-content` — بيتعملوا بس لو مش موجودين، و**ما بيتمسحش أي
   حاجة أبداً**. الموارد الموجودة أصلاً بنفس الأسماء بتُستخدم زي ما هي،
   فاستخدم حساب Cloudflare مخصص للنسخة دي.
4. **بيسجل Time Travel bookmarks** لقاعدتي البيانات في ملخص التشغيل — دي
   نقطة التراجع بتاعة النشر ده.
5. **بيطبق الترحيلات** `DB` وبعدين `EXAMS_DB`، قبل الـ Worker.
6. **بينشر Worker واحد** بيخدم التطبيق والـ API من عنوان `SITE_URL` بتاعك،
   ومختوم بالـ commit اللي اتدفع (`BUILD_COMMIT`).
7. **بيتحقق** من الموقع الحي: الصفحة بتتعرض، و`/v1/health` و`/v1/config`
   بيردوا، والكلاود مفعّل في النسخة المشحونة، والـ health بيقول إن الـ
   commit اللي اتدفع هو اللي بيخدم فعلاً. المحتوى المنشور الفاضي مسموح هنا
   (الـ fork الجديد لسه معندوش محتوى)؛ وكل حاجة تانية لازم تنجح.

لو دفعت تاني أثناء ما نشر شغال، التاني بيستنى في الطابور؛ النشر ما بيتلغيش
في النص أبداً.

## الإعدادات كلها

في **سر واحد بس في GitHub**. الباقي متغيرات، وسرّي تشغيل الـ Worker عايشين
على Cloudflare وبيتحطوا مرة واحدة من جهازك.

| الإعداد | النوع | المكان | القيمة |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | سر | بيئة `production` في GitHub | توكن Cloudflare من الخطوة 3 |
| `CF_ACCOUNT_ID` | متغير | بيئة `production` في GitHub | معرّف حساب Cloudflare بتاعك |
| `ALLOW_PRODUCTION_DEPLOY` | متغير | الريبو في GitHub | `true` (أي حاجة تانية = النشر بالدفع مقفول) |
| `SITE_URL` | متغير | الريبو في GitHub | عنوان نسختك، مثلاً `https://osler-cloud.<your-subdomain>.workers.dev` |
| `OSLER_WORKER_NAME` | متغير | الريبو في GitHub | اختياري؛ الافتراضي `osler-cloud` |
| `JWT_SECRET` | سر Worker | Cloudflare، بـ `wrangler secret put` | نص عشوائي طويل (الخطوة 5) |
| `GEMINI_ENCRYPTION_KEY` | سر Worker | Cloudflare، بـ `wrangler secret put` | 32 بايت عشوائي بصيغة base64url (الخطوة 5) |

## الخطوة 1 — اعمل Fork وشغّل Actions

1. افتح <https://github.com/eyad-elghareeb/osler> ودوس **Fork** (فوق على
   اليمين). اختار حسابك أو المنظمة بتاعتك. سيب اختيار
   **Copy the `main` branch only** من غير علامة لو عايز فرع `dev` يبقى في
   الـ fork بتاعك كمان.
2. في **الـ fork بتاعك** افتح تبويب **Actions** ودوس
   **I understand my workflows, enable them**. الـ forks بتبدأ والـ workflows
   مقفولة؛ من غير الدوسة دي مفيش حاجة في الدليل ده هتشتغل.

فرع `main` في الـ fork هو اللي النشر بييجي منه. خلي بالك إن شغل المصدر
الأصلي بينزل على `dev`؛ الخطوة 6 هتجيب الكود الحالي (بما فيه الـ workflow
ده) لفرع `main` بتاعك. بعد كده، تحديث الـ fork هو مسار الـ agent اللي تحت.

## الخطوة 2 — اختار عنوانك (`SITE_URL` واسم الـ Worker)

قرر دلوقتي؛ تغيير العنوان بعدين يعني تغيير `SITE_URL` والإعدادات وإخبار
الطلبة.

- **عنوان `workers.dev` المجاني (الأسهل):** موقعك هيبقى
  `https://<worker-name>.<account-subdomain>.workers.dev`. اسم الـ Worker
  افتراضياً `osler-cloud` (حط `OSLER_WORKER_NAME` في الخطوة 4 لو عايز اسم
  تاني). الـ subdomain بتاع حسابك بيبان في لوحة Cloudflare تحت
  **Workers & Pages** (الـ `*.workers.dev` subdomain بتاع الحساب؛ تقدر تشوفه
  وتغيّره من هناك). فالـ `SITE_URL` غالباً هيبقى
  `https://osler-cloud.<your-subdomain>.workers.dev`.
- **دومين خاص:** ضيف الدومين كـ zone في نفس حساب Cloudflare الأول
  (**Websites → Add a site**)، وبعدين `SITE_URL` يبقى مثلاً
  `https://study.example.edu`. النشر بيربطه بالـ Worker كـ custom domain
  (سجل DNS والشهادة بيتعملوا لك)، والتوكن في الخطوة 3 محتاج صلاحيتين zone
  زيادة.

فعّل R2 مرة واحدة كمان: لوحة Cloudflare → **R2** → كمّل خطوات التفعيل
(الخطة المجانية تكفي نسخة بداية؛ Cloudflare ممكن يطلب وسيلة دفع عشان يفعّل
R2 حتى على الخطة المجانية). الـ workflow بيعمل باكت `osler-content`، لكنه
ما يقدرش يفعّل R2 على الحساب مكانك.

## الخطوة 3 — اعمل توكن Cloudflare API (أقل صلاحيات)

1. لوحة Cloudflare → أيقونة حسابك → **My Profile** → **API Tokens** →
   **Create Token** → **Create Custom Token** (تحت خالص).
2. سمّيه مثلاً `osler-fork-deploy`.
3. ضيف الصلاحيات دي بالظبط:
   - **Account → Workers Scripts → Edit**
   - **Account → D1 → Edit**
   - **Account → Workers R2 Storage → Edit**
   - للدومين الخاص بس، زيادة: **Zone → Workers Routes → Edit**،
     **Zone → DNS → Edit**، **Zone → Zone → Read**
4. **Account Resources**: ضمّن حسابك. للدومين الخاص بس: **Zone Resources**:
   ضمّن الـ zone دي بس.
5. **Continue to summary → Create Token**، وانسخ التوكن. هتلزقه في GitHub في
   الخطوة 4 ومش في أي مكان تاني. مش محتاج حاجة تانية: لا Pages ولا KV ولا
   صلاحيات zone على مستوى الحساب لموقع `workers.dev`.

## الخطوة 4 — حط الإعدادات في GitHub

في **الـ fork بتاعك**:

1. **Settings → Environments → New environment**، سمّيها بالظبط
   `production`، وبعدين **Configure environment**.
2. تحت **Deployment branches and tags** اختار **Selected branches and tags →
   Add deployment branch or tag rule → Branch → `main`**. كده `main` بس هو
   اللي يقدر يقرأ التوكن. (ما تضيفش مراجعين مطلوبين إلا لو عايز كل push
   يستنى دوسة — ده بيبوّظ فكرة النشر بالدفع.)
3. في نفس صفحة البيئة: **Environment secrets → Add secret** — الاسم
   `CLOUDFLARE_API_TOKEN`، والزق التوكن من الخطوة 3.
4. **Environment variables → Add variable** — الاسم `CF_ACCOUNT_ID`، والقيمة
   معرّف حسابك (لوحة Cloudflare → نظرة عامة على **Workers & Pages** بتعرض
   الـ Account ID؛ وهو موجود كمان في رابط اللوحة).
5. **Settings → Secrets and variables → Actions → تبويب Variables → New
   repository variable**، ثلاث مرات:
   - `ALLOW_PRODUCTION_DEPLOY` = `true`
   - `SITE_URL` = عنوانك من الخطوة 2 (https، من غير path، ومش لازم شرطة
     أخيرة)
   - `OSLER_WORKER_NAME` = بس لو اخترت اسم Worker غير `osler-cloud`

لو حطيت `ALLOW_PRODUCTION_DEPLOY` أي حاجة غير `true` بعد كده، دي الطريقة
بدوسة واحدة لوقف النشر بالدفع؛ الـ pushes هتتخطى بهدوء.

## الخطوة 5 — حط سرّي تشغيل الـ Worker (مرة واحدة، من جهازك)

الـ Worker بيرفض يخدم من غيرهم، وبوابة النشر بترفض تنشر من غير
`GEMINI_ENCRYPTION_KEY`، فحطهم قبل أول نشر. دول عمرهم ما بيبقوا أسرار GitHub
وعمرهم ما بيروحوا الريبو.

```bash
git clone https://github.com/<your-username>/osler.git
cd osler/cloudflare/worker
npm ci
npx wrangler login
# لو اخترت اسم Worker خاص، زوّد --name <your-worker-name> على الأمرين:
npx wrangler secret put JWT_SECRET
npx wrangler secret put GEMINI_ENCRYPTION_KEY
```

كل أمر هيطلب القيمة (الزقها؛ مش هتبان). ولّد القيم الأول، في ترمينال تاني:

```bash
openssl rand -base64 48                                            # JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"  # GEMINI_ENCRYPTION_KEY
```

في أول `secret put`، wrangler هيعرض يعمل الـ Worker — وافق؛ أول نشر بالدفع
هيستبدل الـ placeholder بالحقيقي. لو نسخة wrangler عندك رفضت عشان الـ Worker
مش موجود لسه، اعمله مرة واحدة بـ `npx wrangler deploy` (زوّد
`--name <your-worker-name>` لو غيّرت الاسم)، وبعدين شغّل أمري `secret put`.
احتفظ بالقيم المولّدة في مكان آمن: تغيير `JWT_SECRET` بيخرّج الكل، وضياع
`GEMINI_ENCRYPTION_KEY` بيخلي مفاتيح Gemini المحفوظة غير قابلة للقراءة.

## الخطوة 6 — وجّه التطبيق لعنوانه، هات الكود الحالي، وادفع

استضافة الـ Worker الواحد بتخدم التطبيق والـ API من نفس العنوان، فإعدادات
النسخة لازم تفعّل الكلاود بصيغة **same-origin**. في النسخة اللي نزّلتها:

```bash
cd ../..   # جذر الريبو
git remote add upstream https://github.com/eyad-elghareeb/osler.git
git fetch upstream
git checkout main
git merge upstream/dev
```

وبعدين عدّل `public/osler.config.json` — على الأقل:

```json
{
  "site": { "name": "My Medical School", "url": "https://osler-cloud.<your-subdomain>.workers.dev" },
  "cloud": { "enabled": true, "apiUrl": "same-origin" }
}
```

(سيب باقي الملف؛ ده بيعرض بس الحقول اللي لازم تتغير. `site.url` لازم يساوي
الـ `SITE_URL` بتاعك.) اعمل commit وادفع:

```bash
git add public/osler.config.json
git commit -m "Configure this fork for push-deploy"
git push origin main
```

الـ push ده هو أول نشر. تابعه في تبويب **Actions** في الـ fork →
**Deploy to Cloudflare (fork)**. ملخص التشغيل بيسجل الموارد، وbookmarkي
قاعدتي D1، والموقع والـ commit. لما يبقى أخضر، افتح `SITE_URL`: سجّل
حسابك، وبعدين رقّي نفسك لمدير (من `cloudflare/worker/`):

```bash
npx wrangler d1 execute osler-cloud --remote \
  --command "UPDATE users SET role = 'admin' WHERE username = '<your-username>' COLLATE NOCASE;"
```

حدّث التطبيق — لوحة الإدارة هتظهر. انشر المحتوى من الإدارة؛ لحد ما تعمل
كده النسخة عندها صفر محتوى منشور بشكل مشروع، وعشان كده فحص ما بعد النشر في
الـ workflow بيسمح بالمحتوى الفاضي.

## التحديث: مسار patch الـ agent

الـ agent (أو انت) بيحدّث النسخة بـ git بس — من غير أي وصول لـ Cloudflare،
لأن التوكن عايش في بيئة GitHub:

```bash
git clone https://github.com/<your-username>/osler.git
cd osler
git remote add upstream https://github.com/eyad-elghareeb/osler.git
git fetch upstream
git checkout main
git merge upstream/dev        # أو: git cherry-pick <patch> / git am <patch-file>
# حل التعارضات وانت محتفظ بـ public/osler.config.json بتاعك (كلاود
# same-origin، واسم/عنوان موقعك). ما تعملش commit لأي سر أبداً.
npm ci && npm run generate-manifests && npm run build   # إثبات محلي اختياري
git push origin main          # <- ده بينشر
```

وبعدين اتأكد إن تشغيل **Actions** للـ commit ده أخضر وإن
`curl https://<your-site>/v1/health` بيقول `buildCommit` مساوي للـ SHA اللي
اتدفع. المساواة دي هي الدليل إن الكود الجديد بيخدم فعلاً؛ البناء الأخضر
لوحده مش دليل. للتجربة من غير نشر، شغّل الـ workflow يدوياً من `main` مع
تعليم **dry_run** (Actions → Deploy to Cloudflare (fork) → Run workflow):
هيبني بس ومش هيقرأ أي بيانات اعتماد. والتشغيل اليدوي من غير تعليم dry_run
بينشر `main` زي ما هو تاني — دي طريقة إعادة المحاولة بعد إصلاح إعداد.

## التراجع

- **الكود:** `git revert <bad-commit>` على `main` وادفع. الـ revert بيتنشر
  زي أي push، وتاريخ git بيبقى صادق. بديل طارئ: `npx wrangler rollback`
  (من `cloudflare/worker/`، بعد `wrangler login`) بيرجّع الـ Worker لنسخته
  اللي قبلها فوراً — بس الـ push اللي بعده هيكتب فوقه، فاعمل revert في git
  بعدها برضه.
- **قاعدة البيانات:** الترحيلات للأمام بس؛ والتراجع هو Time Travel bookmark
  المسجل في ملخص تشغيل النشر. الاسترجاع بيفقد كل كتابة بعد الـ bookmark،
  لكل قاعدة لوحدها، فعامله كجراحة: وقّف الكتابة الأول (بلّغ الطلبة، أو
  نزّل الموقع)، وبعدين شغّل workflow **Migrate** من `main` بفعل `restore`
  واسم القاعدة والـ bookmark، أو شغّل
  `npx wrangler d1 time-travel restore osler-cloud --bookmark=<bookmark>`.
  استرجع `osler-exams` من الـ bookmark بتاعها لو النشر الوحش رحّلها.
- **وقف النشر:** حط `ALLOW_PRODUCTION_DEPLOY` على `false`. الموقع الحي هيفضل
  يخدم آخر نشر؛ والـ pushes هتتخطى.

## استكشاف الأخطاء

| العرض | السبب والإصلاح |
| --- | --- |
| التشغيل اتخطى / مفيش تشغيل أصلاً | Actions مش مفعّلة في الـ fork (الخطوة 1)، أو الـ push مكانش على `main`، أو `ALLOW_PRODUCTION_DEPLOY` مش `true` بالظبط. التخطي أخضر عن قصد. |
| التشغيل مستني موافقة | بيئة `production` فيها مراجعين مطلوبين، أو قاعدة الفروع بتاعتها مش شاملة `main` (الخطوة 4). |
| `CLOUDFLARE_API_TOKEN is not set` / `CF_ACCOUNT_ID is not set` | دول مكانهم **بيئة** `production`، مش أسرار/متغيرات الريبو (الخطوة 4). |
| خطأ 403 / صلاحيات من Cloudflare API | التوكن ناقصه واحدة من صلاحيات الخطوة 3، أو موارد الحساب/الـ zone بتاعته مش شاملة الحساب/الـ zone دي. الدومين الخاص محتاج صفوف الـ zone الثلاثة. |
| إنشاء باكت R2 بيفشل | R2 مش مفعّلة على الحساب لسه (الخطوة 2). فعّلها من اللوحة، وبعدين شغّل تاني (تشغيل يدوي من غير dry_run). |
| النشر بيرفض: `GEMINI_ENCRYPTION_KEY is missing` | الخطوة 5 اتخطت، أو الأسرار اتحطت على اسم Worker غير `OSLER_WORKER_NAME`. حطهم، وبعدين شغّل تاني. |
| فحص الإعدادات بيفشل: الكلاود مش same-origin | ملف `public/osler.config.json` على `main` لسه بإعدادات المصدر الافتراضية. طبّق الخطوة 6 وادفع. |
| الموقع بيحمّل بس الدخول/المزامنة مقفولين | نفس السبب اللي فوق، أو `SITE_URL` مش مطابق للعنوان اللي فتحته (subdomain الـ workers.dev أو الدومين الخاص). لازم يبقوا نفس العنوان بالظبط. |
| فحص ما بعد النشر: buildCommit مش مطابق | النشر اللي قبله لسه بيخدم، أو الـ health متخزن على الحافة (60 ثانية؛ الـ workflow بيعيد المحاولة بعدها). لو استمر، خطوة النشر اللي قبله فشلت — اقرأ السجل بتاعها. |
| بيانات `osler-cloud` موجودة ظهرت | موارد بنفس الأسماء الثابتة كانت موجودة في حساب Cloudflare ده واتستخدمت. استخدم حساب مخصص لنسخة جديدة؛ الـ workflow ما بيمسحش أي حاجة أبداً. |

## خصائص الأمان، بصراحة

- اللي يقدر يدفع على `main` في الـ fork بتاعك بس هو اللي يقدر ينشر. طلبات
  السحب عمرها ما بتشغّل الـ workflow ده ومش بتقدر تقرأ سر البيئة.
- التوكن يقدر يعدّل Workers scripts وD1 وR2 في حساب واحد (وزيادة routes/DNS
  لـ zone واحدة للدومين الخاص) — ده كل نطاق الضرر، وهو عايش بس في بيئة
  `production` المقيدة بـ `main`.
- الـ workflow بيعمل الموارد لو مش موجودة وعمره ما بيمسح أو يعيد تسمية أي
  حاجة. الـ bookmarks قبل كل ترحيل.
- وجود `osler-mu61` في أي مكان في `SITE_URL` أو اسم الـ Worker بيترفض
  فوراً.
- اللي **مش** مثبت باختبارات الريبو ده: أول نشر حقيقي على fork حقيقي وحساب
  Cloudflare حقيقي. الـ guard والإعدادات المولّدة وصيغة الـ workflow وفحص
  ما بعد النشر متختبرة؛ وأول تشغيل أخضر على الـ fork بتاعك هو الإثبات من
  الطرف للطرف. لو فشل، سجل التشغيل بيقول الخطوة، وإعادة التشغيل بعد
  الإصلاح آمنة — كل خطوة idempotent.
