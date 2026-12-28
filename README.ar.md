<p align="center">
  <img alt="شعار Osler" src="public/assets/icon.svg" width="112" height="112">
</p>

<h1 align="center">Osler</h1>

<p align="center"><strong>منصة دراسة الطب</strong></p>

<p align="center">
  <a href="README.md">English</a> · العربية
</p>

<p align="center">
  <img alt="الترخيص" src="https://img.shields.io/badge/License-Source--available%20educational-0ea5e9?style=flat-square">
  <img alt="PWA" src="https://img.shields.io/badge/PWA-Ready-5A0FC8?style=flat-square">
  <img alt="تعدد اللغات" src="https://img.shields.io/badge/i18n-EN%20%7C%20AR-10b981?style=flat-square">
</p>

Osler منصة دراسة طبية مفتوحة المصدر: بنوك أسئلة، بطاقات مراجعة، حالات OSCE، مقالات ودروس فيديو في تطبيق PWA واحد قابل للتثبيت، مع دعم كامل للعربية واتجاه RTL، وحسابات سحابية اختيارية ومزامنة بين الأجهزة. تعمل محلياً أولاً ويمكن استضافتها ذاتياً على الخطة المجانية لـ Cloudflare.

## المميزات

- **سبعة محركات قابلة للتفعيل** — اختبارات، بنوك أسئلة، أسئلة كتابية، بطاقات، OSCE، مكتبة، فيديو. يمكن تعطيل أي محرك دون حذف المحتوى.
- **أدوات دراسية** — تكرار متباعد، اختبارات موقوتة، شروحات فورية، تصدير PDF، قارئ مقالات مع تحديد، ومحاكي OSCE.
- **مزامنة بطريقتك** — حسابات سحابية عبر Worker، أو نظير إلى نظير عبر WebRTC، أو ملفات نسخ احتياطي.
- **إحساس التطبيق الأصلي** — محتوى دون اتصال، اهتزازات، انتقالات سلسة، واجهة متوافقة مع شق الشاشة (notch-safe)، وإبقاء الشاشة مضاءة.
- **قابلة للتخصيص بالكامل** — ملف `osler.config.json` واحد يتحكم بالهوية والمحركات والثيمات والإعدادات؛ وتطبيق سطح المكتب بيعمل أتمتة للإعداد والتحديث.

القائمة الكاملة: [`docs/overview.md`](docs/overview.md).

## البدء السريع (التطوير)

يتطلب Node.js 22 (انظر `.nvmrc`).

```bash
npm install
npm run generate-manifests
npm run dev          # http://localhost:3000
```

أضف خادم Worker باستخدام `npm run dev:full` (http://localhost:8787). لا شيء يتطلب حساباً — يمكن استخدام التطبيق دون اتصال بالكامل.

## انشر نسختك الخاصة

الدليل الكامل خطوة بخطوة هو **[`SELF-HOSTING.md`](SELF-HOSTING.md)** ([بالعربية](SELF-HOSTING.ar.md)). للبداية المختصرة انظر [`docs/hosting.md`](docs/hosting.md)، وللتكلفة والسعة **[`docs/hosting-costs.md`](docs/hosting-costs.md)**.

هتعمل Fork؟ وصّل حساب Cloudflare بتاعك مرة واحدة وكل push على `main` في الـ fork هينشر نسختك — **[`docs/fork-deploy.ar.md`](docs/fork-deploy.ar.md)** ([English](docs/fork-deploy.md)).

إذا كنت تطلب من وكيل ذكي إعداد نسخة لك، أعطه **[`docs/agent-setup.md`](docs/agent-setup.md)**.

## التوثيق

الفهرس الكامل المترابط هو **[`docs/README.md`](docs/README.md)** ([بالعربية](docs/README.ar.md)). من هناك تجد النشر، الإعداد، واجهة Worker، MCP، الأمان واستكشاف الأخطاء.

## المساهمة

الـ PRs مرحب بيها. اقرأ [`AGENTS.md`](AGENTS.md) للاتفاقيات — خصوصاً أن كل سلسلة واجهة إنجليزية جديدة يجب أن تُرسل مع ترجمتها العربية في نفس الالتزام. انظر [`docs/contributing.md`](docs/contributing.md) لسير التطوير و[`docs/forking.md`](docs/forking.md) للبقاء متزامناً مع المصدر.

## الترخيص

Osler مرخّص بموجب GNU Affero General Public License version 3 only
(AGPL-3.0-only) القياسية. الاستخدام التجاري والتربح مسموحان. يجب الحفاظ على
إشعارات حقوق النشر والترخيص والنسب، وأن تبقى النسخ المعدلة بموجب
AGPL-3.0-only، وأن يُعرض على مستخدمي أي خدمة شبكية معدلة الحصول على الكود
المقابل كما يقتضي القسم 13 من AGPL-3.0. النسخ التي حصل عليها أصحابها سابقًا
بموجب MIT تحتفظ بحقوق MIT. انظر [`LICENSE`](LICENSE) و
[`docs/licensing.md`](docs/licensing.md).
