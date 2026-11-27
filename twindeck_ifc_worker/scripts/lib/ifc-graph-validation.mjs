import { fileURLToPath } from 'node:url';

export async function loadIfcGraphValidator() {
  if (process.env.TWINDECK_NATIVE_GRAPH_VALIDATOR === 'true') {
    const { registerHooks } = await import('node:module');
    const core = new URL('../../core/', import.meta.url);
    const hook = registerHooks({ resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(core.href) && (specifier.startsWith('./') || specifier.startsWith('../'))) {
        const source = new URL(specifier, context.parentURL);
        if (source.href.startsWith(core.href) && !source.pathname.split('/').at(-1)?.includes('.')) {
          return nextResolve(source.href + '.ts', context);
        }
      }
      return nextResolve(specifier, context);
    } });
    try {
      const { projectIfcPreparation } = await import(new URL('graph/ifcPreparation.ts', core));
      return projectIfcPreparation;
    } finally { hook.deregister(); }
  }
  // Compile only the portable projection, and keep the executable in memory.
  // The converter host and the web graph therefore validate the same ontology.
  const { build } = await import('vite');
  const result = await build({ configFile: false, publicDir: false, logLevel: 'silent', build: { write: false, target: 'node22', minify: false,
    lib: { entry: fileURLToPath(new URL('../../core/graph/ifcPreparation.ts', import.meta.url)), formats: ['es'] } } });
  const output = (Array.isArray(result) ? result[0] : result).output;
  const chunk = output?.find(file => file.type === 'chunk' && file.isEntry);
  if (!chunk || chunk.imports.length || chunk.dynamicImports.length) throw new Error('The IFC graph validator could not be bundled.');
  const { projectIfcPreparation } = await import(`data:text/javascript;base64,${Buffer.from(chunk.code).toString('base64')}`);
  return projectIfcPreparation;
}
