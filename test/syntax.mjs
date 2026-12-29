// Syntakstjek af hver eneste fil, der udgives. Før blev kun index.js tjekket —
// tyve linjer, der henter resten.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const files = ['index.js'];
for (const folder of ['src', 'homebridge-ui']) {
  for (const entry of readdirSync(folder, { recursive: true })) {
    if (String(entry).endsWith('.js')) files.push(`${folder}/${entry}`);
  }
}
for (const file of files) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
console.log(`${files.length} filer uden syntaksfejl`);
