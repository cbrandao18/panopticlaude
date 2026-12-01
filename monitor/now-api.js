// The overview: what is down, ready to ship, waiting or blocked, how live releases are
// going, and every automation's latest status. Read-only. Each source fails on its own and shows as an error.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { orcaRunner, commentAttention } = require('./map-api');
const { runOnHost } = require('./security-api');
const { readWorkers } = require('./workers-api');
const { readSlots, summarize: summarizeSlots } = require('./slots-api');
const { readIntake, summarize: summarizeIntake } = require('./intake-api');
const { readPlans } = require('./plans-api');

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const exec = promisify(execFile);
const HOSTS = [
  { id: 'mac', label: 'Mac', args: [] },
  { id: 'vm', label: 'VM', args: ['--environment', 'cloud'] }
];
const OVERDUE_MS = 30 * 60000;

// Vendor status pages. Most are Atlassian Statuspage summaries; `components` narrows a shared page
// (Twilio's covers SMS and voice worldwide) to the parts Branch uses.
const sp = (name, host, extra = {}) => ({ name, kind: 'statuspage', url: `https://${host}/api/v2/summary.json`, page: `https://${host}`, ...extra });
const STATUS_PAGES = [
  sp('Claude', 'status.claude.com'),
  sp('GitHub', 'www.githubstatus.com'),
  { name: 'Stripe', kind: 'stripe', url: 'https://status.stripe.com/current', page: 'https://status.stripe.com' },
  { name: 'Basis Theory', kind: 'betteruptime', url: 'https://status.basistheory.com/index.json', page: 'https://status.basistheory.com' },
  sp('SendGrid', 'status.sendgrid.com', { components: /^SendGrid (Mail Sending|API|Webhooks)$/ }),
  sp('Smarty', 'status.smarty.com'),
  sp('Lob', 'lob.statuspage.io'),
  sp('Front', 'frontstatus.com'),
  sp('Dialpad', 'status.dialpad.com'),
  sp('SignNow', 'status.signnow.com'),
  sp('DocRaptor', 'status.docraptor.com'),
  sp('Routable', 'status.routable.com'),
  sp('Upstash', 'status.upstash.com'),
  sp('Iterable', 'status.iterable.com')
];

// Datadog monitors on Branch's own calls to vendors with no usable status page. Alert or Warn counts as down.
const VENDOR_MONITORS = {
  ClarionDoor: [335332041],
  Rater: [267030276, 58566275],
  Stripe: [275361197, 142135795, 152259079],
  TransUnion: [284942402],
  Mueller: [119208339],
  ChargeDesk: [113740075, 119983296],
  Routable: [82662756],
  Lob: [297360348],
  Descope: [320960814],
  Meilisearch: [146012432, 285788312]
};
// Business-critical but nothing watches them yet. Shown so the gap stays visible.
const UNWATCHED = ['Staff uptime', 'Verisk (MVR, A-PLUS)', 'Carfax', 'CoreLogic', 'CMT'];

// Projects watched over weeks. A live release reads the nightly triage log its feedback watcher writes;
// a local workspace reads its progress file's git history, one entry per day.
const RELEASES = [
  {
    name: 'Staff new look',
    channel: '#staff-usability-feedback',
    log: '~/branch-workshop/staff-feedback-bot/logs/triage.log',
    epic: 37723
  },
  {
    name: 'Staff Tools Tool help',
    channel: 'Indemn Staff Tools Assist chats',
    log: '~/branch-workshop/tool-help-watch/triage.log',
    // Shown instead of fixes / design calls / vague; the spark plots `spark`.
    metrics: [['chats', 'chats'], ['bad', 'not working well']],
    spark: 'bad'
  },
  {
    name: 'Review skills',
    channel: 'the weekly skill-tuning runs',
    log: '~/branch-agents/projects/process-updates/skill-checks/runs.log',
    url: 'https://app.datadoghq.com/dashboard/fex-qhi-n9i/agent-skills-health',
    metrics: [['missed', 'missed issues'], ['stale', 'stale names'], ['cited', 'Devlo citations']],
    spark: 'missed'
  },
  {
    name: 'Staff off Material-UI',
    channel: 'the ui-core-v2 run',
    workspace: '/workspaces/branch/.worktrees/branch/staff-mui-v5-plan',
    file: 'staff-fe/scripts/mui-ratchet.json',
    metrics: [['muiImport', 'files import MUI'], ['makeStylesOrWithStyles', 'use makeStyles']],
    spark: 'muiImport',
    // Shown as a meter: how far this count has fallen from its first entry.
    progress: ['muiImport', 'files off MUI']
  }
];

const clip = (text, n) => (typeof text === 'string' && text.length > n ? `${text.slice(0, n)}…` : text || '');

// --- Automations -------------------------------------------------------------------------------------------

function automationRow(host, automation, runs, now = Date.now()) {
  const latest = [...runs].sort((a, b) => (b.createdAt || b.scheduledFor) - (a.createdAt || a.scheduledFor))[0] || null;
  let status = 'waiting';
  if (!automation.enabled) status = 'paused';
  else if (['dispatching', 'dispatched', 'running'].includes(latest?.status)) status = 'running';
  // A bot turn whose outcome is "cancellation" was stopped on purpose (Orca's own label is "stopped"), not broken.
  else if (/\(cancellation\)/.test(latest?.error || '')) status = 'cancelled';
  // dispatch_failed means the agent never started (e.g. stuck on an interactive prompt).
  else if (/fail/.test(latest?.status || '')) status = 'failed';
  else if (automation.nextRunAt && automation.nextRunAt < now - OVERDUE_MS) status = 'overdue';
  // skipped_precheck is a precheck saying there was nothing to do; its "error" isn't a failure.
  else if (/^skipped/.test(latest?.status || '')) status = 'skipped';
  else if (latest) status = latest.status;
  return {
    key: `${host.id}|${automation.id}`,
    id: automation.id,
    host: host.id,
    name: automation.name,
    enabled: automation.enabled,
    status,
    error: status === 'failed' ? clip(latest?.error, 300) : '',
    lastRunAt: latest?.startedAt || latest?.createdAt || null,
    nextRunAt: automation.enabled ? automation.nextRunAt || null : null,
    schedule: automation.rrule,
    timezone: automation.timezone,
    workspace: automation.workspaceId || null
  };
}

async function readAutomations(orca) {
  const hosts = await Promise.all(
    HOSTS.map(async (host) => {
      try {
        const { automations } = await orca(['automations', 'list', ...host.args]);
        return Promise.all(
          automations.map(async (a) => {
            const runs = a.enabled ? (await orca(['automations', 'runs', '--id', a.id, ...host.args]).catch(() => ({ runs: [] }))).runs : [];
            return automationRow(host, a, runs);
          })
        );
      } catch (e) {
        return [{ key: `${host.id}|error`, host: host.id, name: `${host.label} automations`, status: 'unreadable', error: clip(e.message, 300) }];
      }
    })
  );
  return sortAutomations(hosts.flat());
}

const STATUS_ORDER = { failed: 0, overdue: 1, unreadable: 2, running: 3 };
const sortAutomations = (rows) => rows.sort((a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.name.localeCompare(b.name));

// --- roost-medic ------------------------------------------------------------------------------------------
// The Mac LaunchAgent that fixes Down items and stalled workspaces every 5 minutes. Shown as an automation row.
const MEDIC_STATE = path.join(os.homedir(), '.local/state/roost-medic');
const MEDIC_EVERY_MS = 5 * 60000;

// "2026-11-07 9:03:48AM" in local time, as roost-medic's log() writes it.
function medicTime(stamp) {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d+):(\d\d):(\d\d)([AP]M)$/.exec(stamp);
  if (!m) return null;
  const h = (+m[4] % 12) + (m[7] === 'PM' ? 12 : 0);
  return new Date(+m[1], m[2] - 1, +m[3], h, +m[5], +m[6]).getTime();
}

// Its last actions, newest first: its own timestamped lines, and the responder's 'responder:' lines,
// dated by the "Starting responder" line before them. The item list under that line is skipped.
function medicActions(text, limit = 4) {
  const out = [];
  let runAt = null;
  for (const line of text.split('\n')) {
    const stamped = /^(\S+ \S+[AP]M) (.*)$/.exec(line);
    if (stamped) {
      runAt = medicTime(stamped[1]);
      if (!/^Starting responder/.test(stamped[2])) out.push({ at: runAt, text: stamped[2] });
    // The responder sometimes stamps its own line too; the row already shows when it ran.
    } else if (/^responder:/.test(line)) out.push({ at: runAt, text: line.replace(/^responder:\s*(\d{4}-\d\d-\d\d \d+:\d\d(:\d\d)?[AP]M\s*)?/, '') });
  }
  return out.slice(-limit).reverse();
}

function medicRow({ lastRun, responderRunning, log }, now = Date.now()) {
  let status = 'completed';
  if (!lastRun) status = 'waiting';
  else if (now - lastRun > 3 * MEDIC_EVERY_MS) status = 'overdue';
  else if (responderRunning) status = 'running';
  return {
    key: 'mac|roost-medic', id: 'roost-medic', host: 'mac', name: 'roost-medic (fixes Down items, resumes stalled agents)', kind: 'LaunchAgent', schedule: 'every 5 min',
    enabled: true, status, error: '', lastRunAt: lastRun, nextRunAt: lastRun ? lastRun + MEDIC_EVERY_MS : null,
    actions: medicActions(log)
  };
}

async function readMedic(dir = MEDIC_STATE) {
  const mtime = (f) => fs.stat(path.join(dir, f)).then((s) => s.mtimeMs, () => null);
  const pid = await fs.readFile(path.join(dir, 'responder.pid'), 'utf8').then((t) => +t.trim(), () => 0);
  let responderRunning = false;
  try { if (pid) { process.kill(pid, 0); responderRunning = true; } } catch { /* not running */ }
  const log = await fs.readFile(path.join(dir, 'medic.log'), 'utf8').then((t) => t.slice(-20000), () => '');
  return medicRow({ lastRun: await mtime('last-run'), responderRunning, log });
}

// --- mac-relay ---------------------------------------------------------------------------------------------
// The Mac LaunchAgent that delivers messages VM agents queue with mac-send (process-updates relay/). It logs
// only deliveries and failures, in roost-medic's format; its heartbeat is the last-run file.
const RELAY_STATE = path.join(os.homedir(), '.local/state/mac-relay');
const RELAY_EVERY_MS = 60000;

function relayRow({ lastRun, log }, now = Date.now()) {
  const actions = medicActions(log);
  let status = 'completed';
  let error = '';
  if (!lastRun) status = 'waiting';
  else if (now - lastRun > 5 * RELAY_EVERY_MS) status = 'overdue';
  else if (actions[0]?.text.startsWith('failed:') && now - actions[0].at < 10 * RELAY_EVERY_MS) {
    status = 'failed';
    error = actions[0].text.replace(/^failed:\s*/, '');
  }
  return {
    key: 'mac|mac-relay', id: 'mac-relay', host: 'mac', name: 'mac-relay (VM agents message Mac agents)', kind: 'LaunchAgent', schedule: 'every 1 min',
    enabled: true, status, error, lastRunAt: lastRun, nextRunAt: lastRun ? lastRun + RELAY_EVERY_MS : null, actions
  };
}

async function readRelay(dir = RELAY_STATE) {
  const lastRun = await fs.stat(path.join(dir, 'last-run')).then((s) => s.mtimeMs, () => null);
  const log = await fs.readFile(path.join(dir, 'relay.log'), 'utf8').then((t) => t.slice(-20000), () => '');
  return relayRow({ lastRun, log });
}

// --- Status pages ------------------------------------------------------------------------------------------

function statusFromSummary(source, summary) {
  if (source.kind === 'stripe') {
    const ok = summary?.largestatus === 'up';
    const down = Object.entries(summary?.statuses || {}).filter(([, v]) => v !== 'up').map(([k, v]) => `${k}: ${v}`);
    return { name: source.name, url: source.page, ok, indicator: ok ? 'none' : 'major', detail: clip(down.join(' · ') || summary?.message || '', 300) };
  }
  if (source.kind === 'betteruptime') {
    const state = summary?.data?.attributes?.aggregate_state || 'unknown';
    return { name: source.name, url: source.page, ok: state === 'operational', indicator: state === 'operational' ? 'none' : state, detail: state === 'operational' ? '' : state.replace(/_/g, ' ') };
  }
  const watched = (c) => !source.components || source.components.test(c.name);
  const components = (summary?.components || []).filter((c) => !c.group && watched(c));
  const ids = new Set(components.map((c) => c.id));
  const incidents = (summary?.incidents || [])
    .filter((i) => i.status !== 'resolved' && i.status !== 'postmortem' && i.impact !== 'none')
    .filter((i) => !source.components || (i.components || []).some((c) => ids.has(c.id)));
  const broken = components.filter((c) => c.status !== 'operational');
  const indicator = source.components ? (broken.length || incidents.length ? 'minor' : 'none') : summary?.status?.indicator || 'unknown';
  return {
    name: source.name,
    url: incidents[0]?.shortlink || source.page,
    ok: indicator === 'none' && !incidents.length,
    indicator,
    detail: clip(incidents.map((i) => i.name).join(' · ') || broken.map((c) => `${c.name}: ${c.status.replace(/_/g, ' ')}`).join(' · ') || summary?.status?.description || '', 300)
  };
}

async function readStatusPages(fetchJson) {
  return Promise.all(
    STATUS_PAGES.map((s) =>
      fetchJson(s.url)
        .then((summary) => statusFromSummary(s, summary))
        .catch((e) => ({ name: s.name, url: s.page, ok: false, indicator: 'unreadable', detail: `Couldn't read the status page: ${clip(e.message, 120)}` }))
    )
  );
}

function monitorStatuses(monitors) {
  const byId = new Map(monitors.map((m) => [m.id, m]));
  return Object.entries(VENDOR_MONITORS).map(([name, ids]) => {
    const found = ids.map((id) => byId.get(id)).filter(Boolean);
    const firing = found.filter((m) => ['Alert', 'Warn'].includes(m.overall_state));
    const missing = ids.length - found.length;
    return {
      name,
      source: 'datadog',
      url: `https://app.datadoghq.com/monitors/${(firing[0] || found[0])?.id || ids[0]}`,
      ok: !firing.length && !missing,
      indicator: firing.length ? 'alert' : missing ? 'unreadable' : 'none',
      detail: firing.map((m) => clip(m.name, 120)).join(' · ') || (missing ? `${missing} Datadog monitor(s) no longer exist` : '')
    };
  });
}

async function readMonitors(run = exec) {
  const { stdout } = await run('/opt/homebrew/bin/pup', ['monitors', 'list', '--no-agent'], { timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  return monitorStatuses(JSON.parse(stdout));
}

const fetchJson = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

// --- GitHub ------------------------------------------------------------------------------------------------

async function readReviewRequests(run = exec) {
  const { stdout } = await run('/opt/homebrew/bin/gh', [
    'search', 'prs', '--review-requested=@me', '--state=open', '--owner=gobranch', '--limit', '50',
    '--json', 'number,title,url,repository,updatedAt,isDraft,author'
  ], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout)
    .filter((pr) => !pr.isDraft)
    .map((pr) => ({ number: pr.number, title: pr.title, url: pr.url, repo: pr.repository?.nameWithOwner, author: pr.author?.login, updatedAt: Date.parse(pr.updatedAt) || null }));
}

async function readEpic(number, run = exec) {
  const query = 'query($n:Int!){repository(owner:"gobranch",name:"branch"){issue(number:$n){title url state subIssuesSummary{total completed}}}}';
  const { stdout } = await run('/opt/homebrew/bin/gh', ['api', 'graphql', '-f', `query=${query}`, '-F', `n=${number}`], { timeout: 30000 });
  const issue = JSON.parse(stdout).data.repository.issue;
  return { number, title: issue.title, url: issue.url, state: issue.state, total: issue.subIssuesSummary.total, completed: issue.subIssuesSummary.completed };
}

// --- Release watch -----------------------------------------------------------------------------------------

// triage.log lines: "2026-11-05 6:53pm #38078 fixes=3 design=5 vague=0 fixer=started", or "<date> FAILED slack: …".
function parseTriageLog(text) {
  const nights = [];
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d{2}-\d{2})\b(.*)$/.exec(line.trim());
    if (!m) continue;
    const counts = Object.fromEntries([...m[2].matchAll(/\b(\w+)=(\w+)/g)].map(([, k, v]) => [k, /^\d+$/.test(v) ? Number(v) : v]));
    nights.push({
      date: m[1],
      failed: /\bFAILED\b/.test(m[2]),
      ticket: Number(/#(\d+)/.exec(m[2])?.[1]) || null,
      fixes: counts.fixes || 0,
      design: counts.design || 0,
      vague: counts.vague || 0,
      fixer: counts.fixer || null,
      counts,
      text: clip(m[2].trim(), 200)
    });
  }
  return nights;
}

// A flat JSON file's first commit, then its last commit each day, oldest first, as triage-log lines:
// "2026-11-10 muiImport=450 …". The first commit is the starting point progress counts from.
const fileHistory = (dir, file) => `cd '${dir}' 2>/dev/null && git log --reverse --date=short --format='%cd %H' -- '${file}' |
  awk 'NR == 1 { print } { if (!($1 in h)) d[++n] = $1; h[$1] = $2 } END { for (i = 1; i <= n; i++) print d[i], h[d[i]] }' |
  while read day sha; do printf '%s ' "$day"; git show "$sha:${file}" | tr -d ' \n{}"' | tr ',:' ' ='; echo; done`;

async function readRelease(release, { host = runOnHost, run = exec } = {}) {
  const [logText, epic] = await Promise.all([
    host(release.workspace ? fileHistory(release.workspace, release.file) : `tail -n 60 ${release.log} 2>/dev/null || true`),
    release.epic ? readEpic(release.epic, run).catch(() => null) : null
  ]);
  const nights = parseTriageLog(logText);
  const last = nights.at(-1) || null;
  let progress = null;
  if (release.progress && last) {
    const [key, label] = release.progress;
    const total = nights[0].counts[key] || 0;
    progress = { label, total, completed: total - (last.counts[key] || 0) };
  }
  return { ...release, nights, last, epic, progress, watcherFailed: Boolean(last?.failed) };
}

// --- Bug sweep ---------------------------------------------------------------------------------------------

function sweepDown(findings) {
  if (!findings) return [];
  const down = [];
  const sources = findings.lastRun?.sources || {};
  for (const [source, state] of Object.entries(sources)) {
    // A `partial: <reason>` source was read with reduced coverage; only `failed: <reason>` means unreadable.
    if (String(state).startsWith('failed')) down.push({ kind: 'sweep', title: `Bug sweep couldn't read ${source}`, detail: String(state), since: Date.parse(findings.lastRun.at) || null });
  }
  // Borderline findings sit below the sweep's filing bar on purpose; only fresh, filing-grade ones are urgent.
  const fresh = Date.now() - 3 * 86400000;
  for (const f of Object.values(findings.findings || {})) {
    const lastSeen = Math.max(0, ...(f.sources || []).map((s) => Date.parse(s.lastSeen) || 0));
    if (!f.ticket && !f.borderline && f.env === 'production' && lastSeen > fresh) {
      down.push({ kind: 'error', title: clip(f.title, 160), detail: 'Prod error with no ticket', url: f.sources?.[0]?.url || null, since: lastSeen || null });
    }
  }
  return down;
}

// --- Assembly ----------------------------------------------------------------------------------------------

const isFix = (title) => /^(hot)?fix\b|^\[?hotfix/i.test(title || '');

// One entry per vendor: a status page and Branch's own Datadog monitors on it combine.
function mergeVendors(checks) {
  const byName = new Map();
  for (const c of checks) {
    const prev = byName.get(c.name);
    if (!prev) byName.set(c.name, { ...c });
    else byName.set(c.name, {
      ...prev,
      ok: prev.ok && c.ok,
      indicator: prev.ok ? c.indicator : prev.indicator,
      url: prev.ok ? c.url : prev.url,
      detail: [prev.detail, c.detail].filter(Boolean).join(' · ')
    });
  }
  return [...byName.values()].sort((a, b) => a.ok - b.ok || a.name.localeCompare(b.name));
}

// Workspaces whose comment says an agent is on it, but nothing is running there or in its parent.
// A workspace an enabled automation runs in is idle between runs on purpose, so it is skipped.
// shortcut: any running agent in the parent covers its children, so a busy parent can hide a stalled child; match on dispatches if that bites.
const STALL_MS = 30 * 60000;
function stalled(workspaces, now, automations = []) {
  // A finished turn with background tasks still running is waiting to be woken, not stalled.
  const running = (w) => (w.agents || []).some((a) => a.state !== 'done' || a.background) || (!(w.agents || []).length && w.live > 0);
  const byKey = new Map(workspaces.map((w) => [w.key, w]));
  const scheduled = new Set(automations.filter((a) => a.enabled && a.workspace).map((a) => `${a.host}|${a.workspace}`));
  return workspaces.filter((w) => /^Agent:/i.test(w.comment) && !commentAttention(w.comment) && !scheduled.has(w.key)
    && now - (w.lastActivityAt || now) > STALL_MS && !running(w) && !(byKey.has(w.parent) && running(byKey.get(w.parent))));
}

// Workspaces that process-updates run-cleanup/close-done-workspaces.py removed once their work finished.
// Each machine logs `<iso> closed <workspace> <url or -> | <name> | <reason>`. A reason with "; open ask:" still
// carries a request from the workspace's last note, so it's listed under Waiting on you for longer. A reason starting
// "chat done:" means only one chat tab closed, not the workspace.
const CLOSED_LOG = '.local/state/workspace-cleanup/closed.log';
const CLOSED_MS = 3 * 86400000;
const OPEN_ASK_MS = 7 * 86400000;
const linkText = (url) => (url.includes('slack.com') ? 'View post' : url.includes('/pull/') ? 'View PR' : 'View ticket');
function parseClosed(text, host) {
  return text.split('\n').map((line) => /^(\S+) closed (\S+) (\S+) \| (.*?) \| (.*)$/.exec(line.trim()))
    .filter((m) => m && Number.isFinite(Date.parse(m[1])))
    .map(([, at, ws, url, name, reason]) => ({ key: `closed|${host}|${ws}|${at}`, workspaceKey: null, host, name,
      ask: reason.startsWith('chat ') ? `Chat closed, ${reason.slice(5)}` : `Workspace closed, ${reason}`,
      ...(url === '-' ? {} : { url, linkText: linkText(url) }), openAsk: reason.includes('; open ask:'), at: Date.parse(at) }));
}
async function readClosed(host = runOnHost) {
  const vm = parseClosed(await host(`tail -n 200 ~/${CLOSED_LOG} 2>/dev/null; true`), 'vm');
  const mac = await fs.readFile(path.join(os.homedir(), CLOSED_LOG), 'utf8').catch(() => '');
  return [...vm, ...parseClosed(mac, 'mac')];
}

// The VM's agents use Orca's selected Claude account. process-updates claude-accounts/ (claude-accounts.timer, every
// 5 minutes) keeps Team selected, moves new agents to the next account in its list while Team is at its usage limit,
// and records which account is active and why in state.json. `selected-host` empty means ~/.claude (Enterprise).
const VM_CLAUDE_ACCOUNT = `/usr/bin/python3 -I -c 'import json,os,re
h=os.path.expanduser("~")
try: p=open(h+"/.config/orca/claude-profiles/selected-host").read().strip()
except OSError: p=""
m=re.search("claude-profiles/([^/]+)/home",p)
try: s=json.load(open(h+"/.local/state/claude-accounts/state.json"))
except (OSError,ValueError): s=None
try: g=json.load(open(h+"/.local/state/mcp-gateway/state.json"))
except (OSError,ValueError): g=None
print(json.dumps({"selected": m.group(1) if m else "system", "state": s, "gateway": g}))'`;
async function readVmClaudePlan(host = runOnHost) {
  return JSON.parse(await host(VM_CLAUDE_ACCOUNT));
}

// Down only when nothing explains the selection: an intentional failover isn't drift. Kind `account`, not `automation`,
// so roost-medic never switches accounts; a failed or missed claude-accounts.timer shows as its own automation row.
const ACCOUNT_STALE_MS = 20 * 60000;
function vmClaudeAccount({ selected, state } = {}, now = Date.now()) {
  if (!selected) return { down: [], account: null };
  if (!state || !(now - state.checkedAtMs < ACCOUNT_STALE_MS)) {
    const down = selected === 'system'
      ? [{ kind: 'account', title: 'VM agents are not on the Claude Team account', detail: "Orca's selected Claude account on the VM is the system default (Enterprise), and claude-accounts.timer hasn't reported for 20 minutes to say why" }]
      : [];
    return { down, account: null };
  }
  const moved = state.selected.id !== selected ? ' · Orca has another account selected now; the next check (within 5 minutes) puts this one back' : '';
  return {
    down: state.allOut ? [{ kind: 'account', title: 'Every VM Claude account is at its usage limit', detail: state.summary }] : [],
    account: { summary: state.summary + moved, onPrimary: state.onPrimary && !moved, paused: !!state.paused, at: state.checkedAtMs }
  };
}

// The VM loads one MCP server, the Island gateway (the CISO's managed config); its sign-in is per Claude account.
// process-updates mcp-gateway/ (mcp-gateway.timer, every 5 minutes) records each account's status and the jobs that
// need it. Kind `gateway`, not `automation`, so roost-medic doesn't try to fix a sign-in only Christie can do.
const GATEWAY_STALE_MS = 20 * 60000;
function vmGateway(gw, now = Date.now()) {
  if (!gw) return { down: [], card: null, blocked: new Set() };
  const fresh = now - gw.checkedAtMs < GATEWAY_STALE_MS;
  const status = fresh ? gw.selectedStatus : 'status unknown (mcp-gateway.timer has not reported for 20 minutes)';
  const jobs = (gw.jobs || []).map((j) => j.name + (j.fallback ? ` (falls back to ${j.fallback})` : ''));
  const card = { status, signedIn: status === 'connected', jobs, apps: gw.apps || null, at: gw.checkedAtMs };
  if (!fresh || card.signedIn) return { down: [], card, blocked: new Set() };
  return {
    down: [{ kind: 'gateway', title: 'VM MCP gateway needs sign-in', detail: `Selected Claude account: ${status}. Jobs that need it: ${jobs.join(', ')}` }],
    card,
    blocked: new Set((gw.jobs || []).map((j) => j.automationId).filter(Boolean))
  };
}

function assemble({ automations, statuses, monitors = { value: [] }, reviews, map, ease, merge, releases, findings, jobs, slots = { value: null }, intake = { value: null }, plans = { value: null }, closed = { value: [] }, vmPlan = { value: null }, now = Date.now() }) {
  const down = [];
  const gateway = vmGateway(vmPlan.value?.gateway, now);
  const vendors = mergeVendors([...(statuses.value || []), ...(monitors.value || [])]);
  for (const s of vendors) {
    const label = { minor: 'degraded', major: 'major outage', critical: 'outage', alert: 'Datadog alert', unreadable: 'status unknown' }[s.indicator] || 'not operational';
    if (!s.ok) down.push({ kind: 'vendor', title: `${s.name}: ${label}`, detail: s.detail, url: s.url });
  }
  for (const a of automations.value || []) {
    if (['failed', 'overdue', 'unreadable'].includes(a.status) && a.host === 'vm' && gateway.blocked.has(a.id)) {
      down.push({ kind: 'gateway', title: `${a.name} ${a.status === 'overdue' ? 'missed its run' : 'failed'}`, detail: 'needs gateway sign-in', since: a.lastRunAt });
    } else if (['failed', 'overdue', 'unreadable'].includes(a.status)) {
      down.push({ kind: 'automation', title: `${a.name} ${a.status === 'overdue' ? 'missed its run' : a.status === 'failed' ? 'failed' : 'unreadable'}`, detail: a.error || `${a.host === 'vm' ? 'VM' : 'Mac'} automation`, since: a.lastRunAt });
    }
  }
  for (const r of releases.value || []) {
    if (r.watcherFailed) down.push({ kind: 'automation', title: `${r.name} feedback watcher failed`, detail: r.last.text });
  }
  down.push(...sweepDown(findings.value));
  const vmClaude = vmClaudeAccount(vmPlan.value || {}, now);
  down.push(...vmClaude.down, ...gateway.down);

  const workspaces = (map.value?.hosts || []).flatMap((h) => h.workspaces);
  const slotCard = slots.value ? summarizeSlots(slots.value, workspaces, now, ease.value?.posts || []) : null;
  if (slotCard?.stuck) {
    const waiting = slotCard.queue.filter((q) => q.fitsNow).length;
    down.push({ kind: 'automation', title: 'VM slot queue looks stuck', detail: `${waiting} queued ${waiting === 1 ? 'item fits' : 'items fit'} now, but nothing has started for over 15 minutes (slots.timer)` });
  }

  const intakeCard = intake.value ? summarizeIntake(intake.value) : null;
  for (const r of intakeCard?.failed || []) {
    down.push({ kind: 'automation', title: `New-ticket intake run failed: ${clip(r.title, 120)}`, detail: `GitHub Actions ai-new-ticket.yml (${r.event})`, url: r.url, since: r.at });
  }

  const ready = (merge.value?.ready || []).map((pr) => ({ ...pr, fix: isFix(pr.title) })).sort((a, b) => b.fix - a.fix || a.number - b.number);

  // Ease posts have their own group; don't list their workspaces twice.
  const easeWorkspaces = new Set((ease.value?.posts || []).map((p) => p.workspace?.name).filter(Boolean));
  const agents = workspaces
    .filter((w) => /^You:/i.test(w.comment) && !easeWorkspaces.has(w.name))
    .map((w) => ({ key: w.key, host: w.host, name: w.name, ask: w.comment.replace(/^You:\s*/i, ''), pr: w.pr, at: w.lastActivityAt }))
    .concat(stalled(workspaces, now, automations.value || []).map((w) => ({ key: w.key, host: w.host, name: w.name, ask: `Restart or update: no agent behind "${clip(w.comment, 60)}"`, pr: w.pr, at: w.lastActivityAt, stalled: true })))
    .sort((a, b) => b.at - a.at);
  const easeRequests = (ease.value?.posts || []).filter((p) => p.whose === 'you');
  const easeYou = easeRequests.map((p) => {
    const action = (p.actions || []).find((a) => a.state === 'open');
    return { title: p.title, link: p.link, next: action?.text || p.workspace?.comment?.replace(/^You:\s*/i, '') || '', nextUrl: action?.url || null };
  });
  const drafts = (jobs.value || []).filter((j) => j.hasInbox && j.unread).map((j) => ({ name: j.name, label: j.label, unread: j.unread }));
  // Configured jobs open their logs (and findings or drafts) on the Work page.
  const jobById = new Map((jobs.value || []).filter((j) => j.automationId).map((j) => [j.automationId, j]));
  const logsUrl = (a) => (jobById.has(a.id) ? `/work#logs=${encodeURIComponent(jobById.get(a.id).label)}` : '/#automations');

  const waitingEase = easeYou.filter((_, i) => {
    const workspace = workspaces.find(w => w.name === easeRequests[i].workspace?.name);
    const state = commentAttention(workspace?.comment)?.state;
    return !state || state === 'waiting';
  });
  const attention = { waiting: { agents: [], reviews: reviews.value || [], ease: waitingEase, drafts }, blocked: [], failed: [], fyi: [], stalled: agents.filter(a => a.stalled) };
  const workspaceByKey = new Map(workspaces.map(w => [w.key, w]));
  for (const w of [...workspaces].sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))) {
    const state = commentAttention(w.comment);
    if (!state || (state.state === 'waiting' && easeWorkspaces.has(w.name))) continue;
    const row = { key: w.key, host: w.host, name: w.name, ask: state.reason, pr: w.pr, at: w.lastActivityAt };
    (state.state === 'waiting' ? attention.waiting.agents : attention[state.state]).push(row);
  }
  for (const host of map.value?.hosts || []) for (const run of host.runs || []) for (const [i, task] of (run.tasks || []).entries()) {
    if (task.status !== 'failed') continue;
    const w = workspaceByKey.get(task.workspace);
    // A workspace's explicit current status supersedes an older failed run.
    if (w && commentAttention(w.comment)) continue;
    const key = task.workspace || `${run.key}|${i}`;
    if (attention.failed.some(row => row.key === key)) continue;
    attention.failed.push({ key, workspaceKey: w?.key || null, host: w?.host || host.id, name: w?.name || task.title || run.objective,
      ask: `Task failed: ${task.title || run.objective}`, url: '/map' });
  }
  for (const a of automations.value || []) if (a.status === 'failed') {
    attention.failed.push({ key: a.key || `automation|${a.host}|${a.name}`, workspaceKey: null, host: a.host, name: a.name,
      ask: a.error || 'Latest run failed.', url: logsUrl(a) });
  }
  for (const run of intakeCard?.failed || []) {
    attention.failed.push({ key: run.url, workspaceKey: null, name: run.title,
      ask: 'New-ticket intake run failed.', url: run.url, at: run.at });
  }

  const recentClosed = (closed.value || []).filter((c) => now - c.at < (c.openAsk ? OPEN_ASK_MS : CLOSED_MS)).sort((a, b) => b.at - a.at);
  attention.waiting.agents.push(...recentClosed.filter((c) => c.openAsk));
  attention.waiting.agents.sort((a, b) => (b.at || 0) - (a.at || 0));
  attention.fyi.push(...recentClosed.filter((c) => !c.openAsk));

  const errors = Object.entries({ automations, statuses, monitors, reviews, map, ease, merge, releases, findings, jobs, slots, intake, plans, closed, vmPlan })
    .filter(([, r]) => r.error)
    .map(([source, r]) => ({ source, error: clip(r.error, 300) }));
  for (const h of map.value?.hosts || []) if (h.error) errors.push({ source: `map (${h.label})`, error: h.error });
  if (ease.value?.mapError) errors.push({ source: 'ease', error: ease.value.mapError });
  if (merge.value?.error) errors.push({ source: 'merge', error: merge.value.error });

  return {
    refreshedAt: Date.now(),
    down,
    vendors,
    unwatched: UNWATCHED,
    ready,
    waitingPrs: merge.value?.waiting || [],
    reviewPrs: merge.value?.review || [],
    blocked: { agents, reviews: reviews.value || [], ease: easeYou, drafts },
    attention,
    // A local workspace's row opens it in Orca.
    releases: (releases.value || []).map((r) => (r.workspace ? { ...r, key: workspaces.find((w) => w.path === r.workspace)?.key || null } : r)),
    automations: (automations.value || []).map((a) => {
      const job = jobById.get(a.id);
      return job ? { ...a, logs: job.label, findings: job.hasFindings } : a;
    }),
    slots: slotCard,
    claudeAccount: vmClaude.account,
    gateway: gateway.card,
    slotsError: slots.error ? clip(slots.error, 300) : null,
    intake: intakeCard,
    intakeError: intake.error ? clip(intake.error, 300) : null,
    plans: plans.value || null,
    plansError: plans.error ? clip(plans.error, 300) : null,
    errors
  };
}

const settle = (promise) => Promise.resolve().then(promise).then((value) => ({ value }), (e) => ({ error: e?.message || String(e) }));

function createNowReader({ readMap, readEase, readMerge, readFindings, readJobs, orca = orcaRunner(), getJson = fetchJson, run = exec, host = runOnHost, medic = readMedic, relay = readRelay, workers = () => readWorkers({ run, host }), slots = () => readSlots(host, run), intake = () => readIntake(run), plans = () => readPlans() }, ttl = 60000) {
  let cached = null;
  let pending = null;
  const read = () => {
    if (cached && Date.now() - cached.refreshedAt < ttl) return Promise.resolve(cached);
    pending ||= Promise.all([
      settle(() => Promise.all([readAutomations(orca), workers(), medic().catch(() => null), relay().catch(() => null)])
        .then(([rows, w, m, r]) => [...[m, r].filter(Boolean), ...sortAutomations([...rows, ...w])])),
      settle(() => readStatusPages(getJson)),
      settle(() => readMonitors(run)),
      settle(() => readReviewRequests(run)),
      settle(readMap),
      settle(readEase),
      settle(readMerge),
      settle(() => Promise.all(RELEASES.map((r) => readRelease(r, { host, run })))),
      settle(readFindings),
      settle(readJobs),
      settle(slots),
      settle(intake),
      settle(plans),
      settle(() => readClosed(host)),
      settle(() => readVmClaudePlan(host))
    ])
      .then(([automations, statuses, monitors, reviews, map, ease, merge, releases, findings, jobs, slotStatus, intakeRuns, planDocs, closed, vmPlan]) =>
        (cached = assemble({ automations, statuses, monitors, reviews, map, ease, merge, releases, findings, jobs, slots: slotStatus, intake: intakeRuns, plans: planDocs, closed, vmPlan })))
      .finally(() => { pending = null; });
    return pending;
  };
  return read;
}

module.exports = { parseClosed, readClosed, readVmClaudePlan, vmClaudeAccount, vmGateway, medicActions, medicRow, readMedic, relayRow, readRelay,automationRow, statusFromSummary, monitorStatuses, mergeVendors, parseTriageLog, readRelease, sweepDown, stalled, assemble, isFix, createNowReader, STATUS_PAGES, RELEASES };
