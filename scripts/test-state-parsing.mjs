// Test the notes-parsing logic embedded in tools.mjs save_variant handler.
// Validates: branch detection (A/B/C/D), tag detection (weak/target/edge/overdone),
// composition detection, and the "complete" flag (all 4 bracket positions filled).
function parseNotes(notes) {
  const branchMatch = notes.match(/Branch[\s_]?([ABCD])\b/i);
  const tagMatch = notes.match(/(?:^|[^A-Za-z])(weak|restrained|target|bold|edge|overdone)(?=$|[^A-Za-z])/i);
  const compMatch = notes.match(/(?:^|[^A-Za-z])(comp[_-]?|composition|balanced|bold[_-](?:ifn|color))/i);
  return {
    branch: branchMatch ? branchMatch[1].toUpperCase() : null,
    tag: tagMatch ? tagMatch[1].toLowerCase() : null,
    isComposition: !!compMatch,
  };
}
function isBranchComplete(tags) {
  return !!(
    (tags.weak || tags.restrained) &&
    (tags.target || tags.bold) &&
    tags.edge &&
    tags.overdone
  );
}

const cases = [
  // Real-world note styles seen in actual run trace (underscore-separated identifiers)
  { notes: "Branch A: L_detail_overdone - HDRMT 7L iter=2", expect: { branch: 'A', tag: 'overdone' } },
  { notes: "Branch A: L_detail_weak - HDRMT 5L inverted", expect: { branch: 'A', tag: 'weak' } },
  { notes: "Branch A: L_detail_target - HDRMT 6L inverted", expect: { branch: 'A', tag: 'target' } },
  { notes: "Branch A: L_detail_edge - double HDRMT", expect: { branch: 'A', tag: 'edge' } },
  { notes: "Branch D: stars_target - stretched midtone=0.2", expect: { branch: 'D', tag: 'target' } },
  // Whitespace-separated forms
  { notes: "Branch_B IFN target lift", expect: { branch: 'B', tag: 'target' } },
  { notes: "Branch C weak saturation", expect: { branch: 'C', tag: 'weak' } },
  { notes: "Branch A restrained baseline", expect: { branch: 'A', tag: 'restrained' } },
  { notes: "Branch B bold IFN lift", expect: { branch: 'B', tag: 'bold' } },
  // Composition variants
  { notes: "COMP_balanced final composition", expect: { branch: null, tag: null, isComposition: true } },
  { notes: "composition bold-IFN", expect: { isComposition: true } },
  // Negative cases — no metadata
  { notes: "random note no metadata", expect: { branch: null, tag: null, isComposition: false } },
  // False-positive guards: should NOT match "edge" inside "embedded" or "edged"
  { notes: "embedded gradient correction", expect: { tag: null } },
];

let pass = 0, fail = 0;
for (const c of cases) {
  const got = parseNotes(c.notes);
  let ok = true;
  for (const k of Object.keys(c.expect)) {
    if (got[k] !== c.expect[k]) ok = false;
  }
  console.log((ok ? 'PASS' : 'FAIL') + ' "' + c.notes.slice(0, 50) + '" -> ' + JSON.stringify(got));
  if (ok) pass++; else fail++;
}

console.log('\n--- Branch complete flag tests ---');
const completeTests = [
  { tags: { weak: 'v1', target: 'v2', edge: 'v3', overdone: 'v4' }, expect: true },
  { tags: { restrained: 'v1', bold: 'v2', edge: 'v3', overdone: 'v4' }, expect: true },
  { tags: { weak: 'v1', target: 'v2', edge: 'v3' }, expect: false }, // missing overdone
  { tags: { weak: 'v1', edge: 'v3', overdone: 'v4' }, expect: false }, // missing target/bold
];
for (const t of completeTests) {
  const got = isBranchComplete(t.tags);
  const ok = got === t.expect;
  console.log((ok ? 'PASS' : 'FAIL') + ' tags=' + JSON.stringify(t.tags) + ' -> ' + got);
  if (ok) pass++; else fail++;
}

console.log('\n' + pass + ' pass / ' + fail + ' fail');
process.exit(fail > 0 ? 1 : 0);
