# توثيق Osler

[English](README.md) · العربية *(الترجمة قيد التقدّم)*

يحتوي هذا المجلد على التوثيق الكامل لمنصة Osler للدراسة الطبية. ابدأ بالدليل الأقرب لدورك ثم اتوسّع حسب الحاجة. [ملف README في الجذر](../README.ar.md) مختصر قصداً، وهذا الفهرس هو المرجع الشامل لصفحات التفاصيل.

## البداية

| لو عايز… | اقرأ أولاً |
|---|---|
| إنشاء نسخة كاملة من الصفر خطوة بخطوة | [`../SELF-HOSTING.ar.md`](../SELF-HOSTING.ar.md) |
| عمل Fork والنشر على Cloudflare بتاعك بالدفع على `main` | [`fork-deploy.ar.md`](./fork-deploy.ar.md) ([English](fork-deploy.md)) |
| تكليف وكيل ذكي بإعداد نسخة لك | [`agent-setup.md`](./agent-setup.md) |
| فهم حدود الخطة المجانية والسعة وتكاليف D1 | [`hosting-costs.md`](./hosting-costs.md) |
| نظرة شاملة على المحركات والتقنيات | [`overview.md`](./overview.md) |
| مقارنة خيارات الاستضافة | [`hosting.md`](./hosting.md) |
| تخصيص Osler لمدرستك (Fork) | [`forking.md`](./forking.md) |
| فهم نموذج الأمان | [`security.md`](./security.md) |
| استخدام لوحة الإدارة | [`admin-guide.md`](./admin-guide.md) |
| التكامل مع واجهة Worker | [`api-reference.md`](./api-reference.md) |
| ضبط متغيرات البيئة | [`environment.md`](./environment.md) |
| تشغيل تطبيق الإدارة على سطح المكتب | [`desktop-app.md`](./desktop-app.md) |

## فهرس المستندات

| المستند | الجمهور | الوصف |
|---|---|---|
| [`overview.md`](./overview.md) | الجميع | قائمة المحركات، إمكانات المنصة، التقنيات، وبنية المستودع. |
| [`agent-setup.md`](./agent-setup.md) | الوكلاء والمديرون | قائمة تحقق جاهزة لأمر «إعداد نسخة Osler لي» مع حواجز حماية (guardrails). |
| [`hosting-costs.md`](./hosting-costs.md) | المديرون | حدود المجاني مقابل المدفوع، سعة 200–300 مستخدم يومياً، وممارسات D1 المكلفة. |
| [`mcp.md`](./mcp.md) | الوكلاء والمطورون | خادم MCP، النطاقات، إعداد العميل، أدوات رفع المحتوى. |
| [`hosting.md`](./hosting.md) | المديرون | كل خيارات الاستضافة والنطاقات والتحديث. |
| [`deployment.md`](./deployment.md) | المديرون / DevOps | أدلة النشر لكل مزوّد، CI/CD، والتراجع. |
| [`security.md`](./security.md) | فرق الأمان | نموذج التهديدات، الصلاحيات، التدقيق، التأمين (hardening). |
| [`admin-guide.md`](./admin-guide.md) | المديرون | شرح صفحات الإدارة وسير العمل. |
| [`api-reference.md`](./api-reference.md) | المطورون | مرجع واجهة HTTP الكامل. |
| [`environment.md`](./environment.md) | المديرون والمطورون | كل متغيرات البيئة ومخطط الإعداد. |
| [`cloudflare-analytics.md`](./cloudflare-analytics.md) | المديرون | لوحة الحصص وحدود الكتابة وتقسيم D1. |
| [`cloudflare-static-worker.md`](./cloudflare-static-worker.md) | المطورون | معمارية التصدير الثابت مع Worker. |
| [`rclone-direct-upload.md`](./rclone-direct-upload.md) | المديرون | رفع المحتوى المجمّع وميزانيات العمليات. |
| [`bulk-ops-runbook.md`](./bulk-ops-runbook.md) | المديرون | قواعد العمليات الجماعية. |
| [`privacy-policy.md`](./privacy-policy.md) | الجميع | سياسة الخصوصية. |
| [`terms-of-service.md`](./terms-of-service.md) | الجميع | شروط الخدمة. |
| [`troubleshooting.md`](./troubleshooting.md) | الجميع | تشخيص حوالي 80 مشكلة شائعة. |
| [`desktop-app.md`](./desktop-app.md) | المديرون | دليل تطبيق سطح المكتب. |
| [`contributing.md`](./contributing.md) | المساهمون | إعداد التطوير والاتفاقيات والإصدارات. |
| [`forking.md`](./forking.md) | مديرو النسخ | سير العمل مع Fork والمزامنة مع المصدر. |

## ملاحظة الترجمة

الصفحات المترجمة تحمل اللاحقة `.ar.md` جنب نظيرتها الإنجليزية. الصفحات غير المترجمة مذكورة بالاسم في هذا الفهرس بدل ما نحذفها. للمساهمة بترجمة، انظر [`contributing.md`](./contributing.md#translating-documentation).
