import { domMax } from "framer-motion";

/**
 * LazyMotion feature bundle. Kept in its own module so the animation feature
 * set is emitted as an on-demand chunk instead of riding in every route's
 * first load. `domMax` covers every feature the app uses: layout animations,
 * shared layout ids, drag and pan gestures.
 */
export default domMax;
