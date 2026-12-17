import { it, expect } from 'vitest';
import { temporaryLaunch } from '../apps/server/src/modules/temporary-command';

const start = 'WORKBENCH_TEMPORARY=1 bash qa/local.sh';
it.each([
  start,
  `/bin/bash -lc '${start}'`,
  `/bin/bash -lc "sed -i 's/1/2/g' qa/http.mjs; tail -n3 qa/check.log; date; ${start}"`,
  `/bin/bash -lc "rg 'foo|bar' src | head -12; cat >qa/local.sh <<'SH'
exec node qa/http.mjs
SH
${start}"`,
  `mkdir -p qa && ${start}`,
])('recognizes an explicit final temporary launch in %s', (cmd) => {
  expect(temporaryLaunch(cmd)).toBe('bash qa/local.sh');
});
it.each([
  `echo '${start}'`,
  `date # ${start}`,
  `cat <<'END'\n${start}\nEND`,
  `cat <<'END'\n${start}`,
  `echo "$(echo '${start}')"`,
  `echo $(node shared.js); ${start}`,
  `node shared.js & ${start}`,
  `node shared.js; ${start}`,
  `date || ${start}`,
  `${start} | node shared.js`,
  `${start}; node shared.js`,
  `${start} &`,
  `/bin/bash -lc '${start}' extra`,
  `/bin/bash -lc '${start}`,
  `WORKBENCH_TEMPORARY=10 bash qa/local.sh`,
  `WORKBENCH_TEMPORARY=1 WORKBENCH_TEMPORARY=0 bash qa/local.sh`,
  'WORKBENCH_TEMPORARY=1',
])('protects ambiguous or unmarked terminals in %s', (cmd) => {
  expect(temporaryLaunch(cmd)).toBeUndefined();
});
