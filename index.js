/**
 * dsh-wowlog — host half.
 * Registers same-origin HTTP API for the WowLog workbench + LLM tools
 * for reading and analysing World of Warcraft combat logs.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { parseLog, buildSummary, buildFocusSummary, buildPlayer, buildDeath, buildComparison, listLogFiles, getSegMeta, resolveWindow, publicWindow } from './engine.js';
import { estimateWclRanks, renderWclEstimateText, canonicalProfiles, publicProfile, buildLogRankContext, triggerLogRankJob, resumeWclRankJobs, stopWclRankJobs, buildWclOverview } from './wcl.js';

export const name = 'dsh-wowlog';
export const inject = ['webServer', 'tools'];

const API = '/wowlog/api';
const MAX_CACHE = 3;
const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();
const cache = new Map(); // resolved file -> { key, modelPromise }

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
function fail(res, status, message) { sendJson(res, status, { ok: false, error: String(message || 'unknown error') }); }

// --- spell icon / tooltip metadata (built from wowsims/forever game data) ---
let spellMetaCache = null;
function loadSpellMeta() {
  if (spellMetaCache) return spellMetaCache;
  try {
    const file = fileURLToPath(new URL('./assets/spell-meta.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    spellMetaCache = { dir: path.join(path.dirname(file), 'spell-icons'), spells: (parsed && parsed.spells) || {} };
  } catch (e) {
    console.warn(`dsh-wowlog: 读取技能元数据失败: ${e && e.message ? e.message : e}`);
    spellMetaCache = { dir: '', spells: {} };
  }
  return spellMetaCache;
}
const spellIconCache = new Map();
function spellIconData(icon) {
  if (!icon || !/^[a-zA-Z0-9_]+$/.test(icon)) return '';
  if (spellIconCache.has(icon)) return spellIconCache.get(icon);
  let uri = '';
  try {
    const meta = loadSpellMeta();
    const buf = fs.readFileSync(path.join(meta.dir, icon + '.jpg'));
    if (buf.length > 0) uri = 'data:image/jpeg;base64,' + buf.toString('base64');
  } catch { /* missing icon: leave blank */ }
  spellIconCache.set(icon, uri);
  return uri;
}
function spellMetaFor(ids) {
  const meta = loadSpellMeta();
  const spells = {};
  for (const id of ids) {
    const s = meta.spells[id];
    if (!s) { spells[id] = null; continue; }
    const out = {};
    for (const k of ['n', 'e', 'r', 'i', 'lvl', 'cd', 'gcd', 'dur', 'rng', 'cls', 'h', 'd', 'a', 'z', 'mt']) {
      if (s[k] !== undefined) out[k] = s[k];
    }
    if (s.i) { const uri = spellIconData(s.i); if (uri) out.icon = uri; }
    spells[id] = out;
  }
  return { spells };
}

function readJsonBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; reject(new Error('请求内容过大')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return; done = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const body = raw ? JSON.parse(raw) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('bad body');
        resolve(body);
      } catch { reject(new Error('请求格式无效')); }
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

// Open the OS-native single-file chooser for a combat log. Only the path is
// returned to the browser; the log itself stays local and is never uploaded.
function chooseLogFileDialog(initialDir) {
  if (process.platform !== 'win32') return Promise.resolve({ unsupported: true });
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '选择 WoW 战斗日志（WoWCombatLog*.txt）'
$dlg.Filter = 'WoW 战斗日志 (WoWCombatLog*.txt)|WoWCombatLog*.txt'
$dlg.CheckFileExists = $true
$dlg.Multiselect = $false
$init = $env:DSH_WOWLOG_PICK_INIT
if ($init -and (Test-Path -LiteralPath $init -PathType Container)) { $dlg.InitialDirectory = $init }
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.WriteLine([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dlg.FileName)))
}
`;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-STA', '-Command', script], {
        windowsHide: true,
        env: { ...process.env, DSH_WOWLOG_PICK_INIT: initialDir || '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) { reject(e); return; }
    let out = ''; let err = ''; let settled = false;
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error('文件选择超时，请重试'));
    }, 10 * 60 * 1000);
    child.stdout.on('data', (c) => { out += c.toString('utf8').slice(0, 8192); });
    child.stderr.on('data', (c) => { err = (err + c.toString('utf8')).slice(-2000); });
    child.on('error', (e) => {
      if (settled) return; settled = true; clearTimeout(timer);
      reject(new Error('无法打开系统文件选择框：' + (e && e.message ? e.message : e)));
    });
    child.on('close', (code) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (code !== 0) { reject(new Error('系统文件选择框不可用：' + (err.trim().split(/\r?\n/)[0] || ('退出码 ' + code)))); return; }
      const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      if (!line) { resolve({ canceled: true, path: null }); return; }
      let chosen = '';
      try { chosen = Buffer.from(line, 'base64').toString('utf8'); } catch { chosen = ''; }
      resolve(chosen ? { path: chosen } : { canceled: true, path: null });
    });
  });
}

function validLogPath(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const resolved = path.resolve(p.trim());
  if (!/\.txt$/i.test(resolved)) return null;
  if (!/^WoWCombatLog.*\.txt$/i.test(path.basename(resolved))) return null;
  return resolved;
}

function fmt(n) {
  n = Number(n) || 0;
  if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(1) + '万';
  return String(Math.round(n));
}
function clockText(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(sec / 60); const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
function secText(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const m = Math.floor(sec / 60); const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}
function windowNote(win) {
  return `分析时间窗：+${secText(win.fromSec)} → +${secText(win.toSec)}（长度 ${win.durationSec.toFixed(1)} 秒，相对本段开始；只统计选区内事件，DPS/HPS/DTPS 以选区时长为分母）`;
}

export function apply(ctx) {
  const logger = (ctx && ctx.logger) || console;
  // 额外日志目录通过环境变量 DSH_WOWLOG_DIRS 提供（多个目录用系统路径分隔符分隔；Windows 为分号）。
  const extraDirs = String(process.env.DSH_WOWLOG_DIRS || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  let pickerBusy = false;

  // Attach one log-wide class/spec profile per player so every fight page uses
  // the same class colour, spec icon and WCL curve target as the latest kill.
  function attachSummaryProfiles(summary, model) {
    const canon = canonicalProfiles(model);
    const profiles = {};
    for (const [guid, p] of canon) profiles[guid] = publicProfile(p);
    return {
      ...summary,
      profiles,
      rows: (summary.rows || []).map((r) => ({ ...r, profile: profiles[r.guid] || null })),
    };
  }

  // 日志来源：自动扫描结果 + 用户手动挑选的单个日志文件。手动选择不会关闭自动扫描。
  function manualStorePath() {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    return path.join(home, 'storages', 'dsh-wowlog', 'manual-logs.json');
  }
  function pathKey(p) {
    const v = path.resolve(p);
    return process.platform === 'win32' ? v.toLowerCase() : v;
  }
  function readManualPaths() {
    try {
      const raw = JSON.parse(fs.readFileSync(manualStorePath(), 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.files) ? raw.files : []);
      const out = []; const seen = new Set();
      for (const p of list) {
        const v = validLogPath(p); if (!v) continue;
        const k = pathKey(v); if (seen.has(k)) continue;
        seen.add(k); out.push(v);
      }
      return out;
    } catch { return []; }
  }
  function writeManualPaths(list) {
    const file = manualStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, files: list }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }
  function manualEntry(p) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) return null;
      return { path: p, name: path.basename(p), dir: path.dirname(p), size: st.size, mtimeMs: st.mtimeMs, mtimeText: dateTimeText(st.mtimeMs), source: 'manual' };
    } catch { return null; }
  }
  function dateTimeText(ms) {
    const d = new Date(ms); const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function listAll() {
    const listing = listLogFiles(extraDirs);
    const autoFiles = listing.files.map((f) => ({ ...f, source: 'auto' }));
    const seen = new Set(autoFiles.map((f) => pathKey(f.path)));
    const manualFiles = []; const manualMissing = [];
    for (const p of readManualPaths()) {
      const entry = manualEntry(p);
      if (!entry) { manualMissing.push({ path: p, name: path.basename(p), source: 'manual', missing: true }); continue; }
      if (seen.has(pathKey(p))) continue;
      seen.add(pathKey(p)); manualFiles.push(entry);
    }
    return {
      ...listing,
      files: [...autoFiles, ...manualFiles].sort((a, b) => b.mtimeMs - a.mtimeMs),
      manualFiles: manualFiles.map((f) => f.path),
      manualMissing,
    };
  }
  function addManualFile(rawPath) {
    const v = validLogPath(rawPath);
    if (!v) throw new Error('请选择 WoWCombatLog 开头的 .txt 战斗日志文件');
    let st;
    try { st = fs.statSync(v); } catch { throw new Error('找不到日志文件：' + v); }
    if (!st.isFile()) throw new Error('所选路径不是文件：' + v);
    const auto = listLogFiles(extraDirs).files.some((f) => pathKey(f.path) === pathKey(v));
    const paths = readManualPaths();
    const existing = paths.some((p) => pathKey(p) === pathKey(v));
    if (!auto && !existing) { paths.push(v); writeManualPaths(paths); }
    const listing = listAll();
    const file = listing.files.find((f) => pathKey(f.path) === pathKey(v)) || null;
    return { file, already: auto || existing, listing };
  }
  function removeManualFile(rawPath) {
    const v = validLogPath(rawPath);
    if (!v) throw new Error('无效的日志路径');
    const paths = readManualPaths();
    const kept = paths.filter((p) => pathKey(p) !== pathKey(v));
    if (kept.length !== paths.length) writeManualPaths(kept);
    return { removed: kept.length !== paths.length, listing: listAll() };
  }

  function pickFile(fileArg) {
    if (fileArg) {
      const v = validLogPath(fileArg);
      if (!v) throw new Error('无效的日志路径（仅允许 WoWCombatLog*.txt）');
      if (!fs.existsSync(v)) throw new Error('日志文件不存在: ' + v);
      return v;
    }
    const first = listAll().files[0];
    if (!first) throw new Error('没有找到任何 WoWCombatLog*.txt，请确认游戏内已开启 /combatlog 且日志目录在扫描范围内');
    return first.path;
  }

  async function ensureModel(fileArg, force = false) {
    const file = pickFile(fileArg);
    const st = fs.statSync(file);
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = cache.get(file);
    if (hit && hit.key === key && !force) {
      cache.delete(file); cache.set(file, hit);
      return hit.modelPromise;
    }
    const modelPromise = parseLog(file).catch((e) => { cache.delete(file); throw e; });
    cache.set(file, { key, modelPromise });
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest === file) break;
      cache.delete(oldest);
    }
    return modelPromise;
  }

  function segIdOf(model, arg) {
    if (arg === undefined || arg === null || arg === '' || arg === 'auto') {
      const enc = model.segments.filter((s) => s.isEncounter);
      return enc.length ? enc[enc.length - 1].id : 0;
    }
    if (arg === 'all') return 0;
    const raw = String(arg).trim().replace(/^#/, '');
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 0 || id >= model.segments.length) throw new Error('无效的战斗段: ' + arg);
    return id;
  }

  function resolvePlayer(model, segId, query) {
    const seg = model.segments[segId];
    const q = String(query || '').trim().toLowerCase();
    if (!q) throw new Error('请提供 player（角色名或 GUID）');
    const list = [...seg.players.values()];
    let exact = list.find((p) => p.guid.toLowerCase() === q);
    if (exact) return exact;
    const byName = list.filter((p) => (p.name || '').toLowerCase() === q);
    if (byName.length === 1) return byName[0];
    const partial = list.filter((p) => (p.name || '').toLowerCase().includes(q));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) throw new Error('玩家名不唯一，请用更完整的名字或 GUID: ' + partial.slice(0, 8).map((p) => `${p.name}(${p.guid})`).join(', '));
    throw new Error('该战斗段中找不到玩家: ' + query + '。可选: ' + list.slice(0, 12).map((p) => p.name).join(', '));
  }

  /* --------------------------- Tool texts --------------------------- */

  function renderSummaryText(s) {
    const lines = [];
    const h = s.header || {};
    lines.push(`# WoWLog 战斗分析：${s.fileName}`);
    lines.push(`日志格式：v${h.version ?? '?'} / BUILD ${h.build || '?'} / PROJECT_ID ${h.projectId || '?'}；记录时间 ${s.range.startText} ~ ${s.range.endText}；解析 ${s.parse.totalLines} 行 / ${s.parse.eventCount} 事件 / ${s.parse.loadMs}ms。`);
    if (s.warnings && s.warnings.length) lines.push('提示：' + s.warnings.join('；'));
    lines.push(`当前查看：${s.seg.isEncounter ? 'Boss 战' : '全部记录'} #${s.seg.id}「${s.seg.name}」 时长 ${clockText(s.seg.durationSec)}${s.seg.isEncounter ? `；结果：${s.seg.success === 1 ? '击杀' : '未击杀/失败'}；团队 ${s.seg.groupSize || '?'} 人` : ''}`);
    if (s.window && s.window.active) lines.push(windowNote(s.window));
    const isFriend = s.focus && s.focus.kind === 'friend';
    const isEnemy = s.focus && s.focus.kind === 'enemy';
    if (isFriend) lines.push(`来源筛选：友方玩家「${s.focus.label}」；仅统计该玩家本人的数据，不混入队友。`);
    else if (isEnemy) lines.push(`来源筛选：敌方目标「${s.focus.label}」受到的伤害${Number(s.focus.instances) > 1 ? `；本场同名目标的 ${s.focus.instances} 个实例已合并统计` : ''}；来源为对其造成有效伤害的友方玩家。`);
    else lines.push('来源筛选：全部来源（全团/全场）。');
    if (!s.available) {
      lines.push(`\n${s.unavailableMessage || '此项选择无数据参考'}${s.unavailableDetail ? '：' + s.unavailableDetail : ''}`);
      return lines.join('\n');
    }
    lines.push(`${isFriend ? '个人合计' : isEnemy ? '目标合计' : '团队合计'}：伤害 ${fmt(s.totals.totalDamage)} / 治疗 ${fmt(s.totals.totalHeal)}（过量 ${fmt(s.totals.overheal)}）/ ${isEnemy ? '受到伤害' : '承伤'} ${fmt(s.totals.totalTaken)} / 阵亡 ${s.totals.deaths} 人次${s.totals.feignDeaths ? `（另识别猎人假死 ${s.totals.feignDeaths} 人次，已从阵亡排除）` : ''}。`);
    if (s.segments.length > 1) {
      lines.push(`发现 ${s.segments.length - 1} 场首领遭遇（#id：名称 时长 结果），用 segment 参数切换；0=全部记录。`);
      lines.push('  ' + s.segments.slice(1).map((g) => `#${g.id} ${g.name} ${clockText(g.durationSec)} ${g.success === 1 ? '击杀' : '失败'}`).join('；').slice(0, 1800));
    }
    lines.push(`\n${isEnemy ? '对该目标造成伤害的友方玩家排行' : isFriend ? '个人数据' : '排行'}（metric=${s.metric}）：`);
    const key = s.metric === 'heal' ? 'heal' : s.metric === 'taken' ? 'taken' : 'damage';
    if (!s.rows.length) lines.push('（该段没有可归属到玩家的数据）');
    s.rows.slice(0, 25).forEach((r, i) => {
      if (isEnemy) {
        // 敌方目标视角只归集「对该目标的有效伤害」；未计算这些来源玩家的阵亡/打断/驱散，不能补 0 冒充统计。
        lines.push(`${String(i + 1).padStart(2)}. ${r.name}  ${fmt(r.damage)} 对目标伤害（${r.pct}%），DPS ${fmt(r.dps)}；暴击率 ${r.critPct}%；命中 ${r.hits} 次`);
      } else {
        const main = s.metric === 'heal' ? `${fmt(r.heal)} 治疗，HPS ${fmt(r.hps)}，过量 ${fmt(r.overheal)}` : s.metric === 'taken' ? `${fmt(r.taken)} 承伤，DTPS ${fmt(r.dtps)}` : `${fmt(r.damage)} 伤害，DPS ${fmt(r.dps)}`;
        lines.push(`${String(i + 1).padStart(2)}. ${r.name}  ${main}；HPS ${fmt(r.hps)}；阵亡 ${r.deaths}${r.feignDeaths ? `（另识别假死 ${r.feignDeaths} 次，不计阵亡）` : ''}；暴击率 ${r.critPct}%；打断 ${r.interrupts}；驱散 ${r.dispels}`);
      }
    });
    lines.push(`\n${isEnemy ? '目标受到伤害技能构成' : isFriend ? '个人伤害技能构成' : '团队伤害技能构成'}：` + s.abilities.damage.slice(0, Math.max(5, Math.min(10, s.abilities.damage.length))).map((a) => `${a.name} ${fmt(a.total)}(${a.pct}%)`).join('、'));
    if (s.abilities.heal.length) lines.push(`${isFriend ? '个人治疗技能构成' : '团队治疗技能构成'}：` + s.abilities.heal.slice(0, 8).map((a) => `${a.name} ${fmt(a.total)}(${a.pct}%)`).join('、'));
    if (s.deaths.length) lines.push('阵亡时间线：' + s.deaths.slice(0, 15).map((d) => `+${clockText(d.rel)} ${d.name}`).join('；'));
    if (s.feigns && s.feigns.length) lines.push('猎人假死（有本人恢复施法证据、无复活记录，不计阵亡）：' + s.feigns.slice(0, 15).map((d) => `+${clockText(d.rel)} ${d.name}（+${((d.evidence && d.evidence.activeAfterMs || 0) / 1000).toFixed(1)}s 后恢复施法「${d.evidence && d.evidence.resumedSpell || '?'}」）`).join('；'));
    if (s.events.some((e) => e.type === 'interrupt' || e.type === 'dispel')) {
      lines.push('关键操作：' + s.events.filter((e) => e.type === 'interrupt' || e.type === 'dispel').slice(0, 10).map((e) => `+${clockText(e.rel)} ${e.srcName} ${e.type === 'interrupt' ? '打断' : '驱散'} ${e.spell || ''}`).join('；'));
    }
    return lines.join('\n');
  }

  function renderPlayerText(d) {
    const p = d.player; const lines = [];
    lines.push(`# ${p.name} — ${d.seg.isEncounter ? 'Boss战' : '全部记录'} #${d.seg.id}「${d.seg.name}」 ${clockText(d.seg.durationSec)}`);
    if (d.window && d.window.active) lines.push(windowNote(d.window));
    lines.push(`伤害 ${fmt(p.damage)}（DPS ${fmt(p.dps)}，最高单击 ${fmt(d.maxHit)}，暴击率 ${d.damageCritPct}%，过量击杀 ${fmt(d.overkill)}）`);
    lines.push(`治疗 ${fmt(p.heal)}（HPS ${fmt(p.hps)}，过量 ${fmt(p.overheal)}，治疗暴击率 ${d.healCritPct}%）`);
    lines.push(`承伤 ${fmt(p.taken)}（DTPS ${fmt(p.dtps)}，最高一击 ${fmt(d.takenMax)}）；阵亡 ${p.deaths}${p.feignDeaths ? `（另识别假死 ${p.feignDeaths} 次，不计阵亡）` : ''}；打断 ${p.interrupts}；驱散 ${p.dispels}；施法成功 ${p.casts} 次；活跃时长 ${p.activeSec}s`);
    const section = (title, arr, n = 10) => {
      lines.push('\n## ' + title);
      if (!arr.length) { lines.push('（无）'); return; }
      arr.slice(0, n).forEach((a, i) => lines.push(`${i + 1}. ${a.name}  ${fmt(a.total)} (${a.pct}%)  命中 ${a.hits}  暴击 ${a.critPct ?? 0}%  平均 ${fmt(a.avg ?? 0)}  最高 ${fmt(a.max ?? 0)}`));
    };
    section('伤害技能构成', d.damage, 12);
    section('治疗技能构成', d.heal, 10);
    section('承伤构成', d.taken, 10);
    const shareLine = (title, arr, note) => {
      if (!arr || !arr.length) return;
      lines.push(`\n## ${title}${note ? '（' + note + '）' : ''}`);
      arr.slice(0, 10).forEach((a, i) => lines.push(`${i + 1}. ${a.name}  ${fmt(a.total)}（${a.pct}%）  命中 ${a.hits} 次`));
    };
    shareLine('伤害输出目标占比', d.targets && d.targets.damage, '有效伤害，按目标合并同名单位');
    shareLine('治疗目标占比', d.targets && d.targets.heal, '有效治疗与护盾吸收，按实际受治疗/保护的目标归集');
    lines.push('\n## 施法成功次数'); lines.push(d.casts.slice(0, 12).map((c) => `${c.name} ${c.casts}`).join('、') || '（无）');
    lines.push('\n## 光环覆盖（目标为玩家，按战斗时长占比）');
    const buffs = d.auras.filter((a) => a.type === 'BUFF'); const debuffs = d.auras.filter((a) => a.type !== 'BUFF');
    lines.push('BUFF: ' + (buffs.slice(0, 15).map((a) => `${a.name} ${a.pct}%(${a.uptimeSec}s/${a.apps}次)`).join('、') || '（无）'));
    lines.push('DEBUFF: ' + (debuffs.slice(0, 12).map((a) => `${a.name} ${a.pct}%(${a.uptimeSec}s/${a.apps}次)`).join('、') || '（无）'));
    if (d.interruptAb.length) lines.push('\n打断目标：' + d.interruptAb.map((x) => `${x.name}×${x.count}`).join('、'));
    if (d.dispelAb.length) lines.push('驱散效果：' + d.dispelAb.map((x) => `${x.name}×${x.count}`).join('、'));
    if (d.events.length) {
      lines.push('\n## 相关关键事件');
      d.events.slice(-20).forEach((e) => lines.push(`+${clockText(e.rel)} [${e.clock}] ${e.type === 'death' ? `${e.srcName} 阵亡` : e.type === 'feign' ? `${e.srcName} 假死（不计阵亡）` : e.type === 'interrupt' ? `${e.srcName} 用 ${e.by} 打断 ${e.dstName} 的 ${e.spell}` : e.type === 'dispel' ? `${e.srcName} 用 ${e.by} 驱散 ${e.dstName} 的 ${e.spell}` : `${e.type} ${e.name || ''}`}`));
    }
    return lines.join('\n');
  }

  function renderDeathText(d) {
    const r = d.recap; const lines = [];
    const feign = d.death.kind === 'feign';
    const before = feign ? '倒地前' : '死亡前';
    lines.push(feign
      ? `# 假死回放（不计阵亡）：${d.death.name} · ${d.seg.isEncounter ? 'Boss战' : '全部记录'} #${d.seg.id}「${d.seg.name}」`
      : `# 阵亡回放：${d.death.name} · ${d.seg.isEncounter ? 'Boss战' : '全部记录'} #${d.seg.id}「${d.seg.name}」`);
    lines.push(feign
      ? `第 ${d.index + 1}/${d.total} 次假死记录（${d.scope === 'player' ? '该玩家' : '本段'}），于战斗第 ${clockText(d.death.rel)} / ${d.death.clock} 出现 UNIT_DIED。回放窗口：倒地前 ${r.windowSec}s（实际覆盖 ${r.actualSec}s）。`
      : `第 ${d.index + 1}/${d.total} 次阵亡（${d.scope === 'player' ? '该玩家' : '本段'}），死于战斗第 ${clockText(d.death.rel)} / ${d.death.clock}。回放窗口：死亡前 ${r.windowSec}s（实际覆盖 ${r.actualSec}s）。`);
    if (feign) {
      const e = d.death.evidence || {};
      lines.push(`识别结论：猎人假死，不计入真实阵亡。依据：整份日志职业指纹为猎人（${e.classConfidence === 'high' ? '高' : e.classConfidence === 'medium' ? '中' : '低'}置信）；倒地后 ${((e.activeAfterMs || 0) / 1000).toFixed(2)}s 本人重新施法成功「${e.resumedSpell || '?'}」（同场后续共 ${e.postDeathCasts || 0} 次）；倒地至恢复施法前未发现 SPELL_RESURRECT 或复活类光环。`);
      if ((e.postDeathTakenTotal || 0) > 0) lines.push(`旁证：UNIT_DIED 之后到首次恢复施法前还记录到 ${e.postDeathTakenHits} 次承伤、共 ${fmt(e.postDeathTakenTotal)}——假死期间可以继续吃场地/持续伤害，因此没有把“无承伤”作为硬门槛；本人恢复施法是无复活记录下的主动行为证据。`);
    }
    if (r.killingBlow) {
      const k = r.killingBlow;
      lines.push(feign
        ? `倒地前最后一条承伤（不是致命一击）：${k.srcName || '未知来源'} 的「${k.spell}」 ${fmt(k.amount)}${k.crit ? '（暴击）' : ''}，发生于 ${Math.abs(k.rel).toFixed(1)} 秒前。`
        : `致命一击（死亡前最后一条承伤）：${k.srcName || '未知来源'} 的「${k.spell}」 ${fmt(k.amount)}${k.crit ? '（暴击）' : ''}，发生于 ${Math.abs(k.rel).toFixed(1)} 秒前。`);
    } else {
      lines.push(feign
        ? '倒地前 15 秒内没有直接承伤记录；这不影响假死判定（判定依据是后续主动施法和无复活记录）。'
        : '致命一击：死亡前 15 秒内没有直接承伤记录（可能死于无来源/环境伤害，或日志缺字段）。');
    }
    if (r.lastHeal) {
      const l = r.lastHeal;
      lines.push(`最后一次受到治疗：${l.srcName || '未知治疗者'} 的「${l.spell}」 +${fmt(l.amount)}${l.overheal ? `（过量 ${fmt(l.overheal)}）` : ''}，发生于 ${Math.abs(l.rel).toFixed(1)} 秒前。`);
    } else {
      lines.push(`最后治疗：${before} 15 秒内未受到直接治疗。`);
    }
    lines.push(`\n${before} ${r.windowSec}s 合计：承伤 ${fmt(r.taken.total)}（${r.taken.hits} 次） / 受疗 ${fmt(r.healing.total)}（${r.healing.hits} 次，过量 ${fmt(r.healing.overheal)}） / 施法 ${r.casts.length} 次。`);
    const section = (title, arr) => {
      lines.push('\n## ' + title);
      if (!arr.length) { lines.push('（无）'); return; }
      arr.slice(0, 10).forEach((a, i) => lines.push(`${i + 1}. ${a.spell}  ${fmt(a.total)} (${a.pct}%)  命中 ${a.hits}  最高 ${fmt(a.max)}`));
    };
    section('承伤构成（按技能）', r.taken.abilities);
    section('受疗构成（按来源）', r.healing.abilities);
    if (r.casts.length) lines.push(`\n## ${before}施法\n` + r.casts.map((c) => `${Math.abs(c.rel).toFixed(1)}s前 ${c.spell}`).join('、'));
    lines.push(`\n## 时间线（${before} → 由早到晚）`);
    if (!r.timeline.length) lines.push('（窗口内没有可回放事件）');
    for (const e of r.timeline.slice(-80)) {
      if (e.kind === 'damage') lines.push(`${e.rel >= 0 ? '+' : ''}${e.rel.toFixed(1)}s 承伤  ${e.srcName || '未知来源'}「${e.spell}」→ ${d.death.name} ${fmt(e.amount)}${e.crit ? '（暴击）' : ''}`);
      else if (e.kind === 'heal') lines.push(`${e.rel >= 0 ? '+' : ''}${e.rel.toFixed(1)}s 受疗  ${e.srcName || '未知治疗者'}「${e.spell}」→ ${d.death.name} +${fmt(e.amount)}${e.overheal ? `（过量 ${fmt(e.overheal)}）` : ''}`);
      else lines.push(`${e.rel >= 0 ? '+' : ''}${e.rel.toFixed(1)}s 施法  ${d.death.name}「${e.spell}」`);
    }
    return lines.join('\n');
  }

  function renderCompareText(c) {
    const nameOf = { damage: 'DPS', heal: 'HPS', taken: 'DTPS' }[c.metric];
    const title = (x, tag) => `${tag}: ${x.fileName} · ${x.seg.isEncounter ? '#' + x.seg.id + '「' + x.seg.name + '」' : '全部记录'} ${clockText(x.seg.durationSec)} ${x.seg.isEncounter ? (x.seg.success === 1 ? '击杀' : '失败') : ''}`;
    const lines = [`# WoWLog 战斗对比（指标 ${nameOf}：${c.a.fileName} → ${c.b.fileName}）`, title(c.a, 'A'), title(c.b, 'B')];
    lines.push(`匹配 ${c.matched} 人，仅 A ${c.onlyA} 人，仅 B ${c.onlyB} 人。`);
    lines.push(`\n排行（A → B，Δ = B - A）：`);
    c.rows.forEach((r, i) => {
      const va = r.inA ? fmt(r.valueA) : '—'; const vb = r.inB ? fmt(r.valueB) : '—';
      const dd = r.delta === null ? '—' : (r.delta >= 0 ? '+' : '') + fmt(r.delta);
      const pc = r.pct === null ? (r.inA && r.inB ? (r.valueB > 0 ? '新增' : '—') : '—') : (r.pct >= 0 ? '+' : '') + r.pct + '%';
      const label = c.metric === 'damage' ? '伤害' : c.metric === 'heal' ? '治疗' : '承伤';
      const totals = r.inA && r.inB ? `；${label} A ${fmt(r.a.total)} / B ${fmt(r.b.total)}；阵亡 A ${r.a.deaths} / B ${r.b.deaths}` : (r.inA ? '（仅 A）' : '（仅 B）');
      lines.push(`${String(i + 1).padStart(2)}. ${r.name}  ${nameOf} ${va} → ${vb}  Δ ${dd} (${pc})${totals}`);
    });
    return lines.join('\n');
  }

  async function runCompare(params = {}) {
    const metric = ['damage', 'heal', 'taken'].includes(params.metric) ? params.metric : 'damage';
    const fileA = pickFile(params.fileA);
    const modelA = await ensureModel(fileA);
    const sameLog = !params.fileB;
    const modelB = sameLog ? modelA : await ensureModel(params.fileB);
    let segA; let segB;
    const hasSelection = params.segmentA !== undefined || params.segmentB !== undefined;
    if (sameLog && !hasSelection) {
      // 没有指定任何日志/战斗段时：比较同一份日志里最近两场首领战（A=较新，B=较早）。
      const enc = modelA.segments.filter((s) => s.isEncounter);
      if (enc.length >= 2) { segA = enc[enc.length - 1].id; segB = enc[enc.length - 2].id; }
      else { segA = segIdOf(modelA, 'auto'); segB = segA; }
    } else if (sameLog && params.segmentA !== undefined && (params.segmentB === undefined || params.segmentB === 'auto')) {
      // 同日志且 A 已选定、B 未指定：默认取 A 的上一场首领战；若 A 是第一场则取下一场。
      segA = segIdOf(modelA, params.segmentA);
      const enc = modelA.segments.filter((s) => s.isEncounter);
      const idx = enc.findIndex((s) => s.id === segA);
      if (enc.length >= 2) segB = (idx > 0 ? enc[idx - 1] : enc[idx + 1] || enc[0]).id;
      else segB = segA;
    } else {
      segA = segIdOf(modelA, params.segmentA);
      segB = segIdOf(modelB, params.segmentB);
    }
    return buildComparison(modelA, segA, modelB, segB, metric);
  }

  function matchEvents(model, segId, { type, player, q, from, to } = {}) {
    const seg = model.segments[segId];
    let list = seg.keyEvents.slice();
    const win = resolveWindow(seg, from, to);
    if (win) list = list.filter((e) => e.t >= win.fromMs && e.t <= win.toMs);
    if (type && type !== 'all') list = list.filter((e) => e.type === type);
    if (player) {
      const pl = resolvePlayer(model, segId, player);
      list = list.filter((e) => e.srcGuid === pl.guid || e.dstGuid === pl.guid);
    }
    if (q) { const s = String(q).toLowerCase(); list = list.filter((e) => JSON.stringify([e.type, e.srcName, e.dstName, e.spell, e.by, e.name]).toLowerCase().includes(s)); }
    return list.sort((a, b) => a.t - b.t).map((e) => ({ ...e, rel: Math.max(0, Math.round(((e.t - (seg.start ?? 0)) / 1000) * 10) / 10), clock: new Date(e.t).toISOString().slice(11, 19) }));
  }

  /* --------------------------- Tools --------------------------- */

  const tools = [];

  tools.push({
    name: 'wowlog_list',
    description: '列出本机找到的《魔兽世界》战斗日志文件（WoWCombatLog*.txt），按修改时间倒序。自动扫描默认/DSH_WOWLOG_DIRS 目录，并合并用户在插件工作台手动选择的日志（标为[手动]，持久保存）；手动选择不会关闭自动扫描。用于开始分析前确认有哪些日志。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, dirs: { type: 'array', items: { type: 'string' } }, files: { type: 'array', items: { type: 'object' } }, manualFiles: { type: 'array', items: { type: 'string' } }, manualMissing: { type: 'array', items: { type: 'object' } } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute() {
      const { dirs, files, manualFiles, manualMissing } = listAll();
      const lines = ['扫描目录：', ...(dirs.length ? dirs.map((d) => '  ' + d) : ['  （无）']), '', `找到 ${files.length} 个日志${manualFiles.length ? `（含手动选择 ${manualFiles.length} 个）` : ''}：`];
      files.slice(0, 30).forEach((f, i) => lines.push(`${i + 1}. ${f.source === 'manual' ? '[手动] ' : ''}${f.name}  ${(f.size / 1048576).toFixed(1)}MB  修改 ${f.mtimeText}  ${f.path}`));
      if (manualMissing.length) lines.push('', '以下手动日志当前找不到（可用移除按钮清理记录）：', ...manualMissing.map((m) => '  ' + m.path));
      return { ok: true, dirs, files, manualFiles, manualMissing, text: lines.join('\n') };
    },
  });

  tools.push({
    name: 'wowlog_analyze',
    description: '解析并分析 WoW 战斗日志，输出 WCL 风格的团队概览：分段（Boss 遭遇）、伤害/治疗/承伤排行与百分比、DPS/HPS、阵亡、打断驱散、技能构成。支持 from/to 秒级时间窗。支持来源筛选 focus：all（默认全团/全场）、friend:<玩家GUID>（只看该友方玩家本人）、enemy:name:<目标名称>（按本场同名怪合并后的目标，只看它受到的伤害及出手来源排行，仅 damage；界面选项的 key 即此格式）、enemy:<敌方目标GUID>（兼容旧调用，仅该 GUID）；目标无法归纳时明确返回「此项选择无数据参考」，不编造。默认分析最新日志的最新 Boss 战；也支持 metric=heal/taken 与 segment=0（全部记录）。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file: { type: 'string', description: '日志路径；省略时用最新日志' },
        segment: { type: 'string', description: '#id / "all" / "auto"（默认最新 Boss 战；无遭遇战则全部记录）' },
        metric: { type: 'string', enum: ['damage', 'heal', 'taken'], description: '排行指标（默认 damage）' },
        top: { type: 'integer', minimum: 1, maximum: 25, description: '技能构成显示条数（默认 10）' },
        from: { type: 'number', minimum: 0, description: '可选：时间窗起点（秒，相对该战斗段开始，如 60 或 60.5）；省略为 0' },
        to: { type: 'number', minimum: 0, description: '可选：时间窗终点（秒，必须大于 from）；省略为战斗段结束' },
        focus: { type: 'string', description: '可选来源筛选：all／friend:<玩家GUID>／enemy:name:<本场同名合并的目标名>（或兼容的 enemy:<目标GUID>）；敌方仅支持 damage，同名目标跨 GUID 合并承伤，无法归纳时明确返回无数据' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute(args) {
      const model = await ensureModel(args?.file);
      const segId = segIdOf(model, args?.segment);
      const metric = ['damage', 'heal', 'taken'].includes(args?.metric) ? args.metric : 'damage';
      const s = attachSummaryProfiles(buildFocusSummary(model, segId, metric, Math.min(25, Math.max(1, Number(args?.top) || 10)), args?.from, args?.to, args?.focus || 'all'), model);
      return { ok: true, available: s.available, focus: s.focus, unavailableMessage: s.unavailableMessage || '', text: renderSummaryText(s), segId, fileName: s.fileName, rows: s.rows.slice(0, 15), totals: s.totals, segments: s.segments, window: s.window, timeline: s.timeline, sourceOptions: s.sourceOptions };
    },
  });

  tools.push({
    name: 'wowlog_player',
    description: '分析某场 Boss 战/全部记录中一个玩家的细节：伤害与治疗技能构成、伤害输出目标占比、治疗目标占比、承伤、暴击/平均/最高、施法次数、BUFF/DEBUFF 覆盖率、打断驱散目标与相关关键事件。伤害输出目标按有效伤害且只统计敌方目标；治疗目标按有效治疗与护盾吸收归到实际受治疗/保护的目标。支持 from/to 秒级时间窗（相对战斗段开始）只统计选区，DPS/HPS/DTPS、技能与目标占比按选区重算。player 可传角色名的一部分或 GUID。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['player'],
      properties: {
        player: { type: 'string', description: '角色名（支持唯一子串，如 "波波"）或完整 GUID' },
        file: { type: 'string', description: '日志路径；省略用最新日志' },
        segment: { type: 'string', description: '#id / "all" / "auto"' },
        metric: { type: 'string', enum: ['damage', 'heal', 'taken'] },
        from: { type: 'number', minimum: 0, description: '可选：时间窗起点（秒，相对该战斗段开始）；省略为 0' },
        to: { type: 'number', minimum: 0, description: '可选：时间窗终点（秒，必须大于 from）；省略为战斗段结束' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute(args) {
      const model = await ensureModel(args?.file);
      const segId = segIdOf(model, args?.segment);
      const p = resolvePlayer(model, segId, args?.player);
      const d = buildPlayer(model, segId, p.guid, args?.metric || 'damage', args?.from, args?.to);
      return { ok: true, text: renderPlayerText(d), player: d.player, segId, fileName: model.fileName, window: d.window };
    },
  });

  tools.push({
    name: 'wowlog_events',
    description: '按条件查询一场战斗中的关键事件时间线（真实阵亡、猎人假死、打断、驱散、首领开始/结束）。假死（type=feign）是猎人倒地后有本人恢复施法且无复活记录的识别结果，已从真实阵亡统计排除。可按 type、player、关键词 q、以及 from/to 秒级时间窗（相对战斗段开始）过滤；返回相对秒数与时钟时间。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file: { type: 'string' }, segment: { type: 'string' },
        type: { type: 'string', enum: ['all', 'death', 'feign', 'interrupt', 'dispel', 'encounter_start', 'encounter_end'], description: '事件类型（默认 all）；death=真实阵亡，feign=识别出的猎人假死' },
        player: { type: 'string', description: '角色名或 GUID，过滤该玩家参与的事件' },
        q: { type: 'string', description: '在技能名/角色名中搜索的关键词' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回条数（默认 40）' },
        from: { type: 'number', minimum: 0, description: '可选：时间窗起点（秒，相对该战斗段开始）；省略为 0' },
        to: { type: 'number', minimum: 0, description: '可选：时间窗终点（秒，必须大于 from）；省略为战斗段结束' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute(args) {
      const model = await ensureModel(args?.file);
      const segId = segIdOf(model, args?.segment);
      const win = resolveWindow(model.segments[segId], args?.from, args?.to);
      const list = matchEvents(model, segId, args || {});
      const limit = Math.min(200, Math.max(1, Number(args?.limit) || 40));
      const label = { death: '阵亡', feign: '假死（不计阵亡）', interrupt: '打断', dispel: '驱散', encounter_start: '首领战开始', encounter_end: '首领战结束' };
      const lines = list.slice(0, limit).map((e) => {
        if (e.type === 'death') return `[+${clockText(e.rel)} ${e.clock}] 阵亡 ${e.srcName}`;
        if (e.type === 'feign') return `[+${clockText(e.rel)} ${e.clock}] 假死（不计阵亡） ${e.srcName}`;
        if (e.type === 'interrupt') return `[+${clockText(e.rel)} ${e.clock}] ${e.srcName} 用「${e.by}」打断 ${e.dstName} 的「${e.spell}」`;
        if (e.type === 'dispel') return `[+${clockText(e.rel)} ${e.clock}] ${e.srcName} 用「${e.by}」驱散 ${e.dstName} 的「${e.spell}」`;
        return `[+${clockText(e.rel)} ${e.clock}] ${label[e.type] || e.type} ${e.name || ''}${e.success !== undefined && e.success !== null ? '（' + (e.success === 1 || e.success === '1' ? '击杀' : '失败') + '）' : ''}`;
      });
      const text = (win ? windowNote(win) + '\n' : '') + (lines.join('\n') || '（没有匹配的关键事件）');
      return { ok: true, segId, count: list.length, events: list.slice(0, limit), window: publicWindow(win), text };
    },
  });

  tools.push({
    name: 'wowlog_death',
    description: '阵亡/假死回放：还原一名玩家倒地前 15 秒的最后承伤、承伤构成、受疗、施法及可逐事件回放的时间线。自动区分真实阵亡与猎人假死：职业指纹为猎人、倒地 0.5 秒后本人重新施法成功且此前没有 SPELL_RESURRECT/复活类光环的记录标为假死（feign），从阵亡统计排除；没有恢复施法证据或发现复活的保持真实阵亡。默认 kind=death 只回放真实阵亡；kind=feign 回放假死；kind=all 按混合时间顺序回放。death 是该玩家（或所选 kind 列表）第几条，从 1 开始；player 可省略，此时分别列出真实阵亡与假死供指定。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        player: { type: 'string', description: '角色名（支持唯一子串）或 GUID；省略时返回本段阵亡名单概览' },
        file: { type: 'string', description: '日志路径；省略用最新日志' },
        segment: { type: 'string', description: '#id / "all" / "auto"' },
        death: { type: 'integer', minimum: 1, maximum: 500, description: '所选 kind 列表里的第几条（从 1 开始，默认 1；指定 player 时按该玩家计数）' },
        kind: { type: 'string', enum: ['death', 'feign', 'all'], description: 'death=真实阵亡（默认）；feign=猎人假死；all=真实阵亡与假死混排' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute(args) {
      const model = await ensureModel(args?.file);
      const segId = segIdOf(model, args?.segment);
      const order = Math.max(1, Number(args?.death) || 1) - 1;
      const kind = ['death', 'feign', 'all'].includes(args?.kind) ? args.kind : 'death';
      if (!args?.player) {
        const sg = model.segments[segId];
        const all = sg.deaths.slice().sort((a, b) => a.t - b.t || a.id - b.id);
        const real = all.filter((d) => d.kind !== 'feign');
        const fake = all.filter((d) => d.kind === 'feign');
        const start = sg.start ?? 0;
        const lines = [`# 倒地名单：${sg.isEncounter ? 'Boss战' : '全部记录'} #${segId}「${sg.name}」真实阵亡 ${real.length} 人次；猎人假死 ${fake.length} 人次（已从阵亡排除）`];
        lines.push('\n## 真实阵亡');
        if (real.length) real.forEach((d, i) => lines.push(`${i + 1}. +${clockText((d.t - start) / 1000)} ${d.name}${d.resurrected ? '（有复活记录）' : ''}${d.recap && d.recap.killingBlow ? `  最后承伤：${d.recap.killingBlow.srcName || '?'}「${d.recap.killingBlow.spell}」${fmt(d.recap.killingBlow.amount)}` : ''}`));
        else lines.push('（本段没有真实阵亡）');
        if (fake.length) {
          lines.push('\n## 猎人假死（本人恢复施法、无复活记录；不计阵亡）');
          fake.forEach((d, i) => {
            const e = d.evidence || {};
            lines.push(`${i + 1}. +${clockText((d.t - start) / 1000)} ${d.name}  倒地后 ${((e.activeAfterMs || 0) / 1000).toFixed(2)}s 本人恢复施法「${e.resumedSpell || '?'}」；同场后续成功施法 ${e.postDeathCasts || 0} 次；倒地到首次施法间承伤 ${fmt(e.postDeathTakenTotal || 0)}（${e.postDeathTakenHits || 0} 次，有承伤不否定假死）`);
          });
        }
        lines.push('\n用 player 指定角色名即可回放。默认只认真实阵亡；看假死传 kind=feign，按混排序号查传 kind=all。');
        const pub = (d) => ({ t: d.t, guid: d.guid, name: d.name, rel: Math.round(((d.t - start) / 1000) * 10) / 10, clock: new Date(d.t).toISOString().slice(11, 19), kind: d.kind || 'death', ...(d.kind === 'feign' ? { evidence: d.evidence || null } : {}) });
        return { ok: true, segId, count: real.length, feignCount: fake.length, deaths: real.map(pub), feigns: fake.map(pub), text: lines.join('\n') };
      }
      const p = resolvePlayer(model, segId, args.player);
      const d = buildDeath(model, segId, order, p.guid, kind);
      return { ok: true, text: renderDeathText(d), death: d, kind, count: d.total };
    },
  });

  tools.push({
    name: 'wowlog_compare',
    description: 'A/B 对比两场战斗（可跨日志）：按 DPS/HPS/DTPS 同指标并排匹配每名玩家，给出 A、B、差值、变化百分比、总量与阵亡数。默认比较最近一场 Boss 战 vs 上一场；也可显式传 fileA/fileB/segmentA/segmentB 比较任意两场（如两次开荒尝试）。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        fileA: { type: 'string', description: 'A 侧日志路径；省略用最新日志' },
        segmentA: { type: 'string', description: 'A 侧战斗段（#id / all / auto）' },
        fileB: { type: 'string', description: 'B 侧日志路径；省略时与 A 同日志（默认自动取上一场 Boss 战）' },
        segmentB: { type: 'string', description: 'B 侧战斗段（#id / all / auto）' },
        metric: { type: 'string', enum: ['damage', 'heal', 'taken'], description: '对比指标（默认 damage → DPS）' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute(args) {
      const c = await runCompare(args || {});
      return { ok: true, text: renderCompareText(c), comparison: c };
    },
  });

  tools.push({
    name: 'wowlog_wcl_estimate',
    description: 'WCL 专精曲线参考分（非 WCL 官方对本玩家的评分）：优先使用 WCL Forever GraphQL V2 公开数据（OAuth，凭证仅从本机 wcl-api.json 的 clientId/clientSecret 或环境变量读取，访问令牌只驻留内存、不写日志/缓存；无 V2 凭证时回退旧 V1 REST）。v0.12 日志级任务：日志加载后后台自动为整份日志的每一场 Boss 战建任务，按专精共享曲线（职业/专精/颜色图标取整份日志统一档案，以最后一场成功击杀为准，可本机人工校正）——只评本职主指标（输出专精 DPS / 治疗专精 HPS / 坦克不评 / 证据不足记专精待确认），按该专精所有场次里的最低本地值自适应翻页抓取配置区服（默认 TW）公开榜（每页最多 100 行，最多 DSH_WCL_MAX_PAGES 默认 20 页、上限 20；列表抓完即停），回查最多 DSH_WCL_RANK_ANCHORS 默认 9 个（范围 2–16）均匀分布公开样本的真实 parse rankPercent 作锚点（WCL 全球 parse 百分位口径；不足 2 个不给分、绝不编造）并估算输出/治疗参考分（≈/≥）：真实锚点之间分段线性插值（≈）；低于最低有效真实锚点时，按「0分 → 该最低有效锚点」的数值比例给出 ≈ 低段近似分（粗略估算，不是上下限或官方保底分，不拿截断榜尾或截断榜首充作锚点）；高于顶部且顶部有真实锚点才给 ≥ 顶部锚点分参考；其余无法定位才不给分。曲线按遭遇+专精缓存 24 小时复用（DSH_WCL_CURVE_TTL_HOURS 可调）；实时读取 WCL rateLimitData，剩余点数不足预估成本+margin(DSH_WCL_BUDGET_MARGIN 默认 30) 时暂停到额度重置后自动续跑；网络抖动/超时/429/5xx 按 30 秒、2 分钟、5 分钟、15 分钟、30 分钟封顶自动续抓，保留已完成结果、绝不把瞬时网络失败记成永久缺曲线；OAuth 失效立即停止并提示。整份日志所有 Boss 共用曲线，全部专精得结论后一次性冻结落盘；每场页面统一显示输出/治疗曲线参考分，不再抓取、也不评估承伤 DTPS。force=true 重新匹配整份日志（复用尚未过期的共享曲线）。可选用本机 wcl-spec-overrides.json 人工校正专精（仅本地生效、绝不上传）。仅适用于整场 Boss 遭遇战；绝不上传本地日志、玩家名或数值。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file: { type: 'string', description: '日志路径；省略时用最新日志' },
        segment: { type: 'string', description: '#id / "auto"（默认最新 Boss 战；"all" 与时间选区不支持近似对比）' },
        force: { type: 'boolean', description: '手动重新匹配并重建整份日志的冻结排名结果（复用仍新鲜的共享专精曲线）；省略/false 时直接复用已有冻结结果' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' }, estimate: { type: 'object' } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute(args) {
      const model = await ensureModel(args?.file);
      const segId = segIdOf(model, args?.segment);
      const seg = model.segments[segId];
      const summary = buildSummary(model, segId, 'damage', 15);
      const logContext = buildLogRankContext(model);
      if (logContext) triggerLogRankJob(logContext);
      const estimate = await estimateWclRanks({
        seg, rows: summary.rows, encounterId: seg.encounterId, encounterName: seg.name,
        windowActive: false, force: !!(args && args.force),
        logFile: model.file, logContext,
        canonicalProfiles: canonicalProfiles(model),
      });
      return { ok: true, text: renderWclEstimateText(estimate), estimate, segId, fileName: model.fileName };
    },
  });

  /* --------------------------- HTTP routes --------------------------- */

  function authGate(handler) {
    return (req, res) => {
      let connection;
      try { connection = ctx.connection ?? (typeof ctx.get === 'function' ? ctx.get('connection') : undefined); } catch { connection = undefined; }
      const reject = connection && connection.requestRejection;
      if (typeof reject === 'function') {
        let rejection;
        try { rejection = reject.call(connection, req); } catch { rejection = 403; }
        if (rejection !== undefined && rejection !== null) {
          res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
          return;
        }
      } else if (connection !== undefined) {
        // 旧版无 requestRejection：保守拒绝，避免战斗日志被同网段任意网页读取。
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      Promise.resolve().then(() => handler(req, res)).catch((e) => {
        try { if (!res.headersSent) fail(res, 500, e && e.message ? e.message : e); else res.end(); } catch { /* ignore */ }
      });
    };
  }

  function query(req) {
    try { return new URL(req.url || '/', 'http://localhost').searchParams; } catch { return new URLSearchParams(); }
  }

  const routes = [
    {
    path: `${API}/health`, handler: (_req, res) => sendJson(res, 200, { ok: true, name, version: VERSION, api: API }),
    },
    {
      path: `${API}/logs`, handler: (_req, res) => {
        const listing = listAll();
        sendJson(res, 200, { ok: true, ...listing });
      },
    },
    {
      path: `${API}/logs/pick`, handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' });
        if (pickerBusy) return sendJson(res, 409, { ok: false, error: '已经打开了一个文件选择框，请先完成或取消它' });
        pickerBusy = true;
        try {
          const latest = listAll().files[0];
          const result = await chooseLogFileDialog(latest && latest.dir ? latest.dir : '');
          if (result.unsupported) {
            sendJson(res, 200, { ok: true, unsupported: true, message: '当前系统不支持调用文件选择框，请直接把日志的完整路径粘贴到下方输入框。' });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
        } catch (e) {
          sendJson(res, 503, { ok: false, error: e && e.message ? e.message : String(e) });
        } finally { pickerBusy = false; }
      },
    },
    {
      path: `${API}/logs/manual`, handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' });
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, { ok: true, ...addManualFile(body.path) });
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
        }
      },
    },
    {
      path: `${API}/logs/manual/remove`, handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '仅支持 POST' });
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, { ok: true, ...removeManualFile(body.path) });
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
        }
      },
    },
    {
      path: `${API}/summary`, handler: async (req, res) => {
        const q = query(req);
        const model = await ensureModel(q.get('file'));
        const seg = segIdOf(model, q.get('seg'));
        const metric = ['damage', 'heal', 'taken'].includes(q.get('metric')) ? q.get('metric') : 'damage';
        const top = Math.min(25, Math.max(1, Number(q.get('top')) || 12));
        sendJson(res, 200, attachSummaryProfiles(buildFocusSummary(model, seg, metric, top, q.get('from'), q.get('to'), q.get('focus') || 'all'), model));
        // Kick off the log-wide WCL ranking job in the background; never block
        // the summary response on network work.
        try { triggerLogRankJob(buildLogRankContext(model)); } catch { /* best effort */ }
      },
    },
    {
      path: `${API}/player`, handler: async (req, res) => {
        const q = query(req);
        const model = await ensureModel(q.get('file'));
        const seg = segIdOf(model, q.get('seg'));
        const p = resolvePlayer(model, seg, q.get('guid') || q.get('player'));
        const metric = ['damage', 'heal', 'taken'].includes(q.get('metric')) ? q.get('metric') : 'damage';
        const detail = buildPlayer(model, seg, p.guid, metric, q.get('from'), q.get('to'));
        const cp = canonicalProfiles(model).get(p.guid);
        sendJson(res, 200, { ...detail, profile: publicProfile(cp) });
      },
    },
    {
      path: `${API}/events`, handler: async (req, res) => {
        const q = query(req);
        const model = await ensureModel(q.get('file'));
        const seg = segIdOf(model, q.get('seg'));
        const from = q.get('from'); const to = q.get('to');
        const win = resolveWindow(model.segments[seg], from, to);
        const events = matchEvents(model, seg, { type: q.get('type') || 'all', player: q.get('player') || undefined, q: q.get('q') || undefined, from, to });
        sendJson(res, 200, { ok: true, seg, count: events.length, window: publicWindow(win), events: events.slice(0, 1000) });
      },
    },
    {
      path: `${API}/death`, handler: async (req, res) => {
        const q = query(req);
        const model = await ensureModel(q.get('file'));
        const seg = segIdOf(model, q.get('seg'));
        let guid = null;
        if (q.get('guid')) guid = resolvePlayer(model, seg, q.get('guid')).guid;
        else if (q.get('player')) guid = resolvePlayer(model, seg, q.get('player')).guid;
        const idx = Math.max(0, Math.floor(Number(q.get('index')) || 0));
        sendJson(res, 200, buildDeath(model, seg, idx, guid, q.get('kind') || 'death'));
      },
    },
    {
      path: `${API}/compare`, handler: async (req, res) => {
        const q = query(req);
        const c = await runCompare({
          fileA: q.get('fileA') || undefined, segmentA: q.get('segA') || undefined,
          fileB: q.get('fileB') || undefined, segmentB: q.get('segB') || undefined,
          metric: q.get('metric') || 'damage',
        });
        sendJson(res, 200, c);
      },
    },
    {
      path: `${API}/wcl-estimate`, handler: async (req, res) => {
        const q = query(req);
        const model = await ensureModel(q.get('file'));
        const segId = segIdOf(model, q.get('seg'));
        const seg = model.segments[segId];
        const summary = buildSummary(model, segId, 'damage', 15);
        const logContext = buildLogRankContext(model);
        if (logContext) triggerLogRankJob(logContext);
        const estimate = await estimateWclRanks({
          seg, rows: summary.rows, encounterId: seg.encounterId, encounterName: seg.name,
          windowActive: q.get('from') !== null || q.get('to') !== null,
          force: q.get('force') === '1' || q.get('force') === 'true',
          logFile: model.file, logContext, waitForJob: false,
          canonicalProfiles: canonicalProfiles(model),
        });
        sendJson(res, 200, estimate);
      },
    },
    {
      path: `${API}/wcl-overview`, handler: async (req, res) => {
        const q = query(req);
        const model = await ensureModel(q.get('file'));
        // Read-only with respect to WCL: serves the frozen result, or starts/reports
        // the same log-wide job that /summary already uses. Never blocks on network.
        sendJson(res, 200, { ...buildWclOverview(model), fileName: model.fileName || '' });
      },
    },
    {
      path: `${API}/spell-meta`, handler: (req, res) => {
        const q = query(req);
        const seen = new Set();
        const ids = String(q.get('ids') || '').split(',').map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0 && !seen.has(n) && seen.add(n)).slice(0, 200);
        sendJson(res, 200, { ok: true, ...spellMetaFor(ids) });
      },
    },
  ];

  for (const route of routes) {
    try {
      ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: route.path, handler: authGate(route.handler) }));
    } catch (e) {
      logger.warn?.(`dsh-wowlog: 注册路由 ${route.path} 失败: ${e && e.message ? e.message : e}`);
    }
  }

  for (const tool of tools) {
    try {
      if (ctx.tools && typeof ctx.tools.register === 'function') {
        ctx.effect(() => ctx.tools.register(tool));
      }
    } catch (e) {
      logger.warn?.(`dsh-wowlog: 注册工具 ${tool.name} 失败: ${e && e.message ? e.message : e}`);
    }
  }

  // Resume unfinished log-wide WCL ranking jobs (quota/budget/network waits)
  // from a previous plugin session, and stop timers on plugin dispose.
  try {
    const resumed = resumeWclRankJobs();
    if (resumed) logger.info?.(`dsh-wowlog: resumed ${resumed} WCL ranking job(s)`);
  } catch (e) { logger.warn?.(`dsh-wowlog: resume WCL ranking jobs failed: ${e && e.message ? e.message : e}`); }
  try {
    if (ctx.effect) ctx.effect(() => () => { try { stopWclRankJobs(); } catch { /* ignore */ } });
  } catch { /* ignore */ }

  logger.info?.('dsh-wowlog: API routes + tools registered (wowlog_list / analyze / player / events / death / compare / wcl_estimate)');
}
