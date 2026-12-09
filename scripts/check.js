const sources = new Bun.Glob('{bin,scripts,src,test}/*.js');
const transpiler = new Bun.Transpiler({ loader: 'js' });

for await (const path of sources.scan()) {
  try {
    transpiler.transformSync(await Bun.file(path).text());
  } catch (error) {
    console.error(path, error);
    process.exitCode = 1;
  }
}
