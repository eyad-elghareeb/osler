// Lets `node --test` load worker TypeScript that imports siblings the way tsc
// (moduleResolution: bundler) allows - extensionless. Node's type stripping
// needs the real filename, so retry a relative specifier with `.ts` appended.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]s$/.test(specifier)) return next(`${specifier}.ts`, context);
    throw error;
  }
}
