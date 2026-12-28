import { CjioAdapter } from '../src/adapters/cjio.mjs';
import { CjvalAdapter } from '../src/adapters/cjval.mjs';
import { Val3dityAdapter } from '../src/adapters/val3dity.mjs';
import { CitygmlToolsAdapter } from '../src/adapters/citygml-tools.mjs';
import { CjdbAdapter } from '../src/adapters/cjdb.mjs';

const adapters = {
  cjio: new CjioAdapter(),
  cjval: new CjvalAdapter(),
  val3dity: new Val3dityAdapter(),
  'citygml-tools': new CitygmlToolsAdapter(),
  cjdb: new CjdbAdapter()
};

let missing = 0;
for (const [name, adapter] of Object.entries(adapters)) {
  const status = await adapter.status();
  if (!status.available) missing++;
  console.log(`${status.available ? 'OK ' : '---'} ${name.padEnd(14)} ${status.version || status.error || status.command}`);
}
if (missing) console.log('\nOnly tools that require a missing backend will be unavailable.');
process.exitCode = missing ? 1 : 0;
