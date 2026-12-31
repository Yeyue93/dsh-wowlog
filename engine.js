/**
 * dsh-wowlog engine — 魔兽世界战斗日志解析与 WCL 风格聚合。
 * 面向《魔兽世界：无限》(WoW: Forever) 使用的 Retail 22 高级战斗日志格式。
 * 不依赖引擎版本硬编码：支持零售高级日志 v22（BUILD 1.x / 12.x），其他版本给出提示。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { inferPlayerClass } from './wcl.js';

/* ----------------------------- 基础工具 ----------------------------- */

/** 引号 / 括号深度感知的 CSV 切分（COMBATANT_INFO 的嵌套括号也能保持为一个字段）。 */
export function splitTop(s) {
  const out = [];
  let cur = '';
  let q = false;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      if (q && s[i + 1] === '"') { cur += '""'; i++; } else q = !q;
      cur += c;
      continue;
    }
    if (!q) {
      if (c === '[' || c === '(') depth++;
      else if (c === ']' || c === ')') depth = Math.max(0, depth - 1);
      else if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

function unquote(v) {
  if (typeof v !== 'string') return String(v ?? '');
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    return v.slice(1, -1).replace(/""/g, '"');
  }
  return v;
}
function num(v, d = 0) {
  if (v === undefined || v === null || v === 'nil' || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function boolish(v) {
  return v !== undefined && v !== null && v !== 'nil' && v !== '' && v !== '0' && v !== 'false';
}
function isPlayer(g) { return typeof g === 'string' && g.startsWith('Player-'); }

const DAMAGE_TYPES = new Set([
  'SPELL_DAMAGE', 'SPELL_PERIODIC_DAMAGE', 'RANGE_DAMAGE', 'SPELL_BUILDING_DAMAGE',
  'DAMAGE_SHIELD', 'DAMAGE_SPLIT', 'SPELL_DAMAGE_SUPPORT', 'SPELL_PERIODIC_DAMAGE_SUPPORT',
]);
const HEAL_TYPES = new Set(['SPELL_HEAL', 'SPELL_PERIODIC_HEAL', 'SPELL_HEAL_SUPPORT', 'SPELL_PERIODIC_HEAL_SUPPORT']);
const AURA_APPLY_TYPES = new Set(['SPELL_AURA_APPLIED', 'SPELL_AURA_APPLIED_DOSE', 'SPELL_AURA_REFRESH']);
const AURA_REMOVE_TYPES = new Set(['SPELL_AURA_REMOVED']);
const CAST_TYPES = new Set(['SPELL_CAST_SUCCESS']);
const DEATH_WINDOW_MS = 15000;
const RECENT_MAX = 300;
// 原始时间窗事件索引（只存窗口分析需要的紧凑字段，全日志仅一份，不随遭遇战复制）
const EV_DAMAGE = 0;
const EV_HEAL = 1;
const EV_AURA = 2;
const EV_CAST = 3;
const EV_INTERRUPT = 4;
const EV_DISPEL = 5;
const EV_DEATH = 6;
const EV_ABSORB = 7;
const EV_RESURRECT = 8;
const FEIGN_RESUME_GRACE_MS = 500;
const RESURRECTION_AURAS = new Set([20707, 20764, 20765, 20772, 20748, 20777, 10881, 2006, 2008, 20484]);
const RESURRECTION_AURA_RE = /复活|复生|重生|还魂|先祖之魂|灵魂石|救赎/;
const RELEVANT_TYPES = new Set([
  ...DAMAGE_TYPES, ...HEAL_TYPES, ...AURA_APPLY_TYPES, ...AURA_REMOVE_TYPES, ...CAST_TYPES,
  'SWING_DAMAGE', 'SWING_MISSED', 'SPELL_MISSED', 'SPELL_PERIODIC_MISSED',
  'SPELL_INTERRUPT', 'SPELL_DISPEL', 'SPELL_DISPEL_FAILED', 'UNIT_DIED',
  'ENCOUNTER_START', 'ENCOUNTER_END', 'SPELL_ENERGIZE', 'SPELL_PERIODIC_ENERGIZE',
  'SPELL_RESURRECT', 'SPELL_SUMMON', 'SPELL_CAST_FAILED', 'SPELL_CAST_START',
  'SPELL_ABSORBED',
]);

/* ----------------------------- 模型结构 ----------------------------- */

function newPlayer(guid, name) {
  return {
    guid, name: name || '',
    damage: 0, damageHits: 0, damageCrits: 0, maxHit: 0, damageOverkill: 0,
    heal: 0, healOver: 0, healHits: 0, healCrits: 0, healRaw: 0, absorbed: 0,
    taken: 0, takenHits: 0, takenMax: 0, takenAbsorbed: 0,
    deaths: 0, feignDeaths: 0, interrupts: 0, dispels: 0, casts: 0,
    first: Infinity, last: -Infinity,
    dmgBySec: Object.create(null), healBySec: Object.create(null), takenBySec: Object.create(null),
    dmgAb: new Map(), healAb: new Map(), takenAb: new Map(),
    dmgTargets: new Map(), healTargets: new Map(),
    castAb: new Map(), interruptAb: new Map(), dispelAb: new Map(),
    auras: new Map(), auraActive: new Map(),
  };
}

function newSegment(id, init) {
  return {
    id, isEncounter: false, name: '全部记录', encounterId: null, difficulty: null, groupSize: null,
    instanceId: null, start: null, end: null, success: null, durationMs: null,
    players: new Map(), deaths: [], keyEvents: [], encounterIds: [],
    recent: new Map(),
    rawEvents: [],
    ...init,
  };
}

function ensurePlayer(model, seg, guid, name) {
  if (!isPlayer(guid)) return null;
  let p = seg.players.get(guid);
  if (!p) {
    p = newPlayer(guid, name);
    seg.players.set(guid, p);
  } else if (name && !p.name) p.name = name;
  return p;
}

function registerGlobal(model, guid, name) {
  if (!isPlayer(guid)) return;
  const existing = model.players.get(guid);
  if (!existing) model.players.set(guid, { guid, name: name || '' });
  else if (!existing.name && name) existing.name = name;
}

// 宠物/图腾的伤害和治疗记在主人名下。优先用事件里的 owner 字段，其次查 SPELL_SUMMON 建立的关系。
function resolveActor(model, guid, ownerHint) {
  if (isPlayer(guid)) return guid;
  if (isPlayer(ownerHint)) return ownerHint;
  const owner = model.owners && model.owners.get(guid);
  return isPlayer(owner) ? owner : '';
}

// 宠物/图腾事件的来源名是宠物名，不能拿来给主人建档，否则主人会一直显示成宠物名。
// 非玩家来源归因到主人时只用已知的角色名；暂时不知道就留空，等主人的真实事件到达后补全。
function resolvedActorName(model, actor, rawGuid, rawName) {
  if (!actor) return '';
  if (actor !== rawGuid) return (model.players.get(actor) && model.players.get(actor).name) || '';
  return rawName || '';
}

function touch(p, t) {
  if (t < p.first) p.first = t;
  if (t > p.last) p.last = t;
}

function addAbility(map, id, name, amount, extra) {
  const key = String(id);
  let a = map.get(key);
  if (!a) {
    a = { id: num(id), name: name || '未知', total: 0, hits: 0, crits: 0, max: 0, over: 0 };
    map.set(key, a);
  }
  if (name && (!a.name || a.name === '未知')) a.name = name;
  a.total += amount;
  a.hits += 1;
  if (extra) {
    if (extra.crit) a.crits += 1;
    if (amount > a.max) a.max = amount;
    if (extra.over) a.over += extra.over;
  }
}

// 输出/治疗去向：与伤害、治疗和护盾吸收共用同一批已核定事件，只在完整记录和窗口重算时累加。
function addTarget(map, key, name, amount) {
  if (!(amount > 0)) return;
  const k = String(key || name || '未知目标');
  let t = map.get(k);
  if (!t) {
    t = { guid: key || '', name: name || key || '未知目标', total: 0, hits: 0 };
    map.set(k, t);
  } else if (name && (!t.name || t.name === '未知目标')) t.name = name;
  t.total += amount;
  t.hits += 1;
}

function keyEvent(seg, ev) {
  // 关键事件用于时间线展示；单段最多保留 2500 条，避免超大日志内存膨胀。
  if (seg.keyEvents.length < 2500) seg.keyEvents.push(ev);
}

/* ------------------------- 死亡回放：最近 15 秒滚动记录 ------------------------- */

function rememberRecent(seg, guid, kind, entry) {
  if (!isPlayer(guid)) return;
  let r = seg.recent.get(guid);
  if (!r) { r = { taken: [], heals: [], casts: [] }; seg.recent.set(guid, r); }
  const arr = r[kind];
  const cutoff = entry.t - DEATH_WINDOW_MS;
  while (arr.length && arr[0].t < cutoff) arr.shift();
  arr.push(entry);
  if (arr.length > RECENT_MAX) arr.shift();
}

function slimHistoryAbilities(list) {
  const total = list.reduce((s, e) => s + (e.amount || 0), 0);
  const map = new Map();
  for (const e of list) {
    const key = e.spellId + '|' + e.spell;
    let a = map.get(key);
    if (!a) { a = { spellId: e.spellId, spell: e.spell, total: 0, hits: 0, max: 0 }; map.set(key, a); }
    a.total += (e.amount || 0);
    a.hits += 1;
    if ((e.amount || 0) > a.max) a.max = e.amount || 0;
  }
  return [...map.values()].map((a) => ({
    spellId: a.spellId, spell: a.spell, total: Math.round(a.total), hits: a.hits, max: Math.round(a.max),
    pct: total > 0 ? Math.round((a.total / total) * 1000) / 10 : 0,
  })).sort((x, y) => y.total - x.total);
}

function makeDeathRecap(seg, guid, deathT) {
  const r = seg.recent.get(guid) || { taken: [], heals: [], casts: [] };
  const fromT = deathT - DEATH_WINDOW_MS;
  const taken = r.taken.filter((e) => e.t >= fromT && e.t <= deathT);
  const heals = r.heals.filter((e) => e.t >= fromT && e.t <= deathT);
  const casts = r.casts.filter((e) => e.t >= fromT && e.t <= deathT);
  const timeline = [];
  for (const e of taken) timeline.push({ ...e, kind: 'damage' });
  for (const e of heals) timeline.push({ ...e, kind: 'heal' });
  for (const e of casts) timeline.push({ ...e, kind: 'cast' });
  timeline.sort((a, b) => a.t - b.t);
  const earliest = timeline.length ? timeline[0].t : deathT;
  return {
    windowMs: DEATH_WINDOW_MS,
    fromT, toT: deathT,
    actualMs: Math.max(0, deathT - earliest),
    killingBlow: taken.length ? taken[taken.length - 1] : null,
    lastHeal: heals.length ? heals[heals.length - 1] : null,
    taken: { total: Math.round(taken.reduce((s, e) => s + (e.amount || 0), 0)), hits: taken.length, abilities: slimHistoryAbilities(taken) },
    healing: { total: Math.round(heals.reduce((s, e) => s + (e.amount || 0), 0)), hits: heals.length, overheal: Math.round(heals.reduce((s, e) => s + (e.overheal || 0), 0)), abilities: slimHistoryAbilities(heals) },
    casts: casts.map((e) => ({ t: e.t, spellId: e.spellId, spell: e.spell })),
    timeline: timeline.slice(-200),
  };
}

/* ----------------------------- 日志解析 ----------------------------- */

export async function parseLog(filePath, opts = {}) {
  const stat = await fs.promises.stat(filePath);
  const t0 = Date.now();
  const model = {
    file: filePath,
    fileName: path.basename(filePath),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    header: null,
    startTime: null,
    endTime: null,
    totalLines: 0,
    eventCount: 0,
    linesByType: Object.create(null),
    players: new Map(),
    owners: new Map(),
    segments: [],
    warnings: [],
    loadMs: 0,
  };
  const allSeg = newSegment(0, { name: '全部记录', start: null, end: null });
  model.segments.push(allSeg);
  let current = null;
  let currentDateKey = '';
  let dayBase = 0;
  let deathSeq = 0;

  const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1 << 20 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  const total = stat.size;
  let readBytes = 0;

  function parseTimestamp(line) {
    // "12/22/2026 20:33:25.4478  EVENT,..."
    const dateKey = line.slice(0, 10);
    if (dateKey !== currentDateKey) {
      currentDateKey = dateKey;
      const [m, d, y] = dateKey.split('/').map(Number);
      dayBase = Date.UTC(y, (m || 1) - 1, d || 1);
    }
    const h = Number(line.slice(11, 13));
    const mi = Number(line.slice(14, 16));
    const s = Number(line.slice(17, 19));
    // 时间戳的 4 位小数是“秒的万分位”（.7368 秒 = 736.8ms），不是毫秒整数。
    const frac = Number(line.slice(20, 24)) / 10;
    return dayBase + h * 3600000 + mi * 60000 + s * 1000 + frac;
  }

  const isEncounterType = (type) => type === 'ENCOUNTER_START' || type === 'ENCOUNTER_END';

  function addKeyEventTo(segs, ev) {
    for (const seg of segs) keyEvent(seg, ev);
  }

  for await (const line of rl) {
    model.totalLines++;
    if (line.length < 28) continue;
    // 日志列：0-9 日期，10 空格，11-23 时间，24/25 两个空格，26 起为事件 CSV。
    const comma = line.indexOf(',', 26);
    if (comma < 0) continue;
    const type = line.slice(26, comma);
    model.linesByType[type] = (model.linesByType[type] || 0) + 1;
    // 头部信息
    if (type === 'COMBAT_LOG_VERSION') {
      const hf = splitTop(line.slice(26));
      model.header = { raw: line, version: num(hf[1]), advancedEnabled: num(hf[3]), build: hf[5] || '', projectId: hf[7] || '' };
      if (model.header.advancedEnabled !== 1) model.warnings.push('日志头显示 ADVANCED_LOG_ENABLED != 1：请在游戏内输入 /combatlog 开启高级战斗日志后再记录。');
      continue;
    }
    if (!RELEVANT_TYPES.has(type)) {
      if (!isEncounterType(type)) continue;
    }
    const t = parseTimestamp(line);
    if (model.startTime === null || t < model.startTime) model.startTime = t;
    if (model.endTime === null || t > model.endTime) model.endTime = t;
    if (allSeg.start === null) allSeg.start = t;
    allSeg.end = t;
    if (current) { if (current.start === null) current.start = t; current.end = t; }
    model.eventCount++;

    const f = splitTop(line.slice(26));
    const segs = current ? [allSeg, current] : [allSeg];

    // ---- 遭遇战边界 ----
    if (type === 'ENCOUNTER_START') {
      const name = unquote(f[2] || '未知首领');
      if (current) closeEncounter(model, current, t, null);
      const seg = newSegment(model.segments.length, {
        isEncounter: true, name: unquote(f[2] || '未知遭遇'), encounterId: num(f[1]),
        difficulty: num(f[3]), groupSize: num(f[4]), instanceId: num(f[5]), start: t, end: t,
      });
      seg.encounterIds.push(seg.encounterId);
      model.segments.push(seg);
      current = seg;
      addKeyEventTo([allSeg, seg], { t, type: 'encounter_start', name, encounterId: seg.encounterId });
      continue;
    }
    if (type === 'ENCOUNTER_END') {
      const encId = num(f[1]);
      const name = unquote(f[2] || '未知遭遇');
      if (current && current.encounterId === encId) {
        closeEncounter(model, current, t, num(f[5]), num(f[6]));
        addKeyEventTo([allSeg, current], { t, type: 'encounter_end', name, encounterId: encId, success: num(f[5]) });
        current = null;
      } else {
        // 没有匹配的 START：仅记录关键事件
        const ev = { t, type: 'encounter_end', name, encounterId: encId, success: num(f[5]) };
        addKeyEventTo([allSeg], ev);
      }
      continue;
    }

    // ---- 召唤关系（宠物 / 图腾 / 仆从归因到主人）----
    if (type === 'SPELL_SUMMON') {
      const summoner = f[1];
      const summoned = f[5];
      if (summoned) {
        const owner = resolveActor(model, summoner, '');
        if (owner) model.owners.set(summoned, owner);
      }
      if (isPlayer(summoner)) registerGlobal(model, summoner, unquote(f[2]));
      continue;
    }

    // 快速跳过完全无关的类型（保持 RELEVANT 白名单精简）
    // ---- 伤害 ----
    if (DAMAGE_TYPES.has(type) || type === 'SWING_DAMAGE') {
      const isSwing = type === 'SWING_DAMAGE';
      // SPELL_DAMAGE_SUPPORT 等“支援伤害”：与 SPELL_DAMAGE 相同的 spell+adv+suffix 布局，suffix 第 11 位是支援者 GUID。
      const spellId = isSwing ? 0 : num(f[9]);
      const spellName = isSwing ? '近战攻击' : unquote(f[10]);
      const advancedBase = isSwing ? 9 : 12;
      const suffixBase = advancedBase + 19;
      if (f.length <= suffixBase + 7) continue;
      const amount = num(f[suffixBase]);
      const rawAmount = num(f[suffixBase + 1]);
      const overkill = num(f[suffixBase + 2]);
      const crit = boolish(f[suffixBase + 7]);
      const srcGuid = f[1];
      const dstGuid = f[5];
      const srcName = unquote(f[2]);
      const dstName = unquote(f[6]);
      const ownerHint = f[advancedBase + 1];
      const actor = resolveActor(model, srcGuid, ownerHint);
      const actorName = resolvedActorName(model, actor, srcGuid, srcName);
      // 只有玩家本人施放时才用其名字登记；宠物名不能覆盖主人的角色名。
      if (isPlayer(srcGuid)) registerGlobal(model, srcGuid, srcName);
      else if (actor && actorName) registerGlobal(model, actor, actorName);
      registerGlobal(model, dstGuid, dstName);
      const abName = isSwing ? '近战攻击' : spellName || '未知技能';
      // WCL 的造成伤害只统计对敌方目标的有效伤害；玩家打玩家/自己仍计入承伤，但不计入输出。
      const enemyHit = !isPlayer(dstGuid);
      // overkill 的 -1 是“无过量”的哨兵值，不能当负过量扣掉。
      const effective = Math.max(0, amount - Math.max(0, overkill));
      const dealsDamage = isPlayer(actor) && enemyHit;
      if (isPlayer(dstGuid) || dealsDamage) {
        allSeg.rawEvents.push({
          t, k: EV_DAMAGE,
          src: dealsDamage ? actor : '',
          dst: isPlayer(dstGuid) ? dstGuid : '',
          tgid: dstGuid || '', tname: dstName || '',
          id: isSwing ? 'swing' : spellId,
          n: abName, a: effective, c: crit ? 1 : 0, o: Math.max(0, overkill),
        });
      }
      for (const seg of segs) {
        if (dealsDamage) {
          const p = ensurePlayer(model, seg, actor, actorName);
          p.damage += effective;
          p.damageHits += 1;
          if (crit) p.damageCrits += 1;
          if (effective > p.maxHit) p.maxHit = effective;
          p.damageOverkill += Math.max(0, overkill);
          touch(p, t);
          const sec = Math.max(0, Math.floor((t - (seg.start ?? t)) / 1000));
          p.dmgBySec[sec] = (p.dmgBySec[sec] || 0) + effective;
          addAbility(p.dmgAb, isSwing ? 'swing' : spellId, abName, effective, { crit, over: Math.max(0, overkill) });
          addTarget(p.dmgTargets, dstGuid || dstName, dstName, effective);
        }
        if (isPlayer(dstGuid)) {
          const tp = ensurePlayer(model, seg, dstGuid, dstName);
          tp.taken += effective; tp.takenHits += 1;
          if (effective > tp.takenMax) tp.takenMax = effective;
          touch(tp, t);
          const sec = Math.max(0, Math.floor((t - (seg.start ?? t)) / 1000));
          tp.takenBySec[sec] = (tp.takenBySec[sec] || 0) + effective;
          addAbility(tp.takenAb, isSwing ? 'swing' : spellId, abName, effective, null);
          rememberRecent(seg, dstGuid, 'taken', { t, spellId: isSwing ? 0 : spellId, spell: abName, amount: effective, crit, srcName: actorName });
        }
      }
      continue;
    }

    // ---- 治疗 ----
    if (HEAL_TYPES.has(type)) {
      const spellId = num(f[9]);
      const spellName = unquote(f[10]);
      const suffixBase = 31;
      if (f.length < 36) continue;
      const amount = num(f[31]);
      const raw = num(f[32]);
      const over = Math.max(0, num(f[33]));
      const crit = boolish(f[35]);
      const srcGuid = f[1]; const dstGuid = f[5]; const srcName = unquote(f[2]); const dstName = unquote(f[6]);
      if (isPlayer(srcGuid)) registerGlobal(model, srcGuid, srcName);
      registerGlobal(model, dstGuid, dstName);
      const actor = resolveActor(model, srcGuid, f[13]);
      const actorName = resolvedActorName(model, actor, srcGuid, srcName);
      if (!isPlayer(srcGuid) && actor && actorName) registerGlobal(model, actor, actorName);
      const abName = spellName || '未知治疗';
      // 高级日志的 amount 含过量，有效治疗 = amount - overheal；WCL 过量占比以有效治疗为分母。
      const effective = Math.max(0, amount - over);
      for (const seg of segs) {
        if (isPlayer(dstGuid)) {
          rememberRecent(seg, dstGuid, 'heals', { t, spellId, spell: abName, amount: effective, overheal: over, crit, srcName: actorName });
        }
      }
      if (!isPlayer(actor)) continue;
      allSeg.rawEvents.push({
        t, k: EV_HEAL, src: actor, id: spellId, n: abName, a: effective, r: raw, o: over, c: crit ? 1 : 0,
        tgid: dstGuid || '', tname: dstName || '',
      });
      for (const seg of segs) {
        const p = ensurePlayer(model, seg, actor, actorName);
        p.heal += effective; p.healRaw += raw; p.healOver += over; p.healHits += 1;
        if (crit) p.healCrits += 1;
        touch(p, t);
        const sec = Math.max(0, Math.floor((t - (seg.start ?? t)) / 1000));
        p.healBySec[sec] = (p.healBySec[sec] || 0) + effective;
        addAbility(p.healAb, spellId, abName, effective, { crit, over });
        addTarget(p.healTargets, dstGuid || dstName, dstName, effective);
      }
      continue;
    }

    // ---- 护盾吸收（WCL 的治疗与承伤都包含吸收量）----
    if (type === 'SPELL_ABSORBED') {
      // 高级日志有两种吸收后缀：19 段时吸收者从 f[9] 开始，22 段时从 f[12] 开始。
      // 必须按字段结构而不是按 f[12] 是不是玩家来判别：怪物/宠物也能作为吸收者。
      const base = f.length >= 22 ? 12 : 9;
      if (f.length <= base + 8) continue;
      const rawActor = f[base];
      const actor = resolveActor(model, rawActor, '');
      const absorbed = Math.max(0, num(f[base + 7]));
      const victimGuid = f[5];
      if (!actor && !isPlayer(victimGuid)) continue;
      if (!(absorbed > 0)) continue;
      const shieldId = num(f[base + 4]);
      const shieldName = unquote(f[base + 5]) || '护盾吸收';
      // 没有来袭技能信息时（19 段），承伤构成按护盾技能归档，总量不受影响。
      const hitId = base === 12 ? num(f[9]) : shieldId;
      const hitName = base === 12 ? (unquote(f[10]) || shieldName) : shieldName;
      const actorName = resolvedActorName(model, actor, rawActor, unquote(f[base + 1]));
      const victimName = unquote(f[6]);
      if (actor && actorName) registerGlobal(model, actor, actorName);
      registerGlobal(model, victimGuid, victimName);
      allSeg.rawEvents.push({
        t, k: EV_ABSORB,
        src: actor || '',
        dst: isPlayer(victimGuid) ? victimGuid : '',
        tgid: victimGuid || '', tname: victimName || '',
        id: shieldId || hitId, n: shieldName, tid: hitId, tn: hitName, a: absorbed,
      });
      for (const seg of segs) {
        if (actor) {
          const p = ensurePlayer(model, seg, actor, actorName);
          p.heal += absorbed; p.healRaw += absorbed; p.absorbed += absorbed; p.healHits += 1;
          touch(p, t);
          const sec = Math.max(0, Math.floor((t - (seg.start ?? t)) / 1000));
          p.healBySec[sec] = (p.healBySec[sec] || 0) + absorbed;
          addAbility(p.healAb, shieldId || hitId, shieldName, absorbed, null);
          // 吸收计入施盾者治疗，但目标占比归到实际被护盾保护的人。
          addTarget(p.healTargets, victimGuid || victimName, victimName, absorbed);
        }
        if (isPlayer(victimGuid)) {
          const tp = ensurePlayer(model, seg, victimGuid, victimName);
          tp.taken += absorbed; tp.takenAbsorbed += absorbed;
          touch(tp, t);
          const sec = Math.max(0, Math.floor((t - (seg.start ?? t)) / 1000));
          tp.takenBySec[sec] = (tp.takenBySec[sec] || 0) + absorbed;
          addAbility(tp.takenAb, hitId, hitName, absorbed, null);
        }
      }
      continue;
    }

    // ---- 光环（仅跟踪玩家目标身上的增益/减益）----
    if (AURA_APPLY_TYPES.has(type) || AURA_REMOVE_TYPES.has(type)) {
      const dstGuid = f[5]; const dstName = unquote(f[6]);
      if (!isPlayer(dstGuid)) continue;
      const spellId = num(f[9]); const spellName = unquote(f[10]); const auraType = f[12] || 'BUFF';
      registerGlobal(model, f[1], unquote(f[2]));
      registerGlobal(model, dstGuid, dstName);
      const key = `${spellId}|${auraType}`;
      if (isPlayer(dstGuid)) {
        allSeg.rawEvents.push({ t, k: EV_AURA, dst: dstGuid, id: spellId, n: spellName || '未知光环', ty: auraType, ap: AURA_APPLY_TYPES.has(type) ? 1 : 0 });
      }
      for (const seg of segs) {
        const p = ensurePlayer(model, seg, dstGuid, dstName);
        if (AURA_APPLY_TYPES.has(type)) {
          let st = p.auras.get(key);
          if (!st) { st = { spellId, name: spellName || '未知光环', type: auraType, uptime: 0, apps: 0 }; p.auras.set(key, st); }
          st.apps += 1;
          if (!p.auraActive.has(key)) p.auraActive.set(key, t);
        } else {
          const startT = p.auraActive.get(key);
          if (startT !== undefined) {
            const st = p.auras.get(key);
            if (st) st.uptime += Math.max(0, t - startT);
            p.auraActive.delete(key);
          }
        }
      }
      continue;
    }

    // ---- 施法成功 ----
    if (CAST_TYPES.has(type)) {
      const srcGuid = f[1]; if (!isPlayer(srcGuid)) continue;
      const srcName = unquote(f[2]); const spellId = num(f[9]); const spellName = unquote(f[10]);
      registerGlobal(model, srcGuid, srcName);
      allSeg.rawEvents.push({ t, k: EV_CAST, src: srcGuid, id: spellId, n: spellName || '未知技能' });
      for (const seg of segs) {
        const p = ensurePlayer(model, seg, srcGuid, srcName);
        p.casts += 1; touch(p, t);
        addAbility(p.castAb, spellId, spellName || '未知技能', 1, null);
        rememberRecent(seg, srcGuid, 'casts', { t, spellId, spell: spellName || '未知技能' });
      }
      continue;
    }

    // ---- 打断 ----
    if (type === 'SPELL_INTERRUPT') {
      const srcGuid = f[1]; if (!isPlayer(srcGuid)) continue;
      const srcName = unquote(f[2]); const spellName = unquote(f[10]);
      const interrupted = unquote(f[13] || ''); const dstGuid = f[5]; const dstName = unquote(f[6]);
      registerGlobal(model, srcGuid, srcName); registerGlobal(model, dstGuid, dstName);
      allSeg.rawEvents.push({ t, k: EV_INTERRUPT, src: srcGuid, dst: dstGuid, n: interrupted || '未知技能', by: spellName });
      for (const seg of segs) {
        const p = ensurePlayer(model, seg, srcGuid, srcName);
        p.interrupts += 1; touch(p, t);
        p.interruptAb.set(interrupted || '未知技能', (p.interruptAb.get(interrupted || '未知技能') || 0) + 1);
        keyEvent(seg, { t, type: 'interrupt', srcGuid, srcName, dstGuid, dstName, spell: interrupted, by: spellName });
      }
      continue;
    }

    // ---- 驱散 ----
    if (type === 'SPELL_DISPEL') {
      const srcGuid = f[1]; if (!isPlayer(srcGuid)) continue;
      const srcName = unquote(f[2]); const bySpell = unquote(f[10]);
      const dispelled = unquote(f[13] || f[12] || ''); const dstGuid = f[5]; const dstName = unquote(f[6]);
      registerGlobal(model, srcGuid, srcName); registerGlobal(model, dstGuid, dstName);
      allSeg.rawEvents.push({ t, k: EV_DISPEL, src: srcGuid, dst: dstGuid, n: dispelled || '未知效果', by: bySpell });
      for (const seg of segs) {
        const p = ensurePlayer(model, seg, srcGuid, srcName);
        p.dispels += 1; touch(p, t);
        p.dispelAb.set(dispelled || '未知效果', (p.dispelAb.get(dispelled || '未知效果') || 0) + 1);
        keyEvent(seg, { t, type: 'dispel', srcGuid, srcName, dstGuid, dstName, spell: dispelled, by: bySpell });
      }
      continue;
    }

    // ---- 复活（只作为假死识别的反证，不参与输出/治疗统计）----
    if (type === 'SPELL_RESURRECT' && isPlayer(f[5])) {
      const dstGuid = f[5];
      allSeg.rawEvents.push({
        t, k: EV_RESURRECT, src: isPlayer(f[1]) ? f[1] : '', sname: unquote(f[2] || ''),
        dst: dstGuid, id: num(f[9]), n: unquote(f[10] || '未知复活'),
      });
      continue;
    }

    // ---- 倒地（先记录原始 UNIT_DIED；收尾时再区分猎人假死与真实阵亡）----
    if (type === 'UNIT_DIED') {
      const dstGuid = f[5]; const dstName = unquote(f[6] || '');
      if (!isPlayer(dstGuid)) continue;
      registerGlobal(model, dstGuid, dstName);
      const deathId = deathSeq++;
      allSeg.rawEvents.push({ t, k: EV_DEATH, guid: dstGuid, n: dstName, id: deathId, sid: current ? current.id : 0 });
      for (const seg of segs) {
        const p = ensurePlayer(model, seg, dstGuid, dstName);
        p.deaths += 1; touch(p, t);
        const recap = makeDeathRecap(seg, dstGuid, t);
        seg.deaths.push({ id: deathId, t, guid: dstGuid, name: dstName, recap, kind: 'death', evidence: null });
        keyEvent(seg, { t, type: 'death', srcGuid: dstGuid, srcName: dstName, spell: '阵亡', deathId });
      }
      continue;
    }
  }

  const endT = model.endTime ?? 0;
  if (current) closeEncounter(model, current, endT, null);
  // 收尾全部记录段
  allSeg.end = endT;
  allSeg.start = allSeg.start ?? endT;
  allSeg.durationMs = Math.max(0, (allSeg.end ?? 0) - (allSeg.start ?? 0));
  closeAuras(allSeg, allSeg.end ?? allSeg.start);
  allSeg.recent.clear();
  classifyFeignDeaths(model);
  // 用全局记录校正名字
  for (const seg of model.segments) {
    for (const [guid, p] of seg.players) {
      const g = model.players.get(guid);
      if (g && g.name) p.name = g.name;
    }
  }
  model.loadMs = Date.now() - t0;
  return model;
}

function closeAuras(seg, endT) {
  for (const p of seg.players.values()) {
    for (const [key, startT] of p.auraActive) {
      const st = p.auras.get(key);
      if (st) st.uptime += Math.max(0, endT - startT);
    }
    p.auraActive.clear();
  }
}

function closeEncounter(model, seg, endT, success, durationMs) {
  seg.end = endT;
  seg.durationMs = durationMs !== null && durationMs > 0 ? durationMs : Math.max(0, endT - (seg.start ?? endT));
  seg.success = success === null || success === undefined ? null : Number(success);
  closeAuras(seg, endT);
  // 死亡回放的滚动窗口只在战斗进行期间保留，收尾后释放。
  seg.recent.clear();
  for (const [guid, p] of seg.players) {
    const g = model.players.get(guid);
    if (g && g.name) p.name = g.name;
  }
}

/* ----------------------------- 假死识别 ----------------------------- */

function isResurrectionAura(ev) {
  return RESURRECTION_AURAS.has(ev.id) || RESURRECTION_AURA_RE.test(ev.n || '');
}

function lowerBoundByT(events, t) {
  let lo = 0; let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].t < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * 区分猎人的假死与真实阵亡。
 *
 * 原始日志的 UNIT_DIED 对假死也会发一条，因此不能直接当阵亡。
 * 只标记证据充分的：整份日志统一推断为猎人（高/中置信）+ 同场战斗内倒地 0.5 秒后
 * 本人重新出现 SPELL_CAST_SUCCESS + 倒地至恢复施法前没有 SPELL_RESURRECT / 复活光环。
 * “倒地后没有承伤”不能作为硬条件：真实日志中假死后常先跳出一条环境/持续伤害，随后照常施法。
 * 没有恢复施法证据的保持真实阵亡，不猜测、不把真死的美化/队友复活误判为假死。
 */
function classifyFeignDeaths(model) {
  const allSeg = model.segments[0];
  const raw = allSeg.rawEvents || [];
  const hunters = new Map();
  for (const [guid, p] of allSeg.players) {
    const inf = inferPlayerClass(p);
    if (inf.classId === 3 && (inf.confidence === 'high' || inf.confidence === 'medium')) hunters.set(guid, inf);
  }

  // 复活证据：SPELL_RESURRECT 事件 + 玩家目标身上可识别的复活类光环。
  const resEvents = new Map();
  const resApplies = new Map();
  const resIntervals = new Map();
  const activeResAura = new Map();
  const addTo = (map, guid, value) => {
    let list = map.get(guid);
    if (!list) { list = []; map.set(guid, list); }
    list.push(value);
  };
  for (const ev of raw) {
    if (ev.k === EV_RESURRECT && ev.dst) {
      addTo(resEvents, ev.dst, { t: ev.t, id: ev.id, n: ev.n || '复活', source: ev.sname || ev.src || '' });
    } else if (ev.k === EV_AURA && ev.dst && isResurrectionAura(ev)) {
      let active = activeResAura.get(ev.dst);
      if (!active) { active = new Map(); activeResAura.set(ev.dst, active); }
      const key = ev.id + '|' + ev.ty;
      if (ev.ap) {
        addTo(resApplies, ev.dst, { t: ev.t, id: ev.id, n: ev.n || '复活类光环' });
        if (!active.has(key)) active.set(key, { start: ev.t, id: ev.id, n: ev.n || '复活类光环' });
      } else {
        const a = active.get(key);
        if (a) {
          addTo(resIntervals, ev.dst, { start: a.start, end: ev.t, id: a.id, n: a.n });
          active.delete(key);
        }
      }
    }
  }
  for (const [guid, active] of activeResAura) {
    for (const a of active.values()) addTo(resIntervals, guid, { start: a.start, end: Infinity, id: a.id, n: a.n });
  }

  const rawDeaths = raw.filter((ev) => ev.k === EV_DEATH);
  for (const ev of rawDeaths) {
    ev.kind = 'death'; ev.evidence = null; ev.resurrected = false;
    const inf = hunters.get(ev.guid);
    if (!inf) continue;
    const ownerSeg = ev.sid ? model.segments[ev.sid] : allSeg;
    const endT = Math.max(ev.t, (ownerSeg && ownerSeg.end) ?? allSeg.end ?? ev.t);
    let firstCast = null; let casts = 0; let takenAfter = 0; let takenHits = 0;
    for (let i = lowerBoundByT(raw, ev.t + FEIGN_RESUME_GRACE_MS); i < raw.length; i++) {
      const e = raw[i];
      if (e.t > endT) break;
      if (e.k === EV_CAST && e.src === ev.guid) {
        if (!firstCast) firstCast = e;
        casts++;
      } else if (e.k === EV_DAMAGE && e.dst === ev.guid) {
        takenAfter += e.a || 0; takenHits++;
      }
    }
    if (!firstCast) continue;
    const resBeforeResume = (resEvents.get(ev.guid) || []).some((r) => r.t >= ev.t && r.t <= firstCast.t)
      || (resApplies.get(ev.guid) || []).some((r) => r.t >= ev.t && r.t <= firstCast.t)
      || (resIntervals.get(ev.guid) || []).some((r) => r.start <= ev.t && ev.t < r.end);
    if (resBeforeResume) { ev.resurrected = true; continue; }
    ev.kind = 'feign';
    ev.evidence = {
      rule: 'hunter_resumed_without_resurrection',
      className: inf.className, classConfidence: inf.confidence, classScore: inf.score,
      activeAfterMs: Math.round(firstCast.t - ev.t),
      resumedAt: firstCast.t, resumedSpell: firstCast.n || '未知技能',
      postDeathCasts: casts,
      postDeathTakenTotal: Math.round(takenAfter), postDeathTakenHits: takenHits,
      resurrectionObserved: false,
    };
  }

  const byId = new Map(rawDeaths.map((ev) => [ev.id, ev]));
  for (const seg of model.segments) {
    for (const p of seg.players.values()) { p.deaths = 0; p.feignDeaths = 0; }
    const byDeathId = new Map();
    for (const d of seg.deaths) {
      const ev = byId.get(d.id);
      d.kind = ev && ev.kind === 'feign' ? 'feign' : 'death';
      d.evidence = ev && d.kind === 'feign' ? ev.evidence : null;
      if (ev && ev.resurrected) d.resurrected = true;
      byDeathId.set(d.id, d);
      const p = seg.players.get(d.guid);
      if (!p) continue;
      if (d.kind === 'feign') p.feignDeaths += 1; else { p.deaths += 1; touch(p, d.t); }
    }
    for (const e of seg.keyEvents) {
      if (e.type !== 'death') continue;
      const d = byDeathId.get(e.deathId);
      if (d && d.kind === 'feign') { e.type = 'feign'; e.spell = '假死'; e.kind = 'feign'; }
      else if (d && d.resurrected) e.resurrected = true;
    }
  }
}

/* ----------------------------- 结果构建 ----------------------------- */

function clock(ms) {
  if (!ms && ms !== 0) return '';
  try { return new Date(ms).toISOString().slice(11, 19); } catch { return ''; }
}
function dateTime(ms) {
  if (!ms && ms !== 0) return '';
  try { return new Date(ms).toISOString().slice(0, 19).replace('T', ' '); } catch { return ''; }
}

function mkMeter(p, durationSec, isEncounter, metric) {
  const denom = isEncounter ? Math.max(durationSec, 0.001) : Math.max((p.last - p.first) / 1000, 0.001);
  const activeSec = Number.isFinite(p.first) ? Math.max(0, (p.last - p.first) / 1000) : 0;
  return {
    guid: p.guid, name: p.name,
    damage: Math.round(p.damage), heal: Math.round(p.heal), overheal: Math.round(p.healOver),
    taken: Math.round(p.taken), takenAbsorbed: Math.round(p.takenAbsorbed || 0),
    absorbed: Math.round(p.absorbed || 0),
    deaths: p.deaths, feignDeaths: p.feignDeaths || 0, interrupts: p.interrupts, dispels: p.dispels,
    casts: p.casts,
    dps: Math.round(p.damage / denom),
    hps: Math.round(p.heal / denom),
    dtps: Math.round(p.taken / denom),
    activeSec: Math.round(activeSec * 10) / 10,
    critPct: p.damageHits ? Math.round((p.damageCrits / p.damageHits) * 1000) / 10 : 0,
    maxHit: Math.round(p.maxHit),
    metric: metric || 'damage',
  };
}

function sortedAbilityList(map, total) {
  return [...map.entries()].map(([key, a]) => ({
    key: String(key), id: a.id, name: a.name, total: Math.round(a.total), hits: a.hits, crits: a.crits || 0, max: Math.round(a.max || 0),
    over: Math.round(a.over || 0), pct: total > 0 ? Math.round((a.total / total) * 1000) / 10 : 0,
    critPct: a.hits ? Math.round(((a.crits || 0) / a.hits) * 1000) / 10 : 0,
    avg: a.hits ? Math.round(a.total / a.hits) : 0,
  })).sort((x, y) => y.total - x.total);
}

export function getSegMeta(model) {
  return model.segments.map((s) => ({
    id: s.id, isEncounter: s.isEncounter, name: s.name,
    encounterId: s.encounterId, success: s.isEncounter ? s.success : null,
    start: s.start, end: s.end, startClock: clock(s.start), endClock: clock(s.end),
    durationSec: Math.round((s.durationMs ?? 0) / 100) / 10,
    groupSize: s.groupSize, difficulty: s.difficulty, instanceId: s.instanceId,
    deaths: s.deaths.filter((d) => d.kind !== 'feign').length,
    feignDeaths: s.deaths.filter((d) => d.kind === 'feign').length,
  }));
}

/** 把 from/to（秒，相对战斗段开始）解析成时间窗；未提供或是整场时返回 null。 */
export function resolveWindow(seg, fromSec, toSec) {
  const hasFrom = fromSec !== undefined && fromSec !== null && fromSec !== '';
  const hasTo = toSec !== undefined && toSec !== null && toSec !== '';
  if (!hasFrom && !hasTo) return null;
  const duration = Math.max(0, (seg.durationMs ?? 0) / 1000);
  if (!(duration > 0)) throw new Error('该战斗段时长为 0，无法选取时间窗');
  let a = hasFrom ? Number(fromSec) : 0;
  let b = hasTo ? Number(toSec) : duration;
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error('from/to 必须是秒数');
  a = Math.max(0, Math.min(duration, a));
  b = Math.max(0, Math.min(duration, b));
  // 界面上的战斗时长是 0.1 秒精度；用户把选区拖到末尾时，把这一档舍入误差吸附回精确结束点，
  // 否则最后几十毫秒内的事件会被误判为选窗外。
  if (hasTo && Math.abs(b - duration) <= 0.1) b = duration;
  if (!(b > a)) throw new Error(`无效的时间窗：需要 to > from，且都在 0–${duration.toFixed(1)} 秒内（收到 from=${fromSec}, to=${toSec}）`);
  if (b - a < 0.05) throw new Error('时间窗过短：至少需要 0.05 秒');
  if (a <= 0 && b >= duration - 0.001) return null;
  return {
    active: true, fromSec: a, toSec: b, durationSec: b - a,
    fromMs: (seg.start ?? 0) + a * 1000, toMs: (seg.start ?? 0) + b * 1000,
  };
}

export function publicWindow(win) {
  if (!win) return { active: false };
  return {
    active: true, fromSec: win.fromSec, toSec: win.toSec, durationSec: win.durationSec,
    fromMs: win.fromMs, toMs: win.toMs, fromClock: clock(win.fromMs), toClock: clock(win.toMs),
  };
}

// 一场首领战真正接收事件的右边界是 ENCOUNTER_END 的时间戳；ENCOUNTER_END 携带的时长字段
// 与起止时间戳可能相差几毫秒。若用「开始 + 时长」截取 rawEvents，会把战斗结束后的日志事件
// 算进时间窗和敌方目标汇总；因此事件归属始终以 seg.end 为准（缺失时才退回开始 + 时长）。
function encounterEventEnd(seg) {
  const start = seg.start ?? 0;
  return Math.max(start, seg.end ?? (start + Math.max(0, seg.durationMs ?? 0)));
}

// 与整场 seg.players 的记账边界保持一致：窗口内部右端半开，只有抵达整场末尾的选区
// 才包含末尾事件，避免相邻选区在分界线上重复计数。
function rawWindowLimits(seg, win) {
  const start = seg.start ?? 0;
  const eventEndMs = encounterEventEnd(seg);
  const includesRightEdge = win.toMs >= start + Math.max(0, seg.durationMs ?? 0) - 0.5;
  return {
    fromMs: win.fromMs,
    toMs: includesRightEdge ? eventEndMs : Math.min(win.toMs, eventEndMs),
    includesRightEdge,
  };
}

/** 整场时间轴：按自动桶宽汇总团队每秒伤害 / 治疗 / 承伤，并附阵亡标记。 */
function buildTimeline(seg) {
  const durationSec = Math.max(0, (seg.durationMs ?? 0) / 1000);
  const bucketSec = Math.max(1, Math.ceil(durationSec / 300));
  const len = Math.max(1, Math.ceil((durationSec + 0.001) / bucketSec));
  const damage = new Array(len).fill(0);
  const heal = new Array(len).fill(0);
  const taken = new Array(len).fill(0);
  const addBuckets = (src, arr) => {
    for (const k of Object.keys(src)) {
      const idx = Math.floor(Number(k) / bucketSec);
      if (idx >= 0 && idx < len) arr[idx] += src[k];
    }
  };
  for (const p of seg.players.values()) {
    addBuckets(p.dmgBySec, damage);
    addBuckets(p.healBySec, heal);
    addBuckets(p.takenBySec, taken);
  }
  const roundArr = (arr) => arr.map((v) => Math.round(v));
  const totalOf = (arr) => Math.round(arr.reduce((a, b) => a + b, 0));
  const totals = { damage: totalOf(damage), heal: totalOf(heal), taken: totalOf(taken) };
  const start = seg.start ?? 0;
  const deaths = seg.deaths.filter((d) => d.kind !== 'feign').slice().sort((a, b) => a.t - b.t).map((d) => ({
    guid: d.guid, name: d.name, relSec: Math.round(((d.t - start) / 1000) * 100) / 100,
  }));
  return { bucketSec, durationSec, damage: roundArr(damage), heal: roundArr(heal), taken: roundArr(taken), totals, deaths };
}

function ensureWindowPlayer(map, model, seg, guid) {
  let p = map.get(guid);
  if (!p) {
    const g = model.players.get(guid) || seg.players.get(guid);
    p = newPlayer(guid, g && g.name ? g.name : guid);
    map.set(guid, p);
  }
  return p;
}

/** 按任意时间窗 [win.fromMs, win.toMs] 重放紧凑事件索引，得到该窗口内每个玩家的统计与光环覆盖。 */
function aggregateWindow(model, seg, win) {
  const players = new Map();
  const deaths = [];
  const feigns = [];
  const start = seg.start ?? 0;
  const raw = (model.segments[0] && model.segments[0].rawEvents) || [];
  const deathByKey = new Map();
  for (const d of seg.deaths) deathByKey.set(d.id !== undefined ? d.id : Math.round(d.t) + '|' + d.guid, d);
  const getP = (guid) => ensureWindowPlayer(players, model, seg, guid);
  // 窗口事件按半开区间 [fromMs, toMs) 归属；只有右端抵达战斗段末尾时才包含末尾事件。
  // 这样相邻选区不会在边界上重复计数，连续选区可以加回整场。
  const limits = rawWindowLimits(seg, win);
  const includesRightEdge = limits.includesRightEdge;
  for (const ev of raw) {
    if (ev.t < start) continue;
    if (ev.t > limits.toMs) break;
    if (ev.t >= limits.toMs && !includesRightEdge) continue;
    if (ev.k === EV_AURA) {
      const p = getP(ev.dst);
      const key = ev.id + '|' + ev.ty;
      if (ev.ap) {
        let st = p.auras.get(key);
        if (!st) { st = { spellId: ev.id, name: ev.n, type: ev.ty, uptime: 0, apps: 0 }; p.auras.set(key, st); }
        if (ev.t >= win.fromMs) st.apps += 1;
        if (!p.auraActive.has(key)) p.auraActive.set(key, ev.t);
      } else {
        const s = p.auraActive.get(key);
        if (s !== undefined) {
          if (ev.t >= win.fromMs) {
            const a = Math.max(s, win.fromMs); const b = Math.min(ev.t, win.toMs);
            const st = p.auras.get(key);
            if (st && b > a) st.uptime += b - a;
          }
          p.auraActive.delete(key);
        }
      }
      continue;
    }
    if (ev.t < win.fromMs) continue;
    if (ev.k === EV_DAMAGE) {
      if (ev.src) {
        const p = getP(ev.src);
        p.damage += ev.a; p.damageHits += 1;
        if (ev.c) p.damageCrits += 1;
        if (ev.a > p.maxHit) p.maxHit = ev.a;
        p.damageOverkill += ev.o || 0;
        touch(p, ev.t);
        addAbility(p.dmgAb, ev.id, ev.n, ev.a, { crit: !!ev.c });
        addTarget(p.dmgTargets, ev.tgid || ev.tname, ev.tname, ev.a);
      }
      if (ev.dst) {
        const tp = getP(ev.dst);
        tp.taken += ev.a; tp.takenHits += 1;
        if (ev.a > tp.takenMax) tp.takenMax = ev.a;
        touch(tp, ev.t);
        addAbility(tp.takenAb, ev.id, ev.n, ev.a, null);
      }
    } else if (ev.k === EV_HEAL) {
      const p = getP(ev.src);
      p.heal += ev.a; p.healRaw += ev.r; p.healOver += ev.o; p.healHits += 1;
      if (ev.c) p.healCrits += 1;
      touch(p, ev.t);
      addAbility(p.healAb, ev.id, ev.n, ev.a, { crit: !!ev.c, over: ev.o });
      addTarget(p.healTargets, ev.tgid || ev.tname, ev.tname, ev.a);
    } else if (ev.k === EV_ABSORB) {
      // 同一事件的 absorbed 同时是吸收者的有效治疗、受护盾保护者的承伤（WCL 两边都计）。
      if (ev.src) {
        const p = getP(ev.src);
        p.heal += ev.a; p.healRaw += ev.a; p.absorbed += ev.a; p.healHits += 1;
        touch(p, ev.t);
        addAbility(p.healAb, ev.id, ev.n, ev.a, null);
        addTarget(p.healTargets, ev.tgid || ev.tname, ev.tname, ev.a);
      }
      if (ev.dst) {
        const tp = getP(ev.dst);
        tp.taken += ev.a; tp.takenAbsorbed += ev.a;
        touch(tp, ev.t);
        addAbility(tp.takenAb, ev.tid, ev.tn, ev.a, null);
      }
    } else if (ev.k === EV_CAST) {
      const p = getP(ev.src);
      p.casts += 1; touch(p, ev.t);
      addAbility(p.castAb, ev.id, ev.n, 1, null);
    } else if (ev.k === EV_INTERRUPT) {
      const p = getP(ev.src);
      p.interrupts += 1; touch(p, ev.t);
      p.interruptAb.set(ev.n || '未知技能', (p.interruptAb.get(ev.n || '未知技能') || 0) + 1);
    } else if (ev.k === EV_DISPEL) {
      const p = getP(ev.src);
      p.dispels += 1; touch(p, ev.t);
      p.dispelAb.set(ev.n || '未知效果', (p.dispelAb.get(ev.n || '未知效果') || 0) + 1);
    } else if (ev.k === EV_DEATH) {
      const p = getP(ev.guid);
      const orig = deathByKey.get(ev.id !== undefined ? ev.id : Math.round(ev.t) + '|' + ev.guid);
      const rec = {
        t: ev.t, guid: ev.guid, name: p.name, recap: orig ? orig.recap : null,
        kind: orig && orig.kind === 'feign' ? 'feign' : 'death', evidence: orig && orig.kind === 'feign' ? orig.evidence || null : null,
      };
      if (rec.kind === 'feign') { p.feignDeaths += 1; feigns.push(rec); }
      else { p.deaths += 1; touch(p, ev.t); deaths.push(rec); }
    }
  }
  // 收尾：截至窗口右边界仍生效的光环，只累计窗口内的部分。
  for (const p of players.values()) {
    for (const [key, s] of p.auraActive) {
      const a = Math.max(s, win.fromMs); const b = win.toMs;
      if (b > a) {
        const st = p.auras.get(key);
        if (st) st.uptime += b - a;
      }
    }
    p.auraActive.clear();
    const g = model.players.get(p.guid);
    if (g && g.name) p.name = g.name;
  }
  deaths.sort((a, b) => a.t - b.t);
  return { players, deaths, feigns };
}

export function buildSummary(model, segId = 0, metric = 'damage', top = 12, fromSec, toSec) {
  const seg = model.segments[segId];
  if (!seg) throw new Error('不存在的战斗段: ' + segId);
  const win = resolveWindow(seg, fromSec, toSec);
  let players;
  let rawDeaths;
  let rawFeigns;
  let durationSec;
  if (win) {
    const agg = aggregateWindow(model, seg, win);
    players = [...agg.players.values()].filter((p) => p.damage > 0 || p.heal > 0 || p.taken > 0 || p.deaths > 0 || p.casts > 0 || p.interrupts > 0 || p.dispels > 0);
    rawDeaths = agg.deaths;
    rawFeigns = agg.feigns;
    durationSec = win.durationSec;
  } else {
    players = [...seg.players.values()].filter((p) => p.damage > 0 || p.heal > 0 || p.taken > 0 || p.deaths > 0 || p.casts > 0);
    rawDeaths = seg.deaths.filter((d) => d.kind !== 'feign').slice().sort((a, b) => a.t - b.t);
    rawFeigns = seg.deaths.filter((d) => d.kind === 'feign').slice().sort((a, b) => a.t - b.t);
    durationSec = (seg.durationMs ?? 0) / 1000;
  }
  // 时间窗内 DPS/HPS/DTPS 一律以选区时长为分母（WCL 口径）；整场遭遇战沿用战斗时长，全部记录沿用活跃时长。
  const rows = players.map((p) => mkMeter(p, durationSec, win ? true : seg.isEncounter, metric));
  if (metric === 'heal') rows.sort((a, b) => b.heal - a.heal || b.hps - a.hps);
  else if (metric === 'taken') rows.sort((a, b) => b.taken - a.taken);
  else rows.sort((a, b) => b.damage - a.damage || b.dps - a.dps);

  const sum = { damage: 0, heal: 0, overheal: 0, taken: 0, absorbed: 0, takenAbsorbed: 0, deaths: 0, feignDeaths: 0 };
  const dmgAb = new Map(); const healAb = new Map(); const takenAb = new Map();
  // 承伤技能 -> 吃伤玩家明细。键与 abilities.taken[].key 一致，hits 为实际命中次数（不含被完全吸收的命中）。
  const takenByAbility = new Map();
  for (const p of players) {
    sum.damage += p.damage; sum.heal += p.heal; sum.overheal += p.healOver; sum.taken += p.taken; sum.deaths += p.deaths; sum.feignDeaths += p.feignDeaths || 0;
    sum.absorbed += p.absorbed || 0; sum.takenAbsorbed += p.takenAbsorbed || 0;
    for (const [k, a] of p.dmgAb) mergeAbility(dmgAb, k, a);
    for (const [k, a] of p.healAb) mergeAbility(healAb, k, a);
    for (const [k, a] of p.takenAb) {
      const key = String(k);
      mergeAbility(takenAb, key, a);
      let owners = takenByAbility.get(key);
      if (!owners) { owners = new Map(); takenByAbility.set(key, owners); }
      const guid = p.guid;
      let owner = owners.get(guid);
      if (!owner) { owner = { guid, name: p.name, total: 0, hits: 0, max: 0 }; owners.set(guid, owner); }
      owner.total += a.total; owner.hits += a.hits;
      if ((a.max || 0) > owner.max) owner.max = a.max;
    }
  }
  const totalOf = (map) => [...map.values()].reduce((s, a) => s + a.total, 0);
  const fullAb = (map) => sortedAbilityList(map, totalOf(map)).slice(0, Math.max(1, top));
  const takenTop = fullAb(takenAb);
  const takenBreakdown = {};
  for (const a of takenTop) {
    const owners = takenByAbility.get(a.key);
    takenBreakdown[a.key] = owners ? [...owners.values()].map((r) => {
      const total = Math.round(r.total);
      return {
        guid: r.guid, name: r.name, total, hits: r.hits, max: Math.round(r.max || 0),
        pct: a.total > 0 ? Math.round((r.total / a.total) * 1000) / 10 : 0,
      };
    }).filter((r) => r.total > 0).sort((x, y) => y.total - x.total || y.hits - x.hits || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)) : [];
  }

  const segStart = seg.start ?? 0;
  const keyEvents = seg.keyEvents.filter((e) => !win || (e.t >= win.fromMs && e.t <= win.toMs))
    .map((e) => ({ ...e, rel: Math.max(0, Math.round(((e.t - segStart) / 1000) * 10) / 10), clock: clock(e.t) }));
  // 展示用：关键事件按时间排序，最多 800 条
  keyEvents.sort((a, b) => a.t - b.t);

  const publicDeath = (d) => ({
    id: d.id, t: d.t, guid: d.guid, name: d.name, kind: d.kind || 'death',
    evidence: d.kind === 'feign' ? d.evidence || null : undefined,
    rel: Math.round(((d.t - segStart) / 1000) * 10) / 10, clock: clock(d.t),
    kb: d.recap && d.recap.killingBlow ? {
      spell: d.recap.killingBlow.spell, amount: Math.round(d.recap.killingBlow.amount || 0),
      crit: !!d.recap.killingBlow.crit, srcName: d.recap.killingBlow.srcName || '',
      rel: Math.round(((d.recap.killingBlow.t - d.t) / 1000) * 100) / 100,
    } : null,
  });
  return {
    ok: true,
    available: true,
    focus: { kind: 'all', key: 'all', label: '全部来源' },
    sourceOptions: buildSourceOptions(model, seg),
    file: model.file, fileName: model.fileName, size: model.size, mtimeMs: model.mtimeMs,
    header: model.header, warnings: model.warnings,
    parse: { totalLines: model.totalLines, eventCount: model.eventCount, loadMs: model.loadMs, players: model.players.size, segments: model.segments.length },
    range: { start: model.startTime, end: model.endTime, startText: dateTime(model.startTime), endText: dateTime(model.endTime), durationSec: Math.round((model.endTime - model.startTime) / 100) / 10 },
    seg: { ...getSegMeta(model)[segId], isEncounter: seg.isEncounter },
    segments: getSegMeta(model),
    metric,
    window: publicWindow(win),
    timeline: buildTimeline(seg),
    rows,
    totals: { ...sum, totalDamage: Math.round(sum.damage), totalHeal: Math.round(sum.heal), totalTaken: Math.round(sum.taken) },
    abilities: { damage: fullAb(dmgAb), heal: fullAb(healAb), taken: takenTop },
    takenBreakdown,
    deaths: rawDeaths.map(publicDeath),
    feigns: rawFeigns.map(publicDeath),
    events: keyEvents.slice(0, 800),
    keys: { damage: keyEvents.length, deaths: rawDeaths.length, feigns: rawFeigns.length },
  };
}

// 本场来源：友方来自已识别玩家；敌方只取玩家/宠物对敌对目标造成的有效伤害。
// 敌我归属沿用主账目的 src/dst：对敌对目标出手时 src=己方 owner GUID、dst=''、tgid=目标 GUID。
export function buildSourceOptions(model, seg) {
  const dur = Math.max((seg.durationMs ?? 0) / 1000, 0.001);
  const segStart = seg.start ?? 0, segEnd = encounterEventEnd(seg);
  const friends = [...seg.players.values()]
    .filter((p) => p.guid && (p.name || '').trim())
    .map((p) => ({
      key: p.guid, name: p.name, label: p.name,
      damage: Math.round(p.damage || 0), heal: Math.round(p.heal || 0), taken: Math.round(p.taken || 0),
      dps: Math.round((p.damage || 0) / dur), hps: Math.round((p.heal || 0) / dur), dtps: Math.round((p.taken || 0) / dur),
      deaths: p.deaths || 0, feignDeaths: p.feignDeaths || 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.key.localeCompare(b.key));
  const enemyMap = new Map();
  for (const ev of (model.segments[0] && model.segments[0].rawEvents) || []) {
    if (ev.t < segStart || ev.t > segEnd) continue; // 只归集当前这一场首领战，不混整份日志的其他场次
    if (ev.k !== EV_DAMAGE || !(ev.a > 0) || !ev.src || ev.dst) continue;
    // 同一个单场首领战里同名怪（不同 actor GUID / 重新召唤）合并成一个来源选项；没有名字时才退回 GUID。
    const rawName = String(ev.tname || '').trim();
    const targetGuid = String(ev.tgid || '');
    const key = rawName ? ('name:' + rawName) : (targetGuid ? ('guid:' + targetGuid) : '');
    if (!key) continue;
    let e = enemyMap.get(key);
    if (!e) {
      e = { key, name: rawName || targetGuid || '未知目标', total: 0, hits: 0, crits: 0, maxHit: 0, guids: new Set() };
      enemyMap.set(key, e);
    }
    if (targetGuid) e.guids.add(targetGuid);
    e.total += ev.a;
    e.hits += 1;
    e.crits += ev.c ? 1 : 0;
    e.maxHit = Math.max(e.maxHit, ev.a);
  }
  const allEnemyDamage = [...enemyMap.values()].reduce((s, e) => s + e.total, 0);
  const enemies = [...enemyMap.values()]
    .filter((e) => e.total > 0)
    .map((e) => ({
      key: e.key, name: e.name, label: e.name,
      total: Math.round(e.total), hits: e.hits, crits: e.crits, maxHit: Math.round(e.maxHit),
      critPct: e.hits ? Math.round((e.crits / e.hits) * 1000) / 10 : 0,
      share: allEnemyDamage > 0 ? Math.round((e.total / allEnemyDamage) * 1000) / 10 : 0,
      instances: Math.max(1, e.guids.size),
      guids: [...e.guids],
    }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'zh-CN'));
  return { friends, enemies };
}

function focusUnavailable(model, segId, metric, fromSec, toSec, base, focus, detail) {
  const seg = model.segments[segId];
  const win = resolveWindow(seg, fromSec, toSec);
  const dur = win ? win.durationSec : (seg.durationMs ?? 0) / 1000;
  const empty = { bucketSec: Math.max(1, Math.ceil(dur / 300)), durationSec: dur, damage: [], heal: [], taken: [], totals: {}, deaths: [] };
  return {
    ...base, available: false, focus: focus || { kind: 'all', key: 'all', label: '全部来源' },
    unavailableMessage: '此项选择无数据参考',
    unavailableDetail: detail || '当前战斗段、时间选区与指标下没有可归纳的记录。',
    rows: [], timeline: empty, events: [], deaths: [], feigns: [],
    totals: { damage: 0, heal: 0, overheal: 0, taken: 0, absorbed: 0, takenAbsorbed: 0, deaths: 0, feignDeaths: 0, totalDamage: 0, totalHeal: 0, totalTaken: 0 },
    abilities: { damage: [], heal: [], taken: [] }, takenBreakdown: {},
    keys: { damage: 0, deaths: 0, feigns: 0 },
  };
}

// `focus` 字符串：all | friend:<GUID> | enemy:<目标 key>。失败只返回明确空态，不构造占位数据。
export function buildFocusSummary(model, segId = 0, metric = 'damage', top = 12, fromSec, toSec, focus = 'all') {
  const seg = model.segments[segId];
  if (!seg) throw new Error('不存在的战斗段: ' + segId);
  const win = resolveWindow(seg, fromSec, toSec);
  const f = String(focus || 'all');
  if (f === 'all') return buildSummary(model, segId, metric, top, fromSec, toSec);
  const base = buildSummary(model, segId, metric, top, fromSec, toSec);
  const sep = f.indexOf(':');
  const kind = sep > 0 ? f.slice(0, sep) : '';
  let key = '';
  try { key = decodeURIComponent(f.slice(sep + 1)); } catch { key = f.slice(sep + 1); }
  const dur = win ? win.durationSec : (seg.durationMs ?? 0) / 1000;
  if (kind === 'friend') {
    const option = base.sourceOptions.friends.find((x) => x.key === key);
    if (!option) return focusUnavailable(model, segId, metric, fromSec, toSec, base, null, '该角色不在当前战斗段的来源列表中。');
    const p = win ? aggregateWindow(model, seg, win).players.get(key) : seg.players.get(key);
    const active = p && (p.damage > 0 || p.heal > 0 || p.taken > 0 || p.deaths > 0 || p.casts > 0 || p.interrupts > 0 || p.dispels > 0);
    if (!active) return focusUnavailable(model, segId, metric, fromSec, toSec, base, { kind: 'friend', key, label: option.name }, '该玩家在当前时间选区内没有可归纳的活动记录。');
    const rows = [mkMeter(p, dur, win ? true : seg.isEncounter, metric)];
    const abList = (m) => sortedAbilityList(m || new Map(), [...(m || new Map()).values()].reduce((s, a) => s + a.total, 0)).slice(0, Math.max(1, top));
    const b = Math.max(1, Math.ceil(dur / 300));
    const len = Math.max(1, Math.ceil((dur + 0.001) / b));
    const series = (src) => { const a = new Array(len).fill(0); for (const [sec, v] of Object.entries(src || {})) { const i = Math.floor(Number(sec) / b); if (i >= 0 && i < len) a[i] += Number(v) || 0; } return a.map(Math.round); };
    // 整场直接读玩家的绝对秒桶；窗口聚合只重放统计不写逐秒桶，必须按窗口原点重放逐秒曲线。
    const wseries = win ? buildWindowSeries(model, seg, key, win, b) : null;
    const timeline = { bucketSec: b, durationSec: dur, damage: wseries ? wseries.damage.values : series(p.dmgBySec), heal: wseries ? wseries.heal.values : series(p.healBySec), taken: wseries ? wseries.taken.values : series(p.takenBySec), totals: {}, deaths: [] };
    return {
      ...base, available: true, focus: { kind: 'friend', key, label: option.name }, rows, timeline,
      totals: { damage: Math.round(p.damage || 0), heal: Math.round(p.heal || 0), overheal: Math.round(p.healOver || 0), taken: Math.round(p.taken || 0), absorbed: Math.round(p.absorbed || 0), takenAbsorbed: Math.round(p.takenAbsorbed || 0), deaths: p.deaths || 0, feignDeaths: p.feignDeaths || 0, totalDamage: Math.round(p.damage || 0), totalHeal: Math.round(p.heal || 0), totalTaken: Math.round(p.taken || 0) },
      abilities: { damage: abList(p.dmgAb), heal: abList(p.healAb), taken: abList(p.takenAb) },
      takenBreakdown: {}, deaths: base.deaths.filter((d) => d.guid === key), feigns: base.feigns.filter((d) => d.guid === key),
      events: base.events.filter((e) => e.srcGuid === key || e.guid === key), keys: { damage: 0, deaths: base.deaths.filter((d) => d.guid === key).length, feigns: base.feigns.filter((d) => d.guid === key).length },
    };
  }
  if (kind === 'enemy') {
    let option = base.sourceOptions.enemies.find((x) => x.key === key);
    const segStart = seg.start ?? 0, segEnd = encounterEventEnd(seg);
    // 兼容 0.16.0 初版及 AI 工具已使用的 enemy:<目标GUID>：仅命中这一个 GUID，不与同名怪合并。
    const legacyGuid = option ? '' : key;
    if (!option && legacyGuid && !/^(name|guid):/.test(legacyGuid)) {
      let total = 0, hits = 0, name = '';
      for (const ev of (model.segments[0] && model.segments[0].rawEvents) || []) {
        if (ev.t < segStart || ev.t > segEnd) continue;
        if (ev.k !== EV_DAMAGE || !(ev.a > 0) || !ev.src || ev.dst || String(ev.tgid || '') !== legacyGuid) continue;
        total += ev.a; hits += 1;
        if (!name) name = String(ev.tname || '');
      }
      if (total > 0) option = { key: legacyGuid, name: name || legacyGuid, label: name || legacyGuid, total: Math.round(total), hits, instances: 1, guids: [legacyGuid] };
    }
    if (!option) return focusUnavailable(model, segId, metric, fromSec, toSec, base, null, '该敌方目标在当前战斗段中没有可归属的伤害记录。');
    const focusMeta = { kind: 'enemy', key: option.key, label: option.name, instances: option.instances || 1 };
    if (metric !== 'damage') return focusUnavailable(model, segId, metric, fromSec, toSec, base, focusMeta, '敌方目标只支持查看它受到的伤害，请切到「伤害」页。');
    const players = win ? aggregateWindow(model, seg, win).players : seg.players;
    const enemies = new Map(); let total = 0; let hits = 0;
    const ab = new Map(); const secs = new Array(Math.max(1, Math.ceil((dur + 0.001) / Math.max(1, Math.ceil(dur / 300))))).fill(0);
    const b = Math.max(1, Math.ceil(dur / 300));
    const start = seg.start ?? 0;
    const winLimits = win ? rawWindowLimits(seg, win) : null;
    const byName = option.key.startsWith('name:');
    const groupedName = byName ? option.key.slice(5) : '';
    const singleGuid = byName ? '' : (option.key.startsWith('guid:') ? option.key.slice(5) : option.key);
    for (const ev of (model.segments[0] && model.segments[0].rawEvents) || []) {
      if (ev.t < segStart || ev.t > segEnd) continue;
      if (ev.k !== EV_DAMAGE || !(ev.a > 0) || !ev.src || ev.dst) continue;
      if (byName) {
        if (String(ev.tname || '').trim() !== groupedName) continue;
      } else if (String(ev.tgid || '') !== singleGuid) continue;
      if (winLimits && (ev.t < winLimits.fromMs || ev.t > winLimits.toMs || (ev.t >= winLimits.toMs && !winLimits.includesRightEdge))) continue;
      const p = players.get(ev.src);
      if (!p) continue;
      let r = enemies.get(ev.src);
      if (!r) { r = { guid: ev.src, name: p.name, damage: 0, hits: 0, crits: 0, maxHit: 0 }; enemies.set(ev.src, r); }
      r.damage += ev.a; r.hits += 1; r.crits += ev.c ? 1 : 0; r.maxHit = Math.max(r.maxHit, ev.a);
      total += ev.a; hits += 1;
      let a = ab.get(String(ev.id));
      if (!a) { a = { id: ev.id, name: ev.n || String(ev.id), total: 0, hits: 0, crits: 0, max: 0, over: 0 }; ab.set(String(ev.id), a); }
      a.total += ev.a; a.hits += 1; a.crits += ev.c ? 1 : 0; a.max = Math.max(a.max, ev.a); a.over += ev.o || 0;
      const idx = Math.floor(((ev.t - (win ? win.fromMs : start)) / 1000) / b);
      if (idx >= 0 && idx < secs.length) secs[idx] += ev.a;
    }
    if (!(total > 0)) return focusUnavailable(model, segId, metric, fromSec, toSec, base, focusMeta, '所选时间范围内没有该敌方目标受到的可归属伤害。');
    const rows = [...enemies.values()].map((r) => ({ ...r, damage: Math.round(r.damage), dps: Math.round((r.damage / Math.max(dur, 0.001)) * 10) / 10, critPct: r.hits > 0 ? Math.round((r.crits / r.hits) * 1000) / 10 : 0, pct: total > 0 ? Math.round((r.damage / total) * 1000) / 10 : 0 })).sort((x, y) => y.damage - x.damage || y.hits - x.hits || x.name.localeCompare(y.name, 'zh-CN'));
    const abilities = sortedAbilityList(ab, total).slice(0, Math.max(1, top));
    return {
      ...base, available: true, focus: focusMeta, target: { kind: 'enemy', key: option.key, guid: byName ? '' : singleGuid, guids: option.guids || (singleGuid ? [singleGuid] : []), name: option.name, instances: option.instances || 1 },
      rows, timeline: { bucketSec: b, durationSec: dur, damage: secs.map(Math.round), heal: [], taken: [], totals: {}, deaths: [] },
      totals: { damage: Math.round(total), heal: 0, overheal: 0, taken: Math.round(total), absorbed: 0, takenAbsorbed: 0, deaths: 0, feignDeaths: 0, totalDamage: Math.round(total), totalHeal: 0, totalTaken: Math.round(total) },
      abilities: { damage: abilities, heal: [], taken: abilities }, takenBreakdown: {}, deaths: [], feigns: [], events: [], keys: { damage: abilities.length, deaths: 0, feigns: 0 },
    };
  }
  return focusUnavailable(model, segId, metric, fromSec, toSec, base, null, '无法识别所选来源。');
}

function mergeAbility(map, key, a) {
  let m = map.get(key);
  if (!m) { m = { id: a.id, name: a.name, total: 0, hits: 0, crits: 0, max: 0, over: 0 }; map.set(key, m); }
  m.total += a.total; m.hits += a.hits; m.crits += (a.crits || 0); if ((a.max || 0) > m.max) m.max = a.max; m.over += (a.over || 0);
}

function buildSeries(seg, p, field, metricKey, bucketSec) {
  const durationSec = Math.max(0, Math.ceil((seg.durationMs ?? 0) / 1000));
  const b = Math.max(1, bucketSec);
  const len = Math.max(1, Math.ceil((durationSec + 1) / b));
  const arr = new Array(Math.min(len, 2000)).fill(0);
  const src = p[field];
  for (const k of Object.keys(src)) {
    const sec = Number(k);
    const idx = Math.floor(sec / b);
    if (idx >= 0 && idx < arr.length) arr[idx] += src[k];
  }
  return { bucketSec: b, values: arr };
}

function buildWindowSeries(model, seg, guid, win, bucketSec) {
  const b = Math.max(1, bucketSec);
  const len = Math.max(1, Math.ceil((win.durationSec + 0.001) / b));
  const out = { damage: new Array(len).fill(0), heal: new Array(len).fill(0), taken: new Array(len).fill(0) };
  const start = seg.start ?? 0;
  const limits = rawWindowLimits(seg, win);
  const includesRightEdge = limits.includesRightEdge;
  const raw = (model.segments[0] && model.segments[0].rawEvents) || [];
  for (const ev of raw) {
    if (ev.t < start || ev.t < win.fromMs) continue;
    if (ev.t > limits.toMs) break;
    if (ev.t >= limits.toMs && !includesRightEdge) continue;
    const sec = Math.floor((ev.t - win.fromMs) / 1000);
    const idx = Math.floor(sec / b);
    if (idx < 0 || idx >= len) continue;
    if (ev.k === EV_DAMAGE) {
      if (ev.src === guid) out.damage[idx] += ev.a;
      if (ev.dst === guid) out.taken[idx] += ev.a;
    } else if (ev.k === EV_HEAL && ev.src === guid) {
      out.heal[idx] += ev.a;
    } else if (ev.k === EV_ABSORB) {
      if (ev.src === guid) out.heal[idx] += ev.a;
      if (ev.dst === guid) out.taken[idx] += ev.a;
    }
  }
  return {
    damage: { bucketSec: b, values: out.damage.map(Math.round) },
    heal: { bucketSec: b, values: out.heal.map(Math.round) },
    taken: { bucketSec: b, values: out.taken.map(Math.round) },
  };
}

// 同名目标合并显示（例如多只同名小怪），数值与占比按整场/窗口内已核定的有效量计算。
function targetShares(map, ownerTotal) {
  const byName = new Map();
  for (const t of map.values()) {
    if (!(t.total > 0)) continue;
    const name = t.name || t.guid || '未知目标';
    let row = byName.get(name);
    if (!row) {
      row = { name, total: 0, hits: 0 };
      byName.set(name, row);
    }
    row.total += t.total;
    row.hits += t.hits;
  }
  const sum = [...byName.values()].reduce((s, r) => s + r.total, 0);
  const denom = ownerTotal > 0 ? ownerTotal : sum;
  return [...byName.values()]
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
    .map((r) => ({
      name: r.name,
      total: Math.round(r.total),
      hits: r.hits,
      pct: denom > 0 ? Math.round((r.total / denom) * 1000) / 10 : 0,
    }));
}

export function buildPlayer(model, segId, guid, metric = 'damage', fromSec, toSec) {
  const seg = model.segments[segId];
  if (!seg) throw new Error('不存在的战斗段: ' + segId);
  const win = resolveWindow(seg, fromSec, toSec);
  let p;
  let durationSec;
  if (win) {
    const agg = aggregateWindow(model, seg, win);
    p = agg.players.get(guid);
    if (!p) {
      if (!seg.players.has(guid) && !model.players.has(guid)) throw new Error('该战斗段中没有玩家: ' + guid);
      const g = model.players.get(guid) || seg.players.get(guid);
      p = newPlayer(guid, g && g.name ? g.name : guid);
    }
    durationSec = win.durationSec;
  } else {
    p = seg.players.get(guid);
    if (!p) throw new Error('该战斗段中没有玩家: ' + guid);
    durationSec = (seg.durationMs ?? 0) / 1000;
  }
  const m = mkMeter(p, durationSec, win ? true : seg.isEncounter, metric);
  const segStart = seg.start ?? 0;
  const dmg = sortedAbilityList(p.dmgAb, p.damage);
  const heal = sortedAbilityList(p.healAb, p.heal);
  const taken = sortedAbilityList(p.takenAb, p.taken);
  const casts = [...p.castAb.values()].map((a) => ({ id: a.id, name: a.name, casts: a.hits })).sort((a, b) => b.casts - a.casts);
  const targets = {
    damage: targetShares(p.dmgTargets, p.damage),
    heal: targetShares(p.healTargets, p.heal),
  };
  const auras = [...p.auras.values()].map((a) => ({
    spellId: a.spellId, name: a.name, type: a.type, apps: a.apps,
    uptimeSec: Math.round((a.uptime / 1000) * 10) / 10,
    pct: durationSec > 0 ? Math.min(100, Math.round((a.uptime / (durationSec * 1000)) * 1000) / 10) : 0,
  })).filter((a) => a.pct > 0).sort((a, b) => b.pct - a.pct).slice(0, 80);
  const events = seg.keyEvents.filter((e) => (!win || (e.t >= win.fromMs && e.t <= win.toMs)) && (e.srcGuid === guid || e.dstGuid === guid || e.type === 'death' || e.type === 'feign'))
    .map((e) => ({ ...e, rel: Math.max(0, Math.round(((e.t - segStart) / 1000) * 10) / 10), clock: clock(e.t) }))
    .sort((a, b) => a.t - b.t).slice(0, 300);
  // 图表：按战斗时长自动选桶大小，最多约 1000 个点
  const bucketSec = Math.max(1, Math.ceil(durationSec / 600));
  const series = win ? buildWindowSeries(model, seg, guid, win, bucketSec) : {
    damage: buildSeries(seg, p, 'dmgBySec', 'damage', bucketSec),
    heal: buildSeries(seg, p, 'healBySec', 'heal', bucketSec),
    taken: buildSeries(seg, p, 'takenBySec', 'taken', bucketSec),
  };
  const mana = null;
  return {
    ok: true, file: model.file, seg: { ...getSegMeta(model)[segId] },
    window: publicWindow(win),
    player: m,
    totals: {
      damage: Math.round(p.damage), heal: Math.round(p.heal), overheal: Math.round(p.healOver), taken: Math.round(p.taken),
      absorbed: Math.round(p.absorbed || 0), takenAbsorbed: Math.round(p.takenAbsorbed || 0),
    },
    damage: dmg, heal, taken, targets, casts, auras, events, series,
    interruptAb: [...p.interruptAb.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    dispelAb: [...p.dispelAb.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    damageCritPct: p.damageHits ? Math.round((p.damageCrits / p.damageHits) * 1000) / 10 : 0,
    healCritPct: p.healHits ? Math.round((p.healCrits / p.healHits) * 1000) / 10 : 0,
    maxHit: Math.round(p.maxHit), takenMax: Math.round(p.takenMax),
    overkill: Math.round(p.damageOverkill), activeSec: m.activeSec,
  };
}

/**
 * 倒地回放：倒地前 15 秒的承伤 / 受疗 / 施法时间线。
 * kind='death'（默认）只认真实阵亡；'feign' 只看识别出的猎人假死；'all' 混合两种，按时间排序。
 * index 按筛选后的列表计数；有 guid 时再限定为该玩家的记录。
 */
export function buildDeath(model, segId, index = 0, guid = null, kind = 'death') {
  const seg = model.segments[segId];
  if (!seg) throw new Error('不存在的战斗段: ' + segId);
  if (!['death', 'feign', 'all'].includes(kind)) throw new Error('kind 只能是 death / feign / all');
  let list = seg.deaths.filter((d) => kind === 'all' || (d.kind || 'death') === kind).slice().sort((a, b) => a.t - b.t || a.id - b.id);
  if (guid) list = list.filter((d) => d.guid === guid);
  const noun = kind === 'feign' ? '假死记录' : kind === 'all' ? '倒地记录' : '真实阵亡记录';
  if (!list.length) throw new Error(guid ? '该战斗段中这名玩家没有' + noun : '该战斗段中没有' + noun);
  const i = Math.max(0, Math.min(list.length - 1, Number.isInteger(index) ? index : 0));
  const d = list[i];
  const r = d.recap || { windowMs: DEATH_WINDOW_MS, fromT: d.t, toT: d.t, actualMs: 0, killingBlow: null, lastHeal: null, taken: { total: 0, hits: 0, abilities: [] }, healing: { total: 0, hits: 0, overheal: 0, abilities: [] }, casts: [], timeline: [] };
  const rel = (t) => Math.round(((t - d.t) / 1000) * 100) / 100;
  const norm = (e) => (e ? { ...e, rel: rel(e.t), clock: clock(e.t) } : null);
  return {
    ok: true, file: model.file, fileName: model.fileName,
    seg: { ...getSegMeta(model)[segId] },
    index: i, total: list.length, scope: guid ? 'player' : 'segment', kind: d.kind || 'death',
    counts: { deaths: seg.deaths.filter((x) => x.kind !== 'feign').length, feignDeaths: seg.deaths.filter((x) => x.kind === 'feign').length },
    death: {
      t: d.t, guid: d.guid, name: d.name, rel: Math.round(((d.t - (seg.start ?? d.t)) / 1000) * 10) / 10, clock: clock(d.t),
      kind: d.kind || 'death',
      // 工具返回值必须是可无损 JSON 序列化的对象：不适用的字段应省略，不能留 undefined。
      ...(d.kind === 'feign' ? { evidence: d.evidence || null } : {}),
      ...(d.resurrected ? { resurrected: true } : {}),
    },
    recap: {
      windowSec: Math.round((r.windowMs || DEATH_WINDOW_MS) / 100) / 10,
      actualSec: Math.round((r.actualMs || 0) / 100) / 10,
      killingBlow: norm(r.killingBlow),
      lastHeal: norm(r.lastHeal),
      taken: r.taken,
      healing: r.healing,
      casts: (r.casts || []).map(norm),
      timeline: (r.timeline || []).map(norm),
    },
  };
}

/** A/B 战斗对比：按 GUID 优先、角色名其次匹配玩家，输出同指标并排数据与差值。 */
export function buildComparison(modelA, segA, modelB, segB, metric = 'damage') {
  const m = ['damage', 'heal', 'taken'].includes(metric) ? metric : 'damage';
  const sumA = buildSummary(modelA, segA, m, 8);
  const sumB = buildSummary(modelB, segB, m, 8);
  const keyOf = { damage: ['dps', 'damage'], heal: ['hps', 'heal'], taken: ['dtps', 'taken'] }[m];
  const [rateKey, totalKey] = keyOf;
  const info = (model, sum) => ({
    file: model.file, fileName: model.fileName,
    seg: { id: sum.seg.id, name: sum.seg.name, isEncounter: sum.seg.isEncounter, durationSec: sum.seg.durationSec, success: sum.seg.success, startClock: sum.seg.startClock, groupSize: sum.seg.groupSize },
    totals: sum.totals,
  });
  const baseName = (r) => String(r.name || '').split('-')[0].toLowerCase();
  const aRows = sumA.rows;
  const bRows = sumB.rows;
  const bByGuid = new Map(bRows.map((r) => [r.guid, r]));
  const bByName = new Map();
  for (const r of bRows) {
    const k = String(r.name || '').toLowerCase();
    if (!bByName.has(k)) bByName.set(k, []);
    bByName.get(k).push(r);
  }
  const bByBase = new Map();
  for (const r of bRows) {
    const k = baseName(r);
    if (!bByBase.has(k)) bByBase.set(k, []);
    bByBase.get(k).push(r);
  }
  const usedB = new Set();
  const pick = (r) => (r ? {
    guid: r.guid, name: r.name, dps: r.dps, hps: r.hps, dtps: r.dtps,
    damage: r.damage, heal: r.heal, taken: r.taken, overheal: r.overheal,
    deaths: r.deaths, critPct: r.critPct, interrupts: r.interrupts, dispels: r.dispels, casts: r.casts,
  } : null);
  const rows = [];
  for (const a of aRows) {
    let b = bByGuid.get(a.guid);
    if (b && usedB.has(b.guid)) b = undefined;
    if (!b) {
      const cand = bByName.get(String(a.name || '').toLowerCase()) || [];
      b = cand.find((x) => !usedB.has(x.guid));
    }
    if (!b) {
      // 角色改名或转服时 GUID 可能变化；仅当基名唯一匹配时兜底。
      const cand = bByBase.get(baseName(a)) || [];
      const free = cand.filter((x) => !usedB.has(x.guid));
      if (free.length === 1 && cand.length === 1) b = free[0];
    }
    if (b) usedB.add(b.guid);
    rows.push({ ...makeCompareRow(a, b, rateKey, totalKey), key: (a.guid || '') + '|' + (b ? b.guid : '') });
  }
  for (const b of bRows) {
    if (usedB.has(b.guid)) continue;
    rows.push({ ...makeCompareRow(null, b, rateKey, totalKey), key: '|' + b.guid });
  }
  rows.sort((x, y) => {
    const mx = Math.max(x.valueA ?? x.valueB ?? 0, x.valueB ?? 0);
    const my = Math.max(y.valueA ?? y.valueB ?? 0, y.valueB ?? 0);
    return my - mx;
  });
  return {
    ok: true, metric: m, rateKey, totalKey,
    a: info(modelA, sumA), b: info(modelB, sumB),
    rows,
    matched: rows.filter((r) => r.inA && r.inB).length,
    onlyA: rows.filter((r) => r.inA && !r.inB).length,
    onlyB: rows.filter((r) => !r.inA && r.inB).length,
  };
}

function makeCompareRow(a, b, rateKey, totalKey) {
  const valueA = a ? a[rateKey] : null;
  const valueB = b ? b[rateKey] : null;
  const delta = valueA !== null && valueB !== null ? valueB - valueA : null;
  const pct = valueA !== null && valueB !== null && valueA > 0 ? Math.round((delta / valueA) * 1000) / 10 : null;
  const small = (r) => (r ? {
    rate: r[rateKey], total: r[totalKey], overheal: r.overheal, deaths: r.deaths,
    critPct: r.critPct, interrupts: r.interrupts, dispels: r.dispels, casts: r.casts,
  } : null);
  return {
    guid: (a && a.guid) || (b && b.guid) || '',
    name: (a && a.name) || (b && b.name) || '',
    inA: !!a, inB: !!b, valueA, valueB, delta, pct,
    a: small(a), b: small(b),
  };
}

/* ----------------------------- 文件枚举 ----------------------------- */

export function defaultLogDirs() {
  const roots = [];
  const drives = process.platform === 'win32' ? ['C:', 'D:', 'E:', 'F:', 'G:'] : ['/'];
  const baseNames = ['World of Warcraft', 'World of Warcraft Public Test', 'World of Warcraft Beta'];
  for (const dr of drives) {
    for (const base of baseNames) {
      for (const flavor of ['_forever_', '_retail_', '_classic_era_', '_classic_', '_classic_beta_']) {
        const dir = path.join(dr + path.sep, 'Game', base, flavor, 'Logs');
        if (fs.existsSync(dir)) roots.push(dir);
      }
    }
  }
  return roots;
}

export function listLogFiles(extraDirs = []) {
  const dirs = [...new Set([...defaultLogDirs(), ...extraDirs])];
  const files = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!/^WoWCombatLog.*\.txt$/i.test(n)) continue;
      const full = path.join(dir, n);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        files.push({ path: full, name: n, dir, size: st.size, mtimeMs: st.mtimeMs, mtimeText: dateTime(st.mtimeMs) });
      } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { dirs, files };
}
