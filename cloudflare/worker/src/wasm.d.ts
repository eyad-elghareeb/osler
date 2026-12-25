/**
 * A `.wasm` import in the Worker is a pre-compiled module, not bytes:
 * wrangler's CompiledWasm rule turns the import into a WebAssembly.Module
 * the isolate can instantiate synchronously (Workers forbids compiling
 * WebAssembly from bytes at runtime). TypeScript has no built-in type for
 * the import, so it is declared here, once, for every kernel that ships.
 */
declare module "*.wasm" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}
