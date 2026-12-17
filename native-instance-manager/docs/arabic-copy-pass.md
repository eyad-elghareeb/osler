# Arabic copy pass

`src/strings.rs` is generated from the Tauri app's own `i18n.js`, and the Tauri app's Arabic
carries machine translation and Egyptian colloquial in places. An Arabic speaker reads that as
broken, so this pass rewrites it as Modern Standard Arabic and records every change here.

Rules for the pass:

- A card is not finished until its Arabic has been read back as a sentence.
- The pass covers the reference's own Arabic, not only strings written for this window.
- A line that is grammatical but still reads like a translation is rewritten too: «الفحص للقراءة فقط»
  and «ثم يقول أيها يحتاج الإصلاح» became «لا يغيّر شيئًا» and «ثم يخبرك بما يجب إصلاحه أولًا».
- English words used where Arabic has a word (terminal, widget, Markdown) are replaced, with the
  product's own English in parentheses where the user will see that English on screen.
- A second check runs over the whole dictionary for Arabic entries holding no Arabic at all; that is
  how `instance.admin.done` was found sitting in English.
- If `strings.rs` is regenerated, re-apply this table.

| Key | Before | After |
| --- | --- | --- |
| `services.subtitle` | صُن خدمات الـ Worker المنشور والمصادقة وقاعدة البيانات ومرحّل البريد عبر خطوات موجّهة. | أدِر خدمات الـ Worker المنشور والمصادقة وقاعدة البيانات ومرحّل البريد عبر خطوات موجّهة. |
| `services.google.desc` | أضف بيانات عميل Google OAuth أو دوّرها. تُكتب مباشرةً كأسرار للـ Worker ولا تُحفظ محلياً. | أضف بيانات عميل Google OAuth أو جدّدها. تُكتب مباشرةً كأسرار في الـ Worker ولا تُحفظ محليًا. |
| `services.exams.desc` | يحفظ وضع الامتحانات المحاولات والمواعيد والنتائج في قاعدة بيانات D1 مخصّصة، مستقلة عن بيانات التطبيق. وفّرها مرة واحدة، ثم أعد نشر الـ Worker ليعمل الربط. | يحفظ وضع الامتحانات المحاولات والمواعيد والنتائج في قاعدة بيانات D1 مخصّصة، مستقلة عن بيانات التطبيق. جهّزها مرة واحدة، ثم أعد نشر الـ Worker ليعمل الربط. |
| `services.logs.desc` | بيسمع للـ Worker عشر ثواني ويعرض اللي بيقوله. مفيد لما صفحة تطلع خطأ ومفيش حاجة على الجهاز بتوضح السبب. مفيش حاجة بتتخزن بعد ما النافذة تتقفل. | يستمع إلى سجلات الـ Worker عشر ثوانٍ ويعرض ما يقوله. مفيد عندما تُظهر الصفحة خطأً ولا يوجد شيء على الجهاز يوضّح السبب. لا يُخزَّن شيء بعد إغلاق النافذة. |
| `services.email.desc` | انشر مرحّل Gmail أو دوّره لبريد إعادة تعيين كلمة المرور ورسائل التأكيد. يجب أن يكون أصل التطبيق هو رابط Pages العام أو النطاق المخصص. | انشر مرحّل Gmail أو جدّده لبريد إعادة تعيين كلمة المرور ورسائل التأكيد. يجب أن يكون أصل التطبيق هو رابط Pages العام أو النطاق المخصص. |
| `services.turnstile.desc` | شغّل حماية Cloudflare Turnstile أو أوقفها لتسجيل الدخول والتسجيل. عند التشغيل، يُحفظ مفتاح الموقع في إعدادات النسخة ويبقى السر كسرّ للـ Worker. | شغّل حماية Cloudflare Turnstile أو أوقفها لتسجيل الدخول والتسجيل. عند التشغيل يُحفظ مفتاح الموقع في إعدادات النسخة، ويبقى المفتاح السرّي في الـ Worker وحده. |
| `services.admins.usernamePh` | اسم المستخدم للترقية | اسم المستخدم المطلوب ترقيته |
| `services.logs.show` | اعرض آخر عشر ثواني | اعرض آخر عشر ثوانٍ |
| `services.worker.redeploy` | حفظ الأصل وإعادة نشر الـ Worker | احفظ الأصل وأعد نشر الـ Worker |
| `services.exams.engineOff` | وضع الامتحانات متوقف حاليًا — فعّل محرك الامتحانات من محرر الإعدادات. | وضع الامتحانات متوقف حاليًا — فعّل محرّك الامتحانات من محرّر الإعدادات. |
| `cred.github.ok` | شغال، داخل بحساب {login} | يعمل، مسجّل الدخول باسم {login} |
| `cred.cloudflare.ok` | شغال | يعمل |
| `cred.cloudflare.okExpires` | شغال، بينتهي {date} | يعمل، تنتهي صلاحيته في {date} |
| `cred.rejected` | الخدمة رفضته. غيّره قبل ما تنشر. | رفضته الخدمة. استبدله قبل النشر. |
| `cred.missing` | مفيش حاجة محفوظة لسه. | لا شيء محفوظ بعد. |
| `cred.unknown` | ماعرفناش نسأل دلوقتي. | لم نتمكن من السؤال الآن. |
| `cred.error` | الفحص فشل: {msg} | فشل الفحص: {msg} |
| `cred.checking` | بيسأل… | جارٍ السؤال… |
| `health.checking` | بيفحص… | جارٍ الفحص… |
| `health.allGood` | كل حاجة ردّت. مفيش حاجة محتاجة تصليح. | أجاب كل شيء. لا شيء يحتاج إصلاحًا. |
| `health.firstProblem` | صلّح ده الأول: {problem} | أصلح هذا أولًا: {problem} |
| `health.desc` | زرار واحد بيفحص الموقع، والـ Worker اللي وراه، وقاعدة البيانات اللي بيستخدمها، وربط الريبو، وتسجيل الدخول على GitHub، وبعدين يقولك تصلّح إيه الأول. بيقرأ بس؛ مفيش حاجة بتتغير. | زر واحد يفحص الموقع، والـ Worker الذي يعمل خلفه، وقاعدة البيانات التي يستخدمها، وربط المستودع، وتسجيل الدخول عبر GitHub، ثم يقول أيّها يحتاج الإصلاح أولًا. الفحص للقراءة فقط، ولا يغيّر شيئًا. |
| `health.check` | افحص كل حاجة | افحص كل شيء |
| `cred.desc` | بيسأل GitHub وCloudflare إذا كانت بيانات الدخول المحفوظة على الجهاز لسه مقبولة. بيقرأ بس: مفيش تسجيل دخول ولا تغيير ولا نشر. | يسأل GitHub وCloudflare هل بيانات الدخول المحفوظة على هذا الجهاز ما زالت مقبولة. الفحص للقراءة فقط: لا تسجيل دخول، ولا استبدال، ولا نشر. |
| `services.logs.reading` | بيسمع للـ Worker عشر ثواني… | يستمع إلى سجلات الـ Worker عشر ثوانٍ… |
| `services.logs.empty` | مجاش حاجة في عشر ثواني. ده طبيعي لو الموقع هادي: الـ Worker بيسجّل بس لما حد يستخدمه. | لم يصل شيء في عشر ثوانٍ. هذا طبيعي إن كان الموقع هادئًا: الـ Worker لا يسجّل إلا عند الاستخدام. |
| `migrations.putBackDone` | {database} رجعت زي ما كانت في {when}. | أُعيد {database} إلى حاله في {when}. |
| `migrations.cloudSaved` | النسخ هتتنسخ على {bucket}. | ستُنسخ النسخ الاحتياطية إلى {bucket}. |
| `instance.cloud.r2HostingNote` | تستضيف النسخ السحابية المحتوى مباشرة داخل مستودع Cloudflare R2 مع مزامنة تلقائية ودون الحاجة لحفظ المحتوى محلياً. | تستضيف النسخ السحابية المحتوى مباشرة داخل مستودع Cloudflare R2 مع مزامنة تلقائية، دون الحاجة إلى حفظ المحتوى محليًا. |
| `instance.admin.done` | User promoted to admin — reload the app to see the admin panel | تمت ترقية المستخدم إلى مسؤول — أعد تحميل التطبيق لرؤية لوحة الإدارة. |
| `instance.workers.intro` | لا شيء هنا يحتاج شراء — عمّال Cloudflare ضمن الخطة المجانية. يوضح هذا ما سيُنشئه النشر والإعداد الوحيد الذي يستحق النظر بعده. | لا شيء هنا يحتاج شراء — خدمة Cloudflare Workers ضمن الخطة المجانية. يوضّح هذا ما سينشئه النشر، والإعداد الوحيد الذي يستحق النظر بعده. |
| `instance.workers.step1` | في الشاشة التالية ينشر النشر خادمك كعامل (Worker) وينشئ عنوانه تلقائيًا. لا يلزمك إنشاء أي شيء مسبقًا. | في الشاشة التالية يُنشر خادمك بوصفه Worker ويُنشأ عنوانه تلقائيًا. لا يلزمك إنشاء أي شيء مسبقًا. |
| `instance.workers.step2` | بعدها افتح Compute (Workers) في اللوحة: ستجد العامل هناك بالعنوان الذي سجّله التطبيق، وهو العنوان الذي تتصل به تطبيقات الطلاب ولوحة الإدارة. | بعدها افتح Compute (Workers) في اللوحة: ستجد الـ Worker هناك بالعنوان الذي سجّله التطبيق، وهو العنوان الذي تتصل به تطبيقات الطلاب ولوحة الإدارة. |
| `instance.workers.step3` | الشيء الوحيد الذي يكلّف مالًا هو الاتصال الخاص المستخدم في مُرحِّل البريد (انظر البريد أعلاه). أبقِه معطّلًا ما لم تُفعّل البريد فعلًا، وأبقِ كل ما عداه على الخطة المجانية. | الشيء الوحيد الذي يكلّف مالًا هو الاتصال الخاص الذي يستخدمه مرحّل البريد (انظر البريد أعلاه). أبقِه معطّلًا ما لم تُفعّل البريد فعلًا. |
| `instance.pipeline.desc` | جارٍ إنشاء الكود البرمجي وإعداد قاعدة بيانات D1 وترحيلاتها وإنشاء مستودع R2 ونشر Worker وإطلاق Pages. | جارٍ إنشاء الشيفرة وإعداد قاعدة بيانات D1 وترحيلاتها وإنشاء مستودع R2 ونشر Worker وإطلاق Pages. |
| `health.desc` | زر واحد يفحص الموقع، والـ Worker الذي يعمل خلفه، وقاعدة البيانات التي يستخدمها، وربط المستودع، وتسجيل الدخول عبر GitHub، ثم يقول أيّها يحتاج الإصلاح أولًا. الفحص للقراءة فقط، ولا يغيّر شيئًا. | زر واحد يفحص الموقع، والـ Worker الذي يعمل خلفه، وقاعدة البيانات التي يستخدمها، وربط المستودع، وتسجيل الدخول عبر GitHub، ثم يخبرك بما يجب إصلاحه أولًا. لا يغيّر شيئًا. |
| `cred.desc` | يسأل GitHub وCloudflare هل بيانات الدخول المحفوظة على هذا الجهاز ما زالت مقبولة. الفحص للقراءة فقط: لا تسجيل دخول، ولا استبدال، ولا نشر. | يسأل GitHub وCloudflare هل بيانات الدخول المحفوظة على هذا الجهاز ما زالت مقبولة. لا يسجّل الدخول ولا يستبدل شيئًا ولا ينشر. |
| `instances.repoLinked` | يعمل من {repo} على {branch}: النشر والترحيل والتحديثات تحدث هناك. | يعمل من {repo} على {branch}: النشر والترحيل والتحديثات تجري هناك. |
| `instances.stateBehind` | المتغيّر {changed}، والجديد {added} | تغيّر {changed}، وجديد {added} |
| `instances.stateUpdated` | حُدّثت: {changed}، والجديد {added} | حُدّثت: تغيّر {changed}، وجديد {added} |
| `instances.upstreamAheadCount` | سبقتك main بـ {count} | سبقتك main بـ {count} التزامًا |
| `instances.updateOnGithubConfirm` | أدمج آخر التغييرات في {repo} وأفتح طلب سحب لـ {name}؟ لا يحدث الدمج إلا بعد مراجعة طلب السحب ودمجه. | أدمج أحدث التغييرات في {repo} وأفتح طلب سحب لـ {name}؟ لا يحدث الدمج إلا بعد مراجعة طلب السحب ودمجه. |
| `firstRun.intro` | يدير هذا التطبيق نسخ أوسلر على حاسوبك، كل نسخة في مجلد. كل شيء يتم من هذه الشاشة، دون terminal. | يدير هذا التطبيق نسخ أوسلر على حاسوبك، كل نسخة في مجلد. كل شيء يجري من هذه الشاشة، دون سطر أوامر. |
| `instances.updateDone` | كل نسخة كانت متأخرة عن main حُدّثت. | كل نسخة كانت متأخرة عن main صارت محدّثة. |
| `instance.r2.step2` | اضغط Purchase R2 plan ووافق على الشروط. تكفي الخطة المجانية لهذا النشر، ولن يتم خصم أي مبلغ تلقائيًا بعدها. | اضغط زر شراء خطة R2 (Purchase R2 plan) ووافق على الشروط. الخطة المجانية تكفي هذا النشر، ولن يُخصم أي مبلغ تلقائيًا بعدها. |
| `instance.ts.step2` | أضف موقعًا بعنوان التطبيق (مفتاح الموقع بالأعلى) وأنشئ الودجت. | أضف موقعًا بعنوان التطبيق (مفتاح الموقع بالأعلى) وأنشئ الواجهة (widget). |
| `instance.engineDesc.written` | إجابات كتابية تُصحَّح بدليل | إجابات كتابية تُصحَّح بمعايير تصحيح |
| `config.tab.themes` | الشكل (themes) | السمات (themes) |
| `config.tab.defaults` | نقاط البداية (defaults) | الافتراضيات (defaults) |
| `config.curriculum.addCourse` | إضافة دورة | إضافة مقرر |
| `config.curriculum.courseId` | معرّف الدورة | معرّف المقرر |
| `config.curriculum.courseName` | اسم الدورة | اسم المقرر |
| `config.engines.overrideLabel` | تجاوز الاسم | تجاوز التسمية |
| `config.engines.overrideSingular` | تجاوز الاسم المفرد | تجاوز التسمية المفردة |
| `config.themes.field.variant` | النوع | النمط |
| `config.defaults.syncMethod` | طريقة النقل | طريقة المزامنة |
| `config.themeDark` | Dark (مدمج) | داكن (مدمج) |
| `config.themeLight` | Light (مدمج) | فاتح (مدمج) |
| `content.file.imageHint` | تُحفظ الصور في مجلد images/ بجوار هذا الملف. أشر إليها بصيغة images/name.png في الماركداون. | تُحفظ الصور في مجلد images/ بجوار هذا الملف. أشر إليها في ملفات Markdown بالصيغة images/name.png. |
| `updater.updatesAvailable` | {count} للتحديث | {count} بحاجة إلى تحديث |
| `updater.doneUndo` | للتراجع، انسخ هذا المجلد فوق النسخة مرة أخرى. | للتراجع، انسخ هذا المجلد فوق مجلد النسخة. |
| `updater.subtitle` | مزامنة كود src/ والسكريبتات وترحيلات Worker إلى النسخة مع الحفاظ على كل المحتوى والأسرار. | مزامنة شيفرة src/ والسكربتات وترحيلات الـ Worker إلى النسخة، مع الحفاظ على كل المحتوى والأسرار. |
| `instance.cloud.workerUrl` | رابط Worker | رابط الـ Worker |
| `instance.cloud.workerName` | اسم Worker | اسم الـ Worker |
| `instance.stage.worker` | نشر Worker | نشر الـ Worker |
| `instance.prereqs.why.cf` | حساب الاستضافة المجاني الذي ستعيش عليه مدرستك. | حساب الاستضافة المجاني الذي ستُستضاف عليه مدرستك. |
| `instance.prereqs.warnMissing` | يمكنك المتابعة وتصميم مدرستك الآن — نشرها على الإنترنت سينتظر فقط حتى تُثبَّت العناصر الحمراء أعلاه. | يمكنك المتابعة وتصميم مدرستك الآن — لن ينتظر النشر إلا تثبيت العناصر الحمراء أعلاه. |
| `content.summary` | {packs}، و{items}، على {types}. | {packs} حزمة، و{items} عنصرًا، على {types} أنواع. |
| `content.problemCount` | {count} تحتاج مراجعة | {count} بحاجة إلى مراجعة |
| `content.searchPlaceholder` | ابحث بالعنوان أو الـ uid أو الـ tag | ابحث بالعنوان أو المعرّف (uid) أو الوسم (tag) |
| `prereq.autoFailed` | تعذّر تسطيب {name}: {msg} | تعذّر تثبيت {name}: {msg} |
| `content.noMatch` | لا يوجد شيء باسم \"{query}\". | لا يوجد شيء بالاسم "{query}". |
