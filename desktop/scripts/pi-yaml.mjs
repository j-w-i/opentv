import { build } from 'esbuild';

// Pi pins its own yaml release, which limits merged aliases differently from
// the server's. Keep both, but shorten the internal names in pi's copy so that
// the second one fits the serverChunks budget.
export const piYaml = {
  name: 'pi-yaml',
  setup(builder) {
    builder.onLoad({ filter: /[\\/]pi-coding-agent[\\/]node_modules[\\/]yaml[\\/]dist[\\/]index\.js$/ }, async ({ path }) => {
      const { outputFiles } = await build({
        entryPoints: [path], bundle: true, write: false, platform: 'node', target: 'node22', format: 'cjs',
        minify: true, keepNames: true,
      });
      return { contents: outputFiles[0].contents, loader: 'js' };
    });
  },
};
