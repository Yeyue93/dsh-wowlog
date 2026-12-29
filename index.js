/**
 * dsh-wowlog — host half.
 * Registers same-origin HTTP API for the WowLog workbench + LLM tools
 * for reading and analysing World of Warcraft combat logs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseLog, buildSummary, buildPlayer, buildDeath, buildComparison, listLogFiles, getSegMeta, resolveWindow, publicWindow } from './engine.js';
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

  function listAll() { return listLogFiles(extraDirs); }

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
    lines.push(`团队合计：伤害 ${fmt(s.totals.totalDamage)} / 治疗 ${fmt(s.totals.totalHeal)}（过量 ${fmt(s.totals.overheal)}）/ 承伤 ${fmt(s.totals.totalTaken)} / 阵亡 ${s.totals.deaths} 人次。`);
    if (s.segments.length > 1) {
      lines.push(`发现 ${s.segments.length - 1} 场首领遭遇（#id：名称 时长 结果），用 segment 参数切换；0=全部记录。`);
      lines.push('  ' + s.segments.slice(1).map((g) => `#${g.id} ${g.name} ${clockText(g.durationSec)} ${g.success === 1 ? '击杀' : '失败'}`).join('；').slice(0, 1800));
    }
    lines.push(`\n排行（metric=${s.metric}）：`);
    const key = s.metric === 'heal' ? 'heal' : s.metric === 'taken' ? 'taken' : 'damage';
    if (!s.rows.length) lines.push('（该段没有可归属到玩家的数据）');
    s.rows.slice(0, 25).forEach((r, i) => {
      const main = s.metric === 'heal' ? `${fmt(r.heal)} 治疗，HPS ${fmt(r.hps)}，过量 ${fmt(r.overheal)}` : s.metric === 'taken' ? `${fmt(r.taken)} 承伤，DTPS ${fmt(r.dtps)}` : `${fmt(r.damage)} 伤害，DPS ${fmt(r.dps)}`;
      lines.push(`${String(i + 1).padStart(2)}. ${r.name}  ${main}；HPS ${fmt(r.hps)}；阵亡 ${r.deaths}；暴击率 ${r.critPct}%；打断 ${r.interrupts}；驱散 ${r.dispels}`);
    });
    lines.push('\n团队伤害技能构成：' + s.abilities.damage.slice(0, Math.max(5, Math.min(10, s.abilities.damage.length))).map((a) => `${a.name} ${fmt(a.total)}(${a.pct}%)`).join('、'));
    if (s.abilities.heal.length) lines.push('团队治疗技能构成：' + s.abilities.heal.slice(0, 8).map((a) => `${a.name} ${fmt(a.total)}(${a.pct}%)`).join('、'));
    if (s.deaths.length) lines.push('阵亡时间线：' + s.deaths.slice(0, 15).map((d) => `+${clockText(d.rel)} ${d.name}`).join('；'));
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
    lines.push(`承伤 ${fmt(p.taken)}（DTPS ${fmt(p.dtps)}，最高一击 ${fmt(d.takenMax)}）；阵亡 ${p.deaths}；打断 ${p.interrupts}；驱散 ${p.dispels}；施法成功 ${p.casts} 次；活跃时长 ${p.activeSec}s`);
    const section = (title, arr, n = 10) => {
      lines.push('\n## ' + title);
      if (!arr.length) { lines.push('（无）'); return; }
      arr.slice(0, n).forEach((a, i) => lines.push(`${i + 1}. ${a.name}  ${fmt(a.total)} (${a.pct}%)  命中 ${a.hits}  暴击 ${a.critPct ?? 0}%  平均 ${fmt(a.avg ?? 0)}  最高 ${fmt(a.max ?? 0)}`));
    };
    section('伤害技能构成', d.damage, 12);
    section('治疗技能构成', d.heal, 10);
    section('承伤构成', d.taken, 10);
    lines.push('\n## 施法成功次数'); lines.push(d.casts.slice(0, 12).map((c) => `${c.name} ${c.casts}`).join('、') || '（无）');
    lines.push('\n## 光环覆盖（目标为玩家，按战斗时长占比）');
    const buffs = d.auras.filter((a) => a.type === 'BUFF'); const debuffs = d.auras.filter((a) => a.type !== 'BUFF');
    lines.push('BUFF: ' + (buffs.slice(0, 15).map((a) => `${a.name} ${a.pct}%(${a.uptimeSec}s/${a.apps}次)`).join('、') || '（无）'));
    lines.push('DEBUFF: ' + (debuffs.slice(0, 12).map((a) => `${a.name} ${a.pct}%(${a.uptimeSec}s/${a.apps}次)`).join('、') || '（无）'));
    if (d.interruptAb.length) lines.push('\n打断目标：' + d.interruptAb.map((x) => `${x.name}×${x.count}`).join('、'));
    if (d.dispelAb.length) lines.push('驱散效果：' + d.dispelAb.map((x) => `${x.name}×${x.count}`).join('、'));
    if (d.events.length) {
      lines.push('\n## 相关关键事件');
      d.events.slice(-20).forEach((e) => lines.push(`+${clockText(e.rel)} [${e.clock}] ${e.type === 'death' ? `${e.srcName} 阵亡` : e.type === 'interrupt' ? `${e.srcName} 用 ${e.by} 打断 ${e.dstName} 的 ${e.spell}` : e.type === 'dispel' ? `${e.srcName} 用 ${e.by} 驱散 ${e.dstName} 的 ${e.spell}` : `${e.type} ${e.name || ''}`}`));
    }
    return lines.join('\n');
  }

  function renderDeathText(d) {
    const r = d.recap; const lines = [];
    lines.push(`# 阵亡回放：${d.death.name} · ${d.seg.isEncounter ? 'Boss战' : '全部记录'} #${d.seg.id}「${d.seg.name}」`);
    lines.push(`第 ${d.index + 1}/${d.total} 次阵亡（${d.scope === 'player' ? '该玩家' : '本段'}），死于战斗第 ${clockText(d.death.rel)} / ${d.death.clock}。回放窗口：死亡前 ${r.windowSec}s（实际覆盖 ${r.actualSec}s）。`);
    if (r.killingBlow) {
      const k = r.killingBlow;
      lines.push(`致命一击（死亡前最后一条承伤）：${k.srcName || '未知来源'} 的「${k.spell}」 ${fmt(k.amount)}${k.crit ? '（暴击）' : ''}，发生于 ${Math.abs(k.rel).toFixed(1)} 秒前。`);
    } else {
      lines.push('致命一击：死亡前 15 秒内没有直接承伤记录（可能死于无来源/环境伤害，或日志缺字段）。');
    }
    if (r.lastHeal) {
      const l = r.lastHeal;
      lines.push(`最后一次受到治疗：${l.srcName || '未知治疗者'} 的「${l.spell}」 +${fmt(l.amount)}${l.overheal ? `（过量 ${fmt(l.overheal)}）` : ''}，发生于 ${Math.abs(l.rel).toFixed(1)} 秒前。`);
    } else {
      lines.push('最后治疗：死亡前 15 秒内未受到直接治疗。');
    }
    lines.push(`\n死亡前 ${r.windowSec}s 合计：承伤 ${fmt(r.taken.total)}（${r.taken.hits} 次） / 受疗 ${fmt(r.healing.total)}（${r.healing.hits} 次，过量 ${fmt(r.healing.overheal)}） / 施法 ${r.casts.length} 次。`);
    const section = (title, arr) => {
      lines.push('\n## ' + title);
      if (!arr.length) { lines.push('（无）'); return; }
      arr.slice(0, 10).forEach((a, i) => lines.push(`${i + 1}. ${a.spell}  ${fmt(a.total)} (${a.pct}%)  命中 ${a.hits}  最高 ${fmt(a.max)}`));
    };
    section('承伤构成（按技能）', r.taken.abilities);
    section('受疗构成（按来源）', r.healing.abilities);
    if (r.casts.length) lines.push('\n## 死亡前施法\n' + r.casts.map((c) => `${Math.abs(c.rel).toFixed(1)}s前 ${c.spell}`).join('、'));
    lines.push('\n## 时间线（死亡前 → 由早到晚）');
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
    description: '列出本机找到的《魔兽世界》战斗日志文件（WoWCombatLog*.txt），按修改时间倒序。用于开始分析前确认有哪些日志。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, dirs: { type: 'array', items: { type: 'string' } }, files: { type: 'array', items: { type: 'object' } } } },
      render: (_a, v) => [{ type: 'text', text: v.text || '' }],
    },
    async execute() {
      const { dirs, files } = listAll();
      const lines = ['扫描目录：', ...(dirs.length ? dirs.map((d) => '  ' + d) : ['  （无）']), '', `找到 ${files.length} 个日志：`];
      files.slice(0, 30).forEach((f, i) => lines.push(`${i + 1}. ${f.name}  ${(f.size / 1048576).toFixed(1)}MB  修改 ${f.mtimeText}  ${f.path}`));
      return { ok: true, dirs, files, text: lines.join('\n') };
    },
  });

  tools.push({
    name: 'wowlog_analyze',
    description: '解析并分析 WoW 战斗日志，输出 WCL 风格的团队概览：分段（Boss 遭遇）、伤害/治疗/承伤排行与百分比、DPS/HPS、阵亡、打断驱散、技能构成。支持从某个时间窗（from/to，秒，相对战斗段开始）拉取分段数据：只统计选区内事件，DPS/HPS/DTPS 按选区时长计算。默认分析最新日志的最新一场 Boss 战；也支持 metric=heal/taken 与 segment=0（全部记录）。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file: { type: 'string', description: '日志路径；省略时用最新日志' },
        segment: { type: 'string', description: '#id / "all" / "auto"（默认最新 Boss 战；无遭遇战则全部记录）' },
        metric: { type: 'string', enum: ['damage', 'heal', 'taken'], description: '排行指标（默认 damage）' },
        top: { type: 'integer', minimum: 1, maximum: 25, description: '技能构成显示条数（默认 10）' },
        from: { type: 'number', minimum: 0, description: '可选：时间窗起点（秒，相对该战斗段开始，如 60 或 60.5）；省略为 0' },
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
      const metric = ['damage', 'heal', 'taken'].includes(args?.metric) ? args.metric : 'damage';
      const s = attachSummaryProfiles(buildSummary(model, segId, metric, Math.min(25, Math.max(1, Number(args?.top) || 10)), args?.from, args?.to), model);
      return { ok: true, text: renderSummaryText(s), segId, fileName: s.fileName, rows: s.rows.slice(0, 15), totals: s.totals, segments: s.segments, window: s.window, timeline: s.timeline };
    },
  });

  tools.push({
    name: 'wowlog_player',
    description: '分析某场 Boss 战/全部记录中一个玩家的细节：伤害与治疗技能构成、承伤、暴击/平均/最高、施法次数、BUFF/DEBUFF 覆盖率、打断驱散目标与相关关键事件。支持 from/to 秒级时间窗（相对战斗段开始）只统计选区，DPS/HPS/DTPS 与图表按选区重算。player 可传角色名的一部分或 GUID。',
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
    description: '按条件查询一场战斗中的关键事件时间线（阵亡、打断、驱散、首领开始/结束）。可按 type、player、关键词 q、以及 from/to 秒级时间窗（相对战斗段开始）过滤；返回相对秒数与时钟时间。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file: { type: 'string' }, segment: { type: 'string' },
        type: { type: 'string', enum: ['all', 'death', 'interrupt', 'dispel', 'encounter_start', 'encounter_end'], description: '事件类型（默认 all）' },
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
      const label = { death: '阵亡', interrupt: '打断', dispel: '驱散', encounter_start: '首领战开始', encounter_end: '首领战结束' };
      const lines = list.slice(0, limit).map((e) => {
        if (e.type === 'death') return `[+${clockText(e.rel)} ${e.clock}] 阵亡 ${e.srcName}`;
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
    description: '阵亡回放：还原一名玩家死亡前 15 秒的最后一击、承伤构成、受到的治疗、施法，以及可逐事件回放的伤害/治疗/施法时间线。player 可省略，此时列出该段所有阵亡供进一步指定。death 是该玩家（或全段）第几次阵亡，从 1 开始，默认 1。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        player: { type: 'string', description: '角色名（支持唯一子串）或 GUID；省略时返回本段阵亡名单概览' },
        file: { type: 'string', description: '日志路径；省略用最新日志' },
        segment: { type: 'string', description: '#id / "all" / "auto"' },
        death: { type: 'integer', minimum: 1, maximum: 500, description: '第几次阵亡（从 1 开始，默认 1；指定 player 时按该玩家计数）' },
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
      if (!args?.player) {
        const sg = model.segments[segId];
        const list = sg.deaths.slice().sort((a, b) => a.t - b.t);
        const start = sg.start ?? 0;
        const lines = [`# 阵亡名单：${sg.isEncounter ? 'Boss战' : '全部记录'} #${segId}「${sg.name}」共 ${list.length} 人次`];
        list.forEach((d, i) => lines.push(`${i + 1}. ${clockText((d.t - start) / 1000)} ${d.name}${d.recap && d.recap.killingBlow ? `  最后承伤：${d.recap.killingBlow.srcName || '?'}「${d.recap.killingBlow.spell}」${fmt(d.recap.killingBlow.amount)}` : ''}`));
        if (!list.length) lines.push('（本段没有阵亡记录）');
        lines.push('用 player 指定角色名即可回放该玩家的阵亡。');
        return { ok: true, segId, count: list.length, text: lines.join('\n') };
      }
      const p = resolvePlayer(model, segId, args.player);
      const d = buildDeath(model, segId, order, p.guid);
      return { ok: true, text: renderDeathText(d), death: d };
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
      path: `${API}/summary`, handler: async (req, res) => {
        const q = query(req);
        const model = await ensureModel(q.get('file'));
        const seg = segIdOf(model, q.get('seg'));
        const metric = ['damage', 'heal', 'taken'].includes(q.get('metric')) ? q.get('metric') : 'damage';
        const top = Math.min(25, Math.max(1, Number(q.get('top')) || 12));
        sendJson(res, 200, attachSummaryProfiles(buildSummary(model, seg, metric, top, q.get('from'), q.get('to')), model));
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
        sendJson(res, 200, buildDeath(model, seg, idx, guid));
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
