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
import { motionSpec } from "./motion.spec.mjs";
import { accountSpec } from "./account.spec.mjs";
import { routesSpec } from "./routes.spec.mjs";
import { settingsSpec } from "./settings.spec.mjs";
import { shellSpec } from "./shell.spec.mjs";
import { studioSpec } from "./studio.spec.mjs";

export const specs = [routesSpec, authSpec, engineGateSpec, shellSpec, settingsSpec, qbankSpec, quizSpec, motionSpec, accountSpec, studioSpec, editorSpec];
