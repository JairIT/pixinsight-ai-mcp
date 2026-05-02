// Sanity test for bug-2 fix: Windows backslash escaping in PJSR string literals
const p = String.raw`F:\Pixinsight\M101\PixinightAI\masterLight_BIN-1_4656x3520_EXPOSURE-120.00s_FILTER-R_mono_autocrop.xisf`;

console.log('--- Original Windows path ---');
console.log(p);

const escaped = p.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
console.log('\n--- After fix-2 escaping (what we put into PJSR template) ---');
console.log(escaped);

const pjsrCode = `var src = ImageWindow.open('${escaped}')[0];`;
console.log('\n--- Generated PJSR code line ---');
console.log(pjsrCode);

console.log('\n--- What PJSR eval() will reconstruct ---');
const reconstructed = eval(`(\`${pjsrCode}\nsrc\`)`); // can't actually eval ImageWindow, just parse the literal
const literalOnly = eval("'" + escaped + "'");
console.log(literalOnly);

console.log('\n--- Round-trip OK? ---');
console.log(literalOnly === p ? 'YES — path survives the trip' : 'NO — corruption detected');

console.log('\n=== Reproducing the OLD broken behavior for comparison ===');
const escapedOld = p.replace(/'/g, "\\'");
console.log('Old escaping output:', escapedOld);
const literalOnlyOld = eval("'" + escapedOld + "'");
console.log('What PJSR would have seen:', literalOnlyOld);
console.log('This matches the broken log line:', literalOnlyOld.includes('PixinsightM101PixinightAImasterLight'));
