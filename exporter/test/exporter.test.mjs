import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSnapshot, inventoryState } from '../lib/build.mjs';
import { assertPublicSafe, scrub } from '../lib/sanitize.mjs';
import { validateSnapshot } from '../lib/validate.mjs';
import { etDay, etWallToUtc, inProtectedWindow, etMinutes } from '../lib/time.mjs';
import { parseCsv } from '../lib/sources.mjs';
import { acquire } from '../lib/lock.mjs';

// ---- fixture factory: fake data only, never production values ---------------------------------
function fixture({ gmailBlocked = true, ready = 3, sendRows = [], confirmedDbSends = 0, withDb = true, reports = {}, taskXml = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-'));
  const w = (n, o) => fs.writeFileSync(path.join(dir, n), typeof o === 'string' ? o : JSON.stringify(o));
  if (withDb) {
    const db = new DatabaseSync(path.join(dir, 'prospect_foundry.sqlite'));
    db.exec(`CREATE TABLE businesses(id INTEGER PRIMARY KEY, name TEXT, created_at TEXT);
      CREATE TABLE business_classification(business_id INTEGER PRIMARY KEY, primary_campaign TEXT, contact_route TEXT, qualification_state TEXT, duplicate_status TEXT, suppression_status TEXT);
      CREATE TABLE contacts(id INTEGER PRIMARY KEY, business_id INT, channel TEXT, verification TEXT);
      CREATE TABLE route_queue(id INTEGER PRIMARY KEY, business_id INT, service TEXT, contact_route TEXT, status TEXT, reason TEXT);
      CREATE TABLE source_jobs(id INTEGER PRIMARY KEY, source TEXT, status TEXT, attempts INT);
      CREATE TABLE audit_events(id INTEGER PRIMARY KEY, event TEXT);
      CREATE TABLE suppression(id INTEGER PRIMARY KEY);`);
    if (confirmedDbSends) {
      db.exec('CREATE TABLE outreach_events(message_id TEXT,at TEXT,campaign TEXT,event TEXT)');
      for (let i=0;i<confirmedDbSends;i++) db.prepare('INSERT INTO outreach_events VALUES (?,?,?,?)').run('gmail-'+i,'2026-11-04T22:04:00Z','WEBSITE_WORLD','SENT');
    }
    for (let i = 1; i <= 6; i++) {
      const st = i <= ready ? 'READY' : i === 6 ? 'UNRESOLVED' : 'QUALIFIED';
      db.prepare('INSERT INTO businesses VALUES (?,?,?)').run(i, `Biz ${i}`, '2026-11-03 10:00:00');
      db.prepare('INSERT INTO business_classification VALUES (?,?,?,?,?,?)').run(i, i % 2 ? 'WEBSITE_WORLD' : 'LOCAL_DETAILING', i % 2 ? 'EMAIL' : 'FORM', st, 'UNIQUE_CANDIDATE', 'CLEAR_LOCAL_INDEX');
      if (st === 'READY') db.prepare('INSERT INTO route_queue VALUES (?,?,?,?,?,?)').run(i, i, i % 2 ? 'WEBSITE_WORLD' : 'LOCAL_DETAILING', i % 2 ? 'EMAIL' : 'FORM', 'READY', 'ok');
    }
    db.close();
  }
  w('foundry_safety_audit.json', { at: '2026-11-04T16:00:00Z', status: gmailBlocked ? 'BLOCKED' : 'PASS', failures: gmailBlocked ? ['GMAIL_CONFIGURATION_MISSING'] : [] });
  w('foundry_daily_audit.json', { at: '2026-11-04T16:00:00Z', status: 'PASS', failures: [], counts: { database_ready: ready } });
  w('foundry_day_review.json', { reply_coverage: gmailBlocked ? 'UNKNOWN' : 'COMPLETE', as_of: '2026-11-04T16:00:00Z' });
  w('foundry_final_handoff_report.json', { at: '2026-11-04T16:00:00Z', exported: ready, excluded_invalid: 0 });
  w('FoundryCampaigns.csv', 'campaign_id,service,territory,target_count,target_type,state\nWEBSITE_WORLD,Website,WORLDWIDE,300,X,REFILLING\n');
  w('BattleCreek_Prospect_Foundry_Dispatch.installed.xml', taskXml ?? '<Task><Triggers><CalendarTrigger><StartBoundary>2026-11-04T09:30:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T13:00:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T16:00:00</StartBoundary></CalendarTrigger></Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Dispatch</Arguments></Exec></Actions></Task>');
  if (sendRows.length) w('send_ledger_2026-11-04.csv', 'sent_at,campaign,business,email,origin_account,gmail_message_id,thread_id,status\n' + sendRows.join('\n') + '\n');
  for (const [n, o] of Object.entries(reports)) w(n, o);
  return dir;
}
const NOON_ET = new Date('2026-11-04T17:00:00Z'); // 12:00 EST (after DST end)
const build = (dir, now = NOON_ET, extra = {}) => buildSnapshot({ dir, now, prev: null, scheduler: { available: false, tasks: [] }, exporterRun: {}, ...extra });

test('snapshot validates, counts match fixture, READY is not treated as send-ready', () => {
  const s = build(fixture());
  assert.deepEqual(validateSnapshot(s), []);
  assert.equal(s.leads.total, 6);
  assert.equal(s.leads.byQualification.READY, 3);
  assert.notEqual(s.leads.funnel.find((f) => f.id === 'VERIFIED_READY').count, s.leads.byQualification.READY);
  assert.notEqual(s.health.status, 'HEALTHY');
});
test('dashboard READY counts use current route status, not stale classification', () => {
  const dir = fixture();
  const db = new DatabaseSync(path.join(dir, 'prospect_foundry.sqlite'));
  db.prepare("UPDATE route_queue SET status='BLOCKED' WHERE business_id=1").run();
  db.close();
  const s = build(dir);
  assert.equal(s.leads.byQualification.READY, 2);
  assert.deepEqual(s.leads.readyByRoute, { EMAIL: 1, FORM: 1 });
  assert.equal(s.leads.byCampaign.find((c) => c.id === 'WEBSITE_WORLD').readyEmail, 1);
  assert.deepEqual(validateSnapshot(s), []);
});
test('missing Gmail authorization => BLOCKED with CRITICAL alert', () => {
  const s = build(fixture({ gmailBlocked: true }));
  assert.equal(s.health.status, 'BLOCKED');
  assert.ok(s.alerts.some((a) => a.id === 'GMAIL_AUTH_MISSING' && a.severity === 'CRITICAL'));
});
test('passing audits but unreconciled Gmail history => DEGRADED, never HEALTHY', () => {
  const s = build(fixture({ gmailBlocked: false }));
  // sqlite lacks safety_* tables in fixture so history sync is incomplete => reconciliation WARN => DEGRADED, never HEALTHY
  assert.equal(s.health.status, 'DEGRADED');
});
test('SQLite unreadable => BLOCKED, null metrics (no fake zeroes), still valid', () => {
  const s = build(fixture({ withDb: false }));
  assert.equal(s.health.status, 'BLOCKED');
  assert.equal(s.leads.total, null);
  assert.ok(s.alerts.some((a) => a.id === 'SQLITE_READ_FAILURE'));
  assert.deepEqual(validateSnapshot(s), []);
});
test('confirmed sends: only GMAIL_ACCEPTED, deduped by message id, counted in Eastern days', () => {
  const rows = [
    '"2026-11-04T15:00:00Z","WEBSITE_WORLD","A","a@x.com","acct1@x.com","m1","t1","GMAIL_ACCEPTED"',
    '"2026-11-04T15:00:00Z","WEBSITE_WORLD","A","a@x.com","acct1@x.com","m1","t1","GMAIL_ACCEPTED"',
    '"2026-11-04T15:05:00Z","WEBSITE_WORLD","B","b@x.com","acct2@x.com","m2","t2","DRAFT_ONLY"',
    '"2026-11-05T03:30:00Z","WEBSITE_WORLD","C","c@x.com","acct1@x.com","m3","t3","GMAIL_ACCEPTED"', // 10:30 PM ET Nov 4
  ];
  const s = build(fixture({ sendRows: rows }));
  assert.equal(s.outreach.sentToday, 2);
  assert.equal(s.outreach.remainingToday, 48);
  assert.equal(s.outreach.inboxDeliveryConfirmed, false);
  assert.ok(s.outreach.byAccount.every((a) => /^Account [A-Z]$/.test(a.account)));
});
test('completed scheduled task alone is never a send; past window without evidence is UNKNOWN', () => {
  const s = build(fixture(), new Date('2026-11-04T22:00:00Z')); // 5 PM ET
  assert.deepEqual(s.outreach.windows.map((w) => w.state), ['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
  assert.equal(s.outreach.sentToday, 0);
});
test('run report => window BLOCKED when blockers and zero sent', () => {
  const s = build(fixture({ reports: { 'outreach_run_report_2026-11-04_0930.json': { at: '2026-11-04T09:33:00-05:00', execution: { emails_sent: 0 }, blockers: ['quota'] } } }));
  assert.equal(s.outreach.windows[0].state, 'BLOCKED');
  assert.equal(s.outreach.windows[1].state, 'SCHEDULED');
});
test('confirmed later Gmail dispatch clears an old window blocker on the site', () => {
  const taskXml='<Task><Triggers>'+['09:00','13:00','17:00'].map(t=>`<CalendarTrigger><StartBoundary>2026-11-04T${t}:00</StartBoundary></CalendarTrigger>`).join('')+'</Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Dispatch</Arguments></Exec></Actions></Task>';
  const dir=fixture({gmailBlocked:false,confirmedDbSends:2,taskXml,reports:{
    'outreach_run_report_2026-11-04_0900.json':{at:'2026-11-04T14:05:00Z',execution:{emails_sent:0},blockers:['hold']},
    'foundry_safe_dispatch_report.json':{at:'2026-11-04T22:05:00Z',status:'COMPLETE',confirmed:2}
  }});
  const now=new Date('2026-11-04T22:20:00Z');
  const s=build(dir,now),{e}=eng(dir,now,{lockOverride:{state:'ABSENT'}});
  assert.deepEqual(s.outreach.windows.map(w=>w.state),['BLOCKED','UNKNOWN','COMPLETED']);
  assert.equal(s.outreach.lastDispatch?.state,'COMPLETED');
  assert.equal(s.alerts.find(a=>a.id==='DISPATCH_BLOCKED_MORNING')?.severity,'WARNING');
  assert.notEqual(e.state,'BLOCKED');
});
test('old missed window is history while a later dispatch is safely scheduled', () => {
  const taskXml='<Task><Triggers>'+['09:00','13:00','17:00'].map(t=>`<CalendarTrigger><StartBoundary>2026-11-04T${t}:00</StartBoundary></CalendarTrigger>`).join('')+'</Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Dispatch</Arguments></Exec></Actions></Task>';
  const dir=fixture({gmailBlocked:false,taskXml,reports:{
    'outreach_run_report_2026-11-04_0900.json':{at:'2026-11-04T14:05:00Z',execution:{emails_sent:0},blockers:['hold']}
  }});
  const now=new Date('2026-11-04T21:30:00Z');
  const s=build(dir,now),{e}=eng(dir,now,{lockOverride:{state:'ABSENT'}});
  assert.deepEqual(s.outreach.windows.map(w=>w.state),['BLOCKED','UNKNOWN','SCHEDULED']);
  assert.equal(s.alerts.find(a=>a.id==='DISPATCH_BLOCKED_MORNING')?.severity,'WARNING');
  assert.notEqual(e.state,'BLOCKED');
  assert.equal(e.heartbeats.dispatch.state,'GATES_OK');
});
test('send report without matching CRM receipts cannot clear a blocked window', () => {
  const taskXml='<Task><Triggers>'+['09:00','13:00','17:00'].map(t=>`<CalendarTrigger><StartBoundary>2026-11-04T${t}:00</StartBoundary></CalendarTrigger>`).join('')+'</Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Dispatch</Arguments></Exec></Actions></Task>';
  const dir=fixture({gmailBlocked:false,taskXml,reports:{'foundry_safe_dispatch_report.json':{at:'2026-11-04T22:05:00Z',status:'COMPLETE',confirmed:2}}});
  const s=build(dir,new Date('2026-11-04T22:20:00Z'));
  assert.notEqual(s.outreach.windows[2].state,'COMPLETED');
});
test('partially accepted Gmail dispatch shows confirmed count and failed window', () => {
  const taskXml='<Task><Triggers>'+['09:00','13:00','17:00'].map(t=>`<CalendarTrigger><StartBoundary>2026-11-04T${t}:00</StartBoundary></CalendarTrigger>`).join('')+'</Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Dispatch</Arguments></Exec></Actions></Task>';
  const dir=fixture({gmailBlocked:false,confirmedDbSends:49,taskXml,reports:{'foundry_safe_dispatch_report.json':{at:'2026-11-04T22:00:03Z',status:'BLOCKED',confirmed:49,reason:'GMAIL_API_403_rateLimitExceeded'}}});
  const s=build(dir,new Date('2026-11-04T22:20:00Z'));
  assert.equal(s.outreach.windows[2].state,'FAILED');
  assert.equal(s.outreach.windows[2].sent,49);
  assert.equal(s.outreach.windows[2].evidence,'GMAIL_API_AND_CRM_PARTIAL');
  assert.equal(s.outreach.lastDispatch?.state,'FAILED');
  assert.equal(s.outreach.lastDispatch?.sent,49);
  assert.deepEqual(validateSnapshot(s),[]);
});
test('handoff reconciliation subtracts confirmed sends after the export', () => {
  const dir=fixture({gmailBlocked:false,ready:1,confirmedDbSends:2,reports:{'foundry_final_handoff_report.json':{at:'2026-11-04T21:00:00Z',exported:3,excluded_invalid:0}}});
  const s=build(dir,new Date('2026-11-04T22:20:00Z'));
  assert.equal(s.health.checks.find(c=>c.id==='handoff_consistency').state,'OK');
});
test('SQLite UTC timestamps count post-prep sends on an Eastern laptop', () => {
  const dir=fixture({gmailBlocked:false,ready:1,confirmedDbSends:2,reports:{'foundry_final_handoff_report.json':{at:'2026-11-04T21:00:00Z',exported:3,excluded_invalid:0}}});
  const db=new DatabaseSync(path.join(dir,'prospect_foundry.sqlite'));
  db.prepare("UPDATE outreach_events SET at='2026-11-04 22:04:00'").run();
  db.close();
  const s=build(dir,new Date('2026-11-04T22:20:00Z'));
  assert.equal(s.outreach.sentToday,2);
  assert.equal(s.health.checks.find(c=>c.id==='handoff_consistency').state,'OK');
  assert.equal(s.dataQuality.crossChecks.find(c=>c.id==='crm_vs_handoff').ok,true);
  assert.deepEqual(validateSnapshot(s),[]);
});
test('alerts dedupe and keep firstDetected across runs', () => {
  const dir = fixture();
  const a = build(dir);
  const b = build(dir, new Date(NOON_ET.getTime() + 600e3), { prev: a });
  const g = (s) => s.alerts.find((x) => x.id === 'GMAIL_AUTH_MISSING');
  assert.equal(g(b).firstDetected, g(a).firstDetected);
  assert.equal(new Set(b.alerts.map((x) => x.id)).size, b.alerts.length);
});
test('history starts when collection starts and is not back-filled', () => {
  const s = build(fixture());
  assert.equal(s.history.days.length, 1);
  assert.equal(s.history.startsOn, '2026-11-04');
});
test('inventory bands follow policy', () => {
  assert.deepEqual([0, 149, 150, 299, 300, 449, 450].map(inventoryState), ['CRITICAL', 'CRITICAL', 'LOW', 'LOW', 'HEALTHY', 'HEALTHY', 'SURPLUS']);
});
test('sanitizer masks emails/paths and the gate rejects leaks', () => {
  assert.equal(scrub('fail for bob@example.com at C:\\Users\\x\\f.txt'), 'fail for [email] at [path]');
  assert.throws(() => assertPublicSafe({ a: { b: 'contact me@site.com' } }), /SANITIZATION_FAILED/);
  assert.throws(() => assertPublicSafe({ k: 'Bearer abcdefghijklmnop' }), /SANITIZATION_FAILED/);
  assert.throws(() => assertPublicSafe({ k: 'C:\\Users\\hahak\\x' }), /SANITIZATION_FAILED/);
  assert.doesNotThrow(() => assertPublicSafe({ ok: 'plain text', n: 5 }));
});
test('real snapshot output carries no addresses or business names', () => {
  const s = build(fixture({ sendRows: ['"2026-11-04T15:00:00Z","WEBSITE_WORLD","Secret Biz","who@secret.com","acct@x.com","m1","t","GMAIL_ACCEPTED"'] }));
  const txt = JSON.stringify(s);
  assert.ok(!txt.includes('who@secret.com') && !txt.includes('Secret Biz') && !txt.includes('acct@x.com') && !txt.includes('Biz 1'));
});
test('timezone: DST transitions resolve correctly', () => {
  assert.equal(etWallToUtc('2026-03-08', 570).toISOString(), '2026-03-08T13:30:00.000Z'); // EDT after spring-forward
  assert.equal(etWallToUtc('2026-11-01', 570).toISOString(), '2026-11-01T14:30:00.000Z'); // EST after fall-back
  assert.equal(etWallToUtc('2026-03-08', 150), null); // 2:30 AM does not exist
  assert.equal(etDay(new Date('2026-11-05T03:30:00Z')), '2026-11-04');
  assert.equal(etMinutes(new Date('2026-07-01T13:30:00Z')), 570);
});
test('protected window mirrors FoundryRun.ps1 ([slot-5, slot+15))', () => {
  const at = (h, m) => etWallToUtc('2026-11-04', h * 60 + m);
  assert.ok(inProtectedWindow(at(8, 55)) && inProtectedWindow(at(9, 14)) && !inProtectedWindow(at(9, 15)) && !inProtectedWindow(at(8, 54)));
  assert.ok(inProtectedWindow(at(12, 55)) && !inProtectedWindow(at(11, 0)));
});
test('csv parser handles quotes and commas', () => {
  assert.deepEqual(parseCsv('a,b\n"x,1","he said ""hi"""\n'), [{ a: 'x,1', b: 'he said "hi"' }]);
});
test('exporter lock refuses a live holder and recovers a dead one', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lk-')), 'x.lock');
  const rel = acquire(f); assert.ok(rel);
  assert.equal(acquire(f), null); // live PID (this process)
  rel();
  fs.writeFileSync(f, JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
  const rel2 = acquire(f); assert.ok(rel2); rel2();
});
test('exporter never writes to the production directory', () => {
  const dir = fixture();
  const before = fs.readdirSync(dir).map((n) => [n, fs.statSync(path.join(dir, n)).mtimeMs]);
  build(dir);
  const after = fs.readdirSync(dir).map((n) => [n, fs.statSync(path.join(dir, n)).mtimeMs]);
  assert.deepEqual(after, before);
});
test('stale snapshot fixture fails schema when required sections are missing', () => {
  assert.ok(validateSnapshot({ schemaVersion: 1 }).length > 3);
});

// ---- ENGINE CORE fixtures ---------------------------------------------------------------------
import { buildEngine } from '../lib/engine.mjs';
import { validateEngine } from '../lib/validate.mjs';
const eng = (dir, now, extra = {}) => {
  const collect = {};
  const snap = build(dir, now, { collect, ...extra });
  const e = buildEngine({ now, snap, c: collect, dir, prevEngine: null, exporterRun: {} });
  return { snap, e };
};
const at = (h, m) => etWallToUtc('2026-11-04', h * 60 + m);

test('engine: Gmail unauthorized => BLOCKED, GMAIL_AUTH ranked first, valid', () => {
  const { e } = eng(fixture({ gmailBlocked: true }), NOON_ET);
  assert.deepEqual(validateEngine(e), []);
  assert.equal(e.state, 'BLOCKED');
  assert.equal(e.diagnostics[0].id, 'GMAIL_AUTH');
  assert.ok(e.diagnostics.every((d, i, a) => i === 0 || a[i - 1].rank >= d.rank));
});
test('engine: healthy gates + no lock + midday => IDLE, never STALE/BLOCKED, never fake PROCESSING', () => {
  const { e } = eng(fixture({ gmailBlocked: false }), NOON_ET, { lockOverride: { state: 'ABSENT' } });
  assert.notEqual(e.state, 'PROCESSING');
  assert.notEqual(e.state, 'STALE');
  assert.equal(e.process, null);
});
test('engine: lock held inside prep window => PROCESSING with evidence', () => {
  const { e } = eng(fixture({ gmailBlocked: false }), at(8, 10), { lockOverride: { state: 'HELD' } });
  if (e.state === 'PROCESSING') { assert.ok(e.process); assert.ok(e.process.evidence); assert.ok(e.activePathways.length > 0); }
  else assert.ok(['SLOW', 'BLOCKED', 'UNKNOWN'].includes(e.state)); // never silently healthy
  assert.deepEqual(validateEngine(e), []);
});
test('engine: lock held outside any run window is never PROCESSING', () => {
  const { e } = eng(fixture({ gmailBlocked: false }), at(11, 0), { lockOverride: { state: 'HELD' } });
  assert.notEqual(e.state, 'PROCESSING');
});
test('engine: lock held long past dispatch deadline => SLOW or worse', () => {
  const { e } = eng(fixture({ gmailBlocked: false }), at(13, 14), { lockOverride: { state: 'HELD' } });
  assert.notEqual(e.state, 'IDLE');
});
test('engine: completed slow step stops slowing the rotor after telemetry TTL', () => {
  const times = ['13:00:00','13:00:10','13:00:20','13:00:30','13:00:40','13:00:50','13:02:30'];
  const log = times.map(t => `2026-11-04T${t}Z Prepare ImportDiscovery.js EXIT=0`).join('\n');
  const dir = fixture({ gmailBlocked: false, reports: { 'foundry_safety.log': log } });
  assert.ok(eng(dir, new Date('2026-11-04T13:04:00Z')).e.diagnostics.some(x => x.id === 'SLOW_VS_BASELINE'));
  assert.ok(!eng(dir, new Date('2026-11-04T13:30:00Z')).e.diagnostics.some(x => x.id === 'SLOW_VS_BASELINE'));
});
test('engine: missing database => UNKNOWN/BLOCKED with SQLITE_UNREADABLE, not healthy', () => {
  const { e } = eng(fixture({ withDb: false }), NOON_ET);
  assert.ok(['UNKNOWN', 'BLOCKED'].includes(e.state));
  assert.ok(e.diagnostics.some((d) => d.id === 'SQLITE_UNREADABLE'));
});
test('engine: telemetry carries no email addresses or paths', () => {
  const { e } = eng(fixture({ gmailBlocked: true }), NOON_ET);
  assert.doesNotThrow(() => assertPublicSafe(JSON.stringify(e)));
});
test('daily cap skip preserves the completed morning window and is not a dispatch failure', () => {
  const taskXml='<Task><Triggers><CalendarTrigger><StartBoundary>2026-11-04T09:00:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T13:00:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T17:00:00</StartBoundary></CalendarTrigger></Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Dispatch</Arguments></Exec></Actions></Task>';
  const reports={
    'foundry_safe_dispatch_202611040900.json': {slot:'2026-11-04T09:00',at:'2026-11-04T14:05:00Z',status:'COMPLETE',confirmed:50},
    'foundry_safe_dispatch_report.json': {at:'2026-11-04T18:01:00Z',status:'SKIPPED_DAILY_CAP',confirmed:0},
  };
  const s=build(fixture({gmailBlocked:false,confirmedDbSends:50,reports,taskXml}),new Date('2026-11-04T18:05:00Z'));
  assert.equal(s.outreach.windows[0].state,'COMPLETED');
  assert.equal(s.outreach.windows[1].state,'SKIPPED');
  assert.equal(s.outreach.windows[1].evidence,'DAILY_CAP_REACHED');
  assert.deepEqual(validateSnapshot(s),[]);
});
test('verified 50 receipts retain morning success when the latest send report is a cap skip', () => {
  const taskXml='<Task><Triggers><CalendarTrigger><StartBoundary>2026-11-04T09:00:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T13:00:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T17:00:00</StartBoundary></CalendarTrigger></Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Dispatch</Arguments></Exec></Actions></Task>';
  const reports={
    'foundry_post_dispatch_50_report.json': {at:'2026-11-04T16:00:00Z',day:'2026-11-04',slot:'2026-11-04T09:00',status:'PASS',confirmed:50,gmail_receipts:50,crm_records:50,suppressed:50,excluded_from_ready:50},
    'foundry_safe_dispatch_report.json': {at:'2026-11-04T18:01:00Z',status:'SKIPPED_DAILY_CAP',confirmed:0},
  };
  const s=build(fixture({gmailBlocked:false,confirmedDbSends:50,reports,taskXml}),new Date('2026-11-04T18:05:00Z'));
  assert.equal(s.outreach.windows[0].state,'COMPLETED');
  assert.equal(s.outreach.windows[1].state,'SKIPPED');
});


test('explicit OAuth refresh failure blocks dispatch even with passing safety audit', () => {
  const s = build(fixture({ gmailBlocked: false, reports: {
    'foundry_gmail_reconcile_report.json': { at: '2026-11-04T16:00:00Z', status: 'BLOCKED', reason: 'GMAIL_AUTH_FAILED_400' },
    'foundry_daily_audit.json': { at: '2026-11-04T16:00:00Z', status: 'FAIL', failures: ['SENT_HISTORY_NOT_RECONCILED_WITH_GMAIL'], counts: { database_ready: 3, send_eligible_email: 0 } }
  }}));
  assert.equal(s.health.status, 'BLOCKED');
  assert.equal(s.health.checks.find(c => c.id === 'gmail_authorization').state, 'FAIL');
  assert.equal(s.health.checks.find(c => c.id === 'ledger_reconciliation').state, 'FAIL');
  assert.ok(s.alerts.some(a => a.id === 'NO_SEND_ELIGIBLE'));
  assert.ok(s.alerts.some(a => a.id === 'GMAIL_AUTH_MISSING'));
});
test('Saturday recovery reports expose only aggregate counts, never inbound data', () => {
  const s = build(fixture({ reports: {
    'foundry_saturday_recovery_2026-11-04.json': { run_date: '2026-11-04', actual: { cold_emails_accepted: 0, inbound_quote_replies_persisted: 2, previous_contact_candidates_excluded: 10 }, repairs: [{ file: 'secret.txt', change: 'private' }], fixture_regression: { existing_regression_tests_passed: 34, existing_regression_tests_failed: 0 }, inbound: [{ email: 'private@example.com', body: 'private test text' }] }
  }}));
  assert.ok(s.alerts.some(a => a.id === 'SATURDAY_RECOVERY_RESULT' && a.detail.includes('0 cold emails accepted')));
  assert.ok(s.alerts.some(a => a.id === 'SATURDAY_RECOVERY_REPAIRS'));
  assert.ok(!JSON.stringify(s).includes('private@example.com'));
  assert.ok(!JSON.stringify(s).includes('private test text'));
  assert.ok(!JSON.stringify(s).includes('secret.txt'));
  assert.deepEqual(validateSnapshot(s), []);
});


test('fresh local candidate preview is distinct from send authorization; stale preview is omitted', () => {
  const p={at:'2026-11-04T16:59:00Z',status:'PROVISIONAL_CANDIDATE_ONLY',send_authorized:false,send_eligible:0,local_clear:90,services:[{campaign:'WEBSITE_WORLD',local_clear:89},{campaign:'DIGITAL_INQUIRY',local_clear:0},{campaign:'DIGITAL_ESTIMATES',local_clear:1},{campaign:'LOCAL_PROPERTY',local_clear:0},{campaign:'LOCAL_DETAILING',local_clear:0}],private:'private@example.com'};
  const s=build(fixture({reports:{'foundry_candidate_preview_report.json':p}}));
  const a=s.alerts.find(a=>a.id==='PROVISIONAL_CONTACT_INVENTORY');
  assert.ok(a);assert.ok(a.title.includes('90 locally cleared'));assert.ok(a.detail.includes('Not send-authorized'));
  assert.ok(!JSON.stringify(s).includes('private@example.com'));assert.deepEqual(validateSnapshot(s),[]);
  const stale=build(fixture({reports:{'foundry_candidate_preview_report.json':{...p,at:'2026-11-03T16:59:00Z'}}}));
  assert.ok(!stale.alerts.some(a=>a.id==='PROVISIONAL_CONTACT_INVENTORY'));
});


test('verified new Gmail credentials clear old auth error but history remains blocked', () => {
  const reports={'foundry_gmail_reconcile_report.json':{at:'2026-11-04T16:00:00Z',status:'BLOCKED',reason:'GMAIL_AUTH_FAILED_400'},'foundry_daily_audit.json':{at:'2026-11-04T16:01:00Z',status:'FAIL',failures:['SENT_HISTORY_NOT_RECONCILED_WITH_GMAIL'],counts:{database_ready:3,send_eligible_email:0}},'foundry_gmail_authorization_status.json':{at:'2026-11-04T16:59:00Z',status:'VERIFIED_AND_CONFIGURED',accounts_expected:2,accounts_verified:2,service_sender_exclusive:true,read_and_send_scopes_verified:true}};
  const dir=fixture({gmailBlocked:false,reports});
  const s=build(dir);
  assert.equal(s.health.status,'BLOCKED');assert.equal(s.health.checks.find(c=>c.id==='gmail_authorization').state,'OK');assert.equal(s.health.checks.find(c=>c.id==='ledger_reconciliation').state,'FAIL');
  assert.ok(s.alerts.some(a=>a.id==='GMAIL_AUTH_VERIFIED'));assert.ok(!s.alerts.some(a=>a.id==='GMAIL_AUTH_MISSING'));
  const {e}=eng(dir,NOON_ET);assert.equal(e.state,'BLOCKED');assert.ok(e.diagnostics.some(d=>d.id==='GMAIL_HISTORY_BLOCKED'));
  const expired=build(fixture({gmailBlocked:false,reports:{...reports,'foundry_gmail_authorization_status.json':{...reports['foundry_gmail_authorization_status.json'],at:'2026-11-03T16:59:00Z'}}}));
  assert.equal(expired.health.checks.find(c=>c.id==='gmail_authorization').state,'FAIL');
});

test('unified schedule displays full cycles, records failed preflight and avoids false send completion', () => {
 const taskXml='<Task><Triggers><CalendarTrigger><StartBoundary>2026-11-04T09:00:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T13:00:00</StartBoundary></CalendarTrigger><CalendarTrigger><StartBoundary>2026-11-04T17:00:00</StartBoundary></CalendarTrigger></Triggers><Actions><Exec><Arguments>-File x.ps1 -Mode Cycle</Arguments></Exec></Actions></Task>';
 const dir=fixture({gmailBlocked:false,taskXml,reports:{'foundry_cycle_202611040900.json':{slot:'2026-11-04T09:00',status:'BLOCKED',started_at:'2026-11-04T14:00:00Z',completed_at:'2026-11-04T14:03:00Z',confirmed:0}}});
 const s=build(dir);
 assert.deepEqual(validateSnapshot(s),[]);
 assert.match(s.outreach.windows[0].label,/Full cycle/);
 assert.equal(s.outreach.windows[0].state,'BLOCKED');
 assert.equal(s.outreach.windows[0].sent,0);
 assert.equal(s.outreach.windows[1].state,'SCHEDULED');
 assert.ok(s.health.checks.some(c=>c.id==='dispatch_controls'&&c.state==='OK'));
});
test('unified cycle protected range lasts until fifty minutes after start',()=>{
 const at=(h,m)=>new Date(Date.UTC(2026,10,4,h+5,m));
 assert.equal(inProtectedWindow(at(9,49),undefined,50),true);
 assert.equal(inProtectedWindow(at(9,50),undefined,50),false);
});

test('authorized recovery is reported independently from the three scheduled cycles',()=>{
 const slot='2026-11-04T14:02',run='recovery-test',snapshot='frozen-test';
 const dir=fixture({gmailBlocked:false,confirmedDbSends:3,reports:{
  'foundry_recovery_20261104.json':{slot,run_id:run,status:'FINISHED',max_daily:50},
  'foundry_cycle_202611041402.json':{slot,mode:'Recovery',run_id:run,snapshot_id:snapshot,status:'COMPLETE_SENT',started_at:'2026-11-04T19:02:00Z',confirmed:3},
  'foundry_safe_dispatch_202611041402.json':{slot,snapshot_id:snapshot,at:'2026-11-04T22:05:00Z',confirmed:3,status:'COMPLETE'},
  'foundry_safe_dispatch_report.json':{at:'2026-11-04T22:45:00Z',status:'SKIPPED_SLOT_CAP',confirmed:0}
 }});
 const s=build(dir,new Date('2026-11-04T23:00:00Z'));
 assert.deepEqual(validateSnapshot(s),[]);assert.equal(s.outreach.windows.length,3);
 assert.ok(s.alerts.some(a=>a.id==='ONE_TIME_RECOVERY_RESULT'&&a.detail.includes('3 accepted Gmail receipts')));assert.equal(s.outreach.lastDispatch.sent,3);
 assertPublicSafe(s);
});
test('recovery does not claim receipt evidence without matching CRM count',()=>{
 const slot='2026-11-04T14:02',run='recovery-test',snapshot='frozen-test';
 const dir=fixture({gmailBlocked:false,reports:{
  'foundry_recovery_20261104.json':{slot,run_id:run,status:'FINISHED',max_daily:50},
  'foundry_cycle_202611041402.json':{slot,mode:'Recovery',run_id:run,snapshot_id:snapshot,status:'COMPLETE_SENT',started_at:'2026-11-04T19:02:00Z',confirmed:3},
  'foundry_safe_dispatch_202611041402.json':{slot,snapshot_id:snapshot,at:'2026-11-04T19:05:00Z',confirmed:3,status:'COMPLETE'}
 }});
 const s=build(dir,new Date('2026-11-04T20:00:00Z'));
 assert.equal(s.alerts.some(a=>a.id==='ONE_TIME_RECOVERY_RESULT'),false);
});

test('intentional prior-contact exclusions are not a handoff mismatch',()=>{
 const dir=fixture({gmailBlocked:false,ready:3,reports:{'foundry_final_handoff_report.json':{at:'2026-11-04T16:00:00Z',database_ready:2,exported:1,excluded_invalid:0,excluded_prior_contact:1}}});
 const s=build(dir);
 assert.equal(s.health.checks.find(c=>c.id==='handoff_consistency').state,'OK');
 assert.equal(s.dataQuality.crossChecks.find(c=>c.id==='crm_vs_handoff').ok,true);
});
test('actual partition mismatch in audited handoff is still flagged',()=>{
 const dir=fixture({gmailBlocked:false,ready:3,reports:{'foundry_final_handoff_report.json':{at:'2026-11-04T16:00:00Z',database_ready:2,exported:1,excluded_invalid:0,excluded_prior_contact:0}}});
 assert.equal(build(dir).health.checks.find(c=>c.id==='handoff_consistency').state,'WARN');
});