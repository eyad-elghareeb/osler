/**
 * The spec registry. `suite.mjs` runs these in order; `coverage.mjs` reads
 * their `covers` to prove no route is left out.
 *
 * Order is deliberate: the structural route flows first (they are the floor),
 * then the surfaces where a failure costs the most - auth, the content editor,
 * the question bank - then the rest.
 */
import { authSpec } from "./auth.spec.mjs";
import { engineGateSpec } from "./engine-gate.spec.mjs";
import { editorSpec } from "./editor.spec.mjs";
import { qbankSpec } from "./qbank.spec.mjs";
import { quizSpec } from "./quiz.spec.mjs";
import { examsSpec } from "./exams.spec.mjs";
import { floatingSpec } from "./floating.spec.mjs";
import { qidSurfacesSpec } from "./qid-surfaces.spec.mjs";
import { writtenEditorSpec } from "./written-editor.spec.mjs";
import { writtenSpec } from "./written.spec.mjs";
import { motionSpec } from "./motion.spec.mjs";
import { accountSpec } from "./account.spec.mjs";
import { routesSpec } from "./routes.spec.mjs";
import { settingsSpec } from "./settings.spec.mjs";
import { shellSpec } from "./shell.spec.mjs";
import { studioSpec } from "./studio.spec.mjs";
import { writtenManualSpec } from "./written-manual.spec.mjs";
import { writtenFastSpec } from "./written-fast.spec.mjs";
import { writtenBulkSpec } from "./written-bulk.spec.mjs";
import { headerHeightSpec } from "./header-height.spec.mjs";
import { sweepSpec } from "./sweep.spec.mjs";
import { adminDashboardSpec } from "./admin-dashboard.spec.mjs";
import { adminAuditSpec } from "./admin-audit.spec.mjs";
import { questionFlagsSpec } from "./question-flags.spec.mjs";

export const specs = [routesSpec, authSpec, engineGateSpec, shellSpec, settingsSpec, qbankSpec, quizSpec, examsSpec, qidSurfacesSpec, writtenEditorSpec, writtenSpec, writtenManualSpec, motionSpec, accountSpec, studioSpec, editorSpec, writtenFastSpec, writtenBulkSpec, headerHeightSpec, floatingSpec, adminDashboardSpec, adminAuditSpec, questionFlagsSpec];

/**
 * Specs that run only when asked for by name.
 *
 * The sweep photographs every route at three widths. It is evidence, not a
 * verdict, and it costs minutes of wall-clock, so it runs as its own CI job
 * (`npm run test:ui:sweep`) rather than on the suite's critical path - and it
 * never runs as part of the suite, so it can never be the reason a red suite
 * gets switched off.
 */
export const optInSpecs = [sweepSpec];