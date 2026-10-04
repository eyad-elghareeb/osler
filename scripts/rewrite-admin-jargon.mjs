/**
 * One-off: rewrite admin jargon in BOTH dictionaries, in one pass.
 *
 * The point of doing it as a table keyed by i18n key is that en and ar cannot
 * drift: a missing Arabic entry is a hard error here, not a silent gap. Kept in
 * the repo (not deleted after use) so the mapping is reviewable history for
 * whoever hits `audit:admin-jargon` later.
 *
 * Usage: node scripts/rewrite-admin-jargon.mjs [--check]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK = process.argv.includes("--check");

/** key -> [english, arabic] */
const T = {
  // ── Backfill → Import ──────────────────────────────────────────────────
  "admin.studio.backfillContent": ["Import existing content", "استيراد المحتوى الموجود"],
  "admin.studio.backfillFolder": ["Import this folder", "استيراد هذا المجلد"],
  "admin.toast.backfillSuccess": ["Import complete", "اكتمل الاستيراد"],
  "admin.toast.backfillTruncated": ["Import partly done — run it again to finish", "اكتمل الاستيراد جزئيًا — أعد تشغيله للإكمال"],
  "admin.toast.backfillSuccessDesc": [
    "Imported {backfilled} items ({existing} were already in the library).",
    "تم استيراد {backfilled} عنصر ({existing} منها كانت موجودة بالفعل في المكتبة).",
  ],
  "admin.toast.backfillFailed": ["Import failed", "فشل الاستيراد"],
  "admin.toast.backfillEmptyDesc": [
    "{keys} files found, but none of them are content. Check the folder.",
    "تم العثور على {keys} ملفًا، لكن لا يوجد بينها محتوى. تحقق من المجلد.",
  ],
  "admin.studio.confirm.backfill.title": ["Import existing content?", "استيراد المحتوى الموجود؟"],
  "admin.studio.confirm.proceed.backfill": ["Yes, import", "نعم، استورد"],

  // ── Orphan sweep → Clean up leftovers ──────────────────────────────────
  "admin.studio.gcOrphans": ["Clean up leftover files", "تنظيف الملفات المتبقية"],
  "admin.studio.sweepingOrphans": ["Cleaning up…", "جارٍ التنظيف…"],
  "admin.toast.gcOrphansSuccess": ["Clean-up complete", "اكتمل التنظيف"],
  "admin.toast.gcOrphansSuccessDesc": [
    "Deleted {deleted} leftover file(s). {remaining} still need review.",
    "تم حذف {deleted} ملفًا متبقيًا. لا يزال {remaining} بحاجة إلى مراجعة.",
  ],
  "admin.toast.gcOrphansFailed": ["Clean-up failed", "فشل التنظيف"],
  "admin.studio.confirm.gcOrphans.title": ["Delete leftover files?", "حذف الملفات المتبقية؟"],

  // ── Manifest → content index ────────────────────────────────────────────
  "admin.content.regenerateManifests": ["Rebuild content index", "إعادة بناء فهرس المحتوى"],
  "admin.toast.regenerateFailed": ["Rebuild failed: {error}", "فشلت إعادة البناء: {error}"],
  "admin.studio.manifestStaleWarning": [
    "The files moved, but the student content index could not be rebuilt — there were too many files for one pass. Choose Rebuild content index from the menu again.",
    "تم نقل الملفات، لكن تعذّرت إعادة بناء فهرس محتوى الطلاب لأن عدد الملفات أكبر مما يمكن处理ه في مرة واحدة. اختر «إعادة بناء فهرس المحتوى» من القائمة مرة أخرى.",
  ],
  "admin.studio.copy.manifestStale": [
    "The copy finished, but the content index could not be rebuilt — there were too many files for one pass. Rebuild it before students see this folder.",
    "اكتمل النسخ، لكن تعذّرت إعادة بناء فهرس المحتوى لأن عدد الملفات أكبر مما يمكن معالجته في مرة واحدة. أعد بناءه قبل أن يرى الطلاب هذا المجلد.",
  ],
  "admin.studio.folderDeletePartial": [
    "{name} has more files than one pass can delete: {done} deleted, {left} still there. The content index was not rebuilt — run the delete again to finish it.",
    "يحتوي {name} على عدد ملفات أكبر مما يمكن حذفه في مرة واحدة: تم حذف {done}، ولا يزال {left} موجودًا. لم يُعَد بناء فهرس المحتوى — أعد تشغيل الحذف للإكمال.",
  ],
  "admin.content.unknownCategory": [
    "The first folder must be one of: library, qbank, flashcard, osce, or videos. Anything else is not part of the library, so students would never see it.",
    "يجب أن يكون المجلد الأول واحدًا من: library أو qbank أو flashcard أو osce أو videos. أي شيء آخر ليس جزءًا من المكتبة، لذا لن يراه الطلاب أبدًا.",
  ],
  "admin.content.newFileNeedsFolderDesc": [
    "A file at the top level is not part of the library, so students would never see it. Try something like qbank/cardiology/questions.json.",
    "الملف الموجود في المستوى الأعلى ليس جزءًا من المكتبة، لذا لن يراه الطلاب أبدًا. جرّب شيئًا مثل qbank/cardiology/questions.json.",
  ],
  "admin.studio.renameNeedsFolderDesc": [
    "A path with no category folder (for example \"article.md\") is not part of the library, so the file would vanish from every student view. Include a folder, like \"library/cardiology/article.md\".",
    "المسار الذي لا يحتوي على مجلد تصنيف (مثل \"article.md\") ليس جزءًا من المكتبة، لذا سيختفي الملف من كل عروض الطلاب. أضف مجلدًا، مثل \"library/cardiology/article.md\".",
  ],
  "admin.studio.studentPathDraftHint": [
    "On publish this becomes a path in the student library, and the content index is rebuilt so students see it.",
    "عند النشر سيصبح هذا مسارًا داخل مكتبة الطلاب، ويُعاد بناء فهرس المحتوى حتى يراه الطلاب.",
  ],

  // ── R2 / D1 → plain language ────────────────────────────────────────────
  "admin.content.subtitle": [
    "Create and manage the content your students study.",
    "أنشئ وأدر المحتوى الذي يدرسه طلابك.",
  ],
  "admin.content.tab.cloudDesc": [
    "Content you have written, submitted, or published",
    "المحتوى الذي كتبته أو أرسلته أو نشرته",
  ],
  "admin.content.tab.r2": ["Published files", "الملفات المنشورة"],
  "admin.content.tab.r2Desc": ["Files exactly as students see them (admin only)", "الملفات كما يراها الطلاب تمامًا (للمشرفين فقط)"],
  "admin.content.tree.cloud": ["Managed content", "المحتوى المُدار"],
  "admin.content.tree.cloudDesc": [
    "Content tracked by the library, with drafts, review and publishing.",
    "محتوى تتابعه المكتبة، مع المسودات والمراجعة والنشر.",
  ],
  "admin.content.previewDescR2": [
    "Files exactly as students see them. Right-click to manage.",
    "الملفات كما يراها الطلاب تمامًا. انقر بزر الفأرة الأيمن للإدارة.",
  ],
  "admin.content.previewR2Hint": [
    "This file is not tracked by the library. Right-click to manage (rename, delete, download, promote).",
    "هذا الملف لا تتابعه المكتبة. انقر بزر الفأرة الأيمن للإدارة (إعادة تسمية، حذف، تنزيل، ترقية).",
  ],
  "admin.content.stagedPreviewHint": [
    "Uploaded but not yet published, so only admins can see it. Right-click to publish or discard.",
    "مرفوع لكن لم يُنشر بعد، لذا لا يراه سوى المشرفين. انقر بزر الفأرة الأيمن للنشر أو الإلغاء.",
  ],
  "admin.content.editor.rawBadge": ["Untracked file", "ملف غير متابَع"],
  "admin.content.editor.rawBannerTitle": [
    "Editing a file the library doesn't track — no version history",
    "تعديل ملف لا تتابعه المكتبة — لا يوجد سجل إصدارات",
  ],
  "admin.content.editor.rawSidebarDesc": [
    "Saving writes straight to the file, skipping drafts, review and publishing. Use 'Promote' to bring this file under the library's control.",
    "الحفظ يكتب مباشرة إلى الملف، متخطيًا المسودات والمراجعة والنشر. استخدم «ترقية» لإخضاع هذا الملف لرقابة المكتبة.",
  ],
  "admin.content.metadata.r2Key": ["File path", "مسار الملف"],
  "admin.studio.context.copyKey": ["Copy file path", "نسخ مسار الملف"],
  "admin.studio.badge.managed": ["Tracked by the library", "متابَع من المكتبة"],
  "admin.studio.badge.raw": ["Not tracked by the library", "غير متابَع من المكتبة"],
  "admin.structured.cannotUpload": [
    "Cannot upload: this file has no location yet",
    "تعذّر الرفع: لا يوجد لهذا الملف موقع بعد",
  ],
  "admin.structured.sourceR2": ["Media stored in this instance", "وسائط مخزَّنة في هذا الإصدار"],
  "admin.content.publishDialogDesc": [
    "Publishing also puts the content where students read it, so the change is visible immediately. Adjust the location if needed.",
    "يضع النشر المحتوى أيضًا في المكان الذي يقرأه الطلاب، فيظهر التغيير فورًا. عدّل الموقع إذا لزم الأمر.",
  ],
  "admin.content.rawInvalidKeyDesc": [
    "Pick a file inside the published library or the not-yet-published area.",
    "اختر ملفًا داخل المكتبة المنشورة أو داخل منطقة لم تُنشر بعد.",
  ],
  "admin.settings.behavior.advancedDesc": [
    "Reveal extra fields (file path, internal ids, audit timestamps) in editors.",
    "إظهار حقول إضافية (مسار الملف، المعرّفات الداخلية، طوابع زمنية للتدقيق) في المحرِّرات.",
  ],

  // ── Staging → plain ────────────────────────────────────────────────────
  "admin.content.dropzone.uploading": ["Preparing {n} file(s)…", "جارٍ تجهيز {n} ملف…"],
  "admin.studio.dropFailed": [
    "Upload failed — check the files and try again.",
    "فشل الرفع — تحقق من الملفات وأعد المحاولة.",
  ],
  "admin.studio.uploadProgress": ["Uploading {done}/{total}…", "جارٍ الرفع {done}/{total}…"],
  "admin.review.stagedEmptyDesc": [
    "Files you upload appear here until you publish them to students.",
    "تظهر هنا الملفات التي ترفعها حتى تنشرها للطلاب.",
  ],

  // ── Prefix → folder ────────────────────────────────────────────────────
  "admin.studio.verify.prefixLabel": ["Folder", "المجلد"],
  "admin.studio.verify.truncated": [
    "There were too many files to count in one go, so these numbers are a minimum. Pick a smaller folder for exact counts.",
    "عدد الملفات أكبر من أن يُعدّ دفعة واحدة، لذا هذه الأرقام هي حد أدنى. اختر مجلدًا أصغر للحصول على أرقام دقيقة.",
  ],
  "admin.studio.verify.error.invalid": [
    "A folder path cannot contain '..' or a backslash.",
    "لا يمكن أن يحتوي مسار المجلد على '..' أو شرطة مائلة عكسية.",
  ],
  "admin.studio.verify.error.keyspace": [
    "Pick a folder inside the published library.",
    "اختر مجلدًا داخل المكتبة المنشورة.",
  ],
  "admin.studio.verify.error.category": [
    "Pick a folder inside one of: library, qbank, flashcard, osce, videos.",
    "اختر مجلدًا داخل أحد المجلدات: library أو qbank أو flashcard أو osce أو videos.",
  ],
  "admin.studio.copy.error.invalid": [
    "A folder path cannot contain '..' or a backslash.",
    "لا يمكن أن يحتوي مسار المجلد على '..' أو شرطة مائلة عكسية.",
  ],
  "admin.studio.copy.error.keyspace": [
    "Pick a folder inside the published library.",
    "اختر مجلدًا داخل المكتبة المنشورة.",
  ],
  "admin.studio.copy.error.category": [
    "Pick a folder inside one of: library, qbank, flashcard, osce, videos.",
    "اختر مجلدًا داخل أحد المجلدات: library أو qbank أو flashcard أو osce أو videos.",
  ],
};

function apply(file, lang, idx) {
  const p = join(ROOT, "src/lib/osler/i18n", file);
  let src = readFileSync(p, "utf8");
  let changed = 0;
  const missing = [];
  for (const [key, values] of Object.entries(T)) {
    const value = values[idx];
    // Match the existing key and replace its whole value expression, whatever
    // quote style and however many concatenated pieces it uses.
    const re = new RegExp(`("${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:\\s*)(?:"(?:[^"\\\\]|\\\\.)*"(?:\\s*\\+\\s*"(?:[^"\\\\]|\\\\.)*")*|'[^']*')`);
    if (!re.test(src)) {
      missing.push(key);
      continue;
    }
    const before = src;
    src = src.replace(re, `$1${JSON.stringify(value)}`);
    if (src !== before) changed += 1;
  }
  if (!CHECK) writeFileSync(p, src);
  console.log(`${file}: ${changed} rewritten, ${missing.length} not found${missing.length ? ` -> ${missing.join(", ")}` : ""}`);
  return missing.length;
}

let bad = 0;
bad += apply("en.ts", "en", 0);
bad += apply("ar.ts", "ar", 1);
process.exit(bad ? 1 : 0);
