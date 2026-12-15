import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Embed only the verified target map. Never evaluate filenames or sidecars
// as shell code. The published launcher is also used for deployment tests.
const root = process.argv[2];
const matrix = readFileSync(join(root, '.release-targets.tsv'), 'utf8').trim().split('\n');
const targets = new Set();
const catalogue = matrix.map(row => {
  const [target, , file] = row.split('\t');
  if (!/^(?:debian|astra)-[0-9.]+-(?:amd64|arm64)$/u.test(target) || targets.has(target)
      || !/^kafedra-planner-[A-Za-z0-9_.-]+\.tar\.gz$/u.test(file)) {
    throw new Error('Некорректный или повторный профиль установщика.');
  }
  targets.add(target);
  const checksum = readFileSync(join(root, file + '.sha256'), 'utf8').trim();
  const digest = checksum.slice(0, 64);
  if (!/^[a-f0-9]{64}$/u.test(digest) || checksum !== digest + '  ' + file) {
    throw new Error('Контрольная сумма не соответствует имени архива ' + file);
  }
  return [target, digest, file].join(' ');
});
const source = readFileSync(new URL('install-from-archive.sh', import.meta.url), 'utf8');
const wrapper = source.replace(/^RELEASE_BUNDLES=''$/mu, "RELEASE_BUNDLES='" + catalogue.join('\n') + "'");
if (wrapper === source) throw new Error('Не удалось встроить список архивов в установщик.');
writeFileSync(join(root, 'install-kafedra-planner.sh'), wrapper, { mode: 0o755 });
