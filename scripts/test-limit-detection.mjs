// Quick test of the rate-limit detection regex used in engine-max.mjs
// Reproduces the exact stdout we got from the limited run.
const samples = [
  { is_error: true, result: "You've hit your limit · resets 4:10pm (Europe/Rome)", expect: true },
  { is_error: true, result: "rate limited - try again later", expect: true },
  { is_error: true, result: "quota exceeded", expect: true },
  { is_error: true, result: "Anthropic API error: 429 too many requests", expect: true },
  { is_error: false, result: "view_id=COMP_balanced_v3 PASSED all gates", expect: false },
  { is_error: true, result: "Tool execution failed: invalid parameter", expect: false }, // generic error, not limit
];
let pass = 0, fail = 0;
for (const s of samples) {
  const detected = s.is_error === true && /hit your limit|rate.?limit|quota|too many requests|usage limit/i.test(String(s.result));
  const ok = detected === s.expect;
  console.log((ok ? 'PASS' : 'FAIL') + ' [is_error=' + s.is_error + '] expect=' + s.expect + ' got=' + detected + ' :: "' + s.result.slice(0, 60) + '"');
  if (ok) pass++; else fail++;
}
const reset = "You've hit your limit · resets 4:10pm (Europe/Rome)".match(/resets?\s+([0-9:apmAPM\s]+(?:\([^)]+\))?)/i);
console.log('\nReset extracted:', reset ? JSON.stringify(reset[1].trim()) : 'none');
console.log('\n' + pass + ' pass / ' + fail + ' fail');
process.exit(fail > 0 ? 1 : 0);
