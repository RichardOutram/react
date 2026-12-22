import {JSDOM} from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.SVGElement = dom.window.SVGElement;
globalThis.MessageChannel =
  globalThis.MessageChannel || dom.window.MessageChannel;
if (!performance.measure) performance.measure = () => {};
if (!performance.clearMeasures) performance.clearMeasures = () => {};

const {SCENARIOS} = await import('./scenarios.js');

let mainPassed = 0;
let forkFailed = 0;

console.log(
  '\n=== Browser ESM Bundle Verification (origin/main vs sebmck/one-update-path) ===\n',
);

for (const s of SCENARIOS) {
  // Fresh module instance per scenario so Bug 4's fatal commit-phase crash
  // cannot poison subsequent roots in the same runtime.
  const mainLib = await import(`./vendor/react-main.esm.js?s=${s.id}`);
  const forkLib = await import(`./vendor/react-fork.esm.js?s=${s.id}`);

  const cMain = document.createElement('div');
  const cFork = document.createElement('div');
  document.body.appendChild(cMain);
  document.body.appendChild(cFork);

  const rMain = await s.run(mainLib, cMain);
  const rFork = await s.run(forkLib, cFork);

  document.body.removeChild(cMain);
  document.body.removeChild(cFork);

  if (rMain.passed) mainPassed++;
  if (!rFork.passed) forkFailed++;

  console.log(`[Bug ${s.number}] ${s.title}`);
  console.log(`  origin/main : ${rMain.passed ? 'PASS' : 'FAIL'} | ${rMain.actual}`);
  console.log(`  fork        : ${rFork.passed ? 'PASS' : 'FAIL'} | ${rFork.actual}`);
  console.log(`  expected    : ${rFork.expected}\n`);
}

console.log(
  `Summary: origin/main ${mainPassed}/${SCENARIOS.length} PASS | sebmck/one-update-path ${forkFailed}/${SCENARIOS.length} FAIL (reproduced)`,
);

if (mainPassed !== SCENARIOS.length || forkFailed !== SCENARIOS.length) {
  process.exit(1);
}
