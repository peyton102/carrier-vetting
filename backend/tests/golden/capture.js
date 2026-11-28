#!/usr/bin/env node
// capture.js — Fetches raw API responses for golden test fixtures.
// Run once: node backend/tests/golden/capture.js
// Requires FMCSA_WEBKEY in .env.  Read-only calls only.

import dotenv from 'dotenv';
dotenv.config({ path: new URL('../../../.env', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1') });
import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, 'fixtures');

const BASE        = 'https://mobile.fmcsa.dot.gov/qc/services';
const SAFER_BASE  = 'https://safer.fmcsa.dot.gov';
const SOCRATA     = 'https://data.transportation.gov/resource';
const SW_BASE     = 'https://www.saferwatch.com/webservices/CarrierService32.php';
const WEBKEY      = process.env.FMCSA_WEBKEY;
const SW_SERVICE  = process.env.SAFERWATCH_SERVICE_KEY;
const SW_CUSTOMER = process.env.SAFERWATCH_CUSTOMER_KEY;

const DOTS = [
  '2640993','2939905','2872911','338323','4573287','1204353',
  '1967437','4409898','3174273','3050833','1835635','1887601',
  '3447652','3139785','4023986','4494929',
  '3191457','2405573','2123265','288155','461082',
];

if (!WEBKEY) { console.error('FMCSA_WEBKEY not set'); process.exit(1); }

function fmcsaUrl(path) {
  return `${BASE}${path}?webKey=${encodeURIComponent(WEBKEY)}`;
}

async function safeFetch(url, label, timeout = 12000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!r.ok) {
      console.warn(`  [${r.status}] ${label}`);
      return { _status: r.status, _error: `HTTP ${r.status}` };
    }
    const ct = r.headers.get('content-type') || '';
    if (ct.includes('json')) return await r.json();
    return await r.text();
  } catch (e) {
    console.warn(`  [ERR] ${label}: ${e.message}`);
    return { _error: e.message };
  }
}

async function captureDot(dot) {
  console.log(`\nCapturing DOT ${dot}...`);
  const dir = join(FIXTURES, dot);
  mkdirSync(dir, { recursive: true });

  // All requests in parallel
  const [carrier, authority, dockets, safer, insurActive, insurHistory, authHist] =
    await Promise.all([
      safeFetch(fmcsaUrl(`/carriers/${dot}`), 'QCMobile carrier'),
      safeFetch(fmcsaUrl(`/carriers/${dot}/authority`), 'QCMobile authority'),
      safeFetch(fmcsaUrl(`/carriers/${dot}/docket-numbers`), 'QCMobile dockets'),
      safeFetch(
        `${SAFER_BASE}/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=${dot}`,
        'SAFER HTML', 15000
      ),
      safeFetch(
        `${SOCRATA}/c5y8-a4uz.json?$where=${encodeURIComponent(`usdot_number='${dot}' AND ins_type_code='1'`)}&$select=insurance_company_name,policy_no,effective_date,trans_date,ins_form_code&$order=effective_date DESC&$limit=100`,
        'Socrata insurance active'
      ),
      safeFetch(
        `${SOCRATA}/3uet-3z4i.json?$where=${encodeURIComponent(`usdot_number='${dot}' AND ins_type_code='1'`)}&$select=insurance_company_name,policy_no,effective_date,ins_form_code&$order=effective_date DESC&$limit=100`,
        'Socrata insurance history'
      ),
      safeFetch(
        `${SOCRATA}/yu5v-wbh6.json?$where=${encodeURIComponent(`usdot_number='${dot}'`)}&$order=status_change_date ASC&$limit=200`,
        'Socrata auth history'
      ),
    ]);

  // Chameleon: Company Census query — fetch the carrier's own row to get linkable fields
  let census = { _error: 'skipped' };
  try {
    census = await safeFetch(
      `${SOCRATA}/az4n-8mr2.json?$where=${encodeURIComponent(`dot_number=${dot}`)}&$limit=1`,
      'Socrata census'
    );
  } catch (e) { /* non-critical */ }

  // SaferWatch (one call per DOT — requires SW keys)
  let swResult = { _error: 'no SW keys' };
  if (SW_SERVICE && SW_CUSTOMER) {
    const swUrl = `${SW_BASE}?${new URLSearchParams({
      Action: 'CarrierLookup', ServiceKey: SW_SERVICE, CustomerKey: SW_CUSTOMER, number: dot,
    })}`;
    swResult = await safeFetch(swUrl, 'SaferWatch', 15000);
  }

  const save = (name, data) => {
    const path = join(dir, name);
    const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    writeFileSync(path, content, 'utf8');
    console.log(`  ✓ ${name} (${content.length} bytes)`);
  };

  save('carrier.json', carrier);
  save('authority.json', authority);
  save('dockets.json', dockets);
  save('safer.html', safer);
  save('insurance_active.json', insurActive);
  save('insurance_history.json', insurHistory);
  save('auth_history.json', authHist);
  save('census.json', census);
  save('saferwatch.xml', swResult);
}

const ONLY = process.argv[2] ? process.argv.slice(2) : null;
const toCapture = ONLY ? DOTS.filter(d => ONLY.includes(d)) : DOTS;

console.log(`Capturing ${toCapture.length} DOTs...`);
// Batch 3 at a time to avoid rate limits (FMCSA + SaferWatch)
for (let i = 0; i < toCapture.length; i += 3) {
  const batch = toCapture.slice(i, i + 3);
  await Promise.all(batch.map(captureDot));
  if (i + 3 < toCapture.length) {
    console.log('\n--- 3s delay between batches ---');
    await new Promise(r => setTimeout(r, 3000));
  }
}

console.log('\n✓ All fixtures captured');
