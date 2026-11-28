#!/usr/bin/env node
// discover.js — Run all fixtures through the pipeline and print results.
// Used to build the initial golden.json.  No assertions, just output.

import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

import goldenTests from './golden.test.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const results = await goldenTests();

console.log('\n' + '='.repeat(70));
console.log('GOLDEN TEST DISCOVERY — Verdict Table');
console.log('='.repeat(70));

// Group results by DOT
const byDot = {};
for (const r of results) {
  const m = r.name.match(/DOT (\d+)/);
  if (!m) continue;
  const dot = m[1];
  byDot[dot] = byDot[dot] || {};
  const mode = r.name.includes('[sw]') ? 'sw' : 'no-sw';
  byDot[dot][mode] = r;
}

// Print side-by-side table
const dots = Object.keys(byDot).sort((a, b) => parseInt(a) - parseInt(b));
const golden = {};

for (const dot of dots) {
  const noSw = byDot[dot]['no-sw'];
  const sw   = byDot[dot]['sw'];

  console.log(`\nDOT ${dot}`);
  for (const [label, r] of [['no-sw', noSw], ['sw', sw]]) {
    if (!r) continue;
    if (r.error) {
      console.log(`  ${label}: ERROR — ${r.error}`);
      continue;
    }
    console.log(`  ${label}: ${r.verdict || '?'}${r.pdfOk === false ? ' [PDF FAILED]' : ''}`);
    if (r.reasons?.length) {
      for (const reason of r.reasons) console.log(`    reason: ${reason.slice(0, 120)}`);
    }
    if (r.warnings?.length) {
      for (const w of r.warnings) console.log(`    warn: ${w.slice(0, 120)}`);
    }
    if (r.notes?.length) {
      for (const n of r.notes) console.log(`    note: ${n.slice(0, 120)}`);
    }
  }

  // Build golden skeleton
  golden[dot] = { name: '' };
  if (noSw) golden[dot]['no-sw'] = { verdict: noSw.verdict || noSw.error || '?' };
  if (sw)   golden[dot]['sw']    = { verdict: sw.verdict || sw.error || '?' };
}

console.log('\n\n--- golden.json skeleton (review and confirm) ---');
console.log(JSON.stringify(golden, null, 2));
