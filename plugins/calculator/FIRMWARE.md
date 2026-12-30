# إزاي تجيب ملف الفيرموير؟ / How to get the firmware file

الآلة الحاسبة دي بتشغّل الفيرموير الأصلي بتاع CASIO fx-991ES PLUS C،
والفيرموير ده ملك CASIO وحقوقه محفوظة ليها. عشان كده **مش موجود مع
Osler ولا مع البلجن، ومش هيتوزّع معاهم أبدًا**: إنت اللي بتجيب نسختك
بنفسك وبتحمّلها من إعدادات البلجن، وبتفضل في متصفحك بس — مش بتطلع
للسيرفر، وبتتمسح لما تلغي تثبيت البلجن.

The calculator runs the original CASIO fx-991ES PLUS C firmware, which
is CASIO's copyrighted software. It is **not bundled with Osler or
this plugin and is never distributed with them**: you supply your own
copy in the plugin settings, it stays in your browser only, never
reaches the server, and is deleted when you uninstall the plugin.

## الملف المقبول / The accepted file

- ملف `.bin` حجمه بالظبط **131,072 بايت** (128 KiB).
- واحد من إصدارين معروفين بس:
  - fx-991ES PLUS C 2nd edition — `v5.00.0022` (الختم `CY-847A`)
  - fx-991ES PLUS C — `v4.00` (الختم `LY727XA`)
- البلجن بيتأكد من الحجم والختم قبل ما يقبل الملف؛ أي ملف تاني
  بيترفض ومش بيتحمّل منه حاجة.

## الطرق المشروعة / Legitimate routes

### 1. نسخة من آلتك إنت (dump من جهازك)

الآلة دي مفيهاش منفذ بيانات للمستخدم، فمفيش زرار أو كابل بيطلّع
الفيرموير. استخراج نسخة من آلتك الشخصية شغل هاردوير متخصص:
فتح الجهاز والتوصيل بنقط الـdebug/programming على البوردة بمبرمجة
مناسبة وقراءة الـROM قراءة بس. ده ممكن يبوّظ الجهاز ويلغي الضمان،
فمش خطوة عادية للمستخدم — لو مش عندك الخبرة والأدوات، متفتحش آلتك.

This calculator has no user data port, so there is no cable or menu
that exports the firmware. Dumping your own unit is specialist
hardware work (opening it, connecting a suitable programmer/debugger
to the board pads, reading the ROM out). It can damage the unit and
void its warranty; do not open your calculator unless you know what
you are doing.

### 2. من نسخة محاكي رسمية مرخّصة ليك

CASIO بتبيع/بترخّص محاكيات رسمية لآلاتها للمدارس والمدرّسين
(من موقع CASIO التعليمي). المحاكي الرسمي بيشتغل بنفس الفيرموير،
ومشاريع المحاكاة مفتوحة المصدر موثّقة إزاي تستخرج صورة الـROM من
نسخة المحاكي **اللي إنت مرخّص تستخدمها** وتشغّلها على محاكي تاني،
زي مشروع
[casio-emu-rs](https://github.com/devilAPI/casio-emu-rs/)
اللي البلجن ده مبني على الكور بتاعه.

بس خد بالك: وجود أداة استخراج مش معناه إن الاستخراج مسموح.
رخص محاكيات CASIO تاريخيًا بتمنع الهندسة العكسية والتفكيك، فاقرأ
رخصة النسخة اللي معاك وقوانين بلدك (استثناءات التوافقية/النسخة
الاحتياطية بتختلف من بلد لبلد) قبل ما تستخدم الطريق ده. لو الرخصة
بتمنعه ومفيش استثناء قانوني بيغطيك، الطريق ده مش متاح ليك.

CASIO licenses official calculator emulators (via its education
site). Open-source emulator projects document extracting the ROM
image from a copy of the official emulator **that you are licensed to
use**, e.g. [casio-emu-rs](https://github.com/devilAPI/casio-emu-rs/),
whose core this plugin builds on. But a tool existing does not make
extraction permitted: CASIO emulator licences have historically
prohibited reverse engineering, so read your copy's licence and your
local law (interoperability/backup exceptions vary by country)
first. If the licence forbids it and no legal exception covers you,
this route is not open to you.

### اللي مش مشروع / What is not legitimate

- تنزيل ملف ROM جاهز من موقع أو منتدى أو قناة بتوزّع فيرموير CASIO.
- إن حد يبعتلك الملف، أو تبعته إنت لحد، أو ترفعه في أي مكان
  (بما فيه ريبو أو ZIP البلجن).
- استخدام نسخة محاكي مقرصنة كمصدر للملف.

Downloading a ready-made ROM from a site/forum/channel that
distributes CASIO firmware, receiving or sharing the file, uploading
it anywhere (including a repo or the plugin ZIP), or sourcing it from
a pirated emulator copy. None of those become legitimate because the
file is small or the calculator is cheap.

لو الطريقين اللي فوق مش متاحين ليك، فالصراحة: مفيش طريقة مشروعة
تجيب بيها الملف، والبلجن هيفضل من غير فيرموير. ده مقصود — البديل
(توزيع فيرموير CASIO مع Osler) مش خيار.

If neither route above is open to you, there is honestly no
legitimate way to obtain the file and the plugin stays without
firmware. That is deliberate: distributing CASIO's firmware with
Osler is not an option.

## بعد ما تجيب الملف / Once you have the file

1. اتأكد إن حجمه 131,072 بايت بالظبط.
2. في Osler: الإعدادات ← البلجنز ← Scientific calculator ←
   قسم الفيرموير ← «تحميل ملف الفيرموير»، واختار الملف.
3. لو اتقبل هيظهر اسم الموديل والإصدار. الملف بيتحفظ في متصفحك
   بس (IndexedDB)، مش بيتبعت لأي سيرفر، ومش بيدخل في النسخ
   الاحتياطي أو المزامنة، وبيتمسح مع إلغاء تثبيت البلجن.
4. خليك محتفظ بنسختك في مكان خاص بيك؛ متشاركهاش. لو غيّرت
   المتصفح أو الجهاز هتحمّلها تاني بنفس الطريقة.

In Osler: Settings → Plugins → Scientific calculator → Firmware →
"Load firmware file". An accepted file shows its model and build; it
is stored only in this browser (IndexedDB), never uploaded, never
synced or backed up, and deleted on uninstall. Keep your copy
private; on a new browser or device you load it again the same way.
