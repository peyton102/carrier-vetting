// One-command test runner.
// Usage (from project root):  node backend/tests/run_tests.js
//        (from backend/):     npm test
// Flags:
//   --rules-only   run rule tests only (required before every push)
//   --live-only    run live SAFER checks only
//   --golden-only  run golden fixture tests only
//   --sms-only     run SMS BASIC estimate tests only

import { runAll as runRules }    from './rules.test.js';
import { runAll as runLive  }    from './live.test.js';
import { runAll as runSms   }    from './sms.test.js';
import { runAll as runCheckin }  from './checkin.test.js';
import { runAll as runGeocode }  from './geocode.test.js';
import runGolden from './golden/golden.test.js';

const G = '\x1b[32m', R = '\x1b[31m', Y = '\x1b[33m', B = '\x1b[1m', D = '\x1b[2m', X = '\x1b[0m';

const args         = process.argv.slice(2);
const rulesOnly    = args.includes('--rules-only');
const liveOnly     = args.includes('--live-only');
const goldenOnly   = args.includes('--golden-only');
const smsOnly      = args.includes('--sms-only');
const checkinOnly  = args.includes('--checkin-only');

function sep(title) {
  const pad = Math.max(0, 58 - title.length);
  console.log(`\n${B}── ${title} ${'─'.repeat(pad)}${X}`);
}

function row({ name, pass, skip, error }) {
  if (skip)       console.log(`  ${Y}SKIP${X}  ${name}${error ? `  ${D}(${error})${X}` : ''}`);
  else if (pass)  console.log(`  ${G}PASS${X}  ${name}`);
  else            console.log(`  ${R}FAIL${X}  ${name}${error ? `\n        ${D}${error}${X}` : ''}`);
}

async function main() {
  let anyFailed = false;
  let totalPass = 0, totalRun = 0;

  if (!liveOnly && !goldenOnly && !smsOnly && !checkinOnly) {
    sep('Rule tests (offline)');
    const rs = await runRules();
    rs.forEach(r => { row(r); if (!r.skip) { totalRun++; if (r.pass) totalPass++; else anyFailed = true; } });
    console.log(`\n  ${rs.filter(r => r.pass).length}/${rs.filter(r => !r.skip).length} passed`);
  }

  if (checkinOnly || rulesOnly || (!liveOnly && !goldenOnly && !smsOnly)) {
    sep('Pickup check-in tests (offline)');
    const cs = await runCheckin();
    cs.forEach(r => { row(r); if (!r.skip) { totalRun++; if (r.pass) totalPass++; else anyFailed = true; } });
    console.log(`\n  ${cs.filter(r => r.pass).length}/${cs.filter(r => !r.skip).length} passed`);
  }

  if (checkinOnly || rulesOnly || (!liveOnly && !goldenOnly && !smsOnly)) {
    sep('Geocode autocomplete tests (offline)');
    const gs2 = await runGeocode();
    gs2.forEach(r => { row(r); if (!r.skip) { totalRun++; if (r.pass) totalPass++; else anyFailed = true; } });
    console.log(`\n  ${gs2.filter(r => r.pass).length}/${gs2.filter(r => !r.skip).length} passed`);
  }

  if (smsOnly || (!rulesOnly && !liveOnly && !goldenOnly)) {
    sep('SMS BASIC estimate tests (offline)');
    const ss = await runSms();
    ss.forEach(r => { row(r); if (!r.skip) { totalRun++; if (r.pass) totalPass++; else anyFailed = true; } });
    console.log(`\n  ${ss.filter(r => r.pass).length}/${ss.filter(r => !r.skip).length} passed`);
  }

  if (!rulesOnly && !goldenOnly && !smsOnly) {
    sep('Live SAFER checks (read-only)');
    const ls = await runLive();
    ls.forEach(r => { row(r); if (!r.skip) { totalRun++; if (r.pass) totalPass++; else anyFailed = true; } });
    const skipped = ls.filter(r => r.skip).length;
    console.log(`\n  ${ls.filter(r => r.pass).length}/${ls.filter(r => !r.skip).length} passed` +
      (skipped ? `, ${skipped} skipped (network unavailable)` : ''));
  }

  if (goldenOnly || (!rulesOnly && !liveOnly && !smsOnly)) {
    sep('Golden fixture tests');
    const gs = await runGolden();
    gs.forEach(r => { row(r); if (!r.skip) { totalRun++; if (r.pass) totalPass++; else anyFailed = true; } });
    console.log(`\n  ${gs.filter(r => r.pass).length}/${gs.filter(r => !r.skip).length} passed`);
  }

  sep('Summary');
  if (!anyFailed) {
    console.log(`  ${G}${B}ALL ${totalPass} TESTS PASSED${X}\n`);
  } else {
    const failed = totalRun - totalPass;
    console.log(`  ${R}${B}${failed} FAILED, ${totalPass} passed${X}\n`);
  }

  process.exit(anyFailed ? 1 : 0);
}

main().catch(e => {
  console.error(`\n${R}Test runner crashed:${X}`, e);
  process.exit(1);
});
